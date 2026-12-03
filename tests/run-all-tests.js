const { execSync, spawn } = require('child_process');
const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');

// Isolation: every run gets a throwaway SQLite file and a non-production port, and
// never inherits the production DATABASE_URL from .env (see tests/_isolation.js).
if (!process.env.FAIRLAB_DB_PATH) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fairlab-test-'));
  process.env.FAIRLAB_DB_PATH = path.join(dir, 'fairlab-test.db');
}
process.env.FAIRLAB_TEST_PORT = process.env.FAIRLAB_TEST_PORT || '5050';
if (!process.env.FAIRLAB_TEST_DATABASE_URL) process.env.DATABASE_URL = '';
else process.env.DATABASE_URL = process.env.FAIRLAB_TEST_DATABASE_URL;
require('./_isolation');

// Auto-load config & environment (.env if present)
require('../backend/config');

// Ensure consistent JWT/HMAC secret across test runner and child processes
process.env.JWT_SECRET = process.env.JWT_SECRET || 'fairlab-jwt-secret-stable-for-all-test-suites-32chars';
process.env.HMAC_SECRET = process.env.HMAC_SECRET || 'fairlab-hmac-secret-stable-for-all-test-suites-32chars';

console.log('================================================================');
console.log('🏛️  FAIRLAB (FAIRGPU) — IIT BHILAI L-106 MASTER TEST RUNNER');
console.log('================================================================');

const TEST_PORT = Number(process.env.FAIRLAB_TEST_PORT);

