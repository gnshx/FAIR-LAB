#!/usr/bin/env python3
"""FairLab Phase-3 endpoint inventory pilot agent (no remote shell capability)."""
import argparse
import json
import os
import platform
import shutil
import socket
import subprocess
import time
import urllib.error
import urllib.request

VERSION = "1.0.0"

def command(*args):
    try:
        return subprocess.check_output(args, text=True, stderr=subprocess.DEVNULL, timeout=15).strip()
    except (OSError, subprocess.SubprocessError):
        return None

def os_version():
    values = {}
    try:
        for line in open('/etc/os-release', encoding='utf-8'):
            if '=' in line:
                key, value = line.rstrip().split('=', 1)
                values[key] = value.strip('"')
    except OSError:
        pass
    return values.get('VERSION_ID', 'unknown')

def inventory():
    """Collect observations only; absence or unreadable hardware is explicitly reported."""
    pci = command('lspci', '-nn')
    gpu_telemetry = command('nvidia-smi', '--query-gpu=index,name,uuid,utilization.gpu,memory.used,memory.total,temperature.gpu', '--format=csv,noheader,nounits')
    usb = command('lsusb')
    memory = {}
    try:
        with open('/proc/meminfo', encoding='utf-8') as handle:
            for line in handle:
                key, value = line.split(':', 1)
                if key in ('MemTotal', 'MemAvailable'):
                    memory[key] = int(value.strip().split()[0]) * 1024
    except (OSError, ValueError, IndexError):
        pass
    return {
        'cpu_model': next((x.split(':', 1)[1].strip() for x in open('/proc/cpuinfo', encoding='utf-8') if x.startswith('model name')), 'unknown'),
        'memory_bytes': memory.get('MemTotal'),
        'memory_available_bytes': memory.get('MemAvailable'),
        'pci_devices': pci.splitlines() if pci else [],
        'gpu': [line for line in (pci or '').splitlines() if 'VGA' in line or '3D controller' in line],
        # This is an observation, not a control channel. NVIDIA-specific fields
        # are absent when the host has no NVIDIA driver or GPU.
        'gpu_telemetry': gpu_telemetry.splitlines() if gpu_telemetry else [],
        # Connected USB peripherals (keyboard/mouse/storage). Keyed server-side by
        # vendor:product so a swapped keyboard or inserted USB stick is detectable.
        'usb_devices': usb.splitlines() if usb else [],
        'network_interfaces': sorted(os.listdir('/sys/class/net')) if os.path.isdir('/sys/class/net') else [],
        'tpm_present': os.path.exists('/sys/class/tpm/tpm0'),
        'collection_errors': [] if pci else ['lspci unavailable; PCI/GPU inventory unknown']
    }

def post(base, endpoint, token, data):
    req = urllib.request.Request(base.rstrip('/') + endpoint, data=json.dumps(data).encode(), method='POST', headers={'Content-Type': 'application/json', 'X-Endpoint-Token': token})
    try:
        with urllib.request.urlopen(req, timeout=15) as response:
            return response.status, json.loads(response.read() or b'{}')
    except urllib.error.HTTPError as error:
        return error.code, {'error': error.read().decode(errors='replace')}
    except OSError as error:
        return 0, {'error': str(error)}

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--server', required=True, help='e.g. https://fairlab.example/api/v2/endpoints')
    parser.add_argument('--workstation-id', required=True)
    parser.add_argument('--token-file', required=True, help='root-readable per-device credential file')
    parser.add_argument('--once', action='store_true')
    args = parser.parse_args()
    with open(args.token_file, encoding='utf-8') as handle:
        token = handle.read().strip()
    if not token:
        raise SystemExit('token file is empty')
    version = os_version()
    if version not in ('24.04', '26.04'):
        raise SystemExit('unsupported Ubuntu version: ' + version)
    registration = {'workstationId': args.workstation_id, 'hostname': socket.gethostname(), 'os': {'distribution': 'ubuntu', 'version': version, 'kernel': platform.release()}, 'agent': {'version': VERSION, 'capabilities': ['hardware_inventory', 'heartbeat']}}
    status, response = post(args.server, '/register', token, registration)
    if status not in (200, 201): raise SystemExit('registration failed: ' + str(response))
    while True:
        heartbeat = {'workstationId': args.workstation_id, 'agentVersion': VERSION, 'osVersion': version, 'agentStatus': 'HEALTHY', 'capabilities': registration['agent']['capabilities']}
        status, response = post(args.server, '/heartbeat', token, heartbeat)
        if status != 200: print('heartbeat failed:', response)
        status, response = post(args.server, '/' + args.workstation_id + '/inventory', token, {'observation': inventory()})
        if status not in (200, 201): print('inventory failed:', response)
        if args.once: return
        time.sleep(3600)

if __name__ == '__main__':
    main()
