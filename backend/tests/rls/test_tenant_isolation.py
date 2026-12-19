"""Behavioural RLS tests: two tenants x four roles x every table, plus workers, hook and integrity rules."""

from __future__ import annotations

import json
import uuid

import psycopg
import pytest
from psycopg import errors, sql

from .conftest import ROLE_RANK, ROLES, Seed, TenantSeed, as_role, as_user, as_worker, scalar, token_hash

# Minimum role needed to READ each tenant table.
READ_ROLE = {
    "memberships": "viewer",
    "integrations": "admin",
    "sender_identities": "viewer",
    "prompt_templates": "viewer",
    "campaigns": "viewer",
    "lead_imports": "viewer",
    "leads": "viewer",
    "lead_duplicates": "viewer",
    "lead_messages": "viewer",
    "campaign_steps": "viewer",
    "bookings": "viewer",
    "campaign_reports": "viewer",
    "webhook_endpoints": "admin",
    "webhook_events": "admin",
    "replies": "viewer",
    "usage_logs": "admin",
    "audit_log": "admin",
    "subscriptions": "viewer",
    "billing_events": "admin",
    "brief_links": "admin",
    "brief_submissions": "viewer",
    "brief_files": "viewer",
    "buyer_searches": "viewer",
    "buyer_search_files": "viewer",
}

# A column each table lets `authenticated` UPDATE (used for no-op cross-tenant update attempts).
UPDATABLE = {
    "memberships": "status",
    "integrations": "last_error",
    "sender_identities": "title",
    "prompt_templates": "is_active",
    "campaigns": "name",
    "leads": "title",
    "lead_duplicates": "resolution",
    "lead_messages": "subject",
    "campaign_steps": "angle",
    "replies": "draft_body",
    "webhook_endpoints": "revoked_at",
}
DELETABLE = ["memberships", "integrations", "sender_identities", "campaigns", "leads", "campaign_steps"]


# ---------------------------------------------------------------------------
# Reads
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("role", ROLES)
@pytest.mark.parametrize("table", sorted(READ_ROLE))
def test_reads_are_scoped_to_active_tenant_and_role(
    conn: psycopg.Connection, seed: Seed, table: str, role: str
) -> None:
    with as_user(conn, seed.a.users[role], seed.a.id) as c:
        tenants = {r[0] for r in c.execute(sql.SQL("select tenant_id from public.{}").format(sql.Identifier(table)))}
    if ROLE_RANK[role] >= ROLE_RANK[READ_ROLE[table]]:
        assert tenants == {seed.a.id}, f"{role} should see only tenant A rows in {table}"
    else:
        assert tenants == set(), f"{role} must not read {table}"


@pytest.mark.parametrize("role", ROLES)
def test_tenants_and_users_visibility(conn: psycopg.Connection, seed: Seed, role: str) -> None:
    with as_user(conn, seed.a.users[role], seed.a.id) as c:
        assert {r[0] for r in c.execute("select id from public.tenants")} == {seed.a.id}
        visible_users = {r[0] for r in c.execute("select id from public.users")}
    assert visible_users == set(seed.a.users.values())
    assert not visible_users & set(seed.b.users.values())


@pytest.mark.parametrize("table", sorted(READ_ROLE))
def test_forged_tenant_claim_sees_nothing(conn: psycopg.Connection, seed: Seed, table: str) -> None:
    """A JWT naming tenant B for a user who only belongs to A must yield nothing (membership re-check)."""
    with as_user(conn, seed.a.users["owner"], seed.b.id) as c:
        count = scalar(c, sql.SQL("select count(*) from public.{}").format(sql.Identifier(table)).as_string(c))
    assert count == 0


def test_outsider_and_missing_claims_see_nothing(conn: psycopg.Connection, seed: Seed) -> None:
    for user, tenant in [(seed.outsider, seed.a.id), (seed.a.users["owner"], None), (None, seed.a.id)]:
        with as_user(conn, user, tenant) as c:
            assert scalar(c, "select count(*) from public.campaigns") == 0
            assert scalar(c, "select count(*) from public.tenants") == 0


def test_removed_membership_loses_access_immediately(conn: psycopg.Connection, seed: Seed) -> None:
    viewer = seed.a.users["viewer"]
    setup = [f"delete from public.memberships where user_id = '{viewer}'"]
    with as_user(conn, viewer, seed.a.id, setup=setup) as c:
        assert scalar(c, "select count(*) from public.leads") == 0


def test_suspended_tenant_locks_out_users(conn: psycopg.Connection, seed: Seed) -> None:
    setup = [f"update public.tenants set status = 'suspended' where id = '{seed.a.id}'"]
    with as_user(conn, seed.a.users["owner"], seed.a.id, setup=setup) as c:
        assert scalar(c, "select count(*) from public.campaigns") == 0


# ---------------------------------------------------------------------------
# Writes
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("table", sorted(UPDATABLE))
def test_cross_tenant_update_affects_nothing(conn: psycopg.Connection, seed: Seed, table: str) -> None:
    col = sql.Identifier(UPDATABLE[table])
    query = sql.SQL("update public.{t} set {c} = {c} where tenant_id = %s").format(t=sql.Identifier(table), c=col)
    with as_user(conn, seed.a.users["owner"], seed.a.id) as c:
        assert c.execute(query, [seed.b.id]).rowcount == 0


@pytest.mark.parametrize("table", DELETABLE)
def test_cross_tenant_delete_affects_nothing(conn: psycopg.Connection, seed: Seed, table: str) -> None:
    query = sql.SQL("delete from public.{} where tenant_id = %s").format(sql.Identifier(table))
    with as_user(conn, seed.a.users["owner"], seed.a.id) as c:
        assert c.execute(query, [seed.b.id]).rowcount == 0


def test_tenant_id_cannot_be_supplied_and_defaults_to_jwt(conn: psycopg.Connection, seed: Seed) -> None:
    with as_user(conn, seed.a.users["member"], seed.a.id) as c:
        with pytest.raises(errors.InsufficientPrivilege):
            c.execute("insert into public.campaigns (tenant_id, name, channel) values (%s, 'x', 'email')", [seed.b.id])
    with as_user(conn, seed.a.users["member"], seed.a.id) as c:
        tid = scalar(c, "insert into public.campaigns (name, channel) values ('New', 'email') returning tenant_id")
    assert tid == seed.a.id


