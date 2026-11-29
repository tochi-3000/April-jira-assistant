import { deflateRawSync } from 'node:zlib';
import { APIResponse } from '@forge/api';
import { AsyncEvent, InvocationErrorCode } from '@forge/events';
import { describe, expect, it } from 'vitest';
import { handleParseRfpConsumer } from '../src/consumers/parseRfpConsumer';
import { InsertRfpQuestionInput, RfpRunRecord, UpdateRfpRunStatusInput } from '../src/db/types';
import {
  escapeCsvField,
  sanitizeSpreadsheetCell,
  serializeSanitizedCsv
} from '../src/domain/csvSanitizer';
import { excelSerialToIsoDate, extractRequestedDate } from '../src/domain/dateExtractor';
import { RfpParseError } from '../src/domain/parseErrors';
import { parseRfpFile } from '../src/domain/rfpParser';
import {
  EnqueueExistingAttachmentInputSchema,
  MAX_RFP_FILE_BYTES,
  SafeFileNameSchema,
  UploadAndEnqueueRfpInputSchema
} from '../src/domain/schemas';
import {
  buildMultipartFileBody,
  computeRunIdempotencyKey,
  enqueueExistingAttachment,
  ParseRfpEventBody,
  RfpIngestionError,
  RfpParseQueueLike,
  uploadAndEnqueueRfp
} from '../src/services/rfpIngestionService';

interface ZipEntryInput {
  name: string;
  content: Buffer | string;
}

