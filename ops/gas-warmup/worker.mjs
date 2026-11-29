const CRON = '*/5 0-15 * * *';
const MAX_RESPONSE_BYTES = 4096;

function pingUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('GAS warm-up configuration invalid'); }
  if (url.protocol !== 'https:' || url.hostname !== 'script.google.com' || url.port ||
      url.username || url.password || !/^\/macros\/s\/[a-zA-Z0-9_-]+\/exec$/.test(url.pathname)) {
    throw new Error('GAS warm-up configuration invalid');
  }
  url.searchParams.set('ping', '1');
  return url.toString();
}

async function readPing(response) {
  if (!response.ok || !(response.headers.get('content-type') || '').toLowerCase().includes('application/json') || !response.body) {
    if (response.body) await response.body.cancel();
    throw new Error('GAS warm-up invalid response');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) throw new Error('GAS warm-up response too large');
      text += decoder.decode(part.value, { stream: true });
    }
    text += decoder.decode();
    const data = JSON.parse(text);
    if (!data || data.ok !== true || !Number.isFinite(data.pong)) throw new Error('GAS warm-up invalid response');
  } finally {
    await reader.cancel();
  }
}

export default {
  async scheduled(event, env) {
    const time = new Date(event.scheduledTime);
    if (event.cron !== CRON || !Number.isFinite(time.getTime()) || time.getUTCHours() > 15) return;
    const url = pingUrl(env.GAS_EXEC_URL);
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ fn: 'ping', args: [] }),
        redirect: 'follow',
        signal: AbortSignal.timeout(8000),
      });
      await readPing(response);
    } catch {
      // Never include the deployment URL or upstream response in logs.
      throw new Error('GAS warm-up request failed');
    }
  },
};
