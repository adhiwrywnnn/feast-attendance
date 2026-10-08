#!/usr/bin/env node
/**
 * Data-migration CLI.
 *
 * Pipeline: validate -> transform -> manifest -> import -> reconcile.
 *
 *   node ops/data-migration/src/cli.mjs validate  --input <dir> [--bucket <name>]
 *   node ops/data-migration/src/cli.mjs transform  --input <dir> --out <file.json>
 *   node ops/data-migration/src/cli.mjs manifest   --input <dir> --out <dir> [--bucket <name>]
 *   node ops/data-migration/src/cli.mjs import     --input <dir> --db <file.sqlite> [--bucket <name>] [--environment <env>] [--force]
 *   node ops/data-migration/src/cli.mjs reconcile  --input <dir> --db <file.sqlite> --out <dir> [--bucket <name>]
 *   node ops/data-migration/src/cli.mjs all        --input <dir> --db <file.sqlite> --out <dir> [--bucket <name>]
 *
 * Read-only against Google: the input is a CSV/JSON export the operator
 * supplies. There is no Google credential, API client or write path here,
 * by design.
 *
 * No upload or delete is ever performed. file_objects rows are created in
 * state 'pending_upload'.
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve, basename } from 'node:path';

import { readSheetExport, toCsv } from './lib/csv.mjs';
import { ExceptionRegister } from './lib/exceptions.mjs';
import { applyMigrations, openDatabase, digest } from './lib/sqlite.mjs';
import { buildDataset, digestSource } from './transform.mjs';
import { buildManifest } from './manifest.mjs';
import { importDataset } from './import.mjs';
import { reconcile } from './reconcile.mjs';

/** Sheet -> accepted file names. First match wins. */
const SHEET_FILES = {
  Users: ['Users.csv', 'Users.json'],
  Employees: ['Employees.csv', 'Employees.json'],
  Departments: ['Departments.csv', 'Departments.json'],
  Positions: ['Positions.csv', 'Positions.json'],
  ShiftMaster: ['ShiftMaster.csv', 'ShiftMaster.json'],
  Roster: ['Roster.json', 'Roster.csv'],
  RosterMeta: ['RosterMeta.csv', 'RosterMeta.json'],
  RosterArchive: ['RosterArchive.csv', 'RosterArchive.json', 'ROSTER_ARCHIVE.csv'],
  Attendance: ['Attendance.csv', 'Attendance.json'],
  Requests: ['Requests.csv', 'Requests.json'],
  PayrollHistory: ['PayrollHistory.csv', 'PayrollHistory.json'],
  Payslips: ['Payslips.csv', 'Payslips.json'],
  LeaveBalance: ['LeaveBalance.csv', 'LeaveBalance.json'],
  AuditLog: ['AuditLog.csv', 'AuditLog.json'],
  Settings: ['Settings.csv', 'Settings.json'],
  PushSubscriptions: ['PushSubscriptions.csv', 'PushSubscriptions.json'],
  Announcements: ['Announcements.csv', 'Announcements.json'],
  AnnouncementReads: ['AnnouncementReads.csv', 'AnnouncementReads.json'],
};

const MANIFEST_COLUMNS = [
  'legacy_drive_id', 'purpose', 'content_type', 'byte_size', 'checksum_sha256',
  'md5_checksum', 'bucket_name', 'object_key', 'retention_class', 'state',
  'owner_user_ref', 'owner_employee_ref', 'attendance_ref', 'request_ref',
  'asset_kind', 'work_date', 'source',
];

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        args[key] = true;
      } else {
        args[key] = next;
        i += 1;
      }
    } else {
      args._.push(token);
    }
  }
  return args;
}

/** Load every recognised sheet export from the input directory. */
function loadRaw(inputDir) {
  const dir = resolve(inputDir);
  if (!existsSync(dir)) {
    throw new Error(`input_directory_not_found: ${dir}`);
  }
  const raw = {};
  const loaded = [];
  const missing = [];

  for (const [sheet, candidates] of Object.entries(SHEET_FILES)) {
    const file = candidates.map((name) => join(dir, name)).find((p) => existsSync(p));
    if (!file) {
      missing.push(sheet);
      continue;
    }
    const parsed = readSheetExport(readFileSync(file, 'utf8'), { sheetName: sheet });
    raw[sheet] = parsed.rows;
    loaded.push({ sheet, file: basename(file), rows: parsed.rows.length, format: parsed.format });
  }

  const extra = readdirSync(dir).filter(
    (f) => !Object.values(SHEET_FILES).flat().includes(f),
  );

  return { raw, loaded, missing, extra, dir };
}

