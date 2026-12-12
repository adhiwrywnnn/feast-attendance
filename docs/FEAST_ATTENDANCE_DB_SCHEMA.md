# FEAST Attendance System — Database Schema (v2)

Dokumentasi ini dibuat dari **dua sumber**: file `FEAST_ATTENDANCE_DB.xlsx` dan source code Google Apps Script (`FAS.zip`, 18 file `.gs`). Berbeda dari versi pertama, tipe data, enum, dan relasi di sini berasal dari kode, bukan tebakan.

**Arsitektur singkat:** Google Sheets sebagai database, Google Apps Script sebagai backend (RPC), Google Drive untuk file (selfie, foto profil, surat dokter, aset slip gaji), dan Cloudflare Pages/Worker (`feast-attendance.pages.dev`) sebagai edge untuk auth dan push.

**Cakupan pembacaan kode:** dibaca penuh: `Config`, `Setup`, `SheetService`, `AttendanceService`, `AutoAttendanceService`, `AuditService`, `RequestService`, `LeaveService`, `RosterService`, `PayrollService`, `AuthService`, `AnnouncementService`, `EmployeeService`, `AdminService`, dan 250 baris pertama `Code.gs`. Hanya dipindai sekilas: `PushService`, `ReportService`, `DriveService`. **Tidak ada di zip:** `Index.html` (frontend), `maintenance.html`, dan kode Cloudflare Worker (`functions/api/rpc.js`).

---

## Konvensi Penyimpanan Data

Semua kolom di Sheets berupa teks/angka biasa. Konvensi yang dipakai kode:

| Jenis | Format di sheet | Catatan |
|-------|-----------------|---------|
| Tanggal (`Date`, `DateStart`, `DateEnd`, `ExpiresAt`, `HireDate`*) | teks `yyyy-MM-dd` | *`HireDate` di Excel kamu tersimpan sebagai Excel serial (data lama/manual), sedangkan kode baru menulis teks `yyyy-MM-dd` |
| Jam (`CheckInTime`, `CheckOutTime`, `TimeStart`, `TimeEnd`, `StartTime`, `EndTime`) | teks `HH:mm` | Ditulis dengan `writeTextSafe_` (format `@`) supaya tidak diubah Sheets. `ShiftMaster` di Excel kamu masih fraksi hari; kode membaca keduanya via `fmtTimeHHmm_` |
| Timestamp (`DateSubmitted`, `ApprovedAt`, `CreatedAt`, `PublishedAt`, `ImportedAt`, `Timestamp`, `EffectAppliedAt`, `LastUsedAt`) | string ISO 8601 UTC (`toISOString()`) | |
| `Period` | teks `YYYY-MM` | Selalu dipaksa format teks. Lihat aturan periode di bawah |
| Boolean (`Active`) | `TRUE` / `FALSE` | |
| ID | `<PREFIX>-<8 hex huruf besar>` dari `genId()` | Prefix tercantum per tabel |

**Aturan periode (cut-off tanggal 26):** label periode `YYYY-MM` mencakup **tanggal 26 bulan sebelumnya sampai tanggal 25 bulan tersebut**. Contoh: `2026-10` = 26 Sep – 25 Okt 2026 (sesuai kolom Roster di Excel kamu: serial 46291–46320).

**Konvensi akses:** kode membaca kolom **berdasarkan nama header**, bukan posisi. Jadi urutan kolom di Excel yang berbeda dari `SHEET_HEADERS` (mis. `Attendance.Status`, `Requests.Reason`/`TimeEnd`) tidak jadi masalah. Fungsi `ensureHeaders_()` otomatis menyisipkan kolom yang hilang.

---

## Daftar Tabel

