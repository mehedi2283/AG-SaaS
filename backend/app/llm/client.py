"""OpenAI client (one platform key, rule 2) with structured output (rule 5) and usage logging (rule 4).

Every call:
  1. checks the workspace may use AI (billing not paused) and is under its monthly token cap
     (over the cap -> llm_quota_exceeded),
  2. takes a per-tenant rate-limit slot for "openai" (deferring the job when busy),
  3. asks for strict JSON matching a Pydantic model and validates the answer,
  4. writes a usage_logs row (tenant, model, tokens, estimated cost, ref).
Errors are classified: 429/5xx/timeouts retry later (arq.Retry); other 4xx are permanent (JobFailed).
"""

from __future__ import annotations

import base64
import json
import re
import time
from collections.abc import AsyncGenerator, Sequence
from dataclasses import dataclass
from decimal import Decimal
from typing import Any, ClassVar, TypeVar
from uuid import UUID

import anyio
import asyncpg
import httpx
import structlog
from arq import Retry
from pydantic import BaseModel, ValidationError

from app.core.config import Settings
from app.core.crypto import Crypto, Sealed
from app.core.errors import PaymentRequired, ServiceUnavailable, TooManyRequests, UpstreamError
from app.db.tenant_tx import as_worker
from app.domain.billing.service import ensure_access, ensure_token_budget
from app.llm.outputs import strict_schema
from app.workers.context import JobFailed
from app.workers.limits import RateLimiter

log = structlog.get_logger()

T = TypeVar("T", bound=BaseModel)

OPENAI_URL = "https://api.openai.com/v1/chat/completions"
OPENAI_MODELS_URL = "https://api.openai.com/v1/models"
# Responses API: used only when a call needs web search or reads attached files (chat completions can do neither).
OPENAI_RESPONSES_URL = "https://api.openai.com/v1/responses"
OPENAI_KEY_AAD = b"platform:openai_api_key"
_KEY_TTL = 60.0  # seconds; a key changed in /admin reaches every worker within a minute
# Estimated USD per 1M tokens (input, output), for usage_logs.cost_usd_est. Update from OpenAI's price list.
PRICES: dict[str, tuple[Decimal, Decimal]] = {
    "gpt-5.5": (Decimal("1.25"), Decimal("10.00")),
    "gpt-5.4-mini": (Decimal("0.25"), Decimal("2.00")),
    "gpt-4o-mini": (Decimal("0.15"), Decimal("0.60")),
}
_DEFAULT_PRICE = (Decimal("1.25"), Decimal("10.00"))


@dataclass(frozen=True)
class LlmResult:
    output: Any
    model: str
    prompt_tokens: int
    completion_tokens: int