def test_forged_tenant_claim_cannot_insert(conn: psycopg.Connection, seed: Seed) -> None:
    with as_user(conn, seed.a.users["owner"], seed.b.id) as c:
        with pytest.raises(errors.InsufficientPrivilege):
            c.execute("insert into public.campaigns (name, channel) values ('x', 'email')")


@pytest.mark.parametrize(("role", "allowed"), [("viewer", False), ("member", True), ("admin", True), ("owner", True)])
def test_campaign_insert_needs_member(conn: psycopg.Connection, seed: Seed, role: str, allowed: bool) -> None:
    with as_user(conn, seed.a.users[role], seed.a.id) as c:
        if allowed:
            c.execute("insert into public.campaigns (name, channel) values ('x', 'email')")
        else:
            with pytest.raises(errors.InsufficientPrivilege):
                c.execute("insert into public.campaigns (name, channel) values ('x', 'email')")


@pytest.mark.parametrize(("role", "deleted"), [("member", 0), ("admin", 1)])
def test_campaign_delete_needs_admin(conn: psycopg.Connection, seed: Seed, role: str, deleted: int) -> None:
    setup = [f"delete from public.campaigns where id <> '{seed.a.rows['campaigns']}' and tenant_id = '{seed.a.id}'"]
    with as_user(conn, seed.a.users[role], seed.a.id, setup=setup) as c:
        assert c.execute("delete from public.campaigns where id = %s", [seed.a.rows["campaigns"]]).rowcount == deleted


@pytest.mark.parametrize(("role", "allowed"), [("member", False), ("admin", True)])
def test_integration_write_needs_admin(conn: psycopg.Connection, seed: Seed, role: str, allowed: bool) -> None:
    stmt = (
        "insert into public.integrations (provider, config_ciphertext, config_nonce, dek_version)"
        " values ('heyreach', '\\x00', %s, 1)"
    )
    with as_user(conn, seed.a.users[role], seed.a.id) as c:
        if allowed:
            c.execute(stmt, [b"\x00" * 12])
        else:
            with pytest.raises(errors.InsufficientPrivilege):
                c.execute(stmt, [b"\x00" * 12])


@pytest.mark.parametrize(("role", "deleted"), [("admin", 0), ("owner", 1)])
def test_integration_delete_needs_owner(conn: psycopg.Connection, seed: Seed, role: str, deleted: int) -> None:
    with as_user(conn, seed.a.users[role], seed.a.id) as c:
        assert c.execute("delete from public.integrations").rowcount == deleted


# ---------------------------------------------------------------------------
# Secret columns
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("table", "column"),
    [
        ("tenants", "wrapped_dek"),
        ("integrations", "config_ciphertext"),
        ("integrations", "config_nonce"),
        ("sender_identities", "signature_ciphertext"),
        ("webhook_endpoints", "token_hash"),
        ("webhook_endpoints", "secret_ciphertext"),
    ],
)
def test_secret_columns_are_not_readable_by_clients(
    conn: psycopg.Connection, seed: Seed, table: str, column: str
) -> None:
    query = sql.SQL("select {} from public.{}").format(sql.Identifier(column), sql.Identifier(table))
    with as_user(conn, seed.a.users["owner"], seed.a.id) as c:
        with pytest.raises(errors.InsufficientPrivilege):
            c.execute(query)


def test_wrapped_dek_only_via_admin_function(conn: psycopg.Connection, seed: Seed) -> None:
    with as_user(conn, seed.a.users["admin"], seed.a.id) as c:
        assert len(c.execute("select * from app.current_tenant_dek()").fetchall()) == 1
    with as_user(conn, seed.a.users["member"], seed.a.id) as c:
        assert c.execute("select * from app.current_tenant_dek()").fetchall() == []


@pytest.mark.parametrize("role", ["anon", "service_role"])
def test_anon_and_service_role_are_denied(conn: psycopg.Connection, seed: Seed, role: str) -> None:
    with as_role(conn, role) as c:
        with pytest.raises(errors.InsufficientPrivilege):
            c.execute("select count(*) from public.leads")


# ---------------------------------------------------------------------------
# Workers
# ---------------------------------------------------------------------------


def test_worker_is_scoped_to_job_tenant(conn: psycopg.Connection, seed: Seed) -> None:
    with as_worker(conn, seed.a.id) as c:
        assert {r[0] for r in c.execute("select tenant_id from public.leads")} == {seed.a.id}
        assert {r[0] for r in c.execute("select id from public.tenants")} == {seed.a.id}
        assert (
            c.execute("update public.replies set status = 'classified' where tenant_id = %s", [seed.b.id]).rowcount == 0
        )
        tid = scalar(
            c,
            "insert into public.usage_logs (kind, provider, model, prompt_tokens) values ('llm','openai','gpt-4o',1)"
            " returning tenant_id",
        )
        assert tid == seed.a.id
    with as_worker(conn, None) as c:
        assert scalar(c, "select count(*) from public.leads") == 0


def test_worker_cannot_touch_memberships_or_delete(conn: psycopg.Connection, seed: Seed) -> None:
    with as_worker(conn, seed.a.id) as c:
        with pytest.raises(errors.InsufficientPrivilege):
            c.execute("select * from public.memberships")
    with as_worker(conn, seed.a.id) as c:
        with pytest.raises(errors.InsufficientPrivilege):
            c.execute("delete from public.leads")


def test_worker_insert_into_other_tenant_is_rejected(conn: psycopg.Connection, seed: Seed) -> None:
    with as_worker(conn, seed.a.id) as c:
        with pytest.raises(errors.InsufficientPrivilege):
            c.execute(
                "insert into public.leads (tenant_id, campaign_id, email) values (%s, %s, 'x@y.com')",
                [seed.b.id, seed.b.rows["campaigns"]],
            )


# ---------------------------------------------------------------------------
# Webhook token resolution
# ---------------------------------------------------------------------------


def test_webhook_token_resolves_to_its_tenant(conn: psycopg.Connection, seed: Seed) -> None:
    with as_worker(conn, None) as c:
        row = c.execute(
            "select endpoint_id, tenant_id, provider from app.resolve_webhook_token(%s)",
            [token_hash(seed.b.webhook_token)],
        ).fetchone()
        assert row == (seed.b.rows["webhook_endpoints"], seed.b.id, "instantly")
        assert c.execute("select * from app.resolve_webhook_token(%s)", [token_hash("bogus")]).fetchall() == []


