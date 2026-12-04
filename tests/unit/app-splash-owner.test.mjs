import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { MIGRATION } from '../../infra/staging/app-splash-grants.mjs';
import {
  AppSplashGuardError,
  deployAppSplash,
  migrateAppSplash,
  parseArguments,
} from '../../infra/staging/app-splash-owner.mjs';

const MIGRATIONS = fileURLToPath(new URL('../../db/cloud/migrations/', import.meta.url));
const sha = (text) => createHash('sha256').update(text).digest('hex');

function mockClient({ skip = [MIGRATION], existingTable = null, tamper = null } = {}) {
  const files = readdirSync(MIGRATIONS).filter((n) => /^\d{3}_[a-z0-9_]+\.sql$/.test(n));
  files.sort();
  const rows = files
    .filter((f) => !skip.includes(f))
    .map((f) => ({
      version: f,
      checksum:
        f === tamper
          ? '0'.repeat(64)
          : sha(readFileSync(new URL(f, `file://${MIGRATIONS}`), 'utf8')),
      scope: 'cloud',
    }));
  const executed = [];
  return {
    executed,
    async query(sql, params) {
      if (sql.startsWith('SELECT version,checksum,scope FROM schema_migrations')) return { rows };
      if (sql.startsWith('SELECT to_regclass($1)'))
        return { rows: [{ r: params[0] === existingTable ? params[0] : null }] };
      if (sql === 'SELECT current_schema() s') return { rows: [{ s: 'public' }] };
      if (sql.startsWith('SELECT has_table_privilege')) return { rows: [{ v: false }] };
      if (sql.startsWith('INSERT INTO schema_migrations')) {
        executed.push({ insert: params[0] });
        return { rows: [] };
      }
      executed.push({ sql: sql.slice(0, 40) });
      return { rows: [] };
    },
  };
}

test('parseArguments accepts inspect-078, deploy-078, and grants on|off only', () => {
  assert.deepEqual(parseArguments(['inspect-078']), { command: 'inspect-078' });
  assert.deepEqual(parseArguments(['deploy-078']), { command: 'deploy-078' });
  assert.deepEqual(parseArguments(['grants', 'on']), { command: 'grants', enabled: true });
  assert.deepEqual(parseArguments(['grants', 'off']), { command: 'grants', enabled: false });
  for (const bad of [
    [],
    ['inspect-078', 'extra'],
    ['grants'],
    ['grants', 'write'],
    ['nope'],
  ])
    assert.throws(() => parseArguments(bad), AppSplashGuardError);
});

test('migrateAppSplash / deployAppSplash: applies skipped 078 when 079..091 are already applied', async () => {
  const c = mockClient();
  const out = await deployAppSplash(c, { directory: MIGRATIONS, inspect: true });
  assert.deepEqual(out, { inspect: true, applied: [MIGRATION], grants: {} });
  const inserted = c.executed.some((e) => e.insert === MIGRATION);
  assert.equal(inserted, true);
});

test('migrateAppSplash refuses already deployed, earlier gap, tampered checksum, or existing table', async () => {
  await assert.rejects(
    migrateAppSplash(mockClient({ skip: [] }), MIGRATIONS),
    (e) => e instanceof AppSplashGuardError && e.message === 'Already deployed',
  );
  await assert.rejects(
    migrateAppSplash(
      mockClient({ skip: [MIGRATION, '077_cloud_backoffice_expenses.sql'] }),
      MIGRATIONS,
    ),
    (e) => e instanceof AppSplashGuardError && /Missing earlier migrations/.test(e.message),
  );
  await assert.rejects(
    migrateAppSplash(mockClient({ tamper: '077_cloud_backoffice_expenses.sql' }), MIGRATIONS),
    (e) => e instanceof AppSplashGuardError && /Changed migration/.test(e.message),
  );
  await assert.rejects(
    migrateAppSplash(mockClient({ existingTable: 'app_splash_videos' }), MIGRATIONS),
    (e) => e instanceof AppSplashGuardError && /Relation already exists/.test(e.message),
  );
});
