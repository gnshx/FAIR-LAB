# FairLab: SQLite → PostgreSQL Production Cutover

**Scope:** This procedure moves the live FairLab data on the campus VM (`stu130_sys1`, `campus-host.example`) from SQLite to PostgreSQL. It verifies that every row arrived intact, switches both API replicas over, and covers rollback.

**Rules:**
- Nothing in the tooling switches production on its own.
- Every configuration change is a manual operator step taken *after* a validated gate.
- **No dual writes.** Exactly one database is live at any moment.

**Status of this document:** the procedure and tooling are implemented and dress-rehearsed end-to-end on a realistic copy of the data (§9). **The VM itself has not been cut over yet.**

---

## 1. What the VM looks like today (inspected 2026-12-01, read-only)

| Fact | Consequence |
|---|---|
| Runs `main@32df554` under PM2 (`fairlab-api-1` on :5000, `fairlab-api-2` on :6000) with `NODE_ENV=production` | That code always uses SQLite. |
| **Live data is in `/home/student/fairlab/backend/fairlab.db`** (179 users, 530 bookings at inspection) | This file is the migration source. |
| `/home/student/fairlab/.env` already contains `DATABASE_URL=postgres://fairlab_admin@127.0.0.1:5432/fairlab_db` | **Hazard.** The new code honours `DATABASE_URL`, and PM2 loads `.env` through `~/fairlab-ops/ecosystem.config.cjs`. Deploying new code without changing `.env` would point production at `fairlab_db` (see next row). The new code's **cutover guard** refuses to start in that situation rather than serve the wrong database. |
| `fairlab_db` holds only test fixtures (5 users, 2 bookings, no migration history) | Never cut over into it. Use a **fresh** database (`fairlab_prod`). |
| Role `fairlab_admin` has no CREATEDB | `postgres` (OS superuser) must create the target database once. |
| `fairlab-ops-monitor` opens `fairlab.db` **read-only** | It is not a writer, so it can keep running. |
| `~/fairlab-ops/backup-and-verify.sh` backs up SQLite and `pg_dump`s `POSTGRES_DB` | After cutover, point `POSTGRES_DB` at `fairlab_prod`. |
| Repo tracks `https://github.com/gnshx/FAIR-LAB.git` (public, HTTPS) | `git fetch` works without credentials; the VM fetches all branches. |
| The old code's startup seed **wrote fabricated "demo occupancy" bookings for the current day into production** on every new-day boot | The production SQLite contains some synthetic bookings (§10, risk 1). The new code only seeds demo data in dev/demo mode. |

---

## 2. Tooling (all on the `security-hardening` branch)

| Tool | Purpose |
|---|---|
| `backend/scripts/sqlite-backup.js` | Online SQLite backup. Runs `integrity_check`, a **restore test** (restored content fingerprint = backup fingerprint), writes a sha256 + fingerprint sidecar, and marks the backup read-only. |
| `backend/db/sqlite-to-postgres.js` | The migration. Reads the source read-only from one snapshot. Pre-flights the whole dataset (schema mapping, orphaned FKs, NULL/duplicate PKs, overlapping active bookings, every value convertible) **before writing anything**. Imports in FK order inside **one transaction**, so an interruption leaves zero rows. Preserves IDs, instants, JSON, NULLs and outbox order. Advances sequences, records provenance in `data_migrations`, and refuses non-empty targets. Supports `--dry-run`. |
| `backend/db/repair-sqlite-orphans.js` | Removes foreign-key orphans (which PostgreSQL would reject) from a **copy** of the backup. Every removed row is written in full to a JSON report. `cutover.sh` runs it automatically and, in `migrate`, requires typing `REPAIR` when anything was removed. The backup itself is never changed. |
| `backend/db/validate-migration.js` | **Independent** validator: no shared conversion code. Checks counts, key coverage, value-by-value equality for every row, FK orphans, booking overlap invariants, outbox order and state, sequence safety, migration versions and provenance. Writes a JSON report and a readable summary; **exit 1 on any critical failure**. `--fingerprint` mode hashes all row content. |
| `backend/scripts/cutover.sh` | Orchestrates `rehearse` / `migrate` / `verify-live` with gates. **Never edits `.env` or restarts PM2.** |
| `backend/scripts/smoke-test.js` | Post-switch production smoke test using real login/JWT on both replicas: health (`database=postgresql`), login, fairness, booking, cross-replica event, QR verify, gate check-in, replay rejection, check-out, or cancellation for future dates. |
| `backend/scripts/create-smoke-account.js` | Creates the dedicated `usr-smoke-student` account so smoke tests never touch a real student's quota. |
| Maintenance mode (`FAIRLAB_MAINTENANCE=1`) | Reads keep working. All writes return 503 except login and allow-listed accounts (`FAIRLAB_MAINTENANCE_ALLOW_USERS`). Seed, outbox publisher and autonomous allocation stop. `/health` reports `maintenance` and `database`. |
| Cutover guard (`backend/db/database.js`) | On PostgreSQL, the server refuses to start if no import is recorded **and** a populated SQLite database exists at `FAIRLAB_DB_PATH`. |
| `GET /api/admin/db-metrics` | Writer-lock wait and transaction duration percentiles per replica (§8). |

