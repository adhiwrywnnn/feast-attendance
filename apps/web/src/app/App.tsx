import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AttendancePage } from '../features/attendance/AttendancePage';
import { EmployeesPage } from '../features/employees/EmployeesPage';
import { RosterPage } from '../features/roster/RosterPage';
import { RequestsPage } from '../features/requests/RequestsPage';
import { AnnouncementsPage } from '../features/announcements/AnnouncementsPage';
import { PayrollPage } from '../features/payroll/PayrollPage';
import { ReportsPage } from '../features/reports/ReportsPage';
import { AnalyticsPage } from '../features/analytics/AnalyticsPage';
import { AuditLogPage } from '../features/audit/AuditLogPage';
import { AdministrationPage } from '../features/administration/AdministrationPage';
import { DashboardPage, type DashboardData } from '../features/dashboard/DashboardPage';
import { LoginPage } from '../features/auth/LoginPage';
import { toAuthProfile, type AuthProfile } from '../features/auth/authModel';
import { resolveRpcBackend } from '../services/backendSelection';
import { createRpcClient, type RpcBackend } from '../services/rpcClient';
import { AppShell, type AppRoute } from './AppShell';

const RPC_BACKEND: RpcBackend = resolveRpcBackend(import.meta.env.MODE, import.meta.env.VITE_API_BACKEND);

function initialTheme(): 'light' | 'dark' {
  try {
    return localStorage.getItem('fas-theme') === 'dark' ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

function errorText(error: unknown): string {
  return error instanceof Error && error.message ? error.message : 'Terjadi kesalahan sistem.';
}

function routeFromHash(): AppRoute {
  if (typeof window === 'undefined') return 'dashboard';
  const route = window.location.hash.replace(/^#\/?/, '');
  if (route === 'announcement' || route === 'attendance' || route === 'employees' || route === 'roster' || route === 'requests' || route === 'approvals' || route === 'payroll' || route === 'reports' || route === 'analytics' || route === 'administration' || route === 'audit-log') return route;
  return 'dashboard';
}

export function App() {
  const [profile, setProfile] = useState<AuthProfile | null>(null);
  const [dashboard, setDashboard] = useState<DashboardData | null>(null);
  const [dashboardLoading, setDashboardLoading] = useState(false);
  const [dashboardError, setDashboardError] = useState('');
  const [loginPending, setLoginPending] = useState(false);
  const [loginError, setLoginError] = useState('');
  const [announcementUnread, setAnnouncementUnread] = useState(0);
  const [theme, setTheme] = useState<'light' | 'dark'>(initialTheme);
  const [route, setRoute] = useState<AppRoute>(routeFromHash);
  const requestId = useRef(0);
  const announcementCountRequest = useRef(0);
  const setAnnouncementUnreadFromPage = useCallback((count: number) => {
    announcementCountRequest.current += 1;
    setAnnouncementUnread(Math.max(0, count));
  }, []);

  const rpcClient = useMemo(() => createRpcClient({
    backend: RPC_BACKEND,
    onSessionExpired: (error) => {
      requestId.current += 1;
      announcementCountRequest.current += 1;
      setProfile(null);
      setDashboard(null);
      setDashboardLoading(false);
      setDashboardError('');
      setLoginError(error.message);
      setAnnouncementUnread(0);
      setRoute('dashboard');
      window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
    },
  }), []);

  useEffect(() => {
    function onHashChange() {
      setRoute(routeFromHash());
    }
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    try {
      localStorage.setItem('fas-theme', theme);
    } catch {
      // Theme preference is optional when browser storage is unavailable.
    }
  }, [theme]);

  async function login(username: string, password: string) {
    const request = ++requestId.current;
    setLoginPending(true);
    setLoginError('');
    setDashboardError('');
    try {
      const result = await rpcClient.call<unknown>('login', [username, password]);
      if (request !== requestId.current) return;
      const nextProfile = toAuthProfile(result);
      setProfile(nextProfile);
      setDashboard(null);
      const unreadRequest = ++announcementCountRequest.current;
      void rpcClient.call<{ count?: number }>('getUnreadAnnouncementCount')
        .then((response) => {
          if (request === requestId.current && unreadRequest === announcementCountRequest.current) {
            setAnnouncementUnread(Math.max(0, Number(response?.count) || 0));
          }
        })
        .catch(() => {
          if (request === requestId.current && unreadRequest === announcementCountRequest.current) setAnnouncementUnread(0);
        });
      setDashboardLoading(true);
      void rpcClient.call<DashboardData>('getDashboardData')
        .then((data) => {
          if (request === requestId.current) setDashboard(data);
        })
        .catch(() => {
          if (request === requestId.current) setDashboardError('Data dashboard belum dapat dimuat. Silakan coba kembali.');
        })
        .finally(() => {
          if (request === requestId.current) setDashboardLoading(false);
        });
    } catch (error) {
      if (request === requestId.current) setLoginError(errorText(error));
    } finally {
      if (request === requestId.current) setLoginPending(false);
    }
  }

  async function logout() {
    const request = ++requestId.current;
    announcementCountRequest.current += 1;
    try {
      await rpcClient.call('logout');
    } catch {
      // Clear the local view even if the backend session has already expired.
    }
    if (request !== requestId.current) return;
    setProfile(null);
    setDashboard(null);
    setDashboardLoading(false);
    setDashboardError('');
    setLoginError('');
    setAnnouncementUnread(0);
    setRoute('dashboard');
    window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
  }

  function navigate(nextRoute: AppRoute) {
    setRoute(nextRoute);
    window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#/${nextRoute}`);
  }

  if (!profile) {
    return <LoginPage pending={loginPending} error={loginError} onLogin={login} />;
  }

  return (
    <AppShell
      profile={profile}
      route={route}
      announcementUnread={announcementUnread}
      theme={theme}
      onNavigate={navigate}
      onToggleTheme={() => setTheme((current) => current === 'dark' ? 'light' : 'dark')}
      onLogout={logout}
    >
      {route === 'announcement'
        ? <AnnouncementsPage rpcClient={rpcClient} onUnreadCount={setAnnouncementUnreadFromPage} />
        : route === 'attendance'
          ? <AttendancePage profile={profile} rpcClient={rpcClient} />
          : route === 'payroll'
            ? <PayrollPage profile={profile} rpcClient={rpcClient} />
          : route === 'reports'
            ? <ReportsPage rpcClient={rpcClient} />
          : route === 'analytics'
            ? <AnalyticsPage rpcClient={rpcClient} />
          : route === 'audit-log'
            ? <AuditLogPage rpcClient={rpcClient} />
          : route === 'administration'
            ? <AdministrationPage rpcClient={rpcClient} />
          : route === 'employees'
            ? <EmployeesPage rpcClient={rpcClient} />
          : route === 'roster'
            ? <RosterPage profile={profile} rpcClient={rpcClient} />
            : route === 'requests'
              ? <RequestsPage profile={profile} rpcClient={rpcClient} />
            : route === 'approvals'
              ? <RequestsPage profile={profile} rpcClient={rpcClient} view="approvals" />
              : <DashboardPage profile={profile} data={dashboard} loading={dashboardLoading} error={dashboardError} />}
    </AppShell>
  );
}
