#!/usr/bin/env node
/**
 * Generates the sanitized test fixtures under packages/test-fixtures/.
 *
 * Everything here is synthetic:
 *   - names are "Karyawan Satu/Dua/Tiga", never a real person
 *   - phone numbers use the reserved +6200000000xx range
 *   - e-mail domains use the reserved .invalid TLD
 *   - GPS coordinates are deliberately offset to 2 decimals, far coarser
 *     than the real system's 7-decimal values, and they are not a real venue
 *   - bank values use the reserved test BIN 000000 and a sequential account
 *   - password hashes and VAPID-shaped secrets are fabricated
 *   - Drive ids are fabricated and checksummed with obviously fake digests
 *
 * Run: node packages/test-fixtures/generate.mjs
 *
 * The generated files are committed so tests run against a fixed, reviewable
 * snapshot rather than against whatever the generator produces today.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

const EMPLOYEES = [
  { id: 'EMP-A1B2C3D4', number: 'FU-1001', name: 'Karyawan Satu', nickname: 'Satu', dept: 'Dapur', pos: 'Chef', hire: '2024-03-01' },
  { id: 'EMP-B2C3D4E5', number: 'FU-1002', name: 'Karyawan Dua', nickname: 'Dua', dept: 'Layanan', pos: 'Kasir', hire: '2024-07-15' },
  { id: 'EMP-C3D4E5F6', number: 'FU-1003', name: 'Karyawan Tiga', nickname: 'Tiga', dept: 'Layanan', pos: 'Kasir', hire: '2025-01-20' },
];

const USERS = [
  { username: 'admin', fullName: 'Administrator Synthetic', role: 'Administrator', dept: '', employeeId: '', hash: 'sha256i$1000$'.concat('a'.repeat(64)), salt: 'salt-admin-synthetic-0001', photo: 'DRIVE-SYNTHETIC-PROFILE-0001' },
  { username: 'manager', fullName: 'Manager Synthetic', role: 'Manager', dept: 'Layanan', employeeId: 'EMP-B2C3D4E5', hash: 'sha256i$1000$'.concat('b'.repeat(64)), salt: 'salt-manager-synthetic-0001', photo: '' },
  { username: 'payroll', fullName: 'Payroll Synthetic', role: 'Payroll', dept: '', employeeId: '', hash: 'b'.repeat(64), salt: 'salt-payroll-synthetic-0001', photo: '' },
  { username: 'satu', fullName: 'Karyawan Satu', role: 'Employee', dept: 'Dapur', employeeId: 'EMP-A1B2C3D4', hash: 'sha256i$1000$'.concat('c'.repeat(64)), salt: 'salt-satu-synthetic-0001', photo: '' },
  { username: 'dua', fullName: 'Karyawan Dua', role: 'Employee', dept: 'Layanan', employeeId: 'EMP-B2C3D4E5', hash: 'c'.repeat(64), salt: 'salt-dua-synthetic-0001', photo: '' },
  { username: 'tiga', fullName: 'Karyawan Tiga', role: 'Employee', dept: 'Layanan', employeeId: 'EMP-C3D4E5F6', hash: 'd'.repeat(64), salt: 'salt-tiga-synthetic-0001', photo: '' },
];

const DEPARTMENTS = [
  { DepartmentID: 'DEP0', Name: 'Dapur', Active: true },
  { DepartmentID: 'DEP1', Name: 'Layanan', Active: true },
  { DepartmentID: 'DEP2', Name: 'Administrasi', Active: false },
];

const POSITIONS = [
  { PositionID: 'POSDapur0', Name: 'Chef', Department: 'Dapur', Active: true },
  { PositionID: 'POSLayanan0', Name: 'Kasir', Department: 'Layanan', Active: true },
  { PositionID: 'POSAdministrasi0', Name: 'Staf Administrasi', Department: 'Administrasi', Active: true },
];

// AL/DC/EXOFF exist with empty times in the real ShiftMaster, and OFF/PH/
// UPL exist only in the off-code list. Both facts are reproduced here.
const SHIFTS = [
  { Code: 'M1', Name: 'Shift Pagi', StartTime: '08:00', EndTime: '16:00', Active: true },
  { Code: 'M2', Name: 'Shift Siang', StartTime: '14:00', EndTime: '22:00', Active: true },
  { Code: 'E', Name: 'Shift Malam', StartTime: '21:00', EndTime: '05:00', Active: true },
  { Code: 'DC', Name: 'Libur', StartTime: '', EndTime: '', Active: true },
  { Code: 'AL', Name: 'Cuti Tahunan', StartTime: '', EndTime: '', Active: true },
];

const SETTINGS = [
  { Key: 'restaurant_lat', Value: -8.81 },
  { Key: 'restaurant_lng', Value: 115.12 },
  { Key: 'gps_radius_m', Value: '100' },
  { Key: 'late_tolerance_min', Value: '5' },
  { Key: 'leave_default_quota', Value: '12' },
  { Key: 'auto_fill_enabled', Value: true },
  { Key: 'auto_fill_codes', Value: 'OFF,EXOFF,DC,PH,AL,UPL,ON' },
  { Key: 'perf_trace', Value: 'false' },
  // The real getSettings returns these in cleartext, so a real export
  // contains them. The importer must refuse them.
  { Key: 'push_shared_secret', Value: 'synthetic-push-secret-not-real-0001' },
  { Key: 'edge_auth_secret', Value: 'synthetic-edge-secret-not-real-0001' },
  { Key: 'push_vapid_public_key', Value: 'SYNTHETICVAPIDPUBLICKEY0000000000000000000000000000000000' },
  { Key: 'push_enabled', Value: 'true' },
  { Key: 'payslip_perusahaan', Value: 'Perusahaan Synthetic' },
  { Key: 'payslip_lokasi', Value: 'Lokasi Synthetic' },
  { Key: 'attendance_selfie_folder_id', Value: 'DRIVE-SYNTHETIC-FOLDER-SELFIE' },
  { Key: 'drive_profile_folder_id', Value: 'DRIVE-SYNTHETIC-FOLDER-PROFILE' },
  { Key: 'payslip_logo_file_id', Value: 'DRIVE-SYNTHETIC-LOGO-0001' },
  { Key: 'payslip_signature_file_id', Value: 'DRIVE-SYNTHETIC-SIGNATURE-0001' },
];

/** Grid: row 1 = dates, row 2 = weekday, row 3+ = one row per employee. */
const ROSTER_DATES = ['2026-09-28', '2026-09-29', '2026-09-30', '2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04'];
const ROSTER_GRID = {
  format: 'feast-roster-grid/v1',
  date_row: 1,
  weekday_row: 2,
  fixed_columns: ['NAME', 'EMP ID'],
  rows: [
    { row: 3, name: 'Karyawan Satu', employee_id: 'EMP-A1B2C3D4', cells: { '2026-09-28': 'M1', '2026-09-29': 'M1', '2026-09-30': 'AL', '2026-10-01': 'M1', '2026-10-02': 'M2', '2026-10-03': 'E', '2026-10-04': 'OFF' } },
    { row: 4, name: 'Karyawan Dua', employee_id: 'EMP-B2C3D4E5', cells: { '2026-09-28': 'M2', '2026-09-29': 'M2', '2026-09-30': 'DC', '2026-10-01': 'M2', '2026-10-02': 'M2', '2026-10-03': 'AL', '2026-10-04': 'OFF' } },
    { row: 5, name: 'Karyawan Tiga', employee_id: 'EMP-C3D4E5F6', cells: { '2026-09-28': 'OFF', '2026-09-29': 'M1', '2026-09-30': 'M1', '2026-10-01': 'E', '2026-10-02': 'E', '2026-10-03': 'M2', '2026-10-04': 'OFF' } },
  ],
};

