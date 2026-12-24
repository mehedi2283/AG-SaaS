import base64
import hashlib
import secrets
import sqlite3
from urllib.parse import parse_qs, urlsplit

import httpx
import psycopg
import pytest
from cryptography.fernet import Fernet

from app.dot_service import service
from tests.rls.conftest import Seed


@pytest.mark.anyio
async def test_consent_and_revocation(api_dsn: str, seed: Seed, superuser: psycopg.Connection) -> None:
    superuser.execute("grant gazi_dot_reader to gazi_api_test")
    host = "https://app.example.org"
    tenant = str(seed.a.id)
    role = "owner"

    def who(req: httpx.Request) -> httpx.Response:
        assert str(req.url) == host + "/api/v1/me"
        if req.headers.get("authorization") != "Bearer browser":
            return httpx.Response(401)
        return httpx.Response(
            200,
            json=dict(
                active_tenant_id=tenant,
                active_role=role,
                user_id=str(seed.a.users[role]),
                workspaces=[dict(role=role, tenant_id=tenant, membership_status="active")],
            ),
        )

    app = service(
        host,
        api_dsn,
        sqlite3.connect(":memory:"),
        Fernet.generate_key(),
        httpx.AsyncClient(transport=httpx.MockTransport(who)),
    )
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url=host) as c,
    ):
        cb = "https://chatgpt.com/connector/oauth/test-client"
        assert (await c.post("/register", json={"redirect_uris": ["https://other.example.org/"]})).status_code == 400
        info = (
            await c.post("/register", json={"redirect_uris": [cb], "token_endpoint_auth_method": "client_secret_post"})
        ).json()
        auth = {k: info[k] for k in ("client_id", "client_secret")}
        verifier = secrets.token_urlsafe(40)
        challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
        params = dict(
            client_id=info["client_id"],
            redirect_uri=cb,
            resource=host + "/mcp",
            response_type="code",
            scope="gazi.read",
            code_challenge=challenge,
            code_challenge_method="S256",
            state="xyz",
        )
        owner = {"Origin": host, "Authorization": "Bearer browser"}

        async def manage(action: str, **kw: str) -> httpx.Response:
            return await c.post("/access", headers=owner, json=dict(action=action, workspace=tenant, **kw))

        res = await c.get("/authorize", params=params)
        assert res.headers["location"] == host + "/settings#dot", res.headers
        role = "viewer"
        assert (await manage("status")).status_code == 403
        role = "owner"
        assert (await manage("approve", pending="wrong")).status_code == 409
        pending = (await manage("status")).json()["pending"]
        res = await manage("approve", pending=pending)
        assert (await manage("approve", pending=pending)).status_code == 409
        redirect = res.json()["redirect"]
        query = parse_qs(urlsplit(redirect).query)
        assert redirect.startswith(cb + "?") and query["state"] == ["xyz"]
        data = dict(
            **auth, grant_type="authorization_code", code=query["code"][0], code_verifier=verifier, redirect_uri=cb
        )
        assert (await c.post("/token", data=data | {"code_verifier": "x" * 48})).status_code == 400
        res = await c.post("/token", data=data)
        assert res.status_code == 200, res.text
        assert (await c.post("/token", data=data)).status_code == 400
        tokens = res.json()

        async def history(token: str, lead: str) -> httpx.Response:
            return await c.post(
                "/mcp",
                headers={"Authorization": "Bearer " + token, "Accept": "application/json, text/event-stream"},
                json=dict(
                    jsonrpc="2.0",
                    id=1,
                    method="tools/call",
                    params=dict(name="get_buyer_history", arguments=dict(lead_id=lead)),
                ),
            )

        lead = str(seed.a.rows["leads"])
        assert (await history("browser", lead)).status_code == 401
        result = (await history(tokens["access_token"], lead)).json()["result"]
        assert result["structuredContent"]["replies"][0]["excerpt"] == "Sounds good", result
        assert (await history(tokens["access_token"], str(seed.b.rows["leads"]))).json()["result"]["isError"]
        refresh = dict(**auth, grant_type="refresh_token", refresh_token=tokens["refresh_token"])
        renewed = (await c.post("/token", data=refresh)).json()
        assert (await c.post("/token", data=refresh)).status_code == 400
        assert (await history(tokens["access_token"], lead)).status_code == 401
        assert (await manage("status")).json()["connected"]
        assert (await manage("disconnect")).status_code == 200
        assert (await history(renewed["access_token"], lead)).status_code == 401
        assert (await c.post("/token", data=refresh | {"refresh_token": renewed["refresh_token"]})).status_code == 400
