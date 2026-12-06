/**
 * «Журнал событий» («Администрирование», slice 2, owner 05.12.2026; docs/operations/
 * backoffice-admin.md «Срез 2»): the guarded owner steps of cloud 101.
 *
 *   node infra/staging/event-journal-owner.mjs inspect-101
 *   node infra/staging/event-journal-owner.mjs deploy-101
 *   node infra/staging/event-journal-owner.mjs grants <on|off>
 *
 * Make a backup of the cloud database first. Run inside the candidate API image as the cloud owner
 * (CLOUD_DATABASE_URL of pickchick_owner on pickchick_cloud), in ONE transaction each.
 * - deploy-101: every applied migration must match its file byte for byte, 100 must be applied
 *   (and with it 073 and 098, whose inbox CHECK 101 widens, and the ready roles of 100) and nothing
 *   but 101 and the tolerated 078/083 may be pending up to 101 (later files are not looked at);
 *   then 101 with its ledger row and the grants `on` (event-journal-grants.mjs). No flag for the
 *   receiver: it takes audit rows as soon as 101 is applied and granted, and no edge sends them
 *   before edge 037. The stored rows of the changed tables stay as they are (counted before and
 *   after; the three ready roles of 100 gain audit.read). inspect-101 does the same inside a
 *   transaction that is rolled back.
 * - grants on|off: the rights of the API role pickchick_app on the 101 ledger. `off` makes the
 *   receiver end each batch before an audit event (the edge keeps it and sends it later).
 * Output is names and counts, never the connection string.
 */
import { readFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { TOLERATED_PENDING } from './nomenclature-owner.mjs';
import { EVENT_JOURNAL_RELATIONS, eventJournalGrants } from './event-journal-grants.mjs';

export const MIGRATION_101 = '101_cloud_event_journal.sql';
const BACKOFFICE_USERS_100 = '100_cloud_backoffice_users.sql';
const ROLE = 'pickchick_app';
/** The relations 101 changes; their row counts are reported before and after. */
export const EVENT_JOURNAL_101_CHANGED = Object.freeze(['cloud_pos_sale_inbox', 'bo_roles']);
export class EventJournalGuardError extends Error {}
const guard = (value, message) => {
  if (!value) throw new EventJournalGuardError(message);
};

async function counts(client) {
  const result = {};
  for (const relation of EVENT_JOURNAL_101_CHANGED)
    result[relation] = Number(
      (await client.query(`SELECT count(*)::bigint n FROM ${relation}`)).rows[0]?.n ?? 0,
    );
  return result;
}

/**
 * 101 on the owner's open transaction with an exact ledger: every applied file byte for byte, 100
 * applied, pending up to 101 only 101 and the tolerated ones (module comment).
 */
export async function migrateEventJournal(client, directory) {
  const files = (await readdir(directory)).filter((n) => /^\d{3}_[a-z0-9_]+\.sql$/.test(n)).sort();
  const rows = (await client.query('SELECT version,checksum,scope FROM schema_migrations')).rows;
  const source = (name) => readFile(new URL(name, `file://${directory}/`), 'utf8');
  const sha = (text) => createHash('sha256').update(text).digest('hex');
  for (const r of rows) {
    guard(r.scope === 'cloud' && files.includes(r.version), 'Unexpected migration ledger');
    guard(sha(await source(r.version)) === r.checksum, `Changed migration: ${r.version}`);
  }
  guard(
    rows.some((r) => r.version === BACKOFFICE_USERS_100),
    '100 is not applied',
  );
  guard(!rows.some((r) => r.version === MIGRATION_101), 'Already deployed');
  const pending = files.filter((f) => f <= MIGRATION_101 && !rows.some((r) => r.version === f));
  guard(
    pending.at(-1) === MIGRATION_101 &&
      pending.slice(0, -1).every((f) => TOLERATED_PENDING.includes(f)),
    'Unexpected pending migrations',
  );
  const sql = await source(MIGRATION_101);
  await client.query(sql);
  await client.query('INSERT INTO schema_migrations(version,checksum,scope) VALUES($1,$2,$3)', [
    MIGRATION_101,
    sha(sql),
    'cloud',
  ]);
  return [MIGRATION_101];
}

/** deploy-101: 101 on an exact ledger, then the grants `on` (module comment). */
export async function deployEventJournal(client, directory, { inspect = false, role = ROLE } = {}) {
  const before = await counts(client);
  const applied = await migrateEventJournal(client, directory);
  const after = await counts(client);
  guard(
    EVENT_JOURNAL_101_CHANGED.every((relation) => before[relation] === after[relation]),
    'Rows changed',
  );
  await client.query(eventJournalGrants(role, true));
  return { inspect, applied, rows: after, grants: 'on', relations: EVENT_JOURNAL_RELATIONS };
}

export function parseArguments(argv) {
  const [command, ...rest] = argv;
  if (['inspect-101', 'deploy-101'].includes(command)) {
    guard(rest.length === 0, `${command} takes no arguments`);
    return { command };
  }
  if (command === 'grants') {
    guard(rest.length === 1 && ['on', 'off'].includes(rest[0]), 'grants takes on or off');
    return { command, enabled: rest[0] === 'on' };
  }
  throw new EventJournalGuardError('Unknown command');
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
    let result;
    const inspect = args.command === 'inspect-101';
    if (args.command === 'grants') {
      guard(
        (await c.query("SELECT to_regclass('cloud_pos_audit') t")).rows[0].t !== null,
        '101 is not applied',
      );
      await c.query(eventJournalGrants(ROLE, args.enabled));
      result = { grants: args.enabled ? 'on' : 'off', relations: EVENT_JOURNAL_RELATIONS };
    } else {
      const directory = fileURLToPath(new URL('../../db/cloud/migrations/', import.meta.url));
      result = await deployEventJournal(c, directory, { inspect });
    }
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
      e instanceof EventJournalGuardError
        ? `Event journal owner guard: ${e.message}`
        : 'Event journal owner transaction failed; inspect state before retry.',
    );
    process.exitCode = 1;
  });
