export type RpcBackend = 'legacy' | 'worker';

export type RpcFetcher = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface RpcClientOptions {
  backend: RpcBackend;
  endpoint?: string;
  authEndpoint?: string;
  fetcher?: RpcFetcher;
  cookieReader?: () => string;
  delay?: (milliseconds: number) => Promise<void>;
  onSessionExpired?: (error: RpcError) => void;
}

export class RpcError extends Error {
  readonly status: number;

  constructor(message: string, status = 0) {
    super(message);
    this.name = 'RpcError';
    this.status = status;
  }
}

export interface RpcClient {
  call<T>(fn: string, args?: readonly unknown[]): Promise<T>;
}

const LOGIN_FUNCTIONS = new Set(['login', 'loginWithDashboard']);
const RETRYABLE_FUNCTIONS = new Set([
  'login', 'loginWithDashboard', 'logout', 'getDashboardData', 'getNotifications', 'getMyTodayShift',
  'myAttendanceHistory', 'teamAttendanceHistory', 'getLocationConfig', 'reverseGeocode', 'listEmployees', 'getRoster',
  'getTodayRosterMap', 'getRequestAttachment', 'getAttendancePhoto', 'getProfilePhoto', 'listRequests',
  'pendingApprovals', 'listPayrollHistory', 'myPayslips', 'downloadPayslipPdf', 'exportPayslipData',
  'listUsers', 'listDepartments', 'listPositions', 'listShifts', 'getSettings',
  'listAuditLog', 'getLeaveBalances', 'reportData', 'attendanceAnalytics', 'listAnnouncements',
  'listAdminAnnouncements', 'getAnnouncement', 'getUnreadAnnouncementCount', 'listPushSubscriptions', 'listPushTriggers',
]);

function defaultCookieReader(): string {
  return typeof document === 'undefined' ? '' : document.cookie;
}

function csrfTokenFromCookie(cookieHeader: string): string | null {
  for (const part of cookieHeader.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0 || part.slice(0, separator).trim() !== 'feast_csrf') continue;
    const value = part.slice(separator + 1).trim();
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }
  return null;
}

function sessionExpired(message: string): boolean {
  return /Sesi tidak valid|Sesi kedaluwarsa/.test(message);
}

function errorMessage(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() ? value : fallback;
}

function tokenFromLoginResult(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null;
  const result = value as { token?: unknown; session?: { token?: unknown } };
  const token = result.token ?? result.session?.token;
  return typeof token === 'string' && token.length > 0 ? token : null;
}

function responseError(body: unknown, response: Response): RpcError {
  if (body && typeof body === 'object') {
    const envelope = body as { error?: unknown };
    if ('error' in envelope) {
      return new RpcError(errorMessage(envelope.error, 'Terjadi kesalahan sistem.'), response.status);
    }
  }
  return new RpcError(`Layanan tidak tersedia (${response.status}).`, response.status);
}

export function createRpcClient(options: RpcClientOptions): RpcClient {
  const backend = options.backend;
  const endpoint = options.endpoint || '/api/rpc';
  const authEndpoint = options.authEndpoint || '/api/auth/login';
  const fetcher = options.fetcher || fetch;
  const cookieReader = options.cookieReader || defaultCookieReader;
  const delay = options.delay || ((milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  let legacyToken: string | null = null;

  async function send<T>(fn: string, args: readonly unknown[] = []): Promise<T> {
    const isLogin = fn === 'login';
    const body = isLogin
      ? { username: args[0] ?? '', password: args[1] ?? '' }
      : {
          fn,
          args: backend === 'legacy'
            ? (LOGIN_FUNCTIONS.has(fn) ? [...args] : [legacyToken, ...args])
            : [null, ...args],
        };
    const url = isLogin ? authEndpoint : endpoint;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (backend === 'worker' && !isLogin) {
      const csrfToken = csrfTokenFromCookie(cookieReader());
      if (csrfToken) headers['X-CSRF-Token'] = csrfToken;
    }

    const mayRetry = RETRYABLE_FUNCTIONS.has(fn);
    let response: Response | null = null;
    let envelope: unknown = null;
    let lastFailure: unknown = null;

    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        response = await fetcher(url, {
          method: 'POST',
          headers,
          credentials: 'same-origin',
          body: JSON.stringify(body),
        });
        if (response.status >= 500 && mayRetry && attempt < 2) {
          await delay(150 * (attempt + 1));
          continue;
        }
        try {
          envelope = await response.json();
        } catch (error) {
          lastFailure = error;
          if (mayRetry && attempt < 2) {
            await delay(250 * (attempt + 1));
            continue;
          }
          throw new RpcError('Backend tidak tersedia. Periksa koneksi Anda.', response.status);
        }
        break;
      } catch (error) {
        if (error instanceof RpcError) throw error;
        lastFailure = error;
        if (mayRetry && attempt < 2) {
          await delay(150 * (attempt + 1));
          continue;
        }
        throw new RpcError('Backend tidak tersedia. Periksa koneksi Anda.');
      }
    }

    if (!response) {
      throw new RpcError(lastFailure instanceof Error ? lastFailure.message : 'Backend tidak tersedia.');
    }

    const resultEnvelope = envelope as { ok?: unknown; result?: unknown; error?: unknown } | null;
    if (!response.ok || !resultEnvelope || resultEnvelope.ok !== true || !Object.hasOwn(resultEnvelope, 'result')) {
      const error = responseError(envelope, response);
      if (fn !== 'login' && sessionExpired(error.message)) {
        legacyToken = null;
        options.onSessionExpired?.(error);
      }
      throw error;
    }

    if (backend === 'legacy' && LOGIN_FUNCTIONS.has(fn)) {
      legacyToken = tokenFromLoginResult(resultEnvelope.result) || legacyToken;
    }
    if (fn === 'logout') legacyToken = null;

    return resultEnvelope.result as T;
  }

  return { call: send };
}
