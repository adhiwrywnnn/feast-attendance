# Prompt Eksekusi — Deploy Preview dan Validasi Health/Auth/Shift

> **Historical note - Phase 27W:** This document preserves instructions
> and context from an earlier phase. The dist/ deployment command refers
> to the legacy frontend artifact, not the React apps/web/dist/ artifact.
> This document does not provide active authorization for deployment,
> migration, build, or other write operations.
> Historical instructions to update docs/respon-agents.md do not apply
> to the current gate. Follow the latest owner approval and the proposed
> React Preview procedure in apps/web/README.md.

Salin prompt di bawah ini ke agent coding dari root repository.

```text
Anda adalah senior migration engineer untuk Feast Attendance System. Berdasarkan laporan di `docs/respon-agents.md`, implementasi lokal Fase 3 dan RPC read-only `listShifts` sudah lulus pemeriksaan lokal, tetapi perbaikan health dan operasi shift belum dipasang pada Preview. Tugas Anda adalah memeriksa perubahan lokal, memperbarui deployment Preview `test` yang sudah ada, lalu menguji ulang Fase 3 dan RPC shift.

## Baca dan periksa

Baca `AGENTS.md`, `README.md`, roadmap, dokumen migrasi, `apps/api/README.md`, dan `docs/respon-agents.md`. Periksa kode/config aktual serta status git. Perlakukan laporan sebagai petunjuk, bukan pengganti pemeriksaan.

Preview yang dituju:

- Pages Preview: `https://test.feast-attendance.pages.dev`
- Worker test yang telah ada: `feast-api-test`
- Satu-satunya database test yang boleh ditulis: D1 `feast_api_test`

Jangan menganggap nama URL cukup untuk membuktikan environment. Verifikasi Worker, branch, service binding, dan binding D1 dari konfigurasi yang ada. Jangan mencetak ID resource atau secret ke laporan.

## Sebelum deploy

1. Pastikan perubahan lokal yang diperlukan tersedia dan pahami semua perubahan worktree. Jangan membuang, mereset, atau menyertakan perubahan yang tidak terkait.
2. Dari `apps/api`, jalankan `npm run check`. Jika gagal, perbaiki dan jalankan ulang.
3. Pastikan file config test lokal yang di-ignore, `wrangler.test.toml`, sudah ada dan menunjuk tepat ke D1 `feast_api_test`, dengan `workers_dev = false` serta tanpa production route.
4. Pastikan konfigurasi Pages Preview branch `test` memakai `FEAST_API_ENV=test` dan service binding `API_STAGING` yang menunjuk ke Worker `feast-api-test`. Pastikan tidak ada fallback ke GAS atau production.
5. Periksa status migration D1. Terapkan hanya migration yang memang belum diterapkan, hanya ke `feast_api_test`, tanpa reset/drop atau penghapusan data.
6. Sebelum mengunggah `dist`, periksa diff/build output yang akan dipublikasikan. Jika berisi perubahan lokal tidak terkait atau tidak dapat dipastikan aman, jangan deploy Pages; laporkan dan siapkan output Preview yang bersih tanpa mengubah atau membuang perubahan pengguna.

## Deploy Preview yang sudah ada

Jika semua pemeriksaan di atas lulus, deploy hanya ke environment test yang telah ada:

- Dari `apps/api`: `npx wrangler deploy --config wrangler.test.toml`
- Dari root repository, hanya jika middleware/routing Pages Preview perlu diperbarui: `npx wrangler pages deploy dist --project-name feast-attendance --branch test`

Jangan membuat Worker, D1, bucket, Queue, KV, domain, route, atau secret baru. Jangan deploy ke branch `main` atau project lain. Bila Worker test, binding, atau database tidak dapat diverifikasi sebagai resource non-production yang sudah ada, berhenti sebelum deploy dan laporkan blocker.

## Data uji sintetis

Gunakan hanya akun/fixture sintetis pada `feast_api_test`. Jalankan script validator yang ada bila perlu:

`node scripts/validate-preview-auth.mjs --confirm-test-d1=feast_api_test --allow-test-d1-write`

Jalankan dari `apps/api`. Script harus memverifikasi target sebelum menulis dan aman diulang. Jangan mengimpor kredensial, hash, identitas, atau data apa pun dari Google production. Jangan mencetak password, hash, cookie, token, atau secret.

## Uji ulang di Preview

Setelah deploy, uji URL Pages Preview tersebut dan pastikan request `/api/*` masuk ke Worker test melalui service binding. Jalankan kembali skenario berikut:

### Health

- `/api/health` adalah liveness: mengembalikan sukses saat Worker hidup walaupun R2/Queue belum dikonfigurasi.
- `/api/ready?scope=auth` menguji dependency yang dibutuhkan auth, termasuk D1 dan tabel auth.
- Pastikan dependency fitur yang belum dikonfigurasi ditandai dengan status yang jelas dan tidak membuat liveness gagal.
- Pastikan respons publik tidak membocorkan ID resource, secret, query, atau detail internal.

### Auth dan keamanan

- Login berhasil/gagal, cookie/session, expiry, logout, revocation, pergantian/reset password, CSRF, login throttling dan reset setelah expiry.
- Penolakan akses berdasarkan role dan pemeriksaan tidak adanya akses lintas akun.
- Compatibility `/api/rpc` untuk operasi auth yang didukung.
- Respons dan log tidak memuat credential atau data sensitif.

### Master data shift — langkah pertama Fase 4

- Verifikasi operasi `listShifts` dapat dibaca lewat `/api/rpc` setelah login.
- Pertahankan nama RPC, bentuk argumen, envelope, row shape, dan urutan yang kompatibel dengan implementasi GAS/frontend.
- Pastikan hasil berasal dari fixture D1 `feast_api_test`, termasuk baris aktif/nonaktif sesuai kontrak legacy.
- Pastikan akses tanpa session ditolak dan tidak ada operasi create/update/delete shift.
- Jangan lanjut ke roster, attendance, atau modul bisnis lainnya.

Gunakan test otomatis yang relevan, termasuk test preview middleware, auth, health, dan shifts. Catat command dan hasil aktual. Jangan menyatakan lulus jika ada skenario wajib gagal.

## Batas perubahan dan deployment

- `.gs` tetap di tempatnya sebagai sumber production; jangan pindahkan ke `legacy/`.
- Jangan mengubah production Pages/Worker, `main`, `GAS_EXEC_URL`, Apps Script, Google Sheets/Drive, production route/domain/secrets/resources, atau melakukan cutover.
- Jangan membuat dual-write GAS dan D1.
- Jangan mengubah konfigurasi atau resource staging milik agent lain selain deployment Preview `test` yang diverifikasi di atas.
- Jika diperlukan perubahan resource/config Cloudflare di luar deployment Worker test dan Pages branch `test`, berhenti dan laporkan langkah yang dibutuhkan.

## Handoff

Laporkan:

1. Bukti environment yang dideploy adalah Pages Preview branch `test` + Worker `feast-api-test` dan database `feast_api_test`.
2. Deployment yang dilakukan dan hasilnya, tanpa membocorkan resource ID atau secret.
3. Hasil test health, auth, RBAC/CSRF/rate limit, dan `listShifts` di Preview.
4. Test/build yang dijalankan beserta jumlah pass/fail.
5. Perubahan lokal yang dibuat selama perbaikan dan blocker yang tersisa.
6. Status kesiapan melanjutkan Fase 4. Jika validasi gagal, jangan mulai roster atau attendance.
```
