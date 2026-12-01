# FairLab — End-to-End & Adversarial Test Report (2026-12-01)

**Scope:** FairLab running on a copy of the real production data from the deployment VM, attacked from outside. Bugs found were fixed and retested, and the whole regression suite was re-run on both database engines.
**Branch:** `security-hardening` (not merged to `main`). **VM:** untouched (read-only backup only).

---

## 1. Method

1. **Copied the live student database off the VM safely.** I took an online `better-sqlite3` backup on the VM, checked it (`integrity_check: ok`; 179 users, 530 bookings) and copied it into a private local scratch directory (mode 600). The temporary file on the VM was deleted. The live database, PM2 and `.env` were not touched. The copy is not in git.
2. **Migrated the copy to a disposable PostgreSQL 16** with the production tooling (`sqlite-to-postgres.js` → `validate-migration.js`).
3. **Ran two production-mode replicas** (`NODE_ENV=production`, ports 7101/7102) against the migrated database.
4. **Attacked them** with:
   - the production smoke test;
   - a 74-check adversarial script covering auth forgery, RBAC/IDOR, input fuzzing, cross-replica races, QR attacks, load/slowloris, headers and brute force.
5. **Fixed each real defect**, added a regression test for it, then re-ran:
   - the full regression suite on SQLite and PostgreSQL;
   - the PostgreSQL runtime, migration and parity suites;
   - the endpoint/hardware suite.

Test accounts were created and password hashes were reset **only inside the disposable copy**.

## 2. Results

| Suite | Result |
|---|---|
| Migration of the real VM data | **Refused at first** (6 FK orphans, §3.1). After the audited repair: 4,721 rows committed, validator **17/17 PASS**. |
| `cutover.sh rehearse` on the VM data | **PASS** (source file hash unchanged). |
| Production smoke test, 2 replicas on PostgreSQL | **13/13**. Covers migrated password hashes, login, cross-replica session, booking, cross-replica WebSocket event, QR verification, check-in, replay rejection, check-out with fairness deduction. |
| Adversarial E2E (74 checks) | **74/74** after fixes (59/65 on the first run). |
| `npm test` on SQLite | **14/16 pass, 2 skipped.** The skipped ones are the PostgreSQL-only suites, which now run only when a disposable database is given. |
| `npm test` on PostgreSQL (`FAIRLAB_TEST_DATABASE_URL`) | **16/16** |
| PostgreSQL runtime acceptance | **35/35** |
| SQLite→PostgreSQL migration suite | **29/29** |
| Schema parity | **PASS** (30 tables) |
| Endpoint pilot + GPU analytics / USB / tamper integrity | **PASS** on SQLite and on PostgreSQL |

### Attacks that were already blocked

- **Authentication:** `alg=none` tokens, tampered payloads, wrong-secret tokens, expired tokens, tokens for non-existent users and `x-user-id` spoofing in production → 401.
- **Login:** SQL injection is rejected. Wrong-password and unknown-user responses are identical (no account enumeration).
- **Access control:** students are refused on 11 admin, gate and endpoint routes. The gate operator is refused admin routes.
- **Other students' data:** a student cannot read, cancel or delete another student's booking or QR pass.
- **Input validation:** past dates, reversed or zero-length intervals, more than 2 h, outside lab hours, invalid calendar dates, more than 120 days ahead, unknown machines and more than 3 preferences → 400. Malformed JSON → 400. A 5 MB body → 413. 5,000-level nested JSON → 400. Prototype-pollution payloads have no effect.
- **Races:** in a 36-way race for one machine split across both replicas, the machine was given out at most once and nothing returned 5xx. A student firing 12 parallel overlapping requests gets exactly one booking. An idempotent replay on the other replica creates no duplicate.
- **QR passes:** tampered or random tokens are rejected. Double check-in from the other replica is rejected. A parallel double check-out applies the fairness deduction exactly once.
- **Load:** 600 concurrent reads → all 200 in about 330 ms. With 200 slowloris connections open, `/health` still answers in 3 ms.
- **Login throttling:** 20 attempts per account per 15 minutes, then 429.
- **Headers:** `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy` and no `X-Powered-By`. Arbitrary CORS origins are not reflected.

## 3. Defects found and fixed

