"""Campaigns, senders, CSV import (upload + the real import job) and duplicate review, against the real database."""

from __future__ import annotations

from collections.abc import AsyncIterator
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from uuid import UUID

import asyncpg
import httpx
import psycopg
import pytest
from fastapi import Depends

from app.api.deps import get_crypto, tenant_db
from app.core.auth import TenantContext, require_role
from app.core.config import Settings
from app.core.crypto import Crypto, Sealed
from app.db.pool import create_pool
from app.domain.campaigns import service
from app.domain.campaigns.schemas import CampaignIn, CampaignOut
from app.domain.leads.importer import import_leads
from app.domain.senders.service import signature_aad
from app.main import create_app
from tests.api.conftest import FakeAuthAdmin, FakeQueue, auth, unique_slug
from tests.rls.conftest import Seed

pytestmark = pytest.mark.anyio

APOLLO_CSV = (
    b"First Name,Last Name,Title,Company,Email,Person Linkedin Url,# Employees,Seniority\n"
    b"Ana,Silva,Head of Buying,Moda SA,ana@moda.pt,https://linkedin.com/in/ana,120,Head\n"
    b"Ben,Ode,Buyer,Retail Co,ben@retail.co,,45,Senior\n"
    b"Bad,Row,,,not-an-email,,,\n"
    b"Ana,Silva,Head of Buying,Moda SA,ANA@moda.pt,,,\n"
)


@dataclass
class LeadsHarness:
    client: httpx.AsyncClient
    queue: FakeQueue
    pool: asyncpg.Pool
    crypto: Crypto
    imports_dir: Path
    app: Any = None  # for tests that swap app.state (e.g. the streaming LLM client)


@pytest.fixture
async def lapi(settings: Settings, crypto: Crypto, tmp_path: Path) -> AsyncIterator[LeadsHarness]:
    local = settings.model_copy(update={"imports_dir": str(tmp_path)})
    pool = await create_pool(local.database_url.get_secret_value(), max_size=4)
    queue = FakeQueue()
    app = create_app(local, pool=pool, queue=queue, auth_admin=FakeAuthAdmin(), crypto=crypto)

    # Seed existing campaigns without requiring a live HubSpot account. Only registered on the test app.
    @app.post("/test/campaigns", status_code=201)
    async def seed_campaign(
        body: CampaignIn,
        ctx: TenantContext = Depends(require_role("member")),
        conn: asyncpg.Connection = Depends(tenant_db),
        crypto: Crypto = Depends(get_crypto),
    ) -> CampaignOut:
        return await service.create_campaign(conn, ctx, crypto, body)

    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app, raise_app_exceptions=False)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            yield LeadsHarness(client, queue, pool, crypto, tmp_path, app)
    await pool.close()


async def workspace(h: LeadsHarness, seed: Seed) -> tuple[UUID, dict[str, str]]:
    r = await h.client.post("/v1/tenants", json={"name": "Foxtrot", "slug": unique_slug()}, headers=auth(seed.outsider))
    assert r.status_code == 201, r.text
    tenant_id = UUID(r.json()["tenant_id"])
    return tenant_id, auth(seed.outsider, tenant_id, "owner")


async def new_campaign(h: LeadsHarness, headers: dict[str, str], **extra: Any) -> dict[str, Any]:
    r = await h.client.post(
        "/test/campaigns", json={"name": "Spring buyers", "channel": "email", **extra}, headers=headers
    )
    assert r.status_code == 201, r.text
    body: dict[str, Any] = r.json()
    return body


async def run_import(h: LeadsHarness, tenant_id: UUID) -> dict[str, Any]:
    job = next(j for j in reversed(h.queue.jobs) if j["function"] == "import_leads")
    result: dict[str, Any] = await import_leads({"pool": h.pool, "job_id": job["job_id"]}, str(tenant_id), *job["args"])
    return result


# ---------------------------------------------------------------------------
# Senders and campaigns
# ---------------------------------------------------------------------------


