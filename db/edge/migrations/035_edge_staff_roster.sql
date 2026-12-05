-- Staff and POS PIN from the back office («Сотрудники и ПИН из кабинета», stage 5 «Персонал»,
-- slice 1, owner 05.12.2026; docs/operations/backoffice-staff.md «Срез 1»). As in iiko, an
-- employee and the POS PIN are kept in the back office and reach the cash desk by themselves.
-- Delivered like register settings (031): the cloud (097) owns immutable roster versions, the
-- menu-sync worker pulls one, it is applied here in one transaction or rejected, and a durable
-- receipt goes back. Additive: before the first applied version nothing changes for the POS (the
-- operator roster file and the local PIN scripts keep working, accounts and PINs as they are),
-- and the previous runtime never reads these tables.
--
-- Why one owner-rights function. The edge runtime cannot create or reset verifiers (011, 014)
-- and the menu-sync worker never reads staff, sessions or credentials (menu-sync-worker-grants).
-- A roster however must create accounts, revoke them with their sessions and store PIN
-- verifiers. Instead of giving the worker table rights on local_staff, staff_sessions,
-- local_staff_pins and local_staff_passwords, the whole apply is one SECURITY DEFINER function
-- owned by the migration owner, with search_path pinned to pg_catalog, this schema, pg_temp
-- (023), EXECUTE revoked from PUBLIC and granted by the reviewed grant tools only to the
-- menu-sync worker role (infra/windows/staff-roster-grants.mjs). The function validates its whole
-- input itself (shape, schema 1, every edge_staff_id recomputed as edgeStaffId(employee, role) of
-- scripts/edge-staff-id.mjs, so a roster can only ever reach cashier and shift manager accounts
-- of back-office employees, never the shared kitchen login or an account set up by hand), returns
-- only applied/rejected with a reason and never returns staff data. The worker keeps reading only
-- the active version and its receipts.
--
-- Accounts. A roster account is an edge account a roster created, adopted (the operator path
-- of scripts/staff-roster-apply.mjs created the same edgeStaffId earlier) or revoked; it is listed
-- in staff_roster_accounts. A later roster revokes only these and the other-role account of an
-- employee it lists (role change: the old account is revoked with its sessions, the new one
-- created, as the operator path does). Every other account is never touched. An account revoked
-- by a roster may come back with a later roster; an account revoked by anyone else (operator)
-- cannot be re-activated and the roster is rejected ACCOUNT_REVOKED.
--
-- PIN. The roster carries per person only HMAC-SHA256(pin_key, pin) as the local_staff_pins login
-- and the scrypt-v1 salt and verifier of 'PickChick-PIN:' || pin, exactly what
-- scripts/staff-pin-setup.mjs stores with the local key. pin_key, the branch's cloud lookup key,
-- is kept next to the local one (014 local_pin_lookup_keys); PIN login looks a PIN up under both,
-- so PINs set earlier by the scripts keep working. A roster PIN replaces any PIN of that person;
-- a person without a PIN in the roster keeps a script PIN, and loses only the PIN a roster set.
-- Snapshots keep no PIN material and no key: only that a PIN is set.

-- 1. Versions, the active one and the receipts (031 pattern) ------------------------------------
CREATE TABLE staff_roster_snapshots (
  roster_id uuid PRIMARY KEY,
  branch_id uuid NOT NULL REFERENCES branch_config(id),
  version integer NOT NULL CHECK (version BETWEEN 1 AND 2147483647),
  schema_version integer NOT NULL CHECK (schema_version = 1),
  -- The applied roster without pin_key, salts, verifiers and logins (checksum: as delivered).
  payload jsonb NOT NULL CHECK (
    jsonb_typeof(payload) = 'object' AND payload->'schema_version' = to_jsonb(schema_version)
    AND NOT payload ? 'pin_key'
  ),
  checksum text NOT NULL CHECK (checksum ~ '^[a-f0-9]{64}$'),
  applied_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (branch_id, version),
  UNIQUE (roster_id, branch_id, version)
);
CREATE TRIGGER staff_roster_snapshots_immutable BEFORE UPDATE OR DELETE ON staff_roster_snapshots
FOR EACH ROW EXECUTE FUNCTION reject_menu_snapshot_mutation();

