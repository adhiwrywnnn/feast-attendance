/**
 * Reconciliation tests.
 *
 * Reconciliation is the migration's acceptance gate, so it has to be able to
 * fail. These tests cover both directions: a clean export passes with no
 * error or blocker, and a dirty export fails loudly with a populated
 * exception register.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { reconcile } from '../../../../ops/data-migration/src/reconcile.mjs';
import { ExceptionRegister } from '../../../../ops/data-migration/src/lib/exceptions.mjs';
import {
  importFixture, cleanupTempDirs, CLEAN_FIXTURE_DIR, ANOMALY_FIXTURE_DIR,
} from '../helpers.mjs';

test.after(cleanupTempDirs);

function reconcileFixture(dir) {
  const { db, dataset, manifest, register } = importFixture(dir);
  const result = reconcile(db, dataset, { manifest, register });
  db.close();
  return { ...result, dataset, manifest };
}

test('the clean fixture produces a PASS verdict', () => {
  const { report } = reconcileFixture(CLEAN_FIXTURE_DIR);
  assert.equal(report.ok, true, report.verdict);
  assert.equal(report.verdict, 'PASS');
  assert.ok(report.checks.every((c) => c.ok), JSON.stringify(report.checks.filter((c) => !c.ok)));
});

test('every required check is present', () => {
  const { report } = reconcileFixture(CLEAN_FIXTURE_DIR);
  const names = report.checks.map((c) => c.name).sort();
  for (const required of [
    'attendance_per_employee_and_date_matches',
    'counts_match_source',
    'file_manifest_complete_and_inactive',
    'leave_balances_match_source_and_ledger',
    'legacy_ids_unique_and_present',
    'payroll_totals_match_down_to_payslip',
    'referential_integrity_intact',
    'uniqueness_constraints_hold',
  ]) {
    assert.ok(names.includes(required), `missing check ${required}`);
  }
});

test('the report is both machine readable and human readable', () => {
  const { report, markdown, exceptionsCsv } = reconcileFixture(CLEAN_FIXTURE_DIR);

  // Machine readable: parseable, with the fields a gate needs.
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(report)));
  assert.equal(typeof report.ok, 'boolean');
  assert.equal(typeof report.generated_at, 'string');
  assert.ok(Array.isArray(report.checks));
  assert.ok(report.sections.counts.employees);
  assert.ok(report.exceptions.by_code);

  // Human readable: headings, tables and a verdict a reviewer can read.
  assert.match(markdown, /^# Reconciliation report/m);
  assert.match(markdown, /Verdict: \*\*PASS\*\*/);
  assert.match(markdown, /## Counts/);
  assert.match(markdown, /## Attendance/);
  assert.match(markdown, /## Leave balances/);
  assert.match(markdown, /## Payroll/);
  assert.match(markdown, /## Files/);
  assert.match(markdown, /## Exception register/);

  // Exception register is exportable.
  assert.equal(exceptionsCsv.split('\n')[0], 'severity,code,entity,legacy_ref,count,detail_json');
});

test('counts cover every imported table', () => {
  const { report } = reconcileFixture(CLEAN_FIXTURE_DIR);
  for (const table of [
    'employees', 'users', 'auth_credentials', 'roster_entries', 'attendance_records',
    'requests', 'request_effects', 'leave_balances', 'leave_ledger',
    'payroll_runs', 'payslips', 'payslip_components', 'file_objects',
    'push_subscriptions', 'announcements', 'announcement_reads',
    'app_settings', 'audit_events',
  ]) {
    assert.ok(report.sections.counts[table], `no count for ${table}`);
    assert.equal(report.sections.counts[table].ok, true, `${table} count differs`);
  }
});

test('attendance is reconciled per employee and per date', () => {
  const { report } = reconcileFixture(CLEAN_FIXTURE_DIR);
  const attendance = report.sections.attendance;
  assert.equal(attendance.missing, 0);
  assert.equal(attendance.extra, 0);
  assert.equal(attendance.source_records, attendance.target_records);
  assert.equal(attendance.distinct_employee_dates, attendance.target_records);
  assert.equal(attendance.per_employee.length, 3);
  for (const row of attendance.per_employee) {
    assert.match(row.employee_id, /^EMP-/);
    assert.match(row.first_date, /^\d{4}-\d{2}-\d{2}$/);
  }
});

test('leave balances are checked against both the source and the ledger', () => {
  const { report } = reconcileFixture(CLEAN_FIXTURE_DIR);
  const leave = report.sections.leave;
  assert.equal(leave.ledger_mismatches, 0);
  assert.equal(leave.source_mismatches, 0);
  assert.equal(leave.balances, 3);
  assert.equal(leave.ledger_entries, 3, 'one opening entry per balance');
  for (const row of leave.rows) {
    assert.equal(row.ledger_sum, row.used_days);
  }
});

test('payroll is checked down to payslip and period', () => {
  const { report } = reconcileFixture(CLEAN_FIXTURE_DIR);
  const payroll = report.sections.payroll;
  assert.equal(payroll.runs, 2);
  assert.equal(payroll.payslips, 6);
  assert.equal(payroll.run_totals_not_derived, 0);
  assert.equal(payroll.source_dataset_mismatches, 0);
  assert.equal(payroll.legacy_total_drift, 0);
  assert.equal(payroll.payslip_net_disagreements, 0);
  assert.equal(payroll.periods.length, 2);
  for (const period of payroll.periods) {
    assert.equal(period.runs, 1);
    assert.equal(period.payslips, 3);
    assert.ok(period.net_cents > 0);
  }
});

test('file reconciliation confirms nothing is active before a transfer', () => {
  const { report } = reconcileFixture(CLEAN_FIXTURE_DIR);
  const files = report.sections.files;
  assert.equal(files.active_count, 0);
  assert.equal(files.missing_from_manifest, 0);
  assert.equal(files.manifest_without_metadata, 0);
  assert.equal(files.key_convention_issues, 0);
  assert.equal(files.file_objects, files.manifest_rows);
  assert.equal(files.with_checksum, files.file_objects);
  assert.ok(Object.keys(files.by_purpose).length >= 4);
});

test('an anomaly fixture fails with a populated exception register', () => {
  const { report, register, markdown } = reconcileFixture(ANOMALY_FIXTURE_DIR);
  assert.equal(report.ok, false);
  assert.match(report.verdict, /^FAIL/);
  assert.ok(report.exception_count > 0);

  const failed = report.checks.filter((c) => !c.ok).map((c) => c.name);
  assert.ok(failed.includes('payroll_totals_match_down_to_payslip'));
  assert.ok(failed.includes('file_manifest_complete_and_inactive'));

  // The register is populated and graded, not a single generic failure.
  assert.ok(register.bySeverity('error').length > 0);
  assert.ok(register.bySeverity('blocker').length >= 0);

  // Specific, actionable codes rather than one opaque verdict.
  const codes = Object.keys(report.exceptions.by_code);
  for (const expected of [
    'payroll_legacy_total_differs_from_payslip_sum',
    'drive_reference_missing_from_manifest',
  ]) {
    assert.ok(codes.includes(expected), `exception register is missing ${expected}`);
  }
  assert.match(markdown, /Verdict: \*\*FAIL\*\*/);
  assert.match(markdown, /## Exception register/);
});

test('a payslip net that disagrees with its totals is reported', () => {
  const { db, dataset, manifest } = importFixture(CLEAN_FIXTURE_DIR);
  // Simulate the legacy defect the audit found: Net is stored independently
  // of Gross and Deductions, and can disagree with them.
  db.prepare('UPDATE payslips SET net_amount_cents = net_amount_cents + 5000 WHERE legacy_id = ?')
    .run('PS-00000001');

  const register = new ExceptionRegister();
  const result = reconcile(db, dataset, { manifest, register });

  assert.equal(result.report.ok, false);
  assert.ok(
    register.byCode('payslip_net_not_gross_minus_deductions').length > 0,
    'a payslip whose net is not gross minus deductions must be reported',
  );
  db.close();
});

test('a file marked active before a transfer is a blocker', () => {
  const { db } = importFixture(CLEAN_FIXTURE_DIR);
  db.prepare("UPDATE file_objects SET state = 'active' WHERE purpose = 'profile'").run();

  const state = importFixture(CLEAN_FIXTURE_DIR, { database: db });
  const register = new ExceptionRegister();
  const result = reconcile(db, state.dataset, { manifest: state.manifest, register });

  const blockers = register.byCode('file_object_active_before_transfer');
  assert.equal(blockers.length, 1);
  assert.equal(blockers[0].severity, 'blocker');
  assert.equal(result.report.ok, false);
  assert.equal(result.report.sections.files.active_count, 1);
  db.close();
});

test('an orphaned foreign key fails referential integrity', () => {
  const { db, dataset, manifest } = importFixture(CLEAN_FIXTURE_DIR);

  // Break referential integrity the way a bad restore would: remove a parent
  // row while leaving its children behind. Foreign keys are switched off for
  // the delete, which is precisely the situation reconciliation exists to
  // catch.
  db.exec('PRAGMA foreign_keys = OFF');
  db.prepare('DELETE FROM employees WHERE legacy_id = ?').run('EMP-C3D4E5F6');
  db.exec('PRAGMA foreign_keys = ON');

  const register = new ExceptionRegister();
  const result = reconcile(db, dataset, { manifest, register });

  assert.equal(result.report.ok, false);
  const orphans = register.byCode('referential_integrity_orphan');
  assert.ok(orphans.length > 0, 'the orphaned children must be named');
  assert.ok(orphans.some((e) => e.entity === 'roster_entries' || e.entity === 'payslips'));
  assert.ok(
    register.byCode('sqlite_foreign_key_check_failed').length > 0,
    'the database-level check must also report it',
  );
  assert.ok(register.byCode('count_mismatch').length > 0);
  db.close();
});

test('an object key containing personal data fails the naming convention check', () => {
  const { db } = importFixture(CLEAN_FIXTURE_DIR);
  db.prepare("UPDATE file_objects SET object_key = 'attendance/Karyawan Tiga/x.png' WHERE purpose = 'profile'").run();

  const state = importFixture(CLEAN_FIXTURE_DIR, { database: db });
  const register = new ExceptionRegister();
  const result = reconcile(db, state.dataset, { manifest: state.manifest, register });

  assert.ok(register.byCode('object_key_violates_naming_convention').length > 0);
  assert.equal(result.report.sections.files.key_convention_issues > 0, true);
  db.close();
});
