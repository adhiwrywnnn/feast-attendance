# Cutover, Validasi, Rollback, dan Operasional

> Status: runbook perencanaan. Dokumen ini tidak menjalankan migrasi atau mengubah traffic produksi.

## 1. Tujuan operasional

Memindahkan source of truth dari Google ke Cloudflare dengan dampak pengguna sekecil mungkin, tanpa kehilangan transaksi, dan dengan bukti bahwa data target benar sebelum aplikasi dibuka kembali untuk operasi tulis.

Target pengalaman pengguna:

- Selama pembangunan: tidak ada perubahan pada aplikasi produksi.
- Saat cutover: window read-only/maintenance sekitar 10–15 menit, dijadwalkan di luar jam sibuk.
- Setelah cutover: UI/rute utama tetap dikenal pengguna; login ulang satu kali dapat diperlukan.
- Selama hypercare: Google tetap tersedia read-only untuk pembandingan dan referensi, bukan untuk input operasional baru.

## 2. Strategi non-disruptive

### Tahap A — Isolasi total

- Development dan staging menggunakan resource terpisah.
- Production tetap mengarah ke Pages Function yang meneruskan RPC ke GAS.
- Tidak ada schema Google, konfigurasi production, atau service account yang diubah untuk keperluan eksperimen.

### Tahap B — Snapshot dan data rehearsal

- Ambil salinan data Google melalui proses read-only.
- Import ke D1 staging/R2 staging.
- Jalankan semua test kontrak dan UAT di staging.
- Ulangi proses hingga waktu export/import/reconciliation dapat diprediksi.

### Tahap C — Shadow comparison yang aman

- Bandingkan hasil query baca penting antara Google dan Cloudflare menggunakan dataset yang sama.
- Fokus pada dashboard, shift hari ini, attendance history, roster, request pending, saldo leave, report, dan payroll summary.
- Jangan menyalurkan mutasi produksi yang sama ke dua source of truth secara permanen.
- Anomali dicatat sebagai issue data, issue rule bisnis, atau perbedaan presentasi yang disetujui.

### Tahap D — Blue/green cutover

- Backend lama (blue) dan backend Cloudflare (green) sama-sama siap.
- Satu routing switch mengubah backend aktif setelah data final tervalidasi.
- Endpoint/URL yang dipakai user dibuat stabil sehingga rollback routing sebelum write baru dapat dilakukan cepat.

## 3. Acceptance matrix per role

| Role | Skenario minimum | Bukti lulus |
|---|---|---|
| Employee | login, profile, check-in/out, selfie, riwayat, request, lihat payslip, push | Screenshot/record test dan audit record D1 |
| Manager | lihat tim, approval/reject, roster, report, announcement | Perubahan terlihat benar dan audit tercatat |
| Payroll | import preview, draft, publish, slip, export, total nominal | Count dan total dibandingkan dengan baseline |
| Administrator | user, employee, master data, settings, audit, retention action, health check | RBAC dan mutasi terotorisasi |
| System jobs | auto-fill, reminder check-in/out, push retry, file cleanup | Idempotency/dedupe terbukti pada retry |

## 4. Rencana pengujian

### Contract test

Tujuan: memastikan frontend lama dapat berbicara dengan compatibility API tanpa perubahan perilaku yang tidak disengaja.

Mencakup:

- Bentuk respons sukses dan error.
- Validasi session expired/unauthorized.
- Field yang dipakai UI saat ini.
- Pagination/filter/sort bila ada.
- Normalisasi tanggal, angka, dan nilai kosong.

### Unit test business rules

Prioritas tinggi:

- Hitung keterlambatan dan pulang awal.
- Shift overnight.
- Radius GPS dan validasi lokasi.
- Saldo leave, approval, reverse/reject.
- Correction attendance dan change shift.
- Payroll net/components/rounding.
- Permission matrix.
- Dedupe check-in, job, dan notification.

### Integration test

- Transaksi D1 approval leave yang memodifikasi lebih dari satu tabel.
- Publish payroll yang membuat outbox notification.
- Upload R2 dan akses file berdasarkan ownership.
- Queue retry serta subscription expired.
- Cron berulang untuk auto-fill/reminder/cleanup.

### E2E test

