const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const port = 5196;
const dbPath = path.join(os.tmpdir(), `fairlab-metrics-${process.pid}.db`);
const token = 'metrics-test-token-with-at-least-32-characters';
const child = spawn(process.execPath, ['backend/server.js'], {
  cwd: path.resolve(__dirname, '..'), stdio: 'ignore',
  env: { ...process.env, IGNORE_DOTENV: '1', DATABASE_URL: '', NODE_ENV: 'test',
    PORT: String(port), FAIRLAB_DB_PATH: dbPath, FAIRLAB_METRICS_TOKEN: token }
});

function get(route, auth) {
  return new Promise((resolve, reject) => {
    http.get({ hostname: '127.0.0.1', port, path: route,
      headers: auth ? { Authorization: `Bearer ${auth}` } : {} }, res => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
  });
}

(async () => {
  for (let i = 0; i < 50; i++) {
    try { if ((await get('/health')).status === 200) break; }
    catch { await new Promise(resolve => setTimeout(resolve, 100)); }
  }
  assert.equal((await get('/internal/metrics')).status, 401);
  assert.equal((await get('/internal/metrics', 'wrong-token')).status, 401);
  await get('/api/v2/endpoints/untrusted-dynamic-id/gpu');
  const metrics = await get('/internal/metrics', token);
  assert.equal(metrics.status, 200);
  assert.match(metrics.body, /fairlab_http_requests_total/);
  assert.match(metrics.body, /fairlab_http_request_duration_seconds_bucket/);
  assert.doesNotMatch(metrics.body, /untrusted-dynamic-id/);
  console.log('PASS: protected, bounded-label Prometheus metrics');
})().catch(error => { console.error(error); process.exitCode = 1; })
  .finally(() => {
    child.kill();
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(dbPath + suffix, { force: true });
  });
