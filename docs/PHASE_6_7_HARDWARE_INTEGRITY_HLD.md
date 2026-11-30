# FairLab Phase 6–7 HLD: Hardware Integrity, Theft/Tamper Detection & GPU Fleet Analytics

**Lab:** IIT Bhilai L-106 · 84 workstations
**Status:** Phase 6 backend slice implemented this iteration (GPU telemetry, device inventory, targeted integrity signals). Phases 6-remainder and 7 are designed here.
**Guiding rule:** every signal is *advisory* and routes to a human. Nothing in this design takes autonomous enforcement action, accuses a student automatically, or captures keystrokes/screen content.

---

## 1. The problems we are solving

Driven by real incidents in L-106:

| Threat | Example | What must happen |
| :--- | :--- | :--- |
| **GPU theft** | An RTX card removed from a chassis | Detect the GPU is gone vs. the approved baseline; raise a CRITICAL incident with timestamp + last-known-present time |
| **Peripheral swap** | Keyboards / mice replaced or taken | Detect a known USB device missing or an unexpected one attached |
| **Chassis opened** | Side panel removed out of session | Flag a chassis-intrusion event |
| **Unauthorised use** | Someone logs in outside their booked slot | Correlate actual login vs. the issued session grant |
| **Fleet health** | Which of 84 GPUs are hot / idle / in use | Per-system and fleet GPU analytics |

The principle: **establish an approved baseline per machine, then continuously diff observed state against it.** Changes become reviewable incidents with preserved evidence.

---

## 2. Don't build from scratch — adopt proven tooling

FairLab should be the **policy + workflow + UI layer** on top of mature, audited open-source endpoint tools. Build only the glue and the booking-aware logic.

### 2.1 Inventory & integrity — **osquery + Fleet (FleetDM)**
- **osquery** exposes the OS as SQL tables: `pci_devices`, `usb_devices`, `nvidia_devices` (via extensions), `disk_info`, `system_info`, `interface_details`, `kernel_info`.
- **Fleet** schedules those queries across all 84 hosts, stores results, and diffs scheduled-query results over time (built-in "differential" logging → added/removed rows). This *is* baseline-diffing, fleet-wide, already solved.
- **Why:** reem­places hand-rolled agents; signed TLS enrolment; host targeting by label (e.g. `ubuntu-24.04`).
- **FairLab glue:** ingest Fleet's results webhook into `hardware_observations` / `endpoint_devices`, keep the booking-aware incident logic.

### 2.2 File integrity & security events — **Wazuh**
- Wazuh agent provides **FIM (syscheck)**, rootcheck, log analysis, and a central manager/dashboard (SIEM). FIM watches critical paths and configs and emits events centrally.
- Use its **active-response in observe-only mode**; forward alerts to FairLab's `endpoint_events` / `incidents`.
- **Why:** mature SIEM pipeline, agent self-recovery, RBAC dashboard — Phase 4 deliverable.

### 2.3 USB device control — **USBGuard**
- Kernel-level device authorization. Run **observe/audit mode first** (log device insert/remove with vendor:product:serial), then move to an **allowlist** of the lab's approved keyboards/mice/receivers.
- Blocks mass-storage exfiltration and unknown HID devices.
- **FairLab glue:** USBGuard's device IDs map 1:1 to our `endpoint_devices.device_key` (`vendor:product[:serial]`).

### 2.4 GPU fleet analytics — **NVIDIA DCGM + dcgm-exporter → Prometheus → Grafana**
- **DCGM** is NVIDIA's supported fleet GPU telemetry layer (utilization, memory, temperature, power, ECC errors, **XID fault codes**, and crucially *GPU present + serial + UUID*).
- `dcgm-exporter` publishes Prometheus metrics; Grafana dashboards per-GPU and fleet-wide.
- **Why:** `nvidia-smi` scraping (what we do now) is fine for presence + basic telemetry, but DCGM adds ECC/XID health and a supported fleet path. Our `gpu_telemetry_samples` schema is already shaped to accept DCGM fields later.

### 2.5 Asset identity — **Snipe-IT** (or a `hardware_assets` table)
- Tag every GPU/peripheral by **serial number** and bind it to a workstation. Theft investigation then answers "which serial left which seat, when."
- FairLab's `endpoint_devices` already stores stable keys; a thin asset registry links `device_key → asset_tag → owner/seat`.

### 2.6 Chassis intrusion
- Desktop boards: `dmidecode -t chassis` exposes **"Chassis Lock"** / intrusion state on supported hardware; many boards expose an intrusion switch via `lm-sensors` / ACPI.
- Servers: **IPMI / Redfish** `Chassis.PhysicalSecurity.IntrusionSensor`.
- Where no sensor exists, approximate with "GPU/PCI set changed while no active session grant" → physical-access incident.

