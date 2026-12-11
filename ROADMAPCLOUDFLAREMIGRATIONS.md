# Roadmap Migrasi Penuh ke Cloudflare

> Status: **rencana saja**. Dokumen ini tidak mengubah kode, konfigurasi Cloudflare, Google Sheets, Google Drive, maupun deployment produksi.
>
> Target: memindahkan backend dan penyimpanan aplikasi Feast Attendance dari Google Apps Script, Google Sheets, dan Google Drive ke Cloudflare, sambil mempertahankan pengalaman pengguna dan meminimalkan gangguan aplikasi yang sedang berjalan.

## Ringkasan keputusan

Migrasi ini **feasible** dengan target arsitektur berikut:

| Kebutuhan | Target Cloudflare | Peran |
|---|---|---|
| Frontend PWA | Pages atau Worker Static Assets | Menyajikan SPA, manifest, service worker, font, dan aset statis |
| API dan business logic | Workers | Autentikasi, RBAC, absensi, roster, request, payroll, laporan, dan admin |
| Data relasional | D1 | Sumber data utama untuk seluruh entitas bisnis |
| File privat | R2 | Selfie, foto profil, surat dokter, logo, tanda tangan, dan font slip |
| Cache non-otoritatif | Cache API / KV | Cache master data dan respons baca; bukan sumber data utama |
| Penjadwalan | Worker Cron | Auto-fill absensi, pengingat check-in/out, dan retensi file |
| Pekerjaan asinkron | Queues | Pengiriman Web Push, pembersihan file, dan pekerjaan yang dapat diulang |
| Observabilitas | Workers Logs / Analytics | Log terstruktur, metrik API, alarm operasional, dan audit teknis |

Hal yang tidak termasuk dalam arti “tanpa Google”:

- Browser Web Push dapat tetap menggunakan endpoint yang dipilih browser, misalnya FCM pada Chrome. Tidak ada Firebase SDK di aplikasi, tetapi endpoint push adalah bagian dari platform browser.
- Reverse geocoding pada Worker migrasi memakai Google Maps. Jalur legacy
  produksi masih memakai Nominatim sampai cutover yang disetujui; secret,
  quota, timeout, dan fallback Google harus diverifikasi di staging.
- Font dan library yang kini dimuat dari CDN/Google Fonts perlu dibundle sebagai aset lokal bila targetnya tidak ada request runtime ke pihak ketiga.

## Kondisi aplikasi saat ini

- Frontend PWA sudah di-host pada Cloudflare Pages.
- `functions/api/rpc.js` masih merupakan bridge Cloudflare ke Google Apps Script.
- Sekitar 20 file `.gs` (±5.700 baris) berisi backend, mencakup lebih dari 80 operasi RPC yang diizinkan oleh `Code.gs`.
- Google Sheets menjadi sumber data untuk 17 kelompok data bisnis.
- Google Drive menyimpan file privat: foto profil, selfie absensi, surat dokter, dan aset payroll.
- Trigger Apps Script menangani auto-fill absensi, warm-up cache, serta reminder push.
- Hanya ada pengujian otomatis untuk enkripsi Web Push; belum ada rangkaian regression/E2E menyeluruh.

Rincian struktur target ada di [Architecture & Folder Plan](docs/cloudflare-migration/01-architecture-and-folders.md). Model data dan pemetaan Sheets ada di [Data Model Plan](docs/cloudflare-migration/02-data-model.md). Strategi pengujian, cutover, dan rollback ada di [Cutover & Validation Plan](docs/cloudflare-migration/03-cutover-and-validation.md).

## Prinsip migrasi

