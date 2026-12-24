# Project status and handoff

Read this first in a new session, after `CLAUDE.md`. It holds what the first build session learned that isn't
in the code: where things stand, what was found in the old n8n setup, open questions and the owner's
preferences. Update it at the end of each session.

Last updated 2026-12-24 (workspace design and navigation).

## Where things stand

Every v1 area is built, with 427 backend tests (RLS, API, jobs with recorded provider responses), ruff + strict
mypy clean, and the frontend type-checked and linted. Everything is pushed to `main` (2026-11-20); pushing needs the owner's go-ahead each time (the owner must
approve pushing to `main`).

| Area | State | How it was verified |
|---|---|---|
| Schema, RLS, tenancy, auth, crypto, local dev | Done | Tests; local stack |
| Billing: $99 plan, 14-day trial, portal, grace/pause, token packs, AI allowance | Done | Stripe sandbox end to end |
| Workspace AI settings (auto-reply switch, model choice) | Done | Tests |
| Superuser dashboard (`/admin`) | Done | Tests; GoTrue ban against local Supabase |
| Workers: `@tenant_job`, per-tenant rate limits + concurrency, 4 queues, reconciler, CSV purge, alerts | Done | Tests; running in local Docker |
| Campaigns, senders (encrypted signature), sequence steps | Done | Tests; live API |
| Lead import (CSV, Apollo headers, duplicates review) | Done | Tests; 3,000-row live import |
| Apollo search + buyer scoring | Done | Recorded Apollo responses only |
| LLM client, prompts, guards, sequence generation | Done | Tests; **live OpenAI** 3-step sequence |
| Launch to Instantly / HeyReach, pause/resume | Done | Recorded responses only: **not yet tried with a real Instantly/HeyReach account** |
| Reply pipeline (classify, draft, auto-send after 15 min or approval, links by code) + Replies desk | Done | Tests with recorded OpenAI/Instantly |
| Calendly bookings (utm_campaign) | Done | Tests |
| Weekly reports (Saturdays) | Done | Tests; needs a SendGrid key to email |
| Production deployment (compose, Nginx, Certbot, runbook) | Written | Compose validated; frontend image builds and serves; **not yet run on a server** |
| HubSpot connection + client links (`/brief/<token>`, Settings → Client links; HubSpot companies + contact lists) | Done (2026-12-02) | Tests with recorded HubSpot responses; **not yet tried with a real HubSpot token**. Gmail "Personal" senders not built yet (empty list) |
| Sign-up | Hidden on the sign-in page (2026-12-02); GoTrue `DISABLE_SIGNUP` must also be set on the VPS to block the API | |
| Platform OpenAI key set by a superuser (`/admin` → Platform settings; checked with OpenAI, encrypted; falls back to the Docker secret) | Done (2026-12-03) | Tests; RLS tests. Interim: any superuser can change it, to be tightened later |
| Client page: attachments (PDF/PNG/JPEG, kept with answers) + "Research online" (OpenAI Responses API web search) | Done (2026-12-07) | Tests with recorded OpenAI responses; **not yet tried against real OpenAI**. Host Nginx on the VPS needs the /api/public/brief/ block (11m body, 180s timeout) |
| Find buyers (`/buyers`): AI web research for buyers of a supplier's products in a region (OpenAI background response + polling job), review table, CSV, Add to HubSpot (companies + company list) | Done (2026-12-12) | Tests with recorded OpenAI/HubSpot responses; **not yet run against real OpenAI or HubSpot**. HubSpot token needs crm.objects.companies.write + crm.lists.write. Host Nginx needs the buyer-searches files block (11m) |
| Client feedback 2026-12-17: files 25 MB (5 per setup/search, 30 MB sent to the AI at once), banner images (public at /api/public/files/<token>, previewed above the example; not yet in sent campaign emails), Change something → Rewrite (revisions saved with answers) | Done | Tests; browser-checked with a faked API. Host Nginx: 11m → 26m |
| Streamed manual Redraft on the Replies desk (`POST /v1/replies/{id}/redraft/stream`, SSE; Stop button). Incoming replies still draft through the `draft_reply` job | Done (2026-12-17) | Tests with a recorded OpenAI SSE stream (happy path, guard hold, 402 quota, 429 rate limit, 404 other workspace, usage row, closed stream); browser-checked with a faked API. **Not yet tried against real OpenAI streaming** |
| Streamed Write example / Rewrite on client pages (`POST /public/brief/{token}/example/stream`; chat completions, or the Responses API with research/files: "Searching the web…" status, typed subject + body, one live retry on a guard hit, Stop) | Done (2026-12-17) | Tests with recorded OpenAI streams (both APIs, retry, 402, 404, usage rows); browser-checked against a slow local stream. **Not yet tried against real OpenAI** |
| Client feedback 2026-12-18: every AI draft kept as Version 1, 2, … (Use in final email / Copy); separate editable **Final email** (saved as `example`, what gets sent); changes numbered; **signature** on the client page (envelope-encrypted on `brief_submissions`, never returned; admin copies it onto a sender via `POST /v1/brief-submissions/{id}/signature-to-sender`, function `app.brief_signature`); **banner position** top / after first paragraph (default) / above signature, on campaigns (`banner_position`) and in client answers; banners now go into sent step-1 emails; prompts rewritten with shared cold-email craft rules (`brief_example` v5, `email_step` v3) | Done | 427 tests; browser-checked with a faked API. Attachments: Instantly's API can't attach files (catalogue offered in words, `attachment_url` link added by code in interested/question replies) |
| Redesign 2026-12-19 (in progress): previous web app frozen on branch `claude/v2-frozen` and served at `/v2` (frontend-v2, host port 3101; host Nginx needs `location /v2` → 3101). Client page is a 7-step survey (supplier → buyers dropdown with HubSpot supplier labels from company↔company associations → contact list → instructions + model by provider + optional attachments → example/versions → final email/signature/banner → sender + review). Email prompts cut to a safety core: the client's instructions alone drive the writing (`brief_example` v6, `email_step` v4). Logo added 2026-12-19 | Partly done | 427 tests; survey browser-checked with a faked API (desktop + phone) |
| Superuser log-in-as (owner decision 2026-12-19): Superuser → workspace → "Log in as workspace" (`POST /v1/admin/tenants/{id}/log-in-as`, platform_audit `workspace.logged_in_as`, GoTrue app_metadata `impersonating`); token hook grants owner + `"impersonating": true` only for current platform_admins and active workspaces; `app.has_role` re-checks platform_admins; "Viewing as" banner with Exit (`POST /v1/admin/log-in-as/exit`). Read-only RLS policies trust the signed token, so a removed superuser keeps read access until the token expires (≤1 h), same as a removed member | Done | RLS + API tests (hook, has_role, audit, exit, removed superuser); browser-checked with a faked API |
| Signed-in app redesign 2026-12-19: shared tokens moved to Gazi navy (#16213e) for text and actions, the Gazi AI brand purple (#a234fd, from the logo) for focus and the current-page marker; the logo mark (src/components/GaziLogo.tsx, favicon src/app/icon.svg); navy sidebar with a saffron dot on the current page; larger page titles; navy sign-in panel; phone top bar fixed (it overflowed). Page logic unchanged | Done | Browser-checked replies, campaigns, sign-in on desktop and phone with a faked API |
| Campaign builder in the old Gazi app's style (owner request 2026-12-19, from github.com/mehedi2283/gazi): tabs Basics (channel, stop on reply / open / link tracking tiles sent to Instantly, campaign owner company / creator / client email) · Schedule (day tiles) · Sender profile (pick or create a sender inline, offer, per-campaign Calendly link + token, links, banner, reports) · Sequence (per-step waits + launch preview) · Leads (Apollo search or CSV, started right after create). Per-campaign Calendly is envelope-encrypted (`campaigns.calendly_ciphertext`, admins only, hidden from `authenticated` by column grants) and replaces the workspace link in that campaign's replies. Migration 202612190002. Next: an Example email tab (the client-page writer) | Done | 433 tests (builder fields, encrypted Calendly, member 403, RLS column test, tracking in the Instantly payload); browser-checked with a faked API |
| Campaign Example email tab (owner request 2026-12-19): the client-page writer inside each campaign (`POST /v1/campaigns/{id}/example/stream`, same events, guards, retry and usage logging as the client page; usage ref_table `campaigns`), written from the campaign's offer and sender for one of its buyers or a typical one; versions, numbered changes, final email + preview; saved as `example_instructions` / `example_email` / `example_versions` (migration 202612190003). Generation follows them (`email_step` v5 adds the client's instructions and approved example) | Done | 434 tests (stream happy path, usage ref, viewer 403, other workspace 404, generation prompt carries the example); browser-checked with a faked API |
| Workspace design and navigation (2026-12-24) | Implemented locally | Production frontend build and browser walkthroughs with simulated API responses. See item 10 below. |

