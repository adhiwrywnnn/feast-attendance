import { useEffect, useMemo, useState } from 'react';
import type { RpcClient } from '../../services/rpcClient';
import {
  createAnalyticsService,
  type AttendanceAnalyticsResult,
  type EmployeeAnalyticsRow,
} from '../../services/analyticsService';
import { Icon } from '../../shared/Icon';

interface AnalyticsPageProps {
  rpcClient: RpcClient;
}

function businessPeriod(date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en', {
    year: 'numeric', month: '2-digit', timeZone: 'Asia/Makassar',
  }).formatToParts(date);
  return `${parts.find((part) => part.type === 'year')?.value || '2026'}-${parts.find((part) => part.type === 'month')?.value || '01'}`;
}

function LoadingState() {
  return <div className="section-loader" role="status" aria-label="Memuat analytics"><div className="spinner" /></div>;
}

export function AnalyticsPage({ rpcClient }: AnalyticsPageProps) {
  const service = useMemo(() => createAnalyticsService(rpcClient), [rpcClient]);
  const [period, setPeriod] = useState(businessPeriod);
  const [result, setResult] = useState<AttendanceAnalyticsResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    setQuery('');
    service.get(period)
      .then((data) => { if (active) setResult(data); })
      .catch((reason: unknown) => {
        if (active) setError(reason instanceof Error ? reason.message : 'Gagal memuat attendance analytics.');
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [period, service]);

  const employees = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase('id-ID');
    const rows = result?.byEmployee || [];
    if (!normalized) return rows;
    return rows.filter((row) => `${row.employeeName} ${row.department}`.toLocaleLowerCase('id-ID').includes(normalized));
  }, [query, result]);

  return (
    <>
      <div className="page-head">
        <div><h1>Attendance Analytics</h1><div className="sub">Tren keterlambatan &amp; ketidakhadiran per karyawan dan departemen</div></div>
        <div className="page-head-actions"><input className="input" aria-label="Periode kalender analytics" type="month" value={period} onChange={(event) => setPeriod(event.target.value)} style={{ maxWidth: 190 }} /></div>
      </div>
      {loading ? <LoadingState /> : null}
      {!loading && error ? <div className="card card-body" role="alert"><div className="dt-empty"><Icon name="warning" /><div>{error}</div></div></div> : null}
      {!loading && !error && result ? <>
        <div className="grid grid-5" style={{ marginBottom: 'var(--sp-7)' }}>
          <Stat label="Karyawan (ada record)" value={result.summary.employees} />
          <Stat label="Total Record" value={result.summary.records} />
          <Stat label="Total Jam Kerja" value={`${result.summary.totalHoursHr} jam`} tone="info" />
          <Stat label="Terlambat" value={result.summary.late} tone="warning" />
          <Stat label="Tingkat Keterlambatan" value={`${result.summary.lateRate}%`} tone={result.summary.lateRate > 20 ? 'danger' : 'warning'} />
        </div>
        <div className="grid grid-2" style={{ marginBottom: 'var(--sp-7)' }}>
          <section className="card"><div className="card-head"><h3><Icon name="reports" />Tren Mingguan</h3></div><div className="card-body"><WeeklyCharts rows={result.weekly} /></div></section>
          <section className="card"><div className="card-head"><h3><Icon name="reports" />Ringkasan Departemen</h3></div><DepartmentTable result={result} /></section>
        </div>
        <section className="card">
          <div className="card-head"><h3><Icon name="user" />Detail Karyawan</h3></div>
          <div className="dt-toolbar">
            <input className="input search" type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Cari nama / departemen..." aria-label="Cari karyawan analytics" />
            <span className="spacer" /><span className="text-2" style={{ fontSize: 12 }}>{employees.length} karyawan</span>
          </div>
          <EmployeeTable rows={employees} />
        </section>
      </> : null}
    </>
  );
}

function Stat({ label, value, tone }: { label: string; value: string | number; tone?: 'info' | 'warning' | 'danger' }) {
  const color = tone === 'info' ? 'var(--c-info)' : tone === 'danger' ? 'var(--c-danger)' : tone === 'warning' ? 'var(--c-warning)' : undefined;
  return <div className="card stat-card"><div className="top"><span className="label">{label}</span><div className="icon-badge" style={{ color }}><Icon name="reports" /></div></div><div className="value" style={{ color }}>{value}</div></div>;
}