1. **Aplikasi produksi tidak menjadi tempat eksperimen.** Seluruh pengembangan dilakukan di environment development dan staging terpisah.
2. **Google tetap menjadi source of truth hingga cutover final.** D1 tidak menerima penulisan produksi sebelum fase cutover.
3. **Jangan dual-write permanen.** Dua database aktif untuk absensi/payroll/cuti berisiko membuat data berbeda. Sinkronisasi hanya digunakan untuk salinan, verifikasi, atau rollback yang direncanakan.
4. **Kontrak UI dipertahankan terlebih dahulu.** Payload RPC saat ini dapat dipertahankan pada fase awal agar migrasi backend tidak sekaligus menjadi redesign frontend.
5. **Setiap mutasi harus atomik dan idempoten.** Approval request, pengurangan cuti, roster, absensi, dan job terjadwal wajib aman dari retry/dobel klik.
6. **File bersifat privat secara default.** R2 tidak dibuat public; akses file selalu melalui otorisasi aplikasi atau URL sementara terbatas.
7. **Cutover kecil dan dapat diverifikasi.** Pengguna hanya mengalami window read-only singkat, bukan perpindahan data berhari-hari.

## Fase dan estimasi

Estimasi ini mengasumsikan satu full-stack developer berpengalaman, keputusan bisnis tersedia tepat waktu, volume data normal untuk operasional restoran, dan feature parity diperlukan.

| Fase | Nama | Estimasi | Aplikasi produksi | Hasil akhir |
|---|---|---:|---|---|
| 0 | Discovery & baseline | 3–5 hari kerja | Tidak berubah | Inventaris data, volume, kebutuhan retensi, dan acceptance criteria |
| 1 | Fondasi Cloudflare | 4–6 hari kerja | Tidak berubah | Environment dev/staging/prod, D1 kosong, R2 private, observabilitas |
| 2 | Schema & migrasi data uji | 4–6 hari kerja | Read-only terhadap Google | Schema D1 terversi, importer uji, manifest file, hasil rekonsiliasi pertama |
| 3 | Auth, RBAC, dan API framework | 4–6 hari kerja | Tidak berubah | Session baru, permission layer, error/trace standard, compatibility API |
| 4 | Modul operasional inti | 10–14 hari kerja | Tidak berubah | Employee, roster, attendance, request, leave, audit, announcements |
| 5 | Payroll, laporan, file, dan push | 6–9 hari kerja | Tidak berubah | Payroll/report parity, R2 flow, PDF payload, queue push, cron |
| 6 | Integrasi frontend & pengujian | 6–9 hari kerja | Tidak berubah | Staging end-to-end, contract/regression/security tests, shadow comparison |
| 7 | Migrasi final & cutover | 2–3 hari kerja | Read-only ±10–15 menit pada hari H | D1/R2 sebagai source of truth, API Worker aktif |
| 8 | Hypercare & dekomisioning | 20–30 hari kalender | Berjalan normal | Monitoring, perbaikan cepat, arsip Google read-only, keputusan penutupan |

Total pengerjaan sebelum hypercare: **39–58 hari kerja**, atau kira-kira **8–12 minggu**. Dengan dua developer dan QA, fase 3–6 dapat berjalan paralel sebagian sehingga kalender dapat turun menjadi sekitar 5–7 minggu; fase cutover tetap berurutan.

## Fase 0 — Discovery & baseline

### Tujuan

Mendapatkan fakta yang diperlukan sebelum desain final: ukuran data, pola penggunaan, file yang perlu dipindah, batas retensi, serta hasil bisnis yang wajib identik.

### Aktivitas perencanaan

- Inventaris jumlah baris dan ukuran setiap sheet, terutama `Attendance`, `Requests`, `Payslips`, `AuditLog`, dan `PushSubscriptions`.
- Inventaris Google Drive: jumlah file, total byte, file aktif vs arsip, serta referensi file yang hilang/orphan.
- Tetapkan definisi “full Cloudflare”: apakah hanya menghapus GAS/Sheets/Drive
  atau juga menghapus Google Fonts/CDN/Nominatim dari jalur legacy.
- Retention selfie/GPS, surat dokter, audit, legal hold, roster, dan payroll
  sudah dicatat di `docs/cloudflare-migration/08-policy-decisions.md`; detail
  arsip audit, akses GPS penuh, maker-checker payroll, dan konfigurasi Google
  Maps tetap menjadi gate sebelum modul terkait diaktifkan.
