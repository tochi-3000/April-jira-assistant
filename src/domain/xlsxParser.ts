import { inflateRawSync } from 'node:zlib';
import { excelSerialToIsoDate } from './dateExtractor';
import { RfpParseError } from './parseErrors';
import { MAX_RFP_ROWS } from './schemas';

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_DIR_SIGNATURE = 0x02014b50;
const LOCAL_FILE_SIGNATURE = 0x04034b50;

const MAX_ZIP_ENTRIES = 200;
const MAX_UNCOMPRESSED_ENTRY_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_UNCOMPRESSED_BYTES = 25 * 1024 * 1024;
const MAX_COMPRESSION_RATIO = 100;
const RATIO_CHECK_THRESHOLD_BYTES = 1024 * 1024;
const MAX_XLSX_COLUMNS = 100;
const MAX_NON_EMPTY_ROWS = MAX_RFP_ROWS + 50;

interface ZipEntryMeta {
  name: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

function normalizeZipPath(rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, '/').trim();
  if (
    !normalized ||
    normalized.startsWith('/') ||
    normalized.includes('\0') ||
    normalized.split('/').some((segment) => segment === '..')
  ) {
    throw new RfpParseError('MALFORMED_XLSX', `Unsafe ZIP entry path: "${rawPath}".`);
  }
  return normalized;
}

function findEocdOffset(buffer: Buffer): number {
  const minOffset = Math.max(0, buffer.byteLength - 65557);
  for (let offset = buffer.byteLength - 22; offset >= minOffset; offset -= 1) {
    if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) {
      return offset;
    }
  }
  throw new RfpParseError(
    'MALFORMED_XLSX',
    'File is not a valid XLSX archive (missing ZIP End of Central Directory).'
  );
}

function parseZipCentralDirectory(buffer: Buffer): Map<string, ZipEntryMeta> {
  if (buffer.byteLength < 22) {
    throw new RfpParseError('MALFORMED_XLSX', 'XLSX file is truncated or empty.');
  }

  const eocdOffset = findEocdOffset(buffer);
  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const cdSize = buffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);

  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new RfpParseError(
      'ZIP_BOMB_DETECTED',
      `XLSX archive contains too many entries (${totalEntries} > ${MAX_ZIP_ENTRIES}).`
    );
  }

  if (cdOffset + cdSize > eocdOffset) {
    throw new RfpParseError('MALFORMED_XLSX', 'Corrupt ZIP central directory bounds.');
  }

  const entries = new Map<string, ZipEntryMeta>();
  let cursor = cdOffset;
  let declaredTotalUncompressed = 0;

  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > eocdOffset || buffer.readUInt32LE(cursor) !== CENTRAL_DIR_SIGNATURE) {
      throw new RfpParseError('MALFORMED_XLSX', 'Corrupt ZIP central directory header.');
    }

    const compressionMethod = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const fileNameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const localHeaderOffset = buffer.readUInt32LE(cursor + 42);

    const nameStart = cursor + 46;
    const nameEnd = nameStart + fileNameLen;
    if (nameEnd > eocdOffset) {
      throw new RfpParseError('MALFORMED_XLSX', 'Corrupt ZIP entry filename length.');
    }

    const rawName = buffer.subarray(nameStart, nameEnd).toString('utf8');
    const name = normalizeZipPath(rawName);

    if (uncompressedSize > MAX_UNCOMPRESSED_ENTRY_BYTES) {
      throw new RfpParseError(
        'ZIP_BOMB_DETECTED',
        `XLSX entry "${name}" exceeds uncompressed size limit.`
      );
    }

    declaredTotalUncompressed += uncompressedSize;
    if (declaredTotalUncompressed > MAX_TOTAL_UNCOMPRESSED_BYTES) {
      throw new RfpParseError(
        'ZIP_BOMB_DETECTED',
        'XLSX archive total uncompressed size exceeds safety threshold.'
      );
    }

    if (
      uncompressedSize > RATIO_CHECK_THRESHOLD_BYTES &&
      (compressedSize === 0 || uncompressedSize / compressedSize > MAX_COMPRESSION_RATIO)
    ) {
      throw new RfpParseError(
        'ZIP_BOMB_DETECTED',
        `Suspicious compression ratio detected in XLSX entry "${name}".`
      );
    }

    entries.set(name, {
      name,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset
    });

    cursor = nameEnd + extraLen + commentLen;
  }

  return entries;
}

class ZipExtractionBudget {
  private totalDecompressedBytes = 0;

