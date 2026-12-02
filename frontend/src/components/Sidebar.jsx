import React, { useEffect, useState } from 'react';
import { useAuth, CANONICAL_DEMO_USERS, isGateDeskUser } from '../context/AuthContext';

export const STUDENT_NAV = [
  { id: 'student-dashboard', label: 'Home', icon: 'home' },
  { id: 'student-book', label: 'Book a seat', icon: 'event_seat' },
  { id: 'student-bookings', label: 'My bookings', icon: 'confirmation_number' },
  { id: 'student-fairness', label: 'Priority score', icon: 'balance' },
  { id: 'student-notifications', label: 'Notifications', icon: 'notifications' }
];

export const GATE_NAV = [
  { id: 'admin-access', label: 'Scan passes', icon: 'qr_code_scanner' }
];

export const ADMIN_NAV = [
  { id: 'admin-overview', label: 'Overview', icon: 'space_dashboard' },
  { id: 'admin-allocation', label: 'Allocation', icon: 'low_priority' },
  { id: 'admin-schedule', label: 'Timetable & tickets', icon: 'calendar_month' },
  { id: 'admin-workstations', label: 'Workstations', icon: 'computer' },
  { id: 'admin-fleet', label: 'Fleet diagnostics', icon: 'grid_view' },
  { id: 'admin-students', label: 'Students', icon: 'group' },
  { id: 'admin-analytics', label: 'Analytics', icon: 'monitoring' },
  { id: 'admin-access', label: 'Gate access', icon: 'qr_code_scanner' },
  { id: 'admin-settings', label: 'Policy settings', icon: 'tune' },
  { id: 'admin-audit', label: 'Audit log', icon: 'history' }
];

/** The seat-grid mark: four seats, two taken. Same drawing as the favicon. */
export function BrandMark({ size = 28 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <rect x="2" y="2" width="20" height="20" rx="5" fill="rgb(var(--accent))" />
      <rect x="6" y="7" width="4" height="4" rx="1" fill="#fff" />
      <rect x="14" y="7" width="4" height="4" rx="1" fill="#fff" opacity=".55" />
      <rect x="6" y="13" width="4" height="4" rx="1" fill="#fff" opacity=".55" />
      <rect x="14" y="13" width="4" height="4" rx="1" fill="#fff" />
    </svg>
  );
}

function roleLine(user, isGate, isAdmin) {
  if (isGate) return 'Gate desk, Lab L-106';
  if (isAdmin) return 'Lab coordinator';
  const dept = user?.department || '';
  return dept ? `Student, ${dept.startsWith('Computer') ? 'CSE' : dept}` : 'Student';
}

function personaRole(u) {
  if (isGateDeskUser(u)) return 'Gate desk';
  return u.role === 'admin' ? 'Coordinator' : 'Student';
}

/** Shared state for both layouts: who is signed in and which nav applies. */
function useShell(workspace) {
  const { profile, availableUsers, switchUser, demoMode } = useAuth();
  const user = profile?.user;
  const isGate = workspace === 'gate' || isGateDeskUser(user);
  const isAdmin = workspace === 'admin' && !isGate;
  const navItems = isGate ? GATE_NAV : isAdmin ? ADMIN_NAV : STUDENT_NAV;
  const name = user?.name || (isGate ? 'Gate desk' : isAdmin ? 'Coordinator' : 'Student');
  const users = availableUsers && availableUsers.length ? availableUsers : CANONICAL_DEMO_USERS;
  return { user, isGate, isAdmin, navItems, name, users, switchUser, demoMode };
}

function NavList({ items, currentView, onSelect, large = false }) {
  return (
    <nav aria-label="Main" className="space-y-0.5">
      {items.map(item => {
        const active = currentView === item.id;
        return (
          <button
            key={item.id}
            type="button"
            aria-current={active ? 'page' : undefined}
            onClick={() => onSelect(item.id)}
            className={`relative w-full flex items-center gap-3 rounded-lg text-left transition-colors ${
              large ? 'min-h-[48px] px-3 text-[15px]' : 'min-h-[38px] px-2.5 text-[14px]'
            } ${active ? 'bg-surface text-ink font-semibold border border-line' : 'text-ink-2 hover:bg-sunk border border-transparent'}`}
          >
            {active && <span className="absolute left-[-1px] top-2 bottom-2 w-[3px] rounded-full bg-accent" />}
            <span className={`material-symbols-outlined text-[19px] ${active ? 'text-accent' : 'text-ink-3'}`}>{item.icon}</span>
            <span className="truncate">{item.label}</span>
          </button>
        );
      })}
    </nav>
  );
}

