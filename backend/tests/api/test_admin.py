"""Superuser routes against the real database. A superuser is made the only way there is: SQL as the owner."""

from __future__ import annotations

from collections.abc import AsyncIterator, Iterator
from typing import Any
from uuid import UUID, uuid4

import httpx
import psycopg
import pytest
from pydantic import SecretStr

from app.core.config import Settings
from app.core.crypto import Crypto
from app.db.pool import create_pool
from app.db.tenant_tx import as_worker
from app.llm.client import LlmClient
from app.main import create_app
from app.workers.limits import RateLimiter
from tests.api.conftest import FakeAuthAdmin, FakeQueue, Harness, auth, unique_slug
from tests.rls.conftest import Seed

pytestmark = pytest.mark.anyio


@pytest.fixture
def superuser_id(superuser: psycopg.Connection, seed: Seed) -> Iterator[UUID]:
    user = seed.outsider
    superuser.execute("insert into public.platform_admins (user_id) values (%s) on conflict do nothing", [user])
    yield user
    superuser.execute("delete from public.platform_admins where user_id = %s", [user])


async def workspace(h: Harness, seed: Seed) -> UUID:
    r = await h.client.post(
        "/v1/tenants", json={"name": "Echo Ltd", "slug": unique_slug()}, headers=auth(seed.outsider)
    )
    assert r.status_code == 201, r.text
    return UUID(r.json()["tenant_id"])


async def test_non_superusers_get_403_everywhere(api: Harness, seed: Seed) -> None:
    owner = auth(seed.a.users["owner"], seed.a.id, "owner")
    for method, path in [
        ("GET", "/v1/admin/tenants"),
        ("GET", "/v1/admin/users"),
        ("GET", "/v1/admin/activity"),
        ("POST", f"/v1/admin/tenants/{seed.b.id}/status"),
    ]:
        r = await api.client.request(method, path, headers=owner, json={"status": "suspended"})
        assert r.status_code == 403 and r.json()["error_code"] == "not_platform_admin", path
    me = (await api.client.get("/v1/me", headers=owner)).json()
    assert me["is_platform_admin"] is False


async def test_superuser_sees_every_workspace_and_user(api: Harness, seed: Seed, superuser_id: UUID) -> None:
    headers = auth(superuser_id)
    assert (await api.client.get("/v1/me", headers=headers)).json()["is_platform_admin"] is True
    tenants = {t["id"]: t for t in (await api.client.get("/v1/admin/tenants", headers=headers)).json()}
    assert {str(seed.a.id), str(seed.b.id)} <= set(tenants)
    a = tenants[str(seed.a.id)]
    assert a["members"] == 4 and a["owner_email"] == "owner@alpha.example.com"
    users = (await api.client.get("/v1/admin/users", headers=headers)).json()
    assert any(u["email"] == "viewer@bravo.example.com" and u["login_enabled"] for u in users)
    members = (await api.client.get(f"/v1/admin/tenants/{seed.b.id}/members", headers=headers)).json()
    assert [m["role"] for m in members] == ["owner", "admin", "member", "viewer"]


async def test_suspend_and_reactivate(api: Harness, seed: Seed, superuser_id: UUID) -> None:
    tenant_id = await workspace(api, seed)
    headers = auth(superuser_id)
    r = await api.client.post(f"/v1/admin/tenants/{tenant_id}/status", json={"status": "suspended"}, headers=headers)
    assert r.status_code == 200 and r.json()["status"] == "suspended"
    # The workspace's own owner is locked out at once.
    r = await api.client.get("/v1/integrations", headers=auth(seed.outsider, tenant_id, "owner"))
    assert r.json() == []
    r = await api.client.post(f"/v1/admin/tenants/{tenant_id}/status", json={"status": "active"}, headers=headers)
    assert r.json()["status"] == "active"
    activity = (await api.client.get("/v1/admin/activity?limit=20", headers=headers)).json()
    changes = [
        a["diff"] for a in activity if a["action"] == "workspace.status_changed" and a["tenant_id"] == str(tenant_id)
    ]
    assert changes == [{"from": "suspended", "to": "active"}, {"from": "active", "to": "suspended"}]


