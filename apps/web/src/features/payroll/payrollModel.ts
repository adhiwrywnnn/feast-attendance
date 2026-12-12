export interface PayrollHistoryRecord {
  PayrollID?: unknown;
  Period?: unknown;
  ImportedBy?: unknown;
  ImportedAt?: unknown;
  EmployeeCount?: unknown;
  TotalAmount?: unknown;
  Status?: unknown;
}

export interface PayslipRecord {
  PayslipID?: unknown;
  Period?: unknown;
  Gross?: unknown;
  Deductions?: unknown;
  Net?: unknown;
  Status?: unknown;
}

export interface PayrollHistoryView {
  id: string;
  period: string;
  importedBy: string;
  importedAt: string;
  employees: number;
  totalAmount: number;
  status: string;
}

export interface PayslipView {
  id: string;
  period: string;
  gross: number;
  deductions: number;
  net: number;
  status: string;
}

function text(value: unknown): string {
  return value === null || value === undefined ? '' : String(value);
}

function number(value: unknown): number {
  const result = Number(value);
  return Number.isFinite(result) ? result : 0;
}

export function toPayrollHistoryView(row: PayrollHistoryRecord): PayrollHistoryView {
  return {
    id: text(row.PayrollID),
    period: text(row.Period),
    importedBy: text(row.ImportedBy),
    importedAt: text(row.ImportedAt),
    employees: Math.max(0, number(row.EmployeeCount)),
    totalAmount: number(row.TotalAmount),
    status: text(row.Status),
  };
}

export function toPayslipView(row: PayslipRecord): PayslipView {
  const status = text(row.Status);
  return {
    id: text(row.PayslipID),
    period: text(row.Period),
    gross: number(row.Gross),
    deductions: number(row.Deductions),
    net: number(row.Net),
    status: status === 'Draft' ? 'Pending' : status,
  };
}

/** Matches the legacy fmtCurrency helper used by the payroll tables. */
export function formatPayrollCurrency(value: unknown): string {
  return `Rp ${number(value).toLocaleString('id-ID')}`;
}
