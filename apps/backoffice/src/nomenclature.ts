import { element as el, button, field, select, check } from './dom.js';
import { almatyDateTime, cards, tenge } from './ui-fixes.js';
import { salesCsvText } from './sales-report-model.js';
import {
  TYPE_LABELS,
  TYPE_TABS,
  agreesWithIiko,
  chartPrintModel,
  dmy,
  filterItems,
  foodCost,
  groupOptions,
  groupPath,
  nomenclatureCsv,
  nomenclatureListPrintModel,
  periodText,
  quantityText,
  tabCounts,
  versionCost,
  versionEditable,
  writeoffText,
  type ChartVersion,
  type ItemType,
  type ListFilter,
  type ModifierRule,
  type NomenclatureCard,
  type NomenclatureList,
  type NomenclatureListItem,
  type PrintSheetModel,
} from './nomenclature-model.js';
import type { MenuDishesPage } from './menu-dishes.js';
import type { RealizationPage } from './realization.js';
import type { StoreDocumentsPage } from './store-documents.js';
import { menuAddable } from './menu-dishes-model.js';
import { menuAddDialog, type MenuAddContext } from './menu-add.js';
import {
  chartable,
  chartDeleteDialog,
  chartDialog,
  itemDialog,
  itemStateDialog,
  type EditorContext,
} from './nomenclature-editor.js';

/** What app.ts hands to «Номенклатура и техкарты» (owner 01.12.2026). */
export type NomenclatureCallbacks = {
  list: (date: string) => Promise<NomenclatureList>;
  card: (id: string, date: string) => Promise<NomenclatureCard>;
  /** actor:branch: a change of login or branch starts the page anew. */
  scope: () => string;
  changed: () => void;
  /** Editing (owner 02.12.2026): the server reports capabilities.nomenclature_edit. */
  editable: () => boolean;
  execute: (command: Record<string, unknown>, reason: string) => Promise<unknown>;
  can: (permission: string) => boolean;
  rights: (permission: string) => string | null;
  /** «Меню и блюда» (owner 02.12.2026), while the server reports capabilities.menu_dishes. */
  menu?: () => MenuDishesPage | null;
  /** «Акт реализации» (stage 3, 02.12.2026), shown with «Меню и блюда». */
  realization?: () => RealizationPage | null;
  /** «Склад» (stage 3, 03.12.2026), while the server reports store_documents. */
  store?: () => StoreDocumentsPage | null;
  /**
   * «Склады списания» (04.12.2026): the store the sales of a dish with this cooking place are
   * written off from, or null while the rules are unknown (not reported or not loaded yet).
   */
  placeStore?: (place: string | null) => string | null;
  /**
   * «Добавить в меню» (as in iiko, where a dish is the menu position): the draft of «Меню и
   * цены» of this branch, or null while it is not loaded.
   */
  menuAdd?: () => Omit<MenuAddContext, 'done'> | null;
};
const almatyToday = () =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Almaty' }).format(new Date());

function table(head: string[], rows: (string | Node)[][], testId?: string) {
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
  if (testId) wrap.dataset.testid = testId;
  if (!rows.length) wrap.append(el('p', 'op-note', 'Нет позиций по выбранным условиям.'));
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
function printSheet(sheet: PrintSheetModel) {
  document.querySelector('.sp-print-root')?.remove();
  const root = el('div', 'sp-print-root');
  root.dataset.testid = 'nm-print-root';
  root.append(el('h1', '', sheet.title));
  for (const [k, v] of sheet.facts) root.append(el('p', '', `${k}: ${v}`));
  const t = el('table', 'costing-sheet');
  const thead = el('thead');
  const headRow = el('tr');
  for (const h of sheet.head) headRow.append(el('th', '', h));
  thead.append(headRow);
  const tbody = el('tbody');
  for (const cells of sheet.rows) {
    const tr = el('tr');
    for (const c of cells) tr.append(el('td', '', c));
    tbody.append(tr);
  }
  if (sheet.footer.length) {
    const tr = el('tr');
    for (const c of sheet.footer) tr.append(el('th', '', c));
    tbody.append(tr);
  }
  t.append(thead, tbody);
  root.append(t);
  for (const [heading, text] of sheet.sections)
    root.append(el('h2', '', heading), el('p', '', text));
  root.append(el('p', '', sheet.signatures));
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
  }, 60000);
}
const costText = (minor: string | null) => (minor === null ? '-' : tenge(minor));

