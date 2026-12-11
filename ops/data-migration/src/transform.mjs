/**
 * Legacy export -> normalized D1 dataset.
 *
 * Read-only with respect to Google: the input is a CSV/JSON export the
 * operator provides. No credential, no API call, no Google write exists in
 * this tool.
 *
 * Every transform records its anomalies into the exception register. The
 * output rows use deterministic internal ids derived from the legacy
 * business key, which is what makes re-importing the same export a no-op
 * rather than a duplicate.
 */

import { digest } from './lib/sqlite.mjs';
import { attendanceRetentionExpiry } from '../../../packages/policy/retention.mjs';
import {
  parseSheetDate, parseSheetTime, parsePeriodKey, parseSheetBoolean,
  parseSheetNumber, parseSheetInteger, parseSheetTime as parseTime,
  normalizeText, normalizeUsername, normalizeName, normalizeShiftCode,
  normalizeAudience, parseBankTransfer, isValidLegacyId, toCents,
} from './lib/normalize.mjs';
import {
  SHEET_HEADERS, ROSTER_ARCHIVE_HEADERS, DEFAULT_PAYROLL_COMPONENTS,
  ATTENDANCE_STATUSES, REQUEST_TYPES, REQUEST_EFFECT_BY_TYPE, ROLES,
  OFF_SHIFT_CODES, LEGACY_HASH_ALGORITHMS, isSecretSettingKey,
  DRIVE_FILE_SETTING_KEYS, PAYSLIP_TOTAL_COLUMNS,
} from './lib/legacy.mjs';

const NUL = '\u0000';

/** First non-blank value among candidate column names (header drift safe). */
function cell(row, names) {
  for (const name of names) {
    const value = row[name];
    if (value === null || value === undefined) continue;
    if (typeof value === 'string' && value.trim() === '') continue;
    return value;
  }
  return null;
}

/**
 * Build the normalized dataset from raw per-sheet exports.
 *
 * @param raw  { sheetName: rows[] }
 * @param opts { now: ISO string, exportedAt: ISO string|null, exceptions: ExceptionRegister }
 */
export function buildDataset(raw, { now = new Date().toISOString(), exportedAt = null, exceptions } = {}) {
  const reg = exceptions;
  const employeesByLegacy = new Map();
  const employeesByNumber = new Map();
  const employees = [];

  const ds = {
    meta: {
      generated_at: now,
      source_exported_at: exportedAt,
      business_timezone: 'Asia/Makassar',
      counts: {},
    },
    departments: [],
    positions: [],
    shifts: [],
    employees: [],
    users: [],
    auth_credentials: [],
    app_settings: [],
    payroll_component_registry: [],
    roster_publications: [],
    roster_entries: [],
    attendance_records: [],
    attendance_events: [],
    requests: [],
    request_effects: [],
    leave_balances: [],
    leave_ledger: [],
    payroll_runs: [],
    payslips: [],
    payslip_components: [],
    push_subscriptions: [],
    announcements: [],
    announcement_reads: [],
    audit_events: [],
    /** Drive file references harvested from the export, for the manifest. */
    drive_references: [],
    shifts_seen: new Set(),
  };

  // --- master data ---------------------------------------------------
  ds.departments = buildDepartments(raw.Departments, { now, reg });
  const departmentsById = new Map(ds.departments.map((d) => [d.id, d]));
  const departmentsByName = new Map(ds.departments.map((d) => [d.normalized_name, d]));

  ds.positions = buildPositions(raw.Positions, { now, reg, departmentsByName });
  const positionsById = new Map(ds.positions.map((p) => [p.id, p]));

  ds.shifts = buildShifts(raw.ShiftMaster, { now, reg });

  ds.employees = buildEmployees(raw.Employees, {
    now, reg, departmentsByName, positionsById,
  });
  for (const employee of ds.employees) {
    if (employee.legacy_id) employeesByLegacy.set(employee.legacy_id.toLowerCase(), employee);
    employeesByNumber.set(String(employee.employee_number).toLowerCase(), employee);
  }

  // --- identity ------------------------------------------------------
  const usersResult = buildUsers(raw.Users, {
    now, reg, employeesByLegacy, departmentsByName,
  });
  ds.users = usersResult.users;
  ds.auth_credentials = usersResult.credentials;
  ds.drive_references.push(...usersResult.drive_references);

  // --- payroll component registry (needed before payslips) -----------
  ds.payroll_component_registry = buildComponentRegistry(raw.Settings, { now, reg });

  // --- settings ------------------------------------------------------
  const settingsResult = buildSettings(raw.Settings, { now, reg });
  ds.app_settings = settingsResult.settings;
  ds.drive_references.push(...settingsResult.drive_references);

  // --- roster --------------------------------------------------------
  const roster = buildRoster(raw, {
    now, reg, employeesByLegacy, employeesByNumber, shiftsByCode: new Map(ds.shifts.map((s) => [s.code, s])),
  });
  ds.roster_entries = roster.entries;
  ds.roster_publications = buildRosterPublications(raw.RosterMeta, { now, reg });

  // --- attendance ----------------------------------------------------
  const attendance = buildAttendance(raw.Attendance, {
    now, reg, employeesByLegacy, shiftsByCode: new Map(ds.shifts.map((s) => [s.code, s])),
  });
  ds.attendance_records = attendance.records;
  ds.drive_references.push(...attendance.drive_references);

  // --- requests, effects, leave -------------------------------------
  const requests = buildRequests(raw.Requests, {
    now, reg, employeesByLegacy, employeesByNumber,
  });
  ds.requests = requests.requests;
  ds.request_effects = requests.effects;
  ds.drive_references.push(...requests.drive_references);

  const leave = buildLeave(raw.LeaveBalance, { now, reg, employeesByLegacy, employeesByNumber });
  ds.leave_balances = leave.balances;
  ds.leave_ledger = leave.ledger;

  // --- payroll -------------------------------------------------------
  const payroll = buildPayroll(raw.PayrollHistory, raw.Payslips, {
    now, reg, employeesByLegacy, employeesByNumber, registry: ds.payroll_component_registry,
  });
  ds.payroll_runs = payroll.runs;
  ds.payslips = payroll.payslips;
  ds.payslip_components = payroll.components;

  // --- push, announcements, audit ------------------------------------
  ds.push_subscriptions = buildPushSubscriptions(raw.PushSubscriptions, {
    now, reg, employeesByLegacy,
  });

  const announcements = buildAnnouncements(raw.Announcements, raw.AnnouncementReads, {
    now, reg, employeesByLegacy,
  });
  ds.announcements = announcements.announcements;
  ds.announcement_reads = announcements.reads;

  ds.audit_events = buildAudit(raw.AuditLog, { now, reg });

  ds.meta.counts = Object.fromEntries(
    Object.entries(ds)
      .filter(([, value]) => Array.isArray(value))
      .map(([key, value]) => [key, value.length]),
  );
  ds.meta.source_digest = digestSource(raw);

  return ds;
}

/** Fingerprint of the raw export, so the same snapshot is identifiable. */
export function digestSource(raw) {
  const canonical = Object.keys(raw).sort().map((sheet) => {
    const rows = raw[sheet] || [];
    return `${sheet}:${rows.length}:${digest(JSON.stringify(rows).slice(0, 200_000))}`;
  });
  return digest(canonical.join('|'));
}

// ---------------------------------------------------------------------
// Master data
// ---------------------------------------------------------------------

function buildDepartments(rows, { now, reg }) {
  const out = [];
  const byId = new Map();
  for (const row of rows || []) {
    const name = normalizeText(cell(row, ['Name', 'Department', 'nama']));
    if (!name) {
      reg.add('department_missing_name', { severity: 'error', entity: 'departments', legacyRef: row.DepartmentID });
      continue;
    }
    const normalized = normalizeName(name);
    const legacyId = normalizeText(cell(row, ['DepartmentID', 'Id']));
    const isActive = parseSheetBoolean(cell(row, ['Active']), { column: 'Active' });
    reg.absorb([isActive], { entity: 'departments', legacyRef: legacyId });

    const existing = byId.get(normalized);
    if (existing) {
      reg.add('department_duplicate_name', {
        severity: 'warning', entity: 'departments', legacyRef: legacyId,
        detail: { kept: existing.legacy_id, dropped: legacyId },
      });
      continue;
    }
    const record = {
      id: `dep_${digest(normalized)}`,
      legacy_id: legacyId,
      name,
      normalized_name: normalized,
      is_active: isActive.value === null ? 1 : isActive.value,
      legacy_row_ref: rowRef(row),
      created_at: now,
      updated_at: now,
    };
    byId.set(normalized, record);
    out.push(record);
  }
  return out;
}

