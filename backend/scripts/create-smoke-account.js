#!/usr/bin/env node
// Create (or reset) the dedicated post-cutover smoke-test student so production
// smoke tests never depend on, or alter, a real student's bookings and quota.
// Usage: SMOKE_STUDENT_PASSWORD='...' [DATABASE_URL=postgres://...] node backend/scripts/create-smoke-account.js
const { getDb } = require('../db/database');
const { hashPassword } = require('../middleware/auth');

const USER_ID = 'usr-smoke-student';
const EMAIL = process.env.SMOKE_STUDENT_EMAIL || 'smoke.student@iitbhilai.ac.in';
const password = process.env.SMOKE_STUDENT_PASSWORD || '';
if (password.length < 12) { console.error('Set SMOKE_STUDENT_PASSWORD (at least 12 characters).'); process.exit(1); }

const db = getDb();
const sem = db.prepare("SELECT semester_id FROM semesters WHERE status = 'active' LIMIT 1").get();
if (!sem) { console.error('No active semester.'); process.exit(1); }
db.transaction(() => {
  db.prepare(`INSERT INTO users (user_id, name, roll_no, email, role, permissions, department, password_hash)
              VALUES (?, 'Cutover Smoke Test', 'SMOKE-0001', ?, 'student', '[]', 'Operations', ?)
              ON CONFLICT (user_id) DO UPDATE SET email = excluded.email, password_hash = excluded.password_hash`)
    .run(USER_ID, EMAIL, hashPassword(password));
  db.prepare(`INSERT INTO student_fairness (fairness_id, user_id, semester_id, initial_score, current_score)
              VALUES (?, ?, ?, 100, 100) ON CONFLICT (user_id, semester_id) DO NOTHING`)
    .run(`fair-${USER_ID}-${sem.semester_id}`, USER_ID, sem.semester_id);
})();
console.log(`Smoke account ready: ${EMAIL} (${USER_ID}). Allow-list it via FAIRLAB_MAINTENANCE_ALLOW_USERS during verification.`);
process.exit(0);
