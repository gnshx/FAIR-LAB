#!/usr/bin/env node
/**
 * FairLab SQLite -> PostgreSQL production data migration.
 *
 *   node backend/db/sqlite-to-postgres.js --source /path/fairlab.db \
 *        --target postgresql://user:pw@host:5432/fairlab_db  [--dry-run] [--report out.json]
 *
 *   (--target may be given as TARGET_DATABASE_URL instead.)
 *
 * Guarantees:
 *  - The SQLite source is opened READ-ONLY inside one read transaction (a
 *    consistent snapshot, WAL included). Its files are hashed before and after;
 *    any change aborts with a non-zero exit.
 *  - The target must be an EMPTY FairLab database (no application rows). The
 *    tool applies the ordered schema migrations, then imports every table in
 *    foreign-key dependency order inside ONE PostgreSQL transaction. An error
 *    or an interruption at any point leaves the target with zero imported rows,
 *    so recovery is simply: fix the cause and run again.
 *  - Nothing is skipped. Unknown tables/columns, orphaned foreign keys,
 *    overlapping active bookings, unparseable timestamps/JSON, over-length
 *    strings or non-integer values in integer columns stop the run with a
 *    precise report BEFORE any row is written.
 *  - Primary keys, timestamps (instant-preserving), JSON, NULLs and the outbox
 *    order are preserved; identity sequences are advanced past imported values.
 *  - --dry-run performs the complete import and verification, then rolls back.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const BACKEND = path.resolve(__dirname, '..');
const Database = require(path.join(BACKEND, 'node_modules/better-sqlite3'));
const { Client } = require(path.join(BACKEND, 'node_modules/pg'));

// Tables managed by tooling/migrations rather than application data.
const SYSTEM_TABLES = new Set(['schema_migrations', 'data_migrations']);
const BATCH_PARAM_LIMIT = 30000;

// ---------------------------------------------------------------- utilities
function parseArgs(argv) {
  const args = { dryRun: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') args.dryRun = true;
    else if (a === '--source') args.source = argv[++i];
    else if (a === '--target') args.target = argv[++i];
    else if (a === '--report') args.report = argv[++i];
    else if (a === '--help' || a === '-h') args.help = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  args.target = args.target || process.env.TARGET_DATABASE_URL;
  return args;
}

// A missing and an empty file are equivalent (opening a WAL database creates an
// empty -wal); the fingerprint covers the main file plus any WAL content.
function hashFile(p) {
  const buf = fs.existsSync(p) ? fs.readFileSync(p) : Buffer.alloc(0);
  return crypto.createHash('sha256').update(buf).digest('hex');
}
function sourceFingerprint(src) {
  return { db: hashFile(src), wal: hashFile(`${src}-wal`) };
}
const qi = id => `"${String(id).replace(/"/g, '""')}"`;

class MigrationError extends Error {
  constructor(message, details = []) { super(message); this.details = details; }
}

// ------------------------------------------------------ value conversion
const NAIVE_TS = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2})(\.\d{1,6})?)?$/;
const OFFSET_TS = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(Z|[+-]\d{2}:?\d{2})$/i;
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

function validCalendar(y, m, d) {
  const dt = new Date(Date.UTC(+y, +m - 1, +d));
  return dt.getUTCFullYear() === +y && dt.getUTCMonth() === +m - 1 && dt.getUTCDate() === +d;
}

/**
 * Convert one SQLite value for a PostgreSQL column. Throws a descriptive error
 * instead of coercing anything ambiguous.
 */