function buildPositions(rows, { now, reg, departmentsByName }) {
  const out = [];
  const byKey = new Map();
  for (const row of rows || []) {
    const name = normalizeText(cell(row, ['Name', 'Position', 'jabatan']));
    if (!name) {
      reg.add('position_missing_name', { severity: 'error', entity: 'positions', legacyRef: row.PositionID });
      continue;
    }
    const departmentName = normalizeText(cell(row, ['Department', 'Divisi', 'divisi']));
    const department = departmentName ? departmentsByName.get(normalizeName(departmentName)) : null;
    if (departmentName && !department) {
      reg.add('position_department_unmatched', {
        severity: 'warning', entity: 'positions', legacyRef: row.PositionID, detail: { department: departmentName },
      });
    }
    const normalized = normalizeName(name);
    const key = `${department ? department.id : ''}${NUL}${normalized}`;
    if (byKey.has(key)) {
      reg.add('position_duplicate_name_in_department', {
        severity: 'warning', entity: 'positions', legacyRef: row.PositionID,
        detail: { kept: byKey.get(key).legacy_id, dropped: normalizeText(cell(row, ['PositionID', 'Id'])) },
      });
      continue;
    }
    const legacyId = normalizeText(cell(row, ['PositionID', 'Id']));
    const isActive = parseSheetBoolean(cell(row, ['Active']), { column: 'Active' });
    reg.absorb([isActive], { entity: 'positions', legacyRef: legacyId });

    const record = {
      id: `pos_${digest(key)}`,
      legacy_id: legacyId,
      name,
      normalized_name: normalized,
      department_id: department ? department.id : null,
      is_active: isActive.value === null ? 1 : isActive.value,
      legacy_row_ref: rowRef(row),
      created_at: now,
      updated_at: now,
    };
    byKey.set(key, record);
    out.push(record);
  }
  return out;
}

function buildShifts(rows, { now, reg }) {
  const out = [];
  const byCode = new Map();
  for (const row of rows || []) {
    const code = normalizeShiftCode(cell(row, ['Code', 'code']));
    if (!code) {
      reg.add('shift_missing_code', { severity: 'error', entity: 'shifts', legacyRef: null });
      continue;
    }
    const start = parseSheetTime(cell(row, ['StartTime', 'Mulai']), { column: 'StartTime' });
    const end = parseSheetTime(cell(row, ['EndTime', 'Selesai']), { column: 'EndTime' });
    const isActive = parseSheetBoolean(cell(row, ['Active']), { column: 'Active' });
    reg.absorb([start, end, isActive], { entity: 'shifts', legacyRef: code });

    if (byCode.has(code)) {
      reg.add('shift_duplicate_code', {
        severity: 'warning', entity: 'shifts', legacyRef: code,
        detail: { kept: byCode.get(code).id },
      });
      continue;
    }
    const record = {
      id: `shf_${digest(code.toLowerCase())}`,
      code,
      name: normalizeText(cell(row, ['Name', 'Nama'])) || code,
      start_time: validClock(start.value),
      end_time: validClock(end.value),
      is_active: isActive.value === null ? 1 : isActive.value,
      legacy_row_ref: rowRef(row),
      created_at: now,
      updated_at: now,
    };
    byCode.set(code, record);
    out.push(record);
  }
  return out;
}

function buildEmployees(rows, { now, reg, departmentsByName, positionsById }) {
  const out = [];
  const seenLegacy = new Set();
  const seenNumber = new Set();

  for (const row of rows || []) {
    const legacyId = normalizeText(cell(row, ['EmployeeID', 'EmpID', 'id']));
    const employeeNumber = normalizeText(cell(row, ['EmployeeNumber', 'Nomor', 'employee_number']));
    const fullName = normalizeText(cell(row, ['FullName', 'Nama', 'nama']));

    if (!legacyId || !isValidLegacyId(legacyId)) {
      reg.add('employee_missing_or_invalid_id', {
        severity: 'blocker', entity: 'employees', legacyRef: legacyId, detail: { row: rowRef(row) },
      });
      continue;
    }
    if (seenLegacy.has(legacyId.toLowerCase())) {
      reg.add('employee_duplicate_id', {
        severity: 'error', entity: 'employees', legacyRef: legacyId,
      });
      continue;
    }
    if (!employeeNumber) {
      reg.add('employee_missing_number', { severity: 'error', entity: 'employees', legacyRef: legacyId });
      continue;
    }
    if (seenNumber.has(employeeNumber.toLowerCase())) {
      // The legacy generator has only 9000 possible FU-#### values, so a
      // collision here is expected rather than impossible. D1 enforces
      // uniqueness, so this row cannot be imported as-is.
      reg.add('employee_duplicate_number', {
        severity: 'error', entity: 'employees', legacyRef: legacyId,
        detail: { employee_number: employeeNumber, note: 'assign a new number before import' },
      });
      continue;
    }
    if (!fullName) {
      reg.add('employee_missing_name', { severity: 'error', entity: 'employees', legacyRef: legacyId });
    }

    const departmentName = normalizeText(cell(row, ['Department', 'Divisi']));
    const positionName = normalizeText(cell(row, ['Position', 'Jabatan']));
    const department = departmentName ? departmentsByName.get(normalizeName(departmentName)) : null;
    if (departmentName && !department) {
      reg.add('employee_department_unmatched', {
        severity: 'warning', entity: 'employees', legacyRef: legacyId, detail: { department: departmentName },
      });
    }
    const position = positionName
      ? positionsById.get(`pos_${digest(`${department ? department.id : ''}${NUL}${normalizeName(positionName)}`)}`)
      : null;
    if (positionName && !position) {
      reg.add('employee_position_unmatched', {
        severity: 'warning', entity: 'employees', legacyRef: legacyId, detail: { position: positionName },
      });
    }

    const hireDate = parseSheetDate(cell(row, ['HireDate', 'TanggalBergabung']), { column: 'HireDate' });
    const isActive = parseSheetBoolean(cell(row, ['Active']), { column: 'Active' });
    reg.absorb([hireDate, isActive], { entity: 'employees', legacyRef: legacyId });

    seenLegacy.add(legacyId.toLowerCase());
    seenNumber.add(employeeNumber.toLowerCase());

    out.push({
      id: `emp_${legacyId.toLowerCase()}`,
      legacy_id: legacyId,
      employee_number: employeeNumber,
      full_name: fullName || legacyId,
      nickname: normalizeText(cell(row, ['Nickname', 'Nickname'])) || null,
      department_id: department ? department.id : null,
      position_id: position ? position.id : null,
      department_legacy_name: departmentName,
      position_legacy_name: positionName,
      hire_date: hireDate.value,
      phone: normalizeText(cell(row, ['Phone', 'Telepon'])) || null,
      email: normalizeText(cell(row, ['Email'])) || null,
      is_active: isActive.value === null ? 1 : isActive.value,
      legacy_row_ref: rowRef(row),
      created_at: now,
      updated_at: now,
      version: 1,
    });
  }
  return out;
}

// ---------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------

function buildUsers(rows, { now, reg, employeesByLegacy, departmentsByName }) {
  const users = [];
  const credentials = [];
  const driveReferences = [];
  const seen = new Set();

  for (const row of rows || []) {
    const display = normalizeText(cell(row, ['Username', 'username']));
    const normalized = normalizeUsername(display);
    if (!normalized) {
      reg.add('user_missing_username', { severity: 'error', entity: 'users', legacyRef: null });
      continue;
    }
    if (seen.has(normalized)) {
      reg.add('user_duplicate_username', { severity: 'error', entity: 'users', legacyRef: display });
      continue;
    }
    seen.add(normalized);

    const role = normalizeText(cell(row, ['Role', 'role'])) || 'Employee';
    if (!ROLES.includes(role)) {
      reg.add('user_unknown_role', { severity: 'error', entity: 'users', legacyRef: normalized, detail: { role } });
      continue;
    }

    const employeeLegacy = normalizeText(cell(row, ['EmployeeID']));
    const employee = employeeLegacy ? employeesByLegacy.get(employeeLegacy.toLowerCase()) : null;
    if (employeeLegacy && !employee) {
      reg.add('user_employee_unmatched', {
        severity: 'warning', entity: 'users', legacyRef: normalized, detail: { employee_id: employeeLegacy },
      });
    }

    const departmentName = normalizeText(cell(row, ['Department']));
    const department = departmentName ? departmentsByName.get(normalizeName(departmentName)) : null;
    if (departmentName && !department) {
      reg.add('user_department_unmatched', {
        severity: 'warning', entity: 'users', legacyRef: normalized, detail: { department: departmentName },
      });
    }

    const isActive = parseSheetBoolean(cell(row, ['Active']), { column: 'Active' });
    reg.absorb([isActive], { entity: 'users', legacyRef: normalized });

    const id = `usr_${digest(normalized)}`;
    const fullName = normalizeText(cell(row, ['FullName', 'Nama'])) || normalized;
    const profilePhoto = normalizeText(cell(row, ['ProfilePhoto']));
    if (profilePhoto) {
      if (profilePhoto.startsWith('data:')) {
        reg.add('inline_data_uri_photo_reference', {
          severity: 'error', entity: 'file_objects', legacyRef: normalized,
          detail: { note: 'legacy Users row stored the profile image inline' },
        });
      } else {
        driveReferences.push({
          legacy_drive_id: profilePhoto,
          purpose: 'profile',
          source: `Users.${normalized}.ProfilePhoto`,
          link: { table: 'users', row_id: id, column: 'profile_file_id' },
          owner_user_ref: normalized,
          owner_employee_ref: employee ? employee.legacy_id : null,
          attendance_ref: null,
          request_ref: null,
          asset_kind: null,
          work_date: null,
        });
      }
    }

    users.push({
      id,
      username_normalized: normalized,
      username_display: display || normalized,
      full_name: fullName,
      role,
      department_id: department ? department.id : null,
      employee_id: employee ? employee.id : null,
      profile_file_id: null,
      is_active: isActive.value === null ? 1 : isActive.value,
      password_version: 1,
      legacy_row_ref: rowRef(row),
      created_at: now,
      updated_at: now,
    });

    const hash = normalizeText(cell(row, ['PasswordHash']));
    const salt = normalizeText(cell(row, ['Salt']));
    if (!hash) {
      // An account with no hash cannot be migrated; flag it so an operator
      // can reset it rather than discover a locked account after cutover.
      reg.add('user_missing_password_hash', {
        severity: 'error', entity: 'auth_credentials', legacyRef: normalized,
      });
      continue;
    }

    let algorithm = null;
    let assumed = false;
    if (/^sha256i\$\d+\$/i.test(hash)) algorithm = 'sha256i1000';
    else if (/^[0-9a-f]{64}$/i.test(hash)) algorithm = 'legacy_sha256';
    else {
      algorithm = 'legacy_sha256';
      assumed = true;
    }
    if (assumed) {
      reg.add('unrecognised_password_hash_assumed_legacy', {
        severity: 'warning', entity: 'auth_credentials', legacyRef: normalized,
        detail: { note: 'hash shape not recognised; import kept so the account is not locked out' },
      });
    }
    if (!LEGACY_HASH_ALGORITHMS.includes(algorithm)) {
      reg.add('unsupported_password_hash_algorithm', {
        severity: 'error', entity: 'auth_credentials', legacyRef: normalized, detail: { algorithm },
      });
    }
    if (!salt) {
      reg.add('user_missing_password_salt', {
        severity: 'warning', entity: 'auth_credentials', legacyRef: normalized,
        detail: { algorithm, note: 'saltless legacy hash; verify verification path before cutover' },
      });
    }

    credentials.push({
      user_id: id,
      hash_algorithm: algorithm,
      password_hash: hash,
      salt_or_params: salt,
      migrated_at: null,
      changed_at: now,
      created_at: now,
      updated_at: now,
    });
  }
  return { users, credentials, drive_references: driveReferences };
}

