"""Endpoints a client reaches through a secret link, without signing in. The token is the only key."""

from __future__ import annotations

import asyncpg
import httpx
from fastapi import APIRouter, Depends, Request, status

from app.api.deps import get_crypto, get_pool
from app.core.crypto import Crypto
from app.domain.briefs import service
from app.domain.briefs.schemas import BriefIn, BriefOptions, InstantlyAccountIn, InstantlyAccountOut

router = APIRouter(prefix="/public", tags=["public"])


def get_http(request: Request) -> httpx.AsyncClient:
    http: httpx.AsyncClient = request.app.state.http
    return http


@router.get("/brief/{token}")
async def brief_options(
    token: str,
    pool: asyncpg.Pool = Depends(get_pool),
    crypto: Crypto = Depends(get_crypto),
    http: httpx.AsyncClient = Depends(get_http),
) -> BriefOptions:
    return await service.options(pool, crypto, http, token)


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