const ROSTER_ARCHIVE = [
  { Date: '2026-09-01', EmployeeID: 'EMP-A1B2C3D4', ShiftCode: 'M1' },
  { Date: '2026-09-02', EmployeeID: 'EMP-A1B2C3D4', ShiftCode: 'M1' },
  { Date: '2026-09-01', EmployeeID: 'EMP-B2C3D4E5', ShiftCode: 'M2' },
  { Date: '2026-09-02', EmployeeID: 'EMP-C3D4E5F6', ShiftCode: 'M1' },
];

const ROSTER_META = [
  { Period: '2026-09', PublishedBy: 'Manager Synthetic', PublishedAt: '2026-09-25T09:00:00.000Z', Status: 'Published' },
  { Period: '2026-10', PublishedBy: 'Manager Synthetic', PublishedAt: '2026-09-25T09:05:00.000Z', Status: 'Published' },
];

const ATTENDANCE = [
  // Normal day, on time.
  { AttendanceID: 'ATT-00000001', EmployeeID: 'EMP-A1B2C3D4', Date: '2026-09-28', ShiftCode: 'M1', CheckInTime: '08:04', CheckInLat: -8.81, CheckInLng: 115.12, CheckInGps: 'di dalam radius', CheckInPhoto: 'DRIVE-SYNTHETIC-SELFIE-0001', CheckInNote: '', CheckOutTime: '16:02', CheckOutLat: -8.81, CheckOutLng: 115.12, CheckOutGps: 'di dalam radius', CheckOutPhoto: 'DRIVE-SYNTHETIC-SELFIE-0002', CheckOutNote: '', Status: 'On Time', LateMin: 0, EarlyMin: 0 },
  // Late by 12 minutes.
  { AttendanceID: 'ATT-00000002', EmployeeID: 'EMP-A1B2C3D4', Date: '2026-09-29', ShiftCode: 'M1', CheckInTime: '08:17', CheckInLat: -8.81, CheckInLng: 115.12, CheckInGps: 'di dalam radius', CheckInPhoto: '', CheckInNote: '', CheckOutTime: '16:10', CheckOutLat: -8.81, CheckOutLng: 115.12, CheckOutGps: 'di dalam radius', CheckOutPhoto: '', CheckOutNote: '', Status: 'Late', LateMin: 12, EarlyMin: 0 },
  // Auto-filled placeholder: no check-in at all.
  { AttendanceID: 'ATT-00000003', EmployeeID: 'EMP-A1B2C3D4', Date: '2026-09-30', ShiftCode: 'AL', CheckInTime: '', CheckInLat: '', CheckInLng: '', CheckInGps: '', CheckInPhoto: '', CheckInNote: '', CheckOutTime: '', CheckOutLat: '', CheckOutLng: '', CheckOutGps: '', CheckOutPhoto: '', CheckOutNote: '', Status: 'Libur', LateMin: 0, EarlyMin: 0 },
  // Overnight shift: check-out clock time is EARLIER than check-in.
  { AttendanceID: 'ATT-00000004', EmployeeID: 'EMP-A1B2C3D4', Date: '2026-10-03', ShiftCode: 'E', CheckInTime: '20:58', CheckInLat: -8.81, CheckInLng: 115.12, CheckInGps: 'di dalam radius', CheckInPhoto: 'DRIVE-SYNTHETIC-SELFIE-0003', CheckInNote: '', CheckOutTime: '05:06', CheckOutLat: -8.81, CheckOutLng: 115.12, CheckOutGps: 'di dalam radius', CheckOutPhoto: 'DRIVE-SYNTHETIC-SELFIE-0004', CheckOutNote: 'lemparan shift malam', Status: 'Early Leave', LateMin: 0, EarlyMin: 6 },
  // Early leave.
  { AttendanceID: 'ATT-00000005', EmployeeID: 'EMP-B2C3D4E5', Date: '2026-09-28', ShiftCode: 'M2', CheckInTime: '13:58', CheckInLat: -8.81, CheckInLng: 115.12, CheckInGps: 'di dalam radius', CheckInPhoto: '', CheckInNote: '', CheckOutTime: '19:30', CheckOutLat: -8.81, CheckOutLng: 115.12, CheckOutGps: 'di dalam radius', CheckOutPhoto: '', CheckOutNote: 'izin pulang', Status: 'Early Leave', LateMin: 0, EarlyMin: 150 },
  // Incomplete: shift scheduled, never checked in.
  { AttendanceID: 'ATT-00000006', EmployeeID: 'EMP-B2C3D4E5', Date: '2026-09-29', ShiftCode: 'M2', CheckInTime: '', CheckInLat: '', CheckInLng: '', CheckInGps: '', CheckInPhoto: '', CheckInNote: '', CheckOutTime: '', CheckOutLat: '', CheckOutLng: '', CheckOutGps: '', CheckOutPhoto: '', CheckOutNote: '', Status: 'Incomplete', LateMin: 0, EarlyMin: 0 },
  // Off day placeholder.
  { AttendanceID: 'ATT-00000007', EmployeeID: 'EMP-B2C3D4E5', Date: '2026-09-30', ShiftCode: 'DC', CheckInTime: '', CheckInLat: '', CheckInLng: '', CheckInGps: '', CheckInPhoto: '', CheckInNote: '', CheckOutTime: '', CheckOutLat: '', CheckOutLng: '', CheckOutGps: '', CheckOutPhoto: '', CheckOutNote: '', Status: 'Libur', LateMin: 0, EarlyMin: 0 },
  { AttendanceID: 'ATT-00000008', EmployeeID: 'EMP-C3D4E5F6', Date: '2026-09-29', ShiftCode: 'M1', CheckInTime: '07:55', CheckInLat: -8.81, CheckInLng: 115.12, CheckInGps: 'di dalam radius', CheckInPhoto: '', CheckInNote: '', CheckOutTime: '16:00', CheckOutLat: -8.81, CheckOutLng: 115.12, CheckOutGps: 'di dalam radius', CheckOutPhoto: '', CheckOutNote: '', Status: 'On Time', LateMin: 0, EarlyMin: 0 },
];

