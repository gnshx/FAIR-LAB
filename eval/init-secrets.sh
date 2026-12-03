#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
umask 077
if [[ -e .env.eval || -e .metrics-token ]]; then
  echo 'Evaluation secrets already exist; preserving them.'
  exit 0
fi
pg=$(openssl rand -hex 24)
jwt=$(openssl rand -hex 32)
hmac=$(openssl rand -hex 32)
metrics=$(openssl rand -hex 32)
grafana=$(openssl rand -hex 24)
printf 'EVAL_POSTGRES_PASSWORD=%s\nEVAL_JWT_SECRET=%s\nEVAL_HMAC_SECRET=%s\nEVAL_METRICS_TOKEN=%s\nEVAL_GRAFANA_PASSWORD=%s\nEVAL_UID=%s\nEVAL_GID=%s\n' \
  "$pg" "$jwt" "$hmac" "$metrics" "$grafana" "$(id -u)" "$(id -g)" > .env.eval
printf '%s\n' "$metrics" > .metrics-token
echo 'Created private evaluation secrets.'