| # | Tabel | Kelompok | Ada di Excel? |
|---|-------|----------|:---:|
| 1 | [Users](#1-users) | Auth | ✔ |
| 2 | [Employees](#2-employees) | Master | ✔ |
| 3 | [Departments](#3-departments) | Master | ✔ |
| 4 | [Positions](#4-positions) | Master | ✔ |
| 5 | [ShiftMaster](#5-shiftmaster) | Master | ✔ |
| 6 | [Roster](#6-roster) | Jadwal | ✔ |
| 7 | [ROSTER_ARCHIVE](#7-roster_archive) | Jadwal | ✘ (dibuat otomatis) |
| 8 | [RosterMeta](#8-rostermeta) | Jadwal | ✔ |
| 9 | [Attendance](#9-attendance) | Absensi | ✔ |
| 10 | [Requests](#10-requests) | Absensi | ✔ |
| 11 | [LeaveBalance](#11-leavebalance) | Absensi | ✔ |
| 12 | [Announcements](#12-announcements) | Komunikasi | ✔ |
| 13 | [AnnouncementReads](#13-announcementreads) | Komunikasi | ✘ **belum ada di Excel** |
| 14 | [PushSubscriptions](#14-pushsubscriptions) | Komunikasi | ✔ |
| 15 | [PayrollHistory](#15-payrollhistory) | Payroll | ✔ |
| 16 | [Payslips](#16-payslips) | Payroll | ✔ |
| 17 | [AuditLog](#17-auditlog) | Sistem | ✔ |
| 18 | [Settings](#18-settings) | Sistem | ✔ |

---

## 1. Users

Akun login. Satu user maksimal terhubung ke satu karyawan.

| Kolom | Tipe | Keterangan |
|-------|------|------------|
| `Username` | string | **PK**. Disimpan huruf kecil. Regex `^[a-z0-9._-]{3,40}$` |
| `FullName` | string | Maks 100 karakter |
| `PasswordHash` | string | Format `sha256i$<iterasi>$<hex>` (SHA-256 iteratif, saat ini 1000 iterasi). Hash lama (64 hex tanpa prefix) otomatis dimigrasi saat login |
| `Salt` | string | UUID |
| `Role` | enum | `Administrator` \| `Manager` \| `Payroll` \| `Employee` |
| `Department` | string | → `Departments.Name` |
| `EmployeeID` | string | **FK** → `Employees.EmployeeID`. Kosong untuk akun `admin` bawaan |
| `ProfilePhoto` | string | ID file Google Drive (data URI lama masih didukung) |
| `Active` | boolean | Hanya user aktif yang diekspor untuk edge auth |

**Kebijakan password:** minimal 8 karakter, wajib huruf besar, huruf kecil, angka, dan simbol. Password sementara 12 karakter, acak (CSPRNG).

## 2. Employees

| Kolom | Tipe | Keterangan |
|-------|------|------------|
| `EmployeeID` | string | **PK**. Kode baru dari aplikasi: `EMP-XXXXXXXX`. **Data kamu memakai `K00001`/`F00002`/`B00005`** (prefix K=Kitchen, F=Floor, B=Bar), jadi diisi manual atau lewat import |
| `EmployeeNumber` | string | Dari aplikasi: `FU-####`. Di data kamu sama dengan `EmployeeID`. Dipakai juga sebagai kunci alternatif saat import roster |
| `FullName` | string | Maks 100 |
| `Nickname` | string | Dari aplikasi: kata pertama nama. **Dipakai sebagai kolom `NAME` di Roster** |
| `Department` | string | → `Departments.Name` |
| `Position` | string | → `Positions.Name` |
| `HireDate` | date | |
| `Phone` | string | Maks 20 |
| `Email` | string | Opsional, divalidasi formatnya |
| `Active` | boolean | Nonaktif via `deactivateEmployee` (soft delete) |

## 3. Departments

| Kolom | Tipe | Keterangan |
|-------|------|------------|
| `DepartmentID` | string | **PK**. Seed: `DEP0`, `DEP1`, … |
| `Name` | string | Seed: Kitchen, Bar, Floor, Administration, General |
| `Active` | boolean | Hanya departemen aktif yang valid sebagai target Announcement |

## 4. Positions

| Kolom | Tipe | Keterangan |
|-------|------|------------|
| `PositionID` | string | **PK**. Seed: `POS<Dept><n>` |
| `Name` | string | |
| `Department` | string | → `Departments.Name` |
| `Active` | boolean | |

## 5. ShiftMaster

| Kolom | Tipe | Keterangan |
|-------|------|------------|
| `Code` | string | **PK**, huruf besar. Regex aman: `^[A-Z0-9._-]{1,10}$` |
| `Name` | string | Maks 40 |
| `StartTime` | time `HH:mm` | Kosong untuk kode non-kerja |
| `EndTime` | time `HH:mm` | Kosong untuk kode non-kerja |
| `Active` | boolean | |

**Himpunan kode khusus (hardcode di `Config.gs`):**

| Konstanta | Isi | Fungsi |
|-----------|-----|--------|
| `OFF_SHIFT_CODES` | `OFF, EXOFF, DC, AL, UPL, PH` | Boleh jadi target `ChangeShift` walau tidak ada di ShiftMaster |
| `OVERNIGHT_SHIFT_CODES` | `E, E1, E2, E3` | Shift yang berakhir di hari berikutnya. Check-out sah di pagi hari berikutnya |
| `auto_fill_codes` (Settings) | `OFF,EXOFF,DC,PH,AL,UPL,ON` | Kode roster yang otomatis dibuatkan baris Attendance |

## 6. Roster

Format **grid lebar** (bukan tabel biasa), sengaja meniru spreadsheet jadwal eksternal supaya bisa copy-paste.

| Posisi | Isi |
|--------|-----|
| Baris 1 | `NAME` \| `EMP ID` \| `<tanggal>` \| `<tanggal>` … (sel tanggal bertipe Date, format `dd-mmm-yy`) |
| Baris 2 | kosong \| kosong \| nama hari (`Sat`, `Sun`, …) |
| Baris 3+ | satu baris per karyawan: nama (nickname/nama lengkap) \| EmployeeID \| kode shift per tanggal |

- Kolom tanggal ditambahkan ke kanan secara otomatis (`ensureDateColumns_`).
- Isi sel = `ShiftMaster.Code` atau kode off (huruf besar).
- Kolom lebih tua dari **60 hari** dipindah ke `ROSTER_ARCHIVE` dan dihapus dari grid (maksimal sekali per hari).
- Pencarian karyawan memakai kolom `EMP ID`, bukan `NAME`.

> **Saran migrasi:** normalisasi ke `RosterEntry(EmployeeID, Date, ShiftCode)` — persis bentuk yang sudah dipakai `ROSTER_ARCHIVE`.

## 7. ROSTER_ARCHIVE

Dibuat otomatis saat pertama kali ada kolom roster yang diarsipkan. Belum ada di Excel kamu.

| Kolom | Tipe | Keterangan |
|-------|------|------------|
| `Date` | date | `yyyy-MM-dd` |
| `EmployeeID` | string | **FK** → `Employees.EmployeeID` |
| `ShiftCode` | string | |

## 8. RosterMeta

| Kolom | Tipe | Keterangan |
|-------|------|------------|
| `Period` | string `YYYY-MM` | **PK** |
| `PublishedBy` | string | **Nama lengkap** publisher (bukan username) |
| `PublishedAt` | timestamp | |
| `Status` | enum | `Published` (satu-satunya nilai yang ditulis kode) |

Publish roster juga: (1) mengirim push ke semua karyawan aktif, (2) memotong saldo cuti untuk sel `AL` baru dan me-refund `AL` yang dihapus (lihat `LeaveBalance`).

## 9. Attendance

Satu baris per karyawan per tanggal (tidak ada unique constraint di sheet; keunikan dijaga kode dengan script lock).

| Kolom | Tipe | Keterangan |
|-------|------|------------|
| `AttendanceID` | string | **PK**, `ATT-XXXXXXXX` |
| `EmployeeID` | string | **FK** → `Employees` |
| `Date` | date | Tanggal **mulai** shift (shift overnight tetap satu baris) |
| `ShiftCode` | string | **FK** → `ShiftMaster.Code`. Diambil dari Roster saat check-in |
| `CheckInTime` | time `HH:mm` | Kosong pada baris auto-fill |
| `CheckInLat` / `CheckInLng` | number | Koordinat dari klien. Kosong jika dibuat dari Correction |
| `CheckInGps` | string | Selalu `Valid` (check-in di luar radius ditolak, tidak disimpan) |
| `CheckInPhoto` | string | ID file Drive. Diisi **belakangan** oleh RPC `uploadCheckInSelfie` |
| `CheckInNote` | string | Maks 500 karakter |
| `CheckOutTime` / `CheckOutLat` / `CheckOutLng` / `CheckOutGps` / `CheckOutPhoto` / `CheckOutNote` | | Sama seperti check-in |
| `Status` | enum | `On Time` \| `Late` \| `Early Leave` \| `Incomplete` \| `Libur` \| `On Call` |
| `LateMin` | integer | Menit terlambat **setelah** toleransi (`late_tolerance_min`) |
| `EarlyMin` | integer | Menit pulang lebih awal (tanpa toleransi) |

**Aturan `Status`** (`attendanceMetrics_`): tanpa check-in → `Incomplete`; `LateMin>0` → `Late`; else `EarlyMin>0` → `Early Leave`; else `On Time`. Prioritas **Late > Early Leave > On Time**; pada hari yang terlambat sekaligus pulang awal, status tetap `Late` dan `EarlyMin` tetap tersimpan.

**Baris auto-fill:** trigger harian (default jam 10:00) membuat baris placeholder untuk karyawan aktif yang kode roster-nya ada di `auto_fill_codes`: `Status = On Call` bila kode `ON`, selain itu `Libur`; `LateMin = EarlyMin = 0`; tanpa jam/foto. Jika karyawan kemudian benar-benar check-in, baris itu **di-upgrade di tempat** (ID tetap).

**Validasi check-in/out:** jarak Haversine ke kantor ≤ `gps_radius_m`; selisih lokasi klaim vs lokasi IP (Cloudflare) ≤ 300 km; selfie wajib (maks 1,5 MB, divalidasi MIME + magic bytes).

## 10. Requests

Pengajuan karyawan dengan alur persetujuan.

| Kolom | Tipe | Keterangan |
|-------|------|------------|
| `RequestID` | string | **PK**, `REQ-XXXXXXXX` |
| `EmployeeID` | string | **FK** → `Employees` (pengaju) |
| `Type` | enum | `Leave` \| `Overtime` \| `Correction` \| `PH` \| `ChangeShift` \| `SickLeave` \| `ShiftSwap` \| `EarlyLeave` |
| `DateSubmitted` | timestamp | |
| `DateStart` / `DateEnd` | date | `DateEnd` default = `DateStart` |
| `TimeStart` / `TimeEnd` | time | Arti tergantung `Type` (tabel di bawah) |
| `ShiftCode` / `ShiftCode2` | string | Shift awal / shift tujuan |
| `ColleagueID` | string | **FK** → `Employees` (khusus `ShiftSwap`) |
| `ColleagueName` | string | Denormalisasi |
| `Attachment` | string | ID file Drive surat dokter (khusus `SickLeave`; gambar atau PDF, maks ±2 MB) |
| `Reason` | string | Wajib, maks 500 |
| `Status` | enum | `Pending` → `Approved` \| `Rejected` |
| `ApprovedBy` | string | **Nama lengkap** approver (bukan username); juga terisi saat ditolak |
| `ApprovedAt` | timestamp | |
| `Notes` | string | Alasan penolakan, atau log error efek (`[Effect] …`, `[Backfill] …`) |
| `EffectStatus` | enum | `Processing` → `Applied` \| `Failed` |
| `EffectAppliedAt` | timestamp | |

**Pemakaian kolom & efek saat disetujui:**

| Type | Kolom yang dipakai | Efek saat Approve |
|------|-------------------|-------------------|
| `Leave` | `DateStart`, `DateEnd` | Validasi sisa saldo saat submit; saat approve `LeaveBalance.Used` bertambah (hari yang sudah ditandai `AL` di roster tidak dihitung dua kali) |
| `Overtime` | `TimeStart`, `TimeEnd` (durasi ≠ 0) | Tidak ada efek otomatis |
| `Correction` | `TimeStart` = jam masuk koreksi, `TimeEnd` = jam keluar koreksi | Update/buat baris `Attendance`, status dihitung ulang |
| `PH` | tanggal + alasan | Tidak ada efek otomatis di kode yang dibaca |
| `ChangeShift` | `DateStart`, `ShiftCode` (awal), `ShiftCode2` (tujuan) | Set sel Roster ke `ShiftCode2` |
| `SickLeave` | rentang tanggal, `Attachment` | Roster = `DC` untuk tiap tanggal + buat baris Attendance placeholder |
| `ShiftSwap` | `DateStart`, `ColleagueID`, `ShiftCode` = shift rekan, `ShiftCode2` = shift pengaju | Tukar dua sel Roster (pengaju & rekan) |
| `EarlyLeave` | `TimeStart` = jam pulang seharusnya, `TimeEnd` = jam pulang diminta (harus lebih awal) | Set `CheckOutTime`, `EarlyMin`, `Status = Early Leave` |

**Aturan lain:** hanya `Administrator`/`Manager` yang bisa approve/reject; tidak boleh approve pengajuan sendiri; request duplikat (karyawan+jenis+tanggal+jam sama, `Pending`, <5 menit) dikembalikan tanpa membuat baris baru; hanya satu `ShiftSwap` `Pending` per tanggal untuk pasangan yang sama.

## 11. LeaveBalance

| Kolom | Tipe | Keterangan |
|-------|------|------------|
| `EmployeeID` | string | **PK composite**, **FK** → `Employees` |
| `Year` | integer | **PK composite**. Tahun diambil dari **tanggal cuti**, bukan tahun publish (periode 26–25 bisa lintas tahun) |
| `Quota` | number | Default dari `Settings.leave_default_quota` (fallback 12) |
| `Used` | number | Tidak pernah < 0 |
| `Adjusted` | number | Penyesuaian manual |

Sisa = `Quota + Adjusted − Used`. Baris dibuat otomatis (lazy) saat pertama dibutuhkan.

**Pemotongan dari roster:** saat roster dipublish, sel `AL` baru memotong `Used` (kecuali tanggal itu sudah tercakup request `Leave` yang disetujui), dan `AL` yang dihapus di-refund. Snapshot sel `AL` per periode disimpan di **Script Properties** (`roster_al_<period>`, bukan di sheet) agar idempotent.

## 12. Announcements

| Kolom | Tipe | Keterangan |
|-------|------|------------|
| `AnnouncementID` | string | **PK**, `ANN-XXXXXXXX` |
| `Title` | string | Maks 200 |
| `BodyHtml` | string (HTML) | Disanitasi: hanya `p b strong i em u a ul ol li br`; link hanya `http(s)`; maks 8000 karakter |
| `Author` | string | → `Users.Username` |
| `AuthorName` | string | Denormalisasi |
| `Audience` | string | `ALL`, atau **string JSON array nama departemen** (mis. `["Kitchen","Bar"]`) |
| `ExpiresAt` | date | Opsional; tidak boleh di masa lalu saat dibuat |
| `Status` | enum | `Draft` \| `Published` \| `Archived` |
| `CreatedAt` | timestamp | |
| `PublishedAt` | timestamp | |

Hanya `Administrator` yang membuat/mengubah. Pengumuman `Published` tidak bisa diedit (harus di-archive).

## 13. AnnouncementReads

> **Belum ada di Excel kamu.** Tabel ini dibuat otomatis oleh `ensureHeaders_` saat pertama kali ada karyawan menandai pengumuman terbaca. Jika sheet-nya belum ada, `markAnnouncementRead` akan gagal dengan "Sheet not found" — sebaiknya dibuat manual.

| Kolom | Tipe | Keterangan |
|-------|------|------------|
| `ReadID` | string | **PK**, `RD-XXXXXXXX` |
| `AnnouncementID` | string | **FK** → `Announcements` |
| `EmployeeID` | string | **FK** → `Employees` |
| `ReadAt` | timestamp | |

## 14. PushSubscriptions

| Kolom | Tipe | Keterangan |
|-------|------|------------|
| `EmployeeID` | string | **FK** → `Employees` |
| `Username` | string | **FK** → `Users` |
| `Endpoint` | string (URL) | **Kunci unik de facto**: jika endpoint sudah ada, baris di-update, bukan duplikat |
| `KeysP256dh` | string | Kunci publik subscription |
| `KeysAuth` | string | Auth secret subscription (sensitif) |
| `CreatedAt` | timestamp | |
| `LastUsedAt` | timestamp | |

Endpoint yang dilaporkan kedaluwarsa oleh worker otomatis dihapus.

## 15. PayrollHistory

| Kolom | Tipe | Keterangan |
|-------|------|------------|
| `PayrollID` | string | **PK**, `PR-XXXXXXXX` |
| `Period` | string `YYYY-MM` | |
| `ImportedBy` | string | Nama lengkap |
| `ImportedAt` | timestamp | Juga dipakai sebagai **tanggal terbit slip** |
| `EmployeeCount` | integer | |
| `TotalAmount` | number | Jumlah `Net` |
| `Status` | enum | `Draft` → `Published` |

## 16. Payslips

| Kolom | Tipe | Keterangan |
|-------|------|------------|
| `PayslipID` | string | **PK**, `PS-XXXXXXXX` |
| `PayrollID` | string | **FK** → `PayrollHistory` |
| `EmployeeID` | string | **FK** → `Employees` |
| `Period` | string `YYYY-MM` | |
| `Gross` | number | Dari file import |
| `Deductions` | number | Dari file import |
| `Net` | number | `Gross − Deductions` saat import |
| `Status` | enum | `Draft` \| `Published` (karyawan hanya bisa unduh yang `Published`) |
| `JmlHariKerja` | number | |
| `BankTransfer` | string | Format `"<Nama Bank> - <No Rekening>"` |

**Kolom komponen bersifat dinamis**, ditentukan registry JSON di `Settings.payroll_components` (fallback ke `DEFAULT_PAYROLL_COMPONENTS` di kode). Setiap komponen punya `type` (`income` / `deduct`), `label`, `key` (nama kolom), `exportKey`, `aliases`. Bawaan:

| Tipe | Kolom |
|------|-------|
| income | `Gaji`, `UangMakan` (total; per hari = ÷ `JmlHariKerja`), `ServiceCharge`, `Overtime`, `TunjanganJKN`, `TunjanganJKK`, `TunjanganJKM`, `TunjanganJHT`, `TunjanganJKP` |
| deduct | `PremiJKN`, `PremiJKNKaryawan`, `PremiJKK`, `PremiJKM`, `PremiJHT`, `PremiJHTKaryawan`, `PremiJKP`, `PPH21`, `Kasbon`, `Terlambat`, `OverPaymentSC` |

Menambah komponen di Settings otomatis menambah kolom baru di sheet (`ensurePayslipHeaders_`). **PDF slip menghitung ulang** total income/deduction/take-home dari komponen, jadi bisa berbeda dari `Gross`/`Deductions`/`Net` bila data import tidak konsisten.

## 17. AuditLog

| Kolom | Tipe | Keterangan |
|-------|------|------------|
| `LogID` | string | **PK**, `LOG-XXXXXXXX` |
| `Timestamp` | timestamp | |
| `Actor` | string | **Nama lengkap** aktor (`session.fullName`), bukan username |
| `Role` | string | Role aktor saat aksi |
| `Action` | string | Kode aksi, mis. `LOGIN`, `LOGIN_EDGE`, `CHECK_OUT`, `SUBMIT_<TYPE>`, `APPROVE_REQUEST`, `REJECT_REQUEST`, `APPLY_<EFEK>`, `PUBLISH_ROSTER`, `UPDATE_ROSTER_CELL`, `IMPORT_ROSTER`, `IMPORT_PAYROLL`, `PUBLISH_PAYROLL`, `DOWNLOAD_PAYSLIP`, `CREATE_USER`, `RESET_PASSWORD`, `UPDATE_SETTINGS`, `ROSTER_LEAVE_DEDUCT`, `ROSTER_LEAVE_REFUND`, dst. |
| `Target` | string | Teks bebas (ID objek / ringkasan perubahan) |

Check-in **tidak** dicatat di AuditLog; check-out dicatat.

## 18. Settings

Key-value (`Key`, `Value`). Semua nilai tersimpan sebagai teks. Dibaca dengan cache 5 menit.

| Key | Contoh / default | Keterangan |
|-----|------------------|------------|
| `gps_radius_m` | `100` | Radius valid absen (10–1000 m) |
| `restaurant_lat` / `restaurant_lng` | `-8.8188761` / `115.1156128` | Koordinat kantor. **Lihat catatan #2** |
| `late_tolerance_min` | `5` | 0–120 menit |
| `leave_default_quota` | `12` | Kuota cuti default. **Belum ada di Excel kamu** (kode memakai fallback 12) |
| `maintenance_mode` | `FALSE` | |
| `perf_trace` | `true`/`false` | Opsional, log performa. Belum ada di Excel (default off) |
| `auto_fill_enabled` / `auto_fill_hour` / `auto_fill_codes` | `TRUE` / `10` / `OFF,EXOFF,DC,PH,AL,UPL,ON` | Auto-fill Attendance |
| `drive_profile_folder_id`, `drive_sickleave_folder_id`, `attendance_selfie_folder_id` | ID folder Drive | |
| `last_selfie_cleanup_period` | periode terakhir cleanup | Cleanup selfie berkala |
| `payslip_logo_file_id`, `payslip_signature_file_id`, `payslip_font_{regular,medium,semibold,bold}_file_id` | ID file Drive | Aset slip gaji |
| `payslip_penandatangan`, `payslip_perusahaan`, `payslip_lokasi` | | Teks di slip gaji |
| `payroll_components` | string JSON | Registry komponen payroll (opsional) |
| `push_enabled`, `push_worker_url`, `push_vapid_public_key`, `push_reminder_advance_min` | | Konfigurasi push |
| `push_shared_secret` | **rahasia** | Secret bersama ke worker push |
| `edge_auth_secret` | **rahasia** | Secret HMAC token `edge.*` dan ekspor user untuk edge auth |
| `audit_legacy_cutoff` | serial tanggal | **Ada di Excel, tidak dipakai di kode yang dibaca** |

---

## Hak Akses Role (`ROLE_PERMISSIONS`)

| Halaman | Administrator | Manager | Payroll | Employee |
|---------|:---:|:---:|:---:|:---:|
| dashboard, attendance, employees, roster, requests, payroll, announcement | ✔ | ✔ | ✔ | ✔ |
| approvals | ✔ | ✔ | ✘ | ✘ |
| reports | ✔ | ✔ | ✔ | ✘ |
| analytics | ✔ | ✔ | ✘ | ✘ |
| administration, audit-log | ✔ | ✘ | ✘ | ✘ |

Catatan per aksi (di luar tabel): edit roster/publish roster = Administrator + Manager; import/publish payroll = Administrator + Payroll; CRUD karyawan, user, shift, settings, announcement = Administrator saja; Employee hanya melihat data miliknya (attendance, requests, payslip).

## Penyimpanan di Luar Sheet

Tidak semua state ada di Sheets. Ini perlu dipikirkan saat migrasi:

| Lokasi | Key | Isi |
|--------|-----|-----|
| Script Properties | `sess_<token>` | Sesi login (TTL 6 jam) |
| Script Properties | `sessver_<username>` | Versi sesi (naik saat ganti/reset password → semua sesi lain dicabut) |
| Script Properties | `loginfail_<username>` | Penghitung login gagal (kunci keras di 20 kali, jeda eksponensial mulai kegagalan ke-2) |
| Script Properties | `roster_al_<period>` | Snapshot sel `AL` untuk pemotongan cuti |
| Script Properties | `roster_prune_last`, `push_rem_done`, `push_rem_out_done` | Penanda sekali-per-hari / pengingat terkirim |
| Script Properties | `edge_auth_secret` | Salinan secret (selain di Settings) |
| Script Properties + CacheService | `m:<Sheet>`, `tbl_<Sheet>`, `roster_grid*` | Cache baca sheet |
| Google Drive | folder selfie, profil, surat sakit | File biner; sheet hanya menyimpan ID file |
| Cloudflare (worker) | — | Tidak terlihat di source yang dikirim |

## Relasi Antar Tabel

```mermaid
erDiagram
    Departments ||--o{ Positions : has
    Departments ||--o{ Employees : has
    Positions ||--o{ Employees : holds
    Employees ||--o| Users : "login as"
    Employees ||--o{ Roster : "scheduled in"
    Employees ||--o{ ROSTER_ARCHIVE : archived
    Employees ||--o{ Attendance : records
    Employees ||--o{ Requests : submits
    Employees ||--o{ Requests : "colleague in swap"
    Employees ||--o{ LeaveBalance : has
    Employees ||--o{ Payslips : receives
    Employees ||--o{ PushSubscriptions : subscribes
    Employees ||--o{ AnnouncementReads : reads
    Announcements ||--o{ AnnouncementReads : "read by"
    ShiftMaster ||--o{ Roster : "code in"
    ShiftMaster ||--o{ Attendance : "shift"
    ShiftMaster ||--o{ Requests : "shift / shift2"
    PayrollHistory ||--o{ Payslips : contains
    Users ||--o{ Announcements : writes
    Users ||--o{ PushSubscriptions : owns
```

`AuditLog.Actor`, `RosterMeta.PublishedBy`, `Requests.ApprovedBy`, dan `PayrollHistory.ImportedBy` menyimpan **nama lengkap**, bukan `Username`, sehingga tidak bisa di-join ke `Users` secara andal (nama bisa berubah/ganda).

---

## Temuan & Hal yang Perlu Dicek

1. **Secret tersimpan di sheet dan terbaca lewat API.** `push_shared_secret` dan `edge_auth_secret` ada di `Settings` sebagai teks biasa. `configureEdgeAuthSecret_` sengaja menulis `edge_auth_secret` ke sheet, dan `getSettings()` mengembalikan **semua** key (termasuk dua secret ini) ke setiap Administrator. Nilai keduanya sudah ikut terkirim di file Excel yang kamu upload, jadi sebaiknya di-rotate. Di dokumen ini nilainya tidak ditulis.
2. **`restaurant_lat` / `restaurant_lng` di Excel rusak, tapi sistem masih jalan "kebetulan".** Nilai di sheet `-88188761` dan `1151156128`; seharusnya `-8.8188761` dan `115.1156128` (cocok dengan `CONFIG` di kode). Kode memvalidasi rentang (lat −90..90, lng −180..180), menolak nilai rusak itu, lalu memakai fallback dari `CONFIG`. Artinya **mengubah koordinat lewat Settings tidak akan berefek** sampai nilainya dibetulkan. Perbaiki sel-nya dan pastikan formatnya teks, bukan angka berlocale.
3. **Sheet `AnnouncementReads` belum ada di Excel.** Fitur "tandai terbaca" dan hitung unread bisa error sampai sheet ini dibuat (header: `ReadID, AnnouncementID, EmployeeID, ReadAt`).
4. **Kemungkinan bug `setLeaveQuota`.** Fungsi ini memanggil `updateRowByField(LEAVE_BALANCE, 'EmployeeID', …)` yang hanya mencocokkan `EmployeeID`, sehingga yang ter-update adalah **baris pertama** karyawan itu, belum tentu tahun yang dimaksud. Bermasalah begitu seorang karyawan punya lebih dari satu tahun di `LeaveBalance`.
5. **Tipe `PH` dan `Overtime` tidak punya efek otomatis** saat disetujui (hanya berubah status). Ini mungkin disengaja (diproses manual/payroll), tapi pastikan sesuai maksudmu.
6. **`Attendance` tidak punya foreign key ke `Requests`.** Hubungan koreksi/pulang-awal ke baris absensi hanya lewat `EmployeeID + Date`, tanpa kolom penghubung.
7. **Kode lama vs data nyata:** seed `ShiftMaster` di `Setup.gs` (mis. `M1` 07:00–15:00, `DC` = "Day Compensation") berbeda dari data live kamu (`M1` 08:00–16:00, `DC` = "Sick"). Data live yang berlaku; seed hanya dipakai saat `setupSpreadsheet()` dijalankan. **Hati-hati: `setupSpreadsheet()` memanggil `sh.clear()` pada semua sheet.**
8. **Kunci alternatif yang rapuh:** pencarian user/karyawan memakai pencocokan string penuh per sheet (`getAll` lalu filter) — nyaman di skala kecil, tapi inilah alasan ada banyak lapisan cache. Saat migrasi ke SQL, sebagian kode cache bisa dibuang.
9. **Belum terverifikasi:** isi `Index.html`, kode Cloudflare Worker, serta detail `ReportService`/`DriveService`/`PushService` (hanya dipindai). Jika ada tabel/state tambahan di worker (mis. D1/KV untuk cache auth edge), itu belum tercakup di dokumen ini.
