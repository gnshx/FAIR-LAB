/**
 * SQLite -> PostgreSQL production data migration: automated acceptance tests.
 * Uses only disposable SQLite copies and disposable PostgreSQL databases.
 *
 *   PG_ADMIN_URL=postgresql://postgres:pw@127.0.0.1:55433/postgres \
 *   SQLITE_SOURCE=backend/fairlab.db  node tests/test-sqlite-to-postgres.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BACKEND = path.join(ROOT, 'backend');
const Database = require(path.join(BACKEND, 'node_modules/better-sqlite3'));
const { Client } = require(path.join(BACKEND, 'node_modules/pg'));
const MIGRATE = path.join(BACKEND, 'db/sqlite-to-postgres.js');
const VALIDATE = path.join(BACKEND, 'db/validate-migration.js');

const ADMIN = process.env.PG_ADMIN_URL;
const SOURCE = path.resolve(ROOT, process.env.SQLITE_SOURCE || 'backend/fairlab.db');
if (!/^postgres(ql)?:\/\//.test(ADMIN || '')) { console.error('PG_ADMIN_URL (maintenance db of a disposable PostgreSQL) required'); process.exit(2); }
const urlFor = db => ADMIN.replace(/\/[^/]+$/, `/${db}`);
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'fairlab-s2p-'));
const created = [];

const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: Boolean(cond) });
  console.log(`${cond ? '  ✅' : '  ❌'} ${name}${!cond && detail ? `  — ${detail}` : ''}`);
}
async function admin(sql) { const c = new Client({ connectionString: ADMIN }); await c.connect(); try { return (await c.query(sql)).rows; } finally { await c.end(); } }
async function q(db, sql, params = []) { const c = new Client({ connectionString: urlFor(db) }); await c.connect(); try { return (await c.query(sql, params)).rows; } finally { await c.end(); } }
async function freshDb(name) { await admin(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await admin(`CREATE DATABASE ${name}`); created.push(name); return urlFor(name); }
async function cloneDb(from, to) { await admin(`DROP DATABASE IF EXISTS ${to} WITH (FORCE)`); await admin(`CREATE DATABASE ${to} TEMPLATE ${from}`); created.push(to); return urlFor(to); }
function run(script, args, env = {}) {
  const r = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { ...process.env, ...env }, timeout: 300000 });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}
const fileHash = p => crypto.createHash('sha256').update(fs.existsSync(p) ? fs.readFileSync(p) : Buffer.alloc(0)).digest('hex');
async function snapshotCopy(name) {
  const dest = path.join(WORK, `${name}.db`);
  const src = new Database(SOURCE, { readonly: true, fileMustExist: true });
  try { await src.backup(dest); } finally { src.close(); }
  return dest;
}
async function appRowCount(db) {
  const tables = (await q(db, "SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' AND table_name NOT IN ('schema_migrations')")).map(r => r.table_name);
  let n = 0; for (const t of tables) n += (await q(db, `SELECT count(*)::int n FROM "${t}"`))[0].n; return n;
}
async function tableDigests(db) {
  const tables = (await q(db, "SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' AND table_name NOT IN ('schema_migrations','data_migrations') ORDER BY 1")).map(r => r.table_name);
  const out = {};
  for (const t of tables) out[t] = (await q(db, `SELECT md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) AS h FROM "${t}" x`))[0].h;
  return out;
}

async function main() {
  console.log(`\n=== SQLite -> PostgreSQL migration tests (source ${SOURCE}) ===\n`);
  const realistic = await snapshotCopy('realistic');
  const srcRows = (() => { const d = new Database(realistic, { readonly: true }); try { return d.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().reduce((a, { name }) => a + d.prepare(`SELECT count(*) n FROM "${name}"`).get().n, 0); } finally { d.close(); } })();

  // 1. Realistic migration + independent validation + source untouched ----------
  const h0 = [fileHash(realistic), fileHash(`${realistic}-wal`)].join();
  const t1 = await freshDb('s2p_real');
  const m1 = run(MIGRATE, ['--source', realistic, '--target', t1, '--report', path.join(WORK, 'm1.json')]);
  check(`1.1 Realistic database (${srcRows} rows) migrates and commits`, m1.code === 0 && /COMMITTED/.test(m1.out), m1.out.slice(-300));
  const v1 = run(VALIDATE, ['--source', realistic, '--target', t1, '--report', path.join(WORK, 'v1.json')]);
  check('1.2 Independent validator passes with exit code 0', v1.code === 0 && /validation: PASS/.test(v1.out), v1.out.slice(-400));
  check('1.3 Source SQLite files byte-identical after migrate + validate', [fileHash(realistic), fileHash(`${realistic}-wal`)].join() === h0);
  const r1 = JSON.parse(fs.readFileSync(path.join(WORK, 'm1.json'), 'utf8'));
  check('1.4 Report records source unchanged + dependency order', r1.source.unchanged === true && r1.importOrder.indexOf('users') < r1.importOrder.indexOf('bookings'));

  // 2. Empty source ---------------------------------------------------------------
  const emptySrc = path.join(WORK, 'empty.db');
  { const r = spawnSync(process.execPath, ['-e', `const D=require('better-sqlite3');const {initializeSchema}=require('./db/database');const d=new D(${JSON.stringify(emptySrc)});initializeSchema(d);d.close();`], { cwd: BACKEND, encoding: 'utf8' }); assert.strictEqual(r.status, 0, r.stderr); }
  const tE = await freshDb('s2p_empty');
  const mE = run(MIGRATE, ['--source', emptySrc, '--target', tE]);
  const vE = run(VALIDATE, ['--source', emptySrc, '--target', tE]);
  check('2.1 Empty source migrates and validates (0 rows)', mE.code === 0 && vE.code === 0 && /COMMITTED: 0 rows/.test(mE.out), mE.out.slice(-200));

  // 3. Partially populated source -------------------------------------------------
  const partial = await snapshotCopy('partial');
  { const d = new Database(partial); d.pragma('foreign_keys = ON');
    for (const t of ['entry_logs', 'access_passes', 'allocation_history', 'booking_preferences', 'waitlist_entries', 'notifications', 'outbox_events', 'audit_logs']) d.prepare(`DELETE FROM ${t}`).run();
    d.close(); }
  const tP = await freshDb('s2p_partial');
  const mP = run(MIGRATE, ['--source', partial, '--target', tP]);
  const vP = run(VALIDATE, ['--source', partial, '--target', tP]);
  check('3.1 Partially populated source migrates and validates', mP.code === 0 && vP.code === 0, (mP.out + vP.out).slice(-300));

  // 4. Duplicate / NULL primary keys (SQLite quirk) are refused before any write ---
  const dup = await snapshotCopy('dup');
  { const d = new Database(dup); const ins = d.prepare("INSERT INTO audit_logs (log_id, actor_id, actor_name, role, action, target_type, target_id, details) VALUES (NULL, 'usr-admin-sharma', 'x', 'admin', 'DUP', 't', 't', 'dup')"); ins.run(); ins.run(); d.close(); }
  const tD = await freshDb('s2p_dup');
  const mD = run(MIGRATE, ['--source', dup, '--target', tD]);
  check('4.1 Duplicate/NULL primary keys stop the migration', mD.code !== 0 && /primary_keys/.test(mD.out) && /audit_logs/.test(mD.out), mD.out.slice(-300));
  check('4.2 Target left with zero application rows', (await appRowCount('s2p_dup')) === 0);

  // 5. Orphaned foreign keys are refused --------------------------------------------
  const orphan = await snapshotCopy('orphan');
  { const d = new Database(orphan); d.pragma('foreign_keys = OFF');
    d.prepare("INSERT INTO notifications (notification_id, user_id, type, title, message) VALUES ('ntf-orphan', 'usr-does-not-exist', 'INFO', 't', 'm')").run(); d.close(); }
  const tO = await freshDb('s2p_orphan');
  const mO = run(MIGRATE, ['--source', orphan, '--target', tO]);
  check('5.1 Orphaned foreign key stops the migration and is named', mO.code !== 0 && /foreign_keys/.test(mO.out) && /notifications/.test(mO.out), mO.out.slice(-300));
  check('5.2 Target left with zero application rows', (await appRowCount('s2p_orphan')) === 0);

  // 6. Unconvertible values are refused with table/key/column ------------------------
  const badval = await snapshotCopy('badval');
  { const d = new Database(badval); const b = d.prepare('SELECT booking_id FROM bookings LIMIT 1').get();
    d.prepare("UPDATE bookings SET booked_at = 'yesterday afternoon' WHERE booking_id = ?").run(b.booking_id); d.close(); }
  const tB = await freshDb('s2p_badval');
  const mB = run(MIGRATE, ['--source', badval, '--target', tB]);
  check('6.1 Unparseable timestamp stops the migration naming table, key and column', mB.code !== 0 && /value_conversion/.test(mB.out) && /bookings\[booking_id=.*\]\.booked_at/.test(mB.out), mB.out.slice(-300));

  // 7. Interrupted migration: kill -9 mid-import, then recover by re-running ----------
  const tI = await freshDb('s2p_interrupt');
  const killed = await new Promise(resolve => {
    const p = spawn(process.execPath, [MIGRATE, '--source', realistic, '--target', tI]);
    let out = '';
    p.stdout.on('data', d => { out += d; if (/allocation_rounds/.test(out) && !p.killed) p.kill('SIGKILL'); });
    p.on('exit', (code, sig) => resolve({ code, sig, out }));
  });
  check('7.1 Migration process killed mid-import (SIGKILL)', killed.sig === 'SIGKILL', `${killed.code}/${killed.sig}`);
  await new Promise(r => setTimeout(r, 1500));
  check('7.2 Interrupted import left zero application rows (single transaction)', (await appRowCount('s2p_interrupt')) === 0);
  const mI = run(MIGRATE, ['--source', realistic, '--target', tI]);
  const vI = run(VALIDATE, ['--source', realistic, '--target', tI]);
  check('7.3 Re-running after the interruption succeeds and validates', mI.code === 0 && vI.code === 0, (mI.out + vI.out).slice(-300));

  // 8. Repeatability + refusal of non-empty targets ----------------------------------
  const t2 = await freshDb('s2p_real2');
  const m2 = run(MIGRATE, ['--source', realistic, '--target', t2]);
  const [dA, dB] = [await tableDigests('s2p_real'), await tableDigests('s2p_real2')];
  check('8.1 Two independent migrations of the same source are row-for-row identical', m2.code === 0 && JSON.stringify(dA) === JSON.stringify(dB));
  const before = await tableDigests('s2p_real');
  const again = run(MIGRATE, ['--source', realistic, '--target', t1]);
  check('8.2 Migrating into a non-empty target is refused and changes nothing', again.code !== 0 && /not empty/.test(again.out) && JSON.stringify(before) === JSON.stringify(await tableDigests('s2p_real')));

  // 9. Dry run ---------------------------------------------------------------------
  const tDry = await freshDb('s2p_dry');
  const mDry = run(MIGRATE, ['--source', realistic, '--target', tDry, '--dry-run']);
  check('9.1 Dry run imports + verifies everything, then leaves the target empty', mDry.code === 0 && /DRY_RUN_OK/.test(mDry.out) && (await appRowCount('s2p_dry')) === 0, mDry.out.slice(-200));

  // 10. Sequences --------------------------------------------------------------------
  const maxSeq = Number((await q('s2p_real', 'SELECT max(seq) m FROM outbox_events'))[0].m);
  await cloneDb('s2p_real', 's2p_seq');
  const ins = await q('s2p_seq', "INSERT INTO outbox_events (event_id, event_type, aggregate_id, payload, status) VALUES ('evt-after-migration', 't', 'a', '{}', 'PENDING') RETURNING seq");
  check('10.1 New outbox event after migration gets the next id (no collision, order preserved)', Number(ins[0].seq) === maxSeq + 1, `max=${maxSeq} new=${ins[0].seq}`);

  // 11. Validator detects deliberately introduced mismatches ----------------------------
  const tamper = async (name, sql, expectCheck) => {
    await cloneDb('s2p_real', name);
    for (const s of [].concat(sql)) await q(name, s);
    const v = run(VALIDATE, ['--source', realistic, '--target', urlFor(name), '--report', path.join(WORK, `${name}.json`)]);
    const rep = JSON.parse(fs.readFileSync(path.join(WORK, `${name}.json`), 'utf8'));
    const failed = rep.checks.filter(c => !c.ok).map(c => c.id);
    check(`11.x Validator FAILS (exit 1) on ${name.replace('s2p_t_', '')} -> ${expectCheck}`, v.code === 1 && failed.includes(expectCheck), `failed=${failed.join(',')}`);
  };
  await tamper('s2p_t_fairness_score', "UPDATE student_fairness SET current_score = current_score - 7 WHERE fairness_id = (SELECT fairness_id FROM student_fairness LIMIT 1)", 'content_fairness');
  await tamper('s2p_t_password_hash', "UPDATE users SET password_hash = 'tampered:00' WHERE user_id = (SELECT user_id FROM users ORDER BY user_id LIMIT 1)", 'content_users_credentials');
  await tamper('s2p_t_missing_audit_row', "DELETE FROM audit_logs WHERE log_id = (SELECT log_id FROM audit_logs LIMIT 1)", 'row_counts');
  await tamper('s2p_t_outbox_state', "UPDATE outbox_events SET status = 'PENDING' WHERE seq = (SELECT min(seq) FROM outbox_events)", 'outbox_order_state');
  await tamper('s2p_t_schedule', "UPDATE lab_timetable SET start_time = '07:00' WHERE entry_id = (SELECT entry_id FROM lab_timetable LIMIT 1)", 'content_schedules');
  await tamper('s2p_t_orphan_fk', ["SET session_replication_role = replica; INSERT INTO notifications (notification_id, user_id, type, title, message) VALUES ('ntf-orphan-t', 'usr-ghost', 'INFO', 't', 'm')"], 'foreign_keys');
  await tamper('s2p_t_sequence', "SELECT setval(pg_get_serial_sequence('outbox_events','seq'), 5)", 'sequences');
  await tamper('s2p_t_extra_row', "INSERT INTO notifications (notification_id, user_id, type, title, message) VALUES ('ntf-injected', 'usr-admin-sharma', 'INFO', 'injected', 'not in source')", 'primary_keys');

  // 12. The application boots on the migrated database; critical workflows pass ----------
  const tApp = await cloneDb('s2p_real', 's2p_app');
  const smokeEnv = { DATABASE_URL: tApp, FAIRLAB_DB_PATH: realistic, NODE_ENV: 'production', HOST: '127.0.0.1',
    JWT_SECRET: 's2p-test-jwt-secret-0123456789abcd', HMAC_SECRET: 's2p-test-hmac-secret-0123456789abc' };
  const mk = run(path.join(BACKEND, 'scripts/create-smoke-account.js'), [], { ...smokeEnv, SMOKE_STUDENT_PASSWORD: 'smoke-pass-0123456789' });
  check('12.1 Dedicated smoke account created on the migrated database', mk.code === 0, mk.out.slice(-200));
  const procs = [5191, 5192].map(port => spawn(process.execPath, ['server.js'], { cwd: BACKEND, stdio: 'ignore',
    env: { ...process.env, ...smokeEnv, PORT: String(port), INSTANCE_ID: `s2p-${port}`, FAIRLAB_MAINTENANCE: '1', FAIRLAB_MAINTENANCE_ALLOW_USERS: 'usr-smoke-student,usr-admin-sharma' } }));
  try {
    let up = false;
    for (let i = 0; i < 60 && !up; i++) { await new Promise(r => setTimeout(r, 250)); up = (await Promise.all([5191, 5192].map(p => fetch(`http://127.0.0.1:${p}/health`).then(r => r.ok).catch(() => false)))).every(Boolean); }
    check('12.2 Two production-mode replicas boot on the migrated database', up);
    const smoke = run(path.join(BACKEND, 'scripts/smoke-test.js'), [], {
      SMOKE_URL_A: 'http://127.0.0.1:5191', SMOKE_URL_B: 'http://127.0.0.1:5192',
      SMOKE_STUDENT_EMAIL: 'smoke.student@iitbhilai.ac.in', SMOKE_STUDENT_PASSWORD: 'smoke-pass-0123456789',
      SMOKE_OPERATOR_EMAIL: 'aksharma@iitbhilai.ac.in', SMOKE_OPERATOR_PASSWORD: 'demo' });
    fs.writeFileSync(path.join(WORK, 'smoke.txt'), smoke.out);
    check('12.3 Login (migrated hashes), booking, QR verify, gate in/out, fairness, cross-replica events pass', smoke.code === 0, smoke.out.split('\n').filter(l => /FAIL/.test(l)).join(' | '));
  } finally { procs.forEach(p => p.kill('SIGTERM')); await new Promise(r => setTimeout(r, 1000)); }

  console.log(`\nArtifacts: ${WORK}`);
}

main().catch(e => check(`Unhandled error: ${e.message}`, false, e.stack)).finally(async () => {
  for (const d of created) { try { await admin(`DROP DATABASE IF EXISTS ${d} WITH (FORCE)`); } catch { /* ignore */ } }
  const failed = results.filter(r => !r.ok).length;
  console.log(`\n=== ${results.length - failed}/${results.length} checks passed ===`);
  process.exit(failed ? 1 : 0);
});
