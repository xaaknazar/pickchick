import { element as el, button, field } from './dom.js';
import { cards, tenge } from './ui-fixes.js';
import { salesCsvText } from './sales-report-model.js';
import { dmy } from './nomenclature-model.js';
import {
  ACT_CHANNEL_LABELS,
  GOODS_KIND_LABELS,
  STATUS_LABELS,
  WARNING_LABELS,
  actQuantity,
  channelTotals,
  positionName,
  realizationCsv,
  realizationPrintModel,
  type ActPosition,
  type RealizationAct,
} from './realization-model.js';

/**
 * «Акт реализации» inside «Номенклатура» (owner 02.12.2026, stage 3 «Склад как в iiko»). The day's
 * sales of the branch written off by the tech cards of their dishes, as iiko's act of
 * realization does every night: the goods with quantities and cost, and the sold positions that
 * would not be written off (no dish in «Меню и блюда», no card). Read only.
 */
export type RealizationCallbacks = {
  load: (date: string) => Promise<RealizationAct>;
  scope: () => string;
  changed: () => void;
};
const almatyToday = () =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Almaty' }).format(new Date());
const cost = (minor: string | null) => (minor === null ? '-' : tenge(minor));

function table(head: string[], rows: (string | Node)[][], testId: string, empty: string) {
  const wrap = el('div', 'inventory-table'),
    t = el('table', 'op-table'),
    h = el('thead'),
    tr = el('tr');
  for (const text of head) {
    const th = el('th', '', text);
    th.scope = 'col';
    tr.append(th);
  }
  h.append(tr);
  const body = el('tbody');
  for (const cells of rows) {
    const row = el('tr');
    for (const cell of cells) {
      const td = el('td');
      td.append(cell);
      row.append(td);
    }
    body.append(row);
  }
  t.append(h, body);
  wrap.append(t);
  wrap.dataset.testid = testId;
  if (!rows.length) wrap.append(el('p', 'op-note', empty));
  return cards(wrap, head);
}
function download(name: string, rows: string[][]) {
  const url = URL.createObjectURL(
    new Blob([salesCsvText(rows)], { type: 'text/csv;charset=utf-8' }),
  );
  const a = el('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function printTable(headers: string[], rows: string[][], footer?: string[]) {
  const t = el('table', 'costing-sheet');
  const head = el('thead');
  const htr = el('tr');
  for (const h of headers) htr.append(el('th', '', h));
  head.append(htr);
  const body = el('tbody');
  for (const row of rows) {
    const tr = el('tr');
    for (const c of row) tr.append(el('td', '', c));
    body.append(tr);
  }
  if (footer) {
    const tr = el('tr');
    for (const c of footer) {
      const td = el('td');
      td.append(el('strong', '', c));
      tr.append(td);
    }
    body.append(tr);
  }
  t.append(head, body);
  return t;
}
/** A4 print sheet for «Акт реализации» (printed alone via workforce.css @media print). */
function printRealization(act: RealizationAct) {
  const sheet = realizationPrintModel(act);
  document.querySelector('.sp-print-root')?.remove();
  const root = el('div', 'sp-print-root');
  root.dataset.testid = 'sp-print-root';
  root.append(el('h1', '', sheet.title));
  for (const line of sheet.meta) root.append(el('p', '', line));
  if (sheet.unlinked.length) {
    root.append(
      el('h2', '', `Не будет списано (${sheet.unlinked.length})`),
      printTable(['Позиция меню', 'Канал', 'Продано', 'Причина'], sheet.unlinked),
    );
  }
  if (sheet.warnings.length) {
    const ul = el('ul');
    for (const w of sheet.warnings) ul.append(el('li', '', w));
    root.append(ul);
  }
  root.append(el('h2', '', `Списание товаров (${sheet.goods.length})`));
  if (sheet.goods.length) {
    root.append(
      printTable(
        ['№', 'Артикул', 'Название', 'Вид', 'Количество', 'Себестоимость ед.', 'Сумма'],
        sheet.goods,
        ['', '', 'Итого', '', '', '', sheet.goodsTotal],
      ),
    );
  } else {
    root.append(el('p', '', 'За этот день списывать нечего.'));
  }
  root.append(el('h2', '', `Проданные позиции (${sheet.positions.length})`));
  if (sheet.positions.length) {
    root.append(
      printTable(['Канал', 'Позиция меню', 'Продано', 'Блюдо', 'Себестоимость'], sheet.positions),
    );
  } else {
    root.append(el('p', '', 'За этот день продаж нет.'));
  }
  root.append(el('p', '', sheet.signatures.map((s) => `${s}: ____________________`).join('     ')));
  document.body.append(root);
  document.documentElement.classList.add('sp-printing');
  const done = () => {
    document.documentElement.classList.remove('sp-printing');
    root.remove();
  };
  window.addEventListener('afterprint', done, { once: true });
  window.print();
  setTimeout(() => {
    if (document.documentElement.classList.contains('sp-printing')) done();
  }, 500);
}

export class RealizationPage {
  private scopeKey = '';
  private date = almatyToday();
  private act: RealizationAct | null = null;
  private loadedFor = '';
  private loading = false;
  private error = '';
  private body: HTMLElement | null = null;

  constructor(private readonly callbacks: RealizationCallbacks) {}

  clear() {
    this.scopeKey = '';
    this.act = null;
    this.loadedFor = '';
    this.error = '';
  }
  private reload() {
    const key = `${this.callbacks.scope()}:${this.date}`;
    if (this.loadedFor === key || this.loading) return;
    this.loading = true;
    this.loadedFor = key;
    this.error = '';
    this.act = null;
    const date = this.date;
    this.callbacks.load(date).then(
      (v) => {
        this.loading = false;
        if (date === this.date) this.act = v;
        // Another day was chosen meanwhile: load it now.
        else this.reload();
        this.redraw();
      },
      () => {
        this.loading = false;
        this.loadedFor = '';
        this.error = 'Не удалось загрузить акт реализации. Обновите страницу.';
        this.redraw();
      },
    );
  }

  /** The act in place while the day input keeps focus; the whole page on the next render. */
  private redraw() {
    if (this.body?.isConnected) {
      this.body.replaceChildren();
      this.draw(this.body);
    }
    this.callbacks.changed();
  }

  render(host: HTMLElement) {
    const scope = this.callbacks.scope();
    if (scope !== this.scopeKey) {
      this.clear();
      this.scopeKey = scope;
    }
    this.reload();
    const page = el('div', 'realization');
    page.dataset.testid = 'realization';
    host.append(page);
    const head = el('div', 'inventory-toolbar');
    head.append(el('div', '', 'Акт реализации'));
    head.append(
      field(
        'День продаж',
        this.date,
        (value) => {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value === this.date) return;
          this.date = value;
          this.reload();
          this.redraw();
        },
        { type: 'date', id: 'realization-date' },
      ),
    );
    page.append(head);
    page.append(
      el(
        'p',
        'op-note',
        'Как в iiko: каждый вечер продажи дня списываются со склада по техкартам проданных блюд и модификаторов, действующим в этот день; заготовки раскрываются до товаров, блюдо со способом «списывать готовое изделие» списывается само. Это предварительный просмотр, документ на складе не создаётся.',
      ),
    );
    const body = el('div', 'realization-body');
    this.body = body;
    page.append(body);
    this.draw(body);
  }

  /** Everything below the day: redrawn in place when the act arrives (the date keeps focus). */
  private draw(body: HTMLElement) {
    if (this.error) {
      const n = el('p', 'notice error', this.error);
      n.setAttribute('role', 'alert');
      body.append(n);
      return;
    }
    const act = this.act;
    if (!act) {
      body.append(el('p', 'op-note', 'Считаем акт реализации...'));
      return;
    }
    body.append(this.summary(act));
    if (!act.sources.pos)
      body.append(el('p', 'notice', 'Продажи кассы недоступны: в акте только приложение и киоск.'));
    if (act.sources.truncated)
      body.append(
        el('p', 'notice', 'Продаж за день больше, чем помещается в акт: показана часть.'),
      );

    const actions = el('div', 'inventory-report-actions');
    actions.append(
      button(
        'CSV',
        () => download(`pickchick-realization-${act.date}.csv`, realizationCsv(act)),
        'button',
        'realization-csv',
      ),
      button('Печать', () => printRealization(act), 'button', 'realization-print'),
    );
    body.append(actions);

    if (act.unlinked.length) {
      body.append(el('h3', '', `Не будет списано: ${act.unlinked.length}`));
      body.append(
        table(
          ['Позиция меню', 'Канал', 'Продано', 'Причина'],
          act.unlinked.map((p) => [
            positionName(p),
            ACT_CHANNEL_LABELS[p.channel],
            String(p.quantity),
            this.reason(p),
          ]),
          'realization-unlinked',
          '',
        ),
      );
    }
    if (act.warnings.length) {
      const list = el('ul', 'op-note');
      list.dataset.testid = 'realization-warnings';
      for (const w of act.warnings)
        list.append(el('li', '', `${WARNING_LABELS[w.code]}: ${w.name ?? w.item_id}`));
      body.append(list);
    }

    body.append(el('h3', '', `Списание товаров: ${act.goods.length}`));
    body.append(
      table(
        ['Название', 'Артикул', 'Списание', 'Количество', 'Себестоимость ед.', 'Сумма'],
        act.goods.map((g) => [
          g.name ?? g.item_id,
          g.num ?? '-',
          GOODS_KIND_LABELS[g.kind],
          actQuantity(g.quantity, g.unit),
          cost(g.unit_cost_minor),
          cost(g.cost_minor),
        ]),
        'realization-goods',
        'За этот день списывать нечего.',
      ),
    );

    body.append(el('h3', '', `Проданные позиции: ${act.positions.length}`));
    body.append(
      table(
        ['Позиция меню', 'Канал', 'Продано', 'Блюдо', 'Себестоимость'],
        act.positions.map((p) => [
          positionName(p),
          ACT_CHANNEL_LABELS[p.channel],
          String(p.quantity),
          p.item ? `${p.item.name ?? 'удалено'}${p.item.num ? ` · ${p.item.num}` : ''}` : '-',
          p.status === 'ok' ? cost(p.cost_minor) : STATUS_LABELS[p.status],
        ]),
        'realization-positions',
        'За этот день продаж нет.',
      ),
    );
  }

  private reason(p: ActPosition) {
    const box = el('div');
    box.append(el('span', 'md-warn', STATUS_LABELS[p.status]));
    if (p.item?.name) box.append(el('small', 'muted', ` ${p.item.name}`));
    return box;
  }

  private summary(act: RealizationAct) {
    const box = el('div', 'md-summary');
    box.dataset.testid = 'realization-summary';
    const item = (title: string, ...parts: (string | HTMLElement)[]) => {
      const i = el('div', 'md-summary-item');
      i.append(el('strong', '', title));
      for (const p of parts) i.append(typeof p === 'string' ? el('span', '', p) : p);
      box.append(i);
    };
    item(
      `Продажи ${dmy(act.date)}`,
      `заказов ${act.orders.orders}`,
      ...(act.orders.excluded ? [`отменено до кухни ${act.orders.excluded}`] : []),
      ...(act.orders.without_revenue ? [`без выручки ${act.orders.without_revenue}`] : []),
    );
    for (const c of channelTotals(act))
      item(
        ACT_CHANNEL_LABELS[c.channel],
        `продано ${c.sold}`,
        ...(c.unlinked ? [el('span', 'md-warn', `не списывается ${c.unlinked}`)] : []),
      );
    item(
      'Себестоимость',
      tenge(act.totals.cost_minor),
      ...(act.totals.complete ? [] : [el('span', 'md-warn', 'неполная')]),
    );
    if (act.orders.unknown_lines)
      item('Строки вне меню', el('span', 'md-warn', String(act.orders.unknown_lines)));
    box.append(
      el(
        'small',
        'muted',
        act.department ? `Точка iiko: ${act.department.name}.` : 'Точка iiko не определена.',
      ),
    );
    return box;
  }
}
