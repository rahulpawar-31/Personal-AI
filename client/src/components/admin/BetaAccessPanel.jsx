import { useEffect, useRef, useState } from 'react';
import { apiFetch } from '../../api.js';
import { FIRST_TASKS } from '../../../../shared/firstTasks.mjs';

export default function BetaAccessPanel() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [email, setEmail] = useState('');
  const [goal, setGoal] = useState('email');
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState(null);
  const [copied, setCopied] = useState(false);
  const linkInput = useRef(null);
  async function load() {
    try {
      const response = await apiFetch('/api/admin/access');
      if (!response.ok) throw new Error();
      setData(await response.json());
      setError('');
    } catch {
      setError('Could not load beta access. Try refreshing this section.');
    }
  }
  useEffect(() => {
    load();
  }, []);
  async function invite(targetEmail = email, targetGoal = goal) {
    setBusy(true);
    setError('');
    setCreated(null);
    setCopied(false);
    try {
      const response = await apiFetch('/api/admin/invites', { method: 'POST', body: JSON.stringify({ email: targetEmail, goal: targetGoal }) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Could not create this invitation.');
      const url = new URL('/', window.location.origin);
      url.hash = new URLSearchParams({ invite: result.token }).toString();
      setCreated({ ...result, url: url.href });
      await load();
    } catch (failure) {
      setError(failure.message || 'Could not create this invitation.');
    } finally {
      setBusy(false);
    }
  }
  async function update(path) {
    setBusy(true);
    setError('');
    try {
      const response = await apiFetch(path, { method: 'POST' });
      if (!response.ok) throw new Error();
      setCreated(null);
      await load();
    } catch {
      setError('Could not update access. Try again.');
    } finally {
      setBusy(false);
    }
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(created.url);
      setCopied(true);
    } catch {
      linkInput.current?.select();
      setError('Select the invitation link and copy it manually.');
    }
  }
  const state = (invite) => (invite.usedAt ? 'Used' : invite.revokedAt ? 'Revoked' : new Date(invite.expiresAt).getTime() <= Date.now() ? 'Expired' : 'Active');
  return (
    <section
      aria-label="Beta access"
      style={{ padding: 24, border: '1px solid var(--border)', background: 'var(--surface)', borderRadius: 16, marginBottom: 24 }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', marginBottom: 12 }}>
        <h2 style={{ fontSize: 21, fontWeight: 600 }}>Beta access</h2>
        <button type="button" onClick={load} disabled={busy}>
          Refresh access
        </button>
      </div>
      <p style={{ fontSize: 14, color: 'var(--muted)', marginBottom: 18 }}>
        Review requests and create a private invitation. Links work once, expire after seven days, and create ordinary user accounts. Copy and share the link
        with the intended person.
      </p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          invite();
        }}
        style={{ display: 'flex', alignItems: 'end', flexWrap: 'wrap', gap: 12 }}
      >
        <label style={{ flex: '2 1 220px', fontSize: 14 }}>
          Invite email
          <input
            type="email"
            aria-label="Invite email"
            required
            maxLength={254}
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            style={{ display: 'block', width: '100%', marginTop: 6 }}
          />
        </label>
        <label style={{ flex: '1 1 180px', fontSize: 14 }}>
          First task
          <select
            aria-label="Invite first task"
            value={goal}
            onChange={(event) => setGoal(event.target.value)}
            style={{ display: 'block', width: '100%', marginTop: 6 }}
          >
            {Object.entries(FIRST_TASKS).map(([id, task]) => (
              <option key={id} value={id}>
                {task.label}
              </option>
            ))}
          </select>
        </label>
        <button className="primary" type="submit" disabled={busy} style={{ minHeight: 44 }}>
          Create invite link
        </button>
      </form>
      {created && (
        <div role="status" style={{ marginTop: 18, padding: 18, background: 'var(--tag-success-bg)', borderRadius: 12 }}>
          <strong>Invitation for {created.email}</strong>
          <p style={{ fontSize: 13, margin: '8px 0' }}>
            Expires {new Date(created.expiresAt).toLocaleString()}. This link is shown only now. A new invitation replaces earlier unused links for this email.
          </p>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <input
              ref={linkInput}
              aria-label="Invitation link"
              readOnly
              value={created.url}
              onFocus={(event) => event.target.select()}
              style={{ flex: '1 1 240px', minWidth: 0 }}
            />
            <button type="button" onClick={copy}>
              {copied ? 'Copied' : 'Copy invite'}
            </button>
          </div>
        </div>
      )}
      {error && (
        <p role="alert" style={{ marginTop: 14, fontSize: 14, color: 'var(--danger)' }}>
          {error}
        </p>
      )}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(min(100%,320px),1fr))', gap: 24, marginTop: 24 }}>
        <div>
          <h3 style={{ fontSize: 16, fontWeight: 600, marginBottom: 10 }}>Recent requests</h3>
          {!data ? (
            <p style={{ color: 'var(--muted)' }}>Loading access…</p>
          ) : data.requests.length === 0 ? (
            <p style={{ fontSize: 14, color: 'var(--muted)' }}>No access requests yet.</p>
          ) : (
            data.requests.map((request) => (
              <div key={request.id} style={{ padding: '12px 0', borderTop: '1px solid var(--border)' }}>
                <div style={{ fontSize: 14, overflowWrap: 'anywhere' }}>{request.email}</div>
                <p style={{ fontSize: 13, color: 'var(--muted)', margin: '4px 0 10px' }}>
                  {FIRST_TASKS[request.goal]?.label || 'First task'} · {request.status}
                </p>
                {request.status === 'pending' && (
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    <button type="button" disabled={busy} onClick={() => invite(request.email, request.goal)}>
                      Create invitation
                    </button>
                    <button type="button" disabled={busy} onClick={() => update(`/api/admin/access-requests/${request.id}/dismiss`)}>
                      Dismiss request
                    </button>
                  </div>
                )}
              </div>
            ))
          )}
        </div>
        <div>
          <h3 style={{ fontSize: 16, fontWeight: 600, marginBottom: 10 }}>Recent invitations</h3>
          {data?.invites.length === 0 && <p style={{ fontSize: 14, color: 'var(--muted)' }}>No invitations yet.</p>}
          {data?.invites.map((invitation) => (
            <div key={invitation.id} style={{ padding: '12px 0', borderTop: '1px solid var(--border)' }}>
              <div style={{ fontSize: 14, overflowWrap: 'anywhere' }}>{invitation.email}</div>
              <p style={{ fontSize: 13, color: 'var(--muted)', margin: '4px 0 10px' }}>
                {state(invitation)} · expires {new Date(invitation.expiresAt).toLocaleDateString()}
              </p>
              {state(invitation) === 'Active' && (
                <button type="button" disabled={busy} onClick={() => update(`/api/admin/invites/${invitation.id}/revoke`)}>
                  Revoke invite
                </button>
              )}
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
