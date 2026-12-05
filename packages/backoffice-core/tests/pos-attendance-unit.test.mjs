// «Явки с кассы» (cloud 098, stage 5 «Персонал», slice 2; docs/operations/backoffice-staff.md):
// the workforce rules around cash desk marks, without a database. The receiver and the time sheet
// over PostgreSQL are tests/integration/attendance-cloud.test.mjs. Synthetic ids only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { POS_ATTENDANCE_SOURCE, WorkforceRequest, proposeAttendance } from '../dist/workforce.js';
import { MIGRATION_098, migrateAttendance } from '../../../infra/staging/attendance-owner.mjs';

const MIGRATIONS = fileURLToPath(new URL('../../../db/cloud/migrations/', import.meta.url));
const EMPLOYEE = '00000000-0000-4000-8000-000000000001';
const punch = (external_id, direction, occurred_at) => ({
  external_id,
  employee_id: EMPLOYEE,
  occurred_at,
  direction,
});
const importing = (source) => ({
  request_id: '00000000-0000-4000-8000-0000000000aa',
  reason: 'Синтетический импорт отметок',
  command: {
    type: 'import',
    source,
    events: [punch('x-1', 'in', '2026-09-01T09:00:00+05:00')],
  },
});

test('the import command never writes the source of the cash desk marks', () => {
  assert.equal(POS_ATTENDANCE_SOURCE, 'pos');
  assert.equal(WorkforceRequest.safeParse(importing('pos')).success, false);
  assert.equal(WorkforceRequest.safeParse(importing('manual_csv')).success, true);
  // Only the exact source is reserved.
  assert.equal(WorkforceRequest.safeParse(importing('pos-old')).success, true);
});

test('cash desk marks in whole seconds pair like device marks; an open shift needs the manager', () => {
  const closed = proposeAttendance([
    { ...punch('a-1', 'in', '2026-09-01T04:00:12Z'), id: '00000000-0000-4000-8000-0000000000b1' },
    { ...punch('a-2', 'out', '2026-09-01T12:30:05Z'), id: '00000000-0000-4000-8000-0000000000b2' },
  ]);
  assert.deepEqual(closed, {
    intervals: [{ start: '2026-09-01T04:00:12Z', end: '2026-09-01T12:30:05Z' }],
    issues: [],
    approvable: true,
  });
  const open = proposeAttendance([
    { ...punch('a-3', 'in', '2026-09-02T04:00:00Z'), id: '00000000-0000-4000-8000-0000000000b3' },
  ]);
  assert.deepEqual(open, { intervals: [], issues: ['MISSING_OUT'], approvable: false });
});

function ledger(upTo, missing = []) {
  const rows = readdirSync(MIGRATIONS)
    .filter((n) => /^\d{3}_[a-z0-9_]+\.sql$/.test(n) && n < upTo && !missing.includes(n))
    .sort()
    .map((version) => ({
      version,
      scope: 'cloud',
      checksum: createHash('sha256')
        .update(readFileSync(MIGRATIONS + version, 'utf8'))
        .digest('hex'),
    }));
  const queries = [];
  return {
    queries,
    async query(sql, params) {
      if (/^SELECT version,checksum,scope FROM schema_migrations/.test(sql)) return { rows };
      queries.push(params ? params[0] : sql.slice(0, 40));
      return { rows: [] };
    },
  };
}

test('deploy-098: only 098 pending (078/083 tolerated), 097 applied, never twice', async () => {
  const ok = ledger(MIGRATION_098);
  assert.deepEqual(await migrateAttendance(ok, MIGRATIONS), [MIGRATION_098]);
  assert.deepEqual(
    ok.queries.filter((q) => /^\d{3}_/.test(q)),
    [MIGRATION_098],
  );
  const tolerated = ledger(MIGRATION_098, [
    '078_cloud_app_splash.sql',
    '083_cloud_webkassa_receipts.sql',
  ]);
  assert.deepEqual(await migrateAttendance(tolerated, MIGRATIONS), [MIGRATION_098]);
  for (const [client, error] of [
    [ledger(MIGRATION_098, ['097_cloud_pos_staff_roster.sql']), /097 is not applied/],
    [ledger(MIGRATION_098, ['096_cloud_wolt_channel.sql']), /Unexpected pending/],
    [ledger('099'), /Already deployed/],
  ]) {
    await assert.rejects(migrateAttendance(client, MIGRATIONS), error);
    assert.deepEqual(client.queries, []);
  }
  // A changed applied file stops everything.
  const changed = ledger(MIGRATION_098);
  const rows = (await changed.query('SELECT version,checksum,scope FROM schema_migrations')).rows;
  rows[rows.length - 1].checksum = '0'.repeat(64);
  await assert.rejects(migrateAttendance(changed, MIGRATIONS), /Changed migration/);
});
