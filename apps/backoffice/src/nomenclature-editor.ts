import { element as el, button, field, select, check } from './dom.js';
import { ApiError, message } from './api.js';
import { guard, mayClose, settle } from './dialog-guard.js';
import { tenge } from './ui-fixes.js';
import {
  CHART_TYPES,
  TYPE_LABELS,
  afterLoss,
  chartCommand,
  chartDeleteCommand,
  chartDraft,
  chartDraftProblem,
  decimalInput,
  dmy,
  draftCost,
  groupOptions,
  itemCommand,
  itemDraft,
  itemDraftProblem,
  itemStateCommand,
  lossPercent,
  periodText,
  type ChartDraft,
  type ChartVersion,
  type ItemDraft,
  type ItemType,
  type LineDraft,
  type NomenclatureCard,
  type NomenclatureList,
} from './nomenclature-model.js';

/**
 * The editors of «Номенклатура и техкарты» (owner 02.12.2026: the back office is the master of
 * the nomenclature, edited as in iiko). Each one is a guarded dialog: the card of an item, a
 * version of its tech card by date, deleting and restoring. `execute` sends one command with its
 * reason and answers null on success or the error (said here in words).
 */
type Data = Record<string, unknown>;
export type EditorContext = {
  list: NomenclatureList;
  execute: (command: Data, reason: string) => Promise<unknown>;
  can: (permission: string) => boolean;
  rights: (permission: string) => string | null;
  /** Called after a successful command with the item to show. */
  saved: (id: string) => void;
};

export function nomenclatureErrorText(error: unknown): string {
  if (error instanceof ApiError && error.code === 'CONFLICT' && !error.reason)
    return 'Карточку только что изменили в другом окне. Закройте окно и откройте карточку заново.';
  return message(error);
}
/** A quantity as the cabinet writes it: «0,06». */
const shown = (v: string) => v.replace('.', ',');
const isReason = (error: unknown, reason: string) =>
  error instanceof ApiError && error.reason === reason;

export function dialog(title: string, sub: string, testId: string, wide = false) {
  const d = el('dialog', 'op-dialog dc-dialog' + (wide ? ' nm-dialog-wide' : '')),
    head = el('div', 'panel-head'),
    close = button(
      'Закрыть',
      () => {
        if (!mayClose(d)) return;
        d.close();
      },
      'button subtle',
      'nm-close',
    );
  d.dataset.testid = testId;
  head.append(el('h2', '', title), close);
  d.append(head);
  if (sub) d.append(el('p', 'op-note', sub));
  document.body.append(d);
  d.showModal();
  d.addEventListener('close', () => d.remove(), { once: true });
  return d;
}
function fieldset(legend: string, testId: string) {
  const f = el('fieldset', 'dc-group');
  f.dataset.testid = testId;
  f.append(el('legend', '', legend));
  return f;
}
/** The error box, the reason field and the main button of a dialog. */
export function footer(
  box: HTMLDialogElement,
  reasonText: string,
  label: string,
  run: (reason: string, show: (lines: string[]) => void) => Promise<void>,
  testId: string,
) {
  let reason = reasonText;
  box.append(
    field('Причина или комментарий для журнала', reason, (value) => (reason = value), {
      id: 'nm-reason',
      max: 500,
      required: true,
    }),
  );
  const error = el('div', 'notice error op-form-error');
  error.setAttribute('role', 'alert');
  error.hidden = true;
  const show = (lines: string[]) => {
    error.replaceChildren(...lines.map((line) => el('p', '', line)));
    error.hidden = !lines.length;
  };
  box.addEventListener('input', () => show([]));
  const go = button(
    label,
    () =>
      void (async () => {
        if (reason.trim().length < 3) {
          show(['Укажите причину или комментарий: минимум 3 символа.']);
          return;
        }
        go.disabled = true;
        try {
          await run(reason.trim(), show);
        } finally {
          go.disabled = false;
        }
      })(),
    'button primary',
    testId,
  );
  const actions = el('div', 'nm-actions');
  actions.append(go);
  box.append(error, actions);
  return { show, actions };
}
function done(box: HTMLDialogElement, ctx: EditorContext, id: string) {
  settle(box);
  box.close();
  ctx.saved(id);
}

