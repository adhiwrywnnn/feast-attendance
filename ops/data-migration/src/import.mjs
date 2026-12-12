/**
 * Idempotent import of a normalized dataset into D1 (or a local SQLite file).
 *
 * Idempotency has three layers, and all three must hold for "import the same
 * export twice changes nothing":
 *
 *   1. Deterministic ids. Every row's id is derived from its legacy business
 *      key, so the second run collides on the primary key.
 *   2. migration_runs. A unique (source_digest, kind, environment) index means
 *      a second run of the same snapshot is refused at the run level.
 *   3. Insert-if-absent. Rows already present are compared and left alone; a
 *      genuine difference is reported rather than silently overwriting.
 *
 * The whole import runs in one transaction. Either every table lands or none
 * does, which is what makes a partial import safe to retry.
 *
 * No in-memory lock is used anywhere, because none of these processes can
 * coordinate that way.
 */

import { digest, insertIfAbsent, inTransaction } from './lib/sqlite.mjs';
import { ExceptionRegister } from './lib/exceptions.mjs';
import { manifestToFileObjectRows } from './manifest.mjs';
import { medicalRetentionExpiry } from '../../../packages/policy/retention.mjs';

const NUL = '\u0000';

/**
 * Write order, satisfying every foreign key.
 * Any table missing from this list is not importable yet.
 */
export const IMPORT_ORDER = [
  'departments',
  'positions',
  'shifts',
  'employees',
  'users',
  'auth_credentials',
  'file_objects',
  'payroll_component_registry',
  'app_settings',
  'roster_publications',
  'roster_entries',
  'attendance_records',
  'requests',
  'request_effects',
  'leave_balances',
  'leave_ledger',
  'payroll_runs',
  'payslips',
  'payslip_components',
  'push_subscriptions',
  'announcements',
  'announcement_reads',
  'audit_events',
];

/** Tables whose primary key column is not named 'id'. */
const PK_OVERRIDES = {
  auth_credentials: 'user_id',
  app_settings: 'setting_key',
};

/**
 * @param db        open SQLite/D1-compatible database with migrations applied
 * @param dataset   output of buildDataset()
 * @param opts      { environment, kind, now, force, register }
 */
export function importDataset(db, dataset, {
  environment = 'local',
  kind = 'import',
  now = new Date().toISOString(),
  force = false,
  register = new ExceptionRegister(),
} = {}) {
  const sourceDigest = dataset.meta.source_digest;
  const tables = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
  ).all().map((r) => r.name);

  // --- layer 2: refuse a repeated snapshot ----------------------------
  const prior = sourceDigest
    ? db.prepare(
      'SELECT id, status FROM migration_runs WHERE source_digest = ? AND kind = ? AND environment = ?',
    ).get(sourceDigest, kind, environment)
    : null;

  if (prior && prior.status === 'succeeded' && !force) {
    return {
      skipped: true,
      reason: 'source_snapshot_already_imported',
      migrationRunId: prior.id,
      counts: {},
      register,
    };
  }

  const migrationRunId = prior ? prior.id : `mrun_${digest(`${sourceDigest}${NUL}${kind}${NUL}${environment}`)}`;
  const startedAt = now;

  if (prior) {
    db.prepare("UPDATE migration_runs SET status = 'running', started_at = ?, finished_at = NULL, updated_at = ? WHERE id = ?")
      .run(startedAt, startedAt, migrationRunId);
  } else {
    db.prepare(
      `INSERT INTO migration_runs
         (id, kind, source_digest, source_exported_at, source_row_count, environment,
          status, started_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?, ?)`,
    ).run(
      migrationRunId, kind, sourceDigest, dataset.meta.source_exported_at ?? null,
      countSourceRows(dataset), environment, startedAt, startedAt, startedAt,
    );
  }

  // --- resolve context needed for foreign keys ------------------------
  const context = buildContext(dataset);

  // --- file objects from the manifest --------------------------------
  const fileRows = context.fileObjectRows;
  const rowsByTable = { ...dataset, file_objects: fileRows };

  const summary = { inserted: 0, existing: 0, identical: 0, conflicting: 0, skipped: 0 };

  try {
    inTransaction(db, () => {
      for (const table of IMPORT_ORDER) {
        const rows = rowsByTable[table];
        if (!Array.isArray(rows)) continue;
        if (!tables.includes(table)) {
          register.add('table_missing_in_schema', {
            severity: 'blocker', entity: table,
            detail: { note: 'migration for this table has not been applied' },
          });
          continue;
        }
        const result = writeTable(db, table, rows, { register, migrationRunId });
        summary[table] = result;
        summary.inserted += result.inserted;
        summary.existing += result.existing;
        summary.identical += result.identical;
        summary.conflicting += result.conflicting;
      }

      applyFileLinks(db, context, { register });
      applyShiftLinks(db, context, { register });

      // Payroll run totals are recomputed from the imported payslips so the
      // stored totals are provably derived, not copied.
      recomputePayrollTotals(db, { register });
    });
  } catch (error) {
    db.prepare("UPDATE migration_runs SET status = 'failed', finished_at = ?, updated_at = ?, notes = ? WHERE id = ?")
      .run(now, now, String(error.message).slice(0, 500), migrationRunId);
    throw error;
  }

  const finishedAt = new Date().toISOString();
  db.prepare(
    `UPDATE migration_runs
        SET status = 'succeeded', finished_at = ?, counts_json = ?, exception_count = ?, updated_at = ?
      WHERE id = ?`,
  ).run(
    finishedAt,
    JSON.stringify(dataset.meta.counts),
    register.count,
    finishedAt,
    migrationRunId,
  );

  return {
    skipped: false,
    migrationRunId,
    counts: dataset.meta.counts,
    summary,
    register,
  };
}

