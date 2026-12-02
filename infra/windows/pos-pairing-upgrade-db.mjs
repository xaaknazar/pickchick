import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Edge schema029 -> 030 (ADR-0020, cash desk pairing by a back-office code, owner 02.12.2026).
 * Run by the edge owner with every edge service stopped and a fresh verified schema029 backup (the
 * backup tool of this release already knows schema030). `inspect` changes nothing; `apply` adds
 * exactly the reviewed 030 bytes and its ledger row in one transaction. 030 only widens the mode
 * CHECK of terminal_access_registry to 'pos': no relation, function, trigger or grant. The tool
 * proves that the row count of every table and the privileges of every relation are unchanged and
 * that the CHECK now admits exactly prep, assembly, display and pos. Nothing is switched on: a desk
 * code exists only once the back office issues one and the new runtime receives it. A second
 * `apply` refuses. Rollback: the previous runtime never writes 'pos', so it keeps working on 030.
 */
export const POS_PAIRING_MIGRATION = '030_edge_pos_pairing.sql';
/** SHA-256 of the reviewed 030; any other 030 bytes are refused. */
export const POS_PAIRING_SHA256 =
  'fa68919a50255dfa5aa449401925c1715b4a05c0c85ab5ed35a4bf7c7708e344';
/** The reviewed Kaspi 029 (ADR-0017) this step follows. */
export const KASPI_POS_SHA256 = 'edf0f0cbce196dc6601c5bcb2d9457ac2d43e12a51916d52d5cd6824f5339784';
const PREVIOUS_LENGTH = 29;
const MODES_BEFORE = ['prep', 'assembly', 'display'];
const MODES_AFTER = ['prep', 'assembly', 'display', 'pos'];
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const refused = (message) => Object.assign(new Error(message), { refusal: true });
const identifier = (value) => {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9_]{0,62}$/.test(value))
    throw refused('Invalid identifier');
  return '"' + value + '"';
};
export function operatorMessage(error) {
  const message = typeof error?.message === 'string' ? error.message : '';
  if (error?.refusal === true) return message;
  if (/^POS pairing [A-Za-z0-9 ,:._-]{3,160}$/.test(message)) return message;
  return '';
}

/** The modes the registry CHECK admits, read from the catalog (null when it is absent). */
async function registryModes(client, schema) {
  const rows = (
    await client.query(
      `SELECT pg_get_constraintdef(c.oid) AS def FROM pg_constraint c
       JOIN pg_class t ON t.oid=c.conrelid JOIN pg_namespace n ON n.oid=t.relnamespace
       WHERE n.nspname=$1 AND t.relname='terminal_access_registry'
         AND c.conname='terminal_access_registry_mode_check' AND c.contype='c'`,
      [schema],
    )
  ).rows;
  if (rows.length !== 1) return null;
  return [...rows[0].def.matchAll(/'([a-z]+)'::text/g)].map((match) => match[1]);
}