// ---------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------

function buildSettings(rows, { now, reg }) {
  const settings = [];
  const driveReferences = [];
  const byKey = new Map();

  for (const row of rows || []) {
    const key = normalizeText(cell(row, ['Key', 'key']));
    if (!key) continue;

    if (isSecretSettingKey(key)) {
      // getSettings returns these in cleartext today, so an export will
      // contain them. They must not land in D1 app_settings.
      reg.add('secret_setting_not_imported', {
        severity: 'warning', entity: 'app_settings', legacyRef: key,
        detail: { note: 'move to a Worker secret before it is ever needed' },
      });
      continue;
    }

    const drivePurpose = Object.prototype.hasOwnProperty.call(DRIVE_FILE_SETTING_KEYS, key)
      ? DRIVE_FILE_SETTING_KEYS[key]
      : undefined;
    if (drivePurpose !== undefined) {
      const value = normalizeText(cell(row, ['Value', 'value']));
      if (drivePurpose) {
        driveReferences.push({
          legacy_drive_id: value,
          purpose: drivePurpose,
          source: `Settings.${key}`,
          link: null,
          owner_user_ref: null,
          owner_employee_ref: null,
          attendance_ref: null,
          request_ref: null,
          asset_kind: key.replace(/^payslip_/, '').replace(/_file_id$/, ''),
          work_date: null,
        });
      } else if (value) {
        reg.add('google_drive_folder_id_not_imported', {
          severity: 'info', entity: 'app_settings', legacyRef: key,
          detail: { note: 'Drive folder id has no meaning once storage moves to R2' },
        });
      }
      continue;
    }

    if (byKey.has(key)) {
      // The legacy sheet allows duplicate keys and getSettings resolves
      // last-wins, so the last occurrence is the effective value.
      reg.add('setting_duplicate_key_last_wins', {
        severity: 'warning', entity: 'app_settings', legacyRef: key,
      });
      byKey.get(key).value_text = stringifySetting(row);
      byKey.get(key).legacy_row_ref = rowRef(row);
      continue;
    }

    const record = {
      setting_key: key,
      value_text: stringifySetting(row),
      value_json: null,
      revision: 1,
      updated_by_user_id: null,
      legacy_row_ref: rowRef(row),
      created_at: now,
      updated_at: now,
    };
    byKey.set(key, record);
    settings.push(record);
  }
  return { settings, drive_references: driveReferences };
}

function stringifySetting(row) {
  const value = cell(row, ['Value', 'value']);
  if (value === null) return null;
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return String(value);
}

function buildComponentRegistry(settingsRows, { now, reg }) {
  const row = (settingsRows || []).find(
    (r) => normalizeText(cell(r, ['Key'])) === 'payroll_components',
  );
  if (!row) {
    reg.add('payroll_components_setting_absent_using_defaults', {
      severity: 'info', entity: 'payroll_component_registry', legacyRef: 'payroll_components',
    });
    return DEFAULT_PAYROLL_COMPONENTS.map((component) => ({
      id: `pcr_${digest(component.key)}`,
      component_key: component.key,
      component_label: component.label,
      component_type: component.type,
      export_key: component.exportKey,
      aliases_json: null,
      sort_order: component.sortOrder,
      is_active: 1,
      created_at: now,
      updated_at: now,
    }));
  }

  let parsed;
  try {
    parsed = JSON.parse(String(cell(row, ['Value'])));
  } catch {
    reg.add('payroll_components_setting_unparsable_using_defaults', {
      severity: 'warning', entity: 'payroll_component_registry', legacyRef: 'payroll_components',
    });
    parsed = DEFAULT_PAYROLL_COMPONENTS;
  }
  if (!Array.isArray(parsed) || parsed.length === 0) parsed = DEFAULT_PAYROLL_COMPONENTS;

  const out = [];
  const seen = new Set();
  parsed.forEach((component, index) => {
    if (!component || typeof component !== 'object' || !component.key || !component.label) {
      reg.add('payroll_component_entry_invalid', {
        severity: 'warning', entity: 'payroll_component_registry', legacyRef: null, detail: { component },
      });
      return;
    }
    const type = component.type === 'deduct' ? 'deduction' : 'income';
    if (seen.has(component.key)) {
      reg.add('payroll_component_duplicate_key', {
        severity: 'warning', entity: 'payroll_component_registry', legacyRef: component.key,
      });
      return;
    }
    seen.add(component.key);
    out.push({
      id: `pcr_${digest(component.key)}`,
      component_key: component.key,
      component_label: component.label,
      component_type: type,
      export_key: component.exportKey || null,
      aliases_json: Array.isArray(component.alias) ? JSON.stringify(component.alias) : null,
      sort_order: component.sortOrder ?? (index + 1) * 10,
      is_active: 1,
      created_at: now,
      updated_at: now,
    });
  });
  return out;
}

// ---------------------------------------------------------------------
// Roster
// ---------------------------------------------------------------------

/**
 * Normalize the wide roster grid into one entry per employee per date.
 *
 * Two sources are merged:
 *   - the live grid, which holds roughly the last 60 days because
 *     archiveOldRosterColumns_ prunes older columns
 *   - ROSTER_ARCHIVE, which holds everything pruned out and is not
 *     declared in Config.gs
 *
 * Precedence: the live grid wins, because pruning moves a column out only
 * once and a later manual edit can bring it back.
 */
function buildRoster(raw, { now, reg, employeesByLegacy, employeesByNumber }) {
  const grid = normalizeRosterGrid(raw.Roster);
  const entries = [];
  const byKey = new Map();
  const employeesSeen = new Map();

  // --- live grid ---
  for (const gridRow of grid.rows) {
    const employeeLegacyId = normalizeText(cell(gridRow, ['EMP ID', 'EmployeeID', 'employee_id']));
    const displayName = normalizeText(cell(gridRow, ['NAME', 'Name', 'employee_name']));

    if (!employeeLegacyId) {
      reg.add('roster_row_missing_employee_id', {
        severity: 'warning', entity: 'roster_entries', legacyRef: displayName,
      });
      continue;
    }
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(employeeLegacyId)) {
      reg.add('roster_row_invalid_employee_id', {
        severity: 'error', entity: 'roster_entries', legacyRef: employeeLegacyId,
      });
      continue;
    }

    const employee = resolveEmployee(employeeLegacyId, employeesByLegacy, employeesByNumber);
    if (!employee) {
      reg.add('roster_employee_unresolved', {
        severity: 'error', entity: 'roster_entries', legacyRef: employeeLegacyId,
        detail: { name: displayName, note: 'matched on EmployeeID then EmployeeNumber, as importRoster does' },
      });
      continue;
    }

    const priorRow = employeesSeen.get(employee.id);
    if (priorRow) {
      // ensureEmployeeRow_ matches on strict ===, so a case or whitespace
      // difference really does produce two rows for one employee.
      reg.add('roster_duplicate_employee_row', {
        severity: 'warning', entity: 'roster_entries', legacyRef: employeeLegacyId,
        detail: { first_row: priorRow, second_row: rowRef(gridRow) },
      });
    } else {
      employeesSeen.set(employee.id, rowRef(gridRow));
    }

    for (const [dateKey, rawCode] of Object.entries(gridRow.cells || {})) {
      const workDate = parseSheetDate(dateKey, { column: 'roster_date_header' });
      if (!workDate.value) {
        reg.absorb([workDate], { entity: 'roster_entries', legacyRef: employeeLegacyId });
        continue;
      }
      const code = normalizeShiftCode(rawCode);
      if (!code) continue;

      addRosterEntry({
        employee, workDate: workDate.value, code, source: 'grid',
        rowRef: rowRef(gridRow), entries, byKey, reg, now,
      });
    }
  }

  // --- archive ---
  // Each column is read on its own here: ROSTER_ARCHIVE_HEADERS lists all
  // three columns, so a "first non-blank of" read would return the date.
  for (const row of raw.RosterArchive || raw.ROSTER_ARCHIVE || []) {
    const employeeLegacyId = normalizeText(cell(row, ['EmployeeID']));
    const code = normalizeShiftCode(cell(row, ['ShiftCode']));
    const workDate = parseSheetDate(cell(row, ['Date']), { column: 'Date' });
    if (!employeeLegacyId || !code || !workDate.value) {
      reg.add('roster_archive_row_incomplete', {
        severity: 'warning', entity: 'roster_entries', legacyRef: employeeLegacyId,
        detail: { row: rowRef(row), has_date: Boolean(workDate.value), has_code: Boolean(code) },
      });
      continue;
    }
    const employee = resolveEmployee(employeeLegacyId, employeesByLegacy, employeesByNumber);
    if (!employee) {
      reg.add('roster_archive_employee_unresolved', {
        severity: 'error', entity: 'roster_entries', legacyRef: employeeLegacyId,
      });
      continue;
    }
    addRosterEntry({
      employee, workDate: workDate.value, code, source: 'archive',
      rowRef: rowRef(row), entries, byKey, reg, now,
    });
  }

  return { entries, employeesSeen: [...employeesSeen.keys()] };
}

