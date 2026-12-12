# Fase 0-2: Discovery dan Baseline

> Status: baseline kerja lokal, read-only. Dokumen ini tidak mengambil data
> Google, tidak membuat resource Cloudflare, dan tidak mengubah traffic produksi.

## 1. Scope dan bukti

Baseline ini dibuat dari source repository, bukan dari export produksi.
Sumber yang diaudit:

- `README.md`, `AGENTS.md`, dan roadmap migrasi.
- `Config.gs`, `Code.gs`, service `.gs`, `functions/api/rpc.js`, dan partial PWA.
- Dokumen arsitektur, model data, dan cutover pada `docs/cloudflare-migration/`.
- Migration SQL dan test lokal di `apps/api/`.
- Tool read-only dan fixture sintetis di `ops/data-migration/` dan `packages/test-fixtures/`.

Belum ada ukuran live Spreadsheet/Drive. Angka produksi wajib berasal dari
export read-only yang diberi `source_digest`, waktu export, dan exception
register. Fixture pada repository hanya untuk test dan bukan baseline bisnis.

## 2. Runtime produksi saat ini

```text
Browser/PWA
  -> Cloudflare Pages
  -> functions/api/rpc.js
  -> POST GAS /exec, lalu GET URL echo 302
  -> Code.gs doPost/apiCall
  -> Google Sheets / Google Drive
```

Fakta kontrak yang harus dipertahankan selama transisi:

- `POST /api/rpc` menerima `{ fn, args }` dan mengembalikan `{ ok, result }`
  atau `{ ok: false, error }`.
- Batas body bridge adalah 6 MiB karena legacy mengirim data URI/base64.
- Semua fungsi selain login mengharapkan session token sebagai argumen pertama.
- `Code.gs` memiliki 88 fungsi pada `RPC_WHITELIST`; Worker foundation hanya
  memvalidasi nama dan mengembalikan `not implemented`, bukan memanggil GAS.
- Session-expired frontend mengenali `Sesi tidak valid` dan `Sesi kedaluwarsa`.
- Production masih menggunakan Pages bridge dan GAS sebagai source of truth.

Hazard legacy yang harus tetap dianggap boundary, bukan disalin ke desain baru:

- `functions/api/rpc.js` memiliki fallback URL GAS dan melakukan cache/rate-limit
  di edge sebelum GAS authorization berjalan.
- GAS web app bersifat anonymous URL; authorization utama berada di GAS session.
- `Setup.gs` bersifat destruktif dan tidak boleh dijalankan pada spreadsheet berisi data.
- Root `wrangler.toml` Pages memiliki binding KV production yang sudah ada; tidak
  dipakai oleh Worker migration foundation.

## 3. Inventaris data legacy

### Sheet yang didefinisikan di `Config.gs`

| Sumber | Isi | Target D1 |
|---|---|---|
| `Users` | username, hash/salt, role, employee, profile photo | `users`, `auth_credentials`, `sessions` |
| `Employees` | identitas, nomor, nama, kontak, status | `employees` |
| `Departments` | master department | `departments` |
| `Positions` | posisi dan department | `positions` |
| `ShiftMaster` | code, jam mulai/selesai, active | `shifts` |
| `Roster` | grid lebar `NAME`, `EMP ID`, kolom tanggal | `roster_entries` |
| `RosterMeta` | periode publish/status | `roster_publications` |
| `Attendance` | check-in/out, GPS, selfie, status | `attendance_records`, `attendance_events` |
| `Requests` | leave, sick, PH, overtime, correction, change shift | `requests`, `request_effects` |
| `LeaveBalance` | quota, used, adjusted per tahun | `leave_balances`, `leave_ledger` |
| `PayrollHistory` | run, periode, total, status | `payroll_runs` |
| `Payslips` | summary slip dan komponen payroll | `payslips`, `payslip_components` |
| `AuditLog` | actor, action, target, timestamp | `audit_events` |
| `Settings` | konfigurasi bisnis dan legacy secret keys | `app_settings` tanpa secret |
| `PushSubscriptions` | endpoint dan Web Push keys | `push_subscriptions`, outbox/delivery |
| `Announcements` | pengumuman dan audience | `announcements` |
| `AnnouncementReads` | read receipt | `announcement_reads` |

`ROSTER_ARCHIVE` tidak didefinisikan pada `Config.gs`, tetapi dibuat runtime
oleh `RosterService.gs`. Importer mengenalinya sebagai `RosterArchive` dan
menormalisasi menjadi entry roster biasa dengan provenance.

### RPC berdasarkan domain

- Auth/profile: `login`, `loginWithDashboard`, `edgeLogin`, `logout`, password,
  username, dan profile photo.
- Attendance: history, `checkIn`, `checkOut`, photo, status, auto-fill, repair,
  dan consistency audit.
- Employee/master: employees, departments, positions, shifts, settings.
- Roster: read, set/import shift, publish, today map.
- Requests/leave: create, pending, approve/reject, attachment, swap preview,
  leave balance/quota, dan request backfill.
