import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createPool, migrate } from '@pickchick/database';
import { connection, fixture } from '../../packages/edge-fulfillment/tests/fixture.mjs';

const directory = fileURLToPath(new URL('../../db/edge/migrations/', import.meta.url));
const releaseMigration = '007_edge_release_results.sql';
// Exact SQL from canonical cancellation commit 5584542; do not rewrite applied bytes.
const releaseChecksum = '5dfe0792d97c00728e6b376b95cb453d7a164cd9dc6fb5b10fbf77ce85da5dd0';
const ledger = async (pool) =>
  (await pool.query('SELECT version, checksum, scope FROM schema_migrations ORDER BY version'))
    .rows;

async function isolated(run) {
  const schema = 'migration_order_' + randomUUID().replaceAll('-', '');
  const admin = createPool(connection, 1);
  let pool;
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    const url = new URL(connection);
    url.searchParams.set('options', `-c search_path=${schema}`);
    pool = createPool(url.toString(), 2);
    await run(pool);
  } finally {
    if (pool) await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
}

async function subset(keep, run) {
  const temporary = await mkdtemp(join(tmpdir(), 'pickchick-edge-order-'));
  try {
    for (const name of await readdir(directory)) {
      if (/^\d{3}_[a-z_]+\.sql$/.test(name) && keep(name))
        await copyFile(join(directory, name), join(temporary, name));
    }
    await run(temporary);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

test('fresh edge release includes exact canonical 007 before 008/009 without seeding data', async () => {
  const bytes = await readFile(join(directory, releaseMigration));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), releaseChecksum);
  await isolated(async (pool) => {
    const applied = await migrate(pool, directory, 'edge');
    assert.deepEqual(
      applied.filter((name) => name < '010').map((name) => name.slice(0, 3)),
      ['001', '002', '003', '004', '005', '006', '007', '008', '009'],
    );
    const before = await ledger(pool);
    assert.equal(before.find((row) => row.version === releaseMigration).checksum, releaseChecksum);
    assert.ok(before.every((row) => row.scope === 'edge'));
    assert.deepEqual(await migrate(pool, directory, 'edge'), []);
    assert.deepEqual(await ledger(pool), before);
    for (const table of [
      'branch_config',
      'local_orders',
      'fulfillment_reservations',
      'fulfillment_release_results',
      'fulfillment_outbox',
    ])
      assert.equal((await pool.query(`SELECT count(*) FROM ${table}`)).rows[0].count, '0', table);
  });
});

test('edge 001-006 upgrades through 007 without changing existing migration checksums', async () => {
  await isolated(async (pool) =>
    subset(
      (name) => name < '007',
      async (oldDirectory) => {
        await migrate(pool, oldDirectory, 'edge');
        const before = await ledger(pool);
        const applied = await migrate(pool, directory, 'edge');
        assert.deepEqual(
          applied.filter((name) => name < '010').map((name) => name.slice(0, 3)),
          ['007', '008', '009'],
        );
        assert.deepEqual((await ledger(pool)).slice(0, before.length), before);
      },
    ),
  );
});

test('late 007 after an older gapped 008/009 install fails without rewriting schema or ledger', async () => {
  await isolated(async (pool) =>
    subset(
      (name) => name !== releaseMigration,
      async (oldDirectory) => {
        await migrate(pool, oldDirectory, 'edge');
        const before = await ledger(pool);
        await assert.rejects(migrate(pool, directory, 'edge'), /Out-of-order migration/);
        assert.deepEqual(await ledger(pool), before);
        assert.equal(
          (await pool.query("SELECT to_regclass('fulfillment_release_results') AS value")).rows[0]
            .value,
          null,
        );
        assert.equal(
          (
            await pool.query(
              "SELECT count(*) FROM pg_constraint WHERE conrelid='fulfillment_outbox'::regclass AND conname='fulfillment_outbox_order_id_aggregate_version_key'",
            )
          ).rows[0].count,
          '1',
        );
      },
    ),
  );
});