function addRosterEntry({ employee, workDate, code, source, rowRef, entries, byKey, reg, now }) {
  const key = `${employee.id}${NUL}${workDate}`;
  const existing = byKey.get(key);

  if (existing) {
    if (existing.shift_code === code) {
      reg.add('roster_duplicate_cell_same_code', {
        severity: 'info', entity: 'roster_entries',
        legacyRef: `${employee.legacy_id}@${workDate}`,
        detail: { kept_from: existing._origin, dropped_from: source },
      });
    } else if (existing._origin === 'grid') {
      // The live grid wins: pruning only moves a column out once, so a
      // later manual edit can bring a newer value back.
      reg.add('roster_archive_superseded_by_live_grid', {
        severity: 'info', entity: 'roster_entries',
        legacyRef: `${employee.legacy_id}@${workDate}`,
        detail: { live_grid: existing.shift_code, archive: code },
      });
    } else if (source === 'grid') {
      reg.add('roster_archive_superseded_by_live_grid', {
        severity: 'info', entity: 'roster_entries',
        legacyRef: `${employee.legacy_id}@${workDate}`,
        detail: { live_grid: code, archive: existing.shift_code },
      });
      existing.shift_code = code;
      existing.is_off_day = OFF_SHIFT_CODES.includes(code) ? 1 : 0;
      existing._origin = 'grid';
    } else {
      reg.add('roster_conflicting_codes', {
        severity: 'error', entity: 'roster_entries',
        legacyRef: `${employee.legacy_id}@${workDate}`,
        detail: { kept: existing.shift_code, dropped: code, sources: [existing._origin, source] },
      });
    }
    return;
  }

  const record = {
    id: `ros_${digest(key)}`,
    employee_id: employee.id,
    work_date: workDate,
    shift_id: null, // resolved by the import step against ShiftMaster
    shift_code: code,
    is_off_day: OFF_SHIFT_CODES.includes(code) ? 1 : 0,
    // Both grid and archive cells are imports as far as the schema is
    // concerned; where they came from is tracked separately for merging.
    source: 'import',
    changed_by_user_id: null,
    published_revision: null,
    legacy_row_ref: rowRef,
    created_at: now,
    updated_at: now,
    // Not a column: which side of the merge this row came from.
    _origin: source,
  };
  byKey.set(key, record);
  entries.push(record);
}

/**
 * Accept the roster grid in three shapes:
 *   { format: 'feast-roster-grid/v1', rows: [{ row, name, employee_id, cells }] }
 *   [ { NAME, 'EMP ID', '<date>': '<code>', ... } ]
 *   CSV whose header row is NAME,EMP ID,<dates...>
 *
 * The first shape is already normalized (cells is a date -> code map); the
 * other two are wide rows where the date columns must be discovered from the
 * header keys.
 */
export function normalizeRosterGrid(input) {
  if (!input) return { rows: [], format: 'absent' };

  // Structured shape: an object with a rows array, or an array whose rows
  // already carry a cells map.
  const structured = !Array.isArray(input) && Array.isArray(input.rows)
    ? input.rows
    : Array.isArray(input) && input.rows && !Array.isArray(input)
      ? null
      : Array.isArray(input) && input.length > 0 && input[0] && input[0].cells
        ? input
        : null;

  if (structured) {
    return {
      format: input.format || 'structured',
      rows: structured.map((row, index) => ({
        __row: row.row ?? index + 3,
        NAME: row.name ?? row.NAME ?? null,
        'EMP ID': row.employee_id ?? row['EMP ID'] ?? row.EmployeeID ?? null,
        cells: row.cells || {},
      })),
    };
  }

  const source = Array.isArray(input) ? input : input.rows;
  if (!Array.isArray(source)) return { rows: [], format: 'absent' };

  // Wide shape: find the header keys that parse as a date, remembering the
  // original spelling so cells can be extracted from the source rows.
  const dateKeyMap = new Map(); // normalized date -> original header key
  for (const row of source) {
    for (const key of Object.keys(row || {})) {
      if (key === '__row') continue;
      const parsed = parseSheetDate(key, {});
      if (!parsed.value || /^\d{4}-\d{2}$/.test(key)) continue;
      if (!dateKeyMap.has(parsed.value)) dateKeyMap.set(parsed.value, key);
    }
  }
  const sortedDates = [...dateKeyMap.keys()].sort();

  return {
    format: 'wide',
    dates: sortedDates,
    rows: source.map((row) => {
      const cells = {};
      for (const date of sortedDates) {
        const originalKey = dateKeyMap.get(date);
        if (originalKey) cells[date] = row[originalKey];
      }
      const { __row, ...rest } = row;
      return { __row, ...rest, cells };
    }),
  };
}

function buildRosterPublications(rows, { now, reg }) {
  const out = [];
  const seen = new Map();
  for (const row of rows || []) {
    const period = parsePeriodKey(cell(row, ['Period', 'period']), { column: 'Period' });
    const status = normalizeText(cell(row, ['Status'])) || 'Draft';
    reg.absorb([period], { entity: 'roster_publications', legacyRef: cell(row, ['Period']) });
    if (!period.value) {
      reg.add('roster_publication_missing_period', {
        severity: 'error', entity: 'roster_publications', legacyRef: rowRef(row),
      });
      continue;
    }
    if (!['Draft', 'Published', 'Archived'].includes(status)) {
      reg.add('roster_publication_unknown_status', {
        severity: 'warning', entity: 'roster_publications', legacyRef: period.value, detail: { status },
      });
    }

    const revision = (seen.get(period.value) || 0) + 1;
    seen.set(period.value, revision);
    if (revision > 1) {
      reg.add('roster_publication_duplicate_period_upserted_as_revision', {
        severity: 'warning', entity: 'roster_publications', legacyRef: period.value,
        detail: { revision, note: 'legacy RosterMeta overwrites one row per period on republish' },
      });
    }

    const publishedAt = normalizeTimestamp(cell(row, ['PublishedAt']), reg, 'roster_publications', period.value);
    out.push({
      id: `rpub_${digest(`${period.value}${NUL}${revision}`)}`,
      period_key: period.value,
      revision,
      status: ['Draft', 'Published', 'Archived'].includes(status) ? status : 'Draft',
      published_at: status === 'Published' ? publishedAt : null,
      published_by_user_id: null,
      snapshot_hash: null,
      entry_count: null,
      legacy_row_ref: rowRef(row),
      created_at: now,
      updated_at: now,
    });
  }
  return out;
}

// ---------------------------------------------------------------------
// Attendance
// ---------------------------------------------------------------------

/**
 * Attendance is keyed (employee_id, work_date) in D1, but the legacy sheet
 * has no uniqueness. The resolution rule is explicit and reported:
 * prefer the row that actually has a check-in, then the lowest sheet row.
 */