function buildZipArchive(entries: ZipEntryInput[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const rawBuf =
      typeof entry.content === 'string'
        ? Buffer.from(entry.content, 'utf8')
        : entry.content;
    const compressedBuf = deflateRawSync(rawBuf);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(0, 14);
    localHeader.writeUInt32LE(compressedBuf.byteLength, 18);
    localHeader.writeUInt32LE(rawBuf.byteLength, 22);
    localHeader.writeUInt16LE(nameBuf.byteLength, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compressedBuf);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(0, 16);
    centralHeader.writeUInt32LE(compressedBuf.byteLength, 20);
    centralHeader.writeUInt32LE(rawBuf.byteLength, 24);
    centralHeader.writeUInt16LE(nameBuf.byteLength, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.byteLength + nameBuf.byteLength + compressedBuf.byteLength;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.byteLength, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function buildMinimalXlsx(rowCount: number): Buffer {
  const sharedStrings: string[] = [
    'Domain',
    'Requirement',
    'Deadline'
  ];

  const sheetRows: string[] = [
    `<row r="1">` +
      `<c r="A1" t="s"><v>0</v></c>` +
      `<c r="B1" t="s"><v>1</v></c>` +
      `<c r="D1" t="s"><v>2</v></c>` +
      `</row>`
  ];

  for (let i = 1; i <= rowCount; i += 1) {
    const r = i + 1;
    const cat = i % 2 === 0 ? 'Security' : 'Identity';
    const q = `Question ${i}: Support Enterprise SSO & MFA?`;
    const catIdx = sharedStrings.length;
    sharedStrings.push(cat);

    // Mix shared strings (B) and inlineStr (even rows) and Excel date serials (D)
    const questionCell =
      i % 2 === 0
        ? `<c r="B${r}" t="inlineStr"><is><t>${escapeXml(q)}</t></is></c>`
        : (() => {
            const qIdx = sharedStrings.length;
            sharedStrings.push(q);
            return `<c r="B${r}" t="s"><v>${qIdx}</v></c>`;
          })();

    // Style s="1" is date format numFmtId=14; 46477 = 2027-03-31
    const dateCell =
      i === 1
        ? `<c r="D${r}" s="1"><v>46477</v></c>`
        : `<c r="D${r}" t="inlineStr"><is><t>Q2 2027</t></is></c>`;

    sheetRows.push(
      `<row r="${r}">` +
        `<c r="A${r}" t="s"><v>${catIdx}</v></c>` +
        questionCell +
        dateCell +
        `</row>`
    );
  }

  const sharedStringsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${sharedStrings.length}" uniqueCount="${sharedStrings.length}">` +
    sharedStrings.map((s) => `<si><t>${escapeXml(s)}</t></si>`).join('') +
    `</sst>`;

  const stylesXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<cellXfs count="2">` +
    `<xf numFmtId="0"/>` +
    `<xf numFmtId="14"/>` +
    `</cellXfs>` +
    `</styleSheet>`;

  const workbookXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<sheets><sheet name="RFP" sheetId="1" r:id="rId1"/></sheets>` +
    `</workbook>`;

  const relsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>` +
    `</Relationships>`;

  const sheetXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<sheetData>${sheetRows.join('')}</sheetData>` +
    `</worksheet>`;

  return buildZipArchive([
    { name: 'xl/workbook.xml', content: workbookXml },
    { name: 'xl/_rels/workbook.xml.rels', content: relsXml },
    { name: 'xl/sharedStrings.xml', content: sharedStringsXml },
    { name: 'xl/styles.xml', content: stylesXml },
    { name: 'xl/worksheets/sheet1.xml', content: sheetXml }
  ]);
}

function makeMockApiResponse(
  status: number,
  body: unknown
): APIResponse {
  const isBuffer = Buffer.isBuffer(body);
  const textBody = isBuffer ? body.toString('utf8') : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status >= 200 && status < 300 ? 'OK' : 'Error',
    headers: {
      append: () => {},
      delete: () => {},
      get: () => null,
      has: () => false,
      set: () => {},
      forEach: () => {}
    },
    json: async () => (isBuffer ? JSON.parse(textBody) : body),
    text: async () => textBody,
    arrayBuffer: async () => {
      const buf = isBuffer ? body : Buffer.from(textBody, 'utf8');
      const ab = new ArrayBuffer(buf.byteLength);
      new Uint8Array(ab).set(buf);
      return ab;
    }
  };
}

class InMemoryPhase2Repo {
  readonly runs = new Map<string, RfpRunRecord>();
  readonly insertedBatches: InsertRfpQuestionInput[][] = [];
  readonly questions: InsertRfpQuestionInput[] = [];
  private seq = 1;

  async createRun(input: {
    issueKey: string;
    idempotencyKey: string;
    attachmentId?: string | null;
    fileName: string;
    status?: RfpRunRecord['status'];
    createdBy: string;
  }): Promise<RfpRunRecord> {
    const id = `00000000-0000-4000-8000-${String(this.seq++).padStart(12, '0')}`;
    const ts = new Date().toISOString();
    const record: RfpRunRecord = {
      id,
      issue_key: input.issueKey,
      idempotency_key: input.idempotencyKey,
      attachment_id: input.attachmentId ?? null,
      file_name: input.fileName,
      status: input.status ?? 'PARSING',
      twg_health: 'FALLBACK_MODE',
      total_rows: 0,
      error_message: null,
      created_by: input.createdBy,
      created_at: ts,
      updated_at: ts
    };
    this.runs.set(id, record);
    return record;
  }

  async getRunById(runId: string): Promise<RfpRunRecord | null> {
    return this.runs.get(runId) ?? null;
  }

  async getRunByIdempotencyKey(key: string): Promise<RfpRunRecord | null> {
    return [...this.runs.values()].find((r) => r.idempotency_key === key) ?? null;
  }

  async updateRunStatus(
    runId: string,
    update: UpdateRfpRunStatusInput
  ): Promise<RfpRunRecord> {
    const existing = this.runs.get(runId);
    if (!existing) {
      throw new Error(`Missing run ${runId}`);
    }
    const updated: RfpRunRecord = {
      ...existing,
      status: update.status,
      total_rows: update.totalRows ?? existing.total_rows,
      error_message:
        update.errorMessage !== undefined ? update.errorMessage : existing.error_message,
      updated_at: new Date().toISOString()
    };
    this.runs.set(runId, updated);
    return updated;
  }

  async insertQuestionsBatch(
    _runId: string,
    questions: ReadonlyArray<InsertRfpQuestionInput>
  ): Promise<{ insertedCount: number }> {
    for (let i = 0; i < questions.length; i += 25) {
      const chunk = questions.slice(i, i + 25);
      this.insertedBatches.push(chunk);
      this.questions.push(...chunk);
    }
    return { insertedCount: questions.length };
  }
}

describe('Phase 2: Spreadsheet Formula Injection Sanitizer', () => {
  it('neutralizes =, +, -, @, tab, CR, and leading-whitespace formula payloads', () => {
    expect(sanitizeSpreadsheetCell('=CMD|\' /C calc\'!A0')).toBe("'=CMD|' /C calc'!A0");
    expect(sanitizeSpreadsheetCell('+1+1')).toBe("'+1+1");
    expect(sanitizeSpreadsheetCell('-2+3')).toBe("'-2+3");
    expect(sanitizeSpreadsheetCell('@SUM(A1:A10)')).toBe("'@SUM(A1:A10)");
    expect(sanitizeSpreadsheetCell('\t=1+1')).toBe("'\t=1+1");
    expect(sanitizeSpreadsheetCell('\r=1+1')).toBe("'\r=1+1");
    expect(sanitizeSpreadsheetCell('  =HYPERLINK("http://evil")')).toBe(
      '\'  =HYPERLINK("http://evil")'
    );
    expect(sanitizeSpreadsheetCell('Safe SOC 2 Type II answer')).toBe(
      'Safe SOC 2 Type II answer'
    );
    expect(sanitizeSpreadsheetCell(null)).toBe('');
  });

  it('escapes RFC-4180 fields and serializes sanitized CSV with UTF-8 BOM', () => {
    expect(escapeCsvField('Line 1\nLine 2, "quoted"')).toBe(
      '"Line 1\nLine 2, ""quoted"""'
    );

    const csv = serializeSanitizedCsv(
      ['Question', '=FormulaHeader'],
      [['Do you encrypt data?', '=1+1']],
      { includeBom: true }
    );

    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toBe("\uFEFFQuestion,'=FormulaHeader\r\nDo you encrypt data?,'=1+1");
  });
});

describe('Phase 2: Deterministic Date Pre-Extractor', () => {
  it('parses ISO, Month+Year, leap years, quarters, named dates, US dates, and Excel serials', () => {
    expect(extractRequestedDate('2027-03-31')).toBe('2027-03-31');
    expect(extractRequestedDate('March 2027')).toBe('2027-03-31');
    expect(extractRequestedDate('Feb 2028')).toBe('2028-02-29'); // leap year
    expect(extractRequestedDate('Feb 2027')).toBe('2027-02-28'); // non-leap year
    expect(extractRequestedDate('Q1 2027')).toBe('2027-03-31');
    expect(extractRequestedDate('2027-Q2')).toBe('2027-06-30');
    expect(extractRequestedDate('Q3/2027')).toBe('2027-09-30');
    expect(extractRequestedDate('Q4 2027')).toBe('2027-12-31');
    expect(extractRequestedDate('March 15, 2027')).toBe('2027-03-15');
    expect(extractRequestedDate('15-Mar-2027')).toBe('2027-03-15');
    expect(extractRequestedDate('03/31/2027')).toBe('2027-03-31');
    expect(excelSerialToIsoDate(46477)).toBe('2027-03-31');
    expect(extractRequestedDate('46477')).toBe('2027-03-31');
  });

  it('rejects impossible calendar dates and falls back to question text', () => {
    expect(extractRequestedDate('2027-02-30')).toBeNull();
    expect(
      extractRequestedDate(null, 'Must support SAML SSO by Q1 2027 for global launch.')
    ).toBe('2027-03-31');
    expect(extractRequestedDate('', 'No timeline specified')).toBeNull();
  });
});

describe('Phase 2: CSV & Zero-CVE XLSX Parsers + Header Auto-Mapper', () => {
  it('parses a 100-row UTF-8 BOM CSV with multiline quoted cells and formula text', () => {
    const lines = ['Section,Prompt,Requested By'];
    for (let i = 1; i <= 100; i += 1) {
      if (i === 1) {
        lines.push(`Security,"Line 1\nLine 2 ""SOC2"" question",Q1 2027`);
      } else if (i === 2) {
        lines.push(`Pricing,"=CMD|calc formula row",March 2027`);
      } else {
        lines.push(`Compliance,"Requirement ${i} with, comma",2027-06-15`);
      }
    }

    const csvWithBom = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(lines.join('\r\n'), 'utf8')
    ]);

    const parsed = parseRfpFile(csvWithBom, 'enterprise-100.csv');
    expect(parsed.format).toBe('csv');
    expect(parsed.rows).toHaveLength(100);
    expect(parsed.rows[0]).toEqual({
      rowIndex: 1,
      category: 'Security',
      questionText: 'Line 1\nLine 2 "SOC2" question',
      requestedDate: '2027-03-31'
    });
    expect(parsed.rows[1]?.requestedDate).toBe('2027-03-31');
    expect(parsed.rows[2]?.requestedDate).toBe('2027-06-15');
  });

  it('supports manual column overrides and rejects malformed UTF-8 / >250 rows', () => {
    const csv = Buffer.from('ColA,ColB,ColC\nAuth,Need SSO?,Q4 2027', 'utf8');
    expect(() => parseRfpFile(csv, 'custom.csv')).toThrow(RfpParseError);

    const mapped = parseRfpFile(csv, 'custom.csv', {
      categoryColumn: 'ColA',
      questionColumn: 'ColB',
      targetDateColumn: 'ColC'
    });
    expect(mapped.rows[0]).toEqual({
      rowIndex: 1,
      category: 'Auth',
      questionText: 'Need SSO?',
      requestedDate: '2027-12-31'
    });

    const invalidUtf8 = Buffer.from([0x80, 0xff, 0xfe]);
    expect(() => parseRfpFile(invalidUtf8, 'bad.csv')).toThrowError(
      expect.objectContaining({ code: 'INVALID_UTF8' })
    );

    const tooManyRows = ['Question'];
    for (let i = 1; i <= 251; i += 1) {
      tooManyRows.push(`Question ${i}`);
    }
    expect(() =>
      parseRfpFile(Buffer.from(tooManyRows.join('\n'), 'utf8'), 'too-many.csv')
    ).toThrowError(expect.objectContaining({ code: 'ROW_LIMIT_EXCEEDED' }));
  });

  it('parses a 100-row binary XLSX with shared strings, inlineStr, sparse columns, and Excel dates', () => {
    const xlsxBuffer = buildMinimalXlsx(100);
    const parsed = parseRfpFile(xlsxBuffer, 'enterprise-100.xlsx');

    expect(parsed.format).toBe('xlsx');
    expect(parsed.rows).toHaveLength(100);
    expect(parsed.rows[0]).toEqual({
      rowIndex: 1,
      category: 'Identity',
      questionText: 'Question 1: Support Enterprise SSO & MFA?',
      requestedDate: '2027-03-31'
    });
    expect(parsed.rows[1]).toEqual({
      rowIndex: 2,
      category: 'Security',
      questionText: 'Question 2: Support Enterprise SSO & MFA?',
      requestedDate: '2027-06-30'
    });
  });

  it('defends against corrupt XLSX, XXE declarations, and ZIP bombs', () => {
    expect(() =>
      parseRfpFile(Buffer.from('not a zip file', 'utf8'), 'corrupt.xlsx')
    ).toThrowError(expect.objectContaining({ code: 'MALFORMED_XLSX' }));

    const xxeZip = buildZipArchive([
      {
        name: 'xl/worksheets/sheet1.xml',
        content:
          '<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><worksheet/>'
      }
    ]);
    expect(() => parseRfpFile(xxeZip, 'xxe.xlsx')).toThrowError(
      expect.objectContaining({ code: 'XXE_DETECTED' })
    );

    // 1.5 MB of zeros compresses to ~1.5 KB (ratio ~1000 > 100) -> ZIP_BOMB_DETECTED
    const bombZip = buildZipArchive([
      {
        name: 'xl/worksheets/sheet1.xml',
        content: Buffer.alloc(1_500_000, 0x20)
      }
    ]);
    expect(() => parseRfpFile(bombZip, 'bomb.xlsx')).toThrowError(
      expect.objectContaining({ code: 'ZIP_BOMB_DETECTED' })
    );
  });
});