/** Build the dataset plus the manifest, shared by every subcommand. */
function prepare(inputDir, bucket, register) {
  const { raw, loaded, missing, extra } = loadRaw(inputDir);
  const dataset = buildDataset(raw, {
    now: new Date().toISOString(),
    exportedAt: inferExportedAt(raw),
    exceptions: register,
  });

  // Merge references harvested from the export with an operator-supplied
  // Drive inventory, which is the only source of byte size and checksum.
  const inventoryPath = join(resolve(inputDir), 'drive-inventory.json');
  const inventory = existsSync(inventoryPath) ? readFileSync(inventoryPath, 'utf8') : null;
  const inventoryRows = inventory ? JSON.parse(inventory) : [];

  const byDriveId = new Map();
  for (const row of inventoryRows) {
    const id = String(row.legacy_drive_id || row.drive_file_id || row.id || '').trim();
    if (!id) continue;
    byDriveId.set(id, { ...(byDriveId.get(id) || {}), ...row, legacy_drive_id: id });
  }
  for (const ref of dataset.drive_references) {
    const existing = byDriveId.get(ref.legacy_drive_id);
    if (existing) {
      byDriveId.set(ref.legacy_drive_id, {
        ...ref,
        ...existing,
        // Reference-derived context wins for key segments; the inventory
        // supplies size, checksum, content type and original name.
        link: existing.link || ref.link,
        owner_employee_ref: ref.owner_employee_ref || existing.owner_employee_ref || null,
        owner_user_ref: ref.owner_user_ref || existing.owner_user_ref || null,
        attendance_ref: ref.attendance_ref || existing.attendance_ref || null,
        request_ref: ref.request_ref || existing.request_ref || null,
        work_date: ref.work_date || existing.work_date || null,
        asset_kind: ref.asset_kind || existing.asset_kind || null,
      });
    } else {
      register.add('drive_reference_absent_from_inventory', {
        severity: 'warning', entity: 'file_manifest', legacyRef: ref.source,
        detail: { note: 'no size or checksum available; the row stays pending_upload' },
      });
      byDriveId.set(ref.legacy_drive_id, ref);
    }
  }

  const manifest = buildManifest([...byDriveId.values()], { bucket, exceptions: register });
  dataset.manifest_rows = manifest.rows;
  dataset.meta.manifest = manifest.stats;

  return { dataset, manifest, loaded, missing, extra, inventoryCount: inventoryRows.length };
}

function inferExportedAt(raw) {
  const metaPathCandidates = ['export-meta.json'];
  for (const row of raw.PayrollHistory || []) {
    if (row.ImportedAt) return String(row.ImportedAt);
  }
  void metaPathCandidates;
  return null;
}

// ---------------------------------------------------------------------

function cmdValidate(args) {
  const register = new ExceptionRegister();
  const { dataset, manifest, loaded, missing, extra, inventoryCount } = prepare(
    args.input, args.bucket, register,
  );
  const exceptions = register.toJSON();

  const report = {
    ok: true,
    sheets_loaded: loaded,
    sheets_missing: missing,
    unexpected_files_in_input: extra,
    drive_inventory_rows: inventoryCount,
    source_digest: dataset.meta.source_digest,
    counts: dataset.meta.counts,
    manifest: manifest.stats,
    exceptions,
    notes: [
      'Read-only: no Google access, no Cloudflare access, no network.',
      'Secrets found in a Settings export are refused and reported, never imported.',
      'Nothing is uploaded or deleted; file_objects would be pending_upload only.',
    ],
  };
  report.ok = register.bySeverity('blocker').length === 0;
  emitJson(report, args.out ? `${args.out}/validate.json` : null);
  printSummary('validate', report, register);
  return 0;
}

