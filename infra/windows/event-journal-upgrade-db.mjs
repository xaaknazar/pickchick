import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EVENT_JOURNAL_MIGRATION, missingEventJournalRights } from './event-journal-grants.mjs';

/**
 * Edge schema036 -> 037 («Журнал событий», owner 05.12.2026; docs/operations/backoffice-admin.md
 * «Сделано (101/037)»). Run by the edge owner with every edge service stopped and a fresh verified
 * schema036 backup (the backup tool of this release already knows schema037), and only after the
 * cloud has 101 (otherwise the audit events wait on the point). `inspect` changes nothing.
 * `apply` runs in one transaction: exactly the reviewed 037 bytes and its ledger row. 037 grants
 * nothing: its trigger function is an invoker function and the runtime already holds every right
 * it uses (event-journal-grants.mjs), which the tool checks before it applies. The tool proves
 * that every existing row is unchanged, that no privilege of any existing relation or function
 * changed, that the one new function is an invoker function without a pinned search_path that
 * holds nothing beyond PostgreSQL's default, that exactly the reviewed trigger exists on
 * local_audit, and that the pos_sale_outbox kind CHECK is exactly the reviewed one. A point
 * already on the reviewed 037 is a verified no-op for both modes; any other ledger is refused.
 *
 * From the commit on, each new sign-in, cash shift, cash in and out, void, refund, cancelled
 * order, stop and order intake change of the point is also one posSales event of kind 'audit';
 * earlier rows are not sent. Rollback: restore the verified schema036 copy, as after every step
 * (whatever the point did after the copy is not in it).
 */
export { EVENT_JOURNAL_MIGRATION };
/** SHA-256 of the reviewed 037; any other 037 bytes are refused. */
export const EVENT_JOURNAL_SHA256 =
  '40ad0cfd0c9a6a0fb4760fe08e0c80515277d9b47a971a1cfcec490e618c0965';
/** The reviewed personal shifts 036 this step follows. */
export const PERSONAL_SHIFTS_SHA256 =
  'a7e18d93be0bbce5ed99c62a096a0b641dce49b1c021f0ae03c2d86d808b06fb';
export const RUNTIME_ROLE = 'pickchick_edge_runtime';
const PREVIOUS_LENGTH = 36;
/** Every function 037 creates: one invoker trigger function. */
export const EVENT_JOURNAL_FUNCTIONS = Object.freeze(['enqueue_local_audit_event()']);
/** The one trigger 037 creates. */
export const EVENT_JOURNAL_TRIGGER = 'local_audit_event_journal';
/** The pos_sale_outbox kind CHECK after 037 (036 kinds plus 'audit'). */
export const OUTBOX_KINDS = Object.freeze([
  'sale',
  'void',
  'refund',
  'fiscal',
  'shift_report',
  'attendance',
  'audit',
]);
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const refused = (message) => Object.assign(new Error(message), { refusal: true });
const identifier = (value) => {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9_]{0,62}$/.test(value))
    throw refused('Invalid identifier');
  return '"' + value + '"';
};
export function operatorMessage(error) {
  const message = typeof error?.message === 'string' ? error.message : '';
  return error?.refusal === true ? message : '';
}

/**
 * Every table, column and function privilege in the schema as sorted text rows (no OIDs). A
 * function without an explicit ACL shows PostgreSQL's default (owner and PUBLIC EXECUTE).
 */
