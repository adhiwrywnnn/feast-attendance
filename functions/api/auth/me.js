import { cookieValue, SESSION_COOKIE, publicProfile } from '../../_lib/browser-auth.mjs';
import { callGasRpc_, DEFAULT_GAS } from './login.js';

export async function onRequestPost({ request, env }) {
  const token = cookieValue(request, SESSION_COOKIE);
  if (!token || token.startsWith('edge.')) return Response.json({ ok: false, error: 'Sesi tidak valid. Silakan login ulang.' }, { status: 401, headers: { 'Cache-Control': 'no-store' } });
  const gas = await callGasRpc_(env.GAS_EXEC_URL || DEFAULT_GAS, 'sessionInfo', [token]);
  let data;
  try { data = JSON.parse(gas.text); } catch { return Response.json({ ok: false, error: 'Backend tidak tersedia.' }, { status: 502, headers: { 'Cache-Control': 'no-store' } }); }
  if (gas.status !== 200 || !data || data.ok !== true || !data.result) {
    return Response.json({ ok: false, error: data?.error || 'Backend tidak tersedia.' }, { status: gas.status === 200 ? 200 : 502, headers: { 'Cache-Control': 'no-store' } });
  }
  return Response.json({ ok: true, result: publicProfile(data.result) }, { headers: { 'Cache-Control': 'no-store' } });
}
