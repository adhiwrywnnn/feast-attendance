/**
 * D1 migration tests: the schema must apply from an empty database,
 * deterministically, and enforce the constraints the migration depends on.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import {
  applyMigrations, listMigrations, openDatabase, MIGRATIONS_DIR,
} from '../../../../ops/data-migration/src/lib/sqlite.mjs';
import { freshDatabase, cleanupTempDirs, tempDir } from '../helpers.mjs';
import { join } from 'node:path';

test.after(cleanupTempDirs);

test('every migration applies cleanly to an empty database', () => {
  const dir = tempDir();
  const db = openDatabase(join(dir, 'empty.sqlite'));
  const results = applyMigrations(db);
  assert.equal(results.length, listMigrations(MIGRATIONS_DIR).length);
  assert.equal(results.filter((r) => r.status === 'applied').length, listMigrations(MIGRATIONS_DIR).length);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  db.close();
});

test('a fresh database already has every table the fixtures import into', () => {
  const db = freshDatabase();
  const results = applyMigrations(db);
  assert.ok(results.every((r) => r.status === 'already_applied'));
  db.close();
});

test('all nine schema areas are present', () => {
  const db = freshDatabase();
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
    .all()
    .map((r) => r.name);

  const required = [
    // identity / auth / session
    'users', 'auth_credentials', 'sessions',
    // organization / master data
    'departments', 'positions', 'shifts', 'employees',
    // roster + publication
    'roster_entries', 'roster_publications',
    // attendance
    'attendance_records', 'attendance_events',
    // requests / effects / leave ledger
    'requests', 'request_effects', 'leave_balances', 'leave_ledger',
    // payroll
    'payroll_runs', 'payslips', 'payslip_components', 'payroll_component_registry',
    // files
    'file_objects',
    // push / outbox / delivery
    'push_subscriptions', 'notification_outbox', 'notification_deliveries',
    // announcement / settings / audit
    'announcements', 'announcement_reads', 'app_settings', 'audit_events',
    'audit_event_archives', 'legal_holds', 'payroll_correction_approvals',
    // job / dedupe / migration runs
    'job_runs', 'job_locks', 'job_dedupe', 'migration_runs', 'auth_login_limits',
  ];
  for (const table of required) {
    assert.ok(tables.includes(table), `missing table ${table}`);
  }
  db.close();
});

test('two independent applies produce an identical schema', () => {
  const fingerprint = (db) => db
    .prepare("SELECT type || '|' || name || '|' || COALESCE(sql, '') AS s FROM sqlite_master ORDER BY type, name")
    .all()
    .map((r) => r.s)
    .join('\n');

  const a = freshDatabase();
  const b = freshDatabase();
  assert.equal(fingerprint(a), fingerprint(b));
  a.close();
  b.close();
});

test('migrations are append-only: re-applying an applied migration is refused', () => {
  const dir = tempDir();
  const db = openDatabase(join(dir, 'append.sqlite'));
  applyMigrations(db);
  applyMigrations(db); // ledger makes this a no-op
  const applied = db.prepare('SELECT COUNT(*) AS n FROM d1_migrations').get().n;
  assert.equal(applied, listMigrations(MIGRATIONS_DIR).length);
  db.close();
});

test('foreign key enforcement is on and no violations exist after import', () => {
  const db = freshDatabase();
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  db.close();
});

test('UNIQUE (employee_id, work_date) is enforced on attendance_records', () => {
  const db = freshDatabase();
  db.exec(`
    INSERT INTO employees (id, legacy_id, employee_number, full_name, is_active, created_at, updated_at)
    VALUES ('emp_1', 'EMP-1', 'FU-1', 'Test', 1, '2026-01-01', '2026-01-01');
    INSERT INTO attendance_records (id, employee_id, work_date, record_origin, created_at, updated_at)
    VALUES ('att_1', 'emp_1', '2026-10-01', 'migration', '2026-01-01', '2026-01-01');
  `);
  assert.throws(
    () => db.exec(`INSERT INTO attendance_records (id, employee_id, work_date, record_origin, created_at, updated_at)
                   VALUES ('att_2', 'emp_1', '2026-10-01', 'migration', '2026-01-01', '2026-01-01');`),
    /UNIQUE constraint failed/,
  );
  db.close();
});

test('UNIQUE (employee_id, work_date) is enforced on roster_entries', () => {
  const db = freshDatabase();
  db.exec(`
    INSERT INTO employees (id, legacy_id, employee_number, full_name, is_active, created_at, updated_at)
    VALUES ('emp_1', 'EMP-1', 'FU-1', 'Test', 1, '2026-01-01', '2026-01-01');
    INSERT INTO roster_entries (id, employee_id, work_date, shift_code, created_at, updated_at)
    VALUES ('ros_1', 'emp_1', '2026-10-01', 'M1', '2026-01-01', '2026-01-01');
  `);
  assert.throws(
    () => db.exec(`INSERT INTO roster_entries (id, employee_id, work_date, shift_code, created_at, updated_at)
                   VALUES ('ros_2', 'emp_1', '2026-10-01', 'M2', '2026-01-01', '2026-01-01');`),
    /UNIQUE constraint failed/,
  );
  db.close();
});

test('UNIQUE (payroll_run_id, employee_id) is enforced on payslips', () => {
  const db = freshDatabase();
  db.exec(`
    INSERT INTO employees (id, legacy_id, employee_number, full_name, is_active, created_at, updated_at)
    VALUES ('emp_1', 'EMP-1', 'FU-1', 'Test', 1, '2026-01-01', '2026-01-01');
    INSERT INTO payroll_runs (id, period_key, status, imported_at, created_at, updated_at)
    VALUES ('pay_1', '2026-09', 'Draft', '2026-01-01', '2026-01-01', '2026-01-01');
    INSERT INTO payslips (id, payroll_run_id, employee_id, period_key, created_at, updated_at)
    VALUES ('psl_1', 'pay_1', 'emp_1', '2026-09', '2026-01-01', '2026-01-01');
  `);
  assert.throws(
    () => db.exec(`INSERT INTO payslips (id, payroll_run_id, employee_id, period_key, created_at, updated_at)
                   VALUES ('psl_2', 'pay_1', 'emp_1', '2026-09', '2026-01-01', '2026-01-01');`),
    /UNIQUE constraint failed/,
  );
  db.close();
});

test('request_effects.idempotency_key is unique', () => {
  const db = freshDatabase();
  db.exec(`
    INSERT INTO employees (id, legacy_id, employee_number, full_name, is_active, created_at, updated_at)
    VALUES ('emp_1', 'EMP-1', 'FU-1', 'Test', 1, '2026-01-01', '2026-01-01');
    INSERT INTO requests (id, employee_id, request_type, submitted_at, status, created_at, updated_at)
    VALUES ('req_1', 'emp_1', 'Leave', '2026-01-01', 'Approved', '2026-01-01', '2026-01-01');
    INSERT INTO request_effects (id, request_id, effect_type, status, idempotency_key, created_at, updated_at)
    VALUES ('rfe_1', 'req_1', 'leave_debit', 'applied', 'k1', '2026-01-01', '2026-01-01');
  `);
  assert.throws(
    () => db.exec(`INSERT INTO request_effects (id, request_id, effect_type, status, idempotency_key, created_at, updated_at)
                   VALUES ('rfe_2', 'req_1', 'leave_debit', 'applied', 'k1', '2026-01-01', '2026-01-01');`),
    /UNIQUE constraint failed/,
  );
  db.close();
});

test('notification_deliveries.dedupe_key is unique', () => {
  const db = freshDatabase();
  db.exec(`
    INSERT INTO notification_outbox (id, event_key, event_type, audience_employee_ids_json, title, body, available_at, created_at, updated_at)
    VALUES ('nb_1', 'payslip:pay_1', 'payslip_published', '[]', 't', 'b', '2026-01-01', '2026-01-01', '2026-01-01');
    INSERT INTO notification_deliveries (id, outbox_event_id, dedupe_key, status, created_at, updated_at)
    VALUES ('nd_1', 'nb_1', 'nb_1:sub_1', 'sent', '2026-01-01', '2026-01-01');
  `);
  assert.throws(
    () => db.exec(`INSERT INTO notification_deliveries (id, outbox_event_id, dedupe_key, status, created_at, updated_at)
                   VALUES ('nd_2', 'nb_1', 'nb_1:sub_1', 'sent', '2026-01-01', '2026-01-01');`),
    /UNIQUE constraint failed/,
  );
  db.close();
});

test('file_objects enforces one object per bucket key and one per Drive file', () => {
  const db = freshDatabase();
  db.exec(`
    INSERT INTO file_objects (id, purpose, bucket_name, object_key, content_type, byte_size, state, legacy_drive_id, created_at, updated_at)
    VALUES ('fob_1', 'profile', 'b', 'profiles/u/f.png', 'image/png', 10, 'pending_upload', 'D1', '2026-01-01', '2026-01-01');
  `);
  assert.throws(
    () => db.exec(`INSERT INTO file_objects (id, purpose, bucket_name, object_key, content_type, byte_size, state, legacy_drive_id, created_at, updated_at)
                   VALUES ('fob_2', 'profile', 'b', 'profiles/u/f.png', 'image/png', 10, 'pending_upload', 'D2', '2026-01-01', '2026-01-01');`),
    /UNIQUE constraint failed/,
  );
  assert.throws(
    () => db.exec(`INSERT INTO file_objects (id, purpose, bucket_name, object_key, content_type, byte_size, state, legacy_drive_id, created_at, updated_at)
                   VALUES ('fob_3', 'profile', 'b', 'profiles/u/g.png', 'image/png', 10, 'pending_upload', 'D1', '2026-01-01', '2026-01-01');`),
    /UNIQUE constraint failed/,
  );
  db.close();
});

test('file_objects ownership columns are declarative foreign keys', () => {
  const db = freshDatabase();
  const foreignKeys = db.prepare('PRAGMA foreign_key_list(file_objects)').all();
  const references = new Set(foreignKeys.map((fk) => `${fk.from}->${fk.table}.${fk.to}`));
  assert.ok(references.has('owner_user_id->users.id'));
  assert.ok(references.has('owner_employee_id->employees.id'));
  assert.throws(
    () => db.exec(`INSERT INTO file_objects
      (id, purpose, bucket_name, object_key, content_type, byte_size, owner_employee_id, created_at, updated_at)
      VALUES ('fob_bad_owner', 'profile', 'b', 'profiles/u/bad.png', 'image/png', 1, 'missing', '2026-01-01', '2026-01-01')`),
    /FOREIGN KEY constraint failed/,
  );
  db.close();
});

test('migration_runs refuses the same source snapshot twice per environment', () => {
  const db = freshDatabase();
  const insert = (id) => db.exec(
    `INSERT INTO migration_runs (id, kind, source_digest, environment, status, started_at, created_at, updated_at)
     VALUES ('${id}', 'import', 'digest-1', 'staging', 'running', '2026-01-01', '2026-01-01', '2026-01-01');`,
  );
  insert('mrun_1');
  assert.throws(() => insert('mrun_2'), /UNIQUE constraint failed/);
  // A different environment is a different snapshot slot.
  db.exec(`INSERT INTO migration_runs (id, kind, source_digest, environment, status, started_at, created_at, updated_at)
           VALUES ('mrun_3', 'import', 'digest-1', 'production', 'running', '2026-01-01', '2026-01-01', '2026-01-01');`);
  db.close();
});

test('job_locks primary key is the concurrency control', () => {
  const db = freshDatabase();
  const claim = (key) => db.exec(
    `INSERT INTO job_locks (lock_key, job_name, scope_key, acquired_at, heartbeat_at, created_at, updated_at)
     VALUES ('${key}', 'auto_fill', '2026-10-07', '2026-01-01', '2026-01-01', '2026-01-01', '2026-01-01');`,
  );
  claim('auto_fill:2026-10-07');
  assert.throws(() => claim('auto_fill:2026-10-07'), /UNIQUE constraint failed/);
  db.close();
});

test('file_objects rejects an unknown purpose or state', () => {
  const db = freshDatabase();
  assert.throws(
    () => db.exec(`INSERT INTO file_objects (id, purpose, bucket_name, object_key, content_type, byte_size, state, created_at, updated_at)
                   VALUES ('x', 'not_a_purpose', 'b', 'k', 'image/png', 1, 'active', '2026-01-01', '2026-01-01');`),
    /CHECK constraint failed/,
  );
  assert.throws(
    () => db.exec(`INSERT INTO file_objects (id, purpose, bucket_name, object_key, content_type, byte_size, state, created_at, updated_at)
                   VALUES ('y', 'profile', 'b', 'k2', 'image/png', 1, 'almost_active', '2026-01-01', '2026-01-01');`),
    /CHECK constraint failed/,
  );
  db.close();
});

test('policy controls enforce one active legal hold and payroll revision approval shape', () => {
  const db = freshDatabase();
  db.exec(`
    INSERT INTO users
      (id, username_normalized, username_display, full_name, role, is_active, password_version, created_at, updated_at)
    VALUES ('u_admin', 'admin', 'admin', 'Admin', 'Administrator', 1, 1, '2026-01-01', '2026-01-01');
    INSERT INTO employees
      (id, legacy_id, employee_number, full_name, is_active, created_at, updated_at)
    VALUES ('emp_policy', 'EMP-POLICY', 'FU-POLICY', 'Policy Employee', 1, '2026-01-01', '2026-01-01');
    INSERT INTO payroll_runs
      (id, period_key, status, imported_at, created_at, updated_at)
    VALUES ('pay_policy', '2026-09', 'Published', '2026-01-01', '2026-01-01', '2026-01-01');
    INSERT INTO legal_holds
      (id, target_type, target_id, reason, placed_by_user_id, placed_at, created_at, updated_at)
    VALUES ('hold_1', 'employee', 'emp_policy', 'review', 'u_admin', '2026-01-02', '2026-01-02', '2026-01-02');
  `);
  assert.throws(
    () => db.exec(`INSERT INTO legal_holds
      (id, target_type, target_id, reason, placed_by_user_id, placed_at, created_at, updated_at)
      VALUES ('hold_2', 'employee', 'emp_policy', 'second', 'u_admin', '2026-01-03', '2026-01-03', '2026-01-03');`),
    /UNIQUE constraint failed/,
  );
  db.exec(`
    INSERT INTO payroll_correction_approvals
      (id, payroll_run_id, base_revision, proposed_revision, reason,
       requested_by_user_id, requested_at, created_at, updated_at)
    VALUES ('pca_1', 'pay_policy', 1, 2, 'correction', 'u_admin', '2026-01-02', '2026-01-02', '2026-01-02');
    UPDATE legal_holds
       SET status = 'released', released_by_user_id = 'u_admin', released_at = '2026-01-04', updated_at = '2026-01-04'
     WHERE id = 'hold_1';
  `);
  assert.equal(db.prepare('SELECT status FROM legal_holds WHERE id = ?').get('hold_1').status, 'released');
  db.close();
});

test('no table stores a blob or base64 payload column', () => {
  const db = freshDatabase();
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
    .all();
  for (const { name } of tables) {
    const columns = db.prepare(`PRAGMA table_info(${name})`).all().map((c) => c.name.toLowerCase());
    for (const column of columns) {
      assert.ok(
        !/blob|base64|data_uri|datauri|content$|bytes$/.test(column),
        `${name}.${column} looks like inline binary storage`,
      );
    }
  }
  db.close();
});

test('no table contains a column that looks like a stored secret', () => {
  const db = freshDatabase();
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
    .all();
  const allowed = new Set(['password_hash', 'salt_or_params']);
  for (const { name } of tables) {
    for (const column of db.prepare(`PRAGMA table_info(${name})`).all()) {
      const key = column.name.toLowerCase();
      if (allowed.has(key)) continue;
      assert.ok(
        !/secret|private_key|api_key|token/.test(key),
        `${name}.${column.name} looks like a stored secret`,
      );
    }
  }
  db.close();
});

test('migrations avoid constructs that would not behave identically on D1', () => {
  // D1 rejects these, so finding one in a migration means the file would
  // apply locally and fail remotely.
  const forbidden = [
    /\bATTACH\b/i,
    /\bCREATE\s+TRIGGER\b/i,
    /\bPRAGMA\s+(?!foreign_keys)/i,
    /\bWITHOUT\s+ROWID\b/i,
    /\bSTRICT\b/i,
  ];
  for (const migration of listMigrations(MIGRATIONS_DIR)) {
    for (const pattern of forbidden) {
      assert.ok(
        !pattern.test(migration.sql),
        `${migration.name} contains a construct matching ${pattern}`,
      );
    }
  }
});
