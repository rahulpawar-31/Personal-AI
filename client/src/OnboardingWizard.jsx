import { useEffect, useState } from 'react';
import { apiFetch } from './api.js';
import { startGoogleConnect, googleConnectInitPath } from './googleConnect.js';
import { setupGoalKey, setupStageKey } from './accessFlow.js';
import { FIRST_TASKS } from '../../shared/firstTasks.mjs';
import { isUsableKey } from './lib/keyStatus.js';
import Logo from './components/Logo.jsx';

const panel = { padding: 28, background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 16 };
function Input({ label, secret = false, ...props }) {
  return (
    <label style={{ display: 'block', fontSize: 14, marginBottom: 14 }}>
      {label}
      <input
        {...props}
        type={secret ? 'password' : 'text'}
        autoComplete={secret ? 'off' : undefined}
        aria-label={label}
        style={{ display: 'block', width: '100%', marginTop: 6 }}
      />
    </label>
  );
}

function ConnectionStep({ goal, onNext }) {
  const [provider, setProvider] = useState(goal === 'tasks' ? 'todoist' : goal);
  const [fields, setFields] = useState({ token: '', owner: '', repo: '', taskDbId: '' });
  const [busy, setBusy] = useState(false);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState('');
  const [checked, setChecked] = useState(false);
  const task = FIRST_TASKS[goal];
  const field = (key, value) => setFields((previous) => ({ ...previous, [key]: value }));
  useEffect(() => {
    let active = true;
    const url = goal === 'email' ? '/api/auth/status' : '/api/health';
    apiFetch(url)
      .then(async (response) => {
        if (!response.ok) throw new Error();
        const data = await response.json();
        let ready =
          goal === 'email'
            ? data.connected === true
            : goal === 'code'
              ? data.github === true
              : provider === 'todoist'
                ? data.todoist === true
                : data.notion === true;
        if (goal === 'tasks' && provider === 'notion') {
          const saved = await apiFetch('/api/integrations');
          if (!saved.ok) throw new Error();
          const keys = await saved.json();
          ready = ready && isUsableKey(keys.notion?.NOTION_TASKS_DB_ID);
        }
        if (active) {
          setConnected(ready);
          setChecked(true);
        }
      })
      .catch(() => {
        if (active) {
          setChecked(true);
          setError('Could not check your existing connection. You can connect it below or skip for now.');
        }
      });
    return () => {
      active = false;
    };
  }, [goal, provider]);
  async function connect(event) {
    event?.preventDefault();
    setError('');
    setBusy(true);
    try {
      if (goal === 'email') {
        const result = await startGoogleConnect(() => apiFetch(googleConnectInitPath(window.location.origin)));
        if (result.url) window.location.href = result.url;
        else setError(result.message);
        return;
      }
      if (provider === 'notion' && !/[0-9a-f]{32}/i.test(fields.taskDbId.replace(/-/g, ''))) {
        setError('Paste the link or ID of your Notion tasks database.');
        return;
      }
      const service = goal === 'code' ? 'github' : provider;
      const body =
        service === 'github'
          ? { token: fields.token, owner: fields.owner, repo: fields.repo }
          : service === 'notion'
            ? { apiKey: fields.token, taskDbId: fields.taskDbId }
            : { key: fields.token };
      const response = await apiFetch(`/api/credentials/test/${service}`, { method: 'POST', body: JSON.stringify(body) });
      const data = await response.json();
      if (!response.ok || !data.ok) throw new Error(data.error || 'Could not connect. Check these details and try again.');
      setFields({ token: '', owner: '', repo: '', taskDbId: '' });
      setConnected(true);
    } catch (failure) {
      setError(failure.message || 'Could not reach the server. Try again.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <h2 style={{ fontSize: 27, fontWeight: 600, marginBottom: 8 }}>Connect {task.connector}</h2>
      <p style={{ color: 'var(--muted)', marginBottom: 18 }}>Start with this connection for {task.label.toLowerCase()}. Other tools can wait.</p>
      {connected ? (
        <div role="status" style={{ padding: 18, background: 'var(--tag-success-bg)', borderRadius: 12, marginBottom: 18 }}>
          Connected. You can try your first task.
        </div>
      ) : goal === 'email' ? (
        <>
          <p style={{ fontSize: 14, lineHeight: 1.7, marginBottom: 18 }}>
            Basic access reads Gmail and your calendar. You can enable drafts, sending or calendar edits later in Settings.
          </p>
          <button className="primary" type="button" onClick={connect} disabled={busy} style={{ width: '100%', minHeight: 46 }}>
            {busy ? 'Opening Google…' : 'Connect Google'}
          </button>
        </>
      ) : (
        <form onSubmit={connect}>
          {goal === 'tasks' && (
            <label style={{ display: 'block', fontSize: 14, marginBottom: 16 }}>
              Task service
              <select
                aria-label="Task service"
                value={provider}
                onChange={(event) => {
                  setProvider(event.target.value);
                  setFields({ token: '', owner: '', repo: '', taskDbId: '' });
                  setConnected(false);
                  setError('');
                }}
                style={{ display: 'block', width: '100%', marginTop: 6 }}
              >
                <option value="todoist">Todoist</option>
                <option value="notion">Notion</option>
              </select>
            </label>
          )}
          <Input
            label={goal === 'code' ? 'GitHub token' : provider === 'notion' ? 'Notion integration secret' : 'Todoist API token'}
            secret
            value={fields.token}
            required
            onChange={(event) => field('token', event.target.value)}
          />
          {goal === 'code' && (
            <>
              <Input label="GitHub username or organization" value={fields.owner} required onChange={(event) => field('owner', event.target.value)} />
              <Input label="Repository name" value={fields.repo} required onChange={(event) => field('repo', event.target.value)} />
              <p style={{ fontSize: 13, color: 'var(--muted)', marginBottom: 14 }}>
                <a href="https://github.com/settings/tokens" target="_blank" rel="noreferrer">
                  Create a GitHub token
                </a>{' '}
                with access to the repository you want to review.
              </p>
            </>
          )}
          {provider === 'notion' && (
            <>
              <Input label="Notion tasks database link or ID" value={fields.taskDbId} required onChange={(event) => field('taskDbId', event.target.value)} />
              <p style={{ fontSize: 13, color: 'var(--muted)', marginBottom: 14 }}>
                Open the database in Notion, add your integration under Connections, then copy its link.
              </p>
            </>
          )}
          {provider === 'todoist' && (
            <p style={{ fontSize: 13, color: 'var(--muted)', marginBottom: 14 }}>
              <a href="https://app.todoist.com/app/settings/integrations/developer" target="_blank" rel="noreferrer">
                Find your Todoist token
              </a>
            </p>
          )}
          <button className="primary" type="submit" disabled={busy} style={{ width: '100%', minHeight: 46 }}>
            {busy ? 'Checking connection…' : 'Check and connect'}
          </button>
        </form>
      )}
      {error && (
        <p role="alert" style={{ color: 'var(--danger)', fontSize: 14, marginTop: 14 }}>
          {error}
        </p>
      )}
      {connected && (
        <button className="primary" type="button" onClick={() => onNext(true)} style={{ width: '100%', minHeight: 46 }}>
          Continue
        </button>
      )}
      <button type="button" disabled={busy} onClick={() => onNext(false)} style={{ width: '100%', marginTop: 12, minHeight: 42 }}>
        {checked ? 'Skip for now' : 'Skip while checking'}
      </button>
    </>
  );
}

export default function OnboardingWizard({ user, onComplete }) {
  const [goal, setGoal] = useState(() => {
    const saved = localStorage.getItem(setupGoalKey(user.id));
    return Object.hasOwn(FIRST_TASKS, saved) ? saved : 'email';
  });
  const [stage, setStage] = useState(() => {
    const saved = Number(localStorage.getItem(setupStageKey(user.id)));
    return saved === 1 || saved === 2 ? 1 : 0;
  });
  const [connected, setConnected] = useState(false);
  useEffect(() => {
    localStorage.setItem(setupGoalKey(user.id), goal);
    localStorage.setItem(setupStageKey(user.id), String(stage));
  }, [goal, stage, user.id]);
  useEffect(() => {
    if (goal !== 'email' || stage !== 1) return;
    let active = true;
    apiFetch('/api/auth/status')
      .then(async (response) => {
        if (!response.ok) return;
        const data = await response.json();
        if (active && data.connected) {
          setConnected(true);
          setStage(2);
          window.history.replaceState({}, '', window.location.pathname);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [goal, stage]);
  function complete(options = {}) {
    localStorage.removeItem(setupGoalKey(user.id));
    localStorage.removeItem(setupStageKey(user.id));
    onComplete(options);
  }
  return (
    <div style={{ minHeight: '100vh', background: 'var(--bg)', padding: '28px 16px', display: 'grid', placeItems: 'center' }}>
      <div style={{ width: '100%', maxWidth: 600 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16, marginBottom: 20 }}>
          <Logo size={30} color="var(--text)" />
          <span style={{ fontSize: 13, color: 'var(--muted)' }}>Step {stage + 1} of 3</span>
        </div>
        <div style={panel}>
          {stage === 0 ? (
            <>
              <h1 style={{ fontSize: 30, fontWeight: 600, letterSpacing: '-0.02em', marginBottom: 10 }}>What would you like to try first?</h1>
              <p style={{ color: 'var(--muted)', marginBottom: 20 }}>Choose one task. You only need its tools to get started.</p>
              <div style={{ display: 'grid', gap: 12 }}>
                {Object.entries(FIRST_TASKS).map(([id, task]) => (
                  <button
                    type="button"
                    key={id}
                    onClick={() => {
                      setGoal(id);
                      setStage(1);
                    }}
                    style={{
                      textAlign: 'left',
                      padding: 18,
                      border: '1px solid var(--border-strong)',
                      borderRadius: 12,
                      background: 'var(--surface)',
                      minHeight: 82,
                    }}
                  >
                    <strong style={{ display: 'block', fontSize: 16, fontWeight: 600, marginBottom: 4 }}>{task.label}</strong>
                    <span style={{ fontSize: 14, color: 'var(--muted)' }}>{task.description}</span>
                  </button>
                ))}
              </div>
              <p style={{ fontSize: 13, color: 'var(--muted)', marginTop: 18 }}>
                You can start with the shared AI service. Personal AI keys and additional connections are optional in Settings.
              </p>
              <button type="button" onClick={() => complete()} style={{ width: '100%', minHeight: 42, marginTop: 12 }}>
                Explore the dashboard first
              </button>
            </>
          ) : stage === 1 ? (
            <>
              <button type="button" onClick={() => setStage(0)} style={{ marginBottom: 18 }}>
                Back to tasks
              </button>
              <ConnectionStep
                key={goal}
                goal={goal}
                onNext={(ready) => {
                  setConnected(ready);
                  setStage(2);
                }}
              />
            </>
          ) : (
            <>
              <h2 style={{ fontSize: 28, fontWeight: 600, marginBottom: 10 }}>{connected ? 'Try your first task' : 'Connect when you are ready'}</h2>
              <p style={{ color: 'var(--muted)', marginBottom: 18 }}>
                {connected
                  ? 'Your connection is ready. Open this question in chat and send it when you are ready.'
                  : 'You skipped this connection. You can add it in Settings or explore the dashboard.'}
              </p>
              <div style={{ padding: 18, border: '1px solid var(--border)', borderRadius: 12, marginBottom: 20 }}>{FIRST_TASKS[goal].prompt}</div>
              <p style={{ fontSize: 13, color: 'var(--muted)', marginBottom: 20 }}>
                Drafts stay unsent in your mailbox. Agent sends and calendar changes are Pending Actions for you to review. Google write permissions are enabled
                separately in Settings.
              </p>
              <button
                className="primary"
                type="button"
                onClick={() => complete(connected ? { prompt: FIRST_TASKS[goal].prompt, view: 'chat' } : { view: 'settings' })}
                style={{ width: '100%', minHeight: 46 }}
              >
                {connected ? 'Open this question in chat' : 'Open connection settings'}
              </button>
              <button type="button" onClick={() => complete()} style={{ width: '100%', minHeight: 42, marginTop: 10 }}>
                Go to dashboard
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
