-- Wolt, the third aggregator (owner 05.12.2026; docs/operations/backoffice-wolt.md «Точка 034»):
-- the cashier enters a Wolt order exactly as a Glovo one, channel 'wolt' paid only by
-- 'aggregator_wolt' (aggregator_attested, revenue, alone, takeaway, order number required). Every
-- CHECK and rule of 026/027/028 that names Glovo names Wolt too; nothing else changes for the
-- existing channels, methods and rows. The new method row of every branch starts DISABLED (as a
-- new payment type in iiko): until the owner switches it on (scripts/pos-sales-setup.mjs or a
-- register settings version of the back office) the cash desk offers no Wolt and refuses a Wolt
-- payment. No new relation, column or privilege: the runtime reads the row with its table SELECT,
-- the menu-sync worker switches it with its existing rights (register settings schema 3).
-- Enum lists below copy packages/contracts/src/cutover-enums.ts verbatim.

-- 1. Channel and payment method lists --------------------------------------------------------
ALTER TABLE pos_sales DROP CONSTRAINT pos_sales_sales_channel_check;
ALTER TABLE pos_sales ADD CONSTRAINT pos_sales_sales_channel_check
  CHECK(sales_channel IN ('hall','yandex_eda','glovo','wolt'));
ALTER TABLE pos_sale_tenders DROP CONSTRAINT pos_sale_tenders_method_check;
ALTER TABLE pos_sale_tenders ADD CONSTRAINT pos_sale_tenders_method_check
  CHECK(method IN ('cash','kaspi_terminal','aggregator_yandex_eda','aggregator_glovo','staff_meal',
    'marketing','kaspi_manual','chocofood','aggregator_wolt'));
ALTER TABLE pos_sale_tenders DROP CONSTRAINT pos_sale_tenders_check;
ALTER TABLE pos_sale_tenders ADD CONSTRAINT pos_sale_tenders_check
  CHECK(confirmation = CASE WHEN method='cash' THEN 'drawer'
    WHEN method IN ('kaspi_terminal','kaspi_manual') THEN 'cashier_attested'
    WHEN method IN ('aggregator_yandex_eda','aggregator_glovo','chocofood','aggregator_wolt') THEN 'aggregator_attested'
    ELSE 'manager_approved' END);
ALTER TABLE pos_refund_tenders DROP CONSTRAINT pos_refund_tenders_method_check;
ALTER TABLE pos_refund_tenders ADD CONSTRAINT pos_refund_tenders_method_check
  CHECK(method IN ('cash','kaspi_terminal','aggregator_yandex_eda','aggregator_glovo','staff_meal',
    'marketing','kaspi_manual','chocofood','aggregator_wolt'));
ALTER TABLE pos_payment_methods DROP CONSTRAINT pos_payment_methods_code_check;
ALTER TABLE pos_payment_methods ADD CONSTRAINT pos_payment_methods_code_check
  CHECK(code IN ('cash','kaspi_terminal','aggregator_yandex_eda','aggregator_glovo','staff_meal',
    'marketing','kaspi_manual','chocofood','aggregator_wolt'));
-- The operator history (028 list with desk_number): switching Wolt on and off is audited like
-- every other method (the 028 CASE CHECK already covers a method subject in its ELSE branch).
ALTER TABLE pos_sales_setting_changes DROP CONSTRAINT pos_sales_setting_changes_subject_check;
ALTER TABLE pos_sales_setting_changes ADD CONSTRAINT pos_sales_setting_changes_subject_check
  CHECK(subject IN ('pos_service_mode','cash','kaspi_terminal','aggregator_yandex_eda',
    'aggregator_glovo','staff_meal','marketing','kaspi_manual','chocofood','desk_number',
    'aggregator_wolt'));

-- Register settings schema 3 (cloud 096): schema 2 with the nine methods, Wolt included. The
-- cloud sends it only to an edge whose ledger has this file; schema 1 and 2 keep the eight.
ALTER TABLE register_settings_snapshots DROP CONSTRAINT register_settings_snapshots_schema_version_check;
ALTER TABLE register_settings_snapshots ADD CONSTRAINT register_settings_snapshots_schema_version_check
  CHECK (schema_version IN (1, 2, 3) AND payload->'schema_version' = to_jsonb(schema_version));

-- 2. Kitchen courier desk (027): a Wolt courier hands over and reports like a Glovo one ----------
ALTER TABLE delivery_handovers DROP CONSTRAINT delivery_handovers_provider_check;
ALTER TABLE delivery_handovers ADD CONSTRAINT delivery_handovers_provider_check
  CHECK (provider IN ('yandex_eda', 'glovo', 'wolt'));
ALTER TABLE courier_incidents DROP CONSTRAINT courier_incidents_provider_check;
ALTER TABLE courier_incidents ADD CONSTRAINT courier_incidents_provider_check
  CHECK (provider IN ('yandex_eda', 'glovo', 'other', 'wolt'));

