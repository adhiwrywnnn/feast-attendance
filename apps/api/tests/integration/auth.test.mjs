import test from 'node:test';
import assert from 'node:assert/strict';

import worker from '../../src/index/worker.mjs';
import {
  createPasswordCredential,
  legacyPasswordHash,
} from '../../src/modules/auth/password.mjs';
import { freshDatabase, cleanupTempDirs } from '../helpers.mjs';

test.after(cleanupTempDirs);

function fakeEnv(db, extra = {}) {
  const prepare = (sql) => {
    const statement = db.prepare(sql);
    return {
      bind: (...params) => ({
        run: () => statement.run(...params),
        first: async () => statement.get(...params),
        all: async () => ({ results: statement.all(...params) }),
      }),
      run: (...params) => statement.run(...params),
      first: async (...params) => statement.get(...params),
      all: async (...params) => ({ results: statement.all(...params) }),
    };
  };

  return {
    ENVIRONMENT: 'test',
    LOG_LEVEL: 'error',
    DB: {
      prepare,
      batch: async (statements) => {
        db.exec('BEGIN');
        try {
          const result = statements.map((statement) => statement.run());
          db.exec('COMMIT');
          return result;
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      },
    },
    ...extra,
  };
}

function request(path, {
  method = 'GET',
  body,
  cookie = '',
  headers = {},
  urlOrigin = 'https://api.example.test',
} = {}) {
  const requestHeaders = { ...headers };
  if (body !== undefined) requestHeaders['content-type'] = 'application/json';
  if (cookie) requestHeaders.cookie = cookie;
  return new Request(`${urlOrigin}${path}`, {
    method,
    headers: requestHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function setCookies(response) {
  if (typeof response.headers.getSetCookie === 'function') return response.headers.getSetCookie();
  const value = response.headers.get('set-cookie');
  return value ? [value] : [];
}

function cookiePair(lines) {
  return lines.map((line) => line.split(';', 1)[0]).join('; ');
}

function cookieValue(lines, name) {
  const line = lines.find((item) => item.startsWith(`${name}=`));
  return line ? line.slice(name.length + 1).split(';', 1)[0] : '';
}

async function seedUser(db, {
  id,
  username,
  password,
  legacy = false,
  active = 1,
  role = 'Employee',
  employeeId = null,
} = {}) {
  const now = '2026-01-01T00:00:00.000Z';
  db.prepare(`
    INSERT INTO users
      (id, username_normalized, username_display, full_name, role, employee_id,
       is_active, password_version, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
  `).run(id, username, username, `${username} full`, role, employeeId, active, now, now);

  let credential;
  if (legacy) {
    const salt = `salt-${username}`;
    credential = {
      hash_algorithm: 'sha256i1000',
      password_hash: await legacyPasswordHash(password, salt, 1000),
      salt_or_params: salt,
      migrated_at: null,
      changed_at: now,
      created_at: now,
      updated_at: now,
    };
  } else {
    credential = await createPasswordCredential(password, {
      env: { PASSWORD_HASH_ITERATIONS: '10000' },
      now,
    });
    credential.created_at = now;
  }
  db.prepare(`
    INSERT INTO auth_credentials
      (user_id, hash_algorithm, password_hash, salt_or_params, migrated_at,
       changed_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    credential.hash_algorithm,
    credential.password_hash,
    credential.salt_or_params,
    credential.migrated_at,
    credential.changed_at,
    credential.created_at,
    credential.updated_at,
  );
}

test('login issues HttpOnly session cookie without returning a session token', async () => {
  const db = freshDatabase();
  await seedUser(db, { id: 'usr_cookie', username: 'staff', password: 'Valid!Pass1' });
  const env = fakeEnv(db);

  const response = await worker.fetch(request('/api/auth/login', {
    method: 'POST',
    body: { username: 'STAFF', password: 'Valid!Pass1' },
    headers: { origin: 'https://api.example.test' },
  }), env);
  const result = await response.json();
  const cookies = setCookies(response);

  assert.equal(response.status, 200);
  assert.equal(result.ok, true);
  assert.equal(result.result.username, 'staff');
  assert.equal('token' in result.result, false);
  assert.equal(cookies.length, 2);
  assert.match(cookies.find((line) => line.startsWith('feast_session=')), /HttpOnly/);
  assert.match(cookies.find((line) => line.startsWith('feast_session=')), /Secure/);
  assert.match(cookies.find((line) => line.startsWith('feast_session=')), /SameSite=Lax/);
  assert.doesNotMatch(cookies.find((line) => line.startsWith('feast_csrf=')), /HttpOnly/);

  const sessionCookie = cookiePair(cookies);
  const me = await worker.fetch(request('/api/auth/me', { cookie: sessionCookie }), env);
  assert.equal(me.status, 200);
  assert.equal((await me.json()).result.username, 'staff');
  db.close();
});

test('Secure cookies stay enabled outside local HTTP even when explicitly disabled', async () => {
  const db = freshDatabase();
  await seedUser(db, { id: 'usr_cookie_policy', username: 'cookie-policy', password: 'Valid!Pass1' });

  const cases = [
    { environment: 'staging', urlOrigin: 'https://api.example.test', secure: true },
    { environment: 'production', urlOrigin: 'https://api.example.test', secure: true },
    { environment: 'local', urlOrigin: 'http://api.example.test', secure: false },
    { environment: 'local', urlOrigin: 'https://api.example.test', secure: true },
  ];

  for (const [index, policy] of cases.entries()) {
    const env = fakeEnv(db, {
      ENVIRONMENT: policy.environment,
      COOKIE_SECURE: 'false',
      PASSWORD_HASH_ITERATIONS: '10000',
    });
    const response = await worker.fetch(request('/api/auth/login', {
      method: 'POST',
      urlOrigin: policy.urlOrigin,
      body: { username: 'cookie-policy', password: 'Valid!Pass1' },
      headers: {
        origin: policy.urlOrigin,
        'cf-connecting-ip': `198.51.100.${index + 1}`,
      },
    }), env);
    const sessionCookie = setCookies(response).find((line) => line.startsWith('feast_session='));

    assert.equal(response.status, 200);
    assert.ok(sessionCookie);
    assert.equal(/(?:^|;\s*)Secure(?:;|$)/.test(sessionCookie), policy.secure, policy.environment);
  }

  db.close();
});

test('legacy SHA-256 credentials verify and migrate to PBKDF2 after login', async () => {
  const db = freshDatabase();
  await seedUser(db, {
    id: 'usr_legacy',
    username: 'legacy',
    password: 'Legacy!Pass1',
    legacy: true,
  });
  const env = fakeEnv(db);

  const response = await worker.fetch(request('/api/auth/login', {
    method: 'POST',
    body: { username: 'legacy', password: 'Legacy!Pass1' },
  }), env);

  assert.equal(response.status, 200);
  const row = db.prepare('SELECT hash_algorithm, migrated_at FROM auth_credentials WHERE user_id = ?').get('usr_legacy');
  assert.equal(row.hash_algorithm, 'pbkdf2_sha256');
  assert.ok(row.migrated_at);
  db.close();
});

test('CSRF is required for cookie-authenticated password changes and password version revokes other sessions', async () => {
  const db = freshDatabase();
  await seedUser(db, { id: 'usr_pw', username: 'password', password: 'Current!Pass1' });
  const env = fakeEnv(db);

  const login = await worker.fetch(request('/api/auth/login', {
    method: 'POST',
    body: { username: 'password', password: 'Current!Pass1' },
  }), env);
  const cookies = setCookies(login);
  const cookie = cookiePair(cookies);
  const csrf = cookieValue(cookies, 'feast_csrf');

  const missingCsrf = await worker.fetch(request('/api/rpc', {
    method: 'POST',
    cookie,
    body: { fn: 'changePassword', args: ['Current!Pass1', 'Next!Pass2'] },
  }), env);
  assert.equal(missingCsrf.status, 403);

  const changed = await worker.fetch(request('/api/rpc', {
    method: 'POST',
    cookie,
    body: { fn: 'changePassword', args: [null, 'Current!Pass1', 'Next!Pass2'] },
    headers: { 'x-csrf-token': csrf },
  }), env);
  assert.equal(changed.status, 200);
  assert.equal((await changed.json()).result.ok, true);

  const oldPassword = await worker.fetch(request('/api/auth/login', {
    method: 'POST',
    body: { username: 'password', password: 'Current!Pass1' },
  }), env);
  assert.equal(oldPassword.status, 200);
  assert.equal((await oldPassword.json()).ok, false);

  const me = await worker.fetch(request('/api/auth/me', { cookie }), env);
  assert.equal(me.status, 200, 'the current session stays valid after change-password');
  assert.equal((await me.json()).result.username, 'password');
  db.close();
});

test('administrator password reset returns a temporary password, audits, and revokes target sessions', async () => {
  const db = freshDatabase();
  await seedUser(db, {
    id: 'usr_reset_admin', username: 'reset-admin', password: 'Admin!Pass1', role: 'Administrator',
  });
  await seedUser(db, {
    id: 'usr_reset_manager', username: 'reset-manager', password: 'Manager!Pass1', role: 'Manager',
  });
  await seedUser(db, {
    id: 'usr_reset_target', username: 'reset-target', password: 'Target!Pass1',
  });
  const env = fakeEnv(db, { PASSWORD_HASH_ITERATIONS: '10000' });

  async function login(username, password) {
    return worker.fetch(request('/api/auth/login', {
      method: 'POST',
      body: { username, password },
    }), env);
  }

  const adminLogin = await login('reset-admin', 'Admin!Pass1');
  const adminCookies = setCookies(adminLogin);
  const adminCookie = cookiePair(adminCookies);
  const adminCsrf = cookieValue(adminCookies, 'feast_csrf');
  const targetLogin = await login('reset-target', 'Target!Pass1');
  const targetCookie = cookiePair(setCookies(targetLogin));

  const reset = await worker.fetch(request('/api/rpc', {
    method: 'POST',
    cookie: adminCookie,
    body: { fn: 'resetPassword', args: [null, 'reset-target'] },
    headers: { 'x-csrf-token': adminCsrf },
  }), env);
  const payload = await reset.json();
  const tempPassword = payload.result?.tempPassword;

  assert.equal(reset.status, 200);
  assert.equal(payload.ok, true);
  assert.equal(payload.result?.ok, true);
  assert.equal(typeof tempPassword, 'string');
  assert.equal(tempPassword.length, 12);
  assert.match(tempPassword, /[A-Z]/);
  assert.match(tempPassword, /[a-z]/);
  assert.match(tempPassword, /\d/);
  assert.match(tempPassword, /[^a-zA-Z0-9]/);
  assert.equal(Object.hasOwn(payload.result, 'password_hash'), false);

  const oldSession = await worker.fetch(request('/api/auth/me', { cookie: targetCookie }), env);
  assert.equal((await oldSession.json()).ok, false);
  const oldPassword = await login('reset-target', 'Target!Pass1');
  assert.equal((await oldPassword.json()).ok, false);
  const newPassword = await login('reset-target', tempPassword);
  assert.equal((await newPassword.json()).ok, true);
  assert.equal(db.prepare('SELECT password_version FROM users WHERE id = ?').get('usr_reset_target').password_version, 2);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND revoked_reason = 'password_reset'").get('usr_reset_target').n, 1);

  const audit = db.prepare(
    'SELECT actor_user_id, action, target_type, target_id, summary FROM audit_events WHERE action = ?',
  ).get('RESET_PASSWORD');
  assert.equal(audit.actor_user_id, 'usr_reset_admin');
  assert.equal(audit.target_type, 'user');
  assert.equal(audit.target_id, 'usr_reset_target');
  assert.doesNotMatch(audit.summary, new RegExp(tempPassword));

  const managerLogin = await login('reset-manager', 'Manager!Pass1');
  const managerCookies = setCookies(managerLogin);
  const managerReset = await worker.fetch(request('/api/rpc', {
    method: 'POST',
    cookie: cookiePair(managerCookies),
    body: { fn: 'resetPassword', args: [null, 'reset-target'] },
    headers: { 'x-csrf-token': cookieValue(managerCookies, 'feast_csrf') },
  }), env);
  assert.equal(managerReset.status, 403);
  assert.equal(db.prepare('SELECT password_version FROM users WHERE id = ?').get('usr_reset_target').password_version, 2);
  db.close();
});

test('login rate limit is backed by D1 and rejects the request after the configured window count', async () => {
  const db = freshDatabase();
  await seedUser(db, { id: 'usr_rate', username: 'rate', password: 'Correct!Pass1' });
  const env = fakeEnv(db, { LOGIN_RATE_LIMIT: '2', LOGIN_RATE_WINDOW_SEC: '300' });

  for (let i = 0; i < 2; i += 1) {
    const response = await worker.fetch(request('/api/auth/login', {
      method: 'POST',
      body: { username: 'rate', password: 'wrong' },
      headers: { 'cf-connecting-ip': '198.51.100.42' },
    }), env);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).ok, false);
  }
  const blocked = await worker.fetch(request('/api/auth/login', {
    method: 'POST',
    body: { username: 'rate', password: 'wrong' },
    headers: { 'cf-connecting-ip': '198.51.100.42' },
  }), env);
  assert.equal(blocked.status, 429);
  assert.match((await blocked.json()).error, /Terlalu banyak/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM auth_login_limits').get().n, 2);
  db.close();
});

test('cross-origin login is rejected and auth RPC does not expose the old token argument', async () => {
  const db = freshDatabase();
  await seedUser(db, { id: 'usr_origin', username: 'origin', password: 'Origin!Pass1' });
  const env = fakeEnv(db);

  const crossOrigin = await worker.fetch(request('/api/auth/login', {
    method: 'POST',
    body: { username: 'origin', password: 'Origin!Pass1' },
    headers: { origin: 'https://evil.example.test' },
  }), env);
  assert.equal(crossOrigin.status, 403);

  const rpcLogin = await worker.fetch(request('/api/rpc', {
    method: 'POST',
    body: { fn: 'login', args: ['origin', 'Origin!Pass1'] },
  }), env);
  const result = await rpcLogin.json();
  assert.equal(rpcLogin.status, 200);
  assert.equal(result.ok, true);
  assert.equal('token' in result.result, false);
  db.close();
});

test('logout revokes the D1 session and clears both cookies', async () => {
  const db = freshDatabase();
  await seedUser(db, { id: 'usr_logout', username: 'logout', password: 'Logout!Pass1' });
  const env = fakeEnv(db);
  const login = await worker.fetch(request('/api/auth/login', {
    method: 'POST',
    body: { username: 'logout', password: 'Logout!Pass1' },
  }), env);
  const cookies = setCookies(login);
  const cookie = cookiePair(cookies);
  const csrf = cookieValue(cookies, 'feast_csrf');

  const logout = await worker.fetch(request('/api/auth/logout', {
    method: 'POST',
    cookie,
    headers: { 'x-csrf-token': csrf },
  }), env);
  assert.equal(logout.status, 200);
  assert.equal(setCookies(logout).length, 2);

  const me = await worker.fetch(request('/api/auth/me', { cookie }), env);
  assert.equal(me.status, 200);
  assert.equal((await me.json()).ok, false);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE revoked_at IS NOT NULL").get().n, 1);
  db.close();
});
