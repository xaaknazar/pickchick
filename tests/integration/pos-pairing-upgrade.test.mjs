// ADR-0020 (owner, 02.12.2026): the guarded edge step 029 -> 030 for cash desks paired by a
// back-office code, on a real 029 edge: inspect changes nothing, apply widens the registry CHECK
// once and keeps every row and privilege, refusals change nothing.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFile, cp, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  POS_PAIRING_MIGRATION,
  posPairingMigration,
} from '../../infra/windows/pos-pairing-upgrade-db.mjs';
import { withSyncDatabases } from '../helpers/sync.mjs';

const source = fileURLToPath(new URL('../../db/edge/migrations/', import.meta.url));
const appRoot = fileURLToPath(new URL('../../', import.meta.url));

const modes = async (client) =>
  (
    await client.query(
      `SELECT pg_get_constraintdef(c.oid) AS def FROM pg_constraint c
       WHERE c.conrelid='terminal_access_registry'::regclass
         AND c.conname='terminal_access_registry_mode_check'`,
    )
  ).rows[0].def;
const ledgerLength = async (client) =>
  (await client.query('SELECT count(*)::int AS n FROM schema_migrations')).rows[0].n;

test('operator upgrade 029 -> 030: inspect changes nothing, apply widens the registry modes once and keeps every row and privilege', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pickchick-edge-029-'));
  try {
    const dir = join(root, 'migrations');
    await mkdir(dir);
    for (const name of (await readdir(source)).filter((n) => n.endsWith('.sql') && n < '030'))
      await copyFile(join(source, name), join(dir, name));
    // A candidate whose 030 bytes differ from the reviewed file.
    const foreign = join(root, 'foreign');
    await mkdir(join(foreign, 'db/edge'), { recursive: true });
    await cp(source, join(foreign, 'db/edge/migrations'), { recursive: true });
    await mkdir(join(foreign, 'infra/windows'), { recursive: true });
    await copyFile(
      join(appRoot, 'infra/windows/native-edge-backup-ledger.json'),
      join(foreign, 'infra/windows/native-edge-backup-ledger.json'),
    );
    await writeFile(
      join(foreign, 'db/edge/migrations', POS_PAIRING_MIGRATION),
      '-- another 030\nSELECT 1;\n',
    );
    await withSyncDatabases(
      async (ctx) => {
        const client = await ctx.edge.pool.connect();
        try {
          const options = { appRoot, branchId: ctx.branch, schema: ctx.edge.schema };
          const before = await modes(client);
          assert.doesNotMatch(before, /'pos'/);
          const inspected = await posPairingMigration(client, { ...options, mode: 'inspect' });
          assert.deepEqual(inspected, {
            mode: 'inspect',
            migration: POS_PAIRING_MIGRATION,
            migrations: 29,
            applied: false,
            alreadyInstalled: false,
            deskCodes: 0,
            dataPreserved: true,
            privilegesPreserved: true,
          });
          assert.equal(await modes(client), before, 'inspect rolls the change back');
          assert.equal(await ledgerLength(client), 29);

          // Refusals change nothing.
          await assert.rejects(
            posPairingMigration(client, { ...options, branchId: randomUUID(), mode: 'apply' }),
            /Branch differs/,
          );
          await assert.rejects(
            posPairingMigration(client, { ...options, appRoot: foreign, mode: 'apply' }),
            /Expected the reviewed migration030 and its ledger/,
          );
          await assert.rejects(
            posPairingMigration(client, { ...options, mode: 'replace' }),
            /Invalid mode/,
          );
          await assert.rejects(
            posPairingMigration(client, { ...options, schema: 'Public', mode: 'inspect' }),
            /Invalid identifier/,
          );
          // A ledger that is not the reviewed 029 (here: 029 missing) is refused.
          const kaspi = (
            await client.query(
              "SELECT version,checksum,scope FROM schema_migrations WHERE version LIKE '029_%'",
            )
          ).rows[0];
          await client.query('DELETE FROM schema_migrations WHERE version=$1', [kaspi.version]);
          await assert.rejects(
            posPairingMigration(client, { ...options, mode: 'apply' }),
            /Expected unchanged schema029 and only reviewed migration030/,
          );
          await client.query(
            'INSERT INTO schema_migrations(version,checksum,scope) VALUES($1,$2,$3)',
            [kaspi.version, kaspi.checksum, kaspi.scope],
          );
          assert.equal(await modes(client), before);
          assert.equal(await ledgerLength(client), 29);

          const applied = await posPairingMigration(client, { ...options, mode: 'apply' });
          assert.deepEqual(applied, {
            ...inspected,
            mode: 'apply',
            migrations: 30,
            applied: true,
          });
          assert.match(await modes(client), /'prep'.*'assembly'.*'display'.*'pos'/);
          assert.equal(await ledgerLength(client), 30);
          assert.equal(
            (
              await client.query('SELECT checksum FROM schema_migrations WHERE version=$1', [
                POS_PAIRING_MIGRATION,
              ])
            ).rows[0].checksum,
            'fa68919a50255dfa5aa449401925c1715b4a05c0c85ab5ed35a4bf7c7708e344',
          );
          await assert.rejects(
            posPairingMigration(client, { ...options, mode: 'apply' }),
            /already applied/,
          );
          const again = await posPairingMigration(client, { ...options, mode: 'inspect' });
          assert.equal(again.alreadyInstalled, true);
          assert.equal(again.migrations, 30);
        } finally {
          client.release();
        }
      },
      { edgeMigrationDirectory: dir },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