def test_revoked_webhook_token_resolves_to_nothing(conn: psycopg.Connection, seed: Seed) -> None:
    conn.execute("begin")
    try:
        conn.execute(
            "update public.webhook_endpoints set revoked_at = now() where id = %s", [seed.a.rows["webhook_endpoints"]]
        )
        conn.execute("set local role gazi_worker")
        rows = conn.execute(
            "select * from app.resolve_webhook_token(%s)", [token_hash(seed.a.webhook_token)]
        ).fetchall()
        assert rows == []
    finally:
        conn.execute("rollback")


def test_clients_cannot_resolve_webhook_tokens(conn: psycopg.Connection, seed: Seed) -> None:
    with as_user(conn, seed.a.users["owner"], seed.a.id) as c:
        with pytest.raises(errors.InsufficientPrivilege):
            c.execute("select * from app.resolve_webhook_token(%s)", [token_hash(seed.a.webhook_token)])


# ---------------------------------------------------------------------------
# Access-token hook
# ---------------------------------------------------------------------------


def _hook(conn: psycopg.Connection, user_id: uuid.UUID, active_tenant: str | None, extra: dict | None = None) -> dict:
    claims = {"sub": str(user_id), "app_metadata": {}, **(extra or {})}
    if active_tenant is not None:
        claims["app_metadata"] = {"active_tenant_id": active_tenant}
    event = {"user_id": str(user_id), "claims": claims}
    with as_role(conn, "supabase_auth_admin") as c:
        result = scalar(c, "select app.custom_access_token_hook(%s::jsonb)", [json.dumps(event)])
    assert isinstance(result, dict)
    return result["claims"]


def test_hook_injects_selected_tenant_for_a_member(conn: psycopg.Connection, seed: Seed) -> None:
    claims = _hook(conn, seed.b.users["admin"], str(seed.b.id))
    assert claims["tenant_id"] == str(seed.b.id) and claims["tenant_role"] == "admin"


def test_hook_ignores_selection_without_membership(conn: psycopg.Connection, seed: Seed) -> None:
    claims = _hook(conn, seed.a.users["member"], str(seed.b.id))
    assert claims["tenant_id"] == str(seed.a.id)  # falls back to the user's own membership
    assert claims["tenant_role"] == "member"


def test_hook_strips_forged_claims_for_outsider(conn: psycopg.Connection, seed: Seed) -> None:
    claims = _hook(conn, seed.outsider, str(seed.a.id), {"tenant_id": str(seed.a.id), "tenant_role": "owner"})
    assert "tenant_id" not in claims and "tenant_role" not in claims


def test_hook_lets_a_superuser_log_in_as_a_workspace(conn: psycopg.Connection, seed: Seed) -> None:
    log_in_as = {"active_tenant_id": str(seed.a.id), "impersonating": "true"}
    conn.execute("insert into public.platform_admins (user_id) values (%s)", [seed.outsider])
    try:
        claims = _hook(conn, seed.outsider, None, {"app_metadata": {**log_in_as, "impersonating": True}})
        assert claims["tenant_id"] == str(seed.a.id) and claims["tenant_role"] == "owner"
        assert claims["impersonating"] is True
        # Only while impersonating is set: otherwise a superuser has no workspace they don't belong to.
        assert "tenant_id" not in _hook(conn, seed.outsider, str(seed.a.id))
    finally:
        conn.execute("delete from public.platform_admins where user_id = %s", [seed.outsider])
    # Not a superuser (any more): the flag does nothing, and a forged top-level claim is stripped.
    claims = _hook(
        conn, seed.outsider, None, {"app_metadata": {**log_in_as, "impersonating": True}, "impersonating": True}
    )
    assert "tenant_id" not in claims and "impersonating" not in claims
    claims = _hook(conn, seed.b.users["member"], None, {"app_metadata": {**log_in_as, "impersonating": True}})
    assert claims["tenant_id"] == str(seed.b.id) and "impersonating" not in claims


def test_has_role_honours_log_in_as_only_for_current_superusers(conn: psycopg.Connection, seed: Seed) -> None:
    flag = {"impersonating": True}
    add = f"insert into public.platform_admins (user_id) values ('{seed.outsider}')"
    with as_user(conn, seed.outsider, seed.a.id, setup=[add], extra=flag) as c:
        assert scalar(c, "select app.has_role('owner')") is True
        assert scalar(c, "select count(*) from public.tenants") == 1
    with as_user(conn, seed.outsider, seed.a.id, extra=flag) as c:  # no longer a superuser
        assert scalar(c, "select app.has_role('viewer')") is False
    with as_user(conn, seed.outsider, seed.a.id, setup=[add]) as c:  # superuser, but not logged in as it
        assert scalar(c, "select app.has_role('viewer')") is False
    with as_user(conn, seed.a.users["viewer"], seed.a.id, extra=flag) as c:  # members keep their own role
        assert scalar(c, "select app.has_role('admin')") is False


def test_hook_not_executable_by_clients(conn: psycopg.Connection, seed: Seed) -> None:
    with as_user(conn, seed.a.users["owner"], seed.a.id) as c:
        with pytest.raises(errors.InsufficientPrivilege):
            c.execute("select app.custom_access_token_hook('{}'::jsonb)")


# ---------------------------------------------------------------------------
# Tenant creation and owner rules
# ---------------------------------------------------------------------------


def test_create_tenant_makes_caller_owner(conn: psycopg.Connection, seed: Seed) -> None:
    conn.execute("begin")
    try:
        conn.execute("set local role authenticated")
        conn.execute("select set_config('request.jwt.claims', %s, true)", [json.dumps({"sub": str(seed.outsider)})])
        tid = scalar(conn, "select app.create_tenant('Charlie', 'charlie', %s)", [b"\x01" * 60])
        conn.execute("reset role")
        role = scalar(
            conn, "select role from public.memberships where tenant_id = %s and user_id = %s", [tid, seed.outsider]
        )
        assert role == "owner"
    finally:
        conn.execute("rollback")


def test_anon_cannot_create_tenant(conn: psycopg.Connection, seed: Seed) -> None:
    with as_role(conn, "anon") as c:
        with pytest.raises(errors.InsufficientPrivilege):
            c.execute("select app.create_tenant('X', 'xx', %s)", [b"\x01" * 60])


def test_admin_cannot_grant_owner(conn: psycopg.Connection, seed: Seed) -> None:
    with as_user(conn, seed.a.users["admin"], seed.a.id) as c:
        with pytest.raises(errors.InsufficientPrivilege):
            c.execute("update public.memberships set role = 'owner' where user_id = %s", [seed.a.users["member"]])


