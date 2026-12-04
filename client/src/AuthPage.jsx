import { useState } from 'react';
import { setToken } from './api.js';
import { authErrorMessage } from './authErrors.js';
import Logo from './components/Logo.jsx';

export default function AuthPage({ onAuth }) {
  const [mode, setMode] = useState(() => (new URLSearchParams(window.location.search).get('mode') === 'signup' ? 'signup' : 'login'));
  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(() => authErrorMessage(new URLSearchParams(window.location.search)));
  const signup = mode === 'signup';

  async function submit(event) {
    event.preventDefault();
    setLoading(true);
    setError('');
    try {
      const response = await fetch(`/api/auth/${mode}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password, ...(signup && email.trim() ? { email: email.trim() } : {}) }),
      });
      const data = await response.json();
      if (!response.ok) {
        if (data.code === 'ACCOUNT_CREATED_SIGN_IN_REQUIRED') {
          localStorage.setItem('devos_onboarding', 'true');
          setMode('login');
        }
        throw new Error(data.error || 'Could not complete this request.');
      }
      setToken(data.token);
      onAuth(data.user, signup);
    } catch (failure) {
      setError(failure.message || 'Could not reach the server. Try again.');
    } finally {
      setLoading(false);
    }
  }
  const control = { width: '100%', marginTop: 6 };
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
          <div role="group" aria-label="Account options" style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              aria-pressed={!signup}
              onClick={() => {
                setMode('login');
                setError('');
              }}
            >
              Sign in
            </button>
            <button
              type="button"
              aria-pressed={signup}
              onClick={() => {
                setMode('signup');
                setError('');
              }}
            >
              Create account
            </button>
          </div>
          <div>
            <h2 style={{ fontSize: 28, fontWeight: 600, letterSpacing: '-0.02em', marginBottom: 8 }}>{signup ? 'Create your account' : 'Welcome back'}</h2>
            <p style={{ fontSize: 14.5, color: 'var(--muted)', lineHeight: 1.6 }}>
              {signup ? 'Create an account, then choose one task and connect its tools.' : 'Sign in to open your day.'}
            </p>
          </div>
          <form onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            {signup && (
              <label style={{ fontSize: 14 }}>
                Email (optional)
                <input
                  type="email"
                  aria-label="Email"
                  autoComplete="email"
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  maxLength={254}
                  style={control}
                />
              </label>
            )}
            <label style={{ fontSize: 14 }}>
              Username
              <input
                aria-label="Username"
                autoComplete={signup ? 'off' : 'username'}
                value={username}
                onChange={(event) => setUsername(event.target.value)}
                required
                {...(signup ? { minLength: 3, maxLength: 32, pattern: '[A-Za-z0-9_]{3,32}' } : {})}
                style={control}
              />
            </label>
            <label style={{ fontSize: 14 }}>
              Password
              <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
                <input
                  aria-label="Password"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete={signup ? 'new-password' : 'current-password'}
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  required
                  minLength={signup ? 8 : undefined}
                  style={{ flex: 1, minWidth: 0 }}
                />
                <button type="button" onClick={() => setShowPassword((value) => !value)} aria-label={showPassword ? 'Hide password' : 'Show password'}>
                  {showPassword ? 'Hide' : 'Show'}
                </button>
              </div>
            </label>
            {signup && <p style={{ fontSize: 12.5, color: 'var(--muted)' }}>Use at least 8 characters. You can connect Google after creating your account.</p>}
            {error && (
              <p role="alert" style={{ fontSize: 14, color: 'var(--danger)' }}>
                {error}
              </p>
            )}
            <button className="primary" type="submit" disabled={loading} style={{ minHeight: 48, marginTop: 4 }}>
              {loading ? 'Please wait…' : signup ? 'Create account' : 'Sign in'}
            </button>
          </form>
          {!signup && (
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
        </div>
      </section>
    </div>
  );
}
