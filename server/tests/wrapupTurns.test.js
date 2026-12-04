import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.JWT_SECRET = 'wrapup-turns-secret-32-characters-long';

const { runWrapup, refreshWrapup, wrapupViewer, inWrapupTurn, composeWrapup } = await import('../lib/wrapup.js');

const wrapup = composeWrapup({ date: '2026-12-04', done: [{ id: 1, source: 'todoist', title: 'x' }] });
const runDeps = (overrides = {}) => ({
  build: async () => wrapup,
  save: async () => {},
  creds: async () => ({}),
  send: async () => {},
  ...overrides,
});
const settle = () => new Promise((resolve) => setImmediate(resolve));
const gate = () => {
  let open;
  const wait = new Promise((resolve) => {
    open = resolve;
  });
  return { open, wait };
};

test('a refresh whose save fails is an error, not a new report the next reload would undo', async () => {
  const deps = runDeps({
    save: async () => {
      throw new Error('db down');
    },
  });
  const refresh = { timezone: async () => 'UTC', run: (id, options) => runWrapup(id, { ...options, deps }) };
  await assert.rejects(refreshWrapup(1, undefined, { deps: refresh }), /db down/);
});

test("a run waits for the user's turn, so it cannot read before a change and save after it", async () => {
  const order = [];
  const moving = gate();
  const move = inWrapupTurn(2, async () => {
    await moving.wait;
    order.push('move saved');
  });
  const run = runWrapup(2, {
    deps: runDeps({
      build: async () => {
        order.push('run built');
        return wrapup;
      },
    }),
  });
  await runWrapup(3, { deps: runDeps() }); // another user is not held up
  assert.deepEqual(order, []);
  moving.open();
  await Promise.all([move, run]);
  assert.deepEqual(order, ['move saved', 'run built']);
});

test('a change waits for a scheduled run to save, but not for its Slack message', async () => {
  const order = [];
  const building = gate();
  const sending = gate();
  const run = runWrapup(4, {
    sendToSlack: true,
    deps: runDeps({
      build: async () => {
        await building.wait;
        return wrapup;
      },
      save: async () => order.push('run saved'),
      send: () => sending.wait,
    }),
  });
  const move = inWrapupTurn(4, async () => order.push('move'));
  await settle();
  assert.deepEqual(order, []);
  building.open();
  await move;
  assert.deepEqual(order, ['run saved', 'move']);
  sending.open();
  await run;
});

test("a build that never answers saves nothing and gives up the user's turn", async () => {
  const saved = [];
  const deps = runDeps({ build: () => new Promise(() => {}), save: async (...args) => saved.push(args) });
  await assert.rejects(runWrapup(5, { buildLimitMs: 5, deps }), /not built within/);
  assert.equal(await inWrapupTurn(5, async () => 'next'), 'next');
  assert.deepEqual(saved, []);
});

test("whether a wrap-up can be refreshed follows the user's saved timezone", async () => {
  const now = () => new Date('2026-12-03T20:00:00Z');
  const viewIn = async (zone) => (await wrapupViewer(6, wrapup, { timezone: async () => zone, now }))(wrapup);
  assert.equal((await viewIn('Asia/Kolkata')).refreshable, true); // already 4 December there
  assert.equal((await viewIn('UTC')).refreshable, false);
  assert.equal('refreshable' in wrapup, false, 'the saved wrap-up is not changed');
});
