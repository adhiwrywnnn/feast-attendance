import { useEffect, useMemo, useState } from 'react';
import type { RpcClient } from '../../services/rpcClient';
import {
  createAdministrationService,
  type AdministrationDepartment,
  type AdministrationAnnouncement,
  type AdministrationPosition,
  type AdministrationShift,
  type AdministrationUser,
} from '../../services/administrationService';
import { Icon } from '../../shared/Icon';

interface AdministrationPageProps {
  rpcClient: RpcClient;
}

type Tab = 'users' | 'departments' | 'positions' | 'shifts' | 'announcements';

const TABS: Array<{ id: Tab; label: string }> = [
  { id: 'users', label: 'Users' },
  { id: 'departments', label: 'Departments' },
  { id: 'positions', label: 'Positions' },
  { id: 'shifts', label: 'Shift Master' },
  { id: 'announcements', label: 'Announcements' },
];

function activeBadge(active: boolean) {
  return <span className={`badge ${active ? 'badge-success' : 'badge-danger'}`}>{active ? 'Aktif' : 'Nonaktif'}</span>;
}

function LoadingState() {
  return <div className="section-loader" role="status" aria-label="Memuat administration"><div className="spinner" /></div>;
}

export function AdministrationPage({ rpcClient }: AdministrationPageProps) {
  const service = useMemo(() => createAdministrationService(rpcClient), [rpcClient]);
  const [tab, setTab] = useState<Tab>('users');
  const [users, setUsers] = useState<AdministrationUser[]>([]);
  const [departments, setDepartments] = useState<AdministrationDepartment[]>([]);
  const [positions, setPositions] = useState<AdministrationPosition[]>([]);
  const [shifts, setShifts] = useState<AdministrationShift[]>([]);
  const [announcements, setAnnouncements] = useState<AdministrationAnnouncement[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    Promise.all([service.users(), service.departments(), service.positions(), service.shifts(), service.announcements()])
      .then(([nextUsers, nextDepartments, nextPositions, nextShifts, nextAnnouncements]) => {
        if (!active) return;
        setUsers(nextUsers);
        setDepartments(nextDepartments);
        setPositions(nextPositions);
        setShifts(nextShifts);
        setAnnouncements(nextAnnouncements);
      })
      .catch((reason: unknown) => {
        if (active) setError(reason instanceof Error ? reason.message : 'Gagal memuat data administration.');
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [service]);

  return (
    <>
      <div className="page-head">
        <div><h1>Administration</h1><div className="sub">Users, Departments, Positions, Shift Master</div></div>
      </div>
      <section className="card" aria-label="Administration">
        <div className="tabs" role="tablist" aria-label="Administration sections">
          {TABS.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={tab === item.id}
              className={`tab${tab === item.id ? ' active' : ''}`}
              onClick={() => setTab(item.id)}
              style={{ border: 0, background: 'transparent' }}
            >{item.label}</button>
          ))}
        </div>
        {loading ? <LoadingState /> : null}
        {!loading && error ? <div className="card-body" role="alert"><div className="dt-empty"><Icon name="warning" /><div>{error}</div></div></div> : null}
        {!loading && !error ? <div className="card-body"><ReadOnlyNotice />{tab === 'users' ? <UsersTable rows={users} /> : null}{tab === 'departments' ? <DepartmentsTable rows={departments} /> : null}{tab === 'positions' ? <PositionsTable rows={positions} /> : null}{tab === 'shifts' ? <ShiftsTable rows={shifts} /> : null}{tab === 'announcements' ? <AnnouncementsTable rows={announcements} /> : null}</div> : null}
      </section>
    </>
  );
}

function ReadOnlyNotice() {
  return <div className="notice notice-info" role="note" style={{ marginBottom: 'var(--sp-5)' }}><Icon name="info" /><span>Data administration masih read-only selama migrasi. Perubahan user, settings, shift, dan pengumuman tetap melalui backend legacy sampai kontrak dan kebijakan cutover disetujui.</span></div>;
}

