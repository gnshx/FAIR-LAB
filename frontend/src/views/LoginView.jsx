import React, { useEffect, useState } from 'react';
import { BrandMark } from '../components/Sidebar';
import { useAuth } from '../context/AuthContext';

const IIT_BHILAI_EMAIL_REGEX = /^[a-zA-Z0-9._%+-]+@iitbhilai\.ac\.in$/i;

/** Lab L-106 as it is laid out: Block A (6 x 10) and Block B (4 x 6). Some seats taken. */
function LabFloor() {
  const seat = (bx, by, cols, rows, seed) => {
    const out = [];
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
      const taken = ((r * 7 + c * 3 + seed) % 5) < 2;
      out.push(<rect key={`${seed}-${r}-${c}`} x={bx + c * 14} y={by + r * 14} width="10" height="10" rx="2"
        fill={taken ? 'rgb(var(--accent))' : 'rgba(255,255,255,0.16)'} />);
    }
    return out;
  };
  return (
    <svg className="hidden lg:block mt-12" width="236" height="150" viewBox="0 0 236 150" role="img"
         aria-label="Seat map of Lab L-106: 60 seats in Block A and 24 in Block B">
      {seat(0, 0, 10, 6, 1)}
      {seat(152, 94, 6, 4, 4)}
      <text x="0" y="104" fill="rgba(255,255,255,0.5)" fontSize="11" fontFamily="IBM Plex Sans">Block A</text>
      <text x="152" y="86" fill="rgba(255,255,255,0.5)" fontSize="11" fontFamily="IBM Plex Sans">Block B</text>
    </svg>
  );
}

