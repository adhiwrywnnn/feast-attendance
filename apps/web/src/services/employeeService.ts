import type { EmployeeRecord } from '../features/employees/employeeModel';

export interface EmployeeDirectoryRpcClient {
  call<T>(fn: string, args?: readonly unknown[]): Promise<T>;
}

export function createEmployeeDirectoryService(rpc: EmployeeDirectoryRpcClient) {
  return {
    list: () => rpc.call<EmployeeRecord[]>('listEmployees'),
    todayMap: () => rpc.call<Record<string, string>>('getTodayRosterMap'),
  };
}
