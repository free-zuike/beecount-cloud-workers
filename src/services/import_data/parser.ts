/**
 * 主解析器 — 对齐原版 Python services/import_data/parser.py
 * CSV/TSV 文本 → ImportData（headers + rows + suggested mapping）
 */

import type { SourceFormat, ImportData, ParsedRow, ImportFieldMapping } from './schema';
import { makeDefaultMapping } from './schema';
import { BeeCountParser } from './parsers/beecount';
import { GenericParser } from './parsers/generic';

const PARSERS: Record<string, BeeCountParser | GenericParser> = {
  beecount: new BeeCountParser(),
  generic: new GenericParser(),
};

export function detectSourceFormat(rawText: string): SourceFormat {
  const sample = rawText.slice(0, 5000).toLowerCase();
  if (new BeeCountParser().sniff(sample)) return 'beecount';
  return 'generic';
}

export function parseCsvText(rawText: string, forcedSource?: SourceFormat): ImportData {
  const cleaned = stripBomAndNormalize(rawText);
  const dialect = sniffCsvDialect(cleaned.slice(0, 4096));
  const rows2d = parseCsvRows(cleaned, dialect);
  return buildImportData(rows2d, forcedSource);
}

/** 直接由二维单元格构建 ImportData（xlsx 解析路径，对齐上游 parse_excel_bytes → _build_import_data）。 */
export function buildImportDataFromRows(rows2d: string[][], forcedSource?: SourceFormat): ImportData {
  return buildImportData(rows2d, forcedSource);
}

interface CsvDialect {
  delimiter: string;
  quoteChar: string;
  doubleQuote: boolean;
  skipInitialSpace: boolean;
}

// 默认 csv.excel dialect（Sniffer 失败时上游退回它）
const EXCEL_DIALECT: CsvDialect = {
  delimiter: ',',
  quoteChar: '"',
  doubleQuote: true,
  skipInitialSpace: false,
};

const SNIFF_DELIMITERS = ',;\t|';

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 对齐 Python str.count：非重叠子串计数（单字符/多字符都适用）。 */
function countChar(s: string, sub: string): number {
  if (!sub) return s.length + 1;
  let count = 0;
  let idx = 0;
  while ((idx = s.indexOf(sub, idx)) !== -1) {
    count++;
    idx += sub.length;
  }
  return count;
}

function maxKeyByCount(map: Map<string, number>): string {
  let best = '';
  let bestCount = -1;
  for (const [key, count] of map) {
    if (count > bestCount) {
      best = key;
      bestCount = count;
    }
  }
  return best;
}

/** 逐行移植 CPython 3.12 csv.Sniffer，对齐上游 csv.Sniffer().sniff(sample, delimiters=",;\t|")。 */
function sniffCsvDialect(sample: string): CsvDialect {
  const guessed = guessQuoteAndDelimiter(sample);
  let delimiter: string | null = guessed.delimiter;
  let skipInitialSpace: boolean = guessed.skipInitialSpace;
  let quoteChar = guessed.quoteChar;
  let doubleQuote = guessed.doubleQuote;

  if (!delimiter) {
    const delimGuess = guessDelimiter(sample);
    delimiter = delimGuess.delimiter;
    skipInitialSpace = delimGuess.skipInitialSpace;
  }
  if (!delimiter) return EXCEL_DIALECT;
  return {
    delimiter,
    quoteChar: quoteChar || '"',
    doubleQuote,
    skipInitialSpace,
  };
}

function guessQuoteAndDelimiter(sample: string): {
  quoteChar: string;
  doubleQuote: boolean;
  delimiter: string | null;
  skipInitialSpace: boolean;
} {
  // Python str 正则的 \w 是 Unicode 语义；JS 默认 \w 仅 ASCII，需显式写 Unicode 属性。
  const patterns = [
    `(?<delim>[^\\p{L}\\p{N}_\\n"'])(?<space> ?)(?<quote>["'])[\\s\\S]*?\\k<quote>\\k<delim>`,
    `(?:^|\\n)(?<quote>["'])[\\s\\S]*?\\k<quote>(?<delim>[^\\p{L}\\p{N}_\\n"'])(?<space> ?)`,
    `(?<delim>[^\\p{L}\\p{N}_\\n"'])(?<space> ?)(?<quote>["'])[\\s\\S]*?\\k<quote>(?:$|\\n)`,
    `(?:^|\\n)(?<quote>["'])[\\s\\S]*?\\k<quote>(?:$|\\n)`,
  ];
  let matches: RegExpMatchArray[] = [];
  for (const source of patterns) {
    matches = [...sample.matchAll(new RegExp(source, 'gmu'))];
    if (matches.length) break;
  }
  if (!matches.length) {
    return { quoteChar: '', doubleQuote: false, delimiter: null, skipInitialSpace: false };
  }

  const quotes = new Map<string, number>();
  const delims = new Map<string, number>();
  let spaces = 0;
  for (const m of matches) {
    const groups = m.groups ?? {};
    const quote = groups.quote;
    if (quote) quotes.set(quote, (quotes.get(quote) ?? 0) + 1);
    const delim = groups.delim;
    if (delim && SNIFF_DELIMITERS.includes(delim)) {
      delims.set(delim, (delims.get(delim) ?? 0) + 1);
    }
    if (groups.space) spaces++;
  }
  const quoteChar = maxKeyByCount(quotes);
  let delimiter = '';
  let skipInitialSpace = false;
  if (delims.size) {
    delimiter = maxKeyByCount(delims);
    skipInitialSpace = delims.get(delimiter) === spaces;
  }

  const escapedDelim = escapeRegex(delimiter);
  const dqPattern =
    `((${escapedDelim})|^)[^\\p{L}\\p{N}_]*${quoteChar}` +
    `[^${escapedDelim}\\n]*${quoteChar}` +
    `[^${escapedDelim}\\n]*${quoteChar}[^\\p{L}\\p{N}_]*` +
    `((${escapedDelim})|$)`;
  const doubleQuote = new RegExp(dqPattern, 'mu').test(sample);
  return { quoteChar, doubleQuote, delimiter: delimiter || null, skipInitialSpace };
}

