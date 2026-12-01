-- «Номенклатура и техкарты» of the back office (owner 30.11.2026 and 01.12.2026: keep accounting
-- exactly as iiko does; docs/operations/backoffice-nomenclature.md). The nomenclature of the
-- organization as iiko keeps it: one list of items of five types (товар, блюдо, заготовка,
-- модификатор, услуга) in a tree of groups, units and categories, and dated versions of the
-- tech cards (assembly charts) with брутто, нетто and выход per line. Ids are the iiko ids, so a
-- repeated import of an iiko export updates the same rows. Additive: new tables only; the
-- ingredients and recipes of bo_records (017) and the stock are not touched. Read by the API role
-- (infra/staging/backoffice-nomenclature-grants.mjs, BACKOFFICE_CALCULATOR_ENABLED); written by
-- the owner tool scripts/iiko-nomenclature-import.mjs. Quantities are exact decimals in the main
-- unit of the item (кг, л, шт, порц), money is whole tiyn (iiko keeps tenge with two decimals).

-- Units, product categories, accounting and tax categories, cooking places, departments and
-- stores: the reference lists the items and the cards point to.
CREATE TABLE bo_nomenclature_refs (
 organization_id uuid NOT NULL REFERENCES organizations(id),
 kind text NOT NULL CHECK(kind IN ('unit','category','accounting_category','tax_category',
   'cooking_place','department','store')),
 id uuid NOT NULL,
 name text NOT NULL CHECK(length(name) BETWEEN 1 AND 200),
 full_name text NOT NULL DEFAULT '' CHECK(length(full_name)<=200),
 code text NOT NULL DEFAULT '' CHECK(length(code)<=40),
 parent_id uuid NULL,
 deleted boolean NOT NULL DEFAULT false,
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(organization_id,kind,id)
);

-- The tree of groups (папки номенклатуры).
CREATE TABLE bo_nomenclature_groups (
 organization_id uuid NOT NULL REFERENCES organizations(id),
 id uuid NOT NULL,
 parent_id uuid NULL,
 name text NOT NULL CHECK(length(name) BETWEEN 1 AND 200),
 num text NOT NULL DEFAULT '' CHECK(length(num)<=40),
 deleted boolean NOT NULL DEFAULT false,
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(organization_id,id),
 CHECK(parent_id IS DISTINCT FROM id)
);

-- One item of the nomenclature. `containers` are the фасовки of a товар:
-- [{id,name,num,count,full_weight,deleted}] (count in the main unit). `modifiers` is the
-- modifier scheme of a блюдо as iiko keeps it (groups with min/max and their modifiers).
CREATE TABLE bo_nomenclature_items (
 organization_id uuid NOT NULL REFERENCES organizations(id),
 id uuid NOT NULL,
 type text NOT NULL CHECK(type IN ('GOODS','DISH','PREPARED','MODIFIER','SERVICE')),
 name text NOT NULL CHECK(length(name) BETWEEN 1 AND 200),
 num text NOT NULL DEFAULT '' CHECK(length(num)<=40),
 code text NOT NULL DEFAULT '' CHECK(length(code)<=40),
 group_id uuid NULL,
 unit_id uuid NOT NULL,
 category_id uuid NULL,
 accounting_category_id uuid NULL,
 tax_category_id uuid NULL,
 cooking_place_id uuid NULL,
 sale_price_minor bigint NOT NULL DEFAULT 0 CHECK(sale_price_minor BETWEEN 0 AND 99999999999999),
 unit_weight numeric(20,9) NOT NULL DEFAULT 0 CHECK(unit_weight>=0),
 description text NOT NULL DEFAULT '' CHECK(length(description)<=2000),
 containers jsonb NOT NULL DEFAULT '[]' CHECK(jsonb_typeof(containers)='array'),
 modifiers jsonb NOT NULL DEFAULT '[]' CHECK(jsonb_typeof(modifiers)='array'),
 deleted boolean NOT NULL DEFAULT false,
 source_revision bigint NULL,
 source_modified_at timestamptz NULL,
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(organization_id,id)
);
CREATE INDEX bo_nomenclature_items_group_idx ON bo_nomenclature_items(organization_id,group_id);

