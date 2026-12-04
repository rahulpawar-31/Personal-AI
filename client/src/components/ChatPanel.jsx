import { useState, useEffect, useRef } from 'react';
import PageHeader from './PageHeader.jsx';
import { LogoMark } from './Logo.jsx';
import { apiFetch } from '../api.js';
import { streamChat } from '../lib/chatStream.js';
import { createChatSubmission, canRetryChat } from '../lib/chatRequest.js';
import { toast } from '../toast.jsx';
import { useMediaQuery } from '../useMediaQuery.js';

// Longer than the server's own limit on a whole agent request (75 s, lib/aiFallback.js),
// so the server's explanation normally wins and this only fires when nothing arrives.
const AGENT_CLIENT_TIMEOUT_MS = 100_000;
const AGENT_TIMEOUT_MESSAGE = 'No final response came back in time. Retry the previous request to check its result before asking for the same work again.';

const STORAGE_KEY = 'devos_chat_history';
const storageKeyFor = (userId) => (userId ? `devos_chat_history_${userId}` : STORAGE_KEY);

const PENDING_ACTION_LABELS = {
  add_task: 'add a task',
  update_task: 'update a task',
  delete_task: 'delete a task',
  create_event: 'create a calendar event',
  update_event: 'reschedule a calendar event',
  delete_event: 'cancel a calendar event',
  block_focus_time: 'block focus time',
  create_issue: 'create a GitHub issue',
  delete_issue: 'permanently delete a GitHub issue',
  close_issue: 'close a GitHub issue',
  reopen_issue: 'reopen a GitHub issue',
  update_issue: 'update a GitHub issue',
  comment_issue: 'comment on a GitHub issue',
  close_pr: 'close a GitHub pull request',
  create_note: 'save a Notion note',
  save_memory: 'remember a fact',
  send_email: 'send an email',
};

function pendingActionSummary(item) {
  const p = item.executionParams || item.params || {};
  const inRepo = p.repo ? ` in ${p.repo}` : '';
  const issueRef = `#${p.taskId}${inRepo}`;
  switch (item.actionType) {
    case 'add_task':
      return p.title;
    case 'update_task':
      return [p.title, p.status].filter(Boolean).join(' — ') || p.taskId;
    case 'delete_task':
      return p.title || p.taskId;
    case 'create_event':
      return `${p.title} — ${p.date}`;
    case 'update_event':
      return `${p.title || p.taskId}${p.date ? ' → ' + p.date : ''}`;
    case 'delete_event':
      return `${p.title || p.taskId}${p.date ? ' at ' + p.date : ''}`;
    case 'block_focus_time':
      return p.title || 'Deep work';
    case 'create_issue':
      return `${p.title}${inRepo}`;
    case 'delete_issue':
      return issueRef;
    case 'close_issue':
      return issueRef;
    case 'reopen_issue':
      return issueRef;
    case 'update_issue':
      return issueRef;
    case 'comment_issue':
      return `${issueRef}: "${(p.body || '').slice(0, 60)}"`;
    case 'close_pr':
      return issueRef;
    case 'create_note':
      return p.title;
    case 'save_memory':
      return `${p.memKey} = ${p.memValue}`;
    case 'send_email':
      return `To: ${p.to} — "${p.title ?? 'No subject'}"`;
    default:
      return JSON.stringify(p);
  }
}

