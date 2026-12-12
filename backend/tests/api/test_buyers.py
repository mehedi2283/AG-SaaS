"""Find buyers against the real database, with OpenAI and HubSpot replaced by recorded responses."""

from __future__ import annotations

import json
from collections.abc import AsyncIterator
from typing import Any
from uuid import UUID

import httpx
import psycopg
import pytest
from pydantic import SecretStr

from app.core.config import Settings
from app.core.crypto import Crypto
from app.db.pool import create_pool
from app.domain.briefs import service as briefs
from app.domain.buyers.jobs import find_buyers
from app.domain.buyers.service import domain_of
from app.llm.client import LlmClient
from app.main import create_app
from app.workers.limits import RateLimiter
from tests.api.conftest import FakeAuthAdmin, FakeQueue, Harness, auth, unique_slug
from tests.api.test_generation import FakeRedis
from tests.rls.conftest import Seed

pytestmark = pytest.mark.anyio

PDF = b"%PDF-1.4 Foodea catalogue"
CALLS: list[httpx.Request] = []
STATE: dict[str, Any] = {}

RESEARCH = {
    "summary": "Found 2 buyers in Illinois. Premier Food Supplies is the strongest first call.",
    "buyers": [
        {
            "company": "Premier Food Supplies",
            "city": "Carol Stream",
            "region": "IL",
            "country": "USA",
            "website": "https://www.premierfoodsupplies.com/about",
            "why": "December 2026 shipment of frozen ready meals and chutneys.",
            "offer_first": "Frozen ready-to-eat meals",
            "priority": "high",
            "contact": "info@premierfoodsupplies.com",
            "sources": ["https://importrecords.example/premier"],
        },
        {
            "company": "Harvest Food Group",
            "city": "Naperville",
            "region": "IL",
            "country": "USA",
            "website": "harvestfoodgroup.com",
            "why": "Sources IQF vegetables globally.",
            "offer_first": "Diced carrot, potato and tomato",
            "priority": "medium",
            "contact": "630-821-4000",
            "sources": ["https://harvestfoodgroup.com"],
        },
        {  # repeated by the model: kept once
            "company": "premier food supplies",
            "city": "",
            "region": "",
            "country": "",
            "website": "",
            "why": "dup",
            "offer_first": "",
            "priority": "low",
            "contact": "",
            "sources": [],
        },
    ],
}


def _providers(request: httpx.Request) -> httpx.Response:
    CALLS.append(request)
    path = request.url.path
    if request.url.host == "api.openai.com":
        if request.method == "POST" and path == "/v1/responses":
            return httpx.Response(200, json={"id": "resp_1", "status": "queued"})
        if path == "/v1/responses/resp_1/cancel":
            return httpx.Response(200, json={"id": "resp_1", "status": "cancelled"})
        if path == "/v1/responses/resp_1":
            if not STATE.get("finished"):
                return httpx.Response(200, json={"id": "resp_1", "status": "in_progress"})
            message = {"type": "message", "content": [{"type": "output_text", "text": json.dumps(RESEARCH)}]}
            return httpx.Response(
                200,
                json={
                    "id": "resp_1",
                    "status": "completed",
                    "model": "gpt-5.5",
                    "output": [{"type": "web_search_call", "status": "completed"}, message],
                    "usage": {"input_tokens": 40000, "output_tokens": 6000},
                },
            )
    if path == "/crm/v3/objects/companies":
        return httpx.Response(
            200,
            json={
                "results": [{"id": "2", "properties": {"name": "Foodea"}}, {"id": "7", "properties": {"name": "Asli"}}]
            },
        )
    if path == "/crm/v3/lists/search":
        return httpx.Response(
            200, json={"lists": [{"listId": "20", "name": "US Supplier Prospect", "objectTypeId": "0-2"}]}
        )
    if path == "/crm/v3/lists/20/memberships":
        return httpx.Response(200, json={"results": [{"recordId": "2"}]})
    if path == "/crm/v3/objects/companies/2":
        return httpx.Response(200, json={"id": "2", "properties": {"name": "Foodea", "industry": "Frozen food"}})
    if path == "/crm/v3/objects/companies/search":
        return httpx.Response(
            200, json={"results": [{"id": "900", "properties": {"domain": "premierfoodsupplies.com"}}]}
        )
    if path == "/crm/v3/objects/companies/batch/create":
        inputs = json.loads(request.content)["inputs"]
        results = [{"id": str(500 + i), "properties": {"name": x["properties"]["name"]}} for i, x in enumerate(inputs)]
        return httpx.Response(201, json={"results": results})
    if path == "/crm/v3/lists" and request.method == "POST":
        return httpx.Response(200, json={"list": {"listId": "77", "name": json.loads(request.content)["name"]}})
    if path == "/crm/v3/lists/77/memberships/add":
        return httpx.Response(200, json={"recordIdsAdded": json.loads(request.content)})
    return httpx.Response(404)


