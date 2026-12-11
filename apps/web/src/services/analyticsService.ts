export interface WeeklyAnalyticsRow {
  week: number;
  records: number;
  late: number;
  onTime: number;
  incomplete: number;
  hours: number;
}

export interface EmployeeAnalyticsRow {
  employeeId: string;
  employeeName: string;
  department: string;
  records: number;
  onTime: number;
  late: number;
  incomplete: number;
  gpsRejected: number;
  lateMinTotal: number;
  avgCheckIn: string;
  avgDurationHr: number;
  totalHoursHr: number;
  targetHoursHr: number;
}

export interface DepartmentAnalyticsRow {
  department: string;
  employees: number;
  records: number;
  late: number;
  onTime: number;
  incomplete: number;
  gpsRejected: number;
  hours: number;
}

export interface AttendanceAnalyticsResult {
  summary: { employees: number; records: number; late: number; onTime: number; incomplete: number; gpsRejected: number; totalHoursHr: number; lateRate: number };
  byEmployee: EmployeeAnalyticsRow[];
  byDepartment: DepartmentAnalyticsRow[];
  weekly: WeeklyAnalyticsRow[];
}

export interface AnalyticsRpcClient {
  call<T>(fn: string, args?: readonly unknown[]): Promise<T>;
}

export function createAnalyticsService(rpc: AnalyticsRpcClient) {
  return {
    get: (period: string) => rpc.call<AttendanceAnalyticsResult>('attendanceAnalytics', [period]),
  };
}
