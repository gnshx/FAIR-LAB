const express = require('express');
const crypto = require('crypto');
const { z } = require('../middleware/validation');
const { getDb } = require('../db/database');
const { requireAdmin } = require('../middleware/auth');

const router = express.Router();
const capabilities = z.array(z.string().min(1).max(64)).max(32);
const registerSchema = z.object({
  workstationId: z.string().regex(/^L106-PC-\d{2}$/), hostname: z.string().min(1).max(128),
  os: z.object({ distribution: z.literal('ubuntu'), version: z.enum(['24.04', '26.04']), kernel: z.string().max(128).optional() }),
  agent: z.object({ version: z.string().max(32), capabilities })
});
const heartbeatSchema = z.object({
  workstationId: z.string().regex(/^L106-PC-\d{2}$/), agentVersion: z.string().max(32),
  osVersion: z.enum(['24.04', '26.04']), agentStatus: z.enum(['HEALTHY', 'DEGRADED', 'UNKNOWN']), capabilities
});
const inventorySchema = z.object({ observation: z.record(z.string(), z.unknown()), observedAt: z.string().datetime().optional() });
const eventSchema = z.object({
  eventId: z.string().min(8).max(128), eventType: z.string().min(1).max(64),
  severity: z.enum(['INFO', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL']), occurredAt: z.string().datetime(),
  evidence: z.record(z.string(), z.unknown()).default({})
});

function configuredTokenFor(id) { try { return JSON.parse(process.env.ENDPOINT_TOKENS_JSON || '{}')[id]; } catch { return undefined; } }
function authenticateEndpoint(req, res, next) {
  // Heartbeats carry the asserted identity in the body; prefer it over any
  // inherited Express route parameter so one endpoint cannot borrow another's
  // credential by changing a URL segment.
  const id = req.body?.workstationId || req.params.id;
  const expected = configuredTokenFor(id) || (req.path === '/register' ? process.env.ENDPOINT_REGISTRATION_TOKEN : undefined);
  if (!expected) return res.status(503).json({ error: 'Endpoint credentials are not configured for this workstation' });
  const received = Buffer.from(String(req.headers['x-endpoint-token'] || '')), configured = Buffer.from(expected);
  if (received.length !== configured.length || !crypto.timingSafeEqual(received, configured)) return res.status(401).json({ error: 'Invalid endpoint credentials' });
  req.endpointId = id;
  next();
}
function parseJson(value) { try { return typeof value === 'string' ? JSON.parse(value) : value; } catch { return value; } }
function hasChanged(a, b) { return JSON.stringify(a) !== JSON.stringify(b); }

router.post('/register', authenticateEndpoint, async (req, res, next) => {
  try {
    const parsed = registerSchema.safeParse(req.body); if (!parsed.success) return res.status(400).json({ error: 'Invalid registration payload', details: parsed.error.issues });
    const d = parsed.data, now = new Date().toISOString();
    await getDb().prepare(`INSERT INTO workstation_agents (workstation_id, hostname, os_distribution, os_version, kernel, agent_version, capabilities, status, last_seen_at, registered_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING_POLICY', ?, ?, ?) ON CONFLICT(workstation_id) DO UPDATE SET hostname=excluded.hostname, os_distribution=excluded.os_distribution, os_version=excluded.os_version, kernel=excluded.kernel, agent_version=excluded.agent_version, capabilities=excluded.capabilities, last_seen_at=excluded.last_seen_at, updated_at=excluded.updated_at`)
      .run([d.workstationId, d.hostname, d.os.distribution, d.os.version, d.os.kernel || null, d.agent.version, JSON.stringify(d.agent.capabilities), now, now, now]);
    res.status(201).json({ workstationId: d.workstationId, registeredAt: now, status: 'PENDING_POLICY' });
  } catch (err) { next(err); }
});

router.post('/heartbeat', authenticateEndpoint, async (req, res, next) => {
  try {
    const parsed = heartbeatSchema.safeParse(req.body); if (!parsed.success) return res.status(400).json({ error: 'Invalid heartbeat payload', details: parsed.error.issues });
    const d = parsed.data, now = new Date().toISOString();
    const result = await getDb().prepare('UPDATE workstation_agents SET agent_version=?, os_version=?, agent_status=?, capabilities=?, last_seen_at=?, status=?, updated_at=? WHERE workstation_id=?')
      .run([d.agentVersion, d.osVersion, d.agentStatus, JSON.stringify(d.capabilities), now, d.agentStatus === 'HEALTHY' ? 'ACTIVE' : 'DEGRADED', now, d.workstationId]);
    if (!result.changes) return res.status(404).json({ error: 'Workstation is not registered' });
    res.json({ workstationId: d.workstationId, acceptedAt: now });
  } catch (err) { next(err); }
});

router.post('/:id/inventory', authenticateEndpoint, async (req, res, next) => {
  try {
    const parsed = inventorySchema.safeParse(req.body); if (!parsed.success) return res.status(400).json({ error: 'Invalid inventory payload', details: parsed.error.issues });
    const db = getDb(), id = req.params.id, now = parsed.data.observedAt || new Date().toISOString();
    if (!await db.prepare('SELECT workstation_id FROM workstation_agents WHERE workstation_id=?').get([id])) return res.status(404).json({ error: 'Workstation is not registered' });
    const observationId = `obs-${crypto.randomUUID()}`;
    await db.prepare("INSERT INTO hardware_observations (observation_id, workstation_id, observation_type, observed_data, observed_at, source) VALUES (?, ?, 'FULL_INVENTORY', ?, ?, 'ENDPOINT_AGENT')").run([observationId, id, JSON.stringify(parsed.data.observation), now]);
    const baseline = await db.prepare('SELECT o.observed_data FROM hardware_baselines b JOIN hardware_observations o ON o.observation_id=b.observation_id WHERE b.workstation_id=?').get([id]);
    let incidentId = null;
    if (baseline && hasChanged(parseJson(baseline.observed_data), parsed.data.observation)) {
      incidentId = `inc-${crypto.randomUUID()}`;
      await db.prepare("INSERT INTO incidents (incident_id, workstation_id, severity, title, status, description, baseline_observation, observed_observation, created_at) VALUES (?, ?, 'HIGH', 'Hardware inventory differs from approved baseline', 'OPEN', 'Automatic comparison alert; requires human investigation.', ?, ?, ?)")
        .run([incidentId, id, JSON.stringify(parseJson(baseline.observed_data)), JSON.stringify(parsed.data.observation), now]);
    }
    res.status(201).json({ observationId, workstationId: id, observedAt: now, inventoryState: baseline ? (incidentId ? 'CHANGED' : 'EXPECTED') : 'UNKNOWN', incidentId });
  } catch (err) { next(err); }
});

router.post('/:id/events', authenticateEndpoint, async (req, res, next) => {
  try {
    const parsed = eventSchema.safeParse(req.body); if (!parsed.success) return res.status(400).json({ error: 'Invalid event payload', details: parsed.error.issues });
    const d = parsed.data;
    await getDb().prepare('INSERT INTO endpoint_events (event_id, workstation_id, event_type, severity, occurred_at, evidence) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(event_id) DO NOTHING').run([d.eventId, req.params.id, d.eventType, d.severity, d.occurredAt, JSON.stringify(d.evidence)]);
    res.status(202).json({ eventId: d.eventId, accepted: true });
  } catch (err) { next(err); }
});

router.get('/:id', requireAdmin, async (req, res, next) => {
  try { const endpoint = await getDb().prepare('SELECT * FROM workstation_agents WHERE workstation_id=?').get([req.params.id]); if (!endpoint) return res.status(404).json({ error: 'Endpoint not found' }); endpoint.capabilities = parseJson(endpoint.capabilities); res.json(endpoint); } catch (err) { next(err); }
});
router.get('/:id/inventory', requireAdmin, async (req, res, next) => {
  try { const rows = await getDb().prepare('SELECT * FROM hardware_observations WHERE workstation_id=? ORDER BY observed_at DESC LIMIT 50').all([req.params.id]); res.json(rows.map(row => ({ ...row, observed_data: parseJson(row.observed_data) }))); } catch (err) { next(err); }
});
router.post('/:id/inventory/approve', requireAdmin, async (req, res, next) => {
  try {
    const observationId = String(req.body?.observationId || ''); const db = getDb();
    if (!await db.prepare('SELECT observation_id FROM hardware_observations WHERE observation_id=? AND workstation_id=?').get([observationId, req.params.id])) return res.status(404).json({ error: 'Inventory observation not found' });
    const now = new Date().toISOString();
    await db.prepare('INSERT INTO hardware_baselines (workstation_id, observation_id, approved_by, approved_at) VALUES (?, ?, ?, ?) ON CONFLICT(workstation_id) DO UPDATE SET observation_id=excluded.observation_id, approved_by=excluded.approved_by, approved_at=excluded.approved_at').run([req.params.id, observationId, req.user.user_id, now]);
    res.json({ workstationId: req.params.id, observationId, approvedAt: now });
  } catch (err) { next(err); }
});
module.exports = router;
