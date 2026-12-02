"""Client links: a secret link per client opens /brief/<token> without signing in. The token resolves to its
workspace (hash only), the page lists that workspace's HubSpot companies and contact lists, and what the
client sends is stored for the workspace."""

from __future__ import annotations

import secrets
import time
from typing import Any
from uuid import UUID

import asyncpg
import httpx
import structlog

from app.core.auth import TenantContext
from app.core.crypto import Crypto
from app.core.errors import NotFound, ServiceUnavailable, Unprocessable
from app.db.tenant_tx import as_worker
from app.domain.audit.repo import record
from app.domain.briefs.schemas import (
    BriefIn,
    BriefLinkCreated,
    BriefLinkOut,
    BriefOptions,
    BriefSubmissionOut,
    Choice,
    InstantlyAccountIn,
    InstantlyAccountOut,
)
from app.domain.integrations.secrets import provider_config
from app.domain.webhooks.endpoints import token_hash
from app.providers.http import ProviderError
from app.providers.hubspot import HubSpotClient
from app.providers.instantly import InstantlyClient
from app.workers.context import JobFailed

log = structlog.get_logger()

_LINK_COLUMNS = """l.id, l.name, l.token_prefix, l.revoked_at, l.created_at,
                   (select count(*) from public.brief_submissions s where s.link_id = l.id) as submissions"""
_SUBMISSIONS_PER_HOUR = 20  # per link; a real client sends a handful
_OPTIONS_TTL = 60.0  # seconds; keeps a busy page from hammering HubSpot
_options_cache: dict[UUID, tuple[float, BriefOptions]] = {}
_accounts_cache: dict[UUID, tuple[float, dict[str, int]]] = {}


# ---- workspace side (signed in, admin) ----


async def list_links(conn: asyncpg.Connection) -> list[BriefLinkOut]:
    rows = await conn.fetch(f"select {_LINK_COLUMNS} from public.brief_links l order by l.created_at desc")
    return [BriefLinkOut(**dict(r)) for r in rows]


async def create_link(conn: asyncpg.Connection, ctx: TenantContext, name: str) -> BriefLinkCreated:
    token = f"br_{secrets.token_urlsafe(32)}"
    row = await conn.fetchrow(
        """
        with l as (
          insert into public.brief_links (name, token_hash, token_prefix, created_by) values ($1, $2, $3, $4)
          returning id, name, token_prefix, revoked_at, created_at
        )
        select l.*, 0::bigint as submissions from l
        """,
        name.strip(),
        token_hash(token),
        token[:10],
        ctx.principal.user_id,
    )
    assert row is not None
    await record(conn, ctx, "brief_link.created", target_table="brief_links", target_id=row["id"], diff={"name": name})
    return BriefLinkCreated(**dict(row), url_path=f"/brief/{token}")


async def revoke_link(conn: asyncpg.Connection, ctx: TenantContext, link_id: UUID) -> None:
    row = await conn.fetchrow(
        "update public.brief_links set revoked_at = now() where id = $1 and revoked_at is null returning id", link_id
    )
    if row is None:
        raise NotFound("That link doesn't exist or is already turned off.")
    await record(conn, ctx, "brief_link.revoked", target_table="brief_links", target_id=link_id)


async def list_submissions(conn: asyncpg.Connection, link_id: UUID | None) -> list[BriefSubmissionOut]:
    rows = await conn.fetch(
        """
        select id, link_id, payload, created_at from public.brief_submissions
         where $1::uuid is null or link_id = $1 order by created_at desc limit 100
        """,
        link_id,
    )
    return [BriefSubmissionOut(**dict(r)) for r in rows]


# ---- public side (the client's link, no sign-in) ----


async def _resolve(pool: asyncpg.Pool, token: str) -> tuple[UUID, UUID, str]:
    async with as_worker(pool, None) as conn:
        row = await conn.fetchrow(
            "select link_id, tenant_id, tenant_name from app.resolve_brief_token($1)", token_hash(token)
        )
    if row is None:
        log.warning("brief.unknown_token", token_prefix=token[:10])
        raise NotFound("This link isn't valid or has been turned off. Ask for a new one.", code="brief_link_invalid")
    structlog.contextvars.bind_contextvars(tenant_id=str(row["tenant_id"]))
    return row["link_id"], row["tenant_id"], row["tenant_name"]


