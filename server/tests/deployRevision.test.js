import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { verifyDeployRevision } from '../../scripts/verify-deploy-revision.mjs';
const sha = 'a'.repeat(40);

test('deployment gate accepts only exact main revisions with successful push CI', async () => {
  const api = async url => url.includes('/compare/') ? { status: 'ahead', merge_base_commit: { sha } }
    : url.includes('/runs?') ? { workflow_runs: [{ head_sha: sha, head_branch: 'main', event: 'push', conclusion: 'success', status: 'completed' }] } : { sha };
  assert.equal(await verifyDeployRevision(sha, 'owner/repo', api), sha);
  await assert.rejects(verifyDeployRevision('main', 'owner/repo', api), /full commit SHA/);
  await assert.rejects(verifyDeployRevision(sha, 'owner/repo', async url => url.includes('/runs?') ? { workflow_runs: [] } : api(url)), /no successful/);
  await assert.rejects(verifyDeployRevision(sha, 'owner/repo', async url => url.includes('/compare/') ? { status: 'diverged', merge_base_commit: { sha: 'b'.repeat(40) } } : api(url)), /must be on main/);
});

for (const fail of [false, true]) test(`synthetic release ${fail ? 'rolls back when health fails' : 'activates exactly the approved revision'}`, t => {
  const directory = fs.mkdtempSync(path.join(tmpdir(), 'devos-deploy-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const repository = path.join(directory, 'repo');
  const releases = path.join(directory, 'releases');
  const previous = path.join(releases, 'previous');
  const fixture = path.join(directory, 'fixture');
  const bin = path.join(directory, 'bin');
  for (const dir of [repository,releases,previous,fixture,bin]) fs.mkdirSync(dir, { recursive: true });
  const old = 'b'.repeat(40);
  fs.writeFileSync(path.join(repository,'.env'), 'NODE_ENV=production\n');
  fs.writeFileSync(path.join(previous,'.revision'), old);
  fs.writeFileSync(path.join(fixture,'package.json'), '{}');
  fs.symlinkSync(previous, path.join(releases,'current'));
  const command = (name, source) => fs.writeFileSync(path.join(bin,name), '#!/usr/bin/env bash\nset -eu\n' + source, { mode: 0o755 });
  command('git', 'case "$3" in fetch) exit 0;; rev-parse) printf "%s\\n" "$TEST_SHA";; archive) tar -c -C "$TEST_FIXTURE" .;; *) exit 2;; esac\n');
  command('npm', 'exit 0\n');
  command('pm2', 'if [[ "$1" == save ]]; then exit 0; fi\nprintf "%s" "$DEVOS_REVISION" > "$TEST_STATE"\nprintf "%s\\n" "$DEVOS_REVISION" >> "$TEST_ACTIVATIONS"\n');
  command('curl', 'revision="$(cat "$TEST_STATE")"\nif [[ "$TEST_FAIL" == 1 && "$revision" == "$TEST_SHA" ]]; then exit 22; fi\nprintf \'{"ok":true,"revision":"%s"}\\n\' "$revision"\n');
  const state = path.join(directory,'active');
  const activations = path.join(directory,'activations');
  const result = spawnSync('bash', ['scripts/deploy-vps.sh', sha], {
    cwd: new URL('../../',import.meta.url), encoding: 'utf8',
    env: { PATH: `${bin}:${process.env.PATH}`, DEVOS_REPOSITORY_DIR: repository, DEVOS_RELEASE_ROOT: releases,
      DEVOS_HEALTH_ATTEMPTS: '1', TEST_SHA: sha, TEST_FIXTURE: fixture, TEST_STATE: state,
      TEST_ACTIVATIONS: activations, TEST_FAIL: fail ? '1' : '0' },
  });
  assert.equal(result.status, fail ? 1 : 0, result.stderr + result.stdout);
  assert.equal(fs.readFileSync(state,'utf8'), fail ? old : sha);
  assert.equal(fs.existsSync(path.join(releases,'.deploy-lock')), false);
  if (fail) assert.equal(fs.readlinkSync(path.join(releases,'current')), previous);
  else assert.equal(fs.readFileSync(path.join(fs.readlinkSync(path.join(releases,'current')),'.revision'),'utf8').trim(), sha);
});
