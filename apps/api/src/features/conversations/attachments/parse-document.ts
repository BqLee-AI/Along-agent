// Controlled server-side office document parser & bounded slicer (#399 Phase 1).
// Supports PDF (text layer + page index), multi-sheet XLSX, DOCX (headings/paragraphs/tables),
// and arbitrary-column UTF-8/BOM CSV with Zip Bomb, XXE, size, and timeout bounds.
import { parse as parseCsvSync } from 'csv-parse/sync';
import { extractText, getDocumentProxy } from 'unpdf';
import {
  ATTACHMENT_SLICE_MAX_BYTES,
  ATTACHMENT_SLICE_MIN_LIMIT_BYTES,
  ATTACHMENT_SUMMARY_DOC_MAX_BYTES,
  ATTACHMENT_SUMMARY_HEADER_PREVIEW_MAX_BYTES,
  ATTACHMENT_SUMMARY_HEADER_PREVIEW_MAX_COUNT,
  ATTACHMENT_SUMMARY_TOTAL_MAX_BYTES,
  AttachmentSlicePayloadSchema,
  attachmentSliceResultBytes,
  buildModelAttachmentsPayload,
  type AttachmentExtractedMeta,
  type AttachmentKind,
  type AttachmentParseStatus,
  type AttachmentSheetSummary,
  type AttachmentSlicePayload,
  type DocumentAttachmentKind,
  type ReadAttachmentSliceInput,
} from '@along/contracts';
import {
  ATTACHMENT_CSV_MAX_COLUMNS,
  ATTACHMENT_CSV_MAX_ROWS,
  ATTACHMENT_DOC_MAX_BYTES,
  ATTACHMENT_PARSE_TIMEOUT_MS,
  ATTACHMENT_PDF_MAX_PAGES,
  ATTACHMENT_XLSX_MAX_ROWS_PER_SHEET,
  ATTACHMENT_XLSX_MAX_SHEETS,
} from './constants.js';
import {
  parseSafeXml,
  xmlChildrenByLocal,
  xmlFirstChildByLocal,
  XmlSecurityError,
  xmlTextContent,
  type XmlNode,
} from './xml.js';
import { openBoundedZip, ZipSecurityError } from './zip.js';

export interface XlsxRow {
  /** 1-based Excel worksheet row number from `<row r="...">` (never renumbered for sparse sheets). */
  rowNumber: number;
  cells: string[];
}

export type ParsedDocument =
  | {
      kind: 'pdf';
      parseStatus: 'ready' | 'no_extractable_text';
      pages: string[];
      meta: AttachmentExtractedMeta;
    }
  | {
      kind: 'xlsx';
      parseStatus: 'ready';
      sheets: Array<{
        name: string;
        rows: XlsxRow[];
        maxRowNumber: number;
        summary: AttachmentSheetSummary;
      }>;
      meta: AttachmentExtractedMeta;
    }
  | {
      kind: 'docx';
      parseStatus: 'ready';
      text: string;
      meta: AttachmentExtractedMeta;
    }
  | {
      kind: 'csv';
      parseStatus: 'ready';
      headers: string[];
      rows: string[][];
      meta: AttachmentExtractedMeta;
    }
  | {
      kind: DocumentAttachmentKind;
      parseStatus: 'failed';
      errorCode: string;
      securityViolation: boolean;
      meta: AttachmentExtractedMeta;
    };

export const NO_EXTRACTABLE_TEXT_NOTE =
  '该 PDF 不含可提取文字层（可能为纯扫描件），当前部署不包含 OCR 识别能力。';

/** Truncate string cleanly at a UTF-8 code-point boundary within maxBytes. */
export function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (maxBytes <= 0) return { text: '', truncated: text.length > 0 };
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, truncated: false };
  let bytes = 0;
  let end = 0;
  while (end < text.length) {
    const cp = text.codePointAt(end)!;
    const len = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
    if (bytes + len > maxBytes) break;
    bytes += len;
    end += len === 4 ? 2 : 1;
  }
  return { text: text.slice(0, end), truncated: true };
}

/** Slice a string by UTF-8 byte offset and byte limit without splitting code points. */
function sliceUtf8ByBytes(
  text: string,
  offset: number,
  limitBytes: number,
): { slice: string; startByte: number; endByte: number; totalBytes: number; hasMore: boolean } {
  const totalBytes = Buffer.byteLength(text, 'utf8');
  if (offset >= totalBytes || limitBytes <= 0) {
    return {
      slice: '',
      startByte: Math.min(offset, totalBytes),
      endByte: Math.min(offset, totalBytes),
      totalBytes,
      hasMore: offset < totalBytes,
    };
  }
  let bytePos = 0;
  let charStart = 0;
  let startByte = 0;
  let foundStart = false;
  let charEnd = text.length;
  let endByte = totalBytes;

  let i = 0;
  while (i < text.length) {
    const cp = text.codePointAt(i)!;
    const cpBytes = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
    const cpChars = cpBytes === 4 ? 2 : 1;
    if (!foundStart && bytePos >= offset) {
      foundStart = true;
      charStart = i;
      startByte = bytePos;
    }
    if (foundStart && bytePos + cpBytes - startByte > limitBytes) {
      charEnd = i;
      endByte = bytePos;
      break;
    }
    bytePos += cpBytes;
    i += cpChars;
  }
  if (!foundStart) {
    return { slice: '', startByte: totalBytes, endByte: totalBytes, totalBytes, hasMore: false };
  }
  return {
    slice: text.slice(charStart, charEnd),
    startByte,
    endByte,
    totalBytes,
    hasMore: endByte < totalBytes,
  };
}

function sanitizeText(raw: string): string {
  // Replace NUL and unpaired surrogates so PostgreSQL JSONB and UTF-8 serialization remain valid.
  return raw.replace(/\0/gu, '').replace(/[\uD800-\uDFFF]/gu, '\uFFFD');
}