- Payroll/report: import, publish, payslip, PDF/assets, components, report,
  analytics, dan payroll history.
- Administration/audit: users, reset password, audit log, cleanup, repair.
- Announcement/push: publish/read/delete announcement, subscription, health,
  test push, trigger inspection, dan push resend.

### Hak akses baseline

| Role | Akses legacy |
|---|---|
| Administrator | Semua menu, administration, audit, analytics |
| Manager | Dashboard, attendance, employees, roster, requests, approvals, payroll, reports, analytics, announcement |
| Payroll | Dashboard, attendance, employees, roster, requests, payroll, reports, announcement |
| Employee | Menu operasional; data personal dibatasi server-side |

Matrix ini disalin tanpa perubahan ke `apps/api/src/shared/legacy-constants.mjs`
dan diuji di `apps/api/tests/unit/security.test.mjs`. Ini parity baseline, bukan
keputusan final untuk endpoint domain baru.

## 4. PII, file, dan layanan eksternal

| Domain | Data sensitif | Aturan target |
|---|---|---|
| Auth | password hash, salt/KDF params, session | Pisahkan credential, jangan log/return |
| Employee/user | nama, nomor, email, telepon, foto profil | Akses berbasis role/ownership |
| Attendance | GPS presisi, akurasi, selfie, notes | Tidak masuk technical log; full GPS dan selfie expire 30 hari setelah akhir periode 26–25 |
| Sick leave | alasan dan surat dokter | Private R2; employee pemilik, Manager, Administrator, dan Payroll dapat membaca setelah approval; expire satu tahun |
| Payroll | gross, deduction, net, bank transfer, PDF | Integer cents di D1; data immutable, PDF dibuat on-demand, koreksi menjadi revision baru dengan approval |
| Push | endpoint, `p256dh`, auth key | Tidak log; endpoint hash untuk uniqueness |
| Settings | push secret, edge secret, URL | Secret Worker, tidak masuk `app_settings` |

Legacy Drive flow:

- profile photo, sick-leave attachment, dan selfie memakai folder dari Settings
  atau auto-create folder berdasarkan nama fallback;
- upload lama menerima data URI/base64;
- penggantian profile/attachment memindahkan file lama ke trash;
- selfie lama dibersihkan permanen saat periode baru, maksimum 500 file per run;
- payroll logo/signature/font/PDF assets juga dibaca dari Drive.

Target R2 memakai key tanpa nama/telepon/username, metadata D1 pada
`file_objects`, bucket private, dan state `pending_upload` sampai checksum/ukuran
diverifikasi. Tidak ada file yang di-upload atau dihapus oleh importer.

Layanan eksternal yang masih ada dan keputusan yang belum selesai:

- Google Apps Script/Sheets/Drive: source of truth sampai cutover.
- Browser Web Push endpoint, yang dapat memakai FCM sesuai browser; tidak ada
  Firebase SDK di aplikasi.
- Google Maps untuk reverse geocoding pada Worker migrasi; API key, quota,
  timeout, dan fallback masih harus dikonfigurasi per environment.
- Google Fonts/CDN pada frontend; bila target benar-benar tanpa pihak ketiga,
  asset harus dibundle lokal.

## 5. Trigger, cache, dan pekerjaan asinkron

- GAS auto-fill berjalan harian pada jam Settings, default sekitar 10:00, untuk
  code `OFF,EXOFF,DC,PH,AL,UPL,ON`; record dedupe per employee/date.
- Reminder check-in dan check-out berjalan setiap 15 menit; warm-up berjalan
  setiap 5 menit; legacy memakai marker PropertiesService.
- Selfie cleanup dipicu check-in pertama pada periode baru dan bersifat permanen.
- CacheService/PropertiesService digunakan untuk cache/master/session/marker;
  semuanya non-authoritative.
- Target mengganti marker tersebut dengan D1 `job_locks`, `job_dedupe`,
  transactional outbox, Queue retry, dan `notification_deliveries`.

Foundation saat ini menguji lock overlap, retry Queue, dedupe delivery, dan
retention/legal-hold selection berdasarkan policy yang sudah disetujui. Job
file/GPS dapat dijalankan hanya pada `development`, `local`, `test`, atau
`staging` dengan `ENABLE_RETENTION_JOBS=true`; production selalu ditolak oleh
guard. Job audit archive tetap tidak diaktifkan tanpa konfigurasi archive path.

## 6. Foundation yang sudah tersedia

| Area | Artefak | Status |
|---|---|---|
| D1 | `apps/api/migrations/0001` sampai `0013` | Schema lokal diterapkan dari kosong |
| Worker | `apps/api/src/index/` | Health, RPC envelope, job/queue entrypoint; belum dirouting |
| Policy | `src/policies/rbac.mjs`, `retention.mjs`, `legal-holds/` | Retensi selfie/GPS/medical, audit archive marker, legal hold Admin-only |
| Import | `ops/data-migration/src/` | CSV/JSON read-only, transform, manifest, import, reconcile |
| Fixture | `packages/test-fixtures/` | Sanitized synthetic export dan anomaly export |
| Tests | `apps/api/tests/` | Schema, transform, import, reconcile, security, jobs/queue |

