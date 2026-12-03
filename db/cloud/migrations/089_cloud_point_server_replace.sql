-- «Заменить сервер точки» (owner 03.12.2026: «делай сервером новый двухэкранный моноблок через
-- «Установить основную кассу»»). Until now a point had one order transport and one register sales
-- stream for ever (014, 016): a new server could only take over with the move kit, as a copy of the
-- old one. Now a manager can retire the point's server in the back office; the point then has no
-- server, and the next main register installs from a 4-digit code (087, 088) as on a new point.
--
-- Retiring is the replacement protocol that 014 and device-registry.ts wait for:
--  * the old edge is revoked (devices.status). Every edge request authenticates with
--    `status='active' ... FOR SHARE` (menu-sync identity.ts), so from the commit on the old server
--    is fenced: nothing it sends is accepted any more, whatever it still has queued;
--  * its order transport and register stream bindings stay, inactive and retired, because the
--    orders and events they received reference them; a retired binding never becomes active again;
--  * the registers and screens paired to the old server are revoked with it: they are paired with
--    the old server's own database and are paired again with the new one.
-- Branch-wide lookups keep their meaning: «the point has a transport» (EXISTS) stays true across a
-- replacement, and a single-row lookup takes the current binding, else the latest retired one
-- (inactive, so «not ready» until the new server is installed). Retiring is one call of
-- retire_point_server, owned by the database owner; the API role gets EXECUTE on it only through
-- infra/staging/point-server-replace-grants.mjs, never UPDATE of devices or bindings.

ALTER TABLE fulfillment_transport_bindings ADD COLUMN retired_at timestamptz;
ALTER TABLE fulfillment_transport_bindings
  ADD CONSTRAINT fulfillment_transport_bindings_retired_check CHECK (retired_at IS NULL OR NOT active);
ALTER TABLE fulfillment_transport_bindings DROP CONSTRAINT fulfillment_transport_bindings_pkey;
CREATE UNIQUE INDEX fulfillment_transport_bindings_current_idx ON fulfillment_transport_bindings(branch_id)
  WHERE retired_at IS NULL;
CREATE INDEX fulfillment_transport_bindings_branch_idx ON fulfillment_transport_bindings(branch_id, retired_at);

CREATE OR REPLACE FUNCTION fulfillment_transport_binding_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Transport ownership cannot be deleted' USING ERRCODE='23514'; END IF;
 IF (to_jsonb(NEW)-ARRAY['active','lock_anchor','retired_at']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['active','lock_anchor','retired_at'])
 THEN RAISE EXCEPTION 'Transport ownership is immutable' USING ERRCODE='23514'; END IF;
 -- Retiring happens once and is final: a retired binding keeps its time and stays inactive.
 IF OLD.retired_at IS NOT NULL AND (NEW.retired_at IS DISTINCT FROM OLD.retired_at OR NEW.active)
 THEN RAISE EXCEPTION 'Retired transport is final' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;

ALTER TABLE pos_order_sync_bindings ADD COLUMN retired_at timestamptz;
ALTER TABLE pos_order_sync_bindings
  ADD CONSTRAINT pos_order_sync_bindings_retired_check CHECK (retired_at IS NULL OR NOT active);
ALTER TABLE pos_order_sync_bindings DROP CONSTRAINT pos_order_sync_bindings_pkey;
CREATE UNIQUE INDEX pos_order_sync_bindings_current_idx ON pos_order_sync_bindings(branch_id)
  WHERE retired_at IS NULL;
CREATE INDEX pos_order_sync_bindings_branch_idx ON pos_order_sync_bindings(branch_id, retired_at);

CREATE OR REPLACE FUNCTION guard_pos_sync_binding() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' OR ROW(NEW.branch_id,NEW.organization_id,NEW.device_id,NEW.producer_id)
    IS DISTINCT FROM ROW(OLD.branch_id,OLD.organization_id,OLD.device_id,OLD.producer_id) THEN
    RAISE EXCEPTION 'POS producer ownership is immutable' USING ERRCODE='23514';
  END IF;
  IF OLD.retired_at IS NOT NULL AND (NEW.retired_at IS DISTINCT FROM OLD.retired_at OR NEW.active) THEN
    RAISE EXCEPTION 'Retired POS producer is final' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END; $$;

