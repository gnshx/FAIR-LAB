import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { useSocket } from '../context/SocketContext';

function heatmapCellClass(pct, isMaint) {
  // One sequential scale (more teal = busier); usage is a quantity, not good/bad.
  if (isMaint) return 'bg-sunk border-line text-ink-4';
  if (pct >= 100) return 'bg-accent-strong border-accent-strong text-white';
  if (pct >= 71) return 'bg-accent border-accent text-white';
  if (pct >= 50) return 'bg-accent-line border-accent-line text-accent-strong';
  if (pct > 0) return 'bg-accent-soft border-accent-line text-accent-strong';
  return 'bg-surface border-line text-ink-4';
}

export default function AdminOverviewView({ onNavigate }) {
  const { subscribe } = useSocket();

  const [availability, setAvailability] = useState(null);
  const [health, setHealth] = useState(null);
  const [report, setReport] = useState(null);
  const [auditLogs, setAuditLogs] = useState([]);
  const [blockTab, setBlockTab] = useState('A');
  const [loading, setLoading] = useState(true);

  const fetchOverview = useCallback(async () => {
    try {
      const [resAvail, resHealth, resReport, resAudit] = await Promise.all([
        fetch('/api/v1/availability?labId=L106'),
        fetch('/api/admin/workstation-health'),
        fetch('/api/admin/analytics'),
        fetch('/api/admin/audit-logs')
      ]);

      if (resAvail.ok) setAvailability(await resAvail.json());
      if (resHealth.ok) setHealth(await resHealth.json());
      if (resReport.ok) setReport(await resReport.json());
      if (resAudit.ok) setAuditLogs(await resAudit.json());
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    setLoading(true);
    fetchOverview();
  }, [fetchOverview]);

  useEffect(() => {
    const unsubs = [
      subscribe('SLOT_UPDATED', fetchOverview),
      subscribe('workstation.status_changed', fetchOverview),
      subscribe('allocation.completed', fetchOverview),
      subscribe('TIMETABLE_CHANGED', fetchOverview),
      subscribe('OVERRIDE_CHANGED', fetchOverview)
    ];
    return () => unsubs.forEach(fn => fn && fn());
  }, [subscribe, fetchOverview]);

  const todayLabel = new Date().toLocaleDateString('en-GB', {
    weekday: 'long',
    day: 'numeric',
    month: 'short',
    year: 'numeric'
  });

  const workstations = availability?.workstations || [];
  const onlineCount = health?.summary?.onlineCount ?? availability?.summary?.onlineCount ?? 82;
  const totalCount = health?.summary?.totalWorkstations ?? availability?.summary?.totalWorkstations ?? 84;
  const maintCount = health?.summary?.maintenanceCount ?? (totalCount - onlineCount);
  const pendingCount = report?.waitlistCount ?? availability?.summary?.slotPendingCount ?? 0;
  const activeSessions = availability?.summary?.slotBookedCount ?? 0;
  const freeNow = availability?.summary?.slotAvailableCount ?? Math.max(0, onlineCount - activeSessions);

  const avgDailyUtil = useMemo(() => {
    const onlineWs = workstations.filter(w => w.status !== 'MAINTENANCE' && w.operational_status !== 'MAINTENANCE' && !w.is_maintenance);
    if (onlineWs.length === 0) return 0;
    const sum = onlineWs.reduce((acc, w) => acc + Number(w.daily_occupancy_pct || 0), 0);
    return Math.round(sum / onlineWs.length);
  }, [workstations]);

  const utilBand = avgDailyUtil >= 71 ? 'Busy' : avgDailyUtil >= 50 ? 'Moderate' : 'Quiet';
  const utilBandCls =
    avgDailyUtil >= 71
      ? 'bg-warn-soft text-warn'
      : avgDailyUtil >= 50
      ? 'bg-warn-soft text-warn'
      : 'bg-ok-soft text-ok';


  const blockRows = useMemo(() => {
    const isA = blockTab === 'A';
    const expected = isA ? 6 : 4;
    const map = {};
    for (let r = 1; r <= expected; r++) map[r] = [];
    workstations
      .filter(w => (w.block_code || 'A') === blockTab)
      .forEach(w => {
        const r = Number(w.row_num) || 1;
        if (!map[r]) map[r] = [];
        map[r].push(w);
      });
    Object.values(map).forEach(arr => arr.sort((a, b) => (a.seat_num || 0) - (b.seat_num || 0)));
    return map;
  }, [workstations, blockTab]);

  const maintAlerts = useMemo(
    () =>
      workstations
        .filter(
          w =>
            w.status === 'MAINTENANCE' ||
            w.operational_status === 'MAINTENANCE' ||
            w.hardware_state === 'MAINTENANCE' ||
            Boolean(w.is_maintenance) ||
            w.status === 'OFFLINE'
        )
        .slice(0, 4),
    [workstations]
  );

  return (
    <div className="flex flex-col w-full gap-6">
      {/* Header Row */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-[26px] font-bold tracking-tight text-ink leading-tight">
            Lab overview
          </h1>
          <p className="text-[13px] text-ink-3 mt-1">
            {todayLabel}, {totalCount} workstations
          </p>
        </div>

        <div className="flex items-center gap-2 self-start sm:self-auto">
          <span className="inline-flex items-center gap-1.5 text-[13px] text-ink-2">
            <span className="w-2 h-2 rounded-full bg-ok-strong" />
            Allocating automatically every 5 s
          </span>
          <button
            type="button"
            onClick={async () => {
              try {
                await fetch('/api/admin/autonomous-engine/trigger', { method: 'POST' });
                fetchOverview();
              } catch {}
            }}
            className="h-9 px-3.5 rounded-xl bg-white border border-line hover:bg-sunk text-ink font-semibold text-xs shadow-xs transition-colors flex items-center gap-1.5"
            title="Allocate queued requests now instead of waiting for the next run"
          >
            <span className="material-symbols-outlined text-[15px]">sync</span>
            <span>Allocate now</span>
          </button>
        </div>
      </div>

      {/* 4 KPI Cards */}
      <section className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-5">
        <div className="fl-card p-5">
          <span className="text-xs text-ink-3">Lab utilization today</span>
          <div className="text-[32px] font-bold text-ink tabular-nums leading-tight mt-1.5">
            {loading ? '—' : `${avgDailyUtil}%`}
          </div>
          <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-[12px] font-semibold mt-2.5 ${utilBandCls}`}>
            {utilBand}
          </span>
        </div>

        <div className="fl-card p-5">
          <span className="text-xs text-ink-3">Requests waiting</span>
          <div className="text-[32px] font-bold text-ink tabular-nums leading-tight mt-1.5">
            {loading ? '—' : pendingCount}
          </div>
          <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[12px] font-semibold bg-sunk text-ink-2 mt-2.5">
            {pendingCount > 0 ? 'Next allocation within 5 s' : 'Queue empty'}
          </span>
        </div>

        <div className="fl-card p-5">
          <span className="text-xs text-ink-3">Workstations online</span>
          <div className="text-[32px] font-bold text-ink tabular-nums leading-tight mt-1.5">
            {loading ? '—' : `${onlineCount} / ${totalCount}`}
          </div>
          <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[12px] font-semibold bg-ok-soft text-ok mt-2.5">
            {maintCount} maintenance
          </span>
        </div>

        <div className="fl-card p-5">
          <span className="text-xs text-ink-3">Booked in current slot</span>
          <div className="text-[32px] font-bold text-ink tabular-nums leading-tight mt-1.5">
            {loading ? '—' : activeSessions}
          </div>
          <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[12px] font-semibold bg-sunk text-ink-2 mt-2.5">
            {freeNow} available now
          </span>
        </div>
      </section>

      {/* Middle Split: Daily Utilization Heatmap (8 cols) + Allocation Queue Summary (4 cols) */}
      <section className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-stretch">
        <div className="xl:col-span-8 fl-card p-6">
          <div className="flex flex-wrap items-center justify-between gap-3 mb-5">
            <div>
              <h2 className="text-[14px] font-bold text-ink">
                Block {blockTab}: today's use
              </h2>
              <p className="text-xs text-ink-3 mt-0.5">
                Each cell = % of bookable minutes booked today
              </p>
            </div>
            <div className="flex items-center gap-1 p-1 rounded-xl bg-sunk text-xs font-semibold">
              <button
                type="button"
                onClick={() => setBlockTab('A')}
                className={`px-3 py-1 rounded-lg transition-colors ${
                  blockTab === 'A' ? 'bg-white text-ink shadow-sm' : 'text-ink-3'
                }`}
              >
                Block A (60)
              </button>
              <button
                type="button"
                onClick={() => setBlockTab('B')}
                className={`px-3 py-1 rounded-lg transition-colors ${
                  blockTab === 'B' ? 'bg-white text-ink shadow-sm' : 'text-ink-3'
                }`}
              >
                Block B (24)
              </button>
            </div>
          </div>

          <div className="space-y-2 overflow-x-auto pb-1">
            {Object.entries(blockRows).map(([rowNum, seats]) => (
              <div
                key={rowNum}
                className={`flex items-center gap-2 ${blockTab === 'A' ? 'min-w-[540px]' : 'min-w-[340px] xl:max-w-[62%]'}`}
              >
                <span className="w-6 text-[12px] font-medium text-ink-4 shrink-0">R{rowNum}</span>
                <div className={`grid gap-2 flex-1 ${blockTab === 'A' ? 'grid-cols-10' : 'grid-cols-6'}`}>
                  {seats.map(ws => {
                    const isMaint = ws.status === 'MAINTENANCE' || ws.status === 'OFFLINE';
                    const pct = Math.round(Number(ws.daily_occupancy_pct || 0));
                    return (
                      <button
                        key={ws.machine_id}
                        type="button"
                        onClick={() => onNavigate('admin-workstations')}
                        title={`${ws.display_label || ws.machine_id}: ${isMaint ? 'Offline / Maintenance' : `${pct}% daily utilization`}`}
                        className={`h-10 rounded-lg border text-[12.5px] font-semibold tabular-nums flex items-center justify-center transition-transform hover:scale-[1.03] ${heatmapCellClass(pct, isMaint)}`}
                      >
                        {isMaint ? '—' : `${pct}%`}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>

          <div className="mt-5 flex flex-wrap items-center gap-4 text-[12px] text-ink-3">
            <span className="inline-flex items-center gap-1.5"><span className="w-3 h-3 rounded bg-surface border border-line" />Unused</span>
            <span className="inline-flex items-center gap-1.5"><span className="w-3 h-3 rounded bg-accent-soft border border-accent-line" />1–49%</span>
            <span className="inline-flex items-center gap-1.5"><span className="w-3 h-3 rounded bg-accent-line" />50–70%</span>
            <span className="inline-flex items-center gap-1.5"><span className="w-3 h-3 rounded bg-accent" />71–99%</span>
            <span className="inline-flex items-center gap-1.5"><span className="w-3 h-3 rounded bg-accent-strong" />Full</span>
            <span className="inline-flex items-center gap-1.5"><span className="w-3 h-3 rounded bg-sunk border border-line" />Offline / maintenance</span>
          </div>
        </div>

        {/* Right: Allocation Queue Card */}
        <div className="xl:col-span-4 fl-card p-6 flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between">
              <h2 className="text-[14px] font-bold text-ink">Allocation queue</h2>
            </div>
            <p className="text-xs text-ink-3 mt-0.5">When two students want the same seat, the higher priority score wins.</p>

            <div className="mt-6 space-y-5 text-xs">
              <div className="flex items-center justify-between">
                <span className="text-ink-2">Contested requests waiting</span>
                <strong className="text-base font-bold text-ink tabular-nums">{pendingCount}</strong>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-ink-2">Available workstations</span>
                <strong className="text-base font-bold text-ink tabular-nums">{freeNow}</strong>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-ink-2">Seats booked right now</span>
                <strong className="text-base font-bold text-ink tabular-nums">{onlineCount > 0 ? Math.round((activeSessions / onlineCount) * 100) : 0}%</strong>
              </div>
            </div>

            <div className="mt-5 p-3 rounded-xl bg-sunk border border-line text-[12px] text-ink-2 leading-relaxed">
              Priority = max(10, 100 − 5 × hours used − 8 × busy-time hours). No approval step is needed.
            </div>
          </div>

          <button
            type="button"
            onClick={() => onNavigate('admin-allocation')}
            className="mt-6 w-full h-10 rounded-xl bg-sunk hover:bg-accent-soft border border-line text-xs font-semibold text-accent transition-colors"
          >
            Open allocation history
          </button>
        </div>
      </section>

      {/* Bottom Split: Maintenance & System Alerts (8 cols) + Recent Audit Activity (4 cols) */}
      <section className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-stretch">
        <div className="xl:col-span-8 fl-card p-6">
          <div className="flex items-center justify-between mb-4">
            <div>
              <h2 className="text-[14px] font-bold text-ink">Workstation alerts &amp; maintenance</h2>
              <p className="text-xs text-ink-3 mt-0.5">
                Workstations that are offline right now
              </p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('admin-workstations')}
              className="text-xs font-semibold text-accent hover:text-accent-strong"
            >
              Manage
            </button>
          </div>

          <div className="divide-y divide-sunk">
            {maintAlerts.length === 0 ? (
              <div className="py-6 text-xs text-ink-3">All 84 workstations are online and bookable.</div>
            ) : (
              maintAlerts.map(ws => (
                <div key={ws.machine_id} className="py-3.5 flex items-center justify-between gap-4">
                  <div>
                    <div className="text-xs font-bold text-ink font-mono">
                      {ws.display_label || ws.machine_id}
                    </div>
                    <div className="text-xs text-ink-3 mt-0.5">
                      Block {ws.block_code || 'A'}, row {ws.row_num || 1}: offline for maintenance
                    </div>
                  </div>
                  <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[12px] font-semibold bg-warn-soft text-warn">
                    Maintenance
                  </span>
                </div>
              ))
            )}
          </div>
        </div>

        <div className="xl:col-span-4 fl-card p-6">
          <div className="flex items-center justify-between mb-4">
            <div>
              <h2 className="text-[14px] font-bold text-ink">Recent audit activity</h2>
              <p className="text-xs text-ink-3 mt-0.5">Append-only log</p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('admin-audit')}
              className="text-xs font-semibold text-accent hover:text-accent-strong"
            >
              View all
            </button>
          </div>

          <div className="space-y-4">
            {auditLogs.slice(0, 4).map(log => (
              <div key={log.log_id}>
                <div className="text-xs font-semibold text-ink truncate">{log.action}</div>
                <div className="text-[12px] text-ink-3 mt-0.5 truncate">
                  {log.actor_name}, {new Date(log.created_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>
    </div>
  );
}

