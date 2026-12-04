// «Акт реализации» posted to the stock (owner 03.12.2026, stage 3 «Склад как в iiko», cloud 090):
// the act of realization of an Asia/Almaty day becomes one processed auto `sales` document per
// store, written off at the average cost; re-posting replaces it, an empty day deletes it, the
// nightly worker re-posts the closed days. PostgreSQL with the synthetic iiko export, a synthetic
// catalog and synthetic cashier sales.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { withSyncDatabases } from '../../../tests/helpers/sync.mjs';
import {
  Backoffice,
  BackofficeError,
  P1_COMMAND_FLAGS,
  P1_COMMAND_PERMISSIONS,
  P1Command,
  mulDivRound,
  postSalesActs,
  runStoreSalesActs,
  salesActDays,
} from '../dist/index.js';
import { applyIikoExport, prepareIikoExport } from '../../../infra/staging/nomenclature-owner.mjs';
import { applyStores } from '../../../infra/staging/store-documents-owner.mjs';
import { I, syntheticIikoExport } from './nomenclature-fixture.mjs';
import { people, posSale, publishMenuFixture } from './consumption-fixture.mjs';

const CALC = { stockV2Enabled: true, rolesEnabled: true, calculatorEnabled: true };
const KITCHEN = '00000000-0000-4000-8000-0000000000f1';
const Q = 1_000_000_000n;
const refused = (code, reason) => (e) =>
  e instanceof BackofficeError && e.code === code && (reason === undefined || e.reason === reason);
const request = (command, reason = 'Синтетический акт реализации') => ({
  request_id: randomUUID(),
  reason,
  command,
});
const day = (offset) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Almaty' }).format(
    new Date(Date.now() + offset * 86_400_000),
  );