-- Who retired which server, when and why. Append-only.
CREATE TABLE point_server_retirements (
 id uuid PRIMARY KEY,
 organization_id uuid NOT NULL,
 branch_id uuid NOT NULL,
 device_id uuid NOT NULL,
 actor_id uuid NOT NULL,
 request_id uuid NOT NULL,
 reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 3 AND 500),
 retired_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE (device_id),
 FOREIGN KEY (branch_id, organization_id) REFERENCES branches(id, organization_id),
 FOREIGN KEY (device_id, branch_id) REFERENCES devices(id, branch_id),
 FOREIGN KEY (actor_id, organization_id) REFERENCES catalog_managers(id, organization_id)
);
CREATE INDEX point_server_retirements_branch_idx ON point_server_retirements(branch_id, retired_at DESC);
CREATE INDEX point_server_retirements_request_idx ON point_server_retirements(actor_id, request_id);
CREATE TRIGGER point_server_retirements_immutable BEFORE UPDATE OR DELETE ON point_server_retirements
  FOR EACH ROW EXECUTE FUNCTION commerce_immutable();

ALTER TABLE device_audit DROP CONSTRAINT device_audit_actor_check;
ALTER TABLE device_audit ADD CONSTRAINT device_audit_actor_check
  CHECK (actor IN ('local_setup', 'point_install', 'point_replace'));

-- Retire the server of a point: the caller has checked that the actor is a manager of the point.
-- Returns the retired edge devices (none when the point has no server: nothing changes then).
CREATE FUNCTION retire_point_server(p_branch uuid, p_organization uuid, p_actor uuid,
  p_request uuid, p_reason text)
RETURNS TABLE(device_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path FROM CURRENT AS $$
DECLARE edge uuid;
BEGIN
 IF p_branch IS NULL OR p_organization IS NULL OR p_actor IS NULL OR p_request IS NULL
    OR p_reason IS NULL OR length(btrim(p_reason)) NOT BETWEEN 3 AND 500 THEN
  RAISE EXCEPTION 'Invalid point server retirement' USING ERRCODE='22023';
 END IF;
 IF NOT EXISTS(SELECT 1 FROM branches b WHERE b.id=p_branch AND b.organization_id=p_organization) THEN
  RAISE EXCEPTION 'Invalid point server retirement' USING ERRCODE='22023';
 END IF;
 -- The same locks as the code install and the operator transport setup of the point.
 PERFORM pg_advisory_xact_lock(hashtextextended('point-install:'||p_branch::text,0));
 PERFORM pg_advisory_xact_lock(hashtextextended('transport-setup:'||p_branch::text,0));
 FOR edge IN
  SELECT d.id FROM devices d WHERE d.branch_id=p_branch AND d.kind='edge' AND d.status<>'revoked'
  UNION
  SELECT t.device_id FROM fulfillment_transport_bindings t WHERE t.branch_id=p_branch AND t.retired_at IS NULL
  UNION
  SELECT s.device_id FROM pos_order_sync_bindings s WHERE s.branch_id=p_branch AND s.retired_at IS NULL
  ORDER BY 1
 LOOP
  -- Fences the old server: its next request waits for this commit and is then refused.
  UPDATE devices d SET status='revoked' WHERE d.id=edge AND d.status<>'revoked';
  INSERT INTO device_audit(id,device_id,action,actor) VALUES(gen_random_uuid(),edge,'revoked','point_replace');
  UPDATE fulfillment_transport_bindings t SET active=false, retired_at=clock_timestamp()
   WHERE t.device_id=edge AND t.retired_at IS NULL;
  UPDATE pos_order_sync_bindings s SET active=false, retired_at=clock_timestamp()
   WHERE s.device_id=edge AND s.retired_at IS NULL;
  -- Registers and screens paired with the old server's database.
  UPDATE devices d SET status='revoked' FROM device_terminal_registry r
   WHERE r.device_id=d.id AND r.edge_device_id=edge AND r.branch_id=p_branch AND d.status<>'revoked';
  INSERT INTO point_server_retirements(id,organization_id,branch_id,device_id,actor_id,request_id,reason)
   VALUES(gen_random_uuid(),p_organization,p_branch,edge,p_actor,p_request,btrim(p_reason));
  device_id := edge;
  RETURN NEXT;
 END LOOP;
END $$;
REVOKE ALL ON FUNCTION retire_point_server(uuid, uuid, uuid, uuid, text) FROM PUBLIC;
