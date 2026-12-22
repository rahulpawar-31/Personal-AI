import { logger } from '../lib/secureLogger.js';
// server/services/notion.js
import { Client } from '@notionhq/client';

function getClient(creds = {}) {
  return new Client({ auth: creds.NOTION_API_KEY });
}

// Fall back to notes DB if tasks DB isn't set — user may use one DB for everything
function tasksDb(creds = {}) {
  return creds.NOTION_TASKS_DB_ID ?? creds.NOTION_NOTES_DB_ID;
}
function notesDb(creds = {}) {
  return creds.NOTION_NOTES_DB_ID ?? creds.NOTION_TASKS_DB_ID;
}

// Notion queries and creates rows in a database's data source, not in the
// database itself. Settings store database IDs, so look the data source up each
// time. A database with several is refused: picking one could read or write the
// wrong table.
async function dataSourceId(notion, databaseId) {
  const database = await notion.databases.retrieve({ database_id: databaseId });
  const sources = database.data_sources ?? [];
  if (sources.length !== 1) {
    throw new Error(`Notion database has ${sources.length} data sources; Dayhand needs a database with exactly one`);
  }
  return sources[0].id;
}

// ─── Tasks ────────────────────────────────────────────────────────────────────

// Reports and the Tasks board opt into errors; other callers retain empty-list fallback.
export async function getTasks(creds = {}, { throwOnError = false } = {}) {
  const notion = getClient(creds);
  const TASKS_DB = tasksDb(creds);

  async function query(sourceId, withFilter) {
    return notion.dataSources.query({
      data_source_id: sourceId,
      ...(withFilter && {
        filter: { property: 'Status', select: { does_not_equal: 'Done' } },
      }),
      sorts: [{ timestamp: 'created_time', direction: 'descending' }],
      page_size: 20,
    });
  }

  try {
    const sourceId = await dataSourceId(notion, TASKS_DB);
    let res;
    try {
      res = await query(sourceId, true);
    } catch (filterErr) {
      if (filterErr.code === 'validation_error') {
        res = await query(sourceId, false);
      } else {
        throw filterErr;
      }
    }
    return res.results.map((page) => ({
      id: page.id,
      title: page.properties.Name?.title?.[0]?.plain_text ?? 'Untitled',
      status: page.properties.Status?.select?.name ?? 'Not started',
      url: page.url,
      source: 'notion',
    }));
  } catch (err) {
    const hint = err.code === 'unauthorized' ? ' (check NOTION_API_KEY)' : '';
    logger.error('services/notion:51', '[notion] getTasks:', err.message + hint);
    if (throwOnError) throw err;
    return [];
  }
}

// Tasks marked Done and edited since `sinceISO`. Notion does not record when a
// task was completed, so "edited since" stands in for it: a finished task that
// was also edited for another reason today still counts. A Status column that is
// not a select (or another query problem) is surfaced when throwOnError is enabled.
export async function getCompletedSince(creds = {}, sinceISO, { throwOnError = false } = {}) {
  try {
    const notion = getClient(creds);
    const res = await notion.dataSources.query({
      data_source_id: await dataSourceId(notion, tasksDb(creds)),
      filter: {
        and: [
          { property: 'Status', select: { equals: 'Done' } },
          { timestamp: 'last_edited_time', last_edited_time: { on_or_after: sinceISO } },
        ],
      },
      sorts: [{ timestamp: 'last_edited_time', direction: 'descending' }],
      page_size: 50,
    });
    return res.results.map((page) => ({
      id: page.id,
      title: page.properties.Name?.title?.[0]?.plain_text ?? 'Untitled',
      status: 'Done',
      url: page.url,
      source: 'notion',
      completedAt: page.last_edited_time ?? null,
    }));
  } catch (err) {
    logger.error('services/notion:83', '[notion] getCompletedSince:', err);
    if (throwOnError) throw err;
    return [];
  }
}

export async function createTask(title, status = 'Not started', creds = {}) {
  const notion = getClient(creds);
  try {
    const page = await notion.pages.create({
      parent: { type: 'data_source_id', data_source_id: await dataSourceId(notion, tasksDb(creds)) },
      properties: {
        Name: { title: [{ text: { content: title } }] },
        Status: { select: { name: status } },
      },
    });
    return { id: page.id, title, status, url: page.url };
  } catch (err) {
    if (err.code === 'unauthorized') throw new Error('Notion API token is invalid or expired — update it in Settings → Notion');
    logger.error('services/notion:101', '[notion] createTask:', err);
    throw err;
  }
}

export async function updateTaskStatus(pageId, status, creds = {}) {
  const notion = getClient(creds);
  try {
    await notion.pages.update({
      page_id: pageId,
      properties: { Status: { select: { name: status } } },
    });
    return { id: pageId, status };
  } catch (err) {
    logger.error('services/notion:115', '[notion] updateTaskStatus:', err);
    throw err;
  }
}

// ─── Notes ────────────────────────────────────────────────────────────────────

