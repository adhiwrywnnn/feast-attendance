/**
 * Drive file manifest: legacy Drive ID -> deterministic R2 object key.
 *
 * This module only computes and reports. It does not upload to R2, does not
 * read from Drive, and does not delete anything on either side. Every
 * produced file_objects row is created in state 'pending_upload'; a row may
 * only become 'active' after a separate transfer process has verified byte
 * size and checksum, which does not exist yet.
 *
 * Key convention, from docs/cloudflare-migration/01 §7:
 *   profiles/{employee-or-user-id}/{uuid}.{ext}
 *   attendance/{yyyy}/{mm}/{employee-id}/{attendance-id}/{checkin-or-checkout}.{ext}
 *   medical/{yyyy}/{request-id}/{uuid}.{ext}
 *   payroll-assets/{kind}/{uuid}.{ext}
 *   exports/{yyyy}/{mm}/{job-id}/{file-name}
 *
 * Determinism: the {uuid} segment is derived from the legacy Drive ID and
 * the purpose via SHA-256, so regenerating the manifest for the same
 * inventory always yields the same keys. Nothing random is involved.
 *
 * No key may contain a name, phone number, username or other sensitive
 * text, so the original filename is never used except for the exports
 * prefix, where it is sanitized first.
 */

import { digest } from './lib/sqlite.mjs';
import { normalizeText } from './lib/normalize.mjs';

/** Content type -> extension. Reverse of DriveService.gs extFromMime_. */
const EXT_BY_TYPE = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'image/avif': 'avif',
  'application/pdf': 'pdf',
  'font/ttf': 'ttf',
  'font/otf': 'otf',
  'font/woff': 'woff',
  'font/woff2': 'woff2',
  'application/octet-stream': 'bin',
};

const ALLOWED_IMAGE_TYPES = new Set([
  'image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif',
  'image/heic', 'image/heif', 'image/avif',
]);

/** Purpose -> retention class used in file_objects.retention_class. */
const RETENTION_CLASS = {
  profile: 'profile_photo',
  attendance_checkin: 'selfie',
  attendance_checkout: 'selfie',
  medical: 'medical_document',
  payroll_asset: 'payroll_asset',
  payslip_pdf: 'payslip_pdf',
  export: 'export',
};

/**
 * Derive a stable UUID-shaped token from the legacy Drive ID and purpose.
 *
 * Shape only: the value is derived, not random. Four independent digests are
 * concatenated so there is enough material for the 32 hex digits a UUID
 * needs, and the version/variant bits are set so the result is recognisably
 * a derived identifier rather than a random v4 UUID.
 */
export function deterministicToken(legacyDriveId, purpose) {
  const seed = `${legacyDriveId}\u0000${purpose}`;
  const material = [
    digest(seed),
    digest(`a${seed}`),
    digest(`b${seed}`),
    digest(`c${seed}`),
  ].join('');

  return [
    material.slice(0, 8),
    material.slice(8, 12),
    `4${material.slice(13, 16)}`,
    `${((parseInt(material[16], 16) & 0x3) | 0x8).toString(16)}${material.slice(17, 20)}`,
    material.slice(20, 32),
  ].join('-');
}

/** Strip a filename down to a safe export segment. */
export function sanitizeFileName(name) {
  const base = String(name || 'export')
    .replace(/^.*[\\/]/, '')
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .toLowerCase();
  return base || 'export';
}

/**
 * Compute the object key for one manifest entry.
 * Returns { key, fallback: bool }.
 */
