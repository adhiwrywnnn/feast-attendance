# Model Data D1 dan Pemetaan Google Sheets

> Status: desain schema. Nama tabel/kolom di bawah adalah rencana, bukan migration SQL yang siap dijalankan.

## 1. Prinsip model data

1. **D1 adalah source of truth.** KV dan cache tidak menyimpan state bisnis yang harus selalu benar.
2. **Pertahankan legacy ID.** Nilai seperti `EMP-...`, `ATT-...`, dan `PR-...` dapat disimpan sebagai business ID agar histori mudah direkonsiliasi.
3. **Gunakan key internal yang konsisten.** Dapat memakai UUID/ULID atau ID text bisnis, tetapi pilih satu pola dan konsisten untuk foreign key.
4. **Tidak ada blob besar di D1.** File hanya direferensikan oleh object key R2 dan metadata file.
5. **Satu representasi waktu.** Timestamp disimpan UTC dalam format konsisten; tanggal bisnis disimpan sebagai `YYYY-MM-DD`; waktu shift sebagai `HH:MM`; seluruh perhitungan menggunakan zona bisnis `Asia/Makassar`.
6. **Gunakan constraint sebagai pelindung.** Unique key dan foreign key menghindari duplicate attendance, duplicate roster entry, atau reminder ganda.
7. **Audit dan outbox bersifat append-only.** Tidak dihapus/diubah kecuali kebijakan retensi yang eksplisit.

## 2. Pemetaan sumber saat ini ke target

| Sheet saat ini | Tabel D1 target | Catatan |
|---|---|---|
| `Users` | `users`, `auth_credentials`, `sessions` | Password hash dipisahkan dari profil user |
| `Employees` | `employees` | Profile bisnis karyawan |
| `Departments` | `departments` | Master data |
| `Positions` | `positions` | Terhubung department bila relevan |
| `ShiftMaster` | `shifts` | Jam mulai/selesai dan active status |
| `Roster` | `roster_entries` | Normalisasi grid lebar menjadi baris per tanggal |
| `RosterMeta` | `roster_publications` | Snapshot/rilis roster per periode |
| `Attendance` | `attendance_records` | Satu record per employee/tanggal kerja |
| `Requests` | `requests`, `request_effects` | Request dan hasil aplikasi otomatis dipisah |
| `LeaveBalance` | `leave_balances`, `leave_ledger` | Ledger menjelaskan perubahan saldo |
| `PayrollHistory` | `payroll_runs` | Header payroll per impor/periode |
| `Payslips` | `payslips`, `payslip_components` | Komponen dinormalisasi |
| `AuditLog` | `audit_events` | Append-only |
| `Settings` | `app_settings` | Konfigurasi bisnis yang tervalidasi |
| `PushSubscriptions` | `push_subscriptions`, `notification_deliveries` | Endpoint dan status delivery |
| `Announcements` | `announcements` | Konten dan audience |
| `AnnouncementReads` | `announcement_reads` | Read receipt per employee |
| Google Drive file IDs | `file_objects` + R2 | Drive ID disimpan sementara sebagai legacy reference sampai verifikasi selesai |

## 3. Konvensi kolom bersama

Hampir semua tabel bisnis memerlukan beberapa kolom berikut:

| Kolom | Fungsi |
|---|---|
| `id` | Primary key internal/text stabil |
| `created_at` | Timestamp UTC pembuatan record |
| `updated_at` | Timestamp UTC mutasi terakhir |
| `created_by_user_id` | Actor bila pembuatan berasal dari user |
| `updated_by_user_id` | Actor mutasi terakhir bila relevan |
| `legacy_id` / `legacy_row_ref` | Referensi Google selama migrasi/hypercare, tidak dipakai sebagai otorisasi |
| `version` | Optimistic concurrency untuk record yang dapat diedit bersamaan, bila diperlukan |

Timestamp audit tidak boleh hanya bergantung pada clock browser.

## 4. Tabel identitas, auth, dan organisasi

### `users`

