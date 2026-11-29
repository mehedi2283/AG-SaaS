"""Per-tenant token buckets and concurrency slots in Redis, for every provider call (CLAUDE.md rule 3).

Callers never sleep: when limited they raise RateLimited, which @tenant_job turns into Retry(defer=...).
"""

import time
import uuid
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass

from redis.asyncio import Redis

from app.core.errors import AppError


@dataclass(frozen=True)
class Limit:
    rate_per_s: float
    burst: int
    concurrency: int


# shortcut: one conservative default per provider for every tenant; move to tenants.settings when a
# tenant needs its own numbers (e.g. a higher HubSpot tier).
LIMITS = {
    "instantly": Limit(rate_per_s=5, burst=10, concurrency=3),
    "hubspot": Limit(rate_per_s=8, burst=16, concurrency=4),
    "openai": Limit(rate_per_s=5, burst=10, concurrency=5),
}


class RateLimited(AppError):
    status, error_code, title = 429, "rate_limited", "Rate limited"

    def __init__(self, retry_after_s: float) -> None:
        super().__init__(f"Retry after {retry_after_s:.1f}s")
        self.retry_after_s = retry_after_s


# Returns 0 when a token was taken, else milliseconds until one is available.
_BUCKET = """
local rate, burst, now = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3])
local s = redis.call('HMGET', KEYS[1], 't', 'ts')
local tokens = math.min(burst, (tonumber(s[1]) or burst) + (now - (tonumber(s[2]) or now)) * rate)
local wait = 0
if tokens >= 1 then tokens = tokens - 1 else wait = math.ceil((1 - tokens) / rate * 1000) end
redis.call('HSET', KEYS[1], 't', tokens, 'ts', now)
redis.call('PEXPIRE', KEYS[1], math.ceil(burst / rate * 1000) + 1000)
return wait
"""

# Leased slots in a sorted set (score = lease expiry), so a crashed worker never holds a slot forever.
_ACQUIRE = """
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
if redis.call('ZCARD', KEYS[1]) < tonumber(ARGV[3]) then
  redis.call('ZADD', KEYS[1], ARGV[2], ARGV[4])
  redis.call('PEXPIRE', KEYS[1], math.ceil((tonumber(ARGV[2]) - tonumber(ARGV[1])) * 1000))
  return 1
end
return 0
"""


async def take_token(redis: Redis, tenant_id: uuid.UUID, provider: str) -> None:
    lim = LIMITS[provider]
    wait_ms = await redis.eval(  # type: ignore[misc]
        _BUCKET, 1, f"rl:bucket:{provider}:{tenant_id}", str(lim.rate_per_s), str(lim.burst), str(time.time())
    )
    if int(wait_ms) > 0:
        raise RateLimited(int(wait_ms) / 1000)


@asynccontextmanager
async def provider_slot(redis: Redis, tenant_id: uuid.UUID, provider: str, lease_s: float = 120) -> AsyncIterator[None]:
    """Token + concurrency slot for one provider call."""
    lim = LIMITS[provider]
    key, member, now = f"rl:slots:{provider}:{tenant_id}", uuid.uuid4().hex, time.time()
    acquired = await redis.eval(  # type: ignore[misc]
        _ACQUIRE, 1, key, str(now), str(now + lease_s), str(lim.concurrency), member
    )
    if not acquired:
        raise RateLimited(1.0)
    try:
        await take_token(redis, tenant_id, provider)
        yield
    finally:
        await redis.zrem(key, member)
