/* POST /api/rpc — same-origin JSON bridge from the PWA to the GAS doPost
   dispatcher. Body { fn, args } is forwarded verbatim to the GAS deployment.

   GAS answers the first POST to an /exec URL with a 302 to a tokenized echo
   URL on script.googleusercontent.com that replays the stored response. That
   echo target must be fetched with GET (a POST would 405), so we follow the
   redirect manually: POST /exec, then GET the echo URL.

   RETRY: GAS intermittently returns 5xx — "We're sorry, a server
   error occurred while reading from storage. Error code INTERNAL." — which
   surfaced as random "Layanan tidak tersedia (500)". This infra error happens
   BEFORE the script executes, so re-POSTing is safe. Once a 302 is received
   the script HAS run; we then retry the same echo URL and never re-POST.

   EDGE CACHE: read-only responses are cached at the Cloudflare edge
   (Cache API; in-memory fallback). The cache key hashes fn + full args —
   since the session token is args[0] for authenticated calls, keys are
   naturally per-user, so no cross-user data leak. TTL per function mirrors
   the frontend cachedCall TTLs. Write functions are never cached. */

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

const DEFAULT_GAS =
  'https://script.google.com/macros/s/AKfycbxExJga4MyraK-V5m90BvOU3Z6nNu9PG8-Fk1ny93pg_G6V7oXDuInDGGNFzl-XzO5e/exec';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const POST_TRIES = 3;
const ECHO_TRIES = 3;
const MAX_BODY_BYTES = 6 * 1024 * 1024;

/* Per-IP login throttling (brute-force defense). Window = 5 min, 12 attempts. */
const LOGIN_RATE = { limit: 12, windowSec: 300 };

/* Functions whose args get the caller's IP geolocation appended (anti-GPS-spoof):
   GAS signature becomes (token, lat, lng, photo, note, ipLat, ipLng). */
const GEO_APPEND_FNS = new Set(['checkIn', 'checkOut']);

/* Read-only functions -> edge-cache TTL in seconds (mirrors frontend cachedCall).
   Absence from this map means the call always hits GAS (writes, login, blobs). */
const CACHE_TTL = {
  getDashboardData: 60,
  getDashboardCore: 60,
  getNotifications: 15,
  getMyTodayShift: 60,
  myAttendanceHistory: 30,
  teamAttendanceHistory: 30,
  getLocationConfig: 300,
  listEmployees: 300,
  getRoster: 300,
  getTodayRosterMap: 120,
  listRequests: 30,
  pendingApprovals: 20,
  listPayrollHistory: 30,
  myPayslips: 30,
  listUsers: 300,
  listDepartments: 300,
  listPositions: 300,
  listShifts: 300,
  getSettings: 300,
  listAuditLog: 30,
  getLeaveBalances: 30,
  reportData: 300,
  attendanceAnalytics: 300,
  listAnnouncements: 30,
  listAdminAnnouncements: 30,
  getAnnouncement: 30
};

const SHARED_CACHE_FNS = new Set([
  /* SECURITY: only functions whose GAS-side authorization is role-independent
     may be cached under a global key. Every entry here MUST be readable by
     every authenticated role, because the edge-cache lookup below happens
     BEFORE the GAS call and therefore before requireRole()/requirePermission()
     ever executes.

     'listUsers', 'getSettings', 'listDepartments', 'listPositions' were
     removed from this set: they are gated on Administrator / 'administration'
     in AdminService.gs, so a shared key let any caller read an Admin's cached
     response. They now use the per-user key path below, which keeps caching
     while preventing cross-authorization reads.

     'listShifts' stays (requirePermission 'roster' is granted to all roles).
     'getLocationConfig' stays (requireSession only). */
  'getLocationConfig',
  'listEmployees',
  'listShifts'
]);

