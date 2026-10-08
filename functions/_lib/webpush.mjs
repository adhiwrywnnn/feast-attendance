/* Shared Web Push crypto helpers (RFC 8291 aes128gcm + VAPID ES256 JWT).
   Runs on both Cloudflare Workers (Pages Functions) and Node 18+ (for local tests).
   Uses only WebCrypto (crypto.subtle) + atob/btoa + TextEncoder. */

const enc = new TextEncoder();

/* Non-secret fallbacks so the Worker runs without env config; override via
   the Pages project's environment variables (VAPID_PUBLIC_KEY, VAPID_MAILTO)
   if the VAPID keypair is ever regenerated. The private key + shared secret
   are always supplied as Pages secrets. */
const FALLBACK_PUBLIC_KEY = 'BEwtydXnyDwW6FWZs4lnqW1A_oRx5SkBEU1HROKKR7V0OW4wt7Gxt7hCk-Yr9SVx4xiGF7SHyd-BV0am5bf41cc';
/* Placeholder contact, deliberately unrouteable. A real personal address here
   would both leak an individual's e-mail through the repository and make the
   Web Push `sub` claim identify a person rather than the service. Set
   VAPID_MAILTO as a Pages variable to a role mailbox (e.g. ops@ the domain). */
const FALLBACK_MAILTO = 'mailto:web-push@example.invalid';

export function bytesToB64url(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlToBytes(s) {
  s = String(s).replace(/-/g, '+').replace(/_/g, '/');
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
  const bin = atob(s + pad);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

export function concatBytes(...parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

async function hmac(key, data) {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, data));
}

/* RFC 5869 */
async function hkdfExtract(salt, ikm) {
  return hmac(salt, ikm);
}

async function hkdfExpand(prk, info, length) {
  const k = await crypto.subtle.importKey('raw', prk, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const okm = new Uint8Array(length);
  let t = new Uint8Array(0);
  let off = 0;
  for (let counter = 1; off < length; counter++) {
    const input = concatBytes(t, info, new Uint8Array([counter]));
    const block = new Uint8Array(await crypto.subtle.sign('HMAC', k, input));
    t = block;
    okm.set(block.subarray(0, Math.min(block.length, length - off)), off);
    off += block.length;
  }
  return okm;
}

/* VAPID: build the Authorization header value. */
export async function vapidAuthHeader(env, endpoint) {
  const url = new URL(endpoint);
  const now = Math.floor(Date.now() / 1000);
  const header = { typ: 'JWT', alg: 'ES256' };
  const payload = { aud: url.origin, exp: now + 12 * 3600, sub: env.VAPID_MAILTO || FALLBACK_MAILTO };
  const signingInput =
    bytesToB64url(enc.encode(JSON.stringify(header))) + '.' + bytesToB64url(enc.encode(JSON.stringify(payload)));

  const jwk = JSON.parse(env.VAPID_PRIVATE_JWK);
  const privKey = await crypto.subtle.importKey(
    'jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']
  );
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privKey, enc.encode(signingInput)));
  const raw = derToRaw(sig);
  const token = signingInput + '.' + bytesToB64url(raw);
  return 'vapid t=' + token + ', k=' + (env.VAPID_PUBLIC_KEY || FALLBACK_PUBLIC_KEY);
}

/* WebCrypto ECDSA output is implementation-defined (DER or raw r||s). Normalize to raw r||s. */
function derToRaw(sig) {
  if (sig.length === 64) return sig;
  let i = 0;
  if (sig[i++] !== 0x30) throw new Error('VAPID: unexpected ECDSA signature encoding');
  i += sig[i]; // total length
  const readInt = () => {
    if (sig[i++] !== 0x02) throw new Error('VAPID: bad DER integer tag');
    let len = sig[i++];
    let v = sig.slice(i, i + len); i += len;
    if (v.length > 0 && v[0] === 0) v = v.slice(1);
    const b = new Uint8Array(32);
    b.set(v.subarray(Math.max(0, v.length - 32)), Math.max(0, 32 - v.length));
    return b;
  };
  const r = readInt();
  const s = readInt();
  return concatBytes(r, s);
}

/* RFC 8291 aes128gcm encryption. Returns { record, headers }. */
export async function encryptPush(env, subscription, payloadBytes) {
  const salt = crypto.getRandomValues(new Uint8Array(16));

  const serverEcdh = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const serverPub = new Uint8Array(await crypto.subtle.exportKey('raw', serverEcdh.publicKey));

  const clientPub = b64urlToBytes(subscription.keys.p256dh);
  const clientPubKey = await crypto.subtle.importKey('raw', clientPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: clientPubKey }, serverEcdh.privateKey, 256));
  const auth = b64urlToBytes(subscription.keys.auth);

  const keyInfo = concatBytes(enc.encode('WebPush: info'), new Uint8Array([0]), clientPub, serverPub);
  const prkKey = await hkdfExtract(auth, ecdh);
  const ikm = await hkdfExpand(prkKey, keyInfo, 32);
  const prk = await hkdfExtract(salt, ikm);
  const cek = await hkdfExpand(prk, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdfExpand(prk, enc.encode('Content-Encoding: nonce\0'), 12);

  const rs = 4096;
  const rsBuf = new Uint8Array(4);
  new DataView(rsBuf.buffer).setUint32(0, rs, false);

  const header = concatBytes(salt, rsBuf, new Uint8Array([serverPub.length]), serverPub);
  const plaintext = concatBytes(payloadBytes, new Uint8Array([2]));

  const key = await crypto.subtle.importKey('raw', cek, { name: 'AES-GCM' }, false, ['encrypt']);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, plaintext));
  const record = concatBytes(header, cipher);

  const headers = {
    'Content-Encoding': 'aes128gcm',
    'Content-Type': 'application/octet-stream',
    TTL: '86400',
    Authorization: await vapidAuthHeader(env, subscription.endpoint)
  };
  return { record, headers };
}
