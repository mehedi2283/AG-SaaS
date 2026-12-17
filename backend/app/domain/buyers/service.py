"""Find buyers: AI web research for buyers of a supplier's products in a region (API side).

The search is created as a draft, catalogues are uploaded to it, then it is started: the find_buyers job runs the
research in the background (jobs.py). Results are reviewed in the app, and chosen buyers can be added to HubSpot as
companies in a new company list (named "... Buyer Prospects", so the client page offers them as buyers).
"""

from __future__ import annotations

from typing import Any
from urllib.parse import urlsplit
from uuid import UUID

import asyncpg
import httpx
import structlog

from app.core.auth import TenantContext
from app.core.config import Settings
from app.core.crypto import Crypto
from app.core.errors import NotFound, ServiceUnavailable, Unprocessable
from app.db.tenant_tx import as_worker
from app.domain.audit.repo import record
from app.domain.billing.service import ensure_access, ensure_token_budget
from app.domain.briefs import service as briefs
from app.domain.briefs.schemas import MAX_AI_BYTES, MAX_FILE_BYTES, Choice
from app.domain.buyers.schemas import (
    MAX_FILES,
    AddToHubSpotIn,
    AddToHubSpotOut,
    FindOptions,
    SearchFileOut,
    SearchIn,
    SearchOut,
    SearchSummary,
)
from app.domain.integrations.secrets import provider_config
from app.domain.tenants.service import resolve_ai_settings
from app.llm.client import LlmClient
from app.providers.http import ProviderError
from app.providers.hubspot import HubSpotClient
from app.queue import QUEUE_LLM, JobQueue
from app.workers.context import JobFailed

log = structlog.get_logger()

_SEARCHES_PER_DAY = 10  # per workspace; each is a long, paid research run
_COLUMNS = """s.id, s.supplier, s.region, s.status, jsonb_array_length(s.results) as buyers, s.error_code,
              s.created_at"""


async def _hubspot(pool: asyncpg.Pool, crypto: Crypto, http: httpx.AsyncClient, tenant_id: UUID) -> HubSpotClient:
    try:
        async with as_worker(pool, tenant_id) as conn:
            config = await provider_config(conn, crypto, tenant_id, "hubspot")
    except JobFailed as exc:
        raise Unprocessable("Connect HubSpot in Settings first.", code="hubspot_not_connected") from exc
    return HubSpotClient(http, config["api_key"])


async def options(
    conn: asyncpg.Connection,
    pool: asyncpg.Pool,
    crypto: Crypto,
    http: httpx.AsyncClient,
    settings: Settings,
    tenant_id: UUID,
) -> FindOptions:
    ai = resolve_ai_settings(await conn.fetchval("select settings from public.tenants") or {}, settings)
    try:
        client = await _hubspot(pool, crypto, http, tenant_id)
    except Unprocessable:
        return FindOptions(
            hubspot_connected=False, suppliers=[], models=settings.allowed_models, default_model=ai.writing_model
        )
    try:
        companies = await client.companies()
        suppliers = await briefs._by_list(client, companies, await client.company_lists(), "supplier")
    except ProviderError as exc:
        log.error("buyers.hubspot_failed", status=exc.status, error_code="hubspot_failed")
        raise ServiceUnavailable("HubSpot didn't answer. Try again in a minute.", code="hubspot_unavailable") from exc
    return FindOptions(
        hubspot_connected=True,
        suppliers=[Choice(**c) for c in suppliers],
        models=settings.allowed_models,
        default_model=ai.writing_model,
    )


# Callers are a signed-in person (ctx, link_id None: sees every search) or a client link (ctx None, link_id: sees
# only the searches it started; its conn runs as gazi_worker for the link's workspace).


async def _audit(
    conn: asyncpg.Connection, ctx: TenantContext | None, action: str, search_id: UUID, **diff: Any
) -> None:
    if ctx is not None:
        await record(conn, ctx, action, target_table="buyer_searches", target_id=search_id, diff=diff or None)
    else:
        log.info(action, search_id=str(search_id), via="client_link", **diff)


async def list_searches(conn: asyncpg.Connection, link_id: UUID | None = None) -> list[SearchSummary]:
    rows = await conn.fetch(
        f"select {_COLUMNS} from public.buyer_searches s where $1::uuid is null or s.link_id = $1"
        " order by s.created_at desc limit 50",
        link_id,
    )
    return [SearchSummary(**dict(r)) for r in rows]