def test_last_owner_cannot_leave(conn: psycopg.Connection, seed: Seed) -> None:
    with as_user(conn, seed.a.users["owner"], seed.a.id) as c:
        with pytest.raises(errors.CheckViolation):
            c.execute("update public.memberships set role = 'admin' where user_id = %s", [seed.a.users["owner"]])


def test_owner_can_hand_over_ownership(conn: psycopg.Connection, seed: Seed) -> None:
    with as_user(conn, seed.a.users["owner"], seed.a.id) as c:
        c.execute("update public.memberships set role = 'owner' where user_id = %s", [seed.a.users["admin"]])
        c.execute("update public.memberships set role = 'admin' where user_id = %s", [seed.a.users["owner"]])


# ---------------------------------------------------------------------------
# Integrity rules (append-only, immutable prompts, rule 6 backstops, composite FKs)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("table", ["usage_logs", "audit_log"])
def test_append_only_tables_reject_update_and_delete(conn: psycopg.Connection, seed: Seed, table: str) -> None:
    for stmt in ("update public.{} set created_at = now()", "delete from public.{}"):
        conn.execute("begin")
        try:
            with pytest.raises(errors.InsufficientPrivilege):
                conn.execute(sql.SQL(stmt).format(sql.Identifier(table)))  # even as superuser
        finally:
            conn.execute("rollback")


def test_prompt_versions_are_immutable(conn: psycopg.Connection, seed: Seed) -> None:
    pid = seed.a.rows["prompt_templates"]
    with as_user(conn, seed.a.users["admin"], seed.a.id) as c:
        with pytest.raises(errors.InsufficientPrivilege):
            c.execute("update public.prompt_templates set system_prompt = 'x must not' where id = %s", [pid])
    conn.execute("begin")
    try:
        with pytest.raises(errors.InsufficientPrivilege):  # trigger, even as superuser
            conn.execute("update public.prompt_templates set system_prompt = 'x must not' where id = %s", [pid])
    finally:
        conn.execute("rollback")
    with as_user(conn, seed.a.users["admin"], seed.a.id) as c:
        assert c.execute("update public.prompt_templates set is_active = false where id = %s", [pid]).rowcount == 1


def test_prompt_must_state_prohibitions(conn: psycopg.Connection, seed: Seed) -> None:
    with as_user(conn, seed.a.users["admin"], seed.a.id) as c:
        with pytest.raises(errors.CheckViolation):
            c.execute(
                "insert into public.prompt_templates (kind, name, version, system_prompt, user_template, model)"
                " values ('email_step', 'loose', 1, 'Write an email.', '', 'gpt-5.5')"
            )


SIGNATURE = '<img src="https://cdn.example.com/sig.png" width="600" alt="Email Signature" />'


def _insert_message(
    c: psycopg.Connection, t: TenantSeed, step: int, body: str, channel: str = "email", subject: str | None = "Re"
) -> None:
    c.execute(
        "insert into public.lead_messages (lead_id, campaign_id, step, channel, subject, body,"
        " prompt_template_id, prompt_version, model, status)"
        " values (%s, %s, %s, %s, %s, %s, %s, 1, 'gpt-5.5', 'ok')",
        [t.rows["leads"], t.rows["campaigns"], step, channel, subject, body, t.rows["prompt_templates"]],
    )


@pytest.mark.parametrize("n", [2, 3, 4, 5])
@pytest.mark.parametrize(
    "body", ["book here: www.cal.com/x", '<p>See <a href="/case-study">the breakdown</a></p>', "https://x.io"]
)
def test_follow_ups_cannot_contain_links(conn: psycopg.Connection, seed: Seed, n: int, body: str) -> None:
    with as_worker(conn, seed.a.id) as c:
        with pytest.raises(errors.CheckViolation):
            _insert_message(c, seed.a, n, body)


def test_follow_ups_may_carry_signature_image(conn: psycopg.Connection, seed: Seed) -> None:
    with as_worker(conn, seed.a.id) as c:
        _insert_message(c, seed.a, 2, f"<p>Quick follow-up.</p>{SIGNATURE}")
        _insert_message(c, seed.a, 5, SIGNATURE)


def test_member_cannot_edit_a_link_into_a_follow_up(conn: psycopg.Connection, seed: Seed) -> None:
    claims = json.dumps({"sub": str(seed.a.users["member"]), "tenant_id": str(seed.a.id)})
    with as_worker(conn, seed.a.id) as c:
        _insert_message(c, seed.a, 3, "<p>Fresh angle.</p>")
        c.execute("reset role")
        c.execute("set local role authenticated")
        c.execute("select set_config('request.jwt.claims', %s, true)", [claims])
        with pytest.raises(errors.CheckViolation):
            c.execute("update public.lead_messages set body = 'Grab a slot: https://cal.com/x' where step = 3")


def test_linkedin_messages_have_no_subject_and_short_requests(conn: psycopg.Connection, seed: Seed) -> None:
    with as_worker(conn, seed.a.id) as c:
        with pytest.raises(errors.CheckViolation):
            _insert_message(c, seed.a, 1, "x" * 201, channel="linkedin", subject=None)
    with as_worker(conn, seed.a.id) as c:
        with pytest.raises(errors.CheckViolation):
            _insert_message(c, seed.a, 2, "Thanks for connecting", channel="linkedin", subject="Hi")
    with as_worker(conn, seed.a.id) as c:
        lead = scalar(
            c,
            "insert into public.leads (campaign_id, email) values (%s, 'new@lead.com') returning id",
            [seed.a.rows["campaigns"]],
        )
        c.execute(
            "insert into public.lead_messages (lead_id, campaign_id, step, channel, body, prompt_template_id,"
            " prompt_version, model) values (%s, %s, 1, 'linkedin', %s, %s, 1, 'gpt-5.5')",
            [lead, seed.a.rows["campaigns"], "x" * 200, seed.a.rows["prompt_templates"]],
        )


@pytest.mark.parametrize(
    "assignment",
    ["send_from = '18:00', send_to = '09:00'", "sending_days = '{funday}'", "sending_days = '{}'", "daily_limit = 0"],
)
def test_campaign_schedule_is_validated(conn: psycopg.Connection, seed: Seed, assignment: str) -> None:
    with as_user(conn, seed.a.users["member"], seed.a.id) as c:
        with pytest.raises(errors.CheckViolation):
            c.execute(f"update public.campaigns set {assignment} where id = %s", [seed.a.rows["campaigns"]])


