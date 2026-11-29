/**
 * Import tests.
 *
 * The load-bearing property: importing the same export twice must not
 * duplicate anything and must not change a total that is already correct.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { importDataset } from '../../../../ops/data-migration/src/import.mjs';
import { ExceptionRegister } from '../../../../ops/data-migration/src/lib/exceptions.mjs';
import {
  freshDatabase, cleanupTempDirs, prepareDataset, importFixture,
  totalsSnapshot, CLEAN_FIXTURE_DIR, ANOMALY_FIXTURE_DIR, FIXED_NOW,
} from '../helpers.mjs';

test.after(cleanupTempDirs);

test('a clean fixture imports with no error or blocker exceptions', () => {
  const { db, register, result } = importFixture(CLEAN_FIXTURE_DIR);
  assert.equal(result.skipped, false);
  const blocking = register.entries.filter((e) => e.severity === 'error' || e.severity === 'blocker');
  assert.deepEqual(blocking.map((e) => `${e.code}@${e.entity}`), []);
  db.close();
});

test('importing the same dataset twice creates no duplicates and no new totals', () => {
  const db = freshDatabase();

  const first = importFixture(CLEAN_FIXTURE_DIR, { database: db });
  assert.equal(first.result.skipped, false);
  const afterFirst = totalsSnapshot(db);

  // Second run of the identical snapshot.
  const second = importFixture(CLEAN_FIXTURE_DIR, { database: db });
  assert.equal(second.result.skipped, true, 'the run-level dedupe refuses the repeat');
  assert.equal(second.result.reason, 'source_snapshot_already_imported');
  assert.equal(second.result.migrationRunId, first.result.migrationRunId);

  const afterSecond = totalsSnapshot(db);
  assert.deepEqual(afterSecond, afterFirst);
  db.close();
});

test('a third import with force still does not duplicate rows', () => {
  const db = freshDatabase();
  importFixture(CLEAN_FIXTURE_DIR, { database: db });
  const afterFirst = totalsSnapshot(db);

  const forced = importFixture(CLEAN_FIXTURE_DIR, { database: db, force: true });
  assert.equal(forced.result.skipped, false, 'force re-runs the import');
  const afterForced = totalsSnapshot(db);

  assert.equal(afterForced.employees, afterFirst.employees);
  assert.equal(afterForced.attendance_records, afterFirst.attendance_records);
  assert.equal(afterForced.roster_entries, afterFirst.roster_entries);
  assert.equal(afterForced.payslips, afterFirst.payslips);
  assert.equal(afterForced.file_objects, afterFirst.file_objects);
  assert.equal(afterForced.net_total_cents, afterFirst.net_total_cents);
  assert.equal(afterForced.gross_total_cents, afterFirst.gross_total_cents);
  assert.equal(afterForced.leave_used_days, afterFirst.leave_used_days);
  assert.equal(afterForced.migration_runs, 1, 'force reuses the same migration run row');
  db.close();
});

test('a row whose content changed is reported, not silently overwritten', () => {
  const db = freshDatabase();
  importFixture(CLEAN_FIXTURE_DIR, { database: db });

  // Change one employee's name in the target, then re-import the original.
  db.exec("UPDATE employees SET full_name = 'Changed By Hand' WHERE legacy_id = 'EMP-A1B2C3D4'");

  const register = new ExceptionRegister();
  const { dataset } = prepareDataset(CLEAN_FIXTURE_DIR);
  const result = importDataset(db, dataset, { register, force: true, now: FIXED_NOW });

  const conflicts = register.byCode('row_already_present_with_different_values');
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].entity, 'employees');
  assert.deepEqual(conflicts[0].detail.differing_columns, ['full_name']);
  assert.equal(
    db.prepare("SELECT full_name FROM employees WHERE legacy_id = 'EMP-A1B2C3D4'").get().full_name,
    'Changed By Hand',
    'the local edit survives; the import does not overwrite it',
  );
  assert.equal(result.summary.conflicting, 1);
  db.close();
});

test('a second, different snapshot is a new migration run', () => {
  const db = freshDatabase();
  const first = importFixture(CLEAN_FIXTURE_DIR, { database: db });
  const second = importFixture(ANOMALY_FIXTURE_DIR, { database: db });

  assert.equal(second.result.skipped, false);
  assert.notEqual(second.result.migrationRunId, first.result.migrationRunId);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM migration_runs').get().n, 2);
  db.close();
});

test('no file object is created in the active state', () => {
  const { db } = importFixture(CLEAN_FIXTURE_DIR);
  const active = db.prepare("SELECT COUNT(*) AS n FROM file_objects WHERE state = 'active'").get().n;
  assert.equal(active, 0, 'activation waits for a verified transfer');
  const states = db.prepare('SELECT DISTINCT state FROM file_objects').all().map((r) => r.state);
  assert.deepEqual(states, ['pending_upload']);
  db.close();
});

test('Drive references are resolved onto their owning rows', () => {
  const { db } = importFixture(CLEAN_FIXTURE_DIR);

  // A selfie reference becomes attendance_records.checkin_file_id.
  const linked = db.prepare(`
    SELECT a.legacy_id, f.object_key, f.legacy_drive_id, f.state
      FROM attendance_records a JOIN file_objects f ON f.id = a.checkin_file_id
     WHERE a.legacy_id = 'ATT-00000001'`).get();
  assert.ok(linked, 'check-in selfie is linked');
  assert.equal(linked.legacy_drive_id, 'DRIVE-SYNTHETIC-SELFIE-0001');
  assert.equal(linked.state, 'pending_upload');
  assert.match(linked.object_key, /^attendance\/2026\/09\/EMP-A1B2C3D4\/ATT-00000001\/checkin\.jpg$/);

  // A profile photo becomes users.profile_file_id.
  const profile = db.prepare(`
    SELECT u.username_normalized, f.object_key
      FROM users u JOIN file_objects f ON f.id = u.profile_file_id
     WHERE u.username_normalized = 'admin'`).get();
  assert.ok(profile);
  assert.match(profile.object_key, /^profiles\/admin\//);

  // A sick note becomes requests.attachment_file_id.
  const medical = db.prepare(`
    SELECT r.legacy_id, f.object_key, f.content_type
      FROM requests r JOIN file_objects f ON f.id = r.attachment_file_id
     WHERE r.legacy_id = 'REQ-00000002'`).get();
  assert.ok(medical);
  assert.match(medical.object_key, /^medical\/2026\/REQ-00000002\//);
  assert.equal(medical.content_type, 'application/pdf');
  db.close();
});

test('settings secrets from a real export are refused, never imported', () => {
  const { db, register } = importFixture(CLEAN_FIXTURE_DIR);
  const keys = db.prepare('SELECT setting_key FROM app_settings').all().map((r) => r.setting_key);
  assert.ok(!keys.includes('push_shared_secret'));
  assert.ok(!keys.includes('edge_auth_secret'));

  // Each secret key is its own register entry, since the legacy key is the
  // reference: getSettings returns both in cleartext.
  const refused = register.byCode('secret_setting_not_imported');
  assert.deepEqual(refused.map((e) => e.legacy_ref).sort(), ['edge_auth_secret', 'push_shared_secret']);
  // Google Drive folder ids have no meaning once storage moves to R2.
  assert.ok(register.byCode('google_drive_folder_id_not_imported').length > 0);
  db.close();
});

test('auth credentials are separated from the user row and rehash is pending', () => {
  const { db } = importFixture(CLEAN_FIXTURE_DIR);
  const rows = db.prepare(`
    SELECT u.username_normalized, c.hash_algorithm, c.migrated_at, c.password_hash
      FROM users u JOIN auth_credentials c ON c.user_id = u.id
     ORDER BY u.username_normalized`).all();
  assert.equal(rows.length, 6);
  for (const row of rows) {
    assert.equal(row.migrated_at, null, 'no credential is claimed as migrated yet');
    assert.ok(['legacy_sha256', 'sha256i1000'].includes(row.hash_algorithm));
  }
  db.close();
});

test('an overnight check-out lands on the calendar day after the shift date', () => {
  const { db } = importFixture(CLEAN_FIXTURE_DIR);
  const record = db.prepare(`
    SELECT work_date, checkin_at, checkout_at FROM attendance_records WHERE legacy_id = 'ATT-00000004'`).get();
  assert.equal(record.work_date, '2026-10-03');
  // 20:58 and 05:06 in Asia/Makassar, with the shift date as the anchor.
  assert.equal(record.checkin_at, '2026-10-03T12:58:00.000Z');
  assert.equal(record.checkout_at, '2026-10-03T21:06:00.000Z');
  assert.ok(
    Date.parse(record.checkout_at) > Date.parse(record.checkin_at),
    'the check-out must be after the check-in',
  );
  db.close();
});

test('leave balances reconcile against an opening ledger entry', () => {
  const { db } = importFixture(CLEAN_FIXTURE_DIR);
  const rows = db.prepare(`
    SELECT b.quota_days, b.used_days, b.adjusted_days,
           (SELECT COALESCE(SUM(days_delta), 0) FROM leave_ledger l
             WHERE l.employee_id = b.employee_id AND l.balance_year = b.balance_year) AS ledger_sum
      FROM leave_balances b ORDER BY b.employee_id`).all();
  assert.equal(rows.length, 3);
  for (const row of rows) {
    assert.equal(row.ledger_sum, row.used_days);
  }
  db.close();
});

test('payroll run totals are derived from the imported payslips', () => {
  const { db } = importFixture(CLEAN_FIXTURE_DIR);
  const runs = db.prepare(`
    SELECT r.period_key, r.employee_count, r.gross_total_cents, r.net_total_cents,
           (SELECT COUNT(*) FROM payslips p WHERE p.payroll_run_id = r.id) AS payslips,
           (SELECT COALESCE(SUM(p.net_amount_cents), 0) FROM payslips p WHERE p.payroll_run_id = r.id) AS payslip_net
      FROM payroll_runs r ORDER BY r.period_key`).all();
  assert.equal(runs.length, 2);
  for (const run of runs) {
    assert.equal(run.payslips, run.employee_count);
    assert.equal(run.payslip_net, run.net_total_cents);
    assert.ok(run.net_total_cents > 0);
  }
  db.close();
});

test('payroll import preserves the legacy ImportedBy snapshot for history display', () => {
  const { db } = importFixture(CLEAN_FIXTURE_DIR);
  const rows = db.prepare(`
    SELECT legacy_id, imported_by_label
      FROM payroll_runs
     ORDER BY period_key
  `).all();

  assert.deepEqual(rows.map((row) => [row.legacy_id, row.imported_by_label]), [
    ['PR-00000001', 'Payroll Synthetic'],
    ['PR-00000002', 'Payroll Synthetic'],
  ]);
  db.close();
});

test('money is stored in integer cents', () => {
  const { db } = importFixture(CLEAN_FIXTURE_DIR);
  const nonInteger = db.prepare(
    'SELECT COUNT(*) AS n FROM payslips WHERE gross_amount_cents != CAST(gross_amount_cents AS INTEGER)',
  ).get().n;
  assert.equal(nonInteger, 0);
  const components = db.prepare(
    'SELECT COUNT(*) AS n FROM payslip_components WHERE amount_cents != CAST(amount_cents AS INTEGER)',
  ).get().n;
  assert.equal(components, 0);
  db.close();
});

test('an anomaly fixture import surfaces its errors instead of hiding them', () => {
  const { db, register } = importFixture(ANOMALY_FIXTURE_DIR);
  const codes = new Set(register.entries.map((e) => e.code));

  // Duplicate attendance for one employee and date.
  assert.ok(codes.has('attendance_duplicate_employee_date'));
  // Duplicate leave balance for one employee and year.
  assert.ok(codes.has('leave_balance_duplicate_employee_year'));
  // FU-#### collisions are possible in the legacy generator and D1 rejects them.
  assert.ok(codes.has('employee_duplicate_number'));
  // Ambiguous DD/MM date, and a Date cell that arrived as a zoned instant.
  assert.ok(codes.has('ambiguous_day_month_assumed_dd_mm_yyyy'));
  // A status value outside the known vocabulary.
  assert.ok(codes.has('attendance_unknown_status'));
  // A medical document stored inline in a sheet cell.
  assert.ok(codes.has('request_attachment_inline_data_uri'));
  // A shift code with no ShiftMaster row.
  assert.ok(codes.has('shift_code_not_in_shift_master'));
  // Roster anomalies.
  assert.ok(codes.has('roster_duplicate_employee_row'));
  assert.ok(codes.has('roster_publication_duplicate_period_upserted_as_revision'));
  // A shift code that is in the off-code list but has no ShiftMaster row.
  assert.ok(codes.has('shift_code_not_in_shift_master'));
  // A Drive reference with no inventory entry, so it has no content type and
  // therefore cannot be given an object key yet.
  assert.ok(codes.has('manifest_missing_content_type'));
  assert.ok(codes.has('manifest_key_context_missing'));
  // A payslip whose employee was rejected for a duplicate employee number.
  assert.ok(codes.has('payslip_employee_unresolved'));

  const blocking = register.entries.filter((e) => e.severity === 'error' || e.severity === 'blocker');
  assert.ok(blocking.length > 0, 'a dirty export must not pass silently');
  db.close();
});

test('the anomaly fixture still enforces (employee_id, work_date) uniqueness', () => {
  const { db } = importFixture(ANOMALY_FIXTURE_DIR);
  const duplicates = db.prepare(`
    SELECT employee_id, work_date, COUNT(*) AS n FROM attendance_records
     GROUP BY employee_id, work_date HAVING n > 1`).all();
  assert.deepEqual(duplicates, []);
  db.close();
});

test('a rejected row leaves the target consistent', () => {
  const { db } = importFixture(ANOMALY_FIXTURE_DIR);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  // The employee with the duplicate FU-1001 is not imported, and the payslip
  // that referenced it is rejected rather than left dangling.
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM employees WHERE legacy_id = 'EMP-D4E5F6A7'").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM payslips WHERE legacy_id = 'PS-00000010'").get().n, 0);
  db.close();
});

test('the whole import is one transaction', () => {
  // A row that cannot satisfy a NOT NULL constraint must abort everything
  // rather than leaving a half-imported database behind.
  const db = freshDatabase();
  const register = new ExceptionRegister();
  const { dataset } = prepareDataset(CLEAN_FIXTURE_DIR);

  // Break one row so the insert violates a constraint mid-import.
  dataset.departments[0].id = null;

  assert.throws(() => importDataset(db, dataset, { register }));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM employees').get().n, 0, 'nothing was committed');
  assert.equal(db.prepare("SELECT status FROM migration_runs").get().status, 'failed');
  db.close();
});
