/**
 * «Ввод остатков из iiko» (owner 03.12.2026, stage 3 «Склад как в iiko»): as in iiko the opening
 * balances of a store are entered by a document. The manager exports the iiko report «Остатки на
 * складах» (.xlsx or .csv), the cabinet reads it in the browser, finds every row in the
 * nomenclature (артикул first, then the exact name) and creates draft приходные накладные
 * (store_document_save, post: false) that the manager checks and posts in the editor.
 *
 * Pure: no DOM. The .xlsx reader needs only DecompressionStream('deflate-raw') (browsers and
 * Node 18+); no dependency. Quantities are exact decimal strings (9 places, half up), money
 * whole tiyn in strings (half up), as the rest of the warehouse.
 */
import { DOCUMENT_LINES_MAX, STOCK_ITEM_TYPES } from './store-documents-model.js';

export const OPENING_COUNTERAGENT = 'Ввод остатков iiko';
export const OPENING_FILE_MAX_BYTES = 20 * 1024 * 1024;
/** Rows the server takes in one document: more go into several drafts. */
export const OPENING_LINES_MAX = DOCUMENT_LINES_MAX;

export const OPENING_ERRORS = {
  xls: 'Это файл .xls старого формата. В iiko сохраните отчёт как Excel (.xlsx) или CSV и загрузите снова.',
  zip: 'Файл .xlsx не читается: он повреждён или это не таблица Excel. Сохраните отчёт заново.',
  noSheet: 'В файле .xlsx нет листа с данными.',
  unsupported:
    'Этот браузер не умеет распаковывать .xlsx. Сохраните отчёт как CSV или откройте кабинет в свежем Chrome, Edge или Safari.',
  empty: 'Файл пустой.',
  tooLarge: 'Файл больше 20 МБ. Сформируйте отчёт по одному складу.',
  header:
    'Не нашли строку заголовка: нужны колонки «Товар» (или «Наименование») и «Количество» (или «Остаток», «Конечный остаток»).',
} as const;

// ------------------------------------------------------------------------------ numbers ----

/**
 * A number of a cell as a signed decimal string rounded half up to `places`, or null. Takes
 * «1 234,567», «1234.5», «-2», «1,5E-3» (Excel), «1.234.567,8»; spaces and NBSP are thousands.
 */
