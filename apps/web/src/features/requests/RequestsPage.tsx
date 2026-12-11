import { useEffect, useMemo, useState } from 'react';
import type { AuthProfile } from '../auth/authModel';
import type { RpcClient } from '../../services/rpcClient';
import { createRequestHistoryService } from '../../services/requestService';
import { filterRequests, formatRequestDateRange, formatRequestTimeRange, toRequestView, type RequestView } from './requestModel';
import { currentBusinessLeaveYear, toLeaveBalanceView, type LeaveBalanceView } from './leaveBalanceModel';
import { Icon } from '../../shared/Icon';

interface RequestsPageProps {
  profile: AuthProfile;
  rpcClient: RpcClient;
  view?: 'history' | 'approvals';
}

const REQUEST_TYPES = [
  { id: '', label: 'Semua' },
  { id: 'Leave', label: 'Leave' },
  { id: 'PH', label: 'PH' },
  { id: 'Overtime', label: 'Overtime' },
  { id: 'Correction', label: 'Correction' },
  { id: 'ChangeShift', label: 'Ubah Shift' },
  { id: 'ShiftSwap', label: 'Tukar Shift' },
  { id: 'SickLeave', label: 'Sick Leave' },
  { id: 'EarlyLeave', label: 'Pulang Awal' },
];

const TYPE_LABELS = Object.fromEntries(REQUEST_TYPES.filter((type) => type.id).map((type) => [type.id, type.label]));
const PAGE_SIZE = 10;

