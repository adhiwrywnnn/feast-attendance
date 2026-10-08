import { encryptPush } from '../_lib/webpush.mjs';

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });

export async function onRequestPost({ request, env }) {
  if (!env.PUSH_SHARED_SECRET || request.headers.get('authorization') !== 'Bearer ' + env.PUSH_SHARED_SECRET) {
    return json({ ok: false, error: 'Unauthorized' }, 401);
  }

  let body;
  try { body = await request.json(); } catch (e) { return json({ ok: false, error: 'bad json' }, 400); }

  const subs = Array.isArray(body.subscriptions) ? body.subscriptions : [];
  if (!subs.length) return json({ ok: true, sent: 0, total: 0 });

  const payload = JSON.stringify({
    title: body.title || 'Feast Attendance',
    body: body.body || '',
    route: body.route || 'dashboard',
    tag: body.tag || 'feast',
    icon: body.icon || './icons/icon-192.png'
  });
  const payloadBytes = new TextEncoder().encode(payload);

  const results = [];
  for (const sub of subs) {
    if (!sub || !sub.endpoint || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) {
      results.push({ endpoint: sub && sub.endpoint, ok: false, error: 'invalid subscription' });
      continue;
    }
    try {
      const { record, headers } = await encryptPush(env, sub, payloadBytes);
      const res = await fetch(sub.endpoint, { method: 'POST', headers, body: record });
      results.push({
        endpoint: sub.endpoint,
        ok: res.status >= 200 && res.status < 300,
        status: res.status,
        expired: res.status === 404 || res.status === 410
      });
    } catch (err) {
      results.push({ endpoint: sub.endpoint, ok: false, error: err && err.message ? err.message : 'push failed' });
    }
  }

  const sent = results.filter((r) => r.ok).length;
  const expired = results.filter((r) => r.expired).map((r) => r.endpoint);
  return json({ ok: true, sent, total: subs.length, expired });
}