function AccountPanel({ shell, onPick, onSignOut }) {
  const { user, users, demoMode } = shell;
  return (
    <div>
      {demoMode && (<>
      <div className="px-2 pb-1.5 text-[12px] font-medium text-ink-3">Demo mode: switch account</div>
      <div className="space-y-0.5 max-h-60 overflow-y-auto">
        {users.map(u => {
          const selected = u.user_id === user?.user_id || u.email === user?.email;
          return (
            <button
              key={u.user_id || u.email}
              type="button"
              onClick={() => onPick(u)}
              aria-current={selected ? 'true' : undefined}
              className={`w-full min-h-[44px] px-2 py-1.5 rounded-lg flex items-center justify-between gap-2 text-left ${selected ? 'bg-accent-soft' : 'hover:bg-sunk'}`}
            >
              <span className="min-w-0">
                <span className="block truncate text-[14px] font-medium text-ink">{u.name}</span>
                <span className="block truncate text-[12px] text-ink-3">{personaRole(u)}</span>
              </span>
              {selected && <span className="material-symbols-outlined text-[18px] text-accent">check</span>}
            </button>
          );
        })}
      </div>
      </>)}
      <div className={demoMode ? 'mt-1.5 pt-1.5 border-t border-line' : ''}>
        <button
          type="button"
          onClick={onSignOut}
          className="w-full min-h-[44px] px-2 rounded-lg flex items-center gap-2 text-[14px] font-medium text-bad hover:bg-bad-soft"
        >
          <span className="material-symbols-outlined text-[18px]">logout</span>
          Sign out
        </button>
      </div>
    </div>
  );
}

function Avatar({ name, size = 32 }) {
  return (
    <span
      className="rounded-full bg-ink text-surface font-semibold flex items-center justify-center shrink-0"
      style={{ width: size, height: size, fontSize: size * 0.4 }}
      aria-hidden="true"
    >
      {(name || 'U').charAt(0).toUpperCase()}
    </span>
  );
}

function usePersonaSwitch(shell, onSwitchWorkspace, close) {
  return async (u) => {
    close();
    await shell.switchUser(u.user_id);
    if (isGateDeskUser(u)) onSwitchWorkspace('gate', 'admin-access');
    else if (u.role === 'admin') onSwitchWorkspace('admin', 'admin-overview');
    else onSwitchWorkspace('student', 'student-dashboard');
  };
}

/** Desktop (lg+) left rail. */
export default function Sidebar({ workspace, currentView, setCurrentView, onSwitchWorkspace, onSignOut }) {
  const shell = useShell(workspace);
  const [menuOpen, setMenuOpen] = useState(false);
  const pick = usePersonaSwitch(shell, onSwitchWorkspace, () => setMenuOpen(false));

  return (
    <aside className="hidden lg:flex fixed inset-y-0 left-0 w-60 bg-paper border-r border-line z-40 flex-col px-3 py-4">
      <button
        type="button"
        onClick={() => setCurrentView(shell.navItems[0].id)}
        className="flex items-center gap-2.5 px-2 mb-6 text-left rounded-lg"
      >
        <BrandMark />
        <span>
          <span className="block text-[16px] font-semibold text-ink leading-tight">FairLab</span>
          <span className="block text-[12px] text-ink-3 leading-tight">Lab L-106, IIT Bhilai</span>
        </span>
      </button>

      <div className="flex-1 overflow-y-auto pl-px">
        <NavList items={shell.navItems} currentView={currentView} onSelect={setCurrentView} />
      </div>

      <div className="relative mt-3">
        {menuOpen && (
          <>
            <div className="fixed inset-0 z-40" onClick={() => setMenuOpen(false)} />
            <div className="absolute bottom-full left-0 right-0 mb-2 z-50 rounded-2xl bg-surface border border-line shadow-lg p-2">
              <AccountPanel shell={shell} onPick={pick} onSignOut={() => { setMenuOpen(false); onSignOut(); }} />
            </div>
          </>
        )}
        <button
          type="button"
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen(v => !v)}
          className="w-full p-2 rounded-xl flex items-center gap-2.5 text-left hover:bg-sunk border border-transparent hover:border-line"
        >
          <Avatar name={shell.name} />
          <span className="min-w-0 flex-1">
            <span className="block text-[14px] font-semibold text-ink truncate leading-tight">{shell.name}</span>
            <span className="block text-[12px] text-ink-3 truncate leading-tight mt-0.5">{roleLine(shell.user, shell.isGate, shell.isAdmin)}</span>
          </span>
          <span className="material-symbols-outlined text-[18px] text-ink-3">unfold_more</span>
        </button>
      </div>
    </aside>
  );
}

