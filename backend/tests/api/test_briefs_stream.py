"""Write example / Rewrite typed out live (POST /public/brief/{token}/example/stream), OpenAI streams recorded."""

from __future__ import annotations

import json
from typing import Any

import httpx
import psycopg
import pytest
from pydantic import SecretStr

from app.core.config import Settings
from app.core.crypto import Crypto
from app.llm.client import LlmClient
from app.workers.limits import RateLimiter
from tests.api.conftest import Harness
from tests.api.test_briefs import PDF, _link, bapi  # noqa: F401
from tests.api.test_generation import FakeRedis
from tests.rls.conftest import Seed

pytestmark = pytest.mark.anyio

GOOD = {
    "subject": "Organic spices for Foodco",
    "body": "Hello,\n\nWe export certified organic spice blends. Could I send our catalogue?",
    "findings": [{"fact": "Foodco sells organic food.", "source": "HubSpot"}],
}
SIGNED_OFF = {**GOOD, "body": "Hello, we export spice blends.\n\nBest regards,\nRahim"}


def _chat_stream(answer: dict[str, Any]) -> str:
    raw = json.dumps(answer)
    chunks = [{"model": "gpt-5.5", "choices": [{"delta": {"content": raw[i : i + 9]}}]} for i in range(0, len(raw), 9)]
    chunks.append({"model": "gpt-5.5", "choices": [], "usage": {"prompt_tokens": 500, "completion_tokens": 60}})
    return "".join(f"data: {json.dumps(c)}\n\n" for c in chunks) + "data: [DONE]\n\n"


def _responses_stream(answer: dict[str, Any]) -> str:
    raw = json.dumps(answer)
    events: list[dict[str, Any]] = [
        {"type": "response.created"},
        {"type": "response.web_search_call.searching"},
        {"type": "response.web_search_call.completed"},
    ]
    events += [{"type": "response.output_text.delta", "delta": raw[i : i + 9]} for i in range(0, len(raw), 9)]
    events.append(
        {
            "type": "response.completed",
            "response": {"model": "gpt-5.5", "usage": {"input_tokens": 9000, "output_tokens": 300}},
        }
    )
    return "".join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n" for e in events)


def openai(answers: list[dict[str, Any]], sent: list[tuple[str, dict[str, Any]]]) -> httpx.AsyncClient:
    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        sent.append((request.url.path, body))
        answer = answers.pop(0)
        stream = _responses_stream(answer) if request.url.path == "/v1/responses" else _chat_stream(answer)
        return httpx.Response(200, content=stream.encode(), headers={"content-type": "text/event-stream"})

    return httpx.AsyncClient(transport=httpx.MockTransport(handler))


def use_llm(h: Harness, settings: Settings, crypto: Crypto, http: httpx.AsyncClient) -> None:
    local = settings.model_copy(update={"openai_api_key": SecretStr("sk-test")})
    h.app.state.llm = LlmClient(http, local, RateLimiter(FakeRedis()), crypto)  # type: ignore[attr-defined]


def events(text: str) -> list[dict[str, Any]]:
    return [json.loads(line[6:]) for line in text.splitlines() if line.startswith("data: ")]


BODY = {"supplier_id": "2", "buyer_id": "1", "prompt": "Propose our organic range."}


async def test_example_types_out_live_and_finishes_with_the_findings(
    bapi: Harness, seed: Seed, settings: Settings, crypto: Crypto, superuser: psycopg.Connection
) -> None:
    _, token = await _link(bapi, seed)
    sent: list[tuple[str, dict[str, Any]]] = []
    use_llm(bapi, settings, crypto, openai([GOOD], sent))
    r = await bapi.client.post(f"/public/brief/{token}/example/stream", json=BODY)
    assert r.status_code == 200 and r.headers["content-type"].startswith("text/event-stream")
    got = events(r.text)
    typed = {
        f: "".join(e["text"] for e in got if e["type"] == "delta" and e["field"] == f) for f in ("subject", "body")
    }
    assert typed == {"subject": GOOD["subject"], "body": GOOD["body"]}
    assert len([e for e in got if e["type"] == "delta"]) > 4  # several pieces, not one block
    done = got[-1]
    assert done["type"] == "done" and done["body"] == GOOD["body"] and done["prompt_version"] == 6
    assert done["findings"] == [{"fact": "Foodco sells organic food.", "source": "HubSpot"}]
    path, request = sent[0]
    assert path == "/v1/chat/completions" and request["stream"] is True
    assert request["stream_options"] == {"include_usage": True}
    rows = superuser.execute(
        "select prompt_tokens, completion_tokens from public.usage_logs where ref_table = 'brief_links'"
        " order by created_at desc limit 1"
    ).fetchall()
    assert rows == [(500, 60)]