function convertValue(value, col) {
  if (value === null || value === undefined) return null;
  if (Buffer.isBuffer(value)) throw new Error('BLOB values are not supported');
  const t = col.data_type;

  if (t === 'integer' || t === 'bigint' || t === 'smallint') {
    if (typeof value === 'number' && Number.isInteger(value)) return value;
    if (typeof value === 'bigint') return value.toString();
    if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return value.trim();
    throw new Error(`expected an integer, got ${JSON.stringify(value)}`);
  }
  if (t === 'numeric' || t === 'real' || t === 'double precision') {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return value.trim();
    throw new Error(`expected a number, got ${JSON.stringify(value)}`);
  }
  if (t === 'timestamp with time zone' || t === 'timestamp without time zone') {
    if (typeof value !== 'string') throw new Error(`expected a timestamp string, got ${JSON.stringify(value)}`);
    const v = value.trim();
    let iso;
    if (OFFSET_TS.test(v)) {
      iso = v.replace(' ', 'T');
    } else if (NAIVE_TS.test(v)) {
      // SQLite CURRENT_TIMESTAMP / datetime('now') produce naive UTC values.
      const [, y, mo, d] = v.match(NAIVE_TS);
      if (!validCalendar(y, mo, d)) throw new Error(`invalid calendar date in timestamp ${JSON.stringify(value)}`);
      iso = `${v.replace(' ', 'T')}Z`;
    } else if (DATE_ONLY.test(v)) {
      iso = `${v}T00:00:00Z`;
    } else {
      throw new Error(`unrecognised timestamp format ${JSON.stringify(value)}`);
    }
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) throw new Error(`unparseable timestamp ${JSON.stringify(value)}`);
    return new Date(ms).toISOString();
  }
  if (t === 'date') {
    const m = typeof value === 'string' && value.trim().match(DATE_ONLY);
    if (!m || !validCalendar(m[1], m[2], m[3])) throw new Error(`expected YYYY-MM-DD, got ${JSON.stringify(value)}`);
    return value.trim();
  }
  if (t === 'jsonb' || t === 'json') {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    try { JSON.parse(text); } catch { throw new Error(`invalid JSON ${JSON.stringify(String(value).slice(0, 80))}`); }
    return text;
  }
  if (t === 'boolean') {
    if (value === 0 || value === 1) return value === 1;
    throw new Error(`expected 0/1 boolean, got ${JSON.stringify(value)}`);
  }
  if (t === 'character varying' || t === 'text' || t === 'character') {
    const s = typeof value === 'string' ? value : String(value);
    if (col.character_maximum_length && s.length > col.character_maximum_length) {
      throw new Error(`length ${s.length} exceeds varchar(${col.character_maximum_length})`);
    }
    return s;
  }
  throw new Error(`unsupported target type ${t}`);
}

// ------------------------------------------------------- metadata helpers
function readSourceSchema(src) {
  const tables = src.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r => r.name);
  const schema = {};
  for (const t of tables) {
    const info = src.prepare(`PRAGMA table_info(${qi(t)})`).all();
    schema[t] = {
      columns: info.map(c => c.name),
      pk: info.filter(c => c.pk).sort((a, b) => a.pk - b.pk).map(c => c.name)
    };
  }
  return schema;
}

async function readTargetSchema(pg) {
  const cols = (await pg.query(`
    SELECT table_name, column_name, data_type, character_maximum_length, is_identity, is_nullable, column_default
    FROM information_schema.columns WHERE table_schema = current_schema() ORDER BY table_name, ordinal_position`)).rows;
  const fks = (await pg.query(`
    SELECT tc.table_name AS child, ccu.table_name AS parent
    FROM information_schema.table_constraints tc
    JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
    WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = current_schema()`)).rows;
  const tables = {};
  for (const c of cols) {
    (tables[c.table_name] = tables[c.table_name] || { columns: {}, parents: new Set() }).columns[c.column_name] = c;
  }
  for (const f of fks) if (tables[f.child] && f.parent !== f.child) tables[f.child].parents.add(f.parent);
  return tables;
}

function dependencyOrder(tableNames, target) {
  const order = [];
  const state = new Map(); // 1 = visiting, 2 = done
  const visit = (t, trail) => {
    if (state.get(t) === 2) return;
    if (state.get(t) === 1) throw new MigrationError(`Foreign-key cycle detected: ${[...trail, t].join(' -> ')}`);
    state.set(t, 1);
    for (const p of (target[t] ? target[t].parents : [])) if (tableNames.includes(p)) visit(p, [...trail, t]);
    state.set(t, 2);
    order.push(t);
  };
  for (const t of [...tableNames].sort()) visit(t, []);
  return order;
}

