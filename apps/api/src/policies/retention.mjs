/**
 * Retention policy registry.
 *
 * Every duration here is UNDECIDED. Phase 0 owns the retention decisions
 * (selfie, medical document, audit, payroll, exported file) and the repo
 * does not have the information to invent them.
 *
 * Therefore this module has no defaults and no fallback values. It refuses
 * to act when a decision is missing, so an unapproved policy can never be
 * silently applied by a cleanup cron. `app_settings` may carry an approved
 * value; until then `isDecided()` is false and callers must skip.
 */

/** Purposes tracked for retention. Mirrors file_objects.purpose. */
export const RETENTION_CLASSES = [
  'attendance_checkin',
  'attendance_checkout',
  'medical',
  'profile',
  'payroll_asset',
  'payslip_pdf',
  'export',
];

const DECISIONS = new Map([
  ['attendance_checkin', { retentionClass: 'selfie', decided: false, days: null, note: 'Selfie retention undecided (Phase 0).' }],
  ['attendance_checkout', { retentionClass: 'selfie', decided: false, days: null, note: 'Selfie retention undecided (Phase 0).' }],
  ['medical', { retentionClass: 'medical_document', decided: false, days: null, note: 'Sick-letter retention undecided (Phase 0).' }],
  ['profile', { retentionClass: 'profile_photo', decided: false, days: null, note: 'Profile photo retention undecided (Phase 0).' }],
  ['payroll_asset', { retentionClass: 'payroll_asset', decided: false, days: null, note: 'Payroll asset retention undecided (Phase 0).' }],
  ['payslip_pdf', { retentionClass: 'payslip_pdf', decided: false, days: null, note: 'Immutable payslip PDF storage undecided (Phase 0).' }],
  ['export', { retentionClass: 'export', decided: false, days: null, note: 'Export retention undecided (Phase 0).' }],
]);

/** Audit retention, tracked separately because audit_events holds no blobs. */
export const AUDIT_RETENTION = { decided: false, days: null, note: 'Audit retention undecided (Phase 0).' };

/**
 * Load approved decisions from app_settings, if any.
 * Expected keys, e.g. `retention.attendance_checkin.days`.
 */
export function loadDecisions(settings = {}) {
  const out = new Map();
  for (const [key, base] of DECISIONS) {
    const days = Number(settings[`retention.${key}.days`]);
    out.set(key, {
      ...base,
      decided: Number.isFinite(days) && days > 0,
      days: Number.isFinite(days) && days > 0 ? days : null,
    });
  }
  return out;
}

export function decisionFor(decisions, purpose) {
  return decisions.get(purpose) || { decided: false, days: null };
}

/** Is this purpose cleared for automated cleanup? */
export function isDecided(entry) {
  return Boolean(entry?.decided && Number.isFinite(entry.days) && entry.days > 0);
}

/**
 * Select the objects a cleanup run may consider.
 *
 * Returns an empty list while the decision is missing — the caller then
 * records a `skipped` job run instead of deleting anything.
 */
export function selectExpiredForCleanup(decisions, files, now = new Date()) {
  const eligible = [];
  const skipped = [];
  for (const file of files || []) {
    const entry = decisionFor(decisions, file.purpose);
    if (!isDecided(entry)) {
      skipped.push({ id: file.id, purpose: file.purpose, reason: 'retention_undecided' });
      continue;
    }
    if (!file.expires_at) continue;
    if (Date.parse(file.expires_at) > now.getTime()) continue;
    eligible.push(file);
  }
  return { eligible, skipped };
}
