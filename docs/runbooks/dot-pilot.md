# Dot owner authorization

The active configuration uses docker-compose.dot-auth.yml with app.dot_service and
infra/nginx/dot.auth.conf on localhost port 8112. The earlier designs below remain
for reference. Do not run the old introspection configuration for this deployment.

ChatGPT discovers /mcp, then /.well-known/oauth-protected-resource/mcp and
/.well-known/oauth-authorization-server/dot-oauth. The SDK registers a client with
one HTTPS chatgpt.com/connector/oauth/{callback_id} return URL. It requires the exact
MCP resource, S256 PKCE, state and gazi.read. The browser gets a ten-minute HttpOnly
consent cookie. Settings verifies the existing Supabase session through /api/v1/me.
Only an active owner can accept, decline or revoke access. Impersonation is excluded.
The active workspace is checked again on approval. Codes last 90 seconds. Access
tokens last 15 minutes and rotating refresh tokens expire 30 days from authorization.
One connection per owner per workspace is allowed. A new approval replaces it.

The login is a NOINHERIT member of gazi_dot_reader only. It has no API role.
Queries use read-only transactions with column grants, live membership checks and
row-level security. No Supabase signing secret is shared. Isolate infra/dot-data
and infra/secrets outside Git. Store the dedicated login DSN and Fernet key in
dot_database_url and dot_encryption_key under infra/secrets. Keep the SQLite
volume and key together for backups. Use a single container and one worker.

Run with GAZI_DOMAIN set to the dashboard host and docker compose -f
infra/docker-compose.dot-auth.yml up -d --build --wait. In the HTTPS server block
replace the locked include with dot.auth.conf. Validate and reload Nginx. Expect
401 without authorization and 200 for each metadata endpoint. To roll back, restart
the locked project, restore its include and reload Nginx before stopping the auth service.
The separate Dot project needs its own rebuild on updates.

Live acceptance still requires the owner's ChatGPT account. Connect the MCP URL with
OAuth, approve the named workspace, inspect a known lead and revoke. Test scheduled
access separately before enabling any alerts. The legacy runbook follows.

# Milestone A · Dot connection pilot

**Original local proof.** The December 23 handoff calls for interactive and unattended access to be verified independently. No connection to Abbas's account has been established. The production app does not mount this service.

## Current records and decisions

| Screen | Existing source and writer | Pilot boundary |
| --- | --- | --- |
| Overview, Suppliers, Find buyers | HubSpot companies and lists, GaziAI buyer_searches with a supplier snapshot and JSON results | Keep CRM identifiers. Lists and names are hints, never authorization. No stable supplier match exists yet. |
| Buyer database | GaziAI leads are unique by workspace, campaign and email | Use lead_id for this pilot only. Do not merge by email. Later link a verified company and supplier match, quarantine ambiguous identities and reconcile counts before cutover. |
| Campaigns | GaziAI brief submissions, campaigns, campaign steps and lead messages. Instantly or HeyReach delivers | Selected sample companies currently do not restrict contact list delivery. Milestone C must intersect selections, apply suppression and invalidate approvals after changes. |
| Replies | Provider callbacks feed webhook_events and replies. GaziAI maintains classification and draft state | Show inbox metadata and individual inbound excerpts. No sending, drafts, pricing, exports or provider keys. |
| Reports and assistant | Campaign reports and predefined workspace queries | No reliable supplier opportunity value, RFQ owner, task due date, sync timestamp or stage history. Leave unavailable until modeled. |

Current roles are owner, admin, member and viewer. Only an active owner of an active tenant can query this pilot. No impersonation. Review manager and operator permissions before expanding. The OAuth issuer must bind the authenticated user to their own immutable GaziAI user UUID and selected membership. Each read checks that membership through app.has_role and existing row policies.

## Provider checks before staging

- Confirm HubSpot company, contact, association and list read permissions with a test account. Company and list creation are separate write paths outside this pilot. Agree on deal field ownership before enabling sync.
- Verify Instantly campaign and reply access and webhook reconciliation with controlled recipients. Check HeyReach and Calendly only for enrolled channels. Never launch from Dot.
- Apollo email reveal consumes credits. OpenAI research and generation consume the platform allowance. Verify actual quotas, plan costs, storage rights and unit rates with the account owner before a paid test. The MCP queries use database reads only. No live provider access or pricing was verified.

## Reproduce locally

Use a disposable PostgreSQL 16 cluster with a login that can create databases and roles. Set GAZI_TEST_DSN in the local environment. From backend run:

```sh
uv sync --frozen
uv run pytest tests/api/test_dot.py -q
uv run pytest -q
uv run ruff check app tests
uv run mypy app
```

The test drives MCP initialization, discovery and tools over HTTP in process with a simulated introspection endpoint and two real database tenants. It checks foreign and missing leads, owner restrictions, invalid audience, wrong client, expired and revoked grants. It does not exercise a browser sign-in, public TLS or scheduling.

## Staging requirements

Deploy separately from the API. Use a disposable staging database and a dedicated NOINHERIT login with only authenticated role membership, no superuser or RLS bypass privileges. The pool requests read-only transactions. Inject these variables through the staging secret manager.

