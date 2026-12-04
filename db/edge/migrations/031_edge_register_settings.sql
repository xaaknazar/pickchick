-- Register settings («Справочники кассы», stage 4, owner 04.12.2026;
-- docs/operations/backoffice-register-settings.md). Delivered like the station plans (024): the
-- cloud owns immutable versions, the menu-sync worker applies one here or rejects it and answers
-- with a durable receipt. Additive: before the first applied version nothing changes for the POS
-- (GET pos/config answers register_settings null, the six built-in reasons, free-text cash
-- movements), and the previous runtime never reads these tables.

-- Every applied version, exactly as delivered (checksum over the canonical JSON).
CREATE TABLE register_settings_snapshots (
  settings_id uuid PRIMARY KEY,
  branch_id uuid NOT NULL REFERENCES branch_config(id),
  version integer NOT NULL CHECK (version BETWEEN 1 AND 2147483647),
  schema_version integer NOT NULL CHECK (schema_version = 1),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  checksum text NOT NULL CHECK (checksum ~ '^[a-f0-9]{64}$'),
  applied_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (branch_id, version),
  UNIQUE (settings_id, branch_id, version)
);
CREATE TRIGGER register_settings_snapshots_immutable BEFORE UPDATE OR DELETE ON register_settings_snapshots
FOR EACH ROW EXECUTE FUNCTION reject_menu_snapshot_mutation();

-- The version the cash desks follow now (one row per point). Only a strictly newer one replaces it.
CREATE TABLE register_settings_active (
  branch_id uuid PRIMARY KEY REFERENCES branch_config(id),
  settings_id uuid NOT NULL,
  version integer NOT NULL CHECK (version BETWEEN 1 AND 2147483647),
  activated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (settings_id, branch_id, version)
    REFERENCES register_settings_snapshots(settings_id, branch_id, version)
);
CREATE FUNCTION guard_register_settings_active() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'The active register settings cannot be removed' USING ERRCODE = '23514';
  END IF;
  IF NEW.branch_id <> OLD.branch_id OR NEW.version <= OLD.version THEN
    RAISE EXCEPTION 'Only newer register settings may become active' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER register_settings_active_guard BEFORE UPDATE OR DELETE ON register_settings_active
FOR EACH ROW EXECUTE FUNCTION guard_register_settings_active();

-- Inbox and durable outbox in one: one verdict per delivered version, reported to the cloud once.
CREATE TABLE register_settings_receipts (
  settings_id uuid PRIMARY KEY,
  branch_id uuid NOT NULL REFERENCES branch_config(id),
  version integer NOT NULL CHECK (version BETWEEN 1 AND 2147483647),
  checksum text NOT NULL CHECK (checksum ~ '^[a-f0-9]{64}$'),
  result text NOT NULL CHECK (result IN ('applied', 'rejected')),
  reason text CHECK (
    reason IN ('SCHEMA_UNSUPPORTED', 'INVALID_SETTINGS', 'VERSION_NOT_NEWER', 'NO_ENABLED_PAYMENT')
  ),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  reported_at timestamptz,
  CHECK ((result = 'rejected') = (reason IS NOT NULL))
);
CREATE INDEX register_settings_receipts_unreported_idx
  ON register_settings_receipts(branch_id, recorded_at, settings_id) WHERE reported_at IS NULL;
CREATE FUNCTION guard_register_settings_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Register settings receipts cannot be deleted' USING ERRCODE = '23514';
  END IF;
  IF (NEW.settings_id, NEW.branch_id, NEW.version, NEW.checksum, NEW.result, NEW.reason,
      NEW.recorded_at)
    IS DISTINCT FROM
     (OLD.settings_id, OLD.branch_id, OLD.version, OLD.checksum, OLD.result, OLD.reason,
      OLD.recorded_at)
    OR OLD.reported_at IS NOT NULL OR NEW.reported_at IS NULL THEN
    RAISE EXCEPTION 'A register settings receipt is final; it is reported once' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER register_settings_receipt_guard BEFORE UPDATE OR DELETE ON register_settings_receipts
FOR EACH ROW EXECUTE FUNCTION guard_register_settings_receipt();

-- Removal/refund reasons: the six built-ins of 026 or a custom code from the back office. The
-- edge runtime accepts only a code active in the applied version (built-ins while none is).
DO $$ DECLARE c record;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid = 'pos_refunds'::regclass
      AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%reason_code%' LOOP
    EXECUTE format('ALTER TABLE pos_refunds DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;
ALTER TABLE pos_refunds ADD CONSTRAINT pos_refunds_reason_code_check
  CHECK (reason_code ~ '^[a-z][a-z0-9_]{1,47}$');

-- Cash in/out type of a drawer movement (optional; free-text movements keep NULL). The append-only
-- guard_cash_movement trigger (014, 026) checks only the shift, the manager and the balance.
ALTER TABLE local_cash_movements ADD COLUMN type_code text
  CONSTRAINT local_cash_movements_type_code_check CHECK (type_code ~ '^[a-z][a-z0-9_]{1,47}$');
