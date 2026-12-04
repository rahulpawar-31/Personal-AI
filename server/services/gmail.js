import { logger } from '../lib/secureLogger.js';
// server/services/gmail.js
import { google } from 'googleapis';
import { getAuthClient } from './auth.js';
import llm from './llm.js';
import { buildRawMessage } from '../lib/emailMessage.js';

async function gmail(userId) {
  return google.gmail({ version: 'v1', auth: await getAuthClient(userId) });
}

// ─── Read inbox ───────────────────────────────────────────────────────────────

export async function getInbox(userId, maxResults = 10, { throwOnError = false } = {}) {
  try {
    const g   = await gmail(userId);
    const res = await g.users.messages.list({
      userId: 'me',
      maxResults,
      q: 'is:unread in:inbox',
    });

    const messages = res.data.messages ?? [];
    const emails   = await Promise.all(
      messages.map(m => getEmail(userId, m.id, { throwOnError }))
    );
    return emails.filter(Boolean);
  } catch (err) {
    if (err.code === 401 || err.message?.includes('invalid_grant') || err.message?.includes('Token has been expired')) {
      const authErr = new Error('Google authentication required');
      authErr.code = 'GOOGLE_AUTH_REQUIRED';
      throw authErr;
    }
    logger.error('services/gmail:33', '[gmail] getInbox:', err);
    if (throwOnError) throw err;
    return [];
  }
}

export async function getEmail(userId, messageId, { throwOnError = false } = {}) {
  try {
    const g   = await gmail(userId);
    const res = await g.users.messages.get({ userId: 'me', id: messageId, format: 'full' });
    const headers = res.data.payload?.headers ?? [];
    const get     = name => headers.find(h => h.name.toLowerCase() === name.toLowerCase())?.value ?? '';

    const { text, html } = extractBody(res.data.payload);

    return {
      id:       messageId,
      threadId: res.data.threadId,
      from:     get('From'),
      to:       get('To'),
      subject:  get('Subject'),
      date:     get('Date'),
      snippet:  res.data.snippet ?? '',
      body:     text,
      htmlBody: html,
    };
  } catch (err) {
    logger.error('services/gmail:59', '[gmail] getEmail:', err);
    if (throwOnError) throw err;
    return null;
  }
}

function extractBody(payload) {
  if (!payload) return { text: '', html: null };

  // Simple non-multipart email
  if (payload.body?.data) {
    const raw = decode64(payload.body.data);
    const isHtml = payload.mimeType === 'text/html';
    return { text: isHtml ? stripHtml(raw) : raw, html: isHtml ? raw : null };
  }

  // Multipart — collect both text/plain and text/html
  if (payload.parts?.length) {
    const plainPart = findPart(payload.parts, 'text/plain');
    const htmlPart  = findPart(payload.parts, 'text/html');

    const html = htmlPart?.body?.data ? decode64(htmlPart.body.data) : null;
    let text;
    if (plainPart?.body?.data) text = decode64(plainPart.body.data);
    else if (html)             text = stripHtml(html);
    else                        text = '';

    return { text, html };
  }

  return { text: payload.snippet ?? '', html: null };
}

function findPart(parts, mimeType) {
  for (const part of parts) {
    if (part.mimeType === mimeType) return part;
    if (part.parts) {
      const found = findPart(part.parts, mimeType);
      if (found) return found;
    }
  }
  return null;
}

function decode64(data) {
  return Buffer.from(data, 'base64').toString('utf8');
}