export class NomenclaturePage {
  private scopeKey = '';
  private date = almatyToday();
  private list: NomenclatureList | null = null;
  private listFor = '';
  private error = '';
  private filter: ListFilter = { type: 'ALL', query: '', group: '', deleted: false };
  /** The open item cards, the last one shown (a nested заготовка opens over its dish). */
  private stack: string[] = [];
  private card: NomenclatureCard | null = null;
  private cardError = '';
  private version = '';
  private loading = false;
  /** «Номенклатура» or «Меню и блюда». */
  private mode: 'items' | 'menu' | 'realization' | 'store' = 'items';

  constructor(private readonly callbacks: NomenclatureCallbacks) {}

  clear() {
    this.scopeKey = '';
    this.list = null;
    this.listFor = '';
    this.card = null;
    this.stack = [];
    this.error = '';
    this.cardError = '';
  }

  private reload() {
    const key = `${this.callbacks.scope()}:${this.date}`;
    if (this.listFor === key || this.loading) return;
    this.loading = true;
    this.listFor = key;
    this.error = '';
    this.callbacks.list(this.date).then(
      (v) => {
        this.loading = false;
        this.list = v;
        this.callbacks.changed();
      },
      () => {
        this.loading = false;
        this.listFor = '';
        this.error = 'Не удалось загрузить номенклатуру. Обновите страницу.';
        this.callbacks.changed();
      },
    );
  }

  /** The editors' context, or null while the list is not loaded. */
  private editor(): EditorContext | null {
    const list = this.list;
    if (!list) return null;
    return {
      list,
      execute: this.callbacks.execute,
      can: this.callbacks.can,
      rights: this.callbacks.rights,
      saved: (id) => {
        // The list and the card come anew: costs, versions and the edit token changed.
        this.listFor = '';
        this.reload();
        if (this.stack.at(-1) === id) this.open(id, false);
        else this.open(id);
      },
    };
  }
  private canEdit(permission: string) {
    return this.callbacks.editable() && this.callbacks.can(permission);
  }

  private open(id: string, push = true) {
    if (push) this.stack.push(id);
    this.card = null;
    this.cardError = '';
    this.version = '';
    this.callbacks.card(id, this.date).then(
      (v) => {
        if (this.stack.at(-1) !== id) return;
        this.card = v;
        this.version = (v.versions.find((x) => x.in_force) ?? v.versions.at(-1))?.id ?? '';
        this.callbacks.changed();
      },
      () => {
        if (this.stack.at(-1) !== id) return;
        this.cardError = 'Не удалось открыть карточку. Обновите страницу.';
        this.callbacks.changed();
      },
    );
    this.callbacks.changed();
  }