async def test_free_access(api: Harness, seed: Seed, superuser_id: UUID) -> None:
    tenant_id = await workspace(api, seed)
    headers = auth(superuser_id)
    r = await api.client.post(
        f"/v1/admin/tenants/{tenant_id}/free-access", json={"until": "2027-01-31T00:00:00Z"}, headers=headers
    )
    assert r.status_code == 200, r.text
    assert r.json()["comp_until"].startswith("2027-01-31") and r.json()["access"] == "active"
    r = await api.client.post(
        f"/v1/admin/tenants/{tenant_id}/free-access", json={"until": "2020-01-01T00:00:00Z"}, headers=headers
    )
    assert r.status_code == 422 and r.json()["error_code"] == "invalid_value"
    r = await api.client.post(f"/v1/admin/tenants/{tenant_id}/free-access", json={"until": None}, headers=headers)
    assert r.json()["comp_until"] is None


async def test_member_management_keeps_an_owner(api: Harness, seed: Seed, superuser_id: UUID) -> None:
    tenant_id = await workspace(api, seed)
    headers = auth(superuser_id)
    r = await api.client.delete(f"/v1/admin/tenants/{tenant_id}/members/{seed.outsider}", headers=headers)
    assert r.status_code == 422 and r.json()["error_code"] == "constraint_violation"  # its only owner
    r = await api.client.patch(
        f"/v1/admin/tenants/{tenant_id}/members/{seed.a.users['viewer']}", json={"role": "admin"}, headers=headers
    )
    assert r.status_code == 404  # not a member of that workspace


async def test_disable_and_enable_a_login(api: Harness, seed: Seed, superuser_id: UUID) -> None:
    headers = auth(superuser_id)
    target = seed.b.users["viewer"]
    r = await api.client.post(f"/v1/admin/users/{target}/login", json={"enabled": False}, headers=headers)
    assert r.status_code == 200 and r.json()["login_enabled"] is False
    r = await api.client.post(f"/v1/admin/users/{target}/login", json={"enabled": True}, headers=headers)
    assert r.json()["login_enabled"] is True
    assert api.auth_admin.logins == [(target, False), (target, True)]
    r = await api.client.post(f"/v1/admin/users/{superuser_id}/login", json={"enabled": False}, headers=headers)
    assert r.status_code == 409 and r.json()["error_code"] == "cannot_disable_superuser"


GOOD_KEY = "sk-proj-" + "a" * 40 + "Wxyz"


def _openai(request: httpx.Request) -> httpx.Response:
    ok = request.headers["authorization"] == f"Bearer {GOOD_KEY}"
    return httpx.Response(200 if ok else 401, json={"data": []} if ok else {"error": {"message": "bad key"}})


@pytest.fixture
async def oapi(settings: Settings, crypto: Crypto, dsn: str) -> AsyncIterator[tuple[Harness, Any]]:
    pool = await create_pool(settings.database_url.get_secret_value(), max_size=4)
    async with httpx.AsyncClient(transport=httpx.MockTransport(_openai)) as http:
        app = create_app(settings, pool=pool, queue=FakeQueue(), auth_admin=FakeAuthAdmin(), crypto=crypto, http=http)
        async with app.router.lifespan_context(app):
            transport = httpx.ASGITransport(app=app, raise_app_exceptions=False)
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                yield Harness(client, FakeQueue(), FakeAuthAdmin(), crypto, dsn), pool
    await pool.close()


