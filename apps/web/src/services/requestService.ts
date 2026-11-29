import type { RequestEmployeeRecord, RequestRecord } from '../features/requests/requestModel';
import type { LeaveBalanceRecord } from '../features/requests/leaveBalanceModel';

export interface RequestRpcClient {
  call<T>(fn: string, args?: readonly unknown[]): Promise<T>;
}

export function createRequestHistoryService(rpc: RequestRpcClient) {
  return {
    list: () => rpc.call<RequestRecord[]>('listRequests'),
    pendingApprovals: () => rpc.call<RequestRecord[]>('pendingApprovals'),
    balances: () => rpc.call<LeaveBalanceRecord[]>('getLeaveBalances'),
    employees: () => rpc.call<RequestEmployeeRecord[]>('listEmployees'),
  };
}
