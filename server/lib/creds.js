import * as integrations from '../services/integrations.js';

export async function getUserCreds(userId, { throwOnError = false } = {}) {
  try { return await integrations.getUserCredentials(userId); }
  catch (error) { if (throwOnError) throw error; return {}; }
}

export function notionReady(creds = {}) {
  const key = creds.NOTION_API_KEY;
  const db  = creds.NOTION_TASKS_DB_ID ?? creds.NOTION_NOTES_DB_ID;
  return Boolean(key && db && db !== 'your_tasks_database_id_here');
}