export async function getNotes(creds = {}) {
  const notion = getClient(creds);
  try {
    const res = await notion.dataSources.query({
      data_source_id: await dataSourceId(notion, notesDb(creds)),
      sorts: [{ timestamp: 'created_time', direction: 'descending' }],
      page_size: 10,
    });

    return res.results.map((page) => ({
      id: page.id,
      title: page.properties.Name?.title?.[0]?.plain_text ?? 'Untitled',
      url: page.url,
    }));
  } catch (err) {
    const hint = err.code === 'unauthorized' ? ' (check NOTION_API_KEY)' : '';
    logger.error('services/notion:138', '[notion] getNotes:', err.message + hint);
    return [];
  }
}

export async function createNote(title, body = '', creds = {}) {
  const notion = getClient(creds);
  try {
    const page = await notion.pages.create({
      parent: { type: 'data_source_id', data_source_id: await dataSourceId(notion, notesDb(creds)) },
      properties: {
        Name: { title: [{ text: { content: title } }] },
      },
      children: body ? [{ object: 'block', type: 'paragraph', paragraph: { rich_text: [{ text: { content: body } }] } }] : [],
    });
    return { id: page.id, title, url: page.url };
  } catch (err) {
    if (err.code === 'unauthorized') throw new Error('Notion API token is invalid or expired — update it in Settings → Notion');
    logger.error('services/notion:158', '[notion] createNote:', err);
    throw err;
  }
}

export async function updateTask(pageId, patches = {}, creds = {}) {
  const notion = getClient(creds);
  try {
    const properties = {};
    if (patches.title) properties.Name = { title: [{ text: { content: patches.title } }] };
    if (patches.status) properties.Status = { select: { name: patches.status } };
    await notion.pages.update({ page_id: pageId, properties });
    return { id: pageId, ...patches };
  } catch (err) {
    logger.error('services/notion:172', '[notion] updateTask:', err);
    throw err;
  }
}

export async function deleteTask(pageId, creds = {}) {
  const notion = getClient(creds);
  try {
    await notion.pages.update({ page_id: pageId, archived: true });
    return { deleted: true, id: pageId };
  } catch (err) {
    logger.error('services/notion:183', '[notion] deleteTask:', err);
    throw err;
  }
}

// ─── Markdown export ─────────────────────────────────────────────────────────

function richTextToMd(richText = []) {
  return richText
    .map((t) => {
      let s = t.plain_text ?? '';
      if (t.annotations?.bold) s = `**${s}**`;
      if (t.annotations?.italic) s = `*${s}*`;
      if (t.annotations?.code) s = `\`${s}\``;
      if (t.annotations?.strikethrough) s = `~~${s}~~`;
      if (t.href) s = `[${s}](${t.href})`;
      return s;
    })
    .join('');
}

function blockToMd(block, counters = {}) {
  const { type } = block;
  const b = block[type] ?? {};
  const text = richTextToMd(b.rich_text ?? []);

  switch (type) {
    case 'heading_1':
      return `# ${text}`;
    case 'heading_2':
      return `## ${text}`;
    case 'heading_3':
      return `### ${text}`;
    case 'paragraph':
      return text || '';
    case 'bulleted_list_item':
      return `- ${text}`;
    case 'numbered_list_item': {
      counters[type] = (counters[type] ?? 0) + 1;
      return `${counters[type]}. ${text}`;
    }
    case 'to_do':
      return `- [${b.checked ? 'x' : ' '}] ${text}`;
    case 'quote':
      return `> ${text}`;
    case 'code':
      return `\`\`\`${b.language ?? ''}\n${text}\n\`\`\``;
    case 'divider':
      return '---';
    case 'callout':
      return `> **${richTextToMd([])}** ${text}`;
    case 'toggle':
      return `- ${text}`;
    case 'image': {
      const url = b.type === 'external' ? b.external?.url : b.file?.url;
      return url ? `![image](${url})` : '';
    }
    default:
      return text || '';
  }
}

// Genuinely sequential — each page's start_cursor comes from the PREVIOUS
// response, so requests cannot be parallelized (cursor-based pagination).
async function getPageBlocks(pageId, notion) {
  const blocks = [];
  let cursor;
  do {
    const res = await notion.blocks.children.list({
      block_id: pageId,
      start_cursor: cursor,
      page_size: 100,
    });
    blocks.push(...res.results);
    cursor = res.has_more ? res.next_cursor : undefined;
  } while (cursor);
  return blocks;
}

export async function exportNotesAsMarkdown(creds = {}) {
  const n = getClient(creds);
  const notes = await getNotes(creds);

  // Each note's export is independent (own page, own blocks) — run
  // concurrently. Promise.all preserves result order to match `notes`.
  const files = await Promise.all(
    notes.map(async (note) => {
      try {
        const blocks = await getPageBlocks(note.id, n);
        const counters = {};
        const body = blocks
          .map((b) => blockToMd(b, counters))
          .filter(Boolean)
          .join('\n\n');
        const md = `# ${note.title}\n\n> Source: ${note.url}\n\n${body}`;
        const slug =
          note.title
            .replace(/[^a-z0-9]+/gi, '-')
            .toLowerCase()
            .slice(0, 60) || note.id;
        return { name: `${slug}.md`, content: md };
      } catch (err) {
        logger.error('services/notion:263', `[notion] export failed for "${note.title}":`, err);
        return { name: `${note.id}.md`, content: `# ${note.title}\n\n*Export failed: ${err.message}*` };
      }
    })
  );
  return files;
}

export default { getTasks, createTask, updateTaskStatus, updateTask, deleteTask, getNotes, createNote, exportNotesAsMarkdown };
