/** D1 projections and idempotent read receipts for legacy announcements. */

import { all, first, hasDatabase } from '../../platform/db.mjs';
import { businessDate } from '../../platform/clock.mjs';
import { randomId } from '../../platform/http.mjs';

const LIST_ANNOUNCEMENTS_SQL = `
  SELECT a.id, a.legacy_id, a.title, a.body_html, a.author_name,
         au.username_display AS author_username,
         a.audience_json, a.expires_on, a.status, a.created_at, a.published_at,
         CASE WHEN ar.id IS NULL THEN 0 ELSE 1 END AS is_read
    FROM announcements a
    LEFT JOIN users au ON au.id = a.author_user_id
    LEFT JOIN announcement_reads ar
      ON ar.announcement_id = a.id AND ar.employee_id = ?
   WHERE a.status = 'Published'
     AND (a.expires_on IS NULL OR a.expires_on = '' OR a.expires_on >= ?)
   ORDER BY COALESCE(a.published_at, a.created_at) DESC,
            CASE WHEN a.legacy_row_ref GLOB 'row:[0-9]*' THEN 0 ELSE 1 END,
            CASE WHEN a.legacy_row_ref GLOB 'row:[0-9]*'
                 THEN CAST(substr(a.legacy_row_ref, 5) AS INTEGER) END,
            a.id`;

function sanitizedAnchor(attrs) {
  const match = /href\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'`>]+))/i.exec(attrs || '');
  const href = String(match?.[2] || match?.[3] || match?.[4] || '').trim();
  if (!/^https?:\/\//i.test(href)) return '<a>';
  return `<a href="${href.replace(/"/g, '&quot;')}" target="_blank" rel="noopener">`;
}

/** Keep the legacy rich-text allowlist safe before React renders it. */
export function sanitizeAnnouncementHtml(value) {
  let html = String(value || '');
  if (!html) return '';
  html = html
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<iframe[^>]*>[\s\S]*?<\/iframe>/gi, '')
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/javascript\s*:/gi, '');

  const allowed = new Set(['p', 'b', 'strong', 'i', 'em', 'u', 'a', 'ul', 'ol', 'li', 'br']);
  html = html.replace(/<\/?([a-z0-9]+)(\s[^>]*)?>/gi, (match, rawTag, attrs) => {
    const tag = String(rawTag).toLowerCase();
    if (!allowed.has(tag)) return '';
    if (tag === 'a' && !match.startsWith('</')) return sanitizedAnchor(attrs);
    if (tag === 'br') return '<br>';
    return match.startsWith('</') ? `</${tag}>` : `<${tag}>`;
  });
  return html.replace(/\s+/g, ' ').trim();
}

function audienceMatches(value, department) {
  const raw = String(value || '').trim();
  if (!raw || raw === 'ALL' || raw === '"ALL"') return true;
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.some((item) => String(item || '').trim() === String(department || '').trim());
    if (typeof parsed === 'string') return parsed === String(department || '').trim();
  } catch {
    return raw === String(department || '').trim();
  }
  return false;
}

function legacyAnnouncement(row) {
  return {
    AnnouncementID: String(row.legacy_id || row.id || ''),
    Title: String(row.title || ''),
    BodyHtml: sanitizeAnnouncementHtml(row.body_html),
    Author: String(row.author_username || row.author_name || ''),
    AuthorName: String(row.author_name || row.author_username || ''),
    Audience: String(row.audience_json || '"ALL"') === '"ALL"' ? 'ALL' : String(row.audience_json || ''),
    ExpiresAt: String(row.expires_on || ''),
    Status: String(row.status || ''),
    CreatedAt: String(row.created_at || ''),
    PublishedAt: String(row.published_at || ''),
    Read: Number(row.is_read) === 1,
  };
}

function adminAnnouncement(row) {
  const { Read: _read, ...result } = legacyAnnouncement(row);
  return result;
}

/** List only currently visible announcements for the signed-in employee. */
export async function listAnnouncementRows(env, session, { now = new Date() } = {}) {
  if (!hasDatabase(env)) throw new Error('d1_binding_absent');
  const employee = await first(env, 'SELECT employee_id FROM users WHERE id = ?', [session.userId]);
  const employeeId = employee?.employee_id || null;
  const rows = await all(env, LIST_ANNOUNCEMENTS_SQL, [employeeId, businessDate(now)]);
  return rows.filter((row) => audienceMatches(row.audience_json, session.department)).map(legacyAnnouncement);
}

/** Administrator view includes drafts and archived rows but no read receipts. */
export async function listAdminAnnouncementRows(env) {
  if (!hasDatabase(env)) throw new Error('d1_binding_absent');
  const rows = await all(env, `
    SELECT a.id, a.legacy_id, a.title, a.body_html, a.author_name,
           au.username_display AS author_username,
           a.audience_json, a.expires_on, a.status, a.created_at, a.published_at,
           0 AS is_read
      FROM announcements a
      LEFT JOIN users au ON au.id = a.author_user_id
     ORDER BY a.created_at DESC,
              CASE WHEN a.legacy_row_ref GLOB 'row:[0-9]*' THEN 0 ELSE 1 END,
              CASE WHEN a.legacy_row_ref GLOB 'row:[0-9]*'
                   THEN CAST(substr(a.legacy_row_ref, 5) AS INTEGER) END,
              a.id`);
  return rows.map(adminAnnouncement);
}

export async function unreadAnnouncementCount(env, session, options = {}) {
  const rows = await listAnnouncementRows(env, session, options);
  return rows.reduce((count, row) => count + (row.Read ? 0 : 1), 0);
}

/** Insert one read receipt; the unique pair makes retries harmless. */
export async function markAnnouncementRead(env, session, legacyAnnouncementId, { now = new Date() } = {}) {
  if (!hasDatabase(env)) throw new Error('d1_binding_absent');
  const value = String(legacyAnnouncementId || '').trim();
  if (!value || value.length > 120) throw new Error('invalid_announcement_id');
  const nowIso = (now instanceof Date ? now : new Date(now)).toISOString();
  await env.DB.prepare(`
    INSERT OR IGNORE INTO announcement_reads
      (id, announcement_id, employee_id, read_at, created_at)
    SELECT ?, a.id, u.employee_id, ?, ?
      FROM announcements a
      JOIN users u ON u.id = ?
     WHERE (a.id = ? OR a.legacy_id = ?)
       AND u.employee_id IS NOT NULL
  `).bind(
    randomId(16),
    nowIso,
    nowIso,
    session.userId,
    value,
    value,
  ).run();
}
