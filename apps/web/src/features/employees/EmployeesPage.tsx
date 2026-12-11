import { useCallback, useEffect, useMemo, useState } from 'react';
import type { RpcClient } from '../../services/rpcClient';
import { createEmployeeDirectoryService } from '../../services/employeeService';
import { employeeTodayLabel, filterEmployees, toEmployeeView, type EmployeeView } from './employeeModel';
import { Icon } from '../../shared/Icon';

interface EmployeesPageProps {
  rpcClient: RpcClient;
}

type SortKey = 'fullName' | 'department' | 'position' | 'hireDate' | 'employeeNumber';

const PAGE_SIZE = 10;

function initials(name: string): string {
  return name.trim().split(/\s+/).filter(Boolean).map((part) => part[0]).slice(0, 2).join('').toUpperCase();
}

function formatDate(value: string): string {
  if (!value) return '—';
  const date = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00+08:00`) : new Date(value);
  if (!Number.isFinite(date.getTime())) return value;
  return new Intl.DateTimeFormat('id-ID', {
    day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Makassar',
  }).format(date);
}

function compareRows(a: EmployeeView, b: EmployeeView, key: SortKey, direction: 1 | -1): number {
  return a[key].localeCompare(b[key], 'id-ID', { numeric: true, sensitivity: 'base' }) * direction;
}

export function EmployeesPage({ rpcClient }: EmployeesPageProps) {
  const service = useMemo(() => createEmployeeDirectoryService(rpcClient), [rpcClient]);
  const [employees, setEmployees] = useState<EmployeeView[]>([]);
  const [todayMap, setTodayMap] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [department, setDepartment] = useState('');
  const [page, setPage] = useState(1);
  const [sort, setSort] = useState<{ key: SortKey; direction: 1 | -1 }>({ key: 'fullName', direction: 1 });
  const [selected, setSelected] = useState<EmployeeView | null>(null);

  const loadEmployees = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const rows = await service.list();
      setEmployees((rows || []).map(toEmployeeView));
      void service.todayMap().then((map) => setTodayMap(map || {})).catch(() => setTodayMap({}));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Gagal memuat data karyawan.');
    } finally {
      setLoading(false);
    }
  }, [service]);

  useEffect(() => { void loadEmployees(); }, [loadEmployees]);

  useEffect(() => {
    if (!selected) return undefined;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') setSelected(null);
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selected]);

  const departments = useMemo(() => [...new Set(employees.map((employee) => employee.department).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b, 'id-ID', { sensitivity: 'base' })), [employees]);
  const filtered = useMemo(() => filterEmployees(employees, query, department)
    .sort((a, b) => compareRows(a, b, sort.key, sort.direction)), [employees, query, department, sort]);
  const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const visibleRows = filtered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  function changeSort(key: SortKey) {
    setSort((current) => current.key === key
      ? { key, direction: current.direction === 1 ? -1 : 1 }
      : { key, direction: 1 });
  }

  function sortHeader(key: SortKey, label: string) {
    const active = sort.key === key;
    return (
      <th className="sortable" aria-sort={active ? (sort.direction === 1 ? 'ascending' : 'descending') : 'none'}>
        <button type="button" onClick={() => changeSort(key)} style={{ border: 0, background: 'transparent', color: 'inherit', font: 'inherit', letterSpacing: 'inherit', textTransform: 'inherit', cursor: 'pointer', padding: 0 }}>
          {label}<span className="sort-ind" aria-hidden="true">{active ? (sort.direction === 1 ? '↑' : '↓') : '↕'}</span>
        </button>
      </th>
    );
  }

  return (
    <>
      <div className="page-head">
        <div><h1>Employee Directory</h1><div className="sub">Kitchen, Bar, Floor, Administration, General</div></div>
      </div>
      <section className="card" aria-label="Daftar karyawan">
        <div className="dt-toolbar">
          <input
            className="input search"
            type="search"
            value={query}
            onChange={(event) => { setQuery(event.target.value); setPage(1); }}
            placeholder="Cari nama / departemen / posisi..."
            aria-label="Cari karyawan"
          />
          <select className="select" value={department} onChange={(event) => { setDepartment(event.target.value); setPage(1); }} aria-label="Filter departemen" style={{ maxWidth: 190 }}>
            <option value="">Semua Departemen</option>
            {departments.map((name) => <option key={name} value={name}>{name}</option>)}
          </select>
          <span className="spacer" />
          <span className="text-2" style={{ fontSize: 12 }}>{filtered.length} karyawan</span>
        </div>
        {loading ? <div className="section-loader" role="status" aria-label="Memuat karyawan"><div className="spinner" /></div> : null}
        {!loading && error ? (
          <div className="card-body" role="alert">
            <div className="dt-empty"><Icon name="warning" /><div>{error}</div><button type="button" className="btn btn-outline btn-sm" onClick={() => void loadEmployees()}>Coba lagi</button></div>
          </div>
        ) : null}
        {!loading && !error && employees.length === 0 ? <div className="dt-empty"><Icon name="user" /><div>Belum ada data karyawan.</div></div> : null}
        {!loading && !error && employees.length > 0 && filtered.length === 0 ? <div className="dt-empty"><Icon name="search" /><div>Tidak ada karyawan yang sesuai.</div></div> : null}
        {!loading && !error && visibleRows.length > 0 ? (
          <div className="dt-wrap">
            <table className="dt">
              <thead><tr>
                {sortHeader('fullName', 'Nama')}
                {sortHeader('department', 'Departemen')}
                {sortHeader('position', 'Posisi')}
                {sortHeader('hireDate', 'Tanggal Masuk')}
                <th>Telepon</th><th>Status</th><th>Status Hari Ini</th><th aria-label="Tindakan" />
              </tr></thead>
              <tbody>{visibleRows.map((employee) => (
                <tr key={employee.id}>
                  <td>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 155 }}>
                      <div className="avatar" style={{ width: 26, height: 26, flex: '0 0 26px', fontSize: 10, background: 'var(--c-primary-100)', color: 'var(--c-primary-600)' }}>{initials(employee.fullName)}</div>
                      <div><div style={{ fontWeight: 600 }}>{employee.fullName || '—'}</div><div className="text-2" style={{ fontSize: 11 }}>{employee.employeeNumber}</div></div>
                    </div>
                  </td>
                  <td><span className="badge badge-neutral">{employee.department || '—'}</span></td>
                  <td>{employee.position || '—'}</td>
                  <td>{formatDate(employee.hireDate)}</td>
                  <td>{employee.phone || '—'}</td>
                  <td><span className={`badge ${employee.active ? 'badge-success' : 'badge-danger'}`}>{employee.active ? 'Aktif' : 'Resigned'}</span></td>
                  <td><span className={`badge ${todayMap[employee.id] && employee.active ? 'badge-success' : 'badge-neutral'}`}>{employeeTodayLabel(employee.active, todayMap[employee.id])}</span></td>
                  <td><div className="dt-row-actions"><button type="button" className="btn btn-ghost btn-icon" title="Detail" aria-label={`Detail ${employee.fullName}`} onClick={() => setSelected(employee)}><Icon name="search" /></button></div></td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        ) : null}
        {!loading && !error && filtered.length > PAGE_SIZE ? (
          <footer className="dt-footer">
            <span>Menampilkan {(page - 1) * PAGE_SIZE + 1}–{Math.min(page * PAGE_SIZE, filtered.length)} dari {filtered.length} karyawan</span>
            <div className="pagination" aria-label="Halaman daftar karyawan">
              <button type="button" className="page-btn" aria-label="Halaman sebelumnya" disabled={page === 1} onClick={() => setPage((current) => Math.max(1, current - 1))}>‹</button>
              <span className="text-2" style={{ padding: '0 6px' }}>{page} / {pageCount}</span>
              <button type="button" className="page-btn" aria-label="Halaman berikutnya" disabled={page === pageCount} onClick={() => setPage((current) => Math.min(pageCount, current + 1))}>›</button>
            </div>
          </footer>
        ) : null}
      </section>

      {selected ? (
        <div className="modal-backdrop show" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setSelected(null); }}>
          <section className="modal md" role="dialog" aria-modal="true" aria-labelledby="employee-dialog-title">
            <header className="modal-head"><h2 id="employee-dialog-title">{selected.fullName}</h2><button type="button" className="icon-btn" aria-label="Tutup" onClick={() => setSelected(null)}><Icon name="close" /></button></header>
            <div className="modal-body">
              <div className="grid grid-2" style={{ gap: 'var(--sp-4)' }}>
                <div><div className="text-2" style={{ fontSize: 11 }}>Employee Number</div><div style={{ fontWeight: 600 }}>{selected.employeeNumber || '—'}</div></div>
                <div><div className="text-2" style={{ fontSize: 11 }}>Status</div><div><span className={`badge ${selected.active ? 'badge-success' : 'badge-danger'}`}>{selected.active ? 'Aktif' : 'Resigned'}</span></div></div>
                <div><div className="text-2" style={{ fontSize: 11 }}>Departemen</div><div style={{ fontWeight: 600 }}>{selected.department || '—'}</div></div>
                <div><div className="text-2" style={{ fontSize: 11 }}>Posisi</div><div style={{ fontWeight: 600 }}>{selected.position || '—'}</div></div>
                <div><div className="text-2" style={{ fontSize: 11 }}>Tanggal Masuk</div><div style={{ fontWeight: 600 }}>{formatDate(selected.hireDate)}</div></div>
                <div><div className="text-2" style={{ fontSize: 11 }}>Telepon</div><div style={{ fontWeight: 600 }}>{selected.phone || '—'}</div></div>
                <div style={{ gridColumn: '1 / -1' }}><div className="text-2" style={{ fontSize: 11 }}>Email</div><div style={{ fontWeight: 600, overflowWrap: 'anywhere' }}>{selected.email || '—'}</div></div>
              </div>
            </div>
            <footer className="modal-foot"><button type="button" className="btn btn-outline" onClick={() => setSelected(null)}>Tutup</button></footer>
          </section>
        </div>
      ) : null}
    </>
  );
}
