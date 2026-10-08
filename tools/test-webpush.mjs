/* Local functional test for functions/_lib/webpush.mjs using Node WebCrypto.
   Verifies: VAPID JWT is a valid ES256 signature; aes128gcm record structure;
   and full RFC 8291 decryption round-trip with a real ECDH keypair. */
import { encryptPush, vapidAuthHeader, bytesToB64url, b64urlToBytes, concatBytes } from '../functions/_lib/webpush.mjs';

const enc = new TextEncoder();
let failures = 0;
const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) failures++; };

async function hmac(key, data) {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, data));
}
async function hkdfExtract(salt, ikm) { return hmac(salt, ikm); }
async function hkdfExpand(prk, info, length) {
  const k = await crypto.subtle.importKey('raw', prk, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const okm = new Uint8Array(length);
  let t = new Uint8Array(0); let off = 0;
  for (let counter = 1; off < length; counter++) {
    const block = new Uint8Array(await crypto.subtle.sign('HMAC', k, concatBytes(t, info, new Uint8Array([counter]))));
    t = block;
    okm.set(block.subarray(0, Math.min(block.length, length - off)), off);
    off += block.length;
  }
  return okm;
}

/* Independent re-derivation of cek/nonce (mirrors RFC 8291) to decrypt the record. */
async function decryptRecord(record, serverEcdhPriv, clientEcdhPubRaw, clientAuth) {
  const salt = record.slice(0, 16);
  const rs = new DataView(record.slice(16, 20).buffer).getUint32(0, false);
  const idlen = record[20];
  const serverPub = record.slice(21, 21 + idlen);
  const cipher = record.slice(21 + idlen);
  const serverPubKey = await crypto.subtle.importKey('raw', serverPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: serverPubKey }, serverEcdhPriv, 256));
  const keyInfo = concatBytes(enc.encode('WebPush: info'), new Uint8Array([0]), clientEcdhPubRaw, serverPub);
  const prk = await hkdfExtract(clientAuth, ecdh);  // Match production: auth as IKM
  const ikm = await hkdfExpand(prk, keyInfo, 32);
  const prkContent = await hkdfExtract(salt, ikm);  // Content encryption key derivation
  const cek = await hkdfExpand(prkContent, concatBytes(enc.encode('Content-Encoding: aes128gcm'), new Uint8Array([0])), 16);
  const nonce = await hkdfExpand(prkContent, concatBytes(enc.encode('Content-Encoding: nonce'), new Uint8Array([0])), 12);
  const key = await crypto.subtle.importKey('raw', cek, { name: 'AES-GCM' }, false, ['decrypt']);
  const header = record.slice(0, 21 + idlen);
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, key, cipher));
  return { plain, rs };
}

const env = {
  VAPID_MAILTO: 'mailto:admin@feast.example',
  VAPID_PUBLIC_KEY: '',
  VAPID_PRIVATE_JWK: ''
};

/* 1. VAPID keys */
const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const pubJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
const privJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
const uncompressed = concatBytes(new Uint8Array([4]), b64urlToBytes(pubJwk.x), b64urlToBytes(pubJwk.y));
env.VAPID_PUBLIC_KEY = bytesToB64url(uncompressed);
env.VAPID_PRIVATE_JWK = JSON.stringify(privJwk);

/* 2. VAPID JWT verify */
const auth = await vapidAuthHeader(env, 'https://fcm.googleapis.com/fcm/send/abc');
check('vapid header prefix', auth.startsWith('vapid t=') && auth.includes(', k='));
const token = auth.match(/t=([^,]+)/)[1];
const [h, p, sigB64] = token.split('.');
const sig = derToRaw(b64urlToBytes(sigB64));
const verified = await crypto.subtle.verify(
  { name: 'ECDSA', hash: 'SHA-256' },
  pair.publicKey,
  sig,
  enc.encode(h + '.' + p)
);
check('VAPID ES256 signature verifies', verified);
const payload = JSON.parse(new TextDecoder().decode(b64urlToBytes(p)));
check('VAPID aud = endpoint origin', payload.aud === 'https://fcm.googleapis.com');

/* 3. Encryption round-trip */
const subEcdh = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
const subPubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', subEcdh.publicKey));
const subAuth = crypto.getRandomValues(new Uint8Array(16));
const subscription = {
  endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
  keys: { p256dh: bytesToB64url(subPubRaw), auth: bytesToB64url(subAuth) }
};

const message = '{"title":"Waktunya Check-in","body":"Shift M1 (07:00) dimulai 15 menit lagi.","route":"attendance","tag":"x"}';
const { record, headers } = await encryptPush(env, subscription, enc.encode(message));
check('record length = 86 + payload+delimiter + GCM tag', record.length === 86 + message.length + 1 + 16);
check('Content-Encoding aes128gcm', headers['Content-Encoding'] === 'aes128gcm');
check('Authorization present', headers.Authorization && headers.Authorization.startsWith('vapid t='));

const { plain } = await decryptRecord(record, subEcdh.privateKey, subPubRaw, subAuth);
const stripped = plain[plain.length - 1] === 2 ? plain.slice(0, -1) : plain;
check('decrypted payload matches', new TextDecoder().decode(stripped) === message);

console.log(failures === 0 ? '\nALL PASS' : '\n' + failures + ' FAILURES');
process.exit(failures === 0 ? 0 : 1);

function derToRaw(sig) {
  if (sig.length === 64) return sig;
  let i = 0;
  if (sig[i++] !== 0x30) throw new Error('bad DER');
  i += sig[i];
  const readInt = () => {
    if (sig[i++] !== 0x02) throw new Error('bad tag');
    let len = sig[i++];
    let v = sig.slice(i, i + len); i += len;
    if (v.length && v[0] === 0) v = v.slice(1);
    const b = new Uint8Array(32);
    b.set(v.subarray(Math.max(0, v.length - 32)), Math.max(0, 32 - v.length));
    return b;
  };
  return concatBytes(readInt(), readInt());
}