test('007 keeps state event uniqueness and immutable outbox/results while reserving command decisions', async () => {
  await fixture(async (ctx) => {
    const { order } = await ctx.accepted();
    const source = (
      await ctx.pool.query(
        'SELECT * FROM fulfillment_outbox WHERE order_id=$1 ORDER BY sequence LIMIT 1',
        [order.orderId],
      )
    ).rows[0];
    const duplicate = (eventId, eventType) =>
      ctx.pool.query(
        `INSERT INTO fulfillment_outbox(event_id,branch_id,order_id,aggregate_version,event_type,payload)
       VALUES($1,$2,$3,$4,$5,$6)`,
        [
          eventId,
          source.branch_id,
          source.order_id,
          source.aggregate_version,
          eventType,
          source.payload,
        ],
      );
    await assert.rejects(
      duplicate(randomUUID(), source.event_type),
      (error) => error.code === '23505',
    );
    await assert.rejects(
      duplicate(randomUUID(), 'edge.other_state'),
      (error) => error.code === '23505',
    );
    const resultEvent = randomUUID();
    await duplicate(resultEvent, 'edge.admission_release_result');
    await duplicate(randomUUID(), 'edge.admission_release_result');
    await ctx.pool.query(
      `INSERT INTO fulfillment_release_results(producer_id,event_id,branch_id,order_id,request_hash,result,result_event_id)
       VALUES($1,$2,$3,$4,$5,$6,$7)`,
      [
        ctx.scope.producerId,
        randomUUID(),
        source.branch_id,
        source.order_id,
        'a'.repeat(64),
        { synthetic: true },
        resultEvent,
      ],
    );
    for (const sql of [
      'UPDATE fulfillment_release_results SET result=result',
      'DELETE FROM fulfillment_release_results',
      "UPDATE fulfillment_outbox SET payload='{}'",
      'DELETE FROM fulfillment_outbox',
    ])
      await assert.rejects(ctx.pool.query(sql), (error) => error.code === '23514');
    await ctx.pool.query('UPDATE fulfillment_outbox SET attempts=attempts+1 WHERE event_id=$1', [
      source.event_id,
    ]);
    assert.equal(
      (
        await ctx.pool.query('SELECT payload FROM fulfillment_outbox WHERE event_id=$1', [
          source.event_id,
        ])
      ).rows[0].payload.orderId,
      source.order_id,
    );
  });
});

// Cutover 19.11 (contracts 3.1, 3.2): the reviewed bytes of the edge migrations 026+ and their
// order on top of the installed 025. Integration pins each hash from the owning lane's CR.
const CUTOVER_EDGE = {
  '026_edge_pos_sales.sql': '921c526320f6b878f592949d7ca2ebc71e28a1ceb14881c74909314ed46d057c',
  '027_edge_kds_foundation.sql': '41e55b450721646e45be599cf58626fd52328113f5a8165bb8fa5edf1e3a2a97',
  // CR pos-7 (lead decision 07.11 (1)): the desk number, applied only after 027.
  '028_edge_pos_desk_number.sql':
    '684ffa9c5265d32fd3c33e6190ca3126c83c5cb47974aa274cf198fc905d0abf',
  // ADR-0017: the Kaspi Smart POS link and attempts, applied only after 028.
  '029_edge_kaspi_pos.sql': 'edf0f0cbce196dc6601c5bcb2d9457ac2d43e12a51916d52d5cd6824f5339784',
  // «Подключение кассы» (owner, 02.12.2026): registry mode 'pos', applied only after 029.
  '030_edge_pos_pairing.sql': 'fa68919a50255dfa5aa449401925c1715b4a05c0c85ab5ed35a4bf7c7708e344',
  // Register settings («Справочники кассы», owner 04.12.2026), applied only after 030.
  '031_edge_register_settings.sql':
    '966e7fb524a5b853fc657008a7289e4375e82013b4e8ad151367fd484e0102f6',
  // POS discounts («Скидки на кассе», owner 04.12.2026): settings schema 2, applied only after 031.
  '032_edge_pos_discounts.sql': '5f72d3d1c8dcc3ec8ea218e1164e808097cf4bbe51225c283f2f7b158b9db830',
  // «Итоговое изъятие» at cash shift close (backoffice-cash-shifts.md step 3), only after 032.
  '033_edge_cash_shift_final_withdrawal.sql':
    '23ba0b51980ba9fbada91b2e9cf33c225ae0f322cfc32525c35f98946c7a005c',
  // Wolt, the third aggregator (backoffice-wolt.md «Точка 034»), only after 033.
  '034_edge_wolt_channel.sql': '76c88c2aeba155e67d8538dcea9ae3cbb101e8722655be442d43f07d9ce2c01d',
  // Staff roster from the back office (backoffice-staff.md «Сделано на точке (035)»), only after 034.
  '035_edge_staff_roster.sql': 'da4bfb4db9ff5df2ecbca9019ca5c84aa416b5a2ea6d3fc499c8c451f3ce27fa',
  // Attendance from the cash desk (backoffice-staff.md «Сделано на точке (036)»), only after 035.
  '036_edge_personal_shifts.sql':
    'a7e18d93be0bbce5ed99c62a096a0b641dce49b1c021f0ae03c2d86d808b06fb',
  // Event journal (backoffice-admin.md «Сделано (101/037)»), only after 036.
  '037_edge_event_journal.sql': '40ad0cfd0c9a6a0fb4760fe08e0c80515277d9b47a971a1cfcec490e618c0965',
  // Receipt texts of the point settings (backoffice-admin.md «Сделано (102/038)»), only after 037.
  '038_edge_receipt_texts.sql': 'a9f05e72413e20ae3c5eff696f9664b8af3509fc17637101fdcef62049886cbe',
};

