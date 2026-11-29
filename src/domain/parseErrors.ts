export type RfpParseErrorCode =
  | 'UNSUPPORTED_EXTENSION'
  | 'FILE_TOO_LARGE'
  | 'INVALID_UTF8'
  | 'MALFORMED_CSV'
  | 'MALFORMED_XLSX'
  | 'ZIP_BOMB_DETECTED'
  | 'XXE_DETECTED'
  | 'EMPTY_FILE'
  | 'MISSING_QUESTION_COLUMN'
  | 'INVALID_COLUMN_OVERRIDE'
  | 'ROW_LIMIT_EXCEEDED'
  | 'NO_VALID_QUESTIONS';

export class RfpParseError extends Error {
  readonly code: RfpParseErrorCode;

  constructor(code: RfpParseErrorCode, message: string) {
    super(message);
    this.name = 'RfpParseError';
    this.code = code;
  }
}
