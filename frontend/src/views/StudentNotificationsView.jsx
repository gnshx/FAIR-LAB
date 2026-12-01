import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { useAuth } from '../context/AuthContext';
import { useSocket } from '../context/SocketContext';

export default function StudentNotificationsView() {
  const { currentUser } = useAuth();
  const { subscribe } = useSocket();

  const [filter, setFilter] = useState('ALL');
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [prefs, setPrefs] = useState({
    bookingOutcome: true,
    roundCloses: true,
    checkInReminder: true,
    scoreChanges: false
  });

  const fetchNotifications = useCallback(async () => {
    try {
      const res = await fetch('/api/notifications', {
        headers: { 'x-user-id': currentUser }
      });
      if (res.ok) setItems(await res.json());
    } finally {
      setLoading(false);
    }
  }, [currentUser]);

  useEffect(() => {
    setLoading(true);
    fetchNotifications();
  }, [fetchNotifications]);

  useEffect(() => {
    const unsubs = [
      subscribe('booking.confirmed', fetchNotifications),
      subscribe('booking.cancelled', fetchNotifications),
      subscribe('allocation.completed', fetchNotifications)
    ];
    return () => unsubs.forEach(fn => fn && fn());
  }, [subscribe, fetchNotifications]);

  const handleMarkAllRead = async () => {
    await fetch('/api/notifications/mark-read', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-user-id': currentUser },
      body: JSON.stringify({})
    });
    setItems(prev => prev.map(i => ({ ...i, is_read: 1 })));
  };

  const unreadCount = items.filter(i => !i.is_read).length;

  const filtered = useMemo(() => {
    return items.filter(i => {
      if (filter === 'UNREAD') return !i.is_read;
      if (filter === 'BOOKINGS') return (i.type || '').toUpperCase().includes('BOOKING') || (i.type || '').toUpperCase().includes('ALLOCATION');
      if (filter === 'SYSTEM') return !(i.type || '').toUpperCase().includes('BOOKING');
      return true;
    });
  }, [items, filter]);

  const renderTypeBadge = (type) => {
    const t = (type || '').toUpperCase();
    if (t.includes('CONFIRMED')) return { label: 'Confirmed', cls: 'bg-ok-soft text-ok border-ok-line' };
    if (t.includes('CANCEL')) return { label: 'Cancelled', cls: 'bg-sunk text-ink-3 border-line' };
    if (t.includes('REALLOC')) return { label: 'Reallocated', cls: 'bg-warn-soft text-warn border-warn-line' };
    if (t.includes('PENALTY') || t.includes('NO_SHOW')) return { label: 'Penalty', cls: 'bg-bad-soft text-bad border-bad-line' };
    return { label: 'Notice', cls: 'bg-accent-soft text-accent border-accent-soft' };
  };

  const formatNotificationTime = (ts) => {
    if (!ts) return 'Just now';
    try {
      const d = new Date(ts);
      if (isNaN(d.getTime())) return ts;
      const datePart = d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
      const timePart = d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true });
      return `${datePart}, ${timePart}`;
    } catch {
      return ts;
    }
  };

  const togglePref = (key) => setPrefs(prev => ({ ...prev, [key]: !prev[key] }));

  return (
    <div className="flex flex-col w-full gap-5">
      {/* Header Row */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-[26px] font-bold tracking-tight text-ink leading-tight">
            Notifications
          </h1>
          <p className="text-[13px] text-ink-3 mt-1">
            Booking results and system updates
          </p>
        </div>

        <button
          type="button"
          onClick={handleMarkAllRead}
          disabled={unreadCount === 0}
          className="h-9 px-4 rounded-xl bg-white hover:bg-sunk disabled:opacity-50 border border-line text-xs font-semibold text-ink transition-colors self-start sm:self-auto"
        >
          Mark all as read
        </button>
      </div>

      {/* Filter Pills */}
      <div className="flex flex-wrap items-center gap-2">
        {[
          { id: 'ALL', label: 'All' },
          { id: 'UNREAD', label: `Unread (${unreadCount})` },
          { id: 'BOOKINGS', label: 'Bookings' },
          { id: 'SYSTEM', label: 'System' }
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

      <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start">
        <section className="xl:col-span-8 fl-card p-6">
          <h2 className="text-[14px] font-bold text-ink mb-4">Latest</h2>

          {loading ? (
            <div className="space-y-3">
              {[1, 2, 3].map(i => (
                <div key={i} className="h-16 rounded-xl bg-sunk animate-pulse" />
              ))}
            </div>
          ) : filtered.length === 0 ? (
            <div className="py-12 text-center text-xs text-ink-3">
              You&apos;re all caught up — no notifications in this category.
            </div>
          ) : (
            <div className="space-y-2.5">
              {filtered.map(n => {
                const unread = !n.is_read;
                const badge = renderTypeBadge(n.type);
                return (
                  <div
                    key={n.notification_id}
                    className={`px-4 py-3.5 rounded-xl border border-transparent flex items-start justify-between gap-4 transition-colors ${
                      unread ? 'bg-accent-soft border-accent-soft' : 'bg-white hover:bg-sunk border-sunk'
                    }`}
                  >
                    <div className="flex items-start gap-3 min-w-0">
                      <span
                        className={`mt-1.5 w-2 h-2 rounded-full shrink-0 ${
                          unread ? 'bg-accent' : 'bg-line-strong'
                        }`}
                      />
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-xs font-bold text-ink">{n.title}</span>
                          <span className={`px-2 py-0.5 rounded-md text-[12px] font-semibold border ${badge.cls}`}>
                            {badge.label}
                          </span>
                        </div>
                        <div className="text-xs text-ink-3 mt-1 leading-relaxed">{n.message}</div>
                      </div>
                    </div>
                    <span className="text-[12px] text-ink-4 shrink-0 whitespace-nowrap tabular-nums">
                      {formatNotificationTime(n.created_at)}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Right: Delivery Preferences */}
        <aside className="xl:col-span-4 fl-card p-6">
          <h2 className="text-[14px] font-bold text-ink">Notify me when</h2>
          <p className="text-xs text-ink-3 mt-0.5 mb-5">Delivery preferences</p>

          <div className="divide-y divide-sunk">
            {[
              { key: 'bookingOutcome', label: 'Booking confirmed or rejected' },
              { key: 'roundCloses', label: 'Allocation round closes' },
              { key: 'checkInReminder', label: 'Check-in reminder' },
              { key: 'scoreChanges', label: 'Priority score changes' }
            ].map(item => {
              const on = prefs[item.key];
              return (
                <div key={item.key} className="py-4 flex items-center justify-between gap-3">
                  <span className="text-xs font-semibold text-ink">{item.label}</span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={on}
                    aria-label={item.label}
                    onClick={() => togglePref(item.key)}
                    className={`w-11 h-6 rounded-full transition-colors p-0.5 flex items-center ${
                      on ? 'bg-accent justify-end' : 'bg-line justify-start'
                    }`}
                  >
                    <span className="w-5 h-5 rounded-full bg-white shadow-sm block" />
                  </button>
                </div>
              );
            })}
          </div>
        </aside>
      </div>
    </div>
  );
}

