/**
 * Reconciliation: source export vs imported D1 state.
 *
 * Produces three artefacts:
 *   - a machine-readable report (JSON) for gating and diffing
 *   - a human-readable report (Markdown) for review
 *   - an exception register (CSV + JSON) for every finding
 *
 * Coverage follows docs/cloudflare-migration/03 §5 and the Phase 0-2 exit
 * criteria: counts, unique business/legacy ids, referential integrity,
 * attendance per employee and date, leave balances against the ledger,
 * payroll totals down to payslip and period, and the file manifest.
 *
 * Nothing here writes to the database.
 */

import { toCsv } from './lib/csv.mjs';
import { ExceptionRegister, exceptionToRow } from './lib/exceptions.mjs';
import { IMPORT_ORDER } from './import.mjs';

const EXCEPTION_COLUMNS = ['severity', 'code', 'entity', 'legacy_ref', 'count', 'detail_json'];

/**
 * @param db       imported target database
 * @param dataset  the same normalized dataset used for the import
 * @param opts     { manifest, register }
 *
 * The register is supplied by the caller so that transform- and
 * import-time exceptions are part of the same verdict. A clean
 * reconciliation over a clean import must not be able to mask a rejected
 * row from an earlier stage.
 */
export function reconcile(db, dataset, {
  manifest = null,
  sourceTotals = null,
  generatedAt = new Date().toISOString(),
  register = new ExceptionRegister(),
} = {}) {
  const checks = [];
  const sections = {};

  sections.counts = reconcileCounts(db, dataset, { register, checks, manifest });
  sections.uniqueness = reconcileUniqueness(db, dataset, { register, checks });
  sections.referential_integrity = reconcileReferentialIntegrity(db, { register, checks });
  sections.attendance = reconcileAttendance(db, dataset, { register, checks });
  sections.leave = reconcileLeave(db, dataset, { register, checks });
  sections.payroll = reconcilePayroll(db, dataset, { register, checks });
  sections.files = reconcileFiles(db, dataset, manifest, { register, checks });

  const failed = checks.filter((c) => !c.ok);
  const blockers = register.bySeverity('blocker');
  const errors = register.bySeverity('error');

  const ok = failed.length === 0 && blockers.length === 0 && errors.length === 0;

  const report = {
    ok,
    generated_at: generatedAt,
    business_timezone: 'Asia/Makassar',
    source_digest: dataset.meta.source_digest,
    source_exported_at: dataset.meta.source_exported_at,
    checks,
    sections,
    exception_summary: register.toJSON().by_severity,
    exception_count: register.count,
    exceptions: register.toJSON(),
    verdict: buildVerdict({ ok, failed, blockers, errors }),
  };

  return {
    report,
    register,
    markdown: renderMarkdown(report),
    exceptionsCsv: toCsv(register.toJSON().entries.map(exceptionToRow), EXCEPTION_COLUMNS),
  };
}

function buildVerdict({ ok, failed, blockers, errors }) {
  if (ok) return 'PASS';
  const reasons = [];
  if (blockers.length > 0) reasons.push(`${blockers.length} blocker exception(s)`);
  if (errors.length > 0) reasons.push(`${errors.length} error exception(s)`);
  if (failed.length > 0) reasons.push(`${failed.length} failed check(s): ${failed.map((c) => c.name).join(', ')}`);
  return `FAIL — ${reasons.join('; ')}`;
}

// ---------------------------------------------------------------------
// counts
// ---------------------------------------------------------------------

function reconcileCounts(db, dataset, { register, checks, manifest }) {
  const out = {};
  let mismatches = 0;

  for (const table of IMPORT_ORDER) {
    const expected = Array.isArray(dataset[table]) ? dataset[table].length : null;
    if (expected === null) continue;
    const actual = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
    out[table] = { source: expected, target: actual, ok: actual === expected };
    if (actual !== expected) {
      mismatches += 1;
      register.add('count_mismatch', {
        severity: 'error', entity: table, detail: { source: expected, target: actual },
      });
    }
  }

  if (manifest) {
    const actual = db.prepare('SELECT COUNT(*) AS n FROM file_objects').get().n;
    out.file_objects = { source: manifest.rows.length, target: actual, ok: actual === manifest.rows.length };
    if (actual !== manifest.rows.length) {
      mismatches += 1;
      register.add('count_mismatch', {
        severity: 'error', entity: 'file_objects',
        detail: { manifest: manifest.rows.length, target: actual },
      });
    }
  }

  checks.push({ name: 'counts_match_source', ok: mismatches === 0, detail: `${mismatches} table(s) differ` });
  return out;
}

