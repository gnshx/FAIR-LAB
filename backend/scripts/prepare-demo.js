#!/usr/bin/env node
/**
 * Prepares isolated demonstration accounts and clearly identifiable DEMO-* bookings
 * for the professor's walkthrough without modifying any real students' bookings or
 * fairness scores.
 *
 * Refuses to run unless demo mode is active (FAIRLAB_DEMO_MODE=1 or NODE_ENV=development|test).
 * Usage: FAIRLAB_DEMO_MODE=1 node backend/scripts/prepare-demo.js
 */
const config = require('../config');
const { getDb } = require('../db/database');
const { hashPassword } = require('../middleware/auth');
const { generateAccessPass } = require('../services/passService');
const { getTodayDateString } = require('../db/seed');

async function main() {
  if (!config.isDemoMode()) {
    console.error('[prepare-demo] Refused: demo mode is disabled. Set FAIRLAB_DEMO_MODE=1 (or NODE_ENV=development) to prepare demo fixtures.');
    process.exit(1);
  }

  const db = getDb();
  const today = getTodayDateString();
  const sem = db.prepare("SELECT semester_id FROM semesters WHERE status = 'active' LIMIT 1").get();
  if (!sem) {
    console.error('[prepare-demo] No active semester found.');
    process.exit(1);
  }

  const demoPassword = process.env.FAIRLAB_DEMO_PASSWORD;
  if (!demoPassword || demoPassword.length < 12) {
    console.error('[prepare-demo] FAIRLAB_DEMO_PASSWORD must be supplied with at least 12 characters.');
    process.exit(1);
  }
  const passwordHash = hashPassword(demoPassword);

  const demoUsers = [
    {
      user_id: 'usr-demo-student',
      name: 'Demo Student (L-106)',
      roll_no: 'DEMO-STU-01',
      email: 'demo.student@iitbhilai.ac.in',
      role: 'student',
      permissions: [],
      department: 'Computer Science & Engineering (Demo)'
    },
    {
      user_id: 'usr-demo-admin',
      name: 'Demo Lab Coordinator',
      roll_no: 'DEMO-ADM-01',
      email: 'demo.admin@iitbhilai.ac.in',
      role: 'admin',
      permissions: ['POLICY_ADMIN', 'ALLOCATION_ADMIN', 'ACCESS_OPERATOR'],
      department: 'Lab L-106 Coordinator (Demo)'
    },
    {
      user_id: 'usr-demo-gate',
      name: 'Demo Gate Operator',
      roll_no: 'DEMO-GATE-01',
      email: 'demo.gate@iitbhilai.ac.in',
      role: 'admin',
      permissions: ['ACCESS_OPERATOR'],
      department: 'Lab L-106 Access Desk (Demo)'
    }
  ];

  const upsertUser = db.prepare(`
    INSERT INTO users (user_id, name, roll_no, email, role, permissions, department, avatar_url, password_hash)
    VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)
    ON CONFLICT (user_id) DO UPDATE SET
      name = excluded.name,
      roll_no = excluded.roll_no,
      email = excluded.email,
      role = excluded.role,
      permissions = excluded.permissions,
      department = excluded.department,
      password_hash = excluded.password_hash
  `);

  const upsertFairness = db.prepare(`
    INSERT INTO student_fairness (
      fairness_id, user_id, semester_id, initial_score, current_score,
      booking_count, total_hours_used, high_demand_count, high_demand_hours,
      cumulative_wait_seconds, penalty_points
    ) VALUES (?, ?, ?, 100, 100, 0, 0, 0, 0, 0, 0)
    ON CONFLICT (fairness_id) DO NOTHING
  `);

  for (const u of demoUsers) {
    upsertUser.run(u.user_id, u.name, u.roll_no, u.email, u.role, JSON.stringify(u.permissions), u.department, passwordHash);
    if (u.role === 'student') {
      upsertFairness.run(`fair-${u.user_id}-${sem.semester_id}`, u.user_id, sem.semester_id);
    }
  }

  // Pick a free workstation for today's demo booking (without touching any real student booking)
  const demoBookingId = `DEMO-${today.replace(/-/g, '')}-0001`;
  const existingBooking = db.prepare('SELECT booking_id, machine_id, slot_id FROM bookings WHERE booking_id = ?').get(demoBookingId);

  let machineId = existingBooking?.machine_id || null;
  const demoSlot = db.prepare("SELECT slot_id, slot_name, start_time, end_time, duration_minutes FROM lab_slots WHERE slot_id = 'slot-5' LIMIT 1").get()
    || { slot_id: 'slot-5', slot_name: 'Interval 5: Midday (01:00 PM – 02:00 PM)', start_time: '13:00', end_time: '14:00', duration_minutes: 60 };

  if (!existingBooking) {
    const freeMachine = db.prepare(`
      SELECT w.machine_id
      FROM workstations w
      WHERE w.status = 'AVAILABLE'
        AND w.machine_id NOT IN (
          SELECT b.machine_id FROM bookings b
          WHERE b.booking_date = ? AND b.status IN ('CONFIRMED', 'CHECKED_IN')
            AND b.start_time < ? AND b.end_time > ?
        )
      ORDER BY w.machine_id DESC
      LIMIT 1
    `).get(today, demoSlot.end_time, demoSlot.start_time);

    if (!freeMachine) {
      console.error('[prepare-demo] No free workstation found for demo slot.');
      process.exit(1);
    }
    machineId = freeMachine.machine_id;

    db.prepare(`
      INSERT INTO bookings (
        booking_id, request_id, user_id, machine_id, slot_id, booking_date,
        start_time, end_time, duration_minutes, demand_level, demand_ratio,
        semester_id, status, booked_at, confirmed_at
      ) VALUES (?, NULL, 'usr-demo-student', ?, ?, ?, ?, ?, ?, 'NORMAL', 0.5, ?, 'CONFIRMED', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    `).run(demoBookingId, machineId, demoSlot.slot_id, today, demoSlot.start_time, demoSlot.end_time, demoSlot.duration_minutes, sem.semester_id);
  }

  const existingPass = db.prepare("SELECT pass_id, signed_token FROM access_passes WHERE booking_id = ? AND status = 'VALID' LIMIT 1").get(demoBookingId);
  if (!existingPass) {
    await generateAccessPass({
      bookingId: demoBookingId,
      userId: 'usr-demo-student',
      rollNo: 'DEMO-STU-01',
      machineId,
      slotName: demoSlot.slot_name,
      startTime: demoSlot.start_time,
      endTime: demoSlot.end_time
    });
  }

  console.log('[prepare-demo] Dedicated demo environment ready (real student data untouched):');
  console.log('  Demo accounts: student, admin and gate operator (password not printed)');
  console.log(`  Demo Booking : ${demoBookingId} on ${machineId} (${today} ${demoSlot.start_time}–${demoSlot.end_time})`);
  console.log('  Demo QR pass: available through the authenticated booking view (token not printed)');
  process.exit(0);
}

main().catch((err) => {
  console.error('[prepare-demo] Failed:', err);
  process.exit(1);
});
