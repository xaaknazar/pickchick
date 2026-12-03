-- «Код из 4 цифр» (owner 03.12.2026: «сократи, чтобы можно было 4 цифры написать»). One cloud-wide
-- space of 4-digit codes for connecting a register: «Добавить кассу» (kind 'desk', 085) and
-- «Установить кассу» (kind 'point_install', 087). Never two open codes with the same digits, so
-- the register needs nothing but the digits; it asks the cloud which code they stand for.
--
-- A 4-digit code is never checked on the point's network: one server answer would let anyone try
-- all 10 000 values offline. It is resolved here only, against a tight limit of wrong tries that
-- both kinds share (pairing_short_code_failures). For a desk the cloud hands back the long
-- one-time code of the same command (085) and the register pairs on the point's network with it
-- exactly as before; that long code is kept only while its command can still pair (at most
-- 10 minutes) and is wiped on use or expiry. A point install code keeps no secret here.
--
-- Additive: two new tables. Runtime access is granted by infra/staging/pairing-short-code-grants.mjs.
CREATE TABLE pairing_short_codes (
  id uuid PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('desk', 'point_install')),
  -- desk: cloud_device_commands.id; point_install: point_install_codes.id.
  ref_id uuid NOT NULL,
  branch_id uuid NOT NULL REFERENCES branches(id),
  -- SHA-256 of 'pairing-short-v1|' || id || '|' || digits: equal digits of two rows differ.
  code_hash text COLLATE "C" NOT NULL UNIQUE CHECK (code_hash ~ '^[a-f0-9]{64}$'),
  secret text COLLATE "C" CHECK (secret IS NULL OR secret ~ '^[a-f0-9]{32}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '1 hour'),
  CHECK (kind = 'desk' OR secret IS NULL),
  CHECK (used_at IS NULL OR secret IS NULL),
  UNIQUE (kind, ref_id)
);
CREATE INDEX pairing_short_codes_open_idx ON pairing_short_codes(expires_at) WHERE used_at IS NULL;
CREATE INDEX pairing_short_codes_secret_idx ON pairing_short_codes(expires_at) WHERE secret IS NOT NULL;

-- A code is used once and its long code only ever disappears.
CREATE FUNCTION pairing_short_codes_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'pairing_short_codes is append-only'; END IF;
  IF (to_jsonb(NEW) - ARRAY['used_at','secret']) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['used_at','secret'])
     OR (OLD.used_at IS NOT NULL AND NEW.used_at IS DISTINCT FROM OLD.used_at)
     OR (NEW.secret IS NOT NULL AND NEW.secret IS DISTINCT FROM OLD.secret) THEN
    RAISE EXCEPTION 'pairing_short_codes: only marking a code used or wiping its long code is allowed';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER pairing_short_codes_guard BEFORE UPDATE OR DELETE ON pairing_short_codes
  FOR EACH ROW EXECUTE FUNCTION pairing_short_codes_guard();

-- Wrong 4-digit codes of both kinds, per source (SHA-256 of the client address) and in total.
CREATE TABLE pairing_short_code_failures (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source_hash text COLLATE "C" NOT NULL CHECK (source_hash ~ '^[a-f0-9]{64}$'),
  failed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX pairing_short_code_failures_at_idx ON pairing_short_code_failures(failed_at DESC);
CREATE INDEX pairing_short_code_failures_source_idx
  ON pairing_short_code_failures(source_hash, failed_at DESC);
