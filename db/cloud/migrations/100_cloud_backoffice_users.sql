-- «Администрирование», slice 1 «Пользователи и роли» (owner 05.12.2026;
-- docs/operations/backoffice-admin.md «Срез 1»): as in iiko, the owner invites a person to the
-- cabinet, chooses the role per point, disables the access with one button, and keeps his own
-- roles (a subset of the rights) next to the ready ones. Additive only: four new relations, three
-- nullable columns and a wider source CHECK of bo_access_audit, and three narrow SECURITY DEFINER
-- functions for the rows of older tables the API never writes directly.
--
-- Decisions:
-- 1. bo_roles holds the ready roles (organization_id NULL, system) with the rights of
--    packages/backoffice-core/src/roles.ts today (a unit test compares them) and the own roles of an
--    organization. A ready role changes only by a migration (guard trigger); the runtime always takes
--    the rights of a ready role from the code, so the P1/P2 features and the calculator keep working
--    exactly as before. An own role changes in place with revision + 1 and the before/after rights in
--    bo_access_audit; it is never deleted.
-- 2. bo_user_roles is the journal of the role of a person on a point: the latest row per actor and
--    branch is in force, role_id NULL withdraws the access there. Without a row the role is computed
--    from bo_access_grants and bo_role_designations exactly as before.
-- 3. bo_cabinet_accounts: the login and the scrypt verifier of a person whose login lives in the
--    database (catalog_managers.id), state invited|active|disabled, the SHA-256 of the one-time
--    invite and its expiry, the failed attempts and the pause. Logins of the private staff file are
--    not here and stay as they are.
-- 4. bo_cabinet_sessions: the SHA-256 of a session bearer the cabinet server receives at sign-in.
--    Only revoked_at may be set (once); never deleted.
-- 5. bo_access_audit gets source 'cabinet' with who did it (issued_by), the reason, the action and
--    the organization; the old trusted rows are unchanged. Its source CHECK of 017 is found by what
--    it is and must exist exactly once.
-- 6. The API role never gets a right on catalog_managers, catalog_manager_branches or
--    bo_access_audit (other grant scripts reset those tables): it calls the three functions below,
--    EXECUTE granted by `admin-users-owner.mjs grants on`.
--
-- Applied by `admin-users-owner.mjs deploy-100` (strict ledger, one transaction).

DO $bo100$
DECLARE
 found text[];
BEGIN
 SELECT array_agg(c.conname ORDER BY c.conname) INTO found FROM pg_constraint c
  WHERE c.conrelid='bo_access_audit'::regclass AND c.contype='c'
    AND c.conkey=ARRAY[(SELECT a.attnum FROM pg_attribute a
      WHERE a.attrelid='bo_access_audit'::regclass AND a.attname='source')]
    AND pg_get_constraintdef(c.oid) LIKE '%trusted_local_setup%';
 IF coalesce(array_length(found,1),0)<>1 THEN
  RAISE EXCEPTION 'bo_access_audit.source: the check of 017 not found exactly once: %', found;
 END IF;
 EXECUTE format('ALTER TABLE bo_access_audit DROP CONSTRAINT %I',found[1]);
END
$bo100$;

-- 1. Roles (decision 1).
CREATE TABLE bo_roles (
 id uuid PRIMARY KEY,
 organization_id uuid REFERENCES organizations(id),
 code text NOT NULL CHECK(code ~ '^[a-z][a-z0-9_]{1,39}$'),
 name text NOT NULL CHECK(length(btrim(name)) BETWEEN 2 AND 60 AND name=btrim(name)),
 base_role text NOT NULL CHECK(base_role IN ('owner','manager','shift_manager','accountant','analyst')),
 permissions text[] NOT NULL CHECK(cardinality(permissions) BETWEEN 1 AND 100
  AND array_position(permissions,NULL) IS NULL),
 system boolean NOT NULL,
 revision integer NOT NULL CHECK(revision BETWEEN 1 AND 2147483647),
 created_by uuid REFERENCES catalog_managers(id),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK(system=(organization_id IS NULL)),
 CHECK(system OR created_by IS NOT NULL),
 CHECK(system OR NOT ('admin.users'=ANY(permissions)))
);
CREATE UNIQUE INDEX bo_roles_system_code_idx ON bo_roles(code) WHERE system;
CREATE UNIQUE INDEX bo_roles_org_code_idx ON bo_roles(organization_id,code) WHERE NOT system;
CREATE UNIQUE INDEX bo_roles_org_name_idx ON bo_roles(organization_id,lower(name)) WHERE NOT system;
CREATE FUNCTION bo_roles_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' OR OLD.system THEN
  RAISE EXCEPTION 'Ready roles change only by a migration; roles are never deleted' USING ERRCODE='23514';
 END IF;
 IF (NEW.id,NEW.organization_id,NEW.code,NEW.system,NEW.created_by,NEW.created_at)
   IS DISTINCT FROM (OLD.id,OLD.organization_id,OLD.code,OLD.system,OLD.created_by,OLD.created_at)
   OR NEW.revision<>OLD.revision+1 OR NEW.updated_at<OLD.updated_at THEN
  RAISE EXCEPTION 'An own role only moves forward' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER bo_roles_guard BEFORE UPDATE OR DELETE ON bo_roles
 FOR EACH ROW EXECUTE FUNCTION bo_roles_guard();