const REQUESTS = [
  { RequestID: 'REQ-00000001', EmployeeID: 'EMP-A1B2C3D4', Type: 'Leave', DateSubmitted: '2026-09-20T02:00:00.000Z', DateStart: '2026-09-30', DateEnd: '2026-10-01', TimeStart: '', TimeEnd: '', ShiftCode: '', ShiftCode2: '', ColleagueID: '', ColleagueName: '', Attachment: '', Reason: 'Synthetic annual leave', Status: 'Approved', ApprovedBy: 'Manager Synthetic', ApprovedAt: '2026-09-21T03:00:00.000Z', Notes: '', EffectStatus: 'Applied', EffectAppliedAt: '2026-09-21T03:00:05.000Z' },
  { RequestID: 'REQ-00000002', EmployeeID: 'EMP-B2C3D4E5', Type: 'SickLeave', DateSubmitted: '2026-09-29T01:30:00.000Z', DateStart: '2026-09-30', DateEnd: '2026-09-30', TimeStart: '', TimeEnd: '', ShiftCode: '', ShiftCode2: '', ColleagueID: '', ColleagueName: '', Attachment: 'DRIVE-SYNTHETIC-MEDICAL-0001', Reason: 'Synthetic sick note', Status: 'Approved', ApprovedBy: 'Manager Synthetic', ApprovedAt: '2026-09-29T02:00:00.000Z', Notes: '', EffectStatus: 'Applied', EffectAppliedAt: '2026-09-29T02:00:04.000Z' },
  { RequestID: 'REQ-00000003', EmployeeID: 'EMP-C3D4E5F6', Type: 'ChangeShift', DateSubmitted: '2026-09-30T08:00:00.000Z', DateStart: '2026-10-02', DateEnd: '2026-10-02', TimeStart: '', TimeEnd: '', ShiftCode: 'M1', ShiftCode2: 'M2', ColleagueID: '', ColleagueName: '', Attachment: '', Reason: 'Synthetic shift change', Status: 'Pending', ApprovedBy: '', ApprovedAt: '', Notes: '', EffectStatus: '', EffectAppliedAt: '' },
  { RequestID: 'REQ-00000004', EmployeeID: 'EMP-A1B2C3D4', Type: 'Overtime', DateSubmitted: '2026-09-28T10:00:00.000Z', DateStart: '2026-09-28', DateEnd: '2026-09-28', TimeStart: '16:00', TimeEnd: '19:00', ShiftCode: '', ShiftCode2: '', ColleagueID: '', ColleagueName: '', Attachment: '', Reason: 'Synthetic overtime', Status: 'Rejected', ApprovedBy: 'Manager Synthetic', ApprovedAt: '2026-09-28T11:00:00.000Z', Notes: 'ditolak', EffectStatus: '', EffectAppliedAt: '' },
];

