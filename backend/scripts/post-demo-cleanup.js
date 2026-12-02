#!/usr/bin/env node
/**
 * Post-demo production database cleanup & audit script.
 *
 * Defaults to --dry-run (read-only audit). Pass --execute to remove demo/seed
 * bookings, demo/seed accounts, and their dependent rows inside a transaction.
 *
 * Usage:
 *   node backend/scripts/post-demo-cleanup.js --dry-run
 *   node backend/scripts/post-demo-cleanup.js --execute
 *   node backend/scripts/post-demo-cleanup.js --execute --clear-demo-passwords
 */
const { getDb } = require('../db/database');
const { verifyPassword } = require('../middleware/auth');

const args = new Set(process.argv.slice(2));
const execute = args.has('--execute');
const clearDemoPasswords = args.has('--clear-demo-passwords');

const DEMO_USER_FILTER = `(
  user_id LIKE 'usr-demo-%'
  OR user_id LIKE 'usr-cohort-%'
  OR user_id LIKE 'usr-test-%'
  OR user_id LIKE 'usr-conc-%'
  OR user_id LIKE 'usr-e2e-%'
  OR user_id LIKE 'usr-audit-%'
  OR user_id LIKE 'usr-v2-%'
)`;

const DEMO_BOOKING_FILTER = `(
  booking_id LIKE 'L106-SEED-%'
  OR booking_id LIKE 'DEMO-%'
  OR user_id IN (SELECT user_id FROM users WHERE ${DEMO_USER_FILTER})
)`;