function stripHtml(html) {
  return html
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<\/div>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ─── Triage — batch all emails in ONE LLM call ───────────────────────────────

export async function triageInbox(userId, maxResults = 15, { throwOnError = false, apiKeys = {} } = {}) {
  // Let GOOGLE_AUTH_REQUIRED propagate — callers handle it
  const emails = await getInbox(userId, maxResults, { throwOnError });
  if (!emails.length) return [];

  // Build a compact numbered list — less tokens than JSON
  const list = emails.map((e, i) =>
    `${i}. From:${e.from} Sub:${e.subject} Body:${(e.body ?? e.snippet ?? '').slice(0, 150)}`
  ).join('\n');

  const schema = `Return a JSON array (one object per email, same order):
[{"i":0,"priority":"P1|P2|P3","urgencyScore":1-10,"intent":"one sentence","draftReply":"short reply or null if P3"}]`;

  try {
    const results = await llm.classify(`Triage these emails:\n${list}`, schema, apiKeys);
    const arr = Array.isArray(results) ? results : (results.emails ?? results.result ?? []);
    return emails
      .map((e, i) => ({ ...e, ...(arr.find(r => r.i === i) ?? { priority: 'P2', urgencyScore: 5, intent: '', draftReply: null }) }))
      .sort((a, b) => new Date(b.date) - new Date(a.date));
  } catch (err) {
    logger.error('services/gmail:146', '[gmail] triageInbox batch:', err);
    if (throwOnError) throw err;
    return emails
      .map(e => ({ ...e, priority: 'P2', urgencyScore: 5, intent: '', draftReply: null }))
      .sort((a, b) => new Date(b.date) - new Date(a.date));
  }
}

// ─── Draft + Send ─────────────────────────────────────────────────────────────

export async function createDraft(userId, to, subject, body) {
  // Built before any API call so invalid input is rejected without touching Gmail.
  const raw = buildRawMessage({ to, subject, body });
  try {
    const g   = await gmail(userId);
    const res = await g.users.drafts.create({ userId: 'me', requestBody: { message: { raw } } });
    return { id: res.data.id, to, subject };
  } catch (err) {
    logger.error('services/gmail:163', '[gmail] createDraft:', err);
    throw err;
  }
}

export async function sendEmail(userId, to, subject, body) {
  const raw = buildRawMessage({ to, subject, body });
  try {
    const g   = await gmail(userId);
    await g.users.messages.send({ userId: 'me', requestBody: { raw } });
    return { sent: true, to, subject };
  } catch (err) {
    logger.error('services/gmail:175', '[gmail] sendEmail:', err);
    throw err;
  }
}

export async function archiveEmail(userId, messageId) {
  try {
    const g = await gmail(userId);
    await g.users.messages.modify({
      userId: 'me',
      id: messageId,
      requestBody: { removeLabelIds: ['INBOX', 'UNREAD'] },
    });
    return { archived: true, id: messageId };
  } catch (err) {
    logger.error('services/gmail:190', '[gmail] archiveEmail:', err);
    throw err;
  }
}

// ─── Unread mail from specific senders (alerts) ───────────────────────────────

// Headers only, and only mail from the given addresses, so checking for VIP mail
// every few minutes costs one list call plus a small metadata fetch per match.
// `from:` in Gmail search is a loose match, so callers must still compare the
// sender exactly (see matchesVIP in services/memory.js). Throws on an API error
// so the caller can tell "no VIP mail" from "could not check".
export async function getUnreadFrom(userId, addresses, { newerThanDays = 1, maxResults = 15 } = {}) {
  const senders = [...new Set(addresses)].filter(a => /^[^\s()"{}<>]+$/.test(a)).slice(0, 50);
  if (!senders.length) return [];
  const g   = await gmail(userId);
  const q   = `is:unread in:inbox newer_than:${newerThanDays}d from:(${senders.join(' OR ')})`;
  const res = await g.users.messages.list({ userId: 'me', maxResults, q });
  const ids = (res.data.messages ?? []).map(m => m.id);
  const msgs = await Promise.all(ids.map(async id => {
    const r = await g.users.messages.get({ userId: 'me', id, format: 'metadata', metadataHeaders: ['From', 'Subject'] });
    const headers = r.data.payload?.headers ?? [];
    const get = name => headers.find(h => h.name.toLowerCase() === name.toLowerCase())?.value ?? '';
    return { id, from: get('From'), subject: get('Subject'), receivedAt: new Date(Number(r.data.internalDate)).toISOString() };
  }));
  return msgs;
}

// ─── Emails by date range ─────────────────────────────────────────────────────

export async function getEmailsByDateRange(userId, startDate, endDate, maxResults = 30) {
  try {
    const after      = toGmailDate(startDate);
    const before     = endDate ? toGmailDate(endDate) : null;
    const beforePart = before ? ` before:${before}` : '';
    const q          = `in:inbox after:${after}${beforePart}`;

    const g        = await gmail(userId);
    const res      = await g.users.messages.list({ userId: 'me', maxResults, q });
    const messages = res.data.messages ?? [];
    const emails   = await Promise.all(messages.map(m => getEmail(userId, m.id)));
    return emails.filter(Boolean);
  } catch (err) {
    logger.error('services/gmail:233', '[gmail] getEmailsByDateRange:', err);
    return [];
  }
}

function toGmailDate(dateStr) {
  const d = new Date(dateStr);
  if (isNaN(d)) return dateStr; // already formatted or relative
  const y  = d.getFullYear();
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${y}/${mo}/${dd}`;
}

export default { getInbox, getUnreadFrom, getEmail, getEmailsByDateRange, triageInbox, createDraft, sendEmail, archiveEmail };