function base64UrlToBytes_(value) {
  let s = String(value || '').replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToBase64Url_(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function timingSafeEqualStr_(a, b) {
  const aa = String(a || '');
  const bb = String(b || '');
  let diff = aa.length ^ bb.length;
  const max = Math.max(aa.length, bb.length);
  if (max === 0) return diff === 0;
  for (let i = 0; i < max; i++) diff |= aa.charCodeAt(i % aa.length) ^ bb.charCodeAt(i % bb.length);
  return diff === 0;
}

/* Verify an edge session token's HMAC before trusting any claim inside it.
   Token shape is `edge.<base64url(payload)>.<base64url(HMAC-SHA256(secret,payload))>`
   (see functions/api/auth/login.js issueEdgeSession_).

   SECURITY: without this signature check an attacker can craft
   `edge.<base64 {"username":"admin"}>.garbage` and derive another user's
   cache key, reading their cached responses. Returns null when the secret is
   not configured or the signature does not verify, so buildCacheKey_ falls
   back to hashing the whole request body (which includes the token and is
   therefore still unique per credential). */
async function tryDecodeEdgeUser_(token, env) {
  try {
    const t = String(token || '');
    if (!t.startsWith('edge.')) return null;
    const parts = t.split('.');
    if (parts.length !== 3) return null;

    const secret = String((env && env.EDGE_AUTH_SECRET) || '').trim();
    if (!secret) return null; // cannot verify -> do not trust the payload

    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const expected = bytesToBase64Url_(new Uint8Array(
      await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(parts[1]))
    ));
    if (!timingSafeEqualStr_(expected, parts[2])) return null;

    const json = new TextDecoder().decode(base64UrlToBytes_(parts[1]));
    const obj = JSON.parse(json);
    const u = String(obj.username || '').toLowerCase().trim();
    if (!u) return null;
    return u + '|' + String(obj.pv || '0') + '|' + String(obj.role || '');
  } catch (e) { return null; }
}

async function buildCacheKey_(fn, args, bodyJson, env) {
  const ttl = CACHE_TTL[fn];
  if (!ttl) return null;
  if (SHARED_CACHE_FNS.has(fn)) {
    const rest = Array.isArray(args) && args.length ? args.slice(1) : [];
    const restStr = rest.length ? JSON.stringify(rest) : '';
    const h = await hashText(fn + ':' + restStr);
    return fn + ':shared:' + h;
  }
  const token = Array.isArray(args) && args.length ? String(args[0] || '') : '';
  const edgeUser = await tryDecodeEdgeUser_(token, env);
  if (edgeUser) {
    const rest = args.length > 1 ? args.slice(1) : [];
    const restStr = rest.length ? JSON.stringify(rest) : '';
    const h = restStr ? await hashText(restStr) : '0';
    return fn + ':user:' + edgeUser + ':' + h;
  }
  const h = await hashText(bodyJson);
  return fn + ':' + h;
}

async function hashText(text) {
  try {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
  } catch (e) {
    return encodeURIComponent(text).slice(0, 120);
  }
}

/* =========================================================
   PERF INSTRUMENTATION  (Phase 1.1)

   Emits one structured JSON line per RPC to Workers Logs, and a
   Server-Timing response header.

   PRIVACY: logs contain NO rpc arguments, no tokens, no usernames, no
   employee ids, no IP, no GPS and no response bodies. Only the function
   name (a static identifier from the whitelist), timings, byte counts
   and a random request id are recorded.

   FAILURE POLICY: every emit is wrapped so instrumentation can never
   throw into the request path and can never fail an application call.
   ========================================================= */

function perfEnabled_(env) {
  try { return String(env.PERF_LOG || 'true').toLowerCase() !== 'false'; }
  catch (e) { return true; }
}

function newRid_() {
  try {
    const b = crypto.getRandomValues(new Uint8Array(8));
    return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  } catch (e) { return 'norid'; }
}

/* Coarse, non-identifying client bucket. Never the raw IP. */
function clientBucket_(request) {
  try {
    const ip = request.headers.get('cf-connecting-ip') || '';
    if (!ip) return 'unknown';
    if (ip.includes(':')) {
      const p = ip.split(':').filter(Boolean);
      return 'v6:' + p.slice(0, 3).join(':');
    }
    return 'v4:' + ip.split('.').slice(0, 3).join('.');
  } catch (e) { return 'unknown'; }
}

function timingHeader_(m) {
  try {
    const parts = [];
    parts.push('edge;dur=' + Math.max(0, Math.round(m.ms_edge)));
    if (m.ms_gas !== null && m.ms_gas !== undefined) {
      parts.push('gas;dur=' + Math.max(0, Math.round(m.ms_gas)));
    }
    if (m.cache === 'hit') parts.push('cache;desc="hit"');
    else if (m.cache === 'not_cacheable') parts.push('cache;desc="bypass"');
    else parts.push('cache;desc="miss"');
    return 'Server-Timing: ' + parts.join(', ');
  } catch (e) { return null; }
}

function emitPerf_(env, m) {
  try {
    if (!perfEnabled_(env)) return;
    console.log(JSON.stringify(m));
  } catch (e) { /* instrumentation must never throw */ }
}

/* Build the final metrics object + response for a completed request. */
function finish_(ctx, res) {
  try {
    const msTotal = Date.now() - ctx.tEntry;
    const m = {
      type: 'rpc_perf',
      rid: ctx.rid,
      fn: ctx.fn,
      cache: ctx.cache,
      status: res.status,
      ms_total: msTotal,
      ms_edge: Math.max(0, msTotal - (ctx.msGas || 0)),
      ms_gas: ctx.msGas === null || ctx.msGas === undefined ? null : ctx.msGas,
      gas_attempts: ctx.gasAttempts,
      response_bytes: ctx.resText === null || ctx.resText === undefined ? null : ctx.resText.length,
      err_kind: res.status >= 400 ? (ctx.errKind || 'http_' + res.status) : null,
      client: clientBucket_(ctx.request)
    };
    const st = timingHeader_(m);
    if (st) res.headers.set('Server-Timing', st);
    try { res.headers.set('X-Request-Id', ctx.rid); } catch (e) {}
    emitPerf_(ctx.env, m);
    return res;
  } catch (e) { return res; }
}

/* --- Cache storage: prefer Cache API, fall back to an in-memory Map per isolate --- */
const memoryCache = new Map();
const memMax = 256;

async function cacheGet(key) {
  try {
    if (typeof caches !== 'undefined' && caches.default) {
      const hit = await caches.default.match(key.req);
      return hit || null;
    }
  } catch (e) {}
  const m = memoryCache.get(key.str);
  if (!m) return null;
  if (Date.now() > m.exp) { memoryCache.delete(key.str); return null; }
  return m.res;
}

/* Only cache responses that actually succeeded (ok:true) AND carry a result —
   never cache session errors, transient failures, or ok:true without a
   result (which would poison every caller with undefined for the TTL). */
function isCacheable_(text) {
  try {
    const obj = JSON.parse(text);
    return obj && obj.ok === true && 'result' in obj;
  } catch (e) {
    return false;
  }
}

async function cachePut(key, bodyText, ttlSec) {
  const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
  const res = new Response(bodyText, { status: 200, headers });
  try {
    if (typeof caches !== 'undefined' && caches.default) {
      const stored = new Response(bodyText, { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=' + ttlSec } });
      await caches.default.put(key.req, stored);
      return;
    }
  } catch (e) {}
  if (memoryCache.size >= memMax) memoryCache.delete(memoryCache.keys().next().value);
  memoryCache.set(key.str, { res, exp: Date.now() + ttlSec * 1000 });
}

/* Per-IP sliding-window rate counter for login. Uses the Cache API when available
   (shared across isolates/regions), falling back to an in-memory Map per isolate. */
const memRate = new Map();

async function loginRateLimit_(ip, limit, windowSec) {
  const key = 'rl:' + ip;
  const now = Date.now();
  try {
    if (typeof caches !== 'undefined' && caches.default) {
      const req = new Request('https://rl-cache/' + encodeURIComponent(key));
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

export async function onRequestPost({ request, env }) {
  /* Perf context. fn/rid stay null until the body is parsed; every early
     rejection below still emits a metrics line. */
  const ctx = {
    tEntry: Date.now(), rid: newRid_(), fn: null,
    cache: 'bypass', msGas: null, gasAttempts: 0,
    resText: null, errKind: null, request, env
  };

  const contentType = (request.headers.get('content-type') || '').toLowerCase();
  if (!contentType.includes('application/json')) {
    ctx.errKind = 'content_type';
    return finish_(ctx, json({ ok: false, error: 'content-type' }, 415));
  }

  const contentLength = Number(request.headers.get('content-length') || 0);
  if (contentLength > MAX_BODY_BYTES) {
    ctx.errKind = 'payload_too_large';
    return finish_(ctx, json({ ok: false, error: 'payload too large' }, 413));
  }

  let body;
  try { body = await request.json(); }
  catch (e) { ctx.errKind = 'bad_json'; return finish_(ctx, json({ ok: false, error: 'bad json' }, 400)); }
  if (!body || typeof body.fn !== 'string' || !body.fn) {
    ctx.errKind = 'fn_required';
    return finish_(ctx, json({ ok: false, error: 'fn required' }, 400));
  }
  ctx.fn = String(body.fn).slice(0, 60);

  /* Per-IP login throttle — stops distributed brute force before it hits GAS. */
  if (body.fn === 'login' || body.fn === 'loginWithDashboard') {
    const ip = request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for') || 'unknown';
    const blocked = await loginRateLimit_(ip, LOGIN_RATE.limit, LOGIN_RATE.windowSec);
    if (blocked) {
      ctx.errKind = 'rate_limited';
      return finish_(ctx, json({ ok: false, error: 'Terlalu banyak percobaan. Coba lagi dalam beberapa menit.' }, 429));
    }
  }

  const gasUrl = env.GAS_EXEC_URL || DEFAULT_GAS;
  const args = Array.isArray(body.args) ? body.args : [];

  /* Anti-GPS-spoof: append the caller's IP geolocation (from Cloudflare's request.cf)
     to checkIn/checkOut so GAS can cross-check it against the claimed coordinates. */
  if (GEO_APPEND_FNS.has(body.fn)) {
    const cf = request.cf || {};
    const cfLat = Number(cf.latitude), cfLng = Number(cf.longitude);
    if (isFinite(cfLat) && isFinite(cfLng)) {
      args.push(cfLat, cfLng);
    }
  }

  /* `cacheBodyJson` deliberately EXCLUDES `rid`. It is the cache-key source, and
   rid is random per request, so including it would give every request a unique
   key and disable the edge cache entirely.
   `rid` is carried in the Worker->GAS envelope so the GAS-side perf trace can be
   joined to this Worker line. Apps Script web-app event objects do NOT expose
   request headers, so the body is the only available channel. The frontend
   never sees or sets this. */
  const cacheBodyJson = JSON.stringify({ fn: body.fn, args });
  const bodyJson = JSON.stringify({ fn: body.fn, args, rid: ctx.rid });

  /* Edge-cache fast path for read-only calls.
     - Shared data (role-independent master lists) uses a global key.
     - Everything else uses a per-user key derived from a SIGNATURE-VERIFIED
       edge token, so privileged responses can never cross users. */
  const ttl = CACHE_TTL[body.fn];
  let cacheKey = null;
  if (ttl) {
    const str = await buildCacheKey_(body.fn, args, cacheBodyJson, env);
    if (str) {
      cacheKey = { str, req: new Request('https://rpc-cache/' + encodeURIComponent(str)) };
      const hit = await cacheGet(cacheKey);
      if (hit) {
        ctx.cache = 'hit';
        /* Rebuild so the cached body also carries fresh Server-Timing. The
           cached payload itself is never mutated or re-logged as a GAS call. */
        const hitText = await hit.clone().text();
        ctx.resText = hitText;
        const out = new Response(hitText, {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store'
          }
        });
        return finish_(ctx, out);
      }
      ctx.cache = 'miss';
    }
  } else {
    ctx.cache = 'not_cacheable';
  }

  const tGasStart = Date.now();
  try {
    /* Phase 1 — POST /exec until we get a usable response.
       Retry network blips and transient GAS 5xx (script did not run). */
    let res;
    for (let attempt = 0; ; attempt++) {
      ctx.gasAttempts = attempt + 1;
      try {
        res = await fetch(gasUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain;charset=utf-8', 'Accept': 'application/json' },
          body: bodyJson,
          redirect: 'manual'
        });
      } catch (e) {
        if (attempt < POST_TRIES - 1) { await sleep(100 * (attempt + 1)); continue; }
        ctx.errKind = 'gas_unreachable';
        return finish_(ctx, json({ ok: false, error: 'GAS unreachable' }, 502));
      }
      if (res.status !== 302 && res.status >= 500 && attempt < POST_TRIES - 1) {
        await sleep(100 * (attempt + 1));
        continue;
      }
      break;
    }

    if (res.status !== 302) {
      const text = await res.text();
      ctx.msGas = Date.now() - tGasStart;
      ctx.resText = text;
      ctx.errKind = 'gas_http_' + res.status;
      return finish_(ctx, new Response(text, {
        status: res.status,
        headers: { 'Content-Type': res.headers.get('content-type') || 'application/json', 'Cache-Control': 'no-store' }
      }));
    }

    /* Phase 2 — 302 received: script has run. GET the echo URL, retrying the
       SAME URL only (never re-POST). */
    const loc = res.headers.get('location');
    if (!loc) {
      ctx.msGas = Date.now() - tGasStart;
      ctx.errKind = 'gas_no_location';
      return finish_(ctx, json({ ok: false, error: 'GAS redirect tanpa lokasi' }, 502));
    }
    const echoUrl = new URL(loc, gasUrl).toString();

    let echoRes = null;
    for (let attempt = 0; attempt < ECHO_TRIES; attempt++) {
      try {
        echoRes = await fetch(echoUrl, { method: 'GET', redirect: 'follow' });
      } catch (e) {
        if (attempt < ECHO_TRIES - 1) { await sleep(100 * (attempt + 1)); continue; }
        ctx.msGas = Date.now() - tGasStart;
        ctx.errKind = 'gas_echo_unreachable';
        return finish_(ctx, json({ ok: false, error: 'GAS echo unreachable' }, 502));
      }
      if (echoRes.ok) {
        const text = await echoRes.text();
        ctx.msGas = Date.now() - tGasStart;
        ctx.resText = text;
        if (ttl && cacheKey && isCacheable_(text)) {
          try { await cachePut(cacheKey, text, ttl); } catch (e) {}
        }
        return finish_(ctx, new Response(text, { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } }));
      }
      if (attempt < ECHO_TRIES - 1) await sleep(100 * (attempt + 1));
    }

    const text = await echoRes.text();
    ctx.msGas = Date.now() - tGasStart;
    ctx.resText = text;
    ctx.errKind = 'gas_echo_http_' + echoRes.status;
    return finish_(ctx, new Response(text, {
      status: echoRes.status,
      headers: { 'Content-Type': echoRes.headers.get('content-type') || 'application/json', 'Cache-Control': 'no-store' }
    }));
  } catch (outerErr) {
    /* Instrumentation must never turn into an application error. */
    try { ctx.errKind = 'perf_wrapper_error'; ctx.msGas = Date.now() - tGasStart; } catch (e) {}
    throw outerErr;
  }
}
