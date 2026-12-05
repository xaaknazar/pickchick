-- «Wolt на кассе» (stage «Доставка», owner 05.12.2026; docs/operations/backoffice-wolt.md,
-- contracts cutover-enums.ts, pos-sales.ts and register-settings.ts schema 3): Wolt is the third
-- aggregator, in everything like Glovo. The cashier sale projections (073) take the channel `wolt`
-- and the tender `aggregator_wolt`, and the register settings versions (092/094) may be schema 3
-- (schema 2 with the ninth payment method `aggregator_wolt`). Widening only: every stored row
-- satisfies the new CHECKs unchanged, no row is written, no grant changes.
--
-- Each replaced CHECK is found by what it is (a CHECK of that table on that column alone that
-- lists the Glovo value, or the 092 table CHECK on payment_types), never by a guess of its name,
-- and exactly one must exist, otherwise the migration stops before any change.
DO $bo096$
DECLARE
 target record;
 found text[];
BEGIN
 FOR target IN SELECT * FROM (VALUES
   ('cloud_pos_sales','sales_channel','''glovo'''),
   ('cloud_pos_tenders','method','''aggregator_glovo'''),
   ('cloud_pos_refund_tenders','method','''aggregator_glovo''')) t(rel,col,needle)
 LOOP
  SELECT array_agg(c.conname ORDER BY c.conname) INTO found FROM pg_constraint c
   WHERE c.conrelid=target.rel::regclass AND c.contype='c'
     AND c.conkey=ARRAY[(SELECT a.attnum FROM pg_attribute a
       WHERE a.attrelid=target.rel::regclass AND a.attname=target.col)]
     AND pg_get_constraintdef(c.oid) LIKE '%'||target.needle||'%';
  IF coalesce(array_length(found,1),0)<>1 THEN
   RAISE EXCEPTION '%.%: the check of 073 not found exactly once: %', target.rel, target.col, found;
  END IF;
  EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I',target.rel,found[1]);
 END LOOP;

 SELECT array_agg(c.conname ORDER BY c.conname) INTO found FROM pg_constraint c
  WHERE c.conrelid='bo_register_settings'::regclass AND c.contype='c'
    AND pg_get_constraintdef(c.oid) LIKE '%''payment_types''%';
 IF coalesce(array_length(found,1),0)<>1 THEN
  RAISE EXCEPTION 'bo_register_settings: the payload check of 092 not found exactly once: %', found;
 END IF;
 EXECUTE format('ALTER TABLE bo_register_settings DROP CONSTRAINT %I',found[1]);
END
$bo096$;

-- 1. The cashier sales of Wolt (073): channel, sale tenders and refund tenders.
ALTER TABLE cloud_pos_sales ADD CONSTRAINT cloud_pos_sales_sales_channel_096_check
 CHECK(sales_channel IN ('hall','yandex_eda','glovo','wolt'));
ALTER TABLE cloud_pos_tenders ADD CONSTRAINT cloud_pos_tenders_method_096_check
 CHECK(method IN ('cash','kaspi_terminal','aggregator_yandex_eda','aggregator_glovo',
   'aggregator_wolt','staff_meal','marketing','kaspi_manual','chocofood'));
ALTER TABLE cloud_pos_refund_tenders ADD CONSTRAINT cloud_pos_refund_tenders_method_096_check
 CHECK(method IN ('cash','kaspi_terminal','aggregator_yandex_eda','aggregator_glovo',
   'aggregator_wolt','staff_meal','marketing','kaspi_manual','chocofood'));

-- 2. Register settings: schema 1 and 2 keep exactly the eight methods of 092 (never
-- aggregator_wolt: installed edges parse them strictly), schema 3 has all nine. The rest of the 092
-- payload CHECK is unchanged.
ALTER TABLE bo_register_settings ADD CONSTRAINT bo_register_settings_payload_096_check
 CHECK(payload->>'settings_id'=id::text AND payload->>'branch_id'=branch_id::text
  AND (payload->>'version')::integer=version AND (payload->>'schema_version')::integer=schema_version
  AND jsonb_typeof(payload->'payment_types')='array'
  AND jsonb_array_length(payload->'payment_types')=CASE WHEN schema_version=3 THEN 9 ELSE 8 END
  AND (payload->'payment_types' @> '[{"code":"aggregator_wolt"}]')=(schema_version=3)
  AND jsonb_typeof(payload->'removal_reasons')='array'
  AND jsonb_array_length(payload->'removal_reasons') BETWEEN 1 AND 50
  AND jsonb_typeof(payload->'cash_types')='array' AND jsonb_array_length(payload->'cash_types')<=50);
-- 094 named its own CHECKs: schema 3 is schema 2 plus the ninth method (discounts as in schema 2,
-- checksum_v1 the SHA-256 of its schema 1 form, which differs from checksum).
ALTER TABLE bo_register_settings DROP CONSTRAINT bo_register_settings_schema_094_check;
ALTER TABLE bo_register_settings ADD CONSTRAINT bo_register_settings_schema_096_check
 CHECK(schema_version IN (1,2,3));
ALTER TABLE bo_register_settings DROP CONSTRAINT bo_register_settings_checksum_v1_check;
ALTER TABLE bo_register_settings ADD CONSTRAINT bo_register_settings_checksum_v1_096_check
 CHECK(checksum_v1 ~ '^[a-f0-9]{64}$' AND (schema_version IN (2,3) OR checksum_v1=checksum));
