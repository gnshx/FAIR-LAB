import React, { useState, useEffect, useCallback } from 'react';
import { useAuth } from '../context/AuthContext';
import { useSocket } from '../context/SocketContext';

function getTodayStr() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export default function AdminAllocationView() {
  const { currentUser } = useAuth();
  const { subscribe } = useSocket();

  const [selectedDate, setSelectedDate] = useState(getTodayStr());
  const [slots, setSlots] = useState([]);
  const [selectedSlotId, setSelectedSlotId] = useState('slot-4');
  const [queue, setQueue] = useState([]);
  const [pendingSummary, setPendingSummary] = useState([]);
  const [policy, setPolicy] = useState(null);
  const [loading, setLoading] = useState(true);
  const [committing, setCommitting] = useState(false);
  const [summary, setSummary] = useState(null);
  const [error, setError] = useState('');

  const fetchPendingSummary = useCallback(async () => {
    try {
      const res = await fetch('/api/admin/pending-queues-summary');
      if (res.ok) {
        const rows = await res.json();
        setPendingSummary(rows);
        if (rows.length > 0) {
          const first = rows[0];
          setSelectedDate(prev => (prev ? prev : first.booking_date));
          setSelectedSlotId(prev => (prev ? prev : first.slot_id));
        }
      }
    } catch {
      // ignore
    }
  }, []);

  const fetchRound = useCallback(async () => {
    try {
      setError('');
      const [resSlots, resQueue, resPolicy] = await Promise.all([
        fetch(`/api/labs/L106/slots?date=${selectedDate}`),
        fetch(`/api/bookings/queue/${selectedSlotId}?date=${selectedDate}`),
        fetch('/api/admin/policy')
      ]);

      if (resSlots.ok) {
        const sData = await resSlots.json();
        setSlots(sData);
        // Smart auto-select: if current slot has 0 queued requests, auto-select a slot that has queued requests
        const slotWithQueue = sData.find(s => (s.queued_count || 0) > 0);
        if (slotWithQueue && (!selectedSlotId || sData.find(s => s.slot_id === selectedSlotId)?.queued_count === 0)) {
          setSelectedSlotId(slotWithQueue.slot_id);
        } else if (sData.length > 0 && !sData.some(s => s.slot_id === selectedSlotId)) {
          setSelectedSlotId(sData[0].slot_id);
        }
      }
      if (resQueue.ok) setQueue(await resQueue.json());
      if (resPolicy.ok) setPolicy(await resPolicy.json());
    } catch (e) {
      setError('Unable to load allocation queue for this interval.');
    } finally {
      setLoading(false);
    }
  }, [selectedDate, selectedSlotId]);

  useEffect(() => {
    fetchPendingSummary();
  }, [fetchPendingSummary]);

  useEffect(() => {
    setLoading(true);
    fetchRound();
  }, [fetchRound]);

  useEffect(() => {
    const unsubs = [
      subscribe('QUEUE_CHANGED', () => {
        fetchRound();
        fetchPendingSummary();
      }),
      subscribe('allocation.completed', () => {
        fetchRound();
        fetchPendingSummary();
      }),
      subscribe('SLOT_UPDATED', fetchRound)
    ];
    return () => unsubs.forEach(fn => fn && fn());
  }, [subscribe, fetchRound, fetchPendingSummary]);

  const handleCommit = async () => {
    setCommitting(true);
    setSummary(null);
    setError('');
    try {
      const res = await fetch(`/api/bookings/queue/${selectedSlotId}/allocate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-user-id': currentUser },
        body: JSON.stringify({ bookingDate: selectedDate })
      });
      const data = await res.json();
      if (res.ok) {
        setSummary(data);
        await fetchRound();
        await fetchPendingSummary();
      } else {
        setError(data.error || 'Allocation round failed.');
      }
    } catch (e) {
      setError(e.message);
    } finally {
      setCommitting(false);
    }
  };

  const handleTriggerImmediateCycle = async () => {
    setCommitting(true);
    setError('');
    try {
      const res = await fetch('/api/admin/autonomous-engine/trigger', { method: 'POST' });
      const data = await res.json();
      if (res.ok) {
        setSummary({
          allocatedCount: data.totalAllocated || 0,
          waitlistedCount: 0,
          demandLevel: 'AUTONOMOUS',
          demandRatio: '0.00'
        });
        await fetchRound();
        await fetchPendingSummary();
      } else {
        setError(data.error || 'Could not run allocation. Try again.');
      }
    } catch (e) {
      setError(e.message);
    } finally {
      setCommitting(false);
    }
  };

  const selectedSlot = slots.find(s => s.slot_id === selectedSlotId);
  const freeSeats = selectedSlot
    ? Math.max(0, Number(selectedSlot.capacity || 84) - Number(selectedSlot.allocated_count || 0))
    : 82;
  const queuedCount = queue.filter(q => q.status === 'QUEUED').length;
  const totalReq = queue.length;
  const ratio = freeSeats > 0 ? queuedCount / freeSeats : (queuedCount > 0 ? 99 : 0);
  const threshold = Number(policy?.high_demand_threshold ?? 1.5);
  const isHighDemand = ratio >= threshold;

  return (
    <div className="flex flex-col w-full gap-5">
      {/* Header Row */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div>
          <h1 className="text-[26px] font-bold tracking-tight text-ink leading-tight">
            Requests are allocated automatically every 5 seconds.
          </h1>
          <p className="text-[13px] text-ink-3 mt-1 tabular-nums">
            {selectedDate}, {selectedSlot ? `${selectedSlot.start_time}–${selectedSlot.end_time}` : selectedSlotId}: {totalReq} requests for {freeSeats} free workstations
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <input
            type="date"
            aria-label="Date"
            value={selectedDate}
            onChange={(e) => setSelectedDate(e.target.value)}
            className="h-9 px-3 rounded-xl bg-white border border-line text-xs font-mono text-ink outline-none focus:border-accent"
          />
          <select
            aria-label="Time slot"
            value={selectedSlotId}
            onChange={(e) => setSelectedSlotId(e.target.value)}
            className="h-9 px-3 rounded-xl bg-white border border-line text-xs font-mono text-ink outline-none focus:border-accent"
          >
            {slots.map(s => (
              <option key={s.slot_id} value={s.slot_id}>
                {s.start_time}–{s.end_time} ({s.queued_count || 0} queued)
              </option>
            ))}
          </select>
          <span
            className={`inline-flex items-center px-3 py-1.5 rounded-full text-xs font-semibold tabular-nums ${
              isHighDemand ? 'bg-warn-soft text-warn' : 'bg-ok-soft text-ok'
            }`}
          >
            {isHighDemand ? 'High demand' : 'Normal demand'} ({Math.round(ratio * 100)}% booked)
          </span>
        </div>
      </div>

      {/* Autonomous Engine Operational Banner */}
      <div className="p-4 rounded-2xl bg-gradient-to-r from-accent-soft to-ok-soft border border-accent-line flex flex-col md:flex-row md:items-center justify-between gap-3 shadow-xs">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-accent text-white flex items-center justify-center shrink-0 shadow-xs">
            <span className="material-symbols-outlined text-[22px]">smart_toy</span>
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-bold text-ink">Automatic allocation</h2>
              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[12px] font-bold bg-ok-soft text-ok border border-ok-line">
                <span className="w-1.5 h-1.5 rounded-full bg-ok" />
                Running automatically
              </span>
            </div>
            <p className="text-xs text-ink-2 mt-0.5 leading-relaxed">
              Contested requests are evaluated and allocated automatically in the background using the current policy <strong className="font-mono text-accent">P = max(10, 100 - 5T - 8H)</strong>.
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={handleTriggerImmediateCycle}
          disabled={committing}
          className="h-9 px-4 rounded-xl bg-white border border-line-strong hover:bg-sunk text-ink font-semibold text-xs shadow-xs transition-colors flex items-center gap-1.5 shrink-0 self-start md:self-auto"
        >
          <span className="material-symbols-outlined text-[16px]">sync</span>
          <span>{committing ? 'Processing...' : 'Run cycle now'}</span>
        </button>
      </div>

      {pendingSummary.length > 0 && (
        <div className="p-4 rounded-xl bg-accent-soft border border-accent-line flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-sm">
          <div className="flex items-center gap-2.5">
            <span className="material-symbols-outlined text-accent text-[20px]">pending_actions</span>
            <div>
              <div className="text-xs font-bold text-ink">
                Active Contention Queues ({pendingSummary.reduce((a, b) => a + (b.queued_count || 0), 0)} total requests pending)
              </div>
              <div className="text-[12px] text-accent-strong mt-0.5">
                Students are waiting for allocation in the intervals below. Click any interval to view candidates:
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {pendingSummary.map(ps => {
              const isSelected = selectedDate === ps.booking_date && selectedSlotId === ps.slot_id;
              return (
                <button
                  key={`${ps.booking_date}-${ps.slot_id}`}
                  type="button"
                  onClick={() => {
                    setSelectedDate(ps.booking_date);
                    setSelectedSlotId(ps.slot_id);
                  }}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold border transition-all flex items-center gap-1.5 ${
                    isSelected
                      ? 'bg-accent text-white border-accent shadow-sm'
                      : 'bg-white text-accent border-accent-line hover:bg-accent-soft'
                  }`}
                >
                  <span>{ps.booking_date}</span>
                  <span className="opacity-80 font-mono text-[12px]">({ps.start_time}–{ps.end_time})</span>
                  <span className={`px-1.5 py-0.2 rounded-full text-[12px] font-bold ${
                    isSelected ? 'bg-white/20 text-white' : 'bg-bad-soft text-bad'
                  }`}>
                    {ps.queued_count}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {error && (
        <div className="px-4 py-3 rounded-xl bg-bad-soft border border-bad-line text-xs text-bad">
          {error}
        </div>
      )}

      {summary && (
        <div className="px-4 py-3.5 rounded-xl bg-ok-soft border border-ok-line text-xs font-medium text-ok flex items-center justify-between">
          <span>
            Round committed: <strong>{summary.allocatedCount}</strong> allocated, <strong>{summary.waitlistedCount}</strong> waitlisted. Demand was {String(summary.demandLevel || '').toLowerCase().replace('_', ' ')}.
          </span>
          <button type="button" onClick={() => setSummary(null)} className="opacity-70 hover:opacity-100">
            <span className="material-symbols-outlined text-[16px]">close</span>
          </button>
        </div>
      )}

      {/* Main Split: Ranked Candidates (8 cols) + Policy/Safeguards Sidebar (4 cols) */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-stretch">
        <section className="xl:col-span-8 fl-card p-6 flex flex-col justify-between">
          <div>
            <h2 className="text-[14px] font-bold text-ink">Ranked candidates</h2>
            <p className="text-xs text-ink-3 mt-0.5">
              Ordered by priority score, then waiting time, then request time
            </p>

            {loading ? (
              <div className="mt-5 space-y-3">
                {[1, 2, 3, 4].map(i => (
                  <div key={i} className="h-12 rounded-xl bg-sunk animate-pulse" />
                ))}
              </div>
            ) : queue.length === 0 ? (
              <div className="py-16 text-center text-xs text-ink-3">
                No queued requests for this interval yet. Switch interval above or submit a request from the Student Workspace.
              </div>
            ) : (
              <div className="mt-5 overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="text-[12px] font-medium text-ink-4 border-b border-sunk">
                    <tr>
                      <th className="py-3 pr-3 font-medium">#</th>
                      <th className="py-3 px-3 font-medium">Student</th>
                      <th className="py-3 px-3 font-medium">Priority</th>
                      <th className="py-3 px-3 font-medium">T / H</th>
                      <th className="py-3 px-3 font-medium">Preference</th>
                      <th className="py-3 pl-3 font-medium">Result</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-sunk tabular-nums">
                    {queue.map((req, idx) => {
                      const scoreVal = Number(req.priority_score_snapshot ?? 100);
                      const isAllocated = req.status === 'ALLOCATED';
                      const isWaitlisted = req.status === 'WAITLISTED' || req.status === 'REJECTED';
                      return (
                        <tr key={req.request_id || idx} className="hover:bg-sunk">
                          <td className="py-4 pr-3 text-ink-3 font-mono">{req.queue_rank || idx + 1}</td>
                          <td className="py-4 px-3">
                            <div className="font-semibold text-ink">{req.student_name}</div>
                            <div className="text-[12px] font-mono text-ink-4">{req.roll_no}</div>
                          </td>
                          <td className="py-4 px-3">
                            <div className="flex items-center gap-2.5">
                              <span className="font-bold text-accent font-mono w-7">{scoreVal}</span>
                              <div className="w-20 h-1.5 rounded-full bg-line overflow-hidden">
                                <div
                                  className="h-full bg-accent rounded-full"
                                  style={{ width: `${Math.min(100, Math.max(6, scoreVal))}%` }}
                                />
                              </div>
                            </div>
                          </td>
                          <td className="py-4 px-3 font-mono text-ink-2">
                            {req.total_hours_used ?? 0}h / {req.high_demand_hours ?? 0}h
                          </td>
                          <td className="py-4 px-3 font-mono text-[12px] text-ink-2">
                            {req.preferred_label || req.preferred_machine_id || 'Any PC'}
                          </td>
                          <td className="py-4 pl-3">
                            <span
                              className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-[12px] font-semibold ${
                                isAllocated
                                  ? 'bg-ok-soft text-ok'
                                  : isWaitlisted
                                  ? 'bg-bad-soft text-bad'
                                  : 'bg-warn-soft text-warn'
                              }`}
                            >
                              {isAllocated ? `Allocated` : isWaitlisted ? 'Not allocated' : 'Queued'}
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="mt-6 px-4 py-3 rounded-xl bg-accent-soft text-accent-strong text-xs font-medium">
            Ties on equal priority score break deterministically by longer cumulative eligible wait time, then earliest submission timestamp.
          </div>
        </section>

        {/* Right Column Cards */}
        <aside className="xl:col-span-4 flex flex-col justify-between gap-4">
          <div className="space-y-4">
            <div className="fl-card p-5">
              <h3 className="text-[13.5px] font-bold text-ink">Priority formula</h3>
              <p className="text-xs text-ink-3 mt-0.5">Current policy</p>
              <div className="mt-3 p-3.5 rounded-xl bg-sunk border border-line">
                <div className="text-xs font-mono font-bold text-accent">
                  P = max({policy?.min_priority_floor ?? 10}, {policy?.base_score ?? 100} − {policy?.deduction_per_hour ?? 5}T − {policy?.high_demand_deduction_per_hour ?? 10}H)
                </div>
                <div className="text-[12px] text-ink-3 mt-1">
                  T = total hours, H = high-demand hours
                </div>
              </div>
            </div>

            <div className="fl-card p-5">
              <h3 className="text-[13.5px] font-bold text-ink">Demand classification</h3>
              <div className="mt-3 flex items-center gap-2.5 flex-wrap">
                <span className="text-lg font-bold font-mono text-ink tabular-nums">
                  {totalReq} ÷ {freeSeats} = {ratio.toFixed(2)}
                </span>
                <span
                  className={`px-2.5 py-0.5 rounded-full text-[12px] font-semibold ${
                    isHighDemand ? 'bg-warn-soft text-warn' : 'bg-ok-soft text-ok'
                  }`}
                >
                  {isHighDemand ? `High (≥ ${threshold})` : `Normal (< ${threshold})`}
                </span>
              </div>
              <p className="text-[12.5px] text-ink-3 mt-2 leading-relaxed">
                Recorded with every round so historical fairness calculations remain immutable.
              </p>
            </div>

            <div className="fl-card p-5">
              <h3 className="text-[13.5px] font-bold text-ink">Round safeguards</h3>
              <ul className="mt-3 space-y-2.5 text-xs text-ink-2">
                <li className="flex items-center gap-2">
                  <span className="w-1.5 h-1.5 rounded-full bg-ok shrink-0" />
                  Round is claimed atomically to prevent duplicate commits
                </li>
                <li className="flex items-center gap-2">
                  <span className="w-1.5 h-1.5 rounded-full bg-ok shrink-0" />
                  Availability rechecked under DB overlap constraint
                </li>
                <li className="flex items-center gap-2">
                  <span className="w-1.5 h-1.5 rounded-full bg-ok shrink-0" />
                  Signed QR passes issued immediately on commit
                </li>
              </ul>
            </div>
          </div>

          <div className="space-y-2.5 pt-2">
            <button
              type="button"
              onClick={handleCommit}
              disabled={committing || queuedCount === 0}
              className="w-full h-11 rounded-xl bg-accent hover:bg-accent-strong disabled:opacity-50 text-white font-semibold text-xs shadow-brand transition-colors flex items-center justify-center gap-1.5"
            >
              <span className="material-symbols-outlined text-[16px]">bolt</span>
              <span>{committing ? 'Allocating…' : queuedCount > 0 ? `Trigger allocation round (${queuedCount} queued)` : 'Queue empty'}</span>
            </button>
            <p className="text-[12px] text-ink-4 text-center">
              Queues are also checked automatically every 5 seconds
            </p>
            <button
              type="button"
              onClick={fetchRound}
              className="w-full h-10 rounded-xl bg-white hover:bg-sunk border border-line text-ink font-semibold text-xs transition-colors"
            >
              Refresh queue
            </button>
          </div>
        </aside>
      </div>
    </div>
  );
}

