-- «Справочники кассы» (stage 4 «Касса и зал», owner 04.12.2026;
-- docs/operations/backoffice-register-settings.md, contract packages/contracts/src/register-settings.ts):
-- payment types, removal/refund reasons and cash in/out types are edited in the back office and
-- delivered to the cashier edge exactly like station plans (cloud 070). Additive only: nothing here
-- changes an existing table except the reason code CHECK of cloud_pos_refunds (073), which is
-- widened, never narrowed.
--
-- The cloud keeps immutable versions per branch (the version only grows, allocated under the
-- branch lock of the back-office command). The edge pulls the newest version, applies it in one
-- local transaction or rejects it with a reason, and answers with an immutable receipt. A version
-- published in the cloud is never presented as applied on the edge.
--
-- Read and written by the API role only after `register-settings-owner.mjs grants on|write`
-- (infra/staging/register-settings-grants.mjs).
CREATE TABLE bo_register_settings (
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
 CHECK(payload->>'settings_id'=id::text AND payload->>'branch_id'=branch_id::text
  AND (payload->>'version')::integer=version AND (payload->>'schema_version')::integer=schema_version
  AND jsonb_typeof(payload->'payment_types')='array' AND jsonb_array_length(payload->'payment_types')=8
  AND jsonb_typeof(payload->'removal_reasons')='array'
  AND jsonb_array_length(payload->'removal_reasons') BETWEEN 1 AND 50
  AND jsonb_typeof(payload->'cash_types')='array' AND jsonb_array_length(payload->'cash_types')<=50)
);
CREATE TRIGGER bo_register_settings_immutable BEFORE UPDATE OR DELETE ON bo_register_settings
 FOR EACH ROW EXECUTE FUNCTION commerce_immutable();

-- Hand-over of a version to the authenticated edge (first and latest pull). Delivery is not
-- application: only a receipt says what the edge did.
CREATE TABLE bo_register_settings_deliveries (
 settings_id uuid PRIMARY KEY,
 branch_id uuid NOT NULL,
 device_id uuid NOT NULL,
 first_delivered_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 last_delivered_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 deliveries integer NOT NULL DEFAULT 1 CHECK(deliveries BETWEEN 1 AND 2147483647),
 FOREIGN KEY(settings_id,branch_id) REFERENCES bo_register_settings(id,branch_id),
 FOREIGN KEY(device_id,branch_id) REFERENCES devices(id,branch_id),
 CHECK(last_delivered_at >= first_delivered_at)
);
CREATE FUNCTION bo_register_settings_delivery_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Register settings deliveries cannot be deleted' USING ERRCODE='23514'; END IF;
 IF (NEW.settings_id,NEW.branch_id,NEW.first_delivered_at) IS DISTINCT FROM (OLD.settings_id,OLD.branch_id,OLD.first_delivered_at)
   OR NEW.deliveries < OLD.deliveries OR NEW.last_delivered_at < OLD.last_delivered_at THEN
  RAISE EXCEPTION 'Register settings delivery only moves forward' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER bo_register_settings_delivery_guard BEFORE UPDATE OR DELETE ON bo_register_settings_deliveries
 FOR EACH ROW EXECUTE FUNCTION bo_register_settings_delivery_guard();

-- The edge verdict, one per version. A rejected version leaves the previous one active on the
-- edge. The reason is any upper-case code (a newer edge may send codes this cloud does not know).
CREATE TABLE bo_register_settings_receipts (
 settings_id uuid PRIMARY KEY,
 branch_id uuid NOT NULL,
 device_id uuid NOT NULL,
 version integer NOT NULL CHECK(version BETWEEN 1 AND 2147483647),
 checksum text NOT NULL CHECK(checksum ~ '^[a-f0-9]{64}$'),
 result text NOT NULL CHECK(result IN ('applied','rejected')),
 reason text CHECK(reason ~ '^[A-Z][A-Z_]{0,63}$'),
 payload_hash text NOT NULL CHECK(payload_hash ~ '^[a-f0-9]{64}$'),
 recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY(settings_id,branch_id) REFERENCES bo_register_settings(id,branch_id),
 FOREIGN KEY(device_id,branch_id) REFERENCES devices(id,branch_id),
 CHECK((result='rejected')=(reason IS NOT NULL))
);
-- The nightly act reads the newest applied version of a branch.
CREATE INDEX bo_register_settings_receipts_applied_idx
 ON bo_register_settings_receipts(branch_id,version DESC) WHERE result='applied';
CREATE TRIGGER bo_register_settings_receipts_immutable BEFORE UPDATE OR DELETE ON bo_register_settings_receipts
 FOR EACH ROW EXECUTE FUNCTION commerce_immutable();

-- What the edge reports on every pull: the version it serves now. Observation only, never a
-- command; a new version is allocated above it (an edge restored from a backup, or a replaced
-- cashier, may serve a version the cloud does not expect).
CREATE TABLE bo_register_settings_edge_state (
 branch_id uuid PRIMARY KEY REFERENCES branches(id),
 device_id uuid NOT NULL,
 active_settings_id uuid,
 active_version integer CHECK(active_version BETWEEN 1 AND 2147483647),
 observed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY(device_id,branch_id) REFERENCES devices(id,branch_id),
 CHECK((active_settings_id IS NULL)=(active_version IS NULL))
);

-- 073 pinned cloud_pos_refunds.reason_code to the six built-in reasons with an unnamed column
-- CHECK. The back office now publishes custom reasons (slugs), so the code takes the mask of
-- PosRemovalReasonCodeSchema. The old CHECK is found by what it is (a CHECK of this table on
-- reason_code alone that lists the built-in codes), never by a guess of its name, and exactly
-- one must exist, otherwise the migration stops before any change. Every stored code (one of the
-- six) satisfies the new mask.
DO $bo092$
DECLARE
 found text[];
BEGIN
 SELECT array_agg(c.conname ORDER BY c.conname) INTO found FROM pg_constraint c
  WHERE c.conrelid='cloud_pos_refunds'::regclass AND c.contype='c'
    AND c.conkey=ARRAY[(SELECT a.attnum FROM pg_attribute a
      WHERE a.attrelid='cloud_pos_refunds'::regclass AND a.attname='reason_code')]
    AND pg_get_constraintdef(c.oid) LIKE '%''guest_changed_mind''%'
    AND pg_get_constraintdef(c.oid) LIKE '%''aggregator_cancelled''%';
 IF coalesce(array_length(found,1),0)<>1 THEN
  RAISE EXCEPTION 'cloud_pos_refunds: the reason code check of 073 not found exactly once: %', found;
 END IF;
 EXECUTE format('ALTER TABLE cloud_pos_refunds DROP CONSTRAINT %I',found[1]);
END
$bo092$;
ALTER TABLE cloud_pos_refunds ADD CONSTRAINT cloud_pos_refunds_reason_code_mask_check
 CHECK(reason_code ~ '^[a-z][a-z0-9_]{1,47}$');
