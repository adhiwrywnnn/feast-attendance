# Arsitektur Target dan Struktur Folder

> Status: desain. Tidak ada folder aplikasi, file sumber, maupun konfigurasi deploy yang diubah oleh dokumen ini.

## 1. Arsitektur target

```text
Browser / PWA
    |
    | HTTPS
    v
Cloudflare Pages atau Worker Static Assets
    |
    | /api/* (same-origin)
    v
Feast API Worker
    |-- D1: source of truth relasional
    |-- R2: objek privat
    |-- Cache API / KV: cache saja
    |-- Queue: push, cleanup, pekerjaan asinkron
    |-- Cron: auto-fill, reminder, retensi
    '-- Workers Logs / Analytics: observabilitas
```

### Boundary layanan

| Komponen | Tanggung jawab | Tidak boleh dilakukan |
|---|---|---|
| Static frontend | SPA, PWA, rendering UI, import Excel, PDF client-side | Menyimpan secret, memutuskan permission, akses R2 privat langsung tanpa token sementara |
| API Worker | Auth, validasi, RBAC, business rules, transaksi, signed URL | Menjadikan KV/cache sebagai sumber data bisnis |
| D1 | Record bisnis, relasi, dedupe, job state, outbox, audit | Menyimpan gambar/base64/file besar |
| R2 | Blob privat dan metadata object | Membuka bucket secara public |
| Queue consumer | Push retry, cleanup, pemrosesan background | Mengubah transaksi bisnis utama tanpa idempotency |
| Cron | Menjadwalkan job dan memicu handler | Mengasumsikan hanya dieksekusi tepat satu kali |

## 2. Rekomendasi bentuk deployment

### Opsi rekomendasi: static frontend + dedicated API Worker

- Frontend tetap di Pages, karena aplikasi saat ini sudah memiliki build ke `dist/`.
- API dipindahkan ke satu Worker dedicated untuk endpoint `/api/*`, scheduled handler, queue consumer, dan binding D1/R2.
- Frontend mengakses API same-origin melalui routing Cloudflare agar cookie aman dan tidak memerlukan CORS yang longgar.
- Worker API tetap dapat meniru endpoint `/api/rpc` dalam masa compatibility, lalu API dapat dirapikan bertahap setelah stabil.

Alasan: Pages Functions saat ini sudah efektif sebagai bridge pendek, tetapi backend target membutuhkan scheduled handler, consumer queue, migration database, dan boundary observabilitas yang lebih jelas.

### Environment yang wajib dipisah

| Environment | Domain contoh | D1 | R2 | Catatan |
|---|---|---|---|---|
| Local/development | localhost | database lokal | mock/miniflare storage | Tidak memakai data PII nyata |
| Staging | staging domain | database staging | bucket staging | Snapshot data terbatas/tersanitasi atau data uji yang disetujui |
| Production | domain aktif | database production | bucket production | Hanya dipakai setelah cutover |

Tidak boleh ada D1, bucket R2, Queue, atau secret yang dibagi lintas environment kecuali mekanisme backup yang sengaja disetujui.

## 3. Struktur folder target yang direncanakan

Struktur berikut adalah target setelah fase implementasi. Ini bukan instruksi untuk membuat folder sekarang.

