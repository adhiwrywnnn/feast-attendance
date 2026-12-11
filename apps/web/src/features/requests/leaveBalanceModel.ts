export interface LeaveBalanceRecord {
  employeeId?: unknown;
  employeeName?: unknown;
  department?: unknown;
  year?: unknown;
  quota?: unknown;
  used?: unknown;
  adjusted?: unknown;
  remaining?: unknown;
}

export interface LeaveBalanceView {
  employeeId: string;
  employeeName: string;
  department: string;
  year: number;
  quota: number;
  used: number;
  adjusted: number;
  remaining: number;
}

function text(value: unknown): string {
  return value === null || value === undefined ? '' : String(value);
}

function numeric(value: unknown): number {
  const result = Number(value);
  return Number.isFinite(result) ? result : 0;
}

export function currentBusinessLeaveYear(now = new Date()): number {
  return Number(new Intl.DateTimeFormat('en', {
    year: 'numeric',
    timeZone: 'Asia/Makassar',
  }).format(now));
}

export function toLeaveBalanceView(row: LeaveBalanceRecord): LeaveBalanceView {
  const quota = numeric(row.quota);
  const used = numeric(row.used);
  const adjusted = numeric(row.adjusted);
  const remaining = row.remaining === null || row.remaining === undefined
    ? quota + adjusted - used
    : numeric(row.remaining);
  return {
    employeeId: text(row.employeeId),
    employeeName: text(row.employeeName),
    department: text(row.department),
    year: numeric(row.year),
    quota,
    used,
    adjusted,
    remaining,
  };
}
