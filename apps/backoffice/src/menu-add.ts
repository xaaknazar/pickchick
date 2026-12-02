import { element as el, select } from './dom.js';
import { message } from './api.js';
import { settle } from './dialog-guard.js';
import { tenge } from './ui-fixes.js';
import { dialog, footer } from './nomenclature-editor.js';
import { draftLinkCommand, menuProduct } from './menu-dishes-model.js';
import type { CatalogModel } from './model.js';
import type { NomenclatureCard } from './nomenclature-model.js';

/**
 * «Добавить в меню» of a nomenclature card (as in iiko, where a dish is the menu position). The
 * product goes to the draft of «Меню и цены» through the editor's own model and draft save (the
 * revision check and the catalog right of catalog-admin), then menu_dish_draft_link links it to
 * the dish in the hall. Guests see it only after the manager publishes the menu, as today.
 */
export type MenuAddContext = {
  /** The catalog model of «Меню и цены» for the branch of the nomenclature. */
  catalog: CatalogModel;
  execute: (command: Record<string, unknown>, reason: string) => Promise<unknown>;
  /** The product is in the draft and linked: reload the card and the menu table. */
  done: () => void;
};

const linesOf = (error: unknown) => message(error).split('\n').filter(Boolean);

export function menuAddDialog(ctx: MenuAddContext, card: NomenclatureCard) {
  const item = card.item;
  const categories = ctx.catalog.payload?.categories ?? [];
  let category = categories[0]?.id ?? '';
  const box = dialog(
    `Добавить в меню: ${item.name}`,
    `Блюдо станет позицией меню точки, как в iiko: позиция с ценой ${tenge(item.sale_price_minor)} появится в черновике «Меню и цены» и будет привязана к этому блюду в зале. Гости увидят её после публикации меню. Фото, описание и состав можно дополнить в «Меню и цены».`,
    'menu-add-dialog',
  );
  box.append(
    select(
      'Категория меню',
      category,
      categories.map((c) => ({ value: c.id, label: c.name.ru })),
      (value) => (category = value),
      'menu-add-category',
    ),
  );
  footer(
    box,
    `Добавлено в меню из номенклатуры: ${item.name}`,
    'Добавить в черновик меню',
    async (reason, show) => {
      const model = ctx.catalog;
      if (BigInt(item.sale_price_minor) <= 0n) {
        show(['У блюда нет цены продажи. Укажите её в карточке, потом добавляйте в меню.']);
        return;
      }
      if (model.busy || model.pending || model.dirty) {
        show([
          'В «Меню и цены» есть несохранённые изменения черновика. Сохраните или отмените их, потом добавляйте блюдо.',
        ]);
        return;
      }
      // The freshest draft: its revision is what the save checks.
      if (!(await model.reload())) {
        show(linesOf(model.error));
        return;
      }
      const state = model.state;
      const payload = model.payload;
      if (!state?.draft || !payload) {
        show(['Черновика меню ещё нет: создайте его в «Меню и цены».']);
        return;
      }
      const published = new Set(state.published?.payload.products.map((p) => p.id) ?? []);
      let made: ReturnType<typeof menuProduct>;
      try {
        made = menuProduct(payload, item, category, published);
        // An earlier try already put it in the draft: only the link is left.
        if (!made.existing) model.updateProduct(made.product);
      } catch (error) {
        show(linesOf(error));
        return;
      }
      if (!made.existing && !(await model.save())) {
        const error = model.error;
        // Nothing reached the draft: drop the local change; a sent save stays for «Меню и цены».
        if (!model.pending) await model.reload(true);
        show(linesOf(error));
        return;
      }
      const revision = model.state?.draft?.revision;
      if (!revision) {
        show(['Черновик меню не найден. Обновите страницу.']);
        return;
      }
      const failed = await ctx.execute(
        draftLinkCommand(made.product.id, item.id, revision),
        reason,
      );
      if (failed) {
        show([
          `Позиция «${made.product.name.ru}» уже в черновике меню, но не привязана к блюду: ${message(failed)}`,
          'Нажмите ещё раз: добавится только привязка.',
        ]);
        return;
      }
      settle(box);
      box.close();
      ctx.done();
    },
    'menu-add-save',
  );
  if (!categories.length) box.append(el('p', 'notice', 'В черновике меню нет категорий.'));
}