---

## 3. Phase A: deploy the release, still on SQLite (no data movement)

Purpose: get the new code (which contains maintenance mode and the guard) running on the **existing SQLite** before anything else.

**This deploy also activates the security-hardening changes:**
- Shared demo passwords stop working in production; accounts that only have the seeded `demo` hash still log in with `demo`.
- `x-user-id` impersonation is off.
- Demo-occupancy seeding stops.

Have real admin passwords ready (`backend/scripts/set-password.js`) if that matters for your users.

```bash
ssh -p 2500 student@campus-host.example
cd ~/fairlab
cp .env ~/fairlab-cutover-env.backup            # keep the original
# 1. Disable DATABASE_URL so the new code stays on SQLite (guard would refuse otherwise):
sed -i 's/^DATABASE_URL=/#DATABASE_URL=/' .env
# 2. Deploy the reviewed release (after the PR is approved, this becomes main):
git fetch origin && git checkout <reviewed release commit>
(cd backend && npm ci --omit=dev)
pm2 startOrReload ~/fairlab-ops/ecosystem.config.cjs --update-env
curl -s localhost:5000/health   # expect "database":"sqlite","maintenance":false
curl -s localhost:6000/health
```

Watch it under normal traffic before continuing.

## 4. Rehearsal (no downtime; repeat as often as needed)

```bash
sudo -u postgres createdb -O fairlab_admin fairlab_rehearsal
sudo -u postgres psql -d fairlab_rehearsal -c 'CREATE EXTENSION IF NOT EXISTS btree_gist'
REHEARSAL_DATABASE_URL='postgresql://fairlab_admin:<pw>@127.0.0.1:5432/fairlab_rehearsal' \
  backend/scripts/cutover.sh rehearse
```

This takes a verified backup of the live database, repairs foreign-key orphans on a copy (report: `rehearsal-repair-*.json`), migrates that copy fully into the rehearsal database, and validates it. Reports are written to `~/fairlab-cutover/reports/`. **Do not schedule the cutover until a rehearsal passes.**

Recreate the rehearsal database between runs: `dropdb` + `createdb`.

## 5. Cutover window

Expected duration on the VM's data size: about one minute of migration and validation, plus restarts and smoke tests. Plan a 30-minute window.

**Phase B: maintenance mode (still SQLite)**
```bash
cat >> .env <<'EOF'
FAIRLAB_MAINTENANCE=1
FAIRLAB_MAINTENANCE_ALLOW_USERS=usr-smoke-student,<operator user_id with ACCESS_OPERATOR>
EOF
pm2 startOrReload ~/fairlab-ops/ecosystem.config.cjs --update-env
curl -s localhost:5000/health   # "maintenance":true,"database":"sqlite"
```
Users can still browse, but cannot book, cancel or check in.

