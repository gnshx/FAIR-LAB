/**
 * FairLab PostgreSQL RUNTIME acceptance test.
 *
 * Boots the real FairLab server (two replicas) on a CLEAN PostgreSQL database
 * and exercises the live workflows end-to-end. Unlike test-app-on-postgres.js
 * (direct-SQL invariants), every step here goes through the running app.
 *
 * Requires:
 *   DATABASE_URL         postgres URL of a database this test may DROP/CREATE
 *   PG_DOCKER_CONTAINER  docker container running that PostgreSQL (for the
 *                        DB-restart and backup/restore sections)
 *
 *   DATABASE_URL=postgresql://postgres:pw@127.0.0.1:55433/fairlab_clean \
 *   PG_DOCKER_CONTAINER=fairlab-pg-clean node tests/test-postgres-runtime.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BACKEND = path.join(ROOT, 'backend');
const { Client } = require(path.join(BACKEND, 'node_modules/pg'));
const WebSocket = require(path.join(BACKEND, 'node_modules/ws'));

const BASE_URL = process.env.DATABASE_URL;
const CONTAINER = process.env.PG_DOCKER_CONTAINER;
if (!/^postgres(ql)?:\/\//.test(BASE_URL || '')) {
  console.error('DATABASE_URL must point at a disposable PostgreSQL database.');
  process.exit(2);
}
const DB_NAME = new URL(BASE_URL).pathname.slice(1);
const ADMIN_URL = BASE_URL.replace(/\/[^/]+$/, '/postgres');
const RESTORE_DB = `${DB_NAME}_restore`;
const RESTORE_URL = BASE_URL.replace(/\/[^/]+$/, `/${RESTORE_DB}`);
const PORT_A = 5121, PORT_B = 5122, PORT_C = 5123;
const SENTINEL_SQLITE = path.join(os.tmpdir(), `fairlab-must-not-exist-${process.pid}.db`);

const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: Boolean(cond), detail });
  console.log(`${cond ? '  ✅' : '  ❌'} ${name}${!cond && detail ? `  — ${detail}` : ''}`);
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

function req(port, method, p, body, headers = {}) {
  return new Promise(resolve => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request({ host: '127.0.0.1', port, path: p, method, timeout: 20000,
      headers: { 'content-type': 'application/json', ...(data ? { 'content-length': Buffer.byteLength(data) } : {}), ...headers } },
    res => { let t = ''; res.on('data', c => { t += c; }); res.on('end', () => { let j = null; try { j = JSON.parse(t); } catch { /* raw */ } resolve({ status: res.statusCode, body: j, raw: t }); }); });
    r.on('error', e => resolve({ status: 0, error: e.message }));
    r.on('timeout', () => { r.destroy(); resolve({ status: 0, error: 'timeout' }); });
    if (data) r.write(data); r.end();
  });
}

async function sql(url, text, params = []) {
  const c = new Client({ connectionString: url });
  await c.connect();
  try { return (await c.query(text, params)).rows; } finally { await c.end(); }
}

function startReplica(port, dbUrl, extraEnv = {}) {
  const logFile = path.join(os.tmpdir(), `fairlab-pgrt-${port}-${process.pid}.log`);
  const out = fs.openSync(logFile, 'w');
  const proc = spawn(process.execPath, ['server.js'], {
    cwd: BACKEND, stdio: ['ignore', out, out],
    env: { ...process.env, DATABASE_URL: dbUrl, PORT: String(port), HOST: '127.0.0.1', NODE_ENV: 'development',
      INSTANCE_ID: `replica-${port}`, FAIRLAB_DB_PATH: SENTINEL_SQLITE,
      JWT_SECRET: 'pg-runtime-test-jwt-secret-32-chars-xx', HMAC_SECRET: 'pg-runtime-test-hmac-secret-32-chars-x', ...extraEnv }
  });
  proc.logFile = logFile;
  return proc;
}
async function waitHealthy(port, ms = 30000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const r = await req(port, 'GET', '/health'); if (r.status === 200) return true; await sleep(250); }
  return false;
}
function stop(proc, signal = 'SIGTERM') {
  return new Promise(resolve => { if (!proc || proc.exitCode !== null) return resolve(); proc.once('exit', () => resolve()); proc.kill(signal); setTimeout(resolve, 5000); });
}
function exitCodeOf(proc, ms = 20000) {
  return new Promise(resolve => { if (proc.exitCode !== null) return resolve(proc.exitCode); const t = setTimeout(() => resolve(null), ms); proc.once('exit', code => { clearTimeout(t); resolve(code); }); });
}
function docker(...args) { return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); }

