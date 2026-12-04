const express = require('express');
const { spawn } = require('child_process');
const net = require('net');
const fs = require('fs');
const { requireAdmin, createRateLimiter } = require('../middleware/auth');

const router = express.Router();
router.use(requireAdmin);

function hosts() {
  let configured;
  try {
    const file = process.env.FAIRLAB_DIAGNOSTIC_HOSTS_FILE;
    if (file) {
      if (!file.startsWith('/') || fs.statSync(file).size > 16384) return {};
      configured = JSON.parse(fs.readFileSync(file, 'utf8'));
    } else {
      configured = JSON.parse(process.env.FAIRLAB_DIAGNOSTIC_HOSTS_JSON || process.env.FAIRLAB_BLOCK_A_HOSTS_JSON || '{}');
    }
  }
  catch { return {}; }
  // An ordered array maps to the first Block A row, then the next four seats.
  if (Array.isArray(configured)) {
    if (configured.length > 14) return {};
    configured = Object.fromEntries(configured.map((host, index) => [`L106-PC-${String(index + 1).padStart(2, '0')}`, host]));
  }
  if (!configured || typeof configured !== 'object') return {};
  return Object.fromEntries(Object.entries(configured).filter(([id, host]) =>
    /^L106-PC-\d{2}$/.test(id) && typeof host === 'object' &&
    net.isIP(host.ip) === 4 && /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host.ip) &&
    /^[a-z_][a-z0-9_-]{0,31}$/.test(host.user || '')
  ));
}

function getBridgeConfig() {
  const key = process.env.FAIRLAB_DIAGNOSTIC_SSH_KEY;
  if (!key || !key.startsWith('/') || /[\r\n\0]/.test(key)) {
    return { errorStatus: 503, error: 'Server SSH key is not configured', code: 'DIAGNOSTIC_SSH_KEY_UNCONFIGURED' };
  }
  const bridgeIp = process.env.FAIRLAB_DIAGNOSTIC_BRIDGE_IP;
  const bridgeUser = process.env.FAIRLAB_DIAGNOSTIC_BRIDGE_USER;
  if (bridgeIp && (net.isIP(bridgeIp) !== 4 || !/^10\./.test(bridgeIp) || !/^[a-z_][a-z0-9_-]{0,31}$/.test(bridgeUser || ''))) {
    return { errorStatus: 503, error: 'Diagnostic bridge is misconfigured', code: 'DIAGNOSTIC_BRIDGE_MISCONFIGURED' };
  }
  return { key, bridgeIp, bridgeUser };
}

function buildSshArgs(id, host, command, cfg, connectTimeout = 5) {
  return [
    '-F', '/dev/null', '-i', cfg.key, '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes',
    '-o', 'StrictHostKeyChecking=yes', '-o', `ConnectTimeout=${connectTimeout}`, '-o', 'ConnectionAttempts=1',
    '-o', 'NumberOfPasswordPrompts=0', '-o', 'LogLevel=ERROR', '--',
    cfg.bridgeIp ? `${cfg.bridgeUser}@${cfg.bridgeIp}` : `${host.user}@${host.ip}`,
    cfg.bridgeIp ? `${id} ${command}` : command
  ];
}

const PROBE_CACHE_TTL_MS = 15000;
let cachedProbe = null;
let inFlightProbe = null;

function probeSingleHost(id, host, cfg) {
  return new Promise((resolve) => {
    const args = buildSshArgs(id, host, 'who', cfg, 3);
    const child = spawn('ssh', args, {
      stdio: ['ignore', 'ignore', 'ignore'],
      env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME || '/nonexistent' }
    });
    let done = false;
    const finish = (reachable) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve([id, reachable ? 'reachable' : 'unreachable']);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(false);
    }, 5000);
    child.on('error', () => finish(false));
    child.on('close', (code) => finish(code === 0));
  });
}