export function cellDecimal(cell: string, places: number): string | null {
  let v = cell.replace(/[\s\u00a0\u202f']/gu, '');
  if (!v) return null;
  let negative = false;
  if (/^\(.*\)$/.test(v)) {
    negative = true;
    v = v.slice(1, -1);
  }
  if (v.startsWith('-') || v.startsWith('\u2212')) {
    negative = !negative;
    v = v.slice(1);
  } else if (v.startsWith('+')) v = v.slice(1);
  let exponent = 0;
  const e = v.match(/^(.*)[eE]([+-]?\d{1,3})$/);
  if (e) {
    v = e[1]!;
    exponent = Number(e[2]);
  }
  // The last separator is the decimal one; the same separator twice means thousands.
  const dots = (v.match(/\./g) ?? []).length,
    commas = (v.match(/,/g) ?? []).length;
  let decimalSep = '';
  if (dots && commas) decimalSep = v.lastIndexOf('.') > v.lastIndexOf(',') ? '.' : ',';
  else if (dots === 1) decimalSep = '.';
  else if (commas === 1) decimalSep = ',';
  else if (dots > 1 || commas > 1) decimalSep = '';
  const thousands = decimalSep === '.' ? ',' : decimalSep === ',' ? '.' : dots ? '.' : ',';
  v = v.split(thousands).join('');
  const [whole = '', frac = ''] = decimalSep ? v.split(decimalSep) : [v, ''];
  if (!/^\d*$/.test(whole) || !/^\d*$/.test(frac) || !(whole + frac)) return null;
  // Move the point by the exponent.
  let digits = whole + frac;
  let point = whole.length + exponent;
  if (point < 0) {
    digits = '0'.repeat(-point) + digits;
    point = 0;
  }
  if (point > digits.length) digits = digits.padEnd(point, '0');
  const w = digits.slice(0, point) || '0';
  const f = digits.slice(point);
  // Half up at `places`.
  let n = BigInt(w + f.slice(0, places).padEnd(places, '0'));
  if ((f[places] ?? '0') >= '5') n += 1n;
  const scale = 10n ** BigInt(places);
  const fracText = places ? (n % scale).toString().padStart(places, '0').replace(/0+$/, '') : '';
  const text = `${n / scale}${fracText ? '.' + fracText : ''}`;
  return negative && n !== 0n ? '-' + text : text;
}
/** A quantity of the report: up to 9 places (the precision of the warehouse). */
export const cellAmount = (cell: string) => cellDecimal(cell, 9);
/** Tenge of the report as whole tiyn (half up). */
export function cellTiyn(cell: string): string | null {
  const t = cellDecimal(cell, 2);
  if (t === null) return null;
  const negative = t.startsWith('-');
  const [w, f = ''] = (negative ? t.slice(1) : t).split('.');
  const n = BigInt(w!) * 100n + BigInt(f.padEnd(2, '0'));
  return (negative && n ? '-' : '') + n.toString();
}

// ---------------------------------------------------------------------------------- csv ----

/** UTF-8 (with or without BOM) when the bytes are valid UTF-8, otherwise Windows-1251. */
export function decodeText(bytes: Uint8Array): string {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)
    return new TextDecoder('utf-8').decode(bytes.subarray(3));
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1251').decode(bytes);
  }
}
/** CSV of Excel or iiko: «;», «,» or tab (the most frequent one), quotes doubled inside. */
export function parseCsv(text: string): string[][] {
  const sample = text.split(/\r?\n/).slice(0, 30);
  const count = (sep: string) =>
    sample.reduce((n, line) => n + line.replace(/"[^"]*"/g, '').split(sep).length - 1, 0);
  const delimiter = [';', '\t', ','].reduce((best, sep) => (count(sep) > count(best) ? sep : best));
  const rows: string[][] = [];
  let row: string[] = [],
    cell = '',
    quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += ch;
    } else if (ch === '"' && cell === '') quoted = true;
    else if (ch === delimiter) {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += ch;
  }
  if (cell !== '' || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

// --------------------------------------------------------------------------------- xlsx ----

const u16 = (b: Uint8Array, o: number) => b[o]! | (b[o + 1]! << 8);
const u32 = (b: Uint8Array, o: number) => (u16(b, o) | (u16(b, o + 2) << 16)) >>> 0;

async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') throw new Error(OPENING_ERRORS.unsupported);
  const stream = new Blob([data as Uint8Array<ArrayBuffer>])
    .stream()
    .pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** The files of a ZIP (stored or deflated) whose names pass `wanted`, by name. */
export async function unzip(
  bytes: Uint8Array,
  wanted: (name: string) => boolean,
): Promise<Map<string, Uint8Array>> {
  let end = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65_557); i--)
    if (u32(bytes, i) === 0x06054b50) {
      end = i;
      break;
    }
  if (end < 0) throw new Error(OPENING_ERRORS.zip);
  const total = u16(bytes, end + 10);
  let at = u32(bytes, end + 16);
  const out = new Map<string, Uint8Array>();
  const names = new TextDecoder('utf-8');
  for (let n = 0; n < total; n++) {
    if (at + 46 > bytes.length || u32(bytes, at) !== 0x02014b50)
      throw new Error(OPENING_ERRORS.zip);
    const method = u16(bytes, at + 10),
      size = u32(bytes, at + 20),
      nameLength = u16(bytes, at + 28),
      extra = u16(bytes, at + 30),
      comment = u16(bytes, at + 32),
      local = u32(bytes, at + 42);
    const name = names.decode(bytes.subarray(at + 46, at + 46 + nameLength));
    at += 46 + nameLength + extra + comment;
    if (!wanted(name)) continue;
    if (local + 30 > bytes.length || u32(bytes, local) !== 0x04034b50)
      throw new Error(OPENING_ERRORS.zip);
    const start = local + 30 + u16(bytes, local + 26) + u16(bytes, local + 28);
    const data = bytes.subarray(start, start + size);
    if (data.length !== size) throw new Error(OPENING_ERRORS.zip);
    if (method === 0) out.set(name, data);
    else if (method === 8) {
      try {
        out.set(name, await inflateRaw(data));
      } catch (e) {
        if (e instanceof Error && e.message === OPENING_ERRORS.unsupported) throw e;
        throw new Error(OPENING_ERRORS.zip, { cause: e });
      }
    } else throw new Error(OPENING_ERRORS.zip);
  }
  return out;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
export const xmlText = (v: string) =>
  v.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e: string) =>
    e[0] === '#'
      ? String.fromCodePoint(
          e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1)),
        )
      : (ENTITIES[e.toLowerCase()] ?? ''),
  );