## Before going live

1. Try one real Instantly campaign and one HeyReach campaign end to end; adjust `app/providers/instantly.py` /
   `heyreach.py` if their API shapes differ (they follow the public docs and the n8n workflow field names).
2. Send a real reply to a test campaign and check the webhook payload fields (`app/domain/replies/parse.py`).
3. Set `GAZI_SENDGRID_API_KEY` + `GAZI_EMAIL_FROM` (reports and alerts are stored but not emailed without it).
4. Add 2FA for superusers (Supabase MFA, `aal2`).
5. Create the live Stripe product, price and packs; follow `docs/runbooks/production.md`.
6. Roll the Stripe sandbox secret key (it appeared in a CLI error output during testing).

## What the old n8n setup does (reviewed 2026-11-20, read-only)

n8n instance `gaziai.app.n8n.cloud`, 16 workflows. The ones that matter:

| Workflow (id) | What it does | Notes for the rebuild |
|---|---|---|
| Push Imported leads to Campaign (`LgKkiETY0ACaTE4r`) | Dashboard posts parsed CSV rows; per lead, GPT writes `sequence_count` steps (subject + HTML body each); pushes to Instantly `POST /api/v2/leads` with `custom_variables.custom_subject_{n}` / `personalization_{n}`; registers a Calendly webhook | Step prompts (hook/problem, case study, macro trend, resource offer, breakup) are the source for v1 `email_step` prompt templates |
| Linked_In Campaign ( IMPORT ) (`3TI25xgIcYCKJOHD`) | Writes 5 LinkedIn messages per lead; creates the HeyReach list (`list/CreateEmptyList`, `list/AddLeadsToListV2`), campaign (`campaign/Create` with schedule), sequence (`campaign/UpdateSequence`: connection request, then messages with delays) and starts it (`campaign/StartCampaign`) | personalization_1 is the connection request (n8n capped it at 180 chars; DB allows 200) |
| Email Reply (`zQ9Fa95WgmvPEuXW`, **switched off**) | Webhook → waits 15 min → classifies warm/cold/neutral → GPT reply using campaign context → `POST /api/v2/emails/reply` with `eaccount`, `reply_to_uuid` | Keep the ~15 min delay before auto-sending. Instantly webhook fields used: `id`, `campaign_id`, `eaccount`, `from_email`, `lead_email`, `subject`, `body`, `thread_id`, `message_id`, `is_auto_reply` |
| LinkedIn Reply (`Uf87LSKozSUugSIx`, on) | Webhook → GPT reply → HeyReach `sendMessage` with `conversation_id` and `sender.id` (the sending account) | HeyReach webhook fields used: `campaign.id`, `conversation_id`, `sender.id`, `lead.{id, full_name, position, company_name, profile_url}`, `recent_messages[].{message, creation_time, message_type}` |
| Apollo Lead Puller (`enBlqvfgWP6ybNfQ`) | Apollo `mixed_people/api_search`, then `people/match` to reveal emails; GPT scores each lead (`buyer_score` 1–10, `confidence_score` 1–100, decision maker) | Source for the `lead_score` prompt |
| Booking Notification (`NWx6LJdmgu5Jc46C`) | Calendly `invitee.created` → match campaign by `payload.tracking.utm_campaign` → lead "hot", booking count +1 | Calendar links carry `?utm_campaign=<campaign id>` |
| Weekly Report (`FQMouHle5Og8E5N9`) | Saturdays 09:00: Instantly analytics + reply analysis → GPT summary → HTML email via SendGrid | Gazi purple `#A234FD`; the n8n prompt forces relentlessly positive wording, which v1 should not copy without asking |

