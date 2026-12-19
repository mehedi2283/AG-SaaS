"""Campaign settings and their sequence (one row per step, each with its own angle)."""

from __future__ import annotations

import json
from collections.abc import AsyncIterator
from typing import Any
from uuid import UUID

import asyncpg

from app.core.auth import ROLE_RANK, TenantContext
from app.core.config import Settings
from app.core.crypto import Crypto, aad
from app.core.errors import Conflict, Forbidden, NotFound, ServiceUnavailable, Unprocessable
from app.db.tenant_tx import as_worker
from app.domain.audit.repo import record
from app.domain.billing.service import ensure_access
from app.domain.briefs.service import _example_events, _ExampleJob, _open_example
from app.domain.campaigns import repo
from app.domain.campaigns.schemas import (
    CampaignCounts,
    CampaignExampleIn,
    CampaignIn,
    CampaignOut,
    CampaignUpdate,
    Channel,
    StepOut,
    StepsIn,
)
from app.domain.generation.jobs import lead_context
from app.domain.integrations.schemas import CalendlyConfig
from app.domain.tenants.service import resolve_ai_settings
from app.llm.client import LlmClient
from app.llm.prompts import ensure_prompt
from app.queue import QUEUE_SYNC, JobQueue

# The angles the n8n workflows used (docs/status.md), as the starting sequence for a new campaign.
DEFAULT_STEPS: dict[Channel, list[tuple[int, str]]] = {
    "email": [
        (0, "Hook: name a problem this buyer likely has and how the sender solves it. Soft call to action."),
        (3, "Case study: one concrete result for a similar company."),
        (4, "Market trend: a shift in the buyer's market and why it matters now."),
        (5, "Resource offer: offer a useful resource (catalogue, price list, samples) in words, no link."),
        (7, "Breakup: short, polite last note; leave the door open."),
    ],
    "linkedin": [
        (0, "Connection request: short and specific, why connecting makes sense (max 200 characters)."),
        (2, "Thanks for connecting; one relevant observation about their company."),
        (4, "Case study: one concrete result for a similar company."),
        (5, "Resource offer: offer a useful resource in words, no link."),
        (7, "Breakup: short, polite last note."),
    ],
}
FALLBACK_ANGLE = "Follow-up: a new, relevant reason to reply, without repeating earlier messages."
# After launch, Instantly/HeyReach hold the schedule and sequence, so only these may still change here.
EDITABLE_AFTER_LAUNCH = {
    "name",
    "report_emails",
    "attachment_url",
    "banner_url",
    "banner_position",
    "offer_summary",
    "offer_details",
    "owner_company",
    "owner_name",
    "client_email",
    "calendly",  # used for replies, which Gazi still sends itself
    "example_instructions",
    "example_email",
    "example_versions",
}


def calendly_aad(tenant_id: UUID, campaign_id: UUID) -> bytes:
    return aad(tenant_id, f"campaign_calendly:{campaign_id}")


async def _save_calendly(
    conn: asyncpg.Connection, ctx: TenantContext, crypto: Crypto, campaign_id: UUID, config: CalendlyConfig | None
) -> None:
    """This campaign's own Calendly link + token, envelope-encrypted with the workspace key (admins only)."""
    if ROLE_RANK[ctx.role] < ROLE_RANK["admin"]:
        raise Forbidden("Only admins can set a campaign's Calendly.", code="insufficient_role")
    if config is None:
        await conn.execute(
            "update public.campaigns set calendly_ciphertext = null, calendly_nonce = null, calendly_last4 = null"
            " where id = $1",
            campaign_id,
        )
        return
    dek = await conn.fetchval("select wrapped_dek from app.current_tenant_dek()")
    if dek is None:
        raise Forbidden("Only admins can set a campaign's Calendly.", code="insufficient_role")
    token = config.api_token.get_secret_value()
    plain = json.dumps({"booking_url": str(config.booking_url), "api_token": token}).encode()
    sealed = crypto.encrypt(dek, plain, calendly_aad(ctx.tenant_id, campaign_id))
    await conn.execute(
        "update public.campaigns set calendly_ciphertext = $2, calendly_nonce = $3, calendly_last4 = $4 where id = $1",
        campaign_id,
        sealed.ciphertext,
        sealed.nonce,
        token[-4:],
    )