// ---------------------------------------------------------------- main
async function migrate({ source, target, dryRun = false, log = console.log }) {
  const startedAt = new Date().toISOString();
  const report = {
    tool: 'fairlab-sqlite-to-postgres', version: 1, mode: dryRun ? 'DRY_RUN' : 'MIGRATE', startedAt,
    source: { path: path.resolve(source) }, target: { url: target.replace(/:[^:@/]+@/, ':***@') },
    preflight: [], tables: [], sequences: [], status: 'RUNNING'
  };
  if (!fs.existsSync(source)) throw new MigrationError(`Source SQLite database not found: ${source}`);

  report.source.before = sourceFingerprint(source);
  const src = new Database(source, { readonly: true, fileMustExist: true });
  const pg = new Client({ connectionString: target });
  let inTx = false;
  try {
    src.prepare('BEGIN').run(); // consistent read snapshot across all tables
    const integrity = src.prepare('PRAGMA integrity_check').get();
    if (!integrity || Object.values(integrity)[0] !== 'ok') {
      throw new MigrationError('Source SQLite integrity_check failed', [JSON.stringify(integrity)]);
    }

    // 1. Schema on target (ordered, checksummed migrations).
    {
      const { PgSyncDatabase } = require('./pgSync');
      const { runMigrations } = require('./migrate');
      const sync = new PgSyncDatabase({ connectionString: target });
      try { report.target.migrationsApplied = runMigrations(sync, { log: () => {} }); } finally { sync.close(); }
    }

    await pg.connect();
    await pg.query("SET TIME ZONE 'UTC'");
    const tgt = await readTargetSchema(pg);
    const srcSchema = readSourceSchema(src);
    const tables = Object.keys(srcSchema).filter(t => !SYSTEM_TABLES.has(t));

    // 2. Target must hold no application rows (prevents merges/duplicates).
    const nonEmpty = [];
    for (const t of Object.keys(tgt)) {
      if (SYSTEM_TABLES.has(t)) continue;
      const n = (await pg.query(`SELECT count(*)::int AS n FROM ${qi(t)}`)).rows[0].n;
      if (n > 0) nonEmpty.push(`${t} (${n} rows)`);
    }
    if (nonEmpty.length) throw new MigrationError('Target database is not empty; migrate into a freshly created database', nonEmpty);

    // 3. Structural mapping: nothing in the source may be dropped.
    const mappingErrors = [];
    for (const t of tables) {
      if (!tgt[t]) { mappingErrors.push(`table ${t} has no PostgreSQL counterpart`); continue; }
      for (const c of srcSchema[t].columns) if (!tgt[t].columns[c]) mappingErrors.push(`column ${t}.${c} has no PostgreSQL counterpart`);
    }
    report.preflight.push({ check: 'schema_mapping', ok: mappingErrors.length === 0, details: mappingErrors });
    if (mappingErrors.length) throw new MigrationError('Source schema cannot be mapped without data loss', mappingErrors);

    // 4. Preflight data checks on the source snapshot.
    const orphans = src.prepare('PRAGMA foreign_key_check').all();
    report.preflight.push({ check: 'foreign_keys', ok: orphans.length === 0, details: orphans.slice(0, 50).map(o => `${o.table} rowid=${o.rowid} -> ${o.parent}`) });

    const nullPk = [];
    for (const t of tables) {
      for (const k of srcSchema[t].pk) {
        const n = src.prepare(`SELECT count(*) AS n FROM ${qi(t)} WHERE ${qi(k)} IS NULL`).get().n;
        if (n) nullPk.push(`${t}.${k}: ${n} row(s) with NULL primary key`);
      }
      if (srcSchema[t].pk.length) {
        const cols = srcSchema[t].pk.map(qi).join(', ');
        const dup = src.prepare(`SELECT count(*) AS n FROM (SELECT ${cols} FROM ${qi(t)} GROUP BY ${cols} HAVING count(*) > 1)`).get().n;
        if (dup) nullPk.push(`${t}: ${dup} duplicated primary key value(s)`);
      }
    }
    report.preflight.push({ check: 'primary_keys', ok: nullPk.length === 0, details: nullPk });

    const overlapSql = key => `SELECT a.booking_id AS a, b.booking_id AS b FROM bookings a JOIN bookings b
      ON a.${key} = b.${key} AND a.booking_id < b.booking_id AND a.booking_date = b.booking_date
      AND a.start_time < b.end_time AND b.start_time < a.end_time
      WHERE a.status IN ('CONFIRMED','CHECKED_IN') AND b.status IN ('CONFIRMED','CHECKED_IN')
        AND a.start_time IS NOT NULL AND b.start_time IS NOT NULL LIMIT 50`;
    const overlaps = tables.includes('bookings')
      ? [...src.prepare(overlapSql('machine_id')).all().map(r => `machine overlap ${r.a} / ${r.b}`),
         ...src.prepare(overlapSql('user_id')).all().map(r => `student overlap ${r.a} / ${r.b}`)]
      : [];
    report.preflight.push({ check: 'booking_overlaps', ok: overlaps.length === 0, details: overlaps });

    // 5. Convert every row up front: no write happens unless the whole dataset is valid.
    const order = dependencyOrder(tables, tgt);
    report.importOrder = order;
    const plan = [];
    const conversionErrors = [];
    for (const t of order) {
      const srcCols = srcSchema[t].columns;
      const identityCols = Object.values(tgt[t].columns).filter(c => c.is_identity === 'YES' && !srcCols.includes(c.column_name));
      // An identity column absent from SQLite (outbox_events.seq) is filled from rowid, preserving order.
      const useRowid = identityCols.length === 1;
      const rowidSelect = useRowid ? ', rowid AS "__rowid"' : '';
      const orderBy = useRowid ? ' ORDER BY rowid' : (srcSchema[t].pk.length ? ` ORDER BY ${srcSchema[t].pk.map(qi).join(', ')}` : '');
      const rows = src.prepare(`SELECT ${srcCols.map(qi).join(', ')}${rowidSelect} FROM ${qi(t)}${orderBy}`).all();
      const insertCols = [...srcCols, ...(useRowid ? [identityCols[0].column_name] : [])];
      const converted = [];
      for (const row of rows) {
        const out = [];
        for (const c of srcCols) {
          try { out.push(convertValue(row[c], tgt[t].columns[c])); } catch (e) {
            const pkDesc = srcSchema[t].pk.map(k => `${k}=${row[k]}`).join(',') || `rowid?`;
            if (conversionErrors.length < 200) conversionErrors.push(`${t}[${pkDesc}].${c}: ${e.message}`);
            out.push(null);
          }
        }
        if (useRowid) out.push(row.__rowid);
        converted.push(out);
      }
      plan.push({ table: t, insertCols, rows: converted, sourceCount: rows.length, identity: useRowid ? identityCols[0].column_name : null });
    }
    report.preflight.push({ check: 'value_conversion', ok: conversionErrors.length === 0, details: conversionErrors });

    const failed = report.preflight.filter(p => !p.ok);
    if (failed.length) {
      throw new MigrationError(`Preflight failed: ${failed.map(f => f.check).join(', ')}`, failed.flatMap(f => f.details.map(d => `[${f.check}] ${d}`)));
    }
    log(`[Migrate] Preflight passed: ${plan.reduce((a, p) => a + p.sourceCount, 0)} rows across ${plan.length} tables.`);

    // 6. Import everything in ONE transaction.
    await pg.query('BEGIN');
    inTx = true;
    await pg.query('SELECT pg_advisory_xact_lock($1)', [0x46414952]); // same writer lock the app uses
    for (const p of plan) {
      const t0 = Date.now();
      if (p.rows.length) {
        const perRow = p.insertCols.length;
        const batch = Math.max(1, Math.floor(BATCH_PARAM_LIMIT / perRow));
        const overriding = p.identity ? ' OVERRIDING SYSTEM VALUE' : '';
        for (let i = 0; i < p.rows.length; i += batch) {
          const chunk = p.rows.slice(i, i + batch);
          const values = [];
          const tuples = chunk.map((r, ri) => `(${r.map((_, ci) => { values.push(r[ci]); return `$${ri * perRow + ci + 1}`; }).join(', ')})`);
          try {
            await pg.query(`INSERT INTO ${qi(p.table)} (${p.insertCols.map(qi).join(', ')})${overriding} VALUES ${tuples.join(', ')}`, values);
          } catch (e) {
            throw new MigrationError(`PostgreSQL rejected rows for ${p.table}: ${e.message}`, [e.detail || '', e.constraint ? `constraint ${e.constraint}` : ''].filter(Boolean));
          }
        }
      }
      const imported = (await pg.query(`SELECT count(*)::int AS n FROM ${qi(p.table)}`)).rows[0].n;
      if (imported !== p.sourceCount) throw new MigrationError(`Row count mismatch for ${p.table}: source ${p.sourceCount}, imported ${imported}`);
      report.tables.push({ table: p.table, sourceRows: p.sourceCount, importedRows: imported, ms: Date.now() - t0 });
      log(`[Migrate] ${p.table.padEnd(24)} ${String(imported).padStart(7)} rows`);
    }

    // 7. Advance every identity/serial sequence past imported values.
    for (const [t, meta] of Object.entries(tgt)) {
      for (const c of Object.values(meta.columns)) {
        if (c.is_identity !== 'YES' && !String(c.column_default || '').startsWith('nextval(')) continue;
        const seq = (await pg.query('SELECT pg_get_serial_sequence($1, $2) AS s', [t, c.column_name])).rows[0].s;
        if (!seq) continue;
        const max = (await pg.query(`SELECT max(${qi(c.column_name)})::bigint AS m FROM ${qi(t)}`)).rows[0].m;
        await pg.query('SELECT setval($1::regclass, $2, $3)', [seq, max === null ? 1 : max, max !== null]);
        report.sequences.push({ table: t, column: c.column_name, sequence: seq, maxImported: max === null ? null : Number(max), nextValue: max === null ? 1 : Number(max) + 1 });
      }
    }

    // 8. Provenance marker, committed atomically with the data (read by the API's cutover guard).
    report.migrationId = `dm-${crypto.randomUUID()}`;
    await pg.query(`INSERT INTO data_migrations (migration_id, source_path, source_sha256, source_wal_sha256, total_rows, table_counts, tool_version)
      VALUES ($1, $2, $3, $4, $5, $6, $7)`, [report.migrationId, report.source.path, report.source.before.db, report.source.before.wal,
      report.tables.reduce((a, t) => a + t.importedRows, 0), JSON.stringify(Object.fromEntries(report.tables.map(t => [t.table, t.importedRows]))), report.version]);

    if (dryRun) {
      await pg.query('ROLLBACK');
      inTx = false;
      report.status = 'DRY_RUN_OK';
      log('[Migrate] Dry run complete: every row imported and verified, then rolled back. Target unchanged.');
    } else {
      // Last gate before the import becomes visible: the source must be exactly
      // the snapshot we read. If any writer touched it, roll back.
      const preCommit = sourceFingerprint(source);
      if (JSON.stringify(preCommit) !== JSON.stringify(report.source.before)) {
        throw new MigrationError('Source database changed during migration (application writers were not stopped); rolled back');
      }
      await pg.query('COMMIT');
      inTx = false;
      report.status = 'COMMITTED';
      log('[Migrate] Committed.');
    }
  } catch (err) {
    if (inTx) { try { await pg.query('ROLLBACK'); } catch { /* connection may be gone */ } }
    report.status = 'FAILED';
    report.error = { message: err.message, details: err.details || [] };
    throw Object.assign(err, { report });
  } finally {
    try { src.prepare('COMMIT').run(); } catch { /* read tx */ }
    src.close();
    try { await pg.end(); } catch { /* ignore */ }
    report.source.after = sourceFingerprint(source);
    report.source.unchanged = JSON.stringify(report.source.before) === JSON.stringify(report.source.after);
    report.finishedAt = new Date().toISOString();
    if (!report.source.unchanged) {
      report.status = 'FAILED';
      report.error = { message: 'SOURCE DATABASE CHANGED DURING MIGRATION (writers were not stopped)', details: [] };
    }
  }
  if (!report.source.unchanged) throw Object.assign(new MigrationError(report.error.message), { report });
  return report;
}

module.exports = { migrate, convertValue, dependencyOrder };

if (require.main === module) {
  let args;
  try { args = parseArgs(process.argv); } catch (e) { console.error(e.message); process.exit(2); }
  if (args.help || !args.source || !args.target) {
    console.log('Usage: node backend/db/sqlite-to-postgres.js --source <fairlab.db> --target <postgres url> [--dry-run] [--report out.json]');
    process.exit(args.help ? 0 : 2);
  }
  migrate(args).then(report => {
    if (args.report) fs.writeFileSync(args.report, JSON.stringify(report, null, 2));
    console.log(`[Migrate] ${report.status}: ${report.tables.reduce((a, t) => a + t.importedRows, 0)} rows, source unchanged=${report.source.unchanged}`);
    process.exit(0);
  }).catch(err => {
    const report = err.report;
    if (args.report && report) fs.writeFileSync(args.report, JSON.stringify(report, null, 2));
    console.error(`[Migrate] FAILED: ${err.message}`);
    for (const d of (err.details || []).slice(0, 40)) console.error(`  - ${d}`);
    process.exit(1);
  });
}