async function privilegeRows(client, schema) {
  return (
    await client.query(
      `SELECT format('%s|%s||%s',CASE WHEN x.grantee=0 THEN 'PUBLIC' ELSE x.grantee::regrole::text END,
                c.relname,x.privilege_type) AS p
         FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) x
        WHERE c.relnamespace=$1::regnamespace AND c.relkind IN ('r','v','m','S','p')
       UNION ALL
       SELECT format('%s|%s|%s|%s',CASE WHEN x.grantee=0 THEN 'PUBLIC' ELSE x.grantee::regrole::text END,
                c.relname,a.attname,x.privilege_type)
         FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid CROSS JOIN LATERAL aclexplode(a.attacl) x
        WHERE c.relnamespace=$1::regnamespace AND a.attnum>0 AND NOT a.attisdropped
       UNION ALL
       SELECT format('%s|%s(%s)||%s',CASE WHEN x.grantee=0 THEN 'PUBLIC' ELSE x.grantee::regrole::text END,
                p.proname,
                (SELECT string_agg(format_type(t.oid,NULL),',' ORDER BY a.n)
                   FROM unnest(p.proargtypes) WITH ORDINALITY a(oid,n) JOIN pg_type t ON t.oid=a.oid),
                x.privilege_type)
         FROM pg_proc p CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner))) x
        WHERE p.pronamespace=$1::regnamespace
       ORDER BY 1`,
      [schema],
    )
  ).rows
    .map((r) => r.p)
    .sort();
}

/** The 037 function: [] before 037, the reviewed invoker function on 037. */
async function journalFunctions(client, schema) {
  return (
    await client.query(
      `SELECT p.oid::regprocedure::text AS signature, p.prosecdef AS definer,
              p.proowner::regrole::text AS owner, p.proconfig AS config
         FROM pg_proc p
        WHERE p.pronamespace=$1::regnamespace AND p.proname='enqueue_local_audit_event'
        ORDER BY 1`,
      [schema],
    )
  ).rows;
}
const reviewedFunctions = (rows, owner) =>
  JSON.stringify(rows.map((r) => r.signature)) ===
    JSON.stringify([...EVENT_JOURNAL_FUNCTIONS].sort()) &&
  rows.every((r) => r.definer === false && r.config === null && r.owner === owner);

/** The triggers on local_audit: [] before 037, exactly the reviewed one (enabled) on 037. */
async function auditTriggers(client, schema) {
  return (
    await client.query(
      `SELECT t.tgname AS name, t.tgenabled AS enabled, p.proname AS function
         FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid
        WHERE t.tgrelid=to_regclass($1) AND NOT t.tgisinternal ORDER BY 1`,
      [`${identifier(schema)}.local_audit`],
    )
  ).rows;
}
const reviewedTriggers = (rows) =>
  rows.length === 1 &&
  rows[0].name === EVENT_JOURNAL_TRIGGER &&
  rows[0].enabled === 'O' &&
  rows[0].function === 'enqueue_local_audit_event';

/** The kind CHECKs of pos_sale_outbox, by content. */
async function outboxKindChecks(client, schema) {
  return (
    await client.query(
      `SELECT pg_get_constraintdef(c.oid) AS def FROM pg_constraint c
        WHERE c.conrelid=to_regclass($1) AND c.contype='c'
          AND pg_get_constraintdef(c.oid) LIKE '%shift_report%' ORDER BY 1`,
      [`${identifier(schema)}.pos_sale_outbox`],
    )
  ).rows.map((r) => r.def);
}
const kindsOf = (definition) => [...definition.matchAll(/'([a-z_]+)'::text/g)].map(([, k]) => k);