def default_steps(channel: Channel, count: int) -> list[tuple[int, int, str]]:
    base = DEFAULT_STEPS[channel]
    steps = []
    for n in range(1, count + 1):
        delay, angle = base[n - 1] if n <= len(base) else (5, FALLBACK_ANGLE)
        steps.append((n, delay if n > 1 else 0, angle))
    # The breakup angle belongs on the last step, whatever the length.
    if 1 < count < len(base):
        steps[-1] = (count, steps[-1][1], base[-1][1])
    return steps


def _out(row: asyncpg.Record) -> CampaignOut:
    data = dict(row)
    counts = CampaignCounts(**{k: data.pop(k) for k in repo.COUNT_KEYS})
    return CampaignOut(**data, counts=counts)


def _plain(values: dict[str, Any]) -> dict[str, Any]:
    for key in ("attachment_url", "banner_url"):
        if values.get(key) is not None:
            values[key] = str(values[key])
    return values


async def list_campaigns(conn: asyncpg.Connection) -> list[CampaignOut]:
    return [_out(r) for r in await repo.list_campaigns(conn)]


async def get_campaign(conn: asyncpg.Connection, campaign_id: UUID) -> CampaignOut:
    row = await repo.get_campaign(conn, campaign_id)
    if row is None:
        raise NotFound("There's no such campaign.", code="campaign_not_found")
    return _out(row)


async def create_campaign(
    conn: asyncpg.Connection, ctx: TenantContext, crypto: Crypto, body: CampaignIn
) -> CampaignOut:
    values = _plain(body.model_dump(exclude={"sequence_count", "calendly"}))
    if values["sender_identity_id"] is None:
        values["sender_identity_id"] = await conn.fetchval(
            "select id from public.sender_identities where is_default limit 1"
        )
    values["created_by"] = ctx.principal.user_id
    async with conn.transaction():
        campaign_id = await repo.insert_campaign(conn, values)
        await repo.replace_steps(conn, campaign_id, default_steps(body.channel, body.sequence_count))
        if body.calendly is not None:
            await _save_calendly(conn, ctx, crypto, campaign_id, body.calendly)
    await record(
        conn,
        ctx,
        "campaign.created",
        target_table="campaigns",
        target_id=campaign_id,
        diff={"channel": body.channel, "steps": body.sequence_count},
    )
    return await get_campaign(conn, campaign_id)


async def update_campaign(
    conn: asyncpg.Connection, ctx: TenantContext, crypto: Crypto, campaign_id: UUID, body: CampaignUpdate
) -> CampaignOut:
    current = await get_campaign(conn, campaign_id)
    changes = _plain(body.model_dump(exclude_unset=True))
    calendly_changed = "calendly" in changes
    changes.pop("calendly", None)
    if current.launch_status != "not_launched" and set(changes) - EDITABLE_AFTER_LAUNCH:
        raise Conflict(
            "This campaign is already launched; its schedule and sender live in Instantly/HeyReach now.",
            code="campaign_launched",
        )
    send_from, send_to = changes.get("send_from", current.send_from), changes.get("send_to", current.send_to)
    if send_from >= send_to:
        raise Unprocessable("The sending window must start before it ends.", code="bad_send_window")
    if changes and not await repo.update_campaign(conn, campaign_id, changes):
        raise Forbidden("You need the member role or higher to change campaigns.", code="insufficient_role")
    if calendly_changed:
        await _save_calendly(conn, ctx, crypto, campaign_id, body.calendly)
    await record(
        conn,
        ctx,
        "campaign.updated",
        target_table="campaigns",
        target_id=campaign_id,
        diff={"fields": sorted(changes) + (["calendly"] if calendly_changed else [])},
    )
    return await get_campaign(conn, campaign_id)