  extractXmlEntry(buffer: Buffer, entry: ZipEntryMeta): string {
    const offset = entry.localHeaderOffset;
    if (offset + 30 > buffer.byteLength || buffer.readUInt32LE(offset) !== LOCAL_FILE_SIGNATURE) {
      throw new RfpParseError(
        'MALFORMED_XLSX',
        `Invalid local file header for XLSX entry "${entry.name}".`
      );
    }

    const localNameLen = buffer.readUInt16LE(offset + 26);
    const localExtraLen = buffer.readUInt16LE(offset + 28);
    const dataStart = offset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + entry.compressedSize;

    if (dataEnd > buffer.byteLength) {
      throw new RfpParseError(
        'MALFORMED_XLSX',
        `Truncated compressed data for XLSX entry "${entry.name}".`
      );
    }

    const payload = buffer.subarray(dataStart, dataEnd);
    let decompressed: Buffer;

    if (entry.compressionMethod === 0) {
      decompressed = payload;
    } else if (entry.compressionMethod === 8) {
      try {
        decompressed = inflateRawSync(payload, {
          maxOutputLength: MAX_UNCOMPRESSED_ENTRY_BYTES
        });
      } catch (error) {
        const code = (error as { code?: string })?.code;
        if (code === 'ERR_BUFFER_TOO_LARGE') {
          throw new RfpParseError(
            'ZIP_BOMB_DETECTED',
            `XLSX entry "${entry.name}" expanded beyond ${MAX_UNCOMPRESSED_ENTRY_BYTES} bytes.`
          );
        }
        throw new RfpParseError(
          'MALFORMED_XLSX',
          `Failed to decompress XLSX entry "${entry.name}".`
        );
      }
    } else {
      throw new RfpParseError(
        'MALFORMED_XLSX',
        `Unsupported ZIP compression method (${entry.compressionMethod}) in "${entry.name}".`
      );
    }

    if (
      decompressed.byteLength > RATIO_CHECK_THRESHOLD_BYTES &&
      (entry.compressedSize === 0 ||
        decompressed.byteLength / entry.compressedSize > MAX_COMPRESSION_RATIO)
    ) {
      throw new RfpParseError(
        'ZIP_BOMB_DETECTED',
        `Decompressed XLSX entry "${entry.name}" exceeded safe compression ratio.`
      );
    }

    this.totalDecompressedBytes += decompressed.byteLength;
    if (this.totalDecompressedBytes > MAX_TOTAL_UNCOMPRESSED_BYTES) {
      throw new RfpParseError(
        'ZIP_BOMB_DETECTED',
        'Total decompressed XLSX XML exceeds safety limit.'
      );
    }

    const xmlText = decompressed.toString('utf8');
    if (/<!DOCTYPE\b|<!ENTITY\b/i.test(xmlText)) {
      throw new RfpParseError(
        'XXE_DETECTED',
        `Unsafe XML DOCTYPE/ENTITY declaration detected in "${entry.name}".`
      );
    }

    return xmlText;
  }
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff
        ? String.fromCodePoint(cp)
        : '';
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff
        ? String.fromCodePoint(cp)
        : '';
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function getXmlAttr(attrs: string, attrName: string): string | null {
  const escaped = attrName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`(?:^|\\s)${escaped}\\s*=\\s*"([^"]*)"`, 'i').exec(attrs);
  if (match?.[1] !== undefined) {
    return decodeXmlEntities(match[1]);
  }
  const singleMatch = new RegExp(`(?:^|\\s)${escaped}\\s*=\\s*'([^']*)'`, 'i').exec(
    attrs
  );
  return singleMatch?.[1] !== undefined ? decodeXmlEntities(singleMatch[1]) : null;
}

function stripXmlComments(xml: string): string {
  return xml.replace(/<!--[\s\S]*?-->/g, '');
}

function extractTextElements(fragment: string): string {
  let combined = '';
  const tRegex = /<(?:[a-zA-Z0-9_]+:)?t\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_]+:)?t>/g;
  let match: RegExpExecArray | null;
  while ((match = tRegex.exec(fragment)) !== null) {
    if (match[1] !== undefined) {
      combined += decodeXmlEntities(match[1]);
    }
  }
  return combined;
}

function parseSharedStrings(xml: string): string[] {
  const cleaned = stripXmlComments(xml);
  const strings: string[] = [];
  const siRegex = /<(?:[a-zA-Z0-9_]+:)?si\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_]+:)?si>/g;
  let match: RegExpExecArray | null;
  while ((match = siRegex.exec(cleaned)) !== null) {
    strings.push(extractTextElements(match[1] ?? ''));
  }
  return strings;
}

