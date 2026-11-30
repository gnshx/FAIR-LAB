const express = require('express');
const crypto = require('crypto');
const { z } = require('../middleware/validation');
const { getDb } = require('../db/database');
const { requireAdmin } = require('../middleware/auth');
const { getTodayDateString } = require('../db/seed');
const { ingestObservation, markBaselineDevices } = require('../services/hardwareIntegrityService');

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
  // On /:id routes the URL segment is what gets written, so the credential must be
  // checked against it; a body workstationId that disagrees is a spoofing attempt.
  const bodyId = typeof req.body?.workstationId === 'string' ? req.body.workstationId : undefined;
  if (req.params.id && bodyId !== undefined && bodyId !== req.params.id) {
    return res.status(403).json({ error: 'Workstation identity mismatch' });
  }
  const id = req.params.id || bodyId;
  if (typeof id !== 'string' || !id) return res.status(400).json({ error: 'workstationId is required' });
  const perDevice = configuredTokenFor(id);
  const expected = perDevice || (req.path === '/register' ? process.env.ENDPOINT_REGISTRATION_TOKEN : undefined);
  if (!expected || typeof expected !== 'string') return res.status(503).json({ error: 'Endpoint credentials are not configured for this workstation' });
  const received = Buffer.from(String(req.headers['x-endpoint-token'] || '')), configured = Buffer.from(expected);
  if (received.length !== configured.length || !crypto.timingSafeEqual(received, configured)) return res.status(401).json({ error: 'Invalid endpoint credentials' });
  req.endpointId = id;
  req.endpointAuthKind = perDevice ? 'DEVICE' : 'SHARED_REGISTRATION';
  next();
}
function parseJson(value) { try { return typeof value === 'string' ? JSON.parse(value) : value; } catch { return value; } }
function hasChanged(a, b) { return JSON.stringify(a) !== JSON.stringify(b); }

