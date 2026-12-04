/* Remote diagnostics error-handling, allowlist, RBAC, and mocked child-process tests. */
process.env.NODE_ENV = 'test';
process.env.FAIRLAB_TEST_PORT = process.env.FAIRLAB_TEST_PORT || '5050';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'jwt-test-secret-that-is-at-least-16';
process.env.HMAC_SECRET = process.env.HMAC_SECRET || 'hmac-test-secret-that-is-at-least-16';
const fs = require('fs');
const os = require('os');
const path = require('path');
if (!process.env.FAIRLAB_DB_PATH) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fairlab-diag-test-'));
  process.env.FAIRLAB_DB_PATH = path.join(dir, 'fairlab-diag.db');
}
require('./_isolation');

const assert = require('assert');
const childProcess = require('child_process');
const { EventEmitter } = require('events');
const http = require('http');
const { PassThrough } = require('stream');
const express = require('../backend/node_modules/express');

let nextSpawnBehavior = null;
const spawnCalls = [];

// Mock child_process.spawn before requiring remoteDiagnostics so no real ssh binary runs.
childProcess.spawn = (cmd, args, opts) => {
  spawnCalls.push({ cmd, args, opts });
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.kill = (sig) => {
    child.killed = true;
    if (typeof nextSpawnBehavior?.onKill === 'function') {
      nextSpawnBehavior.onKill(child, sig);
    }
  };
  if (typeof nextSpawnBehavior?.run === 'function') {
    setImmediate(() => nextSpawnBehavior.run(child, args));
  }
  return child;
};

const { getDb } = require('../backend/db/database');
const { seedDatabase } = require('../backend/db/seed');
const { signAuthToken } = require('../backend/middleware/auth');
const remoteDiagnosticsRouter = require('../backend/routes/remoteDiagnostics');

