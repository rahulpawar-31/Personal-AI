import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reportSourceState, sourceStatusLabel, clearsScanFailure, REPORT_FRESH_FOR_MS } from '../src/reportSources.js';
import { needsYouState } from '../src/dashboardState.js';

const NOW = Date.parse('2026-12-03T09:00:00Z');
const good = { label: 'Todoist', status: 'empty', fetchedAt: new Date(NOW).toISOString(), coverage: 'Today and overdue' };

test('empty checked results can be distinguished from unavailable and disconnected tools', () => {
  assert.equal(sourceStatusLabel(good, NOW), 'No matching items');
  assert.equal(sourceStatusLabel({ status: 'error' }, NOW), 'Unavailable');
  assert.equal(sourceStatusLabel({ status: 'not_connected' }, NOW), 'Not connected');
  assert.equal(reportSourceState({ sources: { todoist: good } }, NOW).complete, true);
  const missing = reportSourceState({ sources: { todoist: good, gmail: { label: 'Gmail', status: 'error' } } }, NOW);
  assert.equal(missing.kind, 'partial');
  assert.equal(missing.complete, false);
  assert.match(missing.message, /Gmail/);
});

test('the freshness window follows source fetch time, not a newer generatedAt', () => {
  const old = { ...good, fetchedAt: new Date(NOW - REPORT_FRESH_FOR_MS).toISOString() };
  const report = { generatedAt: new Date(NOW).toISOString(), sources: { todoist: old } };
  assert.equal(reportSourceState(report, NOW).kind, 'stale');
  assert.equal(sourceStatusLabel(old, NOW), 'Older result');
  assert.equal(reportSourceState({ sources: { todoist: { ...good, fetchedAt: null } } }, NOW).complete, false);
});

test('legacy, all-failed and unconnected reports do not claim an empty day is clear', () => {
  const reports = [{}, { sources: { gmail: { label: 'Gmail', status: 'error' } } }, { sources: { gmail: { label: 'Gmail', status: 'not_connected' } } }];
  for (const report of reports) {
    const source = reportSourceState(report, NOW);
    assert.equal(source.complete, false);
    const state = needsYouState({ workConnected: 2, digestStatus: 'ready', coverageStatus: source.kind });
    assert.notEqual(state.kind, 'clear');
    assert.doesNotMatch(state.summary + state.detail, /nothing needs you|a clear day/i);
  }
});

test('partial dashboard fetches keep existing items visible without claiming a complete empty result', () => {
  const partial = needsYouState({ workConnected: 2, digestStatus: 'ready', coverageStatus: 'partial' });
  assert.equal(partial.kind, 'partial');
  assert.equal(partial.action.id, 'run');
  assert.equal(needsYouState({ digestStatus: 'ready', coverageStatus: 'partial', queueLength: 2 }).kind, 'items');
  assert.match(needsYouState({ digestStatus: 'ready', coverageStatus: 'complete' }).summary, /sources checked/);
});

test('a source connected after the report is not checked, and the report is not clear', () => {
  const added = { label: 'GitHub stale PRs', status: 'not_checked', fetchedAt: null };
  assert.equal(sourceStatusLabel(added, NOW), 'Not checked');
  const state = reportSourceState({ sources: { todoist: good, github: added } }, NOW);
  assert.equal(state.kind, 'partial');
  assert.equal(state.complete, false);
  assert.equal(state.message, 'Incomplete report: Connected since this report and not checked yet: GitHub stale PRs.');
  const both = reportSourceState({ sources: { gmail: { label: 'Gmail', status: 'error' }, github: added } }, NOW);
  assert.equal(both.kind, 'unavailable');
  assert.match(both.message, /Gmail could not be checked.*not checked yet: GitHub stale PRs/);
});

test('only a newer digest, loaded with no failure in between, clears a failed scan', () => {
  const load = { shownAt: 'monday', loadedAt: 'tuesday', failedDuringLoad: false };
  assert.equal(clearsScanFailure(load), true);
  assert.equal(clearsScanFailure({ ...load, loadedAt: 'monday' }), false);
  assert.equal(clearsScanFailure({ ...load, failedDuringLoad: true }), false);
  // Nothing was on screen to compare with, so nothing shows the failure is over.
  assert.equal(clearsScanFailure({ ...load, shownAt: null }), false);
});