async def test_superuser_sets_the_openai_key_and_workers_use_it(
    oapi: tuple[Harness, Any], seed: Seed, superuser_id: UUID, superuser: psycopg.Connection, settings: Settings
) -> None:
    h, pool = oapi
    me = auth(superuser_id)
    assert (await h.client.get("/v1/admin/openai-key", headers=me)).json() is None

    r = await h.client.put("/v1/admin/openai-key", json={"api_key": "sk-proj-" + "b" * 40}, headers=me)
    assert r.status_code == 422 and r.json()["error_code"] == "openai_key_rejected"  # checked before saving
    r = await h.client.put("/v1/admin/openai-key", json={"api_key": GOOD_KEY}, headers=me)
    assert r.status_code == 200, r.text
    assert r.json()["key_last4"] == "Wxyz" and GOOD_KEY not in r.text
    assert (await h.client.get("/v1/admin/openai-key", headers=me)).json()["key_last4"] == "Wxyz"

    stored = superuser.execute("select ciphertext from public.platform_secrets").fetchone()
    assert stored is not None and GOOD_KEY.encode() not in bytes(stored[0])  # encrypted at rest

    # The model client prefers the saved key over the server file.
    from_file = settings.model_copy(update={"openai_api_key": SecretStr("sk-from-file")})
    llm = LlmClient(httpx.AsyncClient(), from_file, RateLimiter(None), h.crypto)
    async with as_worker(pool, seed.a.id) as conn:
        assert await llm._api_key(conn) == GOOD_KEY

    assert (await h.client.delete("/v1/admin/openai-key", headers=me)).status_code == 204
    llm = LlmClient(httpx.AsyncClient(), from_file, RateLimiter(None), h.crypto)
    async with as_worker(pool, seed.a.id) as conn:
        assert await llm._api_key(conn) == "sk-from-file"  # cleared: back to the file


async def test_only_superusers_touch_the_openai_key(api: Harness, seed: Seed) -> None:
    owner = auth(seed.a.users["owner"], seed.a.id, "owner")
    for method in ("GET", "PUT", "DELETE"):
        r = await api.client.request(method, "/v1/admin/openai-key", headers=owner, json={"api_key": GOOD_KEY})
        assert r.status_code == 403 and r.json()["error_code"] == "not_platform_admin", method


async def test_superuser_logs_in_as_a_workspace_and_out_again(
    api: Harness, seed: Seed, superuser_id: UUID, superuser: psycopg.Connection
) -> None:
    owner = auth(seed.a.users["owner"], seed.a.id, "owner")
    r = await api.client.post(f"/v1/admin/tenants/{seed.b.id}/log-in-as", headers=owner)
    assert r.status_code == 403 and api.auth_admin.log_ins == []

    headers = auth(superuser_id)
    r = await api.client.post(f"/v1/admin/tenants/{seed.b.id}/log-in-as", headers=headers)
    assert r.status_code == 204, r.text
    assert api.auth_admin.log_ins == [(superuser_id, seed.b.id)]
    audit = superuser.execute(
        "select action from public.platform_audit where actor_user_id = %s and target_tenant_id = %s",
        [superuser_id, seed.b.id],
    ).fetchall()
    assert ("workspace.logged_in_as",) in audit

    # The refreshed token (from the hook) acts inside the workspace with owner rights.
    inside = auth(superuser_id, seed.b.id, "owner", extra={"impersonating": True})
    me = (await api.client.get("/v1/me", headers=inside)).json()
    assert me["logged_in_as"] and me["active_tenant_id"] == str(seed.b.id)
    r = await api.client.post("/v1/brief-links", json={"name": "Help"}, headers=inside)
    assert r.status_code == 201, r.text

    r = await api.client.post("/v1/admin/log-in-as/exit", headers=inside)
    assert r.status_code == 204 and api.auth_admin.log_ins[-1] == (superuser_id, None)

    r = await api.client.post(f"/v1/admin/tenants/{uuid4()}/log-in-as", headers=headers)
    assert r.status_code == 404


async def test_log_in_as_ends_when_the_superuser_is_removed(
    api: Harness, seed: Seed, superuser_id: UUID, superuser: psycopg.Connection
) -> None:
    inside = auth(superuser_id, seed.b.id, "owner", extra={"impersonating": True})
    superuser.execute("delete from public.platform_admins where user_id = %s", [superuser_id])
    r = await api.client.post("/v1/brief-links", json={"name": "Help"}, headers=inside)
    assert r.status_code in (403, 404), r.text