function cmdTransform(args) {
  const register = new ExceptionRegister();
  const { dataset } = prepare(args.input, args.bucket, register);
  const serializable = {
    ...dataset,
    meta: { ...dataset.meta, exceptions: register.toJSON() },
  };
  emitJson(serializable, args.out || null);
  printSummary('transform', { counts: dataset.meta.counts }, register);
  return 0;
}

function cmdManifest(args) {
  const register = new ExceptionRegister();
  const { manifest } = prepare(args.input, args.bucket, register);
  const outDir = args.out;
  if (!outDir) {
    emitJson({ stats: manifest.stats, rows: manifest.rows }, null);
    printSummary('manifest', { manifest: manifest.stats }, register);
    return 0;
  }
  ensureDir(outDir);
  writeFileSync(join(outDir, 'file-manifest.json'), `${JSON.stringify({
    generated_at: new Date().toISOString(),
    stats: manifest.stats,
    rows: manifest.rows,
  }, null, 2)}\n`, 'utf8');
  writeFileSync(join(outDir, 'file-manifest.csv'), toCsv(manifest.rows, MANIFEST_COLUMNS), 'utf8');
  printSummary('manifest', { manifest: manifest.stats, out: outDir }, register);
  return 0;
}

/**
 * Import into a database.
 *
 * The database is created only if it does not exist, and migrations are
 * applied idempotently. That is what makes "import the same export twice"
 * a real test rather than a test of a fresh database each time.
 * --fresh discards any existing database first.
 */
function cmdImport(args) {
  const dbPath = resolve(args.db);
  const register = new ExceptionRegister();

  if (args.fresh) rmSync(dbPath, { force: true });
  const db = openDatabase(dbPath);
  applyMigrations(db);

  const { dataset } = prepare(args.input, args.bucket, register);
  const result = importDataset(db, dataset, {
    environment: String(args.environment || 'local'),
    kind: String(args.kind || 'import'),
    force: Boolean(args.force),
    register,
  });

  if (args.out) {
    ensureDir(args.out);
    writeFileSync(join(args.out, 'import-result.json'), `${JSON.stringify({
      migration_run_id: result.migrationRunId,
      skipped: result.skipped,
      reason: result.reason || null,
      counts: result.counts,
      summary: result.summary || null,
      exceptions: register.toJSON(),
    }, null, 2)}\n`, 'utf8');
  }
  db.close();
  printSummary('import', {
    source_digest: dataset.meta.source_digest,
    migration_run_id: result.migrationRunId,
    skipped: result.skipped || false,
    reason: result.reason || null,
  }, register);
  return 0;
}

function cmdReconcile(args) {
  const dbPath = resolve(args.db);
  const register = new ExceptionRegister();
  if (!existsSync(dbPath)) {
    process.stderr.write(`database_not_found: ${dbPath}\n`);
    return 1;
  }
  const db = openDatabase(dbPath, { create: false });
  const { dataset, manifest } = prepare(args.input, args.bucket, register);

  const result = reconcile(db, dataset, {
    manifest,
    generatedAt: new Date().toISOString(),
    register,
  });
  db.close();

  if (args.out) {
    ensureDir(args.out);
    writeFileSync(join(args.out, 'reconciliation-report.json'), `${JSON.stringify(result.report, null, 2)}\n`, 'utf8');
    writeFileSync(join(args.out, 'reconciliation-report.md'), result.markdown, 'utf8');
    writeFileSync(join(args.out, 'exceptions.csv'), result.exceptionsCsv, 'utf8');
    writeFileSync(join(args.out, 'exceptions.json'), `${JSON.stringify(result.exceptions, null, 2)}\n`, 'utf8');
  } else {
    process.stdout.write(result.markdown);
  }
  printSummary('reconcile', { ok: result.report.ok, verdict: result.report.verdict }, result.register);
  return result.report.ok ? 0 : 2;
}

