-- «Администрирование», slice 3 «Настройки точки» (owner 05.12.2026; docs/operations/
-- backoffice-admin.md «Срез 3», contract packages/contracts/src/register-settings.ts schema 4): as
-- the iiko «Администрирование -> Настройки», the owner keeps the settings of a point in the back
-- office: the address in Kazakh and Russian, the phone, the opening hours per weekday, the start
-- of the business day (00:00-06:00, step 30 minutes) and the receipt texts (thanks and the bottom
-- line, Kazakh and Russian, at most two lines of 48 characters per language). The legal entity,
-- the BIN, the code, the name and the time zone stay where they are (001) and change only by the
-- operator.
--
-- Decisions:
-- 1. bo_branch_settings: append-only versions per point (the version only grows, allocated under
--    the branch lock of the back-office command), never changed or deleted; the newest version is
--    in force. Each row names who saved it, when and why (the reason is also in bo_audit).
-- 2. The receipt texts and the address travel to the cash desk in the register settings versions
--    (092): schema 4 is schema 3 plus `receipt`. bo_register_settings takes schema 4 (9 payment
--    methods with aggregator_wolt like schema 3, a `receipt` object exactly in schema 4); its
--    CHECKs of 096 are replaced by name (096 created them) and widened only: every stored row
--    satisfies the new CHECKs unchanged.
-- 3. The right admin.settings («Настройки точки») joins only the ready role «Владелец» (packages/
--    backoffice-core roles.ts; a unit test keeps this copy equal). Its guard of 100 is switched off
--    for exactly this update and on again, and the revision moves from 2 (101) to 3.
--
-- Read and written by the API role only after `branch-settings-owner.mjs deploy-102` (or
-- `grants on`): SELECT and INSERT on bo_branch_settings (infra/staging/branch-settings-grants.mjs).

-- 1. One line of the receipt: 1-48 characters, trimmed, no control characters; two at most.
CREATE FUNCTION bo_branch_receipt_lines_ok(lines text[]) RETURNS boolean
 LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
 SELECT coalesce(array_ndims(lines),1)=1 AND cardinality(lines)<=2
  AND coalesce(bool_and(l IS NOT NULL AND length(l) BETWEEN 1 AND 48 AND l=btrim(l)
   AND l !~ '[[:cntrl:]]'),true)
 FROM unnest(lines) l
$$;

-- 2. The versions of the settings of a point (decision 1).
CREATE TABLE bo_branch_settings (
 id uuid PRIMARY KEY,
 branch_id uuid NOT NULL,
 organization_id uuid NOT NULL,
 version integer NOT NULL CHECK(version BETWEEN 1 AND 2147483647),
 address_kk text CHECK(length(address_kk) BETWEEN 1 AND 200 AND address_kk=btrim(address_kk)
  AND address_kk !~ '[[:cntrl:]]'),
 address_ru text CHECK(length(address_ru) BETWEEN 1 AND 200 AND address_ru=btrim(address_ru)
  AND address_ru !~ '[[:cntrl:]]'),
 phone text CHECK(phone ~ '^\+7[0-9]{10}$'),
 -- Monday first: seven entries, each null (a day off) or {"open":"HH:MM","close":"HH:MM"}.
 opening_hours jsonb NOT NULL CHECK(jsonb_typeof(opening_hours)='array'
  AND jsonb_array_length(opening_hours)=7),
 -- Minutes after Almaty midnight where the business day starts: 00:00-06:00, step 30.
 business_day_start integer NOT NULL DEFAULT 0
  CHECK(business_day_start BETWEEN 0 AND 360 AND business_day_start%30=0),
 receipt_thanks_kk text[] NOT NULL DEFAULT '{}' CHECK(bo_branch_receipt_lines_ok(receipt_thanks_kk)),
 receipt_thanks_ru text[] NOT NULL DEFAULT '{}' CHECK(bo_branch_receipt_lines_ok(receipt_thanks_ru)),
 receipt_footer_kk text[] NOT NULL DEFAULT '{}' CHECK(bo_branch_receipt_lines_ok(receipt_footer_kk)),
 receipt_footer_ru text[] NOT NULL DEFAULT '{}' CHECK(bo_branch_receipt_lines_ok(receipt_footer_ru)),
 reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 3 AND 500),
 actor_id uuid NOT NULL REFERENCES catalog_managers(id),
 request_id uuid NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY(branch_id,organization_id) REFERENCES branches(id,organization_id),
 UNIQUE(branch_id,version),
 -- Both languages or neither (the owner rule: Kazakh first, Russian second).
 CHECK((address_kk IS NULL)=(address_ru IS NULL)),
 CHECK((cardinality(receipt_thanks_kk)=0)=(cardinality(receipt_thanks_ru)=0)),
 CHECK((cardinality(receipt_footer_kk)=0)=(cardinality(receipt_footer_ru)=0))
);
CREATE TRIGGER bo_branch_settings_immutable BEFORE UPDATE OR DELETE ON bo_branch_settings
 FOR EACH ROW EXECUTE FUNCTION commerce_immutable();