| Variable | Value |
| --- | --- |
| DOT_DATABASE_URL | Restricted staging connection string |
| DOT_RESOURCE | Public HTTPS URL on the existing dashboard domain ending in /mcp, standard port |
| DOT_APP_URL | Staging frontend HTTPS origin for reply links |
| DOT_ISSUER | Trusted OAuth issuer without a trailing slash |
| DOT_CLIENT_ID | Registered pilot client ID |
| DOT_INTROSPECTION_URL | Trusted issuer's HTTPS token introspection endpoint |
| DOT_INTROSPECTION_ID, DOT_INTROSPECTION_SECRET | Resource server credentials for HTTP Basic introspection |

The issuer must support the account's authorization flow and return active, sub, tenant_id, iss, aud (the exact resource URL), exp, client_id and scope containing gazi.read. Require trusted server-issued claims. Never forward production Supabase session tokens. Validate provider compatibility before enabling access.

```sh
uv run --frozen --no-dev --group dot uvicorn app.dot:create_app --factory --host 127.0.0.1 --port 8111 --no-access-log
```

Terminate TLS on the same machine. Proxy /mcp and the SDK's /.well-known/ protected resource metadata paths, preserving the public Host and Authorization. Disable body and credential logging. Reject direct database and loopback access from outside. Confirm unauthenticated requests return 401 and discovery points to the intended issuer. Stop the separate service and revoke the client to roll back.

## Acceptance log

| Check | Evidence or remaining work |
| --- | --- |
| Local read isolation | Passed with synthetic records. Foreign lead and unknown ID yield the same tool error. Unsupported supplier filters fail closed. |
| Interactive | Pending. Record account plan, scopes and timestamp. Authorize inside Abbas's Dot, list activity, open one lead and compare reply links with staging. Revoke and repeat. |
| Unattended | Pending. Close dashboard, schedule a read, verify returned IDs and record timestamp independently of interactive results. |
| Replay and fallback | Pending Milestone D. Replay one RFQ twice and verify one attention item and one delivery. If scheduling fails, use a backend worker with durable event cursors and an opt-in digest. No delivery is active. |

The pilot pages current replies by receipt timestamp and ID. Late arrivals can fall behind a cursor. Do not use this for notifications. Buyer history returns at most 20 inbound excerpts of 1,000 characters each. Attention items are the oldest 50 waiting replies. Supplier evidence, tasks and durable activity events require later schema work.

## Same-host container rollout

Production check on December 24 found that Supabase returned feature_disabled at
/auth/v1/.well-known/oauth-authorization-server. Its public JWKS contained no signing keys.
The current verifier requires token introspection. Supabase's OpenID discovery document
does not advertise an introspection endpoint. Do not point the verifier at the userinfo
endpoint or give this container the shared JWT signing secret.

Before connecting Supabase, follow [self-hosted OAuth setup](https://supabase.com/docs/guides/self-hosting/self-hosted-oauth-server)
in staging. Verify asymmetric signing, consent, client registration and resource-specific
audience. A Supabase JWT adapter must check issuer, audience, approved client, owner
membership and revocation on every call. Ensure a Dot token cannot be reused by the main
API or Supabase data services. Test existing sign-in and session refresh before promotion.
Enabling OAuth alone will not satisfy the pilot's introspection contract.

For an issuer meeting the verifier contract, run the following on the host after staging checks.

1. Check available memory, disk, CPU and the actual Supabase Docker network. Copy
   infra/.env.dot.example to infra/.env.dot and fill the non-secret settings.
   Put the two secret values in infra/secrets/dot_database_url and
   infra/secrets/dot_introspection_secret. Grant read access to container UID 10001
   without making the files world-readable. Keep all three runtime files out of Git.
2. Run `bash infra/dot.sh check` then `bash infra/dot.sh start`. Compose builds a
   separate gazi-dot project and publishes only 127.0.0.1:8111. The metadata health
   check verifies startup, not successful sign-in.
3. Include infra/nginx/dot.host.conf by absolute path inside the existing HTTPS
   server block for GAZI_DOMAIN. Use `nginx -t && systemctl reload nginx`.
   Verify the exact metadata path returns JSON for the public /mcp resource.
   Verify an anonymous /mcp request returns 401 with a discovery challenge.
   Recheck /healthz and /overview, then run the interactive and unattended checks above.
4. To roll back, remove the include, validate and reload Nginx, revoke the grant
   and run `bash infra/dot.sh stop`. The ordinary main deployment does not start Dot.

## Locked transport on the existing VPS

Keep this deployment separate from the authenticated pilot. The isolated build context
under /opt/gazi-dot contains only backend/Dockerfile.dot, backend/pyproject.toml,
backend/uv.lock, backend/app/{__init__,dot_locked}.py and the locked Compose and Nginx
files. It has no Supabase network attachment, credentials, or workspace tools.
From /opt/gazi-dot run
`GAZI_DOMAIN=app.husainaglobal.org docker compose -f infra/docker-compose.dot-locked.yml up -d --build --wait`.
The HTTPS site includes /opt/gazi-dot/infra/nginx/dot.locked.conf for /mcp only.
An initialized MCP client should receive an empty tools list. The private health check
on 127.0.0.1:8111/healthz reports disabled workspace access. No OAuth discovery is
published in this mode. To remove the service, remove the locked include from the
site, test and reload Nginx, then stop the locked Compose project. Do not enable both
includes. Authenticating users requires a separate rollout with the complete backend.
