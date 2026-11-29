import { RfpParseError } from './parseErrors';
import { MAX_RFP_ROWS } from './schemas';

const MAX_CSV_COLUMNS = 100;
const MAX_NON_EMPTY_ROWS = MAX_RFP_ROWS + 50;

/**
 * Decodes CSV bytes while handling UTF-8 BOM, UTF-16 LE/BE BOMs,
 * and rejecting corrupt byte sequences under strict UTF-8 decoding.
 */
export function decodeCsvBuffer(buffer: Buffer): string {
  if (buffer.byteLength === 0) {
    throw new RfpParseError('EMPTY_FILE', 'CSV file is empty.');
  }

  try {
    if (
      buffer.byteLength >= 3 &&
      buffer[0] === 0xef &&
      buffer[1] === 0xbb &&
      buffer[2] === 0xbf
    ) {
      return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(3));
    }

    if (buffer.byteLength >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
      return new TextDecoder('utf-16le', { fatal: true }).decode(buffer.subarray(2));
    }

    if (buffer.byteLength >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
      return new TextDecoder('utf-16be', { fatal: true }).decode(buffer.subarray(2));
    }

    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    throw new RfpParseError(
      'INVALID_UTF8',
      'CSV file contains invalid UTF-8/UTF-16 byte sequences. Re-save as UTF-8 CSV and retry.'
    );
  }
}

/**
 * Detects the dominant delimiter (comma, semicolon, or tab) on the first
 * non-empty line outside quoted segments.
 */
export function detectCsvDelimiter(text: string): ',' | ';' | '\t' {
  let inQuotes = false;
  let commaCount = 0;
  let semiCount = 0;
  let tabCount = 0;
  let sawContent = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (ch === '"') {
      if (inQuotes && text.charAt(i + 1) === '"') {
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
      sawContent = true;
      continue;
    }

    if (!inQuotes && (ch === '\n' || ch === '\r')) {
      if (sawContent) {
        break;
      }
      continue;
    }

    if (ch.trim().length > 0) {
      sawContent = true;
    }

    if (!inQuotes) {
      if (ch === ',') commaCount += 1;
      else if (ch === ';') semiCount += 1;
      else if (ch === '\t') tabCount += 1;
    }
  }

  if (tabCount > commaCount && tabCount >= semiCount) {
    return '\t';
  }
  if (semiCount > commaCount) {
    return ';';
  }
  return ',';
}

/**
 * Strict RFC-4180 CSV parser returning non-empty rows as `string[][]`.
 */
export function parseCsvBuffer(buffer: Buffer): string[][] {
  const text = decodeCsvBuffer(buffer);
  if (!text.trim()) {
    throw new RfpParseError('EMPTY_FILE', 'CSV file contains no data.');
  }

  const delimiter = detectCsvDelimiter(text);
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let currentField = '';
  let inQuotes = false;
  let fieldStarted = false;
  let quoteClosed = false;

  const pushRowIfNonEmpty = (): void => {
    currentRow.push(currentField);
    if (currentRow.length > MAX_CSV_COLUMNS) {
      throw new RfpParseError(
        'MALFORMED_CSV',
        `CSV row exceeds maximum allowed column count (${MAX_CSV_COLUMNS}).`
      );
    }

    if (currentRow.some((cell) => cell.trim().length > 0)) {
      rows.push(currentRow);
      if (rows.length > MAX_NON_EMPTY_ROWS) {
        throw new RfpParseError(
          'ROW_LIMIT_EXCEEDED',
          `CSV exceeds the ${MAX_RFP_ROWS}-row limit per RFP run.`
        );
      }
    }

    currentRow = [];
    currentField = '';
    fieldStarted = false;
    quoteClosed = false;
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i);

    if (inQuotes) {
      if (ch === '"') {
        if (text.charAt(i + 1) === '"') {
          currentField += '"';
          i += 1;
        } else {
          inQuotes = false;
          quoteClosed = true;
        }
      } else {
        currentField += ch;
      }
      continue;
    }

    if (quoteClosed) {
      if (ch === delimiter) {
        currentRow.push(currentField);
        if (currentRow.length > MAX_CSV_COLUMNS) {
          throw new RfpParseError(
            'MALFORMED_CSV',
            `CSV row exceeds maximum allowed column count (${MAX_CSV_COLUMNS}).`
          );
        }
        currentField = '';
        fieldStarted = false;
        quoteClosed = false;
      } else if (ch === '\r') {
        if (text.charAt(i + 1) === '\n') {
          i += 1;
        }
        pushRowIfNonEmpty();
      } else if (ch === '\n') {
        pushRowIfNonEmpty();
      } else if (ch === ' ' || ch === '\t') {
        continue;
      } else {
        throw new RfpParseError(
          'MALFORMED_CSV',
          'Unexpected character after closing quote in CSV field.'
        );
      }
      continue;
    }

    if (ch === '"') {
      if (!fieldStarted && currentField.trim().length === 0) {
        currentField = '';
        inQuotes = true;
        fieldStarted = true;
      } else {
        throw new RfpParseError(
          'MALFORMED_CSV',
          'Unexpected quote character inside unquoted CSV field.'
        );
      }
      continue;
    }

    if (ch === delimiter) {
      currentRow.push(currentField);
      if (currentRow.length > MAX_CSV_COLUMNS) {
        throw new RfpParseError(
          'MALFORMED_CSV',
          `CSV row exceeds maximum allowed column count (${MAX_CSV_COLUMNS}).`
        );
      }
      currentField = '';
      fieldStarted = false;
      continue;
    }

    if (ch === '\r') {
      if (text.charAt(i + 1) === '\n') {
        i += 1;
      }
      pushRowIfNonEmpty();
      continue;
    }

    if (ch === '\n') {
      pushRowIfNonEmpty();
      continue;
    }

    currentField += ch;
    if (ch !== ' ' && ch !== '\t') {
      fieldStarted = true;
    }
  }

  if (inQuotes) {
    throw new RfpParseError('MALFORMED_CSV', 'Unclosed quoted field in CSV file.');
  }

  if (currentField.length > 0 || currentRow.length > 0) {
    pushRowIfNonEmpty();
  }

  if (rows.length === 0) {
    throw new RfpParseError('EMPTY_FILE', 'CSV file contains no non-empty rows.');
  }

  return rows;
}