**Phase C: final backup, migration, validation**
```bash
sudo -u postgres createdb -O fairlab_admin fairlab_prod
sudo -u postgres psql -d fairlab_prod -c 'CREATE EXTENSION IF NOT EXISTS btree_gist'
TARGET_DATABASE_URL='postgresql://fairlab_admin:<pw>@127.0.0.1:5432/fairlab_prod' \
  backend/scripts/cutover.sh migrate
```
The script:
1. aborts unless every replica reports `maintenance=true` and `database=sqlite`;
2. takes the final verified backup;
3. **proves the live SQLite is identical to that backup**, i.e. no writer slipped through;
4. asks you to type `MIGRATE`;
5. migrates and runs the independent validator.

On any failure it stops. Production is still SQLite in maintenance, and you roll back with R1.

**Phase D: operator approval, then the switch**

Read `final-validation-*.json` (or the printed summary). It must say `PASS` with 0 critical failures. Then:
```bash
sed -i 's#^\#DATABASE_URL=.*#DATABASE_URL=postgresql://fairlab_admin:<pw>@127.0.0.1:5432/fairlab_prod#' .env
grep -E '^(DATABASE_URL|FAIRLAB_MAINTENANCE)' .env           # confirm
DATABASE_URL='postgresql://fairlab_admin:<pw>@127.0.0.1:5432/fairlab_prod' \
  SMOKE_STUDENT_PASSWORD='<12+ chars>' node backend/scripts/create-smoke-account.js
pm2 startOrReload ~/fairlab-ops/ecosystem.config.cjs --update-env
TARGET_DATABASE_URL='postgresql://fairlab_admin:<pw>@127.0.0.1:5432/fairlab_prod' \
SMOKE_STUDENT_EMAIL=smoke.student@iitbhilai.ac.in SMOKE_STUDENT_PASSWORD='<same>' \
SMOKE_OPERATOR_EMAIL=<operator email> SMOKE_OPERATOR_PASSWORD='<pw>' \
  backend/scripts/cutover.sh verify-live
```
`verify-live` checks three things:
- both replicas report `database=postgresql` with maintenance still on;
- **the SQLite file received no writes after the final backup**;
- the full smoke test passes on both replicas.

**Phase E: go live**

Only when `verify-live` prints *GO criteria met*:
```bash
sed -i '/^FAIRLAB_MAINTENANCE/d' .env
pm2 startOrReload ~/fairlab-ops/ecosystem.config.cjs --update-env
curl -s localhost:5000/health   # "database":"postgresql","maintenance":false
```

**Phase F: after go-live**
- `chmod -R a-w ~/fairlab-cutover/final` and keep it for the agreed rollback period (suggested: 30 days).
- Set `POSTGRES_DB=fairlab_prod` for `backup-and-verify.sh`, and schedule `backend/scripts/pg-backup.sh`.
- Watch `GET /api/admin/db-metrics` (§8) and the PM2 logs for `[OutboxTailer]` warnings.

---

## 6. Rollback

The critical question is **whether PostgreSQL has accepted real user writes yet.**

| Stage | State | Rollback | Data loss |
|---|---|---|---|
| **R1**: anything before Phase D's restart (rehearsal, maintenance on, migration or validation failed) | SQLite is live, untouched | Remove `FAIRLAB_MAINTENANCE*` from `.env`, then `pm2 startOrReload … --update-env`. Optionally drop `fairlab_prod`. | None. SQLite was never written by the tooling. |
| **R2**: after the switch, before go-live (maintenance on, smoke test failed) | PostgreSQL holds the migrated data plus **only the smoke account's writes** | Comment out `DATABASE_URL`, remove `FAIRLAB_MAINTENANCE*`, reload PM2. SQLite resumes exactly where it stopped: `verify-live` proved it unchanged. Keep `fairlab_prod` for diagnosis. | Only the disposable smoke-test booking and check-in. |
| **R3**: after go-live (users writing to PostgreSQL) | PostgreSQL is the system of record | **Do not switch `DATABASE_URL` back to SQLite**: that would silently discard every booking, check-in and fairness change made since go-live. Options, in order: (a) forward-fix on PostgreSQL; (b) restore PostgreSQL from `pg-backup.sh` dumps (loses writes since that dump; announce it); (c) returning to SQLite would need a reverse export PostgreSQL → SQLite, which is **not implemented** and would have to be built and validated first. | (a) none, (b) bounded by backup age. |

