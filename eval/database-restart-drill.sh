#!/usr/bin/env bash
# Restart only the named disposable FairLab evaluation PostgreSQL container.
set -euo pipefail
cd "$(dirname "$0")/.."
compose=(docker compose --env-file eval/.env.eval -f eval/docker-compose.yml)
project="$("${compose[@]}" config --format json | python3 -c 'import json,sys; print(json.load(sys.stdin)["name"])')"
if [[ "$project" != fairlab-eval ]]; then
  echo "Refusing project $project: expected disposable fairlab-eval" >&2
  exit 1
fi
if [[ "$("${compose[@]}" ps --services --status running | rg -c '^postgres$')" != 1 ]]; then
  echo 'Disposable PostgreSQL is not running' >&2
  exit 1
fi
before="$("${compose[@]}" exec -T postgres psql -U fairlab_eval -d fairlab_eval -Atqc 'SELECT count(*) FROM users')"
curl --fail --silent --max-time 3 http://127.0.0.1:5510/health >/dev/null
start_ms="$(date +%s%3N)"
"${compose[@]}" restart postgres >/dev/null
ready=0
for ((attempt=0; attempt<100; attempt++)); do
  if "${compose[@]}" exec -T postgres pg_isready -U fairlab_eval -d fairlab_eval >/dev/null 2>&1 && \
     "${compose[@]}" exec -T postgres psql -U fairlab_eval -d fairlab_eval -Atqc 'SELECT 1' 2>/dev/null | rg -q '^1$' && \
     curl --fail --silent --max-time 1 http://127.0.0.1:5510/api/v1/availability?labId=L106 | python3 -c 'import json,sys; json.load(sys.stdin)' 2>/dev/null; then
    ready=1
    break
  fi
  sleep 0.2
done
if [[ "$ready" != 1 ]]; then
  echo 'Gateway did not recover within 20 seconds after restart returned' >&2
  exit 1
fi
elapsed_ms="$(( $(date +%s%3N) - start_ms ))"
after="$("${compose[@]}" exec -T postgres psql -U fairlab_eval -d fairlab_eval -Atqc 'SELECT count(*) FROM users')"
if [[ "$before" != "$after" ]]; then
  echo "User row count changed: before=$before after=$after" >&2
  exit 1
fi
echo "PASS: evaluation PostgreSQL restart; gateway recovered in ${elapsed_ms} ms; users $before -> $after"
