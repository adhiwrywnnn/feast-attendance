export interface EmployeeRecord {
  EmployeeID?: unknown;
  EmployeeNumber?: unknown;
  FullName?: unknown;
  Nickname?: unknown;
  Department?: unknown;
  Position?: unknown;
  HireDate?: unknown;
  Phone?: unknown;
  Email?: unknown;
  Active?: unknown;
}

export interface EmployeeView {
  id: string;
  employeeNumber: string;
  fullName: string;
  nickname: string;
  department: string;
  position: string;
  hireDate: string;
  phone: string;
  email: string;
  active: boolean;
}

export function toEmployeeView(row: EmployeeRecord): EmployeeView {
  const active = row.Active === true || row.Active === 1 || String(row.Active || '').toLowerCase() === 'true';
  return {
    id: String(row.EmployeeID || ''),
    employeeNumber: String(row.EmployeeNumber || ''),
    fullName: String(row.FullName || ''),
    nickname: String(row.Nickname || ''),
    department: String(row.Department || ''),
    position: String(row.Position || ''),
    hireDate: String(row.HireDate || ''),
    phone: String(row.Phone || ''),
    email: String(row.Email || ''),
    active,
  };
}

const OFF_SHIFT_CODES = new Set(['OFF', 'EXOFF', 'DC', 'AL', 'UPL', 'PH']);

export function employeeTodayLabel(active: boolean, shiftCode: unknown): string {
  if (!active) return '—';
  const code = String(shiftCode || '').trim();
  if (!code) return 'Tidak Terjadwal';
  if (OFF_SHIFT_CODES.has(code.toUpperCase())) return 'Libur';
  return `Kerja · ${code}`;
}

export function filterEmployees(rows: EmployeeView[], query: string, department: string): EmployeeView[] {
  const normalizedQuery = query.trim().toLocaleLowerCase('id-ID');
  return rows.filter((row) => {
    if (department && row.department !== department) return false;
    if (!normalizedQuery) return true;
    return [row.fullName, row.employeeNumber, row.department, row.position]
      .some((value) => value.toLocaleLowerCase('id-ID').includes(normalizedQuery));
  });
}
