#!/usr/bin/env node
/**
 * FairLab post-cutover production smoke test (real login + JWT; no dev headers).
 *
 * Env:
 *   SMOKE_URL_A, SMOKE_URL_B          base URLs of the two replicas (e.g. http://127.0.0.1:5000, :6000)
 *   SMOKE_STUDENT_EMAIL / _PASSWORD   dedicated smoke-test student account
 *   SMOKE_OPERATOR_EMAIL / _PASSWORD  admin account holding ACCESS_OPERATOR
 *   SMOKE_DATE (YYYY-MM-DD, default today IST), SMOKE_START / SMOKE_END (default 17:00-18:00)
 *   SMOKE_EXPECT_DB (default postgresql)
 *
 * Creates ONE booking for the smoke account. If SMOKE_DATE is today it runs the
 * gate flow (verify -> check-in -> replay rejected -> check-out); otherwise it
 * verifies the pass is recognised (WRONG_DAY) and cancels the booking.
 * Exit 0 only if every step passes.
 */
const path = require('path');
const WebSocket = require(path.join(__dirname, '../node_modules/ws'));

const env = k => process.env[k];
const A = env('SMOKE_URL_A'), B = env('SMOKE_URL_B');
const todayIst = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
const DATE = env('SMOKE_DATE') || todayIst, START = env('SMOKE_START') || '17:00', END = env('SMOKE_END') || '18:00';
const EXPECT_DB = env('SMOKE_EXPECT_DB') || 'postgresql';

const results = [];
function step(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? '  PASS' : '  FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
  return Boolean(ok);
}
async function call(base, method, p, body, token) {
  const res = await fetch(base + p, {
    method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000)
  }).catch(e => ({ status: 0, json: async () => ({ error: e.message }) }));
  let json = null; try { json = await res.json(); } catch { /* empty */ }
  return { status: res.status, body: json || {} };
}

async function main() {
  for (const k of ['SMOKE_URL_A', 'SMOKE_URL_B', 'SMOKE_STUDENT_EMAIL', 'SMOKE_STUDENT_PASSWORD', 'SMOKE_OPERATOR_EMAIL', 'SMOKE_OPERATOR_PASSWORD']) {
    if (!env(k)) { console.error(`Missing ${k}`); process.exit(2); }
  }
  console.log(`FairLab smoke test  A=${A}  B=${B}  booking ${DATE} ${START}-${END}\n`);

  const hA = await call(A, 'GET', '/health'), hB = await call(B, 'GET', '/health');
  step('Both replicas healthy', hA.status === 200 && hB.status === 200, `${hA.status}/${hB.status}`);
  step(`Both replicas report database=${EXPECT_DB}`, hA.body.database === EXPECT_DB && hB.body.database === EXPECT_DB, `${hA.body.database}/${hB.body.database}`);
  step('Replicas are distinct instances', hA.body.instance && hA.body.instance !== hB.body.instance, `${hA.body.instance}/${hB.body.instance}`);

  const ls = await call(A, 'POST', '/api/auth/login', { email: env('SMOKE_STUDENT_EMAIL'), password: env('SMOKE_STUDENT_PASSWORD') });
  const lo = await call(B, 'POST', '/api/auth/login', { email: env('SMOKE_OPERATOR_EMAIL'), password: env('SMOKE_OPERATOR_PASSWORD') });
  if (!step('Student login (migrated password hash)', ls.status === 200 && ls.body.token, `${ls.status}`)) return;
  if (!step('Operator login (migrated password hash)', lo.status === 200 && lo.body.token, `${lo.status}`)) return;
  const st = ls.body.token, op = lo.body.token;

  const fBefore = await call(A, 'GET', '/api/fairness/me', null, st);
  step('Fairness profile readable', fBefore.status === 200 && typeof fBefore.body.currentScore === 'number', `score=${fBefore.body.currentScore}`);
  const me = await call(B, 'GET', '/api/auth/me', null, st);
  step('Session valid on the other replica', me.status === 200 && me.body.user && me.body.user.email === env('SMOKE_STUDENT_EMAIL').toLowerCase());

  // Cross-replica event: listen on B, write on A.
  const wsUrl = B.replace(/^http/, 'ws');
  const events = [];
  const ws = new WebSocket(wsUrl);
  await new Promise(res => { ws.on('open', res); ws.on('error', res); });
  ws.on('message', m => { try { events.push(JSON.parse(m.toString())); } catch { /* ignore */ } });

  const book = await call(A, 'POST', '/api/v1/booking-requests', { bookingDate: DATE, startTime: START, endTime: END, computePurpose: 'Post-cutover smoke test', allocationMode: 'AUTO' }, st);
  const booking = book.body.booking, pass = book.body.pass;
  if (!step('Booking created and confirmed with QR pass', book.status === 201 && book.body.status === 'CONFIRMED' && pass && booking, `${book.status} ${book.body.status || book.body.error || ''}`)) { ws.close(); return; }

  await new Promise(r => setTimeout(r, 2500));
  step('Booking event delivered to a client on the other replica', events.some(e => e.eventId), `${events.length} message(s)`);
  ws.close();

  const verify = await call(B, 'POST', '/api/access/verify', { token: pass.signedToken }, op);
  if (DATE === todayIst) {
    step('QR pass verifies on the other replica', verify.status === 200 && verify.body.authorized === true, verify.body.code);
    const ci = await call(A, 'POST', '/api/access/check-in', { passId: pass.passId }, op);
    step('Gate check-in', ci.status === 200, ci.body.error || ci.body.status);
    const replay = await call(B, 'POST', '/api/access/verify', { token: pass.signedToken }, op);
    step('Replay of used pass rejected', replay.body.authorized === false && replay.body.code === 'ALREADY_CHECKED_IN', replay.body.code);
    const co = await call(B, 'POST', '/api/access/check-out', { bookingId: booking.bookingId }, op);
    step('Gate check-out applies fairness deduction', co.status === 200 && co.body.scoreAfter <= co.body.scoreBefore, `${co.body.scoreBefore} -> ${co.body.scoreAfter}`);
  } else {
    step('QR pass recognised by verifier (future date => WRONG_DAY)', verify.status === 200 && verify.body.code === 'WRONG_DAY', verify.body.code);
    const cx = await call(B, 'POST', `/api/bookings/${booking.bookingId}/cancel`, { reason: 'post-cutover smoke test cleanup' }, st);
    step('Booking cancellation', cx.status === 200, cx.body.error || 'cancelled');
    const after = await call(A, 'POST', '/api/access/verify', { token: pass.signedToken }, op);
    step('Cancelled pass rejected at the gate', after.body.authorized === false && after.body.code === 'BOOKING_CANCELLED', after.body.code);
  }
}

main().catch(e => step(`Unhandled error: ${e.message}`, false)).finally(() => {
  const failed = results.filter(r => !r.ok).length;
  console.log(`\n${failed ? 'SMOKE TEST FAILED' : 'SMOKE TEST PASSED'}: ${results.length - failed}/${results.length} steps`);
  process.exit(failed ? 1 : 0);
});