function isDateNumberFormatCode(formatCode: string): boolean {
  const withoutLiterals = formatCode
    .replace(/"[^"]*"/g, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\\./g, '')
    .toLowerCase();

  if (!/[ymd]/.test(withoutLiterals)) {
    return false;
  }
  return !/[#0?]/.test(withoutLiterals);
}

function parseDateStyleIndices(stylesXml: string): Set<number> {
  const cleaned = stripXmlComments(stylesXml);
  const customDateFmtIds = new Set<number>();

  const numFmtRegex = /<(?:[a-zA-Z0-9_]+:)?numFmt\b([^>]*)\/?\s*>/g;
  let fmtMatch: RegExpExecArray | null;
  while ((fmtMatch = numFmtRegex.exec(cleaned)) !== null) {
    const attrs = fmtMatch[1] ?? '';
    const idRaw = getXmlAttr(attrs, 'numFmtId');
    const codeRaw = getXmlAttr(attrs, 'formatCode');
    if (idRaw && codeRaw) {
      const id = Number(idRaw);
      if (Number.isInteger(id) && isDateNumberFormatCode(codeRaw)) {
        customDateFmtIds.add(id);
      }
    }
  }

  const builtInDateFmtIds = new Set<number>([
    14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47
  ]);

  const dateStyleIndices = new Set<number>();
  const cellXfsMatch =
    /<(?:[a-zA-Z0-9_]+:)?cellXfs\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_]+:)?cellXfs>/i.exec(
      cleaned
    );
  if (!cellXfsMatch?.[1]) {
    return dateStyleIndices;
  }

  const xfRegex = /<(?:[a-zA-Z0-9_]+:)?xf\b([^>]*)(?:\/>|>[\s\S]*?<\/(?:[a-zA-Z0-9_]+:)?xf>)/g;
  let xfIndex = 0;
  let xfMatch: RegExpExecArray | null;
  while ((xfMatch = xfRegex.exec(cellXfsMatch[1])) !== null) {
    const numFmtIdRaw = getXmlAttr(xfMatch[1] ?? '', 'numFmtId');
    if (numFmtIdRaw !== null) {
      const numFmtId = Number(numFmtIdRaw);
      if (builtInDateFmtIds.has(numFmtId) || customDateFmtIds.has(numFmtId)) {
        dateStyleIndices.add(xfIndex);
      }
    }
    xfIndex += 1;
  }

  return dateStyleIndices;
}

function resolveFirstWorksheetPath(
  entries: Map<string, ZipEntryMeta>,
  workbookXml: string | null,
  relsXml: string | null
): string {
  if (workbookXml && relsXml) {
    const sheetMatch = /<(?:[a-zA-Z0-9_]+:)?sheet\b([^>]*)\/?\s*>/i.exec(
      stripXmlComments(workbookXml)
    );
    const rId = sheetMatch?.[1]
      ? getXmlAttr(sheetMatch[1], 'r:id') ?? getXmlAttr(sheetMatch[1], 'id')
      : null;

    if (rId) {
      const relRegex = /<Relationship\b([^>]*)\/?\s*>/gi;
      let relMatch: RegExpExecArray | null;
      while ((relMatch = relRegex.exec(stripXmlComments(relsXml))) !== null) {
        const attrs = relMatch[1] ?? '';
        if (getXmlAttr(attrs, 'Id') === rId) {
          const target = getXmlAttr(attrs, 'Target');
          if (target) {
            const cleanedTarget = target.replace(/^\/+/, '');
            const resolved = cleanedTarget.startsWith('xl/')
              ? cleanedTarget
              : `xl/${cleanedTarget}`;
            if (entries.has(resolved)) {
              return resolved;
            }
          }
        }
      }
    }
  }

  const fallback = 'xl/worksheets/sheet1.xml';
  if (entries.has(fallback)) {
    return fallback;
  }

  for (const name of entries.keys()) {
    if (/^xl\/worksheets\/sheet\d+\.xml$/i.test(name)) {
      return name;
    }
  }

  throw new RfpParseError(
    'MALFORMED_XLSX',
    'No worksheet XML found inside XLSX workbook.'
  );
}

function columnRefToIndex(cellRef: string): number {
  const match = /^([A-Za-z]+)\d+$/.exec(cellRef.trim());
  if (!match?.[1]) {
    return -1;
  }
  const letters = match[1].toUpperCase();
  let col = 0;
  for (let i = 0; i < letters.length; i += 1) {
    col = col * 26 + (letters.charCodeAt(i) - 64);
  }
  return col - 1;
}

function extractValueTag(cellBody: string): string {
  const vMatch =
    /<(?:[a-zA-Z0-9_]+:)?v\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_]+:)?v>/i.exec(cellBody);
  return vMatch?.[1] !== undefined ? decodeXmlEntities(vMatch[1]) : '';
}