  render(content: HTMLElement) {
    const scope = this.callbacks.scope();
    if (scope !== this.scopeKey) {
      this.clear();
      this.scopeKey = scope;
    }
    this.reload();
    const host = el('section', 'inventory nomenclature');
    host.dataset.testid = 'nomenclature';
    content.append(host);
    if (this.stack.length) {
      this.renderCard(host);
      return;
    }
    const menu = this.callbacks.menu?.() ?? null;
    const realization = this.callbacks.realization?.() ?? null;
    const store = this.callbacks.store?.() ?? null;
    const modes = [
      ['items', 'Номенклатура и техкарты'],
      ...(menu ? ([['menu', 'Меню и блюда']] as const) : []),
      ...(realization ? ([['realization', 'Акт реализации']] as const) : []),
      ...(store ? ([['store', 'Склад']] as const) : []),
    ] as const;
    if (!modes.some(([key]) => key === this.mode)) this.mode = 'items';
    if (modes.length > 1) {
      const nav = el('nav', 'inventory-tabs nm-modes');
      nav.setAttribute('aria-label', 'Номенклатура, меню и склад');
      for (const [key, label] of modes) {
        const b = button(
          label,
          () => {
            this.mode = key;
            this.callbacks.changed();
          },
          'tab' + (this.mode === key ? ' active' : ''),
          `nomenclature-mode-${key}`,
        );
        b.setAttribute('aria-pressed', String(this.mode === key));
        nav.append(b);
      }
      host.append(nav);
      if (this.mode === 'menu' && menu) {
        menu.render(host);
        return;
      }
      if (this.mode === 'realization' && realization) {
        realization.render(host);
        return;
      }
      if (this.mode === 'store' && store) {
        // The item pickers of the documents take the list this section already loads.
        store.render(host, this.list);
        return;
      }
    }
    const head = el('div', 'inventory-toolbar');
    head.append(el('div', '', 'Номенклатура и техкарты'));
    const date = field(
      'Себестоимость на дату',
      this.date,
      (value) => {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return;
        this.date = value;
        this.callbacks.changed();
      },
      { type: 'date', id: 'nomenclature-date' },
    );
    head.append(date);
    if (this.canEdit('nomenclature.write'))
      head.append(
        button(
          '+ Новая позиция',
          () => {
            const ctx = this.editor();
            if (!ctx) return;
            const t = this.filter.type;
            itemDialog(ctx, null, t === 'ALL' ? 'GOODS' : t);
          },
          'button primary',
          'nomenclature-new',
        ),
      );
    host.append(head);
    if (this.error) {
      const n = el('p', 'notice error', this.error);
      n.setAttribute('role', 'alert');
      host.append(n);
      return;
    }
    const v = this.list;
    if (!v) {
      host.append(el('p', 'op-note', 'Загружаем номенклатуру...'));
      return;
    }
    host.append(
      el(
        'p',
        'op-note',
        v.imported
          ? `Перенесено из iiko: выгрузка ${almatyDateTime(v.imported.exported_at)}. Себестоимость на ${dmy(v.date)}: по техкартам, действующим в этот день; товары по себестоимости iiko на дату выгрузки.`
          : 'Номенклатура ещё не перенесена.',
      ),
    );
    const filters = el('div', 'inventory-filters');
    const listHost = el('div', 'nomenclature-list');
    const drawList = () => {
      listHost.replaceChildren();
      const counts = tabCounts(v, this.filter.deleted);
      const tabs = el('nav', 'inventory-tabs');
      tabs.setAttribute('aria-label', 'Типы номенклатуры');
      for (const [key, label] of TYPE_TABS) {
        const b = button(
          `${label} ${counts[key] ?? 0}`,
          () => {
            this.filter.type = key;
            drawList();
          },
          'button' + (this.filter.type === key ? ' selected' : ''),
          `nomenclature-tab-${key}`,
        );
        b.setAttribute('aria-pressed', String(this.filter.type === key));
        tabs.append(b);
      }
      const rows = filterItems(v, this.filter);
      const actions = el('div', 'inventory-report-actions');
      const shown = el('span', 'op-note', `Показано ${rows.length} из ${counts['ALL']}`);
      shown.dataset.testid = 'nomenclature-shown';
      const onPrint = () => printSheet(nomenclatureListPrintModel(v, rows, this.filter));
      const printBtn = button('Печать', onPrint, 'button subtle', 'nomenclature-print');
      printBtn.disabled = rows.length === 0;
      actions.append(
        shown,
        button(
          'CSV',
          () => download(`pickchick-nomenclature-${v.date}.csv`, nomenclatureCsv(v, rows)),
          'button',
          'nomenclature-csv',
        ),
        printBtn,
      );
      listHost.append(
        tabs,
        actions,
        table(
          [
            'Название',
            'Артикул',
            'Тип',
            'Ед. изм.',
            'Группа',
            'Цена продажи',
            'Себестоимость',
            'Фудкост',
            'Техкарта',
          ],
          rows.map((i) => this.row(v, i)),
          'nomenclature-rows',
        ),
      );
    };
    const search = field(
      'Поиск: название или артикул',
      this.filter.query,
      (value) => {
        this.filter.query = value;
        drawList();
      },
      { id: 'nomenclature-search' },
    );
    const groupSelect = () =>
      select(
        'Группа',
        this.filter.group,
        [
          { value: '', label: 'Все группы' },
          ...groupOptions(v.groups, this.filter.deleted).map((g) => ({
            value: g.id,
            label: `${'\u00a0\u00a0'.repeat(g.depth)}${g.label}`,
          })),
        ],
        (value: string) => {
          this.filter.group = value;
          drawList();
        },
        'nomenclature-group',
      );
    let groups = groupSelect();
    const deleted = check(
      'Показывать удалённые',
      this.filter.deleted,
      (value: boolean) => {
        this.filter.deleted = value;
        const next = groupSelect();
        groups.replaceWith(next);
        groups = next;
        drawList();
      },
      'nomenclature-deleted',
    );
    filters.append(search, groups, deleted);
    host.append(filters, listHost);
    drawList();
  }