- Tetapkan RPO/RTO, jam cutover yang aman, dan penanggung jawab UAT.
- Dokumentasikan seluruh fitur dan hak akses per role: Administrator, Manager, Payroll, Employee.
- Definisikan contoh data untuk uji penerimaan: shift overnight, telat, koreksi absensi, sick leave, tukar shift, perubahan password, payroll multi-komponen, dan notifikasi push.

### Deliverable

- Data inventory dan ukuran aktual.
- Daftar fitur wajib/paritas, fitur opsional, serta fitur yang boleh dihentikan.
- Acceptance checklist yang disetujui pemilik bisnis.
- Keputusan lokasi data dan akun Cloudflare yang menjadi pemilik resource.

### Exit criteria

- Tidak ada entitas data/file yang belum memiliki pemilik atau retention policy.
- Semua pihak setuju bahwa Google adalah source of truth sampai cutover.

## Fase 1 — Fondasi Cloudflare

### Tujuan

Membuat landasan terpisah dari produksi, tanpa mengalihkan traffic aplikasi aktif.

### Aktivitas

- Buat environment `development`, `staging`, dan `production` dengan resource yang tidak berbagi database/bucket.
- Buat D1 untuk setiap environment dan tetapkan proses migration versioned.
- Buat bucket R2 privat terpisah untuk file aplikasi dan bucket/ruang karantina bila diperlukan.
- Siapkan binding Worker: D1, R2, Queue producer/consumer, KV opsional, dan secret.
- Tentukan custom domain/staging domain tanpa mengganggu domain aplikasi sekarang.
- Siapkan log terstruktur, request ID, alarm error rate, monitoring database, dan log audit aplikasi.
- Tentukan kebijakan secret: tidak ada secret di repository, rotasi VAPID dan API key terdokumentasi.

### Guardrail

- Tidak membuat D1/R2 production baru sebagai target frontend produksi.
- Tidak menghapus atau mengubah `GAS_EXEC_URL`, deployment GAS, Google Sheets, atau folder Drive.

### Exit criteria

- Semua environment dapat diakses hanya oleh pihak yang sesuai.
- Resource staging kosong tetapi sudah memiliki schema dasar dan monitoring.

## Fase 2 — Schema & migrasi data uji

### Tujuan

Mengonversi struktur spreadsheet menjadi model relasional yang dapat dipakai Worker, lalu membuktikan bahwa data dapat dipindahkan dan dihitung ulang dengan benar.

### Aktivitas

- Finalisasi schema dan migration D1 berdasarkan dokumen model data.
- Rancang extractor sekali jalan dari setiap sheet ke format netral (CSV/JSON terkontrol).
- Rancang manifest mapping file Drive ID ke object key R2; belum menghapus file Drive.
- Migrasikan salinan data ke staging.
- Jalankan rekonsiliasi: jumlah data, primary key unik, foreign-key orphan, total payroll, saldo cuti, jumlah file, dan checksum/ukuran file.
- Catat anomali yang sudah ada di Google, misalnya tanggal yang tersimpan sebagai string/Date atau selfie tanpa check-in.

### Keputusan desain penting

- Roster tidak disalin sebagai tabel lebar. Ia dinormalisasi menjadi satu record per employee per tanggal.
- File tidak disimpan sebagai base64 di D1. D1 hanya menyimpan object key, metadata, ukuran, checksum, dan status retensi.
- ID bisnis lama dipertahankan untuk menjaga referensi historis serta mempermudah rekonsiliasi.

### Exit criteria

- Semua sheet memiliki mapping jelas ke D1.
- Dataset staging lulus rekonsiliasi yang disetujui.
- Tidak ada perubahan pada data Google sumber.

## Fase 3 — Auth, RBAC, dan API framework

### Tujuan

Menyiapkan keamanan dan kontrak dasar sebelum business logic dipindahkan.

### Aktivitas

