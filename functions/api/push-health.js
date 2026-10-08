/* /api/push-health — lightweight health check for push secret sync.
   Validates Bearer auth against PUSH_SHARED_SECRET. Never returns the secret.
   GET: returns ok status. POST: same (for flexibility). */

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });

export async function onRequest({ request, env }) {
  if (!env.PUSH_SHARED_SECRET || request.headers.get('authorization') !== 'Bearer ' + env.PUSH_SHARED_SECRET) {
    return json({ ok: false, error: 'Unauthorized' }, 401);
  }
  return json({ ok: true, status: 'healthy' });
}
