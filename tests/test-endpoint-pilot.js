/* Phase 3 pilot acceptance: endpoint identity, inventory baseline and idempotent events. */
const assert = require('assert');
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const path = require('path');

const port = 5199;
const dbPath = path.join('/tmp', `fairlab-endpoint-pilot-${process.pid}.db`);
const hostFile = path.join('/tmp', `fairlab-diagnostic-hosts-${process.pid}.json`);
const token = 'endpoint-test-token-which-is-long-enough';
function request(method, pathname, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : '';
    const req = http.request({ hostname: '127.0.0.1', port, path: pathname, method, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), ...headers } }, res => {
      let text = ''; res.on('data', c => { text += c; }); res.on('end', () => {
        let parsed = {}; try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = { raw: text }; }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject); req.end(payload);
  });
}
async function waitForServer() { for (let i = 0; i < 50; i++) { try { if ((await request('GET', '/health')).status === 200) return; } catch {} await new Promise(r => setTimeout(r, 100)); } throw new Error('server did not start'); }

(async () => {
  fs.writeFileSync(hostFile, JSON.stringify(Array.from({ length: 14 }, (_, index) => ({ ip: index === 1 ? '127.0.0.1' : `100.64.0.${index + 1}`, user: 'diagnostic' }))), { mode: 0o600 });
  const child = spawn(process.execPath, ['backend/server.js'], { cwd: path.resolve(__dirname, '..'), stdio: 'ignore', env: { ...process.env, PORT: String(port), FAIRLAB_DB_PATH: dbPath, ENDPOINT_TOKENS_JSON: JSON.stringify({ 'L106-PC-01': token, 'L106-PC-03': token }), FAIRLAB_DIAGNOSTIC_HOSTS_FILE: hostFile, FAIRLAB_DIAGNOSTIC_SSH_KEY: '', JWT_SECRET: 'jwt-test-secret-that-is-at-least-16', HMAC_SECRET: 'hmac-test-secret-that-is-at-least-16', NODE_ENV: 'test' } });
  try {
    await waitForServer();
    let diagnostic = await request('GET', '/api/v2/remote-diagnostics/hosts');
    assert.equal(diagnostic.status, 401, 'diagnostic host inventory requires authentication');
    diagnostic = await request('GET', '/api/v2/remote-diagnostics/hosts', null, { 'x-user-id': 'usr-admin-sharma' });
    assert.equal(diagnostic.body.hosts.length, 13, 'only configured Tailscale hosts are exposed');
    assert.equal(diagnostic.body.hosts[0], 'L106-PC-01');
    assert.equal(diagnostic.body.hosts.at(-1), 'L106-PC-14', 'fourteenth entry maps to Block A PC-14');
    diagnostic = await request('GET', '/api/v2/remote-diagnostics/L106-PC-01/nvidia-smi', null, { 'x-user-id': 'usr-admin-sharma' });
    assert.equal(diagnostic.status, 503, 'missing server key fails closed');
    diagnostic = await request('GET', '/api/v2/remote-diagnostics/L106-PC-01/w', null, { 'x-user-id': 'usr-admin-sharma' });
    assert.equal(diagnostic.status, 503, 'user-session command also requires server key');
    diagnostic = await request('GET', '/api/v2/remote-diagnostics/L106-PC-01/who', null, { 'x-user-id': 'usr-admin-sharma' });
    assert.equal(diagnostic.status, 503, 'who also requires server key');
    diagnostic = await request('GET', '/api/v2/remote-diagnostics/L106-PC-01/cat', null, { 'x-user-id': 'usr-admin-sharma' });
    assert.equal(diagnostic.status, 404, 'arbitrary remote commands are rejected');
    diagnostic = await request('GET', '/api/v2/remote-diagnostics/L106-PC-02/nvidia-smi', null, { 'x-user-id': 'usr-admin-sharma' });
    assert.equal(diagnostic.status, 404, 'unconfigured host cannot be targeted');
    const register = { workstationId: 'L106-PC-01', hostname: 'l106-pc-01', os: { distribution: 'ubuntu', version: '24.04', kernel: '6.8.0-test' }, agent: { version: '1.0.0', capabilities: ['hardware_inventory', 'usb_events'] } };
    let r = await request('POST', '/api/v2/endpoints/register', register, { 'x-endpoint-token': token }); assert.equal(r.status, 201);
    r = await request('POST', '/api/v2/endpoints/heartbeat', { workstationId: 'L106-PC-01', agentVersion: '1.0.0', osVersion: '24.04', agentStatus: 'HEALTHY', capabilities: ['hardware_inventory'] }, { 'x-endpoint-token': token }); assert.equal(r.status, 200);
    r = await request('POST', '/api/v2/endpoints/L106-PC-01/inventory', { observation: { gpu: { pci: '10de:1eb8', model: 'NVIDIA' }, serial: 'pc-01' } }, { 'x-endpoint-token': token }); assert.equal(r.status, 201); assert.equal(r.body.inventoryState, 'UNKNOWN'); const observationId = r.body.observationId;
    // Dev-mode administrator identity remains available to the existing test harness.
    r = await request('POST', '/api/v2/endpoints/L106-PC-01/inventory/approve', { observationId }, { 'x-user-id': 'usr-admin-sharma' }); assert.equal(r.status, 200);
    r = await request('POST', '/api/v2/endpoints/L106-PC-01/inventory', { observation: { gpu: { pci: '10de:1eb8', model: 'NVIDIA' }, serial: 'pc-01' } }, { 'x-endpoint-token': token }); assert.equal(r.body.inventoryState, 'EXPECTED');
    r = await request('POST', '/api/v2/endpoints/L106-PC-01/inventory', { observation: { gpu: null, serial: 'pc-01' } }, { 'x-endpoint-token': token }); assert.equal(r.status, 201); assert.equal(r.body.inventoryState, 'CHANGED'); assert.ok(r.body.incidentId);
    const event = { eventId: 'event-test-001', eventType: 'USB_ADDED', severity: 'MEDIUM', occurredAt: new Date().toISOString(), evidence: { vid: '1234' } };
    assert.equal((await request('POST', '/api/v2/endpoints/L106-PC-01/events', event, { 'x-endpoint-token': token })).status, 202);
    assert.equal((await request('POST', '/api/v2/endpoints/L106-PC-01/events', event, { 'x-endpoint-token': token })).status, 202);
    assert.equal((await request('POST', '/api/v2/endpoints/heartbeat', { workstationId: 'L106-PC-02', agentVersion: '1', osVersion: '24.04', agentStatus: 'HEALTHY', capabilities: [] }, { 'x-endpoint-token': token })).status, 503);
    assert.equal((await request('GET', '/api/v2/endpoints')).status, 401);
    // Spoofing: PC-01's credential + body workstationId must not write to PC-02's URL
    r = await request('POST', '/api/v2/endpoints/L106-PC-02/inventory', { workstationId: 'L106-PC-01', observation: { gpu: 'forged' } }, { 'x-endpoint-token': token });
    assert.equal(r.status, 403, 'cross-workstation inventory spoof must be rejected');
    r = await request('POST', '/api/v2/endpoints/L106-PC-02/events', { ...event, eventId: 'event-spoof-01', workstationId: 'L106-PC-01' }, { 'x-endpoint-token': token });
    assert.equal(r.status, 403, 'cross-workstation event spoof must be rejected');
    r = await request('GET', '/api/v2/endpoints', null, { 'x-user-id': 'usr-admin-sharma' });
    assert.equal(r.status, 200);
    const managedEndpoint = r.body.endpoints.find(endpoint => endpoint.workstation_id === 'L106-PC-01');
    assert.ok(managedEndpoint);
    assert.equal(managedEndpoint.inventory_state, 'CHANGED');
    assert.equal(managedEndpoint.open_incident_count, 1);
    assert.equal(managedEndpoint.events_24h_count, 1);
    assert.equal(typeof managedEndpoint.booked_minutes_today, 'number');
    console.log('PASS: Phase 3 endpoint pilot acceptance tests');

    // ---------------------------------------------------------------------
    // Phase 6: GPU analytics + USB device tracking + targeted theft/tamper signals
    // ---------------------------------------------------------------------
    const WS = 'L106-PC-03';
    const et = { 'x-endpoint-token': token };
    const adminH = { 'x-user-id': 'usr-admin-sharma' };
    await request('POST', '/api/v2/endpoints/register', { workstationId: WS, hostname: 'l106-pc-03', os: { distribution: 'ubuntu', version: '24.04', kernel: '6.8.0-test' }, agent: { version: '1.0.0', capabilities: ['hardware_inventory'] } }, et);

    const gpuUuid = 'GPU-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const baselineObs = {
      cpu_model: 'Intel Core i9-14900K',
      gpu_telemetry: [`0, NVIDIA RTX 4090, ${gpuUuid}, 15, 2048, 24564, 41`],
      usb_devices: [
        'Bus 001 Device 002: ID 046d:c52b Logitech, Inc. Unifying Receiver',
        'Bus 001 Device 003: ID 413c:2113 Dell KB216 Wired Keyboard'
      ]
    };
    r = await request('POST', `/api/v2/endpoints/${WS}/inventory`, { observation: baselineObs }, et);
    assert.equal(r.status, 201); assert.equal(r.body.gpuCount, 1, 'baseline GPU telemetry parsed');
    const baseObsId = r.body.observationId;
    r = await request('POST', `/api/v2/endpoints/${WS}/inventory/approve`, { observationId: baseObsId }, adminH);
    assert.equal(r.status, 200); assert.ok(r.body.baselineDeviceCount >= 3, 'baseline device set snapshotted (GPU + 2 USB)');

    // Per-system GPU analytics reflect the latest sample.
    r = await request('GET', `/api/v2/endpoints/${WS}/gpu`, null, adminH);
    assert.equal(r.status, 200); assert.equal(r.body.gpus.length, 1);
    assert.equal(r.body.gpus[0].uuid, gpuUuid); assert.equal(r.body.gpus[0].temperatureC, 41);

    // Fleet analytics aggregate across reporting workstations.
    r = await request('GET', '/api/v2/endpoints/gpu-analytics', null, adminH);
    assert.equal(r.status, 200); assert.ok(r.body.gpuCount >= 1);
    assert.ok(r.body.fleet.avgTemperatureC != null, 'fleet avg temperature computed');

    // THEFT: GPU removed + mouse swapped. Expect a CRITICAL GPU incident and peripheral events.
    const tamperObs = {
      cpu_model: 'Intel Core i9-14900K',
      gpu_telemetry: [],
      usb_devices: [
        'Bus 001 Device 004: ID 1a2b:3c4d Generic Different Mouse',
        'Bus 001 Device 003: ID 413c:2113 Dell KB216 Wired Keyboard'
      ]
    };
    r = await request('POST', `/api/v2/endpoints/${WS}/inventory`, { observation: tamperObs }, et);
    assert.equal(r.status, 201);
    assert.equal(r.body.inventoryState, 'CHANGED');
    assert.ok(r.body.signals.some(s => s.severity === 'CRITICAL' && /GPU/i.test(s.title)), 'GPU removal raises a CRITICAL incident');
    assert.ok(r.body.eventIds.length >= 1, 'peripheral change emits endpoint events');

    // Device inventory marks the removed GPU + receiver MISSING and the new mouse UNEXPECTED.
    r = await request('GET', `/api/v2/endpoints/${WS}/devices`, null, adminH);
    assert.equal(r.status, 200);
    assert.ok(r.body.devices.some(d => d.status === 'MISSING'), 'baseline device now MISSING');
    assert.ok(r.body.devices.some(d => d.status === 'UNEXPECTED'), 'new peripheral flagged UNEXPECTED');
    console.log('PASS: Phase 6 GPU analytics, USB tracking & theft/tamper integrity tests');
  } finally { child.kill('SIGTERM'); fs.rmSync(hostFile, { force: true }); fs.rmSync(dbPath, { force: true }); fs.rmSync(`${dbPath}-wal`, { force: true }); fs.rmSync(`${dbPath}-shm`, { force: true }); }
})().catch(err => { console.error(err); process.exit(1); });
