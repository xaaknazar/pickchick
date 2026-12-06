-- «Администрирование», slice 2 «Журнал событий» (owner 05.12.2026; docs/operations/
-- backoffice-admin.md «Срез 2», contract packages/contracts/src/pos-audit.ts): as the iiko
-- «Журнал событий», one journal of the cash desk and the office. The edge (schema037) sends the
-- listed rows of its local_audit in the durable posSales stream as event kind `audit`: sign-in
-- and sign-out, the cash shift opened and closed, cash in and out, void, refund, order
-- cancelled, stop changed, order intake opened and closed, each with the details the edge knew at
-- that moment. The cloud stores each event once; the back-office journal (backoffice-core
-- event-journal.ts) reads it next to the office journals.
--
-- Decisions:
-- 1. The posSales inbox CHECK of 098 takes `audit`. It is found by what it is (the CHECK of
--    cloud_pos_sale_inbox on column kind alone that lists 'attendance'), as 098 found the one of
--    073, and exactly one must exist, otherwise the migration stops before any change.
-- 2. cloud_pos_audit: one row per audit_id, never changed or deleted (the 073 trigger). A second
--    delivery of the same row under another event id with the same payload hash is acknowledged
--    without a second row; another payload is a CONFLICT (the receiver, sales-cloud.ts).
-- 3. Nothing is resolved at write time: the journal names the person by the employee card of the
--    edge account when it reads (edgeStaffNames, the 098 rule), so a card made later still names
--    old rows, and a batch is never refused for an unknown account.
-- 4. The right audit.read («Журнал событий») joins the ready roles «Владелец», «Управляющий» and
--    «Бухгалтер» (packages/backoffice-core roles.ts; a unit test keeps this copy equal). A ready
--    role changes only by a migration: its guard of 100 is switched off for exactly this update
--    and on again, and the revision moves to 2.
--
-- Read and written by the API role only after `event-journal-owner.mjs deploy-101` (or
-- `grants on`): SELECT and INSERT on cloud_pos_audit (infra/staging/event-journal-grants.mjs).

DO $bo101$
DECLARE
 found text[];
BEGIN
 SELECT array_agg(c.conname ORDER BY c.conname) INTO found FROM pg_constraint c
  WHERE c.conrelid='cloud_pos_sale_inbox'::regclass AND c.contype='c'
    AND c.conkey=ARRAY[(SELECT a.attnum FROM pg_attribute a
      WHERE a.attrelid='cloud_pos_sale_inbox'::regclass AND a.attname='kind')]
    AND pg_get_constraintdef(c.oid) LIKE '%''attendance''%';
 IF coalesce(array_length(found,1),0)<>1 THEN
  RAISE EXCEPTION 'cloud_pos_sale_inbox.kind: the check of 098 not found exactly once: %', found;
 END IF;
 EXECUTE format('ALTER TABLE cloud_pos_sale_inbox DROP CONSTRAINT %I',found[1]);
END
$bo101$;

-- 1. The posSales inbox knows the audit row (decision 1).
ALTER TABLE cloud_pos_sale_inbox ADD CONSTRAINT cloud_pos_sale_inbox_kind_101_check
 CHECK(kind IN ('sale','void','refund','fiscal','shift_report','attendance','audit'));

