/* POST /api/auth/sync
   Protected edge-auth bootstrap: pulls active GAS users via the shared edge
   secret and seeds AUTH_KV with their existing GAS password hashes. Response
   never includes user rows or hashes. */

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

const DEFAULT_GAS =
  'https://script.google.com/macros/s/AKfycbxExJga4MyraK-V5m90BvOU3Z6nNu9PG8-Fk1ny93pg_G6V7oXDuInDGGNFzl-XzO5e/exec';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const POST_TRIES = 3;
const ECHO_TRIES = 3;
const AUTH_CACHE_TTL_SEC = 60 * 60;

function bearer_(request) {
  const h = request.headers.get('authorization') || '';
  const m = /^Bearer\s+(.+)$/i.exec(h);
  return m ? String(m[1] || '').trim() : '';
}

function edgeSecret_(env) {
  return String(env.EDGE_AUTH_SECRET || '').trim();
}

async function callGasRpc_(gasUrl, fn, args) {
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
      return { status: 502, text: JSON.stringify({ ok: false, error: 'GAS unreachable' }) };
    }
    if (res.status !== 302 && res.status >= 500 && attempt < POST_TRIES - 1) {
      await sleep(100 * (attempt + 1));
      continue;
    }
    break;
  }

  if (res.status !== 302) return { status: res.status, text: await res.text() };

  const loc = res.headers.get('location');
  if (!loc) return { status: 502, text: JSON.stringify({ ok: false, error: 'GAS redirect tanpa lokasi' }) };
  const echoUrl = new URL(loc, gasUrl).toString();

  let echoRes = null;
  for (let attempt = 0; attempt < ECHO_TRIES; attempt++) {
    try {
      echoRes = await fetch(echoUrl, { method: 'GET', redirect: 'follow' });
    } catch (e) {
      if (attempt < ECHO_TRIES - 1) { await sleep(100 * (attempt + 1)); continue; }
      return { status: 502, text: JSON.stringify({ ok: false, error: 'GAS echo unreachable' }) };
    }
    if (echoRes.ok) return { status: 200, text: await echoRes.text() };
    if (attempt < ECHO_TRIES - 1) await sleep(100 * (attempt + 1));
  }
  return { status: echoRes.status, text: await echoRes.text() };
}

export async function onRequestPost({ request, env }) {
  const edgeSecret = edgeSecret_(env);
  if (!env.AUTH_KV || !edgeSecret) return json({ ok: false, error: 'Edge auth belum dikonfigurasi.' }, 503);
  var bearer = bearer_(request);
  if (bearer !== edgeSecret) {
    return json({ ok: false, error: 'Unauthorized' }, 401);
  }

  const gas = await callGasRpc_(env.GAS_EXEC_URL || DEFAULT_GAS, 'exportEdgeAuthUsers', [edgeSecret]);
  let data;
  try { data = JSON.parse(gas.text); } catch (e) { data = null; }
  if (gas.status !== 200 || !data || data.ok !== true || !Array.isArray(data.result)) {
    return json({ ok: false, error: 'GAS export gagal.' }, 502);
  }

  let count = 0;
  for (const u of data.result) {
    const username = String(u.username || '').toLowerCase();
    if (!username || !u.passwordHash || !u.salt) continue;
    await env.AUTH_KV.put('user:' + username, JSON.stringify({
      mode: 'gas-sha256i',
      username,
      active: u.active === undefined ? null : u.active === true,
      salt: String(u.salt || ''),
      gasHash: String(u.passwordHash || ''),
      pv: String(u.pv || '0'),
      profile: {
        username,
        fullName: String(u.fullName || username),
        role: String(u.role || 'Employee'),
        department: String(u.department || ''),
        employeeId: String(u.employeeId || '')
      },
      cachedAt: Date.now()
    }), { expirationTtl: AUTH_CACHE_TTL_SEC });
    count++;
  }

  return json({ ok: true, synced: count });
}
