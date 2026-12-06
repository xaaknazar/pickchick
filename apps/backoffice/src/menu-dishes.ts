import { element as el, button, field } from './dom.js';
import { ApiError, message } from './api.js';
import { settle } from './dialog-guard.js';
import { cards, tenge } from './ui-fixes.js';
import { dialog, footer } from './nomenclature-editor.js';
import { salesCsvText } from './sales-report-model.js';
import {
  CHANNEL_LABELS,
  CHANNEL_SHORT,
  MENU_CHANNELS,
  MENU_FILTERS,
  confirmCommand,
  confirmable,
  dishByLabel,
  dishLabel,
  linkCommand,
  menuDishesCsv,
  pickable,
  rowShown,
  type MenuCell,
  type MenuChannel,
  type MenuDishRow,
  type MenuDishes,
  type MenuFilter,
} from './menu-dishes-model.js';

/**
 * «Меню и блюда» inside «Номенклатура» (owner 02.12.2026: the menu as in iiko). Every product and
 * option of the published menu next to the dish of the nomenclature it is in each channel: the
 * hall (cashier, app, kiosk) and every aggregator, whose dish in iiko is a wrapper with the
 * packaging. The manager links, confirms what the menu sheets brought and sees where the menu
 * price differs from the price of the dish.
 */
export type MenuDishesCallbacks = {
  load: () => Promise<MenuDishes>;
  scope: () => string;
  changed: () => void;
  editable: () => boolean;
  execute: (command: Record<string, unknown>, reason: string) => Promise<unknown>;
  can: (permission: string) => boolean;
  rights: (permission: string) => string | null;
};

const errorText = (error: unknown) =>
  error instanceof ApiError && error.code === 'CONFLICT'
    ? 'Привязки только что изменили в другом окне. Закройте окно: таблица обновится.'
    : message(error);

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

export class MenuDishesPage {
  private scopeKey = '';
  private data: MenuDishes | null = null;
  private loading = false;
  private error = '';
  private filter: MenuFilter = 'all';
  private query = '';

  constructor(private readonly callbacks: MenuDishesCallbacks) {}

  clear() {
    this.scopeKey = '';
    this.data = null;
    this.error = '';
  }
  private reload(force = false) {
    if (this.loading || (this.data && !force)) return;
    this.loading = true;
    this.error = '';
    this.callbacks.load().then(
      (v) => {
        this.loading = false;
        this.data = v;
        this.callbacks.changed();
      },
      () => {
        this.loading = false;
        this.error = 'Не удалось загрузить меню и блюда. Обновите страницу.';
        this.callbacks.changed();
      },
    );
  }
  private canEdit() {
    return this.callbacks.editable() && this.callbacks.can('nomenclature.write');
  }
  private saved() {
    this.data = null;
    this.reload(true);
  }

  render(host: HTMLElement) {
    const scope = this.callbacks.scope();
    if (scope !== this.scopeKey) {
      this.clear();
      this.scopeKey = scope;
    }
    this.reload();
    const page = el('div', 'menu-dishes');
    page.dataset.testid = 'menu-dishes';
    host.append(page);
    page.append(
      el(
        'p',
        'op-note',
        'Как в iiko: позиция меню - это блюдо номенклатуры с его ценой и техкартой. У Glovo, Яндекса и Wolt свои блюда, в техкарте которых блюдо зала и упаковка; напитки и соусы комбо - позиции схемы модификаторов: модификаторы, блюда или товары.',
      ),
    );
    if (this.error) {
      const n = el('p', 'notice error', this.error);
      n.setAttribute('role', 'alert');
      page.append(n);
      return;
    }
    const v = this.data;
    if (!v) {
      page.append(el('p', 'op-note', 'Загружаем меню и блюда...'));
      return;
    }
    if (!v.catalog) {
      page.append(el('p', 'notice', 'Меню точки ещё не опубликовано.'));
      return;
    }
    page.append(this.summary(v));
    const tools = el('div', 'inventory-filters');
    const tabs = el('nav', 'inventory-tabs');
    tabs.setAttribute('aria-label', 'Отбор позиций меню');
    for (const [key, label] of MENU_FILTERS) {
      const b = button(
        label,
        () => {
          this.filter = key;
          this.callbacks.changed();
        },
        'tab' + (this.filter === key ? ' active' : ''),
        `md-filter-${key}`,
      );
      b.setAttribute('aria-pressed', String(this.filter === key));
      tabs.append(b);
    }
    const shown = () => v.rows.filter((r) => rowShown(r, this.filter, this.query));
    const onCsv = () => {
      const file = `pickchick-menu-dishes-v${v.catalog?.version ?? 0}.csv`;
      download(file, menuDishesCsv(v, shown()));
    };
    const csv = button('Скачать CSV', onCsv, 'button subtle', 'md-csv');
    tools.append(
      tabs,
      field(
        'Поиск',
        this.query,
        (value) => {
          this.query = value;
          drawTable();
        },
        { id: 'md-search', max: 100 },
      ),
      csv,
    );
    page.append(tools);
    const confirmHost = el('div', 'md-confirm');
    const tableHost = el('div');
    const drawTable = () => {
      const rows = shown();
      csv.disabled = rows.length === 0;
      confirmHost.replaceChildren();
      const pending = confirmable(rows);
      if (this.canEdit() && pending.length)
        confirmHost.append(
          button(
            `Подтвердить проверенные и предложенные (${pending.length})`,
            () => this.confirmDialog(pending.length, rows),
            'button primary',
            'md-confirm',
          ),
        );
      tableHost.replaceChildren(this.table(v, rows));
    };
    page.append(confirmHost, tableHost);
    drawTable();
    // «Добавить в меню»: products of the draft join the table once the menu is published.
    const drafts = v.orphans.filter((o) => o.in_draft === true);
    if (drafts.length) {
      const note = el(
        'p',
        'op-note',
        `Добавлены в черновик меню из номенклатуры: ${drafts.map((o) => o.link.name ?? o.catalog_key).join(', ')}. Они появятся в таблице после публикации меню в «Меню и цены».`,
      );
      note.dataset.testid = 'md-drafts';
      page.append(note);
    }
    const gone = v.orphans.length - drafts.length;
    if (gone)
      page.append(
        el(
          'p',
          'op-note',
          `Привязки к позициям, которых больше нет в меню: ${gone}. Они не мешают и останутся в истории.`,
        ),
      );
  }

