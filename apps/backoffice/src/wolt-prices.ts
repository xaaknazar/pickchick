import { element as el, button } from './dom.js';
import { message } from './api.js';
import { settle } from './dialog-guard.js';
import { tenge } from './ui-fixes.js';
import { dialog } from './nomenclature-editor.js';
import type { CatalogModel } from './model.js';
import {
  WOLT_METHOD_LABELS,
  WOLT_REASON_LABELS,
  woltApplyBlocker,
  woltDefaultChoices,
  woltOptions,
  woltPriceProducts,
  type WoltPriceRow,
  type WoltPrices,
} from './wolt-prices-model.js';

/**
 * «Цены Wolt из iiko» of «Внешнее меню» (owner 06.12.2026). The server compares the draft of the
 * menu with the Wolt dishes «В …» of the iiko nomenclature; the owner confirms or picks a dish per
 * product; only the chosen Wolt prices go into the draft, saved by the editor's own draft save.
 * Nothing is published here.
 */
export type WoltPricesContext = {
  load: () => Promise<WoltPrices>;
  /** The catalog model of «Меню и цены» for the same branch. */
  catalog: CatalogModel;
  /** The prices are in the saved draft (count of products changed). */
  done: (count: number) => void;
};

const STATUS: Record<WoltPriceRow['status'], string> = {
  ready: 'Найдено',
  ambiguous: 'Нужно выбрать',
  unmatched: 'Не найдено',
};
const dishText = (d: { name: string; num: string; price_minor: number }) =>
  `${d.name} (${d.num}) · ${tenge(d.price_minor)}`;