-- 3. The method row: seeded for new branches and added DISABLED to every existing one -----------
-- Same policy as aggregator_glovo: no approval, never in a mix, no fiscal receipt. Every branch
-- gets it, so a register settings version that lists aggregator_wolt finds its row.
CREATE OR REPLACE FUNCTION pos_payment_method_seed(p_branch uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO pos_payment_methods(branch_id,code,requires_approval,allow_in_mix,fiscal_policy)
  SELECT p_branch,m.code,m.code IN ('staff_meal','marketing'),m.code IN ('cash','kaspi_terminal','kaspi_manual'),
    CASE WHEN m.code IN ('cash','kaspi_terminal','kaspi_manual') THEN 'manual_webkassa' ELSE 'not_required' END
  FROM unnest(ARRAY['cash','kaspi_terminal','aggregator_yandex_eda','aggregator_glovo','staff_meal',
    'marketing','kaspi_manual','chocofood','aggregator_wolt']) m(code)
  ON CONFLICT DO NOTHING;
END $$;
INSERT INTO pos_payment_methods(branch_id,code,enabled,requires_approval,allow_in_mix,fiscal_policy)
SELECT id,'aggregator_wolt',false,false,false,'not_required' FROM branch_config ORDER BY id;

-- 4. Completeness of a sale (026 section 7), recreated identically except that a hall order is
-- never paid by aggregator_wolt either. A Wolt order takes only aggregator_wolt through the
-- existing 'aggregator_'||sales_channel rule.
CREATE OR REPLACE FUNCTION pos_sale_assert_complete(p_order uuid, p_branch uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE s pos_sales%ROWTYPE; o local_orders%ROWTYPE; quote jsonb; parts integer; paid numeric;
  cash numeric; cash_parts integer; methods text[];
BEGIN
  SELECT * INTO s FROM pos_sales WHERE order_id=p_order AND branch_id=p_branch;
  SELECT * INTO o FROM local_orders WHERE id=p_order AND branch_id=p_branch;
  IF s.order_id IS NULL OR o.id IS NULL OR o.execution_mode<>'pos_sale' THEN
    RAISE EXCEPTION 'POS sale requires its sale record' USING ERRCODE='23514';
  END IF;
  SELECT snapshot INTO quote FROM checkout_quotes WHERE id=o.quote_id AND branch_id=p_branch;
  SELECT count(*),coalesce(sum(amount_minor::numeric),0),
      coalesce(sum(amount_minor::numeric) FILTER(WHERE method='cash'),0),
      count(*) FILTER(WHERE method='cash'),coalesce(array_agg(method ORDER BY method),ARRAY[]::text[])
    INTO parts,paid,cash,cash_parts,methods FROM pos_sale_tenders WHERE order_id=p_order AND branch_id=p_branch;
  IF parts NOT BETWEEN 1 AND 2 OR paid<>s.total_minor OR s.total_minor<>o.total_minor THEN
    RAISE EXCEPTION 'POS sale tenders must equal the order total' USING ERRCODE='23514';
  END IF;
  IF parts=2 AND (cash_parts>1 OR NOT methods<@ARRAY['cash','kaspi_terminal','kaspi_manual']) THEN
    RAISE EXCEPTION 'Invalid mixed POS payment' USING ERRCODE='23514';
  END IF;
  IF s.sales_channel IS DISTINCT FROM coalesce(quote->>'sales_channel','hall')
    OR (s.sales_channel<>'hall' AND (methods<>ARRAY['aggregator_'||s.sales_channel]
      OR quote->>'service_mode'<>'takeaway'))
    OR (s.sales_channel='hall' AND methods&&ARRAY['aggregator_yandex_eda','aggregator_glovo','aggregator_wolt'])
    OR (s.external_order_ref IS NOT NULL) <> (s.sales_channel<>'hall' OR 'chocofood'=ANY(methods)) THEN
    RAISE EXCEPTION 'Invalid POS sale channel, method or order number' USING ERRCODE='23514';
  END IF;
  IF s.revenue_kind <> (CASE WHEN methods=ARRAY['staff_meal'] THEN 'staff_meal'
      WHEN methods=ARRAY['marketing'] THEN 'marketing' ELSE 'revenue' END)
    OR (s.revenue_kind<>'revenue' AND (s.approval_id IS NULL
      OR NOT pos_approval_consumed(s.approval_id,p_branch,s.terminal_id,s.revenue_kind)))
    OR (s.revenue_kind='staff_meal' AND s.beneficiary IS NULL)
    OR (s.revenue_kind='marketing' AND s.reason IS NULL) THEN
    RAISE EXCEPTION 'Staff meal and marketing require their approval and details' USING ERRCODE='23514';
  END IF;
  IF (cash_parts=1) <> (s.cash_tendered_minor IS NOT NULL)
    OR (cash_parts=1 AND (s.cash_tendered_minor<cash OR s.change_minor<>s.cash_tendered_minor-cash)) THEN
    RAISE EXCEPTION 'Invalid cash tender or change' USING ERRCODE='23514';
  END IF;
  IF EXISTS(SELECT 1 FROM unnest(methods) m(code) WHERE NOT EXISTS(SELECT 1 FROM pos_payment_methods p
      WHERE p.branch_id=p_branch AND p.code=m.code AND p.enabled)) THEN
    RAISE EXCEPTION 'POS payment method is disabled' USING ERRCODE='23514';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM pos_fiscal_receipts WHERE order_id=p_order AND branch_id=p_branch AND kind='sale') THEN
    RAISE EXCEPTION 'POS sale requires its fiscal record' USING ERRCODE='23514';
  END IF;
END $$;