```text
FEAST ATTENDANCE SYSTEM/
├── apps/
│   ├── web/                         # Frontend PWA yang dibangun ke static assets
│   │   ├── src/
│   │   │   ├── app/                 # Bootstrap, routing, state UI
│   │   │   ├── features/            # Halaman/modul per domain bisnis
│   │   │   │   ├── auth/
│   │   │   │   ├── attendance/
│   │   │   │   ├── roster/
│   │   │   │   ├── requests/
│   │   │   │   ├── payroll/
│   │   │   │   ├── reports/
│   │   │   │   └── administration/
│   │   │   ├── services/            # API client, PWA, push, PDF, upload
│   │   │   ├── shared/              # Format tanggal, komponen bersama, validasi ringan
│   │   │   └── styles/
│   │   ├── public/                  # manifest, icons, service worker, vendor lokal
│   │   └── build/                   # konfigurasi build frontend
│   │
│   └── api/                         # Satu Cloudflare Worker API
│       ├── src/
│       │   ├── index/               # HTTP entrypoint, routing, middleware
│       │   ├── modules/             # Modul domain bisnis
│       │   │   ├── auth/
│       │   │   ├── employees/
│       │   │   ├── roster/
│       │   │   ├── attendance/
│       │   │   ├── requests/
│       │   │   ├── leave/
│       │   │   ├── payroll/
│       │   │   ├── reports/
│       │   │   ├── announcements/
│       │   │   ├── push/
│       │   │   └── administration/
│       │   ├── platform/            # Binding D1/R2/Queue, crypto, clock, logging
│       │   ├── policies/            # RBAC, upload policy, retention policy
│       │   ├── jobs/                # Cron and Queue handler orchestration
│       │   ├── contracts/           # Request/response schemas and compatibility DTO
│       │   └── shared/              # Domain-independent helpers
│       ├── migrations/              # Migration D1 bertahap dan immutable
│       ├── tests/
│       │   ├── unit/
│       │   ├── integration/
│       │   ├── contract/
│       │   └── e2e-fixtures/
│       └── wrangler configuration/  # Binding per environment, tanpa secret plaintext
│
├── packages/
│   ├── domain/                      # Tipe/domain rules yang dipakai frontend dan API jika relevan
│   ├── validation/                  # Schema validasi yang dapat digunakan bersama
│   └── test-fixtures/               # Data sintetis, bukan export PII produksi
│
├── ops/
│   ├── data-migration/              # Extract/transform/load satu kali dan rekonsiliasi
│   ├── runbooks/                    # Cutover, rollback, incident, backup, secret rotation
│   ├── dashboards/                  # Definisi metrik/alarm bila dikelola sebagai artefak
│   └── retention/                   # Kebijakan objek dan jadwal cleanup
│
├── docs/
│   └── cloudflare-migration/        # Dokumen perencanaan ini
│
└── archive/
    └── gas-source/                  # Arsip read-only setelah dekomisioning disetujui
```

### Aturan struktur

- `modules/` mengikuti domain bisnis, bukan jenis teknis. Semua aturan attendance berada bersama walaupun memanggil D1/R2/Queue.
- `platform/` hanya menangani detail Cloudflare. Domain module tidak boleh mengetahui nama bucket atau statement logging tingkat rendah secara langsung.
- `contracts/` menjadi satu-satunya lokasi untuk compatibility bentuk request/response lama agar frontend tidak perlu berubah sekaligus.
- `migrations/` bersifat append-only setelah diterapkan pada staging/production. Perubahan schema baru selalu migration baru.
- `ops/data-migration/` adalah alat transisi yang memiliki masa hidup terbatas dan tidak menjadi bagian request produksi.
- Data eksport Google nyata, password hash, dan file PII tidak boleh masuk Git.

## 4. Pemetaan modul Apps Script ke modul target

| Backend sekarang | Modul target | Catatan desain |
|---|---|---|
| `AuthService.gs` | `modules/auth` | Legacy hash bridge, session/revocation, RBAC context |
| `EmployeeService.gs`, `AdminService.gs` | `modules/employees`, `modules/administration` | Master data dan setting |
| `RosterService.gs` | `modules/roster` | Ubah grid lebar menjadi entry per tanggal |
| `AttendanceService.gs`, `AutoAttendanceService.gs` | `modules/attendance`, `jobs` | GPS, overnight, self-photo, auto-fill |
| `RequestService.gs`, `LeaveService.gs` | `modules/requests`, `modules/leave` | Approval lintas tabel harus atomik |
| `PayrollService.gs` | `modules/payroll` | Import result, component values, data slip, publish |
| `ReportService.gs` | `modules/reports` | Query SQL/read model, export payload |
| `PushService.gs` | `modules/push`, `jobs` | Outbox + Queue consumer + cron reminder |
| `AnnouncementService.gs` | `modules/announcements` | Audience, read receipt, publish event |
| `DriveService.gs` | `platform/storage`, `policies/upload` | R2 private object and lifecycle |
| `AuditService.gs` | `platform/audit` | Append-only audit trail |
| `SheetService.gs` | repository/data access per module | Tidak membuat generic repository tanpa batas; query spesifik domain lebih aman |

## 5. Binding Cloudflare yang direncanakan