No n8n execution history is stored, so there are no real payload samples. Field names above come from
the workflow code and must be checked against a real event before the reply pipeline goes live.

## Security to-dos for the owner

- The n8n workflows contain the **Instantly API key** and the **Supabase service_role key** in plain text.
  Rotate both (after the new system is live, or sooner if others can open the n8n workspace).

## Open questions (proposed defaults, not yet confirmed by the owner)

| Question | Proposed default |
|---|---|
| Apollo keys | Per workspace (each tenant brings its own) |
| Weekly reports and alerts email | One platform SendGrid account and sending domain |
| Models | **Decided:** each workspace picks from `GAZI_LLM_MODELS`; defaults gpt-5.5 (writing) and gpt-4o-mini (sorting/scoring) |
| Monthly LLM token cap per workspace | **Decided:** 2M included with the $99 plan, plus monthly packs (+2M $49, +5M $99, +12M $199). Over the cap: AI writing and drafting pause, nothing else. Calendar month, UTC. |
| Auto-send | **Decided:** a per-workspace on/off switch (off by default). When on, Gazi still holds a draft below the confidence threshold (0.85). |
| Billing / plans | **Decided 2026-11-20, built:** one plan, $99/month USD per workspace, 14-day trial with card up front (one trial per workspace), 7 days of grace after a failed payment or cancellation, then launches and AI pause (data stays readable). Stripe Tax off until go-live. |