-- 3. bo_register_settings takes schema 4 (decision 2): the CHECKs of 096, by their names.
ALTER TABLE bo_register_settings DROP CONSTRAINT bo_register_settings_schema_096_check;
ALTER TABLE bo_register_settings ADD CONSTRAINT bo_register_settings_schema_102_check
 CHECK(schema_version IN (1,2,3,4));
ALTER TABLE bo_register_settings DROP CONSTRAINT bo_register_settings_payload_096_check;
ALTER TABLE bo_register_settings ADD CONSTRAINT bo_register_settings_payload_102_check
 CHECK(payload->>'settings_id'=id::text AND payload->>'branch_id'=branch_id::text
  AND (payload->>'version')::integer=version AND (payload->>'schema_version')::integer=schema_version
  AND jsonb_typeof(payload->'payment_types')='array'
  AND jsonb_array_length(payload->'payment_types')=CASE WHEN schema_version>=3 THEN 9 ELSE 8 END
  AND (payload->'payment_types' @> '[{"code":"aggregator_wolt"}]')=(schema_version>=3)
  AND jsonb_typeof(payload->'removal_reasons')='array'
  AND jsonb_array_length(payload->'removal_reasons') BETWEEN 1 AND 50
  AND jsonb_typeof(payload->'cash_types')='array' AND jsonb_array_length(payload->'cash_types')<=50
  AND (schema_version=4)=coalesce(jsonb_typeof(payload->'receipt')='object',false));
ALTER TABLE bo_register_settings DROP CONSTRAINT bo_register_settings_checksum_v1_096_check;
ALTER TABLE bo_register_settings ADD CONSTRAINT bo_register_settings_checksum_v1_102_check
 CHECK(checksum_v1 ~ '^[a-f0-9]{64}$' AND (schema_version IN (2,3,4) OR checksum_v1=checksum));

-- 4. «Владелец» with admin.settings (decision 3): the rights of roles.ts on 05.12.2026.
ALTER TABLE bo_roles DISABLE TRIGGER bo_roles_guard;
UPDATE bo_roles SET revision=3,updated_at=clock_timestamp(),permissions=ARRAY[
 'reports.read','finance.read','finance.write','reconciliation.read','reconciliation.write',
 'workforce.read','workforce.write','records.write','devices.write','restore_reviews.write',
 'stops.write','orders.cancel','orders.refund','stock.receipt','stock.waste','stock.count',
 'stock.production','stock.reverse','menu_links.write','menu_links.approve','stock.settings',
 'consumption.write','manager_shifts.write','manager_shifts.template','staff.positions',
 'discounts.write','stock_records.write','nomenclature.write','charts.write','charts.write_past',
 'store_docs.write','store_docs.write_past','register.settings','cash_shifts.accept','staff.pin',
 'audit.read','suppliers.write','supply.write','supply.close','staff.assign',
 'staff.assign_override','admin.users','admin.settings']
 WHERE id='b0000100-0000-4000-8000-000000000001' AND system AND revision=2;
ALTER TABLE bo_roles ENABLE TRIGGER bo_roles_guard;
DO $bo102roles$
BEGIN
 IF (SELECT count(*) FROM bo_roles WHERE 'admin.settings'=ANY(permissions))<>1
  OR NOT EXISTS(SELECT 1 FROM bo_roles WHERE id='b0000100-0000-4000-8000-000000000001'
   AND system AND revision=3 AND 'admin.settings'=ANY(permissions))
 THEN
  RAISE EXCEPTION 'bo_roles: the ready role «Владелец» of 101 not found as seeded';
 END IF;
END
$bo102roles$;