| Binding | Tipe | Fungsi | Sumber kebenaran? |
|---|---|---|---|
| `DB` | D1 | Semua data bisnis relasional | Ya |
| `FILES` | R2 | File privat aplikasi | Ya, untuk blob; metadata ada di D1 |
| `JOBS` | Queue producer | Menambahkan push/cleanup ke antrean | Tidak |
| `JOBS_CONSUMER` | Queue consumer | Memproses job secara asinkron | Tidak |
| `CACHE` | KV, opsional | Cache master data/flag non-kritis | Tidak |
| `CACHE_API` | Cache API | Cache response baca yang aman | Tidak |
| secrets | Worker secrets | Key session, VAPID private key, credential sementara | Tidak; tidak boleh dipakai sebagai konfigurasi bisnis |

## 6. Struktur endpoint pada fase transisi

### Compatibility phase

| Endpoint | Tujuan | Sifat |
|---|---|---|
| `/api/rpc` | Menerima bentuk `fn` dan `args` dari frontend lama | Sementara, menjaga UI tetap stabil |
| `/api/auth/*` | Login, logout, profile, session | Mulai dipisahkan lebih awal |
| `/api/files/*` | Intent upload, signed read/download, metadata | Tidak pernah membuka bucket public |
| `/api/health` | Health check dan versi deployment | Internal/terproteksi sesuai kebutuhan |

### Target setelah stabil

Endpoint dapat beralih menuju bentuk domain-oriented seperti `/api/attendance`, `/api/roster`, `/api/requests`, dan seterusnya. Perubahan ini tidak menjadi prasyarat cutover; hanya dilakukan setelah compatibility layer terbukti stabil.

## 7. Alur file privat R2

```text
Browser
  | 1. meminta izin upload dengan metadata file
  v
API Worker -- memeriksa session, role, MIME, ukuran, ownership
  | 2. menerbitkan izin upload terbatas / menerima stream upload
  v
R2 private bucket
  | 3. menyimpan object dengan key terstruktur
  v
D1 file_objects + entity terkait
```

### Konvensi object key

```text
profiles/{employee-or-user-id}/{uuid}.{extension}
attendance/{yyyy}/{mm}/{employee-id}/{attendance-id}/{checkin-or-checkout}.{extension}
medical/{yyyy}/{request-id}/{uuid}.{extension}
payroll-assets/{kind}/{uuid}.{extension}
exports/{yyyy}/{mm}/{job-id}/{file-name}
```

Key tidak boleh menyertakan nama lengkap, nomor telepon, username, atau informasi sensitif lain. Nama tampilan file disimpan sebagai metadata D1 bila dibutuhkan.

## 8. Keamanan dan boundary data

- Cookie session harus `Secure`, `HttpOnly`, dan memiliki masa berlaku yang jelas.
- Semua mutasi divalidasi ulang di Worker, meskipun frontend sudah memvalidasi.
- Akses file memeriksa ownership atau permission setiap kali request dibuat.
- URL sementara memiliki operasi spesifik, object spesifik, dan expiry pendek.
- Log teknis tidak boleh menyimpan password, session token, GPS presisi, data URI, dokumen medis, atau payload payroll lengkap.
- Audit bisnis berbeda dari logs teknis: audit menyimpan siapa melakukan apa, target, waktu, serta konteks minimum yang aman.
- Semua query D1 memakai parameter binding; seluruh operasi mutasi mengidentifikasi actor/session.

## 9. Penjadwalan dan asynchronous work

| Job | Pemicu | Data idempoten | Output |
|---|---|---|---|
| Reminder check-in/out | Cron 15 menit | `notification_deliveries` unique dedupe key | Queue message push |
| Auto-fill off/leave | Cron harian | Unique attendance `(employee_id, work_date)` | Attendance placeholder |
| Hapus selfie kadaluarsa | Cron harian/bulanan | File state + deletion job key | R2 delete + metadata update |
| Push after publish/approval | Transaction outbox | Outbox event ID | Queue message push |
| Pembersihan subscription expired | Queue consumer | Endpoint/object subscription ID | Subscription dinonaktifkan |

Kegagalan Queue harus dapat di-retry, memiliki dead-letter policy, dan dapat diinspeksi admin tanpa mengulang mutasi bisnis utama.
