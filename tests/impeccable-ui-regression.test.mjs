import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const root = new URL('../', import.meta.url);
const [index, core, routes, attendance, requests, admin, css, boot] = await Promise.all([
  'Index.html', 'js-core.html', 'js-routes.html', 'js-pages-a.html',
  'js-pages-b.html', 'js-pages-c.html', 'css.html', 'js-boot.html'
].map(file => readFile(new URL(file, root), 'utf8')));

test('shared status labels and tones stay localized and consistent', () => {
  assert.match(core, /const STATUS_LABEL = .*'On Time': 'Tepat waktu'.*Late: 'Terlambat'.*Incomplete: 'Belum lengkap'/);
  assert.match(core, /const STATUS_TONE = .*Incomplete: 'danger'.*Approved: 'success'.*Pending: 'warning'.*Rejected: 'danger'/);
  assert.match(requests, /function reportStatusBadge\(status\)\s*\{\s*return `<span class="badge badge-\$\{statusToneFor\(status\)\}">\$\{statusLabel\(status\)\}<\/span>`;/);
  assert.match(attendance, /statusLabel\('Valid'\)/);
});

test('approval and rejection confirmations identify the request and remain open on errors', () => {
  assert.match(core, /confirm\(\{ title, message, confirmLabel, danger, closeOnConfirm = true, onConfirm \}\)/);
  assert.match(core, /close: closeOnConfirm, onClick: onConfirm/);
  assert.match(requests, /title: 'Setujui pengajuan ini\?'[\s\S]*?closeOnConfirm: false[\s\S]*?RequestService\.approve\(request\.id\)[\s\S]*?\.catch\(err => \{ Toast\.show\('error', err\.message\); restore\(\); \}\)/);
  assert.match(requests, /title: 'Tolak pengajuan ini\?'[\s\S]*?id="request-rejection-reason"[\s\S]*?close: false[\s\S]*?RequestService\.reject\(request\.id, rejectionReason\)[\s\S]*?\.catch\(err => \{ Toast\.show\('error', err\.message\); restore\(\); \}\)/);
});

test('advanced administration controls are grouped and maintenance changes are confirmed', () => {
  assert.match(admin, /<details class="admin-settings-advanced">\s*<summary>Operasi lanjutan<\/summary>/);
  for (const id of ['btn-recalc-status', 'btn-repair-iso', 'btn-audit-att', 'btn-run-autofill', 'btn-backfill-run', 'btn-cleanup-selfies']) {
    assert.ok(admin.includes(`id="${id}"`), `advanced settings keep ${id}`);
  }
  assert.match(admin, /title: next \? 'Aktifkan mode pemeliharaan\?'[\s\S]*?closeOnConfirm: false[\s\S]*?AdminService\.updateSettings\(\{ maintenance_mode: next \}\)/);
});

test('navigation and login controls have accessible Indonesian labels', () => {
  assert.match(routes, /<button type="button" class="nav-item[\s\S]*?aria-current=/);
  assert.match(routes, /<button type="button" class="bn-item[\s\S]*?aria-label="\$\{r\.label\}"[\s\S]*?\$\{r\.mobileLabel \|\| r\.label\}/);
  assert.match(index, /<nav class="app-sidebar" id="app-sidebar" aria-label="Navigasi utama"><\/nav>/);
  assert.match(index, /<label for="f-password">Kata sandi/);
  assert.match(boot, /aria-label="Tampilkan kata sandi" title="Tampilkan kata sandi"/);
  assert.match(css, /\.attendance-actions \.btn\s*\{\s*min-height: 48px;/);
});