-- The ready roles: the rights of roles.ts on 05.12.2026 (P0, then P1, then P2), owner = manager
-- plus admin.users.
INSERT INTO bo_roles(id,organization_id,code,name,base_role,permissions,system,revision) VALUES
('b0000100-0000-4000-8000-000000000001',NULL,'owner','Владелец','owner',ARRAY[
 'reports.read','finance.read','finance.write','reconciliation.read','reconciliation.write',
 'workforce.read','workforce.write','records.write','devices.write','restore_reviews.write',
 'stops.write','orders.cancel','orders.refund','stock.receipt','stock.waste','stock.count',
 'stock.production','stock.reverse','menu_links.write','menu_links.approve','stock.settings',
 'consumption.write','manager_shifts.write','manager_shifts.template','staff.positions',
 'discounts.write','stock_records.write','nomenclature.write','charts.write','charts.write_past',
 'store_docs.write','store_docs.write_past','register.settings','cash_shifts.accept','staff.pin',
 'suppliers.write','supply.write','supply.close','staff.assign','staff.assign_override',
 'admin.users'],true,1),
('b0000100-0000-4000-8000-000000000002',NULL,'manager','Управляющий','manager',ARRAY[
 'reports.read','finance.read','finance.write','reconciliation.read','reconciliation.write',
 'workforce.read','workforce.write','records.write','devices.write','restore_reviews.write',
 'stops.write','orders.cancel','orders.refund','stock.receipt','stock.waste','stock.count',
 'stock.production','stock.reverse','menu_links.write','menu_links.approve','stock.settings',
 'consumption.write','manager_shifts.write','manager_shifts.template','staff.positions',
 'discounts.write','stock_records.write','nomenclature.write','charts.write','charts.write_past',
 'store_docs.write','store_docs.write_past','register.settings','cash_shifts.accept','staff.pin',
 'suppliers.write','supply.write','supply.close','staff.assign','staff.assign_override'],true,1),
('b0000100-0000-4000-8000-000000000003',NULL,'shift_manager','Старший смены','shift_manager',ARRAY[
 'reports.read','stops.write','orders.cancel','orders.refund','stock.receipt','stock.waste',
 'stock.count','consumption.write','manager_shifts.write','store_docs.write','cash_shifts.accept',
 'supply.write','staff.assign'],true,1),
('b0000100-0000-4000-8000-000000000004',NULL,'accountant','Бухгалтер','accountant',ARRAY[
 'reports.read','finance.read','finance.write','reconciliation.read','reconciliation.write',
 'workforce.read','stock.receipt','stock.reverse','suppliers.write'],true,1),
('b0000100-0000-4000-8000-000000000005',NULL,'analyst','Аналитик','analyst',ARRAY[
 'reports.read','finance.read','reconciliation.read','workforce.read'],true,1);

