import { test } from 'node:test';
import assert from 'node:assert/strict';
import { noBranchesFound } from '../src/lib/noBranchesFound.js';

test('a list that was never loaded is not reported as empty', () => {
  assert.equal(noBranchesFound({ branches: null, loading: false, error: false }), false);
});

test('a load that is running or failed is not reported as empty', () => {
  assert.equal(noBranchesFound({ branches: [], loading: true, error: false }), false);
  assert.equal(noBranchesFound({ branches: [], loading: false, error: true }), false);
});

test('only a loaded, empty list is', () => {
  assert.equal(noBranchesFound({ branches: [], loading: false, error: false }), true);
  assert.equal(noBranchesFound({ branches: [{ name: 'main' }], loading: false, error: false }), false);
});