const LEAVE_BALANCE = [
  { EmployeeID: 'EMP-A1B2C3D4', Year: 2026, Quota: 12, Used: 2, Adjusted: 0 },
  { EmployeeID: 'EMP-B2C3D4E5', Year: 2026, Quota: 12, Used: 0, Adjusted: 1 },
  { EmployeeID: 'EMP-C3D4E5F6', Year: 2026, Quota: 12, Used: 0, Adjusted: 0 },
];

/**
 * A payslip whose Gross/Deductions are DERIVED from its components, so the
 * component-derived take home equals the stored Net. Real imports do not
 * always satisfy this, which is why reconciliation reports
 * payslip_component_sum_differs_from_net; the clean fixture must satisfy it
 * in order to be a genuine PASS case.
 */
function payslip(id, payrollId, employeeId, period, components, workDays = 22) {
  const incomeKeys = ['Gaji', 'UangMakan', 'ServiceCharge', 'Overtime',
    'TunjanganJKN', 'TunjanganJKK', 'TunjanganJKM', 'TunjanganJHT', 'TunjanganJKP'];
  const deductionKeys = ['PremiJKN', 'PremiJKK', 'PremiJKM', 'PremiJHT', 'PremiJKP',
    'PremiJKNKaryawan', 'PremiJHTKaryawan', 'PPH21', 'Kasbon', 'Terlambat', 'OverPaymentSC'];

  const gross = incomeKeys.reduce((sum, k) => sum + (components[k] || 0), 0);
  const deductions = deductionKeys.reduce((sum, k) => sum + (components[k] || 0), 0);

  return {
    PayslipID: id,
    PayrollID: payrollId,
    EmployeeID: employeeId,
    Period: period,
    Gross: gross,
    Deductions: deductions,
    Net: gross - deductions,
    Status: 'Published',
    JmlHariKerja: workDays,
    // Reserved test BIN 000000 with a sequential account number.
    BankTransfer: 'Bank Synthetic - 0000000000001',
    Gaji: components.Gaji,
    UangMakan: components.UangMakan,
    ServiceCharge: components.ServiceCharge ?? 0,
    Overtime: components.Overtime ?? 0,
    TunjanganJKN: components.TunjanganJKN ?? 0,
    TunjanganJKK: components.TunjanganJKK ?? 0,
    TunjanganJKM: components.TunjanganJKM ?? 0,
    TunjanganJHT: components.TunjanganJHT ?? 0,
    TunjanganJKP: components.TunjanganJKP ?? 0,
    PremiJKN: components.PremiJKN ?? 0,
    PremiJKK: components.PremiJKK ?? 0,
    PremiJKM: components.PremiJKM ?? 0,
    PremiJHT: components.PremiJHT ?? 0,
    PremiJKP: components.PremiJKP ?? 0,
    PPH21: components.PPH21 ?? 0,
    Kasbon: components.Kasbon ?? 0,
    Terlambat: components.Terlambat ?? 0,
    PremiJKNKaryawan: components.PremiJKNKaryawan ?? 0,
    PremiJHTKaryawan: components.PremiJHTKaryawan ?? 0,
    OverPaymentSC: components.OverPaymentSC ?? 0,
  };
}

