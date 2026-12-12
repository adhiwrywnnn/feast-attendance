import type { PayrollHistoryRecord, PayslipRecord } from '../features/payroll/payrollModel';

export interface PayrollRpcClient {
  call<T>(fn: string, args?: readonly unknown[]): Promise<T>;
}

export function createPayrollReadService(rpc: PayrollRpcClient) {
  return {
    history: () => rpc.call<PayrollHistoryRecord[]>('listPayrollHistory'),
    myPayslips: () => rpc.call<PayslipRecord[]>('myPayslips'),
  };
}
