/**
 * Shared test helpers.
 *
 * Tests run against a real SQLite file with the real migration files
 * applied, not against a mock, so a schema regression fails here rather
 * than in staging.
 */

import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { applyMigrations, openDatabase } from '../../../ops/data-migration/src/lib/sqlite.mjs';
import { ExceptionRegister } from '../../../ops/data-migration/src/lib/exceptions.mjs';
import { buildDataset } from '../../../ops/data-migration/src/transform.mjs';
import { buildManifest } from '../../../ops/data-migration/src/manifest.mjs';
import { importDataset } from '../../../ops/data-migration/src/import.mjs';
import { readSheetExport } from '../../../ops/data-migration/src/lib/csv.mjs';

const here = dirname(fileURLToPath(import.meta.url));

// here = apps/api/tests, so three levels up is the repository root.
export const REPO_ROOT = resolve(here, '..', '..', '..');
export const CLEAN_FIXTURE_DIR = join(REPO_ROOT, 'packages', 'test-fixtures', 'google-export');
export const ANOMALY_FIXTURE_DIR = join(REPO_ROOT, 'packages', 'test-fixtures', 'anomaly-export');

export const FIXED_NOW = '2026-10-07T08:00:00.000Z';

const SHEETS = [
  'Departments', 'Positions', 'ShiftMaster', 'Employees', 'Users', 'Settings',
  'Roster', 'RosterArchive', 'RosterMeta', 'Attendance', 'Requests',
  'LeaveBalance', 'PayrollHistory', 'Payslips', 'AuditLog',
  'PushSubscriptions', 'Announcements', 'AnnouncementReads',
];

const created = [];

export function cleanupTempDirs() {
  while (created.length > 0) {
    const dir = created.pop();
    // Best effort: on Windows an unclosed handle makes the removal fail, and
    // a leftover temp directory must not fail the suite.
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      // ignored
    }
  }
}

export function tempDir(prefix = 'feast-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  created.push(dir);
  return dir;
}

/** A fresh empty database with every migration applied. */
export function freshDatabase() {
  const dir = tempDir();
  const db = openDatabase(join(dir, 'test.sqlite'));
  applyMigrations(db);
  return db;
}

/** Read a fixture export directory into the raw shape the CLI produces. */
export function loadFixture(dir = CLEAN_FIXTURE_DIR) {
  const raw = {};
  for (const sheet of SHEETS) {
    const path = join(dir, `${sheet}.json`);
    if (!existsSync(path)) continue;
    raw[sheet] = readSheetExport(readFileSync(path, 'utf8'), { sheetName: sheet }).rows;
  }
  return raw;
}

/** transform + manifest for a fixture directory. */
export function prepareDataset(dir = CLEAN_FIXTURE_DIR, { bucket = 'feast-files-test' } = {}) {
  const register = new ExceptionRegister();
  const dataset = buildDataset(loadFixture(dir), {
    now: FIXED_NOW,
    exceptions: register,
  });

  const inventoryPath = join(dir, 'drive-inventory.json');
  const inventory = existsSync(inventoryPath)
    ? JSON.parse(readFileSync(inventoryPath, 'utf8'))
    : [];

  // Merge the operator inventory into the references the export yielded,
  // mirroring what cli.mjs prepare() does.
  const byDriveId = new Map();
  for (const row of inventory) {
    const id = String(row.legacy_drive_id || '').trim();
    if (id) byDriveId.set(id, { ...(byDriveId.get(id) || {}), ...row, legacy_drive_id: id });
  }
  for (const ref of dataset.drive_references) {
    const existing = byDriveId.get(ref.legacy_drive_id);
    byDriveId.set(ref.legacy_drive_id, existing
      ? { ...ref, ...existing, link: existing.link || ref.link }
      : ref);
  }

  const manifest = buildManifest([...byDriveId.values()], { bucket, exceptions: register });
  dataset.manifest_rows = manifest.rows;
  dataset.meta.manifest = manifest.stats;
  return { dataset, manifest, register };
}

/** Import a prepared dataset. Pass a database to import twice into one. */
export function importFixture(dir = CLEAN_FIXTURE_DIR, { database = null, force = false } = {}) {
  const db = database || freshDatabase();
  const { dataset, manifest, register } = prepareDataset(dir);
  const result = importDataset(db, dataset, { register, force });
  return { db, dataset, manifest, register, result };
}

/** Totals used to prove an import changed nothing. */
export function totalsSnapshot(db) {
  const one = (sql) => db.prepare(sql).get();
  return {
    departments: one('SELECT COUNT(*) AS n FROM departments').n,
    positions: one('SELECT COUNT(*) AS n FROM positions').n,
    shifts: one('SELECT COUNT(*) AS n FROM shifts').n,
    employees: one('SELECT COUNT(*) AS n FROM employees').n,
    users: one('SELECT COUNT(*) AS n FROM users').n,
    auth_credentials: one('SELECT COUNT(*) AS n FROM auth_credentials').n,
    roster_entries: one('SELECT COUNT(*) AS n FROM roster_entries').n,
    attendance_records: one('SELECT COUNT(*) AS n FROM attendance_records').n,
    requests: one('SELECT COUNT(*) AS n FROM requests').n,
    leave_balances: one('SELECT COUNT(*) AS n FROM leave_balances').n,
    payroll_runs: one('SELECT COUNT(*) AS n FROM payroll_runs').n,
    payslips: one('SELECT COUNT(*) AS n FROM payslips').n,
    payslip_components: one('SELECT COUNT(*) AS n FROM payslip_components').n,
    file_objects: one('SELECT COUNT(*) AS n FROM file_objects').n,
    active_file_objects: one("SELECT COUNT(*) AS n FROM file_objects WHERE state = 'active'").n,
    audit_events: one('SELECT COUNT(*) AS n FROM audit_events').n,
    migration_runs: one('SELECT COUNT(*) AS n FROM migration_runs').n,
    net_total_cents: one('SELECT SUM(net_total_cents) AS v FROM payroll_runs').v,
    gross_total_cents: one('SELECT SUM(gross_total_cents) AS v FROM payroll_runs').v,
    leave_used_days: one('SELECT SUM(used_days) AS v FROM leave_balances').v,
    leave_ledger_days: one('SELECT SUM(days_delta) AS v FROM leave_ledger').v,
  };
}
