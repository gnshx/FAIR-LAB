#!/usr/bin/env node
/**
 * Pre-migration repair for SQLite foreign-key orphans.
 *
 * The migrator refuses sources that violate foreign keys (PostgreSQL enforces
 * them; SQLite only does when PRAGMA foreign_keys=ON on the writing connection).
 * This tool makes the repair an explicit, audited step instead of a silent skip:
 *
 *   node backend/db/repair-sqlite-orphans.js --source <backup.db> --out <repaired.db> --report <repair.json>
 *
 * - The source is opened read-only and never modified; the repair runs on a copy.
 * - Every removed row is written in full to the report, so the change is reviewable
 *   and reversible.
 * - Only rows reported by PRAGMA foreign_key_check are touched. Nothing else changes.
 * Then migrate from --out, and validate against --out.
 */
const fs = require('fs');
const crypto = require('crypto');
const Database = require('better-sqlite3');

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}
const sha256 = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

async function main() {
  const source = arg('source');
  const out = arg('out');
  const reportPath = arg('report');
  if (!source || !out || !reportPath) {
    console.error('usage: repair-sqlite-orphans.js --source <db> --out <repaired.db> --report <repair.json>');
    process.exit(2);
  }
  if (fs.existsSync(out)) { console.error(`refusing to overwrite ${out}`); process.exit(2); }

  const sourceHash = sha256(source);
  const src = new Database(source, { readonly: true, fileMustExist: true });
  await src.backup(out);
  src.close();

  const db = new Database(out);
  const removed = [];
  // Deleting a child can never create a new orphan, but loop until clean anyway.
  for (let pass = 0; pass < 10; pass++) {
    const orphans = db.prepare('PRAGMA foreign_key_check').all();
    if (!orphans.length) break;
    db.transaction(() => {
      for (const o of orphans) {
        const row = db.prepare(`SELECT * FROM "${o.table}" WHERE rowid = ?`).get(o.rowid);
        if (!row) continue;
        const fk = db.prepare(`PRAGMA foreign_key_list("${o.table}")`).all().filter(f => f.id === o.fkid);
        removed.push({ table: o.table, rowid: o.rowid, parent: o.parent,
          missing: Object.fromEntries(fk.map(f => [f.from, row[f.from]])), row });
        db.prepare(`DELETE FROM "${o.table}" WHERE rowid = ?`).run(o.rowid);
      }
    })();
  }
  const remaining = db.prepare('PRAGMA foreign_key_check').all().length;
  const integrity = db.prepare('PRAGMA integrity_check').get().integrity_check;
  db.close();

  if (sha256(source) !== sourceHash) throw new Error('source changed during repair');
  const report = {
    tool: 'repair-sqlite-orphans', at: new Date().toISOString(),
    source, source_sha256: sourceHash, out, out_sha256: sha256(out),
    removed_count: removed.length, remaining_orphans: remaining, integrity, removed,
  };
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`[Repair] removed ${removed.length} orphan row(s); remaining=${remaining}; integrity=${integrity}`);
  for (const r of removed) console.log(`  - ${r.table} rowid=${r.rowid} missing ${r.parent} ${JSON.stringify(r.missing)}`);
  if (remaining || integrity !== 'ok') process.exit(1);
}

main().catch(e => { console.error('[Repair] FAILED:', e.message); process.exit(1); });