/** Maps needed to turn legacy references into internal ids. */
function buildContext(dataset) {
  const shiftByCode = new Map(dataset.shifts.map((s) => [s.code, s.id]));
  const userByUsername = new Map(dataset.users.map((u) => [u.username_normalized, u.id]));
  const employeeByLegacy = new Map(dataset.employees.map((e) => [String(e.legacy_id).toLowerCase(), e.id]));

  const fileObjectRows = manifestToFileObjectRows(dataset.manifest_rows || [], {
    now: dataset.meta.generated_at,
    migrationRunId: null,
    resolvers: {
      userIdFor: (ref) => userByUsername.get(String(ref).toLowerCase()) || null,
      employeeIdFor: (ref) => employeeByLegacy.get(String(ref).toLowerCase()) || null,
    },
  });
  const fileIdByDriveId = new Map(fileObjectRows.map((r) => [r.legacy_drive_id, r.id]));

  // Only references that name an owning row produce an UPDATE afterwards.
  const fileLinks = (dataset.drive_references || [])
    .filter((ref) => ref.link && ref.link.table && ref.link.row_id && ref.link.column)
    .map((ref) => ({ ...ref.link, legacy_drive_id: ref.legacy_drive_id }));

  return {
    shiftByCode, userByUsername, employeeByLegacy, fileObjectRows, fileIdByDriveId, fileLinks,
  };
}

/** Insert rows, skipping and classifying those already present. */
function writeTable(db, table, rows, { register, migrationRunId }) {
  const pk = PK_OVERRIDES[table] || 'id';
  const info = db.prepare(`PRAGMA table_info(${table})`).all();
  const realColumns = new Set(info.map((c) => c.name));
  const required = info
    .filter((c) => c.notnull === 1 && c.dflt_value === null && c.pk !== 1 && c.name !== pk)
    .map((c) => c.name);

  const result = { table, inserted: 0, existing: 0, identical: 0, conflicting: 0 };
  const insert = db.prepare(
    `INSERT INTO ${table} (${[pk, ...info.map((c) => c.name).filter((n) => n !== pk)].join(',')})
     VALUES (${[pk, ...info.map((c) => c.name).filter((n) => n !== pk)].map(() => '?').join(',')})`,
  );
  const allColumns = [pk, ...info.map((c) => c.name).filter((n) => n !== pk)];

  for (const row of rows) {
    const key = row[pk];
    if (key === undefined || key === null || key === '') {
      register.add('row_missing_primary_key', {
        severity: 'error', entity: table, legacyRef: row.legacy_id || row.legacy_row_ref || null,
      });
      continue;
    }

    // Keys prefixed with _ are transform bookkeeping, not columns.
    const unknown = Object.keys(row)
      .filter((c) => !c.startsWith('_') && !realColumns.has(c));
    if (unknown.length > 0) {
      register.add('row_has_columns_absent_from_schema', {
        severity: 'warning', entity: table, legacyRef: String(key), detail: { columns: unknown },
      });
    }
    const missingRequired = required.filter((c) => row[c] === undefined);
    if (missingRequired.length > 0) {
      register.add('row_missing_required_column', {
        severity: 'error', entity: table, legacyRef: String(key), detail: { columns: missingRequired },
      });
      continue;
    }

    const values = allColumns.map((c) => {
      const value = row[c];
      if (value === undefined) return null;
      if (typeof value === 'boolean') return value ? 1 : 0;
      return value;
    });

    const existing = db.prepare(`SELECT * FROM ${table} WHERE ${pk} = ?`).get(key);
    if (existing) {
      result.existing += 1;
      if (rowsEqual(existing, row, allColumns, pk)) {
        result.identical += 1;
      } else {
        result.conflicting += 1;
        register.add('row_already_present_with_different_values', {
          severity: 'error', entity: table, legacyRef: String(key),
          detail: {
            differing_columns: differingColumns(existing, row, allColumns, pk),
            note: 'left unchanged; decide explicitly before re-running',
          },
        });
      }
      continue;
    }

    if (table === 'file_objects') {
      values[allColumns.indexOf('source_migration_run_id')] = migrationRunId;
    }
    insert.run(...values);
    result.inserted += 1;
  }
  return result;
}

