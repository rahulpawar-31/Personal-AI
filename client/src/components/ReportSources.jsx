import { reportSourceState, sourceStatusLabel } from '../reportSources.js';

export default function ReportSources({ report, now = Date.now() }) {
  const state = reportSourceState(report, now);
  if (!report) return null;
  return (
    <div role={state.kind === 'unavailable' || state.kind === 'partial' ? 'status' : undefined} style={{ fontSize: 13.5, lineHeight: 1.5, color: 'var(--text-2)' }}>
      <p style={{ margin: 0, color: state.complete ? 'var(--muted)' : 'var(--warning)' }}>{state.message}</p>
      {state.rows.length > 0 && (
        <details style={{ marginTop: 6 }}>
          <summary style={{ cursor: 'pointer' }}>Sources and coverage</summary>
          <ul style={{ paddingLeft: 20, margin: '8px 0 0' }}>
            {state.rows.map(s => (
              <li key={s.id} style={{ marginTop: 6 }}>
                <span>{s.label}: {sourceStatusLabel(s, now)}</span>
                {s.fetchedAt && <span> · fetched <time dateTime={s.fetchedAt}>{new Date(s.fetchedAt).toLocaleString()}</time></span>}
                {s.coverage && <div style={{ color: 'var(--muted)' }}>{s.coverage}</div>}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