export function objectKeyFor(entry) {
  const ext = EXT_BY_TYPE[String(entry.content_type || '').toLowerCase()] || 'bin';
  const token = deterministicToken(entry.legacy_drive_id, entry.purpose);
  let fallback = false;

  switch (entry.purpose) {
    case 'profile': {
      const owner = entry.owner_user_ref || entry.owner_employee_ref;
      if (!owner) fallback = true;
      return { key: `profiles/${owner || token}/${token}.${ext}`, fallback };
    }
    case 'attendance_checkin':
    case 'attendance_checkout': {
      const kind = entry.purpose === 'attendance_checkin' ? 'checkin' : 'checkout';
      const date = String(entry.work_date || '');
      if (!entry.owner_employee_ref || !entry.attendance_ref || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        fallback = true;
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return {
          key: `attendance/unknown/${entry.owner_employee_ref || token}/${entry.attendance_ref || token}/${kind}.${ext}`,
          fallback: true,
        };
      }
      const [year, month] = date.split('-');
      return {
        key: `attendance/${year}/${month}/${entry.owner_employee_ref || token}/${entry.attendance_ref || token}/${kind}.${ext}`,
        fallback,
      };
    }
    case 'medical': {
      const date = String(entry.work_date || '');
      const year = /^\d{4}/.test(date) ? date.slice(0, 4) : 'unknown';
      if (!entry.request_ref) fallback = true;
      return { key: `medical/${year}/${entry.request_ref || token}/${token}.${ext}`, fallback };
    }
    case 'payroll_asset': {
      const kind = sanitizeFileName(entry.asset_kind || 'asset');
      return { key: `payroll-assets/${kind}/${token}.${ext}`, fallback: false };
    }
    case 'payslip_pdf': {
      const kind = sanitizeFileName(entry.asset_kind || 'payslip');
      return { key: `payroll-assets/${kind}/${token}.${ext}`, fallback: false };
    }
    case 'export': {
      const date = String(entry.work_date || '');
      const yearMonth = /^\d{4}-\d{2}/.test(date) ? date.slice(0, 7).replace('-', '/') : 'unknown';
      const fileName = sanitizeFileName(entry.original_name);
      if (!entry.job_ref) fallback = true;
      return { key: `exports/${yearMonth}/${entry.job_ref || token}/${fileName}`, fallback };
    }
    default:
      return { key: `unmapped/${token}.${ext}`, fallback: true };
  }
}

/**
 * Build the manifest.
 *
 * @param inventory array of
 *   { legacy_drive_id, purpose, content_type, byte_size?, checksum_sha256?,
 *     md5_checksum?, original_name?, owner_user_ref?, owner_employee_ref?,
 *     attendance_ref?, request_ref?, asset_kind?, job_ref?, work_date? }
 * @param opts { bucket, exceptions }
 */