Migration memakai integer cents untuk payroll, normalisasi roster wide menjadi
employee/date, unique constraint untuk dedupe, ownership FK pada `file_objects`,
dan tidak menyimpan blob/base64 di D1.

## 7. Protokol export/import lokal

Operator menyediakan direktori export CSV/JSON dan optional
`drive-inventory.json`. Tool tidak memiliki credential Google, network client,
atau Cloudflare binding.

Pipeline:

1. `validate`: baca file, cek sheet, normalize, dan exception register.
2. `transform`: ubah field legacy menjadi dataset netral.
3. `manifest`: gabungkan Drive references dengan ukuran/checksum operator.
4. `import`: apply migration lokal dan import dalam satu transaksi.
5. `reconcile`: counts, uniqueness, FK, attendance per employee/date, leave
   ledger, payroll sampai payslip, dan manifest file.

Output wajib:

- `file-manifest.json` dan `.csv`;
- `reconciliation-report.json` dan `.md`;
- `exceptions.json` dan `.csv`;
- `run-summary.json` untuk pipeline `all`;
- `migration_runs` dengan `source_digest` dan status.

Severity `error` atau `blocker` membuat verdict `FAIL`. Anomaly legacy tidak
boleh hilang diam-diam; clean import boleh memiliki warning/info yang ditinjau.

## 8. Baseline fixture dan batas pengetahuan

`packages/test-fixtures/google-export/` memuat seluruh 17 sheet legacy plus
`RosterArchive` dan 8 metadata Drive sintetis. Fixture mencakup overnight shift,
attendance, leave, payroll, announcement, push, dan file reference.

`anomaly-export/` sengaja mengandung duplicate/missing reference, bad date,
secret-like setting, manifest gap, payroll drift, dan invalid object-key cases.
Ia harus FAIL sebagai bukti bahwa exception register menjadi gate.

Tidak boleh menyebut jumlah fixture sebagai ukuran produksi. Live inventory yang
masih harus diminta:

- baris per sheet dan ukuran export;
- count/byte/active-archive/orphan Drive file per purpose;
- attachment tanpa entity dan entity tanpa file;
- payroll period/range dan total nominal;
- user/employee aktif per role;
- volume push aktif dan expired;
- audit volume dan umur record tertua.

## 9. Keputusan yang memblokir exit Fase 0

| Keputusan | Dampak | Owner yang diperlukan |
|---|---|---|
| Lokasi dan durasi arsip audit | Archive target dan biaya operasional | Project owner |
| Role pembaca GPS presisi | Akses data sensitif | Business/compliance |
| Maker-checker koreksi payroll | Pemisahan pembuat dan approver | Payroll owner |
| Google Maps secret/quota/fallback | External service dan biaya | Project owner |
| Data jurisdiction, RPO/RTO, cutover window | Resource/account/runbook | Project owner |
| UAT owner per role | Acceptance evidence | Project owner |

## 10. Exit criteria Fase 0-2

- [x] Semua source sheet dan runtime roster archive memiliki mapping.
- [x] RPC, role matrix, trigger, cache, Drive, PII, dan external dependency diaudit.
- [x] Schema D1 versioned dan dapat diterapkan dari database kosong secara lokal.
- [x] Importer read-only menghasilkan manifest dan exception register.
- [x] Reconciliation mencakup count, uniqueness, FK, attendance, leave, payroll,
  dan file manifest.
- [x] Fixture clean lulus; fixture anomaly gagal dengan alasan yang terlihat.
- [ ] Live row/file inventory read-only belum dilakukan.
- [x] Keputusan retensi/GPS/PDF/roster/payroll/Drive/provider sudah dicatat di
      `08-policy-decisions.md`.
- [ ] Lokasi arsip audit, role pembaca GPS, maker-checker, dan konfigurasi
      Google Maps masih perlu ditetapkan sebelum aktivasi production.
- [ ] UAT acceptance criteria dan owner belum ditandatangani.

## 11. Approval gate berikutnya

Tidak ada resource yang dibuat oleh fase ini. Jika approval diberikan nanti,
resource yang perlu dibuat terpisah per environment adalah:

- development lokal: D1 SQLite, local R2 emulation, local Queue, optional local KV;
- staging: Worker `feast-api-staging`, D1 staging, private R2 staging, Queue +
  DLQ staging, optional KV cache, staging secrets, tanpa route produksi;
- production setelah cutover approval: Worker production, D1 production, private
  R2 production, Queue + DLQ production, optional KV cache, secrets terpisah,
  lalu route yang disetujui sebagai langkah cutover tersendiri.

Sebelum provisioning, approval packet harus memuat resource IDs aktual,
estimasi biaya, account owner, PII sanitization, rollback, smoke test, dan
perintah exact yang akan dijalankan. Tidak ada perintah tersebut yang dijalankan
sebagai bagian dari foundation ini.
