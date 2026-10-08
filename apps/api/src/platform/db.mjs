/**
 * D1 access helpers.
 *
 * Transaction semantics: D1's `batch()` executes its statements inside a
 * single transaction and rolls back on failure. That is the primary
 * concurrency control for this system — an in-memory Worker lock is not,
 * because an isolate can be evicted mid-request and two isolates can run
 * the same cron tick at once.
 *
 * Every helper uses parameter binding. No caller may concatenate a value
 * into SQL.
 */

/** True when the Worker has a usable D1 binding. */
export function hasDatabase(env) {
  return Boolean(env?.DB && typeof env.DB.prepare === 'function');
}

/**
 * Run `statements` atomically. `statements` is a list of
 * { sql, params } or prepared statements.
 */
export async function transaction(env, statements) {
  if (!hasDatabase(env)) throw new Error('d1_binding_absent');
  if (!Array.isArray(statements) || statements.length === 0) return [];
  const batch = statements.map((s) =>
    (s && typeof s.prepare === 'function' ? s : env.DB.prepare(s.sql).bind(...(s.params || []))));
  return env.DB.batch(batch);
}

/** First row, or null. */
export async function first(env, sql, params = []) {
  if (!hasDatabase(env)) return null;
  return env.DB.prepare(sql).bind(...params).first();
}

/** All rows. */
export async function all(env, sql, params = []) {
  if (!hasDatabase(env)) return [];
  const result = await env.DB.prepare(sql).bind(...params).all();
  return result.results || [];
}

/** Scalar from the first column of the first row. */
export async function scalar(env, sql, params = []) {
  const row = await first(env, sql, params);
  if (!row) return null;
  return Object.values(row)[0];
}

/**
 * Insert a row that must not already exist. Returns true when the row was
 * inserted, false when a uniqueness constraint rejected it.
 *
 * This is the idempotency primitive used by imports and jobs: the caller
 * does not need a lock, the database provides the guarantee.
 */
export async function insertIfAbsent(env, sql, params = []) {
  if (!hasDatabase(env)) throw new Error('d1_binding_absent');
  try {
    await env.DB.prepare(sql).bind(...params).run();
    return true;
  } catch (error) {
    if (isUniqueViolation(error)) return false;
    throw error;
  }
}

/** Insert-or-replace-by-business-key inside one statement. */
export async function upsert(env, sql, params = []) {
  if (!hasDatabase(env)) throw new Error('d1_binding_absent');
  await env.DB.prepare(sql).bind(...params).run();
}

export function isUniqueViolation(error) {
  const message = String(error?.message || error || '');
  return /UNIQUE constraint failed/i.test(message);
}

/**
 * Read the applied migration ledger. Wrangler records applied migrations in
 * the `d1_migrations` table; when it is absent (fresh local file) the
 * result is an empty list rather than an error.
 */
export async function appliedMigrations(env) {
  if (!hasDatabase(env)) return [];
  try {
    return await all(env, 'SELECT name FROM d1_migrations ORDER BY id ASC');
  } catch {
    return [];
  }
}
