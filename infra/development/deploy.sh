#!/usr/bin/env bash
# Only the sandbox Compose project. Do not source live configuration.
set -euo pipefail
cd "$(dirname "$0")"
exec 9>.deploy.lock
flock -n 9
unset COMPOSE_FILE COMPOSE_PROJECT_NAME
[[ -f .env ]] || python3 bootstrap.py
dc() { docker compose --env-file .env -p gazi-development -f compose.yml "$@"; }
query() { dc exec -T db psql -v ON_ERROR_STOP=1 -qAt -U postgres -d postgres "$@"; }
dc up -d --wait db redis auth
for attempt in {1..45}; do
  if dc exec -T auth wget -qO- http://127.0.0.1:9999/health >/dev/null; then break; fi
  sleep 2
done
dc exec -T auth wget -qO- http://127.0.0.1:9999/health >/dev/null
for file in ../supabase/migrations/*.sql; do
  name=$(basename "$file")
  [[ "$name" =~ ^[A-Za-z0-9_]+\.sql$ ]]
  [[ $(query -c "select 1 from devops.migrations where filename='$name'") == 1 ]] && continue
  echo "Applying $name"
  { cat "$file"; echo; echo "insert into devops.migrations values ('$name');"; } | query --single-transaction -f -
done
query -c 'grant authenticated, gazi_worker to gazi_api;'
dc build api
dc build web
dc up -d --no-build
# Nginx resolves the Compose service names when its configuration loads.
dc exec -T gateway nginx -s reload
curl -fsS --retry 15 --retry-delay 2 --retry-all-errors http://127.0.0.1:3190/development/healthz
