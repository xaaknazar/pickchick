-- Event journal of the cash desk («Администрирование», slice 2 «Журнал событий», owner
-- 05.12.2026; docs/operations/backoffice-admin.md «Срез 2», contract
-- packages/contracts/src/pos-audit.ts). As the iiko «Журнал событий»: the back office sees who
-- signed in at the cash desk, opened and closed the cash shift, put money in or took it out,
-- voided or refunded a receipt, cancelled an order, stopped a dish or closed the order intake.
--
-- The edge already writes every such action into local_audit (004) in the transaction of the
-- action. This migration sends each NEW row of the listed actions to the cloud in the durable
-- posSales stream (026 pos_sale_outbox) as event kind 'audit', in the same transaction, through
-- one AFTER INSERT trigger on local_audit:
--
-- 1. Trigger, not code: every writer of a listed action is covered (also a runtime of an earlier
--    release), the event exists exactly when the row does, in its transaction, and an edge before
--    037 sends nothing. Rows written before 037 are not sent.
-- 2. Only the listed actions (the WHEN of the trigger, contracts POS_AUDIT_ACTIONS): sign-in by PIN
--    or password and sign-out, the cash shift opened and closed, cash in and out, void, refund,
--    order cancelled, stop changed, order intake opened and closed. Sales, receipts and personal
--    shifts already travel as their own events; the roster, PIN and password changes stay here.
-- 3. The details are read at the moment of the action from the rows the action has just written
--    (the movement of local_cash_movements, the shift of local_cash_shifts, the refund of
--    pos_refunds, the stop of local_stops, the order of local_orders), plus the account name and
--    the cash desk of the session. Never a token, a PIN, a password or a hash of one.
-- 4. The payload hash is hashJson(payload) of packages/menu-sync (sha256 of the canonical JSON:
--    keys sorted, no spaces, strings escaped as JSON.stringify does), built here inline: every
--    value is a JSON string, and the one nested object (details) holds strings only. The sender
--    checks it before it sends (sales-worker.ts), the cloud stores it.
--
-- Additive: one invoker trigger function (it reads with the writer's own rights, which the edge
-- runtime already holds: SELECT on the read tables, INSERT on pos_sale_outbox and USAGE of its
-- sequence, see infra/windows/event-journal-grants.mjs), one trigger and one wider CHECK. No table,
-- column, existing row, function or privilege changes. Nothing is granted here.

-- 1. The posSales stream carries audit rows (036 kind list, found by its content) ---------------
DO $$ DECLARE c record; BEGIN
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid = 'pos_sale_outbox'::regclass
    AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%shift_report%'
  LOOP EXECUTE format('ALTER TABLE pos_sale_outbox DROP CONSTRAINT %I', c.conname); END LOOP;
END $$;
ALTER TABLE pos_sale_outbox ADD CONSTRAINT pos_sale_outbox_kind_check
  CHECK (kind IN ('sale', 'void', 'refund', 'fiscal', 'shift_report', 'attendance', 'audit'));

-- 2. One posSales event per new local_audit row of a listed action ------------------------------
CREATE FUNCTION enqueue_local_audit_event() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  details jsonb := '{}'::jsonb;
  terminal uuid;
  account text;
  payload jsonb;
  canonical text;
  r record;
