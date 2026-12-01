import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useAuth } from '../context/AuthContext';
import { useSocket } from '../context/SocketContext';

function getTodayStr() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function getInitialDateStr() {
  const now = new Date();
  if (now.getHours() >= 18) {
    const tomorrow = new Date(now.getTime() + 24 * 3600 * 1000);
    const y = tomorrow.getFullYear();
    const m = String(tomorrow.getMonth() + 1).padStart(2, '0');
    const day = String(tomorrow.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }
  return getTodayStr();
}

function getInitialTimeWindow() {
  const now = new Date();
  const currentHour = now.getHours();
  if (currentHour >= 18 || currentHour < 9) {
    return { start: '10:00', end: '12:00' };
  }
  const nextStart = Math.min(17, currentHour + 1);
  const nextEnd = Math.min(18, nextStart + 1);
  return {
    start: `${String(nextStart).padStart(2, '0')}:00`,
    end: `${String(nextEnd).padStart(2, '0')}:00`
  };
}

function calcDurationMinutes(start, end) {
  const [sh, sm] = String(start || '10:00').split(':').map(Number);
  const [eh, em] = String(end || '12:00').split(':').map(Number);
  return (eh * 60 + em) - (sh * 60 + sm);
}

function calcDurationLabel(start, end) {
  const diff = calcDurationMinutes(start, end);
  if (diff <= 0) return 'Invalid';
  const h = Math.floor(diff / 60);
  const m = diff % 60;
  return `${h} h ${String(m).padStart(2, '0')} min`;
}

export default function WorkstationMapView({ onNavigateToPass }) {
  const { currentUser, profile, refreshProfile } = useAuth();
  const { subscribe } = useSocket();

  const [selectedDate, setSelectedDate] = useState(getInitialDateStr);
  const [startTime, setStartTime] = useState(() => getInitialTimeWindow().start);
  const [endTime, setEndTime] = useState(() => getInitialTimeWindow().end);
  const [availability, setAvailability] = useState(null);
  const [selectedMachineIds, setSelectedMachineIds] = useState([]);
  const [purpose, setPurpose] = useState('ML coursework & CUDA lab');
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState(null);
  const [error, setError] = useState('');

  const fetchAvailability = useCallback(async () => {
    try {
      setError('');
      const params = new URLSearchParams({
        labId: 'L106',
        date: selectedDate,
        start: startTime,
        end: endTime,
        _t: String(Date.now())
      });
      const res = await fetch(`/api/v1/availability?${params.toString()}`, {
        cache: 'no-store'
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to check availability');
      setAvailability(data);
      // Prune any previously selected seat that became BOOKED or MAINTENANCE on the new interval
      const wsList = data.workstations || [];
      setSelectedMachineIds(prev =>
        prev.filter(id => {
          const found = wsList.find(w => w.machine_id === id);
          if (!found) return false;
          const st = (found.slot_status || found.status || '').toUpperCase();
          return st !== 'BOOKED' && st !== 'MAINTENANCE' && st !== 'OFFLINE';
        })
      );
    } catch (e) {
      setError(e.message || 'Unable to load Lab L-106 workstation availability.');
    } finally {
      setLoading(false);
    }
  }, [selectedDate, startTime, endTime]);

  const mapSectionRef = useRef(null);

  const handleCheckAvailability = async (e) => {
    if (e && e.preventDefault) e.preventDefault();
    await fetchAvailability();
    setTimeout(() => {
      if (mapSectionRef.current) {
        mapSectionRef.current.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }, 60);
  };

  useEffect(() => {
    setLoading(true);
    fetchAvailability();
  }, [fetchAvailability]);

  useEffect(() => {
    const unsubs = [
      subscribe('SLOT_UPDATED', fetchAvailability),
      subscribe('booking.confirmed', fetchAvailability),
      subscribe('booking.cancelled', fetchAvailability),
      subscribe('workstation.status_changed', fetchAvailability),
      subscribe('TIMETABLE_CHANGED', fetchAvailability),
      subscribe('OVERRIDE_CHANGED', fetchAvailability),
      subscribe('TICKET_RELEASE_CHANGED', fetchAvailability)
    ];
    return () => unsubs.forEach(fn => fn && fn());
  }, [subscribe, fetchAvailability]);

  const allWorkstations = availability?.workstations || [];
  const blockA = useMemo(() => allWorkstations.filter(w => (w.block_code || 'A') === 'A'), [allWorkstations]);
  const blockB = useMemo(() => allWorkstations.filter(w => w.block_code === 'B'), [allWorkstations]);

  const groupRows = (list, expectedRows) => {
    const map = {};
    for (let r = 1; r <= expectedRows; r++) map[r] = [];
    list.forEach(w => {
      const r = Number(w.row_num) || 1;
      if (!map[r]) map[r] = [];
      map[r].push(w);
    });
    Object.values(map).forEach(arr => arr.sort((a, b) => (a.seat_num || 0) - (b.seat_num || 0)));
    return map;
  };

  const rowsA = useMemo(() => groupRows(blockA, 6), [blockA]);
  const rowsB = useMemo(() => groupRows(blockB, 4), [blockB]);

  const toggleSelectSeat = (ws) => {
    const st = (ws.slot_status || ws.status || '').toUpperCase();
    if (st === 'MAINTENANCE' || st === 'OFFLINE') {
      setError(`Workstation ${ws.display_label || ws.machine_id} is currently offline for maintenance.`);
      return;
    }
    if (st === 'BOOKED' || st === 'OCCUPIED') {
      const neighbor = freeWorkstations.find(w => w.block_code === ws.block_code && Math.abs((w.seat_num || 0) - (ws.seat_num || 0)) <= 2);
      if (neighbor) {
        setError(`${ws.display_label || ws.machine_id} is already reserved. Suggested available system in ${ws.block_code === 'A' ? 'Block A' : 'Block B'}: ${neighbor.display_label}. (Click green systems or "Auto-fill 3 free seats").`);
      } else {
        setError(`${ws.display_label || ws.machine_id} is already reserved for this interval. Pick any green workstation.`);
      }
      return;
    }

    setError('');
    setSelectedMachineIds(prev => {
      if (prev.includes(ws.machine_id)) {
        return prev.filter(id => id !== ws.machine_id);
      }
      if (prev.length >= 3) {
        return [...prev.slice(0, 2), ws.machine_id];
      }
      return [...prev, ws.machine_id];
    });
  };

  const handleSubmit = async () => {
    setSubmitting(true);
    setFeedback(null);
    setError('');
    try {
      const cleanPurpose = (purpose || '').trim();
      const res = await fetch('/api/v1/booking-requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-user-id': currentUser },
        body: JSON.stringify({
          bookingDate: selectedDate,
          startTime,
          endTime,
          preferredMachineId: selectedMachineIds[0] || null,
          preferredWorkstations: selectedMachineIds,
          computePurpose: cleanPurpose.length >= 3 ? cleanPurpose : 'Academic Lab Work',
          researchField: profile?.user?.department || 'Computer Science',
          allocationMode: 'AUTO'
        })
      });
      const data = await res.json();
      if (!res.ok) {
        setFeedback({ type: 'error', text: data.error || 'Booking request could not be submitted.' });
      } else if (data.status === 'CONFIRMED' || data.booking?.bookingId) {
        const assignedLabel = data.booking?.displayLabel || data.booking?.machineId || 'Lab L-106';
        setFeedback({
          type: 'success',
          text: `Confirmed immediately on ${assignedLabel} (${data.startTime || startTime}–${data.endTime || endTime}). Your QR pass is ready.`,
          canOpenPass: true
        });
        setSelectedMachineIds([]);
        await fetchAvailability();
        await refreshProfile();
      } else {
        setFeedback({
          type: 'info',
          text: `Request queued for fairness allocation (${selectedDate}, ${data.startTime || startTime}–${data.endTime || endTime}). Priority snapshot: ${data.priorityScore ?? profile?.fairness?.current_score ?? 100} pts.`
        });
        setSelectedMachineIds([]);
        await fetchAvailability();
      }
    } catch (e) {
      setFeedback({ type: 'error', text: e.message });
    } finally {
      setSubmitting(false);
    }
  };

  const score = profile?.fairness?.current_score ?? 100;
  const durationMins = calcDurationMinutes(startTime, endTime);
  const durationLabel = calcDurationLabel(startTime, endTime);
  const exceedsMax2Hrs = durationMins > 120;
  const tooShort = durationMins > 0 && durationMins < 30;
  const isPastDate = selectedDate < getTodayStr();
  const isPastTime = useMemo(() => {
    if (selectedDate !== getTodayStr()) return false;
    const now = new Date();
    const curMin = now.getHours() * 60 + now.getMinutes();
    const [sh, sm] = String(startTime || '00:00').split(':').map(Number);
    const [eh, em] = String(endTime || '00:00').split(':').map(Number);
    return (eh * 60 + em) <= curMin || (sh * 60 + sm) < curMin;
  }, [selectedDate, startTime, endTime]);
  const daySchedule = availability?.daySchedule;
  const intervalSchedule = availability?.intervalSchedule;
  const scheduleBlocked = Boolean(intervalSchedule && !intervalSchedule.allowed) || isPastDate || isPastTime;
  const matchingRelease = intervalSchedule?.matchingRelease || daySchedule?.ticketReleases?.find(r => r.status === 'RELEASED') || null;
  const selectedObjects = selectedMachineIds
    .map(id => allWorkstations.find(w => w.machine_id === id))
    .filter(Boolean);

  const freeWorkstations = useMemo(() => {
    return allWorkstations.filter(w => {
      const isMaint =
        w.status === 'MAINTENANCE' ||
        w.operational_status === 'MAINTENANCE' ||
        w.hardware_state === 'MAINTENANCE' ||
        Boolean(w.is_maintenance) ||
        w.status === 'OFFLINE';
      const isBooked =
        (w.slot_status || '').toUpperCase() === 'BOOKED' ||
        (w.slot_status || '').toUpperCase() === 'OCCUPIED';
      return !isMaint && !isBooked && w.slot_available !== false;
    });
  }, [allWorkstations]);

  const bookedSelected = useMemo(() => {
    return selectedObjects.filter(w => {
      const isMaint =
        w.status === 'MAINTENANCE' ||
        w.operational_status === 'MAINTENANCE' ||
        w.hardware_state === 'MAINTENANCE' ||
        Boolean(w.is_maintenance) ||
        w.status === 'OFFLINE';
      const isBooked =
        (w.slot_status || '').toUpperCase() === 'BOOKED' ||
        (w.slot_status || '').toUpperCase() === 'OCCUPIED';
      return isMaint || isBooked || w.slot_available === false;
    });
  }, [selectedObjects]);

  const alternativeSlots = useMemo(() => {
    if (!availability?.slots) return [];
    return availability.slots.filter(s => {
      if (s.start_time === startTime && s.end_time === endTime) return false;
      return (s.available_count || 0) > 0;
    });
  }, [availability?.slots, startTime, endTime]);

  const autoPickFreeSeats = () => {
    if (freeWorkstations.length === 0) return;
    const top3 = freeWorkstations.slice(0, 3).map(w => w.machine_id);
    setSelectedMachineIds(top3);
  };

  const replaceBookedWithFree = () => {
    const validIds = selectedMachineIds.filter(id => {
      const obj = allWorkstations.find(w => w.machine_id === id);
      if (!obj) return false;
      const isMaint =
        obj.status === 'MAINTENANCE' ||
        obj.operational_status === 'MAINTENANCE' ||
        obj.hardware_state === 'MAINTENANCE' ||
        Boolean(obj.is_maintenance) ||
        obj.status === 'OFFLINE';
      const isBooked =
        (obj.slot_status || '').toUpperCase() === 'BOOKED' ||
        (obj.slot_status || '').toUpperCase() === 'OCCUPIED';
      return !isMaint && !isBooked && obj.slot_available !== false;
    });
    const need = 3 - validIds.length;
    const availableToAdd = freeWorkstations
      .filter(w => !validIds.includes(w.machine_id))
      .slice(0, need)
      .map(w => w.machine_id);
    setSelectedMachineIds([...validIds, ...availableToAdd]);
  };

  const summary = availability?.summary;
  const bookedRatio = summary && summary.onlineCount > 0
    ? summary.slotBookedCount / summary.onlineCount
    : 0;
  const isHighDemand = bookedRatio >= 0.4 || (summary?.slotPendingCount || 0) > 0;

  const renderTile = (ws) => {
    const rankIndex = selectedMachineIds.indexOf(ws.machine_id);
    const isSelected = rankIndex !== -1;
    const st = (ws.slot_status || ws.status || 'AVAILABLE').toUpperCase();
    const numStr = String(ws.seat_num || 1).padStart(2, '0');

    // Seat keys: free = white, your pick = teal, requested = dashed amber, taken = solid ink,
    // out of service = hatched. State is carried by fill and outline, not by red/green alone.
    let tileStyle = 'bg-surface border-line-strong border-b-[3px] text-ink hover:border-accent hover:bg-accent-soft cursor-pointer';
    let tileBg;
    if (isSelected) {
      tileStyle = 'bg-accent border-accent-strong border-b-[3px] text-white cursor-pointer z-10';
    } else if (st === 'BOOKED') {
      tileStyle = 'bg-ink/85 border-ink border-b-[3px] text-surface/60 cursor-not-allowed';
    } else if (st === 'PENDING') {
      tileStyle = 'bg-warn-soft border-warn-strong border-dashed text-warn hover:bg-warn-soft/70 cursor-pointer';
    } else if (st === 'MAINTENANCE' || st === 'OFFLINE') {
      tileStyle = 'border-line text-ink-4 cursor-not-allowed';
      tileBg = { backgroundImage: 'repeating-linear-gradient(135deg, rgb(var(--sunk)) 0 4px, rgb(var(--surface)) 4px 8px)' };
    }
    const stateWord = isSelected ? `your choice ${rankIndex + 1}` : ({ BOOKED: 'taken', PENDING: 'requested', MAINTENANCE: 'out of service', OFFLINE: 'out of service' }[st] || 'free');

    return (
      <div
        key={ws.machine_id}
        role="button"
        tabIndex={st === 'BOOKED' || st === 'MAINTENANCE' || st === 'OFFLINE' ? -1 : 0}
        onClick={() => toggleSelectSeat(ws)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            toggleSelectSeat(ws);
          }
        }}
        title={`${ws.display_label || ws.machine_id}: ${stateWord}`}
        aria-label={`${ws.display_label || ws.machine_id}, ${stateWord}`}
        aria-pressed={isSelected}
        aria-disabled={st === 'BOOKED' || st === 'MAINTENANCE' || st === 'OFFLINE'}
        style={tileBg}
        className={`relative overflow-visible h-9 sm:h-10 rounded-lg border text-[12px] sm:text-[13px] font-mono font-medium tabular-nums select-none transition-colors flex items-center justify-center ${tileStyle}`}
      >
        <span>{numStr}</span>
        {isSelected && (
          <span className="absolute -top-2 -right-2 w-5 h-5 rounded-full bg-ink text-white text-[12px] font-semibold flex items-center justify-center ring-2 ring-surface z-30 pointer-events-none">
            {rankIndex + 1}
          </span>
        )}
      </div>
    );
  };

  return (
    <div className="flex flex-col w-full gap-5">
      {/* Page Title Row */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 className="text-[26px] font-bold tracking-tight text-ink leading-tight">
            Book a workstation
          </h1>
          <p className="text-[13px] text-ink-3 mt-1">
            Choose a time, then up to three seats in order of preference.
          </p>
        </div>

        <span className="inline-flex items-center px-3 py-1.5 rounded-full bg-accent-soft text-accent text-xs font-semibold tabular-nums self-start sm:self-auto">
          Priority score {score}
        </span>
      </div>

      <section className="fl-card p-5">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-3.5 items-end">
          <div className="lg:col-span-3">
            <label className="block text-[12px] font-medium text-ink-3 mb-1.5">Date</label>
            <input aria-label="Date"
              type="date"
              min={getTodayStr()}
              value={selectedDate}
              onChange={(e) => setSelectedDate(e.target.value)}
              className="w-full h-10 px-3.5 rounded-xl bg-sunk border border-line text-xs font-medium text-ink outline-none focus:bg-white focus:border-accent"
            />
          </div>

          <div className="lg:col-span-2">
            <label className="block text-[12px] font-medium text-ink-3 mb-1.5">Start time</label>
            <input aria-label="Start time"
              type="time"
              value={startTime}
              onChange={(e) => setStartTime(e.target.value)}
              className="w-full h-10 px-3.5 rounded-xl bg-sunk border border-line text-xs font-medium text-ink outline-none focus:bg-white focus:border-accent tabular-nums"
            />
          </div>

          <div className="lg:col-span-2">
            <label className="block text-[12px] font-medium text-ink-3 mb-1.5">End time</label>
            <input aria-label="End time"
              type="time"
              value={endTime}
              onChange={(e) => setEndTime(e.target.value)}
              className="w-full h-10 px-3.5 rounded-xl bg-sunk border border-line text-xs font-medium text-ink outline-none focus:bg-white focus:border-accent tabular-nums"
            />
          </div>

          <div className="lg:col-span-2">
            <label className="block text-[12px] font-medium text-ink-3 mb-1.5">
              Duration <span className="text-accent font-semibold">(Max 2 hrs)</span>
            </label>
            <div
              className={`w-full h-10 px-3.5 rounded-xl border text-xs font-semibold flex items-center tabular-nums ${
                exceedsMax2Hrs || durationLabel === 'Invalid' || tooShort
                  ? 'bg-bad-soft border-bad-line text-bad'
                  : 'bg-sunk border-line text-ink'
              }`}
            >
              {durationLabel}
            </div>
          </div>

          <div className="lg:col-span-3 flex justify-end">
            <button
              type="button"
              onClick={handleCheckAvailability}
              className="w-full lg:w-auto h-10 px-5 rounded-xl bg-accent hover:bg-accent-strong text-white font-semibold text-xs shadow-brand transition-colors"
            >
              Check availability
            </button>
          </div>
        </div>

        {/* Live Day Schedule, Mon–Fri Academic Timetable & Ticket Release Strip */}
        {daySchedule && (
          <div className="mt-4 pt-3.5 border-t border-sunk flex flex-wrap items-center justify-between gap-2.5 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold text-ink">
                {daySchedule.dayName} ({daySchedule.openTime}–{daySchedule.closeTime})
              </span>

              {!daySchedule.isOpen ? (
                <span className="px-2.5 py-0.5 rounded-full bg-bad-soft text-bad font-semibold text-[12px]">
                  Closed: {daySchedule.closureReason || 'Holiday'}
                </span>
              ) : daySchedule.override ? (
                <span className="px-2.5 py-0.5 rounded-full bg-ok-soft text-ok font-semibold text-[12px]">
                  {daySchedule.override.override_type === 'EXTRA_DAY' ? 'Extra lab day' : 'Custom hours'}: {daySchedule.override.reason}
                </span>
              ) : null}

              {(daySchedule.blockedSessions || []).map(cls => (
                <span
                  key={cls.entry_id}
                  className="px-2.5 py-0.5 rounded-full bg-warn-soft text-warn border border-warn-line font-medium text-[12px] tabular-nums"
                >
                  Academic Lab: {cls.course_code ? `${cls.course_code} ` : ''}{cls.start_time}–{cls.end_time}
                </span>
              ))}
            </div>

            <div>
              {matchingRelease ? (
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-ok-soft text-ok font-semibold text-[12px] tabular-nums">
                  <span className="w-1.5 h-1.5 rounded-full bg-ok" />
                  {matchingRelease.remaining_tickets} of {matchingRelease.total_tickets} tickets left
                </span>
              ) : daySchedule.requireTicketRelease ? (
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-bad-soft text-bad font-semibold text-[12px]">
                  Tickets not yet released by Admin
                </span>
              ) : (
                <span className="text-[12px] text-ink-3">Up to 2 hours per booking and per day</span>
              )}
            </div>
          </div>
        )}
      </section>

      {exceedsMax2Hrs && (
        <div className="px-4 py-3 rounded-xl bg-bad-soft border border-bad-line text-xs font-medium text-bad">
          Maximum booking limit is 2 hours (120 minutes). Please shorten your time interval.
        </div>
      )}

      {!exceedsMax2Hrs && scheduleBlocked && (
        <div className="px-4 py-3 rounded-xl bg-warn-soft border border-warn-line text-xs font-semibold text-warn flex items-center gap-2">
          <span className="material-symbols-outlined text-[18px]">event_busy</span>
          <span>
            {isPastDate
              ? `Cannot book workstations for a past date (${selectedDate}). Please choose today or a future date.`
              : isPastTime
              ? `Requested interval (${startTime}–${endTime}) has already passed for today. Please choose an upcoming time.`
              : (intervalSchedule?.reason || 'Selected interval is unavailable.')}
          </span>
        </div>
      )}

      {error && (
        <div className="px-4 py-3 rounded-xl bg-bad-soft border border-bad-line text-xs text-bad flex items-center justify-between">
          <span>{error}</span>
          <button type="button" onClick={fetchAvailability} className="font-semibold underline">
            Retry
          </button>
        </div>
      )}

      {feedback && (
        <div
          className={`px-4 py-3.5 rounded-xl border text-xs font-medium flex flex-wrap items-center justify-between gap-3 ${
            feedback.type === 'success'
              ? 'bg-ok-soft border-ok-line text-ok'
              : feedback.type === 'info'
              ? 'bg-accent-soft border-accent-line text-accent-strong'
              : 'bg-bad-soft border-bad-line text-bad'
          }`}
        >
          <span>{feedback.text}</span>
          <div className="flex items-center gap-2">
            {feedback.canOpenPass && onNavigateToPass && (
              <button
                type="button"
                onClick={onNavigateToPass}
                className="px-3 py-1 rounded-lg bg-ok text-white font-semibold"
              >
                View QR pass
              </button>
            )}
            <button type="button" onClick={() => setFeedback(null)} className="opacity-70 hover:opacity-100">
              <span className="material-symbols-outlined text-[16px]">close</span>
            </button>
          </div>
        </div>
      )}

      {/* Main Split: 84-Seat Map (8 cols) + Your Preferences Sidebar (4 cols) */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-stretch">
        {/* Workstation Map Card */}
        <section ref={mapSectionRef} className="xl:col-span-8 fl-card p-5 scroll-mt-3">
          <div className="mb-3">
            <h2 className="text-[15px] font-bold text-ink">Workstation map</h2>
            <p className="text-xs text-ink-3 mt-0.5">
              Live for the time you chose. Tap up to three seats.
            </p>
          </div>

          {/* Availability Status & Fast Actions Bar */}
          <div className="mb-3.5 px-4 py-2.5 rounded-xl bg-sunk border border-line flex flex-wrap items-center justify-between gap-3 text-xs">
            <div className="flex items-center gap-2">
              <span className={`w-2.5 h-2.5 rounded-full ${freeWorkstations.length > 0 ? 'bg-ok' : 'bg-bad'}`} />
              <span className="font-bold text-ink">
                {freeWorkstations.length > 0 ? `${freeWorkstations.length} workstations free` : 'No workstations free'}
              </span>
              <span className="text-ink-3">
                ({startTime}–{endTime}, {selectedDate})
              </span>
            </div>

            <div className="flex items-center gap-2">
              {freeWorkstations.length > 0 && selectedMachineIds.length < 3 && (
                <button
                  type="button"
                  onClick={autoPickFreeSeats}
                  className="px-3 py-1 rounded-lg bg-accent hover:bg-accent-strong text-white font-semibold text-[12px] shadow-xs flex items-center gap-1 transition-colors"
                >
                  Pick 3 free seats for me
                </button>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-[13px] text-ink-2 mb-3.5">
            <span className="inline-flex items-center gap-1.5">
              <span className="w-4 h-4 rounded bg-surface border border-line-strong border-b-2" /> Free
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="w-4 h-4 rounded bg-accent" /> Your pick
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="w-4 h-4 rounded bg-warn-soft border border-dashed border-warn-strong" /> Requested
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="w-4 h-4 rounded bg-ink/85" /> Taken
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="w-4 h-4 rounded border border-line" style={{ backgroundImage: 'repeating-linear-gradient(135deg, rgb(var(--sunk)) 0 3px, rgb(var(--surface)) 3px 6px)' }} /> Out of service
            </span>
          </div>

          {loading ? (
            <div className="space-y-3">
              {Array.from({ length: 6 }).map((_, i) => (
                <div key={i} className="h-10 rounded-lg bg-sunk animate-pulse" />
              ))}
            </div>
          ) : (
            <div className="space-y-4">
              {/* Block A · 60 workstations */}
              <div>
                <div className="flex items-center justify-between mb-1">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-bold text-ink">Block A</span>
                    <span className="text-xs text-ink-4">60 workstations</span>
                  </div>
                  <span className="sm:hidden text-[12px] text-accent font-medium flex items-center gap-0.5">
                    <span className="material-symbols-outlined text-[13px]">swipe</span>
                    <span>Scroll sideways for more seats</span>
                  </span>
                </div>
                <div className="space-y-1 overflow-x-auto pt-3.5 px-2.5 pb-2.5">
                  {[1, 2, 3, 4, 5, 6].map(r => (
                    <div key={r} className="flex items-center gap-2 min-w-[540px] py-1">
                      <span className="w-6 text-[12px] font-medium text-ink-4 shrink-0">R{r}</span>
                      <div className="grid grid-cols-10 gap-1.5 flex-1 overflow-visible">
                        {(rowsA[r] || []).map(ws => renderTile(ws))}
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {/* Block B · 24 workstations */}
              <div>
                <div className="flex items-center justify-between mb-1">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-bold text-ink">Block B</span>
                    <span className="text-xs text-ink-4">24 workstations</span>
                  </div>
                  <span className="sm:hidden text-[12px] text-accent font-medium flex items-center gap-0.5">
                    <span className="material-symbols-outlined text-[13px]">swipe</span>
                    <span>Scroll sideways for more seats</span>
                  </span>
                </div>
                <div className="space-y-1 overflow-x-auto pt-3.5 px-2.5 pb-2.5">
                  {[1, 2, 3, 4].map(r => (
                    <div key={r} className="flex items-center gap-2 min-w-[340px] xl:max-w-[62%] py-1">
                      <span className="w-6 text-[12px] font-medium text-ink-4 shrink-0">R{r}</span>
                      <div className="grid grid-cols-6 gap-1.5 flex-1 overflow-visible">
                        {(rowsB[r] || []).map(ws => renderTile(ws))}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}
        </section>

        {/* Your Preferences Sidebar (4 cols) */}
        <aside className="xl:col-span-4 fl-card p-5 flex flex-col justify-between gap-5">
          <div>
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-[16px] font-semibold text-ink">Your seats</h2>
                <p className="text-[13px] text-ink-3 mt-0.5">Choose up to three. If your first choice is taken, you get the next.</p>
              </div>
            </div>

            {/* Booked Warning & Fast-Replace Action */}
            {bookedSelected.length > 0 && (
              <div className="mt-3 p-3 rounded-xl bg-warn-soft border border-warn-line text-xs text-warn flex flex-col gap-1.5">
                <div className="font-semibold flex items-center gap-1.5">
                  <span className="material-symbols-outlined text-[16px]">warning</span>
                  Preference occupied
                </div>
                <p className="text-[12px] leading-relaxed">
                  {bookedSelected.map(w => w.display_label || w.machine_id).join(', ')} is booked for this interval.
                </p>
                {freeWorkstations.length > 0 && (
                  <button
                    type="button"
                    onClick={replaceBookedWithFree}
                    className="self-start text-[12px] font-bold text-accent underline hover:text-accent-strong"
                  >
                    Swap in a free seat
                  </button>
                )}
              </div>
            )}

            {/* Preference List */}
            <div className="mt-4 space-y-2.5">
              {selectedObjects.length === 0 ? (
                <div className="p-4 rounded-xl bg-sunk border border-dashed border-line-strong text-center text-xs text-ink-3">
                  Tap free seats on the map, or use &ldquo;Pick 3 free seats for me&rdquo;.
                </div>
              ) : (
                selectedObjects.map((ws, idx) => (
                  <div
                    key={ws.machine_id}
                    className="p-3 rounded-xl bg-sunk border border-line flex items-center justify-between gap-3"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <span className="w-6 h-6 rounded-full bg-accent text-white text-[12px] font-bold flex items-center justify-center shrink-0">
                        {idx + 1}
                      </span>
                      <div className="min-w-0">
                        <div className="text-xs font-bold text-ink font-mono truncate">
                          {ws.display_label || ws.machine_id}
                        </div>
                        <div className="text-[12px] text-ink-3">
                          Block {ws.block_code || 'A'}, row {ws.row_num || 1}
                        </div>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => toggleSelectSeat(ws)}
                      className="text-ink-4 hover:text-bad p-1"
                      aria-label="Remove preference"
                    >
                      <span className="material-symbols-outlined text-[16px]">close</span>
                    </button>
                  </div>
                ))
              )}
            </div>

            {/* Quick Available Systems Options */}
            {freeWorkstations.length > 0 ? (
              <div className="mt-4 pt-3.5 border-t border-sunk">
                <div className="flex items-center justify-between text-xs mb-2">
                  <span className="font-semibold text-ink">Available in this slot</span>
                  <span className="text-[12px] text-ok font-bold">{freeWorkstations.length} free</span>
                </div>
                <div className="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto">
                  {freeWorkstations.slice(0, 8).map(ws => {
                    const isSel = selectedMachineIds.includes(ws.machine_id);
                    return (
                      <button
                        key={ws.machine_id}
                        type="button"
                        onClick={() => toggleSelectSeat(ws)}
                        className={`px-2 py-0.5 rounded-lg text-[12px] font-mono font-semibold border transition-all ${
                          isSel
                            ? 'bg-accent border-accent-strong text-white shadow-xs'
                            : 'bg-ok-soft border-ok-line text-ok hover:border-ok-strong'
                        }`}
                        title={`Click to ${isSel ? 'remove' : 'add'} ${ws.display_label || ws.machine_id}`}
                      >
                        {ws.display_label || ws.machine_id}
                      </button>
                    );
                  })}
                </div>
                <p className="text-[12px] text-ink-4 mt-1.5">
                  Click any chip to add. Fallback matching automatically assigns a free seat if needed.
                </p>
              </div>
            ) : (
              alternativeSlots.length > 0 && (
                <div className="mt-4 p-3 rounded-xl bg-bad-soft border border-bad-line text-xs">
                  <div className="font-bold text-bad flex items-center gap-1.5 mb-1">
                    <span className="material-symbols-outlined text-[16px]">event_busy</span>
                    This time is full. Other times today:
                  </div>
                  <div className="flex flex-col gap-1.5 mt-2">
                    {alternativeSlots.slice(0, 3).map(alt => (
                      <button
                        key={alt.slot_id}
                        type="button"
                        onClick={() => {
                          setStartTime(alt.start_time);
                          setEndTime(alt.end_time);
                        }}
                        className="px-2.5 py-1.5 rounded-lg bg-white border border-bad-line hover:border-accent text-[12px] font-semibold text-ink flex items-center justify-between transition-colors"
                      >
                        <span>{alt.start_time} – {alt.end_time}</span>
                        <span className="text-ok font-bold">{alt.available_count} free</span>
                      </button>
                    ))}
                  </div>
                </div>
              )
            )}

            {/* Session Purpose */}
            <div className="mt-4">
              <label className="block text-[12px] font-medium text-ink-3 mb-1">Session note (optional)</label>
              <input aria-label="Session note (optional)"
                type="text"
                value={purpose}
                onChange={(e) => setPurpose(e.target.value)}
                className="w-full h-9 px-3 rounded-xl bg-sunk border border-line text-xs text-ink outline-none focus:bg-white focus:border-accent"
              />
            </div>

            <div className="mt-4 space-y-2.5">
              <div className="p-3.5 rounded-xl bg-warn-soft border border-warn-line">
                <div className="text-xs font-bold text-warn">
                  {isHighDemand ? 'Busy time' : 'Quiet time'}
                </div>
                <p className="text-[12px] text-warn/90 mt-1 leading-relaxed">
                  {isHighDemand
                    ? 'More requests than free PCs are expected. Allocation runs by fairness priority.'
                    : `${summary?.slotAvailableCount ?? 0} of ${summary?.onlineCount ?? 82} online PCs are currently free for this interval.`}
                </p>
              </div>

              <div className="p-3.5 rounded-xl bg-accent-soft border border-accent-soft">
                <div className="text-xs font-bold text-accent-strong">How seats are given out</div>
                <p className="text-[12px] text-accent-strong/85 mt-1 leading-relaxed">
                  If nobody else wants your seat, it is confirmed straight away. If several students want it, the higher priority score wins within a few seconds. If all three of your choices go to others, you get another free PC; you only join the waitlist when every PC is taken.
                </p>
              </div>
            </div>
          </div>

          <div className="pt-2">
            <button
              type="button"
              onClick={handleSubmit}
              disabled={submitting || durationLabel === 'Invalid' || exceedsMax2Hrs || tooShort || scheduleBlocked || Boolean(error)}
              className="w-full h-11 rounded-xl bg-accent hover:bg-accent-strong disabled:opacity-50 text-white font-semibold text-xs shadow-brand transition-colors"
            >
              {submitting ? 'Submitting request...' : scheduleBlocked ? 'Interval unavailable' : 'Submit booking request'}
            </button>
            <p className="text-[12px] text-ink-4 text-center mt-2">
              You can cancel or edit until the round closes
            </p>
          </div>
        </aside>
      </div>

      {/* Mobile Sticky Booking Action Bar */}
      {selectedMachineIds.length > 0 && (
        <div className="sm:hidden fixed bottom-3 left-3 right-3 z-30 p-3 rounded-2xl shadow-2xl border-2 border-accent bg-ink text-white flex items-center justify-between gap-3 animate-in slide-in-from-bottom duration-200">
          <div className="min-w-0 flex-1">
            <div className="text-xs font-bold text-white flex items-center gap-1.5">
              <span className="w-2 h-2 rounded-full bg-ok-strong" />
              <span>{selectedMachineIds.length} seat{selectedMachineIds.length > 1 ? 's' : ''} selected</span>
            </div>
            <div className="text-[12px] text-ink-4 font-mono truncate mt-0.5">
              {startTime}–{endTime}, {selectedObjects.map(o => o.display_label || o.machine_id).join(', ')}
            </div>
          </div>
          <button
            type="button"
            onClick={handleSubmit}
            disabled={submitting || durationLabel === 'Invalid' || exceedsMax2Hrs || tooShort || scheduleBlocked || Boolean(error)}
            className="min-h-[40px] px-4 py-2 rounded-xl bg-accent hover:bg-accent-strong active:bg-accent-strong text-white font-bold text-xs shrink-0 shadow-brand transition-colors"
          >
            {submitting ? 'Submitting...' : 'Submit'}
          </button>
        </div>
      )}
    </div>
  );
}
