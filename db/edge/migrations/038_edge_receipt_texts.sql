-- Receipt texts of the point («Администрирование», slice 3 «Настройки точки», owner 05.12.2026;
-- docs/operations/backoffice-admin.md «Срез 3», contract packages/contracts/src/register-settings.ts
-- schema 4): the owner keeps the address of the point and the receipt texts (thanks and the bottom
-- line, Kazakh first, Russian second, at most two lines of 48 characters each) in the back office
-- (cloud 102). They reach the cash desk in the register settings version (031), schema 4 = schema
-- 3 plus `receipt`. The cloud sends schema 4 only to an edge whose ledger has this file (its pull
-- lists 4 in `accepts`); an edge 031-037 keeps getting exactly its form of before. GET pos/config
-- then names the texts (register_settings.receipt) and the printer of the cash desk prints them
-- instead of its built-in lines; without them it prints the built-in lines as before.
--
-- Additive: the snapshot CHECK of 034 (by its name, 034 made it) takes schema 4 as well. No table,
-- column, existing row, function or privilege changes; every stored snapshot satisfies the new
-- CHECK unchanged. Nothing is granted here (the worker already inserts snapshots, 031).
ALTER TABLE register_settings_snapshots DROP CONSTRAINT register_settings_snapshots_schema_version_check;
ALTER TABLE register_settings_snapshots ADD CONSTRAINT register_settings_snapshots_schema_version_check
  CHECK (schema_version IN (1, 2, 3, 4) AND payload->'schema_version' = to_jsonb(schema_version)
    AND (schema_version = 4) = (jsonb_typeof(payload->'receipt') IS NOT DISTINCT FROM 'object'));
