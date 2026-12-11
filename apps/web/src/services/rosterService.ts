import type { LegacyRosterResponse } from '../features/roster/rosterModel';

export interface LegacyShiftRecord {
  Code?: unknown;
  Name?: unknown;
  StartTime?: unknown;
  EndTime?: unknown;
  Active?: unknown;
}

export interface RosterRpcClient {
  call<T>(fn: string, args?: readonly unknown[]): Promise<T>;
}

export function createRosterService(rpc: RosterRpcClient) {
  return {
    get: (monthIndex: number, year: number) =>
      rpc.call<LegacyRosterResponse>('getRoster', [monthIndex, year]),
    shifts: () => rpc.call<LegacyShiftRecord[]>('listShifts'),
    setShift: (employeeId: string, date: string, code: string) =>
      rpc.call<{ ok?: boolean }>('setShift', [employeeId, date, code]),
  };
}
