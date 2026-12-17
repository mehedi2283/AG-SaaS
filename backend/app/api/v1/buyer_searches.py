"""Find buyers (AI web research). Thin: the work is in app/domain/buyers."""

from __future__ import annotations

from uuid import UUID

import asyncpg
import httpx
from fastapi import APIRouter, Depends, Query, Request, Response, status

from app.api.deps import get_crypto, get_pool, get_queue, tenant_db
from app.api.public import get_http, get_llm
from app.core.auth import TenantContext, current_tenant, require_role
from app.core.config import Settings, app_settings
from app.core.crypto import Crypto
from app.core.errors import Unprocessable
from app.domain.briefs.schemas import MAX_FILE_BYTES
from app.domain.buyers import service
from app.domain.buyers.schemas import (
    AddToHubSpotIn,
    AddToHubSpotOut,
    FindOptions,
    SearchFileOut,
    SearchIn,
    SearchOut,
    SearchSummary,
)
from app.llm.client import LlmClient
from app.queue import JobQueue

router = APIRouter(prefix="/buyer-searches", tags=["buyers"])


@router.get("/options")
async def options(
    ctx: TenantContext = Depends(current_tenant),
    conn: asyncpg.Connection = Depends(tenant_db),
    pool: asyncpg.Pool = Depends(get_pool),
    crypto: Crypto = Depends(get_crypto),
    http: httpx.AsyncClient = Depends(get_http),
    settings: Settings = Depends(app_settings),
) -> FindOptions:
    return await service.options(conn, pool, crypto, http, settings, ctx.tenant_id)


@router.get("")
async def list_searches(
    _: TenantContext = Depends(current_tenant), conn: asyncpg.Connection = Depends(tenant_db)
) -> list[SearchSummary]:
    return await service.list_searches(conn)


@router.post("", status_code=status.HTTP_201_CREATED)
async def create_search(
    body: SearchIn,
    ctx: TenantContext = Depends(require_role("member")),
    conn: asyncpg.Connection = Depends(tenant_db),
    settings: Settings = Depends(app_settings),
) -> SearchOut:
    """A draft search. Add catalogues with POST /{id}/files, then POST /{id}/start."""
    return await service.create_search(conn, ctx, settings, body)


@router.get("/{search_id}")
async def get_search(
    search_id: UUID, _: TenantContext = Depends(current_tenant), conn: asyncpg.Connection = Depends(tenant_db)
) -> SearchOut:
    return await service.get_search(conn, search_id)


@router.post("/{search_id}/files", status_code=status.HTTP_201_CREATED)
async def upload_file(
    search_id: UUID,
    request: Request,
    name: str = Query("catalogue.pdf", max_length=255),
    _: TenantContext = Depends(require_role("member")),
    conn: asyncpg.Connection = Depends(tenant_db),
) -> SearchFileOut:
    """Raw file body (like CSV imports). PDF, PNG or JPEG, under 25 MB, up to 5 per search."""
    if int(request.headers.get("content-length") or 0) > MAX_FILE_BYTES:
        raise Unprocessable("Files must be under 25 MB.", code="file_too_large")
    return await service.upload_file(conn, search_id, name, await request.body())


@router.post("/{search_id}/start", status_code=status.HTTP_202_ACCEPTED)
async def start_search(
    search_id: UUID,
    ctx: TenantContext = Depends(require_role("member")),
    conn: asyncpg.Connection = Depends(tenant_db),
    settings: Settings = Depends(app_settings),
    queue: JobQueue = Depends(get_queue),
) -> SearchOut:
    """Starts the research in the background (usually 5-15 minutes)."""
    return await service.start_search(conn, ctx, settings, queue, search_id, ctx.tenant_id)


@router.post("/{search_id}/hubspot")
async def add_to_hubspot(
    search_id: UUID,
    body: AddToHubSpotIn,
    ctx: TenantContext = Depends(require_role("member")),
    conn: asyncpg.Connection = Depends(tenant_db),
    pool: asyncpg.Pool = Depends(get_pool),
    crypto: Crypto = Depends(get_crypto),
    http: httpx.AsyncClient = Depends(get_http),
) -> AddToHubSpotOut:
    """Adds the chosen buyers to HubSpot as companies in a new company list."""
    return await service.add_to_hubspot(conn, ctx, pool, crypto, http, search_id, body, ctx.tenant_id)


@router.post("/{search_id}/stop")
async def stop_search(
    search_id: UUID,
    ctx: TenantContext = Depends(require_role("member")),
    conn: asyncpg.Connection = Depends(tenant_db),
    pool: asyncpg.Pool = Depends(get_pool),
    llm: LlmClient | None = Depends(get_llm),
) -> SearchOut:
    """Stops a running search (and the research at OpenAI)."""
    return await service.stop_search(conn, ctx, llm, pool, search_id, ctx.tenant_id)


@router.delete("/{search_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_search(
    search_id: UUID,
    ctx: TenantContext = Depends(require_role("member")),
    conn: asyncpg.Connection = Depends(tenant_db),
    pool: asyncpg.Pool = Depends(get_pool),
    llm: LlmClient | None = Depends(get_llm),
) -> Response:
    await service.delete_search(conn, ctx, llm, pool, search_id, ctx.tenant_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)