export function buildManifest(inventory, { bucket = 'REPLACE_ME_BUCKET', exceptions = null } = {}) {
  const rows = [];
  const seenDriveIds = new Set();
  const seenKeys = new Set();

  for (const item of inventory || []) {
    const legacyDriveId = normalizeText(item.legacy_drive_id || item.drive_file_id || item.id);
    if (!legacyDriveId) {
      exceptions?.add('manifest_entry_missing_drive_id', {
        severity: 'error', entity: 'file_manifest',
      });
      continue;
    }
    if (seenDriveIds.has(legacyDriveId)) {
      // One Drive file maps to exactly one R2 object.
      exceptions?.add('manifest_duplicate_drive_id', {
        severity: 'error', entity: 'file_manifest', legacyRef: legacyDriveId,
      });
      continue;
    }
    seenDriveIds.add(legacyDriveId);

    const purpose = normalizeText(item.purpose);
    if (!RETENTION_CLASS[purpose]) {
      exceptions?.add('manifest_unknown_purpose', {
        severity: 'error', entity: 'file_manifest', legacyRef: legacyDriveId, detail: { purpose },
      });
      continue;
    }

    const contentType = normalizeText(item.content_type || item.mime_type)?.toLowerCase() || null;
    if (!contentType) {
      exceptions?.add('manifest_missing_content_type', {
        severity: 'error', entity: 'file_manifest', legacyRef: legacyDriveId,
      });
      continue;
    }
    if ((purpose === 'profile' || purpose.startsWith('attendance_')) && !ALLOWED_IMAGE_TYPES.has(contentType)) {
      // The legacy upload path only accepts images for selfies and profile
      // photos (assertImageDataUri_).
      exceptions?.add('manifest_unexpected_content_type_for_image_purpose', {
        severity: 'warning', entity: 'file_manifest', legacyRef: legacyDriveId,
        detail: { content_type: contentType, purpose },
      });
    }
    if (purpose === 'medical' && contentType !== 'application/pdf' && !ALLOWED_IMAGE_TYPES.has(contentType)) {
      exceptions?.add('manifest_unexpected_content_type_for_medical', {
        severity: 'warning', entity: 'file_manifest', legacyRef: legacyDriveId,
        detail: { content_type: contentType, note: 'legacy accepts image/* or application/pdf' },
      });
    }

    const byteSize = Number.isFinite(Number(item.byte_size)) ? Number(item.byte_size) : 0;
    if (!Number.isFinite(Number(item.byte_size))) {
      exceptions?.add('manifest_missing_byte_size', {
        severity: 'warning', entity: 'file_manifest', legacyRef: legacyDriveId,
        detail: { note: 'size is required before a row may become active' },
      });
    }

    const checksum = normalizeText(item.checksum_sha256 || item.sha256)?.toLowerCase() || null;
    const md5 = normalizeText(item.md5_checksum);
    if (!checksum && md5) {
      exceptions?.add('manifest_only_md5_available', {
        severity: 'warning', entity: 'file_manifest', legacyRef: legacyDriveId,
        detail: { note: 'Drive exports MD5; file_objects.checksum_sha256 expects SHA-256' },
      });
    } else if (!checksum) {
      exceptions?.add('manifest_missing_checksum', {
        severity: 'warning', entity: 'file_manifest', legacyRef: legacyDriveId,
        detail: { note: 'checksum is required before a row may become active' },
      });
    }

    const entry = {
      legacy_drive_id: legacyDriveId,
      purpose,
      content_type: contentType,
      byte_size: byteSize,
      checksum_sha256: checksum,
      md5_checksum: md5,
      original_name: normalizeText(item.original_name),
      owner_user_ref: normalizeText(item.owner_user_ref),
      owner_employee_ref: normalizeText(item.owner_employee_ref),
      attendance_ref: normalizeText(item.attendance_ref),
      request_ref: normalizeText(item.request_ref),
      asset_kind: normalizeText(item.asset_kind),
      job_ref: normalizeText(item.job_ref),
      work_date: normalizeText(item.work_date),
    };

    const { key, fallback } = objectKeyFor(entry);
    if (fallback) {
      exceptions?.add('manifest_key_context_missing', {
        severity: 'warning', entity: 'file_manifest', legacyRef: legacyDriveId,
        detail: { purpose, key, note: 'key segments were derived from the drive id instead of real context' },
      });
    }
    if (seenKeys.has(key)) {
      exceptions?.add('manifest_duplicate_object_key', {
        severity: 'error', entity: 'file_manifest', legacyRef: legacyDriveId, detail: { key },
      });
      continue;
    }
    seenKeys.add(key);

    rows.push({
      ...entry,
      bucket_name: normalizeText(item.bucket_name) || bucket,
      object_key: key,
      retention_class: RETENTION_CLASS[purpose],
      // Always pending_upload here. Activating is a future, separate step.
      state: 'pending_upload',
    });
  }

  return {
    rows,
    stats: {
      total: rows.length,
      by_purpose: rows.reduce((acc, r) => {
        acc[r.purpose] = (acc[r.purpose] || 0) + 1;
        return acc;
      }, {}),
      total_bytes: rows.reduce((sum, r) => sum + (r.byte_size || 0), 0),
      with_checksum: rows.filter((r) => r.checksum_sha256).length,
      with_size: rows.filter((r) => r.byte_size > 0).length,
      bucket: normalizeText(bucket) || null,
      bucket_is_placeholder: !normalizeText(bucket) || /^REPLACE_ME/.test(String(bucket)),
    },
  };
}

/**
 * Manifest rows -> file_objects rows.
 *
 * owner_*_id columns are resolved by the caller through the resolvers,
 * because the manifest is generated before the entities exist in D1.
 */
export function manifestToFileObjectRows(manifestRows, {
  now = new Date().toISOString(),
  migrationRunId = null,
  resolvers = {},
} = {}) {
  const { userIdFor, employeeIdFor } = resolvers;
  return manifestRows.map((row) => {
    const ownerUserId = row.owner_user_ref && userIdFor ? (userIdFor(row.owner_user_ref) || null) : null;
    const ownerEmployeeId = row.owner_employee_ref && employeeIdFor
      ? (employeeIdFor(row.owner_employee_ref) || null)
      : null;
    return {
      id: `fob_${digest(`${row.bucket_name}\u0000${row.object_key}`)}`,
      purpose: row.purpose,
      bucket_name: row.bucket_name,
      object_key: row.object_key,
      owner_user_id: ownerUserId,
      owner_employee_id: ownerEmployeeId,
      content_type: row.content_type,
      byte_size: row.byte_size || 0,
      checksum_sha256: row.checksum_sha256,
      original_name_safe: row.purpose === 'export' ? sanitizeFileName(row.original_name) : null,
      legacy_drive_id: row.legacy_drive_id,
      state: 'pending_upload',
      retention_class: row.retention_class,
      source_migration_run_id: migrationRunId,
      created_at: now,
      updated_at: now,
      expires_at: null,
      deleted_at: null,
    };
  });
}