const refItems = (list: NomenclatureList, kind: string, keep: string, empty: string) => [
  { value: '', label: empty },
  ...list.refs
    .filter((r) => r.kind === kind && (!r.deleted || r.id === keep))
    .map((r) => ({ value: r.id, label: r.name + (r.deleted ? ' (удалена)' : '') }))
    .sort((a, b) => a.label.localeCompare(b.label, 'ru')),
];

/** «+ Новая позиция» (card null) or «Изменить карточку». */
export function itemDialog(ctx: EditorContext, card: NomenclatureCard | null, type: ItemType) {
  const creating = card === null;
  const d: ItemDraft = itemDraft(card, type);
  const id = card?.item.id ?? crypto.randomUUID();
  const box = dialog(
    creating ? 'Новая позиция номенклатуры' : `Карточка: ${card.item.name}`,
    creating
      ? 'Как в iiko: артикул можно оставить пустым, система присвоит следующий свободный.'
      : 'Изменения сохраняются в бэк-офисе; повторная выгрузка из iiko их не затрёт.',
    'nm-item-dialog',
  );
  guard(box, { question: 'Закрыть карточку без сохранения?' });
  const main = fieldset('Основное', 'nm-item-main');
  const grid = el('div', 'form-grid');
  grid.append(
    select(
      'Тип',
      d.type,
      (Object.keys(TYPE_LABELS) as ItemType[]).map((t) => ({
        value: t,
        label: TYPE_LABELS[t],
      })),
      (v) => (d.type = v as ItemType),
      'nm-type',
    ),
    field('Название', d.name, (v) => (d.name = v), { id: 'nm-name', max: 255, required: true }),
    field('Артикул', d.num, (v) => (d.num = v), {
      id: 'nm-num',
      max: 40,
      hint: 'Пусто - следующий свободный',
    }),
    field('Код (для быстрого поиска)', d.code, (v) => (d.code = v), { id: 'nm-code', max: 40 }),
    select(
      'Группа',
      d.group_id,
      [
        { value: '', label: 'Без группы' },
        ...groupOptions(ctx.list.groups).map((g) => ({
          value: g.id,
          label: `${'  '.repeat(g.depth)}${g.label}`,
        })),
      ],
      (v) => (d.group_id = v),
      'nm-group',
    ),
    select(
      'Единица измерения',
      d.unit_id,
      refItems(ctx.list, 'unit', d.unit_id, 'Выберите'),
      (v) => (d.unit_id = v),
      'nm-unit',
    ),
    select(
      'Категория',
      d.category_id,
      refItems(ctx.list, 'category', d.category_id, 'Без категории'),
      (v) => (d.category_id = v),
      'nm-category',
    ),
    select(
      'Бухгалтерская категория',
      d.accounting_category_id,
      refItems(ctx.list, 'accounting_category', d.accounting_category_id, 'Выберите'),
      (v) => (d.accounting_category_id = v),
      'nm-accounting',
    ),
    select(
      'Налоговая категория',
      d.tax_category_id,
      refItems(ctx.list, 'tax_category', d.tax_category_id, 'Без налоговой категории'),
      (v) => (d.tax_category_id = v),
      'nm-tax',
    ),
    select(
      'Место приготовления',
      d.cooking_place_id,
      refItems(ctx.list, 'cooking_place', d.cooking_place_id, 'Не указано'),
      (v) => (d.cooking_place_id = v),
      'nm-cooking',
    ),
    field('Цена продажи, ₸', d.price, (v) => (d.price = v), { id: 'nm-price', max: 16 }),
    field('Вес единицы, кг', d.unit_weight, (v) => (d.unit_weight = v), {
      id: 'nm-weight',
      max: 20,
    }),
  );
  main.append(grid);
  main.append(
    field('Описание', d.description, (v) => (d.description = v), {
      id: 'nm-description',
      max: 2000,
      multiline: true,
    }),
  );
  box.append(main);

  const packs = fieldset('Фасовки', 'nm-containers');
  const packList = el('div', 'nm-containers');
  const drawPacks = () => {
    packList.replaceChildren();
    const known = new Set(card?.item.containers.map((x) => x.id) ?? []);
    d.containers.forEach((x, n) => {
      const row = el('div', 'form-grid nm-container');
      row.append(
        field('Название', x.name, (v) => (x.name = v), { max: 100 }),
        field('Количество в фасовке', x.count, (v) => (x.count = v), { max: 20 }),
        field('Вес с тарой, кг', x.full_weight, (v) => (x.full_weight = v), { max: 20 }),
      );
      if (known.has(x.id))
        row.append(check('Удалена', x.deleted, (v) => (x.deleted = v), 'nm-container-deleted'));
      else
        row.append(
          button(
            'Убрать',
            () => {
              d.containers.splice(n, 1);
              drawPacks();
            },
            'button subtle',
            'nm-container-remove',
          ),
        );
      packList.append(row);
    });
  };
  drawPacks();
  packs.append(
    packList,
    button(
      '+ Фасовка',
      () => {
        d.containers.push({
          id: crypto.randomUUID(),
          name: '',
          num: '',
          count: '1',
          full_weight: '0',
          deleted: false,
        });
        drawPacks();
      },
      'button subtle',
      'nm-container-add',
    ),
  );
  box.append(packs);

  footer(
    box,
    creating ? 'Новая позиция номенклатуры' : 'Правка карточки номенклатуры',
    creating ? 'Создать' : 'Сохранить',
    async (reason, show) => {
      const problem = itemDraftProblem(d, creating);
      if (problem) {
        show([problem]);
        return;
      }
      const failed = await ctx.execute(itemCommand(id, card?.item.updated_at ?? null, d), reason);
      if (failed) {
        show([nomenclatureErrorText(failed)]);
        return;
      }
      done(box, ctx, id);
    },
    'nm-item-save',
  );
}