function buildAttendance(rows, { now, reg, employeesByLegacy, shiftsByCode }) {
  const out = [];
  const driveReferences = [];
  const byKey = new Map();

  for (const row of rows || []) {
    const legacyId = normalizeText(cell(row, ['AttendanceID']));
    const employeeLegacyId = normalizeText(cell(row, ['EmployeeID']));
    if (!employeeLegacyId) {
      reg.add('attendance_missing_employee_id', {
        severity: 'blocker', entity: 'attendance_records', legacyRef: legacyId,
      });
      continue;
    }
    const employee = employeesByLegacy.get(employeeLegacyId.toLowerCase());
    if (!employee) {
      reg.add('attendance_employee_unresolved', {
        severity: 'error', entity: 'attendance_records', legacyRef: legacyId, detail: { employee_id: employeeLegacyId },
      });
      continue;
    }

    const workDate = parseSheetDate(cell(row, ['Date', 'work_date']), { column: 'Date' });
    if (!workDate.value) {
      reg.absorb([workDate], { entity: 'attendance_records', legacyRef: legacyId });
      reg.add('attendance_missing_work_date', {
        severity: 'blocker', entity: 'attendance_records', legacyRef: legacyId,
      });
      continue;
    }

    const checkinTime = parseSheetTime(cell(row, ['CheckInTime']), { column: 'CheckInTime' });
    const checkoutTime = parseSheetTime(cell(row, ['CheckOutTime']), { column: 'CheckOutTime' });
    const checkinLat = parseSheetNumber(cell(row, ['CheckInLat']), { column: 'CheckInLat' });
    const checkinLng = parseSheetNumber(cell(row, ['CheckInLng']), { column: 'CheckInLng' });
    const checkoutLat = parseSheetNumber(cell(row, ['CheckOutLat']), { column: 'CheckOutLat' });
    const checkoutLng = parseSheetNumber(cell(row, ['CheckOutLng']), { column: 'CheckOutLng' });
    const checkinAccuracy = parseSheetNumber(cell(row, ['CheckInAccuracy', 'CheckInGpsAccuracy']), { column: 'CheckInAccuracy' });
    const late = parseSheetInteger(cell(row, ['LateMin']), { column: 'LateMin' });
    const early = parseSheetInteger(cell(row, ['EarlyMin']), { column: 'EarlyMin' });

    reg.absorb(
      [workDate, checkinTime, checkoutTime, checkinLat, checkinLng, checkoutLat, checkoutLng, checkinAccuracy, late, early],
      { entity: 'attendance_records', legacyRef: legacyId },
    );

    const statusRaw = normalizeText(cell(row, ['Status']));
    if (statusRaw && !ATTENDANCE_STATUSES.includes(statusRaw)) {
      reg.add('attendance_unknown_status', {
        severity: 'warning', entity: 'attendance_records', legacyRef: legacyId, detail: { status: statusRaw },
      });
    }

    const key = `${employee.id}${NUL}${workDate.value}`;
    const existing = byKey.get(key);
    if (existing) {
      const preferNew = !existing.checkin_at && Boolean(checkinTime.value);
      reg.add('attendance_duplicate_employee_date', {
        severity: 'error', entity: 'attendance_records', legacyRef: legacyId,
        detail: {
          employee_id: employee.legacy_id,
          work_date: workDate.value,
          kept: preferNew ? legacyId : existing.legacy_id,
          dropped: preferNew ? existing.legacy_id : legacyId,
          rule: 'row with a check-in wins, then lowest sheet row',
        },
      });
      if (preferNew) {
        byKey.delete(key);
        out[out.indexOf(existing)] = null;
      } else {
        continue;
      }
    }

    const shiftCode = normalizeShiftCode(cell(row, ['ShiftCode']));
    const shift = shiftCode && shiftsByCode ? shiftsByCode.get(shiftCode) : null;
    const overnight = Boolean(shift && shift.start_time && shift.end_time && shift.end_time <= shift.start_time);

    // An overnight check-out happens on the calendar day AFTER the shift
    // date. The sheet stores only a bare clock time, so the day has to be
    // re-derived from the shift definition. Without this the checkout would
    // land before the check-in.
    const overnightCheckout = overnight
      && validClock(checkinTime.value)
      && validClock(checkoutTime.value)
      && checkoutTime.value <= checkinTime.value;
    if (overnightCheckout) {
      reg.add('overnight_checkout_placed_on_next_day', {
        severity: 'info', entity: 'attendance_records', legacyRef: legacyId,
        detail: { shift_code: shiftCode, checkin: checkinTime.value, checkout: checkoutTime.value },
      });
    }

    const record = {
      id: `att_${(legacyId || digest(key)).toLowerCase()}`,
      employee_id: employee.id,
      work_date: workDate.value,
      shift_code: shiftCode,
      shift_id: shift ? shift.id : null,
      checkin_at: toUtcInstant(workDate.value, checkinTime.value),
      checkin_lat: checkinLat.value,
      checkin_lng: checkinLng.value,
      checkin_accuracy_m: checkinAccuracy.value,
      checkin_gps_status: normalizeText(cell(row, ['CheckInGps'])),
      checkin_file_id: null,
      checkin_note: normalizeText(cell(row, ['CheckInNote'])),
      checkout_at: toUtcInstant(
        overnightCheckout ? addDays(workDate.value, 1) : workDate.value,
        checkoutTime.value,
      ),
      checkout_lat: checkoutLat.value,
      checkout_lng: checkoutLng.value,
      checkout_accuracy_m: null,
      checkout_gps_status: normalizeText(cell(row, ['CheckOutGps'])),
      checkout_file_id: null,
      checkout_note: normalizeText(cell(row, ['CheckOutNote'])),
      gps_expires_at: attendanceRetentionExpiry(workDate.value),
      gps_purged_at: null,
      status: statusRaw && ATTENDANCE_STATUSES.includes(statusRaw) ? statusRaw : null,
      late_minutes: late.value,
      early_minutes: early.value,
      record_origin: 'migration',
      legacy_id: legacyId,
      legacy_row_ref: rowRef(row),
      version: 1,
      created_at: now,
      updated_at: now,
    };
    byKey.set(key, record);
    out.push(record);

    // Drive references are pushed after the record exists so the manifest
    // key can include the employee id and the shift date.
    const inPhoto = normalizeText(cell(row, ['CheckInPhoto']));
    const outPhoto = normalizeText(cell(row, ['CheckOutPhoto']));
    for (const [value, purpose, column] of [
      [inPhoto, 'attendance_checkin', 'checkin_file_id'],
      [outPhoto, 'attendance_checkout', 'checkout_file_id'],
    ]) {
      if (!value) continue;
      if (value.startsWith('data:')) {
        reg.add('inline_data_uri_photo_reference', {
          severity: 'error', entity: 'file_objects', legacyRef: legacyId,
          detail: { note: 'legacy row stored image bytes inside the sheet cell' },
        });
        continue;
      }
      pushDriveReference(driveReferences, {
        driveId: value,
        purpose,
        source: `Attendance.${legacyId || record.id}.${column.replace('_file_id', '')}Photo`,
        link: { table: 'attendance_records', row_id: record.id, column },
        ownerEmployeeRef: employee.legacy_id,
        attendanceRef: record.legacy_id || record.id,
        workDate: record.work_date,
      });
    }
  }

  return { records: out.filter(Boolean), drive_references: driveReferences };
}

// ---------------------------------------------------------------------
// Requests, effects, leave
// ---------------------------------------------------------------------

