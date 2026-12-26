#!/usr/bin/env bash
# Publish the pushed development commit using an existing trusted SSH session.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
[[ "$(git branch --show-current)" == development ]] || { echo 'Switch to development first.' >&2; exit 1; }
[[ -z "$(git status --porcelain)" ]] || { echo 'Commit your changes first.' >&2; exit 1; }
sha=$(git rev-parse HEAD)
[[ "$(git ls-remote origin refs/heads/development | cut -f1)" == "$sha" ]] || {
  echo 'Push development before deploying.' >&2; exit 1;
}
git archive --format=tar.gz "$sha" frontend backend infra/development infra/supabase/migrations |
  ssh -o StrictHostKeyChecking=yes -o BatchMode=yes -S "$HOME/.ssh/gazi-dot-%C" root@148.230.85.223 "
    set -eu
    cd /opt/gazi-development
    exec 8>.publish.lock
    flock -n 8
    release=\$(mktemp -d /opt/gazi-development/build-XXXXXXXX)
    tar -xzf - -C \"\$release\"
    cp -p infra/development/.env infra/development/.env.api infra/development/.env.auth infra/development/.env.db \"\$release/infra/development/\"
    bash \"\$release/infra/development/deploy.sh\"
    ln -sfn \"\$release\" current
    echo '$sha' > deployed-commit
  "
