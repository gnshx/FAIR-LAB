/**
 * FairLab Phase 6 — Hardware Integrity & GPU Analytics
 *
 * Parses an endpoint inventory observation into structured facts (GPUs, PCI
 * devices, USB peripherals), records per-GPU telemetry and a stable device
 * inventory, and diffs the observation against the approved baseline to raise
 * *specific* theft / tamper signals (GPU removed, peripheral swapped, PCI
 * device missing) instead of one generic "something changed" alert.
 *
 * Every signal still requires human investigation; nothing here takes
 * autonomous enforcement action.
 */

const crypto = require('crypto');

function parseJson(value) {
  try { return typeof value === 'string' ? JSON.parse(value) : value; } catch { return value; }
}

function num(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(String(value).trim());
  return Number.isFinite(n) ? n : null;
}

/**
 * nvidia-smi --query-gpu line:
 *   index, name, uuid, utilization.gpu, memory.used, memory.total, temperature.gpu
 */
function parseGpuTelemetry(lines) {
  const gpus = [];
  for (const raw of lines || []) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const parts = raw.split(',').map(s => s.trim());
    if (parts.length < 3) continue;
    gpus.push({
      index: num(parts[0]) ?? gpus.length,
      name: parts[1] || 'Unknown GPU',
      uuid: parts[2] || null,
      utilizationPct: num(parts[3]),
      memoryUsedMb: num(parts[4]),
      memoryTotalMb: num(parts[5]),
      temperatureC: num(parts[6])
    });
  }
  return gpus;
}

/**
 * lsusb line: "Bus 001 Device 003: ID 046d:c52b Logitech, Inc. Unifying Receiver"
 * Device key is vendor:product plus an iSerial when the agent captured one,
 * so two identical-model mice remain distinguishable.
 */
function parseUsbDevices(lines) {
  const devices = [];
  for (const raw of lines || []) {
    if (typeof raw !== 'string') continue;
    const m = raw.match(/ID\s+([0-9a-fA-F]{4}:[0-9a-fA-F]{4})\s*(.*)$/);
    if (!m) continue;
    const vidpid = m[1].toLowerCase();
    // Optional "serial=XXXX" suffix the agent may append for devices exposing iSerial.
    const serialMatch = raw.match(/serial=([A-Za-z0-9._-]+)/i);
    const description = (m[2] || '').replace(/\s*serial=.*/i, '').trim() || 'USB device';
    // Skip root hubs: they are controllers, not peripherals, and churn on reboot.
    if (/root hub/i.test(description)) continue;
    const key = serialMatch ? `${vidpid}:${serialMatch[1]}` : vidpid;
    devices.push({ key, vidpid, description, deviceClass: classifyUsb(description) });
  }
  return devices;
}

function classifyUsb(description) {
  const d = description.toLowerCase();
  if (/keyboard/.test(d)) return 'USB_KEYBOARD';
  if (/mouse|optical/.test(d)) return 'USB_MOUSE';
  if (/storage|flash|disk|sandisk|kingston/.test(d)) return 'USB_STORAGE';
  if (/receiver|unifying/.test(d)) return 'USB_HID_RECEIVER';
  return 'USB_DEVICE';
}

function parsePciGpuIds(observation) {
  // lspci -nn lines for VGA / 3D controllers, keyed by the [vendor:device] id.
  const out = [];
  const lines = Array.isArray(observation?.gpu) ? observation.gpu
    : (Array.isArray(observation?.pci_devices) ? observation.pci_devices : []);
  for (const line of lines) {
    if (typeof line !== 'string') continue;
    if (!/VGA|3D controller|display controller/i.test(line)) continue;
    const m = line.match(/\[([0-9a-fA-F]{4}:[0-9a-fA-F]{4})\]/);
    out.push({ key: (m ? m[1].toLowerCase() : line.trim().slice(0, 64)), description: line.trim() });
  }
  return out;
}

function extractFacts(observation) {
  const obs = observation || {};
  return {
    cpuModel: typeof obs.cpu_model === 'string' ? obs.cpu_model : null,
    gpus: parseGpuTelemetry(obs.gpu_telemetry),
    pciGpus: parsePciGpuIds(obs),
    usb: parseUsbDevices(obs.usb_devices)
  };
}