## Billing notes

- Stripe sandbox product `prod_Vf91FyWl5If50d`, price `price_1Udoj5K75IMqipLxWl7pVFJj` (lookup key
  `gazi_standard_monthly`). Live mode needs its own product, price, keys and webhook endpoint.
- Keys live in `infra/.env` locally; Docker secrets in production. Production refuses to start without them.
- The Stripe webhook is applied inline (one row update), not queued, because there are no workers yet. It can
  move to the queue once the worker exists.
- Token packs: sandbox prices `price_1Udp7rK75IMqipLxSD2Gpiyl` (+2M), `price_1Udp7sK75IMqipLxyBqDlZei` (+5M),
  `price_1Udp7sK75IMqipLxx79JnnQI` (+12M), configured in `GAZI_STRIPE_TOKEN_PACKS`. Adding a pack charges the prorated
  amount now (`always_invoice`, refused if the card fails); adding one during the trial ends the trial.
- Stripe CLI is installed via winget; local testing: `stripe listen --forward-to localhost:8000/webhooks/stripe`.
- The owner should roll the sandbox secret key: it appeared in a CLI error output during testing.

## Superuser notes (decided 2026-11-20)

- Account overview only: workspaces, people, plans, usage, audit history. Never tenant content.
- Added by SQL only (runbook). Password login for now; add 2FA (Supabase MFA, `aal2`) before going live.
- Disabling a login is a GoTrue ban; an access token already issued lasts until it expires (max 1 hour).
- Free access for a paying workspace doesn't stop Stripe billing; refund or cancel in Stripe.

## Owner's preferences

- Plain-language explanations; they are not a developer. Give exact commands, one per block, for PowerShell.
- Design: very clean and elegant, not "AI-looking". Follow `docs/design/design-system.md`.
- They want Claude to do the work end to end and push to GitHub (`mehedi2283/AG-SaaS`).
- Windows PC with Docker Desktop and Node; the repo is at `C:\Users\Babu\Documents\AG-SaaS`.

## Notes for the next session

- Streamed Redraft (2026-12-17): the model still answers in strict JSON (`ReplyDraft`, rule 5); the API decodes the
  `body` string as it streams (`StringFieldReader` in `app/llm/client.py`) and validates + guards the whole answer at
  the end. `LlmClient.stream_text` keeps the access/token-cap check, the "openai" rate-limit slot (held for the whole
  stream) and a usage_logs row: exact counts from `stream_options.include_usage`, estimated (~4 chars/token) when the
  browser closes the stream early. One attempt only (the job retries 3x); a guard hit is saved exactly like the job
  (no draft, awaiting_approval, guard_rejected). Responses send `X-Accel-Buffering: no` so Nginx doesn't buffer them.