async def test_sender_signature_is_encrypted(lapi: LeadsHarness, seed: Seed, superuser: psycopg.Connection) -> None:
    tenant_id, headers = await workspace(lapi, seed)
    r = await lapi.client.post(
        "/v1/sender-identities",
        json={
            "display_name": "Rahim Uddin",
            "title": "Export manager",
            "signature": "Rahim Uddin\nExport manager, Gazi Textiles",
            "signature_image_url": "https://cdn.example.com/sig.png",
            "instantly_eaccount": "Rahim@Gazi.example",
            "is_default": True,
        },
        headers=headers,
    )
    assert r.status_code == 201, r.text
    body = r.json()
    assert body["has_signature"] is True and "signature" not in body
    assert body["instantly_eaccount"] == "rahim@gazi.example"
    row = superuser.execute(
        "select s.signature_ciphertext, s.signature_nonce, t.wrapped_dek from public.sender_identities s"
        " join public.tenants t on t.id = s.tenant_id where s.id = %s",
        [body["id"]],
    ).fetchone()
    assert row is not None and b"Rahim" not in row[0]
    plain = lapi.crypto.decrypt(row[2], Sealed(row[0], row[1]), signature_aad(tenant_id, UUID(body["id"])))
    assert plain.decode().startswith("Rahim Uddin")


async def test_campaign_gets_default_sequence_and_sender(lapi: LeadsHarness, seed: Seed) -> None:
    _, headers = await workspace(lapi, seed)
    sender = (
        await lapi.client.post(
            "/v1/sender-identities", json={"display_name": "Sam", "is_default": True}, headers=headers
        )
    ).json()
    campaign = await new_campaign(lapi, headers, sequence_count=3, timezone="Asia/Dhaka")
    assert campaign["sender_identity_id"] == sender["id"] and campaign["sequence_count"] == 3
    steps = (await lapi.client.get(f"/v1/campaigns/{campaign['id']}/steps", headers=headers)).json()
    assert [s["delay_days"] for s in steps] == [0, 3, 4]
    assert steps[-1]["angle"].startswith("Breakup")

    r = await lapi.client.put(
        f"/v1/campaigns/{campaign['id']}/steps",
        json={"steps": [{"step": 1, "delay_days": 0, "angle": "Hook"}, {"step": 2, "delay_days": 0, "angle": "x"}]},
        headers=headers,
    )
    assert r.status_code == 422  # later steps need a delay

    r = await lapi.client.post(
        "/test/campaigns", json={"name": "x", "channel": "email", "timezone": "Mars/Base"}, headers=headers
    )
    assert r.status_code == 422


async def test_campaign_builder_fields_and_its_own_calendly(lapi: LeadsHarness, seed: Seed) -> None:
    from app.db.tenant_tx import as_worker
    from app.domain.replies.jobs import campaign_calendly_url

    tenant_id, headers = await workspace(lapi, seed)
    calendly = {"booking_url": "https://calendly.com/client/intro", "api_token": "cal_secret_9876"}
    campaign = await new_campaign(
        lapi,
        headers,
        stop_on_reply=False,
        open_tracking=True,
        owner_company="Foodea",
        owner_name="Abbas",
        client_email="ops@foodea.example",
        calendly=calendly,
    )
    assert (campaign["stop_on_reply"], campaign["open_tracking"], campaign["link_tracking"]) == (False, True, False)
    assert campaign["owner_company"] == "Foodea" and campaign["client_email"] == "ops@foodea.example"
    assert campaign["calendly_last4"] == "9876" and "cal_secret" not in str(campaign)
    async with as_worker(lapi.pool, tenant_id) as conn:
        assert (
            await campaign_calendly_url(conn, lapi.crypto, tenant_id, UUID(campaign["id"])) == calendly["booking_url"]
        )

    r = await lapi.client.patch(f"/v1/campaigns/{campaign['id']}", json={"calendly": None}, headers=headers)
    assert r.status_code == 200 and r.json()["calendly_last4"] is None
    async with as_worker(lapi.pool, tenant_id) as conn:  # the workspace Calendly applies again
        assert await campaign_calendly_url(conn, lapi.crypto, tenant_id, UUID(campaign["id"])) is None

    # Only admins hold the workspace key that encrypts a Calendly token.
    member = auth(seed.a.users["member"], seed.a.id, "member")
    r = await lapi.client.post(
        "/test/campaigns", json={"name": "x", "channel": "email", "calendly": calendly}, headers=member
    )
    assert r.status_code == 403
    names = [c["name"] for c in (await lapi.client.get("/v1/campaigns", headers=member)).json()]
    assert "x" not in names  # nothing half-created


