# Prompt Eksekusi — Validasi Fase 3 di Preview dan Langkah Awal Fase 4

Salin prompt di bawah ini ke agent coding yang bekerja dari root repository.

```text
Anda adalah senior migration engineer untuk repository Feast Attendance System. Lanjutkan pekerjaan migrasi dengan urutan berikut: siapkan data uji sintetis, validasi Fase 3 pada Preview, perjelas health check, lalu—hanya jika auth lulus—mulai Fase 4 dengan operasi baca master data shift.

## Baca dan verifikasi kondisi awal

Baca `AGENTS.md`, `README.md`, roadmap, dan seluruh dokumen dalam `docs/cloudflare-migration/`, khususnya discovery Fase 0–2 dan prompt/hasil implementasi Fase 3.

Periksa kode aktual, konfigurasi Preview, binding Worker, migrations, test, dan status repo. Jangan menganggap URL Preview berarti database di belakangnya sudah benar.

Target Preview untuk pengujian:

`https://test.feast-attendance.pages.dev`

## Langkah 1 — Siapkan data uji

Siapkan akun dan data uji sintetis hanya di D1 `feast_api_test`.

- Verifikasi nama database yang diikat ke Worker Preview sebelum menulis.
- Jangan menulis ke database lain.
- Jangan mengimpor kredensial, hash password, username, email, maupun data Google production.
- Jangan memakai export Google production, meskipun sudah tersedia.
- Buat akun sintetis untuk role yang diperlukan oleh test RBAC. Gunakan credential khusus test dan simpan hanya hash di database.
- Seed harus aman dijalankan ulang dan tidak membuat record ganda.
- Jangan menghapus atau mereset data yang sudah ada sebelum memeriksa isinya.
- Jangan mencetak password, hash, session ID, cookie, token, atau secret ke log/laporan.
- Jika Preview tidak terhubung ke D1 `feast_api_test`, berhenti sebelum operasi tulis dan laporkan binding yang perlu diperbaiki. Jangan mengganti binding atau membuat resource tanpa persetujuan.

## Langkah 2 — Uji auth pada Preview

Jalankan alur berikut melalui Preview memakai akun sintetis:

1. Login berhasil dan gagal.
2. Cookie/session: atribut keamanan, session lookup, expiry, logout, dan pencabutan session.
3. CSRF untuk mutasi berbasis cookie.
4. Pembatasan percobaan login, termasuk expiry/reset pembatasan.
5. Perubahan atau reset password membatalkan session sesuai implementasi Fase 3.
6. Penolakan akses untuk role yang tidak berhak dan akses lintas akun.
7. Kontrak `/api/rpc` untuk operasi auth yang sudah didukung, termasuk respons sukses dan error.

Pastikan respons dan log tidak membocorkan credential atau detail sensitif. Jika ada kegagalan, tentukan apakah penyebabnya bug kode atau konfigurasi Preview. Perbaiki bug lokal dan ulangi test yang terdampak.

## Langkah 3 — Perjelas health check

Saat ini `/api/health` menghasilkan `503` karena R2, Queue, dan keputusan retensi belum tersedia. Rapikan semantiknya agar kondisi ini tidak dianggap sebagai kegagalan deploy pada validasi Fase 3.

Implementasikan serta dokumentasikan pemisahan berikut:

- **Liveness**: endpoint `/api/health` menjawab apakah Worker hidup dan dapat menerima request. Jangan membuat liveness gagal hanya karena dependency fitur yang belum dipakai belum dikonfigurasi.
- **Readiness**: sediakan pemeriksaan readiness yang menyebut dependency berdasarkan scope fitur. Untuk scope auth, periksa dependency yang benar-benar diperlukan oleh auth, termasuk D1. Tandai R2/Queue yang belum dikonfigurasi sebagai `not_configured` atau status setara, bukan sebagai kegagalan liveness.
- Berikan status gagal hanya jika dependency yang diwajibkan untuk scope yang diperiksa memang dikonfigurasi tetapi tidak sehat.
- Jangan bocorkan ID resource, secret, detail query, atau informasi internal dalam respons health publik.

Tambahkan test untuk liveness, readiness scope auth, dependency yang belum dikonfigurasi, dan dependency yang dikonfigurasi tetapi gagal.

## Langkah 4 — Mulai Fase 4 setelah auth lulus

Lanjutkan langkah ini hanya jika skenario auth di Preview lulus.

Pindahkan satu operasi baca kecil untuk master data shift ke Worker:

- Temukan operasi RPC yang benar di `Code.gs` dan pemanggilan frontend terkait. Pertahankan nama operasi serta bentuk request/response yang dipakai frontend melalui `/api/rpc`.
- Implementasikan pembacaan dari D1 melalui repository/service Worker dengan RBAC yang sesuai.
- Gunakan fixture sintetis di D1 `feast_api_test`.
- Operasi ini hanya baca. Jangan implementasikan create/update/delete shift.
- Tambahkan test unit/integrasi untuk respons kosong, daftar shift aktif, role yang berhak/tidak berhak, dan kompatibilitas payload RPC.
- Jangan lanjut ke roster, attendance, atau modul bisnis lainnya pada tugas ini.

Jika auth belum lulus, jangan mulai pemindahan shift; laporkan blocker dan hasil pengujian.

## Guardrail

- `.gs` tetap berada di tempatnya sebagai sumber production. Jangan pindahkan ke `legacy/`; folder tersebut hanya boleh dipakai setelah migrasi, validasi, dan cutover disetujui.
- Jangan melakukan cutover atau mengubah production routing, Pages/Worker production, `GAS_EXEC_URL`, Apps Script, Google Sheets/Drive, domain, secret, atau resource production.
- Jangan melakukan dual-write antara GAS dan D1.
- Jangan membuat atau mengubah resource Cloudflare maupun deployment Preview. Jika perubahan binding/deployment dibutuhkan, siapkan temuan dan langkah yang diperlukan lalu berhenti sebelum menjalankannya.
- Ikuti guardrail dalam `AGENTS.md`.

## Validasi dan handoff

Jalankan test Fase 3 yang relevan dan test baru untuk health serta operasi baca shift. Jalankan build yang relevan. Catat command dan hasil sebenarnya; jangan melaporkan test yang tidak dijalankan sebagai lulus.

Laporkan:

1. Bukti Preview menggunakan Worker non-production dan terikat ke D1 `feast_api_test`.
2. Ringkasan akun/fixture sintetis tanpa menyertakan password atau hash.
3. Hasil setiap alur auth dan health check.
4. RPC shift yang dipindahkan serta bukti kontrak kompatibel.
5. Test/build yang dijalankan beserta hasilnya.
6. Bug atau blocker yang tersisa.

Jangan menyatakan Fase 3 lulus jika salah satu test auth wajib gagal. Jangan lanjut ke roster atau attendance.
```