function checkHealth(port = TEST_PORT, timeout = 800) {
  return new Promise((resolve) => {
    const req = http.get(`http://localhost:${port}/health`, { timeout }, (res) => {
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

function preparePgScratch() {
  const scratch = process.env.FAIRLAB_TEST_DATABASE_URL.replace(/\/([^/?]+)(\?.*)?$/, (m, name, q) => `/${name}_direct${q || ''}`);
  const backend = path.resolve(__dirname, '../backend');
  execSync(`node -e "
    const { Client } = require('pg');
    (async () => {
      const u = new URL(process.env.S); const name = u.pathname.slice(1); u.pathname = '/postgres';
      const c = new Client({ connectionString: u.toString() }); await c.connect();
      await c.query('DROP DATABASE IF EXISTS ' + name + ' WITH (FORCE)'); await c.query('CREATE DATABASE ' + name); await c.end();
      require('./db/database').getDb(); process.exit(0);
    })().catch(e => { console.error(e.message); process.exit(1); });
  "`, { cwd: backend, stdio: 'inherit', env: { ...process.env, S: scratch, DATABASE_URL: scratch, FAIRLAB_DB_PATH: path.join(os.tmpdir(), 'fairlab-no-sqlite.db') } });
  return scratch;
}

async function main() {
  let spawnedServer = null;
  const isHealthy = await checkHealth(TEST_PORT);
  if (isHealthy) {
    // Never run destructive suites against a server we did not start: it may be production.
    console.error(`❌ Something is already serving on port ${TEST_PORT}. Stop it or set FAIRLAB_TEST_PORT to a free port.`);
    process.exit(3);
  } else {
    console.log(`🚀 Spawning FairLab backend on port ${TEST_PORT} for test harness...`);
    spawnedServer = spawn(process.execPath, [path.resolve(__dirname, '../backend/server.js')], {
      env: { ...process.env, PORT: String(TEST_PORT), NODE_ENV: 'development' },
      stdio: 'ignore'
    });

    const deadline = Date.now() + 8000;
    let ready = false;
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 200));
      if (await checkHealth(TEST_PORT)) {
        ready = true;
        break;
      }
    }
    if (ready) {
      console.log(`✅ FairLab test server ready on port ${TEST_PORT}.\n`);
    }
  }

  const testSuites = [
    { name: 'Full System End-to-End Integration Test', file: 'test-system.js' },
    { name: 'High-Priority Test 1: Concurrency (100 Requests vs 5 Slots)', file: 'tests/test-concurrency.js' },
    { name: 'High-Priority Test 2: Semester Reset & Score Independence', file: 'tests/test-semester-reset.js' },
    { name: 'High-Priority Test 3: Cryptographic QR Security & RBAC', file: 'tests/test-qr-security.js' },
    { name: 'Remote Diagnostics Error Handling & RBAC (Mocked SSH)', file: 'tests/test-remote-diagnostics.js' },
    { name: 'Protected Prometheus Metrics and Bounded Route Labels', file: 'tests/test-metrics.js' },
    { name: 'WebSocket Broadcast Scrubber Fail-Closed Regression', file: 'tests/test-broadcast-scrubber.js' },
    { name: 'High-Priority Test 4: Time Overlap Detection & Worker Concurrency', file: 'tests/test-overlap-concurrency.js' },
    { name: 'Production Database Test: PostgreSQL 16 Live Operations', file: 'tests/test-postgres.js', pg: true },
    { name: 'Production Invariant & Application Test on PostgreSQL 16', file: 'tests/test-app-on-postgres.js', pg: true },
    { name: 'Backend Audit & Mathematical Edge-Case Invariants', file: 'tests/test-backend-audit-edge-cases.js' },
    { name: 'Seat Map (84 Systems), Hours+Peak Fairness, No-Show & 1,000-Query Benchmark', file: 'tests/test-seatmap-fairness-v2.js' },
    { name: 'Custom [start, end) Intervals, Multi-Preference Matching & 3-Policy Comparison', file: 'tests/test-custom-interval-v3.js' },
    { name: 'Adversarial Red-Team: Anti-Cheat, RBAC, IDOR, Concurrency & Crash Fuzzing', file: 'tests/test-adversarial-redteam.js' },
    { name: 'Max 2h Limit, Mon–Fri Academic Timetable, Holidays/Extra Days & Ticket Releases', file: 'tests/test-schedule-timetable-tickets.js' },
    { name: 'Autonomous Allocation Engine & Overlap Conflict Resilience', file: 'tests/test-autonomous-overlap-fixes.js' },
    { name: 'Statistical 50-Seed Fairness Benchmark', file: 'tests/benchmark-fairness-50seeds.js' },
    { name: 'Phase 10: Final Validation (Clean DB, E2E Journey, Production JWT/Cookie & Outbox Recovery)', file: 'tests/test-phase10-validation.js', freshPg: true },
    { name: 'Phase 11: Real Headless Chrome Render Test (All 14 Views, Tab Switching & Error Boundary)', file: 'tests/test-frontend-views-resilience.js' }
  ];

  let allPassed = true;
  let skipped = 0;

  try {
    for (const suite of testSuites) {
      if (suite.pg && !process.env.FAIRLAB_TEST_DATABASE_URL) {
        console.log(`\n⏭  SKIPPED [${suite.name}] — set FAIRLAB_TEST_DATABASE_URL to a disposable PostgreSQL database to run it.`);
        skipped++;
        continue;
      }
      console.log(`\n▶ Running [${suite.name}]...`);
      try {
        // Suites that TRUNCATE tables get their own migrated scratch DB, never the server's.
        let env = process.env;
        if (suite.pg) env = { ...process.env, FAIRLAB_TEST_DATABASE_URL: preparePgScratch() };
        else if (suite.freshPg && process.env.FAIRLAB_TEST_DATABASE_URL) {
          const scratch = preparePgScratch(); // "clean DB" suites must not inherit earlier suites' rows
          env = { ...process.env, FAIRLAB_TEST_DATABASE_URL: scratch, DATABASE_URL: scratch };
        }
        execSync(`node ${suite.file}`, { stdio: 'inherit', env });
        console.log(`✅ [${suite.name}] PASSED`);
      } catch (err) {
        console.error(`❌ [${suite.name}] FAILED`);
        allPassed = false;
        break;
      }
    }
  } finally {
    if (spawnedServer && !spawnedServer.killed) {
      try { spawnedServer.kill('SIGTERM'); } catch {}
    }
  }

  console.log('\n================================================================');
  if (allPassed) {
    console.log(`🎉 ${testSuites.length - skipped}/${testSuites.length} TEST SUITES PASSED${skipped ? ` (${skipped} PostgreSQL suite(s) skipped: no FAIRLAB_TEST_DATABASE_URL)` : ''}.`);
  } else {
    console.log('💥 SOME TESTS FAILED. CHECK LOGS ABOVE.');
    process.exit(1);
  }
  console.log('================================================================\n');
}

main();

