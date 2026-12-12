import test from 'node:test';
import assert from 'node:assert/strict';

import worker from '../../src/index/worker.mjs';
import { createSession } from '../../src/modules/auth/session.mjs';
import { cleanupTempDirs, freshDatabase } from '../helpers.mjs';

test.after(cleanupTempDirs);

const NOW = '2026-10-23T04:00:00.000Z';

function fakeEnv(db) {
  return {
    ENVIRONMENT: 'test',
    LOG_LEVEL: 'error',
    DB: {
      prepare(sql) {
        const statement = db.prepare(sql);
        return {
          bind(...params) {
            return {
              async first() { return statement.get(...params) || null; },
              async all() { return { results: statement.all(...params) }; },
              async run() {
                const result = statement.run(...params);
                return { success: true, meta: { changes: Number(result.changes) } };
              },
            };
          },
        };
      },
      async batch(statements) {
        const results = [];
        db.exec('BEGIN');
        try {
          for (const statement of statements) {
            const result = statement._statement
              ? statement._statement.run()
              : null;
            results.push(result);
          }
          db.exec('COMMIT');
          return results;
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      },
    },
  };
}

function seedDirectory(db) {
  db.prepare(`
    INSERT INTO departments
      (id, legacy_id, name, normalized_name, is_active, created_at, updated_at)
    VALUES ('dep-dapur', 'DEP0', 'Dapur', 'dapur', 1, ?, ?)
  `).run(NOW, NOW);
  db.prepare(`
    INSERT INTO employees
      (id, legacy_id, employee_number, full_name, nickname, department_id,
       department_legacy_name, position_legacy_name, is_active,
       legacy_row_ref, created_at, updated_at)
    VALUES ('emp-satu', 'EMP-A', 'FU-1001', 'Karyawan Satu', 'Satu',
            'dep-dapur', 'Dapur', 'Chef', 1, 'row:2', ?, ?)
  `).run(NOW, NOW);
  db.prepare(`
    INSERT INTO users
      (id, username_normalized, username_display, full_name, role,
       department_id, employee_id, is_active, password_version,
       legacy_id, created_at, updated_at)
    VALUES ('user-satu', 'satu', 'satu', 'Karyawan Satu', 'Employee',
            'dep-dapur', 'emp-satu', 1, 1, 'legacy-user-satu', ?, ?)
  `).run(NOW, NOW);
}

function seedAnnouncements(db) {
  const rows = [
    ['ann-all', 'ANN-ALL', 'Semua staff', '<script>alert(1)</script><p>Informasi <strong>umum</strong></p><a href="javascript:alert(2)">tautan</a>', '"ALL"', null, 'Published', '2026-10-22T00:00:00.000Z', '2026-10-22T00:05:00.000Z', 'row:2'],
    ['ann-dapur', 'ANN-DAPUR', 'Dapur', '<p>Dapur only</p>', '["Dapur"]', new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10), 'Published', '2026-10-21T00:00:00.000Z', '2026-10-21T00:05:00.000Z', 'row:3'],
    ['ann-layanan', 'ANN-LAYANAN', 'Layanan', '<p>Layanan only</p>', '["Layanan"]', null, 'Published', '2026-10-23T00:00:00.000Z', '2026-10-23T00:05:00.000Z', 'row:4'],
    ['ann-expired', 'ANN-EXPIRED', 'Expired', '<p>Expired</p>', '"ALL"', '2026-10-22', 'Published', '2026-10-20T00:00:00.000Z', '2026-10-20T00:05:00.000Z', 'row:5'],
    ['ann-draft', 'ANN-DRAFT', 'Draft', '<p>Draft</p>', '"ALL"', null, 'Draft', '2026-10-23T00:00:00.000Z', null, 'row:6'],
  ];
  const statement = db.prepare(`
    INSERT INTO announcements
      (id, legacy_id, title, body_html, author_name, audience_json, expires_on,
       status, created_at, published_at, legacy_row_ref, updated_at)
    VALUES (?, ?, ?, ?, 'Administrator Synthetic', ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const row of rows) statement.run(...row.slice(0, 4), row[4], row[5], row[6], row[7], row[8], row[9], NOW);
  db.prepare(`
    INSERT INTO announcement_reads
      (id, announcement_id, employee_id, read_at, created_at)
    VALUES ('read-existing', 'ann-all', 'emp-satu', '2026-10-22T01:00:00.000Z', ?)
  `).run(NOW);
}

async function cookieFor(env, user = {
  id: 'user-satu', username: 'satu', usernameNormalized: 'satu',
  fullName: 'Karyawan Satu', role: 'Employee', employeeId: 'EMP-A',
  password_version: 1,
}) {
  const issued = await createSession(
    env,
    new Request('https://api.example.test/api/auth/login', { headers: { origin: 'https://api.example.test' } }),
    user,
    { now: new Date() },
  );
  return [issued.cookie.split(';', 1)[0], issued.csrfCookie.split(';', 1)[0]].join('; ');
}

async function rpc(env, fn, args, cookie = '', csrf = '') {
  const headers = {
    'content-type': 'application/json',
    origin: 'https://api.example.test',
  };
  if (cookie) headers.cookie = cookie;
  if (csrf) headers['x-csrf-token'] = csrf;
  return worker.fetch(new Request('https://api.example.test/api/rpc', {
    method: 'POST',
    headers,
    body: JSON.stringify({ fn, args }),
  }), env);
}

test('listAnnouncements filters publication, expiry, audience, preserves order, and sanitizes rich text', async () => {
  const db = freshDatabase();
  seedDirectory(db);
  seedAnnouncements(db);
  const env = fakeEnv(db);
  const cookie = await cookieFor(env);
  const csrf = cookie.split('; ').find((part) => part.startsWith('feast_csrf='))?.slice('feast_csrf='.length) || '';

  const response = await rpc(env, 'listAnnouncements', [null], cookie);
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.equal(payload.ok, true);
  assert.deepEqual(payload.result.map((row) => row.AnnouncementID), ['ANN-ALL', 'ANN-DAPUR']);
  assert.equal(payload.result[0].Read, true);
  assert.equal(payload.result[1].Read, false);
  assert.equal(payload.result[0].BodyHtml.includes('<script'), false);
  assert.equal(payload.result[0].BodyHtml.includes('javascript:'), false);
  assert.equal(payload.result[0].BodyHtml.includes('<strong>umum</strong>'), true);
  assert.equal(JSON.stringify(payload).includes('ann-layanan'), false);
  assert.equal(JSON.stringify(payload).includes('ANN-EXPIRED'), false);
  db.close();
});

test('announcement unread count and mark-read remain idempotent and require CSRF for mutation', async () => {
  const db = freshDatabase();
  seedDirectory(db);
  seedAnnouncements(db);
  const env = fakeEnv(db);
  const cookieParts = await cookieFor(env);
  const cookie = cookieParts;
  const csrf = cookie.split('; ').find((part) => part.startsWith('feast_csrf='))?.slice('feast_csrf='.length) || '';

  const before = await rpc(env, 'getUnreadAnnouncementCount', [], cookie);
  assert.deepEqual(await before.json(), { ok: true, result: { count: 1 } });

  const missingCsrf = await rpc(env, 'markAnnouncementRead', [null, 'ANN-DAPUR'], cookie);
  assert.equal(missingCsrf.status, 403);

  const marked = await rpc(env, 'markAnnouncementRead', [null, 'ANN-DAPUR'], cookie, csrf);
  assert.equal(marked.status, 200);
  assert.deepEqual((await marked.json()).result, { ok: true });
  const repeated = await rpc(env, 'markAnnouncementRead', [null, 'ANN-DAPUR'], cookie, csrf);
  assert.equal(repeated.status, 200);
  assert.deepEqual((await repeated.json()).result, { ok: true });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM announcement_reads WHERE announcement_id = \'ann-dapur\'').get().n, 1);

  const after = await rpc(env, 'getUnreadAnnouncementCount', [], cookie);
  assert.deepEqual(await after.json(), { ok: true, result: { count: 0 } });
  db.close();
});

test('announcement reads reject invalid argument shapes and unauthenticated access', async () => {
  const db = freshDatabase();
  seedDirectory(db);
  seedAnnouncements(db);
  const env = fakeEnv(db);
  const cookie = await cookieFor(env);
  const csrf = cookie.split('; ').find((part) => part.startsWith('feast_csrf='))?.slice('feast_csrf='.length) || '';

  const badArgs = await rpc(env, 'listAnnouncements', ['legacy-token'], cookie);
  assert.equal(badArgs.status, 400);
  const unauthenticated = await rpc(env, 'getUnreadAnnouncementCount', []);
  assert.equal(unauthenticated.status, 401);
  const badMark = await rpc(env, 'markAnnouncementRead', [null], cookie, csrf);
  assert.equal(badMark.status, 400);
  db.close();
});

test('listAdminAnnouncements is Administrator-only, includes non-published rows, and redacts unsafe HTML', async () => {
  const db = freshDatabase();
  seedDirectory(db);
  seedAnnouncements(db);
  const env = fakeEnv(db);
  db.prepare(`
    INSERT INTO users
      (id, username_normalized, username_display, full_name, role, is_active,
       password_version, legacy_id, created_at, updated_at)
    VALUES ('admin-announcements', 'admin_announcements', 'admin_announcements',
            'Administrator Synthetic', 'Administrator', 1, 1, 'legacy-admin-ann', ?, ?)
  `).run(NOW, NOW);
  const admin = await cookieFor(env, {
    id: 'admin-announcements', username: 'admin_announcements',
    usernameNormalized: 'admin_announcements', fullName: 'Administrator Synthetic',
    role: 'Administrator', employeeId: '', password_version: 1,
  });

  const response = await rpc(env, 'listAdminAnnouncements', [null], admin);
  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.deepEqual(payload.result.map((row) => row.AnnouncementID), [
    'ANN-LAYANAN', 'ANN-DRAFT', 'ANN-ALL', 'ANN-DAPUR', 'ANN-EXPIRED',
  ]);
  assert.equal('Read' in payload.result[0], false);
  assert.equal(payload.result[2].BodyHtml.includes('<script'), false);

  db.prepare(`
    INSERT INTO users
      (id, username_normalized, username_display, full_name, role, is_active,
       password_version, legacy_id, created_at, updated_at)
    VALUES ('manager-announcements', 'manager_announcements', 'manager_announcements',
            'Manager Synthetic', 'Manager', 1, 1, 'legacy-manager-ann', ?, ?)
  `).run(NOW, NOW);
  const manager = await cookieFor(env, {
    id: 'manager-announcements', username: 'manager_announcements',
    usernameNormalized: 'manager_announcements', fullName: 'Manager Synthetic',
    role: 'Manager', employeeId: '', password_version: 1,
  });
  const denied = await rpc(env, 'listAdminAnnouncements', [null], manager);
  assert.equal(denied.status, 403);
  db.close();
});
