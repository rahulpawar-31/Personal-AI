import { IntegrationRow, ToggleBtn, ErrorMsg } from './primitives.jsx';

export default function GoogleRow({ connected, email, onConnect, onDisconnect, error }) {
  return (
    <IntegrationRow
      service="google"
      label="Google"
      description={email ? `Gmail and Calendar · ${email}` : 'Gmail and Calendar'}
      connected={connected}
      actionSlot={
        connected ? (
          <button
            onClick={onDisconnect}
            style={{
              minHeight: 44,
              padding: '0 18px',
              border: '1px solid var(--border-strong)',
              borderRadius: 10,
              background: 'var(--surface)',
              color: 'var(--danger)',
              fontSize: 14,
              fontWeight: 600,
            }}
          >
            Disconnect
          </button>
        ) : (
          <ToggleBtn expanded={false} connected={connected} onClick={() => onConnect('read')} />
        )
      }
    >
      {connected && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, paddingTop: 8 }}>
          {[
            ['gmail-send', 'Enable sending mail'],
            ['gmail-draft', 'Enable Gmail drafts'],
            ['gmail-archive', 'Enable inbox archive'],
            ['calendar-write', 'Enable calendar edits'],
          ].map(([capability, label]) => (
            <button key={capability} onClick={() => onConnect(capability)}>
              {label}
            </button>
          ))}
          <p style={{ color: 'var(--muted)', fontSize: 13 }}>
            Basic access reads mail and calendar events. Enable Gmail drafts to save unsent drafts directly. Agent sends and calendar edits become Pending
            Actions for you to review. These approvals are separate from Google's permission consent. Sign in again before changing permissions.
          </p>
        </div>
      )}
      {error && <ErrorMsg msg={error} />}
    </IntegrationRow>
  );
}