@pytest.fixture
async def fapi(settings: Settings, crypto: Crypto, dsn: str) -> AsyncIterator[tuple[Harness, Any, Any]]:
    CALLS.clear()
    STATE.clear()
    briefs._options_cache.clear()
    pool = await create_pool(settings.database_url.get_secret_value(), max_size=4)
    queue = FakeQueue()
    async with httpx.AsyncClient(transport=httpx.MockTransport(_providers)) as http:
        app = create_app(settings, pool=pool, queue=queue, auth_admin=FakeAuthAdmin(), crypto=crypto, http=http)
        async with app.router.lifespan_context(app):
            transport = httpx.ASGITransport(app=app, raise_app_exceptions=False)
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                local = settings.model_copy(update={"openai_api_key": SecretStr("sk-test")})
                ctx = {
                    "pool": pool,
                    "queue": queue,
                    "settings": local,
                    "crypto": crypto,
                    "http": http,
                    "llm": LlmClient(http, local, RateLimiter(FakeRedis()), crypto),
                    "job_id": "test-job",
                }
                app.state.llm = ctx["llm"]  # stop/delete cancel the research at OpenAI through it
                yield Harness(client, queue, FakeAuthAdmin(), crypto, dsn), ctx, pool
    await pool.close()


async def _workspace(h: Harness, seed: Seed) -> tuple[dict[str, str], UUID]:
    r = await h.client.post("/v1/tenants", json={"name": "Husaina", "slug": unique_slug()}, headers=auth(seed.outsider))
    tenant_id = UUID(r.json()["tenant_id"])
    headers = auth(seed.outsider, tenant_id, "owner")
    r = await h.client.put("/v1/integrations/hubspot", json={"api_key": "pat-na1-secret-0000"}, headers=headers)
    assert r.status_code == 200, r.text
    return headers, tenant_id


