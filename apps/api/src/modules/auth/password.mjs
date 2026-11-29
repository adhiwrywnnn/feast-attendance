/**
 * Password verification and rehashing for the Worker auth boundary.
 *
 * Legacy GAS hashes are intentionally implemented byte-for-byte: the first
 * digest is SHA-256(password + '::' + salt), and every later digest is
 * SHA-256(previousHex + '::' + salt). New credentials use PBKDF2-SHA-256,
 * which is available through the Workers Web Crypto runtime.
 */

export const PBKDF2_ALGORITHM = 'pbkdf2_sha256';
export const DEFAULT_PBKDF2_ITERATIONS = 50_000;
export const DEFAULT_PBKDF2_SALT_BYTES = 16;

const encoder = new TextEncoder();
const TEMP_PASSWORD_GROUPS = ['ABCDEFGHJKMNPQRSTUVWXYZ', 'abcdefghjkmnpqrstuvwxyz', '23456789', '!@#$%^&*_-'];
const TEMP_PASSWORD_LENGTH = 12;

function bytesToHex(bytes) {
  return [...new Uint8Array(bytes)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

function bytesToBase64Url(bytes) {
  let binary = '';
  for (const byte of new Uint8Array(bytes)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function secureRandomIndex(length) {
  const range = 0x1_0000_0000;
  const limit = Math.floor(range / length) * length;
  const value = new Uint32Array(1);
  do {
    crypto.getRandomValues(value);
  } while (value[0] >= limit);
  return value[0] % length;
}

function base64UrlToBytes(value) {
  let encoded = String(value || '').replace(/-/g, '+').replace(/_/g, '/');
  while (encoded.length % 4) encoded += '=';
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function timingSafeEqualText(left, right) {
  const a = String(left || '');
  const b = String(right || '');
  const max = Math.max(a.length, b.length);
  let difference = a.length ^ b.length;
  for (let i = 0; i < max; i += 1) {
    difference |= (a.charCodeAt(i % (a.length || 1)) || 0)
      ^ (b.charCodeAt(i % (b.length || 1)) || 0);
  }
  return difference === 0;
}

async function sha256Hex(value) {
  return bytesToHex(await crypto.subtle.digest('SHA-256', encoder.encode(String(value))));
}

/** Reproduce the exact legacy GAS hash for tests and migration verification. */
export async function legacyPasswordHash(password, salt, iterations = 1) {
  const count = Number(iterations);
  if (!Number.isInteger(count) || count < 1 || count > 1_000_000) {
    throw new Error('invalid_legacy_iterations');
  }

  let hash = await sha256Hex(`${String(password)}::${String(salt)}`);
  for (let i = 1; i < count; i += 1) {
    hash = await sha256Hex(`${hash}::${String(salt)}`);
  }
  return count === 1 ? hash : `sha256i$${count}$${hash}`;
}

function parseLegacyHash(storedHash) {
  const stored = String(storedHash || '');
  const iterated = /^sha256i\$(\d+)\$([0-9a-f]{64})$/i.exec(stored);
  if (iterated) {
    const iterations = Number(iterated[1]);
    if (!Number.isSafeInteger(iterations) || iterations < 1 || iterations > 1_000_000) return null;
    return { iterations, hash: stored.toLowerCase(), iterated: true };
  }
  if (/^[0-9a-f]{64}$/i.test(stored)) {
    return { iterations: 1, hash: stored.toLowerCase(), iterated: false };
  }
  return null;
}

async function derivePbkdf2(password, salt, iterations) {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(String(password)),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    key,
    256,
  );
  return bytesToBase64Url(new Uint8Array(bits));
}

function configuredIterations(env) {
  const value = Number(env?.PASSWORD_HASH_ITERATIONS || DEFAULT_PBKDF2_ITERATIONS);
  return Number.isInteger(value) && value >= 10_000 && value <= 1_000_000
    ? value
    : DEFAULT_PBKDF2_ITERATIONS;
}

function parseModernParams(value) {
  try {
    const params = JSON.parse(String(value || ''));
    const iterations = Number(params?.iterations);
    if (!params || typeof params.salt !== 'string') return null;
    if (!Number.isInteger(iterations) || iterations < 10_000 || iterations > 1_000_000) return null;
    const salt = base64UrlToBytes(params.salt);
    if (salt.length < 16 || salt.length > 64) return null;
    return { salt, iterations };
  } catch {
    return null;
  }
}

/**
 * Verify a D1 credential. `needsRehash` is true for legacy hashes and for a
 * modern hash below the current configured work factor.
 */
export async function verifyPassword(password, credential, env = {}) {
  const algorithm = String(credential?.hash_algorithm || '');
  const storedHash = String(credential?.password_hash || '');

  if (algorithm === 'legacy_sha256' || algorithm === 'sha256i1000') {
    const parsed = parseLegacyHash(storedHash);
    if (!parsed) return { ok: false, needsRehash: false };
    const calculatedRaw = await legacyPasswordHash(password, credential?.salt_or_params || '', parsed.iterations);
    const calculated = parsed.iterated && parsed.iterations === 1
      ? `sha256i$1$${calculatedRaw}`
      : calculatedRaw;
    return {
      ok: timingSafeEqualText(calculated, parsed.hash),
      needsRehash: true,
    };
  }

  if (algorithm === PBKDF2_ALGORITHM) {
    const params = parseModernParams(credential?.salt_or_params);
    if (!params) return { ok: false, needsRehash: false };
    const calculated = await derivePbkdf2(password, params.salt, params.iterations);
    return {
      ok: timingSafeEqualText(calculated, storedHash),
      needsRehash: params.iterations < configuredIterations(env),
    };
  }

  return { ok: false, needsRehash: false };
}

/** Create the target PBKDF2 credential row fields. */
export async function createPasswordCredential(password, { env = {}, now = new Date().toISOString() } = {}) {
  const salt = crypto.getRandomValues(new Uint8Array(DEFAULT_PBKDF2_SALT_BYTES));
  const iterations = configuredIterations(env);
  const saltEncoded = bytesToBase64Url(salt);
  const passwordHash = await derivePbkdf2(password, salt, iterations);
  return {
    hash_algorithm: PBKDF2_ALGORITHM,
    password_hash: passwordHash,
    salt_or_params: JSON.stringify({ salt: saltEncoded, iterations }),
    migrated_at: now,
    changed_at: now,
    updated_at: now,
  };
}

/** Shared with change-password and kept identical to the legacy policy. */
export function validatePasswordPolicy(password) {
  const value = String(password || '');
  if (value.length < 8) return 'Password minimal 8 karakter.';
  if (!/[a-z]/.test(value) || !/[A-Z]/.test(value) || !/\d/.test(value) || !/[^a-zA-Z0-9]/.test(value)) {
    return 'Password harus mengandung huruf besar, huruf kecil, angka, dan simbol.';
  }
  return '';
}

/** Generate the legacy-compatible 12-character administrator reset password. */
export function generateTemporaryPassword() {
  const pool = TEMP_PASSWORD_GROUPS.join('');
  const chars = TEMP_PASSWORD_GROUPS.map((group) => group[secureRandomIndex(group.length)]);
  while (chars.length < TEMP_PASSWORD_LENGTH) chars.push(pool[secureRandomIndex(pool.length)]);
  for (let index = chars.length - 1; index > 0; index -= 1) {
    const other = secureRandomIndex(index + 1);
    [chars[index], chars[other]] = [chars[other], chars[index]];
  }
  return chars.join('');
}

/** A valid legacy-shaped dummy keeps unknown-user verification timing comparable. */
export const DUMMY_LEGACY_CREDENTIAL = Object.freeze({
  hash_algorithm: 'sha256i1000',
  password_hash: 'sha256i$1000$' + '0'.repeat(64),
  salt_or_params: 'feast-dummy-salt',
});
