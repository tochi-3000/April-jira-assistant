import { parseCsvBuffer } from './csvParser';
import { extractRequestedDate } from './dateExtractor';
import { RfpParseError } from './parseErrors';
import {
  ColumnMappingOverride,
  MAX_RFP_FILE_BYTES,
  MAX_RFP_ROWS
} from './schemas';
import { parseXlsxBuffer } from './xlsxParser';

export interface ColumnMappingResult {
  questionIndex: number;
  categoryIndex: number | null;
  targetDateIndex: number | null;
  headers: string[];
}

export interface ParsedRfpRow {
  rowIndex: number;
  category: string | null;
  questionText: string;
  requestedDate: string | null;
}

export interface ParsedRfpResult {
  format: 'csv' | 'xlsx';
  mapping: ColumnMappingResult;
  rows: ParsedRfpRow[];
}

const QUESTION_ALIASES = new Set([
  'question',
  'questions',
  'requirement',
  'requirements',
  'prompt',
  'rfp question',
  'security question',
  'inquiry',
  'control',
  'criteria',
  'description',
  'item'
]);

const CATEGORY_ALIASES = new Set([
  'category',
  'domain',
  'section',
  'topic',
  'area',
  'group',
  'pillar',
  'theme',
  'module'
]);

const TARGET_DATE_ALIASES = new Set([
  'target date',
  'timeline',
  'requested by',
  'requested date',
  'due date',
  'deadline',
  'delivery date',
  'needed by',
  'go live',
  'launch date',
  'expected date'
]);

function normalizeHeader(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[_\-/:]+/g, ' ')
    .replace(/\s+/g, ' ');
}

function findHeaderByOverride(headers: string[], overrideName: string): number {
  const targetLower = overrideName.trim().toLowerCase();
  const targetNormalized = normalizeHeader(overrideName);

  const exactIdx = headers.findIndex((h) => h.trim().toLowerCase() === targetLower);
  if (exactIdx !== -1) {
    return exactIdx;
  }

  return headers.findIndex((h) => normalizeHeader(h) === targetNormalized);
}

/**
 * Maps spreadsheet headers to Question, Category, and Target Date columns,
 * supporting explicit user column overrides with clear error messages.
 */
export function resolveColumnMapping(
  headers: string[],
  overrides?: ColumnMappingOverride
): ColumnMappingResult {
  const normalizedHeaders = headers.map((h) => normalizeHeader(h));
  const availableList = headers
    .map((h) => h.trim())
    .filter((h) => h.length > 0)
    .join(', ');

  let questionIndex = -1;
  if (overrides?.questionColumn) {
    questionIndex = findHeaderByOverride(headers, overrides.questionColumn);
    if (questionIndex === -1) {
      throw new RfpParseError(
        'INVALID_COLUMN_OVERRIDE',
        `Question column override "${overrides.questionColumn}" was not found. Available columns: [${availableList}].`
      );
    }
  } else {
    questionIndex = normalizedHeaders.findIndex((h) => QUESTION_ALIASES.has(h));
    if (questionIndex === -1) {
      throw new RfpParseError(
        'MISSING_QUESTION_COLUMN',
        `Could not auto-detect a Question/Requirement column. Available columns: [${availableList}].`
      );
    }
  }

  let categoryIndex: number | null = null;
  if (overrides?.categoryColumn) {
    const idx = findHeaderByOverride(headers, overrides.categoryColumn);
    if (idx === -1) {
      throw new RfpParseError(
        'INVALID_COLUMN_OVERRIDE',
        `Category column override "${overrides.categoryColumn}" was not found. Available columns: [${availableList}].`
      );
    }
    categoryIndex = idx;
  } else {
    const idx = normalizedHeaders.findIndex(
      (h, index) => index !== questionIndex && CATEGORY_ALIASES.has(h)
    );
    categoryIndex = idx === -1 ? null : idx;
  }

  let targetDateIndex: number | null = null;
  if (overrides?.targetDateColumn) {
    const idx = findHeaderByOverride(headers, overrides.targetDateColumn);
    if (idx === -1) {
      throw new RfpParseError(
        'INVALID_COLUMN_OVERRIDE',
        `Target Date column override "${overrides.targetDateColumn}" was not found. Available columns: [${availableList}].`
      );
    }
    targetDateIndex = idx;
  } else {
    const idx = normalizedHeaders.findIndex(
      (h, index) =>
        index !== questionIndex &&
        index !== categoryIndex &&
        TARGET_DATE_ALIASES.has(h)
    );
    targetDateIndex = idx === -1 ? null : idx;
  }

  return {
    questionIndex,
    categoryIndex,
    targetDateIndex,
    headers: headers.map((h) => h.trim())
  };
}

