-- «Установить кассу» (owner 02.12.2026): the main register of a point is installed by the owner
-- himself from a code the back office issues. The register sends the code to the cloud, sees its
-- point and the point's registers, and, when it becomes the point server, receives the edge
-- device identity that `pnpm device:setup` gives today and registers its tunnel public key.
-- Additive: two new tables. Runtime access is granted by infra/staging/point-install-grants.mjs
-- behind BACKOFFICE_POINT_INSTALL_ENABLED (default off). The code is stored as a SHA-256 only and
-- is shown once; a code identifies the point for 30 minutes and installs at most one server.
CREATE TABLE point_install_codes (
 id uuid PRIMARY KEY,
 organization_id uuid NOT NULL,
 branch_id uuid NOT NULL,
 code_hash text COLLATE "C" NOT NULL UNIQUE CHECK(code_hash ~ '^[a-f0-9]{64}$'),
 reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 3 AND 500),
 actor_id uuid NOT NULL,
 request_id uuid NOT NULL,
 request_digest text NOT NULL CHECK(request_digest ~ '^[a-f0-9]{64}$'),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 expires_at timestamptz NOT NULL,
 claimed_at timestamptz,
 edge_device_id uuid,
 computer_name text CHECK(computer_name IS NULL OR computer_name ~ '^[A-Za-z0-9-]{1,15}$'),
 tunnel_public_key text COLLATE "C" CHECK(tunnel_public_key IS NULL OR tunnel_public_key ~ '^ssh-ed25519 [A-Za-z0-9+/]{68}$'),
 CHECK(expires_at > created_at AND expires_at <= created_at + interval '1 hour'),
 CHECK((claimed_at IS NULL) = (edge_device_id IS NULL) AND (claimed_at IS NULL) = (tunnel_public_key IS NULL)),
 UNIQUE(actor_id, request_id),
 FOREIGN KEY(branch_id, organization_id) REFERENCES branches(id, organization_id),
 FOREIGN KEY(actor_id, organization_id) REFERENCES catalog_managers(id, organization_id),
 FOREIGN KEY(edge_device_id, branch_id) REFERENCES devices(id, branch_id)
);
CREATE INDEX point_install_codes_branch_idx ON point_install_codes(branch_id, created_at DESC);
-- A tunnel key belongs to one installed server.
CREATE UNIQUE INDEX point_install_codes_tunnel_key_idx ON point_install_codes(tunnel_public_key)
  WHERE tunnel_public_key IS NOT NULL;
-- A code is claimed once and never changes or disappears afterwards.
CREATE FUNCTION point_install_codes_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'point_install_codes is append-only'; END IF;
  IF OLD.claimed_at IS NOT NULL
     OR (to_jsonb(NEW) - ARRAY['claimed_at','edge_device_id','computer_name','tunnel_public_key'])
        IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['claimed_at','edge_device_id','computer_name','tunnel_public_key'])
     OR NEW.claimed_at IS NULL THEN
    RAISE EXCEPTION 'point_install_codes: only one claim of an open code is allowed';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER point_install_codes_guard BEFORE UPDATE OR DELETE ON point_install_codes
  FOR EACH ROW EXECUTE FUNCTION point_install_codes_guard();

-- Wrong codes, counted per source (SHA-256 of the client address) to slow down guessing.
CREATE TABLE point_install_failures (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 source_hash text COLLATE "C" NOT NULL CHECK(source_hash ~ '^[a-f0-9]{64}$'),
 failed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX point_install_failures_source_idx ON point_install_failures(source_hash, failed_at DESC);

-- The server identity issued from a code is audited as such, next to the trusted operator setup.
ALTER TABLE device_audit DROP CONSTRAINT device_audit_actor_check;
ALTER TABLE device_audit ADD CONSTRAINT device_audit_actor_check
  CHECK (actor IN ('local_setup', 'point_install'));