// ---------------------------------------------------------------------
// uniqueness
// ---------------------------------------------------------------------

function reconcileUniqueness(db, dataset, { register, checks }) {
  const out = {};

  // (employee, work_date) is the constraint the migration must not violate.
  for (const table of ['attendance_records', 'roster_entries']) {
    const dupes = db.prepare(
      `SELECT employee_id, work_date, COUNT(*) AS n
         FROM ${table} GROUP BY employee_id, work_date HAVING n > 1`,
    ).all();
    out[`${table}_employee_work_date`] = { duplicates: dupes.length, ok: dupes.length === 0 };
    if (dupes.length > 0) {
      register.add('duplicate_employee_work_date', {
        severity: 'blocker', entity: table, detail: { sample: dupes.slice(0, 5) },
      });
    }
  }

  const slipDuplicates = db.prepare(
    `SELECT payroll_run_id, employee_id, COUNT(*) AS n
       FROM payslips GROUP BY payroll_run_id, employee_id HAVING n > 1`,
  ).all();
  out.payslips_employee_per_run = { duplicates: slipDuplicates.length, ok: slipDuplicates.length === 0 };
  if (slipDuplicates.length > 0) {
    register.add('payslip_duplicate_employee_in_run', {
      severity: 'blocker', entity: 'payslips', detail: { sample: slipDuplicates.slice(0, 5) },
    });
  }

  const leaveDuplicates = db.prepare(
    'SELECT employee_id, balance_year, COUNT(*) AS n FROM leave_balances GROUP BY employee_id, balance_year HAVING n > 1',
  ).all();
  out.leave_balances_employee_year = { duplicates: leaveDuplicates.length, ok: leaveDuplicates.length === 0 };
  if (leaveDuplicates.length > 0) {
    register.add('duplicate_leave_balance', {
      severity: 'blocker', entity: 'leave_balances', detail: { sample: leaveDuplicates.slice(0, 5) },
    });
  }

  // Legacy IDs must be unique wherever the schema says so.
  for (const table of ['employees', 'attendance_records', 'requests', 'payroll_runs', 'payslips', 'announcements', 'audit_events']) {
    const dupes = db.prepare(
      `SELECT legacy_id, COUNT(*) AS n FROM ${table}
        WHERE legacy_id IS NOT NULL GROUP BY legacy_id HAVING n > 1`,
    ).all();
    out[`${table}_legacy_id`] = { duplicates: dupes.length, ok: dupes.length === 0 };
    if (dupes.length > 0) {
      register.add('duplicate_legacy_id', {
        severity: 'blocker', entity: table, detail: { sample: dupes.slice(0, 5) },
      });
    }
  }

  // Business/legacy IDs that the source export declared must all be present.
  const missingIds = [];
  const pairs = [
    ['employees', 'legacy_id'],
    ['attendance_records', 'legacy_id'],
    ['requests', 'legacy_id'],
    ['payroll_runs', 'legacy_id'],
    ['payslips', 'legacy_id'],
  ];
  for (const [table, column] of pairs) {
    const expected = (dataset[table] || []).map((r) => r[column]).filter(Boolean);
    if (expected.length === 0) continue;
    const present = new Set(
      db.prepare(`SELECT ${column} AS v FROM ${table} WHERE ${column} IS NOT NULL`).all().map((r) => r.v),
    );
    const missing = expected.filter((value) => !present.has(value));
    if (missing.length > 0) {
      missingIds.push({ table, count: missing.length, sample: missing.slice(0, 5) });
      register.add('legacy_id_missing_in_target', {
        severity: 'error', entity: table, detail: { count: missing.length, sample: missing.slice(0, 5) },
      });
    }
  }
  out.legacy_ids_present = { missing: missingIds, ok: missingIds.length === 0 };

  checks.push({
    name: 'uniqueness_constraints_hold',
    ok: out.attendance_records_employee_work_date.ok
      && out.roster_entries_employee_work_date.ok
      && out.payslips_employee_per_run.ok
      && out.leave_balances_employee_year.ok,
    detail: 'employee/work_date, payslip per run, leave per year',
  });
  checks.push({
    name: 'legacy_ids_unique_and_present',
    ok: missingIds.length === 0
      && Object.entries(out).every(([key, value]) => !key.endsWith('_legacy_id') || value.ok),
    detail: `${missingIds.length} table(s) with missing legacy ids`,
  });
  return out;
}

// ---------------------------------------------------------------------
// referential integrity
// ---------------------------------------------------------------------

