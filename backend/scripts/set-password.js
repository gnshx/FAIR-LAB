#!/usr/bin/env node
// Set a real password for a FairLab account (required in production, where the
// shared demo passwords are disabled).
// Usage: FAIRLAB_NEW_PASSWORD='...' node backend/scripts/set-password.js user@iitbhilai.ac.in
// The password is read from the environment so it never lands in shell history / ps output.
const { getDb } = require('../db/database');
const { hashPassword } = require('../middleware/auth');

const email = String(process.argv[2] || '').trim().toLowerCase();
const password = process.env.FAIRLAB_NEW_PASSWORD || '';
if (!email || password.length < 12) {
  console.error('Usage: FAIRLAB_NEW_PASSWORD=<at least 12 chars> node backend/scripts/set-password.js <email>');
  process.exit(1);
}
const result = getDb().prepare('UPDATE users SET password_hash = ? WHERE LOWER(email) = ?').run(hashPassword(password), email);
if (!result.changes) {
  console.error(`No account found for ${email}`);
  process.exit(1);
}
console.log(`Password updated for ${email}`);
