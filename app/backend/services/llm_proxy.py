"""Anonymous LLM proxy service.

Forwards OpenAI-compatible streaming chat requests to the platform AI gateway.
Platform credentials stay in server environment variables; the browser only
receives SSE events. Anonymous access is protected by a per-minute rate limit
(in-process sliding window) and a daily quota (persisted in `llm_quotas`).
"""

import asyncio
import json
import logging
import os
import re
import time
import uuid
from collections import defaultdict, deque
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any, AsyncGenerator, Optional

from sqlalchemy import select

from core.database import db_manager
from models.llm_quotas import LlmQuotas
from services.aihub import AIHubService

logger = logging.getLogger(__name__)

FIRST_TOKEN_TIMEOUT_S = float(os.environ.get("LLM_FIRST_TOKEN_TIMEOUT", "30"))
TOTAL_TIMEOUT_S = float(os.environ.get("LLM_TOTAL_TIMEOUT", "180"))


def _env_list(name: str, default: list[str]) -> list[str]:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    return [item.strip() for item in raw.split(",") if item.strip()]


@dataclass
class ScopeConfig:
    """Limits for one proxy scope."""

    name: str
    models: list[str]
    max_tokens_cap: int
    per_minute: int
    daily_requests: int
    daily_tokens: int
    max_input_chars: int


SCOPES: dict[str, ScopeConfig] = {
    "platform": ScopeConfig(
        name="platform",
        models=_env_list(
            "MODEL_ALLOWLIST", ["claude-opus-4.6", "deepseek-v4-pro", "deepseek-v4-flash", "gpt-5.4"]
        ),
        max_tokens_cap=16000,
        per_minute=int(os.environ.get("RATE_LIMIT_PER_MINUTE", "12")),
        daily_requests=int(os.environ.get("DAILY_REQUEST_QUOTA", "120")),
        daily_tokens=int(os.environ.get("DAILY_TOKEN_QUOTA", "2000000")),
        max_input_chars=240_000,
    ),
    "app": ScopeConfig(
        name="app",
        models=_env_list("APP_MODEL_ALLOWLIST", ["deepseek-v4-flash"]),
        max_tokens_cap=1024,
        per_minute=int(os.environ.get("APP_RATE_LIMIT_PER_MINUTE", "20")),
        daily_requests=int(os.environ.get("APP_DAILY_REQUEST_QUOTA", "200")),
        daily_tokens=int(os.environ.get("APP_DAILY_TOKEN_QUOTA", "200000")),
        max_input_chars=20_000,
    ),
}


# ---------------------------------------------------------------------------
# Provider selection
#   LLM_PROVIDER=platform  only the Atoms AI gateway (needs AI wallet balance)
#   LLM_PROVIDER=relay     only the user's relay (RELAY_API_KEY / RELAY_BASE_URL / RELAY_MODEL)
#   LLM_PROVIDER=auto      (default) relay first when all three RELAY_* are set; falls back
#                          to the platform gateway on quota / rate limit / auth errors
#                          before the first token. Without relay config: platform only.
#   RELAY_PROTOCOL=openai (default, POST {base}/chat/completions) | anthropic (.../v1/messages).
# ---------------------------------------------------------------------------
_RAW_MODE = os.environ.get("LLM_PROVIDER", "auto").strip().lower()
PROVIDER_MODE = _RAW_MODE if _RAW_MODE in ("auto", "relay", "platform") else "auto"
PROVIDER_LABEL = {"relay": "中转站", "platform": "平台网关"}
FALLBACK_CODES = {"quota", "rate_limit", "auth"}
RELAY_ANTHROPIC_VERSION = "2023-06-01"


def relay_protocol() -> str:
    value = os.environ.get("RELAY_PROTOCOL", "openai").strip().lower()
    return "anthropic" if value == "anthropic" else "openai"


class ProviderNotConfigured(Exception):
    """Raised when a provider is selected but its credential is missing."""


