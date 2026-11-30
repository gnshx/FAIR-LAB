# FairLab — PostgreSQL Runtime Migration: Completion Report

> **Correction (2026-12-01, found during cutover work):** check 10.2 below passed, but not for the reason stated. The cross-replica **tailer** was broken on PostgreSQL. Its cursor query aliased `AS maxId`; PostgreSQL folds that to `maxid`, so the cursor was `NaN` and every tick failed silently. Events reached the other replica only because that replica's outbox **publisher** claimed the PENDING rows itself. The failure surfaced in maintenance mode, where the publisher is paused.
> - **Fixed:** snake_case alias, plus a rate-limited warning instead of a silent `catch`.
> - **Guarded:** a new tailer-only check (10.4) inserts an already-PUBLISHED event that only the tailer can deliver.
> - **Re-run:** runtime acceptance is now **35/35**. See `docs/SQLITE_TO_POSTGRES_PRODUCTION_CUTOVER.md`.

**Branch:** `security-hardening` (not merged to `main`)
**Date:** 2026-12-01
**Verdict:** The real FairLab server — API routes, booking/fairness services, the autonomous allocation worker, the outbox publisher/tailer and the seed — runs on PostgreSQL 16, with two replicas sharing one database. The full existing regression suite passes on both PostgreSQL and SQLite. **One item is still open: the deployed VM has not been cut over, and live data still lives in SQLite** (§8).

---

## 1. What was actually wrong (root causes)

The previous claim that "PostgreSQL works" was based only on direct-SQL invariant tests. Booting `server.js` against PostgreSQL crashed. These were the blockers:

