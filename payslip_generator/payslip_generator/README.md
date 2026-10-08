# Generator Slip Gaji (PDF)

Script ini membuat PDF slip gaji yang **layout-nya sama persis** dengan contoh
slip gaji — warna, font, logo, tabel Income/Deduction, sampai tanda tangan —
tapi datanya bisa diganti-ganti untuk karyawan & periode manapun.

Cara kerjanya: data (Excel atau Python dict) → template HTML/CSS → dirender jadi PDF.


## Isi folder

```
payslip_generator/
├── generate_payslip.py     ← script utama, jalankan ini
├── template.html            ← layout & styling (HTML/CSS), edit di sini kalau mau ubah tampilan
├── data_karyawan.xlsx       ← file Excel untuk isi data slip gaji (1 baris = 1 slip)
├── assets/
│   ├── logo.png              ← logo "FEAST." (diambil dari PDF asli)
│   ├── signature.png         ← tanda tangan (diambil dari PDF asli)
│   └── fonts/                ← font Montserrat (dipakai di PDF asli)
└── output/                  ← PDF hasil generate akan muncul di sini
```


## Persiapan (sekali saja)

```bash
pip install weasyprint jinja2 openpyxl python-dateutil
```


## Cara pakai

### A. Generate banyak slip sekaligus dari Excel (cara utama)

1. Buka `data_karyawan.xlsx`.
2. Sheet **"Petunjuk"** berisi penjelasan tiap kolom.
3. Sheet **"Data Karyawan"** — baris 2 sudah berisi contoh data (persis seperti PDF asli).
   Tambahkan baris baru di bawahnya untuk karyawan/periode lain (1 baris = 1 slip gaji).
   Kolom krem di sebelah kanan ("Preview: ...") otomatis menghitung Total Income/Deduction/THP
   di Excel — cuma untuk pengecekan cepat, tidak dibaca oleh script.
4. Simpan file, lalu jalankan:

   ```bash
   python3 generate_payslip.py --excel data_karyawan.xlsx --outdir output
   ```

5. PDF akan muncul di folder `output/`, satu file per baris data.


### B. Generate satu contoh cepat (tanpa Excel)

```bash
python3 generate_payslip.py --demo
```


### C. Panggil langsung dari Python (kalau mau sambungkan ke sistem lain)

```python
from datetime import datetime
from generate_payslip import generate_payslip, build_income_items, build_deduction_items

amounts = dict(
    jumlah_hari_kerja=22,
    gaji=4_500_000,
    uang_makan_per_hari=20_000,
    service_charge=2_692_949.64,
    overtime=0,
    tunjangan_jkn=180_000, tunjangan_jkk=18_000, tunjangan_jkm=13_500,
    tunjangan_jht=166_500, tunjangan_jkp=6_300,
    premi_jkn_perusahaan=180_000, premi_jkn_karyawan=45_000,
    premi_jkk=18_000, premi_jkm=13_500,
    premi_jht_perusahaan=166_500, premi_jht_karyawan=90_000, premi_jkp=6_300,
    pph21=117_667, kasbon=0, terlambat=0,
)

data = dict(
    nama="Nama Karyawan", jabatan="Jabatan", divisi="Divisi", status="Contract",
    tanggal_bergabung=datetime(2025, 6, 16),
    tanggal_slip=datetime(2026, 6, 28),
    periode=datetime(2026, 6, 1),
    jumlah_hari_kerja=amounts["jumlah_hari_kerja"],
    income_items=build_income_items(amounts),
    deduction_items=build_deduction_items(amounts),
    bank_nama="Bank Contoh", bank_rekening="0000000000000",
    lokasi="Badung", perusahaan="Feast Uluwatu", penandatangan="Penandatangan",
)

generate_payslip(data, "output/slip_saya.pdf")
```


## Yang dihitung OTOMATIS

- **Total Income**, **Total Deduction**, **Take Home Pay** — dijumlah dari item yang diisi.
- **Uang Makan** — `uang_makan_per_hari × jumlah_hari_kerja`.
- **Lama Bekerja** — dihitung dari `tanggal_bergabung` sampai `tanggal_slip`
  (format "X Years Y Months Z Days", sudah dicek cocok dengan contoh asli: 16/06/2025 → 28/06/2026 = "1 Years 0 Months 12 Days").
- **Judul "SLIP GAJI <BULAN>"** — otomatis mengikuti kolom `periode`.

## Yang TIDAK dihitung otomatis (sengaja)

Nominal BPJS (JKN/JKK/JKM/JHT/JKP) dan PPh 21 **tidak** dihitung dari persentase gaji secara
otomatis — nominalnya diisi manual per baris di Excel. Ini karena basis perhitungan & aturan
BPJS/pajak bisa berbeda-beda tergantung kebijakan perusahaan, dan salah hitung di area ini
berisiko langsung ke slip gaji karyawan. Kalau kalian punya rumus pasti yang mau dipakai,
tinggal bilang — bisa ditambahkan sebagai formula Excel atau logika Python terpisah.

Kalau **persentase yang ditampilkan di label** berubah (mis. "4% Perusahaan" jadi "5%"),
edit di satu tempat saja: bagian `INCOME_LABELS` / `DEDUCTION_LABELS` di awal
`generate_payslip.py`.


## Mengganti logo / tanda tangan

Ganti saja file `assets/logo.png` dan `assets/signature.png` dengan gambar baru
(idealnya PNG transparan). Tidak perlu ubah kode maupun template.


## Catatan tentang file asli

Saat membedah PDF referensi, ditemukan judul di dalamnya tertulis **"SLIP GAJI MARCH"**
padahal periodenya "Juni 2026" (sepertinya kelewatan waktu edit manual). Di template ini
sudah diperbaiki — judul otomatis mengikuti kolom `periode`, jadi tidak akan mismatch lagi.
