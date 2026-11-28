# FairLab 2.0 implementation status

## Implemented and locally verified: Phase 3 pilot foundation

- `/api/v2/endpoints` has authenticated registration, heartbeat, inventory and idempotent event ingestion.
- Endpoint credentials are per-workstation through `ENDPOINT_TOKENS_JSON`; a shared registration token is limited to enrolment.
- Inventory observations have explicit `UNKNOWN`, `EXPECTED`, and `CHANGED` outcomes.
- Only an authenticated administrator can approve an observation as a baseline. A difference creates an open incident for review; it does not accuse a user or enforce a destructive action.
- `agents/fairlab_endpoint_agent.py` supports Ubuntu 24.04/26.04 registration, heartbeat and observation-only inventory. It cannot execute remote commands or control sessions.

Run the focused acceptance test with `npm run test:endpoint-pilot`.

## Explicitly not deployed

Phases 0–2, 4–8 require lab and institutional decisions or separate infrastructure: physical audit, PostgreSQL cutover and recovery drill, Ansible baselines, FleetDM, Wazuh, USBGuard, identity/SSSD/PAM integration, certificate issuance/revocation, and approved remote-access architecture. They must not be represented as deployed simply because the application-side data model exists.

## Pilot configuration

Set an individual random token for each enrolled workstation outside version control:

```sh
ENDPOINT_TOKENS_JSON='{"L106-PC-01":"per-device-secret"}'
```

Use TLS and replace token authentication with mTLS before deployment beyond a controlled pilot.
