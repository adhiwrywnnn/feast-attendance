/** Read-only D1 repository for the legacy ShiftMaster contract. */

import { all, hasDatabase } from '../../platform/db.mjs';

const LIST_SHIFTS_SQL =
  'SELECT code, name, start_time, end_time, is_active, legacy_row_ref '
  + 'FROM shifts '
  + 'ORDER BY CASE WHEN legacy_row_ref GLOB \'row:[0-9]*\' THEN 0 ELSE 1 END, '
  + 'CASE WHEN legacy_row_ref GLOB \'row:[0-9]*\' '
  + 'THEN CAST(substr(legacy_row_ref, 5) AS INTEGER) END, code COLLATE NOCASE';

function legacyShiftRow(row) {
  return {
    Code: String(row.code || ''),
    Name: String(row.name || ''),
    StartTime: row.start_time === null || row.start_time === undefined
      ? ''
      : String(row.start_time),
    EndTime: row.end_time === null || row.end_time === undefined
      ? ''
      : String(row.end_time),
    Active: Number(row.is_active) === 1,
  };
}

/** Return all shifts, including inactive rows, matching legacy listShifts(). */
export async function listShiftRows(env) {
  if (!hasDatabase(env)) throw new Error('d1_binding_absent');
  const rows = await all(env, LIST_SHIFTS_SQL);
  return rows.map(legacyShiftRow);
}