  private row(v: NomenclatureList, i: NomenclatureListItem): (string | Node)[] {
    const name = button(i.name, () => this.open(i.id), 'link-button', 'nomenclature-open');
    name.dataset.item = i.id;
    const cell = el('span');
    cell.append(name);
    if (i.deleted) cell.append(el('span', 'op-badge', 'удалён'));
    if (i.local) cell.append(el('span', 'op-badge', 'изменено в бэк-офисе'));
    const cost = el(
      'span',
      i.complete || i.cost_minor === null ? '' : 'op-badge bad',
      costText(i.cost_minor),
    );
    if (!i.complete && i.missing.length) cost.title = `Нет цены: ${i.missing.join(', ')}`;
    const agrees = agreesWithIiko(i);
    if (agrees === false) cost.title = `В iiko: ${tenge(i.iiko_cost_minor)}`;
    return [
      cell,
      i.num,
      TYPE_LABELS[i.type],
      i.unit ?? '-',
      this.groupCell(v, i.group_id),
      BigInt(i.sale_price_minor) > 0n ? tenge(i.sale_price_minor) : '-',
      cost,
      i.type === 'DISH' ? (foodCost(i.cost_minor, i.sale_price_minor) ?? '-') : '-',
      i.versions
        ? `${i.versions} ${i.versions === 1 ? 'версия' : i.versions < 5 ? 'версии' : 'версий'}${i.chart ? '' : ', не действует'}`
        : '-',
    ];
  }

  /** The group of a row: its own name, the whole path on hover. */
  private groupCell(v: NomenclatureList, id: string | null): string | Node {
    const path = groupPath(v.groups, id);
    if (!path) return '-';
    const cell = el('span', '', path.split(' / ').at(-1) ?? path);
    cell.title = path;
    return cell;
  }

