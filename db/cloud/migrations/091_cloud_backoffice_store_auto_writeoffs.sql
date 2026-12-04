-- «Склад как в iiko», stage 3 (owner 02.12-04.12.2026; docs/operations/backoffice-store-documents.md
-- «Склады списания и автоматические акты списания»). Two rules of iiko for the nightly documents
-- of a day, additive to cloud 090:
--
-- 1. «Склады списания по типам мест приготовления»: the act of realization writes off each sold
--    dish's goods from the store the department assigns to the dish's cooking place type
--    (bo_nomenclature_items.cooking_place_id, refs kind cooking_place of 084). A dish without a
--    cooking place type, or a type without a rule, leaves the main store (bo_stores.is_default).
-- 2. At the close of the day iiko does not put staff meals, marketing and the dishes removed after
--    the kitchen started into the act of realization: it posts an automatic «Акт списания» per
--    account (6.06 staff_meal, marketing, 5.07 dish_removal) and store. So an auto document may now
--    be a `writeoff` with one of these three accounts; `sales` stays automatic only.
--
-- Read and written by the API role (infra/staging/backoffice-nomenclature-grants.mjs: SELECT with
-- `on`, also INSERT, UPDATE and DELETE of the rules with `write`), BACKOFFICE_CALCULATOR_ENABLED.

-- The store of a cooking place type at a branch (iiko: the store settings of the department).
-- place_id is a bo_nomenclature_refs id of kind cooking_place of the branch's organization
-- (checked by the command store_place_rules_save). No row = the main store.
CREATE TABLE bo_store_place_rules (
 branch_id uuid NOT NULL,
 organization_id uuid NOT NULL,
 place_id uuid NOT NULL,
 store_id uuid NOT NULL,
 updated_by uuid NULL,
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(branch_id,place_id),
 FOREIGN KEY(branch_id,organization_id) REFERENCES branches(id,organization_id),
 FOREIGN KEY(branch_id,store_id) REFERENCES bo_stores(branch_id,id)
);

-- 090 had CHECK((document_type='sales') = (source='auto')), unnamed. PostgreSQL names the unnamed
-- table CHECKs of a CREATE TABLE <table>_check, _check1, ... in the order they are written, so on
-- every database 090 created it is bo_store_documents_check3. It is found here by its exact
-- definition (never by a guess of the name) and exactly one must exist, otherwise the migration
-- stops before any change.
DO $bo091$
DECLARE
 found text[];
BEGIN
 SELECT array_agg(conname ORDER BY conname) INTO found FROM pg_constraint
  WHERE conrelid='bo_store_documents'::regclass AND contype='c'
    AND pg_get_constraintdef(oid)='CHECK (((document_type = ''sales''::text) = (source = ''auto''::text)))';
 IF coalesce(array_length(found,1),0)<>1 THEN
  RAISE EXCEPTION 'bo_store_documents: the sales/auto check of 090 not found exactly once: %', found;
 END IF;
 EXECUTE format('ALTER TABLE bo_store_documents DROP CONSTRAINT %I',found[1]);
END
$bo091$;
-- A sales act is always automatic; an automatic document is a sales act or one of the three
-- automatic write-offs of the day.
ALTER TABLE bo_store_documents ADD CONSTRAINT bo_store_documents_auto_source_check CHECK(
 (document_type<>'sales' OR source='auto') AND
 (source<>'auto' OR document_type='sales' OR
  (document_type='writeoff' AND account IN ('staff_meal','marketing','dish_removal'))));

-- One automatic document per store, day, type and account (090: per store and day).
DROP INDEX bo_store_documents_auto_idx;
CREATE UNIQUE INDEX bo_store_documents_auto_idx
 ON bo_store_documents(branch_id,store_id,source_day,document_type,account) WHERE source='auto';
