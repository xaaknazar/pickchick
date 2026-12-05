// «Wolt на кассе» (cloud 096; docs/operations/backoffice-wolt.md): the tests of an older cloud
// schema (before 096) that must behave exactly as before Wolt.
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withSyncDatabases } from '../../../tests/helpers/sync.mjs';

const MIGRATIONS = fileURLToPath(new URL('../../../db/cloud/migrations/', import.meta.url));
export const MIGRATION_096 = '096_cloud_wolt_channel.sql';

/** withSyncDatabases on the cloud schema of every migration that sorts before `before`. */
export async function withCloudBefore(before, run) {
  const dir = await mkdtemp(join(tmpdir(), `pickchick-cloud-before-${before}-`));
  try {
    for (const name of await readdir(MIGRATIONS))
      if (/^\d{3}_[a-z0-9_]+\.sql$/.test(name) && name < before)
        await copyFile(join(MIGRATIONS, name), join(dir, name));
    return await withSyncDatabases(run, { cloudMigrationDirectory: dir });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
/** A cloud of 095 (every migration before 096). */
export const withCloud095 = (run) => withCloudBefore('096', run);
