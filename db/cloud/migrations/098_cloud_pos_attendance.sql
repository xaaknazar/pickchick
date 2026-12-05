-- «Явки с кассы» (stage 5 «Персонал», slice 2, owner 05.12.2026; docs/operations/
-- backoffice-staff.md, contract packages/contracts/src/pos-attendance.ts): as the personal shift
-- of iikoFront, a person opens and closes their own working shift at the cash desk with their PIN;
-- every open and close is an attendance mark. The edge (schema036) sends each mark in the durable
-- posSales stream as event kind `attendance`. The cloud stores the mark once (immutable, unique
-- attendance_id) and, when the edge account is an employee card of the branch, turns it into a
-- back-office workforce event (bo_workforce_events, source `pos`) in the same transaction; the time
-- sheet («Табель», 052/057) then proposes it as a paid interval for the manager to confirm or
-- correct with a reason, exactly like imported device marks.
--
-- Decisions:
-- 1. The posSales inbox CHECK of 073 takes `attendance`. It is found by what it is (the CHECK of
--    cloud_pos_sale_inbox on column kind alone that lists 'shift_report'), as 096 does, and
--    exactly one must exist, otherwise the migration stops before any change.
-- 2. Actor of a cash desk mark: bo_workforce_events.actor_id (052) is the manager who imported a
--    mark. A cash desk mark has no manager: the person themselves made it with their PIN. A
--    made-up «system» row in catalog_managers would be a manager nobody is, with an organization,
--    a token column and branch scopes to keep closed forever. Instead actor_id becomes NULL
--    exactly for source `pos` (CHECK (actor_id IS NULL) = (source = 'pos')): every imported mark
--    still names its manager, and a `pos` mark can only be written by this receiver (the import
--    command refuses the source `pos`, backoffice-core workforce.ts). The migration stops if a
--    `pos` row was ever imported by hand (then the CHECK could not hold).
-- 3. staff_id -> employee card: staff_id = edgeStaffId(employee, role) for role cashier,
--    shift_manager or kitchen (backoffice-core edge-staff.ts, pinned by EDGE_STAFF_ID_VECTOR).
--    bo_edge_staff_id() is that function in SQL, so the receiver finds the card in one query and
--    nothing new is stored on either side. An account that is no card of the branch (set up by
--    hand on the edge, or a deleted card) keeps its mark with employee_id NULL and no workforce
--    event: the manager sees it as «неизвестный сотрудник кассы», the batch is never rejected.
-- 4. The workforce event keeps the mark's time truncated to whole seconds (the time sheet
--    accepts no fractions, workforce.ts `instant`); the ledger keeps the edge time as sent.
--
-- Read and written by the API role only after `attendance-owner.mjs deploy-098` (or `grants on`):
-- SELECT and INSERT on cloud_pos_attendance (infra/staging/attendance-grants.mjs). The receiver
-- also needs the workforce rights it already has (workforce-grants.mjs: INSERT on
-- bo_workforce_events) and SELECT on bo_records.

DO $pos098$
DECLARE
 found text[];
BEGIN
 SELECT array_agg(c.conname ORDER BY c.conname) INTO found FROM pg_constraint c
  WHERE c.conrelid='cloud_pos_sale_inbox'::regclass AND c.contype='c'
    AND c.conkey=ARRAY[(SELECT a.attnum FROM pg_attribute a
      WHERE a.attrelid='cloud_pos_sale_inbox'::regclass AND a.attname='kind')]
    AND pg_get_constraintdef(c.oid) LIKE '%''shift_report''%';
 IF coalesce(array_length(found,1),0)<>1 THEN
  RAISE EXCEPTION 'cloud_pos_sale_inbox.kind: the check of 073 not found exactly once: %', found;
 END IF;
 EXECUTE format('ALTER TABLE cloud_pos_sale_inbox DROP CONSTRAINT %I',found[1]);
 IF EXISTS(SELECT 1 FROM bo_workforce_events WHERE source='pos') THEN
  RAISE EXCEPTION 'bo_workforce_events: marks of source pos were imported by hand';
 END IF;
END
$pos098$;

-- 1. The posSales inbox of 073 knows the attendance mark.
ALTER TABLE cloud_pos_sale_inbox ADD CONSTRAINT cloud_pos_sale_inbox_kind_098_check
 CHECK(kind IN ('sale','void','refund','fiscal','shift_report','attendance'));

-- 2. A cash desk mark has no manager (decision 2).
ALTER TABLE bo_workforce_events ALTER COLUMN actor_id DROP NOT NULL;
ALTER TABLE bo_workforce_events ADD CONSTRAINT bo_workforce_events_actor_098_check
 CHECK((actor_id IS NULL) = (source='pos'));

-- 3. edgeStaffId(employee, role) of backoffice-core edge-staff.ts (decision 3): the first 32 hex
-- digits of sha256('pickchick-edge-staff-v1:' || employee || ':' || role) with version 8 and
-- variant 10xx.
CREATE FUNCTION bo_edge_staff_id(employee uuid, role text) RETURNS uuid
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
 SELECT (substr(h,1,12) || '8' || substr(h,14,3)
   || substr('89ab', ((position(substr(h,17,1) IN '0123456789abcdef') - 1) & 3) + 1, 1)
   || substr(h,18,15))::uuid
 FROM (SELECT encode(sha256(convert_to('pickchick-edge-staff-v1:' || lower(employee::text)
   || ':' || role, 'UTF8')), 'hex') AS h) s
$$;

-- 4. The marks as received: one row per attendance_id, never changed or deleted. employee_id is
-- the card found for staff_id (NULL: unknown staff), workforce_event_id the event made from it.
CREATE TABLE cloud_pos_attendance (
 attendance_id uuid PRIMARY KEY,
 branch_id uuid NOT NULL REFERENCES branches(id),
 device_id uuid NOT NULL,
 event_id uuid NOT NULL UNIQUE,
 payload_hash text NOT NULL CHECK(payload_hash ~ '^[a-f0-9]{64}$'),
 personal_shift_id uuid NOT NULL,
 staff_id uuid NOT NULL,
 employee_id uuid,
 employee_kind text NOT NULL DEFAULT 'employee' CHECK(employee_kind='employee'),
 terminal_id uuid NOT NULL,
 direction text NOT NULL CHECK(direction IN ('in','out')),
 occurred_at timestamptz NOT NULL,
 closed_by_staff_id uuid CHECK(closed_by_staff_id IS NULL OR direction='out'),
 workforce_event_id uuid UNIQUE REFERENCES bo_workforce_events(id),
 received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY(device_id,branch_id) REFERENCES devices(id,branch_id),
 -- The inbox row of the event is written later in the same transaction.
 FOREIGN KEY(event_id) REFERENCES cloud_pos_sale_inbox(event_id) DEFERRABLE INITIALLY DEFERRED,
 FOREIGN KEY(branch_id,employee_kind,employee_id) REFERENCES bo_records(branch_id,kind,id),
 -- A personal shift opens once and closes at most once.
 UNIQUE(branch_id,personal_shift_id,direction),
 CHECK((employee_id IS NULL) = (workforce_event_id IS NULL))
);
CREATE INDEX cloud_pos_attendance_period_idx ON cloud_pos_attendance(branch_id,occurred_at);
CREATE TRIGGER cloud_pos_attendance_immutable BEFORE UPDATE OR DELETE ON cloud_pos_attendance
 FOR EACH ROW EXECUTE FUNCTION reject_cloud_pos_sales_mutation();
