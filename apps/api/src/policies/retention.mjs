/**
 * Approved retention policy registry.
 *
 * The policy is intentionally code-owned after the business decision. D1
 * settings may not silently change legal retention periods. Unspecified file
 * classes remain undecided and are never deleted by an automated job.
 */

import {
  attendanceRetentionExpiry,
  auditArchiveEligibleAt,
  isExpiredAt,
  medicalRetentionExpiry,
} from '../../../../packages/policy/retention.mjs';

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
  ['attendance_checkin', {
    retentionClass: 'selfie', decided: true, days: 30, mode: 'roster_period_end',
    note: 'Selfie expires 30 days after the 26th-to-25th roster period ends.',
  }],
  ['attendance_checkout', {
    retentionClass: 'selfie', decided: true, days: 30, mode: 'roster_period_end',
    note: 'Selfie expires 30 days after the 26th-to-25th roster period ends.',
  }],
  ['medical', {
    retentionClass: 'medical_document', decided: true, days: 365, mode: 'approved_at',
    note: 'Sick-letter expiry is one calendar year after SickLeave approval.',
  }],
  ['profile', {
    retentionClass: 'profile_photo', decided: false, days: null, mode: null,
    note: 'Profile-photo retention is not approved for automated cleanup.',
  }],
  ['payroll_asset', {
    retentionClass: 'payroll_asset', decided: false, days: null, mode: null,
    note: 'Payroll-asset retention is not approved for automated cleanup.',
  }],
  ['payslip_pdf', {
    retentionClass: 'payslip_pdf', decided: false, days: null, mode: null,
    note: 'Payslip PDFs are generated on demand and are not retained by default.',
  }],
  ['export', {
    retentionClass: 'export', decided: false, days: null, mode: null,
    note: 'Export retention is not approved for automated cleanup.',
  }],
]);

/** Audit events stay append-only for five calendar years before archiving. */
export const AUDIT_RETENTION = {
  decided: true,
  years: 5,
  days: null,
  mode: 'archive',
  note: 'Audit events are archived after five calendar years; source rows remain append-only.',
};

/** Return a copy so callers cannot mutate the registry. */
export function loadDecisions() {
  return new Map([...DECISIONS.entries()].map(([key, value]) => [key, { ...value }]));
}

export function decisionFor(decisions, purpose) {
  return decisions?.get(purpose) || { decided: false, days: null, mode: null };
}

export function isDecided(entry) {
  return Boolean(entry?.decided);
}

/** Calculate the expiry for a new/linked file using its business metadata. */
export function expiryForFile({ purpose, workDate = null, approvedAt = null } = {}) {
  if (purpose === 'attendance_checkin' || purpose === 'attendance_checkout') {
    return attendanceRetentionExpiry(workDate);
  }
  if (purpose === 'medical') return medicalRetentionExpiry(approvedAt);
  return null;
}

export { attendanceRetentionExpiry, auditArchiveEligibleAt, medicalRetentionExpiry };

/**
 * Select file objects a cleanup run may process. `legal_hold_active` can be
 * populated by the repository query; no caller may delete held data.
 */
export function selectExpiredForCleanup(decisions, files, now = new Date()) {
  const eligible = [];
  const skipped = [];
  for (const file of files || []) {
    if (file.legal_hold_active || file.legal_hold === true) {
      skipped.push({ id: file.id, purpose: file.purpose, reason: 'legal_hold' });
      continue;
    }
    const entry = decisionFor(decisions, file.purpose);
    if (!isDecided(entry)) {
      skipped.push({ id: file.id, purpose: file.purpose, reason: 'retention_undecided' });
      continue;
    }
    if (!file.expires_at || !isExpiredAt(file.expires_at, now)) continue;
    eligible.push(file);
  }
  return { eligible, skipped };
}