function guessDelimiter(sample: string): { delimiter: string; skipInitialSpace: boolean } {
  const data = sample.split('\n').filter(line => line.length > 0);
  if (!data.length) return { delimiter: '', skipInitialSpace: false };
  const candidateChars = [',', ';', '\t', '|'].sort((a, b) => a.charCodeAt(0) - b.charCodeAt(0));
  const chunkLength = Math.min(10, data.length);
  let iteration = 0;
  const charFrequency = new Map<string, Map<number, number>>();
  const modes = new Map<string, [number, number]>();
  const delims = new Map<string, [number, number]>();
  let start = 0;
  let end = chunkLength;

  while (start < data.length) {
    iteration++;
    for (const line of data.slice(start, end)) {
      for (const ch of candidateChars) {
        let meta = charFrequency.get(ch);
        if (!meta) {
          meta = new Map();
          charFrequency.set(ch, meta);
        }
        const freq = countChar(line, ch);
        meta.set(freq, (meta.get(freq) ?? 0) + 1);
      }
    }

    for (const ch of charFrequency.keys()) {
      const items = [...charFrequency.get(ch)!.entries()];
      if (items.length === 1 && items[0][0] === 0) continue;
      if (items.length > 1) {
        let mode = items[0];
        for (const item of items) {
          if (item[1] > mode[1]) mode = item;
        }
        let others = 0;
        let removed = false;
        for (const item of items) {
          if (!removed && item[0] === mode[0] && item[1] === mode[1]) {
            removed = true;
            continue;
          }
          others += item[1];
        }
        modes.set(ch, [mode[0], mode[1] - others]);
      } else {
        modes.set(ch, items[0]);
      }
    }

    const modeList = [...modes.entries()];
    const total = Math.min(chunkLength * iteration, data.length);
    let consistency = 1.0;
    while (delims.size === 0 && consistency >= 0.9) {
      for (const [k, v] of modeList) {
        if (v[0] > 0 && v[1] > 0) {
          if (v[1] / total >= consistency && SNIFF_DELIMITERS.includes(k)) {
            delims.set(k, v);
          }
        }
      }
      consistency -= 0.01;
    }

    if (delims.size === 1) {
      const delim = [...delims.keys()][0];
      const firstLine = data[0];
      return {
        delimiter: delim,
        skipInitialSpace: countChar(firstLine, delim) === countChar(firstLine, `${delim} `),
      };
    }
    start = end;
    end += chunkLength;
  }

  if (delims.size === 0) return { delimiter: '', skipInitialSpace: false };
  if (delims.size > 1) {
    for (const d of [',', '\t', ';', ' ', ':']) {
      if (delims.has(d)) {
        const firstLine = data[0];
        return {
          delimiter: d,
          skipInitialSpace: countChar(firstLine, d) === countChar(firstLine, `${d} `),
        };
      }
    }
  }
  const items = [...delims.entries()].map(([k, v]) => ({ v, k }));
  items.sort((a, b) => a.v[0] - b.v[0] || a.v[1] - b.v[1] || a.k.charCodeAt(0) - b.k.charCodeAt(0));
  const delim = items[items.length - 1].k;
  const firstLine = data[0];
  return {
    delimiter: delim,
    skipInitialSpace: countChar(firstLine, delim) === countChar(firstLine, `${delim} `),
  };
}

export function suggestMapping(headers: string[], source: SourceFormat): ImportFieldMapping {
  const parser = PARSERS[source] || PARSERS.generic;
  return parser.suggestMapping(headers);
}

// ==================== Internal Helpers ====================

