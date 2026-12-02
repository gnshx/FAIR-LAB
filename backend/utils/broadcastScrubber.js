// The WebSocket is unauthenticated and used only as a "refresh now" signal, so never
// push student identity, credentials, tokens, or fairness-score details through it.
const BROADCAST_PRIVATE_KEYS = new Set([
  'studentName', 'student_name', 'rollNo', 'roll_no', 'userId', 'user_id', 'name', 'email',
  'scoreBefore', 'scoreAfter', 'deduction', 'totalCompletedBookings', 'totalHoursUsed',
  'highDemandCount', 'highDemandHours', 'signedToken', 'signed_token', 'token', 'passId',
  'qrToken', 'qr_token', 'password_hash', 'passwordHash', 'secret', 'authToken', 'jwt',
  'student', 'pass', 'entryId'
]);

function scrubBroadcastPayload(payload, depth = 0) {
  if (!payload || typeof payload !== 'object') return payload;
  if (depth > 6) return null;
  if (Array.isArray(payload)) return payload.map(item => scrubBroadcastPayload(item, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(payload)) {
    if (!BROADCAST_PRIVATE_KEYS.has(k)) {
      out[k] = scrubBroadcastPayload(v, depth + 1);
    }
  }
  return out;
}

module.exports = { BROADCAST_PRIVATE_KEYS, scrubBroadcastPayload };