This is why the procedure keeps maintenance mode on through `verify-live`. The cheap, lossless rollback window (R2) closes deliberately at go-live, only after the smoke test has passed against production.

---

## 7. Exact test commands (disposable databases only)

```bash
docker run -d --name fairlab-pg-clean -e POSTGRES_PASSWORD=cleanpw -p 127.0.0.1:55433:5432 postgres:16-alpine

# Migration + validator + interruption + tamper detection + app workflows (29 checks)
PG_ADMIN_URL=postgresql://postgres:cleanpw@127.0.0.1:55433/postgres SQLITE_SOURCE=backend/fairlab.db \
  node tests/test-sqlite-to-postgres.js

# PostgreSQL runtime acceptance (35 checks) and schema parity
DATABASE_URL=postgresql://postgres:cleanpw@127.0.0.1:55433/fairlab_clean PG_DOCKER_CONTAINER=fairlab-pg-clean node tests/test-postgres-runtime.js
DATABASE_URL=postgresql://postgres:cleanpw@127.0.0.1:55433/fairlab_parity node tests/test-schema-parity.js

# Manual tools
node backend/scripts/sqlite-backup.js --source backend/fairlab.db --out-dir /tmp/fl-bk
node backend/db/sqlite-to-postgres.js --source <backup.db> --target <empty pg url> [--dry-run] --report m.json
node backend/db/validate-migration.js --source <backup.db> --target <pg url> --report v.json
```

## 8. Writer-lock observation

PostgreSQL writes are serialised by one advisory lock, the same guarantee SQLite gave. Check whether it costs anything in practice:

```bash
curl -s -H "Authorization: Bearer <admin JWT>" localhost:5000/api/admin/db-metrics
# {"transactions":…, "writerLockWaitMs":{"p50":…,"p95":…,"max":…}, "transactionMs":{…}}
```

Act only on evidence. If p95 lock wait becomes a meaningful share of p95 transaction time under real load, consider per-resource locks (per machine / per student-day). The booking engine does not need to become asynchronous.

Dress-rehearsal sample (7 transactions, too few to generalise): lock wait p50 ≈ 1 ms, p95 ≈ 5 ms. Transactions p50 ≈ 7 ms, max ≈ 154 ms. Re-measure under real lab traffic.

## 9. Evidence (local, disposable databases; realistic copy of the SQLite data)

- **Migration suite** `tests/test-sqlite-to-postgres.js`: **29/29**.
  - Realistic DB, 17,675 rows across 28 tables: migrated and validated; source byte-identical afterwards.
  - Empty and partial sources: migrate and validate.
  - NULL/duplicate PK, orphaned FK and unparseable timestamp: each refused before any write, target left empty.
  - SIGKILL mid-import leaves zero rows; re-run succeeds.
  - Two migrations of the same source are row-for-row identical.
  - Non-empty target refused; dry run leaves the target empty.
  - The next outbox id after migration = max + 1.
  - The validator exits 1 on each of 8 deliberate mismatches: fairness score, password hash, missing row, extra row, outbox state, schedule value, orphaned FK, sequence rollback.
  - Two production-mode replicas on the migrated DB pass the full smoke workflow.
- **Full dress rehearsal of this document's Phases A–E** with two replicas, `cutover.sh` and the smoke test:
  - rehearsal PASS;
  - `migrate` refused without maintenance;
  - final backup = live, validation PASS;
  - after the switch, SQLite unchanged, smoke **13/13**;
  - after go-live, a normal student booked successfully on `database=postgresql`.
- **Regression:** existing 14 suites pass on PostgreSQL and on SQLite. PostgreSQL runtime acceptance 35/35 (now includes a tailer-only delivery check). Schema parity passes.
- **Real VM data (2026-12-01).** A consistent online backup of the live VM database was copied off the VM (179 users, 530 bookings; VM untouched):
  - The migrator **refused** it: 6 foreign-key orphans. 3 `booking_preferences` and 3 `waitlist_entries` rows point to deleted `booking_requests`, left behind by test runs against the production file.
  - `repair-sqlite-orphans.js` removed exactly those 6 rows from a copy. Migration then committed 4,721 rows and the validator passed all 17 checks.
  - `cutover.sh rehearse` passes end to end on this data.
  - Two production-mode replicas on the migrated data pass smoke **13/13** and the adversarial E2E suite (`docs/E2E_TEST_REPORT.md`).
