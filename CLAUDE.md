# FairLab

Fairness-based booking for IIT Bhilai Lab L-106 (84 GPU workstations). Express 5 + React/Vite/Tailwind; SQLite (dev) or PostgreSQL (production). Work happens on branch `security-hardening`; `main` is behind and changes reach it only by reviewed merge.

## Working style: lean token use

- Replies: short and plain. Lead with the result, then only what the user must act on. No recaps of earlier turns.
- Search before reading: `grep -n` / `sed -n 'a,bp'` for the lines needed; read whole files only when editing most of them.
- Read a file once per task; trust Edit results without re-reading.
- Batch independent commands into one call; filter output (`| tail`, `| grep`) to the lines that decide the next step.
- Run the narrowest test that proves the change; the full suite only before a commit.
- Screenshots: one per visual change, at the widths that matter.
- Spawn subagents only when the user asks.

## Gotchas no config shows

- **DB layer is synchronous on both engines.** PostgreSQL goes through `backend/db/pgSync` (worker thread + global advisory lock), so services keep the better-sqlite3 style `db.prepare().get()`. Keep new code in that style; an async rewrite breaks the booking engine's transactions.
- **SQL portable to both engines:** snake_case aliases (Postgres lowercases `AS maxId` → `maxid`), `INSERT … ON CONFLICT`, schema changes as a new file in `backend/db/migrations/pg/` plus the matching SQLite change in `db/database.js`. `npm run test:schema-parity` checks the two agree.
- **Tests target throwaway data only.** `npm test` creates a temp SQLite DB on port 5050. Postgres runs need `FAIRLAB_TEST_DATABASE_URL=<disposable db>`. Ports 5000/6000 are production; the guards in `tests/_isolation.js` exit on them.
- **Frontend colours are tokens** (`bg-accent`, `text-ink-3`, `border-line` …) defined once in `frontend/src/index.css`; use tokens, never hex. Text ≥ 12px; every input gets a label or `aria-label`.
- Demo-only behaviour (shared `demo` password, persona switcher, sample passes) is gated by `config.isDemoMode()` / `/health.demoMode`.

## Production

Two PM2 replicas on PostgreSQL; host and access details live in `CLAUDE.local.md` (untracked).
- Deploy: `git pull` → `(cd frontend && npx vite build)` → `pm2 startOrReload <ecosystem file> --update-env`. Frontend-only changes need no reload.
- Change env vars by setting a value (`FAIRLAB_MAINTENANCE=0`); PM2 keeps deleted keys across reloads.
- Anything hitting replica 2 uses `node:http`: `fetch()` rejects port 6000.
- Rollback is forward-fix or PostgreSQL restore; SQLite is retired.

## Reference (read when the task needs it)

- Cutover, rollback, backups: `docs/SQLITE_TO_POSTGRES_PRODUCTION_CUTOVER.md`
- Test results, open security items, project status: `docs/E2E_TEST_REPORT.md`
- Architecture and fairness formula: `docs/FAIRLAB_FINAL_HLD_LLD.md`
- Hardware integrity / endpoint agent: `docs/PHASE_6_7_HARDWARE_INTEGRITY_HLD.md`
