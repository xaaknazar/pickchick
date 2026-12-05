-- «Сотрудники и ПИН из кабинета» (stage 5 «Персонал», slice 1, owner 05.12.2026;
-- docs/operations/backoffice-staff.md, contract packages/contracts/src/staff-roster.ts): as in
-- iiko, the employee and the POS PIN are kept in the back office and reach the cash desk by
-- themselves. The cloud keeps immutable staff roster versions per branch exactly like the register
-- settings (092): the edge (schema 035) pulls the newest version, applies it in one local
-- transaction or rejects it with a reason, and answers with an immutable receipt. A version made
-- in the cloud is never presented as applied on the edge. Additive only: no existing table changes.
--
-- The PIN itself is never stored. Per person the cloud keeps only what the edge keeps after
-- scripts/staff-pin-setup.mjs (packages/local-orders staff-passwords.ts setStaffPin): the lookup
-- login HMAC-SHA256(branch PIN key, pin) and the scrypt-v1 salt and verifier of
-- 'PickChick-PIN:' + pin. A 4-digit PIN can be found from a leaked row (the key is next to it),
-- so the PIN stays only the login of the cash desk of the point, where the attempt limits work.
--
-- Read and written by the API role only after `staff-roster-owner.mjs grants on|write`
-- (infra/staging/staff-roster-grants.mjs).