  private renderCard(host: HTMLElement) {
    const bar = el('div', 'inventory-toolbar');
    bar.append(
      button(
        this.stack.length > 1 ? '← Назад' : '← К списку',
        () => {
          this.stack.pop();
          const back = this.stack.at(-1);
          if (back) this.open(back, false);
          else {
            this.card = null;
            this.callbacks.changed();
          }
        },
        'button',
        'nomenclature-back',
      ),
    );
    host.append(bar);
    if (this.cardError) {
      const n = el('p', 'notice error', this.cardError);
      n.setAttribute('role', 'alert');
      host.append(n);
      return;
    }
    const c = this.card;
    if (!c) {
      host.append(el('p', 'op-note', 'Открываем карточку...'));
      return;
    }
    const i = c.item;
    const groups = this.list?.groups ?? [];
    const refs = new Map((this.list?.refs ?? []).map((r) => [`${r.kind}:${r.id}`, r.name]));
    const ref = (kind: string, id: string | null) =>
      id ? (refs.get(`${kind}:${id}`) ?? '-') : '-';
    const title = el('h2', 'nomenclature-title', i.name);
    title.dataset.testid = 'nomenclature-card-title';
    host.append(title);
    if (this.canEdit('nomenclature.write')) {
      const actions = el('div', 'inventory-report-actions');
      actions.append(
        button(
          'Изменить карточку',
          () => {
            const ctx = this.editor();
            if (ctx && !i.deleted) itemDialog(ctx, c, i.type);
          },
          'button',
          'nomenclature-edit',
        ),
        button(
          i.deleted ? 'Восстановить' : 'Удалить',
          () => {
            const ctx = this.editor();
            if (ctx) itemStateDialog(ctx, c);
          },
          'button subtle',
          'nomenclature-state',
        ),
      );
      if (i.deleted) (actions.firstChild as HTMLButtonElement).disabled = true;
      // «Добавить в меню»: the catalog right of «Меню и цены» as well (records.write).
      const add = this.callbacks.menuAdd?.() ?? null;
      if (add && this.callbacks.can('records.write') && menuAddable(i, c.menu))
        actions.append(
          button(
            'Добавить в меню',
            () =>
              menuAddDialog(
                {
                  ...add,
                  done: () => {
                    this.callbacks.menu?.()?.clear();
                    this.open(i.id, false);
                  },
                },
                c,
              ),
            'button primary',
            'nomenclature-menu-add',
          ),
        );
      host.append(actions);
      if (i.deleted)
        host.append(el('p', 'op-note', 'Удалённую позицию сначала восстановите, потом меняйте.'));
    }
    // As in iiko: the sales of a dish go off the store of its cooking place («Склады списания»).
    const placeStore =
      i.type === 'DISH' || i.type === 'MODIFIER' || i.cooking_place_id
        ? (this.callbacks.placeStore?.(i.cooking_place_id) ?? null)
        : null;
    const facts: [string, string][] = [
      ['Тип', TYPE_LABELS[i.type]],
      ['Артикул', i.num || '-'],
      ['Код', i.code || '-'],
      ['Группа', groupPath(groups, i.group_id) || '-'],
      ['Единица измерения', i.unit ?? '-'],
      ['Категория', ref('category', i.category_id)],
      ['Бухгалтерская категория', ref('accounting_category', i.accounting_category_id)],
      ['Место приготовления', ref('cooking_place', i.cooking_place_id)],
      ...(placeStore ? ([['Склад списания продаж', placeStore]] as [string, string][]) : []),
      ['Цена продажи', BigInt(i.sale_price_minor) > 0n ? tenge(i.sale_price_minor) : '-'],
      ['Вес единицы', i.unit_weight === '0' ? '-' : quantityText(i.unit_weight, 'кг')],
      [
        `Себестоимость на ${dmy(c.date)}`,
        costText(i.cost_minor) + (i.unit ? ` за 1 ${i.unit}` : ''),
      ],
      ['Себестоимость в iiko (на дату выгрузки)', costText(i.iiko_cost_minor)],
    ];
    if (i.type === 'DISH')
      facts.push(['Фудкост', foodCost(i.cost_minor, i.sale_price_minor) ?? '-']);
    // «Единое меню»: the products of the menu this dish is in the hall.
    if (c.menu)
      facts.push([
        'Позиция меню в зале',
        c.menu.hall.length
          ? c.menu.hall
              .map(
                (h) =>
                  `${h.name_ru ?? h.catalog_key}` +
                  (h.published
                    ? ''
                    : h.in_draft
                      ? ' (в черновике, появится после публикации меню)'
                      : ' (убрана из меню)'),
              )
              .join(', ')
          : 'Нет',
      ]);
    if (i.deleted) facts.unshift(['Состояние', 'Удалён']);
    if (i.local)
      facts.push([
        'Изменения',
        'Изменено в бэк-офисе: повторная выгрузка из iiko эту позицию не меняет',
      ]);
    const dl = el('dl', 'nomenclature-facts');
    for (const [k, value] of facts) dl.append(el('dt', '', k), el('dd', '', value));
    host.append(dl);
    if (i.description) host.append(el('p', 'op-note', i.description));
    if (!i.complete && i.missing.length)
      host.append(el('p', 'notice', `Нет цены у: ${i.missing.join(', ')}. Сумма без них.`));
    if (i.containers.length) {
      host.append(el('h3', '', 'Фасовки'));
      host.append(
        table(
          ['Фасовка', 'Количество', 'Вес с тарой'],
          i.containers.map((x) => [
            x.name + (x.deleted ? ' (удалена)' : ''),
            quantityText(x.count, i.unit),
            x.full_weight === '0' ? '-' : quantityText(x.full_weight, 'кг'),
          ]),
        ),
      );
    }
    if (c.versions.length) this.renderChart(host, c);
    else if (chartable(i.type)) {
      host.append(el('p', 'op-note', 'Техкарты нет.'));
      if (this.canEdit('charts.write') && !i.deleted)
        host.append(
          button(
            '+ Создать техкарту',
            () => {
              const ctx = this.editor();
              if (ctx) chartDialog(ctx, c, 'create', undefined, almatyToday());
            },
            'button primary',
            'nomenclature-chart-new',
          ),
        );
    }
    if (i.modifiers.length) {
      host.append(el('h3', '', 'Схема модификаторов'));
      const list = el('ul', 'nomenclature-modifiers');
      const add = (parent: HTMLElement, m: ModifierRule) => {
        const li = el(
          'li',
          '',
          `${i.modifier_names[m.modifier] ?? 'модификатор'}` +
            (m.min || m.max ? `: от ${m.min} до ${m.max}` : '') +
            (m.required ? ', обязательный' : '') +
            (m.free ? `, бесплатно ${m.free}` : '') +
            (m.default ? `, по умолчанию ${m.default}` : ''),
        );
        if (m.children.length) {
          const ul = el('ul');
          for (const ch of m.children) add(ul, ch);
          li.append(ul);
        }
        parent.append(li);
      };
      for (const m of i.modifiers) add(list, m);
      host.append(list);
    }
    if (c.used_in.length) {
      host.append(el('h3', '', `Входит в техкарты (на ${dmy(c.date)})`));
      const ul = el('ul', 'nomenclature-used');
      for (const u of c.used_in) {
        const li = el('li');
        li.append(
          button(u.name, () => this.open(u.id), 'link-button'),
          ` · ${TYPE_LABELS[u.type]}`,
        );
        ul.append(li);
      }
      host.append(ul);
    }
  }