function stripBomAndNormalize(text: string): string {
  if (text.startsWith('\uFEFF')) text = text.slice(1);
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/** 对齐 Python csv.reader（QUOTE_MINIMAL / strict=False）：支持引号内换行、
 *  双引号转义、skipinitialspace、保留原始空白、空行返回 []（由 buildImportData
 *  跳过但保留行号）。状态机与 CPython _csv.c 保持一致。 */
function parseCsvRows(text: string, dialect: CsvDialect = EXCEL_DIALECT): string[][] {
  if (!text.trim()) return [];
  const { delimiter, quoteChar, doubleQuote, skipInitialSpace } = dialect;
  type State = 'START_RECORD' | 'START_FIELD' | 'IN_FIELD' | 'IN_QUOTED_FIELD' | 'QUOTE_IN_QUOTED_FIELD';
  let state: State = 'START_RECORD';
  const rows: string[][] = [];
  let fields: string[] = [];
  let field = '';

  const endField = () => {
    fields.push(field);
    field = '';
  };
  const endRecord = () => {
    endField();
    rows.push(fields);
    fields = [];
    state = 'START_RECORD';
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    while (true) {
      if (state === 'START_RECORD') {
        if (ch === '\n') {
          rows.push([]);
          break;
        }
        state = 'START_FIELD';
        continue; // 同一个字符按 START_FIELD 处理
      }
      if (state === 'START_FIELD') {
        if (ch === '\n') {
          endRecord();
          break;
        }
        if (ch === ' ' && skipInitialSpace) {
          break;
        }
        if (ch === quoteChar) {
          state = 'IN_QUOTED_FIELD';
          break;
        }
        if (ch === delimiter) {
          endField();
          break;
        }
        field += ch;
        state = 'IN_FIELD';
        break;
      }
      if (state === 'IN_FIELD') {
        if (ch === '\n') {
          endRecord();
          break;
        }
        if (ch === delimiter) {
          endField();
          state = 'START_FIELD';
          break;
        }
        field += ch;
        break;
      }
      if (state === 'IN_QUOTED_FIELD') {
        if (ch === quoteChar) {
          state = 'QUOTE_IN_QUOTED_FIELD';
          break;
        }
        // 引号内换行/分隔符均保留为字段内容
        field += ch;
        break;
      }
      // QUOTE_IN_QUOTED_FIELD
      if (doubleQuote && ch === quoteChar) {
        field += quoteChar;
        state = 'IN_QUOTED_FIELD';
        break;
      }
      if (ch === delimiter) {
        endField();
        state = 'START_FIELD';
        break;
      }
      if (ch === '\n') {
        endRecord();
        break;
      }
      // strict=False：闭合引号后多余字符直接并入字段
      field += ch;
      state = 'IN_FIELD';
      break;
    }
  }

  if (state !== 'START_RECORD') {
    endRecord();
  }
  return rows;
}

function buildImportData(rows2d: string[][], forcedSource?: SourceFormat): ImportData {
  if (!rows2d.length) {
    return {
      sourceFormat: 'generic',
      headers: [],
      rows: [],
      suggestedMapping: makeDefaultMapping(),
      parseWarnings: [],
    };
  }

  let source: SourceFormat;
  if (forcedSource) {
    source = forcedSource;
  } else {
    const sampleLower = rows2d.slice(0, 30).map(r => r.join(',')).join('\n').toLowerCase();
    source = new BeeCountParser().sniff(sampleLower) ? 'beecount' : 'generic';
  }

  const parser = PARSERS[source] || PARSERS.generic;
  const headerIndex = parser.findHeaderRow(rows2d);
  const actualHeaderIndex = headerIndex < 0 || headerIndex >= rows2d.length ? 0 : headerIndex;

  const headersRaw = rows2d[actualHeaderIndex];
  const headers = headersRaw.map(h => String(h).trim());
  const dataRows2d = rows2d.slice(actualHeaderIndex + 1);

  const parsedRows: ParsedRow[] = [];
  const warnings: { code: string; rowNumber: number; message: string; rawLine?: string }[] = [];
  const expectedCols = headers.length;

  for (let offset = 0; offset < dataRows2d.length; offset++) {
    const rawCells = dataRows2d[offset];
    const rowNumber = actualHeaderIndex + 2 + offset;

    if (!rawCells.length || rawCells.every(c => (c || '').trim() === '')) continue;

    let cells: string[];
    if (rawCells.length !== expectedCols) {
      warnings.push({
        code: 'COLUMN_COUNT_MISMATCH',
        rowNumber,
        message: `got ${rawCells.length} columns, header has ${expectedCols}`,
        rawLine: rawCells.join(','),
      });
      cells = [...rawCells];
      if (cells.length < expectedCols) {
        while (cells.length < expectedCols) cells.push('');
      } else {
        cells = cells.slice(0, expectedCols);
      }
    } else {
      cells = [...rawCells];
    }

    const cellDict: Record<string, string> = {};
    for (let i = 0; i < headers.length; i++) {
      cellDict[headers[i]] = cells[i] ?? '';
    }

    parsedRows.push({
      rowNumber,
      cells: cellDict,
      rawLine: rawCells.join(','),
    });
  }

  const suggested = suggestMapping(headers, source);

  return {
    sourceFormat: source,
    headers,
    rows: parsedRows,
    suggestedMapping: suggested,
    parseWarnings: warnings,
  };
}