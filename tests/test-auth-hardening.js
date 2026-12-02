const test = require('node:test');
const assert = require('node:assert/strict');
const { hashPassword, isAllowedLoginPassword, isDevAuthEnabled } = require('../backend/middleware/auth');

function inEnv(mode, flag, fn) {
  const oldMode = process.env.NODE_ENV, oldFlag = process.env.FAIRLAB_ENABLE_DEV_AUTH;
  try {
    if (mode === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = mode;
    if (flag === undefined) delete process.env.FAIRLAB_ENABLE_DEV_AUTH; else process.env.FAIRLAB_ENABLE_DEV_AUTH = flag;
    fn();
  } finally {
    if (oldMode === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = oldMode;
    if (oldFlag === undefined) delete process.env.FAIRLAB_ENABLE_DEV_AUTH; else process.env.FAIRLAB_ENABLE_DEV_AUTH = oldFlag;
  }
}
const sharedHash = hashPassword('demo');
const uniquePassword = 'individual-fixture-' + '7'.repeat(24);
const uniqueHash = hashPassword(uniquePassword);

test('missing NODE_ENV denies shared passwords and demo identity', () => inEnv(undefined, undefined, () => {
  assert.equal(isDevAuthEnabled(), false);
  assert.equal(isAllowedLoginPassword('demo', sharedHash), false);
  assert.equal(isAllowedLoginPassword('demo-password', sharedHash), false);
  assert.equal(isAllowedLoginPassword(uniquePassword, uniqueHash), true);
}));

test('production denies shared passwords even with demo opt-in flag', () => inEnv('production', '1', () => {
  assert.equal(isDevAuthEnabled(), false);
  for (const pwd of ['demo', 'demo-password', 'testpassword', 'FairLab@106', 'iitbhilai@2026']) {
    assert.equal(isAllowedLoginPassword(pwd, hashPassword(pwd)), false);
  }
  assert.equal(isAllowedLoginPassword(uniquePassword, uniqueHash), true);
}));

test('development without opt-in denies shared credentials', () => inEnv('development', undefined, () => {
  assert.equal(isDevAuthEnabled(), false);
  assert.equal(isAllowedLoginPassword('demo', sharedHash), false);
  assert.equal(isAllowedLoginPassword('demo-password', uniqueHash), false);
}));

test('explicit local development/test opt-in enables demo fixtures only there', () => {
  for (const mode of ['development', 'test']) inEnv(mode, '1', () => {
    assert.equal(isDevAuthEnabled(), true);
    assert.equal(isAllowedLoginPassword('demo', sharedHash), true);
    assert.equal(isAllowedLoginPassword('demo-password', sharedHash), true);
  });
});
