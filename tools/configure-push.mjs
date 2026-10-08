/* One-time GAS push configuration.
   Logs in as Administrator via /api/rpc, then writes the push settings:
     push_enabled=true, push_worker_url, push_shared_secret, push_vapid_public_key
   Reads the worker URL (pages dev) from --url, the shared secret from the local
   pages_secrets.json, and the VAPID public key from push-config.json.
   Usage: node tools/configure-push.mjs --url https://feast-attendance.pages.dev
   Then run setupPushTriggers() once from the Apps Script editor. */
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const urlArg = process.argv.find((a) => a.startsWith('--url='));
const workerUrl = urlArg ? urlArg.slice('--url='.length) : 'https://feast-attendance.pages.dev';

const pushConfig = JSON.parse(readFileSync(join(root, 'push-config.json'), 'utf8'));
const secretsPath = join(process.env.TEMP || process.env.TMP || '/tmp', 'opencode', 'pages_secrets.json');
const secrets = JSON.parse(readFileSync(secretsPath, 'utf8'));

async function rpc(fn, args) {
  const res = await fetch(workerUrl + '/api/rpc', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fn, args })
  });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.json();
}

const rl = createInterface({ input: stdin, output: stdout });
async function ask(question) {
  return rl.question(question);
}

try {
  let username = process.env.FAS_ADMIN_USER || '';
  let password = process.env.FAS_ADMIN_PASS || '';
  if (!username) username = (await ask('Admin username: ')).trim();
  if (!password) {
    console.log('(hint: set env FAS_ADMIN_PASS agar password tidak tampil)');
    password = await ask('Admin password: ');
  }
  const login = await rpc('login', [username, password.trim()]);
  if (!login.ok) { console.error('Login gagal: ' + (login.error || '?')); process.exit(1); }
  const token = login.result && login.result.token;
  if (!token) { console.error('Login gagal: token kosong.'); process.exit(1); }
  console.log('Login OK (' + login.result.username + ', ' + login.result.role + ')');
  if (login.result.role !== 'Administrator') { console.error('Role bukan Administrator.'); process.exit(1); }

  const patch = {
    push_enabled: 'true',
    push_worker_url: workerUrl,
    push_shared_secret: secrets.PUSH_SHARED_SECRET,
    push_vapid_public_key: pushConfig.vapidPublicKey
  };
  const res = await rpc('updateSettings', [token, patch]);
  if (!res.ok) { console.error('updateSettings gagal: ' + (res.error || '?')); process.exit(1); }
  console.log('updateSettings OK');
  console.log('  push_enabled       = true');
  console.log('  push_worker_url    = ' + workerUrl);
  console.log('  push_shared_secret = <set> (' + secrets.PUSH_SHARED_SECRET.length + ' chars)');
  console.log('  push_vapid_public_key = <set> (' + patch.push_vapid_public_key.length + ' chars)');
  console.log('');
  console.log('SELANJUTNYA: buka Apps Script editor, jalankan sekali:');
  console.log('  setupPushTriggers()');
  console.log('(membuat time-based trigger reminder check-in setiap 15 menit).');
} finally {
  rl.close();
}