| # | Severity | Defect | Fix |
|---|---|---|---|
| 3.1 | **Critical (data)** | **The test suite could write to and delete from production.** `npm test` reused any server already on port 5000, which is the production replica on the VM. Ten suites opened `backend/fairlab.db` directly and ran `DELETE … WHERE booking_date = ?` with no user filter. The production copy proves it happened: test users (`usr-test-overlap-*`), test waitlist rows, and **6 orphaned rows** whose parent requests (belonging to a real student) had been deleted. | New `tests/_isolation.js` guard: every destructive test refuses to run unless it is given a throwaway database and a non-production port. `run-all-tests.js` builds a temporary database and port 5050, and refuses to reuse an already-running server. New `tests/_pg-isolation.js` covers PostgreSQL. |
| 3.2 | **Critical (data)** | Two PostgreSQL suites `TRUNCATE … CASCADE` `users`, `bookings` and other core tables in whatever `DATABASE_URL` names. They defaulted to `postgres@localhost:5432/fairlab_db`, the **same database name the VM's `.env` uses**. | They now run only against `FAIRLAB_TEST_DATABASE_URL`, and the runner gives them their own migrated scratch database. |
| 3.3 | **High (privacy)** | **Idempotency-key cross-user leak.** Replaying another student's idempotency key returned that student's request: user ID, machine, date and times. | Reusing a key that belongs to another user now returns **409** and reveals nothing. Regression: red-team Attack 9B. |
| 3.4 | **High (authorisation)** | **POLICY_ADMIN was never enforced.** Any admin, including the faculty account with only ALLOCATION_ADMIN, could change fairness weights, reset the semester or run no-show sweeps. This contradicts the documented permission model. | New `requirePermission('POLICY_ADMIN')` on `PUT /admin/policy`, `POST /admin/semester/reset` and `POST /admin/process-no-shows`. Regression: Attack 9C. |
| 3.5 | Medium | The migrator correctly refused the real data because of the 3.1 orphans, but the cutover had no audited way past that. | New `backend/db/repair-sqlite-orphans.js`. It works on a **copy** and records every removed row in full in a JSON report. `cutover.sh` runs it and requires typing `REPAIR` before migrating. |
| 3.6 | Medium | No Content-Security-Policy header. | A strict CSP: only the app's own scripts, Google Fonts, `frame-ancestors 'none'` and `object-src 'none'`. The headless-Chrome render suite (14 views) still passes. |
| 3.7 | Low | Booking times were parsed leniently: `10:00' OR 1=1` and `10:00:99` were accepted and read as 10:00. This was not an injection, since queries are parameterised and the stored values were clean. | Both booking schemas now require a strict `HH:MM`. |
| 3.8 | Low (tests) | Two tests were stale or racy on PostgreSQL. The GiST overlap test hand-wrote `booking_window`, which the 0003 trigger now derives. The concurrency test assumed no autonomous round would run mid-burst. Phase 10 "clean DB" shared the runner's database on PostgreSQL. | Each test now checks the real invariant (no lost request, no double-booked seat) and uses its own database. |

## 4. Found, not fixed (decisions or accepted limits)

1. **425 fabricated `L106-SEED-*` bookings in production.** The old startup seed wrote them on real student accounts every day. The new code no longer does this. Removing the existing rows is an operator decision; do it in SQLite before the final cutover backup.
2. **A JWT stays valid after logout, until it expires.** Logout clears the cookie, but tokens are stateless. Fixing this needs a token version or denylist; it belongs with the deferred session work.
3. **Rate limits are per replica (in memory),** so an attacker gets twice the budget with 2 replicas (40 login attempts per account per 15 minutes instead of 20). This is acceptable at 84 seats; a shared limiter could live in PostgreSQL if needed.
4. **The WebSocket accepts unauthenticated connections.** It only carries public seat-map events, but should be reviewed if private data is ever pushed.
5. **Bookings can start on any minute** (e.g. 10:07). Policy allows it; add a 15-minute grid if wanted.

## 5. Project status — done vs. left

**Done and verified**
- Booking engine: fairness scoring, allocation rounds, autonomous engine, timetable, holidays, ticket releases.
- QR passes and gate check-in/out.
- RBAC including the scoped permissions.
- Two-replica backend with cross-replica events (transactional outbox, crash recovery).
- Security hardening from the earlier strix/red-team work, plus the fixes above.
- Hardware integrity: GPU analytics for all 84 systems, USB/peripheral tracking, theft/tamper signals. The server side is tested; there is no live telemetry yet.
- PostgreSQL runtime, migrations and cutover guard.
- SQLite→PostgreSQL migration, validator, orphan repair, maintenance mode, backup, cutover script, smoke test.
- Rehearsed on the **real VM data**.

**Done since this report was written (2026-12-01)**
- **The VM runs on PostgreSQL.** The cutover was performed and verified with smoke 13/13; see `SQLITE_TO_POSTGRES_PRODUCTION_CUTOVER.md` §11.
- **UI/UX pass shipped.** It adds a lab-specific design system and a responsive shell (phone, tablet, desktop). The seat map no longer relies on colour alone, and copy, accessibility and login are fixed. Production now shows the sign-in page instead of a placeholder dashboard.

**Left**
1. Rotate the admin passwords (every account still uses `demo`) and schedule the PostgreSQL backup cron.
2. Endpoint agent rollout to the 84 PCs.
3. Merge `security-hardening` → `main` after review. The VM currently tracks the branch.
4. Deferred by decision: password change / per-session enforcement, and AI-assisted operations.

## 6. Reproduce

```bash
npm test                                           # SQLite, isolated temp DB, port 5050
FAIRLAB_TEST_DATABASE_URL=postgresql://…/disposable npm test   # all 16 suites on PostgreSQL
node backend/db/repair-sqlite-orphans.js --source backup.db --out repaired.db --report repair.json
SQLITE_PATH=… REHEARSAL_DATABASE_URL=… backend/scripts/cutover.sh rehearse
```