  private renderChart(host: HTMLElement, c: NomenclatureCard) {
    const departments = new Map(
      (this.list?.refs ?? []).filter((r) => r.kind === 'department').map((r) => [r.id, r.name]),
    );
    host.append(el('h3', '', 'Техкарта'));
    const versions = el('nav', 'inventory-tabs');
    versions.setAttribute('aria-label', 'Версии техкарты');
    for (const v of [...c.versions].reverse()) {
      const b = button(
        periodText(v) + (v.in_force ? ' · действует' : ''),
        () => {
          this.version = v.id;
          this.callbacks.changed();
        },
        'button' + (this.version === v.id ? ' selected' : ''),
        'nomenclature-version',
      );
      b.setAttribute('aria-pressed', String(this.version === v.id));
      versions.append(b);
    }
    host.append(versions);
    const v: ChartVersion | undefined = c.versions.find((x) => x.id === this.version);
    if (!v) return;
    const refs = new Map((this.list?.refs ?? []).map((r) => [`${r.kind}:${r.id}`, r.name]));
    const cookingPlace = c.item.cooking_place_id
      ? refs.get(`cooking_place:${c.item.cooking_place_id}`)
      : undefined;
    const group = groupPath(this.list?.groups ?? [], c.item.group_id);
    const printBtn = button(
      'Печать ТТК',
      () =>
        printSheet(
          chartPrintModel(c, v, {
            ...(group ? { group } : {}),
            ...(cookingPlace ? { cookingPlace } : {}),
            departments,
          }),
        ),
      'button subtle',
      'nomenclature-chart-print',
    );
    if (this.canEdit('charts.write') && !c.item.deleted && chartable(c.item.type)) {
      const today = almatyToday();
      const past = this.callbacks.can('charts.write_past');
      // iiko: today and later with «Работа с технологической картой», the past and the version
      // in force only with «... в прошлом».
      const mayEdit = versionEditable(v, today, true, past);
      const inForce = c.versions.find((x) => x.in_force) ?? c.versions.at(-1);
      const actions = el('div', 'inventory-report-actions');
      const create = button(
        '+ Новая версия с даты',
        () => {
          const ctx = this.editor();
          if (ctx) chartDialog(ctx, c, 'create', v ?? inForce, today);
        },
        'button primary',
        'nomenclature-version-new',
      );
      const edit = button(
        'Изменить эту версию',
        () => {
          const ctx = this.editor();
          if (ctx && mayEdit) chartDialog(ctx, c, 'edit', v, today);
        },
        'button',
        'nomenclature-version-edit',
      );
      const remove = button(
        'Удалить версию',
        () => {
          const ctx = this.editor();
          if (ctx && mayEdit) chartDeleteDialog(ctx, c, v);
        },
        'button subtle',
        'nomenclature-version-delete',
      );
      edit.disabled = remove.disabled = !mayEdit;
      actions.append(create, edit, remove, printBtn);
      host.append(actions);
      if (!mayEdit)
        host.append(
          el(
            'p',
            'op-note',
            'Эта версия началась в прошлом: менять или удалять её может только тот, у кого есть право работы с техкартой в прошлом. Создайте новую версию с сегодняшней даты.',
          ),
        );
    } else {
      const actions = el('div', 'inventory-report-actions');
      actions.append(printBtn);
      host.append(actions);
    }
    const total = versionCost(v);
    const unit = c.item.unit;
    const dl = el('dl', 'nomenclature-facts');
    for (const [k, value] of [
      ['Действует', periodText(v)],
      ['Выход', quantityText(v.assembled_amount, unit)],
      ['Списание', writeoffText(v, departments)],
      ['Себестоимость выхода', tenge(total.total_minor) + (total.complete ? '' : ' (не все цены)')],
    ] as [string, string][])
      dl.append(el('dt', '', k), el('dd', '', value));
    host.append(dl);
    host.append(
      table(
        ['Ингредиент', 'Тип', 'Ед.', 'Брутто', 'Нетто', 'Выход', 'Цена за ед.', 'Сумма'],
        v.lines.map((l) => {
          const name = el('span');
          name.append(
            button(l.name ?? 'удалённая позиция', () => this.open(l.item_id), 'link-button'),
          );
          if (l.deleted) name.append(el('span', 'op-badge', 'удалён'));
          return [
            name,
            l.type ? TYPE_LABELS[l.type as ItemType] : '-',
            l.unit ?? '-',
            quantityText(l.amount_in),
            quantityText(l.amount_middle),
            quantityText(l.amount_out),
            costText(l.unit_cost_minor),
            costText(l.cost_minor),
          ];
        }),
        'nomenclature-chart-lines',
      ),
    );
    for (const [label, text] of [
      ['Технология приготовления', v.technology],
      ['Описание', v.description],
      ['Внешний вид', v.appearance],
      ['Органолептика', v.organoleptic],
      ['Комментарий к выходу', v.output_comment],
    ] as [string, string][])
      if (text) host.append(el('h4', '', label), el('p', 'nomenclature-text', text));
    host.append(
      el(
        'p',
        'op-note',
        'Как в iiko: списывается брутто; нетто и выход показывают потери при обработке. Себестоимость выхода - сумма брутто × цена каждой позиции; заготовка считается по своей техкарте, действующей на эту дату. Себестоимость единицы - себестоимость выхода, делённая на выход.',
      ),
    );
  }
}
