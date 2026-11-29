# Feast Attendance System — Handoff Document

> Panduan untuk memahami & merawat aplikasi ini.
> Bahasa Indonesia · Dokumen terakhir diperbarui: Agustus 2026.

---

## 1. Pendahuluan — Apa Itu Aplikasi Ini?

**Feast Attendance System** adalah aplikasi web absensi berbasis GPS. Logika & data tetap
berjalan di **Google Apps Script (GAS)** + **Google Spreadsheet**, tetapi frontend sekarang
dihosting di **Cloudflare Pages** (PWA installable) yang memanggil GAS lewat bridge JSON
`/api/rpc`. Web Push (notifikasi) dikirim lewat **Cloudflare Workers/Pages Functions** dengan
enkripsi RFC 8291 (tanpa Firebase).

```
Browser (PWA di https://feast-attendance.pages.dev)
   │  fetch POST /api/rpc { fn, args }          ← frontend gasCall()
   ▼
Cloudflare Pages Functions (functions/api/rpc.js)  → forward → GAS /exec
   ▼
Google Apps Script doPost() → router RPC_WHITELIST → Spreadsheet
```

### Fitur utama
- **Attendance**: check-in / check-out berbasis GPS (validasi radius oleh server), panel GPS live,
  dan deteksi nama lokasi otomatis. Jalur legacy produksi masih memakai Nominatim;
  Worker migrasi memakai adapter Google Maps setelah secret dan quota staging dikonfigurasi.
- **Shift Roster**: jadwal shift bulanan dalam grid lebar, dengan periode cut-off **26 → 25**
  (mis. label "Agustus 2026" = 26 Juli–25 Agustus).
- **Requests**: pengajuan cuti / lembur / koreksi + approval. **Koreksi yang disetujui otomatis
  diterapkan ke data absensi** (update jam atau membuat record bila belum ada).
- **Requests — PH & Change Shift**: selain `Leave`, ada tipe `PH` (Public Holiday / hari libur,
  tidak memotong saldo cuti) dan `Change Shift` (pindah shift satu tanggal). **Change Shift yang
  disetujui otomatis mengganti shift di sheet Roster** pada tanggal tsb.
- **Requests — Sick Leave**: pengajuan sakit dengan wajib upload surat dokter (gambar/PDF, maks 2MB).
  **Sick Leave yang disetujui otomatis mengatur roster ke DC** (tidak hadir / sakit) untuk rentang tanggal yang diajukan.
- **Leave Balance**: kuota cuti tahunan per karyawan (default 12 hari), validasi saldo saat
  mengajukan, dan pemotongan otomatis saat Leave disetujui. Dikelola di Administration → Leave Quota.
- **Analytics**: menu khusus Admin/Manager berisi tren keterlambatan per minggu, ringkasan per
  departemen, dan rekap per karyawan (bisa diexport ke Excel).
- **Payroll**: import payroll dari Excel, publish, dan unduh payslip PDF. Slip gaji PDF mengikuti desain slip asli: banner hijau (SLIP GAJI + periode + nama usaha), tabel info karyawan, kolom INCOME/DEDUCTION dengan header abu + zebra rows, ringkasan (Jumlah Hari Kerja, Di Transfer Ke, TAKE HOME PAY), tanggal, dan area tanda tangan. Logo opsional diatur via System Settings → "Logo Slip Gaji (PDF)" (ID file gambar di Drive; kosong = tanpa logo).
- **Employee Directory**: data karyawan + bulk import.
- **Optimasi kecepatan**: cache server-side (`CacheService`) untuk data master (Employees/Shifts/Settings/Departments/Positions, TTL 60 detik, di-invalidasi otomatis saat ada mutasi); pembacaan columnar (scan hanya kolom yang dibutuhkan — cek record check-in hari ini, riwayat absensi per karyawan, dan peta shift hari ini tidak lagi membaca seluruh sheet); dashboard digabung jadi satu round-trip (`getDashboardData` menyertakan notifikasi + shift hari ini + pengingat); cache data client (memo per halaman di browser dengan TTL, dibersihkan saat logout/login dan mutasi). Kolom Roster lama (> 60 hari) otomatis diarsip ke sheet `ROSTER_ARCHIVE` (format `Date | EmployeeID | ShiftCode`) lalu dihapus dari grid (maks 1×/hari), jadi grid tidak tumbuh +31 kolom per bulan selamanya.
- **Administration & Audit Log**: kelola user, departemen, posisi, shift, setting, dan riwayat aktivitas.
- **Dark Mode**: toggle di top bar (ikon bulan = ke mode gelap, ikon matahari = ke mode terang); preferensi disimpan di `localStorage`. Sidebar mobile juga otomatis tertutup saat mengetuk layar kosong.
- **Selfie Absensi**: check-in & check-out wajib selfie. Alur: klik Check In/Out → modal ambil selfie + keterangan (opsional) → Submit baru di-upload ke Drive. Foto diambil lewat `<input type="file" accept="image/*" capture="user">` (kamera native, tanpa prompt izin kamera, karena `getUserMedia` diblokir di iframe Apps Script), lalu di-burn-in di browser via canvas: bar info `Feast Uluwatu` + `Lat/Lng` + timestamp. Selfie & keterangan disimpan ke Google Drive / kolom `CheckInNote`/`CheckOutNote` (folder "Feast Attendance Selfies", dikonfigurasi via System Settings); sheet hanya menyimpan ID file. Riwayat kehadiran punya kolom Foto → modal thumbnail check-in & check-out + keterangan.
- **Auto-hapus selfie lama**: saat check-in pertama di periode baru, selfie dari semua periode yang sudah selesai dihapus permanen dari Drive (via Drive API v3, bukan trash, jadi penyimpanan langsung bebas), dan sel `CheckInPhoto`/`CheckOutPhoto` baris itu dikosongkan. Batas ±500 file/run. Ada juga tombol "Bersihkan Foto Absensi Lama" di System Settings untuk eksekusi manual. Kolom Foto riwayat periode lama jadi kosong ("Tidak ada foto"), keterangan tetap ada. Foto profil & surat dokter tidak tersentuh.
- **Storage di Google Drive**: foto profil, surat dokter (Sick Leave), & selfie absensi disimpan sebagai file di Google Drive (folder dikonfigurasi via **System Settings**; kalau kosong, app auto-buat folder "Feast Photos", "Feast Sick Leave", & "Feast Attendance Selfies"). Sel spreadsheet hanya menyimpan ID file singkat, jadi aman dari batas **50.000 karakter per sel**. File lama otomatis dipindah ke trash saat foto diganti.
- **Profil Akun**: ganti password, ganti username, upload foto profil (disimpan di Drive, maks 1,5MB).
- **PWA (Fase 4-6)**: installable (manifest + icons hijau "F"), service worker `sw.js` (cache-first
  untuk aset statis, network-first untuk navigasi), berjalan offline untuk shell + login setelah
  pernah dibuka, tombol "Instal Aplikasi" di modal Akun Saya.
