import time
from typing import Any
from uuid import uuid4

import httpx
import pytest

from app.dot import create_app
from tests.rls.conftest import Seed


@pytest.mark.anyio
async def test_dot(api_dsn: str, seed: Seed, monkeypatch: pytest.MonkeyPatch) -> None:
    host = "https://dot.example.org"
    for field, value in dict(
        database_url=api_dsn,
        issuer="https://issuer.example.org",
        introspection_url="https://issuer.example.org/introspect",
        introspection_id="service",
        introspection_secret="fixture",
        client_id="pilot",
        resource=host + "/mcp",
        app_url="https://app.example.org",
    ).items():
        monkeypatch.setenv("DOT_" + field.upper(), value)
    grant: dict[str, Any] = dict(
        active=True,
        sub=str(seed.a.users["owner"]),
        tenant_id=str(seed.a.id),
        exp=int(time.time()) + 120,
        scope="gazi.read",
        aud=host + "/mcp",
        iss="https://issuer.example.org",
        client_id="pilot",
    )
    app = create_app(transport=httpx.MockTransport(lambda req: httpx.Response(200, json=grant)))
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url=host,
            headers={"Accept": "application/json, text/event-stream"},
        ) as client,
    ):

        async def rpc(method: str, **params: Any) -> httpx.Response:
            return await client.post("/mcp", json=dict(jsonrpc="2.0", id=1, method=method, params=params))

        async def call(name: str, **args: Any) -> dict[str, Any]:
            result: dict[str, Any] = (await rpc("tools/call", name=name, arguments=args)).json()["result"]
            return result

        assert (await rpc("tools/list")).status_code == 401
        client.headers["Authorization"] = "Bearer fixture"
        init = await rpc(
            "initialize", protocolVersion="2025-06-18", capabilities={}, clientInfo=dict(name="pilot", version="1")
        )
        assert "serverInfo" in init.json()["result"]
        tools = (await rpc("tools/list")).json()["result"]["tools"]
        assert {t["name"] for t in tools} == {"list_activity", "get_attention_items", "get_buyer_history"}
        assert all(t["annotations"]["readOnlyHint"] for t in tools)
        page = (await call("list_activity", limit=1))["structuredContent"]
        assert page["events"][0]["id"] == str(seed.a.rows["replies"])
        assert not page["has_more"]
        assert not (await call("list_activity", after_cursor=page["next_cursor"]))["structuredContent"]["events"]
        assert (await call("get_attention_items"))["structuredContent"]["items"][0]["id"] == str(seed.a.rows["replies"])
        result = await call("get_buyer_history", lead_id=str(seed.a.rows["leads"]))
        assert result["structuredContent"]["replies"][0]["excerpt"] == "Sounds good"
        denied = await call("get_buyer_history", lead_id=str(seed.b.rows["leads"]))
        assert denied["isError"] and denied == await call("get_buyer_history", lead_id=str(uuid4()))
        assert (await call("list_activity", limit=51))["isError"]
        for name in ("list_activity", "get_attention_items"):
            assert (await call(name, supplier_id="unmapped"))["isError"]
        for user in (seed.a.users["viewer"], seed.b.users["owner"]):
            grant["sub"] = str(user)
            assert (await call("list_activity"))["isError"]
        grant["sub"] = str(seed.a.users["owner"])
        for key, value in (
            ("scope", "send"),
            ("aud", "other"),
            ("client_id", "other"),
            ("exp", 1),
            ("impersonating", True),
            ("active", False),
        ):
            old = grant.get(key, False)
            grant[key] = value
            assert (await rpc("tools/list")).status_code == 401
            grant[key] = old
