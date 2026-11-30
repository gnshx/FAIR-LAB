#!/usr/bin/env node
/**
 * FairLab SQLite backup with restore verification.
 *
 *   node backend/scripts/sqlite-backup.js --source backend/fairlab.db --out-dir /var/backups/fairlab
 *
 * 1. Online backup via SQLite's backup API (consistent snapshot, WAL included,
 *    safe while the app is running). The source is opened read-only.
 * 2. integrity_check on the backup.
 * 3. Restore test: copy the backup to a scratch file, open it read-write and
 *    confirm its row-content fingerprint equals the backup's.
 * 4. Write <name>.sha256 + <name>.fingerprint.json and mark the backup read-only.
 * Prints the backup path on the last line; exits non-zero if any step fails.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const BACKEND = path.resolve(__dirname, '..');
const Database = require(path.join(BACKEND, 'node_modules/better-sqlite3'));
const { fingerprint } = require(path.join(BACKEND, 'db/validate-migration'));

async function backupSqlite({ source, outDir }) {
  if (!fs.existsSync(source)) throw new Error(`source not found: ${source}`);
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const out = path.join(outDir, `fairlab-sqlite-${stamp}.db`);

  const src = new Database(source, { readonly: true, fileMustExist: true });
  try { await src.backup(out); } finally { src.close(); }

  const b = new Database(out, { fileMustExist: true });
  let integrity;
  try {
    b.pragma('journal_mode = DELETE'); // self-contained single file (no -wal sidecar)
    integrity = b.pragma('integrity_check', { simple: true });
  } finally { b.close(); }
  if (integrity !== 'ok') throw new Error(`backup integrity_check failed: ${integrity}`);

  const fpBackup = fingerprint(out);
  const scratch = path.join(os.tmpdir(), `fairlab-restore-test-${process.pid}-${Date.now()}.db`);
  fs.copyFileSync(out, scratch);
  let fpRestored;
  try {
    const r = new Database(scratch, { fileMustExist: true });
    try {
      if (r.pragma('integrity_check', { simple: true }) !== 'ok') throw new Error('restored copy failed integrity_check');
    } finally { r.close(); }
    fpRestored = fingerprint(scratch);
  } finally {
    for (const f of [scratch, `${scratch}-wal`, `${scratch}-shm`]) fs.rmSync(f, { force: true });
  }
  if (JSON.stringify(fpBackup) !== JSON.stringify(fpRestored)) throw new Error('restore test failed: restored content differs from backup');

  const sha = crypto.createHash('sha256').update(fs.readFileSync(out)).digest('hex');
  fs.writeFileSync(`${out}.sha256`, `${sha}  ${path.basename(out)}\n`);
  fs.writeFileSync(`${out}.fingerprint.json`, JSON.stringify(fpBackup, null, 2));
  fs.chmodSync(out, 0o444);
  const rows = Object.values(fpBackup).reduce((a, t) => a + t.rows, 0);
  return { backup: out, sha256: sha, tables: Object.keys(fpBackup).length, rows, fingerprint: fpBackup };
}

module.exports = { backupSqlite };

if (require.main === module) {
  const argv = process.argv.slice(2);
  const get = f => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
  const source = get('--source'), outDir = get('--out-dir');
  if (!source || !outDir) { console.log('Usage: node backend/scripts/sqlite-backup.js --source <fairlab.db> --out-dir <dir>'); process.exit(2); }
  backupSqlite({ source, outDir }).then(r => {
    console.log(`[Backup] integrity ok, restore test ok: ${r.tables} tables, ${r.rows} rows, sha256 ${r.sha256.slice(0, 16)}…`);
    console.log(r.backup);
  }).catch(e => { console.error(`[Backup] FAILED: ${e.message}`); process.exit(1); });
}