async def get_search(conn: asyncpg.Connection, search_id: UUID, link_id: UUID | None = None) -> SearchOut:
    row = await conn.fetchrow(
        f"""
        select {_COLUMNS}, s.instructions, s.max_results, s.model, s.summary, s.results, s.hubspot_list_id,
               coalesce((select jsonb_agg(jsonb_build_object('id', f.id, 'name', f.name,
                                 'content_type', f.content_type, 'size_bytes', f.size_bytes) order by f.created_at)
                           from public.buyer_search_files f where f.search_id = s.id), '[]') as files
          from public.buyer_searches s where s.id = $1 and ($2::uuid is null or s.link_id = $2)
        """,
        search_id,
        link_id,
    )
    if row is None:
        raise NotFound("There's no such search.", code="not_found")
    return SearchOut(**dict(row))


async def create_search(
    conn: asyncpg.Connection, ctx: TenantContext | None, settings: Settings, body: SearchIn, link_id: UUID | None = None
) -> SearchOut:
    ai = resolve_ai_settings(await conn.fetchval("select settings from public.tenants") or {}, settings)
    model = body.model or ai.writing_model
    if model not in settings.allowed_models:
        raise Unprocessable("Choose one of the offered models.", code="model_not_allowed")
    who = "created_by" if ctx else "link_id"  # a person, or the client link
    search_id: UUID = await conn.fetchval(
        f"""
        insert into public.buyer_searches (supplier, region, instructions, max_results, model, {who})
        values ($1, $2, $3, $4, $5, $6) returning id
        """,
        body.supplier.model_dump(),
        body.region.strip(),
        body.instructions.strip(),
        body.max_results,
        model,
        ctx.principal.user_id if ctx else link_id,
    )
    await _audit(conn, ctx, "buyer_search.created", search_id, supplier=body.supplier.name, region=body.region)
    return await get_search(conn, search_id)


async def upload_file(
    conn: asyncpg.Connection, search_id: UUID, name: str, data: bytes, link_id: UUID | None = None
) -> SearchFileOut:
    """A catalogue for a draft search. The type comes from the file's own first bytes."""
    if not data or len(data) > MAX_FILE_BYTES:
        raise Unprocessable("Files must be under 25 MB.", code="file_too_large")
    content_type = next((t for magic, t in briefs._FILE_TYPES.items() if data.startswith(magic)), None)
    if content_type is None:
        raise Unprocessable("Upload a PDF, PNG or JPEG file.", code="file_type")
    if (await get_search(conn, search_id, link_id)).status != "draft":
        raise Unprocessable("Catalogues can only be added before the search starts.", code="search_started")
    if (
        await conn.fetchval("select count(*) from public.buyer_search_files where search_id = $1", search_id)
        >= MAX_FILES
    ):
        raise Unprocessable(f"Up to {MAX_FILES} catalogues per search.", code="too_many_files")
    name = (name.strip().replace("/", "_").replace("\\", "_") or "file")[:200]
    file_id = await conn.fetchval(
        "insert into public.buyer_search_files (search_id, name, content_type, size_bytes, data)"
        " values ($1, $2, $3, $4, $5) returning id",
        search_id,
        name,
        content_type,
        len(data),
        data,
    )
    return SearchFileOut(id=file_id, name=name, content_type=content_type, size_bytes=len(data))


async def start_search(
    conn: asyncpg.Connection,
    ctx: TenantContext | None,
    settings: Settings,
    queue: JobQueue,
    search_id: UUID,
    tenant_id: UUID,
    link_id: UUID | None = None,
) -> SearchOut:
    await get_search(conn, search_id, link_id)  # 404 unless this caller may see it
    total = await conn.fetchval(
        "select coalesce(sum(size_bytes), 0) from public.buyer_search_files where search_id = $1", search_id
    )
    if total > MAX_AI_BYTES:
        raise Unprocessable(
            f"The catalogues add up to more than {MAX_AI_BYTES // (1024 * 1024)} MB, more than the AI can read at once."
            " Remove one or use a smaller version.",
            code="files_too_large_for_ai",
        )
    await ensure_access(conn, settings)
    await ensure_token_budget(conn, settings, worker=ctx is None)
    today = await conn.fetchval(
        "select count(*) from public.buyer_searches where status <> 'draft' and created_at > now() - interval '1 day'"
    )
    if today >= _SEARCHES_PER_DAY:
        raise Unprocessable(f"Up to {_SEARCHES_PER_DAY} searches a day. Try again tomorrow.", code="search_limit")
    started = await conn.fetchval(
        "update public.buyer_searches set status = 'queued' where id = $1 and status = 'draft' returning id", search_id
    )
    if started is None:
        raise Unprocessable("This search has already started.", code="search_started")
    await queue.enqueue("find_buyers", tenant_id, str(search_id), job_id=f"buyers:{search_id}", queue=QUEUE_LLM)
    await _audit(conn, ctx, "buyer_search.started", search_id)
    return await get_search(conn, search_id, link_id)


