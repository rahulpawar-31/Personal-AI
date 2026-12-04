// Reports describe the sources actually checked, not just when a report was built.
// Public errors are deliberately fixed text: provider errors may contain credentials.
export async function readReportSource({ label, connected = true, coverage, read }, now = () => new Date()) {
  const checkedAt = now().toISOString();
  const source = { label, status: 'not_connected', checkedAt, fetchedAt: null, coverage };
  if (!connected) return { data: [], source };
  try {
    const data = await read();
    if (!Array.isArray(data)) throw new Error('Invalid source response');
    return { data, source: { ...source, status: data.length ? 'ok' : 'empty', fetchedAt: now().toISOString() } };
  } catch {
    return { data: [], source: { ...source, status: 'error', error: 'Could not check this source. Try again or check its connection in Settings.' } };
  }
}

export function reportCoverage(sources) {
  const rows = Object.values(sources);
  const connected = rows.filter((s) => s.status !== 'not_connected');
  const failed = connected.filter((s) => s.status === 'error');
  return {
    status: connected.length === 0 ? 'not_connected' : failed.length === connected.length ? 'unavailable' : failed.length ? 'partial' : 'complete',
    checkedSources: connected.length - failed.length,
    unavailableSources: failed.length,
  };
}

export function reportCaveat(report) {
  const sources = Object.values(report.sources ?? {});
  if (!sources.length) return 'Source coverage was not recorded for this saved report. Refresh it before relying on an empty result.';
  const failed = sources.filter((s) => s.status === 'error');
  if (failed.length) return `Incomplete report: ${failed.map((s) => s.label).join(', ')} could not be checked.`;
  if (sources.every((s) => s.status === 'not_connected')) return 'No report sources are connected. Connect a tool in Settings.';
  return '';
}