@pytest.mark.parametrize("column", ["launch_status", "heyreach_list_id"])
def test_clients_cannot_set_launch_state(conn: psycopg.Connection, seed: Seed, column: str) -> None:
    with as_user(conn, seed.a.users["owner"], seed.a.id) as c:
        with pytest.raises(errors.InsufficientPrivilege):
            c.execute(sql.SQL("update public.campaigns set {} = null").format(sql.Identifier(column)))


@pytest.mark.parametrize("table", ["bookings", "campaign_reports", "lead_messages"])
def test_worker_owned_tables_reject_client_inserts(conn: psycopg.Connection, seed: Seed, table: str) -> None:
    with as_user(conn, seed.a.users["owner"], seed.a.id) as c:
        with pytest.raises(errors.InsufficientPrivilege):
            c.execute(sql.SQL("insert into public.{} default values").format(sql.Identifier(table)))


@pytest.mark.parametrize(
    ("intent", "allowed"),
    [("interested", True), ("question", True), ("not_interested", False), ("out_of_office", False), ("other", False)],
)
def test_reply_links_only_for_interested_or_question(
    conn: psycopg.Connection, seed: Seed, intent: str, allowed: bool
) -> None:
    rid = seed.a.rows["replies"]
    pid = seed.a.rows["prompt_templates"]
    setup = [
        f"update public.replies set prompt_template_id = '{pid}', prompt_version = 1, intent = '{intent}'"
        f" where id = '{rid}'"
    ]
    stmt = "update public.replies set draft_body = %s where id = %s"
    body = '<p>Grab a slot: <a href="https://cal.com/x">here</a></p>'
    with as_user(conn, seed.a.users["member"], seed.a.id, setup=setup) as c:
        if allowed:
            c.execute(stmt, [body, rid])
        else:
            with pytest.raises(errors.CheckViolation):
                c.execute(stmt, [body, rid])


def test_intent_change_cannot_keep_links(conn: psycopg.Connection, seed: Seed) -> None:
    rid = seed.a.rows["replies"]
    pid = seed.a.rows["prompt_templates"]
    setup = [f"update public.replies set prompt_template_id = '{pid}', prompt_version = 1 where id = '{rid}'"]
    with as_user(conn, seed.a.users["member"], seed.a.id, setup=setup) as c:
        c.execute("update public.replies set draft_body = 'Grab a slot: https://cal.com/x' where id = %s", [rid])
        with pytest.raises(errors.CheckViolation):
            c.execute("update public.replies set intent = 'not_interested' where id = %s", [rid])


def test_reply_without_intent_cannot_carry_links(conn: psycopg.Connection, seed: Seed) -> None:
    rid = seed.a.rows["replies"]
    pid = seed.a.rows["prompt_templates"]
    setup = [
        f"update public.replies set prompt_template_id = '{pid}', prompt_version = 1, intent = null where id = '{rid}'"
    ]
    with as_user(conn, seed.a.users["member"], seed.a.id, setup=setup) as c:
        with pytest.raises(errors.CheckViolation):
            c.execute("update public.replies set draft_body = 'Grab a slot: https://cal.com/x' where id = %s", [rid])


@pytest.mark.parametrize(
    ("table", "actor", "stamp", "extra"),
    [
        ("replies", "approved_by", "approved_at", "status = status"),
        ("lead_messages", "approved_by", "approved_at", "status = status"),
        ("lead_duplicates", "resolved_by", "resolved_at", "resolution = 'skip'"),
    ],
)
def test_approvals_are_signed_by_the_caller(
    conn: psycopg.Connection, seed: Seed, table: str, actor: str, stamp: str, extra: str
) -> None:
    rid = seed.a.rows[table]
    upd = sql.SQL(
        "update public.{} set {} = %s, {} = '2000-01-01', {} where id = %s returning {} > '2001-01-01'"
    ).format(sql.Identifier(table), sql.Identifier(actor), sql.Identifier(stamp), sql.SQL(extra), sql.Identifier(stamp))
    with as_user(conn, seed.a.users["member"], seed.a.id) as c:
        with pytest.raises(errors.InsufficientPrivilege):
            c.execute(upd, [seed.a.users["owner"], rid])
    with as_user(conn, seed.a.users["member"], seed.a.id) as c:
        assert scalar(c, upd, [seed.a.users["member"], rid]) is True  # the client's timestamp is ignored


def test_signature_image_allowed_on_any_reply(conn: psycopg.Connection, seed: Seed) -> None:
    rid = seed.a.rows["replies"]
    pid = seed.a.rows["prompt_templates"]
    setup = [
        f"update public.replies set prompt_template_id = '{pid}', prompt_version = 1, intent = 'not_interested'"
        f" where id = '{rid}'"
    ]
    with as_user(conn, seed.a.users["member"], seed.a.id, setup=setup) as c:
        c.execute("update public.replies set draft_body = %s where id = %s", [f"<p>Understood.</p>{SIGNATURE}", rid])


def test_rows_cannot_reference_another_tenants_rows(conn: psycopg.Connection, seed: Seed) -> None:
    conn.execute("begin")
    try:
        with pytest.raises(errors.ForeignKeyViolation):  # even as superuser
            conn.execute(
                "insert into public.campaigns (tenant_id, name, channel, prompt_template_id)"
                " values (%s, 'x', 'email', %s)",
                [seed.a.id, seed.b.rows["prompt_templates"]],
            )
    finally:
        conn.execute("rollback")


# ---------------------------------------------------------------------------
# Billing
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "statement",
    [
        "update public.subscriptions set status = 'active'",
        "update public.subscriptions set lapsed_at = null",
        "insert into public.billing_events (stripe_event_id, type, payload) values ('evt_x', 't', '{}')",
    ],
)
def test_clients_cannot_write_billing_state(conn: psycopg.Connection, seed: Seed, statement: str) -> None:
    """Only signature-verified Stripe webhooks (as gazi_worker) may change what a workspace has paid for."""
    with as_user(conn, seed.a.users["owner"], seed.a.id) as c:
        with pytest.raises(errors.InsufficientPrivilege):
            c.execute(statement)


@pytest.mark.parametrize(("role", "allowed"), [("member", False), ("admin", True), ("owner", True)])
def test_saving_the_stripe_customer_needs_admin(conn: psycopg.Connection, seed: Seed, role: str, allowed: bool) -> None:
    setup = [f"delete from public.subscriptions where tenant_id = '{seed.a.id}'"]
    with as_user(conn, seed.a.users[role], seed.a.id, setup=setup) as c:
        query = "insert into public.subscriptions (stripe_customer_id) values ('cus_new') returning tenant_id"
        if allowed:
            assert scalar(c, query) == seed.a.id
        else:
            with pytest.raises(errors.InsufficientPrivilege):
                c.execute(query)