function cmdAll(args) {
  const outDir = resolve(args.out);
  const dbPath = resolve(args.db);
  ensureDir(outDir);

  // One shared register so the manifest, the import and the reconciliation
  // all contribute to a single exception register.
  const register = new ExceptionRegister();
  const { dataset, manifest, loaded, missing } = prepare(args.input, args.bucket, register);

  writeFileSync(join(outDir, 'file-manifest.json'), `${JSON.stringify({
    generated_at: new Date().toISOString(), stats: manifest.stats, rows: manifest.rows,
  }, null, 2)}\n`, 'utf8');
  writeFileSync(join(outDir, 'file-manifest.csv'), toCsv(manifest.rows, MANIFEST_COLUMNS), 'utf8');

  rmSync(dbPath, { force: true });
  const db = openDatabase(dbPath);
  applyMigrations(db);
  const imported = importDataset(db, dataset, {
    environment: String(args.environment || 'local'),
    force: Boolean(args.force),
    register,
  });

  const result = reconcile(db, dataset, { manifest, generatedAt: new Date().toISOString(), register });
  db.close();

  writeFileSync(join(outDir, 'reconciliation-report.json'), `${JSON.stringify(result.report, null, 2)}\n`, 'utf8');
  writeFileSync(join(outDir, 'reconciliation-report.md'), result.markdown, 'utf8');
  writeFileSync(join(outDir, 'exceptions.csv'), result.exceptionsCsv, 'utf8');
  writeFileSync(join(outDir, 'exceptions.json'), `${JSON.stringify(result.exceptions, null, 2)}\n`, 'utf8');
  writeFileSync(join(outDir, 'run-summary.json'), `${JSON.stringify({
    sheets_loaded: loaded,
    sheets_missing: missing,
    source_digest: dataset.meta.source_digest,
    counts: dataset.meta.counts,
    manifest: manifest.stats,
    import: {
      migration_run_id: imported.migrationRunId,
      skipped: imported.skipped,
      reason: imported.reason || null,
      summary: imported.summary || null,
    },
    reconciliation: {
      ok: result.report.ok,
      verdict: result.report.verdict,
      checks: result.report.checks,
    },
    exceptions: register.toJSON(),
  }, null, 2)}\n`, 'utf8');

  printSummary('all', {
    source_digest: dataset.meta.source_digest,
    sheets: `${loaded.length} loaded, ${missing.length} missing`,
    migration_run_id: imported.migrationRunId,
    ok: result.report.ok,
    verdict: result.report.verdict,
    out: outDir,
  }, register);
  return result.report.ok ? 0 : 2;
}

// ---------------------------------------------------------------------

function ensureDir(dir) {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
}

function emitJson(value, outPath) {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  if (!outPath) {
    process.stdout.write(text);
    return;
  }
  ensureDir(resolve(outPath, '..'));
  writeFileSync(resolve(outPath), text, 'utf8');
}

function printSummary(command, payload, register) {
  const exceptions = register.toJSON();
  if (payload.source_digest) process.stdout.write(`[${command}] source_digest=${payload.source_digest}\n`);
  if (payload.counts) process.stdout.write(`[${command}] counts=${JSON.stringify(payload.counts)}\n`);
  if (payload.manifest) process.stdout.write(`[${command}] manifest=${JSON.stringify(payload.manifest)}\n`);
  if (payload.verdict) process.stdout.write(`[${command}] ${payload.verdict}\n`);
  process.stdout.write(
    `[${command}] exceptions=${exceptions.count} distinct / ${exceptions.total_occurrences} occurrences `
    + `${JSON.stringify(exceptions.by_severity)}\n`,
  );
}

const COMMANDS = {
  validate: cmdValidate,
  transform: cmdTransform,
  manifest: cmdManifest,
  import: cmdImport,
  reconcile: cmdReconcile,
  all: cmdAll,
};

function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0];
  const handler = COMMANDS[command];

  if (!handler) {
    process.stderr.write(`usage: cli.mjs <${Object.keys(COMMANDS).join('|')}> --input <dir> [...]\n`);
    return 64;
  }
  if (!args.input && command !== 'transform') {
    process.stderr.write('--input <dir> is required (the directory holding the operator CSV/JSON exports)\n');
    return 64;
  }
  if ((command === 'import' || command === 'reconcile' || command === 'all') && !args.db) {
    process.stderr.write('--db <file.sqlite> is required\n');
    return 64;
  }

  try {
    return handler(args);
  } catch (error) {
    if (process.env.FEAST_DEBUG) {
      process.stderr.write(`${error.stack}\n`);
    } else {
      process.stderr.write(`error: ${error.message}\n`);
    }
    return 1;
  }
}

process.exitCode = main();

export { parseArgs, loadRaw, MANIFEST_COLUMNS };