function UsersTable({ rows }: { rows: AdministrationUser[] }) {
  if (!rows.length) return <Empty label="Belum ada user." icon="user" />;
  return <div className="dt-wrap"><table className="dt"><thead><tr><th>Nama</th><th>Username</th><th>Role</th><th>Departemen</th><th>Employee ID</th><th>Status</th></tr></thead><tbody>{rows.map((row) => <tr key={row.username}><td>{row.fullName || '—'}</td><td className="mono">{row.username || '—'}</td><td><span className="badge badge-info">{row.role || '—'}</span></td><td>{row.department || '—'}</td><td className="mono">{row.employeeId || '—'}</td><td>{activeBadge(row.active)}</td></tr>)}</tbody></table></div>;
}

function DepartmentsTable({ rows }: { rows: AdministrationDepartment[] }) {
  if (!rows.length) return <Empty label="Belum ada departemen." icon="building" />;
  return <div className="dt-wrap"><table className="dt"><thead><tr><th>Nama Departemen</th><th>Status</th></tr></thead><tbody>{rows.map((row) => <tr key={row.id}><td>{row.name || '—'}</td><td>{activeBadge(row.active)}</td></tr>)}</tbody></table></div>;
}

function PositionsTable({ rows }: { rows: AdministrationPosition[] }) {
  if (!rows.length) return <Empty label="Belum ada posisi." icon="tag" />;
  return <div className="dt-wrap"><table className="dt"><thead><tr><th>Nama Posisi</th><th>Departemen</th><th>Status</th></tr></thead><tbody>{rows.map((row) => <tr key={row.id}><td>{row.name || '—'}</td><td>{row.department || '—'}</td><td>{activeBadge(row.active)}</td></tr>)}</tbody></table></div>;
}

function ShiftsTable({ rows }: { rows: AdministrationShift[] }) {
  if (!rows.length) return <Empty label="Belum ada shift." icon="clock" />;
  return <div className="dt-wrap"><table className="dt"><thead><tr><th>Kode</th><th>Nama</th><th>Mulai</th><th>Selesai</th><th>Status</th></tr></thead><tbody>{rows.map((row) => <tr key={row.code}><td className="mono" style={{ fontWeight: 700 }}>{row.code || '—'}</td><td>{row.name || '—'}</td><td>{row.start || '—'}</td><td>{row.end || '—'}</td><td>{activeBadge(row.active)}</td></tr>)}</tbody></table></div>;
}

function announcementAudience(value: string): string {
  if (!value || value === 'ALL') return 'Semua';
  try {
    const parsed = JSON.parse(value) as unknown;
    if (Array.isArray(parsed)) return parsed.map((item) => String(item)).join(', ') || '—';
  } catch {
    // Keep the legacy display value below.
  }
  return value;
}

function announcementSnippet(value: string): string {
  return String(value || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim() || '—';
}

function dateTime(value: string): string {
  if (!value) return '—';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return value;
  return new Intl.DateTimeFormat('id-ID', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Makassar' }).format(date);
}

function statusBadge(status: string) {
  const normalized = status.toLowerCase();
  const className = normalized === 'published' ? 'badge-success' : normalized === 'draft' ? 'badge-warning' : 'badge-neutral';
  return <span className={`badge ${className}`}>{status || '—'}</span>;
}

function AnnouncementsTable({ rows }: { rows: AdministrationAnnouncement[] }) {
  if (!rows.length) return <Empty label="Belum ada pengumuman." icon="announcement" />;
  return <div className="dt-wrap"><table className="dt"><thead><tr><th>Judul</th><th>Audience</th><th>Status</th><th>Dibuat</th><th>Kadaluarsa</th></tr></thead><tbody>{rows.map((row) => <tr key={row.id}><td><div style={{ fontWeight: 600 }}>{row.title || '—'}</div><div className="text-2" style={{ fontSize: 11 }}>{announcementSnippet(row.bodyHtml)}</div></td><td>{announcementAudience(row.audience)}</td><td>{statusBadge(row.status)}</td><td>{dateTime(row.createdAt)}</td><td>{row.expiresAt || '—'}</td></tr>)}</tbody></table></div>;
}

function Empty({ label, icon }: { label: string; icon: 'user' | 'building' | 'tag' | 'clock' | 'announcement' }) {
  return <div className="dt-empty"><Icon name={icon} /><div>{label}</div></div>;
}
