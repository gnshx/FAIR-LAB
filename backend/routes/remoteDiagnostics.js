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

router.get('/hosts', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ hosts: Object.keys(hosts()) });
});

router.get('/:id/:command', createRateLimiter({ windowMs: 60000, maxRequests: 30 }), (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const command = req.params.command;
  if (!['nvidia-smi', 'w', 'who'].includes(command)) return res.status(404).json({ error: 'Diagnostic command unavailable' });
  const host = hosts()[req.params.id];
  if (!host) return res.status(404).json({ error: 'No diagnostic host configured for this workstation' });
  const key = process.env.FAIRLAB_DIAGNOSTIC_SSH_KEY;
  if (!key || !key.startsWith('/') || /[\r\n\0]/.test(key)) {
    return res.status(503).json({ error: 'Server SSH key is not configured' });
  }
  const bridgeIp = process.env.FAIRLAB_DIAGNOSTIC_BRIDGE_IP;
  const bridgeUser = process.env.FAIRLAB_DIAGNOSTIC_BRIDGE_USER;
  if (bridgeIp && (net.isIP(bridgeIp) !== 4 || !/^10\./.test(bridgeIp) || !/^[a-z_][a-z0-9_-]{0,31}$/.test(bridgeUser || ''))) {
    return res.status(503).json({ error: 'Diagnostic bridge is misconfigured' });
  }
  const args = ['-F', '/dev/null', '-i', key, '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes',
    '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=5', '-o', 'ConnectionAttempts=1',
    '-o', 'NumberOfPasswordPrompts=0', '-o', 'LogLevel=ERROR', '--',
    bridgeIp ? `${bridgeUser}@${bridgeIp}` : `${host.user}@${host.ip}`,
    bridgeIp ? `${req.params.id} ${command}` : command];
  const child = spawn('ssh', args, { stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME || '/nonexistent' } });
  let output = '';
  let tooLarge = false;
  const timer = setTimeout(() => child.kill('SIGKILL'), 12000);
  child.stdout.on('data', chunk => {
    output += chunk.toString('utf8');
    if (output.length > 32768) { tooLarge = true; child.kill('SIGKILL'); }
  });
  child.stderr.on('data', () => {}); // SSH errors can contain local paths or host details.
  child.on('error', () => {
    clearTimeout(timer);
    if (!res.headersSent) res.status(502).json({ error: 'SSH diagnostic could not start' });
  });
  child.on('close', code => {
    clearTimeout(timer);
    if (res.headersSent) return;
    if (tooLarge) return res.status(502).json({ error: 'Diagnostic output exceeded limit' });
    if (code !== 0) return res.status(502).json({ error: 'Diagnostic unavailable; check host reachability, key and host trust' });
    const wCount = command === 'w' ? output.match(/\b(\d+)\s+users?\b/) : null;
    const whoUsers = command === 'who' ? new Set(output.split('\n').filter(Boolean).map(line => line.trim().split(/\s+/)[0])) : null;
    const userCount = wCount ? Number(wCount[1]) : whoUsers ? whoUsers.size : null;
    res.json({ workstationId: req.params.id, command, checkedAt: new Date().toISOString(), userCount, output });
  });
});

module.exports = router;