CREATE TABLE staff_roster_active (
  branch_id uuid PRIMARY KEY REFERENCES branch_config(id),
  roster_id uuid NOT NULL,
  version integer NOT NULL CHECK (version BETWEEN 1 AND 2147483647),
  activated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (roster_id, branch_id, version)
    REFERENCES staff_roster_snapshots(roster_id, branch_id, version)
);
CREATE FUNCTION guard_staff_roster_active() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'The active staff roster cannot be removed' USING ERRCODE = '23514';
  END IF;
  IF NEW.branch_id <> OLD.branch_id OR NEW.version <= OLD.version THEN
    RAISE EXCEPTION 'Only a newer staff roster may become active' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER staff_roster_active_guard BEFORE UPDATE OR DELETE ON staff_roster_active
FOR EACH ROW EXECUTE FUNCTION guard_staff_roster_active();

CREATE TABLE staff_roster_receipts (
  roster_id uuid PRIMARY KEY,
  branch_id uuid NOT NULL REFERENCES branch_config(id),
  version integer NOT NULL CHECK (version BETWEEN 1 AND 2147483647),
  checksum text NOT NULL CHECK (checksum ~ '^[a-f0-9]{64}$'),
  result text NOT NULL CHECK (result IN ('applied', 'rejected')),
  reason text CHECK (
    reason IN ('SCHEMA_UNSUPPORTED', 'INVALID_ROSTER', 'VERSION_NOT_NEWER', 'PIN_CONFLICT',
      'ACCOUNT_REVOKED')
  ),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  reported_at timestamptz,
  CHECK ((result = 'rejected') = (reason IS NOT NULL))
);
CREATE INDEX staff_roster_receipts_unreported_idx
  ON staff_roster_receipts(branch_id, recorded_at, roster_id) WHERE reported_at IS NULL;
CREATE FUNCTION guard_staff_roster_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Staff roster receipts cannot be deleted' USING ERRCODE = '23514';
  END IF;
  IF (NEW.roster_id, NEW.branch_id, NEW.version, NEW.checksum, NEW.result, NEW.reason,
      NEW.recorded_at)
    IS DISTINCT FROM
     (OLD.roster_id, OLD.branch_id, OLD.version, OLD.checksum, OLD.result, OLD.reason,
      OLD.recorded_at)
    OR OLD.reported_at IS NOT NULL OR NEW.reported_at IS NULL THEN
    RAISE EXCEPTION 'A staff roster receipt is final; it is reported once' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER staff_roster_receipt_guard BEFORE UPDATE OR DELETE ON staff_roster_receipts
FOR EACH ROW EXECUTE FUNCTION guard_staff_roster_receipt();

-- 2. The cloud PIN lookup key, next to local_pin_lookup_keys (014) ------------------------------
-- The edge runtime reads it (SELECT only) to look a PIN up under the cloud key as well.
CREATE TABLE staff_roster_pin_keys (
  branch_id uuid PRIMARY KEY REFERENCES branch_config(id),
  pin_key text NOT NULL CHECK (pin_key ~ '^[a-f0-9]{64}$'),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- 3. Accounts a roster manages (created, adopted or revoked by a roster) ------------------------
-- state: what the rosters did. 'revoked': revoked by a roster, a later roster may bring it back.
-- 'active' with local_staff.active false: revoked by the operator, never re-activated.
-- pin_login: the local_staff_pins login the last roster set for the account (NULL: none), so a
-- roster without a PIN removes only its own PIN, never one the operator set by script.
CREATE TABLE staff_roster_accounts (
  staff_id uuid PRIMARY KEY,
  branch_id uuid NOT NULL,
  employee_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('cashier', 'shift_manager')),
  state text NOT NULL CHECK (state IN ('active', 'revoked')),
  pin_login text CHECK (pin_login ~ '^[a-f0-9]{64}$'),
  version integer NOT NULL CHECK (version BETWEEN 1 AND 2147483647),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (staff_id, branch_id),
  FOREIGN KEY (staff_id, branch_id) REFERENCES local_staff(id, branch_id),
  CHECK (state = 'active' OR pin_login IS NULL)
);