async def stop_search(
    conn: asyncpg.Connection,
    ctx: TenantContext | None,
    llm: LlmClient | None,
    pool: asyncpg.Pool,
    search_id: UUID,
    tenant_id: UUID,
    link_id: UUID | None = None,
) -> SearchOut:
    """Stops a running search here and at OpenAI (so it costs nothing more)."""
    await get_search(conn, search_id, link_id)  # 404 unless this caller may see it
    response_id = await conn.fetchval(
        "update public.buyer_searches set status = 'cancelled' where id = $1"
        " and status in ('queued', 'researching') returning coalesce(response_id, '')",
        search_id,
    )
    if response_id is None:
        raise Unprocessable("This search isn't running.", code="search_not_running")
    if response_id and llm is not None:
        await llm.cancel_research(pool, tenant_id, response_id)
    await _audit(conn, ctx, "buyer_search.stopped", search_id)
    return await get_search(conn, search_id, link_id)


async def delete_search(
    conn: asyncpg.Connection,
    ctx: TenantContext | None,
    llm: LlmClient | None,
    pool: asyncpg.Pool,
    search_id: UUID,
    tenant_id: UUID,
    link_id: UUID | None = None,
) -> None:
    """Deletes a search and its catalogues; a running one is stopped at OpenAI first."""
    row = await conn.fetchrow(
        "delete from public.buyer_searches where id = $1 and ($2::uuid is null or link_id = $2)"
        " returning status, response_id",
        search_id,
        link_id,
    )
    if row is None:
        raise NotFound("There's no such search.", code="not_found")
    if row["status"] in ("queued", "researching") and row["response_id"] and llm is not None:
        await llm.cancel_research(pool, tenant_id, row["response_id"])
    await _audit(conn, ctx, "buyer_search.deleted", search_id)


def domain_of(website: str) -> str:
    """'https://www.foo.com/about' -> 'foo.com'; '' when there is no usable host."""
    value = website.strip()
    if not value:
        return ""
    host = urlsplit(value if "://" in value else f"https://{value}").hostname or ""
    return host.lower().removeprefix("www.")


async def add_to_hubspot(
    conn: asyncpg.Connection,
    ctx: TenantContext | None,
    pool: asyncpg.Pool,
    crypto: Crypto,
    http: httpx.AsyncClient,
    search_id: UUID,
    body: AddToHubSpotIn,
    tenant_id: UUID,
    link_id: UUID | None = None,
) -> AddToHubSpotOut:
    search = await get_search(conn, search_id, link_id)
    if search.status != "done":
        raise Unprocessable("The research hasn't finished yet.", code="search_not_done")
    picked = [search.results[i] for i in dict.fromkeys(body.indexes) if 0 <= i < len(search.results)]
    if not picked:
        raise Unprocessable("Choose at least one buyer.", code="nothing_selected")
    client = await _hubspot(pool, crypto, http, tenant_id)
    try:
        existing = await client.companies_by_domain([d for d in (domain_of(b.get("website", "")) for b in picked) if d])
        new = [b for b in picked if domain_of(b.get("website", "")) not in existing or not b.get("website")]
        created = await client.create_companies(
            [
                {
                    k: v
                    for k, v in {
                        "name": str(b.get("company", ""))[:200],
                        "domain": domain_of(b.get("website", "")),
                        "city": b.get("city", ""),
                        "state": b.get("region", ""),
                        "country": b.get("country", ""),
                        "description": str(b.get("why", ""))[:2000],
                    }.items()
                    if v
                }
                for b in new
            ]
        )
        ids = [existing[d] for d in (domain_of(b.get("website", "")) for b in picked) if d in existing] + created
        list_id = await client.create_company_list(body.list_name.strip())
        await client.add_to_list(list_id, ids)
    except ProviderError as exc:
        log.error("buyers.hubspot_write_failed", status=exc.status, error_code="hubspot_write_failed")
        if exc.status in (401, 403):
            raise Unprocessable(
                "The HubSpot token can't create companies or lists. Give the private app the "
                "crm.objects.companies.write and crm.lists.write scopes.",
                code="hubspot_scope",
            ) from exc
        raise ServiceUnavailable("HubSpot didn't answer. Try again in a minute.", code="hubspot_unavailable") from exc
    await conn.execute("update public.buyer_searches set hubspot_list_id = $1 where id = $2", list_id, search_id)
    briefs._options_cache.pop(tenant_id, None)  # the client page offers the new buyer list straight away
    await _audit(
        conn,
        ctx,
        "buyer_search.added_to_hubspot",
        search_id,
        list_id=list_id,
        list_name=body.list_name,
        buyers=len(ids),
    )
    return AddToHubSpotOut(list_id=list_id, created=len([c for c in created if c]), existing=len(ids) - len(created))
