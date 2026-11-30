#!/usr/bin/env node
/**
 * FairLab SQLite -> PostgreSQL migration VALIDATOR (independent of the importer).
 *
 *   node backend/db/validate-migration.js --source fairlab.db --target <postgres url> \
 *        [--report report.json]                       # exit 1 on any critical failure
 *   node backend/db/validate-migration.js --fingerprint fairlab.db   # content fingerprint (JSON)
 *
 * Shares no conversion code with sqlite-to-postgres.js: values are normalised
 * here with a separate implementation and PostgreSQL types are read with this
 * module's own parsers, so a conversion bug in the importer cannot hide itself.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const BACKEND = path.resolve(__dirname, '..');
const Database = require(path.join(BACKEND, 'node_modules/better-sqlite3'));
const { Client, types: pgTypes } = require(path.join(BACKEND, 'node_modules/pg'));

const qi = id => `"${String(id).replace(/"/g, '""')}"`;
const SYSTEM_TABLES = new Set(['schema_migrations', 'data_migrations']);
const CATEGORIES = {
  users_credentials: ['users'],
  fairness: ['student_fairness', 'allocation_history', 'semesters', 'allocation_rounds'],
  bookings: ['bookings', 'booking_requests', 'booking_preferences', 'waitlist_entries'],
  schedules: ['lab_timetable', 'lab_date_overrides', 'ticket_releases', 'lab_slots', 'policy_config', 'labs', 'workstations'],
  access_audit: ['access_passes', 'entry_logs', 'session_grants', 'session_events', 'audit_logs', 'notifications'],
  outbox: ['outbox_events'],
  endpoints: ['workstation_agents', 'hardware_observations', 'hardware_baselines', 'endpoint_events', 'incidents']
};

// Own type handling: keep PostgreSQL values in exact textual form, normalise below.
const RAW = v => v;
const pgTypeOverrides = {
  getTypeParser(oid, format) {
    if ([1082, 1114, 1184, 1700, 20, 114, 3802, 16].includes(oid)) return RAW;
    return pgTypes.getTypeParser(oid, format);
  }
};

// ---------------------------------------------------------- normalisation
function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
  return JSON.stringify(v);
}
function tsMillis(v) {
  if (v === null || v === undefined) return null;
  let s = String(v).trim().replace(' ', 'T');
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) s += 'T00:00:00';
  if (!/(Z|[+-]\d{2}(:?\d{2})?)$/i.test(s)) s += 'Z';      // naive => UTC (SQLite convention)
  s = s.replace(/([+-]\d{2})$/, '$1:00');                    // PostgreSQL "+00" => "+00:00"
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : `UNPARSEABLE(${v})`;
}
function normalise(value, pgType) {
  if (value === null || value === undefined) return null;
  switch (pgType) {
    case 'timestamp with time zone':
    case 'timestamp without time zone': return tsMillis(value);
    case 'integer': case 'bigint': case 'smallint': case 'numeric': case 'real': case 'double precision': {
      const n = Number(value); return Number.isFinite(n) ? Math.round(n * 1e6) / 1e6 : `NAN(${value})`;
    }
    case 'json': case 'jsonb':
      try { return canonicalJson(typeof value === 'string' ? JSON.parse(value) : value); } catch { return `BADJSON(${value})`; }
    case 'boolean': return value === true || value === 1 || value === 't' || value === '1' ? 1 : 0;
    default: return Buffer.isBuffer(value) ? value.toString('hex') : String(value);
  }
}

// ------------------------------------------------------- fingerprint mode
function fingerprint(sqlitePath) {
  const db = new Database(sqlitePath, { readonly: true, fileMustExist: true });
  try {
    db.prepare('BEGIN').run();
    const out = {};
    for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()) {
      const h = crypto.createHash('sha256');
      let n = 0;
      for (const row of db.prepare(`SELECT * FROM ${qi(name)} ORDER BY rowid`).iterate()) { h.update(canonicalJson(row)); h.update('\n'); n++; }
      out[name] = { rows: n, sha256: h.digest('hex') };
    }
    db.prepare('COMMIT').run();
    return out;
  } finally { db.close(); }
}

// ---------------------------------------------------------------- validate
async function validate({ source, target }) {
  const checks = [];
  const add = (id, category, critical, ok, summary, details = []) => checks.push({ id, category, critical, ok: Boolean(ok), summary, details: details.slice(0, 50) });
  const tableReports = [];

  const src = new Database(source, { readonly: true, fileMustExist: true });
  const pg = new Client({ connectionString: target, types: pgTypeOverrides });
  await pg.connect();
  await pg.query("SET TIME ZONE 'UTC'");
  try {
    src.prepare('BEGIN').run();

    // Schema & provenance --------------------------------------------------
    const expected = fs.readdirSync(path.join(BACKEND, 'db/migrations/pg')).filter(f => /^\d{4}_.*\.sql$/.test(f)).map(f => f.replace(/\.sql$/, '')).sort();
    const applied = (await pg.query('SELECT version FROM schema_migrations ORDER BY version')).rows.map(r => r.version);
    add('schema_migrations', 'schema', true, expected.every(v => applied.includes(v)), `${applied.length}/${expected.length} migrations applied`, expected.filter(v => !applied.includes(v)));

    const srcHash = crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex');
    const marker = (await pg.query('SELECT migration_id, source_sha256, migrated_at FROM data_migrations ORDER BY migrated_at DESC')).rows;
    add('provenance', 'schema', true, marker.length === 1 && marker[0].source_sha256.trim() === srcHash,
      marker.length === 1 ? `target was imported from this exact source file (${marker[0].migration_id})` : `${marker.length} import markers found (expected 1)`,
      marker.length === 1 && marker[0].source_sha256.trim() !== srcHash ? [`marker sha256 ${marker[0].source_sha256} != source ${srcHash}`] : []);

    // Metadata ------------------------------------------------------------
    const srcTables = src.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r => r.name).filter(t => !SYSTEM_TABLES.has(t));
    const pgCols = (await pg.query("SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema = current_schema()")).rows;
    const pgTypeOf = {};
    for (const c of pgCols) (pgTypeOf[c.table_name] = pgTypeOf[c.table_name] || {})[c.column_name] = c.data_type;
    const missingTables = srcTables.filter(t => !pgTypeOf[t]);
    add('table_set', 'schema', true, missingTables.length === 0, `${srcTables.length - missingTables.length}/${srcTables.length} source tables present in target`, missingTables);

    // Per-table counts, keys and content ----------------------------------
    const countIssues = [], pkIssues = [], contentIssues = {};
    for (const t of srcTables) {
      if (!pgTypeOf[t]) continue;
      const info = src.prepare(`PRAGMA table_info(${qi(t)})`).all();
      const cols = info.map(c => c.name);
      const pk = info.filter(c => c.pk).sort((a, b) => a.pk - b.pk).map(c => c.name);
      const keyCols = pk.length ? pk : cols;
      const keyOf = r => keyCols.map(k => String(normalise(r[k], pgTypeOf[t][k]))).join('\u0001');

      const srows = src.prepare(`SELECT ${cols.map(qi).join(', ')} FROM ${qi(t)}`).all();
      const trows = (await pg.query(`SELECT ${cols.map(qi).join(', ')} FROM ${qi(t)}`)).rows;
      if (srows.length !== trows.length) countIssues.push(`${t}: source ${srows.length}, target ${trows.length}`);

      const smap = new Map(), tmap = new Map();
      for (const r of srows) smap.set(keyOf(r), r);
      for (const r of trows) { const k = keyOf(r); if (tmap.has(k)) pkIssues.push(`${t}: duplicate key ${k} in target`); tmap.set(k, r); }
      const missing = [...smap.keys()].filter(k => !tmap.has(k));
      const extra = [...tmap.keys()].filter(k => !smap.has(k));
      if (missing.length) pkIssues.push(`${t}: ${missing.length} source key(s) missing in target, e.g. ${missing.slice(0, 3).join(' | ')}`);
      if (extra.length) pkIssues.push(`${t}: ${extra.length} unexpected key(s) in target, e.g. ${extra.slice(0, 3).join(' | ')}`);

      const diffs = [];
      for (const [k, sr] of smap) {
        const tr = tmap.get(k);
        if (!tr) continue;
        for (const c of cols) {
          const a = normalise(sr[c], pgTypeOf[t][c]), b = normalise(tr[c], pgTypeOf[t][c]);
          if (a !== b) diffs.push(`${t}[${k.replace(/\u0001/g, ',')}].${c}: source=${JSON.stringify(a)} target=${JSON.stringify(b)}`);
        }
      }
      if (diffs.length) contentIssues[t] = diffs;
      tableReports.push({ table: t, sourceRows: srows.length, targetRows: trows.length, missingKeys: missing.length, extraKeys: extra.length, contentDiffs: diffs.length });
    }
    add('row_counts', 'integrity', true, countIssues.length === 0, countIssues.length ? `${countIssues.length} table(s) differ` : 'every table has identical row counts', countIssues);
    add('primary_keys', 'integrity', true, pkIssues.length === 0, pkIssues.length ? 'key coverage problems' : 'every source key present exactly once in target, none extra', pkIssues);

    for (const [category, tables] of Object.entries(CATEGORIES)) {
      const issues = tables.flatMap(t => contentIssues[t] || []);
      const covered = tables.filter(t => srcTables.includes(t));
      add(`content_${category}`, category, true, issues.length === 0,
        issues.length ? `${issues.length} value mismatch(es)` : `values identical in ${covered.join(', ') || '(no tables)'}`, issues);
    }
    const uncategorised = Object.keys(contentIssues).filter(t => !Object.values(CATEGORIES).flat().includes(t));
    add('content_other', 'other', true, uncategorised.length === 0, uncategorised.length ? 'mismatches in uncategorised tables' : 'no mismatches in remaining tables', uncategorised.flatMap(t => contentIssues[t]));

    // Foreign keys in the target --------------------------------------------
    const fks = (await pg.query(`
      SELECT con.conname, cl.relname AS child, pcl.relname AS parent,
             array_agg(a.attname::text ORDER BY k.ord) AS child_cols, array_agg(pa.attname::text ORDER BY k.ord) AS parent_cols
      FROM pg_constraint con
      JOIN pg_class cl ON cl.oid = con.conrelid JOIN pg_class pcl ON pcl.oid = con.confrelid
      JOIN LATERAL unnest(con.conkey, con.confkey) WITH ORDINALITY AS k(ck, pk, ord) ON true
      JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.ck
      JOIN pg_attribute pa ON pa.attrelid = con.confrelid AND pa.attnum = k.pk
      WHERE con.contype = 'f' AND con.connamespace = current_schema()::regnamespace
      GROUP BY con.conname, cl.relname, pcl.relname`)).rows;
    const orphanIssues = [];
    for (const fk of fks) {
      const cc = fk.child_cols, pc = fk.parent_cols;
      const n = (await pg.query(`SELECT count(*)::int AS n FROM ${qi(fk.child)} c WHERE ${cc.map(x => `c.${qi(x)} IS NOT NULL`).join(' AND ')}
        AND NOT EXISTS (SELECT 1 FROM ${qi(fk.parent)} p WHERE ${cc.map((x, i) => `p.${qi(pc[i])} = c.${qi(x)}`).join(' AND ')})`)).rows[0].n;
      if (n) orphanIssues.push(`${fk.child}(${cc}) -> ${fk.parent}: ${n} orphan row(s) [${fk.conname}]`);
    }
    add('foreign_keys', 'integrity', true, orphanIssues.length === 0, orphanIssues.length ? 'orphaned rows found' : `${fks.length} foreign keys verified, 0 orphans`, orphanIssues);

    // Booking invariants -----------------------------------------------------
    const overlap = key => `SELECT count(*)::int AS n FROM bookings a JOIN bookings b ON a.${key} = b.${key} AND a.booking_id < b.booking_id
      AND a.booking_window && b.booking_window WHERE a.status IN ('CONFIRMED','CHECKED_IN') AND b.status IN ('CONFIRMED','CHECKED_IN')`;
    const mo = (await pg.query(overlap('machine_id'))).rows[0].n, uo = (await pg.query(overlap('user_id'))).rows[0].n;
    const unwindowed = (await pg.query("SELECT count(*)::int AS n FROM bookings WHERE start_time ~ '^\\d{2}:\\d{2}$' AND end_time ~ '^\\d{2}:\\d{2}$' AND booking_window IS NULL")).rows[0].n;
    add('booking_overlaps', 'bookings', true, mo === 0 && uo === 0 && unwindowed === 0,
      `machine overlaps=${mo}, student overlaps=${uo}, timed bookings without enforcement window=${unwindowed}`);

    // Outbox order & state -------------------------------------------------
    if (srcTables.includes('outbox_events')) {
      const sOrder = src.prepare('SELECT event_id, status FROM outbox_events ORDER BY rowid').all();
      const tOrder = (await pg.query('SELECT event_id, status FROM outbox_events ORDER BY seq')).rows;
      const firstMismatch = sOrder.findIndex((r, i) => !tOrder[i] || tOrder[i].event_id !== r.event_id);
      const sPending = sOrder.filter(r => r.status === 'PENDING').length, tPending = tOrder.filter(r => r.status === 'PENDING').length;
      add('outbox_order_state', 'outbox', true, firstMismatch === -1 && sOrder.length === tOrder.length && sPending === tPending,
        `delivery order ${firstMismatch === -1 ? 'identical' : `diverges at position ${firstMismatch}`}; PENDING source=${sPending} target=${tPending}`);
    }

    // Sequences ----------------------------------------------------------------
    const seqIssues = [], seqInfo = [];
    const idCols = (await pg.query(`SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = current_schema() AND (is_identity = 'YES' OR column_default LIKE 'nextval(%')`)).rows;
    for (const c of idCols) {
      const seq = (await pg.query('SELECT pg_get_serial_sequence($1, $2) AS s', [c.table_name, c.column_name])).rows[0].s;
      if (!seq) continue;
      const st = (await pg.query(`SELECT last_value::bigint AS lv, is_called FROM ${seq}`)).rows[0];
      const next = Number(st.is_called ? Number(st.lv) + 1 : Number(st.lv));
      const max = (await pg.query(`SELECT COALESCE(max(${qi(c.column_name)}), 0)::bigint AS m FROM ${qi(c.table_name)}`)).rows[0].m;
      seqInfo.push(`${c.table_name}.${c.column_name}: max=${max} next=${next}`);
      if (next <= Number(max)) seqIssues.push(`${c.table_name}.${c.column_name}: next value ${next} would collide with existing max ${max}`);
    }
    add('sequences', 'integrity', true, seqIssues.length === 0, seqIssues.length ? 'sequence would generate colliding ids' : seqInfo.join('; ') || 'no sequences', seqIssues);

    src.prepare('COMMIT').run();
  } finally {
    src.close();
    await pg.end();
  }

  const failed = checks.filter(c => c.critical && !c.ok);
  return {
    tool: 'fairlab-migration-validator', version: 1, generatedAt: new Date().toISOString(),
    source: path.resolve(source), target: target.replace(/:[^:@/]+@/, ':***@'),
    status: failed.length ? 'FAIL' : 'PASS', criticalFailures: failed.length, checks, tables: tableReports
  };
}

function summarise(report) {
  const lines = [`FairLab migration validation: ${report.status}  (${report.criticalFailures} critical failure(s))`, `  source: ${report.source}`, `  target: ${report.target}`, ''];
  for (const c of report.checks) {
    lines.push(`  ${c.ok ? 'PASS' : (c.critical ? 'FAIL' : 'WARN')}  ${c.id.padEnd(26)} ${c.summary}`);
    if (!c.ok) for (const d of c.details.slice(0, 8)) lines.push(`          - ${d}`);
  }
  const rows = report.tables.reduce((a, t) => a + t.sourceRows, 0);
  lines.push('', `  ${report.tables.length} tables, ${rows} source rows compared value-by-value.`);
  return lines.join('\n');
}

module.exports = { validate, fingerprint, summarise, normalise };

if (require.main === module) {
  const argv = process.argv.slice(2);
  const get = f => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
  if (get('--fingerprint')) {
    console.log(JSON.stringify(fingerprint(get('--fingerprint')), null, 2));
    process.exit(0);
  }
  const source = get('--source'), target = get('--target') || process.env.TARGET_DATABASE_URL, reportPath = get('--report');
  if (!source || !target) {
    console.log('Usage: node backend/db/validate-migration.js --source <fairlab.db> --target <postgres url> [--report out.json]\n       node backend/db/validate-migration.js --fingerprint <fairlab.db>');
    process.exit(2);
  }
  validate({ source, target }).then(report => {
    if (reportPath) fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
    console.log(summarise(report));
    process.exit(report.status === 'PASS' ? 0 : 1);
  }).catch(err => { console.error(`Validation could not run: ${err.message}`); process.exit(1); });
}