class LlmClient:
    def __init__(
        self, http: httpx.AsyncClient, settings: Settings, limits: RateLimiter, crypto: Crypto | None = None
    ) -> None:
        self._http = http
        self._settings = settings
        self._limits = limits
        self._crypto = crypto
        self._saved_key: tuple[float, str | None] | None = None

    async def _api_key(self, conn: asyncpg.Connection) -> str | None:
        """The key a superuser saved in /admin, else the server's secret file."""
        if self._crypto is not None:
            if self._saved_key is None or time.monotonic() - self._saved_key[0] > _KEY_TTL:
                row = await conn.fetchrow(
                    "select wrapped_dek, ciphertext, nonce from app.platform_secret('openai_api_key')"
                )
                saved = None
                if row is not None:
                    sealed = Sealed(row["ciphertext"], row["nonce"])
                    saved = self._crypto.decrypt(row["wrapped_dek"], sealed, OPENAI_KEY_AAD).decode()
                self._saved_key = (time.monotonic(), saved)
            if self._saved_key[1]:
                return self._saved_key[1]
        file_key = self._settings.openai_api_key
        return file_key.get_secret_value() if file_key else None

    async def complete(
        self,
        pool: asyncpg.Pool,
        tenant_id: UUID,
        *,
        model: str,
        system: str,
        user: str,
        output: type[T],
        temperature: float,
        ref_table: str,
        ref_id: UUID | None,
        job_id: str | None,
        web_search: bool = False,
        files: Sequence[tuple[str, str, bytes]] = (),  # (name, content type, bytes): PDFs and PNG/JPEG images
    ) -> LlmResult:
        key = await self._preflight(pool, tenant_id)
        responses_api = web_search or bool(files)
        body = self._body(model, system, user, output, temperature, web_search, files, responses_api)
        data = await self._send(tenant_id, model, key, OPENAI_RESPONSES_URL if responses_api else OPENAI_URL, body)
        return await self._finish(pool, tenant_id, data, responses_api, output, model, ref_table, ref_id, job_id)

    async def start_research(
        self,
        pool: asyncpg.Pool,
        tenant_id: UUID,
        *,
        model: str,
        system: str,
        user: str,
        output: type[T],
        files: Sequence[tuple[str, str, bytes]] = (),
    ) -> str:
        """Starts a long web-research run as an OpenAI background response and returns its id (poll_research)."""
        key = await self._preflight(pool, tenant_id)
        body = self._body(model, system, user, output, 0.2, True, files, True)
        body["background"] = True
        if model.startswith(("gpt-5", "o")):
            body["reasoning"] = {"effort": "high"}
        data = await self._send(tenant_id, model, key, OPENAI_RESPONSES_URL, body)
        try:
            return str(data["id"])
        except (KeyError, TypeError) as exc:
            raise JobFailed("llm_bad_output", "no response id") from exc

    async def poll_research(
        self,
        pool: asyncpg.Pool,
        tenant_id: UUID,
        response_id: str,
        *,
        model: str,
        output: type[T],
        ref_table: str,
        ref_id: UUID | None,
        job_id: str | None,
    ) -> LlmResult | None:
        """None while the research is still running; the result (usage logged) once it has finished."""
        async with as_worker(pool, tenant_id) as conn:
            key = await self._api_key(conn)
        if key is None:
            raise JobFailed("llm_not_configured", "no OpenAI key: set one in /admin or GAZI_OPENAI_API_KEY")
        data = await self._send(tenant_id, model, key, f"{OPENAI_RESPONSES_URL}/{response_id}", None)
        status = data.get("status")
        if status in ("queued", "in_progress"):
            return None
        if status != "completed":
            log.warning("llm.research_ended", status=status, error_code="llm_research_failed")
            raise JobFailed("llm_research_failed", f"OpenAI research ended as {status}")
        return await self._finish(pool, tenant_id, data, True, output, model, ref_table, ref_id, job_id)

    async def cancel_research(self, pool: asyncpg.Pool, tenant_id: UUID, response_id: str) -> None:
        """Stops a background research run so it costs nothing more. Best effort: a failure is only logged."""
        async with as_worker(pool, tenant_id) as conn:
            key = await self._api_key(conn)
        if key is None:
            return
        try:
            r = await self._http.post(
                f"{OPENAI_RESPONSES_URL}/{response_id}/cancel",
                headers={"Authorization": f"Bearer {key}"},
                timeout=httpx.Timeout(20, connect=10),
            )
            if r.status_code >= 400:
                log.warning("llm.cancel_rejected", status=r.status_code, error_code="llm_cancel_failed")
        except httpx.HTTPError as exc:
            log.warning("llm.cancel_failed", error_type=type(exc).__name__, error_code="llm_cancel_failed")

    async def stream_text(
        self,
        pool: asyncpg.Pool,
        tenant_id: UUID,
        *,
        model: str,
        system: str,
        user: str,
        output: type[BaseModel],
        temperature: float,
        ref_table: str,
        ref_id: UUID | None,
        web_search: bool = False,
        files: Sequence[tuple[str, str, bytes]] = (),
    ) -> AsyncGenerator[tuple[str, str], None]:
        """Streams the model's answer (strict JSON for `output`, rule 5) for the API, as ("text", raw delta) items,
        plus ("status", "searching") while a web search runs. With web search or files it uses the Responses API
        (as complete() does), else chat completions.

        The same rules as complete(): access + monthly token cap checked first, the per-tenant "openai" rate-limit
        slot held for the whole stream, the platform key, and a usage_logs row at the end. The first item is
        ("status", "open") once OpenAI has accepted the request, so callers can prime the stream and turn problems into
        HTTP errors (402 billing/quota, 429 rate limit, 503/502 OpenAI) before any byte reaches the browser. Closing
        the iterator early (the browser went away) closes the OpenAI request and still logs usage.
        """
        async with as_worker(pool, tenant_id) as conn:  # PaymentRequired (402) propagates as-is
            await ensure_access(conn, self._settings)
            await ensure_token_budget(conn, self._settings, worker=True)
            key = await self._api_key(conn)
        if key is None:
            raise ServiceUnavailable("Gazi's AI isn't set up yet.", code="llm_not_configured")
        responses_api = web_search or bool(files)
        body = self._body(model, system, user, output, temperature, web_search, files, responses_api)
        body["stream"] = True
        if not responses_api:
            body["stream_options"] = {"include_usage": True}  # exact token counts arrive in the last chunk

        try:
            slot = self._limits.slot(tenant_id, "openai")
            await slot.__aenter__()
        except Retry as exc:
            raise TooManyRequests("Gazi's AI is busy. Try again in a few seconds.", code="llm_rate_limited") from exc
        try:
            request = self._http.build_request(
                "POST",
                OPENAI_RESPONSES_URL if responses_api else OPENAI_URL,
                json=body,
                headers={"Authorization": f"Bearer {key}"},
                timeout=httpx.Timeout(120, connect=10),
            )
            try:
                response = await self._http.send(request, stream=True)
            except httpx.HTTPError as exc:
                log.warning("llm.unreachable", model=model, error_type=type(exc).__name__)
                raise ServiceUnavailable(
                    "OpenAI didn't answer. Try again in a minute.", code="llm_unavailable"
                ) from exc
            try:
                if response.status_code != 200:
                    await response.aread()
                    log.warning(
                        "llm.stream_rejected", status=response.status_code, model=model, error_code="llm_rejected"
                    )
                    if response.status_code == 429:
                        raise TooManyRequests("OpenAI is busy. Try again in a minute.", code="llm_rate_limited")
                    if response.status_code >= 500:
                        raise ServiceUnavailable("OpenAI didn't answer. Try again in a minute.", code="llm_unavailable")
                    raise UpstreamError(f"OpenAI returned {response.status_code}.", code="llm_rejected")
                yield ("status", "open")  # from here on the caller is streaming
                usage: dict[str, Any] | None = None
                received: list[str] = []
                answered_model = model
                try:
                    async for line in response.aiter_lines():
                        if not line.startswith("data: "):
                            continue
                        data = line[6:].strip()
                        if data == "[DONE]":
                            break
                        chunk = json.loads(data)
                        kind = chunk.get("type", "")
                        if responses_api:  # typed events: text deltas, search progress, the final response
                            if kind == "response.output_text.delta" and chunk.get("delta"):
                                received.append(chunk["delta"])
                                yield ("text", chunk["delta"])
                            elif kind.startswith("response.web_search_call."):
                                yield ("status", "searching")
                            elif kind in ("response.completed", "response.incomplete"):
                                final = chunk.get("response") or {}
                                answered_model = final.get("model") or answered_model
                                u = final.get("usage") or {}
                                usage = {
                                    "prompt_tokens": u.get("input_tokens"),
                                    "completion_tokens": u.get("output_tokens"),
                                }
                            elif kind in ("response.failed", "error"):
                                log.warning("llm.stream_failed", event=kind, model=model, error_code="llm_failed")
                                raise ServiceUnavailable("The AI stopped answering. Try again.", code="llm_unavailable")
                            continue
                        answered_model = chunk.get("model") or answered_model
                        usage = chunk.get("usage") or usage
                        for choice in chunk.get("choices") or []:
                            delta = (choice.get("delta") or {}).get("content")
                            if delta:
                                received.append(delta)
                                yield ("text", delta)
                except httpx.HTTPError as exc:
                    log.warning("llm.stream_broken", model=model, error_type=type(exc).__name__)
                    raise ServiceUnavailable("The AI stopped answering. Try again.", code="llm_unavailable") from exc
                finally:
                    # Logged even when cut off. shortcut: usage only arrives in the last chunk, so a stream closed
                    # early is estimated at ~4 characters a token; exact counts need OpenAI's usage API.
                    if usage:
                        prompt_tokens = int(usage.get("prompt_tokens") or 0)
                        completion_tokens = int(usage.get("completion_tokens") or 0)
                    else:
                        prompt_tokens, completion_tokens = len(system + user) // 4, len("".join(received)) // 4
                    with anyio.CancelScope(shield=True):  # the browser left: still write the row
                        async with as_worker(pool, tenant_id) as conn:
                            await self._log_usage(
                                conn, answered_model, prompt_tokens, completion_tokens, ref_table, ref_id, None
                            )
            finally:
                with anyio.CancelScope(shield=True):
                    await response.aclose()  # stops the OpenAI generation
        finally:
            with anyio.CancelScope(shield=True):
                await slot.__aexit__(None, None, None)

    async def _preflight(self, pool: asyncpg.Pool, tenant_id: UUID) -> str:
        # Short transactions only: no DB transaction stays open during the (slow) model call, and the usage row is
        # committed even if the caller's own work fails afterwards.
        try:
            async with as_worker(pool, tenant_id) as conn:
                await ensure_access(conn, self._settings)
                await ensure_token_budget(conn, self._settings, worker=True)
                key = await self._api_key(conn)
        except PaymentRequired as exc:
            raise JobFailed(exc.error_code) from exc
        if key is None:
            raise JobFailed("llm_not_configured", "no OpenAI key: set one in /admin or GAZI_OPENAI_API_KEY")
        return key

    @staticmethod
    def _body(
        model: str,
        system: str,
        user: str,
        output: type[BaseModel],
        temperature: float,
        web_search: bool,
        files: Sequence[tuple[str, str, bytes]],
        responses_api: bool,
    ) -> dict[str, Any]:
        schema = {"name": output.__name__, "schema": strict_schema(output), "strict": True}
        body: dict[str, Any]
        if responses_api:
            content: list[dict[str, str]] = [{"type": "input_text", "text": user}]
            for name, content_type, data_bytes in files:
                encoded = f"data:{content_type};base64,{base64.b64encode(data_bytes).decode()}"
                if content_type == "application/pdf":
                    content.append({"type": "input_file", "filename": name, "file_data": encoded})
                else:
                    content.append({"type": "input_image", "image_url": encoded})
            body = {
                "model": model,
                "instructions": system,
                "input": [{"role": "user", "content": content}],
                "text": {"format": {"type": "json_schema", **schema}},
            }
            if web_search:
                body["tools"] = [{"type": "web_search"}]
        else:
            body = {
                "model": model,
                "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
                "response_format": {"type": "json_schema", "json_schema": schema},
            }
        if not model.startswith(("gpt-5", "o")):  # reasoning models only accept their default temperature
            body["temperature"] = temperature
        return body

    async def _send(
        self, tenant_id: UUID, model: str, key: str, url: str, body: dict[str, Any] | None
    ) -> dict[str, Any]:
        """POST the body (or GET when there is none) and classify errors: retry later, or fail for good."""
        async with self._limits.slot(tenant_id, "openai"):
            try:
                headers = {"Authorization": f"Bearer {key}"}
                timeout = httpx.Timeout(120, connect=10)
                if body is None:
                    response = await self._http.get(url, headers=headers, timeout=timeout)
                else:
                    response = await self._http.post(url, json=body, headers=headers, timeout=timeout)
            except httpx.TimeoutException as exc:
                log.warning("llm.timeout", model=model)
                raise Retry(defer=20) from exc
            except httpx.HTTPError as exc:
                log.warning("llm.unreachable", model=model, error_type=type(exc).__name__)
                raise Retry(defer=30) from exc

        if response.status_code == 429 or response.status_code >= 500:
            wait = float(response.headers.get("retry-after", "20") or 20)
            log.warning("llm.retryable", status=response.status_code, model=model)
            raise Retry(defer=min(max(wait, 5), 300))
        if response.status_code >= 400:
            log.error("llm.rejected", status=response.status_code, model=model, error_code="llm_rejected")
            raise JobFailed("llm_rejected", f"OpenAI returned {response.status_code}")
        data: dict[str, Any] = response.json()
        return data

    async def _finish(
        self,
        pool: asyncpg.Pool,
        tenant_id: UUID,
        data: dict[str, Any],
        responses_api: bool,
        output: type[T],
        model: str,
        ref_table: str,
        ref_id: UUID | None,
        job_id: str | None,
    ) -> LlmResult:
        usage = data.get("usage") or {}
        # shortcut: web search calls are billed per search on top of tokens; cost_usd_est counts tokens only.
        prompt_tokens = int(usage.get("input_tokens" if responses_api else "prompt_tokens") or 0)
        completion_tokens = int(usage.get("output_tokens" if responses_api else "completion_tokens") or 0)
        async with as_worker(pool, tenant_id) as conn:
            await self._log_usage(
                conn, data.get("model") or model, prompt_tokens, completion_tokens, ref_table, ref_id, job_id
            )

        try:
            if responses_api:  # the answer is the output_text part of the "message" item (search calls come first)
                answer = next(
                    part["text"]
                    for item in data["output"]
                    if item.get("type") == "message"
                    for part in item.get("content", [])
                    if part.get("type") == "output_text"
                )
            else:
                answer = data["choices"][0]["message"]["content"]
            parsed = output.model_validate(json.loads(answer))
        except (KeyError, IndexError, TypeError, ValueError, ValidationError, StopIteration) as exc:
            log.warning("llm.bad_output", model=model, error_code="llm_bad_output")
            raise JobFailed("llm_bad_output", type(exc).__name__) from exc
        return LlmResult(parsed, data.get("model") or model, prompt_tokens, completion_tokens)

    async def _log_usage(
        self,
        conn: asyncpg.Connection,
        model: str,
        prompt_tokens: int,
        completion_tokens: int,
        ref_table: str,
        ref_id: UUID | None,
        job_id: str | None,
    ) -> None:
        base = next((m for m in PRICES if model.startswith(m)), None)
        price_in, price_out = PRICES[base] if base else _DEFAULT_PRICE
        cost = (price_in * prompt_tokens + price_out * completion_tokens) / Decimal(1_000_000)
        await conn.execute(
            """
            insert into public.usage_logs (kind, provider, model, prompt_tokens, completion_tokens, cost_usd_est,
                                           ref_table, ref_id, job_id)
            values ('llm', 'openai', $1, $2, $3, $4, $5, $6, $7)
            """,
            model,
            prompt_tokens,
            completion_tokens,
            cost,
            ref_table,
            ref_id,
            job_id,
        )