const scaled = (v) => {
  const [i, f = ''] = v.split('.');
  return BigInt(i) * Q + BigInt(f.padEnd(9, '0'));
};
async function inTransaction(c, run) {
  const client = await c.cloud.pool.connect();
  try {
    await client.query('BEGIN');
    const out = await run(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}
const link = (c, key, channel, item) =>
  c.cloud.pool.query(
    `INSERT INTO bo_menu_dish_links(branch_id,organization_id,catalog_key,channel,item_id,source)
     VALUES($1,$2,$3,$4,$5,'import')`,
    [c.branch, c.org, key, channel, item],
  );

test('the command is a P1 command of the calculator with store_docs.write', () => {
  assert.equal(P1_COMMAND_PERMISSIONS.store_sales_act_post, 'store_docs.write');
  assert.deepEqual(P1_COMMAND_FLAGS.store_sales_act_post, ['calculatorEnabled']);
  assert.equal(
    P1Command.safeParse({ type: 'store_sales_act_post', day: '2026-12-01' }).success,
    true,
  );
  for (const bad of [
    { type: 'store_sales_act_post', day: '01.12.2026' },
    { type: 'store_sales_act_post', day: '2026-02-30' },
    { type: 'store_sales_act_post', day: '2026-12-01', store_id: KITCHEN },
  ])
    assert.equal(P1Command.safeParse(bad).success, false, JSON.stringify(bad));
});

test('salesActDays: the last closed Almaty day (04:00) and the two before it', () => {
  assert.deepEqual(salesActDays(new Date('2026-12-03T03:59:00+05:00')), [
    '2026-12-01',
    '2026-11-30',
    '2026-11-29',
  ]);
  assert.deepEqual(salesActDays(new Date('2026-12-03T04:00:00+05:00')), [
    '2026-12-02',
    '2026-12-01',
    '2026-11-30',
  ]);
  assert.deepEqual(salesActDays(new Date('2027-01-01T12:00:00+05:00')), [
    '2026-12-31',
    '2026-12-30',
    '2026-12-29',
  ]);
});

test('акт реализации: posted per day, re-posted, deleted, rights and the worker', () =>
  withSyncDatabases(async (c) => {
    const input = syntheticIikoExport();
    await inTransaction(c, (client) =>
      applyIikoExport(client, c.org, prepareIikoExport(input), {
        sha256: createHash('sha256').update(JSON.stringify(input)).digest('hex'),
      }),
    );
    await inTransaction(c, (client) => applyStores(client, c.branch, KITCHEN));
    const { manager, accountant, analyst } = await people(c);
    const { release } = await publishMenuFixture(c);
    await link(c, 'burger', 'hall', I.burger);
    await link(c, 'burger:extra:sauce', 'hall', I.sauce);
    const bo = new Backoffice(c.cloud.pool, true, CALC);
    const nomenclature = (token, q) => bo.ops(token, c.branch, 'nomenclature', q);
    const post = (token, d) =>
      bo.command(token, c.branch, request({ type: 'store_sales_act_post', day: d }));

    // An opening receipt two days ago: 100 of every product at 10000 ₸ (1 000 000 tiyn).
    const goods = [I.fillet, I.salt, I.oil, I.box, I.vacuum];
    await bo.command(
      manager.token,
      c.branch,
      request({
        type: 'store_document_save',
        id: randomUUID(),
        expected_revision: 0,
        document_type: 'incoming_invoice',
        date_at: `${day(-2)}T08:00`,
        store_id: KITCHEN,
        store_to_id: null,
        counteragent: 'Синтетический поставщик',
        account: '',
        comment: '',
        lines: goods.map((item_id) => ({
          item_id,
          amount: '100',
          sum_minor: 1_000_000,
          actual_amount: null,
          direction: null,
        })),
        post: true,
      }),
    );

    // Yesterday: two burgers with the sauce and nuggets (no dish: not written off).
    const at = (d, time) => `${d}T${time}:00+05:00`;
    await posSale(c, release, {
      at: at(day(-1), '12:00'),
      number: 1,
      lines: [
        ['burger', 2, [['extra', 'sauce']]],
        ['nuggets', 1],
      ],
    });

    // Rights: the analyst never; the accountant not for yesterday; nobody for tomorrow.
    await assert.rejects(post(analyst.token, day(-1)), refused('FORBIDDEN'));
    await assert.rejects(post(accountant.token, day(-1)), refused('FORBIDDEN', 'STORE_PAST_DATE'));
    await assert.rejects(
      post(manager.token, day(1)),
      refused('INVALID_REQUEST', 'SALES_DAY_FUTURE'),
    );
    // Off without the calculator flag: an unknown command.
    const off = new Backoffice(c.cloud.pool, true, { stockV2Enabled: true, rolesEnabled: true });
    await assert.rejects(
      off.command(manager.token, c.branch, request({ type: 'store_sales_act_post', day: day(-1) })),
      refused('INVALID_REQUEST'),
    );
    // Today, nothing sold yet: the accountant may post it, nothing is written.
    const today = await post(accountant.token, day(0));
    assert.deepEqual(today.documents, []);

    const first = await post(manager.token, day(-1));
    assert.equal(first.day, day(-1));
    assert.equal(first.date_at, `${day(-1)}T23:59`);
    assert.equal(first.documents.length, 1);
    const [act] = first.documents;
    assert.deepEqual(
      { ...act, id: undefined },
      {
        id: undefined,
        number: '1',
        store_id: KITCHEN,
        document_type: 'sales',
        account: '',
        status: 'processed',
        revision: 1,
        lines: act.lines,
        action: 'created',
      },
    );
    assert.deepEqual(
      first.warnings.map((w) => [w.code, w.catalog_key, w.quantity]),
      [['no_link', 'nuggets', 1]],
    );
    assert.equal(first.totals.not_written_off, 1);

    // The lines are exactly what the act of realization writes off.
    const realization = await nomenclature(manager.token, { realization: day(-1) });
    const expected = Object.fromEntries(realization.goods.map((g) => [g.item_id, g.quantity]));
    const doc = (await nomenclature(manager.token, { store: 'document', id: act.id })).document;
    assert.equal(doc.document_type, 'sales');
    assert.equal(doc.source, 'auto');
    assert.equal(doc.source_day, day(-1));
    assert.equal(doc.status, 'processed');
    assert.equal(doc.date_at, `${day(-1)}T23:59`);
    assert.equal(act.lines, doc.lines.length);
    assert.deepEqual(Object.fromEntries(doc.lines.map((l) => [l.item_id, l.amount])), expected);
    // Each line leaves at the average cost of the receipt (1 000 000 tiyn per 100).
    let total = 0n;
    for (const l of doc.lines) {
      assert.equal(l.sum_minor, null);
      assert.equal(l.direction, null);
      const cost = mulDivRound(1_000_000n, scaled(l.amount), 100n * Q);
      assert.equal(l.cost_minor, cost.toString(), l.name);
      total += cost;
    }
    // The list marks the act as automatic and carries its cost.
    const list = await nomenclature(manager.token, {
      store: 'documents',
      from: day(-1),
      to: day(-1),
    });
    assert.deepEqual(
      list.documents.map((d) => [d.document_type, d.source, d.status, d.sum_minor]),
      [['sales', 'auto', 'processed', total.toString()]],
    );
    // The balances at the end of yesterday went down by the act.
    const balances = await nomenclature(manager.token, {
      store: 'balances',
      at: `${day(-1)}T23:59`,
    });
    for (const [item, amount] of Object.entries(expected)) {
      const row = balances.rows.find((r) => r.item_id === item && r.store_id === KITCHEN);
      assert.equal(scaled(row.amount), 100n * Q - scaled(amount), item);
      assert.equal(
        BigInt(row.sum_minor),
        1_000_000n - mulDivRound(1_000_000n, scaled(amount), 100n * Q),
        item,
      );
    }

    // The same day again: nothing changed, the revision stays.
    const again = await post(manager.token, day(-1));
    assert.deepEqual(
      again.documents.map((d) => [d.id, d.revision, d.action]),
      [[act.id, 1, 'unchanged']],
    );

    // A late sale of yesterday: the lines are replaced, same document and number, revision 2.
    await posSale(c, release, { at: at(day(-1), '21:00'), number: 2, lines: [['burger', 1]] });
    const later = await post(manager.token, day(-1));
    assert.deepEqual(
      later.documents.map((d) => [d.id, d.number, d.revision, d.action]),
      [[act.id, '1', 2, 'updated']],
    );
    const more = (await nomenclature(manager.token, { realization: day(-1) })).goods;
    const doc2 = (await nomenclature(manager.token, { store: 'document', id: act.id })).document;
    assert.deepEqual(
      Object.fromEntries(doc2.lines.map((l) => [l.item_id, l.amount])),
      Object.fromEntries(more.map((g) => [g.item_id, g.quantity])),
    );
    assert.equal(doc2.revision, 2);
    assert.ok(
      scaled(doc2.lines.find((l) => l.item_id === I.fillet).amount) > scaled(expected[I.fillet]),
    );

    // The automatic act is not the manager's to edit, unpost or delete.
    await assert.rejects(
      bo.command(
        manager.token,
        c.branch,
        request({ type: 'store_document_state', id: act.id, expected_revision: 2, state: 'new' }),
      ),
      refused('INVALID_REQUEST', 'AUTO_DOCUMENT'),
    );
    await assert.rejects(
      bo.command(
        manager.token,
        c.branch,
        request({
          type: 'store_document_save',
          id: act.id,
          expected_revision: 2,
          document_type: 'writeoff',
          date_at: `${day(-1)}T23:59`,
          store_id: KITCHEN,
          store_to_id: null,
          counteragent: '',
          account: 'other',
          comment: '',
          lines: [
            { item_id: I.salt, amount: '1', sum_minor: null, actual_amount: null, direction: null },
          ],
          post: true,
        }),
      ),
      refused('INVALID_REQUEST', 'AUTO_DOCUMENT'),
    );

    // Two posts of a new day at once: one act, one number.
    await posSale(c, release, { at: at(day(-2), '13:00'), number: 3, lines: [['burger', 1]] });
    const both = await Promise.all([post(manager.token, day(-2)), post(manager.token, day(-2))]);
    assert.deepEqual(
      both
        .map((r) => r.documents.map((d) => d.action))
        .flat()
        .sort(),
      ['created', 'unchanged'],
    );
    assert.equal(both[0].documents[0].id, both[1].documents[0].id);
    assert.equal(both[0].documents[0].number, '2');

    // A day whose only sale was voided before the kitchen: its act is marked deleted, not removed.
    const lost = await posSale(c, release, {
      at: at(day(-3), '13:00'),
      number: 4,
      lines: [['burger', 1]],
    });
    const lostAct = (await post(manager.token, day(-3))).documents[0];
    assert.equal(lostAct.action, 'created');
    // The cashier's void arrives late (the projection's own triggers off, as kitchen() does).
    const owner = await c.cloud.pool.connect();
    try {
      await owner.query('SET session_replication_role = replica');
      await owner.query(
        "UPDATE cloud_pos_sales SET state='voided',voided_at=sold_at+interval '1 minute' WHERE order_id=$1",
        [lost],
      );
    } finally {
      await owner.query('SET session_replication_role = DEFAULT');
      owner.release();
    }
    const gone = await post(manager.token, day(-3));
    assert.deepEqual(
      gone.documents.map((d) => [d.id, d.status, d.revision, d.action]),
      [[lostAct.id, 'deleted', 2, 'deleted']],
    );
    const row = (
      await c.cloud.pool.query(
        'SELECT status,processed_at,revision FROM bo_store_documents WHERE id=$1',
        [lostAct.id],
      )
    ).rows[0];
    assert.deepEqual(row, { status: 'deleted', processed_at: null, revision: 2 });
    // Deleted again: unchanged.
    assert.equal((await post(manager.token, day(-3))).documents[0].action, 'unchanged');

    // The audit names the act and keeps what was there before (nothing at the first post).
    const audit = (
      await c.cloud.pool.query(
        `SELECT before_value FROM bo_audit WHERE branch_id=$1 AND action='store_sales_act_post'
           AND entity_id=$2 ORDER BY created_at`,
        [c.branch, act.id],
      )
    ).rows;
    assert.deepEqual(
      audit.map((a) => a.before_value?.documents[0]?.revision ?? null),
      [null, 1, 1],
    );

    // The worker: the closed days (yesterday, the day before, three days ago) as the system.
    const noon = new Date(`${day(0)}T12:00:00+05:00`);
    assert.deepEqual(salesActDays(noon), [day(-1), day(-2), day(-3)]);
    const disabled = await runStoreSalesActs(
      c.cloud.pool,
      { calculatorEnabled: false },
      () => noon,
    );
    assert.equal(disabled.ready, false);
    const tick = await runStoreSalesActs(c.cloud.pool, CALC, () => noon);
    // Day -3 is before the branch's first manager document (the receipt of day -2): skipped.
    assert.deepEqual(
      { ...tick },
      {
        ready: true,
        branches: 1,
        days: 2,
        skipped: 1,
        created: 0,
        updated: 0,
        deleted: 0,
        unchanged: 2,
        // The nuggets of yesterday.
        not_written_off: 1,
        errors: 0,
      },
    );
    // A late cashier sync of day -2: the worker replaces the act, updated_by stays the system.
    await posSale(c, release, { at: at(day(-2), '22:00'), number: 5, lines: [['burger', 2]] });
    const tick2 = await runStoreSalesActs(c.cloud.pool, CALC, () => noon);
    assert.equal(tick2.updated, 1);
    assert.equal(tick2.unchanged, 1);
    const sys = (
      await c.cloud.pool.query(
        `SELECT revision,updated_by,created_by,source FROM bo_store_documents
         WHERE branch_id=$1 AND source_day=$2::date`,
        [c.branch, day(-2)],
      )
    ).rows;
    assert.deepEqual(sys, [{ revision: 2, updated_by: null, created_by: null, source: 'auto' }]);

    // postSalesActs itself refuses a future day and a branch without a main store.
    await assert.rejects(
      inTransaction(c, (client) => postSalesActs(client, c.branch, day(1), new Date(), null)),
      refused('INVALID_REQUEST', 'SALES_DAY_FUTURE'),
    );
    await c.cloud.pool.query('UPDATE bo_stores SET is_default=false WHERE branch_id=$1', [
      c.branch,
    ]);
    await posSale(c, release, { at: at(day(0), '10:00'), number: 6, lines: [['burger', 1]] });
    await assert.rejects(post(manager.token, day(0)), refused('NOT_READY', 'STORE_NO_DEFAULT'));
  }));