const AUG_COMPONENTS = [
  { Gaji: 3200000, UangMakan: 660000, PremiJKNKaryawan: 32000, PremiJHTKaryawan: 64000, PPH21: 122000 },
  { Gaji: 3000000, UangMakan: 660000, PremiJKNKaryawan: 30000, PremiJHTKaryawan: 60000, PPH21: 110000 },
  { Gaji: 2800000, UangMakan: 660000, PremiJKNKaryawan: 28000, PremiJHTKaryawan: 56000, PPH21: 98000 },
];

const SEP_COMPONENTS = [
  { Gaji: 3300000, UangMakan: 660000, Overtime: 175000, PremiJKNKaryawan: 34750, PremiJHTKaryawan: 69500, PPH21: 138250.25 },
  { Gaji: 3100000, UangMakan: 660000, Overtime: 120000, PremiJKNKaryawan: 32200, PremiJHTKaryawan: 64400, PPH21: 126400 },
  { Gaji: 2900000, UangMakan: 660000, PremiJKNKaryawan: 29000, PremiJHTKaryawan: 58000, PPH21: 101000.25 },
];

const PAYSLIPS = [
  payslip('PS-00000001', 'PR-00000001', 'EMP-A1B2C3D4', '2026-08', AUG_COMPONENTS[0]),
  payslip('PS-00000002', 'PR-00000001', 'EMP-B2C3D4E5', '2026-08', AUG_COMPONENTS[1]),
  payslip('PS-00000003', 'PR-00000001', 'EMP-C3D4E5F6', '2026-08', AUG_COMPONENTS[2]),
  payslip('PS-00000004', 'PR-00000002', 'EMP-A1B2C3D4', '2026-09', SEP_COMPONENTS[0]),
  payslip('PS-00000005', 'PR-00000002', 'EMP-B2C3D4E5', '2026-09', SEP_COMPONENTS[1]),
  payslip('PS-00000006', 'PR-00000002', 'EMP-C3D4E5F6', '2026-09', SEP_COMPONENTS[2]),
];

/** PayrollHistory totals must equal the sum of their payslips. */
function runTotal(payrollId) {
  return PAYSLIPS.filter((p) => p.PayrollID === payrollId).reduce((sum, p) => sum + p.Net, 0);
}

const PAYROLL_HISTORY = [
  { PayrollID: 'PR-00000001', Period: '2026-08', ImportedBy: 'Payroll Synthetic', ImportedAt: '2026-08-31T02:00:00.000Z', EmployeeCount: 3, TotalAmount: runTotal('PR-00000001'), Status: 'Published' },
  { PayrollID: 'PR-00000002', Period: '2026-09', ImportedBy: 'Payroll Synthetic', ImportedAt: '2026-09-30T02:00:00.000Z', EmployeeCount: 3, TotalAmount: runTotal('PR-00000002'), Status: 'Published' },
];

const AUDIT_LOG = [
  { LogID: 'LOG-00000001', Timestamp: '2026-09-21T03:00:00.000Z', Actor: 'Manager Synthetic', Role: 'Manager', Action: 'APPROVE_REQUEST', Target: 'REQ-00000001' },
  { LogID: 'LOG-00000002', Timestamp: '2026-09-29T02:00:00.000Z', Actor: 'Manager Synthetic', Role: 'Manager', Action: 'APPLY_SICK_LEAVE', Target: 'REQ-00000002 @ 2026-09-30' },
  { LogID: 'LOG-00000003', Timestamp: '2026-09-30T02:00:00.000Z', Actor: 'Payroll Synthetic', Role: 'Payroll', Action: 'IMPORT_PAYROLL', Target: 'PR-00000002' },
  { LogID: 'LOG-00000004', Timestamp: '2026-10-01T09:30:00.000Z', Actor: 'Manager Synthetic', Role: 'Manager', Action: 'UPDATE_ROSTER_CELL', Target: 'EMP-A1B2C3D4@2026-10-02' },
];