const FK_PROBES = [
  ['users', 'department_id', 'departments'],
  ['users', 'employee_id', 'employees'],
  ['users', 'profile_file_id', 'file_objects'],
  ['employees', 'department_id', 'departments'],
  ['employees', 'position_id', 'positions'],
  ['roster_entries', 'employee_id', 'employees'],
  ['roster_entries', 'shift_id', 'shifts'],
  ['roster_publications', 'published_by_user_id', 'users'],
  ['attendance_records', 'employee_id', 'employees'],
  ['attendance_records', 'checkin_file_id', 'file_objects'],
  ['attendance_records', 'checkout_file_id', 'file_objects'],
  ['attendance_events', 'attendance_record_id', 'attendance_records'],
  ['requests', 'employee_id', 'employees'],
  ['requests', 'attachment_file_id', 'file_objects'],
  ['requests', 'counterpart_employee_id', 'employees'],
  ['request_effects', 'request_id', 'requests'],
  ['leave_balances', 'employee_id', 'employees'],
  ['leave_ledger', 'employee_id', 'employees'],
  ['leave_ledger', 'request_id', 'requests'],
  ['payroll_runs', 'imported_by_user_id', 'users'],
  ['payslips', 'payroll_run_id', 'payroll_runs'],
  ['payslips', 'employee_id', 'employees'],
  ['payslips', 'pdf_file_id', 'file_objects'],
  ['payslip_components', 'payslip_id', 'payslips'],
  ['file_objects', 'owner_user_id', 'users'],
  ['file_objects', 'owner_employee_id', 'employees'],
  ['push_subscriptions', 'employee_id', 'employees'],
  ['announcements', 'author_user_id', 'users'],
  ['announcement_reads', 'announcement_id', 'announcements'],
  ['announcement_reads', 'employee_id', 'employees'],
  ['sessions', 'user_id', 'users'],
  ['auth_credentials', 'user_id', 'users'],
];

/** Resolve a table's primary key column name. */
function primaryKeyColumn(db, table) {
  const info = db.prepare(`PRAGMA table_info(${table})`).all();
  const pk = info.find((c) => c.pk === 1);
  return pk ? pk.name : 'id';
}

function reconcileReferentialIntegrity(db, { register, checks }) {
  const out = [];
  let orphans = 0;

  for (const [table, column, parent] of FK_PROBES) {
    const exists = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name = ?",
    ).get(table);
    if (!exists) continue;

    // Not every table uses `id` as its primary key: app_settings uses
    // setting_key and auth_credentials uses user_id.
    const pk = primaryKeyColumn(db, table);
    const rows = db.prepare(
      `SELECT t.${pk} AS id, t.${column} AS ref
         FROM ${table} t
        WHERE t.${column} IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM ${parent} p WHERE p.id = t.${column})
        LIMIT 20`,
    ).all();
    out.push({ table, column, parent, orphans: rows.length, sample: rows.slice(0, 5) });
    if (rows.length > 0) {
      orphans += 1;
      register.add('referential_integrity_orphan', {
        severity: 'error', entity: table,
        detail: { column, parent, sample_ids: rows.map((r) => r.id).slice(0, 5) },
      });
    }
  }

  const fkViolations = db.prepare('PRAGMA foreign_key_check').all();
  if (fkViolations.length > 0) {
    orphans += fkViolations.length;
    register.add('sqlite_foreign_key_check_failed', {
      severity: 'blocker', entity: 'database', detail: { violations: fkViolations.slice(0, 5) },
    });
  }

  checks.push({
    name: 'referential_integrity_intact',
    ok: orphans === 0,
    detail: `${out.length} relationship(s) probed`,
  });
  return { probes: out, sqlite_foreign_key_check: fkViolations.length };
}

// ---------------------------------------------------------------------
// attendance per employee and date
// ---------------------------------------------------------------------

