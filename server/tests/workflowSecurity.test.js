import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
const root = new URL('../../', import.meta.url);
test('every external workflow action uses a full commit and no write-all permissions', () => {
  const directory = new URL('.github/workflows/', root);
  for (const file of readdirSync(directory).filter(f => /\.ya?ml$/.test(f))) {
    const src = readFileSync(new URL(file, directory), 'utf8');
    for (const [, reference] of src.matchAll(/\buses:\s*([^\s#]+)/g)) {
      if (reference.startsWith('./')) continue;
      assert.match(reference, /^[\w.-]+\/[\w./-]+@[a-f0-9]{40}$/, `${file}: ${reference}`);
    }
    assert.doesNotMatch(src, /permissions:\s*write-all/);
  }
});
test('dependency updates cover all lockfile directories and CI pins credentials-free checkout', () => {
  const updates = readFileSync(new URL('.github/dependabot.yml', root), 'utf8');
  for (const dir of ['/', '/server', '/client']) assert.ok(updates.includes(`directory: ${dir}\n`));
  assert.match(updates, /package-ecosystem: github-actions/);
  const ci = readFileSync(new URL('.github/workflows/ci.yml', root), 'utf8');
  assert.match(ci, /persist-credentials: false/);
  assert.match(ci, /permissions:\s*contents: read/);
});