- **Web Push (Fase 6)**: notifikasi native browser untuk **payslip terbit**, **roster
  dipublikasikan**, **keputusan request (disetujui/ditolak)**, **peringatan check-in telat ke
  Manager**, dan **pengingat check-in otomatis** (trigger tiap 15 menit, X menit sebelum shift
  mulai). Subscription disimpan di sheet `PushSubscriptions`; dikirim via Cloudflare
  `functions/api/send-push.js` (VAPID + AES-128-GCM RFC 8291). Klik notifikasi → buka halaman
  terkait (`#/roster`, `#/payroll`, dst). Endpoint expired (404/410) otomatis dibersihkan dari sheet.

### Identitas teknis (penting untuk maintenance)
| Item | Nilai |
|---|---|
| Deployment live (V2.4) | `AKfycbxExJga4MyraK-V5m90BvOU3Z6nNu9PG8-Fk1ny93pg_G6V7oXDuInDGGNFzl-XzO5e` |
| Versi live saat ini | **177** |
| Script ID (clasp) | tidak didokumentasikan di repo; ada di `.clasp.json` (git-ignored) |
| Timezone | `Asia/Makassar` |
| Runtime | V8 |
| `executeAs` | `USER_DEPLOYING` (kode berjalan sebagai pemilik script, bukan user) |
| `access` | `ANYONE_ANONYMOUS` (URL publik; validasi tetap dilakukan server) |
| Alat deploy GAS | [clasp](https://developers.google.com/apps-script/guides/clasp) |
| Frontend (Cloudflare Pages) | project **`feast-attendance`** · prod branch `main` · URL **`https://feast-attendance.pages.dev`** |
| Alat deploy Pages | `npx wrangler pages deploy dist --project-name feast-attendance --branch main` |
| Sekret env Pages (5) | `GAS_EXEC_URL`, `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_JWK`, `VAPID_MAILTO`, `PUSH_SHARED_SECRET` |
| Lokasi proyek lokal | `C:\Users\NANA\OneDrive\Documents\FEAST ATTENDANCE SYSTEM\` |

### Setup dari clone baru

Repository ini **tidak** menyimpan kredensial, ID resource, atau data karyawan.
Empat kelompok file sengaja di-`gitignore` dan harus dibuat/disalin ulang
setiap kali clone:

| File | Kenapa tidak ada di git | Cara mendapatkannya |
|---|---|---|
| `.clasp.json` | berisi GAS Script ID, jadi repo ini terikat ke satu proyek GAS | `clasp login` lalu `clasp create <nama>` |
| `wrangler.toml` | berisi KV namespace id Cloudflare | `cp wrangler.toml.example wrangler.toml`, lalu isi `id` dari `npx wrangler kv namespace list` |
| `payslip_generator/payslip_generator/data_karyawan.xlsx` | baris gaji + nomor rekening asli | salin dari mesin yang sudah punya; untuk tes cukup workbook kosong sesuai header di sheet `Petunjuk` |
| `payslip_generator/payslip_generator/assets/signature.png` | tanda tangan asli | salin dari mesin yang sudah punya |

Tidak ikut di git karena alasan lain (dev scratch & artefak, bukan rahasia):
`selfie-preview.html`, `screenshots/`, `payslip_generator/payslip_generator/output/`.

Setelah `wrangler.toml` siap, secret Pages **tidak** ikut repo. Set sekali jalan:

```
npx wrangler pages secret put GAS_EXEC_URL       --project-name feast-attendance
npx wrangler pages secret put VAPID_PUBLIC_KEY   --project-name feast-attendance
npx wrangler pages secret put VAPID_PRIVATE_JWK  --project-name feast-attendance
npx wrangler pages secret put VAPID_MAILTO       --project-name feast-attendance
npx wrangler pages secret put PUSH_SHARED_SECRET --project-name feast-attendance
```

`VAPID_MAILTO` wajib berisi alamat mailbox **peran**, bukan email pribadi —
nilainya dipakai sebagai klaim `sub` pada Web Push.

Untuk backend GAS, `Setup.gs` bersifat destruktif (menghapus isi setiap sheet).
**Jangan** jalankan terhadap spreadsheet yang sudah berisi data.

### Cara mengakses aplikasi
Buka frontend PWA di browser: **`https://feast-attendance.pages.dev`** (disarankan — punya PWA,
push, dan install). Cadangan (rollback, tanpa PWA/push): buka deployment GAS live
`https://script.google.com/macros/s/AKfycbxExJga4MyraK-V5m90BvOU3Z6nNu9PG8-Fk1ny93pg_G6V7oXDuInDGGNFzl-XzO5e/exec`.
Halaman login muncul → masukkan username & password.
Kredensial login tidak didokumentasikan di repository ini. Admin awal dibuat
saat `Setup.gs` dijalankan dan harus langsung diganti setelah masuk pertama.

