const express = require('express');
const crypto = require('crypto');
const { z } = require('../middleware/validation');
const { getDb } = require('../db/database');
const { requireAdmin, requireUser } = require('../middleware/auth');

const router = express.Router();

const issueSchema = z.object({
  bookingId: z.string().min(1).max(64),
  validFrom: z.string().datetime(),
  validUntil: z.string().datetime()
});

router.post('/grants', requireAdmin, async (req, res, next) => {
  try {
    const parsed = issueSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid grant payload', details: parsed.error.issues });
    const db = getDb();
    const booking = await db.prepare(`SELECT b.booking_id,b.user_id,b.machine_id,b.status,b.booking_date,b.start_time,b.end_time FROM bookings b WHERE b.booking_id=?`).get([parsed.data.bookingId]);
    if (!booking) return res.status(404).json({ error: 'Booking not found' });
    if (!['CONFIRMED', 'CHECKED_IN'].includes(booking.status)) return res.status(409).json({ error: 'Grant requires an active booking' });
    if (new Date(parsed.data.validUntil) <= new Date(parsed.data.validFrom)) return res.status(400).json({ error: 'validUntil must be after validFrom' });

    const grantId = `GRANT-${new Date().getUTCFullYear()}-${crypto.randomUUID().slice(0, 12).toUpperCase()}`;
    await db.prepare(`INSERT INTO session_grants (grant_id,booking_id,student_id,workstation_id,valid_from,valid_until,status) VALUES (?,?,?,?,?,?, 'PENDING') ON CONFLICT(booking_id) DO UPDATE SET valid_from=excluded.valid_from, valid_until=excluded.valid_until, status='PENDING', revoked_at=NULL, revocation_reason=NULL`).run([grantId, booking.booking_id, booking.user_id, booking.machine_id, parsed.data.validFrom, parsed.data.validUntil]);
    await db.prepare(`INSERT INTO session_events (event_id,grant_id,workstation_id,student_id,event_type,occurred_at,result,details) VALUES (?,?,?,?,?, ?, 'ISSUE', '{}')`).run([`evt-${crypto.randomUUID()}`, grantId, booking.machine_id, booking.user_id, 'GRANT_ISSUE', new Date().toISOString()]);
    res.status(201).json({ grantId, bookingId: booking.booking_id, workstationId: booking.machine_id, studentId: booking.user_id, status: 'PENDING', validFrom: parsed.data.validFrom, validUntil: parsed.data.validUntil });
  } catch (err) { next(err); }
});

router.post('/grants/:id/activate', requireAdmin, async (req, res, next) => {
  try {
    const db = getDb();
    const grant = await db.prepare(`SELECT * FROM session_grants WHERE grant_id=?`).get([req.params.id]);
    if (!grant) return res.status(404).json({ error: 'Grant not found' });
    if (grant.status === 'REVOKED') return res.status(409).json({ error: 'Revoked grant cannot be activated' });
    if (new Date(grant.valid_until) <= new Date()) return res.status(409).json({ error: 'Grant has expired' });
    await db.prepare(`UPDATE session_grants SET status='ACTIVE' WHERE grant_id=?`).run([req.params.id]);
    await db.prepare(`INSERT INTO session_events (event_id,grant_id,workstation_id,student_id,event_type,occurred_at,result,details) VALUES (?,?,?,?,?, ?, 'ACTIVATE', '{}')`).run([`evt-${crypto.randomUUID()}`, req.params.id, grant.workstation_id, grant.student_id, 'GRANT_ACTIVATE', new Date().toISOString()]);
    res.json({ grantId: req.params.id, status: 'ACTIVE' });
  } catch (err) { next(err); }
});

router.post('/grants/:id/revoke', requireAdmin, async (req, res, next) => {
  try {
    const reason = String(req.body?.reason || 'Administrative revocation').slice(0, 500);
    const db = getDb();
    const grant = await db.prepare(`SELECT * FROM session_grants WHERE grant_id=?`).get([req.params.id]);
    if (!grant) return res.status(404).json({ error: 'Grant not found' });
    const now = new Date().toISOString();
    await db.prepare(`UPDATE session_grants SET status='REVOKED', revoked_at=?, revocation_reason=? WHERE grant_id=?`).run([now, reason, req.params.id]);
    await db.prepare(`INSERT INTO session_events (event_id,grant_id,workstation_id,student_id,event_type,occurred_at,result,details) VALUES (?,?,?,?,?, ?, 'REVOKE', ?)`).run([`evt-${crypto.randomUUID()}`, req.params.id, grant.workstation_id, grant.student_id, 'GRANT_REVOKE', now, JSON.stringify({ reason })]);
    res.json({ grantId: req.params.id, status: 'REVOKED', revokedAt: now, reason });
  } catch (err) { next(err); }
});

router.post('/sessions/events', requireUser, async (req, res, next) => {
  try {
    const schema = z.object({ grantId: z.string().min(1).max(64), workstationId: z.string().min(1).max(64), eventType: z.enum(['SESSION_START','SESSION_LOCK','SESSION_TERMINATE','SESSION_END']), result: z.enum(['SUCCESS','DENIED','FAILURE']), details: z.record(z.string(), z.unknown()).default({}) });
    const parsed = schema.safeParse(req.body); if (!parsed.success) return res.status(400).json({ error: 'Invalid session event', details: parsed.error.issues });
    const db = getDb();
    const grant = await db.prepare(`SELECT * FROM session_grants WHERE grant_id=?`).get([parsed.data.grantId]);
    if (!grant) return res.status(404).json({ error: 'Grant not found' });
    if (grant.student_id !== req.user.user_id && req.user.role !== 'admin') return res.status(403).json({ error: 'Forbidden' });
    if (grant.workstation_id !== parsed.data.workstationId) return res.status(400).json({ error: 'Workstation does not match grant' });
    const eventId = `evt-${crypto.randomUUID()}`; const now = new Date().toISOString();
    await db.prepare(`INSERT INTO session_events (event_id,grant_id,workstation_id,student_id,event_type,occurred_at,result,details) VALUES (?,?,?,?,?,?,?,?)`).run([eventId, grant.grant_id, grant.workstation_id, grant.student_id, parsed.data.eventType, now, parsed.data.result, JSON.stringify(parsed.data.details)]);
    res.status(202).json({ eventId, accepted: true });
  } catch (err) { next(err); }
});

module.exports = router;