-- 2. The role of a person on a point (decision 2). The first owner comes from
-- `admin-users-owner.mjs owner` (trusted_local_setup, no issuer).
CREATE TABLE bo_user_roles (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 actor_id uuid NOT NULL,
 organization_id uuid NOT NULL,
 branch_id uuid NOT NULL,
 role_id uuid REFERENCES bo_roles(id),
 reason text NOT NULL CHECK(length(reason) BETWEEN 3 AND 500),
 issued_by uuid REFERENCES catalog_managers(id),
 source text NOT NULL CHECK(source IN ('cabinet','trusted_local_setup')),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY(actor_id,organization_id) REFERENCES catalog_managers(id,organization_id),
 FOREIGN KEY(branch_id,organization_id) REFERENCES branches(id,organization_id),
 CHECK((source='cabinet')=(issued_by IS NOT NULL))
);
CREATE INDEX bo_user_roles_actor_idx ON bo_user_roles(actor_id,branch_id,id DESC);
CREATE INDEX bo_user_roles_org_idx ON bo_user_roles(organization_id,id DESC);
CREATE TRIGGER bo_user_roles_immutable BEFORE UPDATE OR DELETE ON bo_user_roles
 FOR EACH ROW EXECUTE FUNCTION commerce_immutable();

-- 3. Database logins (decision 3). The username follows STAFF_USERNAME of the cabinet server.
CREATE TABLE bo_cabinet_accounts (
 actor_id uuid PRIMARY KEY,
 organization_id uuid NOT NULL,
 username text NOT NULL UNIQUE CHECK(username ~ '^[a-z][a-z0-9._-]{1,31}$'),
 state text NOT NULL CHECK(state IN ('invited','active','disabled')),
 password_salt text CHECK(password_salt ~ '^[a-f0-9]{32}$'),
 password_hash text CHECK(password_hash ~ '^[a-f0-9]{64}$'),
 invite_hash text UNIQUE CHECK(invite_hash ~ '^[a-f0-9]{64}$'),
 invite_expires_at timestamptz,
 failed_attempts integer NOT NULL DEFAULT 0 CHECK(failed_attempts BETWEEN 0 AND 1000),
 locked_until timestamptz,
 last_login_at timestamptz,
 password_changed_at timestamptz,
 created_by uuid REFERENCES catalog_managers(id),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY(actor_id,organization_id) REFERENCES catalog_managers(id,organization_id),
 CHECK((password_salt IS NULL)=(password_hash IS NULL)),
 CHECK((invite_hash IS NULL)=(invite_expires_at IS NULL)),
 CHECK(state<>'active' OR password_hash IS NOT NULL)
);
CREATE FUNCTION bo_cabinet_accounts_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Cabinet accounts are never deleted' USING ERRCODE='23514'; END IF;
 IF (NEW.actor_id,NEW.organization_id,NEW.username,NEW.created_by,NEW.created_at)
   IS DISTINCT FROM (OLD.actor_id,OLD.organization_id,OLD.username,OLD.created_by,OLD.created_at) THEN
  RAISE EXCEPTION 'Cabinet account identity is fixed' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER bo_cabinet_accounts_guard BEFORE UPDATE OR DELETE ON bo_cabinet_accounts
 FOR EACH ROW EXECUTE FUNCTION bo_cabinet_accounts_guard();

-- 4. Sessions of the cabinet server (decision 4): 12 hours, or 30 days with «Не выходить».
CREATE TABLE bo_cabinet_sessions (
 token_hash text PRIMARY KEY CHECK(token_hash ~ '^[a-f0-9]{64}$'),
 actor_id uuid NOT NULL REFERENCES bo_cabinet_accounts(actor_id),
 issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 expires_at timestamptz NOT NULL,
 revoked_at timestamptz,
 CHECK(expires_at>issued_at AND expires_at<=issued_at+interval '31 days'),
 CHECK(revoked_at IS NULL OR revoked_at>=issued_at)
);
CREATE INDEX bo_cabinet_sessions_live_idx ON bo_cabinet_sessions(actor_id) WHERE revoked_at IS NULL;
CREATE FUNCTION bo_cabinet_sessions_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Cabinet sessions are never deleted' USING ERRCODE='23514'; END IF;
 IF (NEW.token_hash,NEW.actor_id,NEW.issued_at,NEW.expires_at)
   IS DISTINCT FROM (OLD.token_hash,OLD.actor_id,OLD.issued_at,OLD.expires_at)
   OR OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL THEN
  RAISE EXCEPTION 'A cabinet session is only revoked, once' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER bo_cabinet_sessions_guard BEFORE UPDATE OR DELETE ON bo_cabinet_sessions
 FOR EACH ROW EXECUTE FUNCTION bo_cabinet_sessions_guard();

