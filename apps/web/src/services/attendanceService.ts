import type { AttendanceRecord, EmployeeRecord, LocationConfig } from '../features/attendance/attendanceModel';

export interface AttendanceRpcClient {
  call<T>(fn: string, args?: readonly unknown[]): Promise<T>;
}

export interface AttendanceMutationResponse {
  ok: boolean;
  time: string;
  lateMin?: number;
  earlyMin?: number;
  attendanceId?: string;
  photoQueued?: boolean;
  photoId?: string;
  photoSkipped?: boolean;
  photoError?: string;
}

export function createAttendanceService(rpc: AttendanceRpcClient) {
  return {
    locationConfig: () => rpc.call<LocationConfig>('getLocationConfig'),
    reverseGeocode: (latitude: number, longitude: number) => rpc.call<{ label: string; available: boolean }>('reverseGeocode', [latitude, longitude]),
    myHistory: () => rpc.call<AttendanceRecord[]>('myAttendanceHistory'),
    teamHistory: () => rpc.call<AttendanceRecord[]>('teamAttendanceHistory'),
    employees: () => rpc.call<EmployeeRecord[]>('listEmployees'),
    checkIn: (latitude: number, longitude: number, note: string) =>
      rpc.call<AttendanceMutationResponse>(
        'checkIn', [latitude, longitude, '', note],
      ),
    checkOut: (latitude: number, longitude: number, photoDataUri: string, note: string) =>
      rpc.call<AttendanceMutationResponse>(
        'checkOut', [latitude, longitude, photoDataUri, note],
      ),
    uploadCheckInSelfie: (attendanceId: string, photoDataUri: string) =>
      rpc.call('uploadCheckInSelfie', [attendanceId, photoDataUri]),
    updatePhoto: (attendanceId: string, photoDataUri: string, kind: 'in' | 'out') =>
      rpc.call('updateAttendancePhoto', [attendanceId, photoDataUri, kind]),
    getPhoto: (attendanceId: string) => rpc.call<{
      checkIn?: string;
      checkOut?: string;
      checkInNote?: string;
      checkOutNote?: string;
    }>('getAttendancePhoto', [attendanceId]),
  };
}
