/* POST /api/auth/login
   AUTH_KV is an advisory cache only. GAS confirms credentials and current account
   state before any token is issued, because KV invalidation is not immediate. */

import { appendSessionCookies, newCsrfToken, publicProfile } from '../../_lib/browser-auth.mjs';

const json = (obj, status = 200, headers = {}) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers }
  });

export const DEFAULT_GAS =
  'https://script.google.com/macros/s/AKfycbxExJga4MyraK-V5m90BvOU3Z6nNu9PG8-Fk1ny93pg_G6V7oXDuInDGGNFzl-XzO5e/exec';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const POST_TRIES = 3;
const ECHO_TRIES = 3;
const MAX_BODY_BYTES = 32 * 1024;
const LOGIN_RATE = { limit: 12, windowSec: 300 };
const AUTH_CACHE_TTL_SEC = 60 * 60;
const EDGE_SESSION_TTL_SEC = 6 * 60 * 60;
const EDGE_HASH_ITERATIONS = 50000;

const memRate = new Map();

function edgeTokensEnabled_(env) {
  return String(env.EDGE_TOKEN_ENABLED || '').toLowerCase() === 'true';
}

function edgeSecret_(env) {
  return String(env.EDGE_AUTH_SECRET || '').trim();
}

/* Standards-compatible Server-Timing breakdown for login.
   edge  = Worker processing before the GAS/KV work begins
   auth  = credential verification (KV lookup + PBKDF2) or GAS fallback
   gas   = the GAS round trip, only when it actually happened
   cache = which path served the request
   NO rpc args, tokens, usernames, IPs or secrets are recorded. */
function authHeaders(path, startedAt, extra) {
  const now = Date.now();
  const parts = ['edge;dur=' + Math.max(0, (extra && extra.edgeMs) || 0)];
  parts.push('auth;dur=' + Math.max(0, now - startedAt - (extra && extra.gasMs || 0)));
  if (extra && extra.gasMs) parts.push('gas;dur=' + Math.max(0, extra.gasMs));
  parts.push('cache;desc="' + String(path || 'unknown').replace(/"/g, '') + '"');
  return {
    'X-Auth-Path': String(path || ''),
    'Server-Timing': parts.join(', '),
    'X-Request-Id': (extra && extra.rid) || ''
  };
}

function newRid_() {
  try {
    const b = crypto.getRandomValues(new Uint8Array(8));
    return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  } catch (e) { return ''; }
}

/* Structured perf line. Best effort: never throws into the request. */
function emitLoginPerf_(m) {
  try { console.log(JSON.stringify(Object.assign({ type: 'login_perf' }, m))); } catch (e) {}
}

function normalizeUsername_(username) {
  return String(username || '').trim().toLowerCase();
}

function bytesToBase64Url_(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToBytes_(value) {
  let s = String(value || '').replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function timingSafeEqual_(a, b) {
  const aa = String(a || '');
  const bb = String(b || '');
  let diff = aa.length ^ bb.length;
  const max = Math.max(aa.length, bb.length);
  for (let i = 0; i < max; i++) diff |= aa.charCodeAt(i % aa.length) ^ bb.charCodeAt(i % bb.length);
  return diff === 0;
}

async function derivePasswordHash_(password, saltB64, iterations) {
  const salt = base64UrlToBytes_(saltB64);
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(String(password || '')),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: Number(iterations) || EDGE_HASH_ITERATIONS },
    key,
    256
  );
  return bytesToBase64Url_(new Uint8Array(bits));
}

async function hmacSha256B64_(secret, text) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(String(secret || '')),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(String(text || '')));
  return bytesToBase64Url_(new Uint8Array(sig));
}

async function issueEdgeSession_(secret, sourceSession) {
  const nowSec = Math.floor(Date.now() / 1000);
  const profile = {
    username: normalizeUsername_(sourceSession.username),
    fullName: String(sourceSession.fullName || sourceSession.username || 'Pengguna'),
    role: String(sourceSession.role || 'Employee'),
    department: String(sourceSession.department || ''),
    employeeId: String(sourceSession.employeeId || ''),
    pv: String(sourceSession.pv || '0'),
    iat: nowSec,
    exp: nowSec + EDGE_SESSION_TTL_SEC,
    iss: 'feast-edge-auth'
  };
  const payload = bytesToBase64Url_(new TextEncoder().encode(JSON.stringify(profile)));
  const sig = await hmacSha256B64_(secret, payload);
  return {
    token: 'edge.' + payload + '.' + sig,
    username: profile.username,
    fullName: profile.fullName,
    role: profile.role,
    department: profile.department,
    employeeId: profile.employeeId,
    pv: profile.pv
  };
}

async function newAuthRecord_(username, password, session) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const saltB64 = bytesToBase64Url_(salt);
  const hash = await derivePasswordHash_(password, saltB64, EDGE_HASH_ITERATIONS);
  return {
    username,
    active: true,
    salt: saltB64,
    hash,
    iterations: EDGE_HASH_ITERATIONS,
    pv: String(session.pv || '0'),
    profile: {
      username,
      fullName: String(session.fullName || username),
      role: String(session.role || 'Employee'),
      department: String(session.department || ''),
      employeeId: String(session.employeeId || '')
    },
    cachedAt: Date.now()
  };
}

