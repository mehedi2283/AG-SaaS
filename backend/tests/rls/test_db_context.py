"""app/core/db.py runs SQL in the same contexts the RLS suite asserts on."""

from __future__ import annotations

import asyncio

from psycopg.conninfo import conninfo_to_dict

from app.core.db import api_tx, create_pool, worker_tx

from .conftest import Seed


def test_worker_and_api_transactions_are_tenant_scoped(dsn: str, seed: Seed) -> None:
    async def run() -> None:
        d = conninfo_to_dict(dsn)
        url = f"postgresql://{d['user']}:{d['password']}@{d['host']}:{d['port']}/{d['dbname']}"
        pool = await create_pool(url)
        try:
            async with worker_tx(pool, seed.a.id) as c:
                assert {r[0] for r in await c.fetch("select tenant_id from public.leads")} == {seed.a.id}
                assert await c.fetchval("select current_user") == "gazi_worker"
            claims = {"sub": str(seed.b.users["viewer"]), "tenant_id": str(seed.b.id), "role": "authenticated"}
            async with api_tx(pool, claims) as c:
                assert {r[0] for r in await c.fetch("select tenant_id from public.campaigns")} == {seed.b.id}
            async with pool.acquire() as c:  # settings were transaction-local
                assert await c.fetchval("select current_setting('app.tenant_id', true)") in (None, "")
        finally:
            await pool.close()

    asyncio.run(run())
