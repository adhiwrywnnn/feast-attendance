#!/usr/bin/env python3
"""
Generator Slip Gaji (PDF) — meniru persis layout slip gaji contoh

Dua cara pakai:

1) SATU SLIP contoh (data sintetis, bukan karyawan sungguhan):
   python3 generate_payslip.py --demo

2) BANYAK SLIP sekaligus dari file Excel (satu baris = satu slip):
   python3 generate_payslip.py --excel data_karyawan.xlsx --outdir output

Lihat README.md untuk penjelasan lengkap kolom Excel yang dibutuhkan.

Kalau persentase BPJS/pajak berubah di kemudian hari, cukup edit teks label di
bagian INCOME_LABELS / DEDUCTION_LABELS di bawah — tidak perlu ubah file Excel.
"""

import argparse
import os
from datetime import datetime

from jinja2 import Environment, FileSystemLoader
from weasyprint import HTML
from dateutil.relativedelta import relativedelta

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
ASSETS_DIR = os.path.join(BASE_DIR, "assets")
TEMPLATE_DIR = BASE_DIR

BULAN_ID = {
    1: "Januari", 2: "Februari", 3: "Maret", 4: "April", 5: "Mei", 6: "Juni",
    7: "Juli", 8: "Agustus", 9: "September", 10: "Oktober", 11: "November", 12: "Desember",
}
BULAN_EN = {
    1: "January", 2: "February", 3: "March", 4: "April", 5: "May", 6: "June",
    7: "July", 8: "August", 9: "September", 10: "October", 11: "November", 12: "December",
}

# ----------------------------------------------------------------------
# Label baris Income & Deduction — URUTAN INI YANG DIPAKAI DI PDF.
# Kalau persentase berubah, tinggal edit teksnya di sini (satu tempat saja).
# key di sini = nama kolom "amount" yang harus ada di Excel (lihat README).
# ----------------------------------------------------------------------
INCOME_LABELS = {
    "gaji": "Gaji",
    "uang_makan": None,  # label dibuat otomatis dari uang_makan_per_hari, lihat build_income_items()
    "service_charge": "Service Charge",
    "overtime": "Overtime",
    "tunjangan_jkn": "Tunjangan JKN (4% Perusahaan)",
    "tunjangan_jkk": "Tunjangan JKK (0.54% Perusahaan)",
    "tunjangan_jkm": "Tunjangan JKM (0.3% Perusahaan)",
    "tunjangan_jht": "Tunjangan JHT (3.7% Perusahaan)",
    "tunjangan_jkp": "Tunjangan JKP (0.07% Perusahaan)",
}

DEDUCTION_LABELS = {
    "premi_jkn_perusahaan": "Premi JKN (4% Perusahaan)",
    "premi_jkn_karyawan": "Premi JKN (1% Karyawan)",
    "premi_jkk": "Premi JKK (0.54% Perusahaan)",
    "premi_jkm": "Premi JKM (0.3% Perusahaan)",
    "premi_jht_perusahaan": "Premi JHT (3.7% Perusahaan)",
    "premi_jht_karyawan": "Premi JHT (2% Karyawan)",
    "premi_jkp": "Premi JKP (0.07% Perusahaan)",
    "pph21": "PPH 21",
    "kasbon": "Kasbon",
    "terlambat": "Terlambat",
}


def rp(angka):
    """Format angka jadi format Rupiah ala Excel Indonesia: 4.500.000,00"""
    if angka is None:
        angka = 0
    return f"{float(angka):,.2f}".replace(",", "X").replace(".", ",").replace("X", ".")


def hitung_lama_bekerja(tanggal_bergabung: datetime, tanggal_slip: datetime) -> str:
    """Hitung lama bekerja dalam format 'X Years Y Months Z Days', sama seperti contoh asli."""
    d = relativedelta(tanggal_slip, tanggal_bergabung)
    return f"{d.years} Years {d.months} Months {d.days} Days"


def build_income_items(amounts: dict) -> list:
    """amounts: dict berisi angka untuk tiap key di INCOME_LABELS, plus 'uang_makan_per_hari'."""
    items = []
    for key, label in INCOME_LABELS.items():
        if key == "uang_makan":
            rate = amounts.get("uang_makan_per_hari", 0) or 0
            hari = amounts.get("jumlah_hari_kerja", 0) or 0
            rate_str = rp(rate).rstrip("0").rstrip(",") if rate else "0"
            label = f"Uang Makan ({rate_str}/Day)"
            amount = rate * hari
        else:
            amount = amounts.get(key, 0) or 0
        items.append({"label": label, "amount": amount})
    return items