async def test_manual_creation_is_unavailable(lapi: LeadsHarness, seed: Seed) -> None:
    _, headers = await workspace(lapi, seed)
    r = await lapi.client.post("/v1/campaigns", json={"name": "Manual", "channel": "email"}, headers=headers)
    assert r.status_code == 405


async def test_viewers_cannot_create_campaigns(lapi: LeadsHarness, seed: Seed) -> None:
    r = await lapi.client.post(
        f"/v1/brief-submissions/{seed.a.id}/campaign",
        json={"name": "x", "channel": "email"},
        headers=auth(seed.a.users["viewer"], seed.a.id, "viewer"),
    )
    assert r.status_code == 403


# ---------------------------------------------------------------------------
# CSV import
# ---------------------------------------------------------------------------


async def test_csv_import_end_to_end(lapi: LeadsHarness, seed: Seed, superuser: psycopg.Connection) -> None:
    tenant_id, headers = await workspace(lapi, seed)
    campaign = await new_campaign(lapi, headers)
    r = await lapi.client.post(
        f"/v1/lead-imports?campaign_id={campaign['id']}&filename=apollo-export.csv",
        content=APOLLO_CSV,
        headers={**headers, "content-type": "text/csv"},
    )
    assert r.status_code == 202, r.text
    imp = r.json()
    assert imp["status"] == "uploaded" and imp["original_filename"] == "apollo-export.csv"
    assert lapi.queue.jobs[-1]["job_id"] == f"import:{imp['id']}" and lapi.queue.jobs[-1]["queue"] == "gazi:imports"
    stored = list(lapi.imports_dir.joinpath(str(tenant_id)).iterdir())
    assert len(stored) == 1 and stored[0].read_bytes() == APOLLO_CSV

    result = await run_import(lapi, tenant_id)
    assert result == {"status": "completed_with_errors", "total": 4, "imported": 2, "duplicates": 1, "failed": 1}
    imp = (await lapi.client.get(f"/v1/lead-imports/{imp['id']}", headers=headers)).json()
    assert imp["status"] == "completed_with_errors" and imp["pending_duplicates"] == 1
    assert imp["errors"] == [{"row": 4, "error": "missing or invalid email"}]

    page = (await lapi.client.get(f"/v1/leads?campaign_id={campaign['id']}", headers=headers)).json()
    assert page["total"] == 2
    ana = next(lead for lead in page["items"] if lead["email"] == "ana@moda.pt")
    assert ana["first_name"] == "Ana" and ana["company_size"] == 120 and ana["linkedin_url"].endswith("/ana")

    # Running the job again (reconciler, retry) changes nothing.
    assert (await run_import(lapi, tenant_id)) == {"skipped": "completed_with_errors"}

    # A second campaign gets the same people: they're duplicates for review, not new leads.
    second = await new_campaign(lapi, headers, name="Autumn")
    await lapi.client.post(
        f"/v1/lead-imports?campaign_id={second['id']}",
        content=APOLLO_CSV,
        headers={**headers, "content-type": "text/csv"},
    )
    result = await run_import(lapi, tenant_id)
    assert result["imported"] == 0 and result["duplicates"] == 3
    second_import = (await lapi.client.get(f"/v1/lead-imports?campaign_id={second['id']}", headers=headers)).json()[0]
    dups = (await lapi.client.get(f"/v1/lead-imports/{second_import['id']}/duplicates", headers=headers)).json()
    assert {d["reason"] for d in dups} == {"exists_in_tenant", "repeated_in_file"}
    assert any(d["existing_campaign"] == "Spring buyers" for d in dups)

    r = await lapi.client.post(
        f"/v1/lead-imports/{second_import['id']}/duplicates/resolve",
        json={"resolution": "add_anyway", "all_pending": True},
        headers=headers,
    )
    assert r.status_code == 200, r.text
    # Ana is in the file twice: the second copy can't be added to the same campaign again.
    assert r.json() == {"resolved": 3, "added": 2, "updated": 0, "skipped": 0, "not_possible": 1}
    page = (await lapi.client.get(f"/v1/leads?campaign_id={second['id']}", headers=headers)).json()
    assert page["total"] == 2  # one email appears once per campaign