describe('Phase 2: Ingestion Service (Mode A & Mode B) & Zod Input Bounds', () => {
  it('validates Zod schemas for filenames, attachment IDs, and 5 MB bounds', () => {
    expect(SafeFileNameSchema.safeParse('../evil.csv').success).toBe(false);
    expect(SafeFileNameSchema.safeParse('script.exe').success).toBe(false);
    expect(SafeFileNameSchema.safeParse('RFP_2027.XLSX').success).toBe(true);
    expect(
      EnqueueExistingAttachmentInputSchema.safeParse({ attachmentId: '10042' }).success
    ).toBe(true);
    expect(
      EnqueueExistingAttachmentInputSchema.safeParse({ attachmentId: '../10042' }).success
    ).toBe(false);
    expect(
      UploadAndEnqueueRfpInputSchema.safeParse({
        fileName: 'rfp.csv',
        contentBase64: Buffer.from('Question\nHello').toString('base64')
      }).success
    ).toBe(true);
  });

  it('enforces Confused Deputy attachment check, sha256 idempotency, and FAILED rollback on queue error', async () => {
    const repo = new InMemoryPhase2Repo();
    const pushed: unknown[] = [];
    const queue: RfpParseQueueLike = {
      push: async (events) => {
        pushed.push(events);
        return { jobId: 'job-rfp-1' };
      }
    };

    const requestJiraAsUser = async () =>
      makeMockApiResponse(200, {
        fields: {
          attachment: [
            { id: '10001', filename: 'rfp.csv', size: 1024 },
            { id: '10002', filename: 'oversized.csv', size: MAX_RFP_FILE_BYTES + 1 }
          ]
        }
      });

    // Cross-issue / missing attachment blocked
    await expect(
      enqueueExistingAttachment(
        { issueKey: 'DEAL-1', attachmentId: '99999', accountId: 'user-1' },
        { repo, queue, requestJiraAsUser, ensureSchemaReady: async () => [] }
      )
    ).rejects.toMatchObject({
      name: 'RfpIngestionError',
      code: 'ATTACHMENT_NOT_FOUND'
    } satisfies Partial<RfpIngestionError>);

    // >5 MB attachment blocked
    await expect(
      enqueueExistingAttachment(
        { issueKey: 'DEAL-1', attachmentId: '10002', accountId: 'user-1' },
        { repo, queue, requestJiraAsUser, ensureSchemaReady: async () => [] }
      )
    ).rejects.toMatchObject({
      code: 'FILE_TOO_LARGE'
    });

    // Valid Mode A enqueue succeeds and deduplicates on repeat click
    const first = await enqueueExistingAttachment(
      { issueKey: 'DEAL-1', attachmentId: '10001', accountId: 'user-1' },
      { repo, queue, requestJiraAsUser, ensureSchemaReady: async () => [] }
    );
    expect(first.deduplicated).toBe(false);
    expect(first.jobId).toBe('job-rfp-1');
    expect(first.run.idempotency_key).toBe(computeRunIdempotencyKey('DEAL-1', '10001'));

    const second = await enqueueExistingAttachment(
      { issueKey: 'DEAL-1', attachmentId: '10001', accountId: 'user-1' },
      { repo, queue, requestJiraAsUser, ensureSchemaReady: async () => [] }
    );
    expect(second.deduplicated).toBe(true);
    expect(second.run.id).toBe(first.run.id);
    expect(pushed).toHaveLength(1);

    // Queue failure marks run FAILED so it never hangs in PARSING
    const brokenQueue: RfpParseQueueLike = {
      push: async () => {
        throw new Error('Events API unavailable');
      }
    };
    const multipart = buildMultipartFileBody('new.csv', Buffer.from('Question\nHi'), 'text/csv');
    expect(multipart.body).toBeInstanceOf(ArrayBuffer);
    expect(multipart.contentType).toContain('multipart/form-data; boundary=');

    await expect(
      uploadAndEnqueueRfp(
        {
          issueKey: 'DEAL-1',
          fileName: 'new.csv',
          contentBase64: Buffer.from('Question\nHi').toString('base64'),
          accountId: 'user-1'
        },
        {
          repo,
          queue: brokenQueue,
          requestJiraAsUser: async () =>
            makeMockApiResponse(200, [{ id: '10003', filename: 'new.csv', size: 11 }]),
          ensureSchemaReady: async () => []
        }
      )
    ).rejects.toMatchObject({ code: 'QUEUE_ERROR' });

    const failedRun = await repo.getRunByIdempotencyKey(
      computeRunIdempotencyKey('DEAL-1', '10003')
    );
    expect(failedRun?.status).toBe('FAILED');
    expect(failedRun?.error_message).toContain('Queue dispatch failed');
  });
});