- Login per role dan navigasi halaman inti.
- Check-in dengan selfie dan check-out.
- Request sakit dengan attachment lalu approval.
- Perubahan shift, koreksi attendance, dan roster publish.
- Import payroll kemudian employee mengunduh payslip.
- Pengiriman/penerimaan push pada browser pengujian bila environment mengizinkan.

### Security test

- IDOR: employee A tidak dapat mengakses file/attendance/payslip employee B.
- Role escalation dan endpoint admin.
- Cookie/session expiry/revocation.
- Password reset/change dan login rate limit.
- Content type, ukuran, dan magic-byte upload.
- Injection SQL, input HTML announcement, CSV/Excel formula injection saat export.
- PII/GPS/token tidak muncul di log.

## 5. Rekonsiliasi data

### Rekonsiliasi tabel

| Domain | Pemeriksaan minimum |
|---|---|
| Users/employees | Count, ID unik, status aktif, relasi user-to-employee |
| Master data | Department, position, shift code aktif dan jam shift |
| Roster | Jumlah entry per periode, employee/date tanpa duplikat, shift code valid |
| Attendance | Jumlah per employee/tanggal, status, late/early, check-in/out presence |
| Requests | Count per type/status, attachment reference, approval metadata |
| Leave | Opening balance, ledger, used/adjusted/available per employee-tahun |
| Payroll | Run count, payslip count, gross/deduction/net per periode dan total |
| Announcements/push | Count active/published dan subscription aktif |
| Audit | Count, urutan waktu, actor/target tersedia bila dulu tersedia |

### Rekonsiliasi file

- Jumlah file manifest Google dibandingkan R2 per purpose.
- Ukuran dan checksum untuk file yang berhasil dipindahkan.
- Sampling pembacaan profile photo, selfie aktif, surat dokter, logo/signature/font payroll.
- Tidak ada object R2 tanpa metadata D1 setelah import selesai, kecuali karantina yang tercatat.
- Tidak ada metadata D1 `active` tanpa object R2.

### Ambang penerimaan

- Semua record wajib: 100% count dan ID mapping sesuai.
- Nominal payroll: 100% sama sampai level payslip dan total periode.
- File aktif: 100% manifest sesuai atau memiliki exception yang disetujui tertulis.
- Historical anomaly dari sistem lama boleh dipertahankan, tetapi harus masuk exception register; tidak boleh hilang diam-diam.

## 6. Runbook cutover hari H

### T-7 sampai T-2 hari

- Selesaikan UAT dan sign-off.
- Konfirmasi secret, domain, routing, D1 migration, binding R2/Queue, cron, monitoring, dan account access.
- Jalankan rehearsal penuh pada staging dari snapshot terbaru.
- Ukur durasi actual final import dan rekonsiliasi.
- Siapkan komunikasi kepada user: waktu read-only dan kemungkinan login ulang.
- Buat backup Google Sheets/Drive sesuai kebijakan serta backup/export D1 target bila sudah berisi rehearsal data.

### T-1 hari

- Bekukan perubahan schema/fitur pada aplikasi lama dan aplikasi baru.
- Pastikan tidak ada import payroll besar atau bulk update roster terjadwal selama cutover.
- Siapkan daftar kontak incident dan keputusan go/no-go.
- Pastikan dashboard observabilitas, alert, dan runbook dapat diakses.

### T-0 sebelum maintenance

- Catat watermark data terakhir dari semua sumber dan timestamp mulai cutover.
- Jalankan health check backend baru tanpa mengalihkan traffic.
- Aktifkan banner/pemberitahuan maintenance yang menyatakan operasi tulis akan sebentar tidak tersedia.

### Window read-only

1. Blokir mutasi baru pada aplikasi lama; halaman baca masih boleh tersedia bila aman.
2. Ekspor delta terakhir dari Google setelah watermark sebelumnya.
3. Import delta ke D1 dan file delta ke R2.
4. Jalankan migration schema yang belum diterapkan, jika ada dan sudah diverifikasi di staging.
5. Jalankan rekonsiliasi cepat otomatis: counts, payroll totals, attendance hari berjalan, request pending, dan object manifest.
6. Lakukan smoke test pada Worker dengan akun test per role.
7. Ambil keputusan go/no-go bersama owner bisnis.

### Go-live

