-- «Персонал», slice 3 (owner 05.12.2026; docs/operations/backoffice-staff.md «Срез 3»): pay by
-- position, staff meals and payments, as in iiko. Three new kinds of workforce records (052/057):
--
-- - pay_scheme: the pay of a position from a date (hourly, per approved worked day, or a monthly
--   salary in proportion to approved hours against the norm) and its staff meal rule. It belongs
--   to a position code of the branch list, not to a person: employee_id is NULL.
-- - payment: an advance or a salary payment to a person (cash or bank). An erroneous one is voided
--   with a reason, never deleted. No cash flow or expense is made here (a later accounting step).
-- - meal_match: for a month, the «Кому» text of the staff meal sales of the cash desk (073
--   cloud_pos_sales revenue_kind 'staff_meal', beneficiary) matched by hand to a person, or with
--   employee_id NULL «не удерживать».
--
-- Decisions:
-- 1. The kind CHECK of 057 is found by what it is (the CHECK of bo_workforce_records on column kind
--    alone that lists 'payroll'), as 096 and 098 do, and exactly one must exist, otherwise the
--    migration stops before any change. The new CHECK keeps every existing kind.
-- 2. employee_id: NULL exactly for a pay scheme, NULL or a card for a meal match, a card for every
--    other kind (as before). The foreign key of 052 stays and skips a NULL employee_id.
-- 3. Nothing else changes: no new table, no new right. The API role already writes these records
--    (workforce-grants.mjs) and already reads cloud_pos_sales and cloud_pos_refunds when the posSales
--    receiver or the sales report is on (pos-sales-grants.mjs); without that read the time sheet
--    simply shows no staff meals. The API finds 099 by the name of its kind CHECK.
--
-- Applied by `workforce-pay-owner.mjs deploy-099` (strict ledger, one transaction).

DO $wf099$
DECLARE
 found text[];
BEGIN
 SELECT array_agg(c.conname ORDER BY c.conname) INTO found FROM pg_constraint c
  WHERE c.conrelid='bo_workforce_records'::regclass AND c.contype='c'
    AND c.conkey=ARRAY[(SELECT a.attnum FROM pg_attribute a
      WHERE a.attrelid='bo_workforce_records'::regclass AND a.attname='kind')]
    AND pg_get_constraintdef(c.oid) LIKE '%''payroll''%';
 IF coalesce(array_length(found,1),0)<>1 THEN
  RAISE EXCEPTION 'bo_workforce_records.kind: the check of 057 not found exactly once: %', found;
 END IF;
 EXECUTE format('ALTER TABLE bo_workforce_records DROP CONSTRAINT %I',found[1]);
END
$wf099$;

-- 1. The new kinds (decision 1).
ALTER TABLE bo_workforce_records ADD CONSTRAINT bo_workforce_records_kind_099_check
 CHECK(kind IN ('plan','rate','time','bonus','payroll','pay_scheme','payment','meal_match'));

-- 2. Who a record belongs to (decision 2).
ALTER TABLE bo_workforce_records ALTER COLUMN employee_id DROP NOT NULL;
ALTER TABLE bo_workforce_records ADD CONSTRAINT bo_workforce_records_employee_099_check
 CHECK(CASE kind WHEN 'pay_scheme' THEN employee_id IS NULL
   WHEN 'meal_match' THEN true ELSE employee_id IS NOT NULL END);