---

## 2. File Map

Semua kode backend (`.gs`) + satu file frontend (`Index.html`) berada di folder proyek yang sama.
Frontend PWA di-*build* dari partial (`css.html`, `js-*.html`) menjadi `dist/index.html` oleh
`build.mjs` untuk dihosting di Cloudflare Pages.

### 2.1 Tabel file

| File | Fungsi singkat |
|---|---|
| `Index.html` | **Skeleton SPA** (~148 baris): `<head>` + CSS include + markup HTML (login, app shell, modal, toast) + 7 include JS. Konten dipasang lewat `<?!= include('...'); ?>`. |
| `css.html` | Partial CSS (seluruh `<style>` asli, ~1.700 baris). Di-include di dalam `<head>`. |
| `js-core.html` | Partial JS inti: `'use strict'`, konstanta ICONS, helper (`fmtClock`, `fmtDateTime`, `escapeHtml`...), `ic()`, `gasCall`, `AppState`. |
| `js-services.html` | Partial JS service objects (`const AuthService` … `const AnalyticsService`), validators & rules (mis. `RULE_TIME`). |
| `js-pages-a.html` | Partial render halaman: Dashboard, Attendance, Employees, Roster. |
| `js-pages-b.html` | Partial render halaman: Requests (+`renderFields`), Approvals, Payroll, Reports, Analytics. |
| `js-pages-c.html` | Partial render halaman: Administration, AuditLog. |
| `js-routes.html` | Partial routing: `ROUTES`, `NAV_GROUPS`, `navigate`, render Breadcrumb/Sidebar/BottomNav. |
| `js-boot.html` | Partial boot: modal Akun Saya / changePassword, `doLogout`, handler `login-form`, jam `footer-clock`. |
| `maintenance.html` | Halaman maintenance mode + polling `isMaintenanceOn()` (auto-reload saat maintenance OFF). |
| `Code.gs` | **Entry point** web app: `doGet()` (branch maintenance), `isMaintenanceOn()`, `include()` (perakit partial), `getDashboardData()`, `getNotifications()`, dan router `apiCall()`. |
| `Config.gs` | **Konstanta**: nama sheet, header tiap sheet, koordinat kantor (`RESTAURANT_LAT/LNG`), radius default, kuota cuti default, daftar role, dan hak akses per role. |
| `appsscript.json` | Manifes proyek GAS (timezone, runtime, pengaturan web app). v55: menambahkan advanced service **Drive API v3** (dipakai `Drive.Files.remove` untuk hapus permanen selfie lama). |
| `.clasp.json` | Konfigurasi clasp (Script ID & root folder). |
| `Setup.gs` | Inisialisasi satu kali: membuat semua sheet, mengisi data awal (departemen, posisi, shift, setting, user admin). ⚠️ **Jangan dijalankan ulang sembarangan.** |
| `SheetService.gs` | **Akses data**: helper baca/tulis sheet (`getAll`, `findByField`, `appendRow`, `updateRowByField`, `genId`) + `toJsonSafe_` (perbaikan serialisasi tanggal) + `ensureHeaders_` yang otomatis membuat sheet/kolom yang belum ada (self-heal) + membersihkan kolom duplikat. |
| `DriveService.gs` | Storage Google Drive: `getDriveFolder_` (resolusi folder dari Settings/auto-create), `saveBase64ToDrive_`, `readDriveFileDataUri_`, `deleteDriveFile_` (trash). |
| `Validate.gs` | Validasi input sisi server (string, enum, angka, tanggal, email, koordinat GPS). |
| `AuthService.gs` | Login/logout, session (CacheService), pengaman RBAC (`requireSession`, `requireRole`, `requirePermission`), **changePassword**, **changeUsername**, **updateProfilePhoto**, **getProfilePhoto**. |
| `AttendanceService.gs` | Check-in/out GPS, riwayat kehadiran, `getLocationConfig`, helper status kehadiran (`statusForCheckinTime_`). v51-52: selfie **wajib** saat check-in/out (`saveSelfieToDrive_` simpan ke Drive, folder dikelola DriveService) + keterangan opsional (`cleanNote_`, kolom `CheckInNote`/`CheckOutNote`) + `getAttendancePhoto` (akses foto: karyawan hanya miliknya, Admin/Manager/Payroll semua). v55: `maybeCleanupSelfies_()` dipanggil di `checkIn` → auto-hapus selfie periode lampau. |
| `EmployeeService.gs` | CRUD karyawan, deaktivasi, cek shift hari ini, bulk import. |
| `RosterService.gs` | Baca/tulis roster grid, `setShift`, `publishRoster`, peta shift hari ini. |
| `RequestService.gs` | Pengajuan (cuti/PH/**sick leave**/lembur/koreksi/**change shift**) + approve/reject; **auto-apply koreksi** ke Attendance, **pemotongan saldo cuti** (hanya Leave), **change shift → update Roster**, dan **sick leave → set roster DC** saat approval. |
| `LeaveService.gs` | Kuota & saldo cuti tahunan (`getLeaveBalances`, `setLeaveQuota`), self-heal baris kuota per karyawan/tahun. |
| `PayrollService.gs` | Import payroll, publish, payslip, dan unduh payslip PDF. |
| `AuditService.gs` | `logAudit_` (catat aktivitas) & `listAuditLog`. |
| `AdminService.gs` | Kelola user, departemen, posisi, shift, dan settings. |
| `ReportService.gs` | Laporan on-demand (`reportData`): Attendance, Leave, Overtime, Payroll, Employee Summary per periode `YYYY-MM` + **`attendanceAnalytics`** untuk menu Analytics. |
| `PushService.gs` | CRUD subscription push (`savePushSubscription`, `deletePushSubscription`, `listPushSubscriptions`), resolver penerima, `notify_` → Worker `/api/send-push`, pemicu event (`notifyEmployees_`, `notifyManagers_`, `notifyLateToManager_`), **pengingat check-in** (`sendCheckInReminders_` + trigger 15 menit, `setupPushTriggers`), dan helper admin `listPushTriggers` / `setupPushTriggersRpc`. |

**File PWA & hosting (dipakai oleh Cloudflare Pages):**

| File | Fungsi singkat |
|---|---|
| `functions/api/rpc.js` | Bridge JSON: `POST /api/rpc` { fn, args } → GAS `/exec` (mengikuti redirect 302 → GET echo URL), dengan **retry otomatis** untuk error transien GAS 5xx (`Error code INTERNAL`). Frontend memakai ini lewat `gasCall()`. |
| `functions/api/send-push.js` | Endpoint push: cek Bearer `PUSH_SHARED_SECRET`, enkripsi tiap subscription (RFC 8291), kirim ke FCM, kembalikan daftar endpoint `expired` (404/410). |
| `functions/_lib/webpush.mjs` | Enkripsi payload push (HKDF per RFC 8291 + AES-128-GCM, AAD kosong untuk TLS). |
| `js-pwa.html` | Partial JS PWA: `PushCtrl` (subscribe/unsubscribe/resync), `PushUi` (toggle + tombol Instal di modal Akun Saya), handler `beforeinstallprompt`. |
| `sw.js` | Service worker (`feast-v2`): precache shell, cache-first aset, network-first navigasi, handler `push` + `notificationclick` + `subscriptionchange`. VAPID key di-inject saat build. |
| `manifest.json` | Manifest PWA (nama, tema hijau `#2F5D50`, ikon 32/192/512 + maskable). |
| `assets/` | Ikon PNG (`icon-32/192/512`, `icon-maskable-512`) — dibuat oleh `tools/gen-icons.py`. |
| `build.mjs` | Build `dist/`: inline partial → `index.html`, inject head PWA + SW register + VAPID key, salin ikon (biner) & sw.js. Jalankan `node build.mjs` sebelum deploy Pages. |
| `push-config.json` | `vapidPublicKey` (b64url) yang di-inject ke `js-pwa.html` & `sw.js` saat build. |
| `tools/gen-vapid.mjs` | Generate pasangan VAPID key baru. |
| `tools/configure-push.mjs` | Setup secret env di Cloudflare Pages + tulis `push-config.json` / `pages_secrets.json`. |
| `tools/test-webpush.mjs` | Uji enkripsi/decrypt payload push secara lokal. |
| `dist/` | Hasil build — **inilah yang di-deploy** ke Cloudflare Pages. |

### 2.2 Sheet di Spreadsheet (didefinisikan di `Config.gs`)

| Sheet | Isi |
|---|---|
| `Users` | Akun login (username, hash+salt password, role, employee ID, foto profil base64). |
| `Employees` | Data karyawan. |
| `Departments`, `Positions`, `ShiftMaster` | Master data. |
| `Roster` | Grid jadwal (baris = karyawan, kolom = tanggal). |
| `RosterMeta` | Riwayat publish roster. |
| `Attendance` | Catatan check-in/out. |
| `Requests` | Pengajuan + status approval (+ attachment base64 untuk Sick Leave). |
| `LeaveBalance` | Kuota & saldo cuti per karyawan per tahun (`EmployeeID`, `Year`, `Quota`, `Used`, `Adjusted`). Dibuat otomatis bila belum ada. |
| `PayrollHistory`, `Payslips` | Data gaji & slip. |
| `AuditLog` | Log aktivitas. |
| `PushSubscriptions` | Langganan Web Push (Endpoint, keys p256dh/auth, EmployeeID, Username, timestamps). Dibuat otomatis saat subscription pertama disimpan. |
| `Settings` | Setting dinamis (key-value): `gps_radius_m`, `late_tolerance_min`, `leave_default_quota`, dan key push (`push_enabled`, `push_worker_url`, `push_shared_secret`, `push_vapid_public_key`, `push_reminder_advance_min`). |

---

## 3. Data Flow

### 3.1 Alur umum request

```
User di browser (Cloudflare Pages)
   │
   ▼
index.html ──► gasCall('namaFungsi', GAS_TOKEN, argumen...)
   │              (gasCall di js-core.html)
   │
   ├─ [Path A] Hosting GAS (rollback): google.script.run.namaFungsi(GAS_TOKEN, ...)
   │
   └─ [Path B] Hosting Pages (default): POST /api/rpc { fn, args }
              → functions/api/rpc.js → GAS /exec (302 → GET echo URL)
   │
   ▼
Server (.gs) ──► validasi token/session ──► validasi input ──► baca/tulis Spreadsheet
   │
   ▼
Respons (objek primitif) kembali ke browser via withSuccessHandler / data.result
```

- `gasCall()` (js-core.html) otomatis memilih path: kalau halaman dibuka sebagai GAS Web App
  (ada `google.script.run`) pakai Path A; kalau dibuka di Cloudflare Pages pakai Path B (RPC).
- **Penting (quirk GAS):** GAS membalas POST pertama ke URL `/exec` dengan **302** ke URL echo
  di `script.googleusercontent.com` yang berisi respons tersimpan; URL echo itu **hanya bisa
  di-GET** (POST → 405). `rpc.js` menangani ini: POST `/exec` (redirect manual) lalu GET echo URL.
- Frontend punya **service objects** di `js-services.html` (`AuthService`, `AttendanceService`,
  `EmployeeService`, `RosterService`, `RequestService`, `PayrollService`, `AdminService`, `AuditService`,
  `ReportService`, `LeaveService`, `AnalyticsService`, `DashboardService`)
  yang membungkus setiap `gasCall`.
- **Urutan include JS (kritis, karena `const` di top-level):** `js-core` → `js-pwa` → `js-services` → `js-pages-a` → `js-pages-b` → `js-pages-c` → `js-routes` → `js-boot` (lihat `Index.html` baris ~139–145 dan daftar `PARTIALS` di `build.mjs`). Jangan mengubah urutannya.
- `include()` di `Code.gs` memakai `createHtmlOutputFromFile(...).getContent()` → isi partial disisipkan **mentah** (tanpa proses template), jadi partial aman dari bug pemotongan `//`. Hanya `Index.html` (skeleton) yang diproses sebagai template.
- Hampir semua fungsi backend menerima `token` sebagai argumen pertama → `requireSession(token)` dsb.

### 3.2 Helper akses data (`SheetService.gs`)

| Helper | Fungsi |
|---|---|
| `getAll(sheet)` | Semua baris → array objek (kunci = header sheet). |
| `findByField(sheet, field, value)` | Filter baris yang cocok. |
| `findOneByField(...)` | Ambil baris pertama yang cocok (atau `null`). |
| `appendRow(sheet, obj)` | Tambah baris baru sesuai header. |
| `updateRowByField(...)` | Update baris yang cocok. |
| `periodStr_(v)` | Normalisasi nilai kolom `Period` → teks `YYYY-MM` (mengatasi sel yang terlanjur berubah jadi `Date`). |
| `repairPeriodColumns_()` | Perbaiki sel `Period` yang terlanjur jadi `Date` kembali ke teks `YYYY-MM` (dipakai saat migrasi). |
| `genId(prefix)` | Generate ID unik (`EMP-XXXX`, `ATT-XXXX`, dst). |
| `fmtDateOnly(d)` | Format tanggal jadi `yyyy-MM-dd` (timezone script). |

### 3.3 ⚠️ Aturan emas serialisasi (`toJsonSafe_`)

`google.script.run` **TIDAK bisa mengirim objek `Date`** — objek `Date` di dalam respons
akan berubah menjadi `null` di browser. Ini pernah menyebabkan banyak error
("Cannot read properties of null...") di Roster dan Employee Directory.

Solusi (sudah terpasang di `SheetService.gs:19`):
- `toJsonSafe_(v)` mengubah `Date` → string ISO (`toISOString()`), `Date` tidak valid → `''`.
- Diterapkan otomatis di `rowsToObjects_` untuk **header dan nilai sel**.
- `RosterService.getRoster` juga menyamakan semua nilai menjadi primitif (String/boolean).

**Panduan:**
- Saat membaca data: sesudah `getAll`/`findByField`, tangani field tanggal sebagai **string**.
- Saat menulis: tanggal dibuat ulang dengan `new Date(...)` di sisi server.
- **Jangan pernah** menaruh objek `Date` mentah di dalam objek yang dikembalikan ke `google.script.run`.

### 3.4 Alur Web Push

```
User buka PWA (https) → modal Akun Saya → nyalakan toggle
   │
   ▼
PushCtrl.enable() → navigator.serviceWorker.register('./sw.js')
   → pushManager.subscribe({ userVisibleOnly, applicationServerKey: VAPID_PUBLIC_KEY })
   → savePushSubscription(GAS_TOKEN, { endpoint, keys:{p256dh,auth} })  [via /api/rpc]
   ▼
Row baru di sheet PushSubscriptions

Event bisnis terjadi (server .gs):
   Roster.publishRoster      → notifyEmployees_("Roster Dipublikasikan")
   Request.approveRequest    → notifyEmployees_("Request Disetujui")
   Request.rejectRequest     → notifyEmployees_("Request Ditolak")
   Payroll.publishPayroll    → notifyEmployees_("Payslip Tersedia")
   Attendance.checkIn (Late) → notifyManagers_("Check-in Telat")
   Trigger 15 menit          → sendCheckInReminders_ (sebelum shift mulai)
   │
   ▼
notify_() → UrlFetchApp POST { subscriptions, title, body, route, tag } ke
   <push_worker_url>/api/send-push  dengan header  Authorization: Bearer <push_shared_secret>
   ▼
functions/api/send-push.js → enkripsi tiap sub (webpush.mjs, RFC 8291)
   → fetch(endpoint)  (FCM/Push Service) → status 2xx = terkirim
   → endpoint 404/410 dikembalikan sebagai `expired` → dihapus dari sheet
   ▼
sw.js 'push' → showNotification() → klik → buka #/<route>
```

**Setting push di sheet `Settings`** (kelola via Administrasi):
`push_enabled`, `push_worker_url` (mis. `https://feast-attendance.pages.dev`),
`push_shared_secret` (**harus sama** dengan secret env `PUSH_SHARED_SECRET` di Cloudflare),
`push_vapid_public_key`, `push_reminder_advance_min` (default 15).

> ⚠️ Jika push mati: cek `push_enabled=true`, URL Worker benar, dan **secret sheet === secret env
> Pages**. Secret bisa dicek tanpa membuka dashboard: `npx wrangler pages secret list --project-name feast-attendance`.

---

## 4. Auth Flow

### 4.1 Login

```
Login (Index.html ~baris 3340)
   │
   ▼
AuthService.login(username, password) ──► login() di AuthService.gs
   │
   ├─ checkLoginLockout_()       : cek kegagalan beruntun (delay + hard lock setelah 20x)
   ├─ findOneByField(Users,...)  : cari user
   ├─ verifyPassword_()          : SHA-256 iterasi 1.000x (pw + '::' + salt), migrasi hash lama
   ├─ cek hash cocok?            : ya → lanjut; tidak → catat kegagalan
   ├─ generate token (UUID)
   └─ simpan session ke PropertiesService (key 'sess_' + token, TTL 6 jam)
   │
   ▼
Session dikembalikan: { token, username, fullName, role, department, employeeId }
```

### 4.2 Session & pengaman di server

| Guard | Kapan dipakai | Efek jika gagal |
|---|---|---|
| `requireSession(token)` | Semua aksi setelah login | "Sesi tidak valid / kedaluwarsa" |
| `requireRole(token, roles)` | Aksi admin/manager/payroll | "Tidak memiliki akses untuk aksi ini" |
| `requirePermission(token, route)` | Buka halaman tertentu | "Tidak memiliki akses ke halaman ini" |

### 4.3 Keamanan penting

- **Token hanya di memori browser** (`GAS_TOKEN` di `Index.html`). **Refresh halaman = login ulang.**
  Ini perilaku yang disengaja saat ini, bukan bug.
- **Lockout login**: kegagalan beruntun memicu delay eksponensial (maks 3 detik); hard lock 15 menit setelah 20x gagal. Ada juga rate-limit per-IP di edge (`functions/api/rpc.js`).
- **Logout**: menghapus session dari PropertiesService.
- **Session TTL**: 6 jam (`CONFIG.SESSION_TTL_SEC`).
- **Password disimpan sebagai hash** (SHA-256 iterasi 1.000× + salt per-user, format `sha256i$<iterasi>$<hex>`; hash lama dimigrasi otomatis saat login sukses), tidak pernah plaintext.
- **Reset/change password membatalkan semua sesi lain** akun tersebut (session version di PropertiesService).
- ⚠️ **Akun admin awal** dibuat oleh `Setup.gs` dengan password sementara yang dicetak ke Apps Script Execution log — **segera ganti** lewat Administration → Users → Reset Password, lalu hapus log-nya.

### 4.4 Role & hak akses (`Config.gs`)

| Role | Menunya |
|---|---|
| `Administrator` | Semua (termasuk Administrasi, Audit Log, Analytics, kelola user/shift/kuota cuti). |
| `Manager` | Dashboard, Attendance, Employees, Roster, Requests, Approvals, Payroll, Reports, Analytics. |
| `Payroll` | Dashboard, Attendance, Employees, Roster, Requests, Payroll, Reports. |
| `Employee` | Dashboard, Attendance, Employees, Roster, Requests, Payroll, Reports (hanya datanya sendiri). |

---

## 5. Risk Map

| Risiko | Level | Penjelasan | Yang perlu dicek / dilakukan |
|---|---|---|---|
| Objek `Date` → `null` di respons | 🔴 Tinggi (sudah difix) | `google.script.run` tidak mendukung `Date`; dulu merusak Roster & Directory. | Jangan revert `toJsonSafe_`; selalu sanitasi respons jadi primitif. |
| GAS template engine memotong `//` di URL | 🔴 Tinggi (sudah difix) | `doGet` memakai `createTemplateFromFile('Index')`; teks `//` (mis. `https://...`) di dalam script terpotong. Workaround: pecah string (`'https:/' + '/...'`). Sejak refactor Fase D, partial JS di-include **mentah** (`include()` pakai `getContent()`), jadi aman; yang masih berisiko hanya teks di `Index.html` (skeleton) sendiri. | Saat menulis URL di skeleton `Index.html` atau partial, pecah `https:/` + `/...`; partial bebas `//` saat ini (terverifikasi). |
| `Period` berubah jadi `Date` di Sheets | 🔴 Tinggi (sudah difix, v49) | `appendRow`/`setValue` menulis string `YYYY-MM` (mis. `'2026-08'`) → Google Sheets **mengotomatis-konversi menjadi Date 1 Agustus** → saat dibaca jadi ISO `2026-07-31T16:00:00.000Z` → label notifikasi/rubah jadi bulan **salah** (mis. "Juli" padahal Agustus) dan filter laporan payroll kosong. | Jangan tulis `YYYY-MM` lewat `appendRow` polos. Sudah ada `periodStr_` (baca) + `writeTextSafe_` (tulis, format teks `@`) + `repairPeriodColumns_` (migrasi data lama). Tetap gunakan `periodStr_` untuk membandingkan/menampilkan `Period`. |
| `setupSpreadsheet()` meng-clear semua sheet | 🔴 Tinggi | Fungsi di `Setup.gs` memanggil `sh.clear()` pada setiap sheet → **menghapus semua data**. | Hanya jalankan sekali saat setup awal, atau di spreadsheet kosong. Jangan jalankan ulang. |
| `getUserMedia` gagal di Apps Script | 🟠 Sedang (v51) | Kamera live diblokir di iframe lintas-domain Apps Script (permission policy tanpa `camera`). Selfie absensi pakai `<input type="file" accept="image/*" capture="user">` yang membuka kamera native **tanpa prompt izin kamera** — tidak perlu revert ke `getUserMedia`. | Kamera aktif hanya saat GPS siap; kalau tombol "Ambil Foto" mati, tunggu status GPS "Lokasi diperoleh". |
| Koordinat kantor hardcode | 🟠 Sedang | `RESTAURANT_LAT/LNG` & radius di `Config.gs`; kalau kantor pindah, cek-in/out langsung gagal. | Ubah di `Config.gs` + setting `gps_radius_m` di sheet `Settings`; lalu deploy. |
| Akses web app publik | 🟠 Sedang | `access: ANYONE_ANONYMOUS` = siapa pun dengan URL bisa buka halaman login. | Validasi tetap di server (token). Jangan taruh data sensitif di halaman sebelum login. |
| Akurasi GPS | 🟠 Sedang | Akurasi perangkat bisa 20–100m; badge lokasi bisa tampil salah area. | Perbesar radius check-in bila perlu; verifikasi nama lokasi (reverse geocoding) dari area berbeda. |
| Edit bersamaan (last-write-wins) | 🟠 Sedang | Tidak ada mekanisme lock; dua orang edit baris yang sama → data terakhir yang menang. | Hindari edit manual spreadsheet saat aplikasi dipakai; pakai fitur aplikasi. |
| Reverse geocoding | 🟠 Sedang | Jalur legacy masih Nominatim; Worker migrasi menggunakan Google Maps dan memerlukan secret/quota terpisah. Provider dapat gagal/offline. | Konfigurasi `GOOGLE_MAPS_API_KEY` hanya di staging terlebih dahulu; gunakan fallback "Luar Area" dan jangan menulis koordinat ke log. |
| Kuota Apps Script | 🟡 Rendah | Ada batas kuota harian (UrlFetchApp, eksekusi, dsb). | Pantau error di Editor GAS → Execution log. |
| Refresh = login ulang | 🟡 Rendah | Token di memori saja. | Sudah jadi desain; dokumentasikan ke pengguna. |
| Password awal | 🟠 Sedang | Akun admin pertama dibuat `Setup.gs` dengan password sementara. | Segera ganti lewat Reset Password, lalu bersihkan Execution log. |
| Backup data | 🟠 Sedang | Spreadsheet adalah database; tanpa backup data bisa hilang. | Aktifkan version history Google Sheets / unduh backup berkala. |
| Secret push tidak sinkron | 🔴 Tinggi | `push_shared_secret` di sheet `Settings` harus **persis sama** dengan secret env `PUSH_SHARED_SECRET` di Cloudflare Pages. Kalau beda, Worker balas 401 dan semua push gagal. | Rotasi secret → update BOTH (sheet + `npx wrangler pages secret put PUSH_SHARED_SECRET`). Cek: `wrangler pages secret list`. |
| Quirk 302 GAS `/exec` | 🔴 Tinggi (sudah difix) | GAS balas POST pertama ke `/exec` dengan 302 → URL echo (hanya GET). Kalau diproksi naif (fetch ikut redirect otomatis), respons tetap POST → 405. | `functions/api/rpc.js` sudah menangani: redirect manual + GET echo URL. Jangan ubah logika ini. |
| GAS "Error code INTERNAL" (5xx acak) | 🔴 Tinggi (sudah difix, Fase 7.5) | GAS kadang balas `500 "server error occurred while reading from storage"` secara acak (terutama saat beban/antrean), sebelum script sempat jalan → dulu tampil "Layanan tidak tersedia (500)" di HP/desktop. | **Dua lapis retry**: (1) `rpc.js` re-POST /exec saat 5xx (aman — script belum jalan) & retry echo URL yang sama (jangan pernah re-POST setelah 302); (2) `gasCallRpc_` di `js-core.html` auto-retry (3x, backoff 300–900ms) untuk fungsi aman (baca + checkIn/checkOut yang di-guard server). Saat shift ramai, karyawan tidak melihat error. |
| Batas concurrency GAS | 🟠 Sedang | Akun GAS gratis: ±30 eksekusi paralel. Setiap RPC = 2 hit (POST /exec + GET echo). Saat banyak karyawan check-in bersamaan bisa terjadi antrean/lambat. | Retry menyerap error acak; hindari ledakan serentak (mis. jangan buka banyak tab); dashboard sudah 1 round-trip. |
| Cache service worker basi | 🟠 Sedang | SW cache-first bisa menyajikan `index.html`/aset lama setelah deploy. | Bump `VERSION` di `sw.js` (mis. `feast-v3`) saat deploy frontend berubah; user tinggal buka app (SW update + activate). Hard refresh di DevTools bila perlu. |
| Push terkirim tapi tanpa UI | 🟠 Sedang | Push hanya bisa di browser HTTPS (selalu HTTP di kantor) dan `Notification.permission` harus `granted`. | Test lewat `sendTestPush` dari modal; periksa `push_enabled`, secret, dan izin notifikasi browser. |
| Endpoint push expired | 🟡 Rendah (auto-clean) | FCM/Push service kembalikan 404/410 saat subscription hangus; tanpa cleanup sheet membengkak. | `notify_()` otomatis hapus endpoint `expired` yang dikembalikan Worker. `listPushSubscriptions` (admin) untuk audit. |
| Worker/Pages offline | 🟡 Rendah | Semua request frontend (Path B) bergantung pada Cloudflare Pages. GAS tetap bisa diakses langsung (Path A) sebagai rollback. | Pastikan `GAS_EXEC_URL` env benar; halaman login GAS (`/exec`) tetap jadi cadangan. |

---

## 6. Change Guide

### 6.1 Workflow deploy yang aman

**A. Deploy backend (GAS).** Semua perubahan dimulai dari **file lokal**, lalu dinaikkan ke GAS dengan **clasp**.

```powershell
# 1) Cek status & file yang berubah
clasp status

# 2) Unggah semua file lokal ke proyek GAS (@HEAD)
clasp push

# 3) Buat versi snapshot baru + arahkan deployment LIVE ke versi itu (sekali jalan)
#    -i = deployment live (ID di bawah) → TIDAK membuat deployment baru (tidak menumpuk)
clasp deploy -i "AKfycbxExJga4MyraK-V5m90BvOU3Z6nNu9PG8-Fk1ny93pg_G6V7oXDuInDGGNFzl-XzO5e" -d "deskripsi perubahan"

# 4) Cek deployment (harusnya selalu hanya 2: @HEAD read-only + live)
clasp deployments
```

> ⚠️ `clasp push` hanya meng-update `@HEAD`. Deployment live baru ikut berubah
> **setelah** `clasp deploy -i ...` dijalankan. Jangan lupa langkah 3.
> ⚠️ `clasp deploy` **tanpa** `-i` membuat deployment BARU (orphan) — selalu gunakan `-i <id-deployment-live>`.
> ⚠️ Deployment `@HEAD` adalah bawaan GAS (read-only, tidak bisa dihapus) — biarkan.
> Rollback bila perlu: `clasp redeploy <id-live> -V <nomorVersiLama>` (history versi tetap tersimpan di GAS).

**B. Deploy frontend (Cloudflare Pages).** Bangun `dist/` dulu, lalu upload.

```powershell
# 1) Bangun dist/ (inline partial + inject VAPID + salin ikon/SW) — wajib setelah
#    ada perubahan di Index.html / css.html / js-*.html / sw.js / push-config.json
node build.mjs

# 2) Deploy ke production (branch main)
npx wrangler pages deploy dist --project-name feast-attendance --branch main

# 3) (Opsional) Cek secret env tetap lengkap
npx wrangler pages secret list --project-name feast-attendance
```

**Verifikasi setelah deploy:** buka `https://feast-attendance.pages.dev` (atau URL deployment GAS
sebagai rollback), hard refresh (Ctrl+Shift+R), lalu uji halaman yang diubah. Push baru berfungsi
penuh setelah `build.mjs` (VAPID key di-inject) + secret env benar.

### 6.2 Checklist sebelum mengubah apa pun

- [ ] Pahami file terkait (lihat File Map).
- [ ] Apakah perubahan menyentuh respons ke `google.script.run`? → pastikan primitif / `toJsonSafe_`.
- [ ] Apakah ada URL `http(s)://` baru di `Index.html`? → pecah jadi `'https:/' + '/...'`.
- [ ] Apakah ada input baru dari client? → validasi di server (`Validate.gs`).
- [ ] Apakah aksinya perlu dicatat? → tambah `logAudit_(session, 'ACTION', target)`.
- [ ] Apakah ada koordinat/radius/role baru? → ubah `Config.gs` + sheet terkait.
- [ ] Apakah perubahan menyentuh frontend/shell/SW? → jalankan `node build.mjs` lalu deploy Pages (jangan lupa bump `VERSION` di `sw.js` bila cache perlu di-reset).
- [ ] Apakah perubahan menambah fungsi baru yang dipanggil frontend? → tambahkan ke `RPC_WHITELIST` di `Code.gs`.
- [ ] Apakah ada perubahan secret push? → sinkronkan sheet `Settings` + secret env Pages (`wrangler pages secret put`).
- [ ] Tes di lingkungan aman dulu bila memungkinkan, baru deploy live.

### 6.3 Panduan perubahan umum

**Mengubah koordinat / radius kantor**
1. Buka `Config.gs` → ubah `RESTAURANT_LAT`, `RESTAURANT_LNG`, atau `DEFAULT_GPS_RADIUS_M`.
2. Radius juga bisa diatur dinamis di sheet `Settings` (key `gps_radius_m`) lewat Administrasi.
3. Push + version + deploy, lalu tes check-in dari kantor.

**Menambah kolom di sheet (mis. sheet `Employees`)**
1. Tambahkan nama kolom di `SHEET_HEADERS.Employees` di `Config.gs`.
2. **Tambahkan header kolom juga di Spreadsheet** (baris 1), supaya `appendRow`/`rowsToObjects_` membaca kolom baru.
3. Kalau halaman perlu menampilkannya, sesuaikan render di `Index.html`.
4. Ingat: value `Date` di kolom baru harus disanitasi (`toJsonSafe_` otomatis di `rowsToObjects_`).

**Menambah role baru**
1. Tambah role ke `CONFIG.ROLES` dan `ROLE_PERMISSIONS` di `Config.gs`.
2. Sesuaikan dropdown/UI role di `Index.html` jika ada.
3. Tambahkan guard `requireRole`/`requirePermission` di fungsi server yang relevan.

**Menambah halaman baru (frontend)**
1. Buat fungsi render (mis. `renderFoo`) di partial yang sesuai (`js-pages-*.html`).
2. Daftarkan di `ROUTES` (`js-routes.html`) dan tambahkan ke `ROLE_PERMISSIONS` di `Config.gs`.
3. Tambahkan endpoint/helper di service object frontend & fungsi backend di `.gs`.
4. Tambahkan fungsi ke `RPC_WHITELIST` (`Code.gs`), lalu deploy GAS + build & deploy Pages.

**Mengubah teks label (mis. nama restoran di panel GPS)**
- Badge lokasi panel GPS ada di `renderAttendance` di `Index.html` (`#loc-badge`). Teks "Feast Uluwatu" ditampilkan saat GPS di dalam radius.

**Menambah event push baru**
1. Cari titik di `.gs` tempat event terjadi (mis. `publishRoster`, `approveRequest`).
2. Panggil `notifyEmployees_(employeeIds, judul, body, 'route', { tag })` untuk karyawan tertentu,
   atau `notifyManagers_(judul, body, 'route')` untuk semua Admin/Manager.
3. `notify_` tidak pernah melempar error (push gagal tidak menggagalkan operasi bisnis).
4. Deploy GAS, lalu uji lewat `sendTestPush`/event nyata.

### 6.4 Trik debugging cepat

- **Frontend error** → buka DevTools browser (F12) → tab Console. Pesan yang dimulai "Backend tidak tersedia" berarti bukan dibuka sebagai GAS Web App.
- **Backend error** → Editor Apps Script → menu **Executions / Log Eksekusi** untuk melihat stack trace.
- **Error "Sesi kedaluwarsa"** → wajar setelah idle/refresh; login ulang.
- **Perubahan belum terlihat** → pastikan sudah `clasp deploy -i ... -V ...` ke deployment live, lalu hard refresh.
- **Push tidak muncul** → cek 4 hal: (1) `push_enabled=true` di Administrasi; (2) secret sheet === secret env Pages; (3) `Notification.permission === 'granted'` (toggle di Akun Saya); (4) SW versi terbaru (`sw.js` `VERSION`). Kirim `sendTestPush` dari akun sendiri sebagai uji cepat.
- **Verifikasi trigger reminder** → login admin lalu panggil `listPushTriggers` (harus muncul handler `sendCheckInReminders_` tipe CLOCK).

---

Saat ada perubahan perilaku penting, perbarui bagian Risk Map & Change Guide agar tetap akurat.
