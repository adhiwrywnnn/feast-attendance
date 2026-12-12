export type ReportKey = 'attendance' | 'leave' | 'overtime' | 'payroll' | 'employee-summary' | 'late-report';

export interface ReportAttendanceRow {
  employeeId: string;
  employeeName: string;
  department: string;
  date: string;
  shift: string;
  checkIn: string;
  checkOut: string;
  status: string;
  gps: '' | 'Valid' | 'Rejected';
  lateMin: number;
  earlyMin: number;
}

export interface LateReportRow {
  employeeId: string;
  employeeName: string;
  department: string;
  date: string;
  shift: string;
  checkIn: string;
  lateMin: number;
}

export interface AttendanceReportResult {
  summary: { total: number; present: number; late: number; early: number; incomplete: number; gpsRejected: number };
  rows: ReportAttendanceRow[];
}

export interface LateReportResult {
  summary: { total: number; totalMin: number; avgMin: number };
  rows: LateReportRow[];
}

export interface RequestReportRow {
  employeeId: string;
  employeeName: string;
  department: string;
  dateStart: string;
  dateEnd: string;
  days: number;
  reason: string;
  status: string;
  timeStart: string;
  timeEnd: string;
  durationMin: number | null;
}

export interface RequestReportResult {
  summary: { total: number; approved: number; pending: number; rejected: number; totalMin: number; approvedMin: number };
  rows: RequestReportRow[];
  perEmployee: Array<{ employeeId: string; employeeName: string; department: string; requests: number; durationMin: number }>;
}

export interface PayrollReportResult {
  summary: { count: number; totalAmount: number; employeeCount: number };
  rows: Array<{ period: string; importedBy: string; importedAt: string; employeeCount: number; totalAmount: number | null; status: string }>;
}

export interface EmployeeSummaryResult {
  summary: { totalEmployees: number; totalDepartments: number; active: number; resigned: number };
  rows: Array<{ department: string; total: number; active: number; resigned: number }>;
}

export interface ReportsRpcClient {
  call<T>(fn: string, args?: readonly unknown[]): Promise<T>;
}

export function createReportsService(rpc: ReportsRpcClient) {
  return {
    attendance: (period: string) =>
      rpc.call<AttendanceReportResult>('reportData', ['attendance', period]),
    leave: (period: string) =>
      rpc.call<RequestReportResult>('reportData', ['leave', period]),
    overtime: (period: string) =>
      rpc.call<RequestReportResult>('reportData', ['overtime', period]),
    payroll: (period: string) =>
      rpc.call<PayrollReportResult>('reportData', ['payroll', period]),
    employeeSummary: (period: string) =>
      rpc.call<EmployeeSummaryResult>('reportData', ['employee-summary', period]),
    late: (period: string) =>
      rpc.call<LateReportResult>('reportData', ['late-report', period]),
  };
}