async def get_steps(conn: asyncpg.Connection, campaign_id: UUID) -> list[StepOut]:
    await get_campaign(conn, campaign_id)
    return [StepOut(**dict(r)) for r in await repo.steps(conn, campaign_id)]


async def save_steps(conn: asyncpg.Connection, ctx: TenantContext, campaign_id: UUID, body: StepsIn) -> list[StepOut]:
    current = await get_campaign(conn, campaign_id)
    if current.launch_status != "not_launched":
        raise Conflict("The sequence can't change after launch.", code="campaign_launched")
    written = await conn.fetchval(
        "select exists(select 1 from public.lead_messages where campaign_id = $1 and step > $2)",
        campaign_id,
        len(body.steps),
    )
    if written:
        raise Conflict(
            "Messages are already written for steps you're removing. Delete those leads' messages first.",
            code="steps_in_use",
        )
    await repo.replace_steps(conn, campaign_id, [(s.step, s.delay_days, s.angle) for s in body.steps])
    await record(
        conn,
        ctx,
        "campaign.steps_saved",
        target_table="campaigns",
        target_id=campaign_id,
        diff={"steps": len(body.steps)},
    )
    return await get_steps(conn, campaign_id)


async def delete_campaign(conn: asyncpg.Connection, ctx: TenantContext, campaign_id: UUID) -> None:
    current = await get_campaign(conn, campaign_id)
    if current.launch_status in ("launching", "launched"):
        raise Conflict("Pause and archive a launched campaign instead of deleting it.", code="campaign_launched")
    if not await repo.delete_campaign(conn, campaign_id):
        raise Forbidden("You need the admin role to delete campaigns.", code="insufficient_role")
    await record(conn, ctx, "campaign.deleted", target_table="campaigns", target_id=campaign_id)


async def request_launch(
    conn: asyncpg.Connection, ctx: TenantContext, settings: Settings, queue: JobQueue, campaign_id: UUID
) -> CampaignOut:
    """Check everything a launch needs, then hand it to the sync worker (provider calls never run in the API)."""
    current = await get_campaign(conn, campaign_id)
    if current.launch_status == "launching":
        raise Conflict("This campaign is already launching.", code="campaign_launching")
    await ensure_access(conn, settings)
    provider = "instantly" if current.channel == "email" else "heyreach"
    if not await conn.fetchval("select exists(select 1 from public.integrations where provider = $1)", provider):
        raise Unprocessable(f"Connect {provider.title()} in Settings first.", code=f"{provider}_not_connected")
    sender = await conn.fetchrow(
        "select instantly_eaccount, heyreach_account_id from public.sender_identities where id = $1",
        current.sender_identity_id,
    )
    if sender is None:
        raise Unprocessable("Choose who the campaign sends as.", code="sender_missing")
    if current.channel == "email" and not sender["instantly_eaccount"]:
        raise Unprocessable("The sender needs its Instantly mailbox (Settings, Senders).", code="sender_no_mailbox")
    if current.channel == "linkedin" and not sender["heyreach_account_id"]:
        raise Unprocessable(
            "The sender needs its HeyReach LinkedIn account (Settings, Senders).", code="sender_no_linkedin_account"
        )
    if current.counts.ready == 0:
        raise Conflict("No buyers are ready yet. Write their messages first.", code="nothing_ready")
    stamp = await conn.fetchval("select extract(epoch from now())::bigint")
    await queue.enqueue(
        "launch_campaign", ctx.tenant_id, str(campaign_id), job_id=f"launch:{campaign_id}:{stamp}", queue=QUEUE_SYNC
    )
    await record(
        conn,
        ctx,
        "campaign.launch_requested",
        target_table="campaigns",
        target_id=campaign_id,
        diff={"ready": current.counts.ready},
    )
    return current