-- 2. The audit rows as received (decision 2). details: the details of the event as sent.
CREATE TABLE cloud_pos_audit (
 audit_id uuid PRIMARY KEY,
 branch_id uuid NOT NULL REFERENCES branches(id),
 device_id uuid NOT NULL,
 event_id uuid NOT NULL UNIQUE,
 payload_hash text NOT NULL CHECK(payload_hash ~ '^[a-f0-9]{64}$'),
 staff_id uuid NOT NULL,
 staff_name text CHECK(length(staff_name) BETWEEN 1 AND 1200),
 action text NOT NULL CHECK(action IN ('staff.pin_login','staff.password_login',
  'staff.session_logout','cash_shift.opened','cash_shift.closed','cash_shift.movement',
  'pos_sale.voided','pos_sale.refunded','order.cancelled','availability.changed',
  'ordering.opened','ordering.closed')),
 resource_id uuid NOT NULL,
 terminal_id uuid,
 occurred_at timestamptz NOT NULL,
 details jsonb NOT NULL DEFAULT '{}'::jsonb CHECK(jsonb_typeof(details)='object'),
 received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY(device_id,branch_id) REFERENCES devices(id,branch_id),
 -- The inbox row of the event is written later in the same transaction.
 FOREIGN KEY(event_id) REFERENCES cloud_pos_sale_inbox(event_id) DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX cloud_pos_audit_period_idx ON cloud_pos_audit(branch_id,occurred_at);
CREATE TRIGGER cloud_pos_audit_immutable BEFORE UPDATE OR DELETE ON cloud_pos_audit
 FOR EACH ROW EXECUTE FUNCTION reject_cloud_pos_sales_mutation();

-- 3. The ready roles with audit.read (decision 4): the rights of roles.ts on 05.12.2026.
ALTER TABLE bo_roles DISABLE TRIGGER bo_roles_guard;
UPDATE bo_roles SET revision=2,updated_at=clock_timestamp(),permissions=ARRAY[
 'reports.read','finance.read','finance.write','reconciliation.read','reconciliation.write',
 'workforce.read','workforce.write','records.write','devices.write','restore_reviews.write',
 'stops.write','orders.cancel','orders.refund','stock.receipt','stock.waste','stock.count',
 'stock.production','stock.reverse','menu_links.write','menu_links.approve','stock.settings',
 'consumption.write','manager_shifts.write','manager_shifts.template','staff.positions',
 'discounts.write','stock_records.write','nomenclature.write','charts.write','charts.write_past',
 'store_docs.write','store_docs.write_past','register.settings','cash_shifts.accept','staff.pin',
 'audit.read','suppliers.write','supply.write','supply.close','staff.assign',
 'staff.assign_override','admin.users']
 WHERE id='b0000100-0000-4000-8000-000000000001' AND system AND revision=1;
UPDATE bo_roles SET revision=2,updated_at=clock_timestamp(),permissions=ARRAY[
 'reports.read','finance.read','finance.write','reconciliation.read','reconciliation.write',
 'workforce.read','workforce.write','records.write','devices.write','restore_reviews.write',
 'stops.write','orders.cancel','orders.refund','stock.receipt','stock.waste','stock.count',
 'stock.production','stock.reverse','menu_links.write','menu_links.approve','stock.settings',
 'consumption.write','manager_shifts.write','manager_shifts.template','staff.positions',
 'discounts.write','stock_records.write','nomenclature.write','charts.write','charts.write_past',
 'store_docs.write','store_docs.write_past','register.settings','cash_shifts.accept','staff.pin',
 'audit.read','suppliers.write','supply.write','supply.close','staff.assign',
 'staff.assign_override']
 WHERE id='b0000100-0000-4000-8000-000000000002' AND system AND revision=1;
UPDATE bo_roles SET revision=2,updated_at=clock_timestamp(),permissions=ARRAY[
 'reports.read','finance.read','finance.write','reconciliation.read','reconciliation.write',
 'workforce.read','stock.receipt','stock.reverse','audit.read','suppliers.write']
 WHERE id='b0000100-0000-4000-8000-000000000004' AND system AND revision=1;
ALTER TABLE bo_roles ENABLE TRIGGER bo_roles_guard;
DO $bo101roles$
BEGIN
 IF (SELECT count(*) FROM bo_roles WHERE system AND revision=2 AND 'audit.read'=ANY(permissions))<>3
 THEN
  RAISE EXCEPTION 'bo_roles: the three ready roles of 100 not found as seeded';
 END IF;
END
$bo101roles$;