function WeeklyCharts({ rows }: { rows: AttendanceAnalyticsResult['weekly'] }) {
  if (!rows.length) return <div className="dt-empty">Tidak ada data untuk periode ini.</div>;
  const maxRecords = Math.max(1, ...rows.map((row) => row.records));
  const maxHours = Math.max(1, ...rows.map((row) => row.hours));
  return <>
    <div style={{ display: 'flex', alignItems: 'flex-end', gap: 'var(--sp-4)', height: 150, paddingTop: 'var(--sp-3)' }}>
      {rows.map((row) => <div key={row.week} style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6 }}>
        <div style={{ width: '100%', display: 'flex', justifyContent: 'center', gap: 3, alignItems: 'flex-end', height: 120 }}>
          <Bar value={row.onTime} max={maxRecords} color="var(--c-success)" label={`On Time ${row.onTime}`} />
          <Bar value={row.late} max={maxRecords} color="var(--c-warning)" label={`Terlambat ${row.late}`} />
          <Bar value={row.incomplete} max={maxRecords} color="var(--c-danger)" label={`Tidak lengkap ${row.incomplete}`} />
        </div>
        <div className="text-2" style={{ fontSize: 11 }}>Minggu {row.week}</div>
        <div className="text-2" style={{ fontSize: 10 }}>{row.records} rec</div>
      </div>)}
    </div>
    <div style={{ display: 'flex', gap: 'var(--sp-5)', marginTop: 'var(--sp-3)', fontSize: 11, flexWrap: 'wrap' }}>
      <Legend color="var(--c-success)" label="On Time" /><Legend color="var(--c-warning)" label="Terlambat" /><Legend color="var(--c-danger)" label="Tidak lengkap" />
    </div>
    <div style={{ height: 22 }} />
    <div style={{ display: 'flex', alignItems: 'flex-end', gap: 'var(--sp-4)', height: 130, paddingTop: 'var(--sp-3)', position: 'relative' }}>
      <div style={{ position: 'absolute', left: 0, right: 0, bottom: 36, borderTop: '2px dashed var(--c-info)', opacity: .8 }} />
      <div style={{ position: 'absolute', right: 2, bottom: 38, fontSize: 10, color: 'var(--c-info)', background: 'var(--c-surface)', padding: '0 4px', lineHeight: 1 }}>56 jam</div>
      {rows.map((row) => <div key={row.week} style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6 }}>
        <div title={`${row.hours} jam`} style={{ width: '60%', background: 'var(--c-info)', height: `${Math.max(2, Math.round(row.hours / maxHours * 100))}%`, borderRadius: '3px 3px 0 0' }} />
        <div className="text-2" style={{ fontSize: 10 }}>{row.hours} jam</div>
      </div>)}
    </div>
    <div className="text-2" style={{ fontSize: 10, marginTop: 4, textAlign: 'center' }}>Total Jam Kerja per Minggu (garis putus-putus = acuan 56 jam: 8 jam × 7 hari)</div>
  </>;
}

function Bar({ value, max, color, label }: { value: number; max: number; color: string; label: string }) {
  return <div title={label} style={{ width: '26%', background: color, height: `${Math.max(2, Math.round(value / max * 100))}%`, borderRadius: '3px 3px 0 0' }} />;
}

function Legend({ color, label }: { color: string; label: string }) {
  return <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}><i style={{ width: 10, height: 10, borderRadius: 2, background: color, display: 'inline-block' }} />{label}</span>;
}

function DepartmentTable({ result }: { result: AttendanceAnalyticsResult }) {
  if (!result.byDepartment.length) return <div className="dt-empty">Tidak ada data untuk periode ini.</div>;
  return <div className="dt-wrap"><table className="dt">
    <thead><tr><th>Departemen</th><th>Karyawan</th><th>Record</th><th>On Time</th><th>Terlambat</th><th>Tidak Lengkap</th><th>GPS Ditolak</th><th>Total Jam</th></tr></thead>
    <tbody>{result.byDepartment.map((row) => <tr key={row.department}>
      <td>{row.department || 'Tanpa Departemen'}</td><td>{row.employees}</td><td>{row.records}</td><td>{row.onTime}</td><td>{row.late}</td><td>{row.incomplete}</td><td>{row.gpsRejected}</td><td>{row.hours} jam</td>
    </tr>)}</tbody>
  </table></div>;
}

function EmployeeTable({ rows }: { rows: EmployeeAnalyticsRow[] }) {
  if (!rows.length) return <div className="dt-empty"><Icon name="reports" /><div>Tidak ada data absensi untuk periode ini.</div></div>;
  return <div className="dt-wrap"><table className="dt">
    <thead><tr><th>Karyawan</th><th>Departemen</th><th>Record</th><th>On Time</th><th>Terlambat</th><th>Tdk Lengkap</th><th>Total Menit Telat</th><th>Rata2 Clock-in</th><th>Total Jam / Target</th><th>Rata2 Durasi</th></tr></thead>
    <tbody>{rows.map((row) => {
      const belowTarget = row.targetHoursHr > 0 && row.totalHoursHr < row.targetHoursHr;
      return <tr key={row.employeeId}>
        <td>{row.employeeName}</td><td>{row.department || '—'}</td><td className="mono">{row.records}</td><td className="mono">{row.onTime}</td><td className="mono">{row.late}</td><td className="mono">{row.incomplete}</td>
        <td className="mono" style={{ color: row.lateMinTotal > 0 ? 'var(--c-warning)' : undefined }}>{row.lateMinTotal > 0 ? `${row.lateMinTotal}m` : '—'}</td>
        <td>{row.avgCheckIn || '—'}</td><td className="mono" style={{ color: belowTarget ? 'var(--c-warning)' : 'var(--c-info)' }}>{row.totalHoursHr} jam{row.targetHoursHr > 0 ? ` / ${row.targetHoursHr} jam` : ''}</td><td>{row.avgDurationHr || '—'}</td>
      </tr>;
    })}</tbody>
  </table></div>;
}