async def request_running(
    conn: asyncpg.Connection, ctx: TenantContext, queue: JobQueue, campaign_id: UUID, *, running: bool
) -> None:
    current = await get_campaign(conn, campaign_id)
    if current.launch_status != "launched":
        raise Conflict("Only a launched campaign can be paused or resumed.", code="campaign_not_launched")
    stamp = await conn.fetchval("select extract(epoch from now())::bigint")
    await queue.enqueue(
        "set_campaign_running",
        ctx.tenant_id,
        str(campaign_id),
        "true" if running else "false",
        job_id=f"run:{campaign_id}:{stamp}",
        queue=QUEUE_SYNC,
    )
    await record(
        conn, ctx, "campaign.resumed" if running else "campaign.paused", target_table="campaigns", target_id=campaign_id
    )


async def example_stream(
    conn: asyncpg.Connection,
    ctx: TenantContext,
    pool: asyncpg.Pool,
    llm: LlmClient | None,
    settings: Settings,
    campaign_id: UUID,
    body: CampaignExampleIn,
) -> AsyncIterator[str]:
    """The campaign's example email, typed out live: the same writer, guards and events as the client page, written
    from the campaign's offer and sender for one of its buyers (or a typical one)."""
    if llm is None:
        raise ServiceUnavailable("Gazi's AI isn't available right now.", code="llm_unavailable")
    campaign = await get_campaign(conn, campaign_id)  # RLS: another workspace's campaign is a 404
    lead = None
    if body.lead_id:
        lead = await conn.fetchrow(
            "select * from public.leads where id = $1 and campaign_id = $2", body.lead_id, campaign_id
        )
        if lead is None:
            raise NotFound("That buyer isn't in this campaign.", code="lead_not_found")
    sender = await conn.fetchrow(
        "select display_name, title, company from public.sender_identities where id = $1", campaign.sender_identity_id
    )
    async with as_worker(pool, ctx.tenant_id) as wconn:
        ai = resolve_ai_settings(await wconn.fetchval("select settings from public.tenants") or {}, settings)
        prompt = await ensure_prompt(wconn, "brief_example", ai.writing_model)
    model = body.model or ai.writing_model
    if model not in settings.allowed_models:
        raise Unprocessable("Choose one of the offered models.", code="model_not_allowed")
    supplier = "\n".join(
        line
        for line in (
            f"Company: {(sender and sender['company']) or campaign.owner_company or 'not given'}",
            f"Sender: {sender['display_name']}, {sender['title'] or ''}".rstrip(", ") if sender else "",
            f"What they sell: {campaign.offer_summary or 'not given'}",
            f"Details and proof: {campaign.offer_details or 'not given'}",
        )
        if line
    )
    if lead is not None:
        buyer = "\n".join(f"{k.removeprefix('lead_')}: {v}" for k, v in lead_context(lead).items() if v)
    else:
        buyer = 'No specific buyer: greet with "Hello," and write it so it fits any buyer this campaign targets.'
    user = prompt.render(
        {
            "instructions": body.prompt.strip(),
            "supplier": supplier,
            "buyer": buyer,
            "attachments": "none",
            "revision": (
                f"Here is the current draft:\n---\n{body.previous.strip()}\n---\nRewrite it with these changes, and"
                f" keep everything else that works: {body.changes.strip()}"
                if body.previous and body.changes
                else "none: write a new email"
            ),
            "research": "yes: search the web as described above" if body.research else "no: use only what is given",
        }
    )
    job = _ExampleJob(campaign_id, ctx.tenant_id, model, prompt, user, body.research, [], ref_table="campaigns")
    first = await _open_example(llm, pool, job, [])
    return _example_events(llm, pool, job, first)