function PendingActionCard({ item, onResolved, onRefresh }) {
  const [busy, setBusy] = useState(false);

  async function act(path, body) {
    setBusy(true);
    try {
      const r = await apiFetch(`/api/actions/${item.id}/${path}`, { method: 'POST', ...(body ? { body: JSON.stringify(body) } : {}) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || 'Failed');
      if (d.outcomeUnknown) {
        toast(d.error, 'error');
        onRefresh();
      } else {
        toast(
          d.error || (path === 'approve' ? 'Action completed' : path === 'reconcile' ? 'Checked outcome saved' : 'Action rejected'),
          d.error ? 'error' : 'success'
        );
        onResolved(item.id);
      }
    } catch (e) {
      toast(e.message, 'error');
      onRefresh();
    } finally {
      setBusy(false);
    }
  }

  const label = PENDING_ACTION_LABELS[item.actionType] ?? item.actionType.replace(/_/g, ' ');
  const waiting = item.status === 'processing';
  const unknown = item.status === 'unknown';
  const text = (item.executionParams || item.params || {}).body;

  return (
    <div style={{ border: '1px solid var(--border)', background: 'var(--tag-success-bg)', borderRadius: 10, padding: '10px 14px', marginBottom: 8 }}>
      <div style={{ fontSize: 11, color: 'var(--muted)', marginBottom: 4 }}>
        {waiting ? (
          <>
            Working on: <strong>{label}</strong>
          </>
        ) : unknown ? (
          <>
            Outcome unconfirmed: <strong>{label}</strong>
          </>
        ) : (
          <>
            About to <strong>{label}</strong> — confirm?
          </>
        )}
      </div>
      <div style={{ fontSize: 13, marginBottom: 8, wordBreak: 'break-word' }}>{pendingActionSummary(item)}</div>
      {typeof text === 'string' && text && (
        <div
          aria-label="Proposed text"
          style={{
            whiteSpace: 'pre-wrap',
            overflowWrap: 'anywhere',
            maxHeight: 240,
            overflowY: 'auto',
            padding: 12,
            marginBottom: 12,
            border: '1px solid var(--border)',
            borderRadius: 8,
            background: 'var(--surface)',
            fontSize: 14,
          }}
        >
          {text}
        </div>
      )}
      {(waiting || unknown) && (
        <p role="status" style={{ fontSize: 12, lineHeight: 1.5, color: 'var(--muted)', margin: '0 0 8px' }}>
          {waiting
            ? 'This action is processing. It cannot be approved again.'
            : 'This request may still finish later. Check the connected service and wait for it to settle before marking an outcome or making another request. Nothing will run again automatically.'}
        </p>
      )}
      {unknown ? (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button onClick={() => act('reconcile', { outcome: 'completed' })} disabled={busy} style={{ fontSize: 12, padding: '6px 10px' }}>
            I checked: completed
          </button>
          <button onClick={() => act('reconcile', { outcome: 'not_completed' })} disabled={busy} style={{ fontSize: 12, padding: '6px 10px' }}>
            I checked: not completed
          </button>
        </div>
      ) : waiting ? null : (
        <div style={{ display: 'flex', gap: 8 }}>
          <button onClick={() => act('approve')} disabled={busy} className="primary" style={{ fontSize: 12, padding: '6px 14px' }}>
            {busy ? 'Working…' : 'Approve'}
          </button>
          <button onClick={() => act('reject')} disabled={busy} style={{ fontSize: 12, padding: '6px 10px' }}>
            Reject
          </button>
        </div>
      )}
    </div>
  );
}

function formatTime(ts) {
  return new Date(ts).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

function renderContent(text) {
  if (!text) return null;
  // Simple inline formatting: **bold**, `code`, newlines
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`|\n)/g);
  return parts.map((p, i) => {
    const key = `${i}-${p}`;
    if (p.startsWith('**') && p.endsWith('**')) return <strong key={key}>{p.slice(2, -2)}</strong>;
    if (p.startsWith('`') && p.endsWith('`'))
      return (
        <code key={key} style={{ background: 'rgba(0,0,0,0.08)', borderRadius: 3, padding: '1px 5px', fontFamily: 'monospace', fontSize: '0.9em' }}>
          {p.slice(1, -1)}
        </code>
      );
    if (p === '\n') return <br key={key} />;
    return p;
  });
}

const ALL_SUGGESTIONS = [
  { key: 'google', text: 'What do I have today?' },
  { key: 'google', text: 'Any urgent emails needing a reply?' },
  { key: 'github', text: 'Show my open PRs and stale issues' },
  { key: 'todoist', text: 'What are my open tasks today?' },
  { key: 'slack', text: 'Draft a Slack message to the team' },
  { key: 'linkedin', text: 'Draft a LinkedIn post about my recent work' },
  { key: 'notion', text: 'Show my recent notes' },
  { key: null, text: 'Run my morning digest' },
];

const CONNECTED_TOOLS = [
  { key: 'google', label: 'Gmail & Calendar', dot: '#34A853' },
  { key: 'todoist', label: 'Todoist', dot: '#DB4035' },
  { key: 'notion', label: 'Notion', dot: '#000' },
  { key: 'github', label: 'GitHub', dot: '#24292f' },
  { key: 'slack', label: 'Slack', dot: '#611f69' },
  { key: 'linkedin', label: 'LinkedIn', dot: '#0A66C2' },
];

export default function ChatPanel({ onAction, health = {}, connected = false, user, prompt = '', onPromptUsed }) {
  const storageKey = storageKeyFor(user?.id);
  const retryKey = `devos_chat_retry_${user?.id ?? 'anon'}`;
  const [retryRequest, setRetryRequest] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem(retryKey)) ?? null;
    } catch {
      return null;
    }
  });
  const sendingRef = useRef(false);
  const [messages, setMessages] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem(storageKey)) ?? [];
    } catch {
      return [];
    }
  });
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [statusText, setStatusText] = useState('');
  const [useAgent, setUseAgent] = useState(() => localStorage.getItem('devos_use_agent') !== 'false');
  const [listening, setListening] = useState(false);
  const [pending, setPending] = useState([]);
  const bottomRef = useRef(null);
  const textareaRef = useRef(null);
  const recognitionRef = useRef(null);

  useEffect(() => {
    try {
      setRetryRequest(JSON.parse(localStorage.getItem(retryKey)) ?? null);
    } catch {
      setRetryRequest(null);
    }
  }, [retryKey]);

  function rememberRequest(request) {
    setRetryRequest(request);
    try {
      if (request) localStorage.setItem(retryKey, JSON.stringify(request));
      else localStorage.removeItem(retryKey);
    } catch {
      /* retry still works in this tab when storage is disabled */
    }
  }

  // Re-load history once the real per-user key is known (first render may still
  // be on the generic fallback key while the user is loading).
  useEffect(() => {
    if (!user?.id) return;
    try {
      setMessages(JSON.parse(localStorage.getItem(storageKey)) ?? []);
    } catch {
      setMessages([]);
    }
  }, [user?.id]);

  async function refreshPending() {
    try {
      const r = await apiFetch('/api/actions/pending');
      if (!r.ok) return;
      setPending(await r.json());
    } catch {
      /* ignore — non-critical */
    }
  }

  useEffect(() => {
    refreshPending();
    const timer = setInterval(refreshPending, 15_000);
    return () => clearInterval(timer);
  }, [user?.id]);

  // A question handed over from another page lands in the input, ready to send.
  useEffect(() => {
    if (!prompt) return;
    setInput(prompt);
    onPromptUsed?.();
    requestAnimationFrame(() => textareaRef.current?.focus());
  }, [prompt]);

  const SpeechRecognition = typeof window !== 'undefined' && (window.SpeechRecognition || window.webkitSpeechRecognition);

  function toggleListening() {
    if (!SpeechRecognition) {
      toast('Voice input is not supported in this browser', 'error');
      return;
    }
    if (listening) {
      recognitionRef.current?.stop();
      return;
    }
    const rec = new SpeechRecognition();
    rec.continuous = false;
    rec.interimResults = true;
    rec.lang = 'en-US';
    recognitionRef.current = rec;

    rec.onstart = () => setListening(true);
    rec.onend = () => setListening(false);
    rec.onerror = (e) => {
      setListening(false);
      if (e.error !== 'aborted') toast(`Mic error: ${e.error}`, 'error');
    };
    rec.onresult = (e) => {
      const transcript = Array.from(e.results)
        .map((r) => r[0].transcript)
        .join('');
      setInput(transcript);
    };
    rec.start();
  }

  function toggleAgent() {
    setUseAgent((v) => {
      localStorage.setItem('devos_use_agent', String(!v));
      return !v;
    });
  }

  useEffect(() => {
    localStorage.setItem(storageKey, JSON.stringify(messages.slice(-100)));
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, storageKey]);

  // Auto-resize textarea
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [input]);

  async function send(previous = null) {
    const retry = previous?.requestId ? previous : null;
    const text = retry?.message ?? input.trim();
    if (!text || loading || sendingRef.current) return;
    if (retry && retry.userId !== user?.id) return;
    sendingRef.current = true;
    const submission = retry ?? createChatSubmission({ message: text, history: messages.slice(useAgent ? -12 : -10), agent: useAgent, userId: user?.id });
    rememberRequest(submission);
    if (!retry) setInput('');

    if (!retry) {
      const userMsg = { role: 'user', content: text, at: Date.now() };
      setMessages((m) => [...m, userMsg]);
    }
    setLoading(true);
    setStatusText('Connecting…');

    let assistantContent = '';
    let assistantAdded = false;

    // ── LangChain agent path (non-streaming JSON) ──
    if (submission.agent) {
      setStatusText('Agent thinking…');
      // The server gives up on a silent model after about 75 s and answers with an
      // error. This is the backstop for when no answer arrives at all, so the
      // "thinking" bubble can never last for ever.
      const controller = new AbortController();
      const giveUp = setTimeout(() => controller.abort(), AGENT_CLIENT_TIMEOUT_MS);
      try {
        const r = await apiFetch('/api/chat/agent', {
          method: 'POST',
          body: JSON.stringify({ message: submission.message, history: submission.history, requestId: submission.requestId }),
          signal: controller.signal,
        });
        const data = await r.json();
        if (!r.ok) throw Object.assign(new Error(data.error ?? 'Server error'), { code: data.code, httpStatus: r.status });
        rememberRequest(null);
        setMessages((m) => [...m, { role: 'assistant', content: data.reply || '(no reply)', intents: data.intents, at: Date.now() }]);
        (data.affectedPanels ?? []).forEach((panel) => onAction?.(panel));
        refreshPending();
      } catch (err) {
        if (!canRetryChat(err)) rememberRequest(null);
        const message = err.name === 'AbortError' ? AGENT_TIMEOUT_MESSAGE : err.message;
        setMessages((m) => [...m, { role: 'assistant', content: `Agent error: ${message}`, at: Date.now() }]);
      } finally {
        clearTimeout(giveUp);
        setLoading(false);
        sendingRef.current = false;
        setStatusText('');
      }
      return;
    }

    let receivedTerminal = false;
    try {
      for await (const data of streamChat(submission)) {
        if (data.type === 'status') {
          setStatusText(data.text);
        } else if (data.type === 'token') {
          assistantContent += data.text;
          if (!assistantAdded) {
            setMessages((m) => [...m, { role: 'assistant', content: assistantContent, at: Date.now() }]);
            assistantAdded = true;
          } else {
            setMessages((m) => {
              const copy = [...m];
              copy[copy.length - 1] = { ...copy[copy.length - 1], content: assistantContent };
              return copy;
            });
          }
        } else if (data.type === 'done') {
          receivedTerminal = true;
          rememberRequest(null);
          // The terminal answer can replace partial tokens with truthful
          // execution receipts after an interrupted summary.
          const finalContent = typeof data.reply === 'string' ? data.reply : assistantContent;
          if (!assistantAdded) {
            setMessages((m) => [...m, { role: 'assistant', content: finalContent, intents: data.intents, at: Date.now() }]);
          } else {
            setMessages((m) => {
              const copy = [...m];
              copy[copy.length - 1] = { ...copy[copy.length - 1], content: finalContent, intents: data.intents };
              return copy;
            });
          }
          (data.affectedPanels ?? []).forEach((panel) => onAction?.(panel));
          refreshPending();
        } else if (data.type === 'error') {
          receivedTerminal = true;
          rememberRequest(null);
          setMessages((m) => [...m, { role: 'assistant', content: `Error: ${data.text}`, at: Date.now() }]);
        }
      }
      if (!receivedTerminal)
        throw Object.assign(new Error('The connection closed before a final result. Retry the previous request to retrieve its outcome.'), {
          code: 'CHAT_STREAM_INTERRUPTED',
        });
    } catch (err) {
      if (!canRetryChat(err)) rememberRequest(null);
      setMessages((m) => [...m, { role: 'assistant', content: `Something went wrong: ${err.message}`, at: Date.now() }]);
    } finally {
      setLoading(false);
      sendingRef.current = false;
      setStatusText('');
    }
  }

  function onKeyDown(e) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  }

  function clearHistory() {
    setMessages([]);
    rememberRequest(null);
    localStorage.removeItem(storageKey);
    // Also wipe the server-side rolling summary so the agent starts fresh
    apiFetch('/api/chat/agent/clear', { method: 'POST' }).catch(() => {});
  }

  const isEmpty = messages.length === 0;
  // Phones: the page heading, engine pill, hint line and wrapped chips crowd the thread out, so they collapse.
  const compact = useMediaQuery('(max-width: 768px)');

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 400 }}>
      {!compact && (
        <PageHeader eyebrow="Overview" title="Chat" subtitle="Ask across mail, calendar, tasks and code. Every answer says which service it came from." />
      )}

      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: 'flex',
          flexDirection: 'column',
          background: 'var(--surface)',
          border: '1px solid var(--border)',
          borderRadius: 16,
        }}
      >
        <div
          style={{
            padding: compact ? '10px 14px' : '16px 24px',
            borderBottom: '1px solid var(--border)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            flexWrap: 'wrap',
            flexShrink: 0,
          }}
        >
          <h2 style={{ fontSize: 18, fontWeight: 600 }}>{compact ? 'Chat' : isEmpty ? 'New conversation' : 'Conversation'}</h2>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            {!compact && (
              <span
                style={{
                  fontFamily: 'var(--font-mono)',
                  fontSize: 11.5,
                  color: 'var(--muted)',
                  padding: '4px 10px',
                  borderRadius: 999,
                  background: 'var(--surface-sunken)',
                }}
              >
                {useAgent ? 'agent · Gemini with Groq fallback' : 'classic engine'}
              </span>
            )}
            <button
              onClick={toggleAgent}
              aria-pressed={useAgent}
              title={useAgent ? 'Using the LangChain agent — click to switch back to the classic engine' : 'Switch to the LangChain agent'}
              style={{
                fontSize: 13,
                fontWeight: 500,
                padding: '0 14px',
                minHeight: 40,
                borderRadius: 999,
                border: `1px solid ${useAgent ? 'var(--accent)' : 'var(--border-strong)'}`,
                background: useAgent ? 'var(--accent)' : 'var(--surface)',
                color: useAgent ? '#fff' : 'var(--text-2)',
                cursor: 'pointer',
              }}
            >
              Agent: {useAgent ? 'ON' : 'OFF'}
            </button>
            {!isEmpty && (
              <button
                onClick={clearHistory}
                style={{ fontSize: 13, fontWeight: 600, color: '#fff', padding: '0 16px', minHeight: 40, background: 'var(--accent)', borderRadius: 10 }}
              >
                New chat
              </button>
            )}
          </div>
        </div>

        <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', padding: compact ? '12px 14px 12px' : '20px 24px 16px' }}>
          {/* Messages */}
          <div role="log" aria-live="polite" aria-label="Conversation" style={{ flex: 1, overflowY: 'auto', padding: '4px 0' }}>
            {/* Empty state */}
            {isEmpty &&
              (() => {
                const activeTools = CONNECTED_TOOLS.filter((t) => (t.key === 'google' ? connected : Boolean(health[t.key])));
                const suggestions = ALL_SUGGESTIONS.filter((s) => s.key === null || (s.key === 'google' ? connected : Boolean(health[s.key]))).slice(0, 6);

                return (
                  <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', paddingTop: compact ? 8 : 36, paddingBottom: 24 }}>
                    <div style={{ marginBottom: 14 }}>
                      <LogoMark size={56} />
                    </div>
                    <div style={{ fontWeight: 600, fontSize: 19, marginBottom: 6 }}>How can I help?</div>
                    <div style={{ fontSize: 14.5, color: 'var(--muted)', marginBottom: 18, textAlign: 'center', maxWidth: 360, lineHeight: 1.6 }}>
                      Ask me anything — emails, calendar, tasks, PRs, drafts, or your whole day.
                    </div>

                    {/* Connected tools */}
                    {activeTools.length > 0 && (
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, justifyContent: 'center', marginBottom: 22, maxWidth: 480 }}>
                        {activeTools.map((t) => (
                          <span
                            key={t.key}
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              gap: 5,
                              fontSize: 12.5,
                              padding: '5px 12px',
                              borderRadius: 20,
                              background: 'var(--surface)',
                              border: '1px solid var(--border)',
                              color: 'var(--muted)',
                            }}
                          >
                            <span style={{ width: 6, height: 6, borderRadius: '50%', background: t.dot, flexShrink: 0 }} />
                            {t.label}
                          </span>
                        ))}
                      </div>
                    )}

                    {/* Dynamic suggestions */}
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, justifyContent: 'center', maxWidth: 520 }}>
                      {suggestions.map((s) => (
                        <button
                          key={s.text}
                          onClick={() => {
                            setInput(s.text);
                            textareaRef.current?.focus();
                          }}
                          style={{
                            fontSize: 13.5,
                            fontWeight: 500,
                            padding: '0 14px',
                            minHeight: 40,
                            borderRadius: 999,
                            background: 'var(--surface)',
                            border: '1px solid var(--border-strong)',
                            color: 'var(--text)',
                            cursor: 'pointer',
                            transition: 'border-color 0.15s, color 0.15s',
                          }}
                          onMouseEnter={(e) => {
                            e.currentTarget.style.borderColor = 'var(--accent)';
                            e.currentTarget.style.color = 'var(--accent)';
                          }}
                          onMouseLeave={(e) => {
                            e.currentTarget.style.borderColor = 'var(--border-strong)';
                            e.currentTarget.style.color = 'var(--text)';
                          }}
                        >
                          {s.text}
                        </button>
                      ))}
                    </div>

                    {activeTools.length === 0 && (
                      <p style={{ fontSize: 13, color: 'var(--muted)', marginTop: 16, textAlign: 'center', maxWidth: 300 }}>
                        Connect Google, GitHub, or Todoist in Settings to unlock more actions.
                      </p>
                    )}
                  </div>
                );
              })()}

            {/* Message list */}
            {messages.map((m, i) => {
              const isUser = m.role === 'user';
              const showAvatar = !isUser && (i === 0 || messages[i - 1]?.role !== 'assistant');
              return (
                <div
                  key={m.at ?? i}
                  style={{
                    display: 'flex',
                    flexDirection: isUser ? 'row-reverse' : 'row',
                    alignItems: 'flex-end',
                    gap: 8,
                    marginBottom: 4,
                    paddingBottom: i === messages.length - 1 || messages[i + 1]?.role !== m.role ? 12 : 2,
                  }}
                >
                  {/* Avatar — only for first assistant message in a group */}
                  {!isUser && <div style={{ width: 28, height: 28, flexShrink: 0 }}>{showAvatar && <LogoMark size={28} tone="ink" />}</div>}

                  {/* Bubble */}
                  <div style={{ maxWidth: compact ? '88%' : '72%', display: 'flex', flexDirection: 'column', alignItems: isUser ? 'flex-end' : 'flex-start' }}>
                    <div
                      style={{
                        background: isUser ? 'var(--text)' : 'var(--bg)',
                        color: isUser ? 'var(--bg)' : 'var(--text)',
                        borderRadius: isUser ? '16px 16px 4px 16px' : '16px 16px 16px 4px',
                        padding: '12px 16px',
                        fontSize: 15,
                        lineHeight: 1.55,
                      }}
                    >
                      {renderContent(m.content)}
                      {m.intents?.filter((x) => x !== 'general_chat').length > 0 && (
                        <div
                          style={{
                            marginTop: 8,
                            display: 'flex',
                            flexWrap: 'wrap',
                            gap: 4,
                          }}
                        >
                          {m.intents
                            .filter((x) => x !== 'general_chat')
                            .map((intent) => (
                              <span
                                key={intent}
                                style={{
                                  fontFamily: 'var(--font-mono)',
                                  fontSize: 11,
                                  fontWeight: 500,
                                  background: 'rgba(255,255,255,0.15)',
                                  border: '1px solid rgba(255,255,255,0.2)',
                                  borderRadius: 4,
                                  padding: '1px 6px',
                                  opacity: 0.8,
                                }}
                              >
                                {intent.replace(/_/g, ' ')}
                              </span>
                            ))}
                        </div>
                      )}
                    </div>
                    <div style={{ fontFamily: 'var(--font-mono)', fontSize: 11.5, color: 'var(--muted)', marginTop: 4, padding: '0 4px' }}>
                      {formatTime(m.at)}
                    </div>
                  </div>
                </div>
              );
            })}

            {/* Typing / status indicator */}
            {loading && (
              <div style={{ display: 'flex', alignItems: 'flex-end', gap: 8, paddingBottom: 12 }}>
                <LogoMark size={28} tone="ink" />
                <div
                  style={{
                    background: 'var(--bg)',
                    borderRadius: '16px 16px 16px 4px',
                    padding: '12px 16px',
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                  }}
                >
                  <span style={{ display: 'flex', gap: 4 }}>
                    {[0, 1, 2].map((i) => (
                      <span
                        key={i}
                        style={{
                          width: 5,
                          height: 5,
                          borderRadius: '50%',
                          background: 'var(--accent)',
                          display: 'inline-block',
                          animation: `typingDot 1.2s ${i * 0.2}s ease-in-out infinite`,
                        }}
                      />
                    ))}
                  </span>
                  {statusText && <span style={{ fontSize: 13.5, color: 'var(--muted)' }}>{statusText}</span>}
                </div>
              </div>
            )}

            <div ref={bottomRef} />
          </div>

          {/* Pending agent actions awaiting approval */}
          {pending.length > 0 && (
            <div style={{ flexShrink: 0, marginBottom: 4 }}>
              {pending.map((item) => (
                <PendingActionCard key={item.id} item={item} onResolved={(id) => setPending((p) => p.filter((x) => x.id !== id))} onRefresh={refreshPending} />
              ))}
            </div>
          )}

          {!isEmpty && (
            <div
              style={{
                flexShrink: 0,
                display: 'flex',
                flexWrap: compact ? 'nowrap' : 'wrap',
                overflowX: compact ? 'auto' : 'visible',
                scrollbarWidth: 'none',
                gap: 8,
                marginTop: 8,
              }}
            >
              {ALL_SUGGESTIONS.filter((sg) => sg.key === null || (sg.key === 'google' ? connected : Boolean(health[sg.key])))
                .slice(0, 3)
                .map((sg) => (
                  <button
                    key={sg.text}
                    onClick={() => {
                      setInput(sg.text);
                      textareaRef.current?.focus();
                    }}
                    style={{
                      fontSize: 13,
                      fontWeight: 500,
                      padding: '0 14px',
                      minHeight: 36,
                      borderRadius: 999,
                      background: 'var(--surface)',
                      border: '1px solid var(--border-strong)',
                      whiteSpace: 'nowrap',
                      flexShrink: 0,
                    }}
                  >
                    {sg.text}
                  </button>
                ))}
            </div>
          )}

          {retryRequest && !loading && (
            <div role="status" style={{ marginTop: 10, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 13, color: 'var(--muted)' }}>Check the previous request before asking for the same work again.</span>
              <button
                onClick={() => send(retryRequest)}
                style={{ minHeight: 40, padding: '0 12px', borderRadius: 8, border: '1px solid var(--border-strong)', background: 'var(--surface)' }}
              >
                Retry previous request
              </button>
            </div>
          )}

          {/* Input area */}
          <div
            style={{
              flexShrink: 0,
              marginTop: 12,
              background: 'var(--surface)',
              border: '1px solid var(--border-strong)',
              borderRadius: 14,
              padding: '6px 6px 6px 16px',
              display: 'flex',
              alignItems: 'flex-end',
              gap: 8,
              transition: 'border-color 0.15s',
            }}
            onFocusCapture={(e) => {
              e.currentTarget.style.borderColor = 'var(--accent)';
            }}
            onBlurCapture={(e) => {
              e.currentTarget.style.borderColor = 'var(--border-strong)';
            }}
          >
            <textarea
              ref={textareaRef}
              placeholder="Message Dayhand"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={onKeyDown}
              disabled={loading}
              rows={1}
              style={{
                flex: 1,
                border: 'none',
                outline: 'none',
                resize: 'none',
                background: 'transparent',
                fontSize: 15,
                lineHeight: 1.6,
                color: 'var(--text)',
                fontFamily: 'inherit',
                padding: '10px 0',
                minHeight: 44,
                overflowY: 'auto',
                maxHeight: 160,
                boxShadow: 'none',
              }}
            />
            <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0, paddingBottom: 1 }}>
              {/* Mic button */}
              <button
                onClick={toggleListening}
                title={listening ? 'Stop listening' : 'Voice input'}
                aria-label={listening ? 'Stop listening' : 'Voice input'}
                style={{
                  width: 44,
                  height: 44,
                  borderRadius: 10,
                  padding: 0,
                  border: `1px solid ${listening ? 'var(--danger)' : 'var(--border-strong)'}`,
                  background: listening ? 'var(--tag-danger-bg)' : 'var(--surface)',
                  color: listening ? 'var(--danger)' : 'var(--muted)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  cursor: 'pointer',
                  transition: 'all 0.15s',
                }}
              >
                {listening ? (
                  <span style={{ fontSize: 14 }}>■</span>
                ) : (
                  <svg
                    width="18"
                    height="18"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <rect x="9" y="3" width="6" height="11" rx="3" />
                    <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
                  </svg>
                )}
              </button>

              {/* Send button */}
              <button
                onClick={send}
                disabled={loading || !input.trim()}
                aria-label="Send message"
                style={{
                  width: 44,
                  height: 44,
                  borderRadius: 10,
                  background: input.trim() && !loading ? 'var(--accent)' : 'var(--surface-sunken)',
                  border: 'none',
                  color: input.trim() && !loading ? '#fff' : 'var(--muted)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  fontSize: 17,
                  fontWeight: 500,
                  padding: 0,
                  transition: 'background 0.15s, color 0.15s',
                  cursor: input.trim() && !loading ? 'pointer' : 'default',
                }}
              >
                {loading ? (
                  <span
                    style={{
                      width: 14,
                      height: 14,
                      border: '2px solid rgba(255,255,255,0.4)',
                      borderTopColor: '#fff',
                      borderRadius: '50%',
                      display: 'inline-block',
                      animation: 'spin 0.7s linear infinite',
                    }}
                  />
                ) : (
                  <span style={{ fontSize: 15, fontWeight: 500 }}>↑</span>
                )}
              </button>
            </div>
          </div>
          {(listening || !compact) && (
            <div style={{ fontSize: 12, color: 'var(--muted)', textAlign: 'center', marginTop: 8 }}>
              {listening ? '● Listening… click ■ to stop' : 'Enter ↵ to send  ·  Shift+Enter for new line'}
            </div>
          )}
        </div>
      </div>

      <style>{`
        @keyframes typingDot {
          0%, 60%, 100% { transform: translateY(0); opacity: 0.4; }
          30% { transform: translateY(-5px); opacity: 1; }
        }
        @keyframes spin {
          to { transform: rotate(360deg); }
        }
      `}</style>
    </div>
  );
}
