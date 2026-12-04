-- POS discounts («Скидки на кассе», stage 4, owner 04.12.2026;
-- docs/operations/backoffice-pos-discounts.md). Register settings schema 2 is schema 1 plus the
-- live discounts of the point: the menu-sync worker stores it in the same snapshot table, so only
-- the schema pin of 031 widens. Nothing else in older tables changes; a quote carries its applied
-- discounts in its own snapshot (checkout_quotes.snapshot, as every other priced field).
DO $$ DECLARE c record;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid = 'register_settings_snapshots'::regclass
      AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%schema_version%' LOOP
    EXECUTE format('ALTER TABLE register_settings_snapshots DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;
ALTER TABLE register_settings_snapshots ADD CONSTRAINT register_settings_snapshots_schema_version_check
  CHECK (schema_version IN (1, 2) AND payload->'schema_version' = to_jsonb(schema_version));
