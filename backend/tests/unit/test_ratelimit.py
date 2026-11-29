"""Rate limiter against a real Redis (GAZI_TEST_REDIS_URL)."""

from __future__ import annotations

import asyncio
import os
import uuid

import pytest
from redis.asyncio import Redis

from app.core.ratelimit import LIMITS, RateLimited, provider_slot, take_token

URL = os.environ.get("GAZI_TEST_REDIS_URL")
pytestmark = pytest.mark.skipif(not URL, reason="GAZI_TEST_REDIS_URL not set (needs a real Redis)")


def test_bucket_is_per_tenant_and_reports_wait() -> None:
    async def run() -> None:
        r = Redis.from_url(URL)  # type: ignore[arg-type]
        a, b = uuid.uuid4(), uuid.uuid4()
        for _ in range(LIMITS["hubspot"].burst):
            await take_token(r, a, "hubspot")
        with pytest.raises(RateLimited) as exc:
            await take_token(r, a, "hubspot")
        assert 0 < exc.value.retry_after_s <= 1
        await take_token(r, b, "hubspot")  # another tenant is unaffected
        await r.aclose()

    asyncio.run(run())


def test_concurrency_slots_are_capped_and_released() -> None:
    async def run() -> None:
        r = Redis.from_url(URL)  # type: ignore[arg-type]
        t = uuid.uuid4()
        n = LIMITS["instantly"].concurrency
        held = [provider_slot(r, t, "instantly") for _ in range(n)]
        for cm in held:
            await cm.__aenter__()
        with pytest.raises(RateLimited):
            async with provider_slot(r, t, "instantly"):
                pass
        for cm in held:
            await cm.__aexit__(None, None, None)
        async with provider_slot(r, t, "instantly"):
            pass
        await r.aclose()

    asyncio.run(run())