function hasPdfMagic(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 5 &&
    bytes[0] === 0x25 && // %
    bytes[1] === 0x50 && // P
    bytes[2] === 0x44 && // D
    bytes[3] === 0x46 && // F
    bytes[4] === 0x2d // -
  );
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('PARSE_TIMEOUT')), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function parsePdf(bytes: Buffer, timeoutMs: number): Promise<ParsedDocument> {
  if (!hasPdfMagic(bytes)) {
    return {
      kind: 'pdf',
      parseStatus: 'failed',
      errorCode: 'DOC_MAGIC_INVALID',
      securityViolation: true,
      meta: { error_code: 'DOC_MAGIC_INVALID' },
    };
  }
  let pdf: Awaited<ReturnType<typeof getDocumentProxy>> | undefined;
  try {
    const pages = await withTimeout(
      (async () => {
        pdf = await getDocumentProxy(new Uint8Array(bytes));
        if (pdf.numPages > ATTACHMENT_PDF_MAX_PAGES) {
          throw new Error('PDF_PAGE_LIMIT_EXCEEDED');
        }
        const extracted = await extractText(pdf, { mergePages: false });
        return extracted.text.map((page) => sanitizeText(page));
      })(),
      timeoutMs,
    );

    const hasText = pages.some((page) => page.trim().length > 0);
    if (!hasText) {
      return {
        kind: 'pdf',
        parseStatus: 'no_extractable_text',
        pages,
        meta: {
          page_count: pages.length,
          truncated: false,
          coverage_note: NO_EXTRACTABLE_TEXT_NOTE,
        },
      };
    }

    const joined = pages.map((p, idx) => `--- Page ${idx + 1} ---\n${p}`).join('\n\n');
    const preview = truncateUtf8(joined, ATTACHMENT_SUMMARY_DOC_MAX_BYTES);
    return {
      kind: 'pdf',
      parseStatus: 'ready',
      pages,
      meta: {
        page_count: pages.length,
        char_count: joined.length,
        byte_count: Buffer.byteLength(joined, 'utf8'),
        truncated: preview.truncated,
        summary_preview: preview.text,
        coverage_note: preview.truncated
          ? `已提供前 ${Buffer.byteLength(preview.text, 'utf8')} 字节预览（共 ${pages.length} 页），可调用 read_attachment_slice 按页码翻页。`
          : `全文共 ${pages.length} 页已完整包含在预览中。`,
      },
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'PDF_PARSE_FAILED';
    const errorCode =
      msg === 'PARSE_TIMEOUT'
        ? 'PARSE_TIMEOUT'
        : msg === 'PDF_PAGE_LIMIT_EXCEEDED'
          ? 'PDF_PAGE_LIMIT_EXCEEDED'
          : 'PDF_PARSE_FAILED';
    return {
      kind: 'pdf',
      parseStatus: 'failed',
      errorCode,
      securityViolation: errorCode === 'PARSE_TIMEOUT' || errorCode === 'PDF_PAGE_LIMIT_EXCEEDED',
      meta: { error_code: errorCode },
    };
  } finally {
    await (pdf as { destroy?: () => Promise<void> } | undefined)
      ?.destroy?.()
      .catch(() => undefined);
  }
}

function rowNumberFromCellRef(ref: string): number {
  const match = /^[A-Za-z]+(\d+)$/u.exec(ref.trim());
  if (!match) return -1;
  const value = Number.parseInt(match[1]!, 10);
  return Number.isInteger(value) && value >= 1 ? value : -1;
}

function columnLettersToIndex(ref: string): number {
  const letters = ref.match(/^[A-Za-z]+/u)?.[0]?.toUpperCase();
  if (!letters) return -1;
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return idx - 1;
}

function resolveZipTarget(baseDir: string, target: string): string {
  const cleaned = target.replace(/\\/gu, '/');
  if (cleaned.startsWith('/')) return cleaned.slice(1);
  const parts = `${baseDir}/${cleaned}`.split('/').filter(Boolean);
  const resolved: string[] = [];
  for (const part of parts) {
    if (part === '.') continue;
    if (part === '..') resolved.pop();
    else resolved.push(part);
  }
  return resolved.join('/');
}

function formatRowLine(cells: readonly string[]): string {
  return cells.map((c) => c.replace(/\r?\n/gu, ' ').replace(/\t/gu, ' ')).join('\t');
}

function parseXlsx(bytes: Buffer): ParsedDocument {
  try {
    const zip = openBoundedZip(bytes);
    const workbookXml = parseSafeXml(zip.readText('xl/workbook.xml'));
    const relsXml = zip.entries.has('xl/_rels/workbook.xml.rels')
      ? parseSafeXml(zip.readText('xl/_rels/workbook.xml.rels'))
      : null;

    const relTargets = new Map<string, string>();
    if (relsXml) {
      for (const rel of xmlChildrenByLocal(relsXml, 'Relationship')) {
        const id = rel.attrs.Id;
        const target = rel.attrs.Target;
        if (id && target) relTargets.set(id, resolveZipTarget('xl', target));
      }
    }

    const sharedStrings: string[] = [];
    if (zip.entries.has('xl/sharedStrings.xml')) {
      const sst = parseSafeXml(zip.readText('xl/sharedStrings.xml'));
      for (const si of xmlChildrenByLocal(sst, 'si')) {
        const parts: string[] = [];
        for (const child of si.children) {
          if (typeof child === 'string') continue;
          if (child.localName === 't') parts.push(xmlTextContent(child));
          else if (child.localName === 'r') {
            const t = xmlFirstChildByLocal(child, 't');
            if (t) parts.push(xmlTextContent(t));
          }
        }
        sharedStrings.push(sanitizeText(parts.join('')));
      }
    }

    const sheetsContainer = xmlFirstChildByLocal(workbookXml, 'sheets');
    const sheetNodes = sheetsContainer ? xmlChildrenByLocal(sheetsContainer, 'sheet') : [];
    if (!sheetNodes.length) {
      return {
        kind: 'xlsx',
        parseStatus: 'failed',
        errorCode: 'XLSX_NO_SHEETS',
        securityViolation: false,
        meta: { error_code: 'XLSX_NO_SHEETS' },
      };
    }

    if (sheetNodes.length > ATTACHMENT_XLSX_MAX_SHEETS) {
      return {
        kind: 'xlsx',
        parseStatus: 'failed',
        errorCode: 'XLSX_SHEET_LIMIT_EXCEEDED',
        securityViolation: false,
        meta: { error_code: 'XLSX_SHEET_LIMIT_EXCEEDED' },
      };
    }

    const sheets: Array<{
      name: string;
      rows: XlsxRow[];
      maxRowNumber: number;
      summary: AttachmentSheetSummary;
    }> = [];
    for (let sheetIndex = 0; sheetIndex < sheetNodes.length; sheetIndex++) {
      const sheetNode = sheetNodes[sheetIndex]!;
      const name = sanitizeText(sheetNode.attrs.name || `Sheet${sheetIndex + 1}`).slice(0, 128);
      const rid = sheetNode.attrs['r:id'] ?? sheetNode.attrs.id;
      // Whenever the sheet declares r:id, require that exact relationship target from workbook.xml.rels;
      // never guess sheet{N}.xml by sheet index when workbook.xml.rels is missing or omits the r:id.
      const target = rid ? relTargets.get(rid) : `xl/worksheets/sheet${sheetIndex + 1}.xml`;
      if (!target || !zip.entries.has(target)) {
        return {
          kind: 'xlsx',
          parseStatus: 'failed',
          errorCode: 'XLSX_SHEET_TARGET_MISSING',
          securityViolation: false,
          meta: { error_code: 'XLSX_SHEET_TARGET_MISSING' },
        };
      }

      const sheetXml = parseSafeXml(zip.readText(target));
      const sheetData = xmlFirstChildByLocal(sheetXml, 'sheetData');
      const rows: XlsxRow[] = [];
      let maxCols = 0;
      let nextRowNumber = 1;
      let maxRowNumber = 0;
      let needsSort = false;

      if (sheetData) {
        const rowNodes = xmlChildrenByLocal(sheetData, 'row');
        if (rowNodes.length > ATTACHMENT_XLSX_MAX_ROWS_PER_SHEET) {
          return {
            kind: 'xlsx',
            parseStatus: 'failed',
            errorCode: 'XLSX_ROW_LIMIT_EXCEEDED',
            securityViolation: false,
            meta: { error_code: 'XLSX_ROW_LIMIT_EXCEEDED' },
          };
        }
        for (const rowNode of rowNodes) {
          const cNodes = xmlChildrenByLocal(rowNode, 'c');
          const rAttr = rowNode.attrs.r ? Number.parseInt(rowNode.attrs.r, 10) : NaN;
          let rowNumber = Number.isInteger(rAttr) && rAttr >= 1 ? rAttr : -1;
          if (rowNumber < 0) {
            for (const cNode of cNodes) {
              if (!cNode.attrs.r) continue;
              const fromRef = rowNumberFromCellRef(cNode.attrs.r);
              if (fromRef >= 1) {
                rowNumber = fromRef;
                break;
              }
            }
          }
          if (rowNumber < 0) rowNumber = nextRowNumber;
          if (rows.length > 0 && rowNumber < rows[rows.length - 1]!.rowNumber) needsSort = true;
          nextRowNumber = rowNumber + 1;
          if (rowNumber > maxRowNumber) maxRowNumber = rowNumber;

          const cells: string[] = [];
          let nextCol = 0;
          for (const cNode of cNodes) {
            const ref = cNode.attrs.r;
            const colIdx = ref ? columnLettersToIndex(ref) : nextCol;
            const targetCol = colIdx >= 0 ? colIdx : nextCol;
            if (targetCol >= ATTACHMENT_CSV_MAX_COLUMNS) {
              return {
                kind: 'xlsx',
                parseStatus: 'failed',
                errorCode: 'XLSX_COLUMN_LIMIT_EXCEEDED',
                securityViolation: false,
                meta: { error_code: 'XLSX_COLUMN_LIMIT_EXCEEDED' },
              };
            }
            while (cells.length < targetCol) cells.push('');
            const type = cNode.attrs.t ?? '';
            const vNode = xmlFirstChildByLocal(cNode, 'v');
            const fNode = xmlFirstChildByLocal(cNode, 'f');
            const isNode = xmlFirstChildByLocal(cNode, 'is');
            let value = '';
            if (type === 's' && vNode) {
              const sIdx = Number.parseInt(xmlTextContent(vNode), 10);
              value = Number.isInteger(sIdx) ? (sharedStrings[sIdx] ?? '') : '';
            } else if (type === 'inlineStr' && isNode) {
              value = xmlTextContent(isNode);
            } else if (type === 'b' && vNode) {
              value = xmlTextContent(vNode) === '1' ? 'TRUE' : 'FALSE';
            } else if (vNode) {
              value = xmlTextContent(vNode);
            }
            const formula = fNode ? xmlTextContent(fNode).trim() : '';
            if (formula) {
              value = value ? `${value} [=${formula}]` : `[=${formula}]`;
            }
            cells[targetCol] = sanitizeText(value);
            nextCol = targetCol + 1;
          }
          if (cells.length > maxCols) maxCols = cells.length;
          rows.push({ rowNumber, cells });
        }
        if (needsSort) rows.sort((a, b) => a.rowNumber - b.rowNumber);
      }

      // Keep model-facing first-turn header preview concise; full headers are readable via read_attachment_slice.
      const headers = (rows[0]?.cells ?? [])
        .slice(0, ATTACHMENT_SUMMARY_HEADER_PREVIEW_MAX_COUNT)
        .map((h) => truncateUtf8(h, ATTACHMENT_SUMMARY_HEADER_PREVIEW_MAX_BYTES).text);
      sheets.push({
        name,
        rows,
        maxRowNumber,
        summary: {
          name,
          rows: rows.length,
          columns: maxCols,
          ...(headers.length ? { headers } : {}),
        },
      });
    }

    const previewLines: string[] = [];
    let totalRows = 0;
    for (const sheet of sheets) {
      totalRows += sheet.rows.length;
      previewLines.push(
        `### Sheet: ${sheet.name} (${sheet.summary.rows} rows x ${sheet.summary.columns} cols)`,
      );
      for (let i = 0; i < Math.min(sheet.rows.length, 25); i++) {
        const row = sheet.rows[i]!;
        previewLines.push(`R${row.rowNumber}: ${formatRowLine(row.cells)}`);
      }
      if (sheet.rows.length > 25) {
        previewLines.push(`... (${sheet.rows.length - 25} more rows in ${sheet.name})`);
      }
    }
    const rawPreview = previewLines.join('\n');
    const preview = truncateUtf8(rawPreview, ATTACHMENT_SUMMARY_DOC_MAX_BYTES);
    const truncated = preview.truncated || sheets.some((s) => s.rows.length > 25);

    return {
      kind: 'xlsx',
      parseStatus: 'ready',
      sheets,
      meta: {
        sheet_count: sheets.length,
        sheets: sheets.map((s) => s.summary),
        row_count: totalRows,
        truncated,
        summary_preview: preview.text,
        coverage_note: truncated
          ? `工作簿含 ${sheets.length} 个 Sheet（共 ${totalRows} 行），预览已截断；请调用 read_attachment_slice 按 sheet 与 row_start/row_end 或 offset 翻页。`
          : `工作簿含 ${sheets.length} 个 Sheet（共 ${totalRows} 行），已完整包含在预览中。`,
      },
    };
  } catch (error) {
    if (error instanceof ZipSecurityError || error instanceof XmlSecurityError) {
      return {
        kind: 'xlsx',
        parseStatus: 'failed',
        errorCode: error.code,
        securityViolation: true,
        meta: { error_code: error.code },
      };
    }
    return {
      kind: 'xlsx',
      parseStatus: 'failed',
      errorCode: 'XLSX_PARSE_FAILED',
      securityViolation: false,
      meta: { error_code: 'XLSX_PARSE_FAILED' },
    };
  }
}

function extractDocxParagraph(node: XmlNode): string {
  const pPr = xmlFirstChildByLocal(node, 'pPr');
  const pStyle = pPr ? xmlFirstChildByLocal(pPr, 'pStyle') : undefined;
  const styleVal = pStyle?.attrs['w:val'] ?? pStyle?.attrs.val ?? '';

  const parts: string[] = [];
  const walk = (el: XmlNode) => {
    for (const child of el.children) {
      if (typeof child === 'string') continue;
      if (child.localName === 't') parts.push(xmlTextContent(child));
      else if (child.localName === 'tab') parts.push('\t');
      else if (child.localName === 'br' || child.localName === 'cr') parts.push('\n');
      else if (
        child.localName === 'r' ||
        child.localName === 'hyperlink' ||
        child.localName === 'ins'
      )
        walk(child);
    }
  };
  walk(node);
  const text = sanitizeText(parts.join('')).trim();
  if (!text) return '';

  const headingMatch = /^(?:Heading|标题)\s*([1-6])$/iu.exec(styleVal);
  if (headingMatch) {
    const level = Number.parseInt(headingMatch[1]!, 10);
    return `${'#'.repeat(level)} ${text}`;
  }
  if (/^Title$/iu.test(styleVal)) return `# ${text}`;
  return text;
}

function extractDocxTable(node: XmlNode): string {
  const lines: string[] = [];
  for (const tr of xmlChildrenByLocal(node, 'tr')) {
    const cells: string[] = [];
    for (const tc of xmlChildrenByLocal(tr, 'tc')) {
      const cellLines = xmlChildrenByLocal(tc, 'p').map(extractDocxParagraph).filter(Boolean);
      cells.push(cellLines.join(' ').replace(/\|/gu, '\\|'));
    }
    if (cells.length) lines.push(`| ${cells.join(' | ')} |`);
  }
  return lines.join('\n');
}

function parseDocx(bytes: Buffer): ParsedDocument {
  try {
    const zip = openBoundedZip(bytes);
    if (!zip.entries.has('word/document.xml')) {
      return {
        kind: 'docx',
        parseStatus: 'failed',
        errorCode: 'DOCX_MISSING_DOCUMENT_XML',
        securityViolation: true,
        meta: { error_code: 'DOCX_MISSING_DOCUMENT_XML' },
      };
    }
    const docXml = parseSafeXml(zip.readText('word/document.xml'));
    const body = xmlFirstChildByLocal(docXml, 'body');
    const blocks: string[] = [];
    if (body) {
      for (const child of body.children) {
        if (typeof child === 'string') continue;
        if (child.localName === 'p') {
          const line = extractDocxParagraph(child);
          if (line) blocks.push(line);
        } else if (child.localName === 'tbl') {
          const table = extractDocxTable(child);
          if (table) blocks.push(table);
        }
      }
    }
    const text = blocks.join('\n\n');
    const byteCount = Buffer.byteLength(text, 'utf8');
    const preview = truncateUtf8(text, ATTACHMENT_SUMMARY_DOC_MAX_BYTES);
    return {
      kind: 'docx',
      parseStatus: 'ready',
      text,
      meta: {
        char_count: text.length,
        byte_count: byteCount,
        truncated: preview.truncated,
        summary_preview: preview.text,
        coverage_note: preview.truncated
          ? `文档共 ${byteCount} 字节，预览已截断；请调用 read_attachment_slice 按 offset/limit_bytes 翻页。`
          : `文档共 ${byteCount} 字节，已完整包含在预览中。`,
      },
    };
  } catch (error) {
    if (error instanceof ZipSecurityError || error instanceof XmlSecurityError) {
      return {
        kind: 'docx',
        parseStatus: 'failed',
        errorCode: error.code,
        securityViolation: true,
        meta: { error_code: error.code },
      };
    }
    return {
      kind: 'docx',
      parseStatus: 'failed',
      errorCode: 'DOCX_PARSE_FAILED',
      securityViolation: false,
      meta: { error_code: 'DOCX_PARSE_FAILED' },
    };
  }
}

function parseCsv(bytes: Buffer): ParsedDocument {
  // Reject NUL bytes (binary masquerading as CSV) and invalid UTF-8.
  if (bytes.includes(0x00)) {
    return {
      kind: 'csv',
      parseStatus: 'failed',
      errorCode: 'CSV_INVALID_NUL',
      securityViolation: true,
      meta: { error_code: 'CSV_INVALID_NUL' },
    };
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return {
      kind: 'csv',
      parseStatus: 'failed',
      errorCode: 'CSV_INVALID_UTF8',
      securityViolation: true,
      meta: { error_code: 'CSV_INVALID_UTF8' },
    };
  }

  try {
    const parsed = parseCsvSync(text, {
      bom: true,
      relax_column_count: true,
      skip_empty_lines: false,
      // Limit by logical CSV records (not physical lines) so multi-line quoted fields
      // within 50,000 records are never silently truncated (P1-1).
      to: ATTACHMENT_CSV_MAX_ROWS + 1,
    }) as string[][];

    if (parsed.length > ATTACHMENT_CSV_MAX_ROWS) {
      return {
        kind: 'csv',
        parseStatus: 'failed',
        errorCode: 'CSV_ROW_LIMIT_EXCEEDED',
        securityViolation: false,
        meta: { error_code: 'CSV_ROW_LIMIT_EXCEEDED' },
      };
    }

    let maxCols = 0;
    for (const row of parsed) {
      if (row.length > ATTACHMENT_CSV_MAX_COLUMNS) {
        return {
          kind: 'csv',
          parseStatus: 'failed',
          errorCode: 'CSV_COLUMN_LIMIT_EXCEEDED',
          securityViolation: false,
          meta: { error_code: 'CSV_COLUMN_LIMIT_EXCEEDED' },
        };
      }
      if (row.length > maxCols) maxCols = row.length;
    }

    const rows = parsed.map((row) => row.map((cell) => sanitizeText(String(cell ?? ''))));
    const fullHeaders = rows[0] ?? [];
    const headerPreview = fullHeaders
      .slice(0, ATTACHMENT_SUMMARY_HEADER_PREVIEW_MAX_COUNT)
      .map((h) => truncateUtf8(h, ATTACHMENT_SUMMARY_HEADER_PREVIEW_MAX_BYTES).text);
    const previewLines: string[] = [];
    for (let i = 0; i < Math.min(rows.length, 30); i++) {
      previewLines.push(`R${i + 1}: ${formatRowLine(rows[i]!)}`);
    }
    if (rows.length > 30) {
      previewLines.push(`... (${rows.length - 30} more rows)`);
    }
    const preview = truncateUtf8(previewLines.join('\n'), ATTACHMENT_SUMMARY_DOC_MAX_BYTES);
    const truncated = preview.truncated || rows.length > 30;

    return {
      kind: 'csv',
      parseStatus: 'ready',
      headers: fullHeaders,
      rows,
      meta: {
        row_count: rows.length,
        column_count: maxCols,
        headers: headerPreview,
        byte_count: bytes.length,
        truncated,
        summary_preview: preview.text,
        coverage_note: truncated
          ? `CSV 共 ${rows.length} 行（${maxCols} 列），预览已截断；请调用 read_attachment_slice 按 row_start/row_end 或 offset 翻页。`
          : `CSV 共 ${rows.length} 行（${maxCols} 列），已完整包含在预览中。`,
      },
    };
  } catch {
    return {
      kind: 'csv',
      parseStatus: 'failed',
      errorCode: 'CSV_PARSE_FAILED',
      securityViolation: false,
      meta: { error_code: 'CSV_PARSE_FAILED' },
    };
  }
}

export async function parseDocumentAttachment(
  kind: DocumentAttachmentKind,
  bytes: Buffer,
  options?: { timeoutMs?: number },
): Promise<ParsedDocument> {
  if (bytes.length === 0 || bytes.length > ATTACHMENT_DOC_MAX_BYTES) {
    return {
      kind,
      parseStatus: 'failed',
      errorCode: 'DOC_SIZE_LIMIT',
      securityViolation: true,
      meta: { error_code: 'DOC_SIZE_LIMIT' },
    };
  }
  const timeoutMs = options?.timeoutMs ?? ATTACHMENT_PARSE_TIMEOUT_MS;
  switch (kind) {
    case 'pdf':
      return parsePdf(bytes, timeoutMs);
    case 'xlsx':
      return parseXlsx(bytes);
    case 'docx':
      return parseDocx(bytes);
    case 'csv':
      return parseCsv(bytes);
  }
}

export interface SummaryBudgetAttachment {
  attachment_id: string;
  filename: string;
  kind: AttachmentKind;
  content_type: string;
  byte_size: number;
  sha256: string;
  parse_status: AttachmentParseStatus;
  extracted_meta: AttachmentExtractedMeta;
}

function buildTrimmedCoverageNote(meta: AttachmentExtractedMeta): string {
  const previewBytes = meta.summary_preview ? Buffer.byteLength(meta.summary_preview, 'utf8') : 0;
  const sheetTrimSuffix =
    meta.sheet_count !== undefined && meta.sheets && meta.sheets.length < meta.sheet_count
      ? `（共 ${meta.sheet_count} 个工作表，仅展示前 ${meta.sheets.length} 个摘要）`
      : '';
  return previewBytes > 0
    ? `受多附件总摘要预算（12 KiB）限制，本附件已截断为前 ${previewBytes} 字节预览${sheetTrimSuffix}；请调用 read_attachment_slice 按需分页读取。`
    : `受多附件总摘要预算（12 KiB）限制，本附件首轮正文预览已省略${sheetTrimSuffix}；请调用 read_attachment_slice 按需分页读取。`;
}

/**
 * Enforce the 12 KiB total first-turn summary budget across the COMPLETE model-facing
 * attachment DTO (including sheet names, header previews, summary_preview, and coverage_note).
 * Whenever any attachment is trimmed, recomputes its `coverage_note` so it never falsely
 * claims full preview coverage.
 */
export function boundAdmissionSummaryDtos(items: readonly SummaryBudgetAttachment[]): void {
  const totalBytes = () =>
    Buffer.byteLength(JSON.stringify(buildModelAttachmentsPayload(items)), 'utf8');

  if (totalBytes() <= ATTACHMENT_SUMMARY_TOTAL_MAX_BYTES) return;

  // Phase 1: Trim `summary_preview` starting from later attachments while updating coverage_note.
  for (let i = items.length - 1; i >= 0 && totalBytes() > ATTACHMENT_SUMMARY_TOTAL_MAX_BYTES; i--) {
    const item = items[i]!;
    if (item.kind === 'image') continue;
    const meta = item.extracted_meta;
    if (!meta.summary_preview) continue;

    // First swap in the trimmed coverage_note to measure exact remaining excess.
    meta.truncated = true;
    const currentPreview = meta.summary_preview;
    meta.coverage_note = buildTrimmedCoverageNote(meta);
    const excess = totalBytes() - ATTACHMENT_SUMMARY_TOTAL_MAX_BYTES;
    if (excess <= 0) break;

    const previewBytes = Buffer.byteLength(currentPreview, 'utf8');
    if (excess >= previewBytes) {
      delete meta.summary_preview;
      meta.coverage_note = buildTrimmedCoverageNote(meta);
      continue;
    }

    let target = Math.max(0, previewBytes - excess - 32);
    for (let step = 0; step < 6; step++) {
      const clipped = truncateUtf8(currentPreview, target);
      if (clipped.text) meta.summary_preview = clipped.text;
      else delete meta.summary_preview;
      meta.coverage_note = buildTrimmedCoverageNote(meta);
      const remainingExcess = totalBytes() - ATTACHMENT_SUMMARY_TOTAL_MAX_BYTES;
      if (remainingExcess <= 0 || target === 0) break;
      target = Math.max(0, target - Math.max(remainingExcess + 32, Math.ceil(target * 0.25)));
    }
  }

  // Phase 2: If still over budget (e.g. many XLSX sheets / headers), strip preview headers first.
  for (let i = items.length - 1; i >= 0 && totalBytes() > ATTACHMENT_SUMMARY_TOTAL_MAX_BYTES; i--) {
    const item = items[i]!;
    if (item.kind === 'image') continue;
    const meta = item.extracted_meta;
    let changed = false;
    if (meta.headers?.length) {
      delete meta.headers;
      changed = true;
    }
    if (meta.sheets?.some((s) => s.headers?.length)) {
      meta.sheets = meta.sheets.map(({ headers: _h, ...rest }) => {
        void _h;
        return rest;
      });
      changed = true;
    }
    if (changed) {
      meta.truncated = true;
      meta.coverage_note = buildTrimmedCoverageNote(meta);
    }
  }

  // Phase 3: Extreme fallback when sheet lists themselves push payload over 12 KiB.
  // Always preserve the true original `sheet_count` so DB persistence and history UI
  // never under-report the workbook's actual sheet count (P2-1).
  for (let i = items.length - 1; i >= 0 && totalBytes() > ATTACHMENT_SUMMARY_TOTAL_MAX_BYTES; i--) {
    const item = items[i]!;
    if (item.kind === 'image') continue;
    const meta = item.extracted_meta;
    if (meta.sheets?.length && meta.sheet_count === undefined) {
      meta.sheet_count = meta.sheets.length;
    }
    while (
      meta.sheets &&
      meta.sheets.length > 1 &&
      totalBytes() > ATTACHMENT_SUMMARY_TOTAL_MAX_BYTES
    ) {
      meta.sheets = meta.sheets.slice(0, Math.max(1, Math.floor(meta.sheets.length / 2)));
      meta.truncated = true;
      meta.coverage_note = buildTrimmedCoverageNote(meta);
    }
  }
}

/**
 * Build canonical `R1: ...\nR2: ...` text and exact UTF-8 byte offsets for each 1-based row.
 * Shared by row-range slicing and UTF-8 offset resumption so oversized single rows can
 * always switch cleanly to an advancing byte cursor.
 */
function buildCanonicalRowsText(rows: readonly string[][]): {
  fullText: string;
  rowByteOffsets: number[];
} {
  return buildCanonicalNumberedRowsText(
    rows.map((cells, index) => ({ rowNumber: index + 1, cells })),
  );
}

function buildCanonicalNumberedRowsText(rows: readonly XlsxRow[]): {
  fullText: string;
  rowByteOffsets: number[];
} {
  const lines: string[] = [];
  const rowByteOffsets: number[] = [];
  let offset = 0;
  for (let i = 0; i < rows.length; i++) {
    if (i > 0) offset += 1; // '\n'
    rowByteOffsets.push(offset);
    const row = rows[i]!;
    const line = `R${row.rowNumber}: ${formatRowLine(row.cells)}`;
    lines.push(line);
    offset += Buffer.byteLength(line, 'utf8');
  }
  return { fullText: lines.join('\n'), rowByteOffsets };
}

function buildCanonicalPagesText(pages: readonly string[]): {
  fullText: string;
  pageByteOffsets: number[];
} {
  const blocks: string[] = [];
  const pageByteOffsets: number[] = [];
  let offset = 0;
  for (let i = 0; i < pages.length; i++) {
    if (i > 0) offset += 2; // '\n\n'
    pageByteOffsets.push(offset);
    const block = `--- Page ${i + 1} ---\n${pages[i] ?? ''}`;
    blocks.push(block);
    offset += Buffer.byteLength(block, 'utf8');
  }
  return { fullText: blocks.join('\n\n'), pageByteOffsets };
}

/**
 * Produce a strictly <= 16 KiB bounded slice of a parsed document for `read_attachment_slice`.
 * Measures the COMPLETE accepted tool result `{ status: 'ok', result: payload }` using the
 * shared `attachmentSliceResultBytes` helper and never exceeds `args.limit_bytes` or 16 KiB.
 */
export function sliceParsedDocument(
  attachmentId: string,
  sha256: string,
  doc: ParsedDocument,
  args: ReadAttachmentSliceInput,
): AttachmentSlicePayload | { error: string; code: string } {
  if (doc.parseStatus === 'failed') {
    return { code: doc.errorCode, error: '该附件解析失败，无法读取切片。' };
  }

  const requestedLimit = Math.min(
    args.limit_bytes ?? ATTACHMENT_SLICE_MAX_BYTES,
    ATTACHMENT_SLICE_MAX_BYTES,
  );
  if (requestedLimit < ATTACHMENT_SLICE_MIN_LIMIT_BYTES) {
    return {
      code: 'SLICE_LIMIT_TOO_SMALL',
      error: `limit_bytes 不得小于 ${ATTACHMENT_SLICE_MIN_LIMIT_BYTES} 字节。`,
    };
  }

  if (doc.parseStatus === 'no_extractable_text') {
    const payload = AttachmentSlicePayloadSchema.parse({
      kind: 'attachment_slice',
      attachment_id: attachmentId,
      sha256,
      document_kind: doc.kind,
      parse_status: 'no_extractable_text',
      coverage: { unit: 'none' },
      content: '',
      content_total: 0,
      has_more: false,
      untrusted_source: 'user_attachment',
      note: NO_EXTRACTABLE_TEXT_NOTE,
    });
    if (attachmentSliceResultBytes(payload) > requestedLimit) {
      return {
        code: 'SLICE_LIMIT_TOO_SMALL',
        error: 'limit_bytes 小于最小切片信封开销。',
      };
    }
    return payload;
  }

  const fitPayload = (
    build: (
      contentBudget: number,
    ) => Omit<
      AttachmentSlicePayload,
      'kind' | 'attachment_id' | 'sha256' | 'document_kind' | 'parse_status' | 'untrusted_source'
    >,
  ): AttachmentSlicePayload | { error: string; code: string } => {
    const baseCandidate = {
      kind: 'attachment_slice' as const,
      attachment_id: attachmentId,
      sha256,
      document_kind: doc.kind,
      parse_status: 'ready' as const,
      untrusted_source: 'user_attachment' as const,
      ...build(0),
    };
    const baseBytes = attachmentSliceResultBytes(baseCandidate);
    if (baseBytes > requestedLimit) {
      return {
        code: 'SLICE_LIMIT_TOO_SMALL',
        error: 'limit_bytes 小于最小切片信封开销，无法返回有效切片。',
      };
    }

    const maxBudget = Math.max(0, requestedLimit - baseBytes);
    const fullCandidate = {
      kind: 'attachment_slice' as const,
      attachment_id: attachmentId,
      sha256,
      document_kind: doc.kind,
      parse_status: 'ready' as const,
      untrusted_source: 'user_attachment' as const,
      ...build(maxBudget),
    };
    if (attachmentSliceResultBytes(fullCandidate) <= requestedLimit) {
      return AttachmentSlicePayloadSchema.parse(fullCandidate);
    }

    // Binary-search the largest content budget that fits after JSON escaping expansion.
    let lo = 0;
    let hi = maxBudget;
    let best: typeof fullCandidate = baseCandidate;
    for (let attempt = 0; attempt < 14 && lo <= hi; attempt++) {
      const mid = Math.floor((lo + hi) / 2);
      const candidate = {
        kind: 'attachment_slice' as const,
        attachment_id: attachmentId,
        sha256,
        document_kind: doc.kind,
        parse_status: 'ready' as const,
        untrusted_source: 'user_attachment' as const,
        ...build(mid),
      };
      if (attachmentSliceResultBytes(candidate) <= requestedLimit) {
        best = candidate;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return AttachmentSlicePayloadSchema.parse(best);
  };

  if (doc.kind === 'pdf') {
    const canonical = buildCanonicalPagesText(doc.pages);
    if (args.offset !== undefined && args.page_start === undefined && args.page_end === undefined) {
      return fitPayload((budget) => {
        const chunk = sliceUtf8ByBytes(canonical.fullText, args.offset!, budget);
        return {
          coverage: {
            unit: 'utf8_bytes',
            offset: chunk.startByte,
            end: chunk.endByte,
            total_bytes: chunk.totalBytes,
          },
          content: chunk.slice,
          content_total: chunk.totalBytes,
          has_more: chunk.hasMore,
        };
      });
    }
    const totalPages = doc.pages.length;
    const startPage = Math.min(args.page_start ?? 1, Math.max(1, totalPages));
    const endPage = Math.min(args.page_end ?? totalPages, totalPages);
    return fitPayload((budget) => {
      const parts: string[] = [];
      let used = 0;
      let actualEnd = startPage;
      for (let p = startPage; p <= endPage; p++) {
        const block = `--- Page ${p} ---\n${doc.pages[p - 1] ?? ''}`;
        const prefix = parts.length ? '\n\n' : '';
        const blockBytes = Buffer.byteLength(prefix + block, 'utf8');
        if (used + blockBytes <= budget) {
          parts.push(prefix + block);
          used += blockBytes;
          actualEnd = p;
        } else if (parts.length === 0) {
          // Single page exceeds slice budget: switch cleanly to deterministic UTF-8 byte cursor.
          const startByteOffset = canonical.pageByteOffsets[p - 1] ?? 0;
          const chunk = sliceUtf8ByBytes(canonical.fullText, startByteOffset, budget);
          return {
            coverage: {
              unit: 'utf8_bytes',
              offset: chunk.startByte,
              end: chunk.endByte,
              total_bytes: chunk.totalBytes,
            },
            content: chunk.slice,
            content_total: chunk.totalBytes,
            has_more: chunk.hasMore,
            note: '单页超出本次切片上限，已切换为 UTF-8 字节游标；请传入 offset=coverage.end 续读。',
          };
        } else {
          break;
        }
      }
      return {
        coverage: {
          unit: 'pages',
          page_start: startPage,
          page_end: actualEnd,
          total_pages: totalPages,
        },
        content: parts.join(''),
        content_total: totalPages,
        has_more: actualEnd < totalPages,
      };
    });
  }

  if (doc.kind === 'xlsx') {
    const sheet = args.sheet ? doc.sheets.find((s) => s.name === args.sheet) : doc.sheets[0];
    if (!sheet) {
      return {
        code: 'SHEET_NOT_FOUND',
        error: `未找到名为 "${args.sheet}" 的工作表。可用工作表：${doc.sheets.map((s) => s.name).join(', ')}`,
      };
    }
    const canonical = buildCanonicalNumberedRowsText(sheet.rows);
    if (args.offset !== undefined && args.row_start === undefined && args.row_end === undefined) {
      return fitPayload((budget) => {
        const chunk = sliceUtf8ByBytes(canonical.fullText, args.offset!, budget);
        return {
          coverage: {
            unit: 'utf8_bytes',
            sheet: sheet.name,
            offset: chunk.startByte,
            end: chunk.endByte,
            total_bytes: chunk.totalBytes,
          },
          content: chunk.slice,
          content_total: chunk.totalBytes,
          has_more: chunk.hasMore,
        };
      });
    }
    const maxRow = sheet.maxRowNumber;
    if (sheet.rows.length === 0 || maxRow === 0) {
      return fitPayload(() => ({
        coverage: { unit: 'rows', sheet: sheet.name, row_start: 1, row_end: 0, total_rows: 0 },
        content: '',
        content_total: 0,
        has_more: false,
      }));
    }
    const startRow = args.row_start ?? 1;
    const endRow = Math.min(args.row_end ?? maxRow, maxRow);
    if (startRow > maxRow) {
      return fitPayload(() => ({
        coverage: {
          unit: 'rows',
          sheet: sheet.name,
          row_start: startRow,
          row_end: 0,
          total_rows: maxRow,
        },
        content: '',
        content_total: maxRow,
        has_more: false,
      }));
    }
    return fitPayload((budget) => {
      const lines: string[] = [];
      let used = 0;
      let actualEnd = endRow;
      for (let i = 0; i < sheet.rows.length; i++) {
        const row = sheet.rows[i]!;
        if (row.rowNumber < startRow) continue;
        if (row.rowNumber > endRow) break;
        const line = `R${row.rowNumber}: ${formatRowLine(row.cells)}`;
        const prefix = lines.length ? '\n' : '';
        const len = Buffer.byteLength(prefix + line, 'utf8');
        if (used + len <= budget) {
          lines.push(prefix + line);
          used += len;
          actualEnd = row.rowNumber;
        } else if (lines.length === 0) {
          // Single row exceeds slice budget: return resumable UTF-8 byte cursor scoped to this sheet.
          const startByteOffset = canonical.rowByteOffsets[i] ?? 0;
          const chunk = sliceUtf8ByBytes(canonical.fullText, startByteOffset, budget);
          return {
            coverage: {
              unit: 'utf8_bytes',
              sheet: sheet.name,
              offset: chunk.startByte,
              end: chunk.endByte,
              total_bytes: chunk.totalBytes,
            },
            content: chunk.slice,
            content_total: chunk.totalBytes,
            has_more: chunk.hasMore,
            note: '单行超出本次切片上限，已切换为该工作表的 UTF-8 字节游标；请使用相同 sheet 与 offset=coverage.end 续读剩余内容。',
          };
        } else {
          break;
        }
      }
      const hasMore = sheet.rows.some((r) => r.rowNumber > actualEnd);
      return {
        coverage: {
          unit: 'rows',
          sheet: sheet.name,
          row_start: startRow,
          row_end: actualEnd,
          total_rows: maxRow,
        },
        content: lines.join(''),
        content_total: maxRow,
        has_more: hasMore,
      };
    });
  }

  if (doc.kind === 'csv') {
    const canonical = buildCanonicalRowsText(doc.rows);
    if (args.offset !== undefined && args.row_start === undefined && args.row_end === undefined) {
      return fitPayload((budget) => {
        const chunk = sliceUtf8ByBytes(canonical.fullText, args.offset!, budget);
        return {
          coverage: {
            unit: 'utf8_bytes',
            offset: chunk.startByte,
            end: chunk.endByte,
            total_bytes: chunk.totalBytes,
          },
          content: chunk.slice,
          content_total: chunk.totalBytes,
          has_more: chunk.hasMore,
        };
      });
    }
    const totalRows = doc.rows.length;
    if (totalRows === 0) {
      return fitPayload(() => ({
        coverage: { unit: 'rows', row_start: 1, row_end: 0, total_rows: 0 },
        content: '',
        content_total: 0,
        has_more: false,
      }));
    }
    const startRow = Math.min(args.row_start ?? 1, totalRows);
    const endRow = Math.min(args.row_end ?? totalRows, totalRows);
    return fitPayload((budget) => {
      const lines: string[] = [];
      let used = 0;
      let actualEnd = startRow - 1;
      for (let r = startRow; r <= endRow; r++) {
        const line = `R${r}: ${formatRowLine(doc.rows[r - 1]!)}`;
        const prefix = lines.length ? '\n' : '';
        const len = Buffer.byteLength(prefix + line, 'utf8');
        if (used + len <= budget) {
          lines.push(prefix + line);
          used += len;
          actualEnd = r;
        } else if (lines.length === 0) {
          const startByteOffset = canonical.rowByteOffsets[r - 1] ?? 0;
          const chunk = sliceUtf8ByBytes(canonical.fullText, startByteOffset, budget);
          return {
            coverage: {
              unit: 'utf8_bytes',
              offset: chunk.startByte,
              end: chunk.endByte,
              total_bytes: chunk.totalBytes,
            },
            content: chunk.slice,
            content_total: chunk.totalBytes,
            has_more: chunk.hasMore,
            note: '单行超出本次切片上限，已切换为 UTF-8 字节游标；请传入 offset=coverage.end 续读剩余内容。',
          };
        } else {
          break;
        }
      }
      return {
        coverage: {
          unit: 'rows',
          row_start: startRow,
          row_end: actualEnd,
          total_rows: totalRows,
        },
        content: lines.join(''),
        content_total: totalRows,
        has_more: actualEnd < totalRows,
      };
    });
  }

  // DOCX: UTF-8 byte offset pagination.
  return fitPayload((budget) => {
    const chunk = sliceUtf8ByBytes(doc.text, args.offset ?? 0, budget);
    return {
      coverage: {
        unit: 'utf8_bytes',
        offset: chunk.startByte,
        end: chunk.endByte,
        total_bytes: chunk.totalBytes,
      },
      content: chunk.slice,
      content_total: chunk.totalBytes,
      has_more: chunk.hasMore,
    };
  });
}
