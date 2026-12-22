export const REPORT_FRESH_FOR_MS = 30 * 60 * 1000;

export function reportSourceState(report, now = Date.now()) {
  const rows = Object.entries(report?.sources ?? {}).map(([id, source]) => ({ id, ...source }));
  if (!rows.length)
    return {
      kind: 'unknown',
      complete: false,
      rows,
      message: 'Source coverage was not recorded for this saved report. Refresh it before relying on an empty result.',
    };
  const active = rows.filter((s) => s.status !== 'not_connected');
  if (!active.length) return { kind: 'setup', complete: false, rows, message: 'No report sources are connected. Connect a tool in Settings.' };
  const failed = active.filter((s) => !['ok', 'empty'].includes(s.status));
  if (failed.length) {
    // 'not_checked' marks a source connected after the report was built.
    const added = failed.filter((s) => s.status === 'not_checked').map((s) => s.label);
    const broken = failed.filter((s) => s.status !== 'not_checked').map((s) => s.label);
    // Same wording as the server's reportCaveat, so a copied standup is not prefixed twice.
    const message = `Incomplete report: ${[
      broken.length && `${broken.join(', ')} could not be checked.`,
      added.length && `Connected since this report and not checked yet: ${added.join(', ')}.`,
    ]
      .filter(Boolean)
      .join(' ')}`;
    return { kind: failed.length === active.length ? 'unavailable' : 'partial', complete: false, rows, message };
  }
  const stale = active.some((s) => !Number.isFinite(Date.parse(s.fetchedAt)) || now - Date.parse(s.fetchedAt) >= REPORT_FRESH_FOR_MS);
  if (stale) return { kind: 'stale', complete: false, rows, message: 'This report contains older results. Refresh it to check what changed.' };
  return { kind: 'complete', complete: true, rows, message: 'Connected sources were checked. Results cover the queries listed below.' };
}

// Whether a reloaded digest makes an earlier "scan failed" message out of date.
// Only a different digest from the one on screen can, and not one from a load
// that was still waiting when a scan failed.
export function clearsScanFailure({ shownAt, loadedAt, failedDuringLoad }) {
  return shownAt !== null && loadedAt !== shownAt && !failedDuringLoad;
}

export function sourceStatusLabel(source, now = Date.now()) {
  if (source.status === 'not_connected') return 'Not connected';
  if (source.status === 'error') return 'Unavailable';
  if (!['ok', 'empty'].includes(source.status)) return 'Not checked';
  if (!Number.isFinite(Date.parse(source.fetchedAt)) || now - Date.parse(source.fetchedAt) >= REPORT_FRESH_FOR_MS) return 'Older result';
  return source.status === 'empty' ? 'No matching items' : 'Checked';
}
