"""Client links (/brief/<token>) against the real database, with HubSpot replaced by recorded responses."""

from __future__ import annotations

from collections.abc import AsyncIterator
from typing import Any

import httpx
import pytest

from app.core.config import Settings
from app.core.crypto import Crypto
from app.db.pool import create_pool
from app.domain.briefs import service
from app.main import create_app
from tests.api.conftest import FakeAuthAdmin, FakeQueue, Harness, auth, unique_slug
from tests.rls.conftest import Seed

pytestmark = pytest.mark.anyio

HUBSPOT_CALLS: list[httpx.Request] = []


def _hubspot(request: httpx.Request) -> httpx.Response:
    HUBSPOT_CALLS.append(request)
    if request.url.path == "/crm/v3/objects/companies":
        return httpx.Response(
            200,
            json={
                "results": [
                    {"id": "2", "properties": {"name": "jindal Home"}},
                    {"id": "1", "properties": {"name": "Foodco"}},
                ]
            },
        )
    if request.url.path == "/crm/v3/lists/search":
        return httpx.Response(
            200,
            json={
                "lists": [
                    {"listId": "10", "name": "Spice importers", "objectTypeId": "0-1"},
                    {"listId": "11", "name": "Company segment", "objectTypeId": "0-2"},
                ]
            },
        )
    if request.url.path == "/api/v2/accounts":
        if request.url.params.get("starting_after") == "page2":
            return httpx.Response(200, json={"items": [{"email": "broken@send.example", "status": -1}]})
        return httpx.Response(
            200,
            json={
                "items": [{"email": "Zara@send.example", "status": 1}, {"email": "abbas@send.example", "status": 1}],
                "next_starting_after": "page2",
            },
        )
    return httpx.Response(404)


@pytest.fixture
async def bapi(settings: Settings, crypto: Crypto, dsn: str) -> AsyncIterator[Harness]:
    service._options_cache.clear()
    service._accounts_cache.clear()
    HUBSPOT_CALLS.clear()
    pool = await create_pool(settings.database_url.get_secret_value(), max_size=4)
    queue = FakeQueue()
    async with httpx.AsyncClient(transport=httpx.MockTransport(_hubspot)) as http:
        app = create_app(settings, pool=pool, queue=queue, auth_admin=FakeAuthAdmin(), crypto=crypto, http=http)
        async with app.router.lifespan_context(app):
            transport = httpx.ASGITransport(app=app, raise_app_exceptions=False)
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                yield Harness(client, queue, FakeAuthAdmin(), crypto, dsn)
    await pool.close()


async def _workspace(h: Harness, seed: Seed, *, hubspot: bool, instantly: bool = False) -> dict[str, str]:
    r = await h.client.post("/v1/tenants", json={"name": "Husaina", "slug": unique_slug()}, headers=auth(seed.outsider))
    assert r.status_code == 201, r.text
    headers = auth(seed.outsider, r.json()["tenant_id"], "owner")
    if hubspot:
        r = await h.client.put("/v1/integrations/hubspot", json={"api_key": "pat-na1-secret-0000"}, headers=headers)
        assert r.status_code == 200, r.text
    if instantly:
        r = await h.client.put("/v1/integrations/instantly", json={"api_key": "inst-secret-0000"}, headers=headers)
        assert r.status_code == 200, r.text
    return headers


def _brief(**overrides: Any) -> dict[str, Any]:
    return {
        "sender": "instantly",
        "sender_emails": ["abbas@send.example"],
        "cc": "sales@husainaglobal.com",
        "supplier": {"id": "2", "name": "Jindal Home"},
        "buyer": {"id": "1", "name": "Foodco"},
        "lead_list": {"id": "10", "name": "Spice importers"},
        "prompt": "Introduce the spice range.",
        **overrides,
    }


async def test_link_shows_the_workspaces_hubspot_data_and_stores_the_answer(bapi: Harness, seed: Seed) -> None:
    headers = await _workspace(bapi, seed, hubspot=True, instantly=True)
    link = (await bapi.client.post("/v1/brief-links", json={"name": "Jindal"}, headers=headers)).json()
    token = link["url_path"].removeprefix("/brief/")

    opts = (await bapi.client.get(f"/public/brief/{token}")).json()
    assert opts["workspace"] == "Husaina" and opts["hubspot_connected"] is True
    assert [c["name"] for c in opts["companies"]] == ["Foodco", "jindal Home"]  # sorted, any case
    assert opts["lead_lists"] == [{"id": "10", "name": "Spice importers"}]  # contact lists only
    assert HUBSPOT_CALLS[0].headers["authorization"] == "Bearer pat-na1-secret-0000"  # this workspace's key
    assert opts["instantly_accounts"] == ["abbas@send.example", "zara@send.example"]  # active mailboxes only

    r = await bapi.client.post(f"/public/brief/{token}", json=_brief())
    assert r.status_code == 201, r.text
    subs = (await bapi.client.get("/v1/brief-submissions", headers=headers)).json()
    assert len(subs) == 1 and subs[0]["payload"]["supplier"]["name"] == "Jindal Home"
    links = (await bapi.client.get("/v1/brief-links", headers=headers)).json()
    assert links[0]["submissions"] == 1 and "url_path" not in links[0]  # the token is shown only once