/** Phones and tablets (< lg): one compact top bar; navigation and account live in a drawer. */
export function MobileNav({ workspace, currentView, setCurrentView, onSwitchWorkspace, onSignOut }) {
  const shell = useShell(workspace);
  const [open, setOpen] = useState(false);
  const pick = usePersonaSwitch(shell, onSwitchWorkspace, () => setOpen(false));
  const current = [...STUDENT_NAV, ...ADMIN_NAV, ...GATE_NAV].find(i => i.id === currentView);

  useEffect(() => {
    if (!open) return undefined;
    const onKey = e => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('keydown', onKey);
    document.body.style.overflow = 'hidden';
    return () => { document.removeEventListener('keydown', onKey); document.body.style.overflow = ''; };
  }, [open]);

  return (
    <>
      <header className="lg:hidden sticky top-0 z-40 bg-paper/95 backdrop-blur border-b border-line" style={{ paddingTop: 'env(safe-area-inset-top)' }}>
        <div className="h-14 px-2 flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setOpen(true)}
            aria-label="Open menu"
            aria-expanded={open}
            className="w-11 h-11 rounded-lg flex items-center justify-center text-ink hover:bg-sunk"
          >
            <span className="material-symbols-outlined text-[24px]">menu</span>
          </button>
          <BrandMark size={24} />
          <span className="ml-1 min-w-0 flex-1 truncate text-[16px] font-semibold text-ink">{current ? current.label : 'FairLab'}</span>
          <button type="button" onClick={() => setOpen(true)} aria-label="Account" className="w-11 h-11 flex items-center justify-center">
            <Avatar name={shell.name} size={30} />
          </button>
        </div>
      </header>

      {open && (
        <div className="lg:hidden fixed inset-0 z-50 flex" role="dialog" aria-modal="true" aria-label="Menu">
          <div className="absolute inset-0 bg-ink/40" onClick={() => setOpen(false)} />
          <div className="relative w-[300px] max-w-[86vw] h-full bg-paper border-r border-line flex flex-col overflow-y-auto"
               style={{ paddingTop: 'env(safe-area-inset-top)', paddingBottom: 'env(safe-area-inset-bottom)' }}>
            <div className="h-14 px-3 flex items-center justify-between border-b border-line">
              <span className="flex items-center gap-2">
                <BrandMark size={24} />
                <span className="text-[16px] font-semibold text-ink">FairLab</span>
              </span>
              <button type="button" onClick={() => setOpen(false)} aria-label="Close menu" className="w-11 h-11 rounded-lg flex items-center justify-center text-ink-2 hover:bg-sunk">
                <span className="material-symbols-outlined text-[22px]">close</span>
              </button>
            </div>
            <div className="px-3 py-3 flex items-center gap-2.5 border-b border-line">
              <Avatar name={shell.name} size={36} />
              <span className="min-w-0">
                <span className="block text-[15px] font-semibold text-ink truncate">{shell.name}</span>
                <span className="block text-[13px] text-ink-3 truncate">{roleLine(shell.user, shell.isGate, shell.isAdmin)}</span>
              </span>
            </div>
            <div className="p-2 pl-[9px]">
              <NavList large items={shell.navItems} currentView={currentView} onSelect={id => { setCurrentView(id); setOpen(false); }} />
            </div>
            <div className="mt-auto p-2 border-t border-line">
              <AccountPanel shell={shell} onPick={pick} onSignOut={() => { setOpen(false); onSignOut(); }} />
            </div>
          </div>
        </div>
      )}
    </>
  );
}
