/**
 * Cloud 101 («Журнал событий», owner 05.12.2026; docs/operations/backoffice-admin.md, slice 2):
 * rights of the shared API role on the 101 ledger of the cash desk audit rows, set by
 * `event-journal-owner.mjs deploy-101` (on) and `event-journal-owner.mjs grants on|off`.
 *
 * - on: SELECT and INSERT on cloud_pos_audit: the posSales receiver stores an audit row once and
 *   the journal of the back office reads it. Never UPDATE or DELETE (the 101 trigger refuses both
 *   as well).
 * - off: none; the receiver then ends a batch before an audit event (the edge keeps it and sends it
 *   again later) and the journal shows no cash desk audit rows (coverage pos_audit=false).
 *
 * The journal also reads the office journals and the posSales projections with the rights the API
 * role has from their own owners; a source it cannot read is left out and named as such. Nothing
 * else changes here.
 */
export const EVENT_JOURNAL_RELATIONS = Object.freeze(['cloud_pos_audit']);
const NAME = /^[a-z][a-z0-9_]{0,62}$/;

/** Reset SQL for `role` on the 101 ledger (module comment); skipped before 101. */
export function eventJournalGrants(role, enabled, schema = 'public') {
  if (!NAME.test(role ?? '') || !NAME.test(schema) || typeof enabled !== 'boolean')
    throw new Error('Invalid event journal grants');
  const body = EVENT_JOURNAL_RELATIONS.map(
    (name) =>
      `IF to_regclass('${schema}.${name}') IS NOT NULL THEN ` +
      `REVOKE ALL ON "${schema}"."${name}" FROM "${role}";` +
      (enabled ? `GRANT SELECT, INSERT ON "${schema}"."${name}" TO "${role}";` : '') +
      ' END IF;',
  ).join(' ');
  return `DO $event_journal$ BEGIN ${body} END $event_journal$;`;
}
