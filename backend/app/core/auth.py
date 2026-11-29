"""JWT verification. The ONLY place tokens are verified (a later switch to JWKS is a change here only)."""

import uuid
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any

import jwt
from fastapi import Depends, Header

from app.core.config import get_settings
from app.core.errors import Forbidden, Unauthorized

ROLE_RANK = {"viewer": 1, "member": 2, "admin": 3, "owner": 4}


@dataclass(frozen=True)
class Principal:
    user_id: uuid.UUID
    tenant_id: uuid.UUID
    role: str
    claims: dict[str, Any]


def verify_token(token: str, secret: str) -> Principal:
    try:
        claims = jwt.decode(
            token, secret, algorithms=["HS256"], audience="authenticated", options={"require": ["exp", "sub"]}
        )
        user_id = uuid.UUID(claims["sub"])
        # tenant_id comes only from the claim injected by app.custom_access_token_hook.
        tenant_id = uuid.UUID(claims["tenant_id"])
    except (jwt.PyJWTError, KeyError, ValueError, TypeError) as exc:
        raise Unauthorized("Invalid or missing access token") from exc
    role = claims.get("tenant_role")
    if role not in ROLE_RANK:
        raise Unauthorized("Token has no tenant role")
    return Principal(user_id=user_id, tenant_id=tenant_id, role=role, claims=claims)


async def current_principal(authorization: str | None = Header(default=None)) -> Principal:
    scheme, _, token = (authorization or "").partition(" ")
    if scheme.lower() != "bearer" or not token:
        raise Unauthorized("Missing bearer token")
    return verify_token(token, get_settings().jwt_secret.get_secret_value())


async def current_tenant(principal: Principal = Depends(current_principal)) -> uuid.UUID:
    return principal.tenant_id


def require_role(min_role: str) -> Callable[..., Awaitable[Principal]]:
    """Fast-path check on the JWT role; RLS re-checks the live membership on every query."""
    needed = ROLE_RANK[min_role]

    async def dep(principal: Principal = Depends(current_principal)) -> Principal:
        if ROLE_RANK[principal.role] < needed:
            raise Forbidden(f"Requires role {min_role}")
        return principal

    return dep
