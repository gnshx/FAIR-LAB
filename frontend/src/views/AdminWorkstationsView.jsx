import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { useAuth } from '../context/AuthContext';
import { useSocket } from '../context/SocketContext';

function formatGiB(bytes) {
  const value = Number(bytes);
  return Number.isFinite(value) && value >= 0 ? `${(value / 1024 ** 3).toFixed(1)} GiB` : '—';
}

function getGpuSample(inventory) {
  const line = Array.isArray(inventory?.gpu_telemetry)
    ? inventory.gpu_telemetry.find(value => typeof value === 'string' && value.trim())
    : null;
  if (!line) return null;
  const fields = line.split(',').map(value => value.trim());
  if (fields.length < 7) return null;
  return {
    model: fields[1] || 'GPU',
    utilization: fields[3] || 'N/A',
    memoryUsed: fields[4] || 'N/A',
    memoryTotal: fields[5] || 'N/A',
    temperature: fields[6] || 'N/A'
  };
}

export default function AdminWorkstationsView() {
  const { currentUser, profile } = useAuth();
  const { subscribe } = useSocket();
  const isAdmin = profile?.user?.role === 'admin';

  const [workstations, setWorkstations] = useState([]);
  const [endpoints, setEndpoints] = useState([]);
  const [filter, setFilter] = useState('ALL');
  const [loading, setLoading] = useState(true);
  const [endpointsLoading, setEndpointsLoading] = useState(false);
  const [endpointError, setEndpointError] = useState('');
  const [banner, setBanner] = useState(null);

  const fetchWorkstations = useCallback(async () => {
    try {
      const res = await fetch(`/api/v1/availability?labId=L106&_t=${Date.now()}`, {
        cache: 'no-store'
      });
      if (res.ok) {
        const data = await res.json();
        setWorkstations(data.workstations || []);
      }
    } finally {
      setLoading(false);
    }
  }, []);

  const fetchEndpoints = useCallback(async () => {
    if (!isAdmin) return;
    setEndpointsLoading(true);
    try {
      const res = await fetch('/api/v2/endpoints', {
        cache: 'no-store',
        headers: { 'x-user-id': currentUser }
      });
      if (!res.ok) throw new Error(`Endpoint summary unavailable (HTTP ${res.status})`);
      const data = await res.json();
      setEndpoints(data.endpoints || []);
      setEndpointError('');
    } catch (error) {
      setEndpointError(error.message || 'Could not load registered endpoints.');
    } finally {
      setEndpointsLoading(false);
    }
  }, [currentUser, isAdmin]);

  useEffect(() => {
    setLoading(true);
    fetchWorkstations();
  }, [fetchWorkstations]);

  useEffect(() => {
    if (!isAdmin) return undefined;
    fetchEndpoints();
    const timer = window.setInterval(fetchEndpoints, 30000);
    return () => window.clearInterval(timer);
  }, [isAdmin, fetchEndpoints]);

  useEffect(() => {
    const unsubs = [
      subscribe('workstation.status_changed', fetchWorkstations),
      subscribe('SLOT_UPDATED', fetchWorkstations),
      subscribe('allocation.completed', fetchWorkstations),
      subscribe('QUEUE_CHANGED', fetchWorkstations)
    ];
    return () => unsubs.forEach(fn => fn && fn());
  }, [subscribe, fetchWorkstations]);

  const checkIsMaintenance = (ws) => {
    return ws.status === 'MAINTENANCE' ||
           ws.operational_status === 'MAINTENANCE' ||
           ws.hardware_state === 'MAINTENANCE' ||
           Boolean(ws.is_maintenance);
  };

  const handleToggleMaintenance = async (ws) => {
    const isCurrentlyMaint = checkIsMaintenance(ws);
    const nextMaint = !isCurrentlyMaint;

    // Optimistic UI update so button and cards immediately reflect new status with 0ms delay
    setWorkstations(prev => prev.map(item => {
      if (item.machine_id === ws.machine_id || item.display_label === ws.display_label) {
        return {
          ...item,
          status: nextMaint ? 'MAINTENANCE' : 'AVAILABLE',
          operational_status: nextMaint ? 'MAINTENANCE' : 'ONLINE',
          hardware_state: nextMaint ? 'MAINTENANCE' : 'ONLINE',
          is_maintenance: nextMaint,
          slot_status: nextMaint ? 'MAINTENANCE' : 'AVAILABLE'
        };
      }
      return item;
    }));

    const res = await fetch('/api/admin/workstation/toggle-maintenance', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-user-id': currentUser },
      body: JSON.stringify({ machineId: ws.machine_id, isMaintenance: nextMaint })
    });
    const data = await res.json();
    if (res.ok) {
      setBanner({
        type: 'success',
        text: nextMaint
          ? `${ws.display_label || ws.machine_id} placed in maintenance.${data.reallocatedCount ? ` Automatically reallocated ${data.reallocatedCount} active booking(s).` : ''}`
          : `${ws.display_label || ws.machine_id} restored to online pool.`
      });
      await fetchWorkstations();
    } else {
      setBanner({ type: 'error', text: data.error || 'Admin permission required (HTTP 403).' });
      await fetchWorkstations();
    }
  };

  const counts = useMemo(() => {
    const maint = workstations.filter(checkIsMaintenance).length;
    const offline = workstations.filter(w => w.status === 'OFFLINE' || w.operational_status === 'OFFLINE').length;
    const online = Math.max(0, workstations.length - maint - offline);
    const blockA = workstations.filter(w => (w.block_code || 'A') === 'A').length;
    const blockB = workstations.filter(w => w.block_code === 'B').length;
    return { total: workstations.length, online, offline, maint, attention: offline + maint, blockA, blockB };
  }, [workstations]);

  const filtered = useMemo(() => {
    if (filter === 'A') return workstations.filter(w => (w.block_code || 'A') === 'A');
    if (filter === 'B') return workstations.filter(w => w.block_code === 'B');
    if (filter === 'ATTENTION') return workstations.filter(w => checkIsMaintenance(w) || w.status === 'OFFLINE');
    return workstations;
  }, [workstations, filter]);

  const endpointStats = useMemo(() => {
    const now = Date.now();
    const fresh = endpoint => {
      const seenAt = Date.parse(endpoint.last_seen_at || '');
      return endpoint.agent_status === 'HEALTHY' && endpoint.status === 'ACTIVE' &&
        Number.isFinite(seenAt) && now - seenAt <= 120000;
    };
    return {
      registered: endpoints.length,
      fresh: endpoints.filter(fresh).length,
      incidents: endpoints.reduce((total, endpoint) => total + endpoint.open_incident_count, 0),
      bookedMinutes: endpoints.reduce((total, endpoint) => total + endpoint.booked_minutes_today, 0)
    };
  }, [endpoints]);

  const heartbeatLabel = endpoint => {
    if (!endpoint.last_seen_at) return 'Never seen';
    if (endpoint.agent_status === 'DEGRADED' || endpoint.status === 'DEGRADED') return 'Degraded';
    const ageMs = Date.now() - Date.parse(endpoint.last_seen_at);
    if (Number.isFinite(ageMs) && ageMs <= 120000 && endpoint.agent_status === 'HEALTHY' && endpoint.status === 'ACTIVE') return 'Healthy';
    return 'Stale';
  };

  const inventoryLabel = state => ({
    MATCH: 'Matches baseline',
    CHANGED: 'Changed',
    UNBASELINED: 'Needs approval',
    NO_INVENTORY: 'No inventory'
  }[state] || state);

  const endpointStateClass = state => ({
    Healthy: 'bg-ok-soft text-ok',
    'Matches baseline': 'bg-ok-soft text-ok',
    Changed: 'bg-bad-soft text-bad',
    Degraded: 'bg-warn-soft text-warn',
    Stale: 'bg-warn-soft text-warn',
    'Needs approval': 'bg-warn-soft text-warn',
    'Never seen': 'bg-sunk text-ink-3',
    'No inventory': 'bg-sunk text-ink-3'
  }[state] || 'bg-sunk text-ink-3');

  return (
    <div className="flex flex-col w-full gap-5">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-[26px] font-bold tracking-tight text-ink leading-tight">
            Workstations
          </h1>
          <p className="text-[13px] text-ink-3 mt-1">
            {counts.total || 84} workstations: hardware, availability and maintenance
          </p>
        </div>

        <button
          type="button"
          onClick={() => setFilter('ATTENTION')}
          className="h-10 px-4 rounded-xl bg-accent hover:bg-accent-strong text-white font-semibold text-xs shadow-brand transition-colors self-start sm:self-auto"
        >
          View maintenance ({counts.attention})
        </button>
      </div>

      {!isAdmin && (
        <div className="px-4 py-3 rounded-xl bg-warn-soft border border-warn-line text-xs text-warn">
          Read-only view: switch to <strong>Dr. A. K. Sharma (Admin)</strong> from the bottom-left profile menu to toggle maintenance states.
        </div>
      )}

      {banner && (
        <div
          className={`px-4 py-3 rounded-xl border text-xs font-medium flex items-center justify-between ${
            banner.type === 'success'
              ? 'bg-ok-soft border-ok-line text-ok'
              : 'bg-bad-soft border-bad-line text-bad'
          }`}
        >
          <span>{banner.text}</span>
          <button type="button" onClick={() => setBanner(null)} className="opacity-70 hover:opacity-100">
            <span className="material-symbols-outlined text-[16px]">close</span>
          </button>
        </div>
      )}

      {isAdmin && (
        <section className="flex flex-col gap-4" aria-labelledby="endpoint-fleet-title">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <h2 id="endpoint-fleet-title" className="text-[18px] font-bold text-ink">Registered endpoint fleet</h2>
              <p className="mt-1 text-xs text-ink-3">Heartbeat, approved inventory, incidents and booked lab time</p>
            </div>
            <button
              type="button"
              onClick={fetchEndpoints}
              disabled={endpointsLoading}
              className="inline-flex h-9 items-center gap-2 rounded-lg border border-line bg-white px-3 text-xs font-semibold text-ink-2 hover:bg-sunk disabled:opacity-60"
              title="Refresh registered endpoint data"
            >
              <span className="material-symbols-outlined text-[16px]">refresh</span>
              Refresh
            </button>
          </div>

          {endpointError && (
            <div role="alert" className="rounded-lg border border-bad-line bg-bad-soft px-4 py-3 text-xs text-bad">
              {endpointError}
            </div>
          )}

          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <div className="fl-card p-4">
              <span className="text-xs text-ink-3">Registered agents</span>
              <div className="mt-1 text-2xl font-bold tabular-nums text-ink">{endpointStats.registered}</div>
            </div>
            <div className="fl-card p-4">
              <span className="text-xs text-ink-3">Fresh heartbeats</span>
              <div className="mt-1 text-2xl font-bold tabular-nums text-ink">{endpointStats.fresh}</div>
            </div>
            <div className="fl-card p-4">
              <span className="text-xs text-ink-3">Open incidents</span>
              <div className="mt-1 text-2xl font-bold tabular-nums text-ink">{endpointStats.incidents}</div>
            </div>
            <div className="fl-card p-4">
              <span className="text-xs text-ink-3">Booked hours today</span>
              <div className="mt-1 text-2xl font-bold tabular-nums text-ink" title="Sum of scheduled booking durations, not measured GPU execution time">
                {(endpointStats.bookedMinutes / 60).toFixed(1)}
              </div>
            </div>
          </div>

          <div className="fl-card overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full min-w-[1180px] text-left text-xs">
                <thead className="border-b border-sunk bg-white text-[12px] font-medium text-ink-4">
                  <tr>
                    <th className="px-5 py-3 font-medium">Workstation</th>
                    <th className="px-4 py-3 font-medium">OS / agent</th>
                    <th className="px-4 py-3 font-medium">CPU / memory</th>
                    <th className="px-4 py-3 font-medium">GPU telemetry</th>
                    <th className="px-4 py-3 font-medium">Heartbeat</th>
                    <th className="px-4 py-3 text-right font-medium">Booked hours</th>
                    <th className="px-4 py-3 text-right font-medium">Sessions</th>
                    <th className="px-4 py-3 text-right font-medium">Events (24 h)</th>
                    <th className="px-4 py-3 text-right font-medium">Incidents</th>
                    <th className="px-5 py-3 font-medium">Inventory baseline</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-sunk tabular-nums">
                  {endpointsLoading && endpoints.length === 0 ? (
                    <tr><td colSpan="10" className="px-5 py-8 text-center text-ink-3">Loading registered endpoints…</td></tr>
                  ) : endpoints.length === 0 ? (
                    <tr><td colSpan="10" className="px-5 py-8 text-center text-ink-3">No endpoints have registered.</td></tr>
                  ) : endpoints.map(endpoint => {
                    const heartbeat = heartbeatLabel(endpoint);
                    const inventory = inventoryLabel(endpoint.inventory_state);
                    const observation = endpoint.latest_inventory || {};
                    const gpu = getGpuSample(observation);
                    const memoryTotal = Number(observation.memory_bytes);
                    const memoryAvailable = Number(observation.memory_available_bytes);
                    const memoryUsed = Number.isFinite(memoryTotal) && Number.isFinite(memoryAvailable)
                      ? Math.max(0, memoryTotal - memoryAvailable)
                      : null;
                    const seenAt = Date.parse(endpoint.last_seen_at || '');
                    const seenText = Number.isFinite(seenAt)
                      ? new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(seenAt)
                      : '—';
                    return (
                      <tr key={endpoint.workstation_id} className="hover:bg-sunk">
                        <td className="px-5 py-3.5">
                          <div className="font-mono font-bold text-ink">{endpoint.workstation_id}</div>
                          <div className="mt-0.5 text-[12px] text-ink-3">{endpoint.hostname}</div>
                        </td>
                        <td className="px-4 py-3.5 text-ink-2">
                          <div>Ubuntu {endpoint.os_version || '—'}</div>
                          <div className="mt-0.5 text-[12px] text-ink-3">Agent {endpoint.agent_version || '—'}</div>
                        </td>
                        <td className="max-w-[220px] px-4 py-3.5 text-ink-2">
                          <div className="truncate" title={observation.cpu_model || ''}>{observation.cpu_model || 'CPU —'}</div>
                          <div className="mt-0.5 text-[12px] text-ink-3">
                            {formatGiB(memoryUsed)} used / {formatGiB(memoryTotal)} total
                          </div>
                        </td>
                        <td className="px-4 py-3.5 text-ink-2">
                          {gpu ? (
                            <>
                              <div className="max-w-[190px] truncate" title={gpu.model}>{gpu.model}</div>
                              <div className="mt-0.5 text-[12px] text-ink-3">
                                {gpu.utilization}% load, {gpu.memoryUsed}/{gpu.memoryTotal} MiB, {gpu.temperature}°C
                              </div>
                            </>
                          ) : (
                            <span className="text-ink-4">Not reported</span>
                          )}
                        </td>
                        <td className="px-4 py-3.5">
                          <span className={`inline-flex rounded-full px-2.5 py-1 text-[12px] font-bold ${endpointStateClass(heartbeat)}`}>
                            {heartbeat}
                          </span>
                          <div className="mt-1 text-[12px] text-ink-3">{seenText}</div>
                        </td>
                        <td className="px-4 py-3.5 text-right text-ink-2" title="Scheduled duration, not GPU runtime">
                          {(Number(endpoint.booked_minutes_today || 0) / 60).toFixed(1)}h
                        </td>
                        <td className="px-4 py-3.5 text-right text-ink-2">{endpoint.sessions_today}</td>
                        <td className="px-4 py-3.5 text-right text-ink-2">{endpoint.events_24h_count}</td>
                        <td className="px-4 py-3.5 text-right">
                          <span className={endpoint.open_incident_count ? 'font-bold text-bad' : 'text-ink-3'}>
                            {endpoint.open_incident_count}
                          </span>
                        </td>
                        <td className="px-5 py-3.5">
                          <span className={`inline-flex rounded-full px-2.5 py-1 text-[12px] font-bold ${endpointStateClass(inventory)}`}>
                            {inventory}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <div className="border-t border-sunk px-5 py-3 text-[12px] text-ink-3">
              Booked hours are scheduled session duration. CPU/memory and GPU values are endpoint snapshots; GPU fields require a working NVIDIA driver and are not inferred from other processes.
            </div>
          </div>
        </section>
      )}

      {/* 4 Status KPI Cards */}
      <section className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-5">
        <div className="fl-card p-4 sm:p-5">
          <span className="text-xs text-ink-3">Online</span>
          <div className="text-2xl sm:text-[32px] font-bold text-ink tabular-nums leading-tight mt-1">{counts.online}</div>
          <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[12px] font-bold bg-ok-soft text-ok mt-2">
            ONLINE
          </span>
        </div>
        <div className="fl-card p-4 sm:p-5">
          <span className="text-xs text-ink-3">Offline</span>
          <div className="text-2xl sm:text-[32px] font-bold text-ink tabular-nums leading-tight mt-1">{counts.offline}</div>
          <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[12px] font-bold bg-bad-soft text-bad mt-2">
            OFFLINE
          </span>
        </div>
        <div className="fl-card p-4 sm:p-5">
          <span className="text-xs text-ink-3">Maintenance</span>
          <div className="text-2xl sm:text-[32px] font-bold text-ink tabular-nums leading-tight mt-1">{counts.maint}</div>
          <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[12px] font-bold bg-warn-soft text-warn mt-2">
            MAINTENANCE
          </span>
        </div>
        <div className="fl-card p-4 sm:p-5">
          <span className="text-xs text-ink-3">Unknown</span>
          <div className="text-2xl sm:text-[32px] font-bold text-ink tabular-nums leading-tight mt-1">0</div>
          <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[12px] font-bold bg-sunk text-ink-3 mt-2">
            UNKNOWN
          </span>
        </div>
      </section>

      {/* Filter Pills */}
      <div className="flex flex-wrap items-center gap-2">
        {[
          { id: 'ALL', label: `All (${counts.total})` },
          { id: 'A', label: `Block A (${counts.blockA})` },
          { id: 'B', label: `Block B (${counts.blockB})` },
          { id: 'ATTENTION', label: `Needs attention (${counts.attention})` }
        ].map(tab => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setFilter(tab.id)}
            className={`h-8 px-4 rounded-full text-xs font-semibold transition-colors ${
              filter === tab.id
                ? 'bg-accent text-white'
                : 'bg-white border border-line text-ink-2 hover:text-ink'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      <section className="fl-card overflow-hidden">
        <div className="px-6 py-4 border-b border-sunk">
          <h2 className="text-[14px] font-bold text-ink">Inventory &amp; telemetry</h2>
        </div>

        {loading ? (
          <div className="p-6 space-y-2.5">
            {[1, 2, 3, 4].map(i => (
              <div key={i} className="h-11 rounded-xl bg-sunk animate-pulse" />
            ))}
          </div>
        ) : (
          <div className="overflow-x-auto max-h-[460px] overflow-y-auto">
            <table className="w-full text-left text-xs">
              <thead className="text-[12px] font-medium text-ink-4 border-b border-sunk bg-white sticky top-0">
                <tr>
                  <th className="py-3 px-6 font-medium">Workstation</th>
                  <th className="py-3 px-4 font-medium">Block / Row</th>
                  <th className="py-3 px-4 font-medium">Hardware state</th>
                  <th className="py-3 px-4 font-medium">GPU util</th>
                  <th className="py-3 px-4 font-medium">VRAM</th>
                  <th className="py-3 px-4 font-medium">Temp</th>
                  <th className="py-3 px-4 font-medium">Today</th>
                  <th className="py-3 px-6 font-medium text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-sunk tabular-nums">
                {filtered.map(ws => {
                  const isMaint = checkIsMaintenance(ws);
                  const slotSt = (ws.slot_status || 'AVAILABLE').toUpperCase();
                  const todayPill = isMaint
                    ? { label: 'Maintenance', cls: 'bg-warn-soft text-warn' }
                    : slotSt === 'BOOKED'
                    ? { label: 'Booked', cls: 'bg-bad-soft text-bad' }
                    : slotSt === 'PENDING'
                    ? { label: 'Pending', cls: 'bg-warn-soft text-warn' }
                    : { label: 'Available', cls: 'bg-ok-soft text-ok' };

                  return (
                    <tr key={ws.machine_id} className="hover:bg-sunk">
                      <td className="py-3.5 px-6 font-bold text-ink font-mono">
                        {ws.display_label || ws.machine_id}
                      </td>
                      <td className="py-3.5 px-4 text-ink-2">
                        Block {ws.block_code || 'A'}, row {ws.row_num || 1}
                      </td>
                      <td className="py-3.5 px-4">
                        <span
                          className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-[12px] font-bold ${
                            isMaint ? 'bg-warn-soft text-warn' : 'bg-ok-soft text-ok'
                          }`}
                        >
                          {isMaint ? 'MAINTENANCE' : 'ONLINE'}
                        </span>
                      </td>
                      <td className="py-3.5 px-4 text-ink-4 font-mono">—</td>
                      <td className="py-3.5 px-4 text-ink-4 font-mono">—</td>
                      <td className="py-3.5 px-4 text-ink-4 font-mono">—</td>
                      <td className="py-3.5 px-4">
                        <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-[12px] font-semibold ${todayPill.cls}`}>
                          {todayPill.label}
                        </span>
                      </td>
                      <td className="py-3.5 px-6 text-right">
                        <button
                          type="button"
                          onClick={() => handleToggleMaintenance(ws)}
                          className={`h-7 px-3 rounded-lg text-[12px] font-semibold border transition-colors ${
                            isMaint
                              ? 'bg-ok-soft border-ok-line text-ok hover:bg-ok-line'
                              : 'bg-white border-line text-ink-2 hover:border-bad-line hover:text-bad'
                          }`}
                          title={isMaint ? 'Restore workstation to available online pool' : 'Place workstation in maintenance mode'}
                        >
                          {isMaint ? 'Mark online' : 'Maintenance'}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        <div className="m-4 px-4 py-3 rounded-xl bg-accent-soft text-accent-strong text-xs font-medium">
          This legacy workstation grid shows &ldquo;—&rdquo; until endpoint-reported GPU telemetry is available; see the registered endpoint fleet for received snapshots.
        </div>
      </section>
    </div>
  );
}

