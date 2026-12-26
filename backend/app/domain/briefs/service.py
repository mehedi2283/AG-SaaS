"""Client links: a secret link per client opens /brief/<token> without signing in. The token resolves to its
workspace (hash only), the page lists that workspace's HubSpot companies and contact lists, and what the
client sends is stored for the workspace."""

from __future__ import annotations

import asyncio
import json
import secrets
import time
from collections.abc import AsyncGenerator, AsyncIterator
from dataclasses import dataclass
from typing import Any, Literal
from uuid import UUID

import asyncpg
import httpx
import structlog
from arq import Retry
from pydantic import ValidationError

from app.core.auth import TenantContext
from app.core.config import Settings
from app.core.crypto import Crypto, Sealed, aad
from app.core.errors import AppError, NotFound, ServiceUnavailable, Unprocessable
from app.db.tenant_tx import as_worker
from app.domain.audit.repo import record
from app.domain.briefs.schemas import (
    MAX_AI_BYTES,
    MAX_FILE_BYTES,
    BriefFileOut,
    BriefIn,
    BriefLinkCreated,
    BriefLinkOut,
    BriefOptions,
    BriefSubmissionOut,
    BuyerChoice,
    Choice,
    ExampleIn,
    ExampleOut,
    FindingOut,
    InstantlyAccountIn,
    InstantlyAccountOut,
)
from app.domain.integrations.secrets import provider_config
from app.domain.senders import service as senders
from app.domain.senders.schemas import SenderOut, SenderUpdate
from app.domain.tenants.service import resolve_ai_settings
from app.domain.webhooks.endpoints import token_hash
from app.llm.client import LlmClient, StringFieldReader
from app.llm.guards import check_step
from app.llm.outputs import BriefExample
from app.llm.prompts import Prompt, ensure_prompt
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
    rows = await conn.fetch(
        f"select {_LINK_COLUMNS} from public.brief_links l where not l.in_app order by l.created_at desc"
    )
    return [BriefLinkOut(**dict(r)) for r in rows]