async def options(pool: asyncpg.Pool, crypto: Crypto, http: httpx.AsyncClient, token: str) -> BriefOptions:
    _, tenant_id, workspace = await _resolve(pool, token)
    cached = _options_cache.get(tenant_id)
    if cached and time.monotonic() - cached[0] < _OPTIONS_TTL:
        return cached[1]
    configs: dict[str, dict[str, Any]] = {}
    async with as_worker(pool, tenant_id) as conn:
        for provider in ("hubspot", "instantly"):
            try:
                configs[provider] = await provider_config(conn, crypto, tenant_id, provider)
            except JobFailed:
                pass  # not connected: the page says so (HubSpot) or falls back to typing (Instantly)
    companies: list[dict[str, str]] = []
    lists: list[dict[str, str]] = []
    if "hubspot" in configs:
        client = HubSpotClient(http, configs["hubspot"]["api_key"])
        try:
            companies, lists = await client.companies(), await client.contact_lists()
        except ProviderError as exc:
            log.error("brief.hubspot_failed", status=exc.status, retryable=exc.retryable, error_code="hubspot_failed")
            raise ServiceUnavailable(
                "HubSpot didn't answer. Try again in a minute.", code="hubspot_unavailable"
            ) from exc
    mailboxes: list[str] = []
    if "instantly" in configs:
        try:
            accounts = await _accounts(http, tenant_id, configs["instantly"]["api_key"])
            mailboxes = sorted(e for e, st in accounts.items() if st == 1)
        except ProviderError as exc:
            # The client can still type the mailbox, so this doesn't block the page.
            log.warning("brief.instantly_failed", status=exc.status, error_code="instantly_accounts_failed")
    result = BriefOptions(
        workspace=workspace,
        hubspot_connected="hubspot" in configs,
        companies=[Choice(**c) for c in companies],
        lead_lists=[Choice(**x) for x in lists],
        instantly_accounts=mailboxes,
        gmail_accounts=[],
    )
    _options_cache[tenant_id] = (time.monotonic(), result)
    return result


async def _accounts(http: httpx.AsyncClient, tenant_id: UUID, api_key: str) -> dict[str, int]:
    cached = _accounts_cache.get(tenant_id)
    if cached and time.monotonic() - cached[0] < _OPTIONS_TTL:
        return cached[1]
    accounts = await InstantlyClient(http, api_key).accounts()
    _accounts_cache[tenant_id] = (time.monotonic(), accounts)
    return accounts


async def _instantly_accounts(
    pool: asyncpg.Pool, crypto: Crypto, http: httpx.AsyncClient, tenant_id: UUID
) -> dict[str, int]:
    try:
        async with as_worker(pool, tenant_id) as conn:
            config = await provider_config(conn, crypto, tenant_id, "instantly")
    except JobFailed as exc:
        raise Unprocessable("Instantly isn't connected to this workspace yet.", code="instantly_not_connected") from exc
    try:
        return await _accounts(http, tenant_id, config["api_key"])
    except ProviderError as exc:
        log.warning("brief.instantly_failed", status=exc.status, error_code="instantly_accounts_failed")
        if exc.status in (401, 403):
            raise Unprocessable(
                "The Instantly key can't read email accounts. It needs the accounts:read scope.",
                code="instantly_key_scope",
            ) from exc
        raise ServiceUnavailable(
            "Instantly didn't answer. Try again in a minute.", code="instantly_unavailable"
        ) from exc


def _match(accounts: dict[str, int], email: str) -> str:
    email = email.strip().lower()
    if email not in accounts:
        raise Unprocessable(f"{email} isn't an email account in Instantly.", code="instantly_account_not_found")
    return email


async def check_instantly_account(
    pool: asyncpg.Pool, crypto: Crypto, http: httpx.AsyncClient, token: str, body: InstantlyAccountIn
) -> InstantlyAccountOut:
    _, tenant_id, _ = await _resolve(pool, token)
    accounts = await _instantly_accounts(pool, crypto, http, tenant_id)
    email = _match(accounts, body.email)
    return InstantlyAccountOut(email=email, active=accounts[email] == 1)


async def submit(pool: asyncpg.Pool, crypto: Crypto, http: httpx.AsyncClient, token: str, body: BriefIn) -> None:
    link_id, tenant_id, _ = await _resolve(pool, token)
    if body.sender == "instantly":  # re-check: the page's check can be skipped by posting directly
        accounts = await _instantly_accounts(pool, crypto, http, tenant_id)
        body.sender_emails = list(dict.fromkeys(_match(accounts, e) for e in body.sender_emails))
    async with as_worker(pool, tenant_id) as conn:
        recent = await conn.fetchval(
            "select count(*) from public.brief_submissions"
            " where link_id = $1 and created_at > now() - interval '1 hour'",
            link_id,
        )
        if recent >= _SUBMISSIONS_PER_HOUR:
            raise Unprocessable("Too many submissions from this link. Try again later.", code="brief_rate_limited")
        await conn.execute(
            "insert into public.brief_submissions (link_id, payload) values ($1, $2)",
            link_id,
            body.model_dump(mode="json"),
        )
    log.info("brief.submitted", link_id=str(link_id))
