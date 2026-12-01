/**
 * Test isolation guard. Required FIRST by every test that writes to the database.
 *
 * Several suites delete rows by date (e.g. `DELETE FROM booking_requests WHERE
 * booking_date = ?`). Run against the live database, that destroys real student
 * data; this has already happened on the deployment VM. So tests refuse to run
 * unless they are pointed at a throwaway database and a non-production port.
 * `npm test` (tests/run-all-tests.js) sets all of this up automatically.
 */
const path = require('path');

const PROD_DB = path.resolve(__dirname, '../backend/fairlab.db');
const PROD_PORTS = new Set([5000, 6000]);
const problems = [];

const dbPath = process.env.FAIRLAB_DB_PATH ? path.resolve(process.env.FAIRLAB_DB_PATH) : PROD_DB;
if (dbPath === PROD_DB) problems.push(`FAIRLAB_DB_PATH must point to a throwaway SQLite file (not ${PROD_DB})`);

const port = Number(process.env.FAIRLAB_TEST_PORT) || 5000;
if (PROD_PORTS.has(port)) problems.push(`FAIRLAB_TEST_PORT=${port} is a production replica port; use e.g. 5050`);

// .env may carry the production DATABASE_URL; only an explicitly disposable one is allowed.
if (process.env.DATABASE_URL && process.env.DATABASE_URL !== process.env.FAIRLAB_TEST_DATABASE_URL) {
  problems.push('DATABASE_URL is set; to test on PostgreSQL also set FAIRLAB_TEST_DATABASE_URL to the same disposable URL');
}
if (!process.env.DATABASE_URL) process.env.DATABASE_URL = ''; // stop config.js loading it from .env

if (problems.length) {
  console.error(`\n[TestIsolation] Refusing to run ${path.basename(require.main ? require.main.filename : 'test')}:\n  - ${problems.join('\n  - ')}\n` +
    '  Run the suite with `npm test`, which uses a temporary database and port.\n');
  process.exit(3);
}
