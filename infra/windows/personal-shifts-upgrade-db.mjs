import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PERSONAL_SHIFTS_MIGRATION,
  personalShiftsEntries,
  personalShiftsRuntimeGrantSql,
} from './personal-shifts-grants.mjs';

/**
 * Edge schema035 -> 036 («Явки с кассы», owner 05.12.2026; docs/operations/backoffice-staff.md
 * «Сделано на точке (036)»). Run by the edge owner with every edge service stopped and a fresh
 * verified schema035 backup (the backup tool of this release already knows schema036). `inspect`
 * changes nothing. `apply` runs in one transaction: exactly the reviewed 036 bytes and its ledger
 * row, then the runtime's rights on the two new tables (personal-shifts-grants.mjs: SELECT and
 * INSERT on both, UPDATE of the four closing columns of local_personal_shifts). The tool proves
 * that every existing row is unchanged, that no privilege of any existing relation or function
 * changed, that only the runtime reaches the new tables with exactly its reviewed rights, that
 * the two trigger guards are invoker functions without a pinned search_path that hold nothing
 * beyond PostgreSQL's default, and that the pos_sale_outbox kind CHECK is exactly the reviewed
 * one. A point already on the reviewed 036 with exactly these rights is a verified no-op for both
 * modes; any other ledger is refused.
 *
 * Nothing is switched on for a person: the cash desk offers «Начать смену» after a PIN sign-in
 * once the runtime of this release reads the new tables. The previous runtime never reads them
 * and never writes an 'attendance' event. Rollback: before the first mark, the previous runtime
 * simply ignores 036; after it, restore the verified schema035 copy (marks may wait in the
 * posSales stream).
 */
export { PERSONAL_SHIFTS_MIGRATION };
/** SHA-256 of the reviewed 036; any other 036 bytes are refused. */
export const PERSONAL_SHIFTS_SHA256 =
  'a7e18d93be0bbce5ed99c62a096a0b641dce49b1c021f0ae03c2d86d808b06fb';
/** The reviewed staff roster 035 this step follows. */
export const STAFF_ROSTER_SHA256 =
  'da4bfb4db9ff5df2ecbca9019ca5c84aa416b5a2ea6d3fc499c8c451f3ce27fa';