| Kolom utama | Makna | Constraint/rule |
|---|---|---|
| `id` | ID user | Primary key |
| `username_normalized` | Username lowercase/trimmed | Unique |
| `username_display` | Tampilan username | Tidak dipakai untuk pencarian auth |
| `full_name` | Nama pengguna | Wajib |
| `role` | Administrator/Manager/Payroll/Employee | Check enum aplikasi |
| `department_id` | Department user | FK, nullable bila admin global |
| `employee_id` | Karyawan yang terkait | FK ke `employees`, nullable untuk akun non-karyawan |
| `profile_file_id` | Foto profil | FK ke `file_objects`, nullable |
| `is_active` | Status akun | Index bersama role bila dibutuhkan |
| `password_version` | Membatalkan session saat password diubah | Bertambah setiap perubahan kredensial |

### `auth_credentials`

| Kolom utama | Makna | Constraint/rule |
|---|---|---|
| `user_id` | Pemilik credential | Primary key/FK `users` |
| `hash_algorithm` | Algoritme hash | Menandai legacy vs hash baru |
| `password_hash` | Hash password | Tidak pernah dikirim API/log |
| `salt_or_params` | Parameter hash | Tidak pernah dikirim API/log |
| `migrated_at` | Waktu rehash dari legacy | Nullable sampai login pertama |
| `changed_at` | Waktu perubahan password | Audit event terpisah |

### `sessions`

| Kolom utama | Makna | Constraint/rule |
|---|---|---|
| `id` | Session ID acak | Primary key; token mentah tidak disimpan bila dapat dihindari |
| `user_id` | Pemilik session | FK/index |
| `password_version_at_issue` | Versi credential saat dibuat | Dibandingkan pada validasi |
| `expires_at` | Masa berlaku | Index untuk cleanup |
| `revoked_at` | Waktu pembatalan | Nullable |
| `last_seen_at` | Aktivitas terakhir | Tidak menyimpan PII berlebihan |

### `employees`, `departments`, `positions`, `shifts`

`employees` menyimpan employee number, nama, nickname, department, position, hire date, contact field yang disetujui, dan active status. `departments` dan `positions` menggunakan unique normalized name. `shifts` menyimpan code unique, nama, `start_time`, `end_time`, active status, dan flag/aturan overnight yang dapat dihitung bila end lebih awal dari start.

Index utama:

- `employees(employee_number)` unique bila setiap nomor harus unik.
- `employees(department_id, is_active)` untuk filter directory/report.
- `shifts(code)` unique.
- `positions(department_id, normalized_name)` unique.

## 5. Roster

### Mengapa model berubah

Google Sheet saat ini memakai satu kolom untuk setiap tanggal. Pola ini dapat terus menambah kolom, sulit di-index, dan bertentangan dengan batas kolom database relasional. Model target menyimpan satu baris untuk satu karyawan pada satu tanggal.

### `roster_entries`

| Kolom | Makna | Constraint/index |
|---|---|---|
| `id` | ID entry | Primary key |
| `employee_id` | Karyawan | FK |
| `work_date` | Tanggal roster lokal | Format tanggal bisnis |
| `shift_code` / `shift_id` | Shift atau off code | FK untuk shift aktif atau nilai off code tervalidasi |
| `source` | manual/import/request/system | Untuk audit dan debugging |
| `changed_by_user_id` | Actor terakhir | FK nullable untuk job system |
| `published_revision` | Revisi publish yang mencakup entry | Nullable |

Constraint paling penting: unique `(employee_id, work_date)`.

Index tambahan: `(work_date, shift_code)` untuk reminder dan laporan harian; `(employee_id, work_date)` untuk profile/history.

### `roster_publications`

| Kolom | Makna |
|---|---|
| `id` | ID publication/revision |
| `period_key` | Periode roster, misalnya `YYYY-MM` sesuai definisi cut-off bisnis |
| `status` | Draft/Published/Archived |
| `published_at`, `published_by_user_id` | Jejak publish |
| `snapshot_hash` | Bukti versi konten yang dipublikasikan |

