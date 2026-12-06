-- Attendance from the cash desk («Явки с кассы», stage 5 «Персонал», slice 2, owner 05.12.2026;
-- docs/operations/backoffice-staff.md «Срез 2», contract packages/contracts/src/pos-attendance.ts).
-- As the personal shift of iikoFront: a person signs in at the cash desk with their PIN and opens
-- their own working shift («Начать смену»), and closes it at the end («Закончить смену»). Every
-- open and every close is an attendance mark, kept here and sent to the cloud in the durable
-- posSales stream (026 pos_sale_outbox) as event kind 'attendance' in the same transaction; the
-- cloud (098) turns it into a time sheet mark. A shift manager may close the forgotten shift of
-- another person (closed_by_staff_id).
--
-- A personal shift is not the cash shift (010 local_cash_shifts): a cook or a runner with a PIN
-- opens one without any cash desk money; a cashier opens both. Nothing here blocks selling: a desk
-- sells with or without a personal shift, exactly as before.
--
-- Additive: two new tables with immutability guards and one wider CHECK. No existing row, column,
-- function or privilege changes. The previous runtime never reads these tables and never writes
-- an 'attendance' event. The runtime privileges come from the reviewed grant tools
-- (infra/windows/personal-shifts-grants.mjs), never from this file.

-- 1. Personal shifts: one open per person and branch ---------------------------------------------
CREATE TABLE local_personal_shifts (
  id uuid PRIMARY KEY,
  branch_id uuid NOT NULL REFERENCES branch_config(id),
  staff_id uuid NOT NULL,
  -- The cash desk it was opened on.
  terminal_id uuid NOT NULL,
  state text NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'closed')),
  opened_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  closed_at timestamptz,
  -- The cash desk it was closed on and who closed it (the person, or a shift manager).
  closed_terminal_id uuid,
  closed_by_staff_id uuid,
  FOREIGN KEY (staff_id, branch_id) REFERENCES local_staff(id, branch_id),
  FOREIGN KEY (terminal_id, branch_id) REFERENCES local_terminals(id, branch_id),
  FOREIGN KEY (closed_terminal_id, branch_id) REFERENCES local_terminals(id, branch_id),
  FOREIGN KEY (closed_by_staff_id, branch_id) REFERENCES local_staff(id, branch_id),
  UNIQUE (id, branch_id),
  CHECK ((state = 'open') = (closed_at IS NULL)),
  CHECK ((closed_at IS NULL) = (closed_terminal_id IS NULL)),
  CHECK ((closed_at IS NULL) = (closed_by_staff_id IS NULL)),
  CHECK (closed_at IS NULL OR closed_at >= opened_at)
);
CREATE UNIQUE INDEX local_personal_shifts_one_open
  ON local_personal_shifts(branch_id, staff_id) WHERE state = 'open';
CREATE INDEX local_personal_shifts_open_idx
  ON local_personal_shifts(branch_id, opened_at) WHERE state = 'open';
-- Identity and opening are immutable; the one change is open -> closed; nothing is deleted.
CREATE FUNCTION guard_local_personal_shift() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Personal shifts cannot be deleted' USING ERRCODE = '23514';
  END IF;
  IF (NEW.id, NEW.branch_id, NEW.staff_id, NEW.terminal_id, NEW.opened_at)
    IS DISTINCT FROM (OLD.id, OLD.branch_id, OLD.staff_id, OLD.terminal_id, OLD.opened_at)
    OR OLD.state <> 'open' OR NEW.state <> 'closed' THEN
    RAISE EXCEPTION 'A personal shift only closes once' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER local_personal_shifts_guard BEFORE UPDATE OR DELETE ON local_personal_shifts
FOR EACH ROW EXECUTE FUNCTION guard_local_personal_shift();

-- 2. Attendance marks: the 'in' of the opening and the 'out' of the closing ----------------------
-- One row per mark, the payload of its posSales event (PosAttendanceEventSchema) column by column.
CREATE TABLE local_attendance_marks (
  id uuid PRIMARY KEY,
  personal_shift_id uuid NOT NULL,
  branch_id uuid NOT NULL REFERENCES branch_config(id),
  staff_id uuid NOT NULL,
  terminal_id uuid NOT NULL,
  direction text NOT NULL CHECK (direction IN ('in', 'out')),
  occurred_at timestamptz NOT NULL,
  -- Only a close by someone else than the person names who closed it.
  closed_by_staff_id uuid,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (personal_shift_id, branch_id) REFERENCES local_personal_shifts(id, branch_id),
  FOREIGN KEY (staff_id, branch_id) REFERENCES local_staff(id, branch_id),
  FOREIGN KEY (terminal_id, branch_id) REFERENCES local_terminals(id, branch_id),
  FOREIGN KEY (closed_by_staff_id, branch_id) REFERENCES local_staff(id, branch_id),
  UNIQUE (personal_shift_id, direction),
  CHECK (direction = 'out' OR closed_by_staff_id IS NULL),
  CHECK (closed_by_staff_id IS DISTINCT FROM staff_id)
);
CREATE FUNCTION guard_local_attendance_mark() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Attendance marks are immutable' USING ERRCODE = '23514';
END $$;
CREATE TRIGGER local_attendance_marks_immutable BEFORE UPDATE OR DELETE ON local_attendance_marks
FOR EACH ROW EXECUTE FUNCTION guard_local_attendance_mark();

-- 3. The posSales stream carries attendance marks (026 kind list, found by its content) ----------
DO $$ DECLARE c record; BEGIN
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid = 'pos_sale_outbox'::regclass
    AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%shift_report%'
  LOOP EXECUTE format('ALTER TABLE pos_sale_outbox DROP CONSTRAINT %I', c.conname); END LOOP;
END $$;
ALTER TABLE pos_sale_outbox ADD CONSTRAINT pos_sale_outbox_kind_check
  CHECK (kind IN ('sale', 'void', 'refund', 'fiscal', 'shift_report', 'attendance'));
