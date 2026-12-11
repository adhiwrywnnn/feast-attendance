export interface LegacyRosterEmployee {
  EmployeeID?: unknown;
  FullName?: unknown;
  Department?: unknown;
}

export interface LegacyRosterResponse {
  daysInPeriod?: unknown;
  periodStart?: unknown;
  rows?: Array<{
    employee?: LegacyRosterEmployee;
    days?: Record<string, unknown>;
  }>;
}

export interface RosterDate {
  dayNum: number;
  date: string;
  isPrevMonth: boolean;
  isMonthStart: boolean;
}

export interface RosterEmployee {
  id: string;
  fullName: string;
  department: string;
}

export interface RosterRow {
  employee: RosterEmployee;
  days: string[];
}

export interface RosterView {
  daysInPeriod: number;
  periodStart: string;
  rows: RosterRow[];
}

/** Build the legacy period from a 0-based JavaScript month index. */
export function buildRosterDates(monthIndex: number, year: number): RosterDate[] {
  if (!Number.isInteger(monthIndex) || monthIndex < 0 || monthIndex > 11
      || !Number.isInteger(year) || year < 1900 || year > 9999) return [];
  const start = Date.UTC(year, monthIndex - 1, 26);
  const end = Date.UTC(year, monthIndex, 25);
  const dates: RosterDate[] = [];
  for (let timestamp = start; timestamp <= end; timestamp += 86_400_000) {
    const date = new Date(timestamp);
    const dayNum = date.getUTCDate();
    dates.push({
      dayNum,
      date: date.toISOString().slice(0, 10),
      isPrevMonth: date.getUTCMonth() !== monthIndex,
      isMonthStart: dayNum === 1,
    });
  }
  return dates;
}

export function toRosterView(response: LegacyRosterResponse): RosterView {
  const daysInPeriod = Number(response.daysInPeriod);
  const safeDays = Number.isInteger(daysInPeriod) && daysInPeriod >= 0 && daysInPeriod <= 31 ? daysInPeriod : 0;
  return {
    daysInPeriod: safeDays,
    periodStart: String(response.periodStart || ''),
    rows: (Array.isArray(response.rows) ? response.rows : []).map((row) => ({
      employee: {
        id: String(row.employee?.EmployeeID || ''),
        fullName: String(row.employee?.FullName || ''),
        department: String(row.employee?.Department || ''),
      },
      days: Array.from({ length: safeDays }, (_, index) => String(row.days?.[String(index + 1)] || '')),
    })),
  };
}

export function rosterShiftClass(value: unknown): string {
  const code = String(value || '').toUpperCase();
  if (!code || ['OFF', 'EXOFF', 'DC', 'AL', 'UPL', 'PH'].includes(code)) return 'shift-OFF';
  if (code[0] === 'M' && code[1] !== 'D') return 'shift-M';
  if (code.startsWith('MD')) return 'shift-MD';
  if (code[0] === 'E') return 'shift-E';
  return 'shift-OTHER';
}
