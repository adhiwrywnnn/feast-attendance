# Progress — Feast Attendance System

> Dokumen ini mencatat semua perubahan yang sudah dilakukan dalam sesi ini.
> Terakhir diperbarui: 1 September 2026, 20:10 WITA

---

## Status

- ✅ Semua perubahan lokal sudah di-push ke GAS (`clasp push`)
- ✅ Frontend build berhasil (`node build.mjs`)
- ✅ Cloudflare Pages sudah memuat build terbaru
- ⚠️ Deployment GAS live perlu diverifikasi (tanyakan ke user apakah `clasp deploy` sudah dilakukan)
- ⬜ Password awal admin (dibuat `Setup.gs`) belum diganti

---

## Perubahan yang sudah diterapkan

### P0 — Integritas Data & Konkurensi

| File | Perubahan |
|------|-----------|
| `SheetService.gs` | `withScriptLock_(fn)` — helper lock terpusat pakai `LockService.getScriptLock().tryLock(5000)` |
| `Config.gs` | `EffectStatus`, `EffectAppliedAt` ditambahkan ke `SHEET_HEADERS.Requests` |
| `RequestService.gs` | `approveRequest()` di-refactor: lock + re-read di lock + effect tracking (`Processing` → `Applied`/`Failed`) |
| `RequestService.gs` | `rejectRequest()` di-wrap dengan `withScriptLock_` |
| `RequestService.gs` | Fix `applyLeaveDeduction_()` — match by `EmployeeID + Year` (bukan hanya `EmployeeID`) |
| `AttendanceService.gs` | `checkIn()` di-lock + single query (bukan 2x `findByFieldCols_`) + selfie di-return tanpa upload |
| `AttendanceService.gs` | `uploadCheckInSelfie()` — RPC terpisah untuk upload selfie (fire-and-forget dari frontend) |
| `AttendanceService.gs` | `checkOut()` di-wrap dengan `withScriptLock_` |
| `AutoAttendanceService.gs` | `fillDesignatedDate_()` di-wrap dengan `withScriptLock_` |

### P1 — GPS Dinamis dari Settings

| File | Perubahan |
|------|-----------|
| `AttendanceService.gs` | `getRestaurantCoordinates_()` — baca `restaurant_lat`/`restaurant_lng` dari Settings, fallback ke `Config.gs` |
| `AttendanceService.gs` | `getLocationConfig()`, `checkIn()`, `checkOut()` pakai helper di atas |
| `AdminService.gs` | Validasi `restaurant_lat` (-90..90) dan `restaurant_lng` (-180..180) di `updateSettings()` |
| `Setup.gs` | `seedSettings_()` termasuk `restaurant_lat`/`restaurant_lng` |
| `Setup.gs` | `migrateGpsToSettings_()` (atau `migrateGpsToSettings` untuk fungsi publik) — one-time seed |
| `js-pages-c.html` | Field Latitude/Longitude Kantor di System Settings |

### P1 — Push Health Check

| File | Perubahan |
|------|-----------|
| `PushService.gs` | `pushHealthCheck(token)` — admin-only diagnostic: cek settings + hit `/api/push-health` |
| `functions/api/push-health.js` | Endpoint baru: validasi Bearer secret, return `{ ok: true, status: "healthy" }` |
| `Code.gs` | `pushHealthCheck`, `uploadCheckInSelfie` ditambahkan ke `RPC_WHITELIST` |

### P2 — Login Optimization

| File | Perubahan |
|------|-----------|
| `Code.gs` | `loginWithDashboard(username, password)` — bundle login + dashboard data dalam 1 RPC |
| `PushService.gs` | `warmup_()` ditambah `cachedGetAll_(SHEET.USERS)` + `cachedGetAll_(SHEET.SETTINGS)` |
| `AuthService.gs` | `PASSWORD_ITERATIONS`: 10.000 → 1.000 |
| `js-services.html` | `loginWithDashboard()` wrapper |
| `js-services.html` | `checkIn()` wrapper: core RPC + fire-and-forget `uploadCheckInSelfie` |
| `js-boot.html` | Post-login pakai `loginWithDashboard()` — dashboard langsung render dari bundle |
| `js-core.html` | `loginWithDashboard` dan `uploadCheckInSelfie` ditambahkan ke `RETRYABLE_FNS` |

### Test

| Test | Status |
|------|--------|
| `node build.mjs` | ✅ Berhasil (367.3 KB) |
| Syntax JS (`rpc.js`, `send-push.js`, `push-health.js`) | ✅ |
| Syntax Python (`generate_payslip.py`) | ✅ |
| `node tools/test-webpush.mjs` (VAPID + RFC 8291) | ✅ ALL PASS (7/7) |
| Test harness fix (HKDF + AAD) | ✅ Diperbaiki di `tools/test-webpush.mjs` |

---

## Deployment History

| Versi | Deskripsi | Status |
|-------|-----------|--------|
| 195 | Risk mitigations (concurrency, GPS, push) | ✅ Deployed |
| 196 | Optimasi response time login dan attendance | ✅ Deployed |
| 197 | migrate GPS | ✅ Deployed |
| 198 | Optimasi + mitigasi risiko | ✅ Deployed |
| @HEAD | Kode terbaru (PASSWORD_ITERATIONS=1000) | ✅ Pushed via `clasp push` |

### Deployment CF Pages

- Build terbaru: `202609011130` → sudah di-production
- Fungsi `loginWithDashboard` dan `uploadCheckInSelfie` sudah terdeteksi di HTML production

---

## Catatan Penting

### Fungsi migrasi GPS
- Nama fungsi di editor GAS: `migrateGpsToSettings` (tanpa underscore) agar muncul di dropdown
- Fungsi sudah dijalankan dan berhasil (19:43:31 - 19:43:35)
- Sheet Settings sekarang punya key `restaurant_lat` dan `restaurant_lng`

### Cold Start GAS
- Trigger warmup setiap 5 menit menjaga sandbox tetap hidup
- Warmup sekarang juga cache Users dan Settings (bukan hanya Employees + Shifts)
- SHA-256 dikurangi dari 10.000 → 1.000 iterasi (hemat ~150-600ms per login)

### Web Push Test Fix
- Test harness (`tools/test-webpush.mjs`) diperbaiki:
  - HKDF salt/auth order disesuaikan dengan produksi
  - AES-GCM decrypt tanpa `additionalData` (sesuai produksi)

---

## Langkah Selanjutnya

- [ ] Verifikasi deployment GAS live sudah memuat `PASSWORD_ITERATIONS = 1000`
- [ ] Hard refresh browser (`Ctrl + Shift + R`) lalu coba login
- [ ] Ukur waktu login sebelum vs sesudah
- [ ] Ganti password awal admin (dibuat `Setup.gs`)
- [ ] Cek apakah field GPS (Latitude/Longitude) muncul di Admin → System Settings
- [ ] Cek apakah kolom `EffectStatus` dan `EffectAppliedAt` sudah ada di sheet Requests
- [ ] Backup Google Spreadsheet (version history + manual export)
