export interface RequestRecord {
  RequestID?: unknown;
  EmployeeID?: unknown;
  Type?: unknown;
  DateSubmitted?: unknown;
  DateStart?: unknown;
  DateEnd?: unknown;
  TimeStart?: unknown;
  TimeEnd?: unknown;
  ShiftCode?: unknown;
  ShiftCode2?: unknown;
  ColleagueID?: unknown;
  ColleagueName?: unknown;
  Attachment?: unknown;
  Reason?: unknown;
  Status?: unknown;
  ApprovedBy?: unknown;
  ApprovedAt?: unknown;
}

export interface RequestEmployeeRecord {
  EmployeeID?: unknown;
  FullName?: unknown;
  Department?: unknown;
}

export interface RequestView {
  id: string;
  employeeId: string;
  employee: string;
  department: string;
  type: string;
  submittedAt: string;
  startDate: string;
  endDate: string;
  timeStart: string;
  timeEnd: string;
  shift: string;
  shift2: string;
  colleagueId: string;
  colleagueName: string;
  hasAttachment: boolean;
  reason: string;
  status: string;
  approvedBy: string;
  approvedAt: string;
}

function isPresent(value: unknown): boolean {
  if (value === true || value === 1) return true;
  if (value === false || value === 0 || value === null || value === undefined) return false;
  const text = String(value).trim();
  return text !== '' && !['false', '0', 'null', 'undefined'].includes(text.toLowerCase());
}

export function toRequestView(row: RequestRecord, employees: Record<string, RequestEmployeeRecord>): RequestView {
  const employeeId = String(row.EmployeeID || '');
  const employee = employees[employeeId];
  return {
    id: String(row.RequestID || ''),
    employeeId,
    employee: String(employee?.FullName || employeeId || '—'),
    department: String(employee?.Department || ''),
    type: String(row.Type || ''),
    submittedAt: String(row.DateSubmitted || ''),
    startDate: String(row.DateStart || ''),
    endDate: String(row.DateEnd || ''),
    timeStart: String(row.TimeStart || ''),
    timeEnd: String(row.TimeEnd || ''),
    shift: String(row.ShiftCode || ''),
    shift2: String(row.ShiftCode2 || ''),
    colleagueId: String(row.ColleagueID || ''),
    colleagueName: String(row.ColleagueName || ''),
    hasAttachment: isPresent(row.Attachment),
    reason: String(row.Reason || ''),
    status: String(row.Status || ''),
    approvedBy: String(row.ApprovedBy || ''),
    approvedAt: String(row.ApprovedAt || ''),
  };
}

function parseBusinessDate(value: string): Date | null {
  if (!value) return null;
  const date = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00+08:00`) : new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

export function formatRequestDateRange(start: string, end: string): string {
  const format = (value: string) => {
    const date = parseBusinessDate(value);
    return date ? new Intl.DateTimeFormat('id-ID', {
      day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Makassar',
    }).format(date) : value;
  };
  if (!start) return '—';
  const startLabel = format(start);
  return end && end !== start ? `${startLabel} – ${format(end)}` : startLabel;
}

function formatTime(value: string): string {
  if (!value) return '';
  if (/^\d{1,2}:\d{2}(:\d{2})?$/.test(value)) return value.slice(0, 5);
  const date = new Date(value);
  return Number.isFinite(date.getTime())
    ? new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Makassar' }).format(date)
    : value;
}

export function formatRequestTimeRange(start: string, end: string): string {
  if (!start) return '';
  const startLabel = formatTime(start);
  return end && formatTime(end) !== startLabel ? `${startLabel} – ${formatTime(end)}` : startLabel;
}

export function filterRequests(rows: RequestView[], type: string, query: string): RequestView[] {
  const normalized = query.trim().toLocaleLowerCase('id-ID');
  return rows.filter((row) => {
    if (type && row.type !== type) return false;
    if (!normalized) return true;
    return [row.id, row.employee, row.reason, row.type]
      .some((value) => value.toLocaleLowerCase('id-ID').includes(normalized));
  });
}