/** Stable device identities for a facts object: GPUs (by uuid/pci) + USB peripherals. */
function devicesFromFacts(facts) {
  const list = [];
  for (const g of facts.gpus) {
    if (g.uuid) list.push({ key: `gpu:${g.uuid}`, deviceClass: 'GPU', description: g.name });
  }
  for (const p of facts.pciGpus) {
    list.push({ key: `pci:${p.key}`, deviceClass: 'PCI_GPU', description: p.description });
  }
  for (const u of facts.usb) {
    list.push({ key: `usb:${u.key}`, deviceClass: u.deviceClass, description: u.description });
  }
  // De-dupe by key (a GPU shows up under both nvidia uuid and pci id — both are kept
  // intentionally as distinct identities, but exact duplicates are collapsed).
  const seen = new Map();
  for (const d of list) if (!seen.has(d.key)) seen.set(d.key, d);
  return [...seen.values()];
}

/** Record one telemetry sample per GPU and stamp the workstation's last_telemetry_at. */
function recordGpuTelemetry(db, workstationId, facts, now) {
  for (const g of facts.gpus) {
    db.prepare(`INSERT INTO gpu_telemetry_samples
      (sample_id, workstation_id, gpu_index, gpu_uuid, name, utilization_pct, memory_used_mb, memory_total_mb, temperature_c, source, sampled_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'NVIDIA_SMI', ?)`)
      .run([`gpu-${crypto.randomUUID()}`, workstationId, g.index, g.uuid, g.name,
        g.utilizationPct, g.memoryUsedMb, g.memoryTotalMb, g.temperatureC, now]);
  }
  if (facts.gpus.length) {
    try {
      db.prepare("UPDATE workstations SET telemetry_source='NVIDIA_SMI', last_telemetry_at=? WHERE machine_id=?")
        .run([now, workstationId]);
    } catch { /* workstation row optional for agent-only hosts */ }
  }
}

/** Upsert the observed device set; devices not seen this round are marked present=0. */
function recordDeviceInventory(db, workstationId, facts, now) {
  const observed = devicesFromFacts(facts);
  const observedKeys = new Set(observed.map(d => d.key));
  for (const d of observed) {
    db.prepare(`INSERT INTO endpoint_devices
      (workstation_id, device_key, device_class, description, present, in_baseline, first_seen_at, last_seen_at)
      VALUES (?, ?, ?, ?, 1, 0, ?, ?)
      ON CONFLICT(workstation_id, device_key) DO UPDATE SET
        present=1, description=excluded.description, device_class=excluded.device_class, last_seen_at=excluded.last_seen_at`)
      .run([workstationId, d.key, d.deviceClass, d.description, now, now]);
  }
  // Mark previously-present devices that are now absent.
  const known = db.prepare('SELECT device_key FROM endpoint_devices WHERE workstation_id=? AND present=1').all([workstationId]);
  for (const row of known) {
    if (!observedKeys.has(row.device_key)) {
      db.prepare('UPDATE endpoint_devices SET present=0, last_seen_at=? WHERE workstation_id=? AND device_key=?')
        .run([now, workstationId, row.device_key]);
    }
  }
}

/**
 * Compare the approved baseline observation to the current facts and return a list
 * of targeted signals. Each is { kind: 'INCIDENT'|'EVENT', severity, title, eventType?, evidence }.
 */
function computeIntegritySignals(baselineObservation, facts) {
  const signals = [];
  const baseFacts = extractFacts(baselineObservation);

  const baseGpuUuids = new Set(baseFacts.gpus.map(g => g.uuid).filter(Boolean));
  const nowGpuUuids = new Set(facts.gpus.map(g => g.uuid).filter(Boolean));
  const basePciGpus = new Set(baseFacts.pciGpus.map(p => p.key));
  const nowPciGpus = new Set(facts.pciGpus.map(p => p.key));

  // GPU removed — the stolen-GPU case. Prefer UUID; fall back to PCI id count.
  for (const uuid of baseGpuUuids) {
    if (!nowGpuUuids.has(uuid)) {
      const g = baseFacts.gpus.find(x => x.uuid === uuid);
      signals.push({ kind: 'INCIDENT', severity: 'CRITICAL',
        title: `GPU missing from baseline (possible removal/theft)`,
        evidence: { missingGpuUuid: uuid, name: g?.name || null } });
    }
  }
  if (baseGpuUuids.size === 0 && basePciGpus.size > nowPciGpus.size) {
    signals.push({ kind: 'INCIDENT', severity: 'CRITICAL',
      title: `Graphics controller count dropped (${basePciGpus.size} → ${nowPciGpus.size})`,
      evidence: { baselinePciGpus: [...basePciGpus], observedPciGpus: [...nowPciGpus] } });
  }
  // New/replaced GPU — unexpected hardware swap.
  for (const uuid of nowGpuUuids) {
    if (!baseGpuUuids.has(uuid) && baseGpuUuids.size > 0) {
      const g = facts.gpus.find(x => x.uuid === uuid);
      signals.push({ kind: 'INCIDENT', severity: 'HIGH',
        title: `Unrecognised GPU present (not in baseline)`,
        evidence: { newGpuUuid: uuid, name: g?.name || null } });
    }
  }

  // USB peripheral changes — keyboard/mouse swap, storage insertion.
  const baseUsb = new Map(baseFacts.usb.map(u => [u.key, u]));
  const nowUsb = new Map(facts.usb.map(u => [u.key, u]));
  for (const [key, u] of baseUsb) {
    if (!nowUsb.has(key)) {
      signals.push({ kind: 'EVENT', severity: ['USB_KEYBOARD', 'USB_MOUSE'].includes(u.deviceClass) ? 'MEDIUM' : 'LOW',
        eventType: 'PERIPHERAL_REMOVED', title: `Peripheral removed: ${u.description}`,
        evidence: { deviceKey: key, deviceClass: u.deviceClass, description: u.description } });
    }
  }
  for (const [key, u] of nowUsb) {
    if (!baseUsb.has(key)) {
      signals.push({ kind: 'EVENT', severity: u.deviceClass === 'USB_STORAGE' ? 'MEDIUM' : 'LOW',
        eventType: 'PERIPHERAL_ADDED', title: `New peripheral connected: ${u.description}`,
        evidence: { deviceKey: key, deviceClass: u.deviceClass, description: u.description } });
    }
  }

  return signals;
}