const PUSH_SUBSCRIPTIONS = [
  { EmployeeID: 'EMP-A1B2C3D4', Username: 'satu', Endpoint: 'https://fcm.googleapis.com/fcm/send/SYNTHETIC0000000001', KeysP256dh: 'synthetic-p256dh-key-0001', KeysAuth: 'synthetic-auth-key-0001', CreatedAt: '2026-03-01T04:00:00.000Z', LastUsedAt: '2026-09-30T02:00:00.000Z' },
  { EmployeeID: 'EMP-B2C3D4E5', Username: 'dua', Endpoint: 'https://fcm.googleapis.com/fcm/send/SYNTHETIC0000000002', KeysP256dh: 'synthetic-p256dh-key-0002', KeysAuth: 'synthetic-auth-key-0002', CreatedAt: '2026-04-11T04:00:00.000Z', LastUsedAt: '2026-09-29T02:00:00.000Z' },
];

const ANNOUNCEMENTS = [
  { AnnouncementID: 'ANN-00000001', Title: 'Synthetic announcement', BodyHtml: '<p>Fixture body</p>', Author: 'admin', AuthorName: 'Administrator Synthetic', Audience: 'ALL', ExpiresAt: '', Status: 'Published', CreatedAt: '2026-09-01T00:00:00.000Z', PublishedAt: '2026-09-01T00:05:00.000Z' },
  { AnnouncementID: 'ANN-00000002', Title: 'Synthetic department announcement', BodyHtml: '<p>Dapur only</p>', Author: 'admin', AuthorName: 'Administrator Synthetic', Audience: '["Dapur"]', ExpiresAt: '2026-12-31', Status: 'Published', CreatedAt: '2026-09-15T00:00:00.000Z', PublishedAt: '2026-09-15T00:05:00.000Z' },
];

const ANNOUNCEMENT_READS = [
  { ReadID: 'RD-00000001', AnnouncementID: 'ANN-00000001', EmployeeID: 'EMP-A1B2C3D4', ReadAt: '2026-09-01T01:00:00.000Z' },
  { ReadID: 'RD-00000002', AnnouncementID: 'ANN-00000001', EmployeeID: 'EMP-B2C3D4E5', ReadAt: '2026-09-01T02:00:00.000Z' },
];

/** Drive inventory: sizes, checksums and content types. */
const DRIVE_INVENTORY = [
  { legacy_drive_id: 'DRIVE-SYNTHETIC-PROFILE-0001', purpose: 'profile', content_type: 'image/png', byte_size: 45_120, checksum_sha256: 'f'.repeat(64), original_name: 'profile_satu.png' },
  { legacy_drive_id: 'DRIVE-SYNTHETIC-SELFIE-0001', purpose: 'attendance_checkin', content_type: 'image/jpeg', byte_size: 214_118, checksum_sha256: '1'.repeat(64), original_name: 'checkin_emp-a1b2c3d4_2026-09-28.jpeg' },
  { legacy_drive_id: 'DRIVE-SYNTHETIC-SELFIE-0002', purpose: 'attendance_checkout', content_type: 'image/jpeg', byte_size: 198_004, checksum_sha256: '2'.repeat(64), original_name: 'checkout_emp-a1b2c3d4_2026-09-28.jpeg' },
  { legacy_drive_id: 'DRIVE-SYNTHETIC-SELFIE-0003', purpose: 'attendance_checkin', content_type: 'image/jpeg', byte_size: 221_774, checksum_sha256: '3'.repeat(64), original_name: 'checkin_emp-a1b2c3d4_2026-10-03.jpeg' },
  { legacy_drive_id: 'DRIVE-SYNTHETIC-SELFIE-0004', purpose: 'attendance_checkout', content_type: 'image/jpeg', byte_size: 205_661, checksum_sha256: '4'.repeat(64), original_name: 'checkout_emp-a1b2c3d4_2026-10-03.jpeg' },
  { legacy_drive_id: 'DRIVE-SYNTHETIC-MEDICAL-0001', purpose: 'medical', content_type: 'application/pdf', byte_size: 88_400, checksum_sha256: '5'.repeat(64), original_name: 'sickleave-F-0000AAAA.pdf' },
  { legacy_drive_id: 'DRIVE-SYNTHETIC-LOGO-0001', purpose: 'payroll_asset', content_type: 'image/png', byte_size: 12_004, checksum_sha256: '6'.repeat(64), original_name: 'logo.png' },
  { legacy_drive_id: 'DRIVE-SYNTHETIC-SIGNATURE-0001', purpose: 'payroll_asset', content_type: 'image/png', byte_size: 8_112, checksum_sha256: '7'.repeat(64), original_name: 'signature.png' },
];

const EMPLOYEE_ROWS = EMPLOYEES.map((e, index) => ({
  EmployeeID: e.id,
  EmployeeNumber: e.number,
  FullName: e.name,
  Nickname: e.nickname,
  Department: e.dept,
  Position: e.pos,
  HireDate: e.hire,
  // Reserved test range; not a real number.
  Phone: `+62000000000${index + 1}`,
  // .invalid is a reserved TLD that cannot resolve.
  Email: `employee${index + 1}@fixture.invalid`,
  Active: true,
}));

