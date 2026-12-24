"""Owner consent for ChatGPT. Supabase sessions never become MCP credentials."""

from __future__ import annotations

import hashlib
import json
import re
import secrets
import sqlite3
import time
from uuid import UUID

import httpx
from cryptography.fernet import Fernet
from mcp.server.auth.provider import (
    AccessToken,
    AuthorizationCode,
    AuthorizationParams,
    AuthorizeError,
    RefreshToken,
    RegistrationError,
    TokenError,
    construct_redirect_uri,
)
from mcp.shared.auth import OAuthClientInformationFull as Client
from mcp.shared.auth import OAuthToken
from starlette.requests import Request
from starlette.responses import JSONResponse, Response

SCOPE = "gazi.read"
COOKIE = "__Host-gazi-dot"
CALLBACK = re.compile(r"https://chatgpt\.com/connector/oauth/[A-Za-z0-9_-]{1,200}")
ACCESS_TTL = 900
GRANT_TTL = 30 * 86400


def digest(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


class Provider:
    """One process per volume. Each rotation consumes exactly one credential."""

    def __init__(self, base: str, db: sqlite3.Connection, key: bytes, http: httpx.AsyncClient):
        self.base = base
        self.resource = base + "/mcp"
        self.issuer = base + "/dot-oauth"
        self.db = db
        self.cipher = Fernet(key)
        self.http = http
        self.db.row_factory = sqlite3.Row
        self.db.executescript("""
            create table if not exists clients(id text primary key, info blob, expires integer);
            create table if not exists pending(id text primary key, client text, params text, expires integer);
            create table if not exists grants(
                owner text, tenant text, client text, created integer, expires integer,
                code text unique, params text, access text unique, access_exp integer, refresh text unique,
                primary key(owner,tenant)
            );
        """)

    def cleanup(self) -> None:
        for table in ("clients", "pending", "grants"):
            self.db.execute(f"delete from {table} where expires <= unixepoch()")

    async def register_client(self, client_info: Client) -> None:
        urls = client_info.redirect_uris or []
        if len(urls) != 1 or not CALLBACK.fullmatch(str(urls[0])):
            raise RegistrationError("invalid_redirect_uri", "Use the ChatGPT connector-specific callback.")
        if client_info.token_endpoint_auth_method not in ("client_secret_post", "client_secret_basic", "none"):
            raise RegistrationError("invalid_client_metadata", "Unsupported authentication method.")
        with self.db:
            self.cleanup()
            if self.db.execute("select count(*) from clients").fetchone()[0] >= 500:
                raise RegistrationError("invalid_client_metadata", "Registration limit reached.")
            self.db.execute(
                "insert into clients values(?,?,unixepoch()+86400)",
                (client_info.client_id, self.cipher.encrypt(client_info.model_dump_json().encode())),
            )

    async def get_client(self, client_id: str) -> Client | None:
        row = self.db.execute("select info from clients where id=? and expires>unixepoch()", (client_id,)).fetchone()
        return Client.model_validate_json(self.cipher.decrypt(row[0])) if row else None

    async def authorize(self, client: Client, params: AuthorizationParams) -> str:
        if (
            params.resource != self.resource
            or not params.state
            or not re.fullmatch(r"[A-Za-z0-9_-]{43}", params.code_challenge)
        ):
            raise AuthorizeError("invalid_request", "Expected the MCP resource, state and S256 challenge.")
        if set(params.scopes or []) != {SCOPE}:
            raise AuthorizeError("invalid_scope", "Only gazi.read is available.")
        nonce = secrets.token_urlsafe(32)
        with self.db:
            self.cleanup()
            self.db.execute(
                "insert into pending values(?,?,?,unixepoch()+600)",
                (digest(nonce), client.client_id, params.model_dump_json()),
            )
        # Internal redirect intercepted by the app and replaced with an HttpOnly cookie.
        return "/dot-pending/" + nonce

    async def owner(self, request: Request) -> tuple[str, str] | None:
        header = request.headers.get("authorization", "")
        if request.headers.get("origin") != self.base or not header.startswith("Bearer "):
            return None
        resp = await self.http.get(self.base + "/api/v1/me", headers={"authorization": header}, follow_redirects=False)
        if resp.status_code != 200:
            return None
        me = resp.json()
        tenant = me.get("active_tenant_id")
        if not tenant or me.get("logged_in_as") is not None or me.get("active_role") != "owner":
            return None
        if not any(
            w["tenant_id"] == tenant and w["role"] == "owner" and w["membership_status"] == "active"
            for w in me["workspaces"]
        ):
            return None
        return str(UUID(me["user_id"])), str(UUID(tenant))

    async def manage(self, request: Request) -> Response:
        try:
            identity = await self.owner(request)
            body = await request.json()
        except (ValueError, httpx.HTTPError, KeyError):
            return Response(status_code=400)
        if not identity or not isinstance(body, dict):
            return Response(status_code=403)
        action = body.get("action")
        nonce = digest(request.cookies.get(COOKIE, ""))
        with self.db:
            row = self.db.execute("select * from pending where id=? and expires>unixepoch()", (nonce,)).fetchone()
            if action == "status":
                grant = self.db.execute(
                    "select created from grants where owner=? and tenant=? and expires>unixepoch() and access notnull",
                    identity,
                ).fetchone()
                return JSONResponse(
                    {
                        "connected": bool(grant),
                        "since": grant[0] if grant else None,
                        "pending": nonce if row else None,
                        "workspace": identity[1],
                    }
                )
            if body.get("workspace") != identity[1]:
                return Response(status_code=409)
            if action == "disconnect":
                self.db.execute("delete from grants where owner=? and tenant=?", identity)
                return JSONResponse({"connected": False})
            if action not in ("approve", "deny") or not row or body.get("pending") != nonce:
                return Response(status_code=409)
            self.db.execute("delete from pending where id=?", (nonce,))
            params = AuthorizationParams.model_validate_json(row["params"])
            code = None
            if action == "approve":
                code = secrets.token_urlsafe(32)
                self.db.execute(
                    """insert or replace into grants(owner,tenant,client,created,expires,code,params)
                                 values(?,?,?,unixepoch(),unixepoch()+90,?,?)""",
                    (*identity, row["client"], digest(code), row["params"]),
                )
            url = construct_redirect_uri(
                str(params.redirect_uri),
                code=code,
                state=params.state,
                error=None if code else "access_denied",
                iss=self.issuer,
            )
            response = JSONResponse({"redirect": url})
            response.delete_cookie(COOKIE, secure=True, httponly=True, samesite="lax")
            return response

    def lookup(self, field: str, token: str, client: Client | None = None) -> sqlite3.Row | None:
        row: sqlite3.Row | None = self.db.execute(
            f"select * from grants where {field}=? and expires>unixepoch()", (digest(token),)
        ).fetchone()
        if row and client and row["client"] != client.client_id:
            return None
        return row

    async def load_authorization_code(self, client: Client, authorization_code: str) -> AuthorizationCode | None:
        row = self.lookup("code", authorization_code, client)
        if not row:
            return None
        p = json.loads(row["params"])
        return AuthorizationCode(
            code=authorization_code,
            client_id=row["client"],
            expires_at=row["expires"],
            subject=row["owner"],
            **{k: v for k, v in p.items() if k != "state"},
        )

    def issue(self, client: Client, field: str, token: str) -> OAuthToken:
        now = int(time.time())
        access, refresh = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
        with self.db:
            row = self.lookup(field, token, client)
            if not row:
                raise TokenError("invalid_grant", "Grant expired or revoked.")
            expiry = now + GRANT_TTL if field == "code" else row["expires"]
            ttl = min(ACCESS_TTL, expiry - now)
            changed = self.db.execute(
                f"""update grants set code=null,params=null,access=?,access_exp=?,refresh=?,expires=?
                where {field}=? and client=? and expires>unixepoch()""",
                (digest(access), now + ttl, digest(refresh), expiry, digest(token), client.client_id),
            )
            if changed.rowcount != 1:
                raise TokenError("invalid_grant", "Grant already used.")
            self.db.execute("update clients set expires=max(expires,?) where id=?", (expiry + 86400, client.client_id))
        return OAuthToken(access_token=access, refresh_token=refresh, expires_in=ttl, scope=SCOPE)

    async def exchange_authorization_code(self, client: Client, authorization_code: AuthorizationCode) -> OAuthToken:
        return self.issue(client, "code", authorization_code.code)

    async def load_refresh_token(self, client: Client, refresh_token: str) -> RefreshToken | None:
        row = self.lookup("refresh", refresh_token, client)
        return (
            RefreshToken(
                token=refresh_token,
                client_id=row["client"],
                scopes=[SCOPE],
                subject=row["owner"],
                expires_at=row["expires"],
                resource=self.resource,
            )
            if row
            else None
        )

    async def exchange_refresh_token(
        self, client: Client, refresh_token: RefreshToken, scopes: list[str]
    ) -> OAuthToken:
        if scopes != [SCOPE]:
            raise TokenError("invalid_scope", "Expected gazi.read.")
        return self.issue(client, "refresh", refresh_token.token)

    async def load_access_token(self, token: str) -> AccessToken | None:
        row = self.lookup("access", token)
        if not row or row["access_exp"] <= time.time():
            return None
        return AccessToken(
            token=token,
            client_id=row["client"],
            subject=row["owner"],
            resource=self.resource,
            scopes=[SCOPE],
            expires_at=row["access_exp"],
            claims={"sub": row["owner"], "tenant_id": row["tenant"]},
        )

    async def revoke_token(self, token: AccessToken | RefreshToken) -> None:
        key = digest(token.token)
        with self.db:
            self.db.execute(
                "delete from grants where client=? and (access=? or refresh=?)", (token.client_id, key, key)
            )
