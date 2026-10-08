/**
 * Exception register.
 *
 * Rule from docs/cloudflare-migration/02 §12.4: invalid data must not be
 * dropped silently. Every transform anomaly, every rejected row and every
 * reconciliation mismatch lands here with a stable code, so the register
 * can be diffed between runs and reviewed by a human.
 */

export const SEVERITIES = ['info', 'warning', 'error', 'blocker'];

export class ExceptionRegister {
  constructor() {
    /** @type {Array<{code:string,severity:string,entity:string,legacy_ref:string|null,detail:any}>} */
    this.entries = [];
    this._seen = new Set();
  }

  /**
   * Record one exception. Repeated occurrences of the same
   * (code, entity, legacy_ref) collapse into a count so a single systemic
   * defect does not produce thousands of identical lines.
   */
  add(code, { severity = 'warning', entity = null, legacyRef = null, detail = null } = {}) {
    if (!SEVERITIES.includes(severity)) severity = 'warning';
    const ref = legacyRef === null || legacyRef === undefined ? '' : String(legacyRef);
    const fingerprint = `${code}|${entity || ''}|${ref}`;
    const existing = this.entries.find(
      (e) => e.code === code && e.entity === entity && (e.legacy_ref || '') === ref,
    );
    if (existing) {
      existing.count += 1;
      return existing;
    }
    const entry = { code, severity, entity, legacy_ref: ref || null, detail, count: 1 };
    this.entries.push(entry);
    this._seen.add(fingerprint);
    return entry;
  }

  /** Record a transform anomaly in the shape the transforms produce. */
  addAnomaly(anomaly, context = {}) {
    if (!anomaly) return null;
    const { entity, legacyRef, column, ...rest } = context;
    return this.add(anomaly.code, {
      severity: 'warning',
      entity,
      legacyRef,
      detail: anomaly.detail ?? rest ?? null,
    });
  }

  /** Adopt the anomalies produced while transforming a row. */
  absorb(results, context = {}) {
    for (const result of results) {
      if (result && result.anomaly) this.addAnomaly(result.anomaly, context);
    }
  }

  get count() {
    return this.entries.length;
  }

  get totalOccurrences() {
    return this.entries.reduce((sum, e) => sum + e.count, 0);
  }

  bySeverity(severity) {
    return this.entries.filter((e) => e.severity === severity);
  }

  byEntity(entity) {
    return this.entries.filter((e) => e.entity === entity);
  }

  byCode(code) {
    return this.entries.filter((e) => e.code === code);
  }

  /** A register with any blocker or error fails the import gate. */
  hasBlockingIssues() {
    return this.entries.some((e) => e.severity === 'error' || e.severity === 'blocker');
  }

  toJSON() {
    const sorted = [...this.entries].sort((a, b) => {
      if (a.severity !== b.severity) return severityRank(b.severity) - severityRank(a.severity);
      return a.code.localeCompare(b.code);
    });
    return {
      count: sorted.length,
      total_occurrences: sorted.reduce((sum, e) => sum + e.count, 0),
      by_severity: countBy(sorted, 'severity'),
      by_code: countBy(sorted, 'code'),
      by_entity: countBy(sorted, 'entity'),
      entries: sorted,
    };
  }
}

function severityRank(severity) {
  return SEVERITIES.indexOf(severity);
}

function countBy(entries, field) {
  const out = {};
  for (const entry of entries) {
    const key = entry[field] || '(none)';
    out[key] = (out[key] || 0) + entry.count;
  }
  return out;
}

/** Flatten an exception entry to CSV columns. */
export function exceptionToRow(entry) {
  return {
    severity: entry.severity,
    code: entry.code,
    entity: entry.entity || '',
    legacy_ref: entry.legacy_ref || '',
    count: entry.count,
    detail_json: entry.detail === null || entry.detail === undefined ? '' : JSON.stringify(entry.detail),
  };
}