function reconcileAttendance(db, dataset, { register, checks }) {
  const target = new Map(
    db.prepare('SELECT employee_id || \'|\' || work_date AS k, COUNT(*) AS n FROM attendance_records GROUP BY k')
      .all()
      .map((r) => [r.k, r.n]),
  );

  let missing = 0;
  let extra = 0;
  const missingSample = [];
  const extraSample = [];

  for (const record of dataset.attendance_records || []) {
    const key = `${record.employee_id}|${record.work_date}`;
    if (!target.has(key)) {
      missing += 1;
      if (missingSample.length < 5) {
        missingSample.push({ employee_id: record.employee_id, work_date: record.work_date, legacy_id: record.legacy_id });
      }
    }
  }

  const sourceKeys = new Set((dataset.attendance_records || []).map((r) => `${r.employee_id}|${r.work_date}`));
  for (const key of target.keys()) {
    if (!sourceKeys.has(key)) {
      extra += 1;
      if (extraSample.length < 5) extraSample.push(key);
    }
  }

  if (missing > 0) {
    register.add('attendance_record_missing_in_target', {
      severity: 'error', entity: 'attendance_records', detail: { count: missing, sample: missingSample },
    });
  }
  if (extra > 0) {
    register.add('attendance_record_present_only_in_target', {
      severity: 'error', entity: 'attendance_records', detail: { count: extra, sample: extraSample },
    });
  }

  // Per-employee totals, so a whole missing month is visible at a glance.
  const perEmployee = db.prepare(
    `SELECT e.legacy_id AS employee_id, COUNT(*) AS records,
            MIN(a.work_date) AS first_date, MAX(a.work_date) AS last_date,
            SUM(CASE WHEN a.checkin_at IS NOT NULL THEN 1 ELSE 0 END) AS with_checkin,
            SUM(CASE WHEN a.status IS NULL THEN 1 ELSE 0 END) AS without_status
       FROM attendance_records a JOIN employees e ON e.id = a.employee_id
      GROUP BY e.legacy_id ORDER BY e.legacy_id`,
  ).all();

  const withoutStatus = perEmployee.reduce((sum, r) => sum + (r.without_status || 0), 0);
  if (withoutStatus > 0) {
    register.add('attendance_records_without_status', {
      severity: 'info', entity: 'attendance_records', detail: { count: withoutStatus },
    });
  }

  checks.push({
    name: 'attendance_per_employee_and_date_matches',
    ok: missing === 0 && extra === 0,
    detail: `${missing} missing, ${extra} unexpected`,
  });

  return {
    source_records: (dataset.attendance_records || []).length,
    target_records: db.prepare('SELECT COUNT(*) AS n FROM attendance_records').get().n,
    distinct_employee_dates: target.size,
    missing,
    extra,
    per_employee: perEmployee,
  };
}

// ---------------------------------------------------------------------
// leave balances against the ledger
// ---------------------------------------------------------------------

function reconcileLeave(db, dataset, { register, checks }) {
  const rows = db.prepare(
    `SELECT b.employee_id, b.balance_year, b.quota_days, b.used_days, b.adjusted_days,
            COALESCE((
              SELECT SUM(l.days_delta) FROM leave_ledger l
               WHERE l.employee_id = b.employee_id AND l.balance_year = b.balance_year
            ), 0) AS ledger_sum,
            COALESCE((
              SELECT COUNT(*) FROM leave_ledger l
               WHERE l.employee_id = b.employee_id AND l.balance_year = b.balance_year
                 AND l.entry_type = 'approved_leave_debit'
            ), 0) AS debits
       FROM leave_balances b
      ORDER BY b.employee_id, b.balance_year`,
  ).all();

  let ledgerMismatch = 0;
  let negative = 0;
  for (const row of rows) {
    if (row.ledger_sum !== row.used_days) {
      ledgerMismatch += 1;
      register.add('leave_used_does_not_match_ledger', {
        severity: 'error', entity: 'leave_balances',
        legacyRef: `${row.employee_id}@${row.balance_year}`,
        detail: { used_days: row.used_days, ledger_sum: row.ledger_sum },
      });
    }
    const available = row.quota_days + row.adjusted_days - row.used_days;
    if (available < 0) {
      negative += 1;
      register.add('leave_balance_available_negative', {
        severity: 'warning', entity: 'leave_balances',
        legacyRef: `${row.employee_id}@${row.balance_year}`,
        detail: { quota_days: row.quota_days, adjusted_days: row.adjusted_days, used_days: row.used_days },
      });
    }
  }

  const sourceRows = dataset.leave_balances || [];
  const targetByKey = new Map(rows.map((r) => [`${r.employee_id}|${r.balance_year}`, r]));
  let valueMismatch = 0;
  for (const source of sourceRows) {
    const key = `${source.employee_id}|${source.balance_year}`;
    const target = targetByKey.get(key);
    if (!target) {
      register.add('leave_balance_missing_in_target', {
        severity: 'error', entity: 'leave_balances', detail: { key },
      });
      valueMismatch += 1;
      continue;
    }
    if (target.quota_days !== source.quota_days
      || target.used_days !== source.used_days
      || target.adjusted_days !== source.adjusted_days) {
      valueMismatch += 1;
      register.add('leave_balance_values_differ', {
        severity: 'error', entity: 'leave_balances', detail: { key, source, target },
      });
    }
  }

  checks.push({
    name: 'leave_balances_match_source_and_ledger',
    ok: ledgerMismatch === 0 && valueMismatch === 0,
    detail: `${ledgerMismatch} ledger mismatch(es), ${valueMismatch} source mismatch(es)`,
  });

  return {
    balances: rows.length,
    ledger_entries: db.prepare('SELECT COUNT(*) AS n FROM leave_ledger').get().n,
    ledger_mismatches: ledgerMismatch,
    source_mismatches: valueMismatch,
    negative_available: negative,
    rows,
  };
}

