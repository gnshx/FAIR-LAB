#!/usr/bin/env bash
# FairLab PostgreSQL backup (custom format, restorable with pg-restore.sh).
# Usage: DATABASE_URL=postgres://user:pw@host:5432/fairlab_db [PG_DOCKER_CONTAINER=name] backend/scripts/pg-backup.sh [out.dump]
# With PG_DOCKER_CONTAINER the container's own pg_dump is used (no client install needed).
set -euo pipefail
: "${DATABASE_URL:?set DATABASE_URL}"
OUT="${1:-fairlab-$(date -u +%Y%m%dT%H%M%SZ).dump}"
DB="$(node -e 'console.log(new URL(process.env.DATABASE_URL).pathname.slice(1))')"
USER_="$(node -e 'console.log(decodeURIComponent(new URL(process.env.DATABASE_URL).username))')"
if [ -n "${PG_DOCKER_CONTAINER:-}" ]; then
  docker exec "$PG_DOCKER_CONTAINER" pg_dump -U "$USER_" -Fc "$DB" > "$OUT"
else
  pg_dump --dbname="$DATABASE_URL" -Fc -f "$OUT"
fi
[ -s "$OUT" ] || { echo "Backup is empty: $OUT" >&2; exit 1; }
echo "Backup written: $OUT ($(du -h "$OUT" | cut -f1))"