export function woltPricesDialog(ctx: WoltPricesContext) {
  const box = dialog(
    'Цены Wolt из iiko',
    'В iiko заказ Wolt пробивается блюдом «В …»: в его техкарте блюдо зала и упаковка, а цена продажи и есть цена Wolt. Здесь эти цены сопоставлены с позициями черновика меню. Отметьте, что перенести; цены попадут только в черновик «Меню и цены», меню на кассе изменится после «Опубликовать…».',
    'wolt-prices-dialog',
    true,
  );
  const body = el('div', 'wolt-prices');
  const error = el('div', 'notice error op-form-error');
  error.setAttribute('role', 'alert');
  error.hidden = true;
  const show = (lines: string[]) => {
    error.replaceChildren(...lines.map((line) => el('p', '', line)));
    error.hidden = !lines.length;
  };
  const actions = el('div', 'nm-actions');
  box.append(body, error, actions);
  body.append(el('p', 'muted', 'Сопоставляем меню с номенклатурой iiko...'));
  void ctx
    .load()
    .then((view) => draw(view))
    .catch((e) => {
      body.replaceChildren();
      show([`Не удалось получить цены Wolt: ${message(e)}`]);
    });

  function draw(view: WoltPrices) {
    const choices = woltDefaultChoices(view);
    body.replaceChildren();
    const s = view.summary;
    const stats = el('div', 'stats');
    stats.dataset.testid = 'wolt-prices-summary';
    for (const [label, value] of [
      ['Позиций в черновике', s.products],
      ['Найдено блюдо Wolt', s.ready],
      ['Цена изменится', s.to_write],
      ['Нужно выбрать', s.ambiguous],
      ['Не найдено', s.unmatched],
      ['Блюд «В …» без позиции', s.wrappers_unused],
    ] as const) {
      const card = el('div', 'stat');
      card.append(el('span', 'muted', label), el('strong', '', String(value)));
      stats.append(card);
    }
    body.append(stats);
    if (view.draft_revision === null) {
      body.append(el('p', 'notice', 'Черновика меню ещё нет: создайте его в «Меню и цены».'));
      return;
    }
    const wrap = el('div', 'table-scroll'),
      table = el('table'),
      head = el('tr'),
      rows = el('tbody');
    wrap.tabIndex = 0;
    wrap.setAttribute('aria-label', 'Сопоставление цен Wolt, горизонтальная прокрутка');
    for (const h of ['Позиция', 'Блюдо Wolt в iiko', 'Сейчас', 'Будет', 'Перенести'])
      head.append(el('th', '', h));
    const thead = el('thead');
    thead.append(head);
    rows.dataset.testid = 'wolt-prices-rows';
    table.append(thead, rows);
    wrap.append(table);
    body.append(wrap);
    // Rows that need the owner first, then the rest in the order of the menu.
    const order = { ambiguous: 0, unmatched: 1, ready: 2 } as const;
    const sorted = [...view.rows].sort((a, b) => order[a.status] - order[b.status]);
    for (const r of sorted) {
      const tr = el('tr');
      tr.dataset.testid = `wolt-price-${r.product_id}`;
      const name = el('td');
      name.append(el('strong', '', r.name_ru), el('small', 'muted', STATUS[r.status]));
      if (!r.listed) name.append(el('small', 'muted', 'Скрыта из меню'));
      const found = el('td');
      if (r.wrapper) {
        found.append(el('span', '', dishText(r.wrapper)));
        if (r.method) found.append(el('small', 'muted', WOLT_METHOD_LABELS[r.method]));
      }
      if (r.reason) found.append(el('small', 'muted', WOLT_REASON_LABELS[r.reason] ?? r.reason));
      if (r.hall) found.append(el('small', 'muted', `Блюдо зала: ${r.hall.name} (${r.hall.num})`));
      const now = el(
        'td',
        'price',
        r.current_minor === null ? 'не продаётся' : tenge(r.current_minor),
      );
      const next = el('td', 'price');
      const pick = el('select');
      pick.id = pick.dataset.testid = `wolt-choice-${r.product_id}`;
      pick.setAttribute('aria-label', `${r.name_ru}: блюдо Wolt, цену которого перенести`);
      const keep = el('option', '', 'Не менять');
      keep.value = '';
      pick.append(keep);
      for (const d of woltOptions(view, r)) {
        const o = el('option', '', dishText(d));
        o.value = d.item_id;
        pick.append(o);
      }
      pick.value = choices.get(r.product_id) ?? '';
      const price = () => {
        const chosen = woltOptions(view, r).find((d) => d.item_id === pick.value);
        next.textContent = chosen ? tenge(chosen.price_minor) : '';
      };
      pick.addEventListener('change', () => {
        if (pick.value) choices.set(r.product_id, pick.value);
        else choices.delete(r.product_id);
        price();
        count();
        show([]);
      });
      price();
      const choice = el('td');
      choice.append(pick);
      tr.append(name, found, now, next, choice);
      rows.append(tr);
    }
    const unused = view.wrappers.filter((w) => !w.product_ids.length);
    if (unused.length)
      body.append(
        el(
          'p',
          'muted',
          `Блюда Wolt без позиции в меню: ${unused.map((w) => `${w.name} (${w.num})`).join(', ')}.`,
        ),
      );
    const go = button('', () => void apply(), 'button primary', 'wolt-prices-apply');
    actions.replaceChildren(go);
    const count = () => {
      const n = [...choices.values()].filter(Boolean).length;
      go.textContent = `Записать цены Wolt в черновик (${n})`;
      go.disabled = n === 0;
    };
    count();

    async function apply() {
      const model = ctx.catalog;
      const state = () => ({
        busy: model.busy,
        dirty: model.dirty,
        pending: model.pending,
        revision: model.state?.draft?.revision ?? null,
      });
      let blocked = woltApplyBlocker(state(), view);
      if (blocked && !model.dirty && !model.pending && !model.busy) {
        // The page may hold an older copy of the same draft: take the freshest first.
        if (!(await model.reload())) {
          show([message(model.error)]);
          return;
        }
        blocked = woltApplyBlocker(state(), view);
      }
      if (blocked) {
        show([blocked]);
        return;
      }
      let changed;
      try {
        changed = woltPriceProducts(model.payload?.products ?? [], view, choices);
      } catch (e) {
        show([message(e)]);
        return;
      }
      if (!changed.length) {
        show(['Выбранные цены уже стоят в черновике.']);
        return;
      }
      if (
        !window.confirm(
          `Записать цены Wolt у ${changed.length} позиций в черновик меню? Остальные цены не изменятся. Меню не публикуется: после проверки нажмите «Опубликовать…» в «Меню и цены».`,
        )
      )
        return;
      go.disabled = true;
      try {
        model.updateProducts(changed);
      } catch (e) {
        go.disabled = false;
        show(message(e).split('\n').filter(Boolean));
        return;
      }
      if (!(await model.save())) {
        const failed = model.error;
        // Nothing reached the draft: drop the local change; a sent save stays for «Меню и цены».
        if (!model.pending) await model.reload(true);
        go.disabled = false;
        show(message(failed).split('\n').filter(Boolean));
        return;
      }
      settle(box);
      box.close();
      ctx.done(changed.length);
    }
  }
}