- Every interactive AI wait now streams: Replies → Redraft and client page → Write example / Rewrite. Background
  work (campaign generation, reply classify/auto-draft, Find buyers research) stays as jobs: nobody watches it.
  `stream_text` yields ("text", delta) and ("status", "open"|"searching"); `StringFieldReader` finds a field anywhere
  in the streamed JSON (subject comes before body).

- Workers: `arq --watch` reloads code but not the job list. After adding a job to `app/workers/jobs.py`, restart
  the worker containers.
- Never run `npm run build` in `frontend/` while the owner's dev server is up (it breaks it); use
  `npx tsc --noEmit` + `npm run lint`, or build the Docker image.
- RLS/API tests run against the local Supabase Postgres as `supabase_admin` (the `postgres` role can't SET ROLE):
  `GAZI_TEST_DSN=postgresql://supabase_admin:postgres@127.0.0.1:54322/postgres uv run pytest`.
- Inside SECURITY DEFINER functions `app.tenant_id()` reads JWT claims (current_user is gazi_definer); functions
  called by workers read `current_setting('app.tenant_id')` instead.
- Campaigns are one channel each (email or LinkedIn); the owner didn't ask for mixed campaigns.
- 2026-11-21: prompts get `{{lead_details}}` (extra Apollo columns from `leads.raw`: seniority, technologies,
  funding, revenue, keywords; at most one used per message). Built-in prompts carry a `version`; `ensure_prompt`
  retires an older built-in ('default') version and installs the new one. Bump the version when changing wording.
- Python 3.13 can't install `pyyaml` without C++ build tools; run the backend with `UV_PYTHON=3.12`.
- The current Stripe CLI needs `--events` on `stripe listen` (the subscription events in
  `app/domain/billing/service.py`).
- 2026-11-29: production runs at https://app.husainaglobal.org on the Husaina Global VPS (Ubuntu 24.04, 2 vCPU,
  8 GB), next to the old gazi_ai app (host Nginx, port 3000). Code in `/root/ag_saas`, Supabase in `/opt/supabase`,
  started with `infra/docker-compose.host.yml` (see the runbook). Sign-up email confirmation is off until SMTP is
  set up; SendGrid key is a placeholder; Stripe is in test mode. The KEK and the OpenAI key were exposed in a chat
  and need rotating (the KEK must be re-wrapped, not just replaced: existing tenant DEKs are wrapped with it).

## Handoff: 2026-12-17 to 2026-12-19 (read this first if you're picking up the work)

**Workflow the owner expects**
- They are not a developer. Explain in plain language, give exact commands (one per code block), and do the
  work end to end. They approved "merge and deploy" for this work.
- Their client is "Abbas bhai" (Husaina Global). Feedback arrives as WhatsApp screenshots, and the owner often
  asks for a ready-to-send WhatsApp reply to Abbas.
- Deploy = merge to `main` → GitHub Action "Deploy" SSHes to the VPS and runs `infra/deploy.sh` (pull,
  apply new migrations from `ops.schema_migrations`, `docker compose up -d --build`, health check).
  - The SSH step often fails with "Connection timed out". Re-run the failed run:
    `gh api -X POST repos/mehedi2283/AG-SaaS/actions/runs/<id>/rerun`.
    The VPS says "System restart required"; a reboot may cure the timeouts.
  - `deploy.sh` is read by bash while `git pull` rewrites it, so lines added to the script take effect on the
    NEXT run. Add new steps after the "Pulling main" lines, or expect to re-run once.
  - Cloud sessions can push branches but not tags (proxy 403). Freeze code on a `claude/...` branch instead.
