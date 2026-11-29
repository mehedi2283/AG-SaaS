"""Typed errors and RFC 7807 problem+json responses."""

import uuid

import structlog
from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException

log = structlog.get_logger()


class AppError(Exception):
    status = 500
    error_code = "internal_error"
    title = "Internal error"

    def __init__(self, detail: str | None = None, *, error_code: str | None = None) -> None:
        super().__init__(detail or self.title)
        self.detail = detail or self.title
        if error_code:
            self.error_code = error_code


class Unauthorized(AppError):
    status, error_code, title = 401, "unauthorized", "Unauthorized"


class Forbidden(AppError):
    status, error_code, title = 403, "forbidden", "Forbidden"


class NotFound(AppError):
    status, error_code, title = 404, "not_found", "Not found"


def _problem(request: Request, status: int, error_code: str, title: str, detail: str) -> JSONResponse:
    return JSONResponse(
        status_code=status,
        media_type="application/problem+json",
        content={
            "type": "about:blank",
            "title": title,
            "status": status,
            "detail": detail,
            "error_code": error_code,
            "request_id": getattr(request.state, "request_id", None),
        },
    )


def install(app: FastAPI) -> None:
    @app.middleware("http")
    async def request_id(request: Request, call_next):  # type: ignore[no-untyped-def]
        rid = uuid.uuid4().hex
        request.state.request_id = rid
        structlog.contextvars.bind_contextvars(request_id=rid)
        try:
            response = await call_next(request)
        finally:
            structlog.contextvars.unbind_contextvars("request_id")
        response.headers["X-Request-ID"] = rid
        return response

    @app.exception_handler(AppError)
    async def app_error(request: Request, exc: AppError) -> JSONResponse:
        if exc.status >= 500:
            log.error("app_error", error_code=exc.error_code, detail=exc.detail)
        return _problem(request, exc.status, exc.error_code, exc.title, exc.detail)

    @app.exception_handler(HTTPException)
    async def http_error(request: Request, exc: HTTPException) -> JSONResponse:
        return _problem(request, exc.status_code, "http_error", str(exc.detail), str(exc.detail))

    @app.exception_handler(RequestValidationError)
    async def validation_error(request: Request, exc: RequestValidationError) -> JSONResponse:
        return _problem(request, 422, "validation_error", "Invalid request", str(exc.errors()))

    @app.exception_handler(Exception)
    async def unhandled(request: Request, exc: Exception) -> JSONResponse:
        log.exception("unhandled_error", error_code="internal_error")
        return _problem(request, 500, "internal_error", "Internal error", "Internal error")
