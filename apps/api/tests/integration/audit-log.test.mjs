import test from 'node:test';
import assert from 'node:assert/strict';

import worker from '../../src/index/worker.mjs';
import { createSession } from '../../src/modules/auth/session.mjs';
import { freshDatabase, cleanupTempDirs } from '../helpers.mjs';

test.after(cleanupTempDirs);

const NOW = '2026-10-23T04:00:00.000Z';

function fakeEnv(db) {
  return {
    ENVIRONMENT: 'test', LOG_LEVEL: 'error',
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
    },
  };
}

async function sessionCookie(db, env, id, role) {
  db.prepare(`
    INSERT INTO users
      (id, username_normalized, username_display, full_name, role, is_active,
       password_version, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 1, 1, ?, ?)
  `).run(id, id, id, `Synthetic ${role}`, role, NOW, NOW);
  const issued = await createSession(env, new Request('https://api.example.test/api/auth/login'), {
    id, username: id, usernameNormalized: id, fullName: `Synthetic ${role}`, role,
    employeeId: '', password_version: 1,
  }, { now: new Date() });
  return issued.cookie.split(';', 1)[0];
}

async function rpc(env, fn, args = [], cookie = '') {
  const headers = { 'content-type': 'application/json', origin: 'https://api.example.test' };
  if (cookie) headers.cookie = cookie;
  return worker.fetch(new Request('https://api.example.test/api/rpc', {
    method: 'POST', headers, body: JSON.stringify({ fn, args }),
  }), env);
}

function seedAudit(db) {
  const insert = db.prepare(`
    INSERT INTO audit_events
      (id, occurred_at, actor_label, actor_role, action, target_type, target_id,
       summary, metadata_json, created_at, legacy_id)
    VALUES (?, ?, ?, ?, ?, 'synthetic_target', ?, ?, ?, ?, ?)
  `);
  insert.run('audit-old', '2026-10-22T03:00:00.000Z', 'Synthetic Manager', 'Manager',
    'SET_SHIFT', 'target-old', 'Shift updated for synthetic record.', '{"safe":"yes"}', NOW, 'LOG-SYN-OLD');
  insert.run('audit-new', '2026-10-23T03:00:00.000Z', 'Synthetic Admin', 'Administrator',
    'CHECK_IN', 'target-new', 'Check-in absensi tercatat.', '{"note":"private audit metadata"}', NOW, 'LOG-SYN-NEW');
}

test('listAuditLog maps safe legacy columns and sorts newest first without metadata', async () => {
  const db = freshDatabase();
  const env = fakeEnv(db);
  seedAudit(db);
  const cookie = await sessionCookie(db, env, 'audit-admin', 'Administrator');

  const response = await rpc(env, 'listAuditLog', [null], cookie);
  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.deepEqual(payload.result, [
    { LogID: 'LOG-SYN-NEW', Timestamp: '2026-10-23T03:00:00.000Z', Actor: 'Synthetic Admin', Role: 'Administrator', Action: 'CHECK_IN', Target: 'Check-in absensi tercatat.' },
    { LogID: 'LOG-SYN-OLD', Timestamp: '2026-10-22T03:00:00.000Z', Actor: 'Synthetic Manager', Role: 'Manager', Action: 'SET_SHIFT', Target: 'Shift updated for synthetic record.' },
  ]);
  assert.equal(JSON.stringify(payload).includes('private audit metadata'), false);
  db.close();
});

test('listAuditLog is Administrator-only and refuses legacy token arguments', async () => {
  const db = freshDatabase();
  const env = fakeEnv(db);
  const managerCookie = await sessionCookie(db, env, 'audit-manager', 'Manager');
  const denied = await rpc(env, 'listAuditLog', [null], managerCookie);
  assert.equal(denied.status, 403);

  const adminCookie = await sessionCookie(db, env, 'audit-admin-token-check', 'Administrator');
  const token = await rpc(env, 'listAuditLog', ['legacy-token'], adminCookie);
  assert.equal(token.status, 400);
  assert.equal((await token.json()).error, 'Permintaan tidak valid.');
  db.close();
});