| # | Blocker | Root cause | Fix |
|---|---|---|---|
| B1 | **Every DB call returned a Promise instead of a row** | App code (352 call sites, 17 transactions) is written against synchronous better-sqlite3: `db.prepare(sql).get(a, b)` returns a row, and `db.transaction(fn)` returns a callable. The PostgreSQL adapter was async, took arrays, and its `transaction()` returned a Promise (`tx is not a function`, `matchTx is not a function`). | New synchronous PostgreSQL driver `backend/db/pgSync` that implements the same API (§2). |
| B2 | **`.immediate` transaction variants** | Five core booking transactions use `db.transaction(fn).immediate` (BEGIN IMMEDIATE). | Driver exposes `.deferred/.immediate/.exclusive`. Every PostgreSQL transaction takes the writer lock at BEGIN, which gives IMMEDIATE semantics. |
| B3 | **Outbox tailer used `MAX(rowid)`** | `rowid` is SQLite-only. | `outbox_events.seq BIGINT GENERATED ALWAYS AS IDENTITY` plus keyset polling `seq > cursor`. Delivery semantics reviewed in §3. |
| B4 | **Schema drift: PostgreSQL was missing what the app uses** | Two hand-maintained schemas. PostgreSQL lacked `users.password_hash`/`permissions` (so login was impossible), the `lab_timetable`, `lab_date_overrides` and `ticket_releases` tables, 6 `policy_config` columns, and `waitlist_entries.start_time/end_time`. `waitlist_entries.slot_id` was NOT NULL (custom intervals have no slot). | Migration `0003_runtime_parity.sql`, plus `tests/test-schema-parity.js` so drift fails CI. |
| B5 | **Overlap exclusion constraints never fired** | Both `EXCLUDE USING gist (... booking_window WITH &&)` constraints skip NULL windows, and the app never populated `booking_window`. Only slot-based unique indexes protected PostgreSQL, so custom intervals had **no** DB-level overlap protection. | `BEFORE INSERT/UPDATE` trigger derives `booking_window = [date+start, date+end)`, with a backfill. Verified: an overlapping insert is rejected with `23P01` (check 7.1). |
| B6 | **BOOLEAN vs `= 1`** | Shared SQL compares `is_read = 1` etc. PostgreSQL rejects `boolean = integer`. | The 3 boolean columns are converted to INT 0/1 (SQLite's representation). |
| B7 | **Type shapes** | pg returns `DATE` as a JS `Date` (breaks `booking_date === today`), `COUNT`/`numeric` as strings, and `JSONB` already parsed (breaks `JSON.parse`). | Worker type parsers: DATE → `'YYYY-MM-DD'`, int8/numeric → number, timestamptz → ISO string, json/jsonb → raw text, bool → 1/0. |
| B8 | **Transaction poisoning** | In SQLite a failed statement leaves the transaction usable; in PostgreSQL it aborts it. Code that catches a constraint error and continues (e.g. the seed) would break. | Each statement inside a transaction runs inside its own SAVEPOINT (statement-level atomicity, as in SQLite). |
| B9 | **No migration system; old DBs never gained new columns** | The schema was a one-shot `docker-entrypoint-initdb.d` script, and `CREATE TABLE IF NOT EXISTS` never adds columns to existing tables. Verified on a copy of the old dev DB: `bookings` had no `start_time`. | Checksummed, ordered migration runner applied at startup (§4). Old DB copy converges to a schema **identical** to a clean one. |
| B10 | **SQLite-only SQL in sources** | `datetime('now')` ×19, `datetime(p.expires_at)`, `INSERT OR IGNORE/REPLACE` in the seed. | Rewritten to portable SQL valid on both engines: `CURRENT_TIMESTAMP`, a bound ISO "now" parameter, and `INSERT … ON CONFLICT`. |
| B11 | **Error text the app/tests rely on** | Tests match `OVERLAP_CONFLICT` (the SQLite trigger message); seed tested for `SQLITE_CONSTRAINT`. | The driver maps PostgreSQL constraint names to the same messages and sets a portable `err.isConstraintViolation`. |

---

## 2. Driver design (and why not "convert everything to async")

Your brief suggested making callbacks async. I did not do that, deliberately, and you should review this decision:

- better-sqlite3 runs each transaction with **no interleaving**. The allocation, booking and gate logic is written as read → decide → write inside one transaction and relies on that.
- Converting 352 call sites to `await` over a connection pool would let concurrent requests interleave inside those sequences. That would quietly change booking semantics, which you asked me not to do.

**What I built** (`backend/db/pgSync/`):

- A **worker thread owns exactly one pg connection.** The main thread posts one operation and blocks on `Atomics.wait` until the worker replies. Every statement of a transaction therefore runs on the same connection by construction.
- **Every write transaction takes `pg_advisory_xact_lock(0x46414952)` at BEGIN.** Autocommit writes are wrapped in their own locked transaction. This reproduces exactly the single-writer guarantee SQLite's file lock gave across replicas, now enforced by PostgreSQL.
- **Connection generation pinning:** if the connection drops mid-transaction, later statements fail instead of silently running on a fresh, non-transactional connection. The next operation outside a transaction reconnects automatically (check 12.1).
- `statement_timeout` is 30 s and `lock_timeout` is 15 s (similar to SQLite's `busy_timeout`). If the bridge itself wedges, the worker is replaced.
- Async callbacks passed to `transaction()` are rejected, as in better-sqlite3.

## 3. Outbox delivery semantics (reviewed, not just rewritten)

- **The gap problem:** with sequence-backed IDs, a transaction holding `seq=10` can commit after one holding `seq=11`. A `seq > cursor` reader that has already advanced to 11 then permanently skips 10.
- **Why it cannot happen here:** all writers hold the global advisory lock from BEGIN to COMMIT, and the sequence value is taken *after* acquiring it. Sequence allocation order therefore equals commit order. Rolled-back transactions leave harmless gaps.
- **Verified empirically (check 10.1):** an independent keyset poller ran *during* 40 concurrent bookings across two replicas and saw every committed event, with 0 missed.
- **Unchanged semantics:**
  - the publisher's atomic PENDING→PUBLISHED claim,
  - per-replica tailers rebroadcasting every new row,
  - client-side deduplication by `eventId`,
  - recovery of PENDING events at startup (check 11.2: an event committed just before SIGKILL is published after restart).

## 4. Migration sequence

`backend/db/migrations/pg/`, applied in lexical order by `backend/db/migrate.js`, each in its own transaction holding the writer lock (so two replicas booting together cannot race). Each is recorded with a SHA-256 checksum in `schema_migrations`:

1. `0001_base.sql`: the former `postgres-schema.sql`.
2. `0002_hardware_integrity.sql`: Phase-6 GPU telemetry and device inventory.
3. `0003_runtime_parity.sql`: B4, B5, B6, B9 and the outbox `seq` column.

Startup contract:
- The API runs migrations before serving requests.
- If a migration fails, **the process exits**.
- If an applied migration's file was edited, **the process exits** with "checksum mismatch" (check 14.4).
- There is no silent partial schema.
- `docker-compose.yml` no longer mounts an init script; the app owns the schema.

## 5. Exact test commands

```bash
# Clean, disposable PostgreSQL 16 (not the dev container)
docker run -d --name fairlab-pg-clean -e POSTGRES_PASSWORD=cleanpw -p 127.0.0.1:55433:5432 postgres:16-alpine
export DATABASE_URL=postgresql://postgres:cleanpw@127.0.0.1:55433/fairlab_clean

# New: real-server runtime acceptance (2 replicas, concurrency, outbox, crash, DB restart, backup/restore)
PG_DOCKER_CONTAINER=fairlab-pg-clean node tests/test-postgres-runtime.js

# New: schema parity guard
DATABASE_URL=postgresql://postgres:cleanpw@127.0.0.1:55433/fairlab_parity node tests/test-schema-parity.js

# Existing regression suite ON POSTGRESQL (each suite run from a freshly created DB):
#   start: DATABASE_URL=... NODE_ENV=development PORT=5110 node backend/server.js
#   then:  DATABASE_URL=... FAIRLAB_TEST_PORT=5110 NODE_ENV=development node <suite>

# Same suite on SQLite (unset DATABASE_URL) to prove no regression
```

## 6. Actual results

**PostgreSQL runtime acceptance:** `tests/test-postgres-runtime.js` passed **34/34** checks.

```
✅ 1.1 Starts from a genuinely empty PostgreSQL database
✅ 2.1 Replica A boots on PostgreSQL (migrations + seed) and serves /health
✅ 2.2 All migrations applied in deterministic order
✅ 2.3 Seed populated 84 workstations in PostgreSQL
✅ 3.1 Replica B boots against the same PostgreSQL database
✅ 3.2 Re-running migrations + seed is a no-op (repeatable)
✅ 3.3 Both replicas hold live connections to the same database
✅ 3.4 Replicas are distinct processes
✅ 6.1 40 concurrent AUTO bookings across two replicas: zero 5xx
✅ 6.1b Fairness engine (running on both replicas) allocated every contested request
✅ 6.2 Zero overlapping allocations on any workstation
✅ 6.3 Contended seat L106-PC-10 allocated exactly once
✅ 6.4 No student double-booked
✅ 7.1 Overlapping custom interval rejected by PostgreSQL EXCLUDE (23P01)
✅ 8.1 Duplicate request with same idempotency key (both replicas, concurrently) creates one request
✅ 8.2 Duplicate idempotent submission does not 5xx
✅ 9.1 Uncontested booking is confirmed immediately with a signed QR pass
✅ 9.2 Pass issued on replica A verifies on replica B
✅ 9.3 Gate check-in succeeds
✅ 9.4 Replay of a used pass is rejected across replicas
✅ 9.5 Gate check-out succeeds and deducts fairness points
✅ 9.6 Booking cancellation works through the API
✅ 10.1 Keyset poller running concurrently with the burst saw every committed outbox event
✅ 10.2 Outbox events committed via replica A reached a client on replica B
✅ 10.3 No outbox events left PENDING after publishing sweeps
✅ 11.1 Replica A restarts after SIGKILL
✅ 11.2 Event committed before the crash is recovered and published after restart
✅ 12.1 Both replicas survive a PostgreSQL restart and reconnect automatically
✅ 12.2 Writes succeed again after reconnect
✅ 13.1 No SQLite database file was created or written while on PostgreSQL
✅ 14.1 pg_dump -> pg_restore reproduces every table count and the outbox cursor
✅ 14.2 A replica boots on the restored database
✅ 14.3 Restored data is served by the application
✅ 14.4 Startup refuses to run when an applied migration was altered
```

**Existing regression suite:** 14 suites, run on each engine.

| Suite | PostgreSQL | SQLite |
|---|---|---|
| test-system.js | PASS | PASS |
| test-concurrency.js (100 requests vs 5 slots) | PASS | PASS |
| test-semester-reset.js | PASS | PASS |
| test-qr-security.js | PASS | PASS |
| test-overlap-concurrency.js | PASS | PASS |
| test-backend-audit-edge-cases.js | PASS | PASS |
| test-seatmap-fairness-v2.js (incl. no-show, maintenance reallocation) | PASS | PASS |
| test-custom-interval-v3.js | PASS | PASS |
| test-adversarial-redteam.js | PASS | PASS |
| test-schedule-timetable-tickets.js | PASS | PASS |
| test-autonomous-overlap-fixes.js | PASS | PASS |
| benchmark-fairness-50seeds.js | PASS | PASS |
| test-phase10-validation.js (79 assertions incl. outbox crash recovery) | PASS (79/79) | PASS |
| test-endpoint-pilot.js (incl. Phase 6 hardware integrity) | PASS | PASS |

**Other checks:**
- `test-schema-parity.js`: **PASS**, all 30 tables match. A deliberate drift probe was injected and caught, so the guard demonstrably fails when it should.
- Legacy direct-SQL `test-postgres.js` (8/8) and `test-app-on-postgres.js` (9/9): still PASS.
- **Legacy DB convergence:** a copy of the old dev container DB migrated to a column set *identical* to a clean database, and the API booted on it.
- **Backup/restore scripts:** `backend/scripts/pg-backup.sh` and `pg-restore.sh` were exercised. Restore goes into a new database and verifies row counts.

**Not run:** the headless-Chrome frontend suite.

## 7. Files changed

- **New:**
  - `backend/db/pgSync/index.js`, `backend/db/pgSync/worker.js`: the synchronous driver
  - `backend/db/migrate.js`: the migration runner
  - `backend/db/migrations/pg/0003_runtime_parity.sql`
  - `backend/scripts/pg-backup.sh`, `backend/scripts/pg-restore.sh`
  - `tests/test-postgres-runtime.js`, `tests/test-schema-parity.js`
- **Moved:** `postgres-schema.sql` → `migrations/pg/0001_base.sql`; `migrations/002_*` → `migrations/pg/0002_*`.
- **Changed (app):**
  - `db/database.js`: PostgreSQL routes to the sync driver and migrates at startup.
  - `db/seed.js`: portable upserts and a portable constraint check.
  - `routes/access.js`: portable expiry comparison.
  - `services/bookingService.js`: dialect-aware outbox cursor.
  - `admin.js`, `gpuResourceService.js`, `scheduleService.js`, `verificationService.js`: `datetime('now')` → `CURRENT_TIMESTAMP`.
- **Changed (tests):**
  - Fixtures rewritten to portable `ON CONFLICT` SQL.
  - `FAIRLAB_TEST_PORT` support, so suites can run beside a live dev server.
  - phase10 uses an engine-aware DB handle.
  - semester-reset flaky random roll number fixed (900 values were colliding with leftover test users).
- **Changed (ops/docs):** `docker-compose.yml`, `package.json` scripts (`db:migrate`, `db:backup`, `db:restore`, `test:pg-runtime`, `test:schema-parity`), `README.md`.

## 8. Acceptance checklist

| Item | Status | Evidence |
|---|---|---|
| Backend boots successfully using PostgreSQL | ✅ | 2.1, 3.1 |
| All migrations work on a clean database | ✅ | 1.1, 2.2, parity |
| Seed script works and is repeatable | ✅ | 2.3, 3.2 |
| Both API replicas use the same PostgreSQL database | ✅ | 3.3, 9.2, 10.2 |
| Concurrent booking tests pass with zero overlapping allocations | ✅ | 6.1–6.4, 7.1, test-concurrency |
| QR generation, verification and gate workflows pass | ✅ | 9.1–9.5, test-qr-security |
| Outbox events reach clients connected to the other replica | ✅ | 10.2 |
| Worker crash/restart does not permanently lose events | ✅ | 10.1, 11.2, phase10 V7 |
| Existing fairness benchmarks and regression tests pass | ✅ | 14/14 on PostgreSQL |
| SQLite is no longer in the live write path | ⚠️ **Partial** | True for the application whenever `DATABASE_URL` is set (13.1). **Not yet true in production:** the deployed VM still runs SQLite, and its data has not been migrated. |
| Backup and restore are tested | ✅ | 14.1–14.4, scripts |

## 9. Remaining SQLite-specific code paths

- `services/bookingService.js`: `rowid` remains, but only as the SQLite branch of the dialect-aware outbox cursor.
- `db/database.js initializeSchema()`: the SQLite DDL, used only when `DATABASE_URL` is unset.
- `db/index.js` and `db/postgres.js`: the old async adapter. It is no longer on any runtime path; only the legacy `test-app-on-postgres.js` uses it. Candidate for deletion.

## 10. Known limitations — please review

1. **Global writer lock.**
   - Writes across all replicas are serialised. That is the same guarantee as today's SQLite.
   - This is ample for 84 workstations, but it is a throughput ceiling.
   - Path forward: per-resource locks (per machine and per user/date) once there is a measured need.
2. **Blocking queries.**
   - Each query blocks its replica's event loop for one local round trip (sub-millisecond on localhost), as better-sqlite3 does.
   - A slow query stalls that replica for up to `statement_timeout` (30 s).
3. **No SQLite → PostgreSQL data migration tool yet.**
   - The VM's live data is in SQLite.
   - Cutover needs a one-shot export/import plus a verification step. This is the next task before switching `DATABASE_URL` on the VM.
4. **Engine semantic differences not exhaustively audited.**
   - `ORDER BY` NULL placement differs (SQLite: NULLS FIRST; PostgreSQL: NULLS LAST).
   - `LIKE` case sensitivity differs; current usages are constant patterns.
   - Both engines pass the same suites, but there is no row-by-row output comparison between them.
5. **Legacy-data overlaps.** `0003`'s `booking_window` backfill will (correctly) **fail the migration** if an existing database already contains overlapping active bookings. Those must be resolved before migrating.
6. **The dev container (`fairlab-postgres`) holds test fixtures only** (5 test users, 3 slots), not real data.
   - This migration work did **not** modify it; convergence was proven on a copy.
   - The earlier Phase-6 work did apply the `0002` hardware tables to it directly. Those use `IF NOT EXISTS`, so running the migrations against it will still converge cleanly.
7. **Not executed:** the headless-Chrome frontend suite, and any run on the VM (unreachable from the build environment).
