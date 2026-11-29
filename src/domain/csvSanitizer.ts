const FORMULA_PREFIX_CHARS = new Set(['=', '+', '-', '@', '\t', '\r']);
const LEADING_WHITESPACE_FORMULA_RE = /^[ \t\r\n]+[=+\-@]/;
const CSV_NEEDS_QUOTES_RE = /[",\r\n]/;

/**
 * Neutralizes spreadsheet formula injection (CWE-1236) by prefixing dangerous
 * formula triggers (=, +, -, @, \t, \r, or leading whitespace before =/+/-/@)
 * with a single quote prior to CSV/XLSX serialization.
 */
export function sanitizeSpreadsheetCell(
  value: string | number | boolean | null | undefined
): string {
  if (value === null || value === undefined) {
    return '';
  }

  const text = String(value);
  if (text.length === 0) {
    return '';
  }

  const firstChar = text.charAt(0);
  if (FORMULA_PREFIX_CHARS.has(firstChar) || LEADING_WHITESPACE_FORMULA_RE.test(text)) {
    return `'${text}`;
  }

  return text;
}

export function sanitizeSpreadsheetRow(
  row: ReadonlyArray<string | number | boolean | null | undefined>
): string[] {
  return row.map((cell) => sanitizeSpreadsheetCell(cell));
}

/**
 * Escapes a single cell value according to RFC-4180.
 */
export function escapeCsvField(value: string): string {
  if (CSV_NEEDS_QUOTES_RE.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

/**
 * Serializes headers and rows into an RFC-4180 CSV string with formula-injection
 * neutralization applied to every header and data cell.
 */
export function serializeSanitizedCsv(
  headers: ReadonlyArray<string>,
  rows: ReadonlyArray<ReadonlyArray<string | number | boolean | null | undefined>>,
  options?: { includeBom?: boolean }
): string {
  const includeBom = options?.includeBom ?? true;
  const lines: string[] = [];

  if (headers.length > 0) {
    lines.push(
      sanitizeSpreadsheetRow(headers)
        .map((cell) => escapeCsvField(cell))
        .join(',')
    );
  }

  for (const row of rows) {
    lines.push(
      sanitizeSpreadsheetRow(row)
        .map((cell) => escapeCsvField(cell))
        .join(',')
    );
  }

  const csvBody = lines.join('\r\n');
  return includeBom ? `\uFEFF${csvBody}` : csvBody;
}
