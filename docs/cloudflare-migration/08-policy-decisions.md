# Policy Decision Log

Dokumen ini mencatat keputusan kebijakan yang diberikan untuk migrasi Feast
Attendance. Dokumen ini tidak mengubah data produksi, routing, deployment, atau
retention job. Keputusan yang masih membutuhkan detail tambahan tetap menjadi
blocker sebelum modul terkait diaktifkan.

## Keputusan yang sudah diberikan

| Area | Keputusan | Dampak rancangan |
|---|---|---|
| Selfie absensi | Dihapus 30 hari setelah akhir periode roster 26–25 | Untuk work date dalam periode `YYYY-MM`, expiry dihitung dari tanggal 25 periode tersebut + 30 hari; cleanup harus idempoten |
| Surat dokter | Disimpan 1 tahun sejak request disetujui | Akses diberikan kepada karyawan pemilik, Manager, Administrator, dan Payroll; file tetap privat |
| Audit log | Disimpan 5 tahun dan append-only; setelah itu diarsipkan | Arsip tidak boleh mengubah event sumber; jalur/lokasi arsip harus ditetapkan sebelum job aktif |
| Legal hold | Berlaku untuk semua data/file terkait kebijakan ini | Hanya Administrator yang boleh memasang atau melepas hold; cleanup tidak boleh menghapus objek yang ditahan |
| GPS | Koordinat penuh disimpan sampai akhir periode roster 26–25 + 30 hari | Setelah expiry, koordinat harus dipurge tanpa menyalin presisi ke log/audit; akses dibatasi pada role yang disetujui |
| Roster | Editable langsung pada entry yang sama, termasuk setelah publish | Mutasi harus menghasilkan audit dan mempertahankan `id` entry; tidak membuat revision roster baru |
| Payslip | Data slip immutable; PDF dibuat on-demand | Data komponen dan total tetap historis; PDF tidak menjadi artefak immutable wajib |
| Koreksi payroll | Membuat revision payslip/payroll baru dan wajib approval | Hanya Administrator/Payroll yang boleh mengubah atau menerbitkan slip; approval harus tercatat |
| File Drive lama | Tetap di Google Drive | Tidak ada backfill otomatis yang memindahkan file historis tanpa keputusan tambahan |
| File setelah migrasi | R2 menjadi storage utama | File baru dan alur operasional baru harus memakai R2 privat setelah cutover yang disetujui |
| Reverse geocoding | Tetap wajib; provider Google Maps | Kuota harus dipantau; koordinat hanya dikirim untuk kebutuhan internal dan tidak boleh masuk log |

## Catatan implementasi

### Retensi selfie dan GPS

Periode bisnis adalah roster tanggal 26 sampai 25. Untuk work date pada periode
label `YYYY-MM`, tanggal akhir periode adalah tanggal 25 pada bulan label tersebut.
Selfie dan koordinat presisi dapat dibersihkan 30 hari setelah tanggal itu.
Cleanup harus menghormati legal hold dan harus idempoten.

### Retensi surat dokter

Expiry dihitung satu tahun sejak request SickLeave berstatus Approved. File dapat
dibaca oleh employee pemilik, Manager, Administrator, dan Payroll.

### Roster dan payroll setelah publish

Roster yang sudah publish tetap dapat diubah pada entry yang sama. Perubahan
tidak membuat revision roster baru, tetapi wajib tercatat dalam audit log.

Koreksi payroll membuat revision baru. Data revision lama tetap immutable; hanya
Administrator atau Payroll yang boleh mengubah/menerbitkan revision dan approval
harus tersimpan.

### File Drive dan R2

File Drive lama tetap menjadi arsip/reference di luar alur aplikasi. R2 menjadi
sumber file operasional untuk file baru setelah cutover. Akses file lama dari
aplikasi tidak dipindahkan ke alur baru; kebutuhan arsip ditangani melalui
proses administrasi terpisah.

### Reverse geocoding

Provider yang dipilih adalah Google Maps. Kuota gratis dianggap cukup untuk
traffic internal, tetapi kuota, billing guard, timeout, fallback, dan secret
harus diverifikasi di staging sebelum provider diaktifkan. Response geocoding
tidak boleh menyimpan koordinat presisi di log.

## Pertanyaan yang masih diperlukan

1. Arsip audit disimpan di lokasi apa dan untuk berapa lama setelah arsip dibuat?
2. Role mana yang boleh membaca koordinat GPS penuh? Keputusan retensinya sudah
   mengikuti roster 26–25 + 30 hari.
3. Pada koreksi payroll, apakah approver boleh berasal dari role yang sama dengan
   pembuat koreksi, atau wajib maker-checker berbeda?
4. Provider Google Maps: secret/API key, region, quota alert, timeout, dan
   fallback perlu dikonfigurasi di staging; jangan memakai billing production
   sebelum ada persetujuan resource.
