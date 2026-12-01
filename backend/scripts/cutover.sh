#!/usr/bin/env bash
# FairLab SQLite -> PostgreSQL production cutover orchestrator.
# Run ON THE VM, from the repo root, one phase at a time. This script never edits
# .env, never restarts PM2 and never deletes data: at each gate it prints the
# exact commands for the operator. See docs/SQLITE_TO_POSTGRES_PRODUCTION_CUTOVER.md.
#
#   backend/scripts/cutover.sh rehearse      # no downtime: backup + full migration into a scratch DB + validate
#   backend/scripts/cutover.sh migrate       # replicas in maintenance: final backup + migrate + validate
#   backend/scripts/cutover.sh verify-live   # after the operator switched DATABASE_URL: checks + smoke test
#
# Configuration (environment):
#   SQLITE_PATH            live SQLite database      (default: backend/fairlab.db)
#   BACKUP_DIR             where backups/reports go  (default: ~/fairlab-cutover)
#   REHEARSAL_DATABASE_URL fresh, empty scratch DB    (rehearse)
#   TARGET_DATABASE_URL    fresh, empty production DB (migrate, verify-live)
#   REPLICA_URLS           comma-separated replica base URLs (default: http://127.0.0.1:5000,http://127.0.0.1:6000)
#   SMOKE_*                see backend/scripts/smoke-test.js (verify-live)
set -euo pipefail

PHASE="${1:-}"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SQLITE_PATH="${SQLITE_PATH:-$ROOT/backend/fairlab.db}"
BACKUP_DIR="${BACKUP_DIR:-$HOME/fairlab-cutover}"
REPLICA_URLS="${REPLICA_URLS:-http://127.0.0.1:5000,http://127.0.0.1:6000}"
REPORTS="$BACKUP_DIR/reports"
mkdir -p "$BACKUP_DIR" "$REPORTS"
TS="$(date -u +%Y%m%dT%H%M%SZ)"
LOG="$REPORTS/cutover-$PHASE-$TS.log"
exec > >(tee -a "$LOG") 2>&1

say()  { printf '\n\033[1m== %s\033[0m\n' "$*"; }
die()  { printf '\n\033[31mABORT: %s\033[0m\n' "$*"; exit 1; }
mask() { sed -E 's#(://[^:]+:)[^@]+@#\1***@#'; }

health_field() { # url field
  curl -fsS -m 5 "$1/health" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{const j=JSON.parse(s);process.stdout.write(String(j['$2']))}catch{process.stdout.write('unreachable')}})" 2>/dev/null || echo unreachable
}
require_replicas() { # field expected
  local ok=1
  IFS=',' read -ra URLS <<< "$REPLICA_URLS"
  for u in "${URLS[@]}"; do
    local v; v="$(health_field "$u" "$1")"
    echo "  $u  $1=$v"
    [ "$v" = "$2" ] || ok=0
  done
  [ "$ok" = 1 ]
}
confirm() { # phrase
  echo; read -r -p "Type $1 to continue (anything else aborts): " answer
  [ "$answer" = "$1" ] || die "operator did not confirm"
}
fingerprint() { node "$ROOT/backend/db/validate-migration.js" --fingerprint "$1"; }
# Foreign-key orphans block the migration (PostgreSQL enforces FKs). Repair them on a COPY of
# the backup, with every removed row recorded in a report; the backup itself is never changed.
repair_copy() { # backup report -> prints the file to migrate from
  local out="${1%.db}.repaired.db"
  rm -f "$out"
  node "$ROOT/backend/db/repair-sqlite-orphans.js" --source "$1" --out "$out" --report "$2" >&2 || die "orphan repair failed — see $2"
  echo "$out"
}
removed_count() { node -e "console.log(require(process.argv[1]).removed_count)" "$1"; }

[ -f "$SQLITE_PATH" ] || die "SQLite database not found: $SQLITE_PATH"

case "$PHASE" in
rehearse)
  : "${REHEARSAL_DATABASE_URL:?set REHEARSAL_DATABASE_URL to a fresh, empty scratch database}"
  say "1/3 Restorable SQLite backup (live system keeps running)"
  BK="$(node "$ROOT/backend/scripts/sqlite-backup.js" --source "$SQLITE_PATH" --out-dir "$BACKUP_DIR/rehearsal" | tail -1)"
  echo "  backup: $BK"
  SRC="$(repair_copy "$BK" "$REPORTS/rehearsal-repair-$TS.json")"
  echo "  foreign-key orphans removed from the copy: $(removed_count "$REPORTS/rehearsal-repair-$TS.json") (report: $REPORTS/rehearsal-repair-$TS.json)"
  say "2/3 Full migration into the rehearsal database: $(echo "$REHEARSAL_DATABASE_URL" | mask)"
  node "$ROOT/backend/db/sqlite-to-postgres.js" --source "$SRC" --target "$REHEARSAL_DATABASE_URL" --report "$REPORTS/rehearsal-migration-$TS.json"
  say "3/3 Independent validation"
  node "$ROOT/backend/db/validate-migration.js" --source "$SRC" --target "$REHEARSAL_DATABASE_URL" --report "$REPORTS/rehearsal-validation-$TS.json" \
    || die "rehearsal validation failed — see $REPORTS/rehearsal-validation-$TS.json"
  say "REHEARSAL PASSED. Reports: $REPORTS. No production configuration was changed."
  ;;