async def test_research_streams_through_the_responses_api_with_a_searching_status(
    bapi: Harness, seed: Seed, settings: Settings, crypto: Crypto, superuser: psycopg.Connection
) -> None:
    _, token = await _link(bapi, seed)
    file = (await bapi.client.post(f"/public/brief/{token}/files", params={"name": "c.pdf"}, content=PDF)).json()
    sent: list[tuple[str, dict[str, Any]]] = []
    use_llm(bapi, settings, crypto, openai([GOOD], sent))
    body = {**BODY, "research": True, "file_ids": [file["id"]]}
    got = events((await bapi.client.post(f"/public/brief/{token}/example/stream", json=body)).text)
    assert {"type": "status", "status": "searching"} in got
    assert "".join(e["text"] for e in got if e["type"] == "delta" and e["field"] == "body") == GOOD["body"]
    assert got[-1]["type"] == "done"
    path, request = sent[0]
    assert path == "/v1/responses" and request["stream"] is True and request["tools"] == [{"type": "web_search"}]
    assert request["input"][0]["content"][1]["type"] == "input_file"
    rows = superuser.execute(
        "select prompt_tokens, completion_tokens from public.usage_logs where ref_table = 'brief_links'"
        " order by created_at desc limit 1"
    ).fetchall()
    assert rows == [(9000, 300)]  # from the response.completed event


async def test_a_guard_hit_retries_once_live_then_gives_up(
    bapi: Harness, seed: Seed, settings: Settings, crypto: Crypto
) -> None:
    _, token = await _link(bapi, seed)
    sent: list[tuple[str, dict[str, Any]]] = []
    use_llm(bapi, settings, crypto, openai([SIGNED_OFF, GOOD], sent))
    got = events((await bapi.client.post(f"/public/brief/{token}/example/stream", json=BODY)).text)
    retry = next(e for e in got if e["type"] == "retry")
    assert any("sign-off" in p for p in retry["problems"])
    assert got[-1]["type"] == "done" and got[-1]["body"] == GOOD["body"]
    assert "broke these rules" in sent[1][1]["messages"][1]["content"]  # the guard's findings fed back

    use_llm(bapi, settings, crypto, openai([SIGNED_OFF, SIGNED_OFF], []))
    got = events((await bapi.client.post(f"/public/brief/{token}/example/stream", json=BODY)).text)
    assert got[-1]["type"] == "error" and got[-1]["error_code"] == "llm_guard_failed"


async def test_quota_and_bad_links_fail_before_streaming(
    bapi: Harness, seed: Seed, settings: Settings, crypto: Crypto, superuser: psycopg.Connection
) -> None:
    _, token = await _link(bapi, seed)
    sent: list[tuple[str, dict[str, Any]]] = []
    use_llm(bapi, settings, crypto, openai([GOOD], sent))
    assert (await bapi.client.post("/public/brief/br_nope/example/stream", json=BODY)).status_code == 404
    tenant_id = superuser.execute(
        "select tenant_id from public.brief_links order by created_at desc limit 1"
    ).fetchone()[0]  # type: ignore[index]
    superuser.execute(
        "insert into public.usage_logs (tenant_id, kind, provider, model, prompt_tokens) values (%s, 'llm', 'openai',"
        " 'gpt-5.5', %s)",
        [tenant_id, settings.included_tokens + 1],
    )
    r = await bapi.client.post(f"/public/brief/{token}/example/stream", json=BODY)
    assert r.status_code == 402 and r.json()["error_code"] == "llm_quota_exceeded" and sent == []