export async function posPairingMigration(client, { mode, appRoot, branchId, schema = 'public' }) {
  if (!['inspect', 'apply'].includes(mode)) throw refused('Invalid mode');
  const ns = identifier(schema);
  // The reviewed ledger file of the candidate: its first 30 rows end with the reviewed 029 and 030.
  const reviewedLedger = JSON.parse(
    await readFile(join(appRoot, 'infra/windows/native-edge-backup-ledger.json'), 'utf8'),
  );
  const pinned = Array.isArray(reviewedLedger) ? reviewedLedger.slice(0, PREVIOUS_LENGTH + 1) : [];
  const file = await readFile(join(appRoot, 'db/edge/migrations', POS_PAIRING_MIGRATION));
  if (
    digest(file) !== POS_PAIRING_SHA256 ||
    pinned.length !== PREVIOUS_LENGTH + 1 ||
    pinned[PREVIOUS_LENGTH - 1].checksum !== KASPI_POS_SHA256 ||
    pinned[PREVIOUS_LENGTH].version !== POS_PAIRING_MIGRATION ||
    pinned[PREVIOUS_LENGTH].checksum !== POS_PAIRING_SHA256
  )
    throw refused('Expected the reviewed migration030 and its ledger');
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout='5s'");
    await client.query('SET LOCAL search_path TO ' + ns);
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('pickchick-pos-pairing-030',0))",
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
    if (installed) {
      if (mode === 'apply') throw refused('Migration030 is already applied; nothing changed');
    } else if (!same(ledger, pinned.slice(0, PREVIOUS_LENGTH)))
      throw refused('Expected unchanged schema029 and only reviewed migration030');
    const modes = JSON.stringify(await registryModes(client, schema));
    if (modes !== JSON.stringify(installed ? MODES_AFTER : MODES_BEFORE))
      throw refused('Terminal registry modes differ');
    const tables = (
      await client.query('SELECT tablename FROM pg_tables WHERE schemaname=$1 ORDER BY tablename', [
        schema,
      ])
    ).rows.map((r) => r.tablename);
    await client.query(
      'LOCK TABLE ' +
        tables.map((n) => ns + '.' + identifier(n)).join(',') +
        ' IN ACCESS EXCLUSIVE MODE',
    );
    const counts = async () => {
      const result = {};
      for (const name of tables.filter((t) => t !== 'schema_migrations'))
        result[name] = (
          await client.query(`SELECT count(*)::text AS n FROM ${ns}.${identifier(name)}`)
        ).rows[0].n;
      return result;
    };
    // Table and column privileges of every relation of the schema: 030 grants nothing.
    const privileges = async () =>
      (
        await client.query(
          `SELECT c.relname::text AS relation,COALESCE(c.relacl::text,'') AS acl,
             COALESCE((SELECT string_agg(a.attname||'='||a.attacl::text,',' ORDER BY a.attnum)
               FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attacl IS NOT NULL),'') AS columns
           FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
           WHERE n.nspname=$1 AND c.relkind IN ('r','v','m','S','p') ORDER BY 1`,
          [schema],
        )
      ).rows;
    const before = { counts: await counts(), privileges: await privileges() };
    if (!installed) {
      await client.query(file.toString('utf8'));
      await client.query('INSERT INTO schema_migrations(scope,version,checksum) VALUES($1,$2,$3)', [
        'edge',
        POS_PAIRING_MIGRATION,
        POS_PAIRING_SHA256,
      ]);
      if (JSON.stringify(await registryModes(client, schema)) !== JSON.stringify(MODES_AFTER))
        throw refused('Terminal registry modes differ');
    }
    const after = { counts: await counts(), privileges: await privileges() };
    if (JSON.stringify(after.counts) !== JSON.stringify(before.counts))
      throw refused('Data changed during migration');
    if (JSON.stringify(after.privileges) !== JSON.stringify(before.privileges))
      throw refused('Privileges changed during migration');
    const desks = Number(
      (
        await client.query(
          "SELECT count(*)::text AS n FROM terminal_access_registry WHERE mode='pos'",
        )
      ).rows[0].n,
    );
    if (!installed && desks !== 0) throw refused('No desk code may exist before 030');
    await client.query(mode === 'apply' ? 'COMMIT' : 'ROLLBACK');
    return {
      mode,
      migration: POS_PAIRING_MIGRATION,
      migrations: installed || mode === 'apply' ? PREVIOUS_LENGTH + 1 : PREVIOUS_LENGTH,
      applied: mode === 'apply',
      alreadyInstalled: installed,
      deskCodes: desks,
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
    throw refused('Invalid POS pairing migration invocation');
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
    console.log(JSON.stringify(await posPairingMigration(client, { mode, appRoot, branchId })));
  } finally {
    await client.end();
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch((error) => {
    const reason = operatorMessage(error);
    console.error(
      `POS pairing migration stopped${reason ? ': ' + reason : ''}; inspect protected state.`,
    );
    process.exitCode = 1;
  });