router.post('/register', authenticateEndpoint, async (req, res, next) => {
  try {
    const parsed = registerSchema.safeParse(req.body); if (!parsed.success) return res.status(400).json({ error: 'Invalid registration payload', details: parsed.error.issues });
    const d = parsed.data, now = new Date().toISOString();
    // The shared bootstrap token may enrol new workstations but must not re-point an
    // already-registered one (that would let any enrolled host impersonate another).
    if (req.endpointAuthKind !== 'DEVICE' && await getDb().prepare('SELECT workstation_id FROM workstation_agents WHERE workstation_id=?').get([d.workstationId])) {
      return res.status(409).json({ error: 'Workstation already registered; re-registration requires its per-device credential' });
    }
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
    const baselineObs = baseline ? parseJson(baseline.observed_data) : null;

    // Record GPU telemetry + device inventory and compute targeted integrity signals
    // (GPU removal/theft, peripheral swap) in place of a single generic diff alert.
    const ingest = ingestObservation(db, id, parsed.data.observation, baselineObs, now);

    let incidentId = ingest.created.incidentIds[0] || null;
    // Fallback: a change not captured by a targeted signal (e.g. CPU/kernel) still files one generic incident.
    if (baselineObs && !ingest.signals.length && hasChanged(baselineObs, parsed.data.observation)) {
      incidentId = `inc-${crypto.randomUUID()}`;
      await db.prepare("INSERT INTO incidents (incident_id, workstation_id, severity, title, status, description, baseline_observation, observed_observation, created_at) VALUES (?, ?, 'HIGH', 'Hardware inventory differs from approved baseline', 'OPEN', 'Automatic comparison alert; requires human investigation.', ?, ?, ?)")
        .run([incidentId, id, JSON.stringify(baselineObs), JSON.stringify(parsed.data.observation), now]);
    }
    const changed = Boolean(incidentId) || ingest.signals.length > 0;
    res.status(201).json({
      observationId, workstationId: id, observedAt: now,
      inventoryState: baseline ? (changed ? 'CHANGED' : 'EXPECTED') : 'UNKNOWN',
      incidentId,
      gpuCount: ingest.facts.gpus.length,
      signals: ingest.signals.map(s => ({ kind: s.kind, severity: s.severity, title: s.title })),
      incidentIds: ingest.created.incidentIds,
      eventIds: ingest.created.eventIds
    });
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

router.get('/', requireAdmin, async (req, res, next) => {
  try {
    const db = getDb();
    const now = new Date();
    const eventsSince = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
    const today = getTodayDateString();
    const rows = await db.prepare(`
      SELECT wa.*, w.status AS workstation_status, w.current_user_id,
             latest.observation_id AS latest_observation_id,
             latest.observed_data AS latest_inventory,
             baseline.observation_id AS baseline_observation_id,
             baseline.approved_at AS baseline_approved_at,
             (SELECT COUNT(*) FROM incidents i
              WHERE i.workstation_id = wa.workstation_id AND i.status = 'OPEN') AS open_incident_count,
             (SELECT COUNT(*) FROM endpoint_events e
              WHERE e.workstation_id = wa.workstation_id AND e.occurred_at >= ?) AS events_24h_count,
             (SELECT COUNT(*) FROM bookings b
              WHERE b.machine_id = wa.workstation_id AND b.booking_date = ?
                AND b.status IN ('CONFIRMED', 'CHECKED_IN', 'COMPLETED')) AS sessions_today,
             (SELECT COALESCE(SUM(b.duration_minutes), 0) FROM bookings b
              WHERE b.machine_id = wa.workstation_id AND b.booking_date = ?
                AND b.status IN ('CONFIRMED', 'CHECKED_IN', 'COMPLETED')) AS booked_minutes_today
      FROM workstation_agents wa
      LEFT JOIN workstations w ON w.machine_id = wa.workstation_id
      LEFT JOIN hardware_observations latest ON latest.observation_id = (
        SELECT o.observation_id FROM hardware_observations o
        WHERE o.workstation_id = wa.workstation_id
        ORDER BY o.observed_at DESC LIMIT 1
      )
      LEFT JOIN hardware_baselines baseline ON baseline.workstation_id = wa.workstation_id
      ORDER BY wa.workstation_id
    `).all([eventsSince, today, today]);

    const endpoints = rows.map(row => {
      const latestInventory = parseJson(row.latest_inventory);
      const baselineInventory = row.baseline_observation_id
        ? db.prepare('SELECT observed_data FROM hardware_observations WHERE observation_id=?').get([row.baseline_observation_id])
        : null;
      const baselineData = baselineInventory ? parseJson(baselineInventory.observed_data) : null;
      const inventoryState = !row.latest_observation_id
        ? 'NO_INVENTORY'
        : !baselineData
          ? 'UNBASELINED'
          : hasChanged(baselineData, latestInventory) ? 'CHANGED' : 'MATCH';

      return {
        ...row,
        capabilities: parseJson(row.capabilities) || [],
        latest_inventory: latestInventory,
        open_incident_count: Number(row.open_incident_count) || 0,
        events_24h_count: Number(row.events_24h_count) || 0,
        sessions_today: Number(row.sessions_today) || 0,
        booked_minutes_today: Number(row.booked_minutes_today) || 0,
        inventory_state: inventoryState
      };
    });

    res.json({ generatedAt: now.toISOString(), bookingDate: today, endpoints });
  } catch (err) { next(err); }
});

// Fleet-wide GPU analytics across all 84 workstations (latest sample per GPU).
// Registered BEFORE '/:id' so the literal path is not captured as an id.
router.get('/gpu-analytics', requireAdmin, async (req, res, next) => {
  try {
    const db = getDb();
    const rows = await db.prepare(`
      SELECT s.* FROM gpu_telemetry_samples s
      JOIN (
        SELECT workstation_id, gpu_index, MAX(sampled_at) AS max_at
        FROM gpu_telemetry_samples GROUP BY workstation_id, gpu_index
      ) latest ON latest.workstation_id = s.workstation_id
              AND latest.gpu_index = s.gpu_index
              AND latest.max_at = s.sampled_at
      ORDER BY s.workstation_id, s.gpu_index
    `).all([]);
    const gpus = rows.map(r => ({
      workstationId: r.workstation_id, gpuIndex: r.gpu_index, uuid: r.gpu_uuid, name: r.name,
      utilizationPct: r.utilization_pct, memoryUsedMb: r.memory_used_mb, memoryTotalMb: r.memory_total_mb,
      temperatureC: r.temperature_c, sampledAt: r.sampled_at
    }));
    const withUtil = gpus.filter(g => g.utilizationPct != null);
    const withTemp = gpus.filter(g => g.temperatureC != null);
    const avg = (arr, f) => arr.length ? Math.round((arr.reduce((a, g) => a + f(g), 0) / arr.length) * 10) / 10 : null;
    res.json({
      generatedAt: new Date().toISOString(),
      gpuCount: gpus.length,
      reportingWorkstations: new Set(gpus.map(g => g.workstationId)).size,
      fleet: {
        avgUtilizationPct: avg(withUtil, g => g.utilizationPct),
        avgTemperatureC: avg(withTemp, g => g.temperatureC),
        hottestC: withTemp.length ? Math.max(...withTemp.map(g => g.temperatureC)) : null,
        totalMemoryUsedMb: Math.round(gpus.reduce((a, g) => a + (g.memoryUsedMb || 0), 0)),
        totalMemoryMb: Math.round(gpus.reduce((a, g) => a + (g.memoryTotalMb || 0), 0))
      },
      gpus
    });
  } catch (err) { next(err); }
});

// Per-workstation GPU telemetry: latest sample per GPU + recent history.
router.get('/:id/gpu', requireAdmin, async (req, res, next) => {
  try {
    const db = getDb(), id = req.params.id;
    const samples = await db.prepare('SELECT * FROM gpu_telemetry_samples WHERE workstation_id=? ORDER BY sampled_at DESC LIMIT 200').all([id]);
    const latestByIndex = new Map();
    for (const s of samples) if (!latestByIndex.has(s.gpu_index)) latestByIndex.set(s.gpu_index, s);
    res.json({
      workstationId: id,
      gpus: [...latestByIndex.values()].sort((a, b) => a.gpu_index - b.gpu_index).map(s => ({
        gpuIndex: s.gpu_index, uuid: s.gpu_uuid, name: s.name, utilizationPct: s.utilization_pct,
        memoryUsedMb: s.memory_used_mb, memoryTotalMb: s.memory_total_mb, temperatureC: s.temperature_c, sampledAt: s.sampled_at
      })),
      history: samples.slice(0, 100)
    });
  } catch (err) { next(err); }
});

// Connected-device inventory for a workstation (GPU/PCI/USB), incl. baseline-missing peripherals.
router.get('/:id/devices', requireAdmin, async (req, res, next) => {
  try {
    const rows = await getDb().prepare('SELECT * FROM endpoint_devices WHERE workstation_id=? ORDER BY device_class, description').all([req.params.id]);
    res.json({
      workstationId: req.params.id,
      devices: rows.map(r => ({
        deviceKey: r.device_key, deviceClass: r.device_class, description: r.description,
        present: Boolean(r.present), inBaseline: Boolean(r.in_baseline),
        firstSeenAt: r.first_seen_at, lastSeenAt: r.last_seen_at,
        status: r.in_baseline && !r.present ? 'MISSING' : (!r.in_baseline && r.present ? 'UNEXPECTED' : 'OK')
      }))
    });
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
    // Snapshot the approved device set so later inventories can flag MISSING vs UNEXPECTED.
    let baselineDeviceCount = 0;
    try {
      const obsRow = await db.prepare('SELECT observed_data FROM hardware_observations WHERE observation_id=?').get([observationId]);
      if (obsRow) baselineDeviceCount = markBaselineDevices(db, req.params.id, parseJson(obsRow.observed_data), now);
    } catch { /* non-fatal: baseline is still recorded */ }
    res.json({ workstationId: req.params.id, observationId, approvedAt: now, baselineDeviceCount });
  } catch (err) { next(err); }
});
module.exports = router;
