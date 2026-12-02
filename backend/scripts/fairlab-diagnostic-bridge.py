#!/usr/bin/env python3
"""Forced SSH command on the audit host. Only fixed, read-only diagnostics."""
import csv
import os
from pathlib import Path
import subprocess
import sys

AUDIT = Path.home() / 'lab-network-audit'
COMMANDS = {'nvidia-smi', 'w', 'who'}


def main():
    parts = os.environ.get('SSH_ORIGINAL_COMMAND', '').split()
    if len(parts) != 2 or parts[1] not in COMMANDS or not parts[0].startswith('L106-PC-'):
        return 2
    try:
        index = int(parts[0][8:]) - 1
        if parts[0] != f'L106-PC-{index + 1:02d}' or not 0 <= index < 14:
            return 2
        ips = [line.strip() for line in (AUDIT / 'all-tailscale-ips.txt').read_text().splitlines() if line.strip()]
        if len(ips) != 14 or len(set(ips)) != 14:
            return 2
        with (AUDIT / 'all-tailscale-devices.csv').open(newline='') as handle:
            rows = list(csv.DictReader(handle))
        matches = [row for row in rows if row.get('TAILSCALE_IP') == ips[index]
                   and row.get('STATUS') == 'CONNECTED']
        if len(matches) != 1 or matches[0].get('USERNAME') not in {'cse', 'user'}:
            return 2
        row = matches[0]
        # Every destination comes from the audited allowlist, never from SSH input.
        for address in (ips[index], row['IP']):
            result = subprocess.run([
                'ssh', '-F', '/dev/null', '-o', 'BatchMode=yes',
                '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=3',
                '-o', 'ConnectionAttempts=1', '-o', 'NumberOfPasswordPrompts=0',
                '-o', 'LogLevel=ERROR', '--', f"{row['USERNAME']}@{address}", parts[1]
            ], stdin=subprocess.DEVNULL, capture_output=True, timeout=5)
            if result.returncode == 0:
                sys.stdout.buffer.write(result.stdout[:32768])
                return 0
    except (OSError, ValueError, KeyError, subprocess.TimeoutExpired):
        pass
    print('Diagnostic unavailable', file=sys.stderr)
    return 1


if __name__ == '__main__':
    sys.exit(main())
