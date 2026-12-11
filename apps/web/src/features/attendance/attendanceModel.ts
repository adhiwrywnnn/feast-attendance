export interface AttendanceRecord {
  AttendanceID?: string;
  EmployeeID?: string;
  Date?: string | number | Date;
  ShiftCode?: string;
  CheckInTime?: string;
  CheckOutTime?: string;
  CheckInPhoto?: string;
  CheckOutPhoto?: string;
  CheckInGps?: string;
  CheckOutGps?: string;
  Status?: string;
  LateMin?: number | string;
  EarlyMin?: number | string;
}

export interface EmployeeRecord {
  EmployeeID?: string;
  FullName?: string;
  Department?: string;
}

export interface AttendanceView {
  id: string;
  employeeId: string;
  employee: string;
  department: string;
  date: string;
  shift: string;
  checkIn: string;
  checkOut: string;
  checkInPhoto: string;
  checkOutPhoto: string;
  status: string;
  lateMin: number;
  earlyMin: number;
  gps: '' | 'Valid' | 'Rejected';
}

export interface LocationConfig {
  officeLat: number;
  officeLng: number;
  radiusM: number;
}

const EARTH_RADIUS_METERS = 6_371_000;

export function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const values = [lat1, lng1, lat2, lng2].map(Number);
  if (!values.every(Number.isFinite)) return Number.POSITIVE_INFINITY;
  const [aLat, aLng, bLat, bLng] = values;
  if (aLat < -90 || aLat > 90 || bLat < -90 || bLat > 90 || aLng < -180 || aLng > 180 || bLng < -180 || bLng > 180) {
    return Number.POSITIVE_INFINITY;
  }
  const toRadians = (degrees: number) => degrees * Math.PI / 180;
  const deltaLat = toRadians(bLat - aLat);
  const deltaLng = toRadians(bLng - aLng);
  const part = Math.sin(deltaLat / 2) ** 2
    + Math.cos(toRadians(aLat)) * Math.cos(toRadians(bLat)) * Math.sin(deltaLng / 2) ** 2;
  return 2 * EARTH_RADIUS_METERS * Math.atan2(Math.sqrt(part), Math.sqrt(1 - part));
}

export function isInsideAttendanceRadius(lat: number, lng: number, officeLat: number, officeLng: number, radiusM: number): boolean {
  const radius = Number(radiusM);
  return Number.isFinite(radius) && radius >= 0 && haversineMeters(lat, lng, officeLat, officeLng) <= radius;
}

function safeNumber(value: number | string | undefined): number {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function formatTime(value: string | undefined): string {
  if (!value) return '';
  const text = String(value).trim();
  if (/^\d{1,2}:\d{2}(:\d{2})?$/.test(text)) return text.slice(0, 5);
  const date = new Date(text);
  if (!Number.isFinite(date.getTime())) return text;
  return new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Makassar' }).format(date);
}

export function toAttendanceView(row: AttendanceRecord, employees: Record<string, EmployeeRecord>): AttendanceView {
  const employeeId = String(row.EmployeeID || '');
  const employee = employees[employeeId];
  const checkIn = formatTime(row.CheckInTime);
  const checkOut = formatTime(row.CheckOutTime);
  const validGps = row.CheckInGps === 'Valid' && (!checkOut || row.CheckOutGps === 'Valid');
  return {
    id: String(row.AttendanceID || ''),
    employeeId,
    employee: String(employee?.FullName || employeeId || '—'),
    department: String(employee?.Department || ''),
    date: String(row.Date || ''),
    shift: String(row.ShiftCode || ''),
    checkIn,
    checkOut,
    checkInPhoto: String(row.CheckInPhoto || ''),
    checkOutPhoto: String(row.CheckOutPhoto || ''),
    status: String(row.Status || '—'),
    lateMin: safeNumber(row.LateMin),
    earlyMin: safeNumber(row.EarlyMin),
    gps: checkIn ? (validGps ? 'Valid' : 'Rejected') : '',
  };
}

export function attendanceStatusLabel(row: AttendanceView): string {
  if (row.status === 'On Time') return 'On Time';
  if (row.status === 'Late') {
    return `Late · ${row.lateMin}m${row.earlyMin ? ` · Pulang awal ${row.earlyMin}m` : ''}`;
  }
  if (row.status === 'Early Leave') return `Early Leave · ${row.earlyMin}m`;
  return row.status;
}
