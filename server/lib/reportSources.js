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
  const checked = connected.filter((s) => s.status === 'ok' || s.status === 'empty');
  return {
    status: connected.length === 0 ? 'not_connected' : checked.length === 0 ? 'unavailable' : checked.length < connected.length ? 'partial' : 'complete',
    checkedSources: checked.length,
    unavailableSources: failed.length,
  };
}

// A saved report only covers what was connected when it ran. A source connected
// since then is marked as not checked in a copy; the saved report is left as it was.
export function markNewlyConnected(report, connections) {
  const added = Object.entries(report.sources).filter(([key, s]) => s.status === 'not_connected' && connections[key]);
  if (!added.length) return report;
  const sources = { ...report.sources };
  for (const [key, source] of added) sources[key] = { ...source, status: 'not_checked' };
  return { ...report, sources, coverage: reportCoverage(sources) };
}

export function reportCaveat(report) {
  const sources = Object.values(report.sources ?? {});
  if (!sources.length) return 'Source coverage was not recorded for this saved report. Refresh it before relying on an empty result.';
  const failed = sources.filter((s) => s.status === 'error');
  const added = sources.filter((s) => s.status === 'not_checked');
  const gaps = [
    failed.length && `${failed.map((s) => s.label).join(', ')} could not be checked.`,
    added.length && `Connected since this report and not checked yet: ${added.map((s) => s.label).join(', ')}.`,
  ].filter(Boolean);
  if (gaps.length) return `Incomplete report: ${gaps.join(' ')}`;
  if (sources.every((s) => s.status === 'not_connected')) return 'No report sources are connected. Connect a tool in Settings.';
  return '';
}
