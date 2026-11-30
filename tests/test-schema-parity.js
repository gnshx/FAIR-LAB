/**
 * Schema parity guard: the PostgreSQL migrations must define every table and
 * column the application uses on SQLite, with no stricter NULL constraints.
 * Drift between the two hand-maintained schemas is what previously left
 * PostgreSQL without users.password_hash, the schedule tables, etc.
 *
 *   DATABASE_URL=postgresql://.../disposable_db node tests/test-schema-parity.js
 * (the database is dropped and recreated)
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const BACKEND = path.resolve(__dirname, '../backend');
const URL_ = process.env.DATABASE_URL;
if (!/^postgres(ql)?:\/\//.test(URL_ || '')) { console.error('DATABASE_URL (disposable PostgreSQL DB) required'); process.exit(2); }

// PostgreSQL-only objects that intentionally have no SQLite counterpart.
const PG_ONLY_TABLES = new Set(['schema_migrations', 'data_migrations', 'security_events', 'endpoint_outbox_events']);
const PG_ONLY_COLUMNS = new Set(['outbox_events.seq', 'bookings.booking_window', 'bookings.round_id', 'bookings.priority_snapshot']);

function runNode(code, env) {
  return execFileSync(process.execPath, ['-e', code], { cwd: BACKEND, env: { ...process.env, ...env }, encoding: 'utf8' });
}

const sqliteFile = path.join(os.tmpdir(), `fairlab-parity-${process.pid}.db`);
const sqlite = JSON.parse(runNode(`
  const { getDb } = require('./db/database'); const db = getDb(); const out = {};
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all())
    out[name] = Object.fromEntries(db.prepare('PRAGMA table_info(' + name + ')').all().map(c => [c.name, Boolean(c.notnull || c.pk)]));
  process.stdout.write(JSON.stringify(out));
`, { DATABASE_URL: '', DB_DIALECT: '', FAIRLAB_DB_PATH: sqliteFile }));
for (const f of [sqliteFile, `${sqliteFile}-wal`, `${sqliteFile}-shm`]) fs.rmSync(f, { force: true });

const pg = JSON.parse(runNode(`
  const { Client } = require('pg');
  (async () => {
    const u = new URL(process.env.DATABASE_URL); const name = u.pathname.slice(1);
    const admin = new Client({ connectionString: process.env.DATABASE_URL.replace(/\\/[^/]+$/, '/postgres') });
    await admin.connect(); await admin.query('DROP DATABASE IF EXISTS ' + name + ' WITH (FORCE)'); await admin.query('CREATE DATABASE ' + name); await admin.end();
    const { getDb } = require('./db/database'); getDb(); // applies all migrations
    const c = new Client({ connectionString: process.env.DATABASE_URL }); await c.connect();
    const rows = (await c.query("SELECT table_name t, column_name c, is_nullable n FROM information_schema.columns WHERE table_schema='public'")).rows;
    await c.end(); const out = {};
    for (const r of rows) (out[r.t] = out[r.t] || {})[r.c] = r.n === 'NO';
    process.stdout.write(JSON.stringify(out)); process.exit(0);
  })().catch(e => { console.error(e); process.exit(1); });
`, { FAIRLAB_DB_PATH: path.join(os.tmpdir(), `fairlab-parity-no-sqlite-${process.pid}.db`) }).split('\n').filter(l => l.startsWith('{')).pop());

const problems = [];
for (const [t, cols] of Object.entries(sqlite)) {
  if (!pg[t]) { problems.push(`table ${t} missing in PostgreSQL`); continue; }
  for (const [c, sqliteNotNull] of Object.entries(cols)) {
    if (!(c in pg[t])) problems.push(`column ${t}.${c} missing in PostgreSQL`);
    else if (pg[t][c] && !sqliteNotNull) problems.push(`column ${t}.${c} is NOT NULL in PostgreSQL but nullable in SQLite`);
  }
}
for (const [t, cols] of Object.entries(pg)) {
  if (PG_ONLY_TABLES.has(t)) continue;
  if (!sqlite[t]) { problems.push(`table ${t} exists only in PostgreSQL (add to SQLite or PG_ONLY_TABLES)`); continue; }
  for (const c of Object.keys(cols)) if (!(c in sqlite[t]) && !PG_ONLY_COLUMNS.has(`${t}.${c}`)) problems.push(`column ${t}.${c} exists only in PostgreSQL`);
}

if (problems.length) {
  console.error(`❌ Schema parity FAILED (${problems.length}):\n  - ${problems.join('\n  - ')}`);
  process.exit(1);
}
console.log(`✅ Schema parity: ${Object.keys(sqlite).length} tables match between SQLite and PostgreSQL migrations`);