async function probeAllHosts({ force = false } = {}) {
  const configured = hosts();
  const hostIds = Object.keys(configured);
  if (!force && cachedProbe && (Date.now() - cachedProbe.ts) < PROBE_CACHE_TTL_MS) {
    return cachedProbe.result;
  }
  if (inFlightProbe) return inFlightProbe;
  const cfg = getBridgeConfig();
  if (cfg.error) {
    return { hosts: hostIds, reachable: [], statusByHost: {}, checkedAt: null };
  }
  inFlightProbe = (async () => {
    const pairs = await Promise.all(hostIds.map((id) => probeSingleHost(id, configured[id], cfg)));
    const statusByHost = Object.fromEntries(pairs);
    const reachable = pairs.filter(([, status]) => status === 'reachable').map(([id]) => id);
    const result = { hosts: hostIds, reachable, statusByHost, checkedAt: new Date().toISOString() };
    cachedProbe = { ts: Date.now(), result };
    return result;
  })();
  try {
    return await inFlightProbe;
  } finally {
    inFlightProbe = null;
  }
}

router.get('/hosts', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.query.probe === '1') {
    const result = await probeAllHosts({ force: req.query.refresh === '1' });
    return res.json(result);
  }
  const hostIds = Object.keys(hosts());
  if (cachedProbe && (Date.now() - cachedProbe.ts) < PROBE_CACHE_TTL_MS) {
    return res.json({ ...cachedProbe.result, hosts: hostIds });
  }
  res.json({ hosts: hostIds });
});

router.get('/:id/:command', createRateLimiter({ windowMs: 60000, maxRequests: 45 }), (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const command = req.params.command;
  if (!['nvidia-smi', 'w', 'who'].includes(command)) {
    return res.status(404).json({ error: 'Diagnostic command unavailable', code: 'DIAGNOSTIC_COMMAND_UNAVAILABLE' });
  }
  const host = hosts()[req.params.id];
  if (!host) {
    return res.status(404).json({ error: 'No diagnostic host configured for this workstation', code: 'DIAGNOSTIC_HOST_NOT_FOUND' });
  }
  const cfg = getBridgeConfig();
  if (cfg.error) {
    return res.status(cfg.errorStatus).json({ error: cfg.error, code: cfg.code });
  }
  const args = buildSshArgs(req.params.id, host, command, cfg, 5);
  const child = spawn('ssh', args, { stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME || '/nonexistent' } });
  let output = '';
  let tooLarge = false;
  let timedOut = false;
  let settled = false;
  const finish = (fn) => {
    if (settled || res.headersSent) return;
    settled = true;
    clearTimeout(timer);
    fn();
  };
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill('SIGKILL');
  }, 12000);
  child.stdout.on('data', chunk => {
    output += chunk.toString('utf8');
    if (output.length > 32768) { tooLarge = true; child.kill('SIGKILL'); }
  });
  child.stderr.on('data', () => {}); // SSH errors can contain local paths or host details.
  child.on('error', () => {
    finish(() => res.status(502).json({ error: 'SSH diagnostic could not start', code: 'DIAGNOSTIC_SPAWN_ERROR' }));
  });
  child.on('close', code => {
    finish(() => {
      if (tooLarge) return res.status(502).json({ error: 'Diagnostic output exceeded limit', code: 'DIAGNOSTIC_OUTPUT_LIMIT' });
      if (timedOut) return res.status(504).json({ error: 'Diagnostic command timed out', code: 'DIAGNOSTIC_TIMEOUT' });
      if (code === 255) {
        return res.status(502).json({
          error: 'Diagnostic transport failed; check host reachability, key and host trust',
          code: 'DIAGNOSTIC_SSH_TRANSPORT_ERROR'
        });
      }
      if (code !== 0) {
        return res.status(502).json({
          error: 'Diagnostic command failed on target workstation',
          code: 'DIAGNOSTIC_COMMAND_FAILED'
        });
      }
      const wCount = command === 'w' ? output.match(/\b(\d+)\s+users?\b/) : null;
      const whoUsers = command === 'who' ? new Set(output.split('\n').filter(Boolean).map(line => line.trim().split(/\s+/)[0])) : null;
      const userCount = wCount ? Number(wCount[1]) : whoUsers ? whoUsers.size : null;
      res.json({ workstationId: req.params.id, command, checkedAt: new Date().toISOString(), userCount, output });
    });
  });
});

router.probeAllHosts = probeAllHosts;
module.exports = router;
