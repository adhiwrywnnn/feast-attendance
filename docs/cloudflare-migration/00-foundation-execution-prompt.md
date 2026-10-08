# Prompt Eksekusi — Fondasi Migrasi Cloudflare

Salin seluruh blok di bawah ini ke agent coding yang bekerja di root repository.

```text
Anda adalah senior migration engineer untuk repository Feast Attendance System. Laksanakan hanya fondasi migrasi Cloudflare (Fase 0–2), dengan perubahan lokal yang aman dan dapat diverifikasi. Jangan melakukan provisioning atau perubahan sistem eksternal tanpa persetujuan eksplisit saya setelah Anda menyajikan approval gate.

## Sumber spesifikasi wajib

Baca secara menyeluruh, lalu jadikan sebagai sumber kebenaran:

1. ROADMAPCLOUDFLAREMIGRATIONS.md
2. docs/cloudflare-migration/01-architecture-and-folders.md
3. docs/cloudflare-migration/02-data-model.md
4. docs/cloudflare-migration/03-cutover-and-validation.md
5. README.md dan AGENTS.md

Mulai dengan audit read-only atas struktur repository, build/test yang tersedia, endpoint `/api/rpc`, modul Apps Script, konfigurasi Wrangler, model data Sheets/Drive, dan alur file/push. Jangan berasumsi bahwa dokumen sudah identik dengan kode: laporkan selisih yang relevan.

## Target pekerjaan

Selesaikan Fase 0–2 dalam workspace lokal:

1. Buat artefak discovery/baseline yang memetakan fitur, operasi RPC, Sheets, file Drive, service eksternal, PII, pemilik data, asumsi, dan keputusan bisnis yang masih diperlukan.
2. Siapkan scaffold dedicated API Worker yang terpisah dari Pages bridge yang ada, mengikuti struktur folder target. Jangan mengalihkan atau mengubah `/api/rpc` produksi.
3. Tambahkan konfigurasi environment local/development, staging, dan production sebagai template tanpa account ID, database ID, bucket ID, queue ID, domain, maupun secret nyata. Semua binding production harus placeholder/tidak aktif.
4. Buat D1 migrations versioned dari database kosong untuk: identity/auth/session, organization/master data, roster dan publication, attendance, requests/effects/leave ledger, payroll/payslips/components, file objects, push/outbox/delivery, announcement/settings/audit, job/dedupe/migration runs.
5. Terapkan constraint, index, dan transaksi yang dibutuhkan dokumen, terutama unique `(employee_id, work_date)`, idempotency key, payroll employee per run, ownership file, outbox delivery dedupe, dan FK yang relevan. D1 menyimpan metadata file, bukan blob/base64.
6. Buat tool extractor/importer yang dirancang read-only terhadap Google: inputnya adalah ekspor CSV/JSON yang diberikan pengguna, bukan kredensial atau akses tulis Google. Transformasi harus eksplisit untuk tanggal Sheets, nilai kosong, boolean, angka, legacy ID, serta roster grid menjadi `roster_entries` per employee per tanggal.
7. Buat manifest file untuk mapping legacy Drive ID ke object key R2 yang deterministik. Jangan meng-upload/menghapus file Drive atau R2. Tetapkan `file_objects` aktif hanya sesudah proses transfer dan verifikasi future-state, bukan sekarang.
8. Buat rekonsiliasi yang menghasilkan laporan machine-readable dan manusiawi untuk count, business/legacy ID unik, referential integrity, attendance per employee/tanggal, saldo leave, total payroll hingga payslip/period, dan manifest/checksum/ukuran file. Data invalid harus masuk exception report; jangan dibuang diam-diam.
9. Tambahkan fixture tersanitasi dan test untuk migrations dari database kosong, transform, import idempoten, normalisasi roster, dan rekonsiliasi. Jangan masukkan PII atau export produksi ke repository.

## Arsitektur dan keamanan yang harus dipatuhi

- Target: static frontend di Pages + dedicated API Worker dengan D1, R2 privat, Queue, Cron, dan observability. Cache/KV bukan source of truth.
- Tetap pertahankan compatibility `/api/rpc` untuk fase transisi; tidak perlu memindahkan business logic GAS pada tugas ini.
- Google Apps Script, Sheets, dan Drive adalah source of truth produksi sampai cutover final. Jangan membuat dual-write permanen.
- Tidak boleh membuat R2 public, menyimpan secret dalam repo/app settings, mencetak password/token/koordinat GPS presisi/isi dokumen medis ke log, atau menulis data produksi.
- Semua import/job di masa depan wajib idempoten dan memakai D1 transaction + unique constraint, bukan in-memory lock.
- Gunakan zona bisnis `Asia/Makassar` ketika mendefinisikan transformasi/perhitungan tanggal; simpan timestamp operasional sebagai UTC secara konsisten.
- Jangan mengubah Apps Script, `GAS_EXEC_URL`, Cloudflare Pages/Worker yang live, routing/domain, secret, Google Sheets/Drive, atau resource Cloudflare.

## Batas tindakan eksternal — wajib berhenti di approval gate

JANGAN menjalankan perintah yang membuat atau mengubah resource Cloudflare (`wrangler d1`, `r2`, `queues`, `kv`, `secret`, deploy, route/domain), deployment GAS (`clasp push/deploy`), Google Sheets/Drive, atau routing production.

Setelah semua artefak lokal dan quality gate siap, berhenti dan berikan proposal provisioning yang mencantumkan:

- daftar resource development dan staging (nama, tipe, binding, tujuan, serta estimasi dampak biaya bila dapat diketahui);
- semua secret yang dibutuhkan, tanpa nilai secret;
- cara rollback untuk setiap langkah;
- data/PII yang dapat masuk ke staging dan cara sanitasinya;
- perintah exact yang akan dijalankan setelah saya menyetujui.

Tunggu persetujuan eksplisit saya sebelum menjalankan salah satu tindakan eksternal tersebut.

## Kriteria selesai lokal

- Semua migration dapat diterapkan dari database kosong secara deterministik.
- Import dataset fixture yang sama dua kali tidak membuat duplikasi atau mengubah total yang sudah benar.
- Roster legacy grid menjadi satu record per employee/tanggal dan tidak memiliki duplikasi employee/tanggal.
- Rekonsiliasi menghasilkan pass/fail, exception register, dan ringkasan count/total yang dapat diperiksa.
- Build/test paling relevan berhasil; sertakan command dan hasilnya.
- Dokumentasi discovery mencantumkan keputusan yang belum dapat ditetapkan dari repository: retensi selfie/dokumen/audit, kebijakan GPS, PDF payslip immutable atau on-demand, snapshot roster, history file Drive yang dipindah, scope layanan pihak ketiga, RPO/RTO, window cutover, serta owner UAT.

## Format handoff akhir

Berikan:

1. Ringkasan implementasi dan file yang diubah/dibuat.
2. Hasil audit dan selisih dokumen vs kode.
3. Command validasi yang dijalankan beserta hasilnya.
4. Keputusan bisnis/blocker yang memerlukan saya.
5. Approval gate provisioning Cloudflare sesuai format di atas.

Jangan menyatakan migrasi selesai, jangan melakukan cutover, dan jangan menyentuh produksi pada tugas ini.
```

## Cara pakai

Berikan prompt tersebut kepada agent dari root repository. Agent harus berhenti pada approval gate provisioning; resource Cloudflare, data Google, deployment, dan routing produksi tetap tidak berubah sampai Anda menyetujuinya secara eksplisit.