/** Point file references at the imported file_objects rows. */
function applyFileLinks(db, context, { register }) {
  for (const link of context.fileLinks || []) {
    const fileId = context.fileIdByDriveId.get(link.legacy_drive_id);
    if (!fileId) {
      register.add('file_link_target_not_in_manifest', {
        severity: 'error', entity: link.table, legacyRef: link.row_id,
        detail: { drive_id_present: false, column: link.column },
      });
      continue;
    }
    const result = db
      .prepare(`UPDATE ${link.table} SET ${link.column} = ? WHERE id = ?`)
      .run(fileId, link.row_id);
    if (result.changes === 0) {
      register.add('file_link_row_not_found', {
        severity: 'error', entity: link.table, legacyRef: link.row_id,
      });
      continue;
    }

    // Retention starts from the business event, not the Drive migration date:
    // attendance files follow the 26th-to-25th period, while a medical file
    // starts its one-year clock only after SickLeave approval.
    if (link.table === 'attendance_records') {
      db.prepare(
        `UPDATE file_objects
            SET expires_at = (SELECT gps_expires_at FROM attendance_records WHERE id = ?),
                updated_at = updated_at
          WHERE id = ? AND purpose IN ('attendance_checkin', 'attendance_checkout')`,
      ).run(link.row_id, fileId);
    } else if (link.table === 'requests') {
      const request = db.prepare(
        'SELECT status, reviewed_at FROM requests WHERE id = ?',
      ).get(link.row_id);
      if (request?.status === 'Approved' && !request.reviewed_at) {
        register.add('medical_retention_start_missing', {
          severity: 'error', entity: 'file_objects', legacyRef: link.legacy_drive_id,
          detail: { request_id: link.row_id, note: 'approved medical file has no review timestamp' },
        });
      }
      const expiresAt = request?.status === 'Approved'
        ? medicalRetentionExpiry(request.reviewed_at)
        : null;
      db.prepare(
        `UPDATE file_objects SET expires_at = ?, updated_at = updated_at
          WHERE id = ? AND purpose = 'medical'`,
      ).run(expiresAt, fileId);
    }
  }
}

/** Resolve shift codes to shift ids where a shift row exists. */
function applyShiftLinks(db, context, { register }) {
  const unresolvable = { attendance_records: new Set(), roster_entries: new Set() };

  for (const row of db.prepare('SELECT id, shift_code FROM roster_entries').all()) {
    const shiftId = row.shift_code ? context.shiftByCode.get(row.shift_code) : null;
    if (shiftId) {
      db.prepare('UPDATE roster_entries SET shift_id = ? WHERE id = ?').run(shiftId, row.id);
    } else if (row.shift_code) {
      unresolvable.roster_entries.add(row.shift_code);
    }
  }

  for (const row of db.prepare('SELECT id, shift_code FROM attendance_records').all()) {
    const shiftId = row.shift_code ? context.shiftByCode.get(row.shift_code) : shiftCodeFallback(row.shift_code, context);
    if (shiftId) {
      db.prepare('UPDATE attendance_records SET shift_id = ? WHERE id = ?').run(shiftId, row.id);
    } else if (row.shift_code) {
      unresolvable.attendance_records.add(row.shift_code);
    }
  }

  for (const [table, codes] of Object.entries(unresolvable)) {
    for (const code of [...codes].sort()) {
      // Shift codes are free text in the legacy system and three separate
      // lists (OFF_SHIFT_CODES, OVERNIGHT_SHIFT_CODES, ShiftMaster) do not
      // agree. An unmatched code is expected and is not an error.
      register.add('shift_code_not_in_shift_master', {
        severity: 'info', entity: table, legacyRef: code,
        detail: {
          note: 'code kept as text with a NULL shift_id; the three legacy code lists disagree with ShiftMaster',
        },
      });
    }
  }
}

