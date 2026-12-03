# FairLab isolated engineering evaluation

## Original problem and root cause

FairLab already had booking, overlap, authorization, QR, and PostgreSQL regression suites. It lacked a reproducible observability/load environment. The old public README also described the campus deployment as SQLite after the PostgreSQL cutover. Two replicas starting on an empty PostgreSQL database raced while creating `schema_migrations`: `CREATE TABLE IF NOT EXISTS` alone did not serialize PostgreSQL's underlying type creation.

## Changes

- Added bounded-label request count and latency metrics with Node runtime metrics. `/internal/metrics` is disabled unless a 32+ character token is configured, and otherwise requires that bearer token. Workstation IDs and arbitrary URLs are never metric labels.
- Added `eval/docker-compose.yml` with **separate** PostgreSQL storage, two API replicas, Nginx gateway, Prometheus, Grafana and a profiled k6 runner. All host ports bind to loopback. Secrets are generated into ignored local files; the Docker build context excludes local databases and credentials.
- Moved `schema_migrations` creation inside the existing cross-replica PostgreSQL writer transaction.
- Removed the campus address and printed demo passwords from the current public README. Historical reports remain historical; earlier Git commits may still contain old text.

```mermaid
flowchart LR
  K[k6 read-only load] --> G[Nginx gateway]
  G --> A[API replica A]
  G --> B[API replica B]
  A --> P[(Disposable PostgreSQL)]
  B --> P
  M[Prometheus] -->|bearer-protected /internal/metrics| A
  M -->|bearer-protected /internal/metrics| B
  D[Grafana] --> M
```

## Reproduce without touching campus data

From the repository root on a Docker-capable machine:

```bash
bash eval/init-secrets.sh
docker compose --env-file eval/.env.eval -f eval/docker-compose.yml up -d --build
curl http://127.0.0.1:5510/health
docker compose --env-file eval/.env.eval -f eval/docker-compose.yml --profile load run --rm k6
bash eval/database-restart-drill.sh
```

Grafana is on loopback port 53000, with its generated password in the ignored `eval/.env.eval` file. Prometheus is on loopback port 59090. `k6` refuses any target outside the isolated Compose network. For the application suite, set `FAIRLAB_TEST_DATABASE_URL` to a **new disposable database** on port 55432 and run `npm test`; the test runner creates/uses throwaway state. Do not point it at the live database.

## Measured results, 3 December 2026

| Check | Observation | Scope |
| --- | --- | --- |
| Application regression runner with new metrics test | 19/19 suites passed | Disposable PostgreSQL test DB and isolated SQLite files; includes concurrency, overlap, QR replay, authorization, browser rendering, and crash recovery cases |
| Fresh migration race | Two simultaneous migration processes exited 0 | New disposable PostgreSQL database; prior parallel Compose boot had failed on a duplicate type key |
| Replica failure | 10/10 gateway health requests returned 200 while replica A was stopped | Isolated Compose stack; replica B stayed up; does not measure long-running sessions |
| k6 read-only, gateway | 300/300 checks passed; 0/300 failed HTTP requests; p95 9.97 ms | 5 virtual users, 30 seconds, health + availability only, local machine; no booking throughput claim |
| k6 staged read-only load | 10 VUs: 300/300 checks, p95 11.78 ms, 19.83 req/s; 50 VUs: 1500/1500, p95 9.59 ms, 99.18 req/s; 100 VUs: 3000/3000, p95 13 ms, 198.02 req/s; zero HTTP failures | 15 seconds per stage on local isolated gateway; includes a one-second sleep per iteration; no booking writes |
| PostgreSQL restart drill | Evaluation database restarted; SQL and gateway availability recovered in 1,216 ms; user rows 39 before and after | One isolated local restart; recovery time includes Docker restart command and polling, not a production availability SLO |
| PostgreSQL backup/restore | Five checked table counts matched exactly: users 39, bookings 137, access passes 6, outbox events 1, migrations 4 | Isolated evaluation DB restored into a new database; not a production restore drill |
| Prometheus/Grafana | 2/2 scrape targets up; provisioned dashboard found | Isolated stack only |
| Campus storage mode | `/health` reported `database: postgresql` | Read-only check on 3 December 2026; campus deployment was not modified |

## Remaining limits

The k6 scenario is read-only; booking write throughput and contention latency remain unmeasured. The load test used one local machine and does not establish campus capacity. The evaluation dashboard is not deployed to campus. The campus health response also reported demo mode enabled, so public documentation must not imply production-grade credential isolation. No live database was used for destructive tests.

**Verified resume wording:** “Built an isolated two-replica PostgreSQL evaluation stack for FairLab; reproduced and fixed a parallel migration race, instrumented Prometheus/Grafana, and measured 300 read-only k6 requests with zero HTTP failures in a 30-second local run.”