// ---------------------------------------------------------------------
// payroll totals
// ---------------------------------------------------------------------

function reconcilePayroll(db, dataset, { register, checks }) {
  const runs = db.prepare(
    `SELECT r.id, r.legacy_id, r.period_key, r.revision, r.status, r.employee_count,
            r.gross_total_cents, r.deductions_total_cents, r.net_total_cents,
            r.legacy_total_amount_cents,
            (SELECT COUNT(*) FROM payslips p WHERE p.payroll_run_id = r.id) AS payslips,
            (SELECT COALESCE(SUM(p.gross_amount_cents), 0) FROM payslips p WHERE p.payroll_run_id = r.id) AS payslip_gross,
            (SELECT COALESCE(SUM(p.deductions_amount_cents), 0) FROM payslips p WHERE p.payroll_run_id = r.id) AS payslip_deductions,
            (SELECT COALESCE(SUM(p.net_amount_cents), 0) FROM payslips p WHERE p.payroll_run_id = r.id) AS payslip_net
       FROM payroll_runs r ORDER BY r.period_key, r.revision`,
  ).all();

  let totalMismatch = 0;
  let legacyDrift = 0;
  const driftSamples = [];

  for (const run of runs) {
    if (run.payslips !== run.employee_count
      || run.payslip_gross !== run.gross_total_cents
      || run.payslip_deductions !== run.deductions_total_cents
      || run.payslip_net !== run.net_total_cents) {
      totalMismatch += 1;
      register.add('payroll_run_totals_not_derived_from_payslips', {
        severity: 'error', entity: 'payroll_runs', legacyRef: run.legacy_id,
        detail: {
          period: run.period_key,
          run: {
            employee_count: run.employee_count,
            gross: run.gross_total_cents,
            deductions: run.deductions_total_cents,
            net: run.net_total_cents,
          },
          payslips: {
            count: run.payslips,
            gross: run.payslip_gross,
            deductions: run.payslip_deductions,
            net: run.payslip_net,
          },
        },
      });
    }

    if (run.legacy_total_amount_cents !== null) {
      // Rounding is applied per payslip, so the accumulated difference can
      // legitimately reach one cent per payslip. Beyond that it is drift.
      const tolerance = Math.abs(run.payslips);
      const drift = Math.abs(run.legacy_total_amount_cents - run.payslip_net);
      if (drift > tolerance) {
        legacyDrift += 1;
        if (driftSamples.length < 5) {
          driftSamples.push({
            period: run.period_key,
            legacy_total_cents: run.legacy_total_amount_cents,
            payslip_net_cents: run.payslip_net,
            drift_cents: run.legacy_total_amount_cents - run.payslip_net,
            tolerance_cents: tolerance,
          });
        }
        register.add('payroll_legacy_total_differs_from_payslip_sum', {
          severity: 'error', entity: 'payroll_runs', legacyRef: run.legacy_id,
          detail: {
            period: run.period_key,
            legacy_total_cents: run.legacy_total_amount_cents,
            payslip_net_cents: run.payslip_net,
            drift_cents: run.legacy_total_amount_cents - run.payslip_net,
            tolerance_cents: tolerance,
          },
        });
      }
    }
  }

  // Payslip level: net must equal gross minus deductions.
  const slipDisagreements = db.prepare(
    `SELECT p.id, e.legacy_id AS employee_id, p.period_key, p.gross_amount_cents,
            p.deductions_amount_cents, p.net_amount_cents
       FROM payslips p JOIN employees e ON e.id = p.employee_id
      WHERE p.net_amount_cents <> (p.gross_amount_cents - p.deductions_amount_cents)`,
  ).all();
  if (slipDisagreements.length > 0) {
    register.add('payslip_net_not_gross_minus_deductions', {
      severity: 'error', entity: 'payslips',
      detail: {
        count: slipDisagreements.length,
        sample: slipDisagreements.slice(0, 5),
        note: 'the legacy sheet computes Net independently; each case needs a human decision',
      },
    });
  }

  // Component sums, which is what the payslip PDF actually prints.
  const componentDrift = db.prepare(
    `SELECT p.id, e.legacy_id AS employee_id, p.period_key, p.net_amount_cents,
            COALESCE((SELECT SUM(c.amount_cents) FROM payslip_components c
                       WHERE c.payslip_id = p.id AND c.component_type = 'income'), 0)
            - COALESCE((SELECT SUM(c.amount_cents) FROM payslip_components c
                       WHERE c.payslip_id = p.id AND c.component_type = 'deduction'), 0) AS component_net
       FROM payslips p JOIN employees e ON e.id = p.employee_id
      WHERE EXISTS (SELECT 1 FROM payslip_components c WHERE c.payslip_id = p.id)
        AND p.net_amount_cents <> COALESCE((SELECT SUM(c.amount_cents) FROM payslip_components c
                       WHERE c.payslip_id = p.id AND c.component_type = 'income'), 0)
                       - COALESCE((SELECT SUM(c.amount_cents) FROM payslip_components c
                       WHERE c.payslip_id = p.id AND c.component_type = 'deduction'), 0)
      LIMIT 20`,
  ).all();
  if (componentDrift.length > 0) {
    register.add('payslip_component_sum_differs_from_net', {
      severity: 'warning', entity: 'payslip_components',
      detail: { count: componentDrift.length, sample: componentDrift.slice(0, 5) },
    });
  }

  // Period level.
  const periods = db.prepare(
    `SELECT period_key,
            COUNT(DISTINCT payroll_run_id) AS runs,
            COUNT(*) AS payslips,
            COALESCE(SUM(gross_amount_cents), 0) AS gross_cents,
            COALESCE(SUM(deductions_amount_cents), 0) AS deductions_cents,
            COALESCE(SUM(net_amount_cents), 0) AS net_cents
       FROM payslips GROUP BY period_key ORDER BY period_key`,
  ).all();

  // Cross-check against what the source export declared per run.
  const sourceByRun = new Map((dataset.payroll_runs || []).map((r) => [r.id, r]));
  let sourceMismatch = 0;
  for (const run of runs) {
    const source = sourceByRun.get(run.id);
    if (!source) continue;
    if (source.gross_total_cents !== run.gross_total_cents
      || source.deductions_total_cents !== run.deductions_total_cents
      || source.net_total_cents !== run.net_total_cents) {
      sourceMismatch += 1;
      register.add('payroll_run_total_differs_from_source_dataset', {
        severity: 'error', entity: 'payroll_runs', legacyRef: run.legacy_id,
        detail: { period: run.period_key, source, target: run },
      });
    }
  }

  checks.push({
    name: 'payroll_totals_match_down_to_payslip',
    ok: totalMismatch === 0 && sourceMismatch === 0 && slipDisagreements.length === 0 && legacyDrift === 0,
    detail: `${runs.length} run(s), ${periods.length} period(s), ${legacyDrift} legacy total drift(s)`,
  });

  return {
    runs: runs.length,
    payslips: db.prepare('SELECT COUNT(*) AS n FROM payslips').get().n,
    components: db.prepare('SELECT COUNT(*) AS n FROM payslip_components').get().n,
    run_totals_not_derived: totalMismatch,
    source_dataset_mismatches: sourceMismatch,
    legacy_total_drift: legacyDrift,
    legacy_total_drift_samples: driftSamples,
    payslip_net_disagreements: slipDisagreements.length,
    component_sum_drift: componentDrift.length,
    periods,
  };
}

