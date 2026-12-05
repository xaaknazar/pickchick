/**
 * Edge schema037 («Журнал событий», docs/operations/backoffice-admin.md «Срез 2»): 037 grants
 * nothing. Its one trigger function (enqueue_local_audit_event) is SECURITY INVOKER and runs with
 * the rights of whoever inserts the local_audit row. The only process that writes the listed
 * actions is the edge HTTP runtime (local-orders: sign-in and sign-out, cash shift, cash in and
 * out, void, refund, order cancelled, stop, order intake), and it already holds every privilege
 * the function needs, from its earlier grants (pos-sales-grants.mjs, edge-runtime-grants.mjs):
 *
 * - SELECT on the rows the function reads: local_staff (the account name), staff_sessions (the
 *   cash desk of a sign-in), local_cash_shifts, local_cash_movements, pos_refunds, local_orders
 *   and local_stops (the details);
 * - INSERT on pos_sale_outbox and USAGE of its sequence (the event, as every posSales event).
 *
 * The 035 roster functions (SECURITY DEFINER, owner) write only roster actions, which the WHEN of
 * the trigger leaves out. The guarded 036 -> 037 step (event-journal-upgrade-db.mjs) proves these
 * rights are held before it applies 037 and that 037 changed no privilege.
 */
export const EVENT_JOURNAL_MIGRATION = '037_edge_event_journal.sql';

/** What the trigger function reads, with the runtime's existing SELECT. */
export const EVENT_JOURNAL_READS = Object.freeze([
  'local_cash_movements',
  'local_cash_shifts',
  'local_orders',
  'local_staff',
  'local_stops',
  'pos_refunds',
  'staff_sessions',
]);

/** What the trigger function writes, with the runtime's existing INSERT. */
export const EVENT_JOURNAL_WRITES = Object.freeze(['pos_sale_outbox']);

const identifier = (value) => {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9_]{0,62}$/.test(value))
    throw new Error('Invalid event journal grant identifier');
  return value;
};

/**
 * The privilege rows the runtime must already hold for 037, in the role|relation||privilege form
 * of the tools (table level; sequence usage is checked apart).
 */
export function eventJournalRuntimeNeeds(role) {
  identifier(role);
  return [
    ...EVENT_JOURNAL_READS.map((table) => `${role}|${table}||SELECT`),
    ...EVENT_JOURNAL_WRITES.map((table) => `${role}|${table}||INSERT`),
  ].sort();
}

/**
 * One query over a client: the rows of eventJournalRuntimeNeeds(role) the role lacks, plus
 * `role|<the outbox sequence>||USAGE` when it cannot use the outbox sequence. Empty means
 * the runtime can write every listed action under 037.
 */
export async function missingEventJournalRights(client, role, schema = 'public') {
  identifier(role);
  identifier(schema);
  const rows = (
    await client.query(
      `SELECT format('%s|%s||%s',$1::text,t.name,t.privilege) AS p
         FROM unnest($3::text[],$4::text[]) AS t(name,privilege)
        WHERE NOT has_table_privilege($1::text,
          format('%I.%I',$2::text,t.name),t.privilege)
       UNION ALL
       SELECT format('%s|%s||USAGE',$1::text,s.relname)
         FROM pg_class s
        WHERE s.oid=pg_get_serial_sequence(format('%I.pos_sale_outbox',$2::text),'sequence')::regclass
          AND NOT has_sequence_privilege($1::text,s.oid,'USAGE')
       ORDER BY 1`,
      [
        role,
        schema,
        [...EVENT_JOURNAL_READS, ...EVENT_JOURNAL_WRITES],
        [...EVENT_JOURNAL_READS.map(() => 'SELECT'), ...EVENT_JOURNAL_WRITES.map(() => 'INSERT')],
      ],
    )
  ).rows;
  return rows.map((row) => row.p);
}