export default function LoginView({ onSignedIn }) {
  const { setSession } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [demoMode, setDemoMode] = useState(false);

  // One-tap demo accounts only when the server itself runs in demo mode.
  useEffect(() => {
    fetch('/health').then(r => (r.ok ? r.json() : null)).then(h => setDemoMode(Boolean(h && h.demoMode))).catch(() => {});
  }, []);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const completeLoginRequest = async (loginEmail, loginPassword) => {
    setError('');
    const normalized = String(loginEmail || '').trim().toLowerCase();

    if (!IIT_BHILAI_EMAIL_REGEX.test(normalized)) {
      setError('Only official IIT Bhilai email accounts ending with @iitbhilai.ac.in are allowed to sign in.');
      return;
    }

    if (!loginPassword) {
      setError('Password is required.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: normalized, password: loginPassword })
      });
      const data = await res.json();

      if (!res.ok) {
        setError(data.error || 'Sign-in failed. Please verify your @iitbhilai.ac.in credentials.');
        return;
      }

      const userObj = data.user;
      setSession(data.token, userObj);

      const perms = Array.isArray(userObj.permissions) ? userObj.permissions : [];
      const onlyAccessOp = userObj.email === 'accessdesk.l106@iitbhilai.ac.in' ||
        (perms.includes('ACCESS_OPERATOR') && !perms.includes('POLICY_ADMIN'));

      if (onlyAccessOp) {
        onSignedIn('gate', 'admin-access');
      } else if (userObj.role === 'admin') {
        onSignedIn('admin', 'admin-overview');
      } else {
        onSignedIn('student', 'student-dashboard');
      }
    } catch {
      setError('Unable to reach authentication server. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmit = (e) => {
    e.preventDefault();
    completeLoginRequest(email, password);
  };

  const emailTrimmed = email.trim();
  const showDomainHint = emailTrimmed.length > 0 && !IIT_BHILAI_EMAIL_REGEX.test(emailTrimmed);

  const DEMO_ACCOUNTS = [
    { email: 'ganesh.k@iitbhilai.ac.in', label: 'Student' },
    { email: 'aksharma@iitbhilai.ac.in', label: 'Coordinator' },
    { email: 'accessdesk.l106@iitbhilai.ac.in', label: 'Gate desk' }
  ];

  const inputCls = 'w-full h-11 px-3.5 rounded-lg bg-surface border text-ink outline-none focus:ring-2 transition-shadow';

  return (
    <div className="min-h-screen w-full grid grid-cols-1 grid-rows-[auto_1fr] lg:grid-rows-1 lg:grid-cols-[1.1fr_1fr]">
      <div className="bg-night text-white flex flex-col justify-center px-5 py-6 sm:px-10 lg:px-20 lg:py-16">
        <div className="max-w-md">
          <div className="flex items-center gap-2.5 lg:mb-8">
            <BrandMark size={30} />
            <span className="font-semibold text-[18px] text-white">FairLab</span>
            <span className="text-[14px] text-white/60 lg:hidden">Lab L-106, IIT Bhilai</span>
          </div>
          <h1 className="hidden lg:block text-[40px] font-bold text-white leading-[1.1]">
            Fair access to every GPU in Lab L-106.
          </h1>
          <p className="hidden lg:block mt-4 text-[15px] text-white/70 leading-relaxed">
            Book any of the 84 workstations for the time you need. When two students want the same seat,
            the one who has used the lab less gets it, not whoever clicked first.
          </p>
          <LabFloor />
        </div>
      </div>

      <div className="bg-paper flex flex-col items-center justify-start lg:justify-center px-4 py-8 sm:px-6 lg:py-14">
        <div className="w-full max-w-[400px]">
          <h2 className="text-[24px] font-bold text-ink">Sign in</h2>
          <p className="text-[14px] text-ink-3 mt-1">Use your IIT Bhilai email and password.</p>

          {error && (
            <div role="alert" className="mt-4 p-3 rounded-lg bg-bad-soft border border-bad-line text-[14px] text-bad leading-relaxed">
              {error}
            </div>
          )}

          <form onSubmit={handleSubmit} noValidate className="mt-6 space-y-4">
            <div>
              <label htmlFor="fl-email" className="block text-[14px] font-medium text-ink-2 mb-1.5">Email</label>
              <input
                id="fl-email"
                type="email"
                inputMode="email"
                value={email}
                onChange={(e) => { setEmail(e.target.value); if (error) setError(''); }}
                placeholder="name@iitbhilai.ac.in"
                autoComplete="username"
                autoCapitalize="none"
                spellCheck="false"
                required
                aria-invalid={showDomainHint}
                aria-describedby={showDomainHint ? 'fl-email-hint' : undefined}
                className={`${inputCls} ${showDomainHint ? 'border-bad focus:ring-bad/20' : 'border-line-strong focus:border-accent focus:ring-accent/20'}`}
              />
              {showDomainHint && (
                <p id="fl-email-hint" className="text-[13px] text-bad mt-1.5">Use an address ending in @iitbhilai.ac.in</p>
              )}
            </div>

            <div>
              <div className="flex items-baseline justify-between mb-1.5">
                <label htmlFor="fl-password" className="block text-[14px] font-medium text-ink-2">Password</label>
                <button
                  type="button"
                  onClick={() => setError('Ask the Lab L-106 coordinator to reset your password.')}
                  className="text-[13px] text-accent hover:text-accent-strong font-medium"
                >
                  Forgot password?
                </button>
              </div>
              <input
                id="fl-password"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
                required
                className={`${inputCls} border-line-strong focus:border-accent focus:ring-accent/20`}
              />
            </div>

            <button
              type="submit"
              disabled={submitting}
              className="w-full h-11 rounded-lg bg-accent hover:bg-accent-strong disabled:opacity-60 text-white font-semibold text-[15px] transition-colors"
            >
              {submitting ? 'Signing in…' : 'Sign in'}
            </button>
          </form>

          {demoMode && (
            <div className="mt-6 pt-5 border-t border-line">
              <p className="text-[13px] text-ink-3 mb-2">Demo mode: sign in as</p>
              <div className="grid grid-cols-3 gap-2">
                {DEMO_ACCOUNTS.map(a => (
                  <button
                    key={a.email}
                    type="button"
                    onClick={() => { setEmail(a.email); setPassword('demo'); completeLoginRequest(a.email, 'demo'); }}
                    className="h-11 px-2 rounded-lg bg-surface border border-line-strong text-[14px] font-medium text-ink-2 hover:border-accent hover:text-accent-strong"
                  >
                    {a.label}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