1. Alihkan routing API ke Worker Cloudflare native.
2. Pastikan static frontend mengarah pada endpoint baru tanpa perubahan UI yang tidak perlu.
3. Validasi login, dashboard, check-in test account, roster read, request read, payroll read, dan health check.
4. Buka kembali mutasi pengguna.
5. Pantau error, latency, D1 error, Queue backlog, dan request unauthorized secara real-time.

### Setelah go-live

- Tandai Google sebagai read-only/legacy.
- Jangan izinkan operator melakukan perubahan manual yang kemudian dianggap data aktif di Google.
- Catat semua issue dalam hypercare log dengan timestamp, severity, root cause, dan keputusan.

## 7. Keputusan go/no-go

### Go jika seluruh kondisi berikut terpenuhi

- D1 schema/migration berada pada versi yang disetujui.
- Rekonsiliasi wajib lulus.
- R2 manifest file aktif lulus.
- Smoke test setiap role lulus.
- Monitoring/log/error alert aktif.
- Pemilik bisnis hadir atau memberikan otorisasi tertulis.

### No-go jika salah satu kondisi berikut terjadi

- Payroll total/record tidak sama.
- Ada duplikasi attendance atau roster tanggal yang tidak dapat dijelaskan.
- File medis/payslip/profile penting tidak dapat diakses sesuai permission.
- Role authorization gagal atau endpoint admin dapat diakses role salah.
- D1/R2/Queue/secret binding tidak sehat.
- Durasi import melebihi window tanpa keputusan eksplisit untuk memperpanjang.

## 8. Rollback dan forward recovery

### Sebelum ada write di backend baru

Rollback cepat aman: kembalikan routing ke backend GAS. Karena Google masih source of truth dan tidak ada data baru di D1 yang diterima dari user, tidak ada kehilangan transaksi.

### Setelah ada write di backend baru

Rollback routing langsung ke GAS **tidak aman** karena Google tidak memiliki transaksi yang baru terjadi di D1. Pilihan yang disetujui harus salah satu dari berikut:

1. **Forward fix**: perbaiki Worker/D1 sambil aplikasi tetap di backend baru. Ini opsi utama.
2. **Controlled recovery ke Google**: ekspor delta transaksi D1, validasi, dan impor terkontrol ke Google sebelum routing dikembalikan. Ini perlu runbook khusus dan persetujuan bisnis.
3. **Read-only incident mode**: tahan operasi tulis sambil menentukan recovery, tetapi data baca tetap dari D1 bila aman.

Oleh sebab itu, hypercare dan smoke test sebelum membuka writes adalah bagian wajib, bukan opsional.

## 9. Hypercare 30 hari

### Monitoring harian

- Availability dan error rate endpoint.
- Latency login, dashboard, attendance, roster, report, payroll.
- D1 query failure/timeout dan Queue backlog/retry/dead-letter.
- R2 upload/download failure dan unauthorized file access attempt.
- Cron completion, duplicate suppression, dan missed reminder.
- Perbedaan attendance/leave/payroll terhadap snapshot/expected result.

### Rekonsiliasi periodik

- Harian: attendance hari berjalan, auto-fill, request effect, push outcome.
- Mingguan: roster, active employee, file cleanup/retention, audit event volume.
- Setiap payroll: employee count, gross, deductions, net, komponen, publish/payslip access.

### Exit hypercare

- Minimal satu siklus payroll berhasil.
- Tidak ada defect severity tinggi yang belum memiliki mitigasi.
- Backup/export dan restore rehearsal sukses.
- Owner bisnis menyetujui source of truth Cloudflare.

## 10. Dekomisioning Google

Tidak dilakukan otomatis. Prasyaratnya:

- Retensi dan backup memenuhi kebijakan perusahaan.
- Semua file dan record aktif tervalidasi di Cloudflare.
- Tidak ada proses operasional yang masih menulis Google.
- Integrasi/secret GAS dicabut secara terencana.
- Archive export Google disimpan di lokasi yang disetujui.
- Otorisasi tertulis tersedia sebelum menghapus/menutup resource Google.

## 11. Dokumentasi operasional yang harus tersedia sebelum go-live

- Daftar environment, owner, domain, dan resource Cloudflare.
- Data dictionary D1 dan migration history.
- RBAC matrix dan daftar endpoint.
- Runbook incident, backup/export, restore, secret rotation, dan key VAPID.
- Runbook upload/file access/retention.
- Runbook cutover dan controlled recovery.
- Test evidence, UAT sign-off, exception register migrasi, dan hypercare log.