async def create_link(
    conn: asyncpg.Connection, ctx: TenantContext, name: str, *, in_app: bool = False
) -> BriefLinkCreated:
    token = f"br_{secrets.token_urlsafe(32)}"
    if in_app:  # one live in-app link per person: the token can't be read back, so a new visit gets a new one
        await conn.execute(
            "update public.brief_links set revoked_at = now() where in_app and created_by = $1 and revoked_at is null",
            ctx.principal.user_id,
        )
    row = await conn.fetchrow(
        """
        with l as (
          insert into public.brief_links (name, token_hash, token_prefix, created_by, in_app)
          values ($1, $2, $3, $4, $5)
          returning id, name, token_prefix, revoked_at, created_at
        )
        select l.*, 0::bigint as submissions from l
        """,
        name.strip(),
        token_hash(token),
        token[:10],
        ctx.principal.user_id,
        in_app,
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
        select s.id, s.link_id, s.payload, s.created_at,
               coalesce((select jsonb_agg(jsonb_build_object('id', f.id, 'name', f.name,
                                 'content_type', f.content_type, 'size_bytes', f.size_bytes, 'purpose', f.purpose,
                                 'url', case when f.public_token is not null
                                             then '/api/public/files/' || f.public_token end) order by f.created_at)
                           from public.brief_files f where f.submission_id = s.id), '[]') as files
          from public.brief_submissions s
         where $1::uuid is null or s.link_id = $1 order by s.created_at desc limit 100
        """,
        link_id,
    )
    return [BriefSubmissionOut(**dict(r)) for r in rows]


def signature_aad(tenant_id: UUID, submission_id: UUID) -> bytes:
    return aad(tenant_id, f"brief_signature:{submission_id}")


async def _save_signature(
    conn: asyncpg.Connection, crypto: Crypto, tenant_id: UUID, submission_id: UUID, signature: str
) -> None:
    """The client's signature, envelope-encrypted with the workspace's data key like sender signatures (rule 2)."""
    wrapped_dek = await conn.fetchval("select wrapped_dek from public.tenants where id = $1", tenant_id)
    sealed = crypto.encrypt(wrapped_dek, signature.encode(), signature_aad(tenant_id, submission_id))
    await conn.execute(
        "update public.brief_submissions set signature_ciphertext = $2, signature_nonce = $3 where id = $1",
        submission_id,
        sealed.ciphertext,
        sealed.nonce,
    )


async def signature_to_sender(
    conn: asyncpg.Connection, ctx: TenantContext, crypto: Crypto, submission_id: UUID, sender_id: UUID
) -> SenderOut:
    """Copy the client's signature onto a sender (admins). Decrypted in memory only, re-encrypted for the sender."""
    row = await conn.fetchrow("select * from app.brief_signature($1)", submission_id)
    if row is None:
        raise NotFound("This answer has no signature.", code="no_signature")
    dek = await conn.fetchval("select wrapped_dek from app.current_tenant_dek()")
    plain = crypto.decrypt(
        dek,
        Sealed(row["signature_ciphertext"], row["signature_nonce"]),
        signature_aad(ctx.tenant_id, submission_id),
    )
    return await senders.update_sender(conn, ctx, crypto, sender_id, SenderUpdate(signature=plain.decode()))


async def get_file(conn: asyncpg.Connection, file_id: UUID) -> tuple[str, str, bytes]:
    """A file saved with an answer (RLS: this workspace, viewer and up). Unsaved uploads aren't listed anywhere."""
    row = await conn.fetchrow(
        "select name, content_type, data from public.brief_files where id = $1 and submission_id is not null", file_id
    )
    if row is None:
        raise NotFound("That file doesn't exist.", code="not_found")
    return row["name"], row["content_type"], bytes(row["data"])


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


async def options(
    pool: asyncpg.Pool, crypto: Crypto, http: httpx.AsyncClient, settings: Settings, token: str
) -> BriefOptions:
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
        ai = resolve_ai_settings(await conn.fetchval("select settings from public.tenants") or {}, settings)
    (companies, suppliers, buyers, lists), mailboxes = await asyncio.gather(
        _audience(http, configs.get("hubspot")), _mailboxes(http, tenant_id, configs.get("instantly"))
    )
    result = BriefOptions(
        workspace=workspace,
        hubspot_connected="hubspot" in configs,
        companies=[Choice(**c) for c in companies],
        suppliers=[Choice(**c) for c in suppliers],
        buyers=[BuyerChoice(**c) for c in buyers],
        lead_lists=[Choice(**x) for x in lists if "unsubscrib" not in x["name"].lower()],
        instantly_accounts=mailboxes,
        gmail_accounts=[],
        models=settings.allowed_models,
        default_model=ai.writing_model,
    )
    # A retry after connecting HubSpot or creating the first list must read the new data.
    if suppliers and buyers and lists:
        _options_cache[tenant_id] = (time.monotonic(), result)
    return result


async def _audience(
    http: httpx.AsyncClient, config: dict[str, Any] | None
) -> tuple[list[dict[str, str]], list[dict[str, str]], list[dict[str, Any]], list[dict[str, str]]]:
    if config is None:
        return [], [], [], []
    client = HubSpotClient(http, config["api_key"])
    try:
        companies, lists, company_lists = await asyncio.gather(
            client.companies(), client.contact_lists(), client.company_lists()
        )
        # Each membership is needed both to choose companies and to label buyers. Read it once per request.
        memberships: dict[str, set[str]] = {}
        suppliers = await _by_list(client, companies, company_lists, "supplier", memberships)
        buyers = await _by_list(client, companies, company_lists, "buyer", memberships)
    except ProviderError as exc:
        log.error("brief.hubspot_failed", status=exc.status, retryable=exc.retryable, error_code="hubspot_failed")
        raise ServiceUnavailable("HubSpot didn't answer. Try again in a minute.", code="hubspot_unavailable") from exc

    links = _suppliers_by_list(memberships, company_lists, suppliers)
    try:
        associations = await client.associated_companies([b["id"] for b in buyers])
        for buyer_id, ids in associations.items():
            links.setdefault(buyer_id, set()).update(ids)
    except ProviderError as exc:
        # The list names still provide labels if the optional associations request fails.
        log.warning("brief.hubspot_associations_failed", status=exc.status, error_code="hubspot_associations")
    supplier_ids = {s["id"] for s in suppliers}
    labelled = [{**b, "supplier_ids": sorted(links.get(b["id"], set()) & supplier_ids)} for b in buyers]
    return companies, suppliers, labelled, lists


async def _mailboxes(http: httpx.AsyncClient, tenant_id: UUID, config: dict[str, Any] | None) -> list[str]:
    if config is None:
        return []
    try:
        accounts = await _accounts(http, tenant_id, config["api_key"])
        return sorted(e for e, st in accounts.items() if st == 1)
    except ProviderError as exc:
        # The client can still type the mailbox.
        log.warning("brief.instantly_failed", status=exc.status, error_code="instantly_accounts_failed")
        return []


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


def supplier_key(name: str) -> str:
    """The short name a supplier goes by: "Foodea / M.K Food Lion Private Limited" -> "foodea"."""
    return name.split("/")[0].strip().lower()


def _suppliers_by_list(
    memberships: dict[str, set[str]], company_lists: list[dict[str, str]], suppliers: list[dict[str, str]]
) -> dict[str, set[str]]:
    """Buyer -> supplier from list names: "Foodea — U.S. Buyer Prospects" holds Foodea's buyers."""
    links: dict[str, set[str]] = {}
    for lst in company_lists:
        name = lst["name"].strip().lower()
        if "buyer" not in name:
            continue
        owners = {s["id"] for s in suppliers if (key := supplier_key(s["name"])) and name.startswith(key)}
        if owners:
            for buyer_id in memberships[lst["id"]]:
                links.setdefault(buyer_id, set()).update(owners)
    return links


async def _by_list(
    client: HubSpotClient,
    companies: list[dict[str, str]],
    company_lists: list[dict[str, str]],
    word: str,
    memberships: dict[str, set[str]] | None = None,
) -> list[dict[str, str]]:
    """Companies in any company list whose name contains `word` (e.g. "US Supplier Prospect"); all if none."""
    if memberships is None:
        memberships = {}
    ids: set[str] = set()
    for lst in company_lists:
        if word in lst["name"].lower():
            key = lst["id"]
            if key not in memberships:
                memberships[key] = await client.list_member_ids(key)
            ids |= memberships[key]
    return [c for c in companies if c["id"] in ids] if ids else companies


async def buyer_contacts(
    pool: asyncpg.Pool, crypto: Crypto, http: httpx.AsyncClient, tenant_id: UUID, buyers: list[str]
) -> list[dict[str, str]]:
    async with as_worker(pool, tenant_id) as conn:
        try:
            config = await provider_config(conn, crypto, tenant_id, "hubspot")
        except JobFailed as exc:
            raise Unprocessable("Connect HubSpot in Settings.", code="hubspot_not_connected") from exc
    try:
        rows = await HubSpotClient(http, config["api_key"]).buyer_contacts(buyers)
    except ProviderError as exc:
        raise ServiceUnavailable(
            "Could not load contacts. Check HubSpot access and try again.", code="hubspot_unavailable"
        ) from exc
    return [{k: r[k] for k in ("key", "email", "firstname", "lastname", "company_ids")} for r in rows.values()]


async def submit(pool: asyncpg.Pool, crypto: Crypto, http: httpx.AsyncClient, token: str, body: BriefIn) -> UUID:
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
        internal = await conn.fetchval("select in_app from public.brief_links where id=$1", link_id)
        if internal:
            if (
                body.lead_list
                or not body.recipient_keys
                or any(not b.id.isdecimal() or len(b.id) > 40 for b in body.buyers)
            ):
                raise Unprocessable("Select individual buyer contacts.", code="invalid_recipients")
        elif not body.lead_list or body.recipient_keys:
            raise Unprocessable("Choose a contact list.", code="invalid_list")
        payload = body.model_dump(mode="json", exclude={"signature"})
        payload["has_signature"] = bool(body.signature and body.signature.strip())
        submission_id: UUID = await conn.fetchval(
            "insert into public.brief_submissions (link_id, payload) values ($1, $2) returning id",
            link_id,
            payload,
        )
        if payload["has_signature"]:
            assert body.signature is not None
            await _save_signature(conn, crypto, tenant_id, submission_id, body.signature.strip())
        if body.signature_file_id:
            linked = await conn.execute(
                "update public.brief_files set submission_id=$1 where link_id=$2 and id=$3 "
                "and submission_id is null and purpose='signature'",
                submission_id,
                link_id,
                body.signature_file_id,
            )
            if linked != "UPDATE 1":
                raise Unprocessable("Choose a valid signature image.", code="invalid_signature_image")
        if body.file_ids:
            kept = await conn.execute(
                "update public.brief_files set submission_id = $1"
                " where link_id = $2 and submission_id is null and purpose <> 'signature' and id = any($3::uuid[])",
                submission_id,
                link_id,
                body.file_ids,
            )
            if kept != f"UPDATE {len(set(body.file_ids))}":
                raise Unprocessable("A file is missing. Upload it again.", code="brief_file_missing")
    log.info("brief.submitted", link_id=str(link_id), files=len(body.file_ids))
    return submission_id


_EXAMPLES_PER_HOUR = 30  # per link; each one is a paid model call


def describe(company: dict[str, str]) -> str:
    return "\n".join(f"{k.replace('_', ' ')}: {v}" for k, v in company.items()) or "no details in HubSpot"


@dataclass(frozen=True)
class _ExampleJob:
    """One example request, ready for the model: shared by the plain and the streamed endpoint."""

    ref_id: UUID  # usage_logs points here: the client link, or the campaign
    tenant_id: UUID
    model: str
    prompt: Prompt
    user: str
    research: bool
    files: list[tuple[str, str, bytes]]
    ref_table: str = "brief_links"


async def _example_job(
    pool: asyncpg.Pool, crypto: Crypto, http: httpx.AsyncClient, settings: Settings, token: str, body: ExampleIn
) -> _ExampleJob:
    link_id, tenant_id, _ = await _resolve(pool, token)
    async with as_worker(pool, tenant_id) as conn:
        recent = await conn.fetchval(
            "select count(*) from public.usage_logs where ref_table = 'brief_links' and ref_id = $1"
            " and created_at > now() - interval '1 hour'",
            link_id,
        )
        if recent >= _EXAMPLES_PER_HOUR:
            raise Unprocessable("Too many examples from this link. Try again later.", code="brief_rate_limited")
        try:
            config = await provider_config(conn, crypto, tenant_id, "hubspot")
        except JobFailed as exc:
            raise Unprocessable("HubSpot isn't connected to this workspace yet.", code="hubspot_not_connected") from exc
        ai = resolve_ai_settings(await conn.fetchval("select settings from public.tenants") or {}, settings)
        prompt = await ensure_prompt(conn, "brief_example", ai.writing_model)
        model = body.model or ai.writing_model
        if model not in settings.allowed_models:
            raise Unprocessable("Choose one of the offered models.", code="model_not_allowed")
        files = await _link_files(conn, link_id, body.file_ids)
    hubspot = HubSpotClient(http, config["api_key"])
    try:
        supplier, buyer = await hubspot.company(body.supplier_id), await hubspot.company(body.buyer_id)
    except ProviderError as exc:
        log.error("brief.hubspot_failed", status=exc.status, error_code="hubspot_failed")
        raise ServiceUnavailable("HubSpot didn't answer. Try again in a minute.", code="hubspot_unavailable") from exc

    user = prompt.render(
        {
            "instructions": body.prompt.strip(),
            "supplier": describe(supplier),
            "buyer": describe(buyer),
            "attachments": "; ".join(
                f"{name} (banner image: the system places it in the email; do not describe or mention it)"
                if purpose == "banner"
                else f"{name} (read it and use what helps)"
                for name, _, _, purpose in files
            )
            or "none",
            "revision": (
                f"Here is the current draft:\n---\n{body.previous.strip()}\n---\nRewrite it with these changes, and"
                f" keep everything else that works: {body.changes.strip()}"
                if body.previous and body.changes
                else "none: write a new email"
            ),
            "research": "yes: search the web as described above" if body.research else "no: use only what is given",
        }
    )
    return _ExampleJob(
        link_id,
        tenant_id,
        model,
        prompt,
        user,
        body.research,
        [(name, content_type, data) for name, content_type, data, _ in files],
    )


def _feedback(problems: list[str]) -> str:
    return f"\n\nYour last draft broke these rules, fix them: {'; '.join(problems)}" if problems else ""


def _finished(draft: BriefExample, job: _ExampleJob) -> tuple[ExampleOut | None, list[str]]:
    """The guards' verdict on a whole draft (rule 5: never trust the prompt alone)."""
    problems = check_step("email", 1, draft.subject, draft.body)
    if problems:
        return None, problems
    findings = [FindingOut(fact=f.fact, source=f.source) for f in draft.findings[:12]]
    return ExampleOut(subject=draft.subject, body=draft.body, findings=findings, prompt_version=job.prompt.version), []


async def example(
    pool: asyncpg.Pool,
    crypto: Crypto,
    http: httpx.AsyncClient,
    llm: LlmClient | None,
    settings: Settings,
    token: str,
    body: ExampleIn,
) -> ExampleOut:
    """An example first email from the supplier to the buyer, written from their HubSpot details and the prompt."""
    if llm is None:
        raise ServiceUnavailable("Gazi's AI isn't available right now.", code="llm_unavailable")
    job = await _example_job(pool, crypto, http, settings, token, body)
    problems: list[str] = []
    for _ in range(2):  # one retry with the guard's findings fed back
        try:
            result = await llm.complete(
                pool,
                job.tenant_id,
                model=job.model,
                system=job.prompt.system,
                user=job.user + _feedback(problems),
                output=BriefExample,
                temperature=job.prompt.temperature,
                ref_table=job.ref_table,
                ref_id=job.ref_id,
                job_id=None,
                web_search=job.research,
                files=job.files,
            )
        except Retry as exc:
            raise ServiceUnavailable("Gazi's AI is busy. Try again in a minute.", code="llm_busy") from exc
        except JobFailed as exc:
            if exc.error_code == "llm_quota_exceeded":
                raise Unprocessable(
                    "This workspace has used its AI allowance for the month.", code="llm_quota_exceeded"
                ) from exc
            log.error("brief.example_failed", error_code=exc.error_code)
            raise ServiceUnavailable("Gazi couldn't write an example. Try again.", code="llm_failed") from exc
        out, problems = _finished(result.output, job)
        if out is not None:
            return out
    log.warning("brief.example_rejected", problems=problems, error_code="llm_guard_failed")
    raise Unprocessable("Gazi's example broke the writing rules twice. Try again.", code="llm_guard_failed")


def _sse(payload: dict[str, Any]) -> str:
    return f"data: {json.dumps(payload)}\n\n"


async def _open_example(
    llm: LlmClient, pool: asyncpg.Pool, job: _ExampleJob, problems: list[str]
) -> AsyncGenerator[tuple[str, str], None]:
    deltas = llm.stream_text(
        pool,
        job.tenant_id,
        model=job.model,
        system=job.prompt.system,
        user=job.user + _feedback(problems),
        output=BriefExample,
        temperature=job.prompt.temperature,
        ref_table=job.ref_table,
        ref_id=job.ref_id,
        web_search=job.research,
        files=job.files,
    )
    await anext(deltas)  # 402 / 429 / 503 surface here
    return deltas


async def example_stream(
    pool: asyncpg.Pool,
    crypto: Crypto,
    http: httpx.AsyncClient,
    llm: LlmClient | None,
    settings: Settings,
    token: str,
    body: ExampleIn,
) -> AsyncIterator[str]:
    """Write example / Rewrite, typed out live. Checks and errors happen before the response starts. Events:
    {"type": "status", "status": "searching"}, {"type": "delta", "field": "subject"|"body", "text"},
    {"type": "retry", "problems"} (the guards rejected the draft: a second attempt types out), then one
    {"type": "done", ...ExampleOut} or {"type": "error", "error_code", "detail"}."""
    if llm is None:
        raise ServiceUnavailable("Gazi's AI isn't available right now.", code="llm_unavailable")
    job = await _example_job(pool, crypto, http, settings, token, body)
    first = await _open_example(llm, pool, job, [])
    return _example_events(llm, pool, job, first)


async def _example_events(
    llm: LlmClient, pool: asyncpg.Pool, job: _ExampleJob, deltas: AsyncGenerator[tuple[str, str], None]
) -> AsyncIterator[str]:
    problems: list[str] = []
    for attempt in range(2):  # one retry with the guard's findings fed back, as example() does
        if attempt:
            yield _sse({"type": "retry", "problems": problems})
            try:
                deltas = await _open_example(llm, pool, job, problems)
            except AppError as exc:
                yield _sse({"type": "error", "error_code": exc.error_code, "detail": exc.detail})
                return
        raw: list[str] = []
        readers = {"subject": StringFieldReader("subject"), "body": StringFieldReader("body")}
        try:
            async for kind, value in deltas:
                if kind == "status":
                    yield _sse({"type": "status", "status": value})
                    continue
                raw.append(value)
                for field, reader in readers.items():
                    if text := reader.feed(value):
                        yield _sse({"type": "delta", "field": field, "text": text})
        except AppError as exc:
            yield _sse({"type": "error", "error_code": exc.error_code, "detail": exc.detail})
            return
        finally:
            await deltas.aclose()  # closes OpenAI's stream (browser gone or done); usage is logged there
        try:
            out, problems = _finished(BriefExample.model_validate_json("".join(raw)), job)
        except ValidationError:
            out, problems = None, ["the AI's answer couldn't be read"]
        if out is not None:
            yield _sse({"type": "done", **out.model_dump(mode="json")})
            return
    log.warning("brief.example_rejected", problems=problems, error_code="llm_guard_failed", via="stream")
    yield _sse(
        {
            "type": "error",
            "error_code": "llm_guard_failed",
            "detail": f"Gazi's example broke the writing rules twice ({'; '.join(problems)}). Try again.",
        }
    )


_UPLOADS_PER_HOUR = 30  # per link
_FILE_TYPES = {b"%PDF": "application/pdf", b"\x89PNG": "image/png", b"\xff\xd8\xff": "image/jpeg"}


async def upload_file(
    pool: asyncpg.Pool,
    token: str,
    name: str,
    data: bytes,
    purpose: Literal["reference", "banner", "signature"] = "reference",
) -> BriefFileOut:
    """Stores an upload for this link. The type comes from the file's own first bytes, not the client's claim."""
    link_id, tenant_id, _ = await _resolve(pool, token)
    if not data or len(data) > MAX_FILE_BYTES:
        raise Unprocessable("Files must be under 25 MB.", code="brief_file_too_large")
    content_type = next((t for magic, t in _FILE_TYPES.items() if data.startswith(magic)), None)
    if content_type is None:
        raise Unprocessable("Upload a PDF, PNG or JPEG file.", code="brief_file_type")
    if purpose == "banner" and content_type == "application/pdf":
        raise Unprocessable("A banner must be a PNG or JPEG image.", code="banner_not_image")
    if purpose == "signature" and (content_type == "application/pdf" or len(data) > 1048576):
        raise Unprocessable("Use a PNG or JPEG up to 1 MB.", code="invalid_signature_image")
    public_token = secrets.token_urlsafe(32) if purpose in ("banner", "signature") else None
    name = (name.strip().replace("/", "_").replace("\\", "_") or "file")[:200]
    async with as_worker(pool, tenant_id) as conn:
        recent = await conn.fetchval(
            "select count(*) from public.brief_files where link_id = $1 and created_at > now() - interval '1 hour'",
            link_id,
        )
        if recent >= _UPLOADS_PER_HOUR:
            raise Unprocessable("Too many uploads from this link. Try again later.", code="brief_rate_limited")
        file_id = await conn.fetchval(
            "insert into public.brief_files (link_id, name, content_type, size_bytes, data, purpose, public_token)"
            " values ($1, $2, $3, $4, $5, $6, $7) returning id",
            link_id,
            name,
            content_type,
            len(data),
            data,
            purpose,
            public_token,
        )
    log.info(
        "brief.file_uploaded", link_id=str(link_id), content_type=content_type, size_bytes=len(data), purpose=purpose
    )
    return BriefFileOut(
        id=file_id,
        name=name,
        content_type=content_type,
        size_bytes=len(data),
        purpose=purpose,
        url=f"/api/public/files/{public_token}" if public_token else None,
    )


async def public_file(pool: asyncpg.Pool, token: str) -> tuple[str, str, bytes]:
    """A banner image by its public token (for the email body)."""
    async with as_worker(pool, None) as conn:
        row = await conn.fetchrow("select name, content_type, data from app.public_file($1)", token)
    if row is None:
        raise NotFound("That file doesn't exist.", code="not_found")
    return row["name"], row["content_type"], bytes(row["data"])


async def _link_files(
    conn: asyncpg.Connection, link_id: UUID, file_ids: list[UUID]
) -> list[tuple[str, str, bytes, str]]:
    """(name, content type, bytes, purpose) for these files of this link."""
    if not file_ids:
        return []
    rows = await conn.fetch(
        "select name, content_type, data, purpose from public.brief_files"
        " where link_id = $1 and purpose <> 'signature' and id = any($2::uuid[]) order by created_at",
        link_id,
        file_ids,
    )
    if len(rows) != len(set(file_ids)):
        raise Unprocessable("A file is missing. Upload it again.", code="brief_file_missing")
    if sum(len(r["data"]) for r in rows) > MAX_AI_BYTES:
        raise Unprocessable(
            f"These files add up to more than {MAX_AI_BYTES // (1024 * 1024)} MB, more than the AI can read at once."
            " Remove one or use a smaller version.",
            code="files_too_large_for_ai",
        )
    return [(r["name"], r["content_type"], bytes(r["data"]), r["purpose"]) for r in rows]