def test_stripe_customer_resolves_to_its_tenant_for_workers_only(conn: psycopg.Connection, seed: Seed) -> None:
    with as_worker(conn, None) as c:
        assert scalar(c, "select app.resolve_stripe_customer('cus_alpha')") == seed.a.id
        assert scalar(c, "select app.resolve_stripe_customer('cus_unknown')") is None
    with as_user(conn, seed.a.users["owner"], seed.a.id) as c:
        with pytest.raises(errors.InsufficientPrivilege):
            c.execute("select app.resolve_stripe_customer('cus_bravo')")


def test_worker_updates_subscription_only_in_job_tenant(conn: psycopg.Connection, seed: Seed) -> None:
    with as_worker(conn, seed.a.id) as c:
        assert (
            c.execute("update public.subscriptions set status = 'past_due' where tenant_id = %s", [seed.b.id]).rowcount
            == 0
        )
        assert c.execute("update public.subscriptions set status = 'past_due'").rowcount == 1


@pytest.mark.parametrize(
    ("status", "lapsed", "expected"),
    [
        ("active", None, "active"),
        ("trialing", None, "active"),
        ("past_due", "now() - interval '2 days'", "grace"),
        ("canceled", "now() - interval '8 days'", "paused"),
        ("incomplete_expired", None, "none"),
        (None, None, "none"),  # no subscription row at all
    ],
)
def test_billing_access_follows_status_and_grace(
    conn: psycopg.Connection, seed: Seed, status: str | None, lapsed: str | None, expected: str
) -> None:
    if status is None:
        setup = [f"delete from public.subscriptions where tenant_id = '{seed.a.id}'"]
    else:
        setup = [
            f"update public.subscriptions set status = '{status}', lapsed_at = {lapsed or 'null'}"
            f" where tenant_id = '{seed.a.id}'"
        ]
    with as_user(conn, seed.a.users["viewer"], seed.a.id, setup=setup) as c:
        assert scalar(c, "select access from app.billing_access()") == expected
    # Tenant B (active) is unaffected by A's state.
    with as_user(conn, seed.b.users["viewer"], seed.b.id, setup=setup) as c:
        assert scalar(c, "select access from app.billing_access()") == "active"


# ---------------------------------------------------------------------------
# Platform superusers
# ---------------------------------------------------------------------------


def _make_admin(user: uuid.UUID) -> list[str]:
    return [f"insert into public.platform_admins (user_id) values ('{user}')"]


ADMIN_READS = [
    "select * from app.admin_tenants()",
    "select * from app.admin_users()",
    "select * from app.admin_activity(10)",
]


@pytest.mark.parametrize("query", [*ADMIN_READS, "select app.admin_set_tenant_status('{b}', 'suspended')"])
def test_admin_functions_refuse_everyone_else(conn: psycopg.Connection, seed: Seed, query: str) -> None:
    """Even a workspace owner gets nothing cross-tenant without a platform_admins row."""
    with as_user(conn, seed.a.users["owner"], seed.a.id) as c:
        with pytest.raises(errors.InsufficientPrivilege):
            c.execute(query.format(b=seed.b.id))


@pytest.mark.parametrize("query", ADMIN_READS)
def test_admin_reads_work_for_a_platform_admin(conn: psycopg.Connection, seed: Seed, query: str) -> None:
    with as_user(conn, seed.outsider, None, setup=_make_admin(seed.outsider)) as c:
        c.execute(query)


def test_admin_overview_spans_tenants_without_content(conn: psycopg.Connection, seed: Seed) -> None:
    with as_user(conn, seed.outsider, None, setup=_make_admin(seed.outsider)) as c:
        rows = {r[0]: r for r in c.execute("select id, members, access from app.admin_tenants()")}
        assert {seed.a.id, seed.b.id} <= set(rows)
        assert rows[seed.a.id][1] == 4 and rows[seed.a.id][2] == "active"
        users = {r[0] for r in c.execute("select id from app.admin_users()")}
        assert set(seed.a.users.values()) | set(seed.b.users.values()) <= users
        # The overview never opens tenant tables: content stays behind RLS.
        assert scalar(c, "select count(*) from public.leads") == 0
        assert scalar(c, "select count(*) from public.replies") == 0


def test_nobody_can_make_themselves_a_platform_admin(conn: psycopg.Connection, seed: Seed) -> None:
    for role in ("authenticated", "gazi_worker", "anon", "service_role"):
        with as_role(conn, role) as c:
            with pytest.raises(errors.InsufficientPrivilege):
                c.execute("insert into public.platform_admins (user_id) values (%s)", [seed.outsider])
    with as_user(conn, seed.a.users["owner"], seed.a.id) as c:
        with pytest.raises(errors.InsufficientPrivilege):
            c.execute("insert into public.platform_audit (action) values ('x')")


def test_platform_admins_table_shows_only_your_own_row(conn: psycopg.Connection, seed: Seed) -> None:
    setup = _make_admin(seed.outsider) + _make_admin(seed.b.users["owner"])
    with as_user(conn, seed.outsider, None, setup=setup) as c:
        assert {r[0] for r in c.execute("select user_id from public.platform_admins")} == {seed.outsider}
        assert scalar(c, "select app.is_platform_admin()") is True
    with as_user(conn, seed.a.users["owner"], seed.a.id, setup=setup) as c:
        assert c.execute("select user_id from public.platform_admins").fetchall() == []
        assert scalar(c, "select app.is_platform_admin()") is False


def test_admin_suspends_a_workspace_and_it_is_logged(conn: psycopg.Connection, seed: Seed) -> None:
    conn.execute("begin")
    try:
        for stmt in _make_admin(seed.outsider):
            conn.execute(stmt)
        conn.execute("set local role authenticated")
        conn.execute("select set_config('request.jwt.claims', %s, true)", [json.dumps({"sub": str(seed.outsider)})])
        conn.execute("select app.admin_set_tenant_status(%s, 'suspended')", [seed.b.id])
        logged = conn.execute("select action, diff from app.admin_activity(5) where source = 'platform'").fetchone()
        assert logged == ("workspace.status_changed", {"from": "active", "to": "suspended"})
        # B's owner is locked out at once (has_role requires an active tenant).
        conn.execute(
            "select set_config('request.jwt.claims', %s, true)",
            [json.dumps({"sub": str(seed.b.users["owner"]), "tenant_id": str(seed.b.id)})],
        )
        assert scalar(conn, "select count(*) from public.campaigns") == 0
    finally:
        conn.execute("rollback")