/** The text of <si> or <is>: every <t> run, without the phonetic <rPh> hints. */
const runs = (xml: string) =>
  xmlText(
    [...xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '').matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)]
      .map((m) => m[1])
      .join(''),
  );
const attr = (attrs: string, name: string) =>
  attrs.match(new RegExp(`\\b${name}="([^"]*)"`))?.[1] ?? null;
const column = (ref: string) => {
  let n = 0;
  for (const ch of ref.replace(/\d+$/, '').toUpperCase()) n = n * 26 + ch.charCodeAt(0) - 64;
  return n - 1;
};

/** The cells of a worksheet XML as rows of text (row index = Excel row - 1). */
export function sheetRows(xml: string, shared: readonly string[]): string[][] {
  const rows: string[][] = [];
  let rowNo = 0;
  for (const r of xml.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const at = Number(attr(r[1]!, 'r'));
    rowNo = Number.isSafeInteger(at) && at > 0 ? at - 1 : rowNo;
    const row: string[] = [];
    let col = 0;
    for (const c of (r[2] ?? '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const ref = attr(c[1]!, 'r');
      col = ref ? column(ref) : col;
      const type = attr(c[1]!, 't');
      const body = c[2] ?? '';
      const v = body.match(/<v>([\s\S]*?)<\/v>/)?.[1];
      let value = '';
      if (type === 's') value = shared[Number(v)] ?? '';
      else if (type === 'inlineStr') value = runs(body);
      else if (v !== undefined) value = xmlText(v);
      while (row.length < col) row.push('');
      row[col] = value;
      col++;
    }
    while (rows.length < rowNo) rows.push([]);
    rows[rowNo] = row;
    rowNo++;
  }
  return rows;
}

/** The first sheet of an .xlsx as rows of text. */
export async function readXlsx(bytes: Uint8Array): Promise<string[][]> {
  const files = await unzip(
    bytes,
    (n) =>
      n === 'xl/sharedStrings.xml' ||
      n === 'xl/workbook.xml' ||
      n === 'xl/_rels/workbook.xml.rels' ||
      /^xl\/worksheets\/[^/]+\.xml$/.test(n),
  );
  const text = (name: string) => {
    const f = files.get(name);
    return f ? new TextDecoder('utf-8').decode(f) : null;
  };
  const shared = [
    ...(text('xl/sharedStrings.xml') ?? '').matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g),
  ].map((m) => runs(m[1]!));
  // The first sheet of the workbook by its relation, else sheet1, else any.
  let sheet: string | null = null;
  const first = text('xl/workbook.xml')?.match(/<sheet\b([^>]*?)\/?>/)?.[1];
  const rid = first ? attr(first, 'r:id') : null;
  if (rid) {
    for (const rel of (text('xl/_rels/workbook.xml.rels') ?? '').matchAll(
      /<Relationship\b([^>]*?)\/?>/g,
    ))
      if (attr(rel[1]!, 'Id') === rid) {
        const target = attr(rel[1]!, 'Target') ?? '';
        sheet = target.startsWith('/') ? target.slice(1) : 'xl/' + target.replace(/^\.\//, '');
      }
  }
  const name =
    (sheet && files.has(sheet) && sheet) ||
    (files.has('xl/worksheets/sheet1.xml') && 'xl/worksheets/sheet1.xml') ||
    [...files.keys()].filter((n) => n.startsWith('xl/worksheets/')).sort()[0];
  if (!name) throw new Error(OPENING_ERRORS.noSheet);
  return sheetRows(text(name)!, shared);
}

/** The rows of a report file: .xlsx by its ZIP signature, otherwise CSV text. */
export async function readTable(bytes: Uint8Array): Promise<string[][]> {
  if (!bytes.length) throw new Error(OPENING_ERRORS.empty);
  if (bytes.length > OPENING_FILE_MAX_BYTES) throw new Error(OPENING_ERRORS.tooLarge);
  if (bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04)
    return readXlsx(bytes);
  if (bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0)
    throw new Error(OPENING_ERRORS.xls);
  return parseCsv(decodeText(bytes));
}

// ------------------------------------------------------------------------------ columns ----

/** «Ед. изм.» -> «ед изм»: lower case, ё as е, punctuation as one space. */
export const normalized = (v: string) =>
  v
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

export type OpeningColumns = {
  article: number | null;
  code: number | null;
  name: number;
  unit: number | null;
  amount: number;
  sum: number | null;
  store: number | null;
};
const ANY = (h: string, words: string[]) => words.some((w) => h === w || h.startsWith(w + ' '));
/** Each column by its Russian header; the amount and the sum by priority (the end balance first). */
export function headerColumns(row: readonly string[]): OpeningColumns | null {
  const h = row.map((c) => normalized(c ?? ''));
  const find = (test: (x: string) => boolean) => {
    const i = h.findIndex((x) => x !== '' && test(x));
    return i < 0 ? null : i;
  };
  const byPriority = (lists: string[][], skip: (x: string) => boolean = () => false) => {
    for (const words of lists) {
      const i = find((x) => !skip(x) && ANY(x, words));
      if (i !== null) return i;
    }
    return null;
  };
  const money = (x: string) => /сумм|себестоим|стоимост|цена/.test(x);
  const name = byPriority([['товар', 'наименование', 'название', 'номенклатура']], (x) =>
    /артикул|код|групп/.test(x),
  );
  const amount = byPriority(
    [
      ['конечный остаток', 'остаток на конец', 'остаток на конец периода'],
      ['остаток', 'остатки'],
      ['количество', 'кол во', 'кол'],
    ],
    money,
  );
  if (name === null || amount === null) return null;
  return {
    name,
    amount,
    article: byPriority([['артикул']]),
    code: byPriority([['код', 'код товара']], (x) => /склад/.test(x)),
    unit: byPriority([['ед изм', 'единица измерения', 'единица', 'ед']]),
    sum: byPriority(
      [
        ['конечная сумма', 'сумма на конец'],
        ['сумма', 'себестоимость', 'стоимость'],
      ],
      (x) => /(^| )ед( |$)|средн|цена|за единицу/.test(x),
    ),
    store: byPriority([['склад']]),
  };
}

export type OpeningRow = {
  /** The row of the file as the user sees it in Excel (1-based). */
  line: number;
  article: string;
  code: string;
  name: string;
  unit: string;
  store: string;
  /** The cell as written and the parsed value (null: not a number). */
  amount_text: string;
  amount: string | null;
  sum_text: string;
  sum_minor: string | null;
};
export type OpeningTable = {
  columns: OpeningColumns;
  rows: OpeningRow[];
  /** Rows of another store (the «Склад» column), not taken. */
  other_store: number;
  other_store_names: string[];
};

/**
 * The rows of the report under its header: blank rows, group headings without any number and
 * the totals («Итого», «Всего») are left out; rows of another store too, when the file has a
 * «Склад» column and `store` is given.
 */
export function openingTable(table: readonly string[][], store = ''): OpeningTable {
  let headerAt = -1;
  let columns: OpeningColumns | null = null;
  for (let i = 0; i < Math.min(table.length, 60); i++) {
    columns = headerColumns(table[i] ?? []);
    if (columns) {
      headerAt = i;
      break;
    }
  }
  if (!columns) throw new Error(OPENING_ERRORS.header);
  const cell = (row: readonly string[], i: number | null) =>
    i === null ? '' : String(row[i] ?? '').trim();
  const want = normalized(store);
  const rows: OpeningRow[] = [];
  const others = new Set<string>();
  let other = 0;
  for (let i = headerAt + 1; i < table.length; i++) {
    const row = table[i] ?? [];
    const name = cell(row, columns.name),
      article = cell(row, columns.article),
      code = cell(row, columns.code);
    const amountText = cell(row, columns.amount),
      sumText = cell(row, columns.sum);
    if (!name && !article && !code) continue;
    if (/^(итого|всего)( |$)/.test(normalized(name || article || code))) continue;
    if (!amountText && !sumText) continue;
    const storeName = cell(row, columns.store);
    if (want && storeName && normalized(storeName) !== want) {
      other++;
      others.add(storeName);
      continue;
    }
    rows.push({
      line: i + 1,
      article,
      code,
      name,
      unit: cell(row, columns.unit),
      store: storeName,
      amount_text: amountText,
      amount: amountText ? cellAmount(amountText) : '0',
      sum_text: sumText,
      sum_minor: sumText ? cellTiyn(sumText) : columns.sum === null ? null : '0',
    });
  }
  return { columns, rows, other_store: other, other_store_names: [...others].sort() };
}

// ----------------------------------------------------------------------------- matching ----

export type OpeningItem = {
  id: string;
  type: string;
  name: string;
  num: string;
  code: string;
  unit: string | null;
  deleted: boolean;
};
export type OpeningStatus = 'matched' | 'zero' | 'negative' | 'unmatched' | 'invalid';
export const OPENING_STATUS_LABELS: Record<OpeningStatus, string> = {
  matched: 'Найдена',
  zero: 'Нулевой остаток',
  negative: 'В минусе',
  unmatched: 'Не найдена',
  invalid: 'Ошибка в строке',
};
export type OpeningPreviewRow = OpeningRow & {
  status: OpeningStatus;
  item: { id: string; name: string; num: string; unit: string } | null;
  by: 'article' | 'code' | 'name' | null;
  /** Why the row does not go into the document, or a warning on a matched one. */
  note: string;
};
export type OpeningPreview = {
  rows: OpeningPreviewRow[];
  counts: Record<OpeningStatus, number>;
  /** Sum of the matched rows, tiyn. */
  sum_minor: string;
  /** The file has no sum column: the cost comes in as zero. */
  no_sum: boolean;
  other_store: number;
  other_store_names: string[];
  /** Drafts the matched rows need (500 lines each). */
  parts: number;
};

const AMOUNT_MAX = /^\d{1,11}(\.\d{1,9})?$/;
const SUM_MAX = 99_999_999_999_999n;
const key = (v: string) => v.trim().toLowerCase();
const noZeros = (v: string) => key(v).replace(/^0+(?=.)/, '');

/** Index of the stock items: by артикул, by code and by name (several items may share one). */
function index(items: readonly OpeningItem[]) {
  const add = (m: Map<string, OpeningItem[]>, k: string, i: OpeningItem) => {
    if (!k) return;
    const list = m.get(k);
    if (list) list.push(i);
    else m.set(k, [i]);
  };
  const num = new Map<string, OpeningItem[]>(),
    numLoose = new Map<string, OpeningItem[]>(),
    code = new Map<string, OpeningItem[]>(),
    name = new Map<string, OpeningItem[]>();
  for (const i of items) {
    add(num, key(i.num), i);
    add(numLoose, noZeros(i.num), i);
    add(code, key(i.code), i);
    add(name, normalized(i.name), i);
  }
  return { num, numLoose, code, name };
}
const stock = (i: OpeningItem) => !i.deleted && STOCK_ITEM_TYPES.includes(i.type);

/** Every row of the report against the nomenclature: артикул first, then the exact name. */
export function openingPreview(t: OpeningTable, items: readonly OpeningItem[]): OpeningPreview {
  const ix = index(items);
  const rows = t.rows.map((r): OpeningPreviewRow => {
    const out = (
      status: OpeningStatus,
      note = '',
      item: OpeningItem | null = null,
      by: OpeningPreviewRow['by'] = null,
    ): OpeningPreviewRow => ({
      ...r,
      status,
      note,
      by,
      item: item ? { id: item.id, name: item.name, num: item.num, unit: item.unit ?? '' } : null,
    });
    // Find the item.
    const hit: { item: OpeningItem | null; by: OpeningPreviewRow['by']; reason: string } = {
      item: null,
      by: null,
      reason: 'нет в номенклатуре',
    };
    const pick = (list: OpeningItem[] | undefined, how: NonNullable<OpeningPreviewRow['by']>) => {
      if (hit.item || !list?.length) return;
      const live = list.filter(stock);
      if (live.length === 1) {
        hit.item = live[0]!;
        hit.by = how;
      } else if (live.length > 1) hit.reason = 'несколько позиций с таким названием';
      else hit.reason = 'позиция удалена или это услуга';
    };
    if (r.article) {
      pick(ix.num.get(key(r.article)), 'article');
      pick(ix.numLoose.get(noZeros(r.article)), 'article');
    }
    if (r.code) {
      pick(ix.code.get(key(r.code)), 'code');
      pick(ix.num.get(key(r.code)), 'code');
    }
    if (r.name) pick(ix.name.get(normalized(r.name)), 'name');
    const { item, by } = hit;
    if (r.amount === null)
      return out('invalid', `количество «${r.amount_text}» не число`, item, by);
    if (r.sum_text && r.sum_minor === null)
      return out('invalid', `сумма «${r.sum_text}» не число`, item, by);
    if (r.amount.startsWith('-'))
      return out('negative', 'остаток в минусе: приходом не вводится, проверьте в iiko', item, by);
    if (/^0(\.0+)?$/.test(r.amount)) return out('zero', 'нулевой остаток не вводится', item, by);
    if (!item) return out('unmatched', hit.reason);
    if (!AMOUNT_MAX.test(r.amount)) return out('invalid', 'слишком большое количество', item, by);
    if (r.sum_minor !== null && (r.sum_minor.startsWith('-') || BigInt(r.sum_minor) > SUM_MAX))
      return out('invalid', 'сумма меньше нуля или слишком большая', item, by);
    const unitNote =
      r.unit && item.unit && normalized(r.unit) !== normalized(item.unit)
        ? `единица в файле «${r.unit}», в номенклатуре «${item.unit}»: проверьте количество`
        : '';
    return out('matched', unitNote, item, by);
  });
  const counts: Record<OpeningStatus, number> = {
    matched: 0,
    zero: 0,
    negative: 0,
    unmatched: 0,
    invalid: 0,
  };
  let sum = 0n;
  for (const r of rows) {
    counts[r.status]++;
    if (r.status === 'matched') sum += BigInt(r.sum_minor ?? '0');
  }
  return {
    rows,
    counts,
    sum_minor: sum.toString(),
    no_sum: t.columns.sum === null,
    other_store: t.other_store,
    other_store_names: t.other_store_names,
    parts: Math.ceil(counts.matched / OPENING_LINES_MAX),
  };
}

const shortFile = (file: string) => (file.length > 200 ? file.slice(0, 199) + '…' : file);
/** The journal reason (bo_audit) of one draft. */
export const openingReason = (file: string, n: number, parts: number) =>
  `Склад: ввод остатков из iiko, ${shortFile(file)}${parts > 1 ? `, часть ${n + 1} из ${parts}` : ''}`;
/** The number of a saved document from the command answer ({result:{number}} or {number}). */
export function savedNumber(answer: unknown): string {
  const o = (v: unknown): v is Record<string, unknown> =>
    Boolean(v) && typeof v === 'object' && !Array.isArray(v);
  const v = o(answer) && o(answer.result) ? answer.result : answer;
  return o(v) && (typeof v.number === 'string' || typeof v.number === 'number')
    ? String(v.number)
    : '';
}

/** The draft приходные накладные of the matched rows: 500 lines each, not posted. */
export function openingCommands(
  p: OpeningPreview,
  o: { store_id: string; date_at: string; file: string; ids: readonly string[] },
) {
  const matched = p.rows.filter((r) => r.status === 'matched' && r.item);
  const parts = Math.ceil(matched.length / OPENING_LINES_MAX);
  const file = shortFile(o.file);
  return Array.from({ length: parts }, (_, n) => ({
    type: 'store_document_save',
    id: o.ids[n]!,
    expected_revision: 0,
    document_type: 'incoming_invoice',
    date_at: o.date_at,
    store_id: o.store_id,
    store_to_id: null,
    counteragent: OPENING_COUNTERAGENT,
    account: '',
    comment: `Ввод остатков из iiko: ${file}${parts > 1 ? ` (часть ${n + 1} из ${parts})` : ''}`,
    lines: matched.slice(n * OPENING_LINES_MAX, (n + 1) * OPENING_LINES_MAX).map((r) => ({
      item_id: r.item!.id,
      amount: r.amount!,
      sum_minor: Number(r.sum_minor ?? '0'),
      actual_amount: null,
      direction: null,
    })),
    post: false,
  }));
}
