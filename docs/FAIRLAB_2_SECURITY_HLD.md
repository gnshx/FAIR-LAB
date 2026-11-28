# FairLab 2.0 security HLD

## Security boundary

FairLab is the source of truth for bookings, QR check-in, grants, endpoint identity, approved asset baselines, and incidents. Linux tools enforce local policies. An AI assistant may only summarize evidence and recommend human checks; it cannot execute commands, approve inventory changes, revoke access, or close incidents.

```
Student -> FairLab booking + QR -> Gate check-in -> time-bound grant
                                          |                 |
                                    FairLab API        FreeIPA/SSSD + PAM
                                          ^                 |
Endpoint agent -> inventory/events -> PostgreSQL <- systemd-logind session event
       |                  ^
osquery/Fleet, Wazuh, USBGuard
```

## Phased delivery and exit criteria

| Phase | Deliverable | Exit criterion |
|---|---|---|
| 0 | Physical audit, asset labels, privacy/retention approval | Every L-106 PC has a verified owner, hostname, network identity, and physical baseline record. |
| 1 | Ubuntu 24.04 baseline; test 26.04 compatibility; Ansible | A pilot PC is reproducibly rebuilt and passes the baseline checks. |
| 2 | PostgreSQL cutover rehearsal, backup and restore | Booking/QR/load tests and a restore drill pass on PostgreSQL; only then move production traffic. |
| 3 | Per-device endpoint identity, heartbeat, PCI/USB inventory | Five to ten pilot endpoints report expected/changed/unknown state. |
| 4 | Fleet/osquery, Wazuh FIM, USBGuard observation mode | Alerts are central without disrupting keyboard, mouse, accessibility, or webcams. |
| 5 | QR check-in to individual identity access grant | Only the booked student can use the assigned PC in the grant window; expiry is locally enforced. |
| 6 | Incident response and approved baseline changes | GPU/USB changes create evidence for review, never an automatic accusation. |
| 7 | Local Ollama evidence summaries | Strict structured output is recorded and always marked human-approval-required. |
| 8 | Remote desktop gateway | MFA, booking-scoped access and audit work without exposing SSH/RDP/VNC publicly. |

## Current one-PC pilot

1. Do not change passwords, install USBGuard enforcement, or expose SSH publicly.
2. Enrol a single dedicated pilot with a unique endpoint token and HTTPS endpoint URL.
3. Run `fairlab_endpoint_agent.py --once` manually. It registers the Ubuntu version, kernel, PCI inventory, TPM presence, NIC names, and NVIDIA utilisation/memory/temperature when available.
4. An administrator inspects the first observation and explicitly approves it as the baseline.
5. Re-run the observation. A difference is `CHANGED` and creates an open incident. Inspect physically before attributing responsibility.
6. Add Fleet/osquery and Wazuh next; retain their own operational stores and ingest only normalized alerts into FairLab.

The pilot agent intentionally has no remote shell or arbitrary-command endpoint.

## Access and remote administration

- Students use individual institutional identities through FreeIPA/LDAP + SSSD and PAM, not a shared Linux password. QR contains no password.
- The endpoint validates a signed, workstation-bound, student-bound and time-bound grant. During an outage, a previously verified grant may continue only until its signed expiry; new logins fail closed.
- At expiry, a carefully scoped local adapter invokes `loginctl lock-session` or `terminate-user` under approved policy. The FairLab API never sends shell commands.
- Use Tailscale only for IT management, tagged devices, explicit grants/ACLs, MFA and audited, just-in-time administrator access. Do not use a fixed IP as an authorization mechanism and do not give students SSH.
- Student remote access, if approved later, goes through a booking-aware desktop gateway such as Apache Guacamole; do not expose SSH, RDP or VNC to the Internet.

## Hardware and USB evidence model

Record expected component identity using multiple attributes: DMI motherboard data, CPU, RAM, PCI GPU identifiers, storage serial/model, NIC MAC/model, TPM state, and USBGuard observations. USB VID/PID identifies a model family, not reliably a unique physical keyboard/mouse. Prefer a device serial when present, an asset label, and a documented physical port mapping. USBGuard must run in observation mode until every required peripheral is tested.

For suspected GPU removal, correlate boot-time and periodic PCI observations, udev events when available, Wazuh alerts, maintenance records, chassis-intrusion sensor state when available, and booking/check-in history. A missing observation is a prompt for physical inspection, not proof of theft.

## PostgreSQL cutover rule

The PostgreSQL 16 schema includes range/exclusion safeguards for booking overlap and endpoint/security tables. The existing application still contains synchronous SQLite call paths, so `DB_DIALECT=postgres` is not a production cutover switch yet. Convert and test all request paths to async database operations, run the full suite against an isolated PostgreSQL instance, rehearse backup/restore, then schedule a maintenance-window migration. There must be no dual-write production period.

## Technical references

- [Ubuntu USBGuard guidance](https://documentation.ubuntu.com/security/security-features/platform-protections/devices/)
- [Wazuh file integrity monitoring](https://documentation.wazuh.com/current/user-manual/capabilities/file-integrity/interpreting-fim-module-analysis.html)
- [Fleet Linux software inventory](https://fleetdm.com/software-inventory)
- [Tailscale access control](https://tailscale.com/docs/features/access-control) and [Tailscale SSH](https://tailscale.com/docs/features/tailscale-ssh)
- [PostgreSQL `btree_gist`](https://www.postgresql.org/docs/current/btree-gist.html)
