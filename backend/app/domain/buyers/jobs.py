"""find_buyers: runs one buyer search as an OpenAI background research response.

First run (status queued): claim the row, gather the supplier's HubSpot details and catalogues, start the research,
then re-enqueue itself to poll. Later runs (researching): poll; still running -> re-enqueue with a delay (never sleep
in a worker); finished -> store the buyers. The reconciler re-enqueues a search whose poll chain broke.
"""

from __future__ import annotations

import json
from typing import Any
from uuid import UUID

import structlog
from arq import Retry

from app.db.tenant_tx import as_worker
from app.domain.integrations.secrets import provider_config
from app.llm.client import LlmClient
from app.llm.outputs import BuyerResearch
from app.llm.prompts import ensure_prompt
from app.providers.http import ProviderError
from app.providers.hubspot import HubSpotClient
from app.queue import QUEUE_LLM, JobQueue
from app.workers.context import JobFailed, tenant_job

log = structlog.get_logger()

POLL_SECONDS = 30
MAX_POLLS = 120  # ~1 hour; deep research normally takes 5-15 minutes


async def _fail(ctx: dict[str, Any], tenant_id: UUID, search_id: UUID, code: str) -> None:
    async with as_worker(ctx["pool"], tenant_id) as conn:
        await conn.execute(
            "update public.buyer_searches set status = 'failed', error_code = $1 where id = $2 and status <> 'done'",
            code,
            search_id,
        )


async def _poll_later(ctx: dict[str, Any], tenant_id: UUID, search_id: UUID, n: int) -> None:
    queue: JobQueue = ctx["queue"]
    await queue.enqueue(
        "find_buyers",
        tenant_id,
        str(search_id),
        job_id=f"buyers:{search_id}:poll:{n}",
        queue=QUEUE_LLM,
        defer_seconds=POLL_SECONDS,
    )


@tenant_job
async def find_buyers(ctx: dict[str, Any], tenant_id: UUID, search_id: str) -> dict[str, Any]:
    sid = UUID(search_id)
    llm: LlmClient = ctx["llm"]
    async with as_worker(ctx["pool"], tenant_id) as conn:
        row = await conn.fetchrow(
            "select status, response_id, polls, supplier, region, instructions, max_results, model,"
            " prompt_version from public.buyer_searches where id = $1",
            sid,
        )
    if row is None or row["status"] in ("draft", "done", "failed", "cancelled"):
        return {"skipped": row["status"] if row else "missing"}

    if row["status"] == "queued" or row["response_id"] is None:
        return await _start(ctx, tenant_id, sid, row)

    try:
        result = await llm.poll_research(
            ctx["pool"],
            tenant_id,
            row["response_id"],
            model=row["model"],
            output=BuyerResearch,
            ref_table="buyer_searches",
            ref_id=sid,
            job_id=ctx.get("job_id"),
        )
    except JobFailed as exc:
        await _fail(ctx, tenant_id, sid, exc.error_code)
        raise
    if result is None:
        if row["polls"] >= MAX_POLLS:
            await _fail(ctx, tenant_id, sid, "research_timeout")
            raise JobFailed("research_timeout", "the research didn't finish within an hour")
        async with as_worker(ctx["pool"], tenant_id) as conn:
            await conn.execute("update public.buyer_searches set polls = polls + 1 where id = $1", sid)
        await _poll_later(ctx, tenant_id, sid, row["polls"] + 1)
        return {"polling": row["polls"] + 1}

    research: BuyerResearch = result.output
    seen: set[str] = set()
    buyers = []
    for b in research.buyers:
        key = b.company.strip().lower()
        if key and key not in seen:
            seen.add(key)
            buyers.append(b.model_dump())
    buyers = buyers[: row["max_results"]]
    async with as_worker(ctx["pool"], tenant_id) as conn:
        await conn.execute(
            "update public.buyer_searches set status = 'done', summary = $1, results = $2, error_code = null"
            " where id = $3 and status = 'researching'",
            research.summary,
            buyers,
            sid,
        )
    log.info("buyers.found", search_id=search_id, buyers=len(buyers))
    return {"buyers": len(buyers)}


async def _start(ctx: dict[str, Any], tenant_id: UUID, sid: UUID, row: Any) -> dict[str, Any]:
    llm: LlmClient = ctx["llm"]
    supplier = row["supplier"] if isinstance(row["supplier"], dict) else json.loads(row["supplier"])
    async with as_worker(ctx["pool"], tenant_id) as conn:
        # Claim it, so a second copy of this job (reconciler) doesn't start a second paid research run.
        claimed = await conn.fetchval(
            "update public.buyer_searches set status = 'researching', polls = 0 where id = $1"
            " and (status = 'queued' or (status = 'researching' and response_id is null)) returning id",
            sid,
        )
        if claimed is None:
            return {"skipped": "already_started"}
        prompt = await ensure_prompt(conn, "buyer_research", row["model"])
        files = await conn.fetch(
            "select name, content_type, data from public.buyer_search_files where search_id = $1 order by created_at",
            sid,
        )
        try:
            config = await provider_config(conn, ctx["crypto"], tenant_id, "hubspot")
        except JobFailed:
            config = None  # research still works from the name and catalogues
    details = {"name": supplier.get("name", "")}
    if config is not None and supplier.get("id"):
        try:
            details = await HubSpotClient(ctx["http"], config["api_key"]).company(str(supplier["id"])) or details
        except ProviderError as exc:
            log.warning("buyers.hubspot_details_failed", status=exc.status, error_code="hubspot_failed")
    user = prompt.render(
        {
            "supplier": "\n".join(f"{k.replace('_', ' ')}: {v}" for k, v in details.items()),
            "region": row["region"],
            "max_results": row["max_results"],
            "instructions": row["instructions"] or "none",
            "attachments": ", ".join(f["name"] for f in files) or "none",
        }
    )
    try:
        response_id = await llm.start_research(
            ctx["pool"],
            tenant_id,
            model=row["model"],
            system=prompt.system,
            user=user,
            output=BuyerResearch,
            files=[(f["name"], f["content_type"], bytes(f["data"])) for f in files],
        )
    except Retry:
        async with as_worker(ctx["pool"], tenant_id) as conn:  # give the claim back; ARQ runs this job again
            await conn.execute("update public.buyer_searches set status = 'queued' where id = $1", sid)
        raise
    except JobFailed as exc:
        await _fail(ctx, tenant_id, sid, exc.error_code)
        raise
    async with as_worker(ctx["pool"], tenant_id) as conn:
        saved = await conn.fetchval(
            "update public.buyer_searches set response_id = $1, prompt_template_id = $2, prompt_version = $3"
            " where id = $4 and status = 'researching' returning id",
            response_id,
            prompt.id,
            prompt.version,
            sid,
        )
    if saved is None:  # stopped or deleted while the research was starting: don't let it run on, paid
        await llm.cancel_research(ctx["pool"], tenant_id, response_id)
        return {"skipped": "stopped"}
    await _poll_later(ctx, tenant_id, sid, 0)
    log.info("buyers.research_started", search_id=str(sid), files=len(files))
    return {"started": response_id}
