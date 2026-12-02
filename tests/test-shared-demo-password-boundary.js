const assert = require('node:assert/strict');
const { hashPassword, isAllowedLoginPassword } = require('../backend/middleware/auth');

const previous = { NODE_ENV: process.env.NODE_ENV, FAIRLAB_DEMO_MODE: process.env.FAIRLAB_DEMO_MODE };
try {
  const hashedDemo = hashPassword('demo');
  process.env.NODE_ENV = 'production';
  delete process.env.FAIRLAB_DEMO_MODE;
  assert.equal(isAllowedLoginPassword('demo', hashedDemo), false, 'stored shared hash must not bypass production restriction');
  assert.equal(isAllowedLoginPassword('demo', null), false);
  const uniquePassword = 'unique-credential-for-regression-2026';
  assert.equal(isAllowedLoginPassword(uniquePassword, hashPassword(uniquePassword)), true);

  process.env.NODE_ENV = 'development';
  assert.equal(isAllowedLoginPassword('demo', hashedDemo), true, 'presentation demo account remains usable');
  assert.equal(isAllowedLoginPassword('demo', null), true);
  console.log('PASS: shared demo password boundary');
} finally {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
}
