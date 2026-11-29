import { useEffect, useMemo, useState } from 'react';
import type { RpcClient } from '../../services/rpcClient';
import {
  createReportsService,
  type AttendanceReportResult,
  type EmployeeSummaryResult,
  type LateReportResult,
  type LateReportRow,
  type PayrollReportResult,
  type RequestReportResult,
  type RequestReportRow,
  type ReportAttendanceRow,
  type ReportKey,
} from '../../services/reportService';
import { Icon } from '../../shared/Icon';

interface ReportsPageProps {
  rpcClient: RpcClient;
}

const REPORT_CARDS: Array<{ key: ReportKey; title: string; description: string; icon: 'attendance' | 'clock' | 'approval' | 'payroll' | 'reports' }> = [
  { key: 'attendance', title: 'Attendance Report', description: 'Rekap kehadiran, keterlambatan, dan ketidakhadiran per periode.', icon: 'attendance' },
  { key: 'leave', title: 'Leave Report', description: 'Rekap penggunaan cuti per karyawan dan departemen.', icon: 'approval' },
  { key: 'overtime', title: 'Overtime Report', description: 'Rekap jam lembur per karyawan dan departemen.', icon: 'clock' },
  { key: 'payroll', title: 'Payroll Report', description: 'Rekap total payroll per periode.', icon: 'payroll' },
  { key: 'employee-summary', title: 'Employee Summary', description: 'Ringkasan headcount per departemen dan status.', icon: 'reports' },
  { key: 'late-report', title: 'Late Report', description: 'Detail keterlambatan per karyawan (menit) per periode.', icon: 'clock' },
];

type ReportRow = ReportAttendanceRow | LateReportRow | RequestReportRow
  | PayrollReportResult['rows'][number] | EmployeeSummaryResult['rows'][number];
type ReportResult = AttendanceReportResult | LateReportResult | RequestReportResult
  | PayrollReportResult | EmployeeSummaryResult;

function businessPeriod(date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en', {
    year: 'numeric', month: '2-digit', timeZone: 'Asia/Makassar',
  }).formatToParts(date);
  const year = parts.find((part) => part.type === 'year')?.value || '2026';
  const month = parts.find((part) => part.type === 'month')?.value || '01';
  return `${year}-${month}`;
}