/** «Удалить» or «Восстановить» an item; a restore whose артикул is taken offers a new one. */
export function itemStateDialog(ctx: EditorContext, card: NomenclatureCard) {
  const i = card.item;
  const deleting = !i.deleted;
  const box = dialog(
    deleting ? `Удалить: ${i.name}` : `Восстановить: ${i.name}`,
    deleting
      ? 'Как в iiko: позиция пропадёт из списков и выбора, история и техкарты сохранятся. Её можно восстановить.'
      : 'Позиция снова появится в списках. Группа должна быть не удалена, артикул - свободен.',
    'nm-state-dialog',
  );
  let renumber = false;
  const { actions } = footer(
    box,
    deleting ? 'Удаление позиции номенклатуры' : 'Восстановление позиции номенклатуры',
    deleting ? 'Удалить' : 'Восстановить',
    async (reason, show) => {
      const failed = await ctx.execute(
        itemStateCommand(i.id, i.updated_at, deleting, renumber),
        reason,
      );
      if (failed && !deleting && isReason(failed, 'NOMENCLATURE_NUM_TAKEN') && !renumber) {
        show([
          `Артикул ${i.num} уже занят другой позицией. Восстановить с новым свободным артикулом?`,
        ]);
        renumber = true;
        return;
      }
      if (failed) {
        show([nomenclatureErrorText(failed)]);
        return;
      }
      done(box, ctx, i.id);
    },
    'nm-state-save',
  );
  actions.prepend(button('Отмена', () => box.close(), 'button subtle', 'nm-state-cancel'));
}

/** Ingredient choices: everything but services and deleted items, as «название · артикул». */
function ingredientChoices(list: NomenclatureList, self: string) {
  const byLabel = new Map<string, string>(),
    labelOf = new Map<string, string>();
  for (const i of list.items) {
    const label = i.num ? `${i.name} · ${i.num}` : i.name;
    labelOf.set(i.id, label);
    if (i.deleted || i.type === 'SERVICE' || i.id === self) continue;
    byLabel.set(label, i.id);
  }
  return { byLabel, labelOf };
}

/**
 * A version of the tech card: «+ Новая версия» from a date (filled from `base`, as iiko's
 * «Создать новую» starts from the card in force) or «Изменить эту версию». Line by line as
 * iiko: брутто, потери при холодной обработке ↔ нетто, потери при горячей ↔ выход, the cost
 * of each line and of the whole card, and how much the cost of one unit changes.
 */