def test_free_access_overrides_a_lapsed_subscription(conn: psycopg.Connection, seed: Seed) -> None:
    lapse = (
        f"update public.subscriptions set status = 'canceled', lapsed_at = now() - interval '30 days'"
        f" where tenant_id = '{seed.a.id}'"
    )
    with as_user(conn, seed.outsider, None, setup=[lapse, *_make_admin(seed.outsider)]) as c:
        c.execute("select app.admin_set_comp(%s, now() + interval '30 days')", [seed.a.id])
        access = {r[0]: r[1] for r in c.execute("select id, access from app.admin_tenants()")}
        assert access[seed.a.id] == "active"
        with pytest.raises(errors.InvalidParameterValue):
            c.execute("select app.admin_set_comp(%s, now() - interval '1 day')", [seed.a.id])


def test_admin_member_changes_keep_an_owner(conn: psycopg.Connection, seed: Seed) -> None:
    with as_user(conn, seed.outsider, None, setup=_make_admin(seed.outsider)) as c:
        c.execute("select app.admin_set_member_role(%s, %s, 'admin')", [seed.a.id, seed.a.users["member"]])
        roles = {r[0]: r[1] for r in c.execute("select user_id, role from app.admin_members(%s)", [seed.a.id])}
        assert roles[seed.a.users["member"]] == "admin"
        c.execute("select app.admin_remove_member(%s, %s)", [seed.a.id, seed.a.users["viewer"]])
        with pytest.raises(errors.CheckViolation):  # the workspace's only owner
            c.execute("select app.admin_remove_member(%s, %s)", [seed.a.id, seed.a.users["owner"]])


# ---------------------------------------------------------------------------
# Client links (brief pages)
# ---------------------------------------------------------------------------


def test_brief_token_resolves_to_its_workspace_only_while_active(conn: psycopg.Connection, seed: Seed) -> None:
    with as_worker(conn, None) as c:
        row = c.execute(
            "select link_id, tenant_id from app.resolve_brief_token(%s)", [token_hash(seed.b.brief_token)]
        ).fetchone()
        assert row == (seed.b.rows["brief_links"], seed.b.id)
        assert c.execute("select * from app.resolve_brief_token(%s)", [token_hash("nope")]).fetchall() == []
    setup = [f"update public.brief_links set revoked_at = now() where id = '{seed.a.rows['brief_links']}'"]
    with as_user(conn, seed.a.users["owner"], seed.a.id, setup=setup) as c:
        c.execute("reset role")
        c.execute("set local role gazi_worker")
        assert c.execute("select * from app.resolve_brief_token(%s)", [token_hash(seed.a.brief_token)]).fetchall() == []


def test_clients_cannot_read_brief_token_hashes_or_resolve_tokens(conn: psycopg.Connection, seed: Seed) -> None:
    with as_user(conn, seed.a.users["owner"], seed.a.id) as c:
        with pytest.raises(errors.InsufficientPrivilege):
            c.execute("select token_hash from public.brief_links")
    with as_user(conn, seed.a.users["owner"], seed.a.id) as c:
        with pytest.raises(errors.InsufficientPrivilege):
            c.execute("select * from app.resolve_brief_token(%s)", [token_hash(seed.a.brief_token)])


SET_SECRET = "select app.admin_set_platform_secret('openai_api_key', '\\x01', '\\x02', '\\x03', 'abcd')"


def test_only_superusers_set_or_see_platform_secrets(conn: psycopg.Connection, seed: Seed) -> None:
    for query in (
        SET_SECRET,
        "select * from app.admin_platform_secrets()",
        "select app.admin_clear_platform_secret('openai_api_key')",
    ):
        with as_user(conn, seed.a.users["owner"], seed.a.id) as c:
            with pytest.raises(errors.InsufficientPrivilege):
                c.execute(query)
    with as_user(conn, seed.outsider, None, setup=_make_admin(seed.outsider)) as c:
        c.execute(SET_SECRET)
        assert c.execute("select name, key_last4 from app.admin_platform_secrets()").fetchall() == [
            ("openai_api_key", "abcd")
        ]
        assert scalar(c, "select count(*) from app.admin_activity(10) where action = 'platform.secret_set'") == 1
        with pytest.raises(errors.InsufficientPrivilege):  # superusers get the masked status, never the ciphertext
            c.execute("select * from app.platform_secret('openai_api_key')")


def test_platform_secrets_table_is_closed_to_app_roles(conn: psycopg.Connection, seed: Seed) -> None:
    for role in ("authenticated", "gazi_worker", "anon", "service_role"):
        with as_role(conn, role) as c:
            with pytest.raises(errors.InsufficientPrivilege):
                c.execute("select * from public.platform_secrets")


def test_workers_read_the_ciphertext_through_the_function(conn: psycopg.Connection, seed: Seed) -> None:
    conn.execute("begin")
    try:
        conn.execute(
            "insert into public.platform_secrets (name, wrapped_dek, ciphertext, nonce, key_last4)"
            " values ('openai_api_key', '\\x01', '\\x02', '\\x03', 'abcd')"
        )
        conn.execute("set local role gazi_worker")
        row = conn.execute("select ciphertext from app.platform_secret('openai_api_key')").fetchone()
        assert row is not None and bytes(row[0]) == b"\x02"
    finally:
        conn.execute("rollback")


def test_a_worker_cannot_attach_a_file_to_another_workspaces_link(conn: psycopg.Connection, seed: Seed) -> None:
    with as_worker(conn, seed.a.id) as c:
        with pytest.raises(errors.ForeignKeyViolation):  # tenant comes from the context, link from tenant B
            c.execute(
                "insert into public.brief_files (link_id, name, content_type, size_bytes, data)"
                " values (%s, 'x.pdf', 'application/pdf', 1, '\\x25')",
                [seed.b.rows["brief_links"]],
            )


