// Disable SDK payload tracing even when a legacy key/flag is present. The only
// supported exporter is an explicit metadata-only callback below.
for (const key of ['LANGSMITH_TRACING', 'LANGCHAIN_TRACING', 'LANGCHAIN_TRACING_V2']) process.env[key] = 'false';
for (const key of ['LANGSMITH_HIDE_INPUTS','LANGSMITH_HIDE_OUTPUTS','LANGCHAIN_HIDE_INPUTS','LANGCHAIN_HIDE_OUTPUTS']) process.env[key] = 'true';

export function tracingConfig(env = process.env) {
  const retention = Number(env.DEVOS_TRACING_RETENTION_DAYS);
  const apiKey = env.LANGSMITH_API_KEY || env.LANGCHAIN_API_KEY;
  const enabled = env.DEVOS_TRACING_ENABLED === 'true' && Boolean(apiKey)
    && env.DEVOS_TRACING_ACCESS_REVIEWED === 'true' && Number.isInteger(retention) && retention >= 1 && retention <= 7;
  return { enabled, apiKey, retentionDays: enabled ? retention : null, project: env.LANGSMITH_PROJECT || 'devos-private-metadata' };
}

export function createMetadataTracer({ emit, now = Date.now }) {
  const starts = new Map();
  async function finish(runId, failed) {
    const start = starts.get(runId);
    if (start === undefined) return;
    starts.delete(runId);
    try {
      await emit({ id: runId, name: 'devos-model', run_type: 'llm', start_time: start, end_time: now(),
        inputs: {}, outputs: {}, ...(failed ? { error: 'provider_failure' } : {}), tags: ['devos', 'metadata-only'] });
    } catch { console.warn('[tracing] Metadata export unavailable'); }
  }
  return {
    name: 'devos-private-metadata',
    handleLLMStart(_model, _prompts, runId) { starts.set(runId, now()); },
    handleChatModelStart(_model, _messages, runId) { starts.set(runId, now()); },
    handleLLMEnd(_output, runId) { return finish(runId, false); },
    handleLLMError(_error, runId) { return finish(runId, true); },
  };
}
const config = tracingConfig();
let client;
export const tracingCallbacks = config.enabled ? [createMetadataTracer({ emit: async run => {
  const { Client } = await import('langsmith');
  client ??= new Client({ apiKey: config.apiKey, hideInputs: true, hideOutputs: true, timeout_ms: 1000 });
  await client.createRun({ ...run, project_name: config.project });
} })] : [];
console.log(`[tracing] Metadata export ${config.enabled ? 'enabled' : 'disabled'}; payload tracing disabled`);
export function tracingStatus() { return { enabled: config.enabled, project: config.enabled ? config.project : null, payloads: false }; }
export default { tracingStatus };
