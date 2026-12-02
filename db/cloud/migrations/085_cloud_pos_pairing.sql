-- «Добавить кассу» (owner, 02.12.2026): the device registry also issues one-time codes for cash
-- desks. Additive; existing kitchen and display rows are unchanged.
ALTER TABLE device_terminal_registry DROP CONSTRAINT device_terminal_registry_mode_check;
ALTER TABLE device_terminal_registry ADD CONSTRAINT device_terminal_registry_mode_check
  CHECK (mode IN ('prep','assembly','display','pos'));