/** Persist signals as incidents / endpoint_events. Returns ids created. */
function persistSignals(db, workstationId, signals, baselineObservation, observation, now) {
  const created = { incidentIds: [], eventIds: [] };
  for (const s of signals) {
    if (s.kind === 'INCIDENT') {
      const incidentId = `inc-${crypto.randomUUID()}`;
      db.prepare(`INSERT INTO incidents
        (incident_id, workstation_id, severity, title, status, description, baseline_observation, observed_observation, created_at)
        VALUES (?, ?, ?, ?, 'OPEN', ?, ?, ?, ?)`)
        .run([incidentId, workstationId, s.severity, s.title,
          'Automatic hardware-integrity signal; requires human investigation. No student is implicated by this alert alone.',
          JSON.stringify(baselineObservation), JSON.stringify(observation), now]);
      created.incidentIds.push(incidentId);
    } else {
      const eventId = `evt-${crypto.randomUUID()}`;
      db.prepare(`INSERT INTO endpoint_events (event_id, workstation_id, event_type, severity, occurred_at, evidence)
        VALUES (?, ?, ?, ?, ?, ?)`)
        .run([eventId, workstationId, s.eventType, s.severity, now, JSON.stringify(s.evidence)]);
      created.eventIds.push(eventId);
    }
  }
  return created;
}

/**
 * Full ingest hook used by the inventory route: record telemetry + devices, and
 * if a baseline exists, compute + persist targeted integrity signals.
 * Returns { telemetrySamples, signals, created }.
 */
function ingestObservation(db, workstationId, observation, baselineObservation, now) {
  const facts = extractFacts(observation);
  recordGpuTelemetry(db, workstationId, facts, now);
  recordDeviceInventory(db, workstationId, facts, now);
  let signals = [];
  let created = { incidentIds: [], eventIds: [] };
  if (baselineObservation) {
    signals = computeIntegritySignals(baselineObservation, facts);
    created = persistSignals(db, workstationId, signals, baselineObservation, observation, now);
  }
  return { facts, signals, created };
}

/** Mark the current device set as the approved baseline (called on baseline approval). */
function markBaselineDevices(db, workstationId, baselineObservation, now) {
  const facts = extractFacts(baselineObservation);
  const keys = new Set(devicesFromFacts(facts).map(d => d.key));
  db.prepare('UPDATE endpoint_devices SET in_baseline=0 WHERE workstation_id=?').run([workstationId]);
  for (const d of devicesFromFacts(facts)) {
    db.prepare(`INSERT INTO endpoint_devices
      (workstation_id, device_key, device_class, description, present, in_baseline, first_seen_at, last_seen_at)
      VALUES (?, ?, ?, ?, 1, 1, ?, ?)
      ON CONFLICT(workstation_id, device_key) DO UPDATE SET in_baseline=1, last_seen_at=excluded.last_seen_at`)
      .run([workstationId, d.key, d.deviceClass, d.description, now, now]);
  }
  return keys.size;
}

module.exports = {
  parseJson,
  extractFacts,
  parseGpuTelemetry,
  parseUsbDevices,
  devicesFromFacts,
  computeIntegritySignals,
  ingestObservation,
  markBaselineDevices
};
