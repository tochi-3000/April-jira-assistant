const MIN_YEAR = 2000;
const MAX_YEAR = 2100;
const MIN_EXCEL_SERIAL = 36526; // 2000-01-01
const MAX_EXCEL_SERIAL = 73050; // 2099-12-31
const EXCEL_EPOCH_UTC_MS = Date.UTC(1899, 11, 30);
const MS_PER_DAY = 86_400_000;

const MONTH_NAME_MAP: Readonly<Record<string, number>> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12
};

const MONTH_ALTERNATION = Object.keys(MONTH_NAME_MAP)
  .sort((a, b) => b.length - a.length)
  .join('|');

const ISO_DATE_RE =
  /\b(20\d{2})[-/](0?[1-9]|1[0-2])[-/](0?[1-9]|[12]\d|3[01])(?=\b|T\d{2}:\d{2})/;
const MONTH_DAY_YEAR_RE = new RegExp(
  `\\b(${MONTH_ALTERNATION})\\.?\\s+(0?[1-9]|[12]\\d|3[01])(?:st|nd|rd|th)?(?:,|\\s)+?(20\\d{2})\\b`,
  'i'
);
const DAY_MONTH_YEAR_RE = new RegExp(
  `\\b(0?[1-9]|[12]\\d|3[01])(?:st|nd|rd|th)?[-\\s]+(${MONTH_ALTERNATION})\\.?[-,\\s]+(20\\d{2})\\b`,
  'i'
);
const QUARTER_YEAR_RE = /\bQ([1-4])[-\s/]*(20\d{2})\b/i;
const YEAR_QUARTER_RE = /\b(20\d{2})[-\s/]*Q([1-4])\b/i;
const MONTH_YEAR_RE = new RegExp(
  `\\b(${MONTH_ALTERNATION})\\.?[-,\\s]+(20\\d{2})\\b`,
  'i'
);
const US_NUMERIC_DATE_RE =
  /\b(0?[1-9]|1[0-2])\/(0?[1-9]|[12]\d|3[01])\/(20\d{2})\b/;
const EXCEL_SERIAL_CELL_RE = /^\s*(\d{5})(?:\.\d+)?\s*$/;

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function getDaysInMonth(year: number, month: number): number {
  switch (month) {
    case 2:
      return isLeapYear(year) ? 29 : 28;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    default:
      return 31;
  }
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function formatValidatedDate(year: number, month: number, day: number): string | null {
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    year < MIN_YEAR ||
    year > MAX_YEAR ||
    month < 1 ||
    month > 12
  ) {
    return null;
  }

  const maxDay = getDaysInMonth(year, month);
  if (day < 1 || day > maxDay) {
    return null;
  }

  return `${year}-${pad2(month)}-${pad2(day)}`;
}

function quarterToEndDate(year: number, quarter: number): string | null {
  const endMonth = quarter * 3;
  const endDay = getDaysInMonth(year, endMonth);
  return formatValidatedDate(year, endMonth, endDay);
}

/**
 * Converts an Excel 1900-epoch date serial number to an ISO `YYYY-MM-DD` string.
 */
export function excelSerialToIsoDate(serial: number): string | null {
  if (!Number.isFinite(serial)) {
    return null;
  }
  const wholeDays = Math.floor(serial);
  if (wholeDays < MIN_EXCEL_SERIAL || wholeDays > MAX_EXCEL_SERIAL) {
    return null;
  }

  const utcDate = new Date(EXCEL_EPOCH_UTC_MS + wholeDays * MS_PER_DAY);
  return formatValidatedDate(
    utcDate.getUTCFullYear(),
    utcDate.getUTCMonth() + 1,
    utcDate.getUTCDate()
  );
}

function extractFromText(text: string, allowExcelSerial: boolean): string | null {
  const trimmed = text.trim();
  if (!trimmed) {
    return null;
  }

  const isoMatch = ISO_DATE_RE.exec(trimmed);
  if (isoMatch) {
    return formatValidatedDate(
      Number(isoMatch[1]),
      Number(isoMatch[2]),
      Number(isoMatch[3])
    );
  }

  const mdyNamedMatch = MONTH_DAY_YEAR_RE.exec(trimmed);
  if (mdyNamedMatch?.[1] && mdyNamedMatch[2] && mdyNamedMatch[3]) {
    const month = MONTH_NAME_MAP[mdyNamedMatch[1].toLowerCase()];
    if (month) {
      return formatValidatedDate(
        Number(mdyNamedMatch[3]),
        month,
        Number(mdyNamedMatch[2])
      );
    }
  }

  const dmyNamedMatch = DAY_MONTH_YEAR_RE.exec(trimmed);
  if (dmyNamedMatch?.[1] && dmyNamedMatch[2] && dmyNamedMatch[3]) {
    const month = MONTH_NAME_MAP[dmyNamedMatch[2].toLowerCase()];
    if (month) {
      return formatValidatedDate(
        Number(dmyNamedMatch[3]),
        month,
        Number(dmyNamedMatch[1])
      );
    }
  }

  const qYearMatch = QUARTER_YEAR_RE.exec(trimmed);
  if (qYearMatch?.[1] && qYearMatch[2]) {
    return quarterToEndDate(Number(qYearMatch[2]), Number(qYearMatch[1]));
  }

  const yearQMatch = YEAR_QUARTER_RE.exec(trimmed);
  if (yearQMatch?.[1] && yearQMatch[2]) {
    return quarterToEndDate(Number(yearQMatch[1]), Number(yearQMatch[2]));
  }

  const monthYearMatch = MONTH_YEAR_RE.exec(trimmed);
  if (monthYearMatch?.[1] && monthYearMatch[2]) {
    const month = MONTH_NAME_MAP[monthYearMatch[1].toLowerCase()];
    const year = Number(monthYearMatch[2]);
    if (month) {
      return formatValidatedDate(year, month, getDaysInMonth(year, month));
    }
  }

  const usMatch = US_NUMERIC_DATE_RE.exec(trimmed);
  if (usMatch?.[1] && usMatch[2] && usMatch[3]) {
    return formatValidatedDate(
      Number(usMatch[3]),
      Number(usMatch[1]),
      Number(usMatch[2])
    );
  }

  if (allowExcelSerial) {
    const serialMatch = EXCEL_SERIAL_CELL_RE.exec(trimmed);
    if (serialMatch?.[1]) {
      return excelSerialToIsoDate(Number(serialMatch[1]));
    }
  }

  return null;
}

/**
 * Deterministically extracts a target delivery date (`YYYY-MM-DD`) from an
 * explicit date column first, falling back to inline mentions in the question text.
 */
export function extractRequestedDate(
  dateCellValue: string | null | undefined,
  questionText?: string | null
): string | null {
  if (dateCellValue) {
    const fromCell = extractFromText(dateCellValue, true);
    if (fromCell) {
      return fromCell;
    }
  }

  if (questionText) {
    return extractFromText(questionText, false);
  }

  return null;
}
