import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@notionhq/client';
import notion from '../services/notion.js';

const creds = { NOTION_API_KEY: 'synthetic', NOTION_TASKS_DB_ID: 'tasks-db', NOTION_NOTES_DB_ID: 'notes-db' };

// Records what would be sent to Notion; each database has the given data sources.
async function withNotion(sources, run) {
  const sent = [];
  const { request } = Client.prototype;
  const originalError = console.error;
  Client.prototype.request = async ({ path, method, body }) => {
    sent.push({ path, method, body });
    if (method === 'get' && path.startsWith('databases/')) {
      return { data_sources: sources(path.slice('databases/'.length)) };
    }
    return path === 'pages' ? { id: 'page', url: 'u' } : { results: [] };
  };
  console.error = () => {};
  try {
    await run(sent);
  } finally {
    Client.prototype.request = request;
    console.error = originalError;
  }
}

const one = (databaseId) => [{ id: `${databaseId}-source`, name: 'x' }];
const after = (sent) => sent.filter((r) => !r.path.startsWith('databases/'));

test("tasks and notes are read from their database's data source", () =>
  withNotion(one, async (sent) => {
    await notion.getTasks(creds, { throwOnError: true });
    await notion.getNotes(creds);
    assert.deepEqual(
      after(sent).map((r) => r.path),
      ['data_sources/tasks-db-source/query', 'data_sources/notes-db-source/query']
    );
  }));

test('new tasks and notes are created in the data source', () =>
  withNotion(one, async (sent) => {
    await notion.createTask('t', 'Not started', creds);
    await notion.createNote('n', '', creds);
    assert.deepEqual(
      after(sent).map((r) => r.body.parent),
      [
        { type: 'data_source_id', data_source_id: 'tasks-db-source' },
        { type: 'data_source_id', data_source_id: 'notes-db-source' },
      ]
    );
  }));

test('a database without exactly one data source is refused, not guessed', async () => {
  for (const sources of [[], [{ id: 'a' }, { id: 'b' }]]) {
    await withNotion(
      () => sources,
      async (sent) => {
        await assert.rejects(notion.getTasks(creds, { throwOnError: true }), /exactly one/);
        await assert.rejects(notion.createTask('t', 'Not started', creds), /exactly one/);
        assert.deepEqual(after(sent), []);
      }
    );
  }
});