class StringFieldReader:
    """Decodes one string field of a JSON object while it streams in, e.g. the "body" of {"body": "Hi\\nAna"}.

    feed() takes raw chunks (split anywhere, even inside an escape) and returns the newly decoded text. Strict
    structured output (rule 5) still parses the whole answer at the end; this only shows it as it is typed.
    """

    _ESCAPES: ClassVar[dict[str, str]] = {
        '"': '"',
        "\\": "\\",
        "/": "/",
        "b": "\b",
        "f": "\f",
        "n": "\n",
        "r": "\r",
        "t": "\t",
    }

    def __init__(self, field: str) -> None:
        # An unescaped quote: inside another string value a quote is always written \\", so it can't match there.
        self._start = re.compile(r'(?<!\\)"' + re.escape(field) + r'"\s*:\s*"')
        self._buf = ""
        self._pos: int | None = None
        self._done = False

    def feed(self, chunk: str) -> str:
        self._buf += chunk
        if self._pos is None:
            m = self._start.search(self._buf)
            if m is None:
                return ""
            self._pos = m.end()
        out: list[str] = []
        buf, pos = self._buf, self._pos
        while not self._done and pos < len(buf):
            c = buf[pos]
            if c == '"':
                self._done = True
                break
            if c != "\\":
                out.append(c)
                pos += 1
                continue
            if pos + 1 >= len(buf):
                break  # the escape is split across chunks: wait for the rest
            e = buf[pos + 1]
            if e != "u":
                out.append(self._ESCAPES.get(e, e))
                pos += 2
                continue
            if pos + 6 > len(buf):
                break
            code = int(buf[pos + 2 : pos + 6], 16)
            if 0xD800 <= code < 0xDC00:  # a surrogate pair: \\uD83D\\uDE00
                if pos + 12 > len(buf):
                    break
                low = int(buf[pos + 8 : pos + 12], 16)
                out.append(chr(0x10000 + ((code - 0xD800) << 10) + (low - 0xDC00)))
                pos += 12
                continue
            out.append(chr(code))
            pos += 6
        self._pos = pos
        return "".join(out)
