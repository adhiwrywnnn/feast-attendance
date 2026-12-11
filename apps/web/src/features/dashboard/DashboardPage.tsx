import type { AuthProfile } from '../auth/authModel';
import { Icon, type IconName } from '../../shared/Icon';

export interface DashboardData {
  todayRecord?: { Status?: string } | null;
  todayShiftCode?: string | null;
  pendingCount?: number;
  pendingItems?: Array<{
    RequestID?: string;
    Type?: string;
    Reason?: string;
    DateSubmitted?: string | number | Date;
    EmployeeName?: string;
  }>;
  notifications?: Array<{
    text?: string;
    time?: string | number | Date;
  }>;
}

interface DashboardPageProps {
  profile: AuthProfile;
  data: DashboardData | null;
  loading: boolean;
  error: string;
}

const ROLE_LABELS: Record<string, string> = {
  Administrator: 'Administrator',
  Manager: 'Manager',
  Payroll: 'Payroll Admin',
  Employee: 'Employee',
};

const OFF_SHIFT_CODES = new Set(['OFF', 'EXOFF', 'DC', 'AL', 'UPL', 'PH']);

function formatDate(value: string | number | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return '—';
  return new Intl.DateTimeFormat('id-ID', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'Asia/Makassar',
  }).format(date);
}

function LoadingContent() {
  return <div className="section-loader" role="status" aria-label="Memuat dashboard"><div className="spinner" /></div>;
}

function StatCard({ label, value, detail, icon, tone }: {
  label: string;
  value: string | number;
  detail?: string;
  icon: IconName;
  tone: 'success' | 'info' | 'warning';
}) {
  return (
    <div className="card stat-card">
      <div className="top">
        <span className="label">{label}</span>
        <div className="icon-badge" style={{ background: `var(--c-${tone}-100)`, color: `var(--c-${tone})` }}>
          <Icon name={icon} />
        </div>
      </div>
      <div className="value" style={{ fontSize: 20 }}>{value}</div>
      {detail ? <span className="text-2" style={{ fontSize: 12 }}>{detail}</span> : null}
    </div>
  );
}

export function DashboardPage({ profile, data, loading, error }: DashboardPageProps) {
  const isEmployee = profile.role === 'Employee';
  const pendingItems = data?.pendingItems || [];
  const notifications = data?.notifications || [];
  const shiftCode = data?.todayShiftCode || '';
  const shiftLabel = !shiftCode ? 'Tidak Terjadwal' : OFF_SHIFT_CODES.has(shiftCode.toUpperCase()) ? 'Libur' : shiftCode;

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Selamat datang, {profile.fullName.split(' ')[0]}</h1>
          <div className="sub">{formatDate(new Date())} &middot; {ROLE_LABELS[profile.role] || profile.role} &middot; {profile.department || '-'}</div>
        </div>
      </div>

      {error ? <div className="card card-body" role="alert">{error}</div> : null}

      <div className="grid grid-3" style={{ marginBottom: 'var(--sp-7)' }}>
        {loading ? <div className="card"><LoadingContent /></div> : (
          <>
            <StatCard
              label="Status Hari Ini"
              value={data?.todayRecord?.Status || 'Belum Clock-in'}
              detail={data?.todayRecord ? 'On schedule' : undefined}
              icon="attendance"
              tone="success"
            />
            <StatCard label="Shift Sekarang" value={shiftLabel} icon="clock" tone="info" />
            <StatCard
              label="Persetujuan Tertunda"
              value={pendingItems.length}
              detail="Leave / Overtime / Correction"
              icon="approval"
              tone="warning"
            />
          </>
        )}
      </div>

      <div className="grid grid-2">
        <section className="card">
          <div className="card-head">
            <h3><Icon name="approval" />{isEmployee ? 'Pengajuan Saya yang Tertunda' : 'Pending Approvals'}</h3>
          </div>
          <div className="card-body">
            {loading ? <LoadingContent /> : pendingItems.length ? (
              <ul className="timeline">
                {pendingItems.slice(0, 4).map((item, index) => (
                  <li key={item.RequestID || `${item.Type || 'request'}-${index}`}>
                    <div className="dot" />
                    <div>
                      <div className="t">{item.Type || 'Request'}{isEmployee ? '' : ` · ${item.EmployeeName || item.RequestID || ''}`}</div>
                      <div className="d">{item.Reason || ''}{item.DateSubmitted ? ` · diajukan ${formatDate(item.DateSubmitted)}` : ''}</div>
                    </div>
                  </li>
                ))}
              </ul>
            ) : <div className="text-2">Tidak ada persetujuan tertunda.</div>}
          </div>
        </section>

        <section className="card">
          <div className="card-head"><h3><Icon name="notification" />Notifikasi Terbaru</h3></div>
          <div className="card-body">
            {loading ? <LoadingContent /> : notifications.length ? (
              <ul className="timeline">
                {notifications.slice(0, 5).map((item, index) => (
                  <li key={`${item.text || 'notification'}-${index}`}>
                    <div className="dot" />
                    <div>
                      <div className="t">{item.text || 'Notifikasi baru'}</div>
                      <div className="d">{item.time ? formatDate(item.time) : ''}</div>
                    </div>
                  </li>
                ))}
              </ul>
            ) : <div className="text-2">Belum ada notifikasi.</div>}
          </div>
        </section>
      </div>
    </>
  );
}