// ---------------------------------------------------------------------
// files
// ---------------------------------------------------------------------

function reconcileFiles(db, dataset, manifest, { register, checks }) {
  const rows = db.prepare(
    `SELECT id, purpose, state, bucket_name, object_key, legacy_drive_id,
            byte_size, checksum_sha256, owner_user_id, owner_employee_id, retention_class
       FROM file_objects ORDER BY purpose, object_key`,
  ).all();

  // Hard guard for the migration phase: nothing may be active yet, because
  // no transfer has happened and no checksum has been verified.
  const active = rows.filter((r) => r.state === 'active');
  if (active.length > 0) {
    register.add('file_object_active_before_transfer', {
      severity: 'blocker', entity: 'file_objects',
      detail: { count: active.length, sample: active.slice(0, 5).map((r) => r.object_key) },
    });
  }

  const noChecksum = rows.filter((r) => !r.checksum_sha256);
  const noSize = rows.filter((r) => !r.byte_size);
  if (noChecksum.length > 0) {
    register.add('file_object_without_checksum', {
      severity: 'warning', entity: 'file_objects',
      detail: { count: noChecksum.length, note: 'required before a row may become active' },
    });
  }
  if (noSize.length > 0) {
    register.add('file_object_without_byte_size', {
      severity: 'warning', entity: 'file_objects',
      detail: { count: noSize.length, note: 'required before a row may become active' },
    });
  }

  // Every Drive reference found in the export must appear in the manifest.
  const driveRefs = dataset.drive_references || [];
  const manifestIds = new Set(rows.map((r) => r.legacy_drive_id));
  const missingFromManifest = driveRefs.filter((ref) => !manifestIds.has(ref.legacy_drive_id));
  if (missingFromManifest.length > 0) {
    register.add('drive_reference_missing_from_manifest', {
      severity: 'error', entity: 'file_objects',
      detail: {
        count: missingFromManifest.length,
        sample: missingFromManifest.slice(0, 5).map((r) => r.source),
      },
    });
  }

  // Manifest rows without a D1 metadata row.
  const manifestRows = manifest ? manifest.rows : [];
  const targetKeys = new Set(rows.map((r) => `${r.bucket_name}|${r.object_key}`));
  const metadataMissing = manifestRows.filter((r) => !targetKeys.has(`${r.bucket_name}|${r.object_key}`));
  if (metadataMissing.length > 0) {
    register.add('manifest_object_without_d1_metadata', {
      severity: 'error', entity: 'file_objects',
      detail: { count: metadataMissing.length, sample: metadataMissing.slice(0, 5).map((r) => r.object_key) },
    });
  }

  const keyIssues = [];
  for (const row of rows) {
    if (/\s/.test(row.object_key)) keyIssues.push({ key: row.object_key, reason: 'whitespace' });
    if (row.object_key.length > 512) keyIssues.push({ key: row.object_key.slice(0, 40), reason: 'too_long' });
    if (/[^\x21-\x7e/]/.test(row.object_key)) keyIssues.push({ key: row.object_key.slice(0, 40), reason: 'non_ascii' });
    // No key may carry a person name, phone number or username.
    if (/@/.test(row.object_key)) keyIssues.push({ key: row.object_key.slice(0, 40), reason: 'contains_at_sign' });
  }
  if (keyIssues.length > 0) {
    register.add('object_key_violates_naming_convention', {
      severity: 'error', entity: 'file_objects', detail: { count: keyIssues.length, sample: keyIssues.slice(0, 5) },
    });
  }

  const byPurpose = rows.reduce((acc, r) => {
    acc[r.purpose] = acc[r.purpose] || { count: 0, bytes: 0, states: {} };
    acc[r.purpose].count += 1;
    acc[r.purpose].bytes += r.byte_size || 0;
    acc[r.purpose].states[r.state] = (acc[r.purpose].states[r.state] || 0) + 1;
    return acc;
  }, {});

  checks.push({
    name: 'file_manifest_complete_and_inactive',
    ok: active.length === 0 && missingFromManifest.length === 0 && metadataMissing.length === 0,
    detail: `${rows.length} object(s), ${active.length} active, ${missingFromManifest.length} unmanifested`,
  });

  return {
    manifest_rows: manifestRows.length,
    file_objects: rows.length,
    active_count: active.length,
    total_bytes: rows.reduce((sum, r) => sum + (r.byte_size || 0), 0),
    with_checksum: rows.length - noChecksum.length,
    with_byte_size: rows.length - noSize.length,
    drive_references: driveRefs.length,
    missing_from_manifest: missingFromManifest.length,
    manifest_without_metadata: metadataMissing.length,
    key_convention_issues: keyIssues.length,
    by_purpose: byPurpose,
  };
}

