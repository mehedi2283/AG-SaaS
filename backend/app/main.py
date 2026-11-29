from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI

from app.core import errors
from app.core.config import get_settings
from app.core.db import create_pool
from app.core.logging import configure_logging

configure_logging()


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    app.state.pool = await create_pool(get_settings().database_dsn.get_secret_value())
    try:
        yield
    finally:
        await app.state.pool.close()


app = FastAPI(title="Gazi AI", lifespan=lifespan)
errors.install(app)


@app.get("/healthz")
async def healthz() -> dict[str, str]:
    return {"status": "ok"}