/**
 * Validates size/extension bounds, parses CSV or XLSX bytes, auto-maps headers,
 * extracts deterministic target dates, and returns normalized RFP rows.
 */
export function parseRfpFile(
  buffer: Buffer,
  fileName: string,
  overrides?: ColumnMappingOverride
): ParsedRfpResult {
  if (buffer.byteLength === 0) {
    throw new RfpParseError('EMPTY_FILE', 'Uploaded file is empty.');
  }
  if (buffer.byteLength > MAX_RFP_FILE_BYTES) {
    throw new RfpParseError(
      'FILE_TOO_LARGE',
      `File exceeds maximum allowed size of ${MAX_RFP_FILE_BYTES} bytes (5 MB).`
    );
  }

  const lowerName = fileName.trim().toLowerCase();
  let format: 'csv' | 'xlsx';
  if (lowerName.endsWith('.csv')) {
    format = 'csv';
  } else if (lowerName.endsWith('.xlsx')) {
    format = 'xlsx';
  } else {
    throw new RfpParseError(
      'UNSUPPORTED_EXTENSION',
      'Unsupported file extension. Only .csv and .xlsx files are accepted.'
    );
  }

  const table = format === 'csv' ? parseCsvBuffer(buffer) : parseXlsxBuffer(buffer);
  const headerRowIndex = table.findIndex((row) =>
    row.some((cell) => cell.trim().length > 0)
  );
  if (headerRowIndex === -1) {
    throw new RfpParseError('EMPTY_FILE', 'Spreadsheet has no header row.');
  }

  const headerRow = table[headerRowIndex] ?? [];
  const mapping = resolveColumnMapping(headerRow, overrides);

  const rows: ParsedRfpRow[] = [];
  for (let i = headerRowIndex + 1; i < table.length; i += 1) {
    const rawRow = table[i] ?? [];
    const rawQuestion = rawRow[mapping.questionIndex]?.trim() ?? '';
    if (!rawQuestion) {
      continue;
    }

    if (rows.length >= MAX_RFP_ROWS) {
      throw new RfpParseError(
        'ROW_LIMIT_EXCEEDED',
        `RFP spreadsheet exceeds the maximum of ${MAX_RFP_ROWS} question rows per run.`
      );
    }

    const rawCategory =
      mapping.categoryIndex !== null
        ? (rawRow[mapping.categoryIndex]?.trim() ?? '')
        : '';
    const category =
      rawCategory.length > 0 ? rawCategory.slice(0, 128) : null;

    const rawDateCell =
      mapping.targetDateIndex !== null
        ? (rawRow[mapping.targetDateIndex]?.trim() ?? '')
        : '';

    const requestedDate = extractRequestedDate(rawDateCell || null, rawQuestion);

    rows.push({
      rowIndex: rows.length + 1,
      category,
      questionText: rawQuestion,
      requestedDate
    });
  }

  if (rows.length === 0) {
    throw new RfpParseError(
      'NO_VALID_QUESTIONS',
      'No non-empty question rows were found below the header row.'
    );
  }

  return {
    format,
    mapping,
    rows
  };
}
