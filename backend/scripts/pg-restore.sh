#!/usr/bin/env bash
# FairLab PostgreSQL restore into a NEW database (never overwrites in place).
# Usage: DATABASE_URL=postgres://user:pw@host:5432/<new_db_name> [PG_DOCKER_CONTAINER=name] backend/scripts/pg-restore.sh backup.dump
# Then point the API's DATABASE_URL at <new_db_name>; migrations are verified at startup.
set -euo pipefail
: "${DATABASE_URL:?set DATABASE_URL to the NEW target database}"
DUMP="${1:?path to .dump file}"
DB="$(node -e 'console.log(new URL(process.env.DATABASE_URL).pathname.slice(1))')"
USER_="$(node -e 'console.log(decodeURIComponent(new URL(process.env.DATABASE_URL).username))')"
if [ -n "${PG_DOCKER_CONTAINER:-}" ]; then
  docker exec "$PG_DOCKER_CONTAINER" createdb -U "$USER_" "$DB"
  docker exec -i "$PG_DOCKER_CONTAINER" pg_restore -U "$USER_" -d "$DB" --no-owner < "$DUMP"
else
  createdb --maintenance-db="${DATABASE_URL%/*}/postgres" "$DB"
  pg_restore --dbname="$DATABASE_URL" --no-owner "$DUMP"
fi
echo "Restored $DUMP into $DB. Row counts:"
node -e "
const { Client } = require('$(cd "$(dirname "$0")/.." && pwd)/node_modules/pg');
(async () => { const c = new Client({ connectionString: process.env.DATABASE_URL }); await c.connect();
  for (const t of ['users','bookings','access_passes','outbox_events','schema_migrations'])
    console.log('  ' + t.padEnd(18) + (await c.query('SELECT count(*)::int n FROM ' + t)).rows[0].n);
  await c.end(); })().catch(e => { console.error(e.message); process.exit(1); });"
