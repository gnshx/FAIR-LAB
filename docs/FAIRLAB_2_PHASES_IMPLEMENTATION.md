# FairLab 2.0 Implementation Status

## Implemented repository foundations

- PostgreSQL is selected when `DATABASE_URL` or `DB_DIALECT=postgres` is configured.
- SQLite remains a local-development fallback and is not the production source of truth.
- PostgreSQL schema includes endpoint agents, hardware observations and baselines, endpoint events, session grants and events, security events, incidents, and endpoint outbox events.
- SQLite schema includes the same local pilot tables for development and test parity.
- Endpoint APIs support registration, heartbeat, inventory submission, idempotent event submission, baseline approval, and inventory comparison.
- Session grant APIs support issue, activate, revoke, and session lifecycle events.
- Booking cancellation revokes the associated session grant.
- Session check-out expires the associated session grant.
- Incident APIs support administrator listing, evidence retrieval, read-only AI summaries, and explicit human resolution.
- Ollama is optional and cannot execute any workstation action.
- The pilot agent only registers, heartbeats, and submits inventory; it has no remote shell or command execution capability.

## Remaining operational decisions

The code cannot verify institutional infrastructure that is outside the repository:

1. Institutional Linux identity provider or LDAP/SSP/SSSD integration.
2. Campus VLAN and management access boundaries.
3. Chassis intrusion sensor availability.
4. Student file retention policy.
5. Production mTLS identity issuance and certificate revocation.
6. FleetDM, Wazuh, and USBGuard package rollout and exact Ubuntu 24.04/26.04 compatibility.

## Safe rollout

1. Complete the PostgreSQL cutover and restore drill.
2. Pilot 5–10 endpoints with inventory observation only.
3. Approve physical hardware baselines.
4. Add Wazuh and USBGuard in observe-only mode.
5. Integrate institutional identity.
6. Enable session grants in a small pilot.
7. Add user-facing revocation and expiry enforcement only after Linux adapter testing.
8. Keep human approval for every incident disposition and destructive action.
