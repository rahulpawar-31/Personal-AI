import { useState } from 'react';
import { apiFetch } from '../api.js';
import PageHeader from './PageHeader.jsx';

const CARD_TITLES = {
  delegation: '1. Delegation',
  description: '2. Description',
  discernment: '3. Discernment',
  diligence: '4. Diligence',
};
const fieldStyle = { width: '100%', padding: '11px 12px', borderRadius: 8, border: '1px solid var(--border)', background: 'var(--bg)', color: 'var(--text)', font: 'inherit' };

export default function FluencyPanel() {
  const [task, setTask] = useState('');
  const [goal, setGoal] = useState('');
  const [type, setType] = useState('other');
  const [intent, setIntent] = useState('');
  const [constraints, setConstraints] = useState('');
  const [externalWrite, setExternalWrite] = useState(false);
  const [hasSensitiveData, setHasSensitiveData] = useState(false);
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function onSubmit(event) {
    event.preventDefault();
    setBusy(true); setError(''); setResult(null);
    try {
      const response = await apiFetch('/api/fluency/assess', {
        method: 'POST',
        body: JSON.stringify({
          task, goal, type, intent,
          constraints: constraints.split('\n').map(x => x.trim()).filter(Boolean),
          externalWrite, hasSensitiveData,
        }),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || 'Assessment failed');
      setResult(body);
    } catch (err) {
      setError(err.message || 'Assessment failed');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section style={{ maxWidth: 900, width: '100%', margin: '0 auto', padding: '28px 24px 48px' }}>
      <PageHeader eyebrow="Work" title="AI Fluency" subtitle="Plan and evaluate AI-assisted tasks with the 4D framework. No actions are executed here." />
      <form onSubmit={onSubmit} style={{ display: 'grid', gap: 14, marginBottom: 28 }}>
        <label>Task *<textarea required maxLength={2000} value={task} onChange={e => setTask(e.target.value)}
          placeholder="Example: Prepare a weekly project update for my team" rows={3} style={{ ...fieldStyle, resize: 'vertical', marginTop: 6 }} /></label>
        <label>Desired outcome<input value={goal} onChange={e => setGoal(e.target.value)} maxLength={500} style={{ ...fieldStyle, marginTop: 6 }} /></label>
        <label>Constraints (one per line)<textarea value={constraints} onChange={e => setConstraints(e.target.value)}
          rows={2} style={{ ...fieldStyle, marginTop: 6, resize: 'vertical' }} /></label>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: 14 }}>
          <label>Task type<select value={type} onChange={e => setType(e.target.value)} style={{ ...fieldStyle, marginTop: 6 }}>
            {['other', 'read', 'summarize', 'research', 'draft', 'review', 'implement'].map(t => <option key={t} value={t}>{t}</option>)}
          </select></label>
          <label>DevOS intent (optional)<input value={intent} onChange={e => setIntent(e.target.value)} placeholder="e.g. send_email"
            maxLength={80} style={{ ...fieldStyle, marginTop: 6 }} /></label>
        </div>
        <label><input type="checkbox" checked={externalWrite} onChange={e => setExternalWrite(e.target.checked)} /> This task changes something in another service</label>
        <label><input type="checkbox" checked={hasSensitiveData} onChange={e => setHasSensitiveData(e.target.checked)} /> This task involves sensitive or personal data</label>
        <button disabled={busy || !task.trim()} type="submit" style={{ padding: '12px 18px', borderRadius: 8, background: 'var(--accent)', color: '#fff', border: 0, cursor: busy ? 'wait' : 'pointer', justifySelf: 'start' }}>{busy ? 'Assessing…' : 'Assess task'}</button>
      </form>
      {error && <p role="alert" style={{ color: 'var(--danger)', marginBottom: 16 }}>{error}</p>}
      {result && (
        <>
          <p style={{ marginBottom: 16 }}>Risk: <strong>{result.risk}</strong> · Execution: <strong>Not started</strong></p>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 290px), 1fr))', gap: 14 }}>
            {Object.entries(result.dimensions).map(([key, item]) => (
              <article key={key} style={{ padding: 20, border: '1px solid var(--border)', borderRadius: 12, background: 'var(--surface)' }}>
                <h2 style={{ fontSize: 17, marginBottom: 12 }}>{CARD_TITLES[key]}</h2>
                {key === 'delegation' && <><p><strong>{item.recommendation.replaceAll('_', ' ')}</strong></p><p>{item.reason}</p></>}
                {key === 'description' && <><p><strong>Task:</strong> {item.task}</p><p><strong>Goal:</strong> {item.goal}</p>{item.constraints.length > 0 && <p><strong>Constraints:</strong> {item.constraints.join('; ')}</p>}<ul>{item.successCriteria.map(x => <li key={x}>{x}</li>)}</ul></>}
                {key === 'discernment' && <ul>{item.checks.map(x => <li key={x}>{x}</li>)}</ul>}
                {key === 'diligence' && <><p><strong>Human approval:</strong> {item.approvalRequired ? 'Required' : 'Not flagged by this assessment'}</p><p>{item.note}</p></>}
              </article>
            ))}
          </div>
        </>
      )}
    </section>
  );
}