- Rancang session berbasis cookie `HttpOnly`, `Secure`, dan `SameSite`, bukan token aplikasi yang diekspos ke JavaScript bila UI sudah siap beradaptasi.
- Sediakan jalur verifikasi hash legacy agar akun lama tidak terkunci, kemudian rehash dengan algoritme modern saat login sukses.
- Implementasikan pembatalan session setelah reset/ganti password dan audit keamanan.
- Pindahkan model role dan permission yang sudah ada ke satu sumber kebijakan di backend.
- Definisikan envelope respons, error code, pagination, request ID, validasi input, serta rate limit.
- Pertahankan compatibility adapter untuk bentuk panggilan frontend saat ini pada fase transisi.

### Exit criteria

- Matrix RBAC seluruh endpoint lulus review.
- Login, logout, perubahan password, reset password, dan pembatalan session lulus skenario keamanan.
- Tidak ada secret atau password hash tercatat pada log.

## Fase 4 — Modul operasional inti

### Urutan implementasi yang disarankan

1. Master data: users, employees, departments, positions, shifts, settings.
2. Roster: baca, set shift, import, publish, dan snapshot publish.
3. Attendance: check-in/out GPS, validasi radius, shift overnight, keterlambatan, selfie metadata, koreksi, dan histori.
4. Requests & leave: leave, sick leave, PH, overtime, correction, change shift, approval/reject, dan efek turunan.
5. Audit log dan announcements.

### Aturan yang wajib dipertahankan

- Satu employee hanya memiliki satu attendance record per tanggal kerja yang relevan.
- Check-in/out dan perubahan foto tidak boleh menciptakan record ganda pada retry.
- Approval request harus memakai satu transaksi D1 untuk request, leave balance, roster, dan attendance yang saling bergantung.
- Shift overnight dihitung berdasarkan tanggal shift, bukan hanya tanggal kalender check-out.
- Semua operasi admin dan perubahan sensitif menghasilkan audit log.

### Exit criteria

- Semua skenario UAT modul inti lulus di staging.
- Hasil attendance/leave/roster sampel identik dengan perhitungan sistem Google.

## Fase 5 — Payroll, laporan, file, push, dan job terjadwal

### Payroll dan laporan

- Pertahankan import Excel di browser bila cukup stabil; Worker menerima data tervalidasi, bukan melakukan parse Excel besar.
- Simpan komponen payroll dalam struktur relasional agar komponen dapat berkembang tanpa perubahan kolom yang rapuh.
- Gunakan generator PDF client-side yang sudah ada bila memenuhi kebutuhan; backend menyajikan data slip dan aset terotorisasi.
- Putuskan apakah PDF perlu disimpan sebagai artefak immutable di R2 atau cukup dibuat saat pengguna mengunduhnya.
- Bandingkan payroll published per periode: jumlah employee, gross, deductions, dan net harus tepat.

### File R2

- Buat alur upload privat dengan validasi MIME, ukuran, ownership, checksum, dan object key terprediksi.
- Pisahkan prefix untuk profile, selfie, medical attachment, dan payroll assets.
- Terapkan retention/cleanup melalui job idempoten, bukan penghapusan ad-hoc dari frontend.

### Push dan scheduler

- Pindahkan pengirim Web Push yang sudah ada ke Worker utama/consumer Queue.
- Mutasi bisnis membuat event/outbox; consumer Queue mengirim push, mencatat hasil, dan membersihkan subscription expired.
- Gunakan Cron 15-menit untuk reminder, serta cron harian untuk auto-fill/retensi. Perhitungan bisnis tetap menggunakan zona `Asia/Makassar`, walaupun scheduler berjalan UTC.
- Simpan dedupe key di D1 agar retry tidak menghasilkan notifikasi ganda.

### Exit criteria

- Web Push retry dan subscription expired telah diuji.
- Job terjadwal aman bila dipanggil lebih dari sekali.
- Semua file penting hanya dapat dibaca oleh role/pemilik yang tepat.

## Fase 6 — Integrasi frontend & quality gate

### Tujuan

Menghubungkan SPA yang ada ke backend baru tanpa mengubah alur user secara drastis.

### Aktivitas