function buildRequests(rows, { now, reg, employeesByLegacy, employeesByNumber }) {
  const requests = [];
  const effects = [];
  const driveReferences = [];
  const seen = new Set();

  for (const row of rows || []) {
    const legacyId = normalizeText(cell(row, ['RequestID']));
    if (!legacyId) {
      reg.add('request_missing_id', { severity: 'blocker', entity: 'requests', legacyRef: rowRef(row) });
      continue;
    }
    if (seen.has(legacyId.toLowerCase())) {
      reg.add('request_duplicate_id', { severity: 'error', entity: 'requests', legacyRef: legacyId });
      continue;
    }
    seen.add(legacyId.toLowerCase());

    const employeeLegacyId = normalizeText(cell(row, ['EmployeeID']));
    const employee = employeeLegacyId ? employeesByLegacy.get(employeeLegacyId.toLowerCase()) : null;
    if (!employee) {
      reg.add('request_employee_unresolved', {
        severity: 'error', entity: 'requests', legacyRef: legacyId, detail: { employee_id: employeeLegacyId },
      });
      continue;
    }

    const type = normalizeText(cell(row, ['Type', 'type']));
    if (!REQUEST_TYPES.includes(type)) {
      reg.add('request_unknown_type', {
        severity: 'error', entity: 'requests', legacyRef: legacyId, detail: { type },
      });
      continue;
    }

    const status = normalizeText(cell(row, ['Status'])) || 'Pending';
    const submittedAt = normalizeTimestamp(cell(row, ['DateSubmitted']), reg, 'requests', legacyId)
      || now;
    const dateStart = parseSheetDate(cell(row, ['DateStart']), { column: 'DateStart' });
    const dateEnd = parseSheetDate(cell(row, ['DateEnd']), { column: 'DateEnd' });
    const timeStart = parseSheetTime(cell(row, ['TimeStart']), { column: 'TimeStart' });
    const timeEnd = parseSheetTime(cell(row, ['TimeEnd']), { column: 'TimeEnd' });
    const reviewedAt = normalizeTimestamp(cell(row, ['ApprovedAt']), reg, 'requests', legacyId);
    reg.absorb([dateStart, dateEnd, timeStart, timeEnd], { entity: 'requests', legacyRef: legacyId });

    const colleagueLegacyId = normalizeText(cell(row, ['ColleagueID']));
    const counterpart = colleagueLegacyId
      ? (employeesByLegacy.get(colleagueLegacyId.toLowerCase())
        || employeesByNumber.get(String(colleagueLegacyId).toLowerCase()))
      : null;
    if (colleagueLegacyId && !counterpart) {
      reg.add('request_counterpart_unresolved', {
        severity: 'warning', entity: 'requests', legacyRef: legacyId, detail: { colleague: colleagueLegacyId },
      });
    }

    const id = `req_${legacyId.toLowerCase()}`;
    const attachment = normalizeText(cell(row, ['Attachment']));
    if (attachment) {
      if (attachment.startsWith('data:')) {
        // Old rows stored the whole document inline in the sheet cell.
        reg.add('request_attachment_inline_data_uri', {
          severity: 'error', entity: 'file_objects', legacyRef: legacyId,
          detail: { note: 'extract to a file, then reference it through the manifest' },
        });
      } else {
        driveReferences.push({
          legacy_drive_id: attachment,
          purpose: 'medical',
          source: `Requests.${legacyId}.Attachment`,
          link: { table: 'requests', row_id: id, column: 'attachment_file_id' },
          owner_user_ref: null,
          owner_employee_ref: employee.legacy_id,
          attendance_ref: null,
          request_ref: legacyId,
          asset_kind: null,
          work_date: dateStart.value,
        });
      }
    }

    requests.push({
      id,
      employee_id: employee.id,
      request_type: type,
      submitted_at: submittedAt,
      date_start: dateStart.value,
      date_end: dateEnd.value,
      time_start: validClock(timeStart.value),
      time_end: validClock(timeEnd.value),
      requested_shift_code: normalizeShiftCode(cell(row, ['ShiftCode'])),
      target_shift_code: normalizeShiftCode(cell(row, ['ShiftCode2'])),
      counterpart_employee_id: counterpart ? counterpart.id : null,
      counterpart_legacy_name: normalizeText(cell(row, ['ColleagueName'])),
      reason: normalizeText(cell(row, ['Reason'])),
      attachment_file_id: null,
      attachment_legacy_ref: attachment && !attachment.startsWith('data:') ? attachment : null,
      status: ['Pending', 'Approved', 'Rejected', 'Cancelled'].includes(status) ? status : 'Pending',
      reviewed_by_user_id: null,
      reviewed_at: reviewedAt,
      review_note: normalizeText(cell(row, ['Notes'])),
      legacy_id: legacyId,
      legacy_row_ref: rowRef(row),
      created_at: now,
      updated_at: now,
      version: 1,
    });

    // Effect mirror for anything the legacy sheet already applied.
    const effectType = REQUEST_EFFECT_BY_TYPE[type];
    const effectStatus = normalizeText(cell(row, ['EffectStatus']));
    const effectAppliedAt = normalizeTimestamp(cell(row, ['EffectAppliedAt']), reg, 'requests', legacyId);
    if (effectType && effectStatus === 'Applied') {
      const idempotencyKey = `legacy:${legacyId}:${effectType}`;
      effects.push({
        id: `rfe_${digest(idempotencyKey)}`,
        request_id: id,
        effect_type: effectType,
        status: 'applied',
        applied_at: effectAppliedAt,
        applied_by_user_id: null,
        before_snapshot_json: null,
        after_snapshot_json: null,
        idempotency_key: idempotencyKey,
        created_at: now,
        updated_at: now,
      });
    } else if (effectStatus === 'Failed') {
      reg.add('request_effect_failed_in_legacy', {
        severity: 'error', entity: 'request_effects', legacyRef: legacyId,
        detail: { type, note: 'legacy EffectStatus is Failed; decide whether to replay before cutover' },
      });
    } else if (effectStatus === 'Processing') {
      reg.add('request_effect_stuck_processing_in_legacy', {
        severity: 'error', entity: 'request_effects', legacyRef: legacyId,
        detail: { type, note: 'legacy saga never finished; must be resolved or explicitly reversed' },
      });
    }
  }

  return { requests, effects, drive_references: driveReferences };
}

function buildLeave(rows, { now, reg, employeesByLegacy, employeesByNumber }) {
  const balances = [];
  const ledger = [];
  const byKey = new Map();

  for (const row of rows || []) {
    const employeeLegacyId = normalizeText(cell(row, ['EmployeeID']));
    if (!employeeLegacyId) {
      reg.add('leave_balance_missing_employee_id', {
        severity: 'error', entity: 'leave_balances', legacyRef: rowRef(row),
      });
      continue;
    }
    const employee = employeesByLegacy.get(employeeLegacyId.toLowerCase())
      || employeesByNumber.get(String(employeeLegacyId).toLowerCase());
    if (!employee) {
      reg.add('leave_balance_employee_unresolved', {
        severity: 'error', entity: 'leave_balances', legacyRef: employeeLegacyId,
      });
      continue;
    }

    const yearRaw = parseSheetInteger(cell(row, ['Year']), { column: 'Year' });
    reg.absorb([yearRaw], { entity: 'leave_balances', legacyRef: employee.legacy_id });
    const year = yearRaw.value;
    if (!Number.isFinite(year) || year < 2000 || year > 2999) {
      reg.add('leave_balance_invalid_year', {
        severity: 'error', entity: 'leave_balances', legacyRef: employee.legacy_id, detail: { year: yearRaw.value },
      });
      continue;
    }

    const quota = parseSheetInteger(cell(row, ['Quota']), { column: 'Quota' });
    const used = parseSheetInteger(cell(row, ['Used']), { column: 'Used' });
    const adjusted = parseSheetInteger(cell(row, ['Adjusted']), { column: 'Adjusted' });
    reg.absorb([quota, used, adjusted], { entity: 'leave_balances', legacyRef: employee.legacy_id });

    const key = `${employee.id}${NUL}${year}`;
    if (byKey.has(key)) {
      // getLeaveBalanceRow_ appends without a lock, so duplicates are a real
      // possibility and every consumer then silently takes rows[0].
      reg.add('leave_balance_duplicate_employee_year', {
        severity: 'error', entity: 'leave_balances', legacyRef: employee.legacy_id,
        detail: {
          year,
          kept_quota: byKey.get(key).quota_days,
          kept_used: byKey.get(key).used_days,
          dropped_quota: quota.value,
          dropped_used: used.value,
          rule: 'first sheet row wins; human must confirm the intended values',
        },
      });
      continue;
    }

    const record = {
      id: `lbal_${digest(key)}`,
      employee_id: employee.id,
      balance_year: year,
      quota_days: quota.value ?? 0,
      used_days: used.value ?? 0,
      adjusted_days: adjusted.value ?? 0,
      legacy_row_ref: rowRef(row),
      created_at: now,
      updated_at: now,
    };
    byKey.set(key, record);
    balances.push(record);

    // Opening-balance ledger entry, so reconciliation can prove the
    // imported Used figure instead of taking it on faith.
    const idempotencyKey = `leave-opening:${employee.legacy_id}:${year}`;
    ledger.push({
      id: `lleg_${digest(idempotencyKey)}`,
      employee_id: employee.id,
      balance_year: year,
      entry_type: 'migration_opening',
      days_delta: record.used_days,
      quota_after: record.quota_days,
      used_after: record.used_days,
      request_id: null,
      request_effect_id: null,
      reason: 'opening balance imported from legacy LeaveBalance sheet',
      idempotency_key: idempotencyKey,
      actor_user_id: null,
      occurred_at: now,
      created_at: now,
    });
  }
  return { balances, ledger };
}

// ---------------------------------------------------------------------
// Payroll
// ---------------------------------------------------------------------