export async function eventJournalMigration(
  client,
  { mode, appRoot, branchId, schema = 'public', runtimeRole = RUNTIME_ROLE },
) {
  if (!['inspect', 'apply'].includes(mode)) throw refused('Invalid mode');
  const ns = identifier(schema);
  identifier(runtimeRole);
  // The reviewed ledger file of the candidate: its first 37 rows end with the reviewed 036 and 037.
  const reviewedLedger = JSON.parse(
    await readFile(join(appRoot, 'infra/windows/native-edge-backup-ledger.json'), 'utf8'),
  );
  const pinned = Array.isArray(reviewedLedger) ? reviewedLedger.slice(0, PREVIOUS_LENGTH + 1) : [];
  const file = await readFile(join(appRoot, 'db/edge/migrations', EVENT_JOURNAL_MIGRATION));
  if (
    digest(file) !== EVENT_JOURNAL_SHA256 ||
    pinned.length !== PREVIOUS_LENGTH + 1 ||
    pinned[PREVIOUS_LENGTH - 1].checksum !== PERSONAL_SHIFTS_SHA256 ||
    pinned[PREVIOUS_LENGTH].version !== EVENT_JOURNAL_MIGRATION ||
    pinned[PREVIOUS_LENGTH].checksum !== EVENT_JOURNAL_SHA256
  )
    throw refused('Expected the reviewed migration037 and its ledger');
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout='5s'");
    await client.query('SET LOCAL search_path TO ' + ns);
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('pickchick-event-journal-037',0))",
    );
    const others = (
      await client.query(
        `SELECT DISTINCT usename::text AS role FROM pg_stat_activity
         WHERE datname=current_database() AND pid<>pg_backend_pid()
           AND backend_type='client backend' AND usename IS DISTINCT FROM current_user ORDER BY 1`,
      )
    ).rows;
    if (others.length) throw refused('Edge services must be stopped');
    const branches = (await client.query('SELECT id FROM branch_config')).rows;
    if (branches.length !== 1 || branches[0].id !== branchId) throw refused('Branch differs');
    const ledger = (
      await client.query('SELECT scope,version,checksum FROM schema_migrations ORDER BY version')
    ).rows.map(({ scope, version, checksum }) => ({ version, checksum, scope }));
    const row = ({ version, checksum, scope }) => JSON.stringify({ version, checksum, scope });
    const same = (actual, expected) =>
      actual.length === expected.length && actual.every((r, i) => row(r) === row(expected[i]));
    const installed = same(ledger, pinned);
    if (!installed && !same(ledger, pinned.slice(0, PREVIOUS_LENGTH)))
      throw refused('Expected unchanged schema036 and only reviewed migration037');
    const roles = (
      await client.query(
        `SELECT rolname FROM pg_roles WHERE rolname=$1 AND NOT rolsuper AND NOT rolbypassrls
           AND NOT rolcreaterole AND NOT rolcreatedb`,
        [runtimeRole],
      )
    ).rows;
    if (roles.length !== 1) throw refused('Existing restricted runtime role required');
    // The runtime writes every listed action: it must already read the detail rows and write the
    // posSales outbox, or a cash desk action would fail once its event is due.
    if ((await missingEventJournalRights(client, runtimeRole, schema)).length)
      throw refused('Runtime lacks the rights the event journal uses; inspect');
    const owner = (await client.query('SELECT current_user::text AS u')).rows[0].u;
    const tables = (
      await client.query('SELECT tablename FROM pg_tables WHERE schemaname=$1 ORDER BY tablename', [
        schema,
      ])
    ).rows.map((r) => r.tablename);
    const functions = await journalFunctions(client, schema);
    const triggers = await auditTriggers(client, schema);
    const kinds = (await outboxKindChecks(client, schema)).map(kindsOf);
    const reviewedKinds = (list) =>
      list.length === 1 && JSON.stringify(list[0]) === JSON.stringify(OUTBOX_KINDS);
    const previousKinds = (list) =>
      list.length === 1 &&
      JSON.stringify(list[0]) === JSON.stringify(OUTBOX_KINDS.filter((k) => k !== 'audit'));
    if (
      installed
        ? !reviewedFunctions(functions, owner) ||
          !reviewedTriggers(triggers) ||
          !reviewedKinds(kinds)
        : functions.length !== 0 || triggers.length !== 0 || !previousKinds(kinds)
    )
      throw refused('Event journal objects differ from the ledger');
    await client.query(
      'LOCK TABLE ' +
        tables.map((n) => ns + '.' + identifier(n)).join(',') +
        ' IN ACCESS EXCLUSIVE MODE',
    );
    // Rows of every existing table by content (037 adds no table and no column).
    const columns = Object.fromEntries(
      (
        await client.query(
          `SELECT table_name AS name, array_agg(column_name::text ORDER BY ordinal_position) AS columns
             FROM information_schema.columns WHERE table_schema=$1 GROUP BY table_name`,
          [schema],
        )
      ).rows.map((r) => [r.name, r.columns]),
    );
    const existing = tables.filter((t) => t !== 'schema_migrations');
    const rows = async () => {
      const result = {};
      for (const table of existing) {
        const projection = `jsonb_build_object(${columns[table]
          .map((c) => `'${c}',t.${identifier(c)}`)
          .join(',')})`;
        result[table] = (
          await client.query(
            `SELECT count(*)::text AS count, md5(COALESCE(string_agg(h,'' ORDER BY h),'')) AS hash
               FROM (SELECT md5((${projection})::text) h FROM ${ns}.${identifier(table)} t) r`,
          )
        ).rows[0];
      }
      return JSON.stringify(result);
    };
    // Entries of other roles than the owner: the step adds none (the 037 function keeps
    // PostgreSQL's function default, like every earlier trigger function).
    const foreign = async () =>
      (await privilegeRows(client, schema)).filter((p) => !p.startsWith(owner + '|'));
    const own = (list) => list.filter((p) => EVENT_JOURNAL_FUNCTIONS.includes(p.split('|')[1]));
    const before = { rows: await rows(), privileges: await foreign() };
    let applied = false;
    if (!installed) {
      await client.query(file.toString('utf8'));
      await client.query('INSERT INTO schema_migrations(scope,version,checksum) VALUES($1,$2,$3)', [
        'edge',
        EVENT_JOURNAL_MIGRATION,
        EVENT_JOURNAL_SHA256,
      ]);
      if (
        !reviewedFunctions(await journalFunctions(client, schema), owner) ||
        !reviewedTriggers(await auditTriggers(client, schema)) ||
        !reviewedKinds((await outboxKindChecks(client, schema)).map(kindsOf))
      )
        throw refused('Event journal objects differ after 037');
      applied = mode === 'apply';
    }
    const after = { rows: await rows(), privileges: await foreign() };
    if (after.rows !== before.rows) throw refused('Data changed during migration');
    // Nothing but the new function's PostgreSQL default (CI databases keep PUBLIC EXECUTE).
    const expectedAfter = installed
      ? before.privileges
      : [...new Set([...before.privileges, ...own(after.privileges)])].sort();
    if (JSON.stringify(after.privileges) !== JSON.stringify(expectedAfter))
      throw refused('Privileges changed during the event journal step');
    if (own(after.privileges).some((p) => !p.startsWith('PUBLIC|')))
      throw refused('Unexpected role can reach event journal objects');
    const events = Number(
      (await client.query("SELECT count(*)::text AS n FROM pos_sale_outbox WHERE kind='audit'"))
        .rows[0].n,
    );
    if (!installed && events !== 0) throw refused('No audit event may exist before 037');
    await client.query(applied ? 'COMMIT' : 'ROLLBACK');
    return {
      mode,
      migration: EVENT_JOURNAL_MIGRATION,
      migrations: installed || applied ? PREVIOUS_LENGTH + 1 : PREVIOUS_LENGTH,
      applied,
      alreadyInstalled: installed,
      runtimeRole,
      auditEvents: events,
      dataPreserved: true,
      privilegesPreserved: true,
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  }
}