async function verifyAuthRecord_(record, password) {
  if (!record || !record.salt || !record.profile || !record.pv) return false;
  if (record.mode === 'gas-sha256i') {
    if (!record.gasHash) return false;
    return verifyGasHash_(password, record.salt, record.gasHash);
  }
  if (!record.hash) return false;
  const hash = await derivePasswordHash_(password, record.salt, record.iterations);
  return timingSafeEqual_(hash, record.hash);
}

async function sha256Hex_(text) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(text || '')));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function verifyGasHash_(password, salt, storedHash) {
  const stored = String(storedHash || '');
  const m = /^sha256i\$(\d+)\$(.+)$/.exec(stored);
  if (m) {
    const iterations = Number(m[1]) || 1;
    let hash = await sha256Hex_(String(password || '') + '::' + salt);
    for (let i = 1; i < iterations; i++) {
      hash = await sha256Hex_(hash + '::' + salt);
    }
    return timingSafeEqual_('sha256i$' + iterations + '$' + hash, stored);
  }
  const legacy = await sha256Hex_(String(password || '') + '::' + salt);
  return timingSafeEqual_(legacy, stored);
}

async function getAuthRecord_(kv, username) {
  if (!kv) return null;
  try {
    const raw = await kv.get('user:' + username);
    return raw ? JSON.parse(raw) : null;
  } catch (e) {
    return null;
  }
}

async function putAuthRecord_(kv, username, record) {
  if (!kv) return;
  try {
    await kv.put('user:' + username, JSON.stringify(record), { expirationTtl: AUTH_CACHE_TTL_SEC });
  } catch (e) {}
}

async function deleteAuthRecord_(kv, username) {
  if (!kv) return;
  try { await kv.delete('user:' + username); } catch (e) {}
}

async function loginRateLimit_(ip, limit, windowSec) {
  const key = 'auth-rl:' + ip;
  const now = Date.now();
  try {
    if (typeof caches !== 'undefined' && caches.default) {
      const req = new Request('https://auth-rl-cache/' + encodeURIComponent(key));
      const hit = await caches.default.match(req);
      let count = 0;
      if (hit) {
        try { count = Number(await hit.text()) || 0; } catch (e) {}
      }
      count += 1;
      await caches.default.put(req, new Response(String(count), {
        headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'max-age=' + windowSec }
      }));
      return count > limit;
    }
  } catch (e) {}
  const m = memRate.get(key);
  if (!m || now - m.t > windowSec * 1000) {
    memRate.set(key, { t: now, c: 1 });
    return false;
  }
  m.c += 1;
  return m.c > limit;
}

export async function callGasRpc_(gasUrl, fn, args) {
  const bodyJson = JSON.stringify({ fn, args });
  let res;
  for (let attempt = 0; ; attempt++) {
    try {
      res = await fetch(gasUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8', 'Accept': 'application/json' },
        body: bodyJson,
        redirect: 'manual'
      });
    } catch (e) {
      if (attempt < POST_TRIES - 1) { await sleep(100 * (attempt + 1)); continue; }
      return { status: 502, text: JSON.stringify({ ok: false, error: 'GAS unreachable' }), contentType: 'application/json' };
    }
    if (res.status !== 302 && res.status >= 500 && attempt < POST_TRIES - 1) {
      await sleep(100 * (attempt + 1));
      continue;
    }
    break;
  }

  if (res.status !== 302) {
    return {
      status: res.status,
      text: await res.text(),
      contentType: res.headers.get('content-type') || 'application/json'
    };
  }

  const loc = res.headers.get('location');
  if (!loc) return { status: 502, text: JSON.stringify({ ok: false, error: 'GAS redirect tanpa lokasi' }), contentType: 'application/json' };
  const echoUrl = new URL(loc, gasUrl).toString();

  let echoRes = null;
  for (let attempt = 0; attempt < ECHO_TRIES; attempt++) {
    try {
      echoRes = await fetch(echoUrl, { method: 'GET', redirect: 'follow' });
    } catch (e) {
      if (attempt < ECHO_TRIES - 1) { await sleep(100 * (attempt + 1)); continue; }
      return { status: 502, text: JSON.stringify({ ok: false, error: 'GAS echo unreachable' }), contentType: 'application/json' };
    }
    if (echoRes.ok) {
      return { status: 200, text: await echoRes.text(), contentType: 'application/json' };
    }
    if (attempt < ECHO_TRIES - 1) await sleep(100 * (attempt + 1));
  }

  return {
    status: echoRes.status,
    text: await echoRes.text(),
    contentType: echoRes.headers.get('content-type') || 'application/json'
  };
}

function gasResponse_(gas, headers) {
  return new Response(gas.text, {
    status: gas.status,
    headers: { 'Content-Type': gas.contentType || 'application/json', 'Cache-Control': 'no-store', ...headers }
  });
}