BEGIN
  SELECT s.name INTO account FROM local_staff s WHERE s.id = NEW.staff_id;
  IF NEW.action IN ('staff.pin_login', 'staff.password_login', 'staff.session_logout') THEN
    SELECT s.terminal_id INTO terminal FROM staff_sessions s
      WHERE s.id = NEW.resource_id AND s.branch_id = NEW.branch_id;
  ELSIF NEW.action IN ('cash_shift.opened', 'cash_shift.closed') THEN
    SELECT * INTO r FROM local_cash_shifts s
      WHERE s.id = NEW.resource_id AND s.branch_id = NEW.branch_id;
    IF FOUND THEN
      terminal := r.terminal_id;
      details := jsonb_build_object('cash_shift_id', r.id);
      IF NEW.action = 'cash_shift.opened' THEN
        details := details || jsonb_build_object('opening_cash_minor', r.opening_cash_minor::text);
      ELSE
        details := details || jsonb_build_object(
          'counted_cash_minor', r.counted_cash_minor::text,
          'discrepancy_minor', r.discrepancy_minor::text,
          'reason', nullif(r.closing_reason, ''));
      END IF;
    END IF;
  ELSIF NEW.action = 'cash_shift.movement' THEN
    SELECT m.shift_id, m.direction, m.amount_minor, m.reason, s.terminal_id INTO r
      FROM local_cash_movements m JOIN local_cash_shifts s ON s.id = m.shift_id
      WHERE m.id = NEW.resource_id AND m.branch_id = NEW.branch_id;
    IF FOUND THEN
      terminal := r.terminal_id;
      details := jsonb_build_object('cash_shift_id', r.shift_id, 'direction', r.direction,
        'amount_minor', r.amount_minor::text, 'reason', r.reason);
    END IF;
  ELSIF NEW.action IN ('pos_sale.voided', 'pos_sale.refunded') THEN
    -- The refund the action has just written: the void of the order, or its latest refund.
    SELECT f.id, f.amount_minor, f.reason_code, f.reason, f.approved_by_staff_id, f.terminal_id
      INTO r FROM pos_refunds f
      WHERE f.order_id = NEW.resource_id AND f.branch_id = NEW.branch_id
        AND f.kind = CASE WHEN NEW.action = 'pos_sale.voided' THEN 'void' ELSE 'refund' END
      ORDER BY f.created_at DESC, f.id DESC LIMIT 1;
    details := jsonb_build_object('order_id', NEW.resource_id);
    IF FOUND THEN
      terminal := r.terminal_id;
      details := details || jsonb_build_object('refund_id', r.id,
        'amount_minor', r.amount_minor::text, 'reason_code', r.reason_code, 'reason', r.reason,
        'approved_by_staff_id', r.approved_by_staff_id);
    END IF;
  ELSIF NEW.action = 'order.cancelled' THEN
    SELECT o.cancellation_reason INTO r FROM local_orders o
      WHERE o.id = NEW.resource_id AND o.branch_id = NEW.branch_id;
    details := jsonb_build_object('order_id', NEW.resource_id);
    IF FOUND THEN
      details := details || jsonb_build_object('reason', nullif(r.cancellation_reason, ''));
    END IF;
  ELSIF NEW.action = 'availability.changed' THEN
    SELECT t.stopped, t.reason INTO r FROM local_stops t
      WHERE t.branch_id = NEW.branch_id AND t.variant_id = NEW.resource_id;
    details := jsonb_build_object('variant_id', NEW.resource_id);
    IF FOUND THEN
      details := details || jsonb_build_object(
        'state', CASE WHEN r.stopped THEN 'stopped' ELSE 'available' END,
        'reason', nullif(r.reason, ''));
    END IF;
  END IF;
  details := jsonb_strip_nulls(details);
  payload := jsonb_strip_nulls(jsonb_build_object(
    'audit_id', NEW.id,
    'branch_id', NEW.branch_id,
    'staff_id', NEW.staff_id,
    'staff_name', nullif(account, ''),
    'action', NEW.action,
    'resource_id', NEW.resource_id,
    'occurred_at', to_char(NEW.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'terminal_id', terminal,
    'details', CASE WHEN details = '{}'::jsonb THEN NULL ELSE details END));
  -- hashJson(payload): sorted keys, the jsonb text of each string value (JSON escapes).
  SELECT '{' || string_agg(to_json(e.key)::text || ':' || CASE WHEN jsonb_typeof(e.value) = 'object'
      THEN (SELECT '{' || string_agg(to_json(i.key)::text || ':' || i.value::text, ','
              ORDER BY i.key COLLATE "C") || '}' FROM jsonb_each(e.value) i)
      ELSE e.value::text END, ',' ORDER BY e.key COLLATE "C") || '}'
    INTO canonical FROM jsonb_each(payload) e;
  INSERT INTO pos_sale_outbox(branch_id, kind, entity_id, payload, payload_hash)
    VALUES (NEW.branch_id, 'audit', NEW.id, payload,
      encode(sha256(convert_to(canonical, 'UTF8')), 'hex'));
  RETURN NULL;
END $$;
CREATE TRIGGER local_audit_event_journal AFTER INSERT ON local_audit
FOR EACH ROW WHEN (NEW.action IN ('staff.pin_login', 'staff.password_login',
  'staff.session_logout', 'cash_shift.opened', 'cash_shift.closed', 'cash_shift.movement',
  'pos_sale.voided', 'pos_sale.refunded', 'order.cancelled', 'availability.changed',
  'ordering.opened', 'ordering.closed'))
EXECUTE FUNCTION enqueue_local_audit_event();