-- The cloud PIN lookup key of a branch (64 hex), created once by the cloud and never changed; the
-- edge keeps it next to its own local key and looks a PIN up under both.
CREATE TABLE bo_pos_staff_pin_keys (
 branch_id uuid PRIMARY KEY REFERENCES branches(id),
 secret text NOT NULL CHECK(secret ~ '^[a-f0-9]{64}$'),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TRIGGER bo_pos_staff_pin_keys_immutable BEFORE UPDATE OR DELETE ON bo_pos_staff_pin_keys
 FOR EACH ROW EXECUTE FUNCTION commerce_immutable();

-- The POS PIN of an employee card (bo_records kind employee) of the branch. A cleared PIN keeps
-- its row (revision, who and when) with every PIN column NULL. Two people of a branch never share
-- a PIN: the login is unique per branch. Never deleted.
CREATE TABLE bo_pos_staff_pins (
 branch_id uuid NOT NULL REFERENCES branches(id),
 employee_id uuid NOT NULL,
 algorithm text CHECK(algorithm='scrypt-v1'),
 login text CHECK(login ~ '^[a-f0-9]{64}$'),
 salt text CHECK(salt ~ '^[a-f0-9]{64}$'),
 verifier text CHECK(verifier ~ '^[a-f0-9]{64}$'),
 revision integer NOT NULL CHECK(revision BETWEEN 1 AND 2147483647),
 set_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 set_by uuid NOT NULL REFERENCES catalog_managers(id),
 PRIMARY KEY(branch_id,employee_id),
 UNIQUE(branch_id,login),
 CHECK((algorithm IS NULL)=(login IS NULL) AND (login IS NULL)=(salt IS NULL)
  AND (salt IS NULL)=(verifier IS NULL))
);
CREATE FUNCTION bo_pos_staff_pins_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Staff PINs cannot be deleted' USING ERRCODE='23514'; END IF;
 IF (NEW.branch_id,NEW.employee_id) IS DISTINCT FROM (OLD.branch_id,OLD.employee_id)
   OR NEW.revision <> OLD.revision+1 OR NEW.set_at < OLD.set_at THEN
  RAISE EXCEPTION 'Staff PIN only moves forward' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER bo_pos_staff_pins_guard BEFORE UPDATE OR DELETE ON bo_pos_staff_pins
 FOR EACH ROW EXECUTE FUNCTION bo_pos_staff_pins_guard();

-- Immutable roster versions (StaffRosterSchema v1). The version only grows per branch, allocated
-- under the branch lock of the back-office command that changed the roster.
CREATE TABLE bo_pos_staff_rosters (
 id uuid PRIMARY KEY,
 branch_id uuid NOT NULL,
 organization_id uuid NOT NULL,
 version integer NOT NULL CHECK(version BETWEEN 1 AND 2147483647),
 schema_version integer NOT NULL CHECK(schema_version=1),
 payload jsonb NOT NULL CHECK(jsonb_typeof(payload)='object'),
 checksum text NOT NULL CHECK(checksum ~ '^[a-f0-9]{64}$'),
 actor_id uuid NOT NULL REFERENCES catalog_managers(id),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY(branch_id,organization_id) REFERENCES branches(id,organization_id),
 UNIQUE(branch_id,version),
 UNIQUE(id,branch_id),
 CHECK(payload->>'roster_id'=id::text AND payload->>'branch_id'=branch_id::text
  AND (payload->>'version')::integer=version AND (payload->>'schema_version')::integer=schema_version
  AND payload->>'pin_key' ~ '^[a-f0-9]{64}$'
  AND jsonb_typeof(payload->'staff')='array' AND jsonb_array_length(payload->'staff')<=200)
);
CREATE TRIGGER bo_pos_staff_rosters_immutable BEFORE UPDATE OR DELETE ON bo_pos_staff_rosters
 FOR EACH ROW EXECUTE FUNCTION commerce_immutable();

-- Hand-over of a version to the authenticated edge (first and latest pull). Delivery is not
-- application: only a receipt says what the edge did.
CREATE TABLE bo_pos_staff_roster_deliveries (
 roster_id uuid PRIMARY KEY,
 branch_id uuid NOT NULL,
 device_id uuid NOT NULL,
 first_delivered_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 last_delivered_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 deliveries integer NOT NULL DEFAULT 1 CHECK(deliveries BETWEEN 1 AND 2147483647),
 FOREIGN KEY(roster_id,branch_id) REFERENCES bo_pos_staff_rosters(id,branch_id),
 FOREIGN KEY(device_id,branch_id) REFERENCES devices(id,branch_id),
 CHECK(last_delivered_at >= first_delivered_at)
);
CREATE FUNCTION bo_pos_staff_roster_delivery_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Staff roster deliveries cannot be deleted' USING ERRCODE='23514'; END IF;
 IF (NEW.roster_id,NEW.branch_id,NEW.first_delivered_at) IS DISTINCT FROM (OLD.roster_id,OLD.branch_id,OLD.first_delivered_at)
   OR NEW.deliveries < OLD.deliveries OR NEW.last_delivered_at < OLD.last_delivered_at THEN
  RAISE EXCEPTION 'Staff roster delivery only moves forward' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER bo_pos_staff_roster_delivery_guard BEFORE UPDATE OR DELETE ON bo_pos_staff_roster_deliveries
 FOR EACH ROW EXECUTE FUNCTION bo_pos_staff_roster_delivery_guard();

-- The edge verdict, one per version. A rejected version leaves the previous one active on the
-- edge. The reason is any upper-case code (a newer edge may send codes this cloud does not know).
CREATE TABLE bo_pos_staff_roster_receipts (
 roster_id uuid PRIMARY KEY,
 branch_id uuid NOT NULL,
 device_id uuid NOT NULL,
 version integer NOT NULL CHECK(version BETWEEN 1 AND 2147483647),
 checksum text NOT NULL CHECK(checksum ~ '^[a-f0-9]{64}$'),
 result text NOT NULL CHECK(result IN ('applied','rejected')),
 reason text CHECK(reason ~ '^[A-Z][A-Z_]{0,63}$'),
 payload_hash text NOT NULL CHECK(payload_hash ~ '^[a-f0-9]{64}$'),
 recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY(roster_id,branch_id) REFERENCES bo_pos_staff_rosters(id,branch_id),
 FOREIGN KEY(device_id,branch_id) REFERENCES devices(id,branch_id),
 CHECK((result='rejected')=(reason IS NOT NULL))
);
CREATE INDEX bo_pos_staff_roster_receipts_applied_idx
 ON bo_pos_staff_roster_receipts(branch_id,version DESC) WHERE result='applied';
CREATE TRIGGER bo_pos_staff_roster_receipts_immutable BEFORE UPDATE OR DELETE ON bo_pos_staff_roster_receipts
 FOR EACH ROW EXECUTE FUNCTION commerce_immutable();

-- What the edge reports on every pull: the version it serves now. Observation only, never a
-- command; a new version is allocated above it (an edge restored from a backup, or a replaced
-- point server, may serve a version the cloud does not expect).
CREATE TABLE bo_pos_staff_roster_edge_state (
 branch_id uuid PRIMARY KEY REFERENCES branches(id),
 device_id uuid NOT NULL,
 active_roster_id uuid,
 active_version integer CHECK(active_version BETWEEN 1 AND 2147483647),
 observed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY(device_id,branch_id) REFERENCES devices(id,branch_id),
 CHECK((active_roster_id IS NULL)=(active_version IS NULL))
);
