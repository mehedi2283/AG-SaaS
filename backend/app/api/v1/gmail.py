from __future__ import annotations

import base64
import hashlib
import secrets
from urllib.parse import urlencode

import asyncpg
import httpx
from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, Field

from app.api.deps import get_crypto, get_pool
from app.api.public import get_http
from app.core.auth import TenantContext, require_role
from app.core.config import Settings, app_settings
from app.core.crypto import Crypto, aad
from app.core.errors import Forbidden, Unprocessable
from app.db.tenant_tx import as_user, as_worker

router = APIRouter(prefix="/gmail", tags=["Gmail"])
BASE = "https://gmail.googleapis.com/gmail/v1/users/me"
GOOGLE_EXCHANGE = "https://oauth2.googleapis.com/token"
SCOPES = ["https://www.googleapis.com/auth/gmail." + s for s in ("send", "metadata")]


async def owner(
    ctx: TenantContext = Depends(require_role("admin")), pool: asyncpg.Pool = Depends(get_pool)
) -> TenantContext:
    if ctx.principal.logged_in_as:
        raise Forbidden("Sign in directly to manage your Gmail account.")
    async with as_user(pool, ctx.principal) as db:
        if not await db.fetchval("select app.has_role('admin')"):
            raise Forbidden("Workspace admin access is required.")
    return ctx


def callback(s: Settings) -> str:
    return s.app_url.rstrip("/") + "/gmail-callback"


def configured(s: Settings) -> bool:
    return bool(s.gmail_client_id and s.gmail_client_secret and s.gmail_client_secret.get_secret_value())


@router.get("")
async def accounts(
    ctx: TenantContext = Depends(owner), pool: asyncpg.Pool = Depends(get_pool), s: Settings = Depends(app_settings)
) -> dict[str, object]:
    async with as_worker(pool, ctx.tenant_id) as db:
        rows = await db.fetch(
            "select email from app.gmail_accounts where owner_id=$1 order by email", ctx.principal.user_id
        )
    return {"configured": configured(s), "accounts": [r["email"] for r in rows]}


def key(ctx: TenantContext, state: str) -> str:
    return f"gmail:{ctx.tenant_id}:{ctx.principal.user_id}:{state}"


@router.post("/connect")
async def connect(
    request: Request, ctx: TenantContext = Depends(owner), s: Settings = Depends(app_settings)
) -> dict[str, object]:
    if not configured(s):
        raise Unprocessable("Google OAuth setup is required on this server.")
    state = secrets.token_urlsafe(32)
    verifier = secrets.token_urlsafe(48)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
    await request.app.state.redis.set(key(ctx, state), verifier, ex=600)
    return {
        "state": state,
        "url": "https://accounts.google.com/o/oauth2/v2/auth?"
        + urlencode(
            dict(
                client_id=s.gmail_client_id,
                redirect_uri=callback(s),
                scope=" ".join(SCOPES),
                response_type="code",
                access_type="offline",
                prompt="consent select_account",
                state=state,
                code_challenge=challenge,
                code_challenge_method="S256",
            )
        ),
    }


class Grant(BaseModel):
    state: str = Field(pattern=r"^[a-zA-Z0-9_-]{43}$")
    code: str = Field(min_length=1, max_length=2048)


@router.post("/complete")
async def complete(
    body: Grant,
    request: Request,
    ctx: TenantContext = Depends(owner),
    s: Settings = Depends(app_settings),
    pool: asyncpg.Pool = Depends(get_pool),
    crypto: Crypto = Depends(get_crypto),
    http: httpx.AsyncClient = Depends(get_http),
) -> dict[str, object]:
    verifier = await request.app.state.redis.getdel(key(ctx, body.state))
    if not verifier or not s.gmail_client_secret:
        raise Unprocessable("Connection expired. Start again.")
    r = await http.post(
        GOOGLE_EXCHANGE,
        data=dict(
            client_id=s.gmail_client_id,
            client_secret=s.gmail_client_secret.get_secret_value(),
            code=body.code,
            grant_type="authorization_code",
            code_verifier=verifier.decode(),
            redirect_uri=callback(s),
        ),
    )
    grant = r.json() if r.is_success else {}
    if not grant.get("refresh_token") or not set(SCOPES).issubset(grant.get("scope", "").split()):
        raise Unprocessable("Approve both Gmail permissions and try again.")
    profile = await http.get(BASE + "/profile", headers={"Authorization": "Bearer " + grant["access_token"]})
    if not profile.is_success:
        raise Unprocessable("Could not read your Gmail profile. Check Gmail API access.")
    email = profile.json()["emailAddress"].lower()
    uid = ctx.principal.user_id
    async with as_worker(pool, ctx.tenant_id) as db:
        dek = await db.fetchval("select wrapped_dek from public.tenants where id=$1", ctx.tenant_id)
        token = crypto.encrypt(dek, grant["refresh_token"].encode(), aad(ctx.tenant_id, f"gmail:{uid}:{email}"))
        await db.execute(
            """insert into app.gmail_accounts(owner_id,email,ciphertext,nonce) values($1,$2,$3,$4)
  on conflict(tenant_id,owner_id,email) do update set ciphertext=excluded.ciphertext,nonce=excluded.nonce""",
            uid,
            email,
            token.ciphertext,
            token.nonce,
        )
    return {"email": email}


@router.delete("")
async def disconnect(
    email: str, ctx: TenantContext = Depends(owner), pool: asyncpg.Pool = Depends(get_pool)
) -> dict[str, object]:
    async with as_worker(pool, ctx.tenant_id) as db:
        await db.execute(
            "update public.campaigns set status='paused' where gmail_owner=$1 and gmail_email=$2 and status='active'",
            ctx.principal.user_id,
            email,
        )
        await db.execute("delete from app.gmail_accounts where owner_id=$1 and email=$2", ctx.principal.user_id, email)
    return {"disconnected": True}