async def test_without_hubspot_the_page_says_so(bapi: Harness, seed: Seed) -> None:
    headers = await _workspace(bapi, seed, hubspot=False)
    link = (await bapi.client.post("/v1/brief-links", json={"name": "Client"}, headers=headers)).json()
    opts = (await bapi.client.get(link["url_path"].replace("/brief/", "/public/brief/"))).json()
    assert opts["hubspot_connected"] is False and opts["companies"] == [] and HUBSPOT_CALLS == []
    assert opts["instantly_accounts"] == []


async def test_unknown_or_turned_off_links_are_404(bapi: Harness, seed: Seed) -> None:
    headers = await _workspace(bapi, seed, hubspot=True)
    assert (await bapi.client.get("/public/brief/br_nope")).status_code == 404
    link = (await bapi.client.post("/v1/brief-links", json={"name": "Client"}, headers=headers)).json()
    token = link["url_path"].removeprefix("/brief/")
    assert (await bapi.client.post(f"/v1/brief-links/{link['id']}/revoke", headers=headers)).status_code == 204
    r = await bapi.client.post(f"/public/brief/{token}", json=_brief())
    assert r.status_code == 404 and r.json()["error_code"] == "brief_link_invalid"


async def test_bad_answers_are_rejected(bapi: Harness, seed: Seed) -> None:
    headers = await _workspace(bapi, seed, hubspot=True, instantly=True)
    link = (await bapi.client.post("/v1/brief-links", json={"name": "Client"}, headers=headers)).json()
    token = link["url_path"].removeprefix("/brief/")
    for bad in (_brief(sender_emails=["not-an-email"]), _brief(sender_emails=[]), _brief(prompt=""), _brief(extra="x")):
        assert (await bapi.client.post(f"/public/brief/{token}", json=bad)).status_code == 422


async def test_only_admins_manage_links(bapi: Harness, seed: Seed) -> None:
    member = auth(seed.a.users["member"], seed.a.id, "member")
    assert (await bapi.client.post("/v1/brief-links", json={"name": "x"}, headers=member)).status_code == 403


async def test_typed_instantly_mailboxes_are_checked_against_instantly(bapi: Harness, seed: Seed) -> None:
    headers = await _workspace(bapi, seed, hubspot=True, instantly=True)
    link = (await bapi.client.post("/v1/brief-links", json={"name": "Client"}, headers=headers)).json()
    token = link["url_path"].removeprefix("/brief/")
    check = f"/public/brief/{token}/instantly-account"

    r = await bapi.client.post(check, json={"email": "ZARA@send.example"})
    assert r.status_code == 200 and r.json() == {"email": "zara@send.example", "active": True}
    r = await bapi.client.post(check, json={"email": "broken@send.example"})  # found on the second page
    assert r.status_code == 200 and r.json()["active"] is False
    r = await bapi.client.post(check, json={"email": "nobody@send.example"})
    assert r.status_code == 422 and r.json()["error_code"] == "instantly_account_not_found"

    # Posting straight to the API can't skip the check.
    r = await bapi.client.post(f"/public/brief/{token}", json=_brief(sender_emails=["nobody@send.example"]))
    assert r.status_code == 422 and r.json()["error_code"] == "instantly_account_not_found"
    many = _brief(sender_emails=["Zara@send.example", "abbas@send.example", "zara@send.example"])
    assert (await bapi.client.post(f"/public/brief/{token}", json=many)).status_code == 201
    subs = (await bapi.client.get("/v1/brief-submissions", headers=headers)).json()
    assert subs[0]["payload"]["sender_emails"] == ["zara@send.example", "abbas@send.example"]
    # One account list per minute, however many checks.
    assert sum(c.url.host == "api.instantly.ai" for c in HUBSPOT_CALLS) == 2


async def test_instantly_check_without_instantly_says_so(bapi: Harness, seed: Seed) -> None:
    headers = await _workspace(bapi, seed, hubspot=True)
    link = (await bapi.client.post("/v1/brief-links", json={"name": "Client"}, headers=headers)).json()
    token = link["url_path"].removeprefix("/brief/")
    r = await bapi.client.post(f"/public/brief/{token}/instantly-account", json={"email": "a@b.co"})
    assert r.status_code == 422 and r.json()["error_code"] == "instantly_not_connected"