function parseGasOk_(gas) {
  if (gas.status !== 200) return null;
  try {
    const data = JSON.parse(gas.text);
    return data && data.ok === true && data.result ? data : null;
  } catch (e) {
    return null;
  }
}

async function tryEdgeCachedLogin_(env, gasUrl, username, password, startedAt, rid) {
  const edgeSecret = edgeSecret_(env);
  if (!env.AUTH_KV || !edgeSecret || !edgeTokensEnabled_(env)) return null;
  const record = await getAuthRecord_(env.AUTH_KV, username);
  if (!record) return null;
  if (record.active === false) {
    return json({ ok: false, error: 'Username atau password salah.' }, 200,
      authHeaders('edge-inactive', startedAt, { rid }));
  }
  // Even a successful cached password check cannot prove current status/version.
  return null;
}

async function gasLoginAndLearn_(env, gasUrl, username, password, startedAt, rid, bootstrap) {
  const edgeSecret = edgeSecret_(env);
  const tGas = Date.now();
  let gas = await callGasRpc_(env.GAS_EXEC_URL || gasUrl, bootstrap ? 'loginWithDashboard' : 'login', [username, password]);
  if (bootstrap && gas.status === 200) {
    try {
      const result = JSON.parse(gas.text);
      if (result && result.ok === false && /^Endpoint tidak dikenal:\s*loginWithDashboard$/.test(result.error || '')) {
        gas = await callGasRpc_(env.GAS_EXEC_URL || gasUrl, 'login', [username, password]);
      }
    } catch (e) {}
  }
  const msGas = Date.now() - tGas;
  const ok = parseGasOk_(gas);
  let path = 'gas';
  let out;
  if (ok && env.AUTH_KV && edgeSecret) {
    try {
      const record = await newAuthRecord_(username, password, ok.result.session || ok.result);
      await putAuthRecord_(env.AUTH_KV, username, record);
      path = 'gas-learn';
    } catch (e) {}
  }
  if (!out) out = gasResponse_(gas, authHeaders('gas', startedAt, { rid, gasMs: msGas }));
  emitLoginPerf_({
    rid, path, status: out.status,
    ms_total: Date.now() - startedAt, ms_gas: msGas,
    ok: !!(ok && ok.ok), response_bytes: null
  });
  return out;
}

export async function onRequestPost({ request, env }) {
  const startedAt = Date.now();
  const rid = newRid_();
  const contentType = (request.headers.get('content-type') || '').toLowerCase();
  if (!contentType.includes('application/json')) return json({ ok: false, error: 'content-type' }, 415, authHeaders('reject', startedAt, { rid }));

  const contentLength = Number(request.headers.get('content-length') || 0);
  if (contentLength > MAX_BODY_BYTES) return json({ ok: false, error: 'payload too large' }, 413, authHeaders('reject', startedAt, { rid }));

  let body;
  try { body = await request.json(); } catch (e) { return json({ ok: false, error: 'bad json' }, 400, authHeaders('reject', startedAt, { rid })); }

  const username = normalizeUsername_(body && body.username);
  const password = String(body && body.password || '');
  if (!username || !password) return json({ ok: false, error: 'Username dan password wajib diisi.' }, 400, authHeaders('reject', startedAt, { rid }));

  const ip = request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for') || 'unknown';
  const blocked = await loginRateLimit_(ip, LOGIN_RATE.limit, LOGIN_RATE.windowSec);
  if (blocked) {
    emitLoginPerf_({ rid, path: 'rate-limit', status: 429, ms_total: Date.now() - startedAt, ms_gas: null, ok: false, response_bytes: null });
    return json({ ok: false, error: 'Terlalu banyak percobaan. Coba lagi dalam beberapa menit.' }, 429, authHeaders('rate-limit', startedAt, { rid }));
  }

  const gasUrl = env.GAS_EXEC_URL || DEFAULT_GAS;
  const edge = await tryEdgeCachedLogin_(env, gasUrl, username, password, startedAt, rid);
  if (edge) return edge;
  const response = await gasLoginAndLearn_(env, gasUrl, username, password, startedAt, rid, body.bootstrap === true);
  let data;
  try { data = await response.clone().json(); } catch { return json({ ok: false, error: 'Respons login tidak valid.' }, 502); }
  if (!data || data.ok !== true) {
    return json({ ok: false, error: String((data && data.error) || 'Login gagal.') }, response.status);
  }
  const bundle = data.result && data.result.session ? data.result : null;
  const session = bundle ? bundle.session : data.result;
  if (!session || !session.token || String(session.token).startsWith('edge.')) {
    return json({ ok: false, error: 'Sesi login tidak valid.' }, 502);
  }
  const headers = new Headers(response.headers);
  appendSessionCookies(headers, session.token, newCsrfToken());
  const result = publicProfile(session);
  if (bundle && bundle.dashboard && typeof bundle.dashboard === 'object') result.dashboard = bundle.dashboard;
  return new Response(JSON.stringify({ ok: true, result }), { status: 200, headers });
}