function buildPayroll(runRows, payslipRows, { now, reg, employeesByLegacy, employeesByNumber, registry }) {
  const runs = [];
  const payslips = [];
  const components = [];

  const runByLegacy = new Map();
  for (const row of runRows || []) {
    const legacyId = normalizeText(cell(row, ['PayrollID']));
    const period = parsePeriodKey(cell(row, ['Period']), { column: 'Period' });
    reg.absorb([period], { entity: 'payroll_runs', legacyRef: legacyId });
    if (!legacyId || !period.value) {
      reg.add('payroll_run_missing_id_or_period', {
        severity: 'error', entity: 'payroll_runs', legacyRef: legacyId || rowRef(row),
      });
      continue;
    }
    if (runByLegacy.has(legacyId.toLowerCase())) {
      reg.add('payroll_run_duplicate_id', { severity: 'error', entity: 'payroll_runs', legacyRef: legacyId });
      continue;
    }

    const status = normalizeText(cell(row, ['Status'])) || 'Draft';
    const employeeCount = parseSheetInteger(cell(row, ['EmployeeCount']), { column: 'EmployeeCount' });
    const totalAmount = parseSheetNumber(cell(row, ['TotalAmount']), { column: 'TotalAmount' });
    const importedAt = normalizeTimestamp(cell(row, ['ImportedAt']), reg, 'payroll_runs', legacyId) || now;
    reg.absorb([employeeCount, totalAmount], { entity: 'payroll_runs', legacyRef: legacyId });

    // revision disambiguates two legacy runs for the same period, which
    // importPayroll produces freely.
    const samePeriod = runs.filter((r) => r.period_key === period.value).length + 1;
    const record = {
      id: `pay_${legacyId.toLowerCase()}`,
      period_key: period.value,
      status: ['Draft', 'Published', 'Archived'].includes(status) ? status : 'Draft',
      imported_by_user_id: null,
      imported_by_label: normalizeText(cell(row, ['ImportedBy'])),
      imported_at: importedAt,
      employee_count: employeeCount.value ?? 0,
      gross_total_cents: 0,
      deductions_total_cents: 0,
      net_total_cents: 0,
      legacy_total_amount_cents: toCents(totalAmount.value ?? 0),
      source_file_name: null,
      source_file_hash: null,
      published_at: status === 'Published' ? importedAt : null,
      published_by_user_id: null,
      revision: samePeriod,
      legacy_id: legacyId,
      legacy_row_ref: rowRef(row),
      created_at: now,
      updated_at: now,
    };
    if (samePeriod > 1) {
      reg.add('payroll_duplicate_period_multiple_runs', {
        severity: 'warning', entity: 'payroll_runs', legacyRef: legacyId,
        detail: { period: period.value, revision: samePeriod, note: 'importPayroll has no duplicate detection' },
      });
    }
    runByLegacy.set(legacyId.toLowerCase(), record);
    runs.push(record);
  }

  const seenSlipKey = new Set();
  for (const row of payslipRows || []) {
    const legacyId = normalizeText(cell(row, ['PayslipID']));
    const runLegacyId = normalizeText(cell(row, ['PayrollID']));
    const employeeLegacyId = normalizeText(cell(row, ['EmployeeID']));
    const period = parsePeriodKey(cell(row, ['Period']), { column: 'Period' });

    if (!runLegacyId || !runByLegacy.has(runLegacyId.toLowerCase())) {
      reg.add('payslip_run_unresolved', {
        severity: 'error', entity: 'payslips', legacyRef: legacyId, detail: { payroll_id: runLegacyId },
      });
      continue;
    }
    const run = runByLegacy.get(runLegacyId.toLowerCase());

    const employee = employeeLegacyId
      ? (employeesByLegacy.get(employeeLegacyId.toLowerCase())
        || employeesByNumber.get(String(employeeLegacyId).toLowerCase()))
      : null;
    if (!employee) {
      reg.add('payslip_employee_unresolved', {
        severity: 'error', entity: 'payslips', legacyRef: legacyId, detail: { employee_id: employeeLegacyId },
      });
      continue;
    }

    const slipKey = `${run.id}${NUL}${employee.id}`;
    if (seenSlipKey.has(slipKey)) {
      // There is no uniqueness on (PayrollID, EmployeeID) in the sheet, so
      // duplicate payslips for one employee in one run are possible.
      reg.add('payslip_duplicate_employee_in_run', {
        severity: 'error', entity: 'payslips', legacyRef: legacyId,
        detail: { payroll_id: runLegacyId, employee_id: employee.legacy_id },
      });
      continue;
    }
    seenSlipKey.add(slipKey);

    if (period.value && period.value !== run.period_key) {
      reg.add('payslip_period_differs_from_run', {
        severity: 'warning', entity: 'payslips', legacyRef: legacyId,
        detail: { slip: period.value, run: run.period_key },
      });
    }

    const gross = parseSheetNumber(cell(row, ['Gross']), { column: 'Gross' });
    const deductions = parseSheetNumber(cell(row, ['Deductions']), { column: 'Deductions' });
    const net = parseSheetNumber(cell(row, ['Net']), { column: 'Net' });
    const workDays = parseSheetInteger(cell(row, ['JmlHariKerja']), { column: 'JmlHariKerja' });
    reg.absorb([gross, deductions, net, workDays], { entity: 'payslips', legacyRef: legacyId });

    const grossCents = toCents(gross.value ?? 0) ?? 0;
    const deductionsCents = toCents(deductions.value ?? 0) ?? 0;
    let netCents = toCents(net.value ?? 0);
    let netWasRecomputed = false;
    if (netCents === null) {
      netCents = grossCents - deductionsCents;
      netWasRecomputed = true;
      reg.add('payslip_net_recomputed', {
        severity: 'warning', entity: 'payslips', legacyRef: legacyId,
        detail: { note: 'legacy Net was unparsable (often Number() on a formatted string)' },
      });
    } else if (netCents !== grossCents - deductionsCents) {
      reg.add('payslip_net_disagrees_with_totals', {
        severity: 'warning', entity: 'payslips', legacyRef: legacyId,
        detail: {
          net_cents: netCents,
          gross_minus_deductions_cents: grossCents - deductionsCents,
          note: 'legacy stores both independently; kept verbatim and reported',
        },
      });
    }
    if (netWasRecomputed) {
      // nothing further to record; the exception above is the record
    }

    const bankTransfer = parseBankTransfer(cell(row, ['BankTransfer']));
    const status = normalizeText(cell(row, ['Status'])) || 'Draft';

    const slipId = `psl_${digest(slipKey)}`;
    payslips.push({
      id: slipId,
      payroll_run_id: run.id,
      employee_id: employee.id,
      period_key: run.period_key,
      gross_amount_cents: grossCents,
      deductions_amount_cents: deductionsCents,
      net_amount_cents: netCents,
      work_days: workDays.value,
      bank_transfer: bankTransfer.value,
      status: ['Draft', 'Published'].includes(status) ? status : 'Draft',
      pdf_file_id: null,
      legacy_id: legacyId,
      legacy_row_ref: rowRef(row),
      created_at: now,
      updated_at: now,
      version: 1,
    });

    run.gross_total_cents += grossCents;
    run.deductions_total_cents += deductionsCents;
    run.net_total_cents += netCents;

    for (const component of registry) {
      const raw = cell(row, [component.component_key]);
      if (raw === null) {
        reg.add('payslip_component_column_absent', {
          severity: 'info', entity: 'payslip_components', legacyRef: legacyId,
          detail: { component: component.component_key },
        });
        continue;
      }
      const amount = parseSheetNumber(raw, { column: component.component_key });
      reg.absorb([amount], { entity: 'payslip_components', legacyRef: `${legacyId}:${component.component_key}` });
      components.push({
        id: `psc_${digest(`${slipId}${NUL}${component.component_key}`)}`,
        payslip_id: slipId,
        component_key: component.component_key,
        component_label: component.component_label,
        component_type: component.component_type,
        amount_cents: toCents(amount.value ?? 0) ?? 0,
        sort_order: component.sort_order,
        legacy_column: component.component_key,
        created_at: now,
      });
    }
  }

  // Component-derived totals vs the stored Gross/Deductions. A mismatch is
  // a real finding, not noise: the PDF footer prints the component sum.
  for (const run of runs) {
    const slips = payslips.filter((s) => s.payroll_run_id === run.id);
    const income = sumComponents(components, slips.map((s) => s.id), 'income');
    const deduction = sumComponents(components, slips.map((s) => s.id), 'deduction');
    if (slips.length > 0 && income - deduction !== run.net_total_cents) {
      reg.add('payroll_component_net_differs_from_stored_net', {
        severity: 'warning', entity: 'payroll_runs', legacyRef: run.legacy_id,
        detail: {
          period: run.period_key,
          component_net_cents: income - deduction,
          stored_net_cents: run.net_total_cents,
          note: 'the PDF footer prints the component-derived take home, not the Net column',
        },
      });
    }
    if (slips.length > 0 && run.employee_count && run.employee_count !== slips.length) {
      reg.add('payroll_employee_count_mismatch', {
        severity: 'warning', entity: 'payroll_runs', legacyRef: run.legacy_id,
        detail: { sheet_employee_count: run.employee_count, payslip_rows: slips.length },
      });
    }
  }

  return { runs, payslips, components };
}

function sumComponents(components, payslipIds, type) {
  const ids = new Set(payslipIds);
  return components
    .filter((c) => ids.has(c.payslip_id) && c.component_type === type)
    .reduce((sum, c) => sum + c.amount_cents, 0);
}

// ---------------------------------------------------------------------
// Push, announcements, audit
// ---------------------------------------------------------------------

function buildPushSubscriptions(rows, { now, reg, employeesByLegacy }) {
  const out = [];
  const seen = new Set();

  for (const row of rows || []) {
    const endpoint = normalizeText(cell(row, ['Endpoint']));
    const employeeLegacyId = normalizeText(cell(row, ['EmployeeID']));
    const username = normalizeUsername(cell(row, ['Username']));

    if (!endpoint) {
      reg.add('push_subscription_missing_endpoint', {
        severity: 'error', entity: 'push_subscriptions', legacyRef: username,
      });
      continue;
    }
    if (!/^https:\/\//i.test(endpoint)) {
      reg.add('push_subscription_endpoint_not_https', {
        severity: 'error', entity: 'push_subscriptions', legacyRef: username,
        detail: { scheme: endpoint.slice(0, 12) },
      });
      continue;
    }
    const p256dh = normalizeText(cell(row, ['KeysP256dh']));
    const auth = normalizeText(cell(row, ['KeysAuth']));
    if (!p256dh || !auth) {
      reg.add('push_subscription_missing_keys', {
        severity: 'error', entity: 'push_subscriptions', legacyRef: username,
      });
      continue;
    }
    const hash = digest(endpoint);
    if (seen.has(hash)) {
      // savePushSubscription upserts on Endpoint but has no unique
      // constraint, so concurrent subscribes can both append.
      reg.add('push_subscription_duplicate_endpoint', {
        severity: 'warning', entity: 'push_subscriptions', legacyRef: username,
      });
      continue;
    }
    seen.add(hash);

    const employee = employeeLegacyId ? employeesByLegacy.get(employeeLegacyId.toLowerCase()) : null;
    if (employeeLegacyId && !employee) {
      reg.add('push_subscription_employee_unresolved', {
        severity: 'warning', entity: 'push_subscriptions', legacyRef: username,
        detail: { employee_id: employeeLegacyId },
      });
    }

    const createdAt = normalizeTimestamp(cell(row, ['CreatedAt']), reg, 'push_subscriptions', username);
    const lastUsedAt = normalizeTimestamp(cell(row, ['LastUsedAt']), reg, 'push_subscriptions', username);

    out.push({
      id: `psub_${hash}`,
      employee_id: employee ? employee.id : null,
      username,
      endpoint,
      endpoint_hash: hash,
      keys_p256dh: p256dh,
      keys_auth: auth,
      user_agent_bucket: null,
      is_active: 1,
      created_at: createdAt || now,
      last_used_at: lastUsedAt,
      expired_at: null,
      updated_at: now,
    });
  }
  return out;
}

