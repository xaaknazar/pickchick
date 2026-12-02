-- «Добавить кассу» (owner, 02.12.2026): the device registry also issues one-time codes for cash
-- desks. Additive; existing kitchen and display rows are unchanged.
ALTER TABLE device_terminal_registry DROP CONSTRAINT device_terminal_registry_mode_check;
ALTER TABLE device_terminal_registry ADD CONSTRAINT device_terminal_registry_mode_check
  CHECK (mode IN ('prep','assembly','display','pos'));

-- What each point server last said it understands in the device mailbox. An older edge sends no
-- capabilities and cannot parse a 'pos' command, so the cloud neither issues a desk code for its
-- point nor delivers one to it. One row per edge, rewritten only when the advertised set changes.
CREATE TABLE device_access_edge_capabilities (
  edge_device_id uuid PRIMARY KEY,
  branch_id uuid NOT NULL,
  capabilities text[] NOT NULL CHECK (capabilities <@ ARRAY['pos']::text[]),
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(edge_device_id,branch_id) REFERENCES devices(id,branch_id)
);
