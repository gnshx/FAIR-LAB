import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useAuth } from '../context/AuthContext';

export default function AdminFleetView() {
  const { currentUser } = useAuth();
  const [workstations, setWorkstations] = useState([]);
  const [configured, setConfigured] = useState([]);
  const [selected, setSelected] = useState(null);
  const [report, setReport] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [running, setRunning] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const headers = { 'x-user-id': currentUser };
      const [availability, hosts] = await Promise.all([
        fetch('/api/v1/availability?labId=L106', { cache: 'no-store' }),
        fetch('/api/v2/remote-diagnostics/hosts', { headers, cache: 'no-store' })
      ]);
      if (!availability.ok || !hosts.ok) throw new Error('Fleet information is unavailable');
      setWorkstations((await availability.json()).workstations || []);
      setConfigured((await hosts.json()).hosts || []);
      setError('');
    } catch (err) { setError(err.message); }
    finally { setLoading(false); }
  }, [currentUser]);

  useEffect(() => { refresh(); const timer = setInterval(refresh, 30000); return () => clearInterval(timer); }, [refresh]);

  const summary = useMemo(() => {
    const total = workstations.length;
    const booked = workstations.filter(w => w.slot_status === 'BOOKED').length;
    return { total, booked, percentage: total ? Math.round(booked * 100 / total) : 0 };
  }, [workstations]);

  async function runDiagnostic(id, command = 'nvidia-smi') {
    setSelected(id); setReport(null); setError(''); setRunning(true);
    try {
      const response = await fetch(`/api/v2/remote-diagnostics/${encodeURIComponent(id)}/${command}`, {
        headers: { 'x-user-id': currentUser }, cache: 'no-store'
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Diagnostic failed');
      setReport(data);
    } catch (err) { setError(err.message); }
    finally { setRunning(false); }
  }

  const configuredSet = new Set(configured);
  return <div className="flex flex-col gap-5">
    <div><h1 className="text-[26px] font-bold text-ink">Fleet diagnostics</h1>
      <p className="text-[13px] text-ink-3">Live booking status and server-run GPU diagnostics for Lab L-106</p></div>
    <section className="rounded-xl border border-line bg-surface p-5" aria-label="Fleet booking summary">
      <div className="flex justify-between text-sm font-semibold text-ink"><span>Booked now</span><span>{summary.booked}/{summary.total || '—'} · {summary.percentage}%</span></div>
      <div className="mt-3 h-3 rounded-full bg-sunk overflow-hidden"><div className="h-full bg-accent" style={{ width: `${summary.percentage}%` }} /></div>
      <p className="mt-2 text-xs text-ink-3">{configured.length} systems configured for SSH diagnostics. Unconfigured systems remain visible below.</p>
    </section>
    {error && <p role="alert" className="text-sm text-bad">{error}</p>}
    {loading ? <p className="text-sm text-ink-3">Loading systems…</p> :
      <div className="grid grid-cols-3 sm:grid-cols-6 lg:grid-cols-12 gap-2" aria-label="Workstations">
        {workstations.map(ws => {
          const id = ws.machine_id;
          const booked = ws.slot_status === 'BOOKED';
          const enabled = configuredSet.has(id);
          return <button key={id} type="button" disabled={!enabled || running} onClick={() => runDiagnostic(id)}
            title={enabled ? `${id}: run nvidia-smi` : `${id}: SSH diagnostic not configured`}
            className={`rounded-lg border p-2 text-left text-xs min-h-[70px] ${selected === id ? 'ring-2 ring-accent' : ''} ${booked ? 'bg-accent-soft border-accent-line' : 'bg-surface border-line'} ${enabled ? 'hover:border-accent' : 'opacity-65 cursor-not-allowed'}`}>
            <span className="block font-semibold text-ink truncate">{ws.display_label || id}</span>
            <span className="block text-ink-3">{ws.slot_status || 'Unknown'}</span>
            <span className="block text-ink-3">{enabled ? 'Configured' : 'No SSH'}</span>
          </button>;
        })}
      </div>}
    {selected && <section className="rounded-xl border border-line bg-surface p-5" aria-live="polite">
      <h2 className="font-semibold text-ink">{selected} · server diagnostics</h2>
      <div className="flex gap-2 mt-3">
        <button type="button" disabled={running} onClick={() => runDiagnostic(selected, 'nvidia-smi')} className="px-3 py-2 rounded-lg bg-accent text-white text-xs disabled:opacity-50">GPU · nvidia-smi</button>
        <button type="button" disabled={running} onClick={() => runDiagnostic(selected, 'w')} className="px-3 py-2 rounded-lg border border-line text-ink text-xs disabled:opacity-50">Users · w</button>
        <button type="button" disabled={running} onClick={() => runDiagnostic(selected, 'who')} className="px-3 py-2 rounded-lg border border-line text-ink text-xs disabled:opacity-50">Sessions · who</button>
      </div>
      {running && <p className="text-sm text-ink-3 mt-2">Running on workstation…</p>}
      {report && <><p className="text-xs text-ink-3 mt-2">{report.command} · checked {new Date(report.checkedAt).toLocaleString()}{report.userCount !== null ? ` · ${report.userCount} ${report.command === 'who' ? 'distinct session names' : 'logged-in users'}` : ''}</p>
        <pre className="mt-3 p-3 rounded-lg bg-sunk overflow-auto text-xs text-ink whitespace-pre">{report.output}</pre></>}
    </section>}
  </div>;
}
