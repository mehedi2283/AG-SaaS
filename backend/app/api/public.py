"""Endpoints a client reaches through a secret link, without signing in. The token is the only key."""

from __future__ import annotations

from typing import Literal
from urllib.parse import quote
from uuid import UUID

import asyncpg
import httpx
from fastapi import APIRouter, Depends, Request, Response, status
from fastapi.responses import StreamingResponse

from app.api.deps import get_crypto, get_pool, get_queue
from app.core.crypto import Crypto
from app.core.errors import Unprocessable
from app.db.tenant_tx import as_worker
from app.domain.briefs import service
from app.domain.briefs.schemas import (
    MAX_FILE_BYTES,
    BriefFileOut,
    BriefIn,
    BriefOptions,
    ExampleIn,
    ExampleOut,
    InstantlyAccountIn,
    InstantlyAccountOut,
)
from app.domain.buyers import service as buyers
from app.domain.buyers.schemas import AddToHubSpotIn, AddToHubSpotOut, SearchFileOut, SearchIn, SearchOut, SearchSummary
from app.llm.client import LlmClient
from app.queue import JobQueue

router = APIRouter(prefix="/public", tags=["public"])


def get_http(request: Request) -> httpx.AsyncClient:
    http: httpx.AsyncClient = request.app.state.http
    return http


@router.get("/brief/{token}")
async def brief_options(
    token: str,
    request: Request,
    pool: asyncpg.Pool = Depends(get_pool),
    crypto: Crypto = Depends(get_crypto),
    http: httpx.AsyncClient = Depends(get_http),
) -> BriefOptions:
    return await service.options(pool, crypto, http, request.app.state.settings, token)


@router.post("/brief/{token}", status_code=status.HTTP_201_CREATED)
async def submit_brief(
    token: str,
    body: BriefIn,
    pool: asyncpg.Pool = Depends(get_pool),
    crypto: Crypto = Depends(get_crypto),
    http: httpx.AsyncClient = Depends(get_http),
) -> dict[str, object]:
    submission_id = await service.submit(pool, crypto, http, token, body)
    return {"ok": True, "id": str(submission_id)}


@router.post("/brief/{token}/instantly-account")
async def check_instantly_account(
    token: str,
    body: InstantlyAccountIn,
    pool: asyncpg.Pool = Depends(get_pool),
    crypto: Crypto = Depends(get_crypto),
    http: httpx.AsyncClient = Depends(get_http),
) -> InstantlyAccountOut:
    return await service.check_instantly_account(pool, crypto, http, token, body)


def get_llm(request: Request) -> LlmClient | None:
    llm: LlmClient | None = request.app.state.llm
    return llm


@router.post("/brief/{token}/example")
async def write_example(
    token: str,
    body: ExampleIn,
    request: Request,
    pool: asyncpg.Pool = Depends(get_pool),
    crypto: Crypto = Depends(get_crypto),
    http: httpx.AsyncClient = Depends(get_http),
    llm: LlmClient | None = Depends(get_llm),
) -> ExampleOut:
    return await service.example(pool, crypto, http, llm, request.app.state.settings, token, body)


@router.post("/brief/{token}/example/stream")
async def write_example_stream(
    token: str,
    body: ExampleIn,
    request: Request,
    pool: asyncpg.Pool = Depends(get_pool),
    crypto: Crypto = Depends(get_crypto),
    http: httpx.AsyncClient = Depends(get_http),
    llm: LlmClient | None = Depends(get_llm),
) -> StreamingResponse:
    """Write example / Rewrite, typed out live (Server-Sent Events). Errors come back before the stream starts."""
    events = await service.example_stream(pool, crypto, http, llm, request.app.state.settings, token, body)
    return StreamingResponse(
        events, media_type="text/event-stream", headers={"cache-control": "no-cache", "x-accel-buffering": "no"}
    )


@router.post("/brief/{token}/files", status_code=status.HTTP_201_CREATED)
async def upload_file(
    token: str,
    request: Request,
    name: str = "file",
    purpose: Literal["reference", "banner", "signature"] = "reference",
    pool: asyncpg.Pool = Depends(get_pool),
) -> BriefFileOut:
    """Raw file body (like CSV imports), name in the query. PDF, PNG or JPEG, under 25 MB."""
    if int(request.headers.get("content-length") or 0) > MAX_FILE_BYTES:
        raise Unprocessable("Files must be under 25 MB.", code="brief_file_too_large")
    return await service.upload_file(pool, token, name, await request.body(), purpose)


