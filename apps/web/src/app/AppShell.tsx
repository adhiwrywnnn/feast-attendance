import { useEffect, useState, type ReactNode } from 'react';
import type { AuthProfile } from '../features/auth/authModel';
import { Icon, type IconName } from '../shared/Icon';

export type AppRoute = 'dashboard' | 'announcement' | 'attendance' | 'employees' | 'roster' | 'requests' | 'approvals' | 'payroll' | 'reports' | 'analytics' | 'administration' | 'audit-log';

interface AppShellProps {
  profile: AuthProfile;
  route: AppRoute;
  theme: 'light' | 'dark';
  onNavigate: (route: AppRoute) => void;
  announcementUnread: number;
  onToggleTheme: () => void;
  onLogout: () => void;
  children: ReactNode;
}

const ROLE_LABELS: Record<string, string> = {
  Administrator: 'Administrator',
  Manager: 'Manager',
  Payroll: 'Payroll Admin',
  Employee: 'Employee',
};

const ROUTE_GROUPS: Array<{ label: string; items: Array<{ id: AppRoute; label: string; icon: IconName; roles?: string[] }> }> = [
  { label: 'Overview', items: [
    { id: 'dashboard', label: 'Dashboard', icon: 'dashboard' },
    { id: 'announcement', label: 'Pengumuman', icon: 'announcement' },
  ] },
  { label: 'Operations', items: [
    { id: 'attendance', label: 'Attendance', icon: 'attendance' },
    { id: 'roster', label: 'Shift Roster', icon: 'clock' },
    { id: 'requests', label: 'Requests', icon: 'approval' },
    { id: 'approvals', label: 'Approval Center', icon: 'approval', roles: ['Administrator', 'Manager'] },
  ] },
  { label: 'People & Pay', items: [
    { id: 'employees', label: 'Employees', icon: 'user' },
    { id: 'payroll', label: 'Payroll', icon: 'payroll' },
  ] },
  { label: 'Insights', items: [
    { id: 'analytics', label: 'Analytics', icon: 'reports', roles: ['Administrator', 'Manager'] },
    { id: 'reports', label: 'Reports', icon: 'reports', roles: ['Administrator', 'Manager', 'Payroll'] },
  ] },
  { label: 'System', items: [
    { id: 'administration', label: 'Administration', icon: 'admin', roles: ['Administrator'] },
    { id: 'audit-log', label: 'Audit Log', icon: 'reports', roles: ['Administrator'] },
  ] },
];

const ROUTES = ROUTE_GROUPS.flatMap((group) => group.items);

function initials(name: string): string {
  return name.split(' ').filter(Boolean).map((part) => part[0]).slice(0, 2).join('').toUpperCase();
}

export function AppShell({ profile, route, theme, onNavigate, announcementUnread, onToggleTheme, onLogout, children }: AppShellProps) {
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [mobileViewport, setMobileViewport] = useState(() => window.matchMedia('(max-width: 1023px)').matches);
  const routeLabel = ROUTES.find((item) => item.id === route)?.label || 'Dashboard';
  const visibleRouteGroups = ROUTE_GROUPS.map((group) => ({
    ...group,
    items: group.items.filter((item) => !item.roles || item.roles.includes(profile.role)),
  })).filter((group) => group.items.length > 0);
  const bottomNavRoutes = visibleRouteGroups.flatMap((group) => group.items)
    .filter((item) => item.id === 'dashboard' || item.id === 'attendance');

  useEffect(() => {
    const media = window.matchMedia('(max-width: 1023px)');
    const onViewportChange = (event: MediaQueryListEvent) => {
      setMobileViewport(event.matches);
      setCollapsed(false);
      setMobileOpen(false);
    };
    media.addEventListener('change', onViewportChange);
    return () => media.removeEventListener('change', onViewportChange);
  }, []);

  function toggleSidebar() {
    if (mobileViewport) setMobileOpen((open) => !open);
    else setCollapsed((value) => !value);
  }

  function navigate(nextRoute: AppRoute) {
    setMobileOpen(false);
    onNavigate(nextRoute);
  }

  return (
    <div id="app-shell" className={`show${collapsed ? ' collapsed' : ''}`}>
      <header className="app-header">
        <button
          type="button"
          className="icon-btn"
          aria-label={mobileViewport ? (mobileOpen ? 'Tutup navigasi' : 'Buka navigasi') : (collapsed ? 'Perluas navigasi' : 'Ciutkan navigasi')}
          aria-expanded={mobileViewport ? mobileOpen : !collapsed}
          aria-controls="app-sidebar"
          onClick={toggleSidebar}
        ><Icon name="menu" /></button>
        <div className="brand"><div className="mark">F</div><span>Feast Attendance</span></div>
        <nav className="breadcrumb" aria-label="Breadcrumb">
          <span>Feast</span><Icon name="chevronRight" /><span className="cur">{routeLabel}</span>
        </nav>
        <div className="header-spacer" />
        <div className="header-actions">
          <button
            type="button"
            className="icon-btn"
            title={theme === 'dark' ? 'Mode terang' : 'Mode gelap'}
            aria-label={theme === 'dark' ? 'Aktifkan mode terang' : 'Aktifkan mode gelap'}
            onClick={onToggleTheme}
          ><Icon name={theme === 'dark' ? 'sun' : 'moon'} /></button>
          <div className="user-menu" aria-label="Akun pengguna">
            <div className="avatar">{initials(profile.fullName)}</div>
            <div className="who">
              <div className="name">{profile.fullName}</div>
              <div className="role">{ROLE_LABELS[profile.role] || profile.role}</div>
            </div>
          </div>
          <button type="button" className="icon-btn" title="Keluar" aria-label="Keluar" onClick={onLogout}>
            <Icon name="logout" />
          </button>
        </div>
      </header>

      <aside id="app-sidebar" className={`app-sidebar${mobileOpen ? ' open' : ''}`} aria-label="Navigasi utama">
        {visibleRouteGroups.map((group) => (
          <div key={group.label}>
            <div className="nav-section-label">{group.label}</div>
            {group.items.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`nav-item${route === item.id ? ' active' : ''}`}
                aria-current={route === item.id ? 'page' : undefined}
                onClick={() => navigate(item.id)}
                style={{ border: 0, background: 'transparent', textAlign: 'left', width: '100%' }}
              ><Icon name={item.icon} /><span>{item.label}</span>{item.id === 'announcement' && announcementUnread > 0 ? <span className="badge-count">{announcementUnread}</span> : null}</button>
            ))}
          </div>
        ))}
      </aside>

      <main className="app-main" id="app-main">{children}</main>

      <footer className="app-footer">
        <span>&copy; 2026 Feast Uluwatu &middot; Feast Attendance System v{__APP_VERSION__}</span>
        <span className="mono">Asia/Makassar</span>
      </footer>
      <nav className="bottom-nav" aria-label="Navigasi bawah">
        {bottomNavRoutes.map((item) => (
          <button
            key={item.id}
            type="button"
            className={`bn-item${route === item.id ? ' active' : ''}`}
            aria-current={route === item.id ? 'page' : undefined}
            onClick={() => navigate(item.id)}
            style={{ border: 0, background: 'transparent' }}
          ><Icon name={item.icon} /><span>{item.id === 'attendance' ? 'Attendance' : item.label.split(' ')[0]}</span></button>
        ))}
      </nav>
    </div>
  );
}