function futureWeekday(daysAhead) {
  const d = new Date(Date.now() + daysAhead * 86400000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(d);
}

async function main() {
  const procs = [];
  try {
    console.log(`\n=== FairLab PostgreSQL runtime acceptance (db=${DB_NAME}) ===\n`);
    // ---------------------------------------------------------------- 1. clean DB
    await sql(ADMIN_URL, `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await sql(ADMIN_URL, `CREATE DATABASE ${DB_NAME}`);
    const empty = await sql(BASE_URL, "SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema='public'");
    check('1.1 Starts from a genuinely empty PostgreSQL database', empty[0].n === 0, `tables=${empty[0].n}`);

    // ------------------------------------------------ 2. boot replica A (migrate+seed)
    const A = startReplica(PORT_A, BASE_URL); procs.push(A);
    check('2.1 Replica A boots on PostgreSQL (migrations + seed) and serves /health', await waitHealthy(PORT_A));
    const migs = await sql(BASE_URL, 'SELECT version FROM schema_migrations ORDER BY version');
    check('2.2 All migrations applied in deterministic order', migs.map(m => m.version).join(',') === '0001_base,0002_hardware_integrity,0003_runtime_parity,0004_data_migrations', migs.map(m => m.version).join(','));
    const ws84 = await sql(BASE_URL, 'SELECT count(*)::int AS n FROM workstations');
    check('2.3 Seed populated 84 workstations in PostgreSQL', ws84[0].n === 84, `n=${ws84[0].n}`);

    // ------------------------------- 3. replica B on the SAME DB (repeatable seed)
    const countsBefore = await sql(BASE_URL, `SELECT (SELECT count(*) FROM users)::int u, (SELECT count(*) FROM workstations)::int w,
      (SELECT count(*) FROM lab_slots)::int s, (SELECT count(*) FROM policy_config)::int p, (SELECT count(*) FROM schema_migrations)::int m`);
    const B = startReplica(PORT_B, BASE_URL); procs.push(B);
    check('3.1 Replica B boots against the same PostgreSQL database', await waitHealthy(PORT_B));
    const countsAfter = await sql(BASE_URL, `SELECT (SELECT count(*) FROM users)::int u, (SELECT count(*) FROM workstations)::int w,
      (SELECT count(*) FROM lab_slots)::int s, (SELECT count(*) FROM policy_config)::int p, (SELECT count(*) FROM schema_migrations)::int m`);
    check('3.2 Re-running migrations + seed is a no-op (repeatable)', JSON.stringify(countsBefore) === JSON.stringify(countsAfter), `${JSON.stringify(countsBefore)} -> ${JSON.stringify(countsAfter)}`);
    const conns = await sql(BASE_URL, "SELECT count(DISTINCT client_port)::int n FROM pg_stat_activity WHERE datname = $1 AND backend_type = 'client backend' AND pid <> pg_backend_pid()", [DB_NAME]);
    check('3.3 Both replicas hold live connections to the same database', conns[0].n >= 2, `connections=${conns[0].n}`);
    const hA = (await req(PORT_A, 'GET', '/health')).body, hB = (await req(PORT_B, 'GET', '/health')).body;
    check('3.4 Replicas are distinct processes', hA.instance !== hB.instance, `${hA.instance} vs ${hB.instance}`);

    // -------------------------------------------------- fixtures for booking tests
    const sem = (await sql(BASE_URL, "SELECT semester_id FROM semesters WHERE status='active' LIMIT 1"))[0].semester_id;
    const testDate = futureWeekday(10);
    await sql(BASE_URL, `INSERT INTO lab_date_overrides (override_id, lab_id, override_date, override_type, is_open, open_time, close_time, ignore_timetable, reason)
      VALUES ($1, 'lab-l106', $2, 'EXTRA_DAY', 1, '09:00', '18:00', 1, 'pg runtime test') ON CONFLICT (override_date) DO NOTHING`, [`ovr-pgrt-${testDate}`, testDate]);
    const N = 40;
    for (let i = 1; i <= N; i++) {
      const uid = `usr-pgrt-${i}`;
      await sql(BASE_URL, `INSERT INTO users (user_id, name, roll_no, email, role, department) VALUES ($1, $2, $3, $4, 'student', 'CSE') ON CONFLICT DO NOTHING`,
        [uid, `PG Runtime ${i}`, `PGRT${String(i).padStart(4, '0')}`, `pgrt${i}@iitbhilai.ac.in`]);
      await sql(BASE_URL, `INSERT INTO student_fairness (fairness_id, user_id, semester_id, initial_score, current_score) VALUES ($1, $2, $3, 100, 100) ON CONFLICT DO NOTHING`,
        [`fair-pgrt-${i}`, uid, sem]);
    }

    // --------------------------- 4. outbox poller (keyset) running during the burst
    const startSeq = Number((await sql(BASE_URL, 'SELECT COALESCE(MAX(seq),0) AS s FROM outbox_events'))[0].s);
    const polled = new Set();
    let pollCursor = startSeq, polling = true;
    const poller = (async () => {
      const c = new Client({ connectionString: BASE_URL }); await c.connect();
      while (polling) {
        const rows = (await c.query('SELECT seq, event_id FROM outbox_events WHERE seq > $1 ORDER BY seq LIMIT 500', [pollCursor])).rows;
        for (const r of rows) { polled.add(r.event_id); pollCursor = Number(r.seq); }
        await sleep(3);
      }
      await c.end();
    })();

    // --------------------- 5. cross-replica WebSocket delivery (client on B)
    const wsMsgs = [];
    const ws = new WebSocket(`ws://127.0.0.1:${PORT_B}`);
    await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
    ws.on('message', m => { try { wsMsgs.push(JSON.parse(m.toString())); } catch { /* ignore */ } });

    // ------------------- 6. concurrent bookings across BOTH replicas, same seat
    const burst = await Promise.all(Array.from({ length: N }, (_, k) => {
      const i = k + 1;
      return req(i % 2 ? PORT_A : PORT_B, 'POST', '/api/v1/booking-requests', {
        bookingDate: testDate, startTime: '10:00', endTime: '11:00', preferredWorkstations: ['L106-PC-10'],
        computePurpose: `PG runtime race ${i}`, allocationMode: 'AUTO'
      }, { 'x-user-id': `usr-pgrt-${i}` });
    }));
    const statuses = burst.reduce((a, r) => { a[r.status] = (a[r.status] || 0) + 1; return a; }, {});
    check('6.1 40 concurrent AUTO bookings across two replicas: zero 5xx', !Object.keys(statuses).some(s => Number(s) >= 500 || Number(s) === 0), JSON.stringify(statuses));
    // Contested requests are queued by design and allocated by the autonomous
    // fairness engine (both replicas run it). Wait for that allocation to finish.
    let queued = -1;
    for (let i = 0; i < 60; i++) {
      queued = (await sql(BASE_URL, "SELECT count(*)::int n FROM booking_requests WHERE booking_date=$1 AND user_id LIKE 'usr-pgrt-%' AND status='QUEUED'", [testDate]))[0].n;
      if (queued === 0) break;
      await sleep(500);
    }
    const allocatedN = (await sql(BASE_URL, "SELECT count(*)::int n FROM bookings WHERE booking_date=$1 AND user_id LIKE 'usr-pgrt-%' AND status IN ('CONFIRMED','CHECKED_IN')", [testDate]))[0].n;
    check('6.1b Fairness engine (running on both replicas) allocated every contested request', queued === 0 && allocatedN === N, `queued=${queued} allocated=${allocatedN}`);
    const machineOverlap = await sql(BASE_URL, `SELECT a.booking_id FROM bookings a JOIN bookings b ON a.machine_id=b.machine_id AND a.booking_id<b.booking_id
      AND a.booking_date=b.booking_date AND a.start_time < b.end_time AND b.start_time < a.end_time
      WHERE a.booking_date=$1 AND a.status IN ('CONFIRMED','CHECKED_IN') AND b.status IN ('CONFIRMED','CHECKED_IN')`, [testDate]);
    check('6.2 Zero overlapping allocations on any workstation', machineOverlap.length === 0, `overlaps=${machineOverlap.length}`);
    const seat10 = await sql(BASE_URL, "SELECT count(*)::int n FROM bookings WHERE machine_id='L106-PC-10' AND booking_date=$1 AND status IN ('CONFIRMED','CHECKED_IN')", [testDate]);
    check('6.3 Contended seat L106-PC-10 allocated exactly once', seat10[0].n === 1, `n=${seat10[0].n}`);
    const perUser = await sql(BASE_URL, `SELECT user_id FROM bookings WHERE booking_date=$1 AND user_id LIKE 'usr-pgrt-%' AND status IN ('CONFIRMED','CHECKED_IN') GROUP BY user_id HAVING count(*)>1`, [testDate]);
    check('6.4 No student double-booked', perUser.length === 0);

    // ---------------------------------- 7. database-level exclusion really fires
    const any = (await sql(BASE_URL, "SELECT * FROM bookings WHERE booking_date=$1 AND status='CONFIRMED' LIMIT 1", [testDate]))[0];
    let exclusion = null;
    try {
      await sql(BASE_URL, `INSERT INTO bookings (booking_id, user_id, machine_id, booking_date, start_time, end_time, semester_id, status)
        VALUES ('pgrt-overlap-probe', 'usr-pgrt-40', $1, $2, '10:30', '11:30', $3, 'CONFIRMED')`, [any.machine_id, testDate, sem]);
    } catch (e) { exclusion = e; }
    check('7.1 Overlapping custom interval rejected by PostgreSQL EXCLUDE (23P01)', exclusion && exclusion.code === '23P01', exclusion ? exclusion.code : 'insert succeeded!');

    // ---------------------------------------------------------- 8. idempotency
    const idem = { bookingDate: testDate, startTime: '14:00', endTime: '15:00', computePurpose: 'idempotency probe', allocationMode: 'AUTO', idempotencyKey: `idem-pgrt-${Date.now()}` };
    const [i1, i2] = await Promise.all([
      req(PORT_A, 'POST', '/api/v1/booking-requests', idem, { 'x-user-id': 'usr-pgrt-1' }),
      req(PORT_B, 'POST', '/api/v1/booking-requests', idem, { 'x-user-id': 'usr-pgrt-1' })
    ]);
    const idemRows = await sql(BASE_URL, 'SELECT count(*)::int n FROM booking_requests WHERE idempotency_key=$1', [idem.idempotencyKey]);
    check('8.1 Duplicate request with same idempotency key (both replicas, concurrently) creates one request', idemRows[0].n === 1, `rows=${idemRows[0].n} statuses=${i1.status},${i2.status}`);
    check('8.2 Duplicate idempotent submission does not 5xx', i1.status < 500 && i2.status < 500 && i1.status > 0 && i2.status > 0, `${i1.status},${i2.status}`);

    // --------------------------------------------------- 9. booking + QR + gate
    // An uncontested window is confirmed immediately and returns the QR pass.
    const immediate = await req(PORT_A, 'POST', '/api/v1/booking-requests', { bookingDate: testDate, startTime: '12:00', endTime: '13:00',
      computePurpose: 'PG runtime QR flow', allocationMode: 'AUTO' }, { 'x-user-id': 'usr-pgrt-2' });
    const mine = immediate.status === 201 && immediate.body && immediate.body.pass && immediate.body.booking ? immediate : null;
    check('9.1 Uncontested booking is confirmed immediately with a signed QR pass', Boolean(mine), `${immediate.status} ${JSON.stringify(immediate.body).slice(0, 160)}`);
    if (mine) {
      const op = { 'x-user-id': 'usr-watchman-ram' };
      const verify = await req(PORT_B, 'POST', '/api/access/verify', { token: mine.body.pass.signedToken }, op);
      check('9.2 Pass issued on replica A verifies on replica B', verify.status === 200 && verify.body.authorized === true, JSON.stringify(verify.body).slice(0, 160));
      const ci = await req(PORT_A, 'POST', '/api/access/check-in', { passId: mine.body.pass.passId }, op);
      check('9.3 Gate check-in succeeds', ci.status === 200, JSON.stringify(ci.body).slice(0, 160));
      const replay = await req(PORT_B, 'POST', '/api/access/verify', { token: mine.body.pass.signedToken }, op);
      check('9.4 Replay of a used pass is rejected across replicas', replay.body && replay.body.authorized === false && replay.body.code === 'ALREADY_CHECKED_IN', replay.body && replay.body.code);
      const co = await req(PORT_B, 'POST', '/api/access/check-out', { bookingId: mine.body.booking.bookingId }, op);
      check('9.5 Gate check-out succeeds and deducts fairness points', co.status === 200 && co.body.scoreAfter < co.body.scoreBefore, JSON.stringify(co.body).slice(0, 160));
      const toCancel = (await sql(BASE_URL, "SELECT booking_id, user_id FROM bookings WHERE booking_date=$1 AND user_id='usr-pgrt-3' AND status='CONFIRMED' LIMIT 1", [testDate]))[0];
      const cx = toCancel ? await req(PORT_B, 'POST', `/api/bookings/${toCancel.booking_id}/cancel`, { reason: 'pg runtime cancel' }, { 'x-user-id': toCancel.user_id }) : { status: 0 };
      check('9.6 Booking cancellation works through the API', cx.status === 200, JSON.stringify(cx.body || {}).slice(0, 160));
    }

    // ---------------- 10. outbox: no event skipped, delivered to the other replica
    await sleep(6500); // > one 5s outbox publisher sweep
    polling = false; await poller;
    const allNew = await sql(BASE_URL, 'SELECT event_id FROM outbox_events WHERE seq > $1', [startSeq]);
    const missed = allNew.filter(r => !polled.has(r.event_id));
    check('10.1 Keyset poller running concurrently with the burst saw every committed outbox event', allNew.length > 0 && missed.length === 0, `events=${allNew.length} missed=${missed.length}`);
    const outboxToB = wsMsgs.filter(m => m.eventId && String(m.eventId).startsWith('evt-'));
    check('10.2 Outbox events committed via replica A reached a client on replica B', outboxToB.length > 0, `ws messages=${wsMsgs.length}`);
    // Tailer-only delivery: an event inserted already PUBLISHED is never touched by
    // the publisher, so only the cross-replica keyset tailer can deliver it.
    const tailerProbe = `evt-pgrt-tailer-${Date.now()}`;
    {
      const c2 = new Client({ connectionString: BASE_URL }); await c2.connect();
      await c2.query('BEGIN'); await c2.query('SELECT pg_advisory_xact_lock($1)', [0x46414952]);
      await c2.query("INSERT INTO outbox_events (event_id, event_type, aggregate_id, payload, status) VALUES ($1, 'tailer.probe', 'probe', '{}', 'PUBLISHED')", [tailerProbe]);
      await c2.query('COMMIT'); await c2.end();
    }
    await sleep(2500);
    check('10.4 Cross-replica tailer alone delivers an event to a client on replica B', wsMsgs.some(m => m.eventId === tailerProbe), `ws messages=${wsMsgs.length}`);
    const stuck = await sql(BASE_URL, "SELECT count(*)::int n FROM outbox_events WHERE status='PENDING'");
    check('10.3 No outbox events left PENDING after publishing sweeps', stuck[0].n === 0, `pending=${stuck[0].n}`);
    ws.close();

    // --------------------------------- 11. replica crash with an unpublished event
    await stop(A, 'SIGKILL');
    const crashId = `evt-pgrt-crash-${Date.now()}`;
    const c = new Client({ connectionString: BASE_URL }); await c.connect();
    await c.query('BEGIN'); await c.query('SELECT pg_advisory_xact_lock($1)', [0x46414952]);
    await c.query("INSERT INTO outbox_events (event_id, event_type, aggregate_id, payload, status) VALUES ($1, 'booking.confirmed', 'crash', $2, 'PENDING')", [crashId, JSON.stringify({ crash: true })]);
    await c.query('COMMIT'); await c.end();
    const A2 = startReplica(PORT_A, BASE_URL); procs.push(A2);
    check('11.1 Replica A restarts after SIGKILL', await waitHealthy(PORT_A));
    await sleep(6500);
    const crashRow = (await sql(BASE_URL, 'SELECT status FROM outbox_events WHERE event_id=$1', [crashId]))[0];
    check('11.2 Event committed before the crash is recovered and published after restart', crashRow && crashRow.status === 'PUBLISHED', crashRow && crashRow.status);

    // -------------------------------------------- 12. PostgreSQL restart / reconnect
    if (CONTAINER) {
      docker('restart', CONTAINER);
      let ready = false;
      for (let i = 0; i < 60 && !ready; i++) { try { docker('exec', CONTAINER, 'pg_isready', '-U', 'postgres'); ready = true; } catch { await sleep(500); } }
      let recovered = false;
      for (let i = 0; i < 40 && !recovered; i++) {
        const [ra, rb] = await Promise.all([req(PORT_A, 'GET', '/api/labs/summary'), req(PORT_B, 'GET', '/api/labs/summary')]);
        recovered = ra.status === 200 && rb.status === 200 && ra.body.totalNodes === 84;
        if (!recovered) await sleep(500);
      }
      check('12.1 Both replicas survive a PostgreSQL restart and reconnect automatically', recovered && A2.exitCode === null && B.exitCode === null);
      const post = await req(PORT_B, 'POST', '/api/v1/booking-requests', { bookingDate: testDate, startTime: '16:00', endTime: '17:00', computePurpose: 'after db restart', allocationMode: 'AUTO' }, { 'x-user-id': 'usr-pgrt-39' });
      check('12.2 Writes succeed again after reconnect', post.status === 201, `${post.status} ${JSON.stringify(post.body).slice(0, 120)}`);
    } else {
      check('12.x PostgreSQL restart test SKIPPED (set PG_DOCKER_CONTAINER)', false, 'skipped');
    }

    // ------------------------------------------- 13. SQLite not in the write path
    check('13.1 No SQLite database file was created or written while on PostgreSQL', !fs.existsSync(SENTINEL_SQLITE));

    // ----------------------------------------------------- 14. backup / restore
    if (CONTAINER) {
      const dumpPath = '/tmp/fairlab-pgrt.dump';
      docker('exec', CONTAINER, 'pg_dump', '-U', 'postgres', '-Fc', '-f', dumpPath, DB_NAME);
      await sql(ADMIN_URL, `DROP DATABASE IF EXISTS ${RESTORE_DB} WITH (FORCE)`);
      await sql(ADMIN_URL, `CREATE DATABASE ${RESTORE_DB}`);
      docker('exec', CONTAINER, 'pg_restore', '-U', 'postgres', '-d', RESTORE_DB, '--no-owner', dumpPath);
      const q = `SELECT (SELECT count(*) FROM users)::int u, (SELECT count(*) FROM bookings)::int b, (SELECT count(*) FROM access_passes)::int p,
        (SELECT count(*) FROM outbox_events)::int o, (SELECT COALESCE(max(seq),0)::bigint s FROM outbox_events) seq, (SELECT count(*) FROM schema_migrations)::int m`;
      const src = (await sql(BASE_URL, q))[0], dst = (await sql(RESTORE_URL, q))[0];
      check('14.1 pg_dump -> pg_restore reproduces every table count and the outbox cursor', JSON.stringify(src) === JSON.stringify(dst), `${JSON.stringify(src)} vs ${JSON.stringify(dst)}`);
      const C = startReplica(PORT_C, RESTORE_URL); procs.push(C);
      check('14.2 A replica boots on the restored database', await waitHealthy(PORT_C));
      const restoredBookings = await req(PORT_C, 'GET', '/api/bookings/my-bookings', null, { 'x-user-id': 'usr-pgrt-2' });
      check('14.3 Restored data is served by the application', restoredBookings.status === 200 && Array.isArray(restoredBookings.body.bookings));
      await stop(C);
      // Checksum drift on an applied migration must stop startup (no silent schema).
      await sql(RESTORE_URL, "UPDATE schema_migrations SET checksum = repeat('0', 64) WHERE version = '0001_base'");
      const D = startReplica(PORT_C, RESTORE_URL); procs.push(D);
      const code = await exitCodeOf(D);
      const log = fs.readFileSync(D.logFile, 'utf8');
      check('14.4 Startup refuses to run when an applied migration was altered', code !== 0 && code !== null && /checksum mismatch/i.test(log), `exit=${code}`);
      await sql(ADMIN_URL, `DROP DATABASE IF EXISTS ${RESTORE_DB} WITH (FORCE)`);
    } else {
      check('14.x Backup/restore test SKIPPED (set PG_DOCKER_CONTAINER)', false, 'skipped');
    }
  } catch (err) {
    check(`Unhandled error: ${err.message}`, false, err.stack);
  } finally {
    for (const p of procs) await stop(p);
  }

  const failed = results.filter(r => !r.ok);
  console.log(`\n=== ${results.length - failed.length}/${results.length} checks passed ===`);
  process.exit(failed.length ? 1 : 0);
}

main();
