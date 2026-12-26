from __future__ import annotations

from urllib.parse import quote
from uuid import UUID

import asyncpg
import httpx
from fastapi import APIRouter, Depends, Response, status

from app.api.deps import get_crypto, get_pool, get_queue, tenant_db
from app.api.public import get_http
from app.core.auth import TenantContext, current_tenant, require_role
from app.core.config import Settings, app_settings
from app.core.crypto import Crypto
from app.domain.briefs import service
from app.domain.briefs.schemas import (
    BriefLinkCreated,
    BriefLinkIn,
    BriefLinkOut,
    BriefSubmissionOut,
    BuyerLookup,
    SignatureToSender,
)
from app.domain.campaigns import service as campaigns
from app.domain.campaigns.schemas import CampaignIn, CampaignOut
from app.domain.senders.schemas import SenderOut
from app.queue import JobQueue

router = APIRouter(tags=["client links"])


@router.post("/brief-links/buyer-contacts")
async def buyer_contacts(
    body: BuyerLookup,
    ctx: TenantContext = Depends(require_role("admin")),
    pool: asyncpg.Pool = Depends(get_pool),
    crypto: Crypto = Depends(get_crypto),
    http: httpx.AsyncClient = Depends(get_http),
) -> list[dict[str, str]]:
    return await service.buyer_contacts(pool, crypto, http, ctx.tenant_id, body.buyers)


@router.get("/brief-links")
async def list_links(
    _: TenantContext = Depends(require_role("admin")), conn: asyncpg.Connection = Depends(tenant_db)
) -> list[BriefLinkOut]:
    return await service.list_links(conn)


@router.post("/brief-links", status_code=status.HTTP_201_CREATED)
async def create_link(
    body: BriefLinkIn,
    ctx: TenantContext = Depends(require_role("admin")),
    conn: asyncpg.Connection = Depends(tenant_db),
) -> BriefLinkCreated:
    return await service.create_link(conn, ctx, body.name)


@router.post("/brief-links/in-app", status_code=status.HTTP_201_CREATED)
async def in_app_link(
    ctx: TenantContext = Depends(require_role("admin")),
    conn: asyncpg.Connection = Depends(tenant_db),
) -> BriefLinkCreated:
    """A private link for filling the client page inside the app (New campaign). Hidden from the links list."""
    return await service.create_link(conn, ctx, "In-app campaign setup", in_app=True)


@router.post("/brief-submissions/{submission_id}/campaign", status_code=status.HTTP_201_CREATED)
async def campaign_from_answers(
    submission_id: UUID,
    body: CampaignIn,
    ctx: TenantContext = Depends(require_role("admin")),
    conn: asyncpg.Connection = Depends(tenant_db),
    pool: asyncpg.Pool = Depends(get_pool),
    crypto: Crypto = Depends(get_crypto),
    http: httpx.AsyncClient = Depends(get_http),
    settings: Settings = Depends(app_settings),
    queue: JobQueue = Depends(get_queue),
) -> CampaignOut:
    return await campaigns.create_from_brief(conn, ctx, pool, crypto, http, settings, queue, submission_id, body)


@router.post("/brief-links/{link_id}/revoke", status_code=status.HTTP_204_NO_CONTENT)
async def revoke_link(
    link_id: UUID,
    ctx: TenantContext = Depends(require_role("admin")),
    conn: asyncpg.Connection = Depends(tenant_db),
) -> Response:
    await service.revoke_link(conn, ctx, link_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/brief-submissions")
async def list_submissions(
    link_id: UUID | None = None,
    _: TenantContext = Depends(current_tenant),
    conn: asyncpg.Connection = Depends(tenant_db),
) -> list[BriefSubmissionOut]:
    return await service.list_submissions(conn, link_id)


@router.post("/brief-submissions/{submission_id}/signature-to-sender")
async def signature_to_sender(
    submission_id: UUID,
    body: SignatureToSender,
    ctx: TenantContext = Depends(require_role("admin")),
    conn: asyncpg.Connection = Depends(tenant_db),
    crypto: Crypto = Depends(get_crypto),
) -> SenderOut:
    return await service.signature_to_sender(conn, ctx, crypto, submission_id, body.sender_id)


@router.get("/brief-files/{file_id}")
async def download_file(
    file_id: UUID, _: TenantContext = Depends(current_tenant), conn: asyncpg.Connection = Depends(tenant_db)
) -> Response:
    name, content_type, data = await service.get_file(conn, file_id)
    quoted = quote(name)
    return Response(
        data, media_type=content_type, headers={"content-disposition": f"attachment; filename*=UTF-8''{quoted}"}
    )
