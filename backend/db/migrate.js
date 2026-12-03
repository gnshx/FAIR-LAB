/**
 * FairLab PostgreSQL migration runner.
 *
 * - Applies db/migrations/pg/NNNN_*.sql in lexical (deterministic) order.
 * - Records each applied version + SHA-256 checksum in schema_migrations.
 * - Each migration runs in its own transaction holding the global writer lock,
 *   so two replicas booting at once cannot race to apply the same migration.
 * - Refuses to start if an already-applied migration file was edited
 *   (checksum drift) or if any migration fails: no silent partial schema.
 *
 * CLI: DATABASE_URL=postgres://... node backend/db/migrate.js
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MIGRATIONS_DIR = path.join(__dirname, 'migrations', 'pg');

function listMigrations() {
  return fs.readdirSync(MIGRATIONS_DIR)
    .filter(f => /^\d{4}_[\w-]+\.sql$/.test(f))
    .sort()
    .map(file => {
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
      return { version: file.replace(/\.sql$/, ''), file, sql, checksum: crypto.createHash('sha256').update(sql).digest('hex') };
    });
}

function runMigrations(db, { log = console.log } = {}) {
  // Even IF NOT EXISTS can race on PostgreSQL's underlying type creation when
  // two fresh replicas boot together. Hold the same cross-replica writer lock.
  db.transaction(() => db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version VARCHAR(128) PRIMARY KEY,
    checksum CHAR(64) NOT NULL,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`))();

  const applied = [];
  for (const m of listMigrations()) {
    const apply = db.transaction(() => {
      // Re-check under the writer lock: another replica may have just applied it.
      const row = db.prepare('SELECT checksum FROM schema_migrations WHERE version = ?').get(m.version);
      if (row) {
        if (row.checksum.trim() !== m.checksum) {
          throw new Error(`Migration ${m.file} was modified after being applied (checksum mismatch). ` +
            'Create a new migration instead of editing an applied one.');
        }
        return false;
      }
      db.exec(m.sql);
      db.prepare('INSERT INTO schema_migrations (version, checksum) VALUES (?, ?)').run(m.version, m.checksum);
      return true;
    });
    try {
      if (apply()) { applied.push(m.version); log(`[Migrate] Applied ${m.file}`); }
    } catch (err) {
      const wrapped = new Error(`[Migrate] FAILED on ${m.file}: ${err.pgMessage || err.message}`);
      wrapped.cause = err;
      throw wrapped;
    }
  }
  return applied;
}

module.exports = { runMigrations, listMigrations, MIGRATIONS_DIR };

if (require.main === module) {
  const { getDb } = require('./database');
  try {
    getDb(); // getDb() runs migrations on first PostgreSQL connection
    console.log('[Migrate] Database schema is up to date.');
    process.exit(0);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
