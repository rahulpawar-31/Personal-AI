import { useEffect, useRef, useState } from 'react';
import { apiFetch } from '../api.js';
import { toast } from '../toast.jsx';
import { reportSourceState } from '../reportSources.js';
import ReportSources from './ReportSources.jsx';

const card = { background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 16 };
const smallButton = {
  flex: 'none',
  minHeight: 36,
  padding: '0 14px',
  border: '1px solid var(--border-strong)',
  borderRadius: 10,
  background: 'var(--surface)',
  fontSize: 13.5,
  fontWeight: 500,
};
const label = { fontFamily: 'var(--font-mono)', fontSize: 11.5, letterSpacing: '0.08em', textTransform: 'uppercase', color: 'var(--muted)' };

// A wrap-up older than this is yesterday's, so the card hides itself.
const SHOW_FOR_MS = 16 * 60 * 60 * 1000;

function dateLabel(date) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'short', timeZone: 'UTC' });
}

// The latest end-of-day wrap-up, when there is a recent one. Users turn the
// wrap-up on in Settings; until the first one is built there is nothing to show.
export default function WrapupCard({ refreshKey, health }) {
  const [wrapup, setWrapup] = useState(null);
  const [moving, setMoving] = useState(null);
  const [refreshing, setRefreshing] = useState(false);
  // Counts newer answers, so a slow load cannot bring back a task that was just moved.
  const latest = useRef(0);

  // Also reload when connection status is refreshed: the card stays mounted, and
  // the server marks newly connected tools as not checked.
  useEffect(() => {
    const mine = ++latest.current;
    apiFetch('/api/wrapup/latest')
      .then((r) => (r.ok ? r.json() : null))
      .then((w) => {
        if (mine === latest.current) setWrapup(w);
        return undefined;
      })
      // Hide the card rather than keep showing coverage that could not be confirmed.
      .catch(() => {
        if (mine === latest.current) setWrapup(null);
      });
  }, [refreshKey, health]);

  if (!wrapup || Date.now() - Date.parse(wrapup.generatedAt) > SHOW_FOR_MS) return null;

  const sourceState = reportSourceState(wrapup);

  async function moveToTomorrow(task) {
    setMoving(task.id);
    try {
      const r = await apiFetch('/api/wrapup/move-to-tomorrow', { method: 'POST', body: JSON.stringify({ taskId: String(task.id) }) });
      const d = await r.json();
      if (!r.ok) {
        toast(d.error || 'Could not move that task', 'error');
        return;
      }
      latest.current += 1;
      setWrapup(d);
      toast('Moved to tomorrow');
    } catch (e) {
      toast(e.message, 'error');
    } finally {
      setMoving(null);
    }
  }

  async function refresh() {
    setRefreshing(true);
    try {
      const r = await apiFetch('/api/wrapup/run', { method: 'POST', body: JSON.stringify({ date: wrapup.date }) });
      const d = await r.json();
      if (!r.ok) {
        toast(d.error || 'Could not refresh your wrap-up', 'error');
        return;
      }
      latest.current += 1;
      setWrapup(d);
      toast('Wrap-up refreshed');
    } catch (e) {
      toast(e.message, 'error');
    } finally {
      setRefreshing(false);
    }
  }

  async function copyStandup() {
    try {
      const text = sourceState.complete || wrapup.standup.startsWith(sourceState.message) ? wrapup.standup : `${sourceState.message}\n${wrapup.standup}`;
      await navigator.clipboard.writeText(text);
      toast('Standup note copied');
    } catch {
      toast('Could not copy. Select the text and copy it.', 'error');
    }
  }

  return (
    <section aria-label="End-of-day wrap-up" style={{ ...card, padding: '22px 24px', display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 }}>
        <h2 style={{ fontSize: 19, fontWeight: 600, letterSpacing: '-0.01em' }}>End of day</h2>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12 }}>
          <span style={label}>{dateLabel(wrapup.date)}</span>
          {/* Refreshing rebuilds today's wrap-up, so an earlier day's card has no button. */}
          {/* The server decides which day is today: it goes by the user's saved timezone. */}
          {wrapup.refreshable && (
            <button type="button" onClick={refresh} disabled={refreshing || moving !== null} style={smallButton}>
              {refreshing ? 'Refreshing…' : 'Refresh'}
            </button>
          )}
        </div>
      </div>

      <ReportSources report={wrapup} />

      {wrapup.empty && (
        <p style={{ fontSize: 15, color: 'var(--muted)' }}>
          {sourceState.complete
            ? 'No completed or open tasks in the sources checked.'
            : 'No task results to show. This does not confirm that your day is clear.'}
          {wrapup.meetings.length > 0 && ` You had ${wrapup.meetings.length} ${wrapup.meetings.length === 1 ? 'meeting' : 'meetings'}.`}
        </p>
      )}

      {wrapup.done.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <span style={label}>Done today · {wrapup.done.length}</span>
          {wrapup.done.map((t) => (
            <span key={`${t.source}-${t.id}`} style={{ fontSize: 14.5 }}>
              {t.title}
            </span>
          ))}
          {wrapup.done.some((t) => t.source === 'notion') && (
            <span style={{ fontSize: 12.5, color: 'var(--muted)' }}>
              Notion does not record when a task was finished, so its tasks are counted when they were last edited today. They are left out of the standup
              draft.
            </span>
          )}
        </div>
      )}

      {wrapup.open.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <span style={label}>Still open · {wrapup.open.length}</span>
          {wrapup.open.map((t) => (
            <div key={`${t.source}-${t.id}`} style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px 12px' }}>
              <span style={{ flex: '1 1 220px', minWidth: 0, fontSize: 14.5 }}>{t.title}</span>
              {t.canMove && (
                <button type="button" disabled={moving !== null || refreshing} onClick={() => moveToTomorrow(t)} style={smallButton}>
                  {moving === t.id ? 'Moving…' : 'Move to tomorrow'}
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      {wrapup.meetings.length > 0 && !wrapup.empty && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <span style={label}>Meetings · {wrapup.meetings.length}</span>
          {wrapup.meetings.map((m) => (
            <span key={m.id ?? `${m.start}-${m.title}`} style={{ fontSize: 14.5 }}>
              {m.title}
            </span>
          ))}
        </div>
      )}

      {wrapup.standup && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, borderTop: '1px solid var(--border)', paddingTop: 12 }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <span style={label}>Standup draft</span>
            <button type="button" onClick={copyStandup} style={smallButton}>
              Copy
            </button>
          </div>
          <pre style={{ margin: 0, whiteSpace: 'pre-wrap', fontFamily: 'inherit', fontSize: 14, lineHeight: 1.5, color: 'var(--text-2)' }}>
            {wrapup.standup}
          </pre>
        </div>
      )}
    </section>
  );
}