class RelayError(Exception):
    """A classified relay failure (HTTP status or SSE error event)."""

    def __init__(self, code: str, message: str, retry_after: Optional[int] = None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.retry_after = retry_after

    def as_tuple(self) -> tuple[str, str, Optional[int]]:
        return self.code, self.message, self.retry_after


def relay_config() -> dict[str, str]:
    return {
        "api_key": os.environ.get("RELAY_API_KEY", "").strip(),
        "base_url": os.environ.get("RELAY_BASE_URL", "").strip(),
        "model": os.environ.get("RELAY_MODEL", "").strip(),
    }


def relay_configured() -> bool:
    return all(relay_config().values())


def relay_url(base_url: str) -> str:
    base = base_url.rstrip("/")
    return f"{base}/messages" if base.endswith("/v1") else f"{base}/v1/messages"


def provider_order() -> list[str]:
    if PROVIDER_MODE in ("platform", "relay"):
        return [PROVIDER_MODE]
    return ["relay", "platform"] if relay_configured() else ["platform"]


def provider_status() -> dict:
    order = provider_order()
    cfg = relay_config()
    return {
        "mode": PROVIDER_MODE,
        "effective": order[0],
        "order": order,
        "relay_configured": {k: bool(v) for k, v in cfg.items()},
        "relay_protocol": relay_protocol(),
    }


def model_for(provider: str, scope: "ScopeConfig", requested: str) -> str:
    """Map the requested model onto one the chosen provider can serve."""
    if provider == "relay":
        return relay_config()["model"] or requested
    return requested if requested in scope.models else scope.models[0]


_relay_client: Optional[tuple[tuple[str, str], Any]] = None


def _client_for(provider: str) -> Any:
    global _relay_client
    if provider == "relay":
        cfg = relay_config()
        if not all(cfg.values()):
            raise ProviderNotConfigured("中转站未配置完整：请在 Atoms Cloud > Keys 中设置 RELAY_API_KEY / RELAY_BASE_URL / RELAY_MODEL。")
        ident = (cfg["api_key"], cfg["base_url"])
        if _relay_client is None or _relay_client[0] != ident:
            from openai import AsyncOpenAI

            _relay_client = (ident, AsyncOpenAI(api_key=cfg["api_key"], base_url=cfg["base_url"].rstrip("/")))
        return _relay_client[1]
    return AIHubService()._require_ai_client()


def _build_kwargs(
    provider: str,
    model: str,
    messages: list[dict],
    max_tokens: int,
    temperature: Optional[float],
    reasoning: bool,
) -> dict[str, Any]:
    kwargs: dict[str, Any] = {"model": model, "messages": messages, "max_tokens": max_tokens, "stream": True}
    if reasoning and provider != "relay":
        kwargs["extra_body"] = {"reasoning": {"enabled": True, "effort": "low"}}
    if temperature is not None:
        kwargs["temperature"] = temperature
    return kwargs


class ProxyError(Exception):
    """An error returned before the stream starts."""

    def __init__(self, status: int, code: str, message: str, retry_after: Optional[int] = None):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.retry_after = retry_after


@dataclass
class _MinuteWindow:
    hits: deque = field(default_factory=deque)


_windows: dict[str, _MinuteWindow] = defaultdict(_MinuteWindow)
_memory_quota: dict[tuple[str, str, str], list[int]] = {}


def client_key_from(headers: Any, fallback_host: Optional[str]) -> str:
    """Derive the anonymous client key (IP based, fingerprint appended for logs)."""
    forwarded = headers.get("x-forwarded-for") or headers.get("x-real-ip") or ""
    ip = forwarded.split(",")[0].strip() or (fallback_host or "unknown")
    return ip[:64]


def _today() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%d")


def _seconds_to_utc_midnight() -> int:
    now = datetime.now(timezone.utc)
    tomorrow = (now + timedelta(days=1)).replace(hour=0, minute=0, second=0, microsecond=0)
    return max(1, int((tomorrow - now).total_seconds()))


def check_minute_rate(scope: ScopeConfig, client_key: str) -> None:
    """Sliding-window rate limit; raises ProxyError(429) with Retry-After."""
    window = _windows[f"{scope.name}:{client_key}"]
    now = time.monotonic()
    while window.hits and now - window.hits[0] > 60:
        window.hits.popleft()
    if len(window.hits) >= scope.per_minute:
        retry_after = max(1, int(60 - (now - window.hits[0])) + 1)
        raise ProxyError(429, "rate_limit", f"请求过于频繁，请 {retry_after} 秒后重试。", retry_after)
    window.hits.append(now)


async def _load_quota_row(session, scope: str, client_key: str, day: str) -> Optional[LlmQuotas]:
    result = await session.execute(
        select(LlmQuotas)
        .where(LlmQuotas.client_key == client_key, LlmQuotas.day == day, LlmQuotas.scope == scope)
        .order_by(LlmQuotas.id)
        .limit(1)
    )
    return result.scalars().first()


async def get_usage(scope: ScopeConfig, client_key: str) -> tuple[int, int]:
    """Return (requests, tokens) used today; falls back to process memory if DB is unavailable."""
    day = _today()
    try:
        async with db_manager.session() as session:
            row = await _load_quota_row(session, scope.name, client_key, day)
            used = (row.request_count, row.token_count) if row else (0, 0)
            await session.commit()
            return used
    except Exception as exc:  # noqa: BLE001
        logger.warning("quota read fallback to memory: %s", exc)
        counters = _memory_quota.get((scope.name, client_key, day), [0, 0])
        return counters[0], counters[1]


async def add_usage(scope: ScopeConfig, client_key: str, requests: int, tokens: int) -> None:
    """Increment today's counters for the client."""
    day = _today()
    try:
        async with db_manager.session() as session:
            row = await _load_quota_row(session, scope.name, client_key, day)
            if row is None:
                session.add(
                    LlmQuotas(
                        client_key=client_key,
                        day=day,
                        scope=scope.name,
                        request_count=requests,
                        token_count=tokens,
                    )
                )
            else:
                row.request_count = (row.request_count or 0) + requests
                row.token_count = (row.token_count or 0) + tokens
            await session.commit()
    except Exception as exc:  # noqa: BLE001
        logger.warning("quota write fallback to memory: %s", exc)
        counters = _memory_quota.setdefault((scope.name, client_key, day), [0, 0])
        counters[0] += requests
        counters[1] += tokens


async def check_daily_quota(scope: ScopeConfig, client_key: str) -> None:
    requests, tokens = await get_usage(scope, client_key)
    if requests >= scope.daily_requests or tokens >= scope.daily_tokens:
        raise ProxyError(
            429,
            "quota",
            "今日匿名额度已用完，请明天再试，或在设置中改用自定义模型接口。",
            _seconds_to_utc_midnight(),
        )


def resolve_model(scope: ScopeConfig, model: Optional[str]) -> str:
    if not model:
        return default_model(scope)
    allowed = allowed_models(scope)
    if model not in allowed:
        raise ProxyError(400, "model_not_allowed", f"模型 {model} 不在服务端白名单中：{', '.join(allowed)}")
    return model


def allowed_models(scope: ScopeConfig) -> list[str]:
    models = list(scope.models)
    relay_model = relay_config()["model"]
    if relay_configured() and relay_model not in models:
        models.insert(0, relay_model)
    return models


def default_model(scope: ScopeConfig) -> str:
    if provider_order()[0] == "relay" and relay_configured():
        return relay_config()["model"]
    return scope.models[0]


def validate_messages(scope: ScopeConfig, messages: list[dict]) -> None:
    if not messages:
        raise ProxyError(400, "bad_request", "messages 不能为空")
    total = sum(len(str(m.get("content", ""))) for m in messages)
    if total > scope.max_input_chars:
        raise ProxyError(400, "bad_request", f"输入过长（{total} 字符），上限 {scope.max_input_chars}")


def _sse(payload: dict) -> str:
    return f"data: {json.dumps(payload, ensure_ascii=False)}\n\n"


def _is_balance_error(exc: Exception) -> bool:
    text = str(exc)
    return "insufficient_ai_balance" in text or "balance is insufficient" in text


def _retry_delay(text: str) -> Optional[int]:
    match = re.search(r"retry[_ ]?delay['\"]?\s*[:=]\s*['\"]?(\d+)", text, re.IGNORECASE)
    return int(match.group(1)) if match else None


def _classify_upstream(exc: Exception, provider: str = "platform") -> tuple[str, str, Optional[int]]:
    """Map an upstream exception to (code, user message, retry_after seconds)."""
    name = type(exc).__name__
    text = str(exc)
    label = PROVIDER_LABEL.get(provider, provider)
    if isinstance(exc, ProviderNotConfigured):
        return "auth", str(exc), None
    if isinstance(exc, RelayError):
        return exc.code, exc.message, exc.retry_after
    if provider == "relay":
        if "Connect" in name:
            return "network", "无法连接中转站，请检查 RELAY_BASE_URL（云端后端无法访问 127.0.0.1 等本机地址）。", None
        status = getattr(exc, "status_code", None)
        if status is not None:
            return classify_relay_failure(status, text, _retry_delay(text)).as_tuple()
    if provider == "platform" and _is_balance_error(exc):
        return "quota", "平台 AI 余额不足（insufficient_ai_balance），请在 Atoms 设置中充值后再试；也可配置中转站（RELAY_*）或改用自定义接口。", None
    if "RateLimit" in name or "429" in text:
        return "rate_limit", f"{label}限流，请稍后重试。", _retry_delay(text)
    if "Timeout" in name:
        return "timeout", f"{label}超时。", None
    if "Authentication" in name or "PermissionDenied" in name:
        return "auth", "平台模型凭证无效或未配置（服务端问题）。", None
    if "NotFound" in name or "BadRequest" in name:
        return "bad_request", f"{label}拒绝请求：{text[:300]}", None
    if "Connection" in name:
        return "network", f"无法连接{label}。", None
    return "server", f"{label}错误：{text[:300]}", None


def _reasoning_of(delta: Any) -> Optional[str]:
    for attr in ("reasoning_content", "reasoning"):
        value = getattr(delta, attr, None)
        if isinstance(value, str) and value:
            return value
    extra = getattr(delta, "model_extra", None) or {}
    for key in ("reasoning_content", "reasoning"):
        value = extra.get(key)
        if isinstance(value, str) and value:
            return value
    details = extra.get("reasoning_details") or getattr(delta, "reasoning_details", None) or []
    texts = [d.get("text") or d.get("summary") for d in details if isinstance(d, dict)]
    joined = "".join(t for t in texts if isinstance(t, str))
    return joined or None


TRANSIENT_AUTH_RETRIES = 2


def _is_transient_auth(exc: Exception) -> bool:
    if _is_balance_error(exc):
        return False
    name = type(exc).__name__
    return "Authentication" in name or "PermissionDenied" in name or "InternalServer" in name


async def _open_stream_once(client: Any, kwargs: dict) -> Any:
    try:
        return await client.chat.completions.create(**kwargs, stream_options={"include_usage": True})
    except Exception as exc:  # noqa: BLE001
        if "stream_options" in str(exc):
            return await client.chat.completions.create(**kwargs)
        raise


async def _open_stream(client: Any, kwargs: dict, provider: str = "platform") -> Any:
    """Open the upstream stream, retrying platform gateway auth errors observed to be intermittent."""
    retries = TRANSIENT_AUTH_RETRIES if provider == "platform" else 0
    for attempt in range(retries + 1):
        try:
            return await _open_stream_once(client, kwargs)
        except Exception as exc:  # noqa: BLE001
            if attempt >= retries or not _is_transient_auth(exc):
                raise
            logger.warning("transient upstream auth error, retry %d: %s", attempt + 1, exc)
            await asyncio.sleep(1.5 * (attempt + 1))
    raise RuntimeError("unreachable")


_QUOTA_HINTS = ("balance", "quota", "insufficient", "credit", "余额", "额度")


def classify_relay_failure(status: Optional[int], text: str, retry_after: Optional[int] = None) -> RelayError:
    """Classify a relay HTTP status / error body into the proxy error codes."""
    lower = text.lower()
    snippet = text[:300]
    if status == 402 or (status != 429 and any(h in lower for h in _QUOTA_HINTS)):
        return RelayError("quota", f"中转站余额或额度不足（HTTP {status}）：{snippet}")
    if status in (401, 403) or "authentication" in lower or "permission" in lower:
        return RelayError("auth", f"中转站鉴权失败（HTTP {status}），请在 Atoms Cloud > Keys 检查 RELAY_API_KEY。")
    if status == 429 or "rate_limit" in lower:
        return RelayError("rate_limit", "中转站限流，请稍后重试。", retry_after)
    if (status is not None and status >= 500) or "overloaded" in lower:
        return RelayError("server", f"中转站服务错误（HTTP {status}）：{snippet}")
    return RelayError("bad_request", f"中转站拒绝请求（HTTP {status}）：{snippet}")


def _text_of(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = [p.get("text", "") for p in content if isinstance(p, dict) and p.get("type") == "text"]
        return "".join(parts)
    return "" if content is None else str(content)


def to_anthropic_messages(messages: list[dict]) -> tuple[str, list[dict]]:
    """Split OpenAI-style messages into (top-level system, alternating user/assistant turns)."""
    system_parts: list[str] = []
    turns: list[dict] = []
    for m in messages:
        role = m.get("role")
        text = _text_of(m.get("content"))
        if role == "system":
            if text:
                system_parts.append(text)
            continue
        if role not in ("user", "assistant") or not text:
            continue
        if turns and turns[-1]["role"] == role:
            turns[-1]["content"] += "\n\n" + text
        else:
            turns.append({"role": role, "content": text})
    if turns and turns[0]["role"] != "user":
        turns.insert(0, {"role": "user", "content": "（继续）"})
    return "\n\n".join(system_parts), turns


async def _open_relay(model: str, messages: list[dict], max_tokens: int, temperature: Optional[float]) -> tuple[Any, Any]:
    """Send the relay request; raise a classified RelayError before any token on HTTP failure."""
    import httpx

    cfg = relay_config()
    if not all(cfg.values()):
        raise ProviderNotConfigured("中转站未配置完整：请在 Atoms Cloud > Keys 中设置 RELAY_API_KEY / RELAY_BASE_URL / RELAY_MODEL。")
    system, turns = to_anthropic_messages(messages)
    body: dict[str, Any] = {"model": model, "messages": turns, "max_tokens": max_tokens, "stream": True}
    if system:
        body["system"] = system
    if temperature is not None:
        body["temperature"] = max(0.0, min(1.0, float(temperature)))
    headers = {
        "x-api-key": cfg["api_key"],
        "Authorization": f"Bearer {cfg['api_key']}",
        "anthropic-version": RELAY_ANTHROPIC_VERSION,
        "content-type": "application/json",
        "accept": "text/event-stream",
    }
    client = httpx.AsyncClient(timeout=httpx.Timeout(TOTAL_TIMEOUT_S, connect=15.0))
    try:
        resp = await client.send(client.build_request("POST", relay_url(cfg["base_url"]), json=body, headers=headers), stream=True)
    except Exception:
        await client.aclose()
        raise
    if resp.status_code >= 400:
        raw = (await resp.aread()).decode("utf-8", "replace")
        await resp.aclose()
        await client.aclose()
        retry = resp.headers.get("retry-after")
        raise classify_relay_failure(resp.status_code, raw, int(retry) if retry and retry.isdigit() else None)
    return client, resp


async def _iter_relay(client: Any, resp: Any) -> AsyncGenerator[dict, None]:
    """Translate Anthropic Messages SSE into normalized events."""
    input_tokens: Optional[int] = None
    output_tokens: Optional[int] = None
    try:
        async for line in resp.aiter_lines():
            line = line.strip()
            if not line.startswith("data:"):
                continue
            data = line[5:].strip()
            if not data or data == "[DONE]":
                continue
            try:
                ev = json.loads(data)
            except ValueError:
                continue
            etype = ev.get("type")
            if etype == "message_start":
                msg = ev.get("message") or {}
                if msg.get("model"):
                    yield {"kind": "model", "value": msg["model"]}
                u = msg.get("usage") or {}
                input_tokens = u.get("input_tokens", input_tokens)
                output_tokens = u.get("output_tokens") or output_tokens
            elif etype == "content_block_delta":
                d = ev.get("delta") or {}
                if d.get("type") == "text_delta" and d.get("text"):
                    yield {"kind": "delta", "value": d["text"]}
                elif d.get("type") == "thinking_delta" and d.get("thinking"):
                    yield {"kind": "reasoning", "value": d["thinking"]}
            elif etype == "message_delta":
                u = ev.get("usage") or {}
                if u.get("input_tokens"):
                    input_tokens = u["input_tokens"]
                if u.get("output_tokens") is not None:
                    output_tokens = u["output_tokens"]
                stop = (ev.get("delta") or {}).get("stop_reason")
                if stop:
                    yield {"kind": "finish", "value": stop}
            elif etype == "error":
                err = ev.get("error") or {}
                text = f"{err.get('type', '')} {err.get('message', '')}".strip()
                raise classify_relay_failure(None, text or data)
            elif etype == "message_stop":
                break
        if input_tokens is not None or output_tokens is not None:
            p, c = input_tokens or 0, output_tokens or 0
            yield {"kind": "usage", "value": {"prompt_tokens": p, "completion_tokens": c, "total_tokens": p + c}}
    finally:
        await resp.aclose()
        await client.aclose()


async def _iter_openai(stream: Any) -> AsyncGenerator[dict, None]:
    """Translate OpenAI-compatible chunks into normalized events."""
    async for chunk in stream:
        if getattr(chunk, "model", None):
            yield {"kind": "model", "value": chunk.model}
        if getattr(chunk, "usage", None):
            u = chunk.usage
            yield {
                "kind": "usage",
                "value": {
                    "prompt_tokens": getattr(u, "prompt_tokens", None),
                    "completion_tokens": getattr(u, "completion_tokens", None),
                    "total_tokens": getattr(u, "total_tokens", None),
                },
            }
        if not chunk.choices:
            continue
        choice = chunk.choices[0]
        if choice.finish_reason:
            yield {"kind": "finish", "value": choice.finish_reason}
        delta = choice.delta
        if delta is None:
            continue
        reasoning_text = _reasoning_of(delta)
        if reasoning_text:
            yield {"kind": "reasoning", "value": reasoning_text}
        if delta.content:
            yield {"kind": "delta", "value": delta.content}


async def _open_provider(
    prov: str, model: str, messages: list[dict], max_tokens: int, temperature: Optional[float], reasoning: bool
) -> AsyncGenerator[dict, None]:
    if prov == "relay" and relay_protocol() == "anthropic":
        client, resp = await _open_relay(model, messages, max_tokens, temperature)
        return _iter_relay(client, resp)
    client = _client_for(prov)
    kwargs = _build_kwargs(prov, model, messages, max_tokens, temperature, reasoning)
    return _iter_openai(await _open_stream(client, kwargs, prov))


async def stream_chat(
    scope: ScopeConfig,
    client_key: str,
    model: str,
    messages: list[dict],
    max_tokens: int,
    temperature: Optional[float],
    reasoning: bool = False,
) -> AsyncGenerator[str, None]:
    """Yield SSE events: meta, delta, reasoning, usage, error, done."""
    request_id = f"llm_{uuid.uuid4().hex[:16]}"
    started = time.monotonic()
    ttft_ms: Optional[int] = None
    usage: Optional[dict] = None
    finish_reason: Optional[str] = None
    completion_chars = 0
    upstream_model: Optional[str] = None
    provider: Optional[str] = None
    served_model: Optional[str] = None
    yield _sse({"type": "meta", "request_id": request_id, "model": model, "scope": scope.name})
    try:
        order = provider_order()
        failures: list[str] = []
        stream = None
        for idx, prov in enumerate(order):
            actual = model_for(prov, scope, model)
            retry_after: Optional[int] = None
            try:
                stream = await asyncio.wait_for(
                    _open_provider(prov, actual, messages, max_tokens, temperature, reasoning),
                    timeout=FIRST_TOKEN_TIMEOUT_S,
                )
                provider, served_model = prov, actual
                break
            except asyncio.TimeoutError:
                code, message = "timeout", f"{PROVIDER_LABEL[prov]}：首 token 超过 {int(FIRST_TOKEN_TIMEOUT_S)} 秒未返回。"
            except Exception as exc:  # noqa: BLE001
                logger.error("llm proxy upstream error (%s): %s", prov, exc)
                code, message, retry_after = _classify_upstream(exc, prov)
            failures.append(message)
            if idx < len(order) - 1 and code in FALLBACK_CODES:
                yield _sse({"type": "fallback", "from": prov, "to": order[idx + 1], "code": code, "message": message})
                continue
            yield _sse({"type": "error", "code": code, "message": "；".join(failures), "retry_after": retry_after})
            return
        iterator = stream.__aiter__()
        while True:
            elapsed = time.monotonic() - started
            remaining = TOTAL_TIMEOUT_S - elapsed
            if remaining <= 0:
                yield _sse({"type": "error", "code": "timeout", "message": f"超过总时长上限 {int(TOTAL_TIMEOUT_S)} 秒，输出被截断。"})
                return
            wait = min(remaining, FIRST_TOKEN_TIMEOUT_S - elapsed) if ttft_ms is None else remaining
            if wait <= 0:
                yield _sse({"type": "error", "code": "timeout", "message": f"首 token 超过 {int(FIRST_TOKEN_TIMEOUT_S)} 秒未返回。"})
                return
            try:
                ev = await asyncio.wait_for(iterator.__anext__(), timeout=wait)
            except StopAsyncIteration:
                break
            except asyncio.TimeoutError:
                code_msg = (
                    f"首 token 超过 {int(FIRST_TOKEN_TIMEOUT_S)} 秒未返回。"
                    if ttft_ms is None
                    else f"超过总时长上限 {int(TOTAL_TIMEOUT_S)} 秒，输出被截断。"
                )
                yield _sse({"type": "error", "code": "timeout", "message": code_msg})
                await iterator.aclose()
                return
            kind, value = ev["kind"], ev["value"]
            if kind == "model":
                upstream_model = value
            elif kind == "usage":
                usage = value
            elif kind == "finish":
                finish_reason = value
            elif kind in ("reasoning", "delta"):
                if ttft_ms is None:
                    ttft_ms = int((time.monotonic() - started) * 1000)
                if kind == "delta":
                    completion_chars += len(value)
                yield _sse({"type": kind, "content": value})
        if usage:
            yield _sse({"type": "usage", "usage": usage, "source": "api"})
        yield _sse(
            {
                "type": "done",
                "request_id": request_id,
                "ttft_ms": ttft_ms,
                "duration_ms": int((time.monotonic() - started) * 1000),
                "finish_reason": finish_reason,
                "upstream_model": upstream_model,
                "provider": provider,
                "model": served_model,
            }
        )
    except asyncio.TimeoutError:
        yield _sse({"type": "error", "code": "timeout", "message": f"首 token 超过 {int(FIRST_TOKEN_TIMEOUT_S)} 秒未返回。"})
    except ValueError as exc:
        yield _sse({"type": "error", "code": "server", "message": str(exc)})
    except Exception as exc:  # noqa: BLE001
        logger.error("llm proxy upstream error: %s", exc)
        code, message, retry_after = _classify_upstream(exc, provider or "platform")
        yield _sse({"type": "error", "code": code, "message": message, "retry_after": retry_after})
    finally:
        tokens = (usage or {}).get("total_tokens") or max(1, completion_chars // 3)
        await add_usage(scope, client_key, 0, int(tokens))
