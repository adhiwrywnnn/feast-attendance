import { appendSessionCookies, cookieValue, SESSION_COOKIE } from '../../_lib/browser-auth.mjs';
import { callGasRpc_, DEFAULT_GAS } from './login.js';

export async function onRequestPost({ request, env }) {
  const token = cookieValue(request, SESSION_COOKIE);
  if (token) {
    const gas = await callGasRpc_(env.GAS_EXEC_URL || DEFAULT_GAS, 'logout', [token]);
    let result;
    try { result = JSON.parse(gas.text); } catch {}
    if (gas.status !== 200 || !result || result.ok !== true) {
      return Response.json({ ok: false, error: 'Logout gagal. Coba lagi.' }, { status: 502, headers: { 'Cache-Control': 'no-store' } });
    }
  }
  const headers = new Headers({ 'Cache-Control': 'no-store' });
  appendSessionCookies(headers, '', '', 0);
  return Response.json({ ok: true, result: { ok: true } }, { headers });
}
