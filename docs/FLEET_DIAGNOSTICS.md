# Fleet diagnostics pilot

The `/fleet` admin page shows the booking state of the 84 Lab L-106 workstations. A system is selectable for GPU diagnostics only when the backend has an explicit entry in `FAIRLAB_DIAGNOSTIC_HOSTS_JSON`. Clicking it runs one fixed command, `nvidia-smi`, from the backend over SSH. The browser sends only the workstation ID and receives the command output. It never receives an SSH key or password.

Set `FAIRLAB_DIAGNOSTIC_SSH_KEY` to an absolute path readable by the backend service account. The JSON host map has entries such as `{"L106-PC-01":{"ip":"100.x.y.z","user":"fairlab_diag"}}`. Use the actual machine ID and verified Tailscale IP from the lab audit. Configure the server account's `known_hosts` ahead of time and use a dedicated unprivileged SSH user with a forced `nvidia-smi` command. Do not use an administrator account or shared password. Keep the JSON and key outside Git.

The server accepts only configured Tailscale IPv4 destinations, uses strict host-key checking, disables password prompts, times out after 12 seconds, caps output at 32 KiB, and rate limits requests. It does not accept a browser supplied address or command. A failed SSH operation reports a generic error. No host is automatically considered connected merely because it exists in the booking database.

The source referred to as “SFZ Sukuna → lab network audit” has not yet been located, so no 14-host mapping has been committed. The deployment operator must verify each audit entry against its physical workstation label before enabling diagnostics. The documented Sukuna machine address is not assumed to be one of the 84 Lab L-106 systems.