-- A version of a tech card: in force from date_from to date_to (exclusive, NULL = open).
-- assembled_amount is the yield of the card in the main unit of the item («выход на»).
-- writeoff_strategy: ASSEMBLE = the ingredients are written off at the sale (or at production),
-- DIRECT = the item itself is written off; writeoff_departments is iiko's departments filter
-- {departments:[ids],inverse} for the DIRECT strategy.
CREATE TABLE bo_assembly_charts (
 organization_id uuid NOT NULL REFERENCES organizations(id),
 id uuid NOT NULL,
 item_id uuid NOT NULL,
 date_from date NOT NULL,
 date_to date NULL CHECK(date_to IS NULL OR date_to>date_from),
 assembled_amount numeric(20,9) NOT NULL CHECK(assembled_amount>0),
 writeoff_strategy text NOT NULL CHECK(writeoff_strategy IN ('ASSEMBLE','DIRECT')),
 writeoff_departments jsonb NULL,
 technology text NOT NULL DEFAULT '' CHECK(length(technology)<=8000),
 description text NOT NULL DEFAULT '' CHECK(length(description)<=8000),
 appearance text NOT NULL DEFAULT '' CHECK(length(appearance)<=8000),
 organoleptic text NOT NULL DEFAULT '' CHECK(length(organoleptic)<=8000),
 output_comment text NOT NULL DEFAULT '' CHECK(length(output_comment)<=8000),
 source_revision bigint NULL,
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(organization_id,id),
 FOREIGN KEY(organization_id,item_id) REFERENCES bo_nomenclature_items(organization_id,id)
);
CREATE INDEX bo_assembly_charts_item_idx ON bo_assembly_charts(organization_id,item_id,date_from);

-- A line of a card version: брутто (amount_in, what is written off), нетто (amount_middle) and
-- выход (amount_out), in the main unit of the line item. store_spec is iiko's stores filter.
CREATE TABLE bo_assembly_chart_lines (
 organization_id uuid NOT NULL,
 chart_id uuid NOT NULL,
 position integer NOT NULL CHECK(position>=0),
 id uuid NOT NULL,
 item_id uuid NOT NULL,
 amount_in numeric(20,9) NOT NULL CHECK(amount_in>=0),
 amount_middle numeric(20,9) NOT NULL CHECK(amount_middle>=0),
 amount_out numeric(20,9) NOT NULL CHECK(amount_out>=0),
 package_count numeric(20,9) NOT NULL DEFAULT 0 CHECK(package_count>=0),
 store_spec jsonb NULL,
 PRIMARY KEY(organization_id,chart_id,position),
 FOREIGN KEY(organization_id,chart_id) REFERENCES bo_assembly_charts(organization_id,id)
   ON DELETE CASCADE,
 FOREIGN KEY(organization_id,item_id) REFERENCES bo_nomenclature_items(organization_id,id)
);

-- Cost prices of the items as iiko reported them at the export (tiyn per main unit): the
-- price of a товар for the calculation until the stock of the back office keeps it.
CREATE TABLE bo_nomenclature_cost_prices (
 organization_id uuid NOT NULL,
 item_id uuid NOT NULL,
 source text NOT NULL CHECK(source='iiko'),
 as_of timestamptz NOT NULL,
 operating_cost_minor bigint NOT NULL CHECK(abs(operating_cost_minor)<=99999999999999),
 sliding_average_cost_minor bigint NOT NULL CHECK(abs(sliding_average_cost_minor)<=99999999999999),
 PRIMARY KEY(organization_id,item_id,source),
 FOREIGN KEY(organization_id,item_id) REFERENCES bo_nomenclature_items(organization_id,id)
);

-- Every import of an iiko export: the file hash, its time and the counts. Append-only.
CREATE TABLE bo_nomenclature_imports (
 id uuid PRIMARY KEY,
 organization_id uuid NOT NULL REFERENCES organizations(id),
 source text NOT NULL CHECK(length(source) BETWEEN 1 AND 200),
 sha256 text NOT NULL CHECK(sha256 ~ '^[0-9a-f]{64}$'),
 exported_at timestamptz NOT NULL,
 counts jsonb NOT NULL,
 imported_by text NOT NULL CHECK(length(imported_by) BETWEEN 1 AND 200),
 imported_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX bo_nomenclature_imports_org_idx ON bo_nomenclature_imports(organization_id,imported_at DESC);
CREATE FUNCTION guard_bo_nomenclature_imports() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'bo_nomenclature_imports is append-only' USING ERRCODE='23514';
END $$;
CREATE TRIGGER bo_nomenclature_imports_append_only BEFORE UPDATE OR DELETE ON bo_nomenclature_imports
FOR EACH ROW EXECUTE FUNCTION guard_bo_nomenclature_imports();