export function chartDialog(
  ctx: EditorContext,
  card: NomenclatureCard,
  mode: 'create' | 'edit',
  base: ChartVersion | undefined,
  today: string,
) {
  const item = card.item;
  const d: ChartDraft = chartDraft(base, mode, crypto.randomUUID(), today);
  const canPast = ctx.can('charts.write_past');
  const box = dialog(
    mode === 'create' ? `Новая версия техкарты: ${item.name}` : `Техкарта ${periodText(base!)}`,
    mode === 'create'
      ? 'Как в iiko: новая версия действует с выбранной даты до следующей версии; прошлые версии не меняются.'
      : 'Изменения действуют на весь срок этой версии.',
    'nm-chart-dialog',
    true,
  );
  guard(box, { question: 'Закрыть техкарту без сохранения?' });
  const { byLabel, labelOf } = ingredientChoices(ctx.list, item.id);
  const listItem = new Map(ctx.list.items.map((i) => [i.id, i]));
  const unitCost = (id: string) => listItem.get(id)?.cost_minor ?? null;
  const datalist = el('datalist');
  datalist.id = 'nm-ingredients';
  for (const label of [...byLabel.keys()].sort((a, b) => a.localeCompare(b, 'ru'))) {
    const o = el('option');
    o.value = label;
    datalist.append(o);
  }
  box.append(datalist);

  const head = fieldset('Технологическая карта', 'nm-chart-head');
  const grid = el('div', 'form-grid');
  grid.append(
    field('Действует с', d.date_from, (v) => (d.date_from = v), {
      id: 'nm-date',
      type: 'date',
      readonly: mode === 'edit',
      hint:
        mode === 'edit'
          ? 'Дату действующей версии не меняют: создайте новую версию.'
          : canPast
            ? 'Можно и прошлую дату: списания того периода будут считаться по ней.'
            : 'Сегодня или позже. Прошлые даты: ' + (ctx.rights('charts.write_past') ?? ''),
    }),
    field(
      `Норма закладки (выход), ${item.unit ?? 'ед.'}`,
      d.assembled_amount,
      (v) => {
        d.assembled_amount = v;
        drawTotals();
      },
      { id: 'nm-yield', max: 20 },
    ),
    field('Норма выхода (текст)', d.output_comment, (v) => (d.output_comment = v), {
      id: 'nm-output-comment',
      max: 255,
    }),
    select(
      'Метод списания',
      d.writeoff_strategy,
      [
        { value: 'ASSEMBLE', label: 'Списывать ингредиенты' },
        {
          value: 'DIRECT',
          label: `Списывать готовое ${item.type === 'PREPARED' ? 'изделие (заготовку)' : 'блюдо'}`,
        },
      ],
      (v) => (d.writeoff_strategy = v as 'ASSEMBLE' | 'DIRECT'),
      'nm-writeoff',
    ),
  );
  head.append(grid);
  box.append(head);

  const lines = fieldset('Ингредиенты', 'nm-chart-lines');
  const table = el('table', 'op-table nm-lines');
  const thead = el('thead'),
    htr = el('tr');
  for (const t of [
    'Ингредиент',
    'Ед.',
    'Брутто',
    'Потери при холодной, %',
    'Нетто',
    'Потери при горячей, %',
    'Выход',
    'Цена за ед.',
    'Сумма',
    '',
  ]) {
    const th = el('th', '', t);
    th.scope = 'col';
    htr.append(th);
  }
  thead.append(htr);
  const tbody = el('tbody');
  table.append(thead, tbody);
  const wrap = el('div', 'inventory-table nm-lines-wrap');
  wrap.append(table);
  const totals = el('div', 'nm-totals');
  totals.dataset.testid = 'nm-totals';
  // The unit cost of the version it starts from, at the same prices (iiko: «Изменения в рецепте
  // приведут к изменению себестоимости на»).
  const oldUnitMinor = base
    ? draftCost(chartDraft(base, 'edit', '', today), unitCost).unit_minor
    : null;
  function drawTotals() {
    const c = draftCost(d, unitCost);
    const rows: [string, string][] = [
      ['Себестоимость выхода', tenge(c.total_minor) + (c.complete ? '' : ' (не у всех есть цена)')],
      [`Себестоимость 1 ${item.unit ?? 'ед.'}`, c.unit_minor === null ? '-' : tenge(c.unit_minor)],
    ];
    if (BigInt(item.sale_price_minor) > 0n && c.unit_minor !== null && item.type === 'DISH') {
      const price = BigInt(item.sale_price_minor),
        cost = BigInt(c.unit_minor);
      const tenths = (cost * 2000n + price) / (2n * price);
      rows.push(['Фудкост', `${tenths / 10n},${tenths % 10n} %`]);
      rows.push(['Наценка', tenge((price - cost).toString())]);
    }
    if (oldUnitMinor !== null && c.unit_minor !== null) {
      const diff = BigInt(c.unit_minor) - BigInt(oldUnitMinor);
      rows.push([
        'Изменения в рецепте изменят себестоимость на',
        (diff > 0n ? '+' : diff < 0n ? '−' : '') + tenge((diff < 0n ? -diff : diff).toString()),
      ]);
    }
    const dl = el('dl', 'nomenclature-facts');
    for (const [k, v] of rows) dl.append(el('dt', '', k), el('dd', '', v));
    totals.replaceChildren(
      dl,
      el('p', 'op-note', `Цены ингредиентов - себестоимость на ${dmy(ctx.list.date)}.`),
    );
  }

  const input = (value: string, onValue: (v: string) => void, label: string, cls = '') => {
    const i = el('input', cls);
    i.value = shown(value);
    i.inputMode = 'decimal';
    i.setAttribute('aria-label', label);
    i.addEventListener('input', () => onValue(i.value));
    return i;
  };
  const drawLines = () => {
    tbody.replaceChildren();
    d.lines.forEach((l: LineDraft, n) => {
      const tr = el('tr');
      tr.dataset.testid = 'nm-line';
      const name = el('input');
      name.setAttribute('list', 'nm-ingredients');
      name.setAttribute('aria-label', `Ингредиент, строка ${n + 1}`);
      name.dataset.testid = 'nm-line-item';
      name.value = l.item_id ? (labelOf.get(l.item_id) ?? '') : '';
      const unit = el('span', '', listItem.get(l.item_id)?.unit ?? '-');
      const price = el('span', '', '-');
      const sum = el('span', '', '-');
      const cold = input('', (v) => setCold(v), `Потери при холодной, строка ${n + 1}`);
      const hot = input('', (v) => setHot(v), `Потери при горячей, строка ${n + 1}`);
      const gross = input(l.amount_in, (v) => setGross(v), `Брутто, строка ${n + 1}`);
      const net = input(l.amount_middle, (v) => setNet(v), `Нетто, строка ${n + 1}`);
      const out = input(l.amount_out, (v) => setOut(v), `Выход, строка ${n + 1}`);
      gross.dataset.testid = 'nm-line-gross';
      net.dataset.testid = 'nm-line-net';
      out.dataset.testid = 'nm-line-out';
      cold.dataset.testid = 'nm-line-cold';
      hot.dataset.testid = 'nm-line-hot';
      const percents = () => {
        const g = decimalInput(l.amount_in),
          m = decimalInput(l.amount_middle),
          o = decimalInput(l.amount_out);
        if (document.activeElement !== cold) cold.value = g && m ? lossPercent(g, m) : '';
        if (document.activeElement !== hot) hot.value = m && o ? lossPercent(m, o) : '';
      };
      const money = () => {
        const cost = l.item_id ? unitCost(l.item_id) : null;
        price.textContent = cost === null ? 'нет цены' : tenge(cost);
        const one = draftCost({ ...d, assembled_amount: '1', lines: [l] }, unitCost);
        sum.textContent = one.complete ? tenge(one.total_minor) : '-';
        drawTotals();
      };
      function setGross(v: string) {
        l.amount_in = v;
        const g = decimalInput(v);
        if (g) {
          const m = afterLoss(g, cold.value || '0');
          if (m !== null) {
            net.value = shown((l.amount_middle = m));
            const o = afterLoss(m, hot.value || '0');
            if (o !== null) out.value = shown((l.amount_out = o));
          }
        }
        percents();
        money();
      }
      function setNet(v: string) {
        l.amount_middle = v;
        const m = decimalInput(v);
        if (m) {
          const o = afterLoss(m, hot.value || '0');
          if (o !== null) out.value = shown((l.amount_out = o));
        }
        percents();
      }
      function setOut(v: string) {
        l.amount_out = v;
        percents();
      }
      function setCold(v: string) {
        const g = decimalInput(l.amount_in);
        const m = g ? afterLoss(g, v || '0') : null;
        if (m !== null) {
          net.value = shown((l.amount_middle = m));
          const o = afterLoss(m, hot.value || '0');
          if (o !== null) out.value = shown((l.amount_out = o));
        }
        percents();
      }
      function setHot(v: string) {
        const m = decimalInput(l.amount_middle);
        const o = m ? afterLoss(m, v || '0') : null;
        if (o !== null) out.value = shown((l.amount_out = o));
        percents();
      }
      name.addEventListener('change', () => {
        const id = byLabel.get(name.value.trim());
        l.item_id = id ?? '';
        name.setCustomValidity(id ? '' : 'Выберите позицию из списка');
        unit.textContent = (id && listItem.get(id)?.unit) || '-';
        money();
      });
      percents();
      money();
      const remove = button(
        'Убрать',
        () => {
          d.lines.splice(n, 1);
          box.dispatchEvent(new Event('input'));
          drawLines();
        },
        'button subtle',
        'nm-line-remove',
      );
      for (const cell of [name, unit, gross, cold, net, hot, out, price, sum, remove]) {
        const td = el('td');
        td.append(cell);
        tr.append(td);
      }
      tbody.append(tr);
    });
    drawTotals();
  };
  drawLines();
  lines.append(
    wrap,
    button(
      '+ Ингредиент',
      () => {
        d.lines.push({ item_id: '', amount_in: '0', amount_middle: '0', amount_out: '0' });
        drawLines();
        const last = tbody.querySelector<HTMLInputElement>('tr:last-child input');
        last?.focus();
      },
      'button subtle',
      'nm-line-add',
    ),
    totals,
  );
  box.append(lines);

  const texts = fieldset('Описание приготовления', 'nm-chart-texts');
  for (const [label, key, id] of [
    ['Технология приготовления', 'technology', 'nm-technology'],
    ['Описание', 'description', 'nm-chart-description'],
    ['Внешний вид', 'appearance', 'nm-appearance'],
    ['Органолептика', 'organoleptic', 'nm-organoleptic'],
  ] as const)
    texts.append(field(label, d[key], (v) => (d[key] = v), { id, max: 10000, multiline: true }));
  box.append(texts);

  let overwrite = false;
  const dateText = () => (d.date_from ? dmy(d.date_from) : '');
  footer(
    box,
    mode === 'create' ? 'Новая версия техкарты' : 'Правка версии техкарты',
    mode === 'create' ? 'Сохранить версию' : 'Сохранить',
    async (reason, show) => {
      const problem = chartDraftProblem(d);
      if (problem) {
        show([problem]);
        return;
      }
      if (mode === 'create' && d.date_from < today && !canPast) {
        show([
          'Версию в прошлом создаёт тот, у кого есть право работы с техкартой в прошлом.',
          ctx.rights('charts.write_past') ?? '',
        ]);
        return;
      }
      const failed = await ctx.execute(
        chartCommand(item.id, item.updated_at, d, overwrite),
        reason,
      );
      if (failed && isReason(failed, 'CHART_EXISTS') && !overwrite) {
        overwrite = true;
        show([
          `Технологическая карта на ${dateText()} уже существует. Нажмите «Сохранить версию» ещё раз, чтобы перезаписать её.`,
        ]);
        return;
      }
      if (failed) {
        show([nomenclatureErrorText(failed)]);
        return;
      }
      done(box, ctx, item.id);
    },
    'nm-chart-save',
  );
  box.addEventListener('input', (e) => {
    if ((e.target as HTMLElement | null)?.id === 'nm-date') overwrite = false;
  });
}

/** «Удалить версию»: its period goes to the version before it, as in iiko. */
export function chartDeleteDialog(ctx: EditorContext, card: NomenclatureCard, v: ChartVersion) {
  const box = dialog(
    `Удалить версию ${periodText(v)}?`,
    'Как в iiko: срок этой версии перейдёт к предыдущей; если предыдущей нет, блюдо останется без техкарты в эти дни.',
    'nm-chart-delete-dialog',
  );
  const { actions } = footer(
    box,
    `Удаление версии техкарты ${periodText(v)}`,
    'Удалить версию',
    async (reason, show) => {
      const failed = await ctx.execute(
        chartDeleteCommand(card.item.id, card.item.updated_at, v.id),
        reason,
      );
      if (failed) {
        show([nomenclatureErrorText(failed)]);
        return;
      }
      done(box, ctx, card.item.id);
    },
    'nm-chart-delete',
  );
  actions.prepend(button('Отмена', () => box.close(), 'button subtle', 'nm-chart-delete-cancel'));
}

export const chartable = (type: ItemType) => CHART_TYPES.includes(type);