// ---------------------------------------------------------------------
// rendering
// ---------------------------------------------------------------------

function renderMarkdown(report) {
  const lines = [];
  const status = report.ok ? 'PASS' : 'FAIL';

  lines.push('# Reconciliation report');
  lines.push('');
  lines.push(`- Verdict: **${status}**`);
  lines.push(`- Generated: ${report.generated_at}`);
  lines.push(`- Business timezone: ${report.business_timezone}`);
  lines.push(`- Source digest: \`${report.source_digest}\``);
  if (report.source_exported_at) lines.push(`- Source exported at: ${report.source_exported_at}`);
  lines.push(`- Exceptions: ${report.exception_count} distinct, ${report.exceptions.total_occurrences} occurrences`);
  lines.push('');
  lines.push(`> ${report.verdict}`);
  lines.push('');

  lines.push('## Checks');
  lines.push('');
  lines.push('| Check | Result | Detail |');
  lines.push('| --- | --- | --- |');
  for (const check of report.checks) {
    lines.push(`| ${check.name} | ${check.ok ? 'pass' : 'FAIL'} | ${check.detail || ''} |`);
  }
  lines.push('');

  lines.push('## Counts');
  lines.push('');
  lines.push('| Table | Source | Target | Result |');
  lines.push('| --- | ---: | ---: | --- |');
  for (const [table, value] of Object.entries(report.sections.counts)) {
    lines.push(`| ${table} | ${value.source} | ${value.target} | ${value.ok ? 'match' : 'DIFFERS'} |`);
  }
  lines.push('');

  lines.push('## Attendance');
  lines.push('');
  const att = report.sections.attendance;
  lines.push(`- Source records: ${att.source_records}`);
  lines.push(`- Target records: ${att.target_records}`);
  lines.push(`- Distinct employee/date pairs: ${att.distinct_employee_dates}`);
  lines.push(`- Missing in target: ${att.missing}`);
  lines.push(`- Present only in target: ${att.extra}`);
  lines.push('');
  lines.push('| Employee | Records | First | Last | With check-in | No status |');
  lines.push('| --- | ---: | --- | --- | ---: | ---: |');
  for (const row of att.per_employee) {
    lines.push(`| ${row.employee_id} | ${row.records} | ${row.first_date || ''} | ${row.last_date || ''} | ${row.with_checkin} | ${row.without_status} |`);
  }
  lines.push('');

  lines.push('## Leave balances');
  lines.push('');
  const leave = report.sections.leave;
  lines.push(`- Balances: ${leave.balances}`);
  lines.push(`- Ledger entries: ${leave.ledger_entries}`);
  lines.push(`- Ledger mismatches: ${leave.ledger_mismatches}`);
  lines.push(`- Source mismatches: ${leave.source_mismatches}`);
  lines.push(`- Negative available: ${leave.negative_available}`);
  lines.push('');
  lines.push('| Employee | Year | Quota | Used | Adjusted | Available | Ledger sum |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const row of leave.rows) {
    lines.push(`| ${row.employee_id} | ${row.balance_year} | ${row.quota_days} | ${row.used_days} | ${row.adjusted_days} | ${row.quota_days + row.adjusted_days - row.used_days} | ${row.ledger_sum} |`);
  }
  lines.push('');

  lines.push('## Payroll');
  lines.push('');
  const payroll = report.sections.payroll;
  lines.push(`- Runs: ${payroll.runs}`);
  lines.push(`- Payslips: ${payroll.payslips}`);
  lines.push(`- Components: ${payroll.components}`);
  lines.push(`- Run totals not derived from payslips: ${payroll.run_totals_not_derived}`);
  lines.push(`- Source dataset mismatches: ${payroll.source_dataset_mismatches}`);
  lines.push(`- Legacy total drift beyond tolerance: ${payroll.legacy_total_drift}`);
  lines.push(`- Payslip net disagreements: ${payroll.payslip_net_disagreements}`);
  lines.push(`- Component sum drift: ${payroll.component_sum_drift}`);
  lines.push('');
  lines.push('Amounts are integer hundredths (cents).');
  lines.push('');
  lines.push('| Period | Runs | Payslips | Gross | Deductions | Net |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: |');
  for (const period of payroll.periods) {
    lines.push(`| ${period.period_key} | ${period.runs} | ${period.payslips} | ${period.gross_cents} | ${period.deductions_cents} | ${period.net_cents} |`);
  }
  lines.push('');

  lines.push('## Files');
  lines.push('');
  const files = report.sections.files;
  lines.push(`- Manifest rows: ${files.manifest_rows}`);
  lines.push(`- file_objects rows: ${files.file_objects}`);
  lines.push(`- Total bytes: ${files.total_bytes}`);
  lines.push(`- With checksum: ${files.with_checksum}`);
  lines.push(`- With byte size: ${files.with_byte_size}`);
  lines.push(`- Drive references found in the export: ${files.drive_references}`);
  lines.push(`- Active before transfer: ${files.active_count}`);
  lines.push(`- Object key convention issues: ${files.key_convention_issues}`);
  lines.push('');
  lines.push('| Purpose | Count | Bytes | States |');
  lines.push('| --- | ---: | ---: | --- |');
  for (const [purpose, value] of Object.entries(files.by_purpose)) {
    lines.push(`| ${purpose} | ${value.count} | ${value.bytes} | ${Object.entries(value.states).map(([k, v]) => `${k}=${v}`).join(', ')} |`);
  }
  lines.push('');

  lines.push('## Exception register');
  lines.push('');
  const byCode = report.exceptions.by_code;
  if (Object.keys(byCode).length === 0) {
    lines.push('No exceptions recorded.');
  } else {
    lines.push('| Code | Occurrences |');
    lines.push('| --- | ---: |');
    for (const [code, count] of Object.entries(byCode).sort((a, b) => b[1] - a[1])) {
      lines.push(`| \`${code}\` | ${count} |`);
    }
  }
  lines.push('');

  return `${lines.join('\n')}\n`;
}
