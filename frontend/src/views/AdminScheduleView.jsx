import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { useAuth } from '../context/AuthContext';
import { useSocket } from '../context/SocketContext';

const WEEKDAYS = [
  { id: 1, short: 'Mon', name: 'Monday' },
  { id: 2, short: 'Tue', name: 'Tuesday' },
  { id: 3, short: 'Wed', name: 'Wednesday' },
  { id: 4, short: 'Thu', name: 'Thursday' },
  { id: 5, short: 'Fri', name: 'Friday' },
  { id: 6, short: 'Sat', name: 'Saturday' },
  { id: 0, short: 'Sun', name: 'Sunday' }
];

function getTodayStr() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export default function AdminScheduleView() {
  const { currentUser, profile } = useAuth();
  const { subscribe } = useSocket();
  const isAdmin = profile?.user?.role === 'admin';

  const [tab, setTab] = useState('TIMETABLE'); // TIMETABLE | OVERRIDES | TICKETS
  const [timetable, setTimetable] = useState([]);
  const [overrides, setOverrides] = useState([]);
  const [releases, setReleases] = useState([]);
  const [requireTicketRelease, setRequireTicketRelease] = useState(false);
  const [loading, setLoading] = useState(true);
  const [banner, setBanner] = useState(null);

  // Timetable Form
  const [ttForm, setTtForm] = useState({
    dayOfWeek: 1,
    startTime: '10:00',
    endTime: '12:00',
    courseCode: 'CS202',
    title: 'Operating Systems Lab',
    instructor: 'Dr. A. K. Sharma'
  });

  // Override Form (Holiday / Extra Day / Custom Hours)
  const [ovrForm, setOvrForm] = useState({
    overrideDate: getTodayStr(),
    overrideType: 'HOLIDAY',
    openTime: '09:00',
    closeTime: '18:00',
    ignoreTimetable: true,
    reason: 'Institute Holiday'
  });

  // Ticket Release Form
  const [relForm, setRelForm] = useState({
    releaseDate: getTodayStr(),
    startTime: '09:00',
    endTime: '18:00',
    title: 'Lab L-106 Open Access Tickets',
    totalTickets: 84,
    status: 'RELEASED'
  });

  const [bulkDaysInput, setBulkDaysInput] = useState(7);

  const coverageDays = useMemo(() => {
    const today = getTodayStr();
    const days = [];
    const relList = Array.isArray(releases) ? releases : [];
    const ovrList = Array.isArray(overrides) ? overrides : [];
    for (let i = 0; i < 14; i++) {
      const d = new Date(`${today}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() + i);
      const iso = d.toISOString().split('T')[0];
      const dayName = new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone: 'UTC' }).format(d);
      const formattedDate = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(d);

      const rel = relList.find(r => r && r.release_date === iso);
      const ovr = ovrList.find(o => o && o.override_date === iso);

      days.push({
        iso,
        dayName,
        formattedDate,
        isToday: i === 0,
        release: rel,
        override: ovr
      });
    }
    return days;
  }, [releases, overrides]);

  const fetchSchedule = useCallback(async () => {
    try {
      const res = await fetch('/api/admin/schedule-overview');
      if (res.ok) {
        const data = await res.json();
        setTimetable(data.timetable || []);
        setOverrides(data.overrides || []);
        setReleases(data.ticketReleases || []);
        setRequireTicketRelease(Boolean(data.requireTicketRelease));
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    setLoading(true);
    fetchSchedule();
  }, [fetchSchedule]);

  useEffect(() => {
    const unsubs = [
      subscribe('SLOT_UPDATED', fetchSchedule),
      subscribe('TIMETABLE_CHANGED', fetchSchedule),
      subscribe('OVERRIDE_CHANGED', fetchSchedule),
      subscribe('TICKET_RELEASE_CHANGED', fetchSchedule)
    ];
    return () => unsubs.forEach(fn => fn && fn());
  }, [subscribe, fetchSchedule]);

  const adminHeaders = { 'Content-Type': 'application/json', 'x-user-id': currentUser };

  // --- Timetable Actions ---
  const handleAddTimetable = async (e) => {
    e.preventDefault();
    setBanner(null);
    const res = await fetch('/api/admin/timetable', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        ...ttForm,
        dayOfWeek: Number(ttForm.dayOfWeek)
      })
    });
    const d = await res.json();
    if (res.ok) {
      setBanner({ type: 'success', text: `Added academic lab class: ${d.course_code ? `${d.course_code} ` : ''}${d.title} (${d.start_time}–${d.end_time}).` });
      await fetchSchedule();
    } else {
      setBanner({ type: 'error', text: d.error || 'Could not add timetable entry.' });
    }
  };

  const handleToggleTimetable = async (entry) => {
    const res = await fetch(`/api/admin/timetable/${entry.entry_id}`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ isActive: !entry.is_active })
    });
    const d = await res.json();
    if (res.ok) {
      setBanner({ type: 'success', text: `${entry.title} ${entry.is_active ? 'paused (students may book)' : 'activated (blocked for class)'}.` });
      await fetchSchedule();
    } else {
      setBanner({ type: 'error', text: d.error || 'Admin permission required.' });
    }
  };

  const handleDeleteTimetable = async (entryId) => {
    const res = await fetch(`/api/admin/timetable/${entryId}`, {
      method: 'DELETE',
      headers: { 'x-user-id': currentUser }
    });
    if (res.ok) {
      setBanner({ type: 'success', text: 'Academic lab block removed from weekly timetable.' });
      await fetchSchedule();
    } else {
      const d = await res.json();
      setBanner({ type: 'error', text: d.error || 'Could not delete timetable block.' });
    }
  };

  // --- Date Override Actions ---
  const handleSaveOverride = async (e) => {
    e.preventDefault();
    setBanner(null);
    const res = await fetch('/api/admin/date-overrides', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        overrideDate: ovrForm.overrideDate,
        overrideType: ovrForm.overrideType,
        isOpen: ovrForm.overrideType !== 'HOLIDAY',
        openTime: ovrForm.overrideType === 'HOLIDAY' ? null : ovrForm.openTime,
        closeTime: ovrForm.overrideType === 'HOLIDAY' ? null : ovrForm.closeTime,
        ignoreTimetable: Boolean(ovrForm.ignoreTimetable),
        reason: ovrForm.reason
      })
    });
    const d = await res.json();
    if (res.ok) {
      setBanner({ type: 'success', text: `Saved ${d.override_type} override for ${d.override_date} (${d.reason}).` });
      await fetchSchedule();
    } else {
      setBanner({ type: 'error', text: d.error || 'Could not save date override.' });
    }
  };

  const handleDeleteOverride = async (dateStr) => {
    const res = await fetch(`/api/admin/date-overrides/${dateStr}`, {
      method: 'DELETE',
      headers: { 'x-user-id': currentUser }
    });
    if (res.ok) {
      setBanner({ type: 'success', text: `Removed date override for ${dateStr}.` });
      await fetchSchedule();
    } else {
      const d = await res.json();
      setBanner({ type: 'error', text: d.error || 'Could not remove override.' });
    }
  };

  // --- Ticket Release Actions ---
  const handleToggleTicketMode = async () => {
    const next = !requireTicketRelease;
    const res = await fetch('/api/admin/ticket-release-mode', {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ requireTicketRelease: next })
    });
    const d = await res.json();
    if (res.ok) {
      setRequireTicketRelease(next);
      setBanner({
        type: 'success',
        text: next
          ? 'Ticket-Release Gate ENABLED: Students can only book dates/windows with an active Released ticket drop.'
          : 'Ticket-Release Gate DISABLED: Students can book any open date (released ticket quotas still apply when configured).'
      });
    } else {
      setBanner({ type: 'error', text: d.error || 'Admin permission required.' });
    }
  };

  const handleCreateRelease = async (e) => {
    e.preventDefault();
    setBanner(null);
    const res = await fetch('/api/admin/ticket-releases', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        ...relForm,
        totalTickets: Number(relForm.totalTickets)
      })
    });
    const d = await res.json();
    if (res.ok) {
      setBanner({ type: 'success', text: `Released ${d.total_tickets} tickets for ${d.release_date} (${d.start_time}–${d.end_time}).` });
      await fetchSchedule();
    } else {
      setBanner({ type: 'error', text: d.error || 'Could not release tickets.' });
    }
  };

  const handleBulkRelease = async (days = 5) => {
    setBanner(null);
    const numDays = Math.max(1, Math.min(60, Number(days) || 5));
    const res = await fetch('/api/admin/ticket-releases/bulk', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ days: numDays, totalTickets: 84, startTime: '09:00', endTime: '18:00' })
    });
    const d = await res.json();
    if (res.ok) {
      setBanner({
        type: 'success',
        text: `Bulk release complete: ${d.createdCount > 0 ? `opened tickets for ${d.createdCount} new day(s)` : `all ${numDays} upcoming day(s) already have active ticket drops`}.`
      });
      await fetchSchedule();
    } else {
      setBanner({ type: 'error', text: d.error || 'Bulk ticket release failed.' });
    }
  };

  const handleQuickReleaseForDate = async (isoDate) => {
    setBanner(null);
    const res = await fetch('/api/admin/ticket-releases', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        releaseDate: isoDate,
        startTime: '09:00',
        endTime: '18:00',
        title: `Lab L-106 Open Access Tickets (${isoDate})`,
        totalTickets: 84,
        status: 'RELEASED'
      })
    });
    const d = await res.json();
    if (res.ok) {
      setBanner({ type: 'success', text: `Released 84 tickets for ${isoDate} (09:00–18:00).` });
      await fetchSchedule();
    } else {
      setBanner({ type: 'error', text: d.error || 'Could not release tickets.' });
    }
  };

  const handlePatchRelease = async (releaseId, status) => {
    const res = await fetch(`/api/admin/ticket-releases/${releaseId}`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ status })
    });
    if (res.ok) {
      setBanner({ type: 'success', text: `Ticket release status updated to ${status}.` });
      await fetchSchedule();
    } else {
      const d = await res.json();
      setBanner({ type: 'error', text: d.error || 'Could not update release.' });
    }
  };

  const handleDeleteRelease = async (releaseId) => {
    const res = await fetch(`/api/admin/ticket-releases/${releaseId}`, {
      method: 'DELETE',
      headers: { 'x-user-id': currentUser }
    });
    if (res.ok) {
      setBanner({ type: 'success', text: 'Ticket release deleted.' });
      await fetchSchedule();
    }
  };

  const fieldCls =
    'w-full h-10 px-3.5 rounded-xl bg-sunk border border-line text-xs font-medium text-ink outline-none focus:bg-white focus:border-accent tabular-nums';

  return (
    <div className="flex flex-col w-full gap-5">
      {/* Header Row */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div>
          <h1 className="text-[26px] font-bold tracking-tight text-ink leading-tight">
            Timetable &amp; tickets
          </h1>
          <p className="text-[13px] text-ink-3 mt-1">
            Class blocks, holidays and when students can book. Bookings are capped at 2 hours.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 self-start lg:self-auto rounded-2xl border border-line bg-surface p-2">
          <label htmlFor="bulk-days" className="text-[13px] text-ink-2 pl-1">Open booking for the next</label>
          <input
            id="bulk-days"
            type="number"
            inputMode="numeric"
            min="1"
            max="60"
            value={bulkDaysInput}
            onChange={(e) => setBulkDaysInput(Math.max(1, Math.min(60, Number(e.target.value) || 1)))}
            className="w-16 h-10 px-2 rounded-lg bg-sunk border border-line font-semibold text-center text-ink outline-none focus:border-accent"
          />
          <span className="text-[13px] text-ink-2">days</span>
          <div className="flex items-center gap-1" role="group" aria-label="Presets">
            {[5, 7, 14, 30].map(d => (
              <button
                key={d}
                type="button"
                onClick={() => setBulkDaysInput(d)}
                aria-pressed={bulkDaysInput === d}
                className={`h-10 min-w-[40px] px-2 rounded-lg text-[13px] font-semibold ${bulkDaysInput === d ? 'bg-accent-soft text-accent-strong' : 'text-ink-3 hover:bg-sunk'}`}
              >
                {d}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={() => handleBulkRelease(bulkDaysInput)}
            className="h-10 px-3.5 rounded-lg bg-accent hover:bg-accent-strong text-white text-[13px] font-semibold"
          >
            Release tickets
          </button>
        </div>
      </div>

      {!isAdmin && (
        <div className="px-4 py-3 rounded-xl bg-warn-soft border border-warn-line text-xs text-warn">
          Read-only view: switch to <strong>Dr. A. K. Sharma (Admin)</strong> from the bottom-left profile menu to edit timetable, holidays, or ticket releases.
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

      {/* Section Filter Pills */}
      <div className="flex flex-wrap items-center gap-2">
        {[
          { id: 'TIMETABLE', label: `Class timetable (${(Array.isArray(timetable) ? timetable : []).filter(t => t?.is_active).length})` },
          { id: 'OVERRIDES', label: `Holidays and extra days (${(Array.isArray(overrides) ? overrides : []).length})` },
          { id: 'TICKETS', label: `Ticket releases (${(Array.isArray(releases) ? releases : []).filter(r => r?.status === 'RELEASED').length})` }
        ].map(item => (
          <button
            key={item.id}
            type="button"
            onClick={() => setTab(item.id)}
            className={`h-8 px-4 rounded-full text-xs font-semibold transition-colors ${
              tab === item.id
                ? 'bg-accent text-white'
                : 'bg-white border border-line text-ink-2 hover:text-ink'
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>

      {/* TAB 1: MON–FRI ACADEMIC LAB TIMETABLE */}
      {tab === 'TIMETABLE' && (
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start">
          {/* Weekly Schedule Grid (8 cols) */}
          <section className="xl:col-span-8 fl-card p-6">
            <div className="mb-4">
              <h2 className="text-[14px] font-bold text-ink">Weekly academic lab timetable</h2>
              <p className="text-xs text-ink-3 mt-0.5">
                Active class blocks automatically prevent student workstation bookings during scheduled IIT Bhilai lab courses
              </p>
            </div>

            {loading ? (
              <div className="space-y-3">
                {[1, 2, 3, 4].map(i => <div key={i} className="h-14 rounded-xl bg-sunk animate-pulse" />)}
              </div>
            ) : (
              <div className="space-y-4">
                {WEEKDAYS.slice(0, 5).map(day => {
                  const dayEntries = (Array.isArray(timetable) ? timetable : []).filter(t => t && Number(t.day_of_week) === day.id);
                  return (
                    <div key={day.id} className="p-4 rounded-xl bg-sunk border border-line">
                      <div className="flex items-center justify-between mb-2.5">
                        <span className="text-xs font-bold text-ink">{day.name}</span>
                        <span className="text-[12px] text-ink-3">
                          {dayEntries.length === 0 ? 'Fully open for bookings' : `${dayEntries.length} academic block(s)`}
                        </span>
                      </div>
                      {dayEntries.length === 0 ? (
                        <p className="text-xs text-ink-4">No general lab classes scheduled.</p>
                      ) : (
                        <div className="space-y-2">
                          {dayEntries.map(entry => (
                            <div
                              key={entry.entry_id}
                              className="p-3 rounded-xl bg-white border border-line flex flex-wrap items-center justify-between gap-3"
                            >
                              <div className="min-w-0">
                                <div className="flex items-center gap-2 flex-wrap">
                                  <span className="text-xs font-mono font-bold text-accent tabular-nums">
                                    {entry.start_time} – {entry.end_time}
                                  </span>
                                  {entry.course_code && (
                                    <span className="px-2 py-0.5 rounded-md bg-accent-soft text-accent-strong text-[12px] font-bold font-mono">
                                      {entry.course_code}
                                    </span>
                                  )}
                                  <span className="text-xs font-semibold text-ink">{entry.title}</span>
                                </div>
                                {entry.instructor && (
                                  <div className="text-[12px] text-ink-3 mt-0.5">{entry.instructor}</div>
                                )}
                              </div>

                              <div className="flex items-center gap-2">
                                <button
                                  type="button"
                                  onClick={() => handleToggleTimetable(entry)}
                                  className={`px-2.5 py-1 rounded-full text-[12px] font-semibold transition-colors ${
                                    entry.is_active
                                      ? 'bg-warn-soft text-warn hover:bg-warn-line'
                                      : 'bg-sunk text-ink-3 hover:bg-line'
                                  }`}
                                >
                                  {entry.is_active ? 'Blocks booking' : 'Paused'}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleDeleteTimetable(entry.entry_id)}
                                  className="p-1.5 rounded-lg text-ink-4 hover:text-bad hover:bg-bad-soft/50"
                                  title="Delete class"
                                >
                                  <span className="material-symbols-outlined text-[16px]">delete</span>
                                </button>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* Add Academic Class Form (4 cols) */}
          <form onSubmit={handleAddTimetable} className="xl:col-span-4 fl-card p-6 space-y-4">
            <div>
              <h2 className="text-[14px] font-bold text-ink">Add academic lab session</h2>
              <p className="text-xs text-ink-3 mt-0.5">Reserve Lab L-106 for weekly course labs</p>
            </div>

            <div>
              <label className="block text-[12px] font-medium text-ink-3 mb-1.5">Day of week</label>
              <select aria-label="Day of week"
                value={ttForm.dayOfWeek}
                onChange={(e) => setTtForm({ ...ttForm, dayOfWeek: Number(e.target.value) })}
                className={fieldCls}
              >
                {WEEKDAYS.slice(0, 5).map(d => (
                  <option key={d.id} value={d.id}>{d.name}</option>
                ))}
              </select>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-[12px] font-medium text-ink-3 mb-1.5">Start time</label>
                <input aria-label="Start time"
                  type="time"
                  value={ttForm.startTime}
                  onChange={(e) => setTtForm({ ...ttForm, startTime: e.target.value })}
                  required
                  className={fieldCls}
                />
              </div>
              <div>
                <label className="block text-[12px] font-medium text-ink-3 mb-1.5">End time</label>
                <input aria-label="End time"
                  type="time"
                  value={ttForm.endTime}
                  onChange={(e) => setTtForm({ ...ttForm, endTime: e.target.value })}
                  required
                  className={fieldCls}
                />
              </div>
            </div>

            <div>
              <label className="block text-[12px] font-medium text-ink-3 mb-1.5">Course code</label>
              <input aria-label="Course code"
                type="text"
                value={ttForm.courseCode}
                onChange={(e) => setTtForm({ ...ttForm, courseCode: e.target.value })}
                placeholder="e.g. CS201"
                className={fieldCls}
              />
            </div>

            <div>
              <label className="block text-[12px] font-medium text-ink-3 mb-1.5">Lab session title</label>
              <input aria-label="Lab session title"
                type="text"
                value={ttForm.title}
                onChange={(e) => setTtForm({ ...ttForm, title: e.target.value })}
                required
                placeholder="e.g. Deep Learning Practical"
                className={fieldCls}
              />
            </div>

            <div>
              <label className="block text-[12px] font-medium text-ink-3 mb-1.5">Instructor / Coordinator</label>
              <input aria-label="Instructor / Coordinator"
                type="text"
                value={ttForm.instructor}
                onChange={(e) => setTtForm({ ...ttForm, instructor: e.target.value })}
                placeholder="e.g. Prof. Sneha Sen"
                className={fieldCls}
              />
            </div>

            <button
              type="submit"
              className="w-full h-10 rounded-xl bg-accent hover:bg-accent-strong text-white font-semibold text-xs shadow-brand transition-colors"
            >
              Add to Mon–Fri timetable
            </button>
          </form>
        </div>
      )}

      {/* TAB 2: HOLIDAYS, EXTRA WORKING DAYS & CUSTOM HOURS */}
      {tab === 'OVERRIDES' && (
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start">
          <section className="xl:col-span-8 fl-card overflow-hidden">
            <div className="px-6 py-4 border-b border-sunk">
              <h2 className="text-[14px] font-bold text-ink">Date exceptions (Holidays &amp; Extra days)</h2>
              <p className="text-xs text-ink-3 mt-0.5">
                Close the lab on holidays, open extra weekend days, or customize hours for specific dates
              </p>
            </div>

            {(Array.isArray(overrides) ? overrides : []).length === 0 ? (
              <div className="py-12 text-center text-xs text-ink-3">
                No holidays or extra-day overrides configured yet. Add one on the right.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="text-[12px] font-medium text-ink-4 border-b border-sunk">
                    <tr>
                      <th className="py-3 px-6 font-medium">Date</th>
                      <th className="py-3 px-4 font-medium">Type</th>
                      <th className="py-3 px-4 font-medium">Hours</th>
                      <th className="py-3 px-4 font-medium">Reason</th>
                      <th className="py-3 px-6 font-medium text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-sunk tabular-nums">
                    {(Array.isArray(overrides) ? overrides : []).map(o => {
                      const isHol = o.override_type === 'HOLIDAY';
                      return (
                        <tr key={o.override_id} className="hover:bg-sunk">
                          <td className="py-4 px-6 font-mono font-bold text-ink">{o.override_date}</td>
                          <td className="py-4 px-4">
                            <span
                              className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-[12px] font-semibold ${
                                isHol
                                  ? 'bg-bad-soft text-bad'
                                  : o.override_type === 'EXTRA_DAY'
                                  ? 'bg-ok-soft text-ok'
                                  : 'bg-accent-soft text-accent'
                              }`}
                            >
                              {isHol ? 'Holiday, closed' : o.override_type === 'EXTRA_DAY' ? 'Extra day, open' : 'Custom hours'}
                            </span>
                          </td>
                          <td className="py-4 px-4 font-mono text-ink-2">
                            {isHol ? 'Closed' : `${o.open_time || '09:00'} – ${o.close_time || '18:00'}`}
                            {o.ignore_timetable ? ' (No classes)' : ''}
                          </td>
                          <td className="py-4 px-4 text-ink">{o.reason}</td>
                          <td className="py-4 px-6 text-right">
                            <button
                              type="button"
                              onClick={() => handleDeleteOverride(o.override_date)}
                              className="text-xs font-semibold text-bad hover:underline"
                            >
                              Remove
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <form onSubmit={handleSaveOverride} className="xl:col-span-4 fl-card p-6 space-y-4">
            <div>
              <h2 className="text-[14px] font-bold text-ink">Add holiday or extra day</h2>
              <p className="text-xs text-ink-3 mt-0.5">Overrides standard Mon–Fri availability for one date</p>
            </div>

            <div>
              <label className="block text-[12px] font-medium text-ink-3 mb-1.5">Target date</label>
              <input aria-label="Target date"
                type="date"
                min={getTodayStr()}
                value={ovrForm.overrideDate}
                onChange={(e) => setOvrForm({ ...ovrForm, overrideDate: e.target.value })}
                required
                className={fieldCls}
              />
            </div>

            <div>
              <label className="block text-[12px] font-medium text-ink-3 mb-1.5">Override type</label>
              <select aria-label="Override type"
                value={ovrForm.overrideType}
                onChange={(e) => {
                  const nextType = e.target.value;
                  setOvrForm({
                    ...ovrForm,
                    overrideType: nextType,
                    reason:
                      nextType === 'HOLIDAY'
                        ? 'Institute Holiday'
                        : nextType === 'EXTRA_DAY'
                        ? 'Extra Open Lab Day (No Regular Classes)'
                        : 'Extended Exam Preparation Hours'
                  });
                }}
                className={fieldCls}
              >
                <option value="HOLIDAY">Holiday (Close Lab L-106)</option>
                <option value="EXTRA_DAY">Extra Day (Open on Weekend / Special Day)</option>
                <option value="CUSTOM_HOURS">Custom Open / Close Hours</option>
              </select>
            </div>

            {ovrForm.overrideType !== 'HOLIDAY' && (
              <>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[12px] font-medium text-ink-3 mb-1.5">Open time</label>
                    <input aria-label="Open time"
                      type="time"
                      value={ovrForm.openTime}
                      onChange={(e) => setOvrForm({ ...ovrForm, openTime: e.target.value })}
                      className={fieldCls}
                    />
                  </div>
                  <div>
                    <label className="block text-[12px] font-medium text-ink-3 mb-1.5">Close time</label>
                    <input aria-label="Close time"
                      type="time"
                      value={ovrForm.closeTime}
                      onChange={(e) => setOvrForm({ ...ovrForm, closeTime: e.target.value })}
                      className={fieldCls}
                    />
                  </div>
                </div>

                <label className="flex items-center gap-2.5 text-xs text-ink-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={ovrForm.ignoreTimetable}
                    onChange={(e) => setOvrForm({ ...ovrForm, ignoreTimetable: e.target.checked })}
                    className="rounded border-line-strong text-accent"
                  />
                  <span>Cancel Mon–Fri academic classes on this date</span>
                </label>
              </>
            )}

            <div>
              <label className="block text-[12px] font-medium text-ink-3 mb-1.5">Reason / announcement</label>
              <input aria-label="Reason / announcement"
                type="text"
                value={ovrForm.reason}
                onChange={(e) => setOvrForm({ ...ovrForm, reason: e.target.value })}
                required
                className={fieldCls}
              />
            </div>

            <button
              type="submit"
              className="w-full h-10 rounded-xl bg-accent hover:bg-accent-strong text-white font-semibold text-xs shadow-brand transition-colors"
            >
              Save date override
            </button>
          </form>
        </div>
      )}

      {/* TAB 3: TICKET RELEASES (BOOKING WINDOWS LIKE MOVIE TICKETS) */}
      {tab === 'TICKETS' && (
        <div className="space-y-5">
          {/* Ticket Gate Mode Switch Card */}
          <div className="fl-card p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-bold text-ink">Require admin ticket release before booking</h2>
                <span
                  className={`px-2.5 py-0.5 rounded-full text-[12px] font-semibold ${
                    requireTicketRelease ? 'bg-ok-soft text-ok' : 'bg-sunk text-ink-3'
                  }`}
                >
                  {requireTicketRelease ? 'Gate Active' : 'Flexible Mode'}
                </span>
              </div>
              <p className="text-xs text-ink-3 mt-1">
                When enabled, students can ONLY book dates and intervals where you have explicitly released tickets below (just like movie ticket drops).
              </p>
            </div>

            <button
              type="button"
              role="switch"
              aria-checked={requireTicketRelease}
              onClick={handleToggleTicketMode}
              className={`w-12 h-6 rounded-full p-0.5 flex items-center transition-colors shrink-0 ${
                requireTicketRelease ? 'bg-accent justify-end' : 'bg-line-strong justify-start'
              }`}
            >
              <span className="w-5 h-5 rounded-full bg-white shadow-sm block" />
            </button>
          </div>

          {/* Upcoming 14-Day Date Coverage & Status Strip */}
          <div className="fl-card p-5">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4">
              <div>
                <div className="flex items-center gap-2">
                  <h3 className="text-sm font-bold text-ink">Upcoming 14-Day Ticket Coverage</h3>
                  <span className="px-2 py-0.5 rounded-full text-[12px] font-semibold bg-accent-soft text-accent border border-accent-soft">
                    {coverageDays.filter(d => d.release && d.release.status === 'RELEASED').length} of 14 Days Released
                  </span>
                </div>
                <p className="text-xs text-ink-3 mt-0.5">
                  Live calendar status: See exactly which upcoming dates have active ticket drops. Click “+ Release” on any unreleased day to open it immediately.
                </p>
              </div>

              <div className="flex items-center gap-1.5 self-start sm:self-auto">
                <span className="text-[12px] font-medium text-ink-3">Quick extend:</span>
                <button
                  type="button"
                  onClick={() => handleBulkRelease(7)}
                  className="px-2.5 py-1 rounded-lg text-[12px] font-semibold bg-sunk hover:bg-accent-soft border border-line text-accent transition-colors"
                >
                  + Next 7 Days
                </button>
                <button
                  type="button"
                  onClick={() => handleBulkRelease(14)}
                  className="px-2.5 py-1 rounded-lg text-[12px] font-semibold bg-sunk hover:bg-accent-soft border border-line text-accent transition-colors"
                >
                  + Next 14 Days
                </button>
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-7 gap-2.5">
              {coverageDays.map(d => {
                const isReleased = d.release && d.release.status === 'RELEASED';
                const isPaused = d.release && d.release.status === 'PAUSED';
                const isHoliday = d.override && d.override.override_type === 'HOLIDAY';

                return (
                  <div
                    key={d.iso}
                    className={`p-3 rounded-xl border flex flex-col justify-between transition-all ${
                      isReleased
                        ? 'bg-ok-soft border-ok-line'
                        : isPaused
                        ? 'bg-warn-soft border-warn-line'
                        : isHoliday
                        ? 'bg-bad-soft border-bad-line'
                        : 'bg-sunk border-line'
                    }`}
                  >
                    <div>
                      <div className="flex items-center justify-between">
                        <span className="text-[12px] font-bold text-ink-3">{d.dayName}</span>
                        {d.isToday && (
                          <span className="px-1.5 py-0.2 rounded text-[12px] font-bold bg-accent text-white">
                            Today
                          </span>
                        )}
                      </div>
                      <div className="text-xs font-bold text-ink mt-1 font-mono">{d.formattedDate}</div>
                      <div className="text-[12px] text-ink-4 font-mono">{d.iso}</div>
                    </div>

                    <div className="mt-3 pt-2 border-t border-black/5">
                      {isHoliday ? (
                        <div className="text-[12px] font-semibold text-bad flex items-center gap-1">
                          <span className="material-symbols-outlined text-[13px]">block</span>
                          <span>Holiday</span>
                        </div>
                      ) : isReleased ? (
                        <div className="space-y-0.5">
                          <div className="text-[12px] font-bold text-ok flex items-center gap-1">
                            <span className="material-symbols-outlined text-[14px]">check_circle</span>
                            <span>Released</span>
                          </div>
                          <div className="text-[12px] text-ok font-mono font-medium">
                            {d.release.remaining_tickets} / {d.release.total_tickets} left
                          </div>
                        </div>
                      ) : isPaused ? (
                        <div className="space-y-1">
                          <div className="text-[12px] font-semibold text-warn flex items-center gap-1">
                            <span className="material-symbols-outlined text-[13px]">pause_circle</span>
                            <span>Paused</span>
                          </div>
                          <button
                            type="button"
                            onClick={() => handlePatchRelease(d.release.release_id, 'RELEASED')}
                            className="w-full py-0.5 rounded text-[12px] font-bold bg-ok-soft text-ok hover:bg-ok-line"
                          >
                            Resume
                          </button>
                        </div>
                      ) : (
                        <div className="space-y-1.5">
                          <div className="text-[12px] text-ink-4 font-medium">Not released</div>
                          <button
                            type="button"
                            onClick={() => handleQuickReleaseForDate(d.iso)}
                            className="w-full py-1 rounded-lg text-[12px] font-bold bg-accent hover:bg-accent-strong text-white transition-colors shadow-sm flex items-center justify-center gap-0.5"
                          >
                            <span className="material-symbols-outlined text-[12px]">add</span>
                            <span>Release</span>
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start">
            {/* Ticket Drops Table (8 cols) */}
            <section className="xl:col-span-8 fl-card overflow-hidden">
              <div className="px-6 py-4 border-b border-sunk">
                <h2 className="text-[14px] font-bold text-ink">Released ticket windows</h2>
                <p className="text-xs text-ink-3 mt-0.5">Live claimed vs remaining tickets per drop</p>
              </div>

              {(Array.isArray(releases) ? releases : []).length === 0 ? (
                <div className="py-12 text-center text-xs text-ink-3">
                  No ticket releases created yet. Release a day or window on the right.
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="text-[12px] font-medium text-ink-4 border-b border-sunk">
                      <tr>
                        <th className="py-3 px-6 font-medium">Date &amp; Window</th>
                        <th className="py-3 px-4 font-medium">Release title</th>
                        <th className="py-3 px-4 font-medium">Tickets</th>
                        <th className="py-3 px-4 font-medium">Status</th>
                        <th className="py-3 px-6 font-medium text-right">Controls</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-sunk tabular-nums">
                      {(Array.isArray(releases) ? releases : []).map(rel => {
                        const pct = Math.min(100, Math.round((rel.claimed_tickets / Math.max(1, rel.total_tickets)) * 100));
                        const pill =
                          rel.status === 'RELEASED'
                            ? 'bg-ok-soft text-ok'
                            : rel.status === 'PAUSED'
                            ? 'bg-warn-soft text-warn'
                            : 'bg-bad-soft text-bad';
                        return (
                          <tr key={rel.release_id} className="hover:bg-sunk">
                            <td className="py-4 px-6 whitespace-nowrap">
                              <div className="font-mono font-bold text-ink">{rel.release_date}</div>
                              <div className="font-mono text-[12px] text-ink-3">
                                {rel.start_time} – {rel.end_time}
                              </div>
                            </td>
                            <td className="py-4 px-4 font-semibold text-ink">{rel.title}</td>
                            <td className="py-4 px-4">
                              <div className="font-mono text-[12.5px] font-semibold text-ink">
                                {rel.remaining_tickets} left <span className="text-ink-4 font-normal">/ {rel.total_tickets}</span>
                              </div>
                              <div className="w-24 h-1.5 rounded-full bg-line mt-1 overflow-hidden">
                                <div className="h-full bg-accent rounded-full" style={{ width: `${pct}%` }} />
                              </div>
                            </td>
                            <td className="py-4 px-4">
                              <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-[12px] font-semibold ${pill}`}>
                                {rel.status}
                              </span>
                            </td>
                            <td className="py-4 px-6 text-right whitespace-nowrap">
                              <div className="inline-flex items-center gap-1.5">
                                {rel.status !== 'RELEASED' ? (
                                  <button
                                    type="button"
                                    onClick={() => handlePatchRelease(rel.release_id, 'RELEASED')}
                                    className="px-2.5 py-1 rounded-lg bg-ok-soft text-ok text-[12px] font-semibold"
                                  >
                                    Release
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    onClick={() => handlePatchRelease(rel.release_id, 'PAUSED')}
                                    className="px-2.5 py-1 rounded-lg bg-warn-soft text-warn text-[12px] font-semibold"
                                  >
                                    Pause
                                  </button>
                                )}
                                {rel.status !== 'CLOSED' && (
                                  <button
                                    type="button"
                                    onClick={() => handlePatchRelease(rel.release_id, 'CLOSED')}
                                    className="px-2.5 py-1 rounded-lg bg-sunk text-ink-2 text-[12px] font-semibold"
                                  >
                                    Close
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() => handleDeleteRelease(rel.release_id)}
                                  className="p-1 text-ink-4 hover:text-bad"
                                  title="Delete release"
                                >
                                  <span className="material-symbols-outlined text-[16px]">delete</span>
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            {/* Release New Tickets Form (4 cols) */}
            <form onSubmit={handleCreateRelease} className="xl:col-span-4 fl-card p-6 space-y-4">
              <div>
                <h2 className="text-[14px] font-bold text-ink">Release new tickets</h2>
                <p className="text-xs text-ink-3 mt-0.5">Open a bookable ticket batch for students</p>
              </div>

              <div>
                <label className="block text-[12px] font-medium text-ink-3 mb-1.5">Release date</label>
                <input aria-label="Release date"
                  type="date"
                  min={getTodayStr()}
                  value={relForm.releaseDate}
                  onChange={(e) => setRelForm({ ...relForm, releaseDate: e.target.value })}
                  required
                  className={fieldCls}
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[12px] font-medium text-ink-3 mb-1.5">Window start</label>
                  <input aria-label="Window start"
                    type="time"
                    value={relForm.startTime}
                    onChange={(e) => setRelForm({ ...relForm, startTime: e.target.value })}
                    className={fieldCls}
                  />
                </div>
                <div>
                  <label className="block text-[12px] font-medium text-ink-3 mb-1.5">Window end</label>
                  <input aria-label="Window end"
                    type="time"
                    value={relForm.endTime}
                    onChange={(e) => setRelForm({ ...relForm, endTime: e.target.value })}
                    className={fieldCls}
                  />
                </div>
              </div>

              <div>
                <label className="block text-[12px] font-medium text-ink-3 mb-1.5">Batch title</label>
                <input aria-label="Batch title"
                  type="text"
                  value={relForm.title}
                  onChange={(e) => setRelForm({ ...relForm, title: e.target.value })}
                  required
                  className={fieldCls}
                />
              </div>

              <div>
                <label className="block text-[12px] font-medium text-ink-3 mb-1.5">Ticket quota (1 – 84 seats)</label>
                <input aria-label="Ticket quota (1 – 84 seats)"
                  type="number"
                  min={1}
                  max={84}
                  value={relForm.totalTickets}
                  onChange={(e) => setRelForm({ ...relForm, totalTickets: parseInt(e.target.value, 10) || 84 })}
                  className={fieldCls}
                />
              </div>

              <button
                type="submit"
                className="w-full h-10 rounded-xl bg-accent hover:bg-accent-strong text-white font-semibold text-xs shadow-brand transition-colors"
              >
                Release tickets now
              </button>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