-- 4. Apply one delivered roster -----------------------------------------------------------------
-- p_roster: the roster as delivered (the worker verified its checksum p_checksum and that it is
-- this branch's). p_rejection: SCHEMA_UNSUPPORTED or INVALID_ROSTER when the contract check of the
-- worker already refused it. Returns the verdict; a replay returns the stored one. A malformed
-- envelope, another branch or a receipt conflict raise (no receipt). A rejection rolls the apply
-- back to the savepoint and commits only the rejected receipt.
CREATE FUNCTION staff_roster_apply(p_roster jsonb, p_checksum text, p_rejection text DEFAULT NULL)
RETURNS TABLE(roster_result text, roster_reason text)
LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
  uuid_re constant text :=
    '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$';
  hex_re constant text := '^[a-f0-9]{64}$';
  v_branch uuid;
  v_roster uuid;
  v_version integer;
  v_prior staff_roster_receipts%ROWTYPE;
  v_reason text;
  v_entry jsonb;
  v_pin jsonb;
  v_hash text;
  v_ids uuid[] := '{}';
  v_employees uuid[] := '{}';
  v_roles text[] := '{}';
  v_names text[] := '{}';
  v_pins jsonb[] := '{}';
  v_others uuid[] := '{}';
  v_logins text[] := '{}';
  v_active integer;
  v_account staff_roster_accounts%ROWTYPE;
  v_staff local_staff%ROWTYPE;
  v_current local_staff_pins%ROWTYPE;
  v_id uuid;
  v_payload jsonb;
  i integer;
BEGIN
  -- Envelope: checked one by one (no OR chains: PL/pgSQL does not promise short-circuit casts).
  IF jsonb_typeof(p_roster) IS DISTINCT FROM 'object' OR p_checksum IS NULL
     OR p_checksum !~ hex_re THEN
    RAISE EXCEPTION 'Invalid staff roster delivery' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(p_roster->'roster_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_roster->'branch_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_roster->'version') IS DISTINCT FROM 'number' THEN
    RAISE EXCEPTION 'Invalid staff roster delivery' USING ERRCODE = '22023';
  END IF;
  IF (p_roster->>'roster_id') !~ uuid_re OR (p_roster->>'branch_id') !~ uuid_re
     OR (p_roster->>'version') !~ '^[1-9][0-9]{0,9}$' THEN
    RAISE EXCEPTION 'Invalid staff roster delivery' USING ERRCODE = '22023';
  END IF;
  IF (p_roster->>'version')::bigint > 2147483647
     OR (p_rejection IS NOT NULL AND p_rejection NOT IN ('SCHEMA_UNSUPPORTED', 'INVALID_ROSTER')) THEN
    RAISE EXCEPTION 'Invalid staff roster delivery' USING ERRCODE = '22023';
  END IF;
  v_roster := (p_roster->>'roster_id')::uuid;
  v_version := (p_roster->>'version')::integer;
  -- Serializes roster (and register settings) effects of this edge.
  SELECT b.id INTO v_branch FROM branch_config b WHERE b.id = (p_roster->>'branch_id')::uuid
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Staff roster of another branch' USING ERRCODE = '23514';
  END IF;
  SELECT * INTO v_prior FROM staff_roster_receipts r WHERE r.roster_id = v_roster;
  IF FOUND THEN
    IF v_prior.branch_id <> v_branch OR v_prior.version <> v_version
       OR v_prior.checksum <> p_checksum THEN
      RAISE EXCEPTION 'Staff roster receipt conflict' USING ERRCODE = '23505';
    END IF;
    RETURN QUERY SELECT v_prior.result, v_prior.reason;
    RETURN;
  END IF;

  v_reason := p_rejection;
  IF v_reason IS NULL THEN
    BEGIN
      -- Schema first, then the contract (packages/contracts staff-roster.ts), then the version.
      IF p_roster->'schema_version' IS DISTINCT FROM '1'::jsonb THEN
        RAISE EXCEPTION 'SCHEMA_UNSUPPORTED' USING ERRCODE = 'PSR01';
      END IF;
      IF (SELECT array_agg(k ORDER BY k COLLATE "C") FROM jsonb_object_keys(p_roster) k)
         IS DISTINCT FROM ARRAY['branch_id', 'created_at', 'pin_key', 'roster_id',
           'schema_version', 'staff', 'version'] THEN
        RAISE EXCEPTION 'INVALID_ROSTER' USING ERRCODE = 'PSR01';
      END IF;
      IF jsonb_typeof(p_roster->'created_at') IS DISTINCT FROM 'string'
         OR jsonb_typeof(p_roster->'pin_key') IS DISTINCT FROM 'string'
         OR jsonb_typeof(p_roster->'staff') IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION 'INVALID_ROSTER' USING ERRCODE = 'PSR01';
      END IF;
      IF (p_roster->>'created_at') !~
           '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$'
         OR (p_roster->>'pin_key') !~ hex_re
         OR jsonb_array_length(p_roster->'staff') > 200 THEN
        RAISE EXCEPTION 'INVALID_ROSTER' USING ERRCODE = 'PSR01';
      END IF;
      FOR v_entry IN SELECT x FROM jsonb_array_elements(p_roster->'staff') x LOOP
        IF jsonb_typeof(v_entry) IS DISTINCT FROM 'object' THEN
          RAISE EXCEPTION 'INVALID_ROSTER' USING ERRCODE = 'PSR01';
        END IF;
        IF (SELECT array_agg(k ORDER BY k COLLATE "C") FROM jsonb_object_keys(v_entry) k)
           IS DISTINCT FROM ARRAY['edge_staff_id', 'employee_id', 'name', 'pin', 'role'] THEN
          RAISE EXCEPTION 'INVALID_ROSTER' USING ERRCODE = 'PSR01';
        END IF;
        IF jsonb_typeof(v_entry->'edge_staff_id') IS DISTINCT FROM 'string'
           OR jsonb_typeof(v_entry->'employee_id') IS DISTINCT FROM 'string'
           OR jsonb_typeof(v_entry->'name') IS DISTINCT FROM 'string'
           OR jsonb_typeof(v_entry->'role') IS DISTINCT FROM 'string'
           OR jsonb_typeof(v_entry->'pin') NOT IN ('null', 'object') THEN
          RAISE EXCEPTION 'INVALID_ROSTER' USING ERRCODE = 'PSR01';
        END IF;
        IF (v_entry->>'edge_staff_id') !~ uuid_re OR (v_entry->>'employee_id') !~ uuid_re
           OR (v_entry->>'role') NOT IN ('cashier', 'shift_manager')
           OR length(btrim(v_entry->>'name')) NOT BETWEEN 1 AND 100 THEN
          RAISE EXCEPTION 'INVALID_ROSTER' USING ERRCODE = 'PSR01';
        END IF;
        v_pin := CASE WHEN jsonb_typeof(v_entry->'pin') = 'object' THEN v_entry->'pin' END;
        IF v_pin IS NOT NULL THEN
          IF (SELECT array_agg(k ORDER BY k COLLATE "C") FROM jsonb_object_keys(v_pin) k)
             IS DISTINCT FROM ARRAY['algorithm', 'login', 'salt', 'verifier']
             OR v_pin->'algorithm' IS DISTINCT FROM '"scrypt-v1"'::jsonb
             OR jsonb_typeof(v_pin->'login') IS DISTINCT FROM 'string'
             OR jsonb_typeof(v_pin->'salt') IS DISTINCT FROM 'string'
             OR jsonb_typeof(v_pin->'verifier') IS DISTINCT FROM 'string' THEN
            RAISE EXCEPTION 'INVALID_ROSTER' USING ERRCODE = 'PSR01';
          END IF;
          IF (v_pin->>'login') !~ hex_re OR (v_pin->>'salt') !~ hex_re
             OR (v_pin->>'verifier') !~ hex_re THEN
            RAISE EXCEPTION 'INVALID_ROSTER' USING ERRCODE = 'PSR01';
          END IF;
          v_logins := v_logins || (v_pin->>'login');
        END IF;
        -- edgeStaffId(employee, role) of scripts/edge-staff-id.mjs: the only ids a roster names.
        v_hash := encode(sha256(convert_to('pickchick-edge-staff-v1:'
          || lower(v_entry->>'employee_id') || ':' || (v_entry->>'role'), 'UTF8')), 'hex');
        IF (v_entry->>'edge_staff_id')::uuid <> (substr(v_hash, 1, 12) || '8' || substr(v_hash, 14, 3)
             || substr('89ab', ((position(substr(v_hash, 17, 1) IN '0123456789abcdef') - 1) & 3) + 1, 1)
             || substr(v_hash, 18, 15))::uuid THEN
          RAISE EXCEPTION 'INVALID_ROSTER' USING ERRCODE = 'PSR01';
        END IF;
        -- The account of the other roster role of the same employee (a role change revokes it).
        v_hash := encode(sha256(convert_to('pickchick-edge-staff-v1:'
          || lower(v_entry->>'employee_id') || ':'
          || CASE WHEN v_entry->>'role' = 'cashier' THEN 'shift_manager' ELSE 'cashier' END,
          'UTF8')), 'hex');
        v_others := v_others || (substr(v_hash, 1, 12) || '8' || substr(v_hash, 14, 3)
          || substr('89ab', ((position(substr(v_hash, 17, 1) IN '0123456789abcdef') - 1) & 3) + 1, 1)
          || substr(v_hash, 18, 15))::uuid;
        v_ids := v_ids || (v_entry->>'edge_staff_id')::uuid;
        v_employees := v_employees || (v_entry->>'employee_id')::uuid;
        v_roles := v_roles || (v_entry->>'role');
        v_names := v_names || btrim(v_entry->>'name');
        v_pins := v_pins || v_pin;
      END LOOP;
      IF (SELECT count(DISTINCT x) FROM unnest(v_ids) x) <> cardinality(v_ids)
         OR (SELECT count(DISTINCT x) FROM unnest(v_employees) x) <> cardinality(v_employees)
         OR (SELECT count(DISTINCT x) FROM unnest(v_logins) x) <> cardinality(v_logins) THEN
        RAISE EXCEPTION 'INVALID_ROSTER' USING ERRCODE = 'PSR01';
      END IF;
      SELECT a.version INTO v_active FROM staff_roster_active a WHERE a.branch_id = v_branch;
      IF FOUND AND v_active >= v_version THEN
        RAISE EXCEPTION 'VERSION_NOT_NEWER' USING ERRCODE = 'PSR01';
      END IF;

      -- Every account this roster may touch, locked in id order before any credential row (PIN
      -- login locks the account first, then its PIN row: no deadlock).
      PERFORM 1 FROM local_staff s
        WHERE s.id = ANY(v_ids) OR s.id = ANY(v_others)
          OR s.id IN (SELECT a.staff_id FROM staff_roster_accounts a WHERE a.branch_id = v_branch)
        ORDER BY s.id FOR UPDATE;
      -- An account of the roster must have its role; an account revoked by anyone but a roster
      -- (the operator) is never re-activated.
      FOR i IN 1 .. cardinality(v_ids) LOOP
        SELECT * INTO v_staff FROM local_staff s WHERE s.id = v_ids[i];
        CONTINUE WHEN NOT FOUND;
        IF v_staff.branch_id <> v_branch OR v_staff.role <> v_roles[i] THEN
          RAISE EXCEPTION 'INVALID_ROSTER' USING ERRCODE = 'PSR01';
        END IF;
        IF NOT v_staff.active AND NOT EXISTS(SELECT 1 FROM staff_roster_accounts a
             WHERE a.staff_id = v_staff.id AND a.state = 'revoked') THEN
          RAISE EXCEPTION 'ACCOUNT_REVOKED' USING ERRCODE = 'PSR01';
        END IF;
      END LOOP;

      -- Revoke: roster accounts no longer listed, and the other-role account of a listed
      -- employee (role change). Sessions end; no credential stays with a revoked roster account.
      FOR v_id IN
        SELECT s.id FROM local_staff s
        WHERE s.branch_id = v_branch AND s.active AND NOT (s.id = ANY(v_ids))
          AND (s.id = ANY(v_others) OR EXISTS(SELECT 1 FROM staff_roster_accounts a
                 WHERE a.staff_id = s.id AND a.state = 'active'))
        ORDER BY s.id
      LOOP
        UPDATE local_staff SET active = false WHERE id = v_id;
        UPDATE staff_sessions SET revoked = true WHERE staff_id = v_id AND NOT revoked;
        DELETE FROM local_staff_pins WHERE staff_id = v_id;
        DELETE FROM local_staff_passwords WHERE staff_id = v_id;
        i := array_position(v_others, v_id);
        INSERT INTO staff_roster_accounts(staff_id, branch_id, employee_id, role, state, pin_login,
            version)
          SELECT v_id, v_branch, v_employees[i],
            CASE WHEN v_roles[i] = 'cashier' THEN 'shift_manager' ELSE 'cashier' END,
            'revoked', NULL, v_version
          WHERE i IS NOT NULL
        ON CONFLICT (staff_id) DO UPDATE SET state = 'revoked', pin_login = NULL,
          version = EXCLUDED.version, updated_at = clock_timestamp();
        UPDATE staff_roster_accounts SET state = 'revoked', pin_login = NULL, version = v_version,
            updated_at = clock_timestamp()
          WHERE staff_id = v_id AND state = 'active';
        INSERT INTO local_audit(id, branch_id, staff_id, action, resource_id)
          VALUES (gen_random_uuid(), v_branch, v_id, 'staff.roster_revoked', v_roster);
      END LOOP;

      -- A roster account the operator revoked that this roster no longer lists keeps no roster
      -- PIN (it stays operator-revoked: never re-activated by a roster).
      DELETE FROM local_staff_pins p USING staff_roster_accounts a, local_staff s
        WHERE p.staff_id = a.staff_id AND p.login = a.pin_login AND s.id = a.staff_id
          AND a.branch_id = v_branch AND a.state = 'active' AND NOT s.active
          AND NOT (a.staff_id = ANY(v_ids));
      UPDATE staff_roster_accounts a SET pin_login = NULL, version = v_version,
          updated_at = clock_timestamp()
        FROM local_staff s
        WHERE s.id = a.staff_id AND a.branch_id = v_branch AND a.state = 'active' AND NOT s.active
          AND NOT (a.staff_id = ANY(v_ids)) AND a.pin_login IS NOT NULL;

      -- PIN rows that change: a roster PIN replaces any PIN of the person; no roster PIN removes
      -- only the PIN an earlier roster set. Removed first, so logins may move between people.
      FOR i IN 1 .. cardinality(v_ids) LOOP
        SELECT * INTO v_current FROM local_staff_pins p WHERE p.staff_id = v_ids[i];
        CONTINUE WHEN NOT FOUND;
        SELECT * INTO v_account FROM staff_roster_accounts a WHERE a.staff_id = v_ids[i];
        IF (v_pins[i] IS NOT NULL AND (v_current.login, v_current.salt, v_current.verifier)
              IS DISTINCT FROM (v_pins[i]->>'login', v_pins[i]->>'salt', v_pins[i]->>'verifier'))
           OR (v_pins[i] IS NULL AND v_account.pin_login IS NOT NULL
               AND v_current.login = v_account.pin_login) THEN
          DELETE FROM local_staff_pins WHERE staff_id = v_ids[i];
          UPDATE staff_sessions SET revoked = true WHERE staff_id = v_ids[i] AND NOT revoked;
          IF v_pins[i] IS NULL THEN
            INSERT INTO local_audit(id, branch_id, staff_id, action, resource_id)
              VALUES (gen_random_uuid(), v_branch, v_ids[i], 'staff.roster_pin_cleared', v_roster);
          END IF;
        END IF;
      END LOOP;
      -- A roster PIN must not be the login of an account outside this roster.
      IF EXISTS(SELECT 1 FROM local_staff_pins p WHERE p.branch_id = v_branch
                  AND p.login = ANY(v_logins) AND NOT (p.staff_id = ANY(v_ids))) THEN
        RAISE EXCEPTION 'PIN_CONFLICT' USING ERRCODE = 'PSR01';
      END IF;

      -- Accounts: new, adopted (operator path), re-activated (revoked by a roster) or renamed.
      FOR i IN 1 .. cardinality(v_ids) LOOP
        SELECT * INTO v_staff FROM local_staff s WHERE s.id = v_ids[i];
        IF NOT FOUND THEN
          INSERT INTO local_staff(id, branch_id, name, role, access_expires_at)
            VALUES (v_ids[i], v_branch, v_names[i], v_roles[i],
              clock_timestamp() + interval '8 hours');
          INSERT INTO local_audit(id, branch_id, staff_id, action, resource_id)
            VALUES (gen_random_uuid(), v_branch, v_ids[i], 'staff.roster_provisioned', v_roster);
        ELSE
          IF NOT v_staff.active THEN
            UPDATE local_staff SET active = true, name = v_names[i],
                access_expires_at = clock_timestamp() + interval '8 hours'
              WHERE id = v_ids[i];
            INSERT INTO local_audit(id, branch_id, staff_id, action, resource_id)
              VALUES (gen_random_uuid(), v_branch, v_ids[i], 'staff.roster_reactivated', v_roster);
          ELSIF v_staff.name <> v_names[i] THEN
            UPDATE local_staff SET name = v_names[i] WHERE id = v_ids[i];
            INSERT INTO local_audit(id, branch_id, staff_id, action, resource_id)
              VALUES (gen_random_uuid(), v_branch, v_ids[i], 'staff.roster_renamed', v_roster);
          END IF;
          IF NOT EXISTS(SELECT 1 FROM staff_roster_accounts a WHERE a.staff_id = v_ids[i]) THEN
            INSERT INTO local_audit(id, branch_id, staff_id, action, resource_id)
              VALUES (gen_random_uuid(), v_branch, v_ids[i], 'staff.roster_adopted', v_roster);
          END IF;
        END IF;
        IF v_pins[i] IS NOT NULL AND NOT EXISTS(SELECT 1 FROM local_staff_pins p
             WHERE p.staff_id = v_ids[i]) THEN
          INSERT INTO local_staff_pins(staff_id, branch_id, login, algorithm, salt, verifier)
            VALUES (v_ids[i], v_branch, v_pins[i]->>'login', 'scrypt-v1', v_pins[i]->>'salt',
              v_pins[i]->>'verifier');
          UPDATE staff_sessions SET revoked = true WHERE staff_id = v_ids[i] AND NOT revoked;
          INSERT INTO local_audit(id, branch_id, staff_id, action, resource_id)
            VALUES (gen_random_uuid(), v_branch, v_ids[i], 'staff.roster_pin_set', v_roster);
        END IF;
        -- A PIN an earlier roster set and this one omits was removed above.
        INSERT INTO staff_roster_accounts(staff_id, branch_id, employee_id, role, state, pin_login,
            version)
          VALUES (v_ids[i], v_branch, v_employees[i], v_roles[i], 'active', v_pins[i]->>'login',
            v_version)
        ON CONFLICT (staff_id) DO UPDATE SET employee_id = EXCLUDED.employee_id,
          role = EXCLUDED.role, state = 'active', pin_login = EXCLUDED.pin_login,
          version = EXCLUDED.version, updated_at = clock_timestamp();
      END LOOP;

      INSERT INTO staff_roster_pin_keys(branch_id, pin_key) VALUES (v_branch, p_roster->>'pin_key')
      ON CONFLICT (branch_id) DO UPDATE SET pin_key = EXCLUDED.pin_key,
        updated_at = clock_timestamp()
        WHERE staff_roster_pin_keys.pin_key <> EXCLUDED.pin_key;
      -- The snapshot keeps who was on the roster, not the key or any PIN material.
      SELECT jsonb_agg(CASE WHEN jsonb_typeof(x->'pin') = 'object'
                         THEN jsonb_set(x, '{pin}', '{"algorithm":"scrypt-v1"}'::jsonb) ELSE x END
                       ORDER BY o)
        INTO v_payload FROM jsonb_array_elements(p_roster->'staff') WITH ORDINALITY t(x, o);
      INSERT INTO staff_roster_snapshots(roster_id, branch_id, version, schema_version, payload,
          checksum)
        VALUES (v_roster, v_branch, v_version, 1,
          jsonb_set(p_roster - 'pin_key', '{staff}', COALESCE(v_payload, '[]'::jsonb)), p_checksum);
      INSERT INTO staff_roster_active(branch_id, roster_id, version)
        VALUES (v_branch, v_roster, v_version)
      ON CONFLICT (branch_id) DO UPDATE SET roster_id = EXCLUDED.roster_id,
        version = EXCLUDED.version, activated_at = clock_timestamp();
    EXCEPTION WHEN SQLSTATE 'PSR01' THEN
      GET STACKED DIAGNOSTICS v_reason = MESSAGE_TEXT;
    END;
  END IF;
  IF v_reason IS NOT NULL AND v_reason NOT IN ('SCHEMA_UNSUPPORTED', 'INVALID_ROSTER',
       'VERSION_NOT_NEWER', 'PIN_CONFLICT', 'ACCOUNT_REVOKED') THEN
    RAISE EXCEPTION 'Unexpected staff roster verdict' USING ERRCODE = 'XX000';
  END IF;
  INSERT INTO staff_roster_receipts(roster_id, branch_id, version, checksum, result, reason)
    VALUES (v_roster, v_branch, v_version, p_checksum,
      CASE WHEN v_reason IS NULL THEN 'applied' ELSE 'rejected' END, v_reason);
  RETURN QUERY SELECT CASE WHEN v_reason IS NULL THEN 'applied' ELSE 'rejected' END, v_reason;
END $$;
-- Pin the owner-controlled schema, including in isolated integration-test schemas (023).
DO $$ BEGIN
  EXECUTE format('ALTER FUNCTION %I.staff_roster_apply(jsonb,text,text) SET search_path = pg_catalog, %I, pg_temp',
    current_schema(), current_schema());
END $$;
-- Only the reviewed grant tools give EXECUTE, to the menu-sync worker role alone.
REVOKE ALL ON FUNCTION staff_roster_apply(jsonb, text, text) FROM PUBLIC;
