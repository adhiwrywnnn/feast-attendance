import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createPasswordCredential,
  generateTemporaryPassword,
  legacyPasswordHash,
  validatePasswordPolicy,
  verifyPassword,
} from '../../src/modules/auth/password.mjs';

test('legacy bare and explicitly iterated one-round hashes verify', async () => {
  const bare = await legacyPasswordHash('Legacy!1', 'salt', 1);
  assert.equal((await verifyPassword('Legacy!1', {
    hash_algorithm: 'legacy_sha256',
    password_hash: bare,
    salt_or_params: 'salt',
  })).ok, true);
  assert.equal((await verifyPassword('Legacy!1', {
    hash_algorithm: 'sha256i1000',
    password_hash: `sha256i$1$${bare}`,
    salt_or_params: 'salt',
  })).ok, true);
  assert.equal((await verifyPassword('wrong', {
    hash_algorithm: 'legacy_sha256',
    password_hash: bare,
    salt_or_params: 'salt',
  })).ok, false);
});

test('modern PBKDF2 credentials verify and expose no plaintext fields', async () => {
  const credential = await createPasswordCredential('Modern!Pass1', {
    env: { PASSWORD_HASH_ITERATIONS: '10000' },
    now: '2026-10-07T00:00:00.000Z',
  });
  const verified = await verifyPassword('Modern!Pass1', credential, {
    PASSWORD_HASH_ITERATIONS: '10000',
  });
  assert.equal(verified.ok, true);
  assert.equal(verified.needsRehash, false);
  assert.equal((await verifyPassword('wrong', credential)).ok, false);
  assert.equal('password' in credential, false);
});

test('password policy matches legacy requirements', () => {
  assert.equal(validatePasswordPolicy('Short1!'), 'Password minimal 8 karakter.');
  assert.match(validatePasswordPolicy('alllowercase1!'), /huruf besar/);
  assert.equal(validatePasswordPolicy('Valid!Pass1'), '');
});

test('temporary reset passwords match the legacy strength and length contract', () => {
  const password = generateTemporaryPassword();
  assert.equal(password.length, 12);
  assert.match(password, /[A-Z]/);
  assert.match(password, /[a-z]/);
  assert.match(password, /\d/);
  assert.match(password, /[^a-zA-Z0-9]/);
});
