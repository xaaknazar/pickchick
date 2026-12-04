-- POS discounts («Скидки на кассе», stage 4, owner 04.12.2026;
-- docs/operations/backoffice-pos-discounts.md). Register settings schema 2 is schema 1 plus the
-- live discounts of the point: the menu-sync worker stores it in the same snapshot table, so only
-- the schema pin of 031 widens and the order cashier report keeps the line discounts (below).
-- Nothing else in older tables changes; a quote carries its applied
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
-- The cashier report of an order (016) copies the quote lines; a discounted line also carries its
-- discount_minor, so the cloud checks the lines net of their discounts against the order total.
-- Same signature, owner and grants; a line without a discount is copied exactly as before.
CREATE OR REPLACE FUNCTION append_cashier_order_report(target uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
 INSERT INTO cashier_report_outbox(branch_id,kind,entity_id,payload)
 SELECT o.branch_id,'order',o.id,jsonb_build_object(
 'order_id',o.id,'cash_shift_id',o.cash_shift_id,'created_at',o.created_at,'total_minor',o.total_minor::text,
 'state',o.state,'version',o.version,'execution_mode',o.execution_mode,
 'kitchen_state',r.state,'display_number',r.display_number::text,
 'lines',(SELECT jsonb_agg(jsonb_build_object('variant_id',l->'variant_id','name',l->'name','quantity',l->'quantity','unit_price_minor',l->'unit_price_minor','total_minor',l->'total_minor')
   || CASE WHEN l ? 'discount_minor' THEN jsonb_build_object('discount_minor',l->'discount_minor') ELSE '{}'::jsonb END)
   FROM jsonb_array_elements(q.snapshot->'lines') l))
 FROM local_orders o JOIN checkout_quotes q ON q.id=o.quote_id AND q.branch_id=o.branch_id
 LEFT JOIN fulfillment_reservations r ON r.local_order_id=o.id AND r.branch_id=o.branch_id WHERE o.id=target;
END $$;
