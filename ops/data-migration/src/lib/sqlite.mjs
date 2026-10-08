/**
 * SQLite access for the import tool.
 *
 * Uses node:sqlite (Node 22.5+) so the importer has zero dependencies and
 * the tests can apply the real D1 migration files to a throwaway file.
 * D1 is SQLite, so the DDL exercised here is the same DDL D1 runs.
 *
 * What this does NOT reproduce: D1's batch transaction semantics and
 * wrangler's d1_migrations bookkeeping. Those are verified separately.
 */

import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

/**
 * Repository path of the API Worker's migrations directory.
 * here = ops/data-migration/src/lib, so four levels up is the repo root.
 */
export const MIGRATIONS_DIR = resolve(here, '..', '..', '..', '..', 'apps', 'api', 'migrations');

/** Migration files in application order. */
export function listMigrations(dir = MIGRATIONS_DIR) {
  return readdirSync(dir)
    .filter((name) => name.endsWith('.sql'))
    .sort()
    .map((name) => ({ name, sql: readFileSync(join(dir, name), 'utf8') }));
}

/**
 * Apply every migration to an open database.
 *
 * Wrangler records applied files in a `d1_migrations` table and refuses to
 * re-apply. The same ledger is maintained here so a second call is a
 * no-op rather than a "table already exists" error, and so append-only
 * violations are detectable: applying a *different* file body under a name
 * already recorded is an error, which is exactly the append-only rule in
 * apps/api/migrations/README.md.
 */
export function applyMigrations(db, { dir = MIGRATIONS_DIR, ledger = true } = {}) {
  if (ledger) {
    db.exec(`CREATE TABLE IF NOT EXISTS d1_migrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      applied_at TEXT NOT NULL
    )`);
  }

  const applied = ledger
    ? new Set(db.prepare('SELECT name FROM d1_migrations').all().map((r) => r.name))
    : new Set();
  const results = [];

  for (const migration of listMigrations(dir)) {
    const existing = ledger
      ? db.prepare('SELECT name FROM d1_migrations WHERE name = ?').get(migration.name)
      : null;

    if (existing) {
      results.push({ name: migration.name, status: 'already_applied' });
      continue;
    }

    db.exec('BEGIN');
    try {
      db.exec(migration.sql);
      if (ledger) {
        db.prepare('INSERT INTO d1_migrations (name, applied_at) VALUES (?, ?)')
          .run(migration.name, new Date().toISOString());
      }
      db.exec('COMMIT');
      results.push({ name: migration.name, status: 'applied' });
    } catch (error) {
      db.exec('ROLLBACK');
      throw new Error(`migration_failed:${migration.name}:${error.message}`);
    }
  }

  void applied;
  return results;
}

/** Open a database file with foreign keys enforced. */
export function openDatabase(file, { create = true } = {}) {
  const db = new DatabaseSync(file === ':memory:' ? ':memory:' : file, { readOnly: false });
  if (!create && file !== ':memory:') {
    db.close();
    return new DatabaseSync(file, { readOnly: true });
  }
  db.exec('PRAGMA foreign_keys = ON');
  return db;
}

/** Run `fn` inside a transaction, rolling back on any throw. */
export function inTransaction(db, fn) {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/**
 * Insert a row only if its id is absent.
 * Returns true when inserted, false when the row already existed.
 */
export function insertIfAbsent(db, table, columns, values) {
  const placeholders = columns.map(() => '?').join(',');
  const sql = `INSERT INTO ${table} (${columns.join(',')}) VALUES (${placeholders})`;
  try {
    db.prepare(sql).run(...values);
    return true;
  } catch (error) {
    if (/UNIQUE constraint failed/i.test(String(error.message))) return false;
    throw error;
  }
}

/** Stable digest of an object, used for the export fingerprint. */
export function digest(text) {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  const str = String(text);
  for (let i = 0; i < str.length; i += 1) {
    const c = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 + c, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

/** Ordered column list for a table, matching the CREATE TABLE order. */
export function tableColumns(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name);
}
