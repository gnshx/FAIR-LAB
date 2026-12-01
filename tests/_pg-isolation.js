/**
 * Guard for suites that TRUNCATE/DROP PostgreSQL tables directly. They previously
 * defaulted to postgresql://.../fairlab_db, the same name the VM's .env uses, so
 * they now run only against a database explicitly declared disposable via
 * FAIRLAB_TEST_DATABASE_URL. Returns that URL.
 */
const url = process.env.FAIRLAB_TEST_DATABASE_URL;
if (!/^postgres(ql)?:\/\//.test(url || '')) {
  console.error('[TestIsolation] Refusing: set FAIRLAB_TEST_DATABASE_URL to a disposable PostgreSQL database (this suite TRUNCATEs tables).');
  process.exit(3);
}
process.env.DATABASE_URL = url;
module.exports = url;