function parseWorksheetXml(
  sheetXml: string,
  sharedStrings: string[],
  dateStyleIndices: Set<number>
): string[][] {
  const cleaned = stripXmlComments(sheetXml);
  const rows: string[][] = [];

  const rowRegex =
    /<(?:[a-zA-Z0-9_]+:)?row\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_]+:)?row>/g;
  let rowMatch: RegExpExecArray | null;

  while ((rowMatch = rowRegex.exec(cleaned)) !== null) {
    const rowBody = rowMatch[1] ?? '';
    const rowCells: string[] = [];
    let nextSequentialCol = 0;

    const cellRegex =
      /<(?:[a-zA-Z0-9_]+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[a-zA-Z0-9_]+:)?c>)/g;
    let cellMatch: RegExpExecArray | null;

    while ((cellMatch = cellRegex.exec(rowBody)) !== null) {
      const attrs = cellMatch[1] ?? '';
      const cellBody = cellMatch[2] ?? '';
      const refAttr = getXmlAttr(attrs, 'r');
      const colIndex = refAttr ? columnRefToIndex(refAttr) : nextSequentialCol;

      if (colIndex < 0) {
        continue;
      }
      if (colIndex >= MAX_XLSX_COLUMNS) {
        throw new RfpParseError(
          'MALFORMED_XLSX',
          `Worksheet column exceeds maximum supported limit (${MAX_XLSX_COLUMNS}).`
        );
      }
      nextSequentialCol = colIndex + 1;

      const cellType = getXmlAttr(attrs, 't') ?? 'n';
      const styleRaw = getXmlAttr(attrs, 's');
      const styleIdx = styleRaw !== null ? Number(styleRaw) : -1;

      let value = '';
      if (cellType === 's') {
        const idx = Number(extractValueTag(cellBody));
        value = Number.isInteger(idx) && idx >= 0 ? (sharedStrings[idx] ?? '') : '';
      } else if (cellType === 'inlineStr') {
        value = extractTextElements(cellBody);
      } else if (cellType === 'b') {
        value = extractValueTag(cellBody).trim() === '1' ? 'TRUE' : 'FALSE';
      } else if (cellType === 'str' || cellType === 'e') {
        value = extractValueTag(cellBody);
      } else {
        const rawNumText = extractValueTag(cellBody).trim();
        if (rawNumText && dateStyleIndices.has(styleIdx)) {
          const serial = Number(rawNumText);
          value = excelSerialToIsoDate(serial) ?? rawNumText;
        } else {
          value = rawNumText;
        }
      }

      while (rowCells.length <= colIndex) {
        rowCells.push('');
      }
      rowCells[colIndex] = value;
    }

    if (rowCells.some((cell) => cell.trim().length > 0)) {
      rows.push(rowCells);
      if (rows.length > MAX_NON_EMPTY_ROWS) {
        throw new RfpParseError(
          'ROW_LIMIT_EXCEEDED',
          `XLSX sheet exceeds the ${MAX_RFP_ROWS}-row limit per RFP run.`
        );
      }
    }
  }

  if (rows.length === 0) {
    throw new RfpParseError('EMPTY_FILE', 'XLSX worksheet contains no non-empty rows.');
  }

  return rows;
}

/**
 * Zero-CVE, pure-TypeScript OOXML `.xlsx` parser backed by Node 22 `node:zlib`.
 * Enforces zip-bomb and XXE defenses before extracting the first worksheet.
 */
export function parseXlsxBuffer(buffer: Buffer): string[][] {
  const entries = parseZipCentralDirectory(buffer);
  const budget = new ZipExtractionBudget();

  const workbookEntry = entries.get('xl/workbook.xml');
  const relsEntry = entries.get('xl/_rels/workbook.xml.rels');
  const workbookXml = workbookEntry ? budget.extractXmlEntry(buffer, workbookEntry) : null;
  const relsXml = relsEntry ? budget.extractXmlEntry(buffer, relsEntry) : null;

  const sheetPath = resolveFirstWorksheetPath(entries, workbookXml, relsXml);
  const sheetEntry = entries.get(sheetPath);
  if (!sheetEntry) {
    throw new RfpParseError('MALFORMED_XLSX', `Worksheet "${sheetPath}" is missing.`);
  }

  const sharedStringsEntry = entries.get('xl/sharedStrings.xml');
  const sharedStrings = sharedStringsEntry
    ? parseSharedStrings(budget.extractXmlEntry(buffer, sharedStringsEntry))
    : [];

  const stylesEntry = entries.get('xl/styles.xml');
  const dateStyleIndices = stylesEntry
    ? parseDateStyleIndices(budget.extractXmlEntry(buffer, stylesEntry))
    : new Set<number>();

  const sheetXml = budget.extractXmlEntry(buffer, sheetEntry);
  return parseWorksheetXml(sheetXml, sharedStrings, dateStyleIndices);
}