async def test_upload_rejects_files_without_emails(lapi: LeadsHarness, seed: Seed) -> None:
    _, headers = await workspace(lapi, seed)
    campaign = await new_campaign(lapi, headers)
    r = await lapi.client.post(
        f"/v1/lead-imports?campaign_id={campaign['id']}",
        content=b"Name,Company\nAna,Moda\n",
        headers={**headers, "content-type": "text/csv"},
    )
    assert r.status_code == 422 and r.json()["error_code"] == "no_email_column"
    assert lapi.queue.jobs == [] and not any(lapi.imports_dir.rglob("*.csv"))


async def test_upload_size_limit(lapi: LeadsHarness, seed: Seed, settings: Settings) -> None:
    _, headers = await workspace(lapi, seed)
    campaign = await new_campaign(lapi, headers)
    big = b"Email\n" + b"x@y.co\n" * (settings.max_import_bytes // 7 + 10)
    r = await lapi.client.post(
        f"/v1/lead-imports?campaign_id={campaign['id']}", content=big, headers={**headers, "content-type": "text/csv"}
    )
    assert r.status_code == 413 and not any(lapi.imports_dir.rglob("*.csv"))


async def test_other_tenants_campaign_is_not_found(lapi: LeadsHarness, seed: Seed) -> None:
    _, headers = await workspace(lapi, seed)
    r = await lapi.client.post(
        f"/v1/lead-imports?campaign_id={seed.a.rows['campaigns']}",
        content=APOLLO_CSV,
        headers={**headers, "content-type": "text/csv"},
    )
    assert r.status_code == 404


async def test_banner_link_must_be_https(lapi: LeadsHarness, seed: Seed) -> None:
    headers = auth(seed.a.users["member"], seed.a.id, "member")
    r = await lapi.client.post(
        "/test/campaigns",
        json={"name": "B", "channel": "email", "banner_url": "http://insecure.example/b.png"},
        headers=headers,
    )
    assert r.status_code == 422
    campaign = await new_campaign(lapi, headers, banner_url="https://app.example.com/api/public/files/t")
    assert campaign["banner_url"] == "https://app.example.com/api/public/files/t"


async def test_campaign_example_types_out_live_from_the_offer(
    lapi: LeadsHarness, seed: Seed, settings: Settings, crypto: Crypto, superuser: psycopg.Connection
) -> None:
    from tests.api.test_briefs_stream import GOOD, events, openai, use_llm

    tenant_id, headers = await workspace(lapi, seed)
    campaign = await new_campaign(lapi, headers, offer_summary="Certified organic turmeric", owner_company="Foodea")
    sent: list[tuple[str, dict[str, Any]]] = []
    use_llm(lapi, settings, crypto, openai([GOOD], sent))  # type: ignore[arg-type]
    path = f"/v1/campaigns/{campaign['id']}/example/stream"
    r = await lapi.client.post(path, json={"prompt": "Short and warm."}, headers=headers)
    assert r.status_code == 200 and r.headers["content-type"].startswith("text/event-stream"), r.text
    got = events(r.text)
    assert got[-1]["type"] == "done" and got[-1]["body"] == GOOD["body"]
    user = sent[0][1]["messages"][-1]["content"]
    assert "Certified organic turmeric" in user and "Short and warm." in user and "No specific buyer" in user
    usage = superuser.execute(
        "select ref_table, ref_id from public.usage_logs where tenant_id = %s", [tenant_id]
    ).fetchall()
    assert usage == [("campaigns", UUID(campaign["id"]))]

    versions = ["Subject: A\n\nHello", "Subject: B\n\nHello again"]
    r = await lapi.client.patch(
        f"/v1/campaigns/{campaign['id']}",
        json={"example_versions": versions, "example_email": versions[1], "example_instructions": "Short and warm."},
        headers=headers,
    )
    assert r.status_code == 200 and r.json()["example_versions"] == versions

    viewer = auth(seed.a.users["viewer"], seed.a.id, "viewer")
    assert (await lapi.client.post(path, json={"prompt": "x"}, headers=viewer)).status_code == 403
    other = auth(seed.a.users["owner"], seed.a.id, "owner")  # another workspace: no such campaign
    assert (await lapi.client.post(path, json={"prompt": "x"}, headers=other)).status_code == 404
