import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
const root = new URL('../../', import.meta.url);
function ignored(file) {
  return spawnSync('git', ['check-ignore','--no-index','-q',file], { cwd: root }).status === 0;
}
test('private runtime data and environment variants are ignored, while safe templates and source stay visible', () => {
  for (const file of ['.env','.env.local','.env.production','server/.env.test','server/memory_7.json','server/memory_999.json','server/tokens/7.json','server/refresh_sessions.json','server/users.json','server/integrations.json']) assert.equal(ignored(file), true, file);
  for (const file of ['.env.example','.env.production.example','server/lib/env.js','server/services/memory.js','server/tests/memoryIsolation.test.js']) assert.equal(ignored(file), false, file);
  assert.equal(spawnSync('git', ['ls-files','--error-unmatch','.env.example'], { cwd: root }).status, 0);
});