migrate)
  : "${TARGET_DATABASE_URL:?set TARGET_DATABASE_URL to the fresh, empty production database}"
  say "Precondition: every replica is in maintenance mode and still on SQLite"
  require_replicas maintenance true || die "enable maintenance mode on every replica first (see the cutover doc, Phase B)"
  require_replicas database sqlite  || die "a replica is not on SQLite; refusing to migrate"
  say "1/4 Final consistent SQLite backup"
  BK="$(node "$ROOT/backend/scripts/sqlite-backup.js" --source "$SQLITE_PATH" --out-dir "$BACKUP_DIR/final" | tail -1)"
  echo "  backup: $BK"
  echo "$BK" > "$BACKUP_DIR/FINAL_BACKUP"
  say "2/4 Live SQLite must be identical to the backup (no writer slipped through)"
  [ "$(fingerprint "$SQLITE_PATH" | sha256sum)" = "$(fingerprint "$BK" | sha256sum)" ] || die "live database differs from the backup: writers are still active"
  echo "  identical"
  SRC="$(repair_copy "$BK" "$REPORTS/final-repair-$TS.json")"
  N="$(removed_count "$REPORTS/final-repair-$TS.json")"
  if [ "$N" != 0 ]; then
    echo "  $N foreign-key orphan row(s) will NOT be migrated (full rows in $REPORTS/final-repair-$TS.json)."
    confirm REPAIR
  fi
  echo "  target: $(echo "$TARGET_DATABASE_URL" | mask)"
  confirm MIGRATE
  say "3/4 Migration"
  node "$ROOT/backend/db/sqlite-to-postgres.js" --source "$SRC" --target "$TARGET_DATABASE_URL" --report "$REPORTS/final-migration-$TS.json"
  say "4/4 Independent validation"
  node "$ROOT/backend/db/validate-migration.js" --source "$SRC" --target "$TARGET_DATABASE_URL" --report "$REPORTS/final-validation-$TS.json" \
    || die "VALIDATION FAILED — do not switch. Replicas are still serving SQLite in maintenance mode; disable maintenance to resume (cutover doc, Rollback R1)."
  say "MIGRATION VALIDATED. Production configuration has NOT been changed."
  cat <<EOF

Next (operator, after approval — cutover doc Phase D):
  1. In $ROOT/.env set:
       DATABASE_URL=$(echo "$TARGET_DATABASE_URL" | mask)   (use the real password)
       FAIRLAB_MAINTENANCE=1
       FAIRLAB_MAINTENANCE_ALLOW_USERS=<smoke student id>,<smoke operator id>
  2. pm2 startOrReload ~/fairlab-ops/ecosystem.config.cjs --update-env
  3. backend/scripts/cutover.sh verify-live
EOF
  ;;

verify-live)
  : "${TARGET_DATABASE_URL:?set TARGET_DATABASE_URL}"
  [ -f "$BACKUP_DIR/FINAL_BACKUP" ] || die "no final backup recorded; run the migrate phase first"
  BK="$(cat "$BACKUP_DIR/FINAL_BACKUP")"
  say "1/3 Every replica is on PostgreSQL and still in maintenance"
  require_replicas database postgresql || die "a replica is not on PostgreSQL"
  require_replicas maintenance true    || die "keep maintenance on until the smoke test passes"
  say "2/3 SQLite received no writes after the final backup"
  [ "$(fingerprint "$SQLITE_PATH" | sha256sum)" = "$(fingerprint "$BK" | sha256sum)" ] || die "SQLite changed after the final backup — some process still writes to it"
  echo "  unchanged"
  say "3/3 Production smoke test"
  IFS=',' read -ra URLS <<< "$REPLICA_URLS"
  SMOKE_URL_A="${URLS[0]}" SMOKE_URL_B="${URLS[1]:-${URLS[0]}}" node "$ROOT/backend/scripts/smoke-test.js" || die "SMOKE TEST FAILED — NO-GO. Roll back with cutover doc R2 (only smoke-account writes exist on PostgreSQL)."
  cat <<EOF

GO criteria met. To open FairLab to users (operator, cutover doc Phase E):
  1. Remove FAIRLAB_MAINTENANCE and FAIRLAB_MAINTENANCE_ALLOW_USERS from $ROOT/.env
  2. pm2 startOrReload ~/fairlab-ops/ecosystem.config.cjs --update-env
From that moment PostgreSQL holds production writes: rollback becomes R3 (forward-fix / PostgreSQL restore), not a switch back to SQLite.
Keep $BK read-only for the agreed rollback period.
EOF
  ;;

*)
  sed -n '2,20p' "$0"; exit 2 ;;
esac