test('cutover edge migrations upgrade a 025 edge in order with their reviewed bytes, earlier ledger unchanged', async () => {
  const files = (await readdir(directory)).filter((name) => /^\d{3}_[a-z_]+\.sql$/.test(name));
  const cutover = files.filter((name) => name >= '026').sort();
  assert.deepEqual(cutover, Object.keys(CUTOVER_EDGE).sort());
  for (const [name, checksum] of Object.entries(CUTOVER_EDGE))
    assert.equal(
      createHash('sha256')
        .update(await readFile(join(directory, name)))
        .digest('hex'),
      checksum,
      name,
    );
  await isolated(async (pool) =>
    subset(
      (name) => name < '026',
      async (installed) => {
        assert.equal(
          (await migrate(pool, installed, 'edge')).at(-1),
          '025_edge_kitchen_restore_review.sql',
        );
        const before = await ledger(pool);
        assert.deepEqual(await migrate(pool, directory, 'edge'), cutover);
        const after = await ledger(pool);
        assert.deepEqual(after.slice(0, before.length), before);
        assert.deepEqual(
          after.slice(before.length).map(({ version, checksum }) => [version, checksum]),
          cutover.map((name) => [name, CUTOVER_EDGE[name]]),
        );
        assert.deepEqual(await migrate(pool, directory, 'edge'), []);
        // An edge on 026+ never runs on a package without its files (older runtime package).
        await assert.rejects(migrate(pool, installed, 'edge'), /unsupported schema/);
        assert.deepEqual(await ledger(pool), after);
      },
    ),
  );
});

test('cutover edge 027 is never applied before 026: a gapped install refuses 026 later without changes', async () => {
  await isolated(async (pool) =>
    subset(
      // 028 builds on the 026 audit table: without 026 it is never applied at all.
      (name) => name !== '026_edge_pos_sales.sql' && name < '028',
      async (gapped) => {
        // migrate() itself does not require contiguous numbers; the guarded tools do (3.2 p.1).
        await migrate(pool, gapped, 'edge');
        const before = await ledger(pool);
        assert.ok(before.some((row) => row.version === '027_edge_kds_foundation.sql'));
        await assert.rejects(migrate(pool, directory, 'edge'), /Out-of-order migration/);
        assert.deepEqual(await ledger(pool), before);
        assert.equal((await pool.query("SELECT to_regclass('pos_sales') AS r")).rows[0].r, null);
      },
    ),
  );
});

test('cutover edge 028 is never followed by 027: a gapped install without 027 refuses 027 later without changes', async () => {
  await isolated(async (pool) =>
    subset(
      (name) => name !== '027_edge_kds_foundation.sql' && name < '029',
      async (gapped) => {
        await migrate(pool, gapped, 'edge');
        const before = await ledger(pool);
        assert.equal(before.at(-1).version, '028_edge_pos_desk_number.sql');
        await assert.rejects(migrate(pool, directory, 'edge'), /Out-of-order migration/);
        assert.deepEqual(await ledger(pool), before);
        assert.equal((await pool.query("SELECT to_regclass('kds_settings') AS r")).rows[0].r, null);
      },
    ),
  );
});
