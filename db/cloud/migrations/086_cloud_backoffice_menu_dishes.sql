-- «Единое меню» of the back office (owner 02.12.2026: the logic as in iiko;
-- docs/operations/backoffice-menu-dishes.md). In iiko a position of the menu IS a dish of the
-- nomenclature: it has the price and the tech card, and every aggregator has its own wrapper dish
-- («Д …» Glovo, «Я …» Яндекс, «В …» Wolt) whose card holds the hall dish and the packaging. The
-- options of a combo (drinks, sauces) are modifiers of the nomenclature, again per channel.
--
-- One row links one product or option of the published catalog of a branch (catalog_key as
-- bo_menu_stock_links of 075: `product` or `product:group:option`) in one sales channel to one
-- item of the nomenclature of 084. `hall` covers the cashier in the hall, the app and the kiosk.
-- A missing row = not linked yet; the back office offers a suggestion and the manager confirms
-- it. `source` import = written by the owner tool from the menu sheets (their iiko артикул),
-- shown as «проверьте» until the manager saves or confirms it (source manager). Additive: one
-- new table; the catalog, the stock links of 075 and 084 are not touched.
-- Read and written by the API role (infra/staging/backoffice-nomenclature-grants.mjs `write`).
CREATE TABLE bo_menu_dish_links (
 branch_id uuid NOT NULL,
 organization_id uuid NOT NULL,
 catalog_key text NOT NULL
   CHECK(catalog_key ~ '^[a-z0-9][a-z0-9-]{0,39}(:[a-z0-9][a-z0-9-]{0,39}:[a-z0-9][a-z0-9-]{0,39})?$'),
 channel text NOT NULL CHECK(channel IN ('hall','glovo','yandex_eda','wolt')),
 item_id uuid NOT NULL,
 source text NOT NULL CHECK(source IN ('import','manager')),
 updated_by uuid NULL,
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(branch_id,catalog_key,channel),
 CHECK((source='manager') = (updated_by IS NOT NULL)),
 FOREIGN KEY(branch_id,organization_id) REFERENCES branches(id,organization_id),
 FOREIGN KEY(organization_id,item_id) REFERENCES bo_nomenclature_items(organization_id,id)
);
CREATE INDEX bo_menu_dish_links_item_idx ON bo_menu_dish_links(organization_id,item_id);
