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
        return scope.models[0]
    if model not in scope.models:
        raise ProxyError(400, "model_not_allowed", f"模型 {model} 不在服务端白名单中：{', '.join(scope.models)}")
    return model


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


def _classify_upstream(exc: Exception) -> tuple[str, str]:
    name = type(exc).__name__
    text = str(exc)
    if _is_balance_error(exc):
        return "quota", "平台 AI 余额不足（insufficient_ai_balance），请在 Atoms 设置中充值后再试；也可在「模型设置」改用自定义接口。"
    if "RateLimit" in name or "429" in text:
        return "rate_limit", "上游模型服务限流，请稍后重试。"
    if "Timeout" in name:
        return "timeout", "上游模型服务超时。"
    if "Authentication" in name or "PermissionDenied" in name:
        return "auth", "平台模型凭证无效或未配置（服务端问题）。"
    if "NotFound" in name or "BadRequest" in name:
        return "bad_request", f"上游拒绝请求：{text[:300]}"
    if "Connection" in name:
        return "network", "无法连接上游模型服务。"
    return "server", f"上游模型服务错误：{text[:300]}"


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


async def _open_stream(client: Any, kwargs: dict) -> Any:
    """Open the upstream stream, retrying gateway auth errors observed to be intermittent."""
    for attempt in range(TRANSIENT_AUTH_RETRIES + 1):
        try:
            return await _open_stream_once(client, kwargs)
        except Exception as exc:  # noqa: BLE001
            if attempt >= TRANSIENT_AUTH_RETRIES or not _is_transient_auth(exc):
                raise
            logger.warning("transient upstream auth error, retry %d: %s", attempt + 1, exc)
            await asyncio.sleep(1.5 * (attempt + 1))
    raise RuntimeError("unreachable")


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
    yield _sse({"type": "meta", "request_id": request_id, "model": model, "scope": scope.name})
    try:
        client = AIHubService()._require_ai_client()
        kwargs: dict[str, Any] = {
            "model": model,
            "messages": messages,
            "max_tokens": max_tokens,
            "stream": True,
        }
        if reasoning:
            kwargs["extra_body"] = {"reasoning": {"enabled": True, "effort": "low"}}
        if temperature is not None:
            kwargs["temperature"] = temperature
        stream = await asyncio.wait_for(_open_stream(client, kwargs), timeout=FIRST_TOKEN_TIMEOUT_S)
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
                chunk = await asyncio.wait_for(iterator.__anext__(), timeout=wait)
            except StopAsyncIteration:
                break
            except asyncio.TimeoutError:
                code_msg = (
                    f"首 token 超过 {int(FIRST_TOKEN_TIMEOUT_S)} 秒未返回。"
                    if ttft_ms is None
                    else f"超过总时长上限 {int(TOTAL_TIMEOUT_S)} 秒，输出被截断。"
                )
                yield _sse({"type": "error", "code": "timeout", "message": code_msg})
                return
            if getattr(chunk, "model", None):
                upstream_model = chunk.model
            if getattr(chunk, "usage", None):
                u = chunk.usage
                usage = {
                    "prompt_tokens": getattr(u, "prompt_tokens", None),
                    "completion_tokens": getattr(u, "completion_tokens", None),
                    "total_tokens": getattr(u, "total_tokens", None),
                }
            if not chunk.choices:
                continue
            choice = chunk.choices[0]
            if choice.finish_reason:
                finish_reason = choice.finish_reason
            delta = choice.delta
            if delta is None:
                continue
            reasoning = _reasoning_of(delta)
            if reasoning:
                if ttft_ms is None:
                    ttft_ms = int((time.monotonic() - started) * 1000)
                yield _sse({"type": "reasoning", "content": reasoning})
            if delta.content:
                if ttft_ms is None:
                    ttft_ms = int((time.monotonic() - started) * 1000)
                completion_chars += len(delta.content)
                yield _sse({"type": "delta", "content": delta.content})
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
            }
        )
    except asyncio.TimeoutError:
        yield _sse({"type": "error", "code": "timeout", "message": f"首 token 超过 {int(FIRST_TOKEN_TIMEOUT_S)} 秒未返回。"})
    except ValueError as exc:
        yield _sse({"type": "error", "code": "server", "message": str(exc)})
    except Exception as exc:  # noqa: BLE001
        logger.error("llm proxy upstream error: %s", exc)
        code, message = _classify_upstream(exc)
        yield _sse({"type": "error", "code": code, "message": message})
    finally:
        tokens = (usage or {}).get("total_tokens") or max(1, completion_chars // 3)
        await add_usage(scope, client_key, 0, int(tokens))