async def test_research_runs_in_the_background_and_buyers_go_to_hubspot(
    fapi: tuple[Harness, Any, Any], seed: Seed, superuser: psycopg.Connection
) -> None:
    h, ctx, _ = fapi
    headers, tenant_id = await _workspace(h, seed)

    opts = (await h.client.get("/v1/buyer-searches/options", headers=headers)).json()
    assert opts["suppliers"] == [{"id": "2", "name": "Foodea"}]  # the supplier list only

    body = {"supplier": {"id": "2", "name": "Foodea"}, "region": "Illinois and nearby Midwest", "max_results": 30}
    search = (await h.client.post("/v1/buyer-searches", json=body, headers=headers)).json()
    sid = search["id"]
    assert search["status"] == "draft" and search["model"] == "gpt-5.5"
    r = await h.client.post(
        f"/v1/buyer-searches/{sid}/files", params={"name": "Foodea All.pdf"}, content=PDF, headers=headers
    )
    assert r.status_code == 201, r.text
    r = await h.client.post(f"/v1/buyer-searches/{sid}/start", headers=headers)
    assert r.status_code == 202 and r.json()["status"] == "queued"
    job = h.queue.jobs[-1]
    assert job["function"] == "find_buyers" and job["queue"] == "gazi:llm" and job["job_id"] == f"buyers:{sid}"
    assert (await h.client.post(f"/v1/buyer-searches/{sid}/start", headers=headers)).status_code == 422
    r = await h.client.post(f"/v1/buyer-searches/{sid}/files", content=PDF, headers=headers)
    assert r.status_code == 422 and r.json()["error_code"] == "search_started"

    # 1st run: starts the background research with the catalogue and web search, then schedules a poll.
    assert (await find_buyers(ctx, str(tenant_id), sid))["started"] == "resp_1"
    start = next(json.loads(c.content) for c in CALLS if c.method == "POST" and c.url.path == "/v1/responses")
    assert start["background"] is True and start["tools"] == [{"type": "web_search"}]
    assert start["reasoning"] == {"effort": "high"}
    parts = start["input"][0]["content"]
    assert (
        "Region to search: Illinois and nearby Midwest" in parts[0]["text"]
        and "industry: Frozen food" in parts[0]["text"]
    )
    assert parts[1]["type"] == "input_file" and parts[1]["filename"] == "Foodea All.pdf"
    assert h.queue.jobs[-1]["job_id"] == f"buyers:{sid}:poll:0" and h.queue.jobs[-1]["defer"] == 30

    # Still running: poll again later.
    assert (await find_buyers(ctx, str(tenant_id), sid)) == {"polling": 1}
    assert (await h.client.get(f"/v1/buyer-searches/{sid}", headers=headers)).json()["status"] == "researching"

    # Finished: buyers stored (duplicate dropped), usage logged.
    STATE["finished"] = True
    assert (await find_buyers(ctx, str(tenant_id), sid)) == {"buyers": 2}
    done = (await h.client.get(f"/v1/buyer-searches/{sid}", headers=headers)).json()
    assert done["status"] == "done" and done["buyers"] == 2 and done["summary"].startswith("Found 2 buyers")
    assert done["results"][0]["company"] == "Premier Food Supplies" and done["results"][0]["priority"] == "high"
    tokens = superuser.execute(
        "select prompt_tokens from public.usage_logs where ref_table = 'buyer_searches' and ref_id = %s", [sid]
    ).fetchone()
    assert tokens == (40000,)
    assert (await find_buyers(ctx, str(tenant_id), sid)) == {"skipped": "done"}  # a late duplicate does nothing

    # Add both to HubSpot: Premier already exists (by domain), Harvest is created; both go in a new list.
    r = await h.client.post(
        f"/v1/buyer-searches/{sid}/hubspot",
        json={"indexes": [0, 1], "list_name": "Foodea - Illinois Buyer Prospects"},
        headers=headers,
    )
    assert r.status_code == 200, r.text
    assert r.json() == {"list_id": "77", "created": 1, "existing": 1}
    created = next(json.loads(c.content) for c in CALLS if c.url.path.endswith("/batch/create"))
    assert created["inputs"][0]["properties"]["domain"] == "harvestfoodgroup.com"
    added = next(json.loads(c.content) for c in CALLS if c.url.path.endswith("/memberships/add"))
    assert sorted(added) == ["500", "900"]
    assert (await h.client.get(f"/v1/buyer-searches/{sid}", headers=headers)).json()["hubspot_list_id"] == "77"


async def test_research_failure_is_recorded(fapi: tuple[Harness, Any, Any], seed: Seed) -> None:
    h, ctx, _ = fapi
    headers, tenant_id = await _workspace(h, seed)
    body = {"supplier": {"id": "2", "name": "Foodea"}, "region": "Texas"}
    sid = (await h.client.post("/v1/buyer-searches", json=body, headers=headers)).json()["id"]
    await h.client.post(f"/v1/buyer-searches/{sid}/start", headers=headers)
    ctx["llm"] = LlmClient(
        ctx["http"], ctx["settings"].model_copy(update={"openai_api_key": None}), RateLimiter(FakeRedis()), None
    )
    assert (await find_buyers(ctx, str(tenant_id), sid)) == {"failed": "llm_not_configured"}
    failed = (await h.client.get(f"/v1/buyer-searches/{sid}", headers=headers)).json()
    assert failed["status"] == "failed" and failed["error_code"] == "llm_not_configured"


async def test_viewers_cannot_start_searches_and_models_are_checked(fapi: tuple[Harness, Any, Any], seed: Seed) -> None:
    h, _, _ = fapi
    viewer = auth(seed.a.users["viewer"], seed.a.id, "viewer")
    body = {"supplier": {"id": "2", "name": "Foodea"}, "region": "Texas"}
    assert (await h.client.post("/v1/buyer-searches", json=body, headers=viewer)).status_code == 403
    member = auth(seed.a.users["member"], seed.a.id, "member")
    r = await h.client.post("/v1/buyer-searches", json={**body, "model": "gpt-9"}, headers=member)
    assert r.status_code == 422 and r.json()["error_code"] == "model_not_allowed"


def test_domain_of() -> None:
    assert domain_of("https://www.Foo.com/about") == "foo.com"
    assert domain_of("harvestfoodgroup.com") == "harvestfoodgroup.com"
    assert domain_of("") == ""


