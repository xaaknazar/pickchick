-- A cash desk on its own monoblock links to the point by a back-office code (owner, 02.12.2026).
-- Additive: the registry accepts mode 'pos'. Such a row only carries the one-time code and, once
-- paired, the SHA-256 of the desk's own LAN key (key_hash), by which the LAN gateway admits it.
-- The desk terminal itself stays a legacy terminal (device_access_managed=false): PIN login and
-- every cash-desk route work exactly as for a desk set up by install-pos-client.ps1. The previous
-- runtime never writes 'pos', so it keeps working on this schema. No new relation, no grant.
ALTER TABLE terminal_access_registry DROP CONSTRAINT terminal_access_registry_mode_check;
ALTER TABLE terminal_access_registry ADD CONSTRAINT terminal_access_registry_mode_check
  CHECK (mode IN ('prep','assembly','display','pos'));