- Tambahkan mekanisme pemilihan backend khusus staging/feature flag; produksi tetap ke GAS.
- Uji seluruh halaman dengan backend Worker di staging.
- Buat test contract untuk seluruh operasi RPC yang dipakai frontend.
- Buat test integrasi untuk transaksi lintas modul dan test E2E untuk alur pengguna utama.
- Jalankan security review: authorization bypass, IDOR pada file, CSRF/cookie, rate limit, log PII, dan validasi upload.
- Jalankan load/performance check pada dashboard, attendance, roster, report, payroll publish, dan job reminder.

### Exit criteria

- Tidak ada bug blocker/high severity terbuka.
- UAT ditandatangani untuk setiap role.
- Monitoring dan prosedur insiden sudah diuji.

## Fase 7 — Migrasi final & cutover

Rincian lengkap tersedia di dokumen cutover. Ringkasannya:

1. Jadwalkan window dengan pemilik bisnis; publikasi pemberitahuan bila perlu.
2. Jalankan pre-flight backup Google Sheets/Drive dan backup D1 staging/production target.
3. Aktifkan read-only singkat untuk operasi tulis.
4. Ekspor delta terakhir, impor ke D1/R2, lalu jalankan rekonsiliasi otomatis.
5. Alihkan API production dari bridge GAS ke Worker native dengan endpoint stabil.
6. Jalankan smoke test per role sebelum membuka operasi tulis.
7. Pantau hypercare secara aktif.

### Aturan rollback

- Sebelum penulisan pertama di D1 production: routing dapat segera dikembalikan ke GAS.
- Sesudah penulisan pertama di D1: jangan melakukan rollback buta ke GAS karena data baru akan hilang. Gunakan prosedur rollback yang mencakup ekspor delta D1 atau perbaikan forward.
- Google dipertahankan read-only selama periode hypercare sebagai referensi/arsip, bukan database aktif kedua.

## Fase 8 — Hypercare & dekomisioning

### Hypercare

- Periode minimum 20–30 hari kalender atau hingga satu siklus payroll selesai.
- Pantau error rate, latency, job gagal, push delivery, akses R2 ilegal, dan anomali payroll.
- Jalankan rekonsiliasi harian attendance dan rekonsiliasi payroll saat periode diterbitkan.
- Simpan issue log dan keputusan perbaikan.

### Dekomisioning

- Hanya dilakukan setelah acceptance bisnis, backup tervalidasi, dan retention policy terpenuhi.
- Cabut secret Google dari Cloudflare setelah tidak dipakai.
- Nonaktifkan bridge Apps Script, lalu arsip project/Spreadsheet/Drive sesuai kebijakan perusahaan.
- Jangan menghapus data Google sebelum periode retensi dan prosedur pemulihan disetujui.

## Dependency dan keputusan yang dibutuhkan pemilik proyek

| Keputusan | Batas waktu ideal | Dampak bila tertunda |
|---|---|---|
| Definisi “full Cloudflare” dan layanan eksternal yang masih boleh | Fase 0 | Mengubah scope geocoding/font/push |
| Retensi selfie, dokumen sakit, dan payroll | Fase 0 | Mengubah biaya dan lifecycle R2 |
| Lokasi/jurisdiksi data dan kebutuhan compliance | Fase 0 | Mempengaruhi rancangan storage dan akses |
| Apakah PDF slip harus disimpan immutable | Fase 0–1 | Mengubah storage dan audit payroll |
| Jendela cutover dan toleransi login ulang | Fase 6 | Mempengaruhi rencana komunikasi dan rollback |
| Pemilik UAT per role | Fase 0 | Menghambat acceptance sebelum cutover |

## Definisi selesai

Migrasi dianggap selesai bila:

- Tidak ada request produksi aplikasi yang membutuhkan Apps Script, Sheets, atau Drive.
- D1 adalah satu-satunya source of truth untuk data bisnis.
- R2 menyimpan seluruh file aktif yang diperlukan dan seluruh aksesnya terotorisasi.
- Seluruh fitur wajib memenuhi acceptance criteria dan hasil payroll/attendance tervalidasi.
- Cron, Queue, monitoring, backup/export, incident runbook, dan retention policy berjalan.
- Google hanya tersisa sebagai arsip sampai masa retensi selesai atau telah didekomisioning secara resmi.