function formatDateTime(value: string): string {
  if (!value) return '';
  const date = new Date(value);
  return Number.isFinite(date.getTime())
    ? new Intl.DateTimeFormat('id-ID', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Makassar' }).format(date)
    : value;
}

function statusClass(status: string): string {
  if (status === 'Approved') return 'badge-success';
  if (status === 'Pending') return 'badge-warning';
  return 'badge-danger';
}

function requestTimeCell(request: RequestView) {
  const timeRange = formatRequestTimeRange(request.timeStart, request.timeEnd);
  if (request.type === 'ChangeShift') {
    return <span><span className="badge badge-neutral">{request.shift || '—'}</span>{request.shift2 ? <> <span className="text-2">→</span> <span className="badge badge-neutral">{request.shift2}</span></> : null}</span>;
  }
  if (request.type === 'ShiftSwap') {
    return <span><span className="badge badge-neutral">{request.shift || '—'}</span> <span className="text-2">↔</span> <span className="badge badge-neutral">{request.shift2 || '—'}</span>{request.colleagueName ? <span className="text-2" style={{ marginLeft: 6 }}>{request.colleagueName}</span> : null}</span>;
  }
  if (request.type === 'EarlyLeave') return timeRange ? <span><span className="text-2">Pulang:</span> {timeRange}</span> : '—';
  return timeRange || '—';
}

function detailTimeLabel(type: string): string {
  if (type === 'Overtime') return 'Jam Lembur';
  if (type === 'EarlyLeave') return 'Jam Pulang';
  return 'Jam Koreksi';
}

export function RequestsPage({ profile, rpcClient, view = 'history' }: RequestsPageProps) {
  const service = useMemo(() => createRequestHistoryService(rpcClient), [rpcClient]);
  const isEmployee = profile.role === 'Employee';
  const canApprove = profile.role === 'Administrator' || profile.role === 'Manager';
  const [rawRows, setRawRows] = useState<Awaited<ReturnType<typeof service.list>>>([]);
  const [employeeRows, setEmployeeRows] = useState<Awaited<ReturnType<typeof service.employees>>>([]);
  const [leaveBalance, setLeaveBalance] = useState<LeaveBalanceView | null>(null);
  const [leaveBalanceLoading, setLeaveBalanceLoading] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [reloadVersion, setReloadVersion] = useState(0);
  const [activeType, setActiveType] = useState('');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<RequestView | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    if (view === 'approvals' && !canApprove) {
      setError('Anda tidak memiliki izin untuk melihat halaman ini.');
      setLoading(false);
      return () => { active = false; };
    }
    const request = view === 'approvals' ? service.pendingApprovals() : service.list();
    request
      .then(async (rows) => {
        if (!active) return;
        setRawRows(rows || []);
        const employees = await service.employees().catch(() => []);
        if (active) setEmployeeRows(employees || []);
      })
      .catch((reason: unknown) => { if (active) setError(reason instanceof Error ? reason.message : 'Gagal memuat pengajuan.'); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [service, reloadVersion, view, canApprove]);

  useEffect(() => {
    let active = true;
    if (!isEmployee || view !== 'history') {
      setLeaveBalance(null);
      setLeaveBalanceLoading(false);
      return () => { active = false; };
    }
    setLeaveBalanceLoading(true);
    service.balances()
      .then((rows) => {
        if (active) setLeaveBalance(rows?.[0] ? toLeaveBalanceView(rows[0]) : null);
      })
      .catch(() => { if (active) setLeaveBalance(null); })
      .finally(() => { if (active) setLeaveBalanceLoading(false); });
    return () => { active = false; };
  }, [service, isEmployee, view]);

  useEffect(() => {
    if (!selected) return undefined;
    function onKeyDown(event: KeyboardEvent | globalThis.KeyboardEvent) {
      if (event.key === 'Escape') setSelected(null);
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selected]);

  const employeeIndex = useMemo(() => Object.fromEntries(employeeRows.map((employee) => [
    String(employee.EmployeeID || ''), employee,
  ])), [employeeRows]);
  const rows = useMemo(() => rawRows.map((row) => toRequestView(row, employeeIndex)), [rawRows, employeeIndex]);
  const filtered = useMemo(() => filterRequests(rows, activeType, query), [rows, activeType, query]);
  const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const visibleRows = filtered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  function setType(type: string) {
    setActiveType(type);
    setPage(1);
  }

  function openDetail(row: RequestView) {
    setSelected(row);
  }

  return (
    <>
      <div className="page-head">
        <div><h1>{view === 'approvals' ? 'Approval Center' : 'Requests'}</h1><div className="sub">{view === 'approvals' ? 'Pengajuan yang menunggu persetujuan' : isEmployee ? 'Riwayat pengajuan saya' : 'Leave, PH, Overtime, Ubah Shift, Tukar Shift, Sick Leave'}</div></div>
      </div>
      {isEmployee && view === 'history' ? <section className="card" aria-label="Saldo cuti" style={{ marginBottom: 'var(--sp-4)', padding: 'var(--sp-4) var(--sp-5)', display: 'flex', alignItems: 'center', gap: 'var(--sp-4)', justifyContent: 'space-between' }}>
        <div><div className="text-2">Sisa cuti tahun {leaveBalance?.year || currentBusinessLeaveYear()}</div><div style={{ fontWeight: 700, fontSize: 22, color: leaveBalance && leaveBalance.remaining <= 0 ? 'var(--danger, #dc3545)' : undefined }}>{leaveBalanceLoading ? '…' : leaveBalance ? `${leaveBalance.remaining} hari` : '—'}</div></div>
        <div className="text-2" style={{ fontSize: 12 }}>Terpotong otomatis saat pengajuan Leave disetujui.</div>
      </section> : null}
      <div className="tabs" role="tablist" aria-label="Filter jenis pengajuan">
        {REQUEST_TYPES.map((type) => <button
          key={type.id || 'all'}
          type="button"
          role="tab"
          aria-selected={activeType === type.id}
          className={`tab${activeType === type.id ? ' active' : ''}`}
          onClick={() => setType(type.id)}
          style={{ border: 0, background: 'transparent' }}
        >{type.label}</button>)}
      </div>
      <section className="card" aria-label="Riwayat pengajuan">
        <div className="dt-toolbar">
          <input className="input search" type="search" value={query} onChange={(event) => { setQuery(event.target.value); setPage(1); }} placeholder="Cari pengajuan..." aria-label="Cari pengajuan" />
          <span className="spacer" /><span className="text-2" style={{ fontSize: 12 }}>{filtered.length} pengajuan</span>
        </div>
        {loading ? <div className="section-loader" role="status" aria-label="Memuat pengajuan"><div className="spinner" /></div> : null}
        {!loading && error ? <div className="card-body" role="alert"><div className="dt-empty"><Icon name="warning" /><div>{error}</div><button type="button" className="btn btn-outline btn-sm" onClick={() => setReloadVersion((value) => value + 1)}>Coba lagi</button></div></div> : null}
        {!loading && !error && rows.length === 0 ? <div className="dt-empty"><Icon name="approval" /><div>Belum ada pengajuan.</div></div> : null}
        {!loading && !error && rows.length > 0 && filtered.length === 0 ? <div className="dt-empty"><Icon name="search" /><div>Tidak ada pengajuan yang sesuai.</div></div> : null}
        {!loading && !error && visibleRows.length > 0 ? (
          <div className="dt-wrap"><table className="dt">
            <thead><tr>
              <th>ID</th><th>Jenis</th>{!isEmployee ? <th>Karyawan</th> : null}<th>Keterangan</th><th>Tanggal</th><th>Waktu</th><th>Status</th><th aria-label="Tindakan" />
            </tr></thead>
            <tbody>{visibleRows.map((row) => <tr key={row.id}>
              <td className="mono">{row.id || '—'}</td>
              <td><span className="badge badge-info">{TYPE_LABELS[row.type] || row.type || '—'}</span></td>
              {!isEmployee ? <td><div style={{ fontWeight: 600 }}>{row.employee}</div><div className="text-2" style={{ fontSize: 11 }}>{row.department}</div></td> : null}
              <td style={{ minWidth: 180 }}>{row.hasAttachment ? <Icon name="clip" style={{ width: 14, height: 14, verticalAlign: 'middle', marginRight: 4, color: 'var(--c-primary)' }} /> : null}{row.reason || '—'}</td>
              <td>{formatRequestDateRange(row.startDate, row.endDate)}</td>
              <td>{requestTimeCell(row)}</td>
              <td><span className={`badge ${statusClass(row.status)}`}>{row.status || '—'}</span></td>
              <td><div className="dt-row-actions"><button type="button" className="btn btn-ghost btn-icon" title="Detail" aria-label={`Detail ${TYPE_LABELS[row.type] || row.type} ${row.id}`} onClick={() => openDetail(row)}><Icon name="search" /></button></div></td>
            </tr>)}</tbody>
          </table></div>
        ) : null}
        {!loading && !error && filtered.length > PAGE_SIZE ? (
          <footer className="dt-footer">
            <span>Menampilkan {(page - 1) * PAGE_SIZE + 1}–{Math.min(page * PAGE_SIZE, filtered.length)} dari {filtered.length} pengajuan</span>
            <div className="pagination" aria-label="Halaman pengajuan">
              <button type="button" className="page-btn" aria-label="Halaman sebelumnya" disabled={page === 1} onClick={() => setPage((current) => Math.max(1, current - 1))}>‹</button>
              <span className="text-2" style={{ padding: '0 6px' }}>{page} / {pageCount}</span>
              <button type="button" className="page-btn" aria-label="Halaman berikutnya" disabled={page === pageCount} onClick={() => setPage((current) => Math.min(pageCount, current + 1))}>›</button>
            </div>
          </footer>
        ) : null}
      </section>

      {selected ? (
        <div className="modal-backdrop show" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setSelected(null); }}>
          <section className="modal md" role="dialog" aria-modal="true" aria-labelledby="request-dialog-title">
            <header className="modal-head"><h2 id="request-dialog-title">{TYPE_LABELS[selected.type] || selected.type} Request · {selected.id}</h2><button type="button" className="icon-btn" aria-label="Tutup" onClick={() => setSelected(null)}><Icon name="close" /></button></header>
            <div className="modal-body">
              {!isEmployee ? <div className="field"><label>Karyawan</label><div style={{ fontWeight: 600 }}>{selected.employee} ({selected.department || '—'})</div></div> : null}
              <div className="field"><label>Tanggal</label><div style={{ fontWeight: 600 }}>{formatRequestDateRange(selected.startDate, selected.endDate)}</div></div>
              {formatRequestTimeRange(selected.timeStart, selected.timeEnd) ? <div className="field"><label>{detailTimeLabel(selected.type)}</label><div style={{ fontWeight: 600 }}>{formatRequestTimeRange(selected.timeStart, selected.timeEnd)}</div></div> : null}
              {selected.type === 'ChangeShift' ? <div className="field"><label>Perubahan Shift</label><div style={{ fontWeight: 600 }}>{selected.shift || '—'}{selected.shift2 ? <> <span className="text-2">→</span> {selected.shift2}</> : null}</div></div> : null}
              {selected.type === 'ShiftSwap' ? <div className="field"><label>Tukar Shift dengan Rekan</label><div style={{ fontWeight: 600 }}>{selected.colleagueName || selected.colleagueId || '—'}</div><div className="text-2" style={{ fontSize: 12, marginTop: 4 }}>Anda: {selected.shift || '—'} → {selected.shift2 || '—'} · {selected.colleagueName || selected.colleagueId || 'rekan'}: {selected.shift2 || '—'} → {selected.shift || '—'}</div></div> : null}
              {selected.type === 'SickLeave' ? <div className="field"><label>Surat Dokter</label><div><span className={`badge ${selected.hasAttachment ? 'badge-success' : 'badge-danger'}`}>{selected.hasAttachment ? 'Terlampir' : 'Tidak ada'}</span></div></div> : null}
              <div className="field"><label>Keterangan</label><div style={{ fontWeight: 600, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{selected.reason || '—'}</div></div>
              <div className="field"><label>Status</label><span className={`badge ${statusClass(selected.status)}`}>{selected.status || '—'}</span></div>
              {selected.approvedBy ? <div className="field"><label>{selected.status === 'Approved' ? 'Disetujui oleh' : 'Ditolak oleh'}</label><div style={{ fontWeight: 600 }}>{selected.approvedBy}{selected.approvedAt ? ` · ${formatDateTime(selected.approvedAt)}` : ''}</div></div> : null}
            </div>
            <footer className="modal-foot"><button type="button" className="btn btn-outline" onClick={() => setSelected(null)}>Tutup</button></footer>
          </section>
        </div>
      ) : null}
    </>
  );
}
