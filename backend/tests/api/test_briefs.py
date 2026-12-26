"""Client links (/brief/<token>) against the real database, with HubSpot replaced by recorded responses."""

from __future__ import annotations

import json
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any
from uuid import UUID

import httpx
import psycopg
import pytest
from pydantic import SecretStr

from app.core.config import Settings
from app.core.crypto import Crypto
from app.db.pool import create_pool
from app.domain.briefs import service
from app.llm.outputs import BriefExample, Finding
from app.main import create_app
from tests.api.conftest import FakeAuthAdmin, FakeQueue, Harness, auth, unique_slug
from tests.rls.conftest import Seed

pytestmark = pytest.mark.anyio

HUBSPOT_CALLS: list[httpx.Request] = []
OPENAI_BODIES: list[dict[str, Any]] = []
PDF = b"%PDF-1.4 catalogue"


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
    if request.url.path == "/v1/responses":
        OPENAI_BODIES.append(json.loads(request.content))
        answer = {
            "subject": "Organic spices",
            "body": "Hello, we export organic spices. Could I send our catalogue?",
            "findings": [{"fact": "Foodco sells organic food in the UK.", "source": "https://foodco.example/about"}],
        }
        return httpx.Response(
            200,
            json={
                "model": "gpt-5.5",
                "output": [
                    {"type": "web_search_call", "status": "completed"},
                    {"type": "message", "content": [{"type": "output_text", "text": json.dumps(answer)}]},
                ],
                "usage": {"input_tokens": 1200, "output_tokens": 80},
            },
        )
    if request.url.path == "/crm/v4/associations/companies/companies/batch/read":
        # Foodco (buyer) is linked to jindal Home (supplier) and to a company that isn't a supplier.
        return httpx.Response(
            200, json={"results": [{"from": {"id": "1"}, "to": [{"toObjectId": 2}, {"toObjectId": 9}]}]}
        )
    if request.url.path == "/crm/v4/associations/companies/contacts/batch/read":
        return httpx.Response(
            200, json={"results": [{"from": {"id": "1"}, "to": [{"toObjectId": i} for i in (501, 502, 503, 504)]}]}
        )
    if request.url.path == "/crm/v3/objects/contacts/batch/read":
        people = {
            "501": {"email": "ravi@foodco.example", "firstname": "Ravi", "lastname": "Patel", "jobtitle": "Buyer"},
            "503": {"email": "optout@example.com", "hs_email_optout": "true"},
            "504": {"email": "other@example.com"},
            "502": {"email": "", "firstname": "No email"},  # skipped: a buyer needs an address
        }
        ids = [i["id"] for i in json.loads(request.content)["inputs"]]
        return httpx.Response(200, json={"results": [{"id": i, "properties": people[i]} for i in ids]})
    if request.url.path.startswith("/crm/v3/lists/") and request.url.path.endswith("/memberships"):
        members = {
            "20": [{"recordId": "2"}],
            "21": [{"recordId": "1"}],
            "10": [{"recordId": "501"}, {"recordId": "502"}],
        }
        return httpx.Response(200, json={"results": members.get(request.url.path.split("/")[4], [])})
    if request.url.path.startswith("/crm/v3/objects/companies/"):
        cid = request.url.path.rsplit("/", 1)[1]
        props = {
            "1": {"name": "Foodco", "industry": "Food", "country": "UK", "phone": ""},
            "2": {"name": "Jindal Home"},
        }
        return httpx.Response(200, json={"id": cid, "properties": props[cid]})
    if request.url.path == "/crm/v3/lists/search":
        return httpx.Response(
            200,
            json={
                "lists": [
                    {"listId": "10", "name": "Spice importers", "objectTypeId": "0-1"},
                    {"listId": "11", "name": "Company segment", "objectTypeId": "0-2"},
                    {"listId": "20", "name": "US Supplier Prospect", "objectTypeId": "0-2"},
                    {"listId": "21", "name": "Jindal Home - US Buyer Prospects", "objectTypeId": "0-2"},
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


class FakeLlm:
    """Answers with the queued drafts in order and remembers what it was asked."""

    def __init__(self, *drafts: tuple[str, str]) -> None:
        self.drafts = list(drafts)
        self.calls: list[dict[str, Any]] = []

    async def complete(self, pool: Any, tenant_id: Any, **kw: Any) -> Any:
        self.calls.append(kw)
        subject, body = self.drafts.pop(0)
        findings = [Finding(fact="Foodco opened 12 stores in 2026.", source="https://foodco.example/news")]
        return type("R", (), {"output": BriefExample(subject=subject, body=body, findings=findings)})()


@pytest.fixture
async def bapi(settings: Settings, crypto: Crypto, dsn: str) -> AsyncIterator[Harness]:
    service._options_cache.clear()
    service._accounts_cache.clear()
    HUBSPOT_CALLS.clear()
    OPENAI_BODIES.clear()
    pool = await create_pool(settings.database_url.get_secret_value(), max_size=4)
    queue = FakeQueue()
    async with httpx.AsyncClient(transport=httpx.MockTransport(_hubspot)) as http:
        app = create_app(settings, pool=pool, queue=queue, auth_admin=FakeAuthAdmin(), crypto=crypto, http=http)
        async with app.router.lifespan_context(app):
            transport = httpx.ASGITransport(app=app, raise_app_exceptions=False)
            app.state.llm = None  # tests that need the model set a FakeLlm
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                h = Harness(client, queue, FakeAuthAdmin(), crypto, dsn)
                h.app = app  # type: ignore[attr-defined]
                yield h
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
        "buyers": [{"id": "1", "name": "Foodco"}, {"id": "3", "name": "Spice Hub"}],
        "example_for": {"id": "1", "name": "Foodco"},
        "lead_list": {"id": "10", "name": "Spice importers"},
        "prompt": "Introduce the spice range.",
        "example": "Subject: Spice range\n\nHello, we make spice blends.",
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
    # Suppliers and buyers come from HubSpot company lists named "...supplier..." / "...buyer...".
    assert opts["suppliers"] == [{"id": "2", "name": "jindal Home"}]
    assert opts["buyers"] == [{"id": "1", "name": "Foodco", "supplier_ids": ["2"]}]
    assert sum(c.url.path == "/crm/v3/lists/21/memberships" for c in HUBSPOT_CALLS) == 1
    # Independent providers can finish in either order. Every HubSpot call uses this workspace's key.
    assert {r.headers["authorization"] for r in HUBSPOT_CALLS if r.url.host == "api.hubapi.com"} == {
        "Bearer pat-na1-secret-0000"
    }
    assert opts["instantly_accounts"] == ["abbas@send.example", "zara@send.example"]  # active mailboxes only

    r = await bapi.client.post(f"/public/brief/{token}", json=_brief())
    assert r.status_code == 201, r.text
    subs = (await bapi.client.get("/v1/brief-submissions", headers=headers)).json()
    assert len(subs) == 1 and subs[0]["payload"]["supplier"]["name"] == "Jindal Home"
    assert [b["name"] for b in subs[0]["payload"]["buyers"]] == ["Foodco", "Spice Hub"]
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
    for bad in (
        _brief(sender_emails=["not-an-email"]),
        _brief(sender_emails=[]),
        _brief(prompt=""),
        _brief(buyers=[]),
        _brief(example=""),
        {k: v for k, v in _brief().items() if k != "example"},
        _brief(extra="x"),
    ):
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


async def test_example_is_written_from_both_companies_and_the_prompt(bapi: Harness, seed: Seed) -> None:
    headers = await _workspace(bapi, seed, hubspot=True)
    link = (await bapi.client.post("/v1/brief-links", json={"name": "Client"}, headers=headers)).json()
    token = link["url_path"].removeprefix("/brief/")
    llm = FakeLlm(
        ("Spice for Foodco", "Hello, we make spice blends.\n\nBest regards,\nAbbas"),  # sign-off: the guard rejects it
        ("Spice for Foodco", "Hello, we make spice blends. Could I send our catalogue?"),
    )
    bapi.app.state.llm = llm  # type: ignore[attr-defined]
    body = {"supplier_id": "2", "buyer_id": "1", "prompt": "Mention our organic range."}
    r = await bapi.client.post(f"/public/brief/{token}/example", json=body)
    assert r.status_code == 200, r.text
    assert r.json()["findings"] == [
        {"fact": "Foodco opened 12 stores in 2026.", "source": "https://foodco.example/news"}
    ]
    assert r.json()["body"].endswith("catalogue?") and r.json()["prompt_version"] == 6
    assert len(llm.calls) == 2 and "broke these rules" in llm.calls[1]["user"]
    user = llm.calls[0]["user"]
    assert "Mention our organic range." in user and "name: Jindal Home" in user
    assert "industry: Food" in user and "phone" not in user  # empty HubSpot fields are left out
    assert llm.calls[0]["ref_table"] == "brief_links" and llm.calls[0]["ref_id"] == UUID(link["id"])


async def test_example_needs_the_model_and_hubspot(bapi: Harness, seed: Seed) -> None:
    headers = await _workspace(bapi, seed, hubspot=False)
    link = (await bapi.client.post("/v1/brief-links", json={"name": "Client"}, headers=headers)).json()
    url = link["url_path"].replace("/brief/", "/public/brief/") + "/example"
    body = {"supplier_id": "2", "buyer_id": "1", "prompt": "Hi"}
    assert (await bapi.client.post(url, json=body)).json()["error_code"] == "llm_unavailable"
    bapi.app.state.llm = FakeLlm()  # type: ignore[attr-defined]
    assert (await bapi.client.post(url, json=body)).json()["error_code"] == "hubspot_not_connected"


async def _link(h: Harness, seed: Seed) -> tuple[dict[str, str], str]:
    headers = await _workspace(h, seed, hubspot=True)
    link = (await h.client.post("/v1/brief-links", json={"name": "Client"}, headers=headers)).json()
    return headers, link["url_path"].removeprefix("/brief/")


async def test_uploads_are_checked_and_kept_with_the_answer(bapi: Harness, seed: Seed) -> None:
    headers, token = await _link(bapi, seed)
    up = f"/public/brief/{token}/files"
    r = await bapi.client.post(up, params={"name": "notes.exe"}, content=b"MZ\x90 not a pdf")
    assert r.status_code == 422 and r.json()["error_code"] == "brief_file_type"
    r = await bapi.client.post(up, params={"name": "big.pdf"}, content=b"%PDF" + b"x" * (25 * 1024 * 1024))
    assert r.status_code == 422 and r.json()["error_code"] == "brief_file_too_large"
    r = await bapi.client.post(up, params={"name": "../Catalogue.pdf"}, content=PDF)
    assert r.status_code == 201, r.text
    file = r.json()
    assert file["content_type"] == "application/pdf" and file["name"] == ".._Catalogue.pdf"

    # The example reads it...
    llm = FakeLlm(("Spice", "Hello, we make spice blends. Could I send our catalogue?"))
    bapi.app.state.llm = llm  # type: ignore[attr-defined]
    body = {"supplier_id": "2", "buyer_id": "1", "prompt": "Use the catalogue.", "file_ids": [file["id"]]}
    assert (await bapi.client.post(f"/public/brief/{token}/example", json=body)).status_code == 200
    assert llm.calls[0]["files"] == [(".._Catalogue.pdf", "application/pdf", PDF)]
    assert "Attached files: .._Catalogue.pdf" in llm.calls[0]["user"] and llm.calls[0]["web_search"] is False

    # ...and is saved with the answer, downloadable by the workspace.
    assert (
        await bapi.client.post(f"/public/brief/{token}", json=_brief(sender="personal", file_ids=[file["id"]]))
    ).status_code == 201
    sub = (await bapi.client.get("/v1/brief-submissions", headers=headers)).json()[0]
    assert [f["name"] for f in sub["files"]] == [".._Catalogue.pdf"]
    r = await bapi.client.get(f"/v1/brief-files/{file['id']}", headers=headers)
    assert r.status_code == 200 and r.content == PDF and "attachment" in r.headers["content-disposition"]
    other = auth(seed.a.users["owner"], seed.a.id, "owner")  # another workspace sees nothing
    assert (await bapi.client.get(f"/v1/brief-files/{file['id']}", headers=other)).status_code == 404

    # A file can't be reused for a second answer or borrowed by another link.
    r = await bapi.client.post(f"/public/brief/{token}", json=_brief(sender="personal", file_ids=[file["id"]]))
    assert r.status_code == 422 and r.json()["error_code"] == "brief_file_missing"


async def test_research_and_files_go_to_openai_responses(
    bapi: Harness, seed: Seed, settings: Settings, crypto: Crypto
) -> None:
    from app.llm.client import LlmClient
    from app.workers.limits import RateLimiter
    from tests.api.test_generation import FakeRedis

    _, token = await _link(bapi, seed)
    file = (await bapi.client.post(f"/public/brief/{token}/files", params={"name": "c.pdf"}, content=PDF)).json()
    png = b"\x89PNG\r\n logo"
    image = (await bapi.client.post(f"/public/brief/{token}/files", params={"name": "l.png"}, content=png)).json()
    http = bapi.app.state.http  # type: ignore[attr-defined]
    local = settings.model_copy(update={"openai_api_key": SecretStr("sk-test")})
    bapi.app.state.llm = LlmClient(http, local, RateLimiter(FakeRedis()), crypto)  # type: ignore[attr-defined]

    body = {
        "supplier_id": "2",
        "buyer_id": "1",
        "prompt": "Research their new stores.",
        "research": True,
        "file_ids": [file["id"], image["id"]],
    }
    r = await bapi.client.post(f"/public/brief/{token}/example", json=body)
    assert r.status_code == 200, r.text
    assert r.json()["subject"] == "Organic spices" and r.json()["prompt_version"] == 6
    assert r.json()["findings"][0]["source"] == "https://foodco.example/about"
    assert "findings" in sent_schema(OPENAI_BODIES[0])
    sent = OPENAI_BODIES[0]
    assert sent["tools"] == [{"type": "web_search"}] and sent["text"]["format"]["type"] == "json_schema"
    parts = sent["input"][0]["content"]
    assert parts[0]["type"] == "input_text" and "Research on the web: yes" in parts[0]["text"]
    kinds = {p["type"]: p for p in parts[1:]}
    assert kinds["input_file"]["filename"] == "c.pdf"
    assert kinds["input_file"]["file_data"].startswith("data:application/pdf;base64,")
    assert kinds["input_image"]["image_url"].startswith("data:image/png;base64,")


def sent_schema(body: dict[str, Any]) -> dict[str, Any]:
    schema: dict[str, Any] = body["text"]["format"]["schema"]["properties"]
    return schema


async def test_the_client_picks_the_model_from_the_allowed_list(bapi: Harness, seed: Seed, settings: Settings) -> None:
    _, token = await _link(bapi, seed)
    opts = (await bapi.client.get(f"/public/brief/{token}")).json()
    assert opts["models"] == settings.allowed_models and opts["default_model"] == settings.default_writing_model

    llm = FakeLlm(("Spice", "Hello, we make spice blends. Could I send our catalogue?"))
    bapi.app.state.llm = llm  # type: ignore[attr-defined]
    body = {"supplier_id": "2", "buyer_id": "1", "prompt": "Hi", "model": settings.allowed_models[-1]}
    assert (await bapi.client.post(f"/public/brief/{token}/example", json=body)).status_code == 200
    assert llm.calls[0]["model"] == settings.allowed_models[-1]
    r = await bapi.client.post(f"/public/brief/{token}/example", json={**body, "model": "gpt-9-ultra"})
    assert r.status_code == 422 and r.json()["error_code"] == "model_not_allowed" and len(llm.calls) == 1


PNG = b"\x89PNG\r\n banner"


async def test_banners_are_public_images_and_examples_can_be_revised(bapi: Harness, seed: Seed) -> None:
    _, token = await _link(bapi, seed)
    up = f"/public/brief/{token}/files"
    r = await bapi.client.post(up, params={"name": "c.pdf", "purpose": "banner"}, content=PDF)
    assert r.status_code == 422 and r.json()["error_code"] == "banner_not_image"
    banner = (await bapi.client.post(up, params={"name": "Amritsari.png", "purpose": "banner"}, content=PNG)).json()
    catalogue = (await bapi.client.post(up, params={"name": "Catalogue.pdf"}, content=PDF)).json()
    assert banner["purpose"] == "banner" and banner["url"].startswith("/api/public/files/")
    assert catalogue["purpose"] == "reference" and catalogue["url"] is None

    # The banner is served publicly (email clients fetch it); nothing else is.
    r = await bapi.client.get(banner["url"].removeprefix("/api"))
    assert r.status_code == 200 and r.content == PNG and r.headers["content-type"] == "image/png"
    assert (await bapi.client.get("/public/files/" + "x" * 43)).status_code == 404

    llm = FakeLlm(
        ("Spice", "Hello, we make spice blends. Could I send our catalogue?"),
        ("Spice", "Hello, we make organic spice blends. Could I send our catalogue?"),
    )
    bapi.app.state.llm = llm  # type: ignore[attr-defined]
    body = {
        "supplier_id": "2",
        "buyer_id": "1",
        "prompt": "Use the banner.",
        "file_ids": [banner["id"], catalogue["id"]],
    }
    assert (await bapi.client.post(f"/public/brief/{token}/example", json=body)).status_code == 200
    first = llm.calls[0]["user"]
    assert "Amritsari.png (banner image" in first and "Catalogue.pdf (read it" in first
    assert "Revision: none" in first
    assert [f[0] for f in llm.calls[0]["files"]] == ["Amritsari.png", "Catalogue.pdf"]  # the AI still sees the banner

    revise = {**body, "previous": "Subject: Spice\n\nHello, we make spice blends.", "changes": "Mention organic."}
    r = await bapi.client.post(f"/public/brief/{token}/example", json=revise)
    assert r.status_code == 200 and "organic" in r.json()["body"]
    second = llm.calls[1]["user"]
    assert "Hello, we make spice blends." in second and "Mention organic." in second


async def test_files_too_big_for_the_ai_together_are_refused(bapi: Harness, seed: Seed) -> None:
    _, token = await _link(bapi, seed)
    big = b"%PDF" + b"x" * (16 * 1024 * 1024)
    ids = [
        (await bapi.client.post(f"/public/brief/{token}/files", params={"name": f"{i}.pdf"}, content=big)).json()["id"]
        for i in range(2)
    ]
    bapi.app.state.llm = FakeLlm()  # type: ignore[attr-defined]
    body = {"supplier_id": "2", "buyer_id": "1", "prompt": "Hi", "file_ids": ids}
    r = await bapi.client.post(f"/public/brief/{token}/example", json=body)
    assert r.status_code == 422 and r.json()["error_code"] == "files_too_large_for_ai"


async def test_the_client_signature_is_stored_encrypted_never_in_the_answers(
    bapi: Harness, seed: Seed, superuser: psycopg.Connection
) -> None:
    from app.core.crypto import Sealed
    from app.domain.briefs.service import signature_aad

    headers, token = await _link(bapi, seed)
    signature = "Abbas Husain\nHusaina Global Inc.\n+1 312 555 0100"
    body = _brief(sender="personal", signature=signature, banner_position="bottom", versions=["v1", "v2"])
    assert (await bapi.client.post(f"/public/brief/{token}", json=body)).status_code == 201
    sub = (await bapi.client.get("/v1/brief-submissions", headers=headers)).json()[0]
    payload = sub["payload"]
    assert payload["has_signature"] is True and "signature" not in payload and "+1 312" not in json.dumps(payload)
    assert payload["banner_position"] == "bottom" and payload["versions"] == ["v1", "v2"]

    row = superuser.execute(
        "select s.tenant_id, s.signature_ciphertext, s.signature_nonce, t.wrapped_dek from public.brief_submissions s"
        " join public.tenants t on t.id = s.tenant_id where s.id = %s",
        [sub["id"]],
    ).fetchone()
    assert row is not None and b"+1 312" not in bytes(row[1])
    plain = bapi.crypto.decrypt(
        bytes(row[3]), Sealed(bytes(row[1]), bytes(row[2])), signature_aad(row[0], UUID(sub["id"]))
    )
    assert plain.decode() == signature


async def test_an_admin_copies_the_client_signature_onto_a_sender(
    bapi: Harness, seed: Seed, superuser: psycopg.Connection
) -> None:
    from app.core.crypto import Sealed
    from app.domain.senders.service import signature_aad

    headers, token = await _link(bapi, seed)
    assert (await bapi.client.post(f"/public/brief/{token}", json=_brief(sender="personal"))).status_code == 201
    signature = "Abbas Husain\nHusaina Global Inc."
    body = _brief(sender="personal", signature=signature)
    assert (await bapi.client.post(f"/public/brief/{token}", json=body)).status_code == 201
    with_sig, without = (await bapi.client.get("/v1/brief-submissions", headers=headers)).json()
    sender = (await bapi.client.post("/v1/sender-identities", json={"display_name": "Abbas"}, headers=headers)).json()

    path = "/v1/brief-submissions/{}/signature-to-sender"
    r = await bapi.client.post(path.format(without["id"]), json={"sender_id": sender["id"]}, headers=headers)
    assert r.status_code == 404 and r.json()["error_code"] == "no_signature"
    r = await bapi.client.post(path.format(with_sig["id"]), json={"sender_id": sender["id"]}, headers=headers)
    assert r.status_code == 200, r.text
    assert r.json()["has_signature"] is True and "Husaina" not in r.text

    row = superuser.execute(
        "select s.tenant_id, s.signature_ciphertext, s.signature_nonce, t.wrapped_dek from public.sender_identities s"
        " join public.tenants t on t.id = s.tenant_id where s.id = %s",
        [sender["id"]],
    ).fetchone()
    assert row is not None
    plain = bapi.crypto.decrypt(
        bytes(row[3]), Sealed(bytes(row[1]), bytes(row[2])), signature_aad(row[0], UUID(sender["id"]))
    )
    assert plain.decode() == signature


async def test_answers_filled_in_the_app_become_a_campaign(
    bapi: Harness, seed: Seed, settings: Settings, superuser: psycopg.Connection, tmp_path: Path
) -> None:
    from app.core.config import app_settings

    https = settings.model_copy(update={"app_url": "https://app.example.com", "imports_dir": str(tmp_path)})
    bapi.app.dependency_overrides[app_settings] = lambda: https  # type: ignore[attr-defined]
    headers = await _workspace(bapi, seed, hubspot=True, instantly=True)
    link = (await bapi.client.post("/v1/brief-links/in-app", headers=headers)).json()
    token = link["url_path"].removeprefix("/brief/")
    listed = (await bapi.client.get("/v1/brief-links", headers=headers)).json()
    assert all(x["id"] != link["id"] for x in listed)  # in-app links stay out of Settings → Client links

    png = b"\x89PNG\r\n\x1a\n" + b"0" * 32
    up = await bapi.client.post(
        f"/public/brief/{token}/files", params={"name": "b.png", "purpose": "banner"}, content=png
    )
    assert up.status_code == 201, up.text
    sig_path = f"/public/brief/{token}/files?name=logo.png&purpose=signature"
    for bad in (b"%PDF-1.4", png + b"x" * 1048576):
        assert (await bapi.client.post(sig_path, content=bad)).status_code == 422
    logo = await bapi.client.post(sig_path, content=png)
    assert logo.status_code == 201, logo.text
    public_path = logo.json()["url"].removeprefix("/api")
    assert (await bapi.client.get(public_path)).status_code == 404
    lookup = "/v1/brief-links/buyer-contacts"
    result = await bapi.client.post(lookup, headers=headers, json={"buyers": ["1", "3"]})
    assert result.status_code == 200, result.text
    contacts = result.json()
    assert [r["email"] for r in contacts] == ["other@example.com", "ravi@foodco.example"]
    assert (await bapi.client.post(lookup, headers=headers, json={"buyers": ["3"]})).json() == []
    assert (await bapi.client.post(f"/public/brief/{token}", json=_brief())).status_code == 422
    body = _brief(
        lead_list=None,
        recipient_keys=[contacts[1]["key"]],
        signature_file_id=logo.json()["id"],
        sender_emails=["abbas@send.example", "zara@send.example"],
        signature="Abbas Husain",
        banner_position="bottom",
        versions=["v1", "v2"],
        file_ids=[up.json()["id"]],
    )
    r = await bapi.client.post(f"/public/brief/{token}", json=body)
    assert r.status_code == 201 and r.json()["id"], r.text
    sid = r.json()["id"]

    member = auth(seed.a.users["member"], seed.a.id, "member")
    path = f"/v1/brief-submissions/{sid}/campaign"
    assert (await bapi.client.post(path, json={"name": "x", "channel": "email"}, headers=member)).status_code == 403
    campaign = {"name": "Jindal US", "channel": "email", "sequence_count": 3}
    assert (await bapi.client.post(lookup, headers=member, json={"buyers": ["1"]})).status_code == 403
    stale = _brief(lead_list=None, buyers=[{"id": "3", "name": "Spice Hub"}], recipient_keys=[contacts[1]["key"]])
    submission = await bapi.client.post(f"/public/brief/{token}", json=stale)
    stale_path = f"/v1/brief-submissions/{submission.json()['id']}/campaign"
    rejected = await bapi.client.post(stale_path, json=campaign, headers=headers)
    assert rejected.status_code == 422 and "stale_recipients" in rejected.text
    for invalid in ([0], [1, 2, 3], [0, 0, 1], [0, 1, 61]):
        r = await bapi.client.post(path, json={**campaign, "sequence_delays": invalid}, headers=headers)
        assert r.status_code == 422
    r = await bapi.client.post(path, json={**campaign, "sequence_delays": [0, 2, 6]}, headers=headers)
    assert r.status_code == 201, r.text
    c = r.json()
    steps = (await bapi.client.get(f"/v1/campaigns/{c['id']}/steps", headers=headers)).json()
    assert [s["delay_days"] for s in steps] == [0, 2, 6]
    assert steps[-1]["angle"].startswith("Breakup")
    assert c["example_instructions"] == "Introduce the spice range." and c["example_versions"] == ["v1", "v2"]
    assert c["example_email"].startswith("Subject: Spice range") and "Jindal Home" in c["offer_summary"]
    assert (await bapi.client.get(public_path)).content == png
    assert superuser.execute("select signature_image_url from public.campaigns where id=%s", [c["id"]]).fetchone() == (
        "https://app.example.com" + logo.json()["url"],
    )
    assert superuser.execute(
        "select signature_image_url from public.sender_identities where id=%s", [c["sender_identity_id"]]
    ).fetchone() == (None,)
    assert c["banner_position"] == "bottom" and c["banner_url"] == "https://app.example.com" + up.json()["url"]
    assert c["cc_email"] == "sales@husainaglobal.com" and c["extra_mailboxes"] == ["zara@send.example"]
    sender = superuser.execute(
        "select instantly_eaccount, signature_ciphertext is not null from public.sender_identities where id = %s",
        [c["sender_identity_id"]],
    ).fetchone()
    assert sender == ("abbas@send.example", True)
    imported = superuser.execute(
        "select original_filename, file_path from public.lead_imports where campaign_id = %s", [c["id"]]
    ).fetchone()
    assert imported is not None and imported[0] == "Selected buyer contacts.csv"
    rows = Path(imported[1]).read_text().splitlines()  # noqa: ASYNC240 - a test reading a tiny file
    assert rows[0].startswith("email,first_name") and rows[1].startswith("ravi@foodco.example,Ravi") and len(rows) == 2
    assert any(j["function"] == "import_leads" for j in bapi.queue.jobs)

    # A new in-app link turns the old one off (its token can't be shown again).
    await bapi.client.post("/v1/brief-links/in-app", headers=headers)
    assert (await bapi.client.get(f"/public/brief/{token}")).status_code == 404
