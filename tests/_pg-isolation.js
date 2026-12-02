/**
 * Guard for suites that TRUNCATE/DROP PostgreSQL tables directly. They previously
 * defaulted to postgresql://.../fairlab_db, the same name the VM's .env uses, so
 * they now run only against a local, explicitly disposable database declared via
 * FAIRLAB_TEST_DATABASE_URL. Returns that URL.
 */
const url = process.env.FAIRLAB_TEST_DATABASE_URL;
if (!/^postgres(ql)?:\/\//.test(url || '')) {
  console.error('[TestIsolation] Refusing: set FAIRLAB_TEST_DATABASE_URL to a disposable PostgreSQL database (this suite TRUNCATEs tables).');
  process.exit(3);
}

let parsed;
try {
  parsed = new URL(url);
} catch {
  console.error('[TestIsolation] Refusing: FAIRLAB_TEST_DATABASE_URL is not a valid URL.');
  process.exit(3);
}

const host = (parsed.hostname || '').toLowerCase();
const dbName = (parsed.pathname || '').replace(/^\/+/, '').toLowerCase();
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const RESERVED_PROD_DBS = new Set(['fairlab_db', 'fairlab', 'fairlab_prod', 'production', 'postgres', 'template0', 'template1']);

if (!LOCAL_HOSTS.has(host) && process.env.FAIRLAB_ALLOW_REMOTE_TEST_DB !== '1') {
  console.error(`[TestIsolation] Refusing: host "${host}" is not local. Set FAIRLAB_ALLOW_REMOTE_TEST_DB=1 only for an isolated disposable DB.`);
  process.exit(3);
}

if (!dbName || RESERVED_PROD_DBS.has(dbName) || !/(test|scratch|ci)/.test(dbName)) {
  console.error(`[TestIsolation] Refusing: database "${dbName || '(empty)'}" is not an explicit test/scratch database name.`);
  process.exit(3);
}

process.env.DATABASE_URL = url;
module.exports = url;