Roster yang sudah publish tetap editable pada `roster_entries` yang sama.
`published_revision` dan audit event menyimpan jejak publication tanpa membuat
snapshot detail immutable atau revision entry baru.

## 6. Attendance dan lokasi

### `attendance_records`

| Kelompok | Kolom yang direncanakan | Catatan |
|---|---|---|
| Identitas | `id`, `employee_id`, `work_date`, `shift_code` | Unique `(employee_id, work_date)` dengan aturan khusus overnight bila disepakati |
| Check-in | `checkin_at`, `checkin_lat`, `checkin_lng`, `checkin_accuracy_m`, `checkin_gps_status`, `checkin_file_id`, `checkin_note` | Koordinat dibatasi aksesnya dan tidak ikut log teknis |
| Check-out | Field setara check-in | Nullable sampai selesai |
| Hasil | `status`, `late_minutes`, `early_minutes` | Dihitung server-side |
| Sistem | `record_origin`, `version`, `created_at`, `updated_at` | `record_origin`: employee, auto-fill, correction, migration |

Catatan desain:

- Ketepatan lokasi dan radius diperiksa Worker, bukan browser.
- Check-in idempoten: retry request yang sama tidak membuat baris kedua.
- Selfie diunggah sebagai file terpisah; kegagalan upload tidak boleh membuat attendance status ambigu.
- Koreksi absensi harus memiliki jejak request/effect, bukan overwrite tanpa audit.

### `attendance_events` (opsional tetapi direkomendasikan)

Append-only timeline untuk check-in, check-out, photo replaced, correction applied, status recomputed, dan auto-fill. Tabel ini memudahkan audit ketika record utama telah diperbarui berkali-kali.

## 7. Request, approval, dan leave

### `requests`

| Kolom | Makna |
|---|---|
| `id`, `employee_id` | Identitas request dan pemohon |
| `request_type` | Leave, SickLeave, PH, Overtime, Correction, ChangeShift, dan tipe yang disetujui |
| `submitted_at` | Waktu pengajuan |
| `date_start`, `date_end` | Rentang tanggal bisnis |
| `time_start`, `time_end` | Untuk lembur/koreksi bila berlaku |
| `requested_shift_code`, `target_shift_code` | Untuk perpindahan shift |
| `counterpart_employee_id` | Untuk tukar shift bila digunakan |
| `reason` | Alasan, dengan batas panjang/escape yang sesuai |
| `attachment_file_id` | Surat dokter/dokumen, nullable |
| `status` | Pending/Approved/Rejected/Cancelled bila bisnis mendukung |
| `reviewed_by_user_id`, `reviewed_at`, `review_note` | Keputusan approval |

Index: `(employee_id, submitted_at)`, `(status, submitted_at)`, `(date_start, date_end)` sesuai pola approval/report.

### `request_effects`

Menyimpan hasil penerapan request, misalnya leave balance berubah, roster diubah, attendance dikoreksi, atau shift ditukar.

| Kolom | Makna |
|---|---|
| `id`, `request_id` | Identitas effect |
| `effect_type` | leave_debit, roster_change, attendance_correction, dan sebagainya |
| `status` | pending/applied/failed/reversed |
| `applied_at`, `applied_by` | Jejak aplikasi |
| `before_snapshot`, `after_snapshot` | JSON minimum untuk audit/reversal, bukan pengganti tabel utama |
| `idempotency_key` | Unique; menjamin approval retry tidak menerapkan effect dua kali |

### `leave_balances` dan `leave_ledger`

`leave_balances` menyimpan summary cepat per `(employee_id, year)`: quota, used, adjusted, available. `leave_ledger` menyimpan tiap perubahan saldo secara append-only: allocation, approved leave debit, adjustment, reversal, migration opening balance.

Semua approval leave harus melakukan update `requests`, `request_effects`, `leave_ledger`, dan `leave_balances` dalam transaksi yang sama.

## 8. Payroll

### `payroll_runs`