def build_deduction_items(amounts: dict) -> list:
    items = []
    for key, label in DEDUCTION_LABELS.items():
        items.append({"label": label, "amount": amounts.get(key, 0) or 0})
    return items


def build_pay_rows(income_items, deduction_items):
    """
    Gabungkan daftar income & deduction jadi baris-baris sejajar untuk tabel.
    Kalau salah satu list lebih pendek, sisanya diisi baris kosong (spt di file asli:
    Income 9 baris + 2 baris kosong, Deduction 10 baris + 1 baris kosong -> total 11 baris).
    """
    n = max(len(income_items), len(deduction_items), 11)
    rows = []
    for i in range(n):
        inc = income_items[i] if i < len(income_items) else None
        ded = deduction_items[i] if i < len(deduction_items) else None
        rows.append({
            "income_label": inc["label"] if inc else "",
            "income_amount": rp(inc["amount"]) if inc else "",
            "deduction_label": ded["label"] if ded else "",
            "deduction_amount": rp(ded["amount"]) if ded else "",
        })
    return rows


def generate_payslip(data: dict, output_path: str):
    """
    data (dict) — field yang dibutuhkan:

      nama, jabatan, divisi, status
      tanggal_bergabung (datetime)
      tanggal_slip       (datetime)  -> tanggal di pojok kanan bawah ("Badung, 28 June 2026")
      periode            (datetime)  -> untuk bar judul + "SLIP GAJI <BULAN>"
      jumlah_hari_kerja  (int)

      income_items:      list of {"label": str, "amount": float}
      deduction_items:    list of {"label": str, "amount": float}
      (biasanya dibuat lewat build_income_items() / build_deduction_items())

      bank_nama, bank_rekening
      lokasi              (mis. "Badung")
      perusahaan          (mis. "Feast Uluwatu")
      penandatangan       (mis. "Penandatangan")
    """
    env = Environment(loader=FileSystemLoader(TEMPLATE_DIR))
    template = env.get_template("template.html")

    income_total = sum(i["amount"] for i in data["income_items"])
    deduction_total = sum(d["amount"] for d in data["deduction_items"])
    take_home_pay = income_total - deduction_total

    periode = data["periode"]
    tanggal_slip = data["tanggal_slip"]
    tanggal_bergabung = data["tanggal_bergabung"]

    context = {
        "assets_dir": ASSETS_DIR,
        "period": f"{BULAN_ID[periode.month]} {periode.year}",
        "month_name_upper": BULAN_ID[periode.month].upper(),
        "nama": data["nama"],
        "jabatan": data["jabatan"],
        "divisi": data["divisi"],
        "status": data["status"],
        "tanggal_bergabung": tanggal_bergabung.strftime("%d/%m/%Y"),
        "lama_bekerja": hitung_lama_bekerja(tanggal_bergabung, tanggal_slip),
        "pay_rows": build_pay_rows(data["income_items"], data["deduction_items"]),
        "income_total": rp(income_total),
        "deduction_total": rp(deduction_total),
        "jumlah_hari_kerja": data["jumlah_hari_kerja"],
        "take_home_pay": rp(take_home_pay),
        "bank_nama": data["bank_nama"],
        "bank_rekening": data["bank_rekening"],
        "lokasi": data["lokasi"],
        "tanggal_slip": f"{tanggal_slip.day} {BULAN_EN[tanggal_slip.month]} {tanggal_slip.year}",
        "perusahaan": data["perusahaan"],
        "penandatangan": data["penandatangan"],
    }

    html_str = template.render(**context)
    HTML(string=html_str, base_url=TEMPLATE_DIR).write_pdf(output_path)
    print(f"[OK] {output_path}")