async def test_client_links_run_their_own_searches(fapi: tuple[Harness, Any, Any], seed: Seed) -> None:
    h, ctx, _ = fapi
    headers, tenant_id = await _workspace(h, seed)
    links = [(await h.client.post("/v1/brief-links", json={"name": n}, headers=headers)).json() for n in ("A", "B")]
    mine, other = (f"/public/brief/{lk['url_path'].removeprefix('/brief/')}/buyer-searches" for lk in links)

    body = {"supplier": {"id": "2", "name": "Foodea"}, "region": "Illinois"}
    r = await h.client.post(mine, json=body)
    assert r.status_code == 201, r.text
    sid = r.json()["id"]
    assert (await h.client.post(f"{mine}/{sid}/files", params={"name": "c.pdf"}, content=PDF)).status_code == 201
    r = await h.client.post(f"{mine}/{sid}/start")
    assert r.status_code == 202 and r.json()["status"] == "queued" and h.queue.jobs[-1]["tenant_id"] == tenant_id

    # Another link sees nothing of it; the workspace sees it in the app.
    assert (await h.client.get(other)).json() == []
    assert (await h.client.get(f"{other}/{sid}")).status_code == 404
    assert (await h.client.post(f"{other}/{sid}/start")).status_code == 404
    assert [s["id"] for s in (await h.client.get(mine)).json()] == [sid]
    assert sid in [s["id"] for s in (await h.client.get("/v1/buyer-searches", headers=headers)).json()]

    # The research and Add to HubSpot work the same from the link.
    STATE["finished"] = True
    await find_buyers(ctx, str(tenant_id), sid)
    await find_buyers(ctx, str(tenant_id), sid)
    assert (await h.client.get(f"{mine}/{sid}")).json()["buyers"] == 2
    r = await h.client.post(f"{mine}/{sid}/hubspot", json={"indexes": [1], "list_name": "Foodea - IL Buyer Prospects"})
    assert r.status_code == 200 and r.json()["list_id"] == "77"


async def test_stop_and_delete(fapi: tuple[Harness, Any, Any], seed: Seed) -> None:
    h, ctx, _ = fapi
    headers, tenant_id = await _workspace(h, seed)
    body = {"supplier": {"id": "2", "name": "Foodea"}, "region": "Illinois"}

    sid = (await h.client.post("/v1/buyer-searches", json=body, headers=headers)).json()["id"]
    r = await h.client.post(f"/v1/buyer-searches/{sid}/stop", headers=headers)
    assert r.status_code == 422 and r.json()["error_code"] == "search_not_running"  # a draft isn't running
    await h.client.post(f"/v1/buyer-searches/{sid}/start", headers=headers)
    await find_buyers(ctx, str(tenant_id), sid)  # research started at OpenAI
    r = await h.client.post(f"/v1/buyer-searches/{sid}/stop", headers=headers)
    assert r.status_code == 200 and r.json()["status"] == "cancelled"
    assert any(c.url.path == "/v1/responses/resp_1/cancel" for c in CALLS)
    assert (await find_buyers(ctx, str(tenant_id), sid)) == {"skipped": "cancelled"}  # the poll chain ends

    assert (await h.client.delete(f"/v1/buyer-searches/{sid}", headers=headers)).status_code == 204
    assert (await h.client.get(f"/v1/buyer-searches/{sid}", headers=headers)).status_code == 404
    assert (await find_buyers(ctx, str(tenant_id), sid)) == {"skipped": "missing"}

    # From a client link: only its own searches.
    links = [(await h.client.post("/v1/brief-links", json={"name": n}, headers=headers)).json() for n in ("A", "B")]
    mine, other = (f"/public/brief/{lk['url_path'].removeprefix('/brief/')}/buyer-searches" for lk in links)
    sid = (await h.client.post(mine, json=body)).json()["id"]
    await h.client.post(f"{mine}/{sid}/start")
    assert (await h.client.post(f"{other}/{sid}/stop")).status_code == 404
    assert (await h.client.delete(f"{other}/{sid}")).status_code == 404
    assert (await h.client.post(f"{mine}/{sid}/stop")).json()["status"] == "cancelled"
    assert (await h.client.delete(f"{mine}/{sid}")).status_code == 204
    assert (await h.client.get(mine)).json() == []
