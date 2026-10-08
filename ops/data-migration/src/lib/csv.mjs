/**
 * Minimal RFC 4180 CSV reader/writer.
 *
 * Written by hand because this repository has no package manifest and the
 * import tool must run with nothing but Node built-ins. It handles quoted
 * fields, embedded commas and newlines, doubled quotes, and a UTF-8 BOM.
 */

/** Parse CSV text into an array of string arrays. */
export function parseCsv(text) {
  const input = String(text).replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let i = 0;

  while (i < input.length) {
    const ch = input[i];

    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i += 1;
        continue;
      }
      field += ch;
      i += 1;
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
      i += 1;
      continue;
    }
    if (ch === ',') {
      row.push(field);
      field = '';
      i += 1;
      continue;
    }
    if (ch === '\r') {
      i += 1;
      continue;
    }
    if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i += 1;
      continue;
    }
    field += ch;
    i += 1;
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/**
 * Parse CSV into objects keyed by the header row.
 *
 * Returns { rows, headers, blankRows }. Rows whose header row was blank
 * are reported separately rather than silently dropped, because a sheet
 * with spacer rows is common and a lost row is a reconciliation failure.
 */
export function parseCsvObjects(text) {
  const table = parseCsv(text);
  if (table.length === 0) return { rows: [], headers: [], blankRows: [] };

  const headers = table[0].map((h) => String(h).trim());
  const rows = [];
  const blankRows = [];

  for (let r = 1; r < table.length; r += 1) {
    const cells = table[r];
    if (cells.every((c) => String(c).trim() === '')) {
      blankRows.push(r + 1); // 1-based, matching the sheet row number
      continue;
    }
    const record = { __row: r + 1 };
    headers.forEach((header, c) => {
      if (!header) return;
      record[header] = cells[c] === undefined ? '' : cells[c];
    });
    rows.push(record);
  }
  return { rows, headers, blankRows };
}

/** Escape one CSV field. */
function escapeField(value) {
  const text = value === null || value === undefined ? '' : String(value);
  if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

/** Write objects to CSV text using the given column order. */
export function toCsv(rows, columns) {
  const lines = [columns.map(escapeField).join(',')];
  for (const row of rows || []) {
    lines.push(columns.map((c) => escapeField(row[c])).join(','));
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Read a sheet export that is either JSON or CSV.
 *
 * Accepted JSON shapes:
 *   [ {...}, {...} ]                      plain array of row objects
 *   { "rows": [ ... ] }                   wrapped
 *   { "<SheetName>": [ ... ] }            keyed by sheet name
 *
 * Returns { rows, format, headers }.
 */
export function readSheetExport(text, { sheetName = null } = {}) {
  const trimmed = String(text).trim();
  if (!trimmed) return { rows: [], format: 'empty', headers: [] };

  if (trimmed[0] === '[' || trimmed[0] === '{') {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      throw new Error(`invalid_json: ${error.message}`);
    }
    if (Array.isArray(parsed)) return finishJson(parsed, 'json');
    if (parsed && Array.isArray(parsed.rows)) return finishJson(parsed.rows, 'json');
    if (sheetName && parsed && Array.isArray(parsed[sheetName])) {
      return finishJson(parsed[sheetName], 'json');
    }
    if (parsed && typeof parsed === 'object') {
      const key = Object.keys(parsed).find((k) => Array.isArray(parsed[k]));
      if (key) return finishJson(parsed[key], 'json');
    }
    throw new Error('unrecognised_json_shape');
  }

  const { rows, headers } = parseCsvObjects(trimmed);
  return { rows, format: 'csv', headers };
}

function finishJson(rows, format) {
  const headers = new Set();
  for (const row of rows) {
    if (row && typeof row === 'object') {
      for (const key of Object.keys(row)) headers.add(key);
    }
  }
  return { rows, format, headers: [...headers] };
}