const USER_ROWS = USERS.map((u) => ({
  Username: u.username,
  FullName: u.fullName,
  PasswordHash: u.hash,
  Salt: u.salt,
  Role: u.role,
  Department: u.dept,
  EmployeeID: u.employeeId,
  ProfilePhoto: u.photo,
  Active: true,
}));

function writeJson(dir, name, value) {
  writeFileSync(join(dir, `${name}.json`), `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function buildClean(dir) {
  mkdirSync(dir, { recursive: true });
  writeJson(dir, 'Departments', DEPARTMENTS);
  writeJson(dir, 'Positions', POSITIONS);
  writeJson(dir, 'ShiftMaster', SHIFTS);
  writeJson(dir, 'Employees', EMPLOYEE_ROWS);
  writeJson(dir, 'Users', USER_ROWS);
  writeJson(dir, 'Settings', SETTINGS);
  writeJson(dir, 'Roster', ROSTER_GRID);
  writeJson(dir, 'RosterArchive', ROSTER_ARCHIVE);
  writeJson(dir, 'RosterMeta', ROSTER_META);
  writeJson(dir, 'Attendance', ATTENDANCE);
  writeJson(dir, 'Requests', REQUESTS);
  writeJson(dir, 'LeaveBalance', LEAVE_BALANCE);
  writeJson(dir, 'PayrollHistory', PAYROLL_HISTORY);
  writeJson(dir, 'Payslips', PAYSLIPS);
  writeJson(dir, 'AuditLog', AUDIT_LOG);
  writeJson(dir, 'PushSubscriptions', PUSH_SUBSCRIPTIONS);
  writeJson(dir, 'Announcements', ANNOUNCEMENTS);
  writeJson(dir, 'AnnouncementReads', ANNOUNCEMENT_READS);
  writeFileSync(join(dir, 'drive-inventory.json'), `${JSON.stringify(DRIVE_INVENTORY, null, 2)}\n`, 'utf8');
}

/**
 * A deliberately dirty export. Every entry exists to prove that a specific
 * defect is detected and reported rather than silently accepted:
 *
 *   duplicate attendance row for one employee and date
 *   duplicate leave balance row for one employee and year
 *   duplicate employee number (the legacy FU-#### space is only 9000 wide)
 *   a second roster row for the same employee
 *   an ambiguous DD/MM date
 *   a Date-typed cell serialized as an ISO instant
 *   an Indonesian thousands-formatted number
 *   a currency-prefixed number
 *   an unknown attendance status
 *   a secret in Settings
 *   an inline data: URI attachment
 *   a Drive reference with no inventory entry, so no size or checksum
 *   a shift code that is not in ShiftMaster
 *   a payroll run whose legacy total drifts beyond tolerance
 */
function buildAnomaly(dir) {
  mkdirSync(dir, { recursive: true });
  writeJson(dir, 'Departments', DEPARTMENTS);
  writeJson(dir, 'Positions', POSITIONS);
  writeJson(dir, 'ShiftMaster', SHIFTS);
  writeJson(dir, 'Employees', [
    ...EMPLOYEE_ROWS,
    {
      EmployeeID: 'EMP-D4E5F6A7', EmployeeNumber: 'FU-1001', FullName: 'Karyawan Empat',
      Nickname: 'Empat', Department: 'Dapur', Position: 'Chef', HireDate: '2025-05-01',
      Phone: '+620000000009', Email: 'employee9@fixture.invalid', Active: true,
    },
  ]);
  writeJson(dir, 'Users', USER_ROWS);
  writeJson(dir, 'Settings', SETTINGS);
  writeJson(dir, 'Roster', {
    format: 'feast-roster-grid/v1',
    rows: [
      { row: 3, name: 'Karyawan Satu', employee_id: 'EMP-A1B2C3D4', cells: { '2026-09-28': 'M1', '2026-09-29': 'UPL' } },
      { row: 4, name: 'Karyawan Satu', employee_id: ' emp-a1b2c3d4 ', cells: { '2026-09-30': 'M2' } },
      { row: 5, name: 'Karyawan Dua', employee_id: 'EMP-B2C3D4E5', cells: { '2026-09-28': 'M2' } },
    ],
  });
  writeJson(dir, 'RosterArchive', ROSTER_ARCHIVE);
  writeJson(dir, 'RosterMeta', [
    ...ROSTER_META,
    // A second publish for the same period, which legacy overwrites in place.
    { Period: '2026-10', PublishedBy: 'Manager Synthetic', PublishedAt: '2026-09-28T09:00:00.000Z', Status: 'Published' },
  ]);
  writeJson(dir, 'Attendance', [
    ...ATTENDANCE,
    // Same employee and date as ATT-00000001, but with no check-in.
    { AttendanceID: 'ATT-00000009', EmployeeID: 'EMP-A1B2C3D4', Date: '2026-09-28', ShiftCode: 'M1', CheckInTime: '', CheckInLat: '', CheckInLng: '', CheckInGps: '', CheckInPhoto: '', CheckInNote: '', CheckOutTime: '', CheckOutLat: '', CheckOutLng: '', CheckOutGps: '', CheckOutPhoto: '', CheckOutNote: '', Status: 'Incomplete', LateMin: 0, EarlyMin: 0 },
    // Ambiguous day/month order.
    { AttendanceID: 'ATT-00000010', EmployeeID: 'EMP-B2C3D4E5', Date: '05/10/2026', ShiftCode: 'M2', CheckInTime: '14:00', CheckInLat: -8.81, CheckInLng: 115.12, CheckInGps: 'di dalam radius', CheckInPhoto: '', CheckInNote: '', CheckOutTime: '22:00', CheckOutLat: -8.81, CheckOutLng: 115.12, CheckOutGps: 'di dalam radius', CheckOutPhoto: '', CheckOutNote: '', Status: 'On Time', LateMin: 0, EarlyMin: 0 },
    // ISO instant where a date is expected, and an unknown status.
    { AttendanceID: 'ATT-00000011', EmployeeID: 'EMP-C3D4E5F6', Date: '2026-09-28T00:00:00.000Z', ShiftCode: 'M1', CheckInTime: '08:05', CheckInLat: -8.81, CheckInLng: 115.12, CheckInGps: 'di dalam radius', CheckInPhoto: '', CheckInNote: '', CheckOutTime: '16:00', CheckOutLat: -8.81, CheckOutLng: 115.12, CheckOutGps: 'di dalam radius', CheckOutPhoto: '', CheckOutNote: '', Status: 'Izin', LateMin: 0, EarlyMin: 0 },
  ]);
  writeJson(dir, 'Requests', [
    ...REQUESTS,
    { ...REQUESTS[3], RequestID: 'REQ-00000005', Attachment: 'data:application/pdf;base64,U0lOVEhFVElDL1BBW0RPT0w=', Reason: 'Synthetic inline attachment' },
  ]);
  writeJson(dir, 'LeaveBalance', [
    ...LEAVE_BALANCE,
    { EmployeeID: 'EMP-A1B2C3D4', Year: 2026, Quota: 12, Used: 5, Adjusted: 0 },
  ]);
  writeJson(dir, 'PayrollHistory', [
    ...PAYROLL_HISTORY,
    // Legacy total deliberately drifts far beyond the rounding tolerance.
    { PayrollID: 'PR-00000003', Period: '2026-07', ImportedBy: 'Payroll Synthetic', ImportedAt: '2026-07-31T02:00:00.000Z', EmployeeCount: 3, TotalAmount: 9999999, Status: 'Published' },
  ]);
  writeJson(dir, 'Payslips', [
    ...PAYSLIPS,
    payslip('PS-00000007', 'PR-00000003', 'EMP-A1B2C3D4', '2026-07', { Gaji: 3000000, UangMakan: 660000, PPH21: 100000 }),
    payslip('PS-00000008', 'PR-00000003', 'EMP-B2C3D4E5', '2026-07', { Gaji: 3000000, UangMakan: 660000, PPH21: 100000 }),
    payslip('PS-00000009', 'PR-00000003', 'EMP-C3D4E5F6', '2026-07', { Gaji: 3000000, UangMakan: 660000, PPH21: 100000 }),
    // Indonesian thousands formatting and a currency prefix, on the employee
    // whose duplicate employee number means this payslip is rejected anyway.
    payslip('PS-00000010', 'PR-00000003', 'EMP-D4E5F6A7', '2026-07', { Gaji: '3.000.000', UangMakan: 'Rp 660.000', PPH21: 'Rp 100.000' }),
  ]);
  writeJson(dir, 'AuditLog', AUDIT_LOG);
  writeJson(dir, 'PushSubscriptions', PUSH_SUBSCRIPTIONS);
  writeJson(dir, 'Announcements', ANNOUNCEMENTS);
  writeJson(dir, 'AnnouncementReads', ANNOUNCEMENT_READS);
  // Deliberately omits DRIVE-SYNTHETIC-SELFIE-0001 so that reference has no
  // size and no checksum, and adds a file with no export reference at all.
  writeFileSync(join(dir, 'drive-inventory.json'), `${JSON.stringify([
    ...DRIVE_INVENTORY.slice(1),
    { legacy_drive_id: 'DRIVE-SYNTHETIC-ORPHAN-9999', purpose: 'profile', content_type: 'image/png', byte_size: 1024, checksum_sha256: '9'.repeat(64), original_name: 'orphan.png' },
  ], null, 2)}\n`, 'utf8');
}

buildClean(join(here, 'google-export'));
buildAnomaly(join(here, 'anomaly-export'));
process.stdout.write('fixtures written to packages/test-fixtures/{google-export,anomaly-export}\n');
