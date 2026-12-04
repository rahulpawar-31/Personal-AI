import { useEffect, useState } from 'react';
import { setToken } from './api.js';
import { authErrorMessage } from './authErrors.js';
import { inviteTokenFromHash } from './accessFlow.js';
import { FIRST_TASKS } from '../../shared/firstTasks.mjs';
import Logo from './components/Logo.jsx';

export default function AuthPage({ onAuth }) {
  const [inviteToken] = useState(() => inviteTokenFromHash(window.location.hash));
  const [mode, setMode] = useState(() => (new URLSearchParams(window.location.hash.slice(1)).has('invite') ? 'invite' : 'login'));
  const [config, setConfig] = useState(null);
  const [configError, setConfigError] = useState(false);
  const [invite, setInvite] = useState(null);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [email, setEmail] = useState('');
  const [goal, setGoal] = useState('email');
  const [loading, setLoading] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [requested, setRequested] = useState(false);
  const [error, setError] = useState(() => authErrorMessage(new URLSearchParams(window.location.search)));

  useEffect(() => {
    let active = true;
    fetch('/api/auth/config', { cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) throw new Error();
        const data = await response.json();
        if (active) setConfig({ publicSignup: data.publicSignup === true });
      })
      .catch(() => {
        if (active) setConfigError(true);
      });
    return () => {
      active = false;
    };
  }, []);
  useEffect(() => {
    if (mode !== 'invite') return;
    if (!inviteToken) {
      setError('This invite link is invalid. Request a new one.');
      return;
    }
    let active = true;
    fetch('/api/auth/invites/inspect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: inviteToken }) })
      .then(async (response) => {
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || 'This invite is unavailable.');
        if (active) {
          setInvite(data);
          setGoal(data.goal);
        }
      })
      .catch((failure) => {
        if (active) setError(failure.message || 'Could not check this invite. Try opening the link again.');
      });
    return () => {
      active = false;
    };
  }, [inviteToken, mode]);

  function changeMode(next) {
    setMode(next);
    setError('');
    setRequested(false);
    setPassword('');
  }
  async function submit(event) {
    event.preventDefault();
    setError('');
    setLoading(true);
    try {
      let endpoint, body;
      if (mode === 'request') {
        endpoint = 'access-requests';
        body = { email, goal };
      } else if (mode === 'invite') {
        endpoint = 'invites/redeem';
        body = { token: inviteToken, username, password };
      } else {
        endpoint = mode === 'signup' ? 'signup' : 'login';
        body = { username, password, ...(mode === 'signup' && email.trim() ? { email: email.trim() } : {}) };
      }
      const response = await fetch(`/api/auth/${endpoint}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const data = await response.json();
      if (!response.ok) {
        if (data.code === 'ACCOUNT_CREATED_SIGN_IN_REQUIRED') {
          localStorage.setItem('devos_onboarding', 'true');
          window.history.replaceState({}, '', window.location.pathname + window.location.search);
          setMode('login');
        }
        throw new Error(data.error || 'Could not complete this request.');
      }
      if (mode === 'request') {
        setRequested(true);
        return;
      }
      setToken(data.token);
      if (mode === 'invite') window.history.replaceState({}, '', window.location.pathname + window.location.search);
      onAuth(data.user, mode !== 'login', data.goal);
    } catch (failure) {
      setError(failure.message || 'Could not reach the server. Try again.');
    } finally {
      setLoading(false);
    }
  }
  const creating = mode === 'invite' || mode === 'signup';
  const requesting = mode === 'request';
  const title = requesting ? 'Request beta access' : mode === 'invite' ? 'Your invitation' : creating ? 'Create your account' : 'Welcome back';
  const label = requesting ? 'Request access' : creating ? 'Create account' : 'Sign in';
  return (
    <div className="auth-split">
      <section className="auth-split__brand">
        <Logo size={36} textSize={26} color="var(--bg)" />
        <p className="auth-split__tagline">Your mail, calendar, tasks and code in one place.</p>
        <div className="auth-split__pitch auth-split__pitch--copy" style={{ flexDirection: 'column', gap: 18, maxWidth: 460 }}>
          <h1 style={{ fontSize: 44, lineHeight: 1.08, fontWeight: 600, letterSpacing: '-0.025em' }}>Start with one useful task.</h1>
          <p style={{ fontSize: 17, lineHeight: 1.55, color: '#B9B8B1' }}>
            Find important mail, plan your day or review your code work. Connect the tools you need first.
          </p>
          <p style={{ fontSize: 14, lineHeight: 1.6, color: '#B9B8B1' }}>Drafts stay unsent. Agent sends and calendar changes wait for your approval.</p>
        </div>
      </section>
      <section className="auth-split__form">
        <div style={{ width: '100%', maxWidth: 410, display: 'flex', flexDirection: 'column', gap: 20 }}>
          {mode !== 'invite' && (
            <div role="group" aria-label="Account options" style={{ display: 'flex', gap: 8 }}>
              <button type="button" aria-pressed={mode === 'login'} onClick={() => changeMode('login')}>
                Sign in
              </button>
              <button type="button" disabled={!config} aria-pressed={mode !== 'login'} onClick={() => changeMode(config?.publicSignup ? 'signup' : 'request')}>
                {config?.publicSignup ? 'Create account' : 'Request access'}
              </button>
            </div>
          )}
          <div>
            <h2 style={{ fontSize: 28, fontWeight: 600, letterSpacing: '-0.02em', marginBottom: 8 }}>{title}</h2>
            <p style={{ fontSize: 14.5, color: 'var(--muted)', lineHeight: 1.6 }}>
              {requesting
                ? 'Dayhand is in private beta. Tell the owner which task you want to try.'
                : mode === 'invite'
                  ? invite
                    ? `Create an account for ${invite.emailHint}.`
                    : error
                      ? 'This invitation could not be verified. Ask for a new link or try opening it again.'
                      : 'Checking your invitation…'
                  : creating
                    ? 'You will choose one task and connect its tools next.'
                    : config?.publicSignup
                      ? 'Sign in to open your day.'
                      : 'Existing members can sign in. New accounts need an invitation.'}
            </p>
          </div>
          {configError && (
            <p role="status" style={{ fontSize: 13, color: 'var(--muted)' }}>
              New-account options are temporarily unavailable. You can still sign in.
            </p>
          )}
          {requested ? (
            <div role="status" style={{ padding: 18, borderRadius: 12, background: 'var(--tag-success-bg)' }}>
              <strong>Request received</strong>
              <p style={{ marginTop: 8, fontSize: 14 }}>
                Your email and chosen task are saved for the owner to review. Access is not granted until you receive an invitation.
              </p>
            </div>
          ) : (
            <form onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              {(requesting || mode === 'signup') && (
                <label style={{ fontSize: 14 }}>
                  Email{mode === 'signup' ? ' (optional)' : ''}
                  <input
                    type="email"
                    aria-label="Email"
                    autoComplete="email"
                    value={email}
                    onChange={(event) => setEmail(event.target.value)}
                    required={requesting}
                    maxLength={254}
                    style={{ width: '100%', marginTop: 6 }}
                  />
                </label>
              )}
              {requesting ? (
                <>
                  <label style={{ fontSize: 14 }}>
                    What would you like to try?
                    <select aria-label="First task" value={goal} onChange={(event) => setGoal(event.target.value)} style={{ width: '100%', marginTop: 6 }}>
                      {Object.entries(FIRST_TASKS).map(([id, task]) => (
                        <option key={id} value={id}>
                          {task.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <p style={{ fontSize: 12.5, color: 'var(--muted)' }}>
                    We save your email for reviewing this access request. This form does not create an account or send an invitation automatically.
                  </p>
                </>
              ) : (
                <>
                  <label style={{ fontSize: 14 }}>
                    Username
                    <input
                      aria-label="Username"
                      name="username"
                      autoComplete={creating ? 'off' : 'username'}
                      value={username}
                      onChange={(event) => setUsername(event.target.value)}
                      required
                      {...(creating ? { minLength: 3, maxLength: 32, pattern: '[A-Za-z0-9_]{3,32}' } : {})}
                      style={{ width: '100%', marginTop: 6 }}
                    />
                  </label>
                  <label style={{ fontSize: 14 }}>
                    Password
                    <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
                      <input
                        aria-label="Password"
                        name="password"
                        type={showPassword ? 'text' : 'password'}
                        autoComplete={creating ? 'new-password' : 'current-password'}
                        value={password}
                        onChange={(event) => setPassword(event.target.value)}
                        required
                        minLength={creating ? 8 : undefined}
                        style={{ flex: 1, minWidth: 0 }}
                      />
                      <button type="button" onClick={() => setShowPassword((value) => !value)} aria-label={showPassword ? 'Hide password' : 'Show password'}>
                        {showPassword ? 'Hide' : 'Show'}
                      </button>
                    </div>
                  </label>
                  {creating && (
                    <p style={{ fontSize: 12.5, color: 'var(--muted)' }}>Use at least 8 characters. You can connect Google after creating your account.</p>
                  )}
                </>
              )}
              {error && (
                <p role="alert" style={{ fontSize: 14, color: 'var(--danger)' }}>
                  {error}
                </p>
              )}
              <button className="primary" type="submit" disabled={loading || (mode === 'invite' && !invite)} style={{ minHeight: 48, marginTop: 4 }}>
                {loading ? 'Please wait…' : label}
              </button>
            </form>
          )}
          {mode === 'login' && (
            <a
              href={`/api/auth/google/signin?origin=${encodeURIComponent(window.location.origin)}`}
              style={{
                display: 'block',
                textAlign: 'center',
                padding: 12,
                border: '1px solid var(--border-strong)',
                borderRadius: 10,
                color: 'var(--text)',
                textDecoration: 'none',
              }}
            >
              Continue with Google
            </a>
          )}
          {mode === 'invite' && (
            <button
              type="button"
              onClick={() => {
                window.history.replaceState({}, '', window.location.pathname + window.location.search);
                changeMode('login');
              }}
            >
              Back to sign in
            </button>
          )}
        </div>
      </section>
    </div>
  );
}