function formatReportDate(value: string): string {
  if (!value) return '—';
  const date = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00+08:00`) : new Date(value);
  if (!Number.isFinite(date.getTime())) return value;
  return new Intl.DateTimeFormat('id-ID', {
    day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Makassar',
  }).format(date);
}

function statusClass(status: string): string {
  if (status === 'On Time' || status === 'Approved' || status === 'Published') return 'badge-success';
  if (status === 'Late' || status === 'Early Leave') return 'badge-warning';
  if (status === 'Incomplete' || status === 'Rejected') return 'badge-danger';
  if (status === 'Pending' || status === 'Draft') return 'badge-warning';
  return 'badge-neutral';
}

function LoadingState() {
  return <div className="section-loader" role="status" aria-label="Memuat laporan"><div className="spinner" /></div>;
}

export function ReportsPage({ rpcClient }: ReportsPageProps) {
  const service = useMemo(() => createReportsService(rpcClient), [rpcClient]);
  const [selected, setSelected] = useState<ReportKey | null>(null);
  const [period, setPeriod] = useState(businessPeriod);
  const [query, setQuery] = useState('');
  const [result, setResult] = useState<ReportResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!selected) return undefined;
    let active = true;
    setLoading(true);
    setError('');
    setQuery('');
    setResult(null);
    const request = selected === 'attendance' ? service.attendance(period)
      : selected === 'leave' ? service.leave(period)
        : selected === 'overtime' ? service.overtime(period)
          : selected === 'payroll' ? service.payroll(period)
            : selected === 'employee-summary' ? service.employeeSummary(period)
              : service.late(period);
    request
      .then((data) => { if (active) setResult(data); })
      .catch((reason: unknown) => {
        if (active) setError(reason instanceof Error ? reason.message : 'Gagal memuat laporan.');
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [period, selected, service]);

  useEffect(() => {
    if (!selected) return undefined;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') setSelected(null);
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selected]);

  const rows = (result && 'rows' in result ? result.rows : []) as ReportRow[];
  const filteredRows = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase('id-ID');
    if (!normalized) return rows;
    return rows.filter((row) => Object.values(row).some((value) =>
      String(value ?? '').toLocaleLowerCase('id-ID').includes(normalized)));
  }, [query, rows]);

  return (
    <>
      <div className="page-head">
        <div><h1>Reports</h1><div className="sub">Laporan operasional on-demand</div></div>
      </div>
      <div className="grid grid-3" style={{ marginBottom: 'var(--sp-7)' }}>
        {REPORT_CARDS.map((report) => (
          <button
            key={report.key}
            type="button"
            className="card card-pad"
            onClick={() => setSelected(report.key)}
            style={{ cursor: 'pointer', textAlign: 'left', width: '100%', color: 'inherit' }}
          >
            <span className="icon-badge" style={{ width: 38, height: 38, background: 'var(--c-primary-100)', color: 'var(--c-primary-600)', borderRadius: 'var(--radius-md)', display: 'flex', alignItems: 'center', justifyContent: 'center', marginBottom: 'var(--sp-4)' }}>
              <Icon name={report.icon} />
            </span>
            <strong style={{ display: 'block', marginBottom: 6 }}>{report.title}</strong>
            <span className="text-2" style={{ fontSize: 12.5 }}>{report.description}</span>
          </button>
        ))}
      </div>

      {selected ? (
        <div className="modal-backdrop show" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setSelected(null); }}>
          <section className="modal lg" role="dialog" aria-modal="true" aria-labelledby="report-dialog-title">
            <header className="modal-head">
              <h2 id="report-dialog-title">{REPORT_CARDS.find((report) => report.key === selected)?.title}</h2>
              <button type="button" className="icon-btn" aria-label="Tutup" onClick={() => setSelected(null)}><Icon name="close" /></button>
            </header>
            <div className="modal-body">
              <div className="field">
                <label htmlFor="report-period">Periode</label>
                <input id="report-period" className="input" type="month" value={period} onChange={(event) => setPeriod(event.target.value)} style={{ maxWidth: 220 }} />
                <div className="text-2" style={{ fontSize: 12, marginTop: 4 }}>Periode 26 — 25: laporan mencakup tanggal 26 bulan sebelumnya sampai tanggal 25 bulan yang dipilih.</div>
              </div>
              {loading ? <LoadingState /> : null}
              {!loading && error ? <div className="dt-empty" role="alert"><Icon name="warning" /><div>{error}</div></div> : null}
              {!loading && !error ? <>
                {selected === 'attendance' && result ? <AttendanceSummary result={result as AttendanceReportResult} /> : null}
                {selected === 'late-report' && result ? <LateSummary result={result as LateReportResult} /> : null}
                {(selected === 'leave' || selected === 'overtime') && result ? <RequestSummary result={result as RequestReportResult} overtime={selected === 'overtime'} /> : null}
                {selected === 'payroll' && result ? <PayrollSummary result={result as PayrollReportResult} /> : null}
                {selected === 'employee-summary' && result ? <EmployeeSummary result={result as EmployeeSummaryResult} /> : null}
                <div className="dt-toolbar">
                  <input className="input search" type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Cari karyawan / departemen / shift..." aria-label="Cari baris laporan" />
                  <span className="spacer" />
                  <span className="text-2" style={{ fontSize: 12 }}>{filteredRows.length} baris</span>
                </div>
                {selected === 'attendance' ? <AttendanceTable rows={filteredRows as ReportAttendanceRow[]} /> : null}
                {selected === 'late-report' ? <LateTable rows={filteredRows as LateReportRow[]} /> : null}
                {selected === 'leave' ? <RequestTable rows={filteredRows as RequestReportRow[]} overtime={false} /> : null}
                {selected === 'overtime' ? <RequestTable rows={filteredRows as RequestReportRow[]} overtime /> : null}
                {selected === 'payroll' ? <PayrollTable rows={filteredRows as PayrollReportResult['rows']} /> : null}
                {selected === 'employee-summary' ? <EmployeeSummaryTable rows={filteredRows as EmployeeSummaryResult['rows']} /> : null}
                {selected === 'overtime' && result ? <OvertimeEmployeeTable result={result as RequestReportResult} /> : null}
              </> : null}
            </div>
            <footer className="modal-foot"><button type="button" className="btn btn-outline" onClick={() => setSelected(null)}>Tutup</button></footer>
          </section>
        </div>
      ) : null}
    </>
  );
}

function AttendanceSummary({ result }: { result: AttendanceReportResult }) {
  const stats = [
    { label: 'Total Hadir', value: result.summary.present, color: undefined },
    { label: 'Terlambat', value: result.summary.late, color: 'var(--c-warning)' },
    { label: 'Pulang Awal', value: result.summary.early, color: 'var(--c-warning)' },
    { label: 'Tidak Lengkap', value: result.summary.incomplete, color: 'var(--c-danger)' },
    { label: 'GPS Ditolak', value: result.summary.gpsRejected, color: 'var(--c-danger)' },
  ];
  return <div className="grid grid-5" style={{ marginBottom: 'var(--sp-6)' }}>
    {stats.map((stat) => <div key={stat.label}><div className="text-2" style={{ fontSize: 11 }}>{stat.label}</div><div style={{ fontFamily: 'var(--font-display)', fontSize: 24, fontWeight: 600, color: stat.color }}>{stat.value}</div></div>)}
  </div>;
}

function LateSummary({ result }: { result: LateReportResult }) {
  const stats = [
    { label: 'Total Kejadian', value: String(result.summary.total), color: undefined },
    { label: 'Total Menit', value: `${result.summary.totalMin}m`, color: 'var(--c-warning)' },
    { label: 'Rata-rata Menit', value: `${result.summary.avgMin}m`, color: 'var(--c-warning)' },
  ];
  return <div className="grid grid-3" style={{ marginBottom: 'var(--sp-6)' }}>
    {stats.map((stat) => <div key={stat.label}><div className="text-2" style={{ fontSize: 11 }}>{stat.label}</div><div style={{ fontFamily: 'var(--font-display)', fontSize: 24, fontWeight: 600, color: stat.color }}>{stat.value}</div></div>)}
  </div>;
}

function RequestSummary({ result, overtime }: { result: RequestReportResult; overtime: boolean }) {
  const stats = overtime ? [
    { label: 'Total Pengajuan', value: result.summary.total, color: undefined },
    { label: 'Disetujui', value: result.summary.approved, color: 'var(--c-success)' },
    { label: 'Total Menit (Disetujui)', value: result.summary.approvedMin, color: 'var(--c-primary)' },
    { label: 'Pending', value: result.summary.pending, color: 'var(--c-warning)' },
    { label: 'Ditolak', value: result.summary.rejected, color: 'var(--c-danger)' },
  ] : [
    { label: 'Total Pengajuan', value: result.summary.total, color: undefined },
    { label: 'Disetujui', value: result.summary.approved, color: 'var(--c-success)' },
    { label: 'Pending', value: result.summary.pending, color: 'var(--c-warning)' },
    { label: 'Ditolak', value: result.summary.rejected, color: 'var(--c-danger)' },
  ];
  return <div className={`grid ${overtime ? 'grid-5' : 'grid-4'}`} style={{ marginBottom: 'var(--sp-6)' }}>
    {stats.map((stat) => <div key={stat.label}><div className="text-2" style={{ fontSize: 11 }}>{stat.label}</div><div style={{ fontFamily: 'var(--font-display)', fontSize: 24, fontWeight: 600, color: stat.color }}>{stat.value}</div></div>)}
  </div>;
}

function PayrollSummary({ result }: { result: PayrollReportResult }) {
  const stats = [
    { label: 'Jumlah Payroll', value: result.summary.count, color: undefined },
    { label: 'Karyawan', value: result.summary.employeeCount, color: undefined },
    { label: 'Total', value: formatCurrency(result.summary.totalAmount), color: 'var(--c-success)' },
  ];
  return <div className="grid grid-3" style={{ marginBottom: 'var(--sp-6)' }}>
    {stats.map((stat) => <div key={stat.label}><div className="text-2" style={{ fontSize: 11 }}>{stat.label}</div><div style={{ fontFamily: 'var(--font-display)', fontSize: 24, fontWeight: 600, color: stat.color }}>{stat.value}</div></div>)}
  </div>;
}

function EmployeeSummary({ result }: { result: EmployeeSummaryResult }) {
  const stats = [
    { label: 'Total Karyawan', value: result.summary.totalEmployees, color: undefined },
    { label: 'Departemen', value: result.summary.totalDepartments, color: undefined },
    { label: 'Aktif', value: result.summary.active, color: 'var(--c-success)' },
    { label: 'Resigned', value: result.summary.resigned, color: 'var(--c-danger)' },
  ];
  return <div className="grid grid-4" style={{ marginBottom: 'var(--sp-6)' }}>
    {stats.map((stat) => <div key={stat.label}><div className="text-2" style={{ fontSize: 11 }}>{stat.label}</div><div style={{ fontFamily: 'var(--font-display)', fontSize: 24, fontWeight: 600, color: stat.color }}>{stat.value}</div></div>)}
  </div>;
}

function AttendanceTable({ rows }: { rows: ReportAttendanceRow[] }) {
  if (!rows.length) return <div className="dt-empty"><Icon name="attendance" /><div>Tidak ada data untuk periode ini.</div></div>;
  return <div className="dt-wrap"><table className="dt">
    <thead><tr><th>Karyawan</th><th>Departemen</th><th>Tanggal</th><th>Shift</th><th>Clock In</th><th>Clock Out</th><th>Status</th><th>Pulang Awal</th></tr></thead>
    <tbody>{rows.map((row) => <tr key={`${row.employeeId}-${row.date}`}>
      <td>{row.employeeName || row.employeeId || '—'}</td><td>{row.department || '—'}</td><td>{formatReportDate(row.date)}</td><td>{row.shift || '—'}</td>
      <td>{row.checkIn || '—'}</td><td>{row.checkOut || '—'}</td><td><span className={`badge ${statusClass(row.status)}`}>{row.status || '—'}</span></td><td>{row.earlyMin > 0 ? `${row.earlyMin}m` : '—'}</td>
    </tr>)}</tbody>
  </table></div>;
}

function LateTable({ rows }: { rows: LateReportRow[] }) {
  if (!rows.length) return <div className="dt-empty"><Icon name="clock" /><div>Tidak ada data untuk periode ini.</div></div>;
  return <div className="dt-wrap"><table className="dt">
    <thead><tr><th>Karyawan</th><th>Departemen</th><th>Tanggal</th><th>Shift</th><th>Clock In</th><th>Menit Telat</th></tr></thead>
    <tbody>{rows.map((row, index) => <tr key={`${row.employeeId}-${row.date}-${index}`}>
      <td>{row.employeeName || row.employeeId || '—'}</td><td>{row.department || '—'}</td><td>{formatReportDate(row.date)}</td><td>{row.shift || '—'}</td><td>{row.checkIn || '—'}</td><td><span className="mono" style={{ color: 'var(--c-warning)', fontWeight: 600 }}>{row.lateMin}m</span></td>
    </tr>)}</tbody>
  </table></div>;
}

function RequestTable({ rows, overtime }: { rows: RequestReportRow[]; overtime: boolean }) {
  if (!rows.length) return <div className="dt-empty"><Icon name={overtime ? 'clock' : 'approval'} /><div>Tidak ada data untuk periode ini.</div></div>;
  return <div className="dt-wrap"><table className="dt">
    <thead><tr>
      <th>Karyawan</th><th>Departemen</th><th>Mulai</th><th>Selesai</th><th>Hari</th>
      {overtime ? <><th>Jam</th><th>Durasi</th></> : null}<th>Alasan</th><th>Status</th>
    </tr></thead>
    <tbody>{rows.map((row, index) => <tr key={`${row.employeeId}-${row.dateStart}-${index}`}>
      <td>{row.employeeName || row.employeeId || '—'}</td><td>{row.department || '—'}</td>
      <td>{formatReportDate(row.dateStart)}</td><td>{formatReportDate(row.dateEnd)}</td><td>{row.days}</td>
      {overtime ? <><td>{row.timeStart && row.timeEnd ? `${row.timeStart} – ${row.timeEnd}` : '—'}</td><td>{row.durationMin === null ? '—' : `${row.durationMin} mnt`}</td></> : null}
      <td>{row.reason || '—'}</td><td><span className={`badge ${statusClass(row.status)}`}>{row.status || '—'}</span></td>
    </tr>)}</tbody>
  </table></div>;
}

function OvertimeEmployeeTable({ result }: { result: RequestReportResult }) {
  if (!result.perEmployee.length) return null;
  return <section className="card" style={{ marginTop: 'var(--sp-6)' }}>
    <div className="card-head"><h3>Total per Karyawan</h3></div>
    <div className="card-body"><div className="dt-wrap"><table className="dt">
      <thead><tr><th>Karyawan</th><th>Departemen</th><th>Jumlah Request</th><th>Total Durasi</th></tr></thead>
      <tbody>{result.perEmployee.map((row) => <tr key={row.employeeId}>
        <td>{row.employeeName || row.employeeId || '—'}</td><td>{row.department || '—'}</td><td>{row.requests}</td><td>{row.durationMin} mnt</td>
      </tr>)}</tbody>
    </table></div></div>
  </section>;
}

function PayrollTable({ rows }: { rows: PayrollReportResult['rows'] }) {
  if (!rows.length) return <div className="dt-empty"><Icon name="payroll" /><div>Tidak ada data untuk periode ini.</div></div>;
  return <div className="dt-wrap"><table className="dt">
    <thead><tr><th>Periode</th><th>Jumlah Karyawan</th><th>Total</th><th>Diimpor Oleh</th><th>Status</th></tr></thead>
    <tbody>{rows.map((row, index) => <tr key={`${row.period}-${index}`}>
      <td>{row.period || '—'}</td><td>{row.employeeCount}</td><td>{formatCurrency(row.totalAmount)}</td><td>{row.importedBy || '—'}</td>
      <td><span className={`badge ${statusClass(row.status)}`}>{row.status || '—'}</span></td>
    </tr>)}</tbody>
  </table></div>;
}

function EmployeeSummaryTable({ rows }: { rows: EmployeeSummaryResult['rows'] }) {
  if (!rows.length) return <div className="dt-empty"><Icon name="reports" /><div>Tidak ada data karyawan.</div></div>;
  return <div className="dt-wrap"><table className="dt">
    <thead><tr><th>Departemen</th><th>Total</th><th>Aktif</th><th>Resigned</th></tr></thead>
    <tbody>{rows.map((row) => <tr key={row.department}>
      <td>{row.department}</td><td>{row.total}</td><td><span className="badge badge-success">{row.active}</span></td>
      <td>{row.resigned ? <span className="badge badge-danger">{row.resigned}</span> : <span className="text-2">0</span>}</td>
    </tr>)}</tbody>
  </table></div>;
}

function formatCurrency(value: number | null): string {
  const amount = Number(value);
  return `Rp ${(Number.isFinite(amount) ? amount : 0).toLocaleString('id-ID')}`;
}
