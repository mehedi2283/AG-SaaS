#!/usr/bin/env bash
# Deploys the latest `main` on the production server: pull, apply new migrations, rebuild, health check.
# Run by the GitHub "Deploy" workflow over SSH (forced command), or by hand: infra/deploy.sh
#   infra/deploy.sh --baseline   records every current migration as applied without running it
#                                (once, on a server whose migrations were applied by hand).
set -euo pipefail

INFRA="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(dirname "$INFRA")"
cd "$ROOT"

exec 9>/tmp/gazi-deploy.lock
flock -n 9 || { echo "Another deploy is running." >&2; exit 1; }

COMPOSE=(docker compose -f infra/docker-compose.yml -f infra/docker-compose.host.yml --env-file infra/.env.production)
DB_CONTAINER="${GAZI_DB_CONTAINER:-supabase-db}"

psql_q() { docker exec -i "$DB_CONTAINER" psql -U postgres -d postgres -v ON_ERROR_STOP=1 -qAt "$@"; }

# Applied-migration ledger. Kept in its own schema, outside the tenant tables in public/app.
psql_q -c "create schema if not exists ops; revoke all on schema ops from public;
           create table if not exists ops.schema_migrations (
             filename text primary key, applied_at timestamptz not null default now());"

if [[ "${1:-}" == "--baseline" ]]; then
  for f in infra/supabase/migrations/*.sql; do
    psql_q -c "insert into ops.schema_migrations (filename) values ('$(basename "$f")') on conflict do nothing;"
  done
  echo "Recorded $(ls infra/supabase/migrations/*.sql | wc -l) migrations as applied."
  exit 0
fi

echo "==> Pulling main"
git fetch --quiet origin main
git checkout --quiet main
git pull --ff-only --quiet origin main
git log --oneline -1

echo "==> Checking out the previous version for /v2 (frozen branch claude/v2-frozen)"
git fetch --quiet origin claude/v2-frozen
git worktree remove --force infra/.v2 2>/dev/null || rm -rf infra/.v2
git worktree prune
git worktree add --quiet --detach infra/.v2 FETCH_HEAD

echo "==> Applying new migrations"
for f in infra/supabase/migrations/*.sql; do
  name="$(basename "$f")"
  [[ "$(psql_q -c "select 1 from ops.schema_migrations where filename = '$name';")" == "1" ]] && continue
  echo "    $name"
  # Self-hosted Supabase's supautils crashes the session on `grant ... to current_user`; name the role instead.
  sed 's/ to current_user;/ to postgres;/g' "$f" | psql_q
  psql_q -c "insert into ops.schema_migrations (filename) values ('$name');"
done

echo "==> Building and starting"
"${COMPOSE[@]}" up -d --build

echo "==> Health check"
for _ in $(seq 1 30); do
  if curl -fsS http://127.0.0.1:8100/healthz >/dev/null 2>&1; then
    echo "API healthy."
    "${COMPOSE[@]}" ps --format 'table {{.Service}}\t{{.Status}}'
    exit 0
  fi
  sleep 2
done
echo "API did not become healthy within 60s." >&2
"${COMPOSE[@]}" logs --tail 50 api >&2
exit 1