  private summary(v: MenuDishes) {
    const box = el('div', 'md-summary');
    box.dataset.testid = 'md-summary';
    for (const channel of MENU_CHANNELS) {
      const c = v.coverage[channel];
      // An aggregator the menu does not sell through and nobody linked stays out of the summary.
      if (channel !== 'hall' && !c.sold && !c.linked) continue;
      const item = el('div', 'md-summary-item');
      item.append(
        el('strong', '', CHANNEL_LABELS[channel]),
        el('span', '', `привязано ${c.linked} из ${c.sold}`),
      );
      if (c.to_check) item.append(el('span', 'md-warn', `проверить ${c.to_check}`));
      if (c.suggested) item.append(el('span', '', `предложено ${c.suggested}`));
      box.append(item);
    }
    const prices = el('div', 'md-summary-item');
    prices.append(
      el('strong', '', 'Цены'),
      el(
        'span',
        v.price_differences ? 'md-warn' : '',
        v.price_differences
          ? `расходятся с номенклатурой: ${v.price_differences}`
          : 'совпадают с номенклатурой',
      ),
    );
    box.append(prices);
    box.append(el('small', 'muted', `Меню: версия ${v.catalog?.version ?? '-'}.`));
    return box;
  }

  private table(v: MenuDishes, rows: MenuDishRow[]) {
    const wrap = el('div', 'inventory-table md-table'),
      t = el('table', 'op-table'),
      head = el('thead'),
      tr = el('tr');
    const columns = ['Позиция меню', ...MENU_CHANNELS.map((c) => CHANNEL_SHORT[c])];
    for (const text of columns) {
      const th = el('th', '', text);
      th.scope = 'col';
      tr.append(th);
    }
    head.append(tr);
    const body = el('tbody');
    for (const r of rows) {
      const row = el('tr', r.kind === 'option' ? 'md-option' : '');
      row.dataset.testid = `md-row-${r.catalog_key}`;
      const name = el('td');
      name.append(el('div', 'md-name', r.name_ru));
      if (r.kind === 'option')
        name.append(el('small', 'muted', `${r.product_name_ru} · ${r.group_name_ru ?? ''}`));
      else if (!r.listed) name.append(el('small', 'muted', 'скрыта в меню'));
      row.append(name);
      for (const channel of MENU_CHANNELS) {
        const td = el('td');
        td.dataset.testid = `md-cell-${r.catalog_key}-${channel}`;
        td.append(this.cell(v, r, channel, r.cells[channel]));
        row.append(td);
      }
      body.append(row);
    }
    t.append(head, body);
    wrap.append(t);
    if (!rows.length) wrap.append(el('p', 'op-note', 'Нет позиций по выбранным условиям.'));
    return cards(wrap, columns);
  }

  private cell(v: MenuDishes, r: MenuDishRow, channel: MenuChannel, c: MenuCell) {
    const box = el('div', 'md-cell');
    const edit = (label: string) =>
      this.canEdit()
        ? button(label, () => this.linkDialog(v, r, channel), 'button subtle small', 'md-edit')
        : null;
    if (c.link) {
      box.append(el('div', 'md-dish', dishLabel(c.link)));
      if (c.link.price_minor !== null && c.menu_price_minor !== null)
        box.append(
          c.link.price_same
            ? el('small', 'muted', tenge(c.menu_price_minor))
            : el(
                'small',
                'md-warn',
                `в меню ${tenge(c.menu_price_minor)}, в номенклатуре ${tenge(c.link.price_minor)}`,
              ),
        );
      if (c.link.name === null)
        box.append(el('small', 'md-warn', 'позиция удалена в номенклатуре'));
      if (c.link.source === 'import')
        box.append(el('small', 'md-badge', 'из таблицы меню, проверьте'));
      const e = edit('Изменить');
      if (e) box.append(e);
      return box;
    }
    if (!c.sold) box.classList.add('md-off');
    if (c.suggestion) {
      box.append(
        el('small', 'muted', 'Предложено:'),
        el('div', 'md-dish', dishLabel(c.suggestion)),
      );
      if (this.canEdit())
        box.append(
          button(
            'Принять',
            () => this.acceptDialog(r, channel, c),
            'button subtle small',
            'md-accept',
          ),
        );
    } else box.append(el('small', 'muted', c.sold ? 'Не привязано' : 'Не продаётся'));
    const e = edit('Привязать');
    if (e) box.append(e);
    return box;
  }