# ----------------------------------------------------------------------
# Contoh data persis seperti file PDF yang diberikan (untuk --demo)
# ----------------------------------------------------------------------
def demo_data():
    amounts = dict(
        jumlah_hari_kerja=22,
        gaji=4_500_000,
        uang_makan_per_hari=20_000,
        service_charge=2_692_949.64,
        overtime=0,
        tunjangan_jkn=180_000,
        tunjangan_jkk=18_000,
        tunjangan_jkm=13_500,
        tunjangan_jht=166_500,
        tunjangan_jkp=6_300,
        premi_jkn_perusahaan=180_000,
        premi_jkn_karyawan=45_000,
        premi_jkk=18_000,
        premi_jkm=13_500,
        premi_jht_perusahaan=166_500,
        premi_jht_karyawan=90_000,
        premi_jkp=6_300,
        pph21=117_667,
        kasbon=0,
        terlambat=0,
    )
    return dict(
        nama="Karyawan Contoh",
        jabatan="Restaurant Captain",
        divisi="FLOOR",
        status="Contract",
        tanggal_bergabung=datetime(2025, 6, 16),
        tanggal_slip=datetime(2026, 6, 28),
        periode=datetime(2026, 6, 1),
        jumlah_hari_kerja=amounts["jumlah_hari_kerja"],
        income_items=build_income_items(amounts),
        deduction_items=build_deduction_items(amounts),
        bank_nama="Bank Contoh",
        # Reserved test number, not a real account.
        bank_rekening="0000000000000",
        lokasi="Badung",
        perusahaan="Feast Uluwatu",
        penandatangan="Penandatangan",
    )


# ----------------------------------------------------------------------
# Mode batch: baca dari Excel, satu baris = satu slip gaji
# Kolom yang dibaca ada di README.md / sheet "Petunjuk" pada data_karyawan.xlsx
# ----------------------------------------------------------------------
AMOUNT_COLUMNS = [
    "gaji", "uang_makan_per_hari", "service_charge", "overtime",
    "tunjangan_jkn", "tunjangan_jkk", "tunjangan_jkm", "tunjangan_jht", "tunjangan_jkp",
    "premi_jkn_perusahaan", "premi_jkn_karyawan", "premi_jkk", "premi_jkm",
    "premi_jht_perusahaan", "premi_jht_karyawan", "premi_jkp",
    "pph21", "kasbon", "terlambat",
]


def generate_from_excel(excel_path: str, outdir: str):
    import openpyxl

    os.makedirs(outdir, exist_ok=True)
    wb = openpyxl.load_workbook(excel_path, data_only=True)
    ws = wb["Data Karyawan"] if "Data Karyawan" in wb.sheetnames else wb.active
    headers = [c.value for c in ws[1]]

    def col(name):
        if name not in headers:
            raise ValueError(f"Kolom '{name}' tidak ditemukan di sheet Excel. Cek README.md.")
        return headers.index(name)

    count = 0
    for row in ws.iter_rows(min_row=2, values_only=True):
        if row[col("nama")] is None:
            continue

        amounts = {"jumlah_hari_kerja": row[col("jumlah_hari_kerja")]}
        for key in AMOUNT_COLUMNS:
            amounts[key] = row[col(key)] or 0

        data = dict(
            nama=row[col("nama")],
            jabatan=row[col("jabatan")],
            divisi=row[col("divisi")],
            status=row[col("status")],
            tanggal_bergabung=_as_date(row[col("tanggal_bergabung")]),
            tanggal_slip=_as_date(row[col("tanggal_slip")]),
            periode=_as_date(row[col("periode")]),
            jumlah_hari_kerja=amounts["jumlah_hari_kerja"],
            income_items=build_income_items(amounts),
            deduction_items=build_deduction_items(amounts),
            bank_nama=row[col("bank_nama")],
            bank_rekening=str(row[col("bank_rekening")]),
            lokasi=row[col("lokasi")],
            perusahaan=row[col("perusahaan")],
            penandatangan=row[col("penandatangan")],
        )
        periode = data["periode"]
        fname = f"Slip_Gaji_{BULAN_EN[periode.month]}_{periode.year}_{str(data['nama']).replace(' ', '_')}.pdf"
        generate_payslip(data, os.path.join(outdir, fname))
        count += 1

    print(f"\nSelesai — {count} slip gaji dibuat di folder '{outdir}/'.")


def _as_date(value):
    if isinstance(value, datetime):
        return value
    return datetime.strptime(str(value), "%Y-%m-%d")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Generator Slip Gaji PDF")
    parser.add_argument("--demo", action="store_true", help="Buat 1 contoh slip (data sama seperti PDF asli)")
    parser.add_argument("--excel", type=str, help="Path ke file Excel data karyawan (banyak baris = banyak slip)")
    parser.add_argument("--outdir", type=str, default="output", help="Folder output PDF")
    args = parser.parse_args()

    os.makedirs(args.outdir, exist_ok=True)

    if args.excel:
        generate_from_excel(args.excel, args.outdir)
    else:
        generate_payslip(demo_data(), os.path.join(args.outdir, "Slip_Gaji_demo.pdf"))
