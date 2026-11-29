"""Same-origin anonymous LLM proxy routes.

- POST /api/v1/llm/chat      platform scope (Agent orchestration)
- POST /api/v1/llm/app-chat  restricted scope for generated apps
- GET  /api/v1/llm/status    allowlist, limits and today's usage
"""

from typing import List, Optional

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, Field

from services.llm_proxy import (
    FIRST_TOKEN_TIMEOUT_S,
    SCOPES,
    TOTAL_TIMEOUT_S,
    ProxyError,
    ScopeConfig,
    add_usage,
    allowed_models,
    check_daily_quota,
    default_model,
    provider_status,
    check_minute_rate,
    client_key_from,
    get_usage,
    resolve_model,
    stream_chat,
    validate_messages,
)

router = APIRouter(prefix="/api/v1/llm", tags=["llm"])


class ProxyMessage(BaseModel):
    role: str
    content: str


class ProxyChatRequest(BaseModel):
    messages: List[ProxyMessage]
    model: Optional[str] = None
    max_tokens: Optional[int] = Field(default=None, ge=1)
    temperature: Optional[float] = Field(default=None, ge=0, le=2)
    reasoning: bool = False


def _error_response(err: ProxyError) -> JSONResponse:
    headers = {"Retry-After": str(err.retry_after)} if err.retry_after else None
    return JSONResponse(
        status_code=err.status,
        content={"code": err.code, "detail": err.message, "retry_after": err.retry_after},
        headers=headers,
    )


async def _handle(scope: ScopeConfig, body: ProxyChatRequest, request: Request):
    client_key = client_key_from(request.headers, request.client.host if request.client else None)
    try:
        model = resolve_model(scope, body.model)
        messages = [m.model_dump() for m in body.messages]
        validate_messages(scope, messages)
        check_minute_rate(scope, client_key)
        await check_daily_quota(scope, client_key)
    except ProxyError as err:
        return _error_response(err)
    await add_usage(scope, client_key, 1, 0)
    max_tokens = min(body.max_tokens or scope.max_tokens_cap, scope.max_tokens_cap)
    return StreamingResponse(
        stream_chat(scope, client_key, model, messages, max_tokens, body.temperature, body.reasoning and scope.name == "platform"),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@router.post("/chat")
async def platform_chat(body: ProxyChatRequest, request: Request):
    """Anonymous streaming chat for the Atoms Demo agents."""
    return await _handle(SCOPES["platform"], body, request)


@router.post("/app-chat")
async def app_chat(body: ProxyChatRequest, request: Request):
    """Restricted streaming chat for generated apps (small model, small quota)."""
    return await _handle(SCOPES["app"], body, request)


@router.get("/status")
async def proxy_status(request: Request):
    """Expose allowlists, limits and today's usage for the caller."""
    client_key = client_key_from(request.headers, request.client.host if request.client else None)
    scopes = {}
    for name, scope in SCOPES.items():
        used_requests, used_tokens = await get_usage(scope, client_key)
        scopes[name] = {
            "models": allowed_models(scope),
            "default_model": default_model(scope),
            "max_tokens_cap": scope.max_tokens_cap,
            "per_minute": scope.per_minute,
            "daily_requests": scope.daily_requests,
            "daily_tokens": scope.daily_tokens,
            "used_requests": used_requests,
            "used_tokens": used_tokens,
        }
    return {
        "first_token_timeout_s": FIRST_TOKEN_TIMEOUT_S,
        "total_timeout_s": TOTAL_TIMEOUT_S,
        "provider": provider_status(),
        "scopes": scopes,
    }