-- 5. The journal of access changes (decision 5). Old rows: trusted, branch and role set as before.
ALTER TABLE bo_access_audit ADD COLUMN organization_id uuid REFERENCES organizations(id);
ALTER TABLE bo_access_audit ADD COLUMN issued_by uuid REFERENCES catalog_managers(id);
ALTER TABLE bo_access_audit ADD COLUMN reason text CHECK(length(reason) BETWEEN 3 AND 500);
ALTER TABLE bo_access_audit ADD COLUMN action text
 CHECK(action IN ('invite','set_role','disable','enable','reset_password','save_role','owner'));
ALTER TABLE bo_access_audit ADD COLUMN details jsonb CHECK(jsonb_typeof(details)='object');
ALTER TABLE bo_access_audit ALTER COLUMN branch_id DROP NOT NULL;
ALTER TABLE bo_access_audit ALTER COLUMN role DROP NOT NULL;
ALTER TABLE bo_access_audit ADD CONSTRAINT bo_access_audit_source_100_check CHECK(
 (source='trusted_local_setup' AND issued_by IS NULL AND role IS NOT NULL AND branch_id IS NOT NULL)
 OR (source='cabinet' AND issued_by IS NOT NULL AND reason IS NOT NULL AND action IS NOT NULL
   AND organization_id IS NOT NULL));
CREATE INDEX bo_access_audit_org_idx ON bo_access_audit(organization_id,created_at DESC)
 WHERE organization_id IS NOT NULL;

-- 6. The three writes to older tables (decision 6). Each checks what it may write.
-- A new person of the cabinet: catalog_managers row with a bearer nobody knows (the person signs in
-- with a cabinet session only).
CREATE FUNCTION bo_cabinet_add_manager(p_id uuid, p_organization_id uuid, p_name text, p_token_hash text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
 IF p_id IS NULL OR p_organization_id IS NULL OR p_name IS NULL OR p_token_hash IS NULL THEN
  RAISE EXCEPTION 'Invalid cabinet manager' USING ERRCODE='22023';
 END IF;
 INSERT INTO catalog_managers(id,organization_id,name,token_hash)
  VALUES(p_id,p_organization_id,p_name,p_token_hash);
END $$;
-- The point scope of a person, only within the organization of both (the foreign keys).
CREATE FUNCTION bo_cabinet_add_branch(p_actor_id uuid, p_organization_id uuid, p_branch_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
 IF p_actor_id IS NULL OR p_organization_id IS NULL OR p_branch_id IS NULL THEN
  RAISE EXCEPTION 'Invalid cabinet branch' USING ERRCODE='22023';
 END IF;
 INSERT INTO catalog_manager_branches(actor_id,organization_id,branch_id)
  VALUES(p_actor_id,p_organization_id,p_branch_id) ON CONFLICT DO NOTHING;
END $$;
-- A cabinet row of the journal; never a trusted one.
CREATE FUNCTION bo_cabinet_audit(p_actor_id uuid, p_organization_id uuid, p_branch_id uuid,
 p_previous_role text, p_role text, p_issued_by uuid, p_reason text, p_action text, p_details jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
 INSERT INTO bo_access_audit(id,actor_id,branch_id,previous_role,role,source,organization_id,
  issued_by,reason,action,details)
 VALUES(gen_random_uuid(),p_actor_id,p_branch_id,p_previous_role,p_role,'cabinet',p_organization_id,
  p_issued_by,p_reason,p_action,p_details);
END $$;
-- Each function resolves names only in the schema of this migration (public in the cloud).
DO $bo100fn$
BEGIN
 EXECUTE format('ALTER FUNCTION bo_cabinet_add_manager(uuid,uuid,text,text) SET search_path=%I,pg_temp',current_schema());
 EXECUTE format('ALTER FUNCTION bo_cabinet_add_branch(uuid,uuid,uuid) SET search_path=%I,pg_temp',current_schema());
 EXECUTE format('ALTER FUNCTION bo_cabinet_audit(uuid,uuid,uuid,text,text,uuid,text,text,jsonb) SET search_path=%I,pg_temp',current_schema());
END
$bo100fn$;
REVOKE ALL ON FUNCTION bo_cabinet_add_manager(uuid,uuid,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION bo_cabinet_add_branch(uuid,uuid,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION bo_cabinet_audit(uuid,uuid,uuid,text,text,uuid,text,text,jsonb) FROM PUBLIC;