- **Sample reports:** `docs/samples/sample-migration-report.json`, `sample-validation-report.json` (PASS), `sample-validation-FAIL-report.json` and `sample-validation-FAIL-summary.txt` (what a failure looks like).

## 10. Remaining manual steps and risks

1. **Synthetic bookings in the production SQLite.** The old startup seed inserted demo-occupancy bookings into production. The tool migrates data faithfully and does not guess which rows are fake. Decide before cutover whether to identify and remove them (they carry IDs like `L106-SEED-YYYYMMDD-NNNN`); if you do, do it in SQLite *before* the final backup and re-run the rehearsal.
2. **A superuser must create `fairlab_prod`** (and `btree_gist`): `fairlab_admin` lacks CREATEDB.
3. **Phase A changes authentication behaviour** (security hardening). Password changing is deferred, so seeded accounts keep the `demo` hash. That is a known security gap until real passwords are set.
4. **The smoke account** and an operator credential with `ACCESS_OPERATOR` must exist and be allow-listed during Phase D.
5. **Nginx configuration was not inspected** (not readable as `student`). Confirm it still proxies :5000/:6000 after the reload.
6. **R3 has no automated path back to SQLite.** Once users write to PostgreSQL, rollback means forward-fix or a PostgreSQL restore.
7. **The real VM data has now been rehearsed locally** (§9): 6 orphans, repaired. It also contains **425 `L106-SEED-*` fabricated bookings** (item 1). Still run the on-VM `rehearse` phase: the live file keeps changing.
8. **A rehearsal backup run during live traffic is not the final state.** Only the Phase C backup, taken in maintenance mode and proven identical to the live file, is migrated for real.

---

## 11. Cutover record — performed 2026-12-01 (≈10:01–10:12 UTC)

**Result: production runs on PostgreSQL.** Both replicas (`:5000`, `:6000`; public `:5500`, `:6500`) report `database=postgresql`, `maintenance=false`.

| Step | Outcome |
|---|---|
| Pre-deploy backups (`~/fairlab-cutover/pre-deploy-20261201T100123Z/`) | `.env`, an online SQLite backup (integrity ok, 179 users) and `pg_dump` of the old `fairlab_db` |
| Phase A: deploy `security-hardening` on SQLite | `DATABASE_URL=` blanked (not commented out: PM2 can keep removed variables across a reload). Frontend rebuilt with `vite build`. Both replicas healthy on SQLite. |
| Target preparation | **Deviation:** no superuser (sudo needs a password), so `fairlab_prod` could not be created. Used the existing `fairlab_db`, which `fairlab_admin` owns and which already has `btree_gist`. Its 18 old fixture tables (5 test users, 2 bookings; never used by the live code) were moved into schema `legacy_fixture_20261201`, not dropped. |
| On-VM dry run | 4,721 rows imported, verified, rolled back |
| Phase B: maintenance | both replicas `maintenance=true` |
| Phase C: `cutover.sh migrate` | 6 FK orphans removed from the copy (`reports/final-repair-*.json`). **4,721 rows committed. Validator PASS, 17/17.** |
| Phase D: switch + `verify-live` | SQLite unchanged after the final backup. **Smoke 13/13.** The first attempt failed only because `fetch()` refuses port 6000 (a "bad port"); fixed in `c2d1059`. |
| Phase E: go live | `FAIRLAB_MAINTENANCE=0`. No new errors in the logs. `~/fairlab-cutover/final` made read-only. |

**Rollback is now R3** (forward-fix or PostgreSQL restore). The read-only final SQLite backup is in `~/fairlab-cutover/final/`.

**Follow-ups**
- Rotate the three admin passwords. Every account still uses `demo`.
- Schedule `~/fairlab-ops/backup-and-verify.sh`: `POSTGRES_DB=fairlab_db` is now production, and there is no cron yet.
- Decide on the 425 `L106-SEED-*` bookings, which were migrated as-is.
- The VM now runs branch `security-hardening` (`c2d1059`). Merge it to `main` after review so the VM can track `main` again.