  private linkDialog(v: MenuDishes, r: MenuDishRow, channel: MenuChannel) {
    const c = r.cells[channel];
    const option = r.kind === 'option';
    const box = dialog(
      `${r.name_ru}: ${CHANNEL_LABELS[channel]}`,
      option
        ? 'Опция комбо - это позиция схемы модификаторов номенклатуры: модификатор, блюдо или товар (как в iiko, например дип-соус).'
        : channel === 'hall'
          ? 'Блюдо номенклатуры, которое продаётся в зале, в приложении и в киоске.'
          : `Блюдо для ${CHANNEL_SHORT[channel]}: в iiko это отдельное блюдо, в техкарте которого блюдо зала и упаковка.`,
      'md-link-dialog',
    );
    const choices = pickable(v.dishes, option);
    const list = el('datalist');
    list.id = 'md-dishes';
    for (const d of choices) {
      const o = el('option');
      o.value = dishLabel(d);
      list.append(o);
    }
    box.append(list);
    let text = c.link ? dishLabel(c.link) : c.suggestion ? dishLabel(c.suggestion) : '';
    const pick = field(
      option ? 'Модификатор, блюдо или товар' : 'Блюдо',
      text,
      (value) => (text = value),
      {
        id: 'md-dish',
        max: 250,
        hint: 'Начните вводить название или артикул.',
      },
    );
    pick.querySelector('input')?.setAttribute('list', 'md-dishes');
    box.append(pick);
    const expected = c.link?.item_id ?? null;
    const { show, actions } = footer(
      box,
      `Привязка меню: ${r.name_ru}, ${CHANNEL_SHORT[channel]}`,
      'Сохранить',
      async (reason, show) => {
        const dish = dishByLabel(choices, text);
        if (!dish) {
          show([option ? 'Выберите позицию из списка.' : 'Выберите блюдо из списка.']);
          return;
        }
        const failed = await this.callbacks.execute(
          linkCommand(r.catalog_key, channel, dish.item_id, expected),
          reason,
        );
        if (failed) {
          show([errorText(failed)]);
          return;
        }
        settle(box);
        box.close();
        this.saved();
      },
      'md-save',
    );
    if (expected)
      actions.prepend(
        button(
          'Убрать привязку',
          () =>
            void (async () => {
              const failed = await this.callbacks.execute(
                linkCommand(r.catalog_key, channel, null, expected),
                `Привязка меню снята: ${r.name_ru}, ${CHANNEL_SHORT[channel]}`,
              );
              if (failed) {
                show([errorText(failed)]);
                return;
              }
              settle(box);
              box.close();
              this.saved();
            })(),
          'button subtle',
          'md-unlink',
        ),
      );
  }

  private acceptDialog(r: MenuDishRow, channel: MenuChannel, c: MenuCell) {
    if (!c.suggestion) return;
    const box = dialog(
      `Принять: ${dishLabel(c.suggestion)}?`,
      `${r.name_ru}, ${CHANNEL_LABELS[channel]}.`,
      'md-accept-dialog',
    );
    footer(
      box,
      `Привязка меню по предложению: ${r.name_ru}, ${CHANNEL_SHORT[channel]}`,
      'Принять',
      async (reason, show) => {
        const failed = await this.callbacks.execute(
          confirmCommand([{ catalog_key: r.catalog_key, channel, item_id: c.suggestion!.item_id }]),
          reason,
        );
        if (failed) {
          show([errorText(failed)]);
          return;
        }
        settle(box);
        box.close();
        this.saved();
      },
      'md-accept-save',
    );
  }

  private confirmDialog(count: number, rows: MenuDishRow[]) {
    const box = dialog(
      `Подтвердить ${count} привязок?`,
      'Привязки из таблицы меню и предложенные бэк-офисом станут подтверждёнными управляющим. Проверьте их в таблице перед подтверждением.',
      'md-confirm-dialog',
    );
    footer(
      box,
      'Проверил привязки меню к блюдам номенклатуры',
      'Подтвердить',
      async (reason, show) => {
        const failed = await this.callbacks.execute(confirmCommand(confirmable(rows)), reason);
        if (failed) {
          show([errorText(failed)]);
          return;
        }
        settle(box);
        box.close();
        this.saved();
      },
      'md-confirm-save',
    );
  }
}