function buildAnnouncements(annRows, readRows, { now, reg, employeesByLegacy }) {
  const announcements = [];
  const reads = [];
  const byId = new Map();
  const seen = new Set();

  for (const row of annRows || []) {
    const legacyId = normalizeText(cell(row, ['AnnouncementID']));
    const title = normalizeText(cell(row, ['Title']));
    if (!legacyId || !title) {
      reg.add('announcement_missing_id_or_title', {
        severity: 'error', entity: 'announcements', legacyRef: legacyId || rowRef(row),
      });
      continue;
    }
    if (seen.has(legacyId.toLowerCase())) {
      reg.add('announcement_duplicate_id', { severity: 'error', entity: 'announcements', legacyRef: legacyId });
      continue;
    }
    seen.add(legacyId.toLowerCase());

    const audience = normalizeAudience(cell(row, ['Audience']));
    reg.absorb([audience], { entity: 'announcements', legacyRef: legacyId });
    const expires = parseSheetDate(cell(row, ['ExpiresAt']), { column: 'ExpiresAt' });
    reg.absorb([expires], { entity: 'announcements', legacyRef: legacyId });

    const status = normalizeText(cell(row, ['Status'])) || 'Draft';
    const createdAt = normalizeTimestamp(cell(row, ['CreatedAt']), reg, 'announcements', legacyId) || now;
    const publishedAt = normalizeTimestamp(cell(row, ['PublishedAt']), reg, 'announcements', legacyId);

    const id = `ann_${legacyId.toLowerCase()}`;
    announcements.push({
      id,
      title,
      body_html: String(cell(row, ['BodyHtml']) ?? ''),
      author_user_id: null,
      author_name: normalizeText(cell(row, ['AuthorName', 'Author'])),
      audience_json: audience.value,
      expires_on: expires.value,
      status: ['Draft', 'Published', 'Archived'].includes(status) ? status : 'Draft',
      created_at: createdAt,
      published_at: publishedAt,
      legacy_id: legacyId,
      legacy_row_ref: rowRef(row),
      updated_at: now,
      version: 1,
    });
    byId.set(legacyId.toLowerCase(), id);
  }

  const seenReads = new Set();
  for (const row of readRows || []) {
    const annLegacy = normalizeText(cell(row, ['AnnouncementID']));
    const employeeLegacyId = normalizeText(cell(row, ['EmployeeID']));
    const announcementId = byId.get(String(annLegacy).toLowerCase());
    const employee = employeesByLegacy.get(String(employeeLegacyId).toLowerCase());

    if (!announcementId || !employee) {
      reg.add('announcement_read_unresolved_reference', {
        severity: 'warning', entity: 'announcement_reads', legacyRef: normalizeText(cell(row, ['ReadID'])),
        detail: { announcement_id: annLegacy, employee_id: employeeLegacyId },
      });
      continue;
    }
    const key = `${announcementId}${NUL}${employee.id}`;
    if (seenReads.has(key)) {
      reg.add('announcement_read_duplicate', {
        severity: 'warning', entity: 'announcement_reads',
        legacyRef: `${annLegacy}@${employeeLegacyId}`,
      });
      continue;
    }
    seenReads.add(key);

    const readAt = normalizeTimestamp(cell(row, ['ReadAt']), reg, 'announcement_reads', annLegacy) || now;
    reads.push({
      id: `ard_${digest(key)}`,
      announcement_id: announcementId,
      employee_id: employee.id,
      read_at: readAt,
      created_at: now,
    });
  }

  return { announcements, reads };
}

function buildAudit(rows, { now, reg }) {
  const out = [];
  const seen = new Set();

  for (const row of rows || []) {
    const legacyId = normalizeText(cell(row, ['LogID']));
    if (!legacyId) {
      reg.add('audit_missing_id', { severity: 'warning', entity: 'audit_events', legacyRef: rowRef(row) });
      continue;
    }
    if (seen.has(legacyId.toLowerCase())) {
      reg.add('audit_duplicate_id', { severity: 'error', entity: 'audit_events', legacyRef: legacyId });
      continue;
    }
    seen.add(legacyId.toLowerCase());

    const action = normalizeText(cell(row, ['Action']));
    if (!action) {
      reg.add('audit_missing_action', { severity: 'warning', entity: 'audit_events', legacyRef: legacyId });
      continue;
    }
    const target = normalizeText(cell(row, ['Target']));
    if (target && target.length > 500) {
      reg.add('audit_target_truncated', {
        severity: 'info', entity: 'audit_events', legacyRef: legacyId,
        detail: { original_length: target.length, note: 'legacy Target is unbounded free text, sometimes JSON' },
      });
    }

    const occurredAt = normalizeTimestamp(cell(row, ['Timestamp']), reg, 'audit_events', legacyId) || now;
    out.push({
      id: `aud_${legacyId.toLowerCase()}`,
      occurred_at: occurredAt,
      actor_user_id: null,
      actor_label: normalizeText(cell(row, ['Actor'])),
      actor_role: normalizeText(cell(row, ['Role'])),
      action,
      target_type: null,
      target_id: null,
      request_id: null,
      summary: target ? target.slice(0, 500) : null,
      metadata_json: null,
      created_at: now,
      legacy_id: legacyId,
    });
  }
  return out;
}

// ---------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------

function collectPhotoReferences(row, column, purpose, out, reg) {
  const value = normalizeText(row ? row[column] : null);
  if (!value) return;
  if (value.startsWith('data:')) {
    reg.add('inline_data_uri_photo_reference', {
      severity: 'error', entity: 'file_objects', legacyRef: column,
      detail: { note: 'legacy row stored image bytes inside the sheet cell' },
    });
    return;
  }
  out.push({ legacy_drive_id: value, purpose, source: column });
}

/**
 * Record one Drive file reference together with the D1 row it belongs to,
 * so the import can populate checkin_file_id / profile_file_id /
 * attachment_file_id after the manifest has assigned object keys.
 */
function pushDriveReference(out, {
  driveId, purpose, source, link, ownerUserRef, ownerEmployeeRef,
  attendanceRef, requestRef, assetKind, workDate,
}) {
  if (!driveId) return;
  if (String(driveId).startsWith('data:')) return; // handled by the caller as an exception
  out.push({
    legacy_drive_id: String(driveId),
    purpose,
    source,
    link: link || null,
    owner_user_ref: ownerUserRef || null,
    owner_employee_ref: ownerEmployeeRef || null,
    attendance_ref: attendanceRef || null,
    request_ref: requestRef || null,
    asset_kind: assetKind || null,
    work_date: workDate || null,
  });
}

function resolveEmployee(value, byLegacy, byNumber) {
  const legacy = byLegacy.get(String(value).toLowerCase());
  if (legacy) return legacy;
  return byNumber.get(String(value).toLowerCase()) || null;
}

function rowRef(row) {
  if (!row || row.__row === undefined) return null;
  return `row:${row.__row}`;
}

/**
 * A business-local clock plus a business date, expressed as a UTC instant.
 * Returns null for a missing or unparseable time.
 */
function toUtcInstant(workDate, clockTime) {
  if (!workDate || !validClock(clockTime)) return null;
  const ms = Date.parse(`${workDate}T00:00:00Z`) - 480 * 60_000;
  const [h, m] = clockTime.split(':').map(Number);
  return new Date(ms + (h * 3600 + m * 60) * 1000).toISOString();
}

function addDays(dateStr, days) {
  return new Date(Date.parse(`${dateStr}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

function validClock(value) {
  return typeof value === 'string' && /^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(value) ? value : null;
}

/**
 * Legacy operational timestamps are UTC ISO strings, but they may also
 * arrive as Sheets Date cells or plain text. Anything unrecognised is kept
 * as text only if it is already an ISO instant; otherwise it is dropped and
 * reported, because inventing a timestamp would corrupt ordering.
 */
function normalizeTimestamp(value, reg, entity, legacyRef) {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      reg.add('unparsable_timestamp', { severity: 'warning', entity, legacyRef });
      return null;
    }
    return value.toISOString();
  }
  const text = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}T/.test(text)) {
    const parsed = Date.parse(text);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(text)) {
    const parsed = Date.parse(text.replace(' ', 'T') + 'Z');
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  reg.add('unparsable_timestamp', {
    severity: 'warning', entity, legacyRef, detail: { raw: String(value).slice(0, 40) },
  });
  return null;
}

export { ATTENDANCE_STATUSES, REQUEST_TYPES, PAYSLIP_TOTAL_COLUMNS, SHEET_HEADERS, parseTime };
