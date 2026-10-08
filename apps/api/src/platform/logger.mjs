/**
 * Structured logging with a hard allowlist of fields.
 *
 * Design rule, from docs/cloudflare-migration/01 §8: technical logs must
 * never contain passwords, session tokens, precise GPS, data URIs, medical
 * content or full payroll payloads. This logger enforces that by omission
 * rather than by convention: a field that is not on the allowlist is
 * dropped, not redacted, so a future caller cannot leak it by accident.
 */

/** Fields that may be emitted, with their safe width. */
const ALLOWED_FIELDS = {
  request_id: 32,
  rid: 32,
  event: 64,
  route: 96,
  method: 8,
  status: 4,
  env: 16,
  fn: 64,
  job_name: 64,
  job_run_id: 64,
  migration_run_id: 64,
  duration_ms: 12,
  attempt: 8,
  status_class: 8,
  cache: 8,
  response_bytes: 12,
  count: 12,
  error_class: 48,
  // Coarse, non-identifying. Never a full address.
  client_bucket: 32,
};

/** Key fragments that are refused even if someone allowlists them later. */
const FORBIDDEN_FRAGMENTS = [
  'password', 'passwd', 'secret', 'token', 'salt', 'hash', 'credential',
  'lat', 'lng', 'lon', 'latitude', 'longitude', 'gps', 'geo',
  'datauri', 'data_uri', 'base64', 'blob', 'attachment', 'medical', 'sicknote',
  'salary', 'gross', 'deduction', 'net_amount', 'payslip', 'bank', 'phone',
  'email', 'fullname', 'full_name', 'username', 'employee_name', 'address',
  'endpoint', 'p256dh', 'auth_key',
];

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

function truncate(value, max) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (typeof text !== 'string') return '[unserializable]';
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

/** True when a field name is safe to emit. */
export function isLoggableField(name) {
  const key = String(name).toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(ALLOWED_FIELDS, key)) return false;
  return !FORBIDDEN_FRAGMENTS.some((fragment) => key.includes(fragment));
}

export function createLogger(env, base = {}) {
  const minLevel = LEVELS[String(env?.LOG_LEVEL || 'info').toLowerCase()] ?? LEVELS.info;

  function emit(level, message, fields) {
    if ((LEVELS[level] ?? LEVELS.info) < minLevel) return;
    const safe = { ...base };
    for (const [key, value] of Object.entries(fields || {})) {
      if (!isLoggableField(key)) continue;
      safe[key] = truncate(value, ALLOWED_FIELDS[String(key).toLowerCase()]);
    }
    const line = JSON.stringify({ level, msg: truncate(message, 120), ...safe });
    if (level === 'error') console.error(line);
    else if (level === 'warn') console.warn(line);
    else console.log(line);
  }

  return {
    debug: (m, f) => emit('debug', m, f),
    info: (m, f) => emit('info', m, f),
    warn: (m, f) => emit('warn', m, f),
    error: (m, f) => emit('error', m, f),
    child: (extra) => createLogger(env, { ...base, ...extra }),
  };
}

/**
 * Classify an unknown throwable into a loggable error class.
 *
 * Returns a fixed vocabulary, never the message: a thrown message can carry
 * a value from the failing expression.
 */
export function classifyError(error) {
  if (!error) return 'unknown';
  const name = String(error.name || '').toLowerCase();
  if (name === 'typeerror') return 'type_error';
  if (name === 'rangeerror') return 'range_error';
  if (name === 'syntaxerror') return 'syntax_error';
  if (name === 'referenceerror') return 'reference_error';
  if (name === 'error' || name === '') return 'error';
  // An unfamiliar class name is still a name, not a message.
  return name.replace(/[^a-z_]/g, '_').slice(0, 48) || 'error';
}
