"""The streamed manual Redraft (POST /v1/replies/{id}/redraft/stream), with OpenAI's SSE stream recorded."""

from __future__ import annotations

import json
from typing import Any
from uuid import UUID

import httpx
import psycopg
import pytest
from pydantic import SecretStr

from app.core.config import Settings
from app.db.tenant_tx import as_worker
from app.domain.replies.jobs import draft_inputs, handle_webhook_event
from app.domain.replies.service import _events
from app.llm.client import LlmClient
from app.llm.outputs import ReplyDraft
from app.workers.limits import RateLimiter
from tests.api.conftest import FakeQueue, auth
from tests.api.test_campaigns_leads import LeadsHarness, lapi  # noqa: F401
from tests.api.test_generation import FakeRedis
from tests.api.test_replies import ctx_for, launched, reply_event
from tests.rls.conftest import Seed

pytestmark = pytest.mark.anyio

GOOD = "Great to hear, Ana.\nNext Tuesday or Wednesday works for a 20-minute call. Which suits you?"


def openai_stream(text: str, sent: list[dict[str, Any]], *, piece: int = 7) -> httpx.AsyncClient:
    """OpenAI's chat-completions SSE: the strict-JSON answer in small content deltas, then usage, then [DONE]."""

    def handler(request: httpx.Request) -> httpx.Response:
        sent.append(json.loads(request.content))
        raw = json.dumps({"body": text})
        chunks = [
            {"model": "gpt-5.5", "choices": [{"index": 0, "delta": {"content": raw[i : i + piece]}}]}
            for i in range(0, len(raw), piece)
        ]
        chunks.append({"model": "gpt-5.5", "choices": [], "usage": {"prompt_tokens": 321, "completion_tokens": 45}})
        body = "".join(f"data: {json.dumps(c)}\n\n" for c in chunks) + "data: [DONE]\n\n"
        return httpx.Response(200, content=body.encode(), headers={"content-type": "text/event-stream"})

    return httpx.AsyncClient(transport=httpx.MockTransport(handler))


class BusyRedis(FakeRedis):
    async def eval(self, *_: Any) -> int:
        return 5000  # the token bucket is empty: wait 5 s


async def classified_reply(lapi: LeadsHarness, seed: Seed, settings: Settings) -> tuple[UUID, dict[str, str], str]:
    tenant_id, headers, _, path = await launched(lapi, seed, settings)
    await lapi.client.post(path, json=reply_event())
    ctx = ctx_for(lapi, settings, [{"intent": "interested", "confidence": 0.93, "rationale": "Asks for a call."}], [])
    result = await handle_webhook_event(ctx, str(tenant_id), *lapi.queue.jobs[-1]["args"])
    return tenant_id, headers, result["reply_id"]


def use_llm(lapi: LeadsHarness, settings: Settings, http: httpx.AsyncClient, redis: Any = None) -> LlmClient:
    local = settings.model_copy(update={"openai_api_key": SecretStr("sk-test")})
    llm = LlmClient(http, local, RateLimiter(redis or FakeRedis()), lapi.crypto)
    lapi.app.state.llm = llm
    return llm


def events(text: str) -> list[dict[str, Any]]:
    return [json.loads(line[6:]) for line in text.splitlines() if line.startswith("data: ")]


async def test_redraft_streams_the_draft_then_saves_it(
    lapi: LeadsHarness, seed: Seed, settings: Settings, superuser: psycopg.Connection
) -> None:
    tenant_id, headers, reply_id = await classified_reply(lapi, seed, settings)
    sent: list[dict[str, Any]] = []
    use_llm(lapi, settings, openai_stream(GOOD, sent))

    r = await lapi.client.post(f"/v1/replies/{reply_id}/redraft/stream", headers=headers)
    assert r.status_code == 200 and r.headers["content-type"].startswith("text/event-stream")
    got = events(r.text)
    deltas = [e for e in got if e["type"] == "delta"]
    assert len(deltas) > 3 and "".join(e["text"] for e in deltas) == GOOD  # typed out, not one block
    assert got[-1] == {
        "type": "done",
        "status": "awaiting_approval",  # auto-reply is off
        "problems": [],
        "draft_body": GOOD,
        "auto_send": False,
    }

    # The OpenAI call kept the rules: strict JSON schema, streamed with usage.
    request = sent[0]
    assert request["stream"] is True and request["stream_options"] == {"include_usage": True}
    assert request["response_format"]["json_schema"]["strict"] is True

    saved = superuser.execute(
        "select draft_body, status, prompt_version, error_code from public.replies where id = %s", [reply_id]
    ).fetchone()
    assert saved is not None and saved[0] == GOOD and saved[1] == "awaiting_approval" and saved[2] and saved[3] is None
    usage = superuser.execute(
        "select prompt_tokens, completion_tokens, model from public.usage_logs"
        " where tenant_id = %s and ref_table = 'replies' and ref_id = %s and job_id is null",
        [tenant_id, reply_id],
    ).fetchall()
    assert usage == [(321, 45, "gpt-5.5")]  # exact counts from the stream's usage chunk