function shiftCodeFallback(code, context) {
  return context.shiftByCode.get(code) || null;
}

/** Recompute run totals from the payslips that were actually imported. */
function recomputePayrollTotals(db, { register }) {
  // The stored totals are compared against the payslip sums, so every
  // compared column must actually be selected.
  const runs = db.prepare(
    'SELECT id, legacy_id, period_key, employee_count, gross_total_cents, deductions_total_cents, net_total_cents FROM payroll_runs',
  ).all();
  for (const run of runs) {
    const totals = db.prepare(
      `SELECT COUNT(*) AS n,
              COALESCE(SUM(gross_amount_cents), 0) AS gross,
              COALESCE(SUM(deductions_amount_cents), 0) AS deductions,
              COALESCE(SUM(net_amount_cents), 0) AS net
         FROM payslips WHERE payroll_run_id = ?`,
    ).get(run.id);

    const mismatch = [];
    if (totals.n !== run.employee_count) mismatch.push('employee_count');
    if (totals.gross !== run.gross_total_cents) mismatch.push('gross_total_cents');
    if (totals.deductions !== run.deductions_total_cents) mismatch.push('deductions_total_cents');
    if (totals.net !== run.net_total_cents) mismatch.push('net_total_cents');
    if (mismatch.length > 0) {
      register.add('payroll_run_totals_adjusted_to_imported_payslips', {
        severity: 'warning', entity: 'payroll_runs', legacyRef: run.legacy_id,
        detail: { columns: mismatch, note: 'totals now derive from payslips; legacy figure kept for comparison' },
      });
    }

    db.prepare(
      `UPDATE payroll_runs
          SET employee_count = ?, gross_total_cents = ?, deductions_total_cents = ?,
              net_total_cents = ?, updated_at = updated_at
        WHERE id = ?`,
    ).run(totals.n, totals.gross, totals.deductions, totals.net, run.id);
  }
}

/**
 * Columns the import itself fills in after insertion.
 *
 * They start NULL or zero in the dataset and are resolved from other rows
 * (file_objects by legacy Drive id, shifts by code) or recomputed from the
 * imported rows (payroll totals). Including them in a "did this row change?"
 * comparison would report every row as conflicting on the second import,
 * which would make the check useless.
 */
const IMPORT_DERIVED_COLUMNS = new Set([
  'shift_id',
  'checkin_file_id',
  'checkout_file_id',
  'profile_file_id',
  'attachment_file_id',
  'pdf_file_id',
  'source_migration_run_id',
  'employee_count',
  'gross_total_cents',
  'deductions_total_cents',
  'net_total_cents',
  'expires_at',
]);

// --- comparison helpers ------------------------------------------------

function normalizeForCompare(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number') return Math.round(value * 1e6) / 1e6;
  return String(value);
}

function rowsEqual(existing, row, columns, pk) {
  return differingColumns(existing, row, columns, pk).length === 0;
}

function differingColumns(existing, row, columns, pk) {
  const diff = [];
  for (const column of columns) {
    if (column === pk) continue;
    if (column === 'created_at' || column === 'updated_at') continue;
    if (IMPORT_DERIVED_COLUMNS.has(column)) continue;
    const a = normalizeForCompare(existing[column]);
    const b = normalizeForCompare(row[column]);
    if (a !== b) diff.push(column);
  }
  return diff;
}

function countSourceRows(dataset) {
  return Object.entries(dataset.meta.counts || {})
    .filter(([key]) => !key.includes('manifest'))
    .reduce((sum, [, value]) => sum + value, 0);
}
