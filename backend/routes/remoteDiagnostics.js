const express = require('express');
const { spawn } = require('child_process');
const net = require('net');
const { requireAdmin, createRateLimiter } = require('../middleware/auth');

const router = express.Router();
router.use(requireAdmin);

function hosts() {
  let configured;
  try { configured = JSON.parse(process.env.FAIRLAB_DIAGNOSTIC_HOSTS_JSON || '{}'); }
  catch { return {}; }
  if (!configured || typeof configured !== 'object' || Array.isArray(configured)) return {};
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

router.get('/:id/nvidia-smi', createRateLimiter({ windowMs: 60000, maxRequests: 12 }), (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const host = hosts()[req.params.id];
  if (!host) return res.status(404).json({ error: 'No diagnostic host configured for this workstation' });
  const key = process.env.FAIRLAB_DIAGNOSTIC_SSH_KEY;
  if (!key || !key.startsWith('/') || /[\r\n\0]/.test(key)) {
    return res.status(503).json({ error: 'Server SSH key is not configured' });
  }
  const args = ['-F', '/dev/null', '-i', key, '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes',
    '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=5', '-o', 'ConnectionAttempts=1',
    '-o', 'NumberOfPasswordPrompts=0', '-o', 'LogLevel=ERROR', '--', `${host.user}@${host.ip}`, 'nvidia-smi'];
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
    res.json({ workstationId: req.params.id, command: 'nvidia-smi', checkedAt: new Date().toISOString(), output });
  });
});

module.exports = router;