### 2.7 Control plane — **Tailscale**
- Fixed Tailnet IPs + ACLs so the FairLab controller reaches agents over an authenticated mesh, **not** public SSH. Use **tagged, ephemeral/pre-authorized auth keys** per device; SSH keys only, password auth disabled. (See the separate enrolment playbook; password rotation is explicitly deferred.)

---

## 3. What FairLab implements *today* (this iteration)

Backend slice landed now, on the existing endpoint-agent path:

- **Per-system GPU analytics**: the agent's `nvidia-smi` lines are parsed into `gpu_telemetry_samples` (index, UUID, name, utilisation %, memory used/total, temperature). New admin APIs:
  - `GET /api/v2/endpoints/:id/gpu` — latest per-GPU + recent history for one workstation.
  - `GET /api/v2/endpoints/gpu-analytics` — fleet roll-up across all reporting workstations (avg util/temp, hottest, total VRAM in use).
- **Connected-device inventory** (`endpoint_devices`): GPUs (by UUID + PCI id) and USB peripherals (by `vendor:product[:serial]`), each marked `present` / `in_baseline`. `GET /api/v2/endpoints/:id/devices` returns per-device status `OK | MISSING | UNEXPECTED`.
- **Targeted integrity signals** (replacing the single generic "something changed" alert):
  - GPU in baseline now absent → **CRITICAL** incident (possible theft).
  - Graphics-controller count drop (no UUID case) → **CRITICAL**.
  - Unrecognised GPU present → **HIGH**.
  - Keyboard/mouse removed → **MEDIUM** `PERIPHERAL_REMOVED` event; storage/other → graded events; new device → `PERIPHERAL_ADDED`.
  - Any other diff still files one generic incident (no coverage regression).
- **Baseline snapshot**: approving an inventory snapshots its device set as the approved baseline, so later diffs can label MISSING vs UNEXPECTED.
- **Agent** now also collects `lsusb`.

Verified end-to-end on SQLite (`tests/test-endpoint-pilot.js`, Phase 6 block) including a simulated GPU removal + mouse swap; Postgres tables added via `db/migrations/002_hardware_integrity.sql`.

---

## 4. Data model

```
workstation_agents (existing)   — agent identity, heartbeat, status
hardware_observations (existing)— raw signed inventory snapshots (evidence)
hardware_baselines   (existing) — approved observation per workstation
gpu_telemetry_samples (NEW)     — one row per GPU per inventory sample
endpoint_devices      (NEW)     — stable device inventory w/ present + in_baseline
endpoint_events       (existing)— PERIPHERAL_ADDED/REMOVED, USB, chassis, etc.
incidents             (existing)— CRITICAL/HIGH integrity findings + evidence
session_grants/events (existing)— booking → machine authorization (Phase 5)
```

Future: `hardware_assets (asset_tag, serial, device_key, workstation_id, owner)` for Snipe-IT-style theft tracing.

---

## 5. Rollout

**Phase 6 (integrity — in progress)**
1. ✅ GPU telemetry + device inventory + targeted signals + baseline snapshot (done).
2. Add DCGM/dcgm-exporter on GPU nodes; extend the sample schema to ECC/XID.
3. Add chassis-intrusion collection (`dmidecode`/sensors) → `endpoint_events`.
4. Asset registry linking serials ↔ seats.

**Phase 7 (AI assistant — DEFERRED by request)**
- Local Ollama summarises an incident's baseline-vs-observed evidence into plain English and suggests checks. Already stubbed at `POST /api/v2/incidents/:id/analyze` and **always** `requiresHumanApproval`. Keep read-only, record model + provenance, never let it close incidents or change access.

---

## 6. Security & privacy guardrails (non-negotiable)

- **Human-in-the-loop only.** No signal auto-disables access, auto-accuses, or auto-acts.
- **Agents observe, never obey.** The endpoint agent has no remote-shell/control channel; the server cannot push commands through it.
- **Least privilege + authenticated transport.** Per-device credentials (already enforced; a mismatched `workstationId` is rejected), mTLS/Tailnet for the control plane, SSH keys not passwords.
- **No surveillance.** No keystroke capture, no screen capture, no clipboard. We track *device identities and hardware presence*, not user content.
- **Device IDs are not PII.** `vendor:product:serial` identifies hardware, not a person; incidents explicitly state no student is implicated by an automated alert alone.
- **Evidence preservation.** Baseline + observed snapshots are stored immutably on the incident for later review.

---

## 7. Explicitly deferred (per current decision)

- **Per-session password rotation** after QR check-in/out — deferred. When revisited, prefer short-lived PAM/SSSD session grants or OS-level ephemeral credentials over rotating a shared account password.
- **Autonomous AI agent monitoring** — deferred. Keep Ollama read-only/advisory as above.