- Local tests: `pg_ctlcluster 16 main start` (needed again after every container restart, "Removed stale pid
  file"), then `GAZI_TEST_DSN=postgresql://postgres:postgres@127.0.0.1:5432/postgres uv run pytest -q`.
  Baseline on 2026-12-19: 434 passed, ruff + mypy clean.
- Frontend checks: `npx tsc --noEmit && npm run lint && npm run build`. Browser checks were done with
  Playwright against `npx next start`, faking `/api/**` routes and putting a fake Supabase session in
  localStorage (`sb-127-auth-token`).

**Two apps on one domain**
- `/` is the current app (branch `main`).
- `/v2` is the previous app, frozen on branch `claude/v2-frozen`. `deploy.sh` checks it out into `infra/.v2`
  (git-ignored), and compose builds it as `frontend-v2` with `NEXT_PUBLIC_BASE_PATH=/v2` on host port 3101.
- The host Nginx (`/etc/nginx/sites-enabled/ag-saas`, not in the repo) has a `location /v2` block proxying to
  127.0.0.1:3101 (added by the owner 2026-12-19). API calls from both apps go to `/api/` → API on 8100.
- Don't move `claude/v2-frozen` unless the owner wants the old app changed.

**What was built, in order (PRs #27–#38 on mehedi2283/AG-SaaS)**
1. Streaming: Replies Redraft and client-page Write example / Rewrite (see the notes above).
2. Client feedback round 3:
   - every AI draft is kept as a version; a separate editable Final email (saved as `example`) is what gets sent;
   - numbered "Changes so far";
   - client signature, stored encrypted on `brief_submissions`; admins copy it onto a sender with
     `POST /v1/brief-submissions/{id}/signature-to-sender` (via `app.brief_signature`);
   - banner position top / middle (after the first paragraph, the default) / bottom, on campaigns and client
     answers, placed by `campaigns/formatting.py`.
3. Client page (`frontend/src/app/brief/[token]/page.tsx`) is a 7-step survey: supplier → buyers → contact
   list → instructions → example → final email → sender.
   - The buyers dropdown labels each buyer with its suppliers, from HubSpot company↔company associations
     (`HubSpotClient.associated_companies`, `BuyerChoice.supplier_ids`). The live account shows "No supplier
     linked" until the owner associates buyers with suppliers in HubSpot.
   - Attachments sit behind a checkbox.
   - Models are grouped by provider; only OpenAI runs. Google Gemini and Anthropic Claude show as "coming soon";
     `LlmClient` is OpenAI-only, so adding them means a new client.
4. Prompts: the owner wants the client's own instructions to drive the writing. Built-in writing rules were
   removed; only the safety core remains (`_COMMON_NOT`: no sign-off, links, invented facts or placeholders;
   JSON output). Versions now: `brief_example` v6, `email_step` v5. Guards in `app/llm/guards.py` are unchanged.
5. Superuser log-in-as (owner decision, see CLAUDE.md rule 1):
   - Superuser page → workspace → "Log in as workspace", via `POST /v1/admin/tenants/{id}/log-in-as`, which
     writes `platform_audit` and sets GoTrue `app_metadata.impersonating`.
   - The token hook gives owner rights plus `"impersonating": true` only to current platform_admins on active
     workspaces; `app.has_role` re-checks platform_admins on every query.
   - A "Viewing as" banner with Exit is shown; Exit calls `POST /v1/admin/log-in-as/exit`.
   - Read-only RLS policies trust the signed token, so a removed superuser keeps read access until the token
     expires (at most 1 hour).
6. Look: navy `#16213e` for text and actions, Gazi brand purple `#a234fd` (from the logo) as the accent.
   - Logo mark: `src/components/GaziLogo.tsx`; favicon: `src/app/icon.svg`.
   - The token name `--violet` now holds navy so old pages follow; `--accent` is the purple.
   - The client survey uses its own `.gz-*` styles; the app uses the shared tokens in `globals.css`.
7. Existing campaigns retain Basics, Schedule and Sender profile in CampaignForm, with separate Sequence and
   Leads tabs for timing and imports.
   - per-campaign Calendly is encrypted (`campaigns.calendly_ciphertext`, admins only; column grants hide it from
     `authenticated`) and replaces the workspace link in that campaign's replies.
8. Campaign Example email tab: `POST /v1/campaigns/{id}/example/stream` reuses the client-page writer
   (`briefs.service._ExampleJob/_open_example/_example_events`, usage `ref_table='campaigns'`). It saves
   `example_instructions` / `example_email` / `example_versions`, and `email_step` v5 makes every buyer's messages
   follow them.

9. New campaigns (updated 2026-12-23)
   - Owners and admins use one email workflow. The manual builder and POST /v1/campaigns were removed.
     Existing campaigns, including LinkedIn, still have their settings. No new migration (uses 202612190004).
   - The in-app BriefSurvey groups the audience on one screen, then Instructions, Draft, Final email, Sender
     and Delivery. Client links retain the seven public questions. Settings → Client links can still open
     /campaigns/new?answers=<id> directly at Delivery.
   - Campaign name is editable immediately. The three audience controls fill in as the options arrive.
     A private link comes from POST /v1/brief-links/in-app (one per person). Provider reads overlap and
     buyer labels reuse the list memberships. Retrying a failed load keeps the campaign name.
   - The contact list supplies recipients independently of the companies selected for the sample email.
     The buyer companies do not filter the import. The in-app sender requires Instantly.
   - Create saves the answers, then POST /v1/brief-submissions/{id}/campaign creates the campaign with the
     supplier's offer, instructions, example, versions, banner position, Cc, signature and mailboxes.
     Optional sequence_delays are validated and stored with the steps in the creation transaction.
     The normal CSV import handles HubSpot contacts and duplicate review. Launch is a separate action.
   - Checked with 437 backend tests on disposable PostgreSQL 16, Ruff, mypy, frontend lint, types, production
     build and browser walkthroughs with simulated responses (including failure, retry and saved answers).

10. Workspace design and navigation (2026-12-24)
   - The default signed-in page is /overview. The shared workspace uses a navy sidebar, compact mobile
     drawer, workspace search, reply count and violet actions. Public campaign setup retains seven steps.
   - /suppliers reads the existing HubSpot options. Choosing a supplier in the directory or overview
     preselects it on /buyers. The selection applies to new research. Campaign and reply metrics remain
     workspace-wide. The Buyer database uses /leads and its existing contact filters.
   - Buyer priority and evidence come from one selected completed search among the 50 most recent searches.
     The overview chart compares up to six recent campaigns with buyers in sequence. It uses the existing
     pushed and replied buyer counts. /reports links to each campaign's weekly Reports tab.
   - /assistant offers a fixed set of read-only questions with links back to workspace records. Dot,
     opportunity values, numerical match scores and free-form chat remain future work.
   - No provider, sending, role, database or dependency changes. Local checks passed for TypeScript, ESLint
     and the standalone production build. Chrome walkthroughs used simulated API responses for roles,
     billing gates, navigation, outages, retry, research and campaign setup. Checked 15 page states at
     24 widths from 320 to 1920 px. Live provider behavior and deployment were outside these checks.

**Open items**
- None of the above was tried against real OpenAI / HubSpot / Instantly in production. Everything was checked
  with tests and faked browser sessions. The owner was asked to test: an example on the client page and in a
  campaign, a campaign from the new builder, and log-in-as.
- HubSpot supplier labels: this account links buyers to suppliers by LIST NAME ("Foodea — U.S. Buyer Prospects" holds Foodea's buyers; supplier "Foodea / M.K Food Lion…" goes by the part before " / "), not associations. `_suppliers_by_list` reads that; associations still count too. Buyers only in "US BUYER PROSPECT" (no supplier in the name) stay unlabelled.
- Per-campaign Calendly: bookings are only counted if that Calendly account also has Gazi's Calendly webhook.
- Left out on purpose: the old app's sender location/address fields (nothing uses them).
- Still open from earlier: rotate the exposed KEK/OpenAI key; SendGrid; live Stripe; real end-to-end
  Instantly/HeyReach runs (see "Before going live").

## Dot connection pilot (2026-12-24)

See [Milestone A inventory and local proof](runbooks/dot-pilot.md). Separate read-only MCP service, simulated OAuth and real PostgreSQL isolation tests. Staging authorization and closed-dashboard verification remain open.
