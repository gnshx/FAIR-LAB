const express = require('express');
const crypto = require('crypto');
const { z } = require('../middleware/validation');
const { getDb } = require('../db/database');
const { requireAdmin } = require('../middleware/auth');

const router = express.Router();

router.get('/incidents', requireAdmin, async (req, res, next) => {
  try {
    const rows = await getDb().prepare('SELECT * FROM incidents ORDER BY created_at DESC LIMIT 200').all([]);
    res.json(rows.map(row => ({ ...row, baseline_observation: typeof row.baseline_observation === 'string' ? safeJson(row.baseline_observation) : row.baseline_observation, observed_observation: typeof row.observed_observation === 'string' ? safeJson(row.observed_observation) : row.observed_observation })));
  } catch (err) { next(err); }
});

router.get('/incidents/:id', requireAdmin, async (req, res, next) => {
  try {
    const incident = await getDb().prepare('SELECT * FROM incidents WHERE incident_id=?').get([req.params.id]);
    if (!incident) return res.status(404).json({ error: 'Incident not found' });
    res.json({ ...incident, baseline_observation: typeof incident.baseline_observation === 'string' ? safeJson(incident.baseline_observation) : incident.baseline_observation, observed_observation: typeof incident.observed_observation === 'string' ? safeJson(incident.observed_observation) : incident.observed_observation });
  } catch (err) { next(err); }
});

router.post('/incidents/:id/analyze', requireAdmin, async (req, res, next) => {
  try {
    const incident = await getDb().prepare('SELECT * FROM incidents WHERE incident_id=?').get([req.params.id]);
    if (!incident) return res.status(404).json({ error: 'Incident not found' });

    const evidence = {
      incidentId: incident.incident_id,
      workstationId: incident.workstation_id,
      title: incident.title,
      severity: incident.severity,
      baseline: typeof incident.baseline_observation === 'string' ? safeJson(incident.baseline_observation) : incident.baseline_observation,
      observed: typeof incident.observed_observation === 'string' ? safeJson(incident.observed_observation) : incident.observed_observation
    };

    const ollamaUrl = process.env.OLLAMA_URL;
    if (!ollamaUrl) {
      return res.json({ incidentId: incident.incident_id, summary: incident.description || 'Incident requires administrator investigation.', confidence: 'medium', evidence: Object.keys(evidence).filter(key => evidence[key] != null), recommendedChecks: ['Verify the machine is powered on and inventory scan completed', 'Inspect the workstation physically', 'Review maintenance records'], requiresHumanApproval: true, aiEnabled: false });
    }

    const prompt = `Return only strict JSON with keys summary, confidence, evidence, recommended_checks, requires_human_approval. Investigate this incident without accusing any student. Evidence: ${JSON.stringify(evidence)}`;
    const response = await fetch(`${ollamaUrl.replace(/\/$/, '')}/api/generate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: process.env.OLLAMA_MODEL || 'llama3.2:1b', prompt, stream: false, format: 'json' }), signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new Error(`Ollama returned HTTP ${response.status}`);
    const generated = await response.json();
    let output; try { output = JSON.parse(generated.response); } catch { throw new Error('Ollama returned invalid JSON'); }
    if (!Array.isArray(output.evidence) || !Array.isArray(output.recommended_checks)) throw new Error('Ollama response failed the required evidence schema');

    res.json({ incidentId: incident.incident_id, summary: String(output.summary || ''), confidence: output.confidence === 'high' || output.confidence === 'low' ? output.confidence : 'medium', evidence: output.evidence.slice(0, 20).map(String), recommendedChecks: output.recommended_checks.slice(0, 20).map(String), requiresHumanApproval: true, aiEnabled: true, model: process.env.OLLAMA_MODEL || 'llama3.2:1b' });
  } catch (err) { next(err); }
});

router.post('/incidents/:id/resolve', requireAdmin, async (req, res, next) => {
  try {
    const schema = z.object({ disposition: z.string().min(3).max(2000), status: z.enum(['RESOLVED', 'DISMISSED', 'ESCALATED']).default('RESOLVED') });
    const parsed = schema.safeParse(req.body); if (!parsed.success) return res.status(400).json({ error: 'Invalid resolution', details: parsed.error.issues });
    const now = new Date().toISOString();
    const db = getDb();
    const result = await db.prepare('UPDATE incidents SET status=?, disposition=?, investigator_id=?, resolved_at=? WHERE incident_id=?').run([parsed.data.status, parsed.data.disposition, req.user.user_id, now, req.params.id]);
    if (!result.changes) return res.status(404).json({ error: 'Incident not found' });
    res.json({ incidentId: req.params.id, status: parsed.data.status, disposition: parsed.data.disposition, resolvedAt: now, investigatorId: req.user.user_id });
  } catch (err) { next(err); }
});

function safeJson(value) { try { return JSON.parse(value); } catch { return value; } }

module.exports = router;
