from dataclasses import replace
from unittest.mock import AsyncMock

import httpx
import pytest
from main import app
from routers import llm_proxy as proxy_routes
from services import llm_proxy as proxy_service


@pytest.mark.asyncio
async def test_internal_template_routes_are_not_registered():
    internal_prefixes = ("/api/v1/entities/llm_quotas", "/api/v1/aihub")
    for path in app.openapi()["paths"]:
        assert not any(path == prefix or path.startswith(f"{prefix}/") for prefix in internal_prefixes)

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
        quotas = await client.get(internal_prefixes[0])
        generated = await client.post(f"{internal_prefixes[1]}/gentxt")

    assert quotas.status_code == 404
    assert generated.status_code == 404


@pytest.mark.asyncio
@pytest.mark.parametrize(("endpoint", "scope_name"), [("chat", "platform"), ("app-chat", "app")])
async def test_anonymous_model_proxy_streams_and_enforces_quota(monkeypatch, endpoint, scope_name):
    scope = replace(proxy_service.SCOPES[scope_name], per_minute=3, daily_requests=1)
    monkeypatch.setitem(proxy_service.SCOPES, scope_name, scope)
    get_usage = AsyncMock(return_value=(0, 0))
    add_usage = AsyncMock()
    monkeypatch.setattr(proxy_routes, "get_usage", get_usage)
    monkeypatch.setattr(proxy_service, "get_usage", get_usage)
    monkeypatch.setattr(proxy_routes, "add_usage", add_usage)

    async def stream_chat(*args):
        yield 'data: {"type":"done"}\n\n'

    monkeypatch.setattr(proxy_routes, "stream_chat", stream_chat)
    body = {"messages": [{"role": "user", "content": "test"}]}
    path = f"/api/v1/llm/{endpoint}"
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
        status = await client.get("/api/v1/llm/status")
        response = await client.post(path, json=body)
        get_usage.return_value = (scope.daily_requests, 0)
        quota_exhausted = await client.post(path, json=body)

    assert status.status_code == 200
    assert status.json()["scopes"][scope_name]["daily_requests"] == scope.daily_requests
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/event-stream")
    assert response.text == 'data: {"type":"done"}\n\n'
    assert quota_exhausted.status_code == 429
    assert quota_exhausted.json()["code"] == "quota"
    assert add_usage.await_count == 1