@router.get("/files/{file_token}")
async def public_file(file_token: str, pool: asyncpg.Pool = Depends(get_pool)) -> Response:
    """A banner image for the email body. Public by design: email clients fetch it without signing in."""
    name, content_type, data = await service.public_file(pool, file_token)
    return Response(
        data,
        media_type=content_type,
        headers={
            "cache-control": "public, max-age=86400",
            "content-disposition": f"inline; filename*=UTF-8''{quote(name)}",
            "x-content-type-options": "nosniff",
        },
    )


# ---- Find buyers on the client page: the same feature as /v1/buyer-searches, scoped to this link's searches ----


@router.get("/brief/{token}/buyer-searches")
async def list_buyer_searches(token: str, pool: asyncpg.Pool = Depends(get_pool)) -> list[SearchSummary]:
    link_id, tenant_id, _ = await service._resolve(pool, token)
    async with as_worker(pool, tenant_id) as conn:
        return await buyers.list_searches(conn, link_id)


@router.post("/brief/{token}/buyer-searches", status_code=status.HTTP_201_CREATED)
async def create_buyer_search(
    token: str, body: SearchIn, request: Request, pool: asyncpg.Pool = Depends(get_pool)
) -> SearchOut:
    link_id, tenant_id, _ = await service._resolve(pool, token)
    async with as_worker(pool, tenant_id) as conn:
        return await buyers.create_search(conn, None, request.app.state.settings, body, link_id)


@router.get("/brief/{token}/buyer-searches/{search_id}")
async def get_buyer_search(token: str, search_id: UUID, pool: asyncpg.Pool = Depends(get_pool)) -> SearchOut:
    link_id, tenant_id, _ = await service._resolve(pool, token)
    async with as_worker(pool, tenant_id) as conn:
        return await buyers.get_search(conn, search_id, link_id)


@router.post("/brief/{token}/buyer-searches/{search_id}/files", status_code=status.HTTP_201_CREATED)
async def upload_buyer_search_file(
    token: str, search_id: UUID, request: Request, name: str = "catalogue.pdf", pool: asyncpg.Pool = Depends(get_pool)
) -> SearchFileOut:
    if int(request.headers.get("content-length") or 0) > MAX_FILE_BYTES:
        raise Unprocessable("Files must be under 25 MB.", code="file_too_large")
    link_id, tenant_id, _ = await service._resolve(pool, token)
    data = await request.body()
    async with as_worker(pool, tenant_id) as conn:
        return await buyers.upload_file(conn, search_id, name, data, link_id)


@router.post("/brief/{token}/buyer-searches/{search_id}/start", status_code=status.HTTP_202_ACCEPTED)
async def start_buyer_search(
    token: str,
    search_id: UUID,
    request: Request,
    pool: asyncpg.Pool = Depends(get_pool),
    queue: JobQueue = Depends(get_queue),
) -> SearchOut:
    link_id, tenant_id, _ = await service._resolve(pool, token)
    async with as_worker(pool, tenant_id) as conn:
        return await buyers.start_search(conn, None, request.app.state.settings, queue, search_id, tenant_id, link_id)


@router.post("/brief/{token}/buyer-searches/{search_id}/hubspot")
async def add_buyer_search_to_hubspot(
    token: str,
    search_id: UUID,
    body: AddToHubSpotIn,
    pool: asyncpg.Pool = Depends(get_pool),
    crypto: Crypto = Depends(get_crypto),
    http: httpx.AsyncClient = Depends(get_http),
) -> AddToHubSpotOut:
    link_id, tenant_id, _ = await service._resolve(pool, token)
    async with as_worker(pool, tenant_id) as conn:
        return await buyers.add_to_hubspot(conn, None, pool, crypto, http, search_id, body, tenant_id, link_id)


@router.post("/brief/{token}/buyer-searches/{search_id}/stop")
async def stop_buyer_search(
    token: str,
    search_id: UUID,
    pool: asyncpg.Pool = Depends(get_pool),
    llm: LlmClient | None = Depends(get_llm),
) -> SearchOut:
    link_id, tenant_id, _ = await service._resolve(pool, token)
    async with as_worker(pool, tenant_id) as conn:
        return await buyers.stop_search(conn, None, llm, pool, search_id, tenant_id, link_id)


@router.delete("/brief/{token}/buyer-searches/{search_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_buyer_search(
    token: str,
    search_id: UUID,
    pool: asyncpg.Pool = Depends(get_pool),
    llm: LlmClient | None = Depends(get_llm),
) -> Response:
    link_id, tenant_id, _ = await service._resolve(pool, token)
    async with as_worker(pool, tenant_id) as conn:
        await buyers.delete_search(conn, None, llm, pool, search_id, tenant_id, link_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)