describe('Phase 2: Async Parse Consumer (parseRfpConsumer)', () => {
  it('parses a 100-row XLSX in 25-row batches and transitions run to READY', async () => {
    const repo = new InMemoryPhase2Repo();
    const run = await repo.createRun({
      issueKey: 'DEAL-10',
      idempotencyKey: computeRunIdempotencyKey('DEAL-10', '777'),
      attachmentId: '777',
      fileName: 'rfp-100.xlsx',
      status: 'PARSING',
      createdBy: 'user-1'
    });

    const xlsxBuffer = buildMinimalXlsx(100);
    const event: AsyncEvent<ParseRfpEventBody> = {
      queueName: 'rfp-parse-queue',
      jobId: 'job-100',
      eventId: 'evt-100',
      body: {
        runId: run.id,
        issueKey: 'DEAL-10',
        attachmentId: '777',
        fileName: 'rfp-100.xlsx'
      }
    };

    const outcome = await handleParseRfpConsumer(event, {
      repo,
      requestJiraAsApp: async () => makeMockApiResponse(200, xlsxBuffer),
      ensureSchemaReady: async () => []
    });

    expect(outcome).toBeUndefined();
    expect(repo.insertedBatches).toHaveLength(4); // 4 x 25 rows
    expect(repo.questions).toHaveLength(100);

    const updated = await repo.getRunById(run.id);
    expect(updated?.status).toBe('READY');
    expect(updated?.total_rows).toBe(100);
    expect(updated?.error_message).toBeNull();
  });

  it('marks run FAILED on malformed spreadsheet and retries on transient 503', async () => {
    const repo = new InMemoryPhase2Repo();
    const runBad = await repo.createRun({
      issueKey: 'DEAL-11',
      idempotencyKey: 'k-bad',
      attachmentId: '888',
      fileName: 'bad.csv',
      status: 'PARSING',
      createdBy: 'user-1'
    });

    const malformedOutcome = await handleParseRfpConsumer(
      {
        queueName: 'rfp-parse-queue',
        jobId: 'job-bad',
        eventId: 'evt-bad',
        body: {
          runId: runBad.id,
          issueKey: 'DEAL-11',
          attachmentId: '888',
          fileName: 'bad.csv'
        }
      },
      {
        repo,
        requestJiraAsApp: async () =>
          makeMockApiResponse(200, Buffer.from('Foo,Bar\n1,2', 'utf8')),
        ensureSchemaReady: async () => []
      }
    );

    expect(malformedOutcome).toBeUndefined();
    const failedBad = await repo.getRunById(runBad.id);
    expect(failedBad?.status).toBe('FAILED');
    expect(failedBad?.error_message).toContain('Could not auto-detect a Question/Requirement column');

    const runRetry = await repo.createRun({
      issueKey: 'DEAL-12',
      idempotencyKey: 'k-retry',
      attachmentId: '999',
      fileName: 'retry.csv',
      status: 'PARSING',
      createdBy: 'user-1'
    });

    const retryOutcome = await handleParseRfpConsumer(
      {
        queueName: 'rfp-parse-queue',
        jobId: 'job-retry',
        eventId: 'evt-retry',
        body: {
          runId: runRetry.id,
          issueKey: 'DEAL-12',
          attachmentId: '999',
          fileName: 'retry.csv'
        },
        retryContext: {
          retryCount: 0,
          retryReason: 'INIT',
          retryData: null
        }
      },
      {
        repo,
        requestJiraAsApp: async () => makeMockApiResponse(503, { message: 'Unavailable' }),
        ensureSchemaReady: async () => []
      }
    );

    expect(retryOutcome).toEqual({
      _retry: true,
      retryOptions: {
        retryAfter: 15,
        retryReason: InvocationErrorCode.FUNCTION_RETRY_REQUEST
      }
    });

    const finalFailOutcome = await handleParseRfpConsumer(
      {
        queueName: 'rfp-parse-queue',
        jobId: 'job-retry',
        eventId: 'evt-retry',
        body: {
          runId: runRetry.id,
          issueKey: 'DEAL-12',
          attachmentId: '999',
          fileName: 'retry.csv'
        },
        retryContext: {
          retryCount: 3,
          retryReason: InvocationErrorCode.FUNCTION_RETRY_REQUEST,
          retryData: null
        }
      },
      {
        repo,
        requestJiraAsApp: async () => makeMockApiResponse(503, { message: 'Unavailable' }),
        ensureSchemaReady: async () => []
      }
    );

    expect(finalFailOutcome).toBeUndefined();
    const finalRun = await repo.getRunById(runRetry.id);
    expect(finalRun?.status).toBe('FAILED');
    expect(finalRun?.error_message).toContain('HTTP 503');
  });
});