function main() {
  const db = getDb();

  const summary = {
    mode: execute ? 'EXECUTE' : 'DRY_RUN',
    demoBookings: db.prepare(`SELECT COUNT(*) AS c FROM bookings WHERE ${DEMO_BOOKING_FILTER}`).get().c,
    seedBookingsOnly: db.prepare("SELECT COUNT(*) AS c FROM bookings WHERE booking_id LIKE 'L106-SEED-%'").get().c,
    demoUsers: db.prepare(`SELECT COUNT(*) AS c FROM users WHERE ${DEMO_USER_FILTER}`).get().c,
    demoQueueRequests: db.prepare("SELECT COUNT(*) AS c FROM booking_requests WHERE request_id LIKE 'req-slot4-%'").get().c,
    depEntryLogs: db.prepare(`SELECT COUNT(*) AS c FROM entry_logs WHERE booking_id IN (SELECT booking_id FROM bookings WHERE ${DEMO_BOOKING_FILTER}) OR user_id IN (SELECT user_id FROM users WHERE ${DEMO_USER_FILTER})`).get().c,
    depAccessPasses: db.prepare(`SELECT COUNT(*) AS c FROM access_passes WHERE booking_id IN (SELECT booking_id FROM bookings WHERE ${DEMO_BOOKING_FILTER}) OR user_id IN (SELECT user_id FROM users WHERE ${DEMO_USER_FILTER})`).get().c,
    depAllocHistory: db.prepare(`SELECT COUNT(*) AS c FROM allocation_history WHERE booking_id IN (SELECT booking_id FROM bookings WHERE ${DEMO_BOOKING_FILTER}) OR user_id IN (SELECT user_id FROM users WHERE ${DEMO_USER_FILTER})`).get().c,
    depFairness: db.prepare(`SELECT COUNT(*) AS c FROM student_fairness WHERE user_id IN (SELECT user_id FROM users WHERE ${DEMO_USER_FILTER})`).get().c
  };

  console.log('[post-demo-cleanup] Audit summary:', JSON.stringify(summary, null, 2));

  // Check remaining (real) accounts for the default 'demo' password
  const remainingUsers = db.prepare(`SELECT user_id, email, role, password_hash FROM users WHERE NOT ${DEMO_USER_FILTER}`).all();
  const weakAdmins = [];
  const weakNonAdmins = [];
  for (const u of remainingUsers) {
    if (u.password_hash && verifyPassword('demo', u.password_hash)) {
      if (u.role === 'admin') weakAdmins.push(u.email);
      else weakNonAdmins.push(u.user_id);
    }
  }

  console.log(`[post-demo-cleanup] Remaining non-seed users: ${remainingUsers.length}`);
  console.log(`[post-demo-cleanup] Admin accounts still using "demo" password (${weakAdmins.length}): ${weakAdmins.join(', ') || 'none'}`);
  console.log(`[post-demo-cleanup] Non-admin accounts still using "demo" password: ${weakNonAdmins.length}`);

  if (!execute) {
    console.log('[post-demo-cleanup] Dry run complete. Re-run with --execute to delete demo/seed records.');
    return;
  }

  const tx = db.transaction(() => {
    // 1. Delete dependent rows of demo/seed bookings & users in FK-safe order
    db.prepare(`DELETE FROM entry_logs WHERE booking_id IN (SELECT booking_id FROM bookings WHERE ${DEMO_BOOKING_FILTER}) OR user_id IN (SELECT user_id FROM users WHERE ${DEMO_USER_FILTER})`).run();
    db.prepare(`DELETE FROM access_passes WHERE booking_id IN (SELECT booking_id FROM bookings WHERE ${DEMO_BOOKING_FILTER}) OR user_id IN (SELECT user_id FROM users WHERE ${DEMO_USER_FILTER})`).run();
    db.prepare(`DELETE FROM allocation_history WHERE booking_id IN (SELECT booking_id FROM bookings WHERE ${DEMO_BOOKING_FILTER}) OR user_id IN (SELECT user_id FROM users WHERE ${DEMO_USER_FILTER})`).run();

    // 2. Delete demo/seed bookings
    const delBookings = db.prepare(`DELETE FROM bookings WHERE ${DEMO_BOOKING_FILTER}`).run();

    // 3. Delete demo waitlist & booking_requests
    db.prepare(`DELETE FROM waitlist_entries WHERE request_id LIKE 'req-slot4-%' OR user_id IN (SELECT user_id FROM users WHERE ${DEMO_USER_FILTER})`).run();
    const delReqs = db.prepare(`DELETE FROM booking_requests WHERE request_id LIKE 'req-slot4-%' OR user_id IN (SELECT user_id FROM users WHERE ${DEMO_USER_FILTER})`).run();

    // 4. Delete demo fairness & other user-owned rows, then demo/seed users
    db.prepare(`DELETE FROM student_fairness WHERE user_id IN (SELECT user_id FROM users WHERE ${DEMO_USER_FILTER})`).run();
    try { db.prepare(`DELETE FROM notifications WHERE user_id IN (SELECT user_id FROM users WHERE ${DEMO_USER_FILTER})`).run(); } catch {}
    const delUsers = db.prepare(`DELETE FROM users WHERE ${DEMO_USER_FILTER}`).run();

    // 5. Optional: clear 'demo' password hashes on remaining non-admin accounts so 'demo' cannot log in
    let clearedHashes = 0;
    if (clearDemoPasswords && weakNonAdmins.length > 0) {
      const clearStmt = db.prepare('UPDATE users SET password_hash = NULL WHERE user_id = ?');
      for (const uid of weakNonAdmins) {
        clearedHashes += clearStmt.run(uid).changes;
      }
    }

    console.log(`[post-demo-cleanup] Deleted ${delBookings.changes} bookings, ${delReqs.changes} requests, ${delUsers.changes} demo/seed users.`);
    if (clearDemoPasswords) {
      console.log(`[post-demo-cleanup] Cleared "demo" password hashes on ${clearedHashes} non-admin account(s).`);
    }
  });

  tx();

  if (weakAdmins.length > 0) {
    console.warn(`[post-demo-cleanup] ACTION REQUIRED: Rotate admin passwords now with:`);
    for (const email of weakAdmins) {
      console.warn(`  FAIRLAB_NEW_PASSWORD='<strong-password-12+-chars>' node backend/scripts/set-password.js ${email}`);
    }
  }
}

main();