| Kolom | Makna |
|---|---|
| `id`, `period_key` | Header payroll dan periode |
| `status` | Draft/Published/Archived |
| `imported_by_user_id`, `imported_by_label`, `imported_at` | Jejak import; label menyimpan snapshot `PayrollHistory.ImportedBy` untuk menjaga tampilan riwayat lama |
| `employee_count`, `gross_total`, `deductions_total`, `net_total` | Summary yang direkonsiliasi |
| `source_file_name`, `source_file_hash` | Bukti file import, jika diizinkan disimpan |
| `published_at`, `published_by_user_id` | Jejak penerbitan |

### `payslips`

| Kolom | Makna |
|---|---|
| `id`, `payroll_run_id`, `employee_id` | Relasi utama |
| `period_key` | Denormalisasi terkontrol untuk query employee |
| `gross_amount`, `deductions_amount`, `net_amount` | Nilai summary dalam integer smallest currency unit atau decimal konsisten |
| `work_days`, `bank_transfer` | Metadata slip |
| `status` | Draft/Published |
| `pdf_file_id` | Nullable; diisi hanya bila PDF immutable disimpan |

Constraint unique `(payroll_run_id, employee_id)`.

### `payslip_components`

| Kolom | Makna |
|---|---|
| `id`, `payslip_id` | Identitas |
| `component_key` | `gaji`, `uang_makan`, `pph21`, dan seterusnya |
| `component_label` | Label pada saat impor untuk histori stabil |
| `component_type` | income/deduction |
| `amount` | Nilai komponen |
| `sort_order` | Urutan pada slip |

Model ini menghindari perubahan schema setiap kali komponen payroll baru ditambahkan.

## 9. File, push, announcement, settings, dan audit

### `file_objects`

| Kolom | Makna |
|---|---|
| `id` | Primary key file metadata |
| `bucket_name`, `object_key` | Lokasi R2; pasangan unique |
| `purpose` | profile, attendance_checkin, attendance_checkout, medical, payroll_asset, payslip_pdf |
| `owner_user_id`, `owner_employee_id` | Ownership jika relevan |
| `content_type`, `byte_size`, `checksum` | Validasi integritas |
| `original_name_safe` | Nama tampilan tersanitasi |
| `legacy_drive_id` | Referensi transisi, nullable |
| `state` | pending_upload, active, deleting, deleted, failed |
| `expires_at`, `deleted_at` | Untuk lifecycle/retention |

### `push_subscriptions`

Menyimpan employee/user, endpoint, public key, auth key, user agent ringkas bila diperlukan, `is_active`, created/last-used/expired timestamp. Endpoint diberi unique constraint atau hash unique untuk mencegah duplikasi subscription.

### `notification_outbox` dan `notification_deliveries`

`notification_outbox` dibuat bersama transaksi bisnis (misalnya payslip dipublish). Queue consumer mengirim Web Push dan menulis `notification_deliveries`. Unique dedupe key mencegah push ganda ketika Queue retry.

### `announcements` dan `announcement_reads`

`announcements` menyimpan title, sanitized body HTML/format, audience rule, author, publish/expiry/status. `announcement_reads` unique `(announcement_id, employee_id)`.

### `app_settings`

| Kolom | Makna |
|---|---|
| `setting_key` | Key konfigurasi bisnis unique |
| `value_json` | Nilai tervalidasi sebagai JSON/text |
| `updated_at`, `updated_by_user_id` | Audit perubahan |

Secret tidak boleh dimasukkan ke `app_settings`; gunakan Worker secret.

### `audit_events`

Kolom minimum: event ID, timestamp, actor user/role, action, target type/id, request ID, ringkasan aman, dan metadata terbatas. Password, hash, isi dokumen medis, token, dan koordinat GPS presisi tidak boleh disalin ke audit metadata.

## 10. State job dan dedupe

