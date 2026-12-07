"""Endpoints a client reaches through a secret link, without signing in. The token is the only key."""

from __future__ import annotations

import asyncpg
import httpx
from fastapi import APIRouter, Depends, Request, status

from app.api.deps import get_crypto, get_pool
from app.core.crypto import Crypto
from app.core.errors import Unprocessable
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
from app.llm.client import LlmClient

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
) -> dict[str, bool]:
    await service.submit(pool, crypto, http, token, body)
    return {"ok": True}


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


@router.post("/brief/{token}/files", status_code=status.HTTP_201_CREATED)
async def upload_file(
    token: str, request: Request, name: str = "file", pool: asyncpg.Pool = Depends(get_pool)
) -> BriefFileOut:
    """Raw file body (like CSV imports), name in the query. PDF, PNG or JPEG, under 10 MB."""
    if int(request.headers.get("content-length") or 0) > MAX_FILE_BYTES:
        raise Unprocessable("Files must be under 10 MB.", code="brief_file_too_large")
    return await service.upload_file(pool, token, name, await request.body())
