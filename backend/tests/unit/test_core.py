"""Unit checks for app/core: crypto, auth, log redaction, problem+json, @tenant_job, rate limits."""

from __future__ import annotations

import asyncio
import os
import time
import uuid
from typing import Any

import jwt
import pytest
from arq import Retry
from fastapi import Depends, FastAPI
from fastapi.testclient import TestClient

from app.core import crypto, errors
from app.core.auth import Principal, require_role, verify_token
from app.core.logging import REDACTED, redact_secrets
from app.core.ratelimit import RateLimited
from app.workers.base import TenantJob, tenant_job

SECRET = "test-secret-at-least-32-bytes-long!!"
TENANT = uuid.uuid4()


def _token(**overrides: Any) -> str:
    claims = {
        "sub": str(uuid.uuid4()),
        "aud": "authenticated",
        "exp": int(time.time()) + 60,
        "tenant_id": str(TENANT),
        "tenant_role": "member",
        **overrides,
    }
    return jwt.encode({k: v for k, v in claims.items() if v is not None}, SECRET, algorithm="HS256")


# --- crypto -----------------------------------------------------------------


def test_envelope_roundtrip_and_tenant_binding() -> None:
    kek = os.urandom(32)
    wrapped = crypto.new_wrapped_dek(kek)
    assert len(wrapped) == 60
    dek = crypto.unwrap_dek(kek, wrapped)
    ct, nonce = crypto.encrypt(dek, TENANT, "pat-na1-secret")
    assert crypto.decrypt(dek, TENANT, ct, nonce) == "pat-na1-secret"
    with pytest.raises(crypto.CryptoError):
        crypto.decrypt(dek, uuid.uuid4(), ct, nonce)  # copied to another tenant
    with pytest.raises(crypto.CryptoError):
        crypto.unwrap_dek(os.urandom(32), wrapped)


def test_mask_shows_only_last4() -> None:
    assert crypto.last4("abcdefgh1234") == "1234"
    assert crypto.last4("short") == ""
    assert crypto.mask("1234") == "••••1234"


# --- auth -------------------------------------------------------------------


def test_valid_token_yields_principal() -> None:
    p = verify_token(_token(), SECRET)
    assert p.tenant_id == TENANT and p.role == "member"


@pytest.mark.parametrize(
    "token",
    [
        _token(tenant_id=None),
        _token(tenant_id="not-a-uuid"),
        _token(tenant_role=None),
        _token(aud="anon"),
        _token(exp=int(time.time()) - 10),
        jwt.encode({"sub": str(uuid.uuid4())}, "wrong-secret-wrong-secret-wrong-secret", algorithm="HS256"),
        jwt.encode({"sub": str(uuid.uuid4()), "tenant_id": str(TENANT)}, None, algorithm="none"),
    ],
)
def test_bad_tokens_are_rejected(token: str) -> None:
    with pytest.raises(errors.Unauthorized):
        verify_token(token, SECRET)


def _app() -> FastAPI:
    app = FastAPI()
    errors.install(app)

    @app.get("/admin-only")
    async def admin_only(p: Principal = Depends(require_role("admin"))) -> dict[str, str]:
        return {"tenant": str(p.tenant_id)}

    return app


def test_errors_are_problem_json_with_request_id(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("app.core.auth.get_settings", lambda: type("S", (), {"jwt_secret": _Secret()})())
    client = TestClient(_app())
    r = client.get("/admin-only")
    assert r.status_code == 401 and r.headers["content-type"] == "application/problem+json"
    body = r.json()
    assert body["error_code"] == "unauthorized" and body["request_id"] == r.headers["x-request-id"]
    r = client.get("/admin-only", headers={"Authorization": f"Bearer {_token()}"})
    assert r.status_code == 403 and r.json()["error_code"] == "forbidden"
    r = client.get("/admin-only", headers={"Authorization": f"Bearer {_token(tenant_role='admin')}"})
    assert r.status_code == 200 and r.json() == {"tenant": str(TENANT)}


class _Secret:
    def get_secret_value(self) -> str:
        return SECRET


# --- logging ----------------------------------------------------------------


def test_redaction_scrubs_nested_secrets() -> None:
    out = redact_secrets(
        None,
        "info",
        {
            "event": "x",
            "api_key": "k",
            "headers": {"Authorization": "Bearer t", "accept": "json"},
            "items": [{"access_token": "t"}],
            "tenant_id": "abc",
        },
    )
    assert out["api_key"] == REDACTED
    assert out["headers"] == {"Authorization": REDACTED, "accept": "json"}
    assert out["items"] == [{"access_token": REDACTED}]
    assert out["tenant_id"] == "abc"


# --- @tenant_job ------------------------------------------------------------


def test_tenant_job_passes_tenant_and_defers_when_rate_limited() -> None:
    seen: list[TenantJob] = []

    @tenant_job
    async def ok(job: TenantJob, x: int) -> int:
        seen.append(job)
        return x + 1

    @tenant_job
    async def limited(job: TenantJob) -> None:
        raise RateLimited(2.5)

    ctx = {"job_id": "j1", "pool": object(), "redis": object()}
    assert asyncio.run(ok(ctx, str(TENANT), 1)) == 2
    assert seen[0].tenant_id == TENANT
    with pytest.raises(Retry) as exc:
        asyncio.run(limited(ctx, TENANT))
    assert exc.value.defer_score == 2500
    with pytest.raises(ValueError):
        asyncio.run(ok(ctx, "not-a-tenant", 1))
