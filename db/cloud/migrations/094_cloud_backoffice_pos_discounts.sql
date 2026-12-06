-- «Скидки на кассе» (stage 4 «Касса и зал», owner 04.12.2026; docs/operations/
-- backoffice-pos-discounts.md, contracts packages/contracts/src/pos-discounts.ts and
-- register-settings.ts schema 2): discounts of the back office (075 bo_discounts) reach the cashier
-- edge inside the register settings versions (092), and the cashier sales that carry them are
-- projected with the discounts they applied. Additive only: existing rows keep their meaning.
--
-- Read and written by the API role only after `register-settings-owner.mjs grants on|write`
-- (infra/staging/register-settings-grants.mjs; the 092 relations, and SELECT/INSERT of
-- cloud_pos_sale_discounts).

-- 1. bo_discounts: «Сумму вводит кассир» (open_amount: neither percent_bp nor value_minor, which
-- the table CHECK of 075 already says for any kind that is not percent or amount), «Название в
-- чеке» and «Минимальная сумма заказа». The kind CHECK of 075 is found by what it is (a CHECK of
-- this table on kind alone that lists 'percent' and 'amount'), never by a guess of its name, and
-- exactly one must exist, otherwise the migration stops before any change.
DO $bo094$
DECLARE
 found text[];
BEGIN
 SELECT array_agg(c.conname ORDER BY c.conname) INTO found FROM pg_constraint c
  WHERE c.conrelid='bo_discounts'::regclass AND c.contype='c'
    AND c.conkey=ARRAY[(SELECT a.attnum FROM pg_attribute a
      WHERE a.attrelid='bo_discounts'::regclass AND a.attname='kind')]
    AND pg_get_constraintdef(c.oid) LIKE '%''percent''%'
    AND pg_get_constraintdef(c.oid) LIKE '%''amount''%';
 IF coalesce(array_length(found,1),0)<>1 THEN
  RAISE EXCEPTION 'bo_discounts: the kind check of 075 not found exactly once: %', found;
 END IF;
 EXECUTE format('ALTER TABLE bo_discounts DROP CONSTRAINT %I',found[1]);
END
$bo094$;
ALTER TABLE bo_discounts ADD CONSTRAINT bo_discounts_kind_094_check
 CHECK(kind IN ('percent','amount','open_amount'));
ALTER TABLE bo_discounts ADD COLUMN receipt_name text NULL
 CHECK(receipt_name=btrim(receipt_name) AND length(receipt_name) BETWEEN 1 AND 40
   AND receipt_name !~ '[[:cntrl:]]');
ALTER TABLE bo_discounts ADD COLUMN min_order_minor bigint NULL
 CHECK(min_order_minor>0 AND min_order_minor%100=0);

-- 2. bo_register_settings: schema 2 = schema 1 plus `discounts` (at most 50, the live discounts of
-- the branch when the version was made). checksum stays the SHA-256 of the stored payload;
-- checksum_v1 is the SHA-256 of the schema 1 form of the same version (without `discounts`,
-- schema_version 1) that an edge without `accepts` (031) receives. For a schema 1 version both are
-- the same. The 092 schema CHECK is found by definition as above.
DO $bo094s$
DECLARE
 found text[];
BEGIN
 SELECT array_agg(c.conname ORDER BY c.conname) INTO found FROM pg_constraint c
  WHERE c.conrelid='bo_register_settings'::regclass AND c.contype='c'
    AND c.conkey=ARRAY[(SELECT a.attnum FROM pg_attribute a
      WHERE a.attrelid='bo_register_settings'::regclass AND a.attname='schema_version')];
 IF coalesce(array_length(found,1),0)<>1 THEN
  RAISE EXCEPTION 'bo_register_settings: the schema check of 092 not found exactly once: %', found;
 END IF;
 EXECUTE format('ALTER TABLE bo_register_settings DROP CONSTRAINT %I',found[1]);
END
$bo094s$;
ALTER TABLE bo_register_settings ADD CONSTRAINT bo_register_settings_schema_094_check
 CHECK(schema_version IN (1,2));
ALTER TABLE bo_register_settings ADD CONSTRAINT bo_register_settings_discounts_094_check
 CHECK(CASE schema_version
   WHEN 1 THEN NOT payload ? 'discounts'
   ELSE coalesce(jsonb_typeof(payload->'discounts')='array'
     AND jsonb_array_length(payload->'discounts')<=50,false) END);