export const RUNTIME_ROLE = 'pickchick_edge_runtime';
const PREVIOUS_LENGTH = 35;
export const PERSONAL_SHIFTS_TABLES = Object.freeze([
  'local_attendance_marks',
  'local_personal_shifts',
]);
/** Every function 036 creates: two invoker trigger guards. */
export const PERSONAL_SHIFTS_FUNCTIONS = Object.freeze([
  'guard_local_attendance_mark()',
  'guard_local_personal_shift()',
]);
/** The pos_sale_outbox kind CHECK after 036 (026 kinds plus 'attendance'). */
export const OUTBOX_KINDS = Object.freeze([
  'sale',
  'void',
  'refund',
  'fiscal',
  'shift_report',
  'attendance',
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

/** The 036 functions: [] before 036, the reviewed two invoker guards on 036. */
async function shiftFunctions(client, schema) {
  return (
    await client.query(
      `SELECT p.oid::regprocedure::text AS signature, p.prosecdef AS definer,
              p.proowner::regrole::text AS owner, p.proconfig AS config
         FROM pg_proc p
        WHERE p.pronamespace=$1::regnamespace
          AND p.proname IN ('guard_local_personal_shift','guard_local_attendance_mark')
        ORDER BY 1`,
      [schema],
    )
  ).rows;
}
const reviewedFunctions = (rows, owner) =>
  JSON.stringify(rows.map((r) => r.signature)) ===
    JSON.stringify([...PERSONAL_SHIFTS_FUNCTIONS].sort()) &&
  rows.every((r) => r.definer === false && r.config === null && r.owner === owner);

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

export async function personalShiftsMigration(
  client,
  { mode, appRoot, branchId, schema = 'public', runtimeRole = RUNTIME_ROLE },
) {
  if (!['inspect', 'apply'].includes(mode)) throw refused('Invalid mode');
  const ns = identifier(schema);
  identifier(runtimeRole);
  // The reviewed ledger file of the candidate: its first 36 rows end with the reviewed 035 and 036.
  const reviewedLedger = JSON.parse(
    await readFile(join(appRoot, 'infra/windows/native-edge-backup-ledger.json'), 'utf8'),
  );
  const pinned = Array.isArray(reviewedLedger) ? reviewedLedger.slice(0, PREVIOUS_LENGTH + 1) : [];
  const file = await readFile(join(appRoot, 'db/edge/migrations', PERSONAL_SHIFTS_MIGRATION));
  if (
    digest(file) !== PERSONAL_SHIFTS_SHA256 ||
    pinned.length !== PREVIOUS_LENGTH + 1 ||
    pinned[PREVIOUS_LENGTH - 1].checksum !== STAFF_ROSTER_SHA256 ||
    pinned[PREVIOUS_LENGTH].version !== PERSONAL_SHIFTS_MIGRATION ||
    pinned[PREVIOUS_LENGTH].checksum !== PERSONAL_SHIFTS_SHA256
  )
    throw refused('Expected the reviewed migration036 and its ledger');
  const added = personalShiftsEntries(runtimeRole);
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout='5s'");
    await client.query('SET LOCAL search_path TO ' + ns);
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('pickchick-personal-shifts-036',0))",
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
      throw refused('Expected unchanged schema035 and only reviewed migration036');
    const roles = (
      await client.query(
        `SELECT rolname FROM pg_roles WHERE rolname=$1 AND NOT rolsuper AND NOT rolbypassrls
           AND NOT rolcreaterole AND NOT rolcreatedb`,
        [runtimeRole],
      )
    ).rows;
    if (roles.length !== 1) throw refused('Existing restricted runtime role required');
    const owner = (await client.query('SELECT current_user::text AS u')).rows[0].u;
    const tables = (
      await client.query('SELECT tablename FROM pg_tables WHERE schemaname=$1 ORDER BY tablename', [
        schema,
      ])
    ).rows.map((r) => r.tablename);
    const present = PERSONAL_SHIFTS_TABLES.filter((t) => tables.includes(t));
    const functions = await shiftFunctions(client, schema);
    const kinds = (await outboxKindChecks(client, schema)).map(kindsOf);
    const reviewedKinds = (list) =>
      list.length === 1 && JSON.stringify(list[0]) === JSON.stringify(OUTBOX_KINDS);
    const previousKinds = (list) =>
      list.length === 1 &&
      JSON.stringify(list[0]) === JSON.stringify(OUTBOX_KINDS.filter((k) => k !== 'attendance'));
    if (
      installed
        ? present.length !== PERSONAL_SHIFTS_TABLES.length ||
          !reviewedFunctions(functions, owner) ||
          !reviewedKinds(kinds)
        : present.length !== 0 || functions.length !== 0 || !previousKinds(kinds)
    )
      throw refused('Personal shift objects differ from the ledger');
    await client.query(
      'LOCK TABLE ' +
        tables.map((n) => ns + '.' + identifier(n)).join(',') +
        ' IN ACCESS EXCLUSIVE MODE',
    );
    // Rows of every existing table by content (036 adds no column to an existing table).
    const columns = Object.fromEntries(
      (
        await client.query(
          `SELECT table_name AS name, array_agg(column_name::text ORDER BY ordinal_position) AS columns
             FROM information_schema.columns WHERE table_schema=$1 GROUP BY table_name`,
          [schema],
        )
      ).rows.map((r) => [r.name, r.columns]),
    );
    const existing = tables.filter(
      (t) => t !== 'schema_migrations' && !PERSONAL_SHIFTS_TABLES.includes(t),
    );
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
    // Entries of other roles than the owner: the step may add exactly `added`, nothing else (the
    // 036 trigger guards keep PostgreSQL's function default, like every earlier trigger function).
    const newObject = (p) => {
      const object = p.split('|')[1];
      return PERSONAL_SHIFTS_TABLES.includes(object) || PERSONAL_SHIFTS_FUNCTIONS.includes(object);
    };
    const foreign = async () =>
      (await privilegeRows(client, schema)).filter((p) => !p.startsWith(owner + '|'));
    const before = { rows: await rows(), privileges: await foreign() };
    const onNew = (list) => list.filter(newObject);
    const guards = (list) =>
      list.filter((p) => PERSONAL_SHIFTS_FUNCTIONS.includes(p.split('|')[1]));
    let applied = false;
    let expectedAfter;
    if (installed) {
      // Already on 036: a verified no-op when every reviewed right exists and only the runtime
      // reaches the new tables, with exactly its rights.
      const reviewed = [...added, ...guards(before.privileges)].sort();
      if (
        added.some((p) => !before.privileges.includes(p)) ||
        JSON.stringify(onNew(before.privileges)) !== JSON.stringify(reviewed)
      )
        throw refused('Personal shift rights differ; inspect');
      expectedAfter = before.privileges;
    } else {
      if (added.some((p) => before.privileges.includes(p)))
        throw refused('Personal shift rights already present before 036');
      await client.query(file.toString('utf8'));
      await client.query('INSERT INTO schema_migrations(scope,version,checksum) VALUES($1,$2,$3)', [
        'edge',
        PERSONAL_SHIFTS_MIGRATION,
        PERSONAL_SHIFTS_SHA256,
      ]);
      if (
        !reviewedFunctions(await shiftFunctions(client, schema), owner) ||
        !reviewedKinds((await outboxKindChecks(client, schema)).map(kindsOf))
      )
        throw refused('Personal shift objects differ after 036');
      await client.query(personalShiftsRuntimeGrantSql(runtimeRole, schema));
      applied = mode === 'apply';
    }
    const after = { rows: await rows(), privileges: await foreign() };
    if (after.rows !== before.rows) throw refused('Data changed during migration');
    // The trigger guards may only carry PostgreSQL's PUBLIC default (CI databases keep it).
    if (!installed)
      expectedAfter = [...new Set([...before.privileges, ...added, ...guards(after.privileges)])];
    if (JSON.stringify(after.privileges) !== JSON.stringify([...expectedAfter].sort()))
      throw refused('Privileges changed beyond the reviewed personal shift rights');
    // Only the runtime reaches the new tables; the guards hold nothing beyond PostgreSQL's default.
    const reach = onNew(after.privileges).filter((p) => !guards(after.privileges).includes(p));
    if (JSON.stringify(reach) !== JSON.stringify(added))
      throw refused('Unexpected role can reach personal shift objects');
    if (guards(after.privileges).some((p) => !p.startsWith('PUBLIC|')))
      throw refused('Unexpected role can reach personal shift objects');
    const marks = Number(
      (await client.query('SELECT count(*)::text AS n FROM local_attendance_marks')).rows[0].n,
    );
    if (!installed && marks !== 0) throw refused('No attendance mark may exist before 036');
    const open = Number(
      (
        await client.query(
          "SELECT count(*)::text AS n FROM local_personal_shifts WHERE state='open'",
        )
      ).rows[0].n,
    );
    await client.query(applied ? 'COMMIT' : 'ROLLBACK');
    return {
      mode,
      migration: PERSONAL_SHIFTS_MIGRATION,
      migrations: installed || applied ? PREVIOUS_LENGTH + 1 : PREVIOUS_LENGTH,
      applied,
      alreadyInstalled: installed,
      runtimeRole,
      attendanceMarks: marks,
      openPersonalShifts: open,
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
    throw refused('Invalid personal shifts migration invocation');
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
    console.log(JSON.stringify(await personalShiftsMigration(client, { mode, appRoot, branchId })));
  } finally {
    await client.end();
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch((error) => {
    const reason = operatorMessage(error);
    console.error(
      `Personal shifts migration stopped${reason ? ': ' + reason : ''}; inspect protected state.`,
    );
    process.exitCode = 1;
  });