function httpRequest(port, method, pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: pathname, method, headers }, (res) => {
      let raw = '';
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => {
        let body = {};
        try { body = raw ? JSON.parse(raw) : {}; } catch { body = { raw }; }
        resolve({ status: res.statusCode, body });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

(async () => {
  seedDatabase();
  const db = getDb();
  const admin = db.prepare("SELECT user_id, email, role, permissions FROM users WHERE user_id = 'usr-admin-sharma'").get();
  const student = db.prepare("SELECT user_id, email, role, permissions FROM users WHERE user_id = 'usr-student-ganesh'").get();
  assert(admin && student, 'seeded admin and student must exist');

  const adminToken = signAuthToken({ ...admin, permissions: JSON.parse(admin.permissions || '[]') });
  const studentToken = signAuthToken({ ...student, permissions: [] });
  const adminHeaders = { Authorization: `Bearer ${adminToken}` };

  process.env.FAIRLAB_DIAGNOSTIC_HOSTS_JSON = JSON.stringify({
    'L106-PC-01': { ip: '100.64.0.10', user: 'cse' }
  });
  process.env.FAIRLAB_DIAGNOSTIC_SSH_KEY = '/tmp/nonexistent-test-key';
  delete process.env.FAIRLAB_DIAGNOSTIC_BRIDGE_IP;
  delete process.env.FAIRLAB_DIAGNOSTIC_BRIDGE_USER;

  const app = express();
  app.use('/api/v2/remote-diagnostics', remoteDiagnosticsRouter);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    // 1. Auth & RBAC checks
    const unauth = await httpRequest(port, 'GET', '/api/v2/remote-diagnostics/hosts');
    assert.equal(unauth.status, 401, 'unauthenticated request must return 401');

    const forbidden = await httpRequest(port, 'GET', '/api/v2/remote-diagnostics/hosts', {
      Authorization: `Bearer ${studentToken}`
    });
    assert.equal(forbidden.status, 403, 'student request must return 403');

    // 2. Allowlist & host checks
    const badCmd = await httpRequest(port, 'GET', '/api/v2/remote-diagnostics/L106-PC-01/rm', adminHeaders);
    assert.equal(badCmd.status, 404);
    assert.equal(badCmd.body.code, 'DIAGNOSTIC_COMMAND_UNAVAILABLE');

    const badHost = await httpRequest(port, 'GET', '/api/v2/remote-diagnostics/L106-PC-99/w', adminHeaders);
    assert.equal(badHost.status, 404);
    assert.equal(badHost.body.code, 'DIAGNOSTIC_HOST_NOT_FOUND');

    // 3. Successful w & who parsing
    nextSpawnBehavior = {
      run: (child) => {
        child.stdout.write(' 20:00:00 up 5 days,  3 users,  load average: 0.10, 0.05, 0.01\n');
        child.stdout.end();
        child.emit('close', 0);
      }
    };
    const wOk = await httpRequest(port, 'GET', '/api/v2/remote-diagnostics/L106-PC-01/w', adminHeaders);
    assert.equal(wOk.status, 200);
    assert.equal(wOk.body.userCount, 3);
    assert.equal(spawnCalls.length, 1);

    nextSpawnBehavior = {
      run: (child) => {
        child.stdout.write('cse pts/0 2026-12-02 10:00\ncse pts/1 2026-12-02 10:05\nalice pts/2 2026-12-02 11:00\n');
        child.stdout.end();
        child.emit('close', 0);
      }
    };
    const whoOk = await httpRequest(port, 'GET', '/api/v2/remote-diagnostics/L106-PC-01/who', adminHeaders);
    assert.equal(whoOk.status, 200);
    assert.equal(whoOk.body.userCount, 2);

    // 4. SSH transport error (exit code 255) must not leak stderr or key path
    nextSpawnBehavior = {
      run: (child) => {
        child.stderr.write('ssh: connect to host 100.64.0.10 port 22: Connection timed out /tmp/nonexistent-test-key');
        child.emit('close', 255);
      }
    };
    const transportErr = await httpRequest(port, 'GET', '/api/v2/remote-diagnostics/L106-PC-01/nvidia-smi', adminHeaders);
    assert.equal(transportErr.status, 502);
    assert.equal(transportErr.body.code, 'DIAGNOSTIC_SSH_TRANSPORT_ERROR');
    assert(!JSON.stringify(transportErr.body).includes('100.64.0.10'), 'must not leak target IP');
    assert(!JSON.stringify(transportErr.body).includes('nonexistent-test-key'), 'must not leak SSH key path');

    // 5. Remote command failure (non-zero exit != 255)
    nextSpawnBehavior = {
      run: (child) => {
        child.stderr.write('NVIDIA-SMI has failed because it could not communicate with the NVIDIA driver');
        child.emit('close', 1);
      }
    };
    const cmdErr = await httpRequest(port, 'GET', '/api/v2/remote-diagnostics/L106-PC-01/nvidia-smi', adminHeaders);
    assert.equal(cmdErr.status, 502);
    assert.equal(cmdErr.body.code, 'DIAGNOSTIC_COMMAND_FAILED');

    // 6. Output limit exceeded (> 32768 bytes)
    nextSpawnBehavior = {
      run: (child) => {
        child.stdout.write('x'.repeat(33000));
      },
      onKill: (child) => {
        child.emit('close', null);
      }
    };
    const limitErr = await httpRequest(port, 'GET', '/api/v2/remote-diagnostics/L106-PC-01/nvidia-smi', adminHeaders);
    assert.equal(limitErr.status, 502);
    assert.equal(limitErr.body.code, 'DIAGNOSTIC_OUTPUT_LIMIT');

    // 7. Timeout (intercept 12000ms timer so test completes immediately)
    const realSetTimeout = global.setTimeout;
    global.setTimeout = (fn, ms, ...rest) => {
      if (ms === 12000) return realSetTimeout(fn, 15, ...rest);
      return realSetTimeout(fn, ms, ...rest);
    };
    try {
      nextSpawnBehavior = {
        run: () => {},
        onKill: (child) => {
          child.emit('close', null);
        }
      };
      const timeoutErr = await httpRequest(port, 'GET', '/api/v2/remote-diagnostics/L106-PC-01/nvidia-smi', adminHeaders);
      assert.equal(timeoutErr.status, 504);
      assert.equal(timeoutErr.body.code, 'DIAGNOSTIC_TIMEOUT');
    } finally {
      global.setTimeout = realSetTimeout;
    }

    // 8. Overlapping error + close events must only send one response
    nextSpawnBehavior = {
      run: (child) => {
        child.emit('error', new Error('ENOENT'));
        child.emit('close', 1);
      }
    };
    const overlapErr = await httpRequest(port, 'GET', '/api/v2/remote-diagnostics/L106-PC-01/nvidia-smi', adminHeaders);
    assert.equal(overlapErr.status, 502);
    assert.equal(overlapErr.body.code, 'DIAGNOSTIC_SPAWN_ERROR');

    // 9. Parallel host probe (?probe=1&refresh=1) reports reachable vs unreachable
    process.env.FAIRLAB_DIAGNOSTIC_HOSTS_JSON = JSON.stringify({
      'L106-PC-01': { ip: '100.64.0.10', user: 'cse' },
      'L106-PC-02': { ip: '100.64.0.11', user: 'cse' }
    });
    nextSpawnBehavior = {
      run: (child, args) => {
        const isPc01 = Array.isArray(args) && args.some(a => String(a).includes('100.64.0.10'));
        child.emit('close', isPc01 ? 0 : 255);
      }
    };
    const probeRes = await httpRequest(port, 'GET', '/api/v2/remote-diagnostics/hosts?probe=1&refresh=1', adminHeaders);
    assert.equal(probeRes.status, 200);
    assert.deepEqual(probeRes.body.reachable, ['L106-PC-01']);
    assert.equal(probeRes.body.statusByHost['L106-PC-01'], 'reachable');
    assert.equal(probeRes.body.statusByHost['L106-PC-02'], 'unreachable');

    console.log('✅ Remote diagnostics error-handling, RBAC, and concurrency tests PASSED');
  } finally {
    server.close();
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
