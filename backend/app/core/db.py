"""Tenant-scoped transactions. API work runs as `authenticated` with verified claims; jobs as `gazi_worker`."""

import json
import uuid
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

import asyncpg
from fastapi import Depends, Request

from app.core.auth import Principal, current_principal


async def create_pool(dsn: str) -> asyncpg.Pool:
    return await asyncpg.create_pool(dsn, min_size=1, max_size=10)


@asynccontextmanager
async def api_tx(pool: asyncpg.Pool, claims: dict[str, object]) -> AsyncIterator[asyncpg.Connection]:
    async with pool.acquire() as conn, conn.transaction():
        await conn.execute("set local role authenticated")
        await conn.execute("select set_config('request.jwt.claims', $1, true)", json.dumps(claims))
        yield conn


@asynccontextmanager
async def worker_tx(pool: asyncpg.Pool, tenant_id: uuid.UUID) -> AsyncIterator[asyncpg.Connection]:
    async with pool.acquire() as conn, conn.transaction():
        await conn.execute("set local role gazi_worker")
        await conn.execute("select set_config('app.tenant_id', $1, true)", str(tenant_id))
        yield conn


async def tenant_conn(
    request: Request, principal: Principal = Depends(current_principal)
) -> AsyncIterator[asyncpg.Connection]:
    """FastAPI dependency: one transaction per request, scoped by the verified JWT."""
    async with api_tx(request.app.state.pool, principal.claims) as conn:
        yield conn
