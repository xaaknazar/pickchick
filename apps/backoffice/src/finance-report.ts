import { money, type FinanceSnapshot } from './finance-model.js';

export type Basis = 'cash' | 'pnl';
export function reportData(d: FinanceSnapshot, basis: Basis) {
  const lines = d.categories
    .map((category) => {
      const matches = d.summaries.filter((s) => s.category_id === category.id);
      const value = matches.reduce(
        (n, s) => n + BigInt(basis === 'pnl' ? s.pnl_minor : s.cash_minor),
        0n,
      );
      return { ...category, value, signed: category.direction === 'in' ? value : -value, matches };
    })
    .filter((c) => basis !== 'pnl' || c.group !== 'none');
  const incoming = lines.filter((c) => c.direction === 'in').reduce((n, c) => n + c.value, 0n);
  const outgoing = lines.filter((c) => c.direction === 'out').reduce((n, c) => n + c.value, 0n);
  const groups: Record<string, bigint> = {};
  for (const c of lines) {
    const key = basis === 'pnl' ? c.group : c.cashflow;
    groups[key] = (groups[key] ?? 0n) + c.signed;
  }
  return { lines, groups, incoming, outgoing, net: incoming - outgoing };
}

// Integer rounding keeps percentages exact even when period totals exceed Number.MAX_SAFE_INTEGER.
export function percent(value: bigint, base: bigint) {
  if (base <= 0n) return '-';
  const absolute = value < 0n ? -value : value;
  const tenths = (absolute * 1000n + base / 2n) / base;
  return `${value < 0n ? '-' : ''}${tenths / 10n},${tenths % 10n}%`;
}
export function chartWidth(value: bigint, maximum: bigint) {
  if (maximum <= 0n || value <= 0n) return 0;
  return Number((value * 10000n) / maximum) / 100;
}

export function timeSeries(d: FinanceSnapshot, basis: Basis, start: string, end: string) {
  if (!d.timeline) return null; // Old API must never masquerade as a zero-data chart.
  const monthly = Date.parse(end) - Date.parse(start) > 45 * 86400000;
  const buckets = new Map<string, { date: string; incoming: bigint; outgoing: bigint }>();
  const cursor = new Date(start + 'T00:00:00Z');
  if (monthly) cursor.setUTCDate(1);
  while (cursor.toISOString().slice(0, 10) <= end) {
    const key = cursor.toISOString().slice(0, monthly ? 7 : 10);
    buckets.set(key, { date: key, incoming: 0n, outgoing: 0n });
    if (monthly) cursor.setUTCMonth(cursor.getUTCMonth() + 1);
    else cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  for (const point of d.timeline) {
    if (point.basis !== basis || point.date < start || point.date > end) continue;
    const bucket = buckets.get(point.date.slice(0, monthly ? 7 : 10));
    if (bucket) {
      bucket.incoming += BigInt(point.in_minor);
      bucket.outgoing += BigInt(point.out_minor);
    }
  }
  return { monthly, points: [...buckets.values()] };
}

export type FinancePrintRow = {
  cells: string[];
  emphasis: 'group' | 'item' | 'total';
};
export type FinancePrintSheet = {
  title: string;
  meta: string[];
  totals: [string, string][];
  headers: string[];
  rows: FinancePrintRow[];
  notes: string[];
  signatures: string[];
};
const dmy = (day: string) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  return m ? `${m[3]}.${m[2]}.${m[1]}` : day;
};
const CASHFLOW_GROUPS: Readonly<Record<string, string>> = Object.freeze({
  operating: 'Операционная деятельность',
  investing: 'Инвестиционная деятельность',
  financing: 'Финансовая деятельность',
});
/** A4 print sheet for «ОПиУ» or «ДДС» (workforce.css @media print, .sp-print-root). */
export function financeReportPrintModel(
  d: FinanceSnapshot,
  basis: Basis,
  start: string,
  end: string,
  center: string,
): FinancePrintSheet {
  const pnl = basis === 'pnl';
  const r = reportData(d, basis);
  const centerName = center === 'all' ? 'Все подразделения' : (d.centers[center] ?? center);
  const groupNames = pnl ? d.groups : CASHFLOW_GROUPS;
  const rows: FinancePrintRow[] = [];
  let running = 0n;
  const addTotal = (label: string, value: bigint) => {
    const cells = [label, money(String(value))];
    if (pnl) cells.push(percent(value, r.incoming));
    rows.push({ cells, emphasis: 'total' });
  };
  for (const [key, label] of Object.entries(groupNames)) {
    if (key === 'none') continue;
    const lines = r.lines.filter((c) => (pnl ? c.group : c.cashflow) === key);
    const value = r.groups[key] ?? 0n;
    running += value;
    const groupCells = [label, money(String(value))];
    if (pnl) groupCells.push(percent(value, r.incoming));
    rows.push({ cells: groupCells, emphasis: 'group' });
    for (const c of lines) {
      const itemCells = ['  ' + c.name, money(String(c.signed))];
      if (pnl) itemCells.push(percent(c.signed, r.incoming));
      rows.push({ cells: itemCells, emphasis: 'item' });
    }
    if (pnl && key === 'cogs') addTotal('Валовая прибыль после комиссий', running);
    if (pnl && key === 'loss') addTotal('Прибыль после потерь', running);
    if (pnl && key === 'other') {
      const excluded = ['revenue', 'commission', 'cogs', 'loss', 'nonoperating'];
      const opex = Object.entries(r.groups)
        .filter(([group]) => !excluded.includes(group))
        .reduce((n, [, val]) => n + val, 0n);
      addTotal('Итого операционные расходы', opex);
      addTotal('Операционная прибыль / убыток', running);
    }
  }
  addTotal(pnl ? 'Результат по внесённым данным' : 'Чистый денежный поток', r.net);
  const notes: string[] = [];
  if (!r.incoming && !r.outgoing) notes.push('Нет внесённых данных за выбранный период.');
  if (pnl)
    notes.push(
      'Закупки не равны себестоимости продаж. Себестоимость и полноту начислений бухгалтер проверяет перед закрытием месяца.',
    );
  return {
    title: pnl ? 'Отчёт о прибылях и убытках (ОПиУ)' : 'Движение денежных средств (ДДС)',
    meta: [
      `Период: ${dmy(start)} - ${dmy(end)}`,
      `Подразделение: ${centerName}`,
      pnl
        ? 'Доходы и расходы по дате признания. Доля каждой строки - от выручки.'
        : 'Поступления и выплаты по дате движения денег. Переводы между своими счетами исключены.',
    ],
    totals: [
      [pnl ? 'Выручка' : 'Поступления', money(String(r.incoming))],
      [pnl ? 'Расходы' : 'Выплаты', money(String(r.outgoing))],
      [pnl ? 'Результат по внесённым данным' : 'Чистый денежный поток', money(String(r.net))],
    ],
    headers: pnl ? ['Статья', 'Сумма', '% выручки'] : ['Статья', 'Сумма'],
    rows,
    notes,
    signatures: [
      'Бухгалтер: ____________________   Подпись: __________',
      'Управляющий: ____________________   Подпись: __________',
    ],
  };
}