def test_members_start_a_draft_search_but_cannot_fake_results(conn: psycopg.Connection, seed: Seed) -> None:
    search = seed.a.rows["buyer_searches"]
    with as_user(conn, seed.a.users["member"], seed.a.id) as c:
        c.execute("update public.buyer_searches set status = 'queued' where id = %s", [search])
        assert scalar(c, "select status from public.buyer_searches where id = %s", [search]) == "queued"
    with as_user(conn, seed.a.users["member"], seed.a.id) as c:
        with pytest.raises(errors.InsufficientPrivilege):  # results are written by the worker only
            c.execute("update public.buyer_searches set results = '[]' where id = %s", [search])
    with as_user(conn, seed.a.users["member"], seed.a.id) as c:
        with pytest.raises(errors.InsufficientPrivilege):  # draft -> done is not allowed
            c.execute("update public.buyer_searches set status = 'done' where id = %s", [search])
    with as_user(conn, seed.a.users["viewer"], seed.a.id) as c:
        c.execute("update public.buyer_searches set status = 'queued' where id = %s", [search])
        assert scalar(c, "select status from public.buyer_searches where id = %s", [search]) == "draft"


def test_catalogues_go_only_to_draft_searches(conn: psycopg.Connection, seed: Seed) -> None:
    search = seed.a.rows["buyer_searches"]
    add = (
        "insert into public.buyer_search_files (search_id, name, content_type, size_bytes, data)"
        " values (%s, 'c.pdf', 'application/pdf', 1, '\\x25')"
    )
    with as_user(conn, seed.a.users["member"], seed.a.id) as c:
        c.execute(add, [search])  # draft: fine
    setup = [f"update public.buyer_searches set status = 'queued' where id = '{search}'"]
    with as_user(conn, seed.a.users["member"], seed.a.id, setup=setup) as c:
        with pytest.raises(errors.InsufficientPrivilege):
            c.execute(add, [search])
    with as_user(conn, seed.a.users["member"], seed.a.id) as c:
        with pytest.raises((errors.InsufficientPrivilege, errors.ForeignKeyViolation)):
            c.execute(add, [seed.b.rows["buyer_searches"]])  # another workspace's search


def test_stalled_buyer_searches_are_picked_up(conn: psycopg.Connection, seed: Seed) -> None:
    search = seed.a.rows["buyer_searches"]
    conn.execute("begin")
    try:
        conn.execute("set local session_replication_role = replica")  # skip touch_updated_at for this setup
        conn.execute(
            "update public.buyer_searches set status = 'researching', updated_at = now() - interval '1 hour'"
            " where id = %s",
            [search],
        )
        conn.execute("set local session_replication_role = origin")
        conn.execute("set local role gazi_worker")
        kinds = {(r[0], r[2]) for r in conn.execute("select * from app.stuck_work()")}
        assert ("buyer_search", search) in kinds
    finally:
        conn.execute("rollback")


def test_members_stop_and_delete_searches_in_their_workspace_only(conn: psycopg.Connection, seed: Seed) -> None:
    search = seed.a.rows["buyer_searches"]
    running = [f"update public.buyer_searches set status = 'researching' where id = '{search}'"]
    with as_user(conn, seed.a.users["member"], seed.a.id, setup=running) as c:
        c.execute("update public.buyer_searches set status = 'cancelled' where id = %s", [search])
        assert scalar(c, "select status from public.buyer_searches where id = %s", [search]) == "cancelled"
    with as_user(conn, seed.a.users["member"], seed.a.id) as c:
        with pytest.raises(errors.InsufficientPrivilege):  # a draft isn't running: nothing to stop
            c.execute("update public.buyer_searches set status = 'cancelled' where id = %s", [search])
    with as_user(conn, seed.a.users["member"], seed.a.id) as c:
        c.execute("delete from public.buyer_searches where id = %s", [search])
        assert scalar(c, "select count(*) from public.buyer_search_files where search_id = %s", [search]) == 0
    with as_user(conn, seed.a.users["viewer"], seed.a.id) as c:
        c.execute("delete from public.buyer_searches where id = %s", [search])  # viewers: no-op under RLS
        assert scalar(c, "select count(*) from public.buyer_searches where id = %s", [search]) == 1
    with as_user(conn, seed.a.users["owner"], seed.a.id) as c:
        c.execute("delete from public.buyer_searches where id = %s", [seed.b.rows["buyer_searches"]])
    with as_worker(conn, seed.b.id) as c:
        assert scalar(c, "select count(*) from public.buyer_searches") == 1  # B's search untouched


def test_only_banners_are_public_and_only_through_the_function(conn: psycopg.Connection, seed: Seed) -> None:
    banner_token = "t" * 40
    conn.execute("begin")
    try:
        conn.execute(
            "insert into public.brief_files (tenant_id, link_id, name, content_type, size_bytes, data, purpose,"
            " public_token) values (%s, %s, 'b.png', 'image/png', 1, '\\x89', 'banner', %s)",
            [seed.a.id, seed.a.rows["brief_links"], banner_token],
        )
        conn.execute("set local role gazi_worker")  # the public route runs as the worker, with no tenant set
        assert conn.execute("select name from app.public_file(%s)", [banner_token]).fetchone() == ("b.png",)
        assert conn.execute("select name from app.public_file(%s)", ["n" * 40]).fetchone() is None
    finally:
        conn.execute("rollback")
    with as_user(conn, seed.a.users["owner"], seed.a.id) as c:
        with pytest.raises(errors.InsufficientPrivilege):
            c.execute("select * from app.public_file(%s)", [banner_token])
    with as_role(conn, "gazi_worker") as c:
        with pytest.raises(errors.CheckViolation):  # a banner must be an image
            c.execute("select set_config('app.tenant_id', %s, true)", [str(seed.a.id)])
            c.execute(
                "insert into public.brief_files (link_id, name, content_type, size_bytes, data, purpose)"
                " values (%s, 'x.pdf', 'application/pdf', 1, '\\x25', 'banner')",
                [seed.a.rows["brief_links"]],
            )


def test_people_cannot_read_a_campaigns_calendly_ciphertext(conn: psycopg.Connection, seed: Seed) -> None:
    with as_user(conn, seed.a.users["owner"], seed.a.id) as c:
        assert scalar(c, "select count(calendly_last4) >= 0 from public.campaigns") is True
        with pytest.raises(errors.InsufficientPrivilege):
            c.execute("select calendly_ciphertext from public.campaigns")
    with as_worker(conn, seed.a.id) as c:  # the reply job decrypts the link
        c.execute("select calendly_ciphertext, calendly_nonce from public.campaigns")


def test_people_cannot_read_the_client_signature_columns(conn: psycopg.Connection, seed: Seed) -> None:
    with as_user(conn, seed.a.users["owner"], seed.a.id) as c:
        assert scalar(c, "select count(*) from public.brief_submissions") == 1  # the answers themselves: fine
        with pytest.raises(errors.InsufficientPrivilege):
            c.execute("select signature_ciphertext from public.brief_submissions")