async def test_guard_problems_hold_the_draft_for_a_person(
    lapi: LeadsHarness, seed: Seed, settings: Settings, superuser: psycopg.Connection
) -> None:
    _, headers, reply_id = await classified_reply(lapi, seed, settings)
    use_llm(lapi, settings, openai_stream("Happy to set up a call next week.\n\nBest regards,\nRahim", []))
    r = await lapi.client.post(f"/v1/replies/{reply_id}/redraft/stream", headers=headers)
    done = events(r.text)[-1]
    assert done["type"] == "done" and done["problems"] and done["draft_body"] is None
    assert done["status"] == "awaiting_approval"
    saved = superuser.execute("select draft_body, status, error_code from public.replies where id = %s", [reply_id])
    assert saved.fetchone() == (None, "awaiting_approval", "guard_rejected")  # as the draft_reply job saves it


async def test_quota_rate_limit_and_other_workspaces_fail_before_streaming(
    lapi: LeadsHarness, seed: Seed, settings: Settings, superuser: psycopg.Connection
) -> None:
    tenant_id, headers, reply_id = await classified_reply(lapi, seed, settings)
    url = f"/v1/replies/{reply_id}/redraft/stream"
    sent: list[dict[str, Any]] = []

    other = auth(seed.a.users["owner"], seed.a.id, "owner")
    use_llm(lapi, settings, openai_stream(GOOD, sent))
    r = await lapi.client.post(url, headers=other)
    assert r.status_code == 404  # RLS: not this workspace's reply

    use_llm(lapi, settings, openai_stream(GOOD, sent), BusyRedis())
    r = await lapi.client.post(url, headers=headers)
    assert r.status_code == 429 and r.json()["error_code"] == "llm_rate_limited"

    superuser.execute(
        "insert into public.usage_logs (tenant_id, kind, provider, model, prompt_tokens) values (%s, 'llm', 'openai',"
        " 'gpt-5.5', %s)",
        [tenant_id, settings.included_tokens + 1],
    )
    use_llm(lapi, settings, openai_stream(GOOD, sent))
    r = await lapi.client.post(url, headers=headers)
    assert r.status_code == 402 and r.json()["error_code"] == "llm_quota_exceeded"
    assert r.headers["content-type"].startswith("application/problem+json")
    assert sent == []  # OpenAI was never called


async def test_a_closed_stream_logs_usage_and_saves_nothing(
    lapi: LeadsHarness, seed: Seed, settings: Settings, superuser: psycopg.Connection
) -> None:
    tenant_id, _, reply_id = await classified_reply(lapi, seed, settings)
    llm = use_llm(lapi, settings, openai_stream(GOOD, []))
    rid = UUID(reply_id)
    async with as_worker(lapi.pool, tenant_id) as conn:
        inputs = await draft_inputs(conn, rid, settings)
    assert inputs is not None
    deltas = llm.stream_text(
        lapi.pool,
        tenant_id,
        model=inputs.model,
        system=inputs.prompt.system,
        user=inputs.user,
        output=ReplyDraft,
        temperature=inputs.prompt.temperature,
        ref_table="replies",
        ref_id=rid,
    )
    await anext(deltas)
    stream = _events(deltas, lapi.pool, FakeQueue(), tenant_id, rid, inputs)
    first = await anext(stream)
    assert json.loads(first[6:])["type"] == "delta"
    await stream.aclose()  # the browser went away

    saved = superuser.execute("select draft_body, status from public.replies where id = %s", [reply_id]).fetchone()
    assert saved == (None, "classified")  # no partial draft
    usage = superuser.execute(
        "select prompt_tokens, completion_tokens from public.usage_logs where ref_id = %s and job_id is null", [rid]
    ).fetchall()
    assert len(usage) == 1 and usage[0][0] > 0  # estimated, since the usage chunk never arrived
