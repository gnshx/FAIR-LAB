/* Regression tests for WebSocket broadcast payload scrubbing and fail-closed depth limits. */
const assert = require('assert');
const { scrubBroadcastPayload } = require('../backend/utils/broadcastScrubber');

// 1. Normal operational fields survive
const normal = scrubBroadcastPayload({
  type: 'CHECK_IN',
  bookingId: 'L106-123',
  machineId: 'L106-PC-01',
  status: 'OCCUPIED'
});
assert.deepEqual(normal, {
  type: 'CHECK_IN',
  bookingId: 'L106-123',
  machineId: 'L106-PC-01',
  status: 'OCCUPIED'
});

// 2. Top-level and nested private keys are stripped
const nested = scrubBroadcastPayload({
  machineId: 'L106-PC-01',
  studentName: 'Test Student',
  details: {
    slot: '10:00',
    signedToken: 'secret-jwt',
    passwordHash: 'scrypt$abc',
    student: { email: 'test@iitbhilai.ac.in' }
  },
  items: [{ ok: true, qrToken: 'FAIRPASS:123' }]
});
assert.deepEqual(nested, {
  machineId: 'L106-PC-01',
  details: { slot: '10:00' },
  items: [{ ok: true }]
});

// 3. Deeply nested objects (> 6 levels) fail closed to null instead of leaking sensitive fields
let deep = { passwordHash: 'leaked', signedToken: 'leaked', student: { name: 'leaked' } };
for (let i = 0; i < 8; i++) {
  deep = { wrapper: deep };
}
const scrubbedDeep = scrubBroadcastPayload(deep);
const serialized = JSON.stringify(scrubbedDeep);
assert(!serialized.includes('passwordHash'), 'deeply nested passwordHash must not survive');
assert(!serialized.includes('signedToken'), 'deeply nested signedToken must not survive');
assert(!serialized.includes('leaked'), 'deeply nested private values must not survive');
assert.equal(
  scrubbedDeep.wrapper.wrapper.wrapper.wrapper.wrapper.wrapper.wrapper,
  null,
  'objects beyond depth 6 must fail closed to null'
);

console.log('✅ WebSocket broadcast scrubber fail-closed regression tests PASSED');
