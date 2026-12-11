# Prompt lanjutan — Approval gate deploy Pages Preview

> **Historical note - Phase 27W:** This document preserves instructions
> and context from an earlier phase. The dist/ deployment command refers
> to the legacy frontend artifact, not the React apps/web/dist/ artifact.
> This document does not provide active authorization for deployment,
> migration, build, or other write operations.
> Historical instructions to update docs/respon-agents.md do not apply
> to the current gate. Follow the latest owner approval and the proposed
> React Preview procedure in apps/web/README.md.

Lanjutkan dari Fase 24 di `docs/respon-agents.md`. Artifact lokal sudah lolos verifier persisten, tetapi tidak ada approval deploy.

---

Anda adalah senior migration engineer untuk Feast Attendance System. Baca `AGENTS.md`, `README.md`, roadmap, dokumen migrasi 01–03, serta status handoff terbaru.

## Status dan batas

- `tools/validate-built-html.mjs dist/index.html` lulus: 11 inline script ter-parse dan blok builder berada sebelum penutup body struktural.
- `node --test tools/validate-built-html.test.mjs` lulus 5/5. `dist/index.html` tidak berubah saat diperiksa.
- Backup pre-build tetap tersedia di `C:\Users\NANA\AppData\Local\Temp\feast-attendance-phase22-dist-backup`; jangan ubah/hapus.
- `dist/index.html` berisi hasil build lokal dan dirty. Halaman Preview saat ini belum menerima artifact baru.
- Belum ada approval deploy. Persetujuan sebelumnya hanya mencakup backup/build lokal; tidak mencakup Pages deploy, login, UAT, atau data D1.
- Deployment dari root dapat mengunggah isi `functions/` termasuk middleware lokal, sehingga seluruh file yang akan terunggah harus di-review.

## Tujuan

Lakukan verifikasi read-only terkini dan siapkan approval gate untuk mengunggah hanya ke Pages project `feast-attendance`, Preview branch `test`. Berhenti setelah meminta approval eksplisit; jangan deploy pada tugas ini.

## Verifikasi sebelum approval gate

1. Periksa `git status` dan diff aktual `dist/` serta `functions/`. Identifikasi dengan tepat semua path lokal yang akan dikirim; jangan mengandalkan daftar lama jika berubah.
2. Verifikasi read-only bahwa target masih Pages project `feast-attendance`, branch produksi `main`, Preview branch `test`, Preview environment `test`, binding `API_STAGING` ke Worker `feast-api-test`, dan `/api/health` menunjukkan environment test. Jika target/binding tak dapat dipastikan, berhenti.
3. Jalankan verifier lokal yang read-only terhadap `dist/index.html` dan laporkan hasilnya. Jangan jalankan build.
4. Tinjau middleware/fungsi Pages yang akan ikut terunggah dan jelaskan dampak routing Preview. Jangan mengubah file.
5. Sajikan approval gate yang memuat:
   - daftar exact path dan ringkasan perubahan yang akan dipublikasikan ke branch `test`;
   - exact command yang diusulkan dari repository root:

     ```sh
     npx wrangler pages deploy dist --project-name feast-attendance --branch test
     ```

   - bahwa command dapat mengunggah `functions/` selain `dist/`;
   - pemeriksaan post-deploy yang hanya memeriksa branch `test`, hash aset, dan health test;
   - rollback Preview yang memerlukan deployment pemulihan dari snapshot `dist/` dan `functions/`, serta fakta bahwa rollback tidak memulihkan/menghapus data D1;
   - konfirmasi bahwa production, branch `main`, Worker, D1, GAS, Sheets, Drive, secret, dan domain production tidak disentuh.
6. Minta user menyetujui target dan command deploy secara eksplisit. Jangan menganggap diam, approval build, atau approval tahap terdahulu sebagai izin deploy.

## Larangan

- Jangan menjalankan `wrangler pages deploy`, deploy Worker, build, atau command yang mengubah remote state.
- Jangan login, RPC, attendance mutation, D1 write, cleanup, atau mengulang validator positif.
- Jangan mengedit `dist/`, source, middleware, konfigurasi, atau backup.
- Jangan mengakses production/GAS/Google atau mengubah secret/routing/domain.
- Jangan membuat commit dan jangan membuang perubahan lokal.

## Handoff

Catat temuan read-only dan status gate sebagai belum disetujui. Perbarui `docs/respon-agents.md` hanya dengan verifikasi yang benar-benar dilakukan. Berhenti menunggu approval; deployment dan login/UAT harus menjadi tugas terpisah setelah gate ini.

---
