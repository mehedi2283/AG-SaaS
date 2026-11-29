"""@tenant_job: every ARQ job takes tenant_id first and runs its DB work as gazi_worker in that tenant."""

import functools
import uuid
from collections.abc import Awaitable, Callable
from contextlib import AbstractAsyncContextManager
from dataclasses import dataclass
from typing import Any

import asyncpg
import structlog
from arq import Retry
from redis.asyncio import Redis

from app.core.db import worker_tx
from app.core.errors import AppError
from app.core.ratelimit import RateLimited

log = structlog.get_logger()


@dataclass(frozen=True)
class TenantJob:
    tenant_id: uuid.UUID
    job_id: str
    pool: asyncpg.Pool
    redis: Redis

    def tx(self) -> AbstractAsyncContextManager[asyncpg.Connection]:
        """A transaction as gazi_worker with app.tenant_id = this job's tenant."""
        return worker_tx(self.pool, self.tenant_id)


JobFn = Callable[..., Awaitable[Any]]


def tenant_job(fn: Callable[..., Awaitable[Any]]) -> JobFn:
    """Wraps `async def fn(job: TenantJob, *args)` as an ARQ job `(ctx, tenant_id, *args)`."""

    @functools.wraps(fn)
    async def wrapper(ctx: dict[str, Any], tenant_id: str | uuid.UUID, *args: Any, **kwargs: Any) -> Any:
        job = TenantJob(tenant_id=uuid.UUID(str(tenant_id)), job_id=ctx["job_id"], pool=ctx["pool"], redis=ctx["redis"])
        with structlog.contextvars.bound_contextvars(tenant_id=str(job.tenant_id), job_id=job.job_id, job=fn.__name__):
            try:
                return await fn(job, *args, **kwargs)
            except RateLimited as exc:
                raise Retry(defer=exc.retry_after_s) from exc
            except Retry:
                raise
            except AppError as exc:
                log.error("job_failed", error_code=exc.error_code, detail=exc.detail)
                raise
            except Exception:
                log.exception("job_failed", error_code="internal_error")
                raise

    return wrapper