-- The versions are immutable (092 trigger). The column is filled for the existing rows (all of
-- them schema 1, so checksum_v1 = checksum) with the trigger off for this one statement inside
-- the migration transaction; afterwards nothing of a version changes again, the new column
-- included.
ALTER TABLE bo_register_settings ADD COLUMN checksum_v1 text;
ALTER TABLE bo_register_settings DISABLE TRIGGER bo_register_settings_immutable;
UPDATE bo_register_settings SET checksum_v1=checksum;
ALTER TABLE bo_register_settings ENABLE TRIGGER bo_register_settings_immutable;
ALTER TABLE bo_register_settings ALTER COLUMN checksum_v1 SET NOT NULL;
ALTER TABLE bo_register_settings ADD CONSTRAINT bo_register_settings_checksum_v1_check
 CHECK(checksum_v1 ~ '^[a-f0-9]{64}$' AND (schema_version=2 OR checksum_v1=checksum));
-- An API of 092 that still inserts schema 1 versions without the column keeps working.
CREATE FUNCTION bo_register_settings_checksum_v1() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.checksum_v1 IS NULL AND NEW.schema_version=1 THEN NEW.checksum_v1:=NEW.checksum; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER bo_register_settings_checksum_v1 BEFORE INSERT ON bo_register_settings
 FOR EACH ROW EXECUTE FUNCTION bo_register_settings_checksum_v1();

-- 3. The discounts a cashier sale applied (QuoteSchema.discounts of the sale event, edge 032), in
-- the cashier's order. Written by the posSales receiver in the transaction of the sale, never
-- changed. Their sum is the sale's discount_minor: checked by the receiver and again at COMMIT by
-- the deferred triggers below (a sale with a discount has its rows, the rows add up to it).
CREATE TABLE cloud_pos_sale_discounts (
 sale_id uuid NOT NULL,
 branch_id uuid NOT NULL,
 position smallint NOT NULL CHECK(position BETWEEN 1 AND 5),
 discount_id uuid NOT NULL,
 revision integer NOT NULL CHECK(revision BETWEEN 1 AND 2147483647),
 name text NOT NULL CHECK(name=btrim(name) AND length(name) BETWEEN 1 AND 80),
 receipt_name text CHECK(receipt_name=btrim(receipt_name) AND length(receipt_name) BETWEEN 1 AND 40),
 kind text NOT NULL CHECK(kind IN ('percent','amount','open_amount')),
 amount_minor bigint NOT NULL CHECK(amount_minor>0 AND amount_minor%100=0),
 received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(sale_id,discount_id),
 UNIQUE(sale_id,position),
 FOREIGN KEY(sale_id,branch_id) REFERENCES cloud_pos_sales(order_id,branch_id)
);
CREATE INDEX cloud_pos_sale_discounts_branch_idx ON cloud_pos_sale_discounts(branch_id,sale_id);
CREATE TRIGGER cloud_pos_sale_discounts_immutable BEFORE UPDATE OR DELETE ON cloud_pos_sale_discounts
 FOR EACH ROW EXECUTE FUNCTION reject_cloud_pos_sales_mutation();
CREATE FUNCTION cloud_pos_sale_discounts_sum() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
 sale uuid;
BEGIN
 IF TG_TABLE_NAME='cloud_pos_sales' THEN sale:=NEW.order_id; ELSE sale:=NEW.sale_id; END IF;
 IF (SELECT s.discount_minor FROM cloud_pos_sales s WHERE s.order_id=sale)
    IS DISTINCT FROM (SELECT coalesce(sum(d.amount_minor),0) FROM cloud_pos_sale_discounts d WHERE d.sale_id=sale) THEN
  RAISE EXCEPTION 'POS sale discounts do not add up to its discount' USING ERRCODE='23514';
 END IF;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER cloud_pos_sale_discounts_sum AFTER INSERT ON cloud_pos_sale_discounts
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION cloud_pos_sale_discounts_sum();
CREATE CONSTRAINT TRIGGER cloud_pos_sales_discounts_sum AFTER INSERT ON cloud_pos_sales
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.discount_minor>0)
 EXECUTE FUNCTION cloud_pos_sale_discounts_sum();
