#!/usr/bin/env bash
# Independent lifecycle for the optional MCP project. Never rebuild the dashboard.
set -euo pipefail
cd "$(dirname "$0")"
compose=(docker compose --env-file .env.dot -f docker-compose.dot.yml)
case "${1:-check}" in
  check|start)
    for f in .env.dot secrets/dot_database_url secrets/dot_introspection_secret; do
      [[ -s "$f" ]] || { echo "Missing $f" >&2; exit 1; }
    done
    "${compose[@]}" config --quiet
    if [[ "${1:-check}" == start ]]; then
      "${compose[@]}" up -d --build --wait --wait-timeout 120 dot
    fi
    ;;
  stop) "${compose[@]}" stop dot ;;
  *) echo 'Usage: bash infra/dot.sh [check|start|stop]' >&2; exit 2 ;;
esac