async function main() {
  const [mode, toolsRoot, appRoot, branchId, ...extra] = process.argv.slice(2);
  if (
    !['inspect', 'apply'].includes(mode ?? '') ||
    extra.length ||
    !toolsRoot ||
    !appRoot ||
    !/^[a-f0-9-]{36}$/.test(branchId ?? '')
  )
    throw refused('Invalid event journal migration invocation');
  const url = new URL(process.env.EDGE_DATABASE_URL ?? '');
  if (
    url.hostname !== '127.0.0.1' ||
    url.port !== '55433' ||
    url.pathname !== '/pickchick_edge' ||
    url.username !== 'pickchick_edge_owner'
  )
    throw refused('Expected local edge owner');
  const { Client } = createRequire(join(resolve(toolsRoot), 'package.json'))('pg');
  const client = new Client({
    connectionString: url.href,
    connectionTimeoutMillis: 3000,
    statement_timeout: 120000,
  });
  client.on('error', () => {});
  await client.connect();
  try {
    console.log(JSON.stringify(await eventJournalMigration(client, { mode, appRoot, branchId })));
  } finally {
    await client.end();
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch((error) => {
    const reason = operatorMessage(error);
    console.error(
      `Event journal migration stopped${reason ? ': ' + reason : ''}; inspect protected state.`,
    );
    process.exitCode = 1;
  });
