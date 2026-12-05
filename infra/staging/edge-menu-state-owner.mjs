/**
 * A replaced point server no longer blocks catalog publication (owner 04.12.2026; cloud 093,
 * docs/operations/point-server-replace.md): the guarded owner step of cloud 093.
 *
 *   node infra/staging/edge-menu-state-owner.mjs inspect-093
 *   node infra/staging/edge-menu-state-owner.mjs deploy-093
 *
 * Run inside the candidate API image as the cloud owner (CLOUD_DATABASE_URL of pickchick_owner on
 * pickchick_cloud), in ONE transaction. Every applied migration must match its file byte for
 * byte, 092 must be applied and nothing but 093 and the tolerated 078/083 may be pending up to
 * 093 (later files are not looked at); then 093 with its ledger row. 093 needs no grants: its
 * trigger function runs as the owner. inspect-093 does the same and rolls back.
 * Output: the edge_menu_state rows of revoked edges that 093 removed (branch, device, version),
 * never the connection string.
 */
import { readFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { TOLERATED_PENDING } from './nomenclature-owner.mjs';

export const MIGRATION_093 = '093_cloud_edge_menu_state_replace.sql';
const REGISTER_SETTINGS_092 = '092_cloud_backoffice_register_settings.sql';
export class EdgeMenuStateGuardError extends Error {}
const guard = (value, message) => {
  if (!value) throw new EdgeMenuStateGuardError(message);
};

/** Ledger-exact migrate() for 093 on the owner's open transaction (module comment). */
export async function deployEdgeMenuState(client, directory, { inspect = false } = {}) {
  const files = (await readdir(directory)).filter((n) => /^\d{3}_[a-z0-9_]+\.sql$/.test(n)).sort();
  const rows = (await client.query('SELECT version,checksum,scope FROM schema_migrations')).rows;
  const source = (name) => readFile(new URL(name, `file://${directory}/`), 'utf8');
  const sha = (text) => createHash('sha256').update(text).digest('hex');
  for (const r of rows) {
    guard(r.scope === 'cloud' && files.includes(r.version), 'Unexpected migration ledger');
    guard(sha(await source(r.version)) === r.checksum, `Changed migration: ${r.version}`);
  }
  guard(
    rows.some((r) => r.version === REGISTER_SETTINGS_092),
    '092 is not applied',
  );
  guard(!rows.some((r) => r.version === MIGRATION_093), 'Already deployed');
  const pending = files.filter((f) => f <= MIGRATION_093 && !rows.some((r) => r.version === f));
  guard(
    pending.at(-1) === MIGRATION_093 &&
      pending.slice(0, -1).every((f) => TOLERATED_PENDING.includes(f)),
    'Unexpected pending migrations',
  );
  const stale = (
    await client.query(
      `SELECT s.branch_id,s.device_id,s.active_version FROM edge_menu_state s
        JOIN devices d ON d.id=s.device_id AND d.branch_id=s.branch_id
        WHERE d.status='revoked' ORDER BY s.branch_id`,
    )
  ).rows;
  const sql = await source(MIGRATION_093);
  await client.query(sql);
  await client.query('INSERT INTO schema_migrations(version,checksum,scope) VALUES($1,$2,$3)', [
    MIGRATION_093,
    sha(sql),
    'cloud',
  ]);
  return { inspect, applied: [MIGRATION_093], removed: stale };
}

export function parseArguments(argv) {
  const [command, ...rest] = argv;
  guard(command === 'inspect-093' || command === 'deploy-093', 'Unknown command');
  guard(rest.length === 0, `${command} takes no arguments`);
  return { command };
}

async function main(argv) {
  const args = parseArguments(argv);
  let url;
  try {
    url = new URL(process.env.CLOUD_DATABASE_URL ?? '');
  } catch {
    url = null;
  }
  guard(
    url?.username === 'pickchick_owner' && url.pathname === '/pickchick_cloud',
    'Owner database required',
  );
  const { createPool } = await import('@pickchick/database');
  const pool = createPool(url.href),
    c = await pool.connect();
  try {
    await c.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
    const inspect = args.command === 'inspect-093';
    const directory = fileURLToPath(new URL('../../db/cloud/migrations/', import.meta.url));
    const result = await deployEdgeMenuState(c, directory, { inspect });
    await c.query(inspect ? 'ROLLBACK' : 'COMMIT');
    console.log(JSON.stringify(result));
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
    await pool.end();
  }
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1])
  main(process.argv.slice(2)).catch((e) => {
    console.error(
      e instanceof EdgeMenuStateGuardError
        ? `Edge menu state owner guard: ${e.message}`
        : 'Edge menu state owner transaction failed; inspect state before retry.',
    );
    process.exitCode = 1;
  });