| Tabel | Peran |
|---|---|
| `job_runs` | Menyimpan mulai/selesai/gagal setiap cron atau task besar |
| `job_locks` atau unique idempotency row | Mencegah proses berulang bersamaan bila diperlukan |
| `notification_outbox` | Transactional outbox untuk event push |
| `notification_deliveries` | Dedupe dan hasil attempt push |
| `migration_runs` | Jejak export/import/reconciliation selama cutover |

Untuk database SQLite/D1, gunakan unique constraint dan transaksi sebagai pelindung utama; jangan hanya mengandalkan lock dalam memory Worker.

## 11. Index dan query kritis

| Use case | Tabel/index yang dibutuhkan |
|---|---|
| Dashboard employee hari ini | `roster_entries(employee_id, work_date)`, `attendance_records(employee_id, work_date)` |
| Dashboard manager | `attendance_records(work_date, status)`, `employees(department_id, is_active)` |
| Approval pending | `requests(status, submitted_at)` |
| Riwayat employee | `attendance_records(employee_id, work_date DESC)`, `requests(employee_id, submitted_at DESC)` |
| Reminder shift | `roster_entries(work_date, shift_code)`, `push_subscriptions(employee_id, is_active)` |
| Payslip employee | `payslips(employee_id, period_key DESC)` |
| Report periode | Index sesuai date/period, bukan full table scan tanpa batas |
| Cleanup file | `file_objects(state, expires_at)` |

Index final harus dikonfirmasi menggunakan ukuran data dan query profile di staging; hindari index yang tidak dipakai karena memperlambat write.

## 12. Aturan migrasi data

1. Export Google bersifat snapshot dan diberi ID/timestamp migration run.
2. Transform data menangani tanggal Sheets, nilai kosong, boolean, dan angka secara eksplisit.
3. Import selalu idempoten menurut business ID/legacy ID dan migration run.
4. Data invalid tidak dibuang diam-diam; masuk laporan exception untuk keputusan bisnis.
5. File Drive dipindahkan dengan manifest. Object R2 dinyatakan aktif hanya setelah checksum/ukuran/metadata cocok.
6. Google data tidak dihapus selama hypercare.
7. Rekonsiliasi mencakup count, primary key uniqueness, referential integrity, total payroll, leave summary, attendance per periode, dan file manifest.

## 13. Keputusan schema yang sudah ditetapkan

- Selfie absensi dan koordinat GPS presisi disimpan sampai akhir periode roster
  26–25 lalu dihapus 30 hari setelah tanggal 25 periode tersebut.
- Surat dokter disimpan satu tahun sejak request `SickLeave` disetujui. Akses
  diberikan kepada employee pemilik, Manager, Administrator, dan Payroll.
- Audit log append-only disimpan lima tahun lalu diarsipkan. Legal hold berlaku
  untuk seluruh data/file terkait dan hanya Administrator yang dapat memasang atau
  melepasnya.
- Roster yang sudah publish tetap dapat diedit pada `roster_entries` yang sama.
  Edit wajib menghasilkan audit; tidak ada revision roster baru.
- Data payslip dan komponen tetap immutable. PDF payslip dibuat on-demand.
  Koreksi membuat revision payroll/payslip baru; hanya Administrator atau Payroll
  yang dapat mengubah/menerbitkan revision dan approval harus tersimpan.
- File Google Drive lama tetap di Drive sebagai arsip di luar alur aplikasi.
  R2 menjadi storage utama untuk file operasional baru setelah cutover yang
  disetujui.
- Reverse geocoding tetap wajib dan menggunakan Google Maps. Secret, kuota,
  timeout, fallback, dan billing guard harus dikonfigurasi di staging sebelum
  provider diaktifkan; koordinat presisi tidak boleh masuk log.

## 14. Detail implementasi yang masih perlu dikonfigurasi

- Lokasi dan durasi arsip audit setelah periode lima tahun.
- Role selain employee pemilik yang boleh membaca GPS presisi.
- Aturan maker-checker: apakah approver koreksi payroll wajib berbeda dari
  pembuat koreksi.
- Google Maps API key/secret, quota alert, region, timeout, dan fallback.
