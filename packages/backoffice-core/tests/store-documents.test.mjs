// «Склад как в iiko» (owner 03.12.2026, cloud 090): stock documents on the nomenclature by the
// iiko stores, replayed into balances and average costs. Pure replay rules, then PostgreSQL with
// the synthetic iiko export.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { withSyncDatabases } from '../../../tests/helpers/sync.mjs';
import { provisionCatalogManager } from '../../catalog-admin/dist/index.js';
import {
  Backoffice,
  BackofficeError,
  designateBackoffice,
  grantBackoffice,
  mulDivRound,
  replayItemMovements,
  replayStock,
  storeGoodsAverageCosts,
} from '../dist/index.js';
import { applyIikoExport, prepareIikoExport } from '../../../infra/staging/nomenclature-owner.mjs';
import { applyStores, planStores } from '../../../infra/staging/store-documents-owner.mjs';
import { DEPARTMENT, I, syntheticIikoExport } from './nomenclature-fixture.mjs';

const CALC = { stockV2Enabled: true, rolesEnabled: true, calculatorEnabled: true };
const Q = 1_000_000_000n;
const q = (n) => BigInt(Math.round(n * 1000)) * 1_000_000n;
const refused = (code, reason) => (e) =>
  e instanceof BackofficeError && e.code === code && (reason === undefined || e.reason === reason);

test('mulDivRound: half up, both signs', () => {
  assert.equal(mulDivRound(10n, 1n, 4n), 3n); // 2.5 → 3
  assert.equal(mulDivRound(-10n, 1n, 4n), -3n);
  assert.equal(mulDivRound(7n, 1n, 3n), 2n);
});

test('replay: average cost, transfer, processing, inventory, back-dated re-posting', () => {
  const doc = (id, type, at, lines, extra = {}) => ({
    id,
    document_type: type,
    at,
    created: at,
    store_id: 'k',
    store_to_id: null,
    lines: lines.map((l, i) => ({
      line_no: i + 1,
      sum_minor: null,
      actual_amount: null,
      direction: null,
      ...l,
    })),
    ...extra,
  });
  const docs = [
    doc('in1', 'incoming_invoice', 1, [{ item_id: 'f', amount: q(10), sum_minor: 100000n }]),
    doc('in2', 'incoming_invoice', 2, [{ item_id: 'f', amount: q(10), sum_minor: 200000n }]),
    // average 15000 per unit
    doc('w', 'writeoff', 3, [{ item_id: 'f', amount: q(4) }]),
    doc('t', 'internal_transfer', 4, [{ item_id: 'f', amount: q(6) }], { store_to_id: 'b' }),
    doc('p', 'processing', 5, [
      { item_id: 'f', amount: q(2), direction: 'out' },
      { item_id: 'x', amount: q(1), direction: 'in' },
      { item_id: 'y', amount: q(3), direction: 'in' },
    ]),
    doc('inv', 'inventory', 6, [
      { item_id: 'f', amount: 0n, actual_amount: q(5) },
      { item_id: 'y', amount: 0n, actual_amount: q(4) },
    ]),
  ];
  const { positions, results } = replayStock(docs);
  assert.equal(results.get('w')[0].cost_minor, 60000n);
  assert.equal(results.get('t')[0].cost_minor, 90000n);
  assert.deepEqual(positions.get('b|f'), {
    qty: q(6),
    value: 90000n,
    lastQty: q(6),
    lastValue: 90000n,
  });
  // processing: 2 × 15000 = 30000 shared 1:3 → 7500 and the remainder 22500.
  assert.deepEqual(
    results.get('p').map((r) => r.cost_minor),
    [30000n, 7500n, 22500n],
  );
  // inventory: book f = 20-4-6-2 = 8, counted 5 → shortage 3 at 15000; y book 3, counted 4 → +1 at 7500.
  assert.equal(results.get('inv')[0].book_amount, q(8));
  assert.equal(results.get('inv')[0].cost_minor, 45000n);
  assert.equal(results.get('inv')[1].cost_minor, 7500n);
  assert.equal(positions.get('k|f').qty, q(5));
  assert.equal(positions.get('k|y').value, 30000n);
  // A receipt typed in the past (before the write-off) re-costs everything after it.
  const late = doc('in0', 'incoming_invoice', 2.5, [
    { item_id: 'f', amount: q(10), sum_minor: 0n },
  ]);
  const again = replayStock([...docs, late]);
  assert.equal(again.results.get('w')[0].cost_minor, 40000n); // 300000 / 30
  // Below zero: the last average is used, the value follows.
  const neg = replayStock([
    doc('a', 'incoming_invoice', 1, [{ item_id: 'f', amount: q(1), sum_minor: 500n }]),
    doc('b', 'writeoff', 2, [{ item_id: 'f', amount: q(3) }]),
  ]);
  assert.equal(neg.results.get('b')[0].cost_minor, 1500n);
  assert.equal(neg.positions.get('k|f').qty, -q(2));
  // Nothing ever came in: cost 0.
  assert.equal(
    replayStock([doc('z', 'writeoff', 1, [{ item_id: 'n', amount: q(1) }])]).results.get('z')[0]
      .cost_minor,
    0n,
  );
  assert.equal(Q, 1_000_000_000n);
});

test('planStores: the department of the branch, default kitchen', () => {
  const plan = planStores({
    branch: { name: 'Точка' },
    departments: [{ id: 'd', name: 'Точка', deleted: false }],
    stores: [
      { id: 's1', name: 'Склад Кухня', parent_id: 'd', deleted: false },
      { id: 's2', name: 'Склад Бар', parent_id: 'd', deleted: false },
      { id: 's3', name: 'Чужой', parent_id: 'other', deleted: false },
    ],
    existing: [{ id: 'old', deleted: false }],
    defaultStore: undefined,
  });
  assert.deepEqual(plan.stores, [
    { id: 's1', name: 'Склад Кухня', is_default: true },
    { id: 's2', name: 'Склад Бар', is_default: false },
  ]);
  assert.deepEqual(plan.deleted, ['old']);
  assert.throws(() =>
    planStores({
      branch: { name: 'Точка' },
      departments: [{ id: 'd', name: 'Точка', deleted: false }],
      stores: [{ id: 's2', name: 'Склад Бар', parent_id: 'd', deleted: false }],
      existing: [],
      defaultStore: undefined,
    }),
  );
});

async function person(c, name, grant, designation) {
  const p = await provisionCatalogManager(c.cloud.pool, {
    organization_id: c.org,
    name,
    branch_ids: [c.branch],
  });
  await grantBackoffice(c.cloud.pool, p.actor_id, c.branch, grant);
  if (designation)
    await designateBackoffice(c.cloud.pool, p.actor_id, c.branch, designation, 'Синтетика');
  return p;
}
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
const KITCHEN = '00000000-0000-4000-8000-0000000000f1';
const BAR = '00000000-0000-4000-8000-0000000000f2';
const request = (command, reason = 'Синтетический складской документ') => ({
  request_id: randomUUID(),
  reason,
  command,
});
const day = (offset) => {
  const d = new Date(Date.now() + offset * 86_400_000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Almaty' }).format(d);
};

test('склад: documents, posting, rights, balances and costs on PostgreSQL', () =>
  withSyncDatabases(async (c) => {
    const input = syntheticIikoExport();
    input.stores.push({
      iikoUuid: BAR,
      parentId: DEPARTMENT,
      type: 'STORAGE',
      name: 'Синтетический бар',
      code: null,
      deleted: false,
    });
    await inTransaction(c, (client) =>
      applyIikoExport(client, c.org, prepareIikoExport(input), {
        sha256: createHash('sha256').update(JSON.stringify(input)).digest('hex'),
      }),
    );
    const bo = new Backoffice(c.cloud.pool, true, CALC);
    const manager = await person(c, 'Синтетический управляющий', 'manager');
    const accountant = await person(c, 'Синтетический бухгалтер', 'analyst', 'accountant');
    const analyst = await person(c, 'Синтетический аналитик', 'analyst');

    // No stores yet: the view answers with an empty list; the store is unknown to a command.
    assert.deepEqual(await bo.ops(manager.token, c.branch, 'nomenclature', { store: 'stores' }), {
      stores: [],
    });
    const plan = await inTransaction(c, (client) => applyStores(client, c.branch, KITCHEN));
    assert.equal(plan.stores.length, 2);
    const stores = (await bo.ops(manager.token, c.branch, 'nomenclature', { store: 'stores' }))
      .stores;
    assert.deepEqual(
      stores.map((s) => [s.id, s.is_default]),
      [
        [KITCHEN, true],
        [BAR, false],
      ],
    );

    const caps = (await bo.read(manager.token, c.branch)).capabilities;
    assert.equal(caps.store_documents, true);
    assert.equal(caps.store_documents_edit, true);
    const perms = (await bo.read(manager.token, c.branch)).permissions;
    assert.ok(perms.includes('store_docs.write') && perms.includes('store_docs.write_past'));
    const accPerms = (await bo.read(accountant.token, c.branch)).permissions;
    assert.ok(accPerms.includes('store_docs.write') && !accPerms.includes('store_docs.write_past'));
    const off = new Backoffice(c.cloud.pool, true, { stockV2Enabled: true, rolesEnabled: true });
    assert.equal(
      'store_documents' in (await off.read(manager.token, c.branch)).capabilities,
      false,
    );

    const save = (over) => ({
      type: 'store_document_save',
      id: randomUUID(),
      expected_revision: 0,
      document_type: 'incoming_invoice',
      date_at: `${day(0)}T00:01`,
      store_id: KITCHEN,
      store_to_id: null,
      counteragent: 'Синтетический поставщик',
      account: '',
      comment: '',
      lines: [
        {
          item_id: I.fillet,
          amount: '10',
          sum_minor: 200000,
          actual_amount: null,
          direction: null,
        },
      ],
      post: true,
      ...over,
    });

    // A receipt today by the accountant, posted.
    const r1 = save();
    const done1 = await bo.command(accountant.token, c.branch, request(r1));
    assert.equal(done1.status, 'processed');
    assert.equal(done1.number, '1');
    // The analyst may not write.
    await assert.rejects(
      bo.command(analyst.token, c.branch, request(save())),
      refused('FORBIDDEN'),
    );
    // A write-off yesterday: the accountant may not, the manager may.
    const w = save({
      document_type: 'writeoff',
      date_at: `${day(-1)}T20:00`,
      counteragent: '',
      account: 'spoilage',
      lines: [
        { item_id: I.fillet, amount: '2.5', sum_minor: null, actual_amount: null, direction: null },
      ],
    });
    await assert.rejects(
      bo.command(accountant.token, c.branch, request(w)),
      refused('FORBIDDEN', 'STORE_PAST_DATE'),
    );
    await bo.command(manager.token, c.branch, request(w));
    // Yesterday's write-off came before the receipt: the stock went to -2.5 at cost 0, then +10.
    let doc = (
      await bo.ops(manager.token, c.branch, 'nomenclature', { store: 'document', id: w.id })
    ).document;
    assert.equal(doc.lines[0].cost_minor, '0');
    assert.equal(doc.number, '1');
    let bal = await bo.ops(manager.token, c.branch, 'nomenclature', { store: 'balances' });
    let fillet = bal.rows.find((r) => r.item_id === I.fillet && r.store_id === KITCHEN);
    assert.equal(fillet.amount, '7.5');
    assert.equal(fillet.sum_minor, '200000');
    // Balances at yesterday evening: the write-off only.
    bal = await bo.ops(manager.token, c.branch, 'nomenclature', {
      store: 'balances',
      at: `${day(-1)}T23:59`,
    });
    assert.equal(bal.rows.find((r) => r.item_id === I.fillet).amount, '-2.5');

    // A transfer to the bar today at the average cost.
    const t = save({
      document_type: 'internal_transfer',
      date_at: `${day(0)}T00:02`,
      store_to_id: BAR,
      counteragent: '',
      lines: [
        { item_id: I.fillet, amount: '3', sum_minor: null, actual_amount: null, direction: null },
      ],
    });
    await bo.command(manager.token, c.branch, request(t));
    doc = (await bo.ops(manager.token, c.branch, 'nomenclature', { store: 'document', id: t.id }))
      .document;
    // 200000 / 7.5 × 3 = 80000
    assert.equal(doc.lines[0].cost_minor, '80000');
    bal = await bo.ops(manager.token, c.branch, 'nomenclature', { store: 'balances' });
    assert.equal(
      bal.rows.find((r) => r.item_id === I.fillet && r.store_id === BAR).sum_minor,
      '80000',
    );

    // Unpost the write-off (past: manager): the receipt is whole again, the transfer re-costed.
    await assert.rejects(
      bo.command(
        manager.token,
        c.branch,
        request({ type: 'store_document_state', id: w.id, expected_revision: 9, state: 'new' }),
      ),
      refused('CONFLICT'),
    );
    await bo.command(
      manager.token,
      c.branch,
      request({ type: 'store_document_state', id: w.id, expected_revision: 1, state: 'new' }),
    );
    doc = (await bo.ops(manager.token, c.branch, 'nomenclature', { store: 'document', id: t.id }))
      .document;
    assert.equal(doc.lines[0].cost_minor, '60000');
    // A draft shows what posting it would give.
    doc = (await bo.ops(manager.token, c.branch, 'nomenclature', { store: 'document', id: w.id }))
      .document;
    assert.equal(doc.status, 'new');
    assert.equal(doc.revision, 2);

    // Edit the posted receipt: new amount, still posted, revision checked.
    await assert.rejects(
      bo.command(accountant.token, c.branch, request({ ...r1, expected_revision: 0 })),
      refused('CONFLICT'),
    );
    await bo.command(
      accountant.token,
      c.branch,
      request({
        ...r1,
        expected_revision: 1,
        post: false,
        lines: [
          {
            item_id: I.fillet,
            amount: '20',
            sum_minor: 300000,
            actual_amount: null,
            direction: null,
          },
        ],
      }),
    );
    doc = (await bo.ops(manager.token, c.branch, 'nomenclature', { store: 'document', id: r1.id }))
      .document;
    assert.equal(doc.status, 'processed');
    assert.equal(doc.revision, 2);
    assert.equal(doc.lines[0].amount, '20');

    // Inventory in the kitchen: book 17, counted 15.
    const inv = save({
      document_type: 'inventory',
      date_at: `${day(0)}T00:03`,
      counteragent: '',
      lines: [
        { item_id: I.fillet, amount: '0', sum_minor: null, actual_amount: '15', direction: null },
      ],
    });
    await bo.command(manager.token, c.branch, request(inv));
    doc = (await bo.ops(manager.token, c.branch, 'nomenclature', { store: 'document', id: inv.id }))
      .document;
    assert.equal(doc.lines[0].book_amount, '17');
    assert.equal(doc.lines[0].actual_amount, '15');
    assert.equal(doc.lines[0].cost_minor, '30000');

    // Refused shapes: a service, a deleted item, an unknown store, a transfer to itself.
    for (const [bad, code, reason] of [
      [
        {
          lines: [
            {
              item_id: I.delivery,
              amount: '1',
              sum_minor: 1,
              actual_amount: null,
              direction: null,
            },
          ],
        },
        'INVALID_REQUEST',
        'ITEM_UNKNOWN',
      ],
      [
        {
          lines: [
            { item_id: I.old, amount: '1', sum_minor: 1, actual_amount: null, direction: null },
          ],
        },
        'INVALID_REQUEST',
        'ITEM_UNKNOWN',
      ],
      [{ store_id: randomUUID() }, 'INVALID_REQUEST', 'STORE_UNKNOWN'],
      [
        {
          document_type: 'internal_transfer',
          store_to_id: KITCHEN,
          lines: [
            {
              item_id: I.fillet,
              amount: '1',
              sum_minor: null,
              actual_amount: null,
              direction: null,
            },
          ],
        },
        'INVALID_REQUEST',
        undefined,
      ],
      [
        {
          document_type: 'writeoff',
          account: '',
          lines: [
            {
              item_id: I.fillet,
              amount: '1',
              sum_minor: null,
              actual_amount: null,
              direction: null,
            },
          ],
        },
        'INVALID_REQUEST',
        undefined,
      ],
    ])
      await assert.rejects(
        bo.command(manager.token, c.branch, request(save(bad))),
        refused(code, reason),
      );

    // Delete a draft and bring it back.
    await bo.command(
      manager.token,
      c.branch,
      request({ type: 'store_document_state', id: w.id, expected_revision: 2, state: 'deleted' }),
    );
    await assert.rejects(
      bo.command(
        manager.token,
        c.branch,
        request({
          type: 'store_document_state',
          id: w.id,
          expected_revision: 3,
          state: 'processed',
        }),
      ),
      refused('INVALID_REQUEST'),
    );

    // The list of documents of two days, with their money.
    const list = await bo.ops(manager.token, c.branch, 'nomenclature', {
      store: 'documents',
      from: day(-1),
      to: day(0),
    });
    assert.deepEqual(
      list.documents.map((d) => [d.document_type, d.status, d.sum_minor]),
      [
        ['inventory', 'processed', '30000'],
        ['internal_transfer', 'processed', '45000'],
        ['incoming_invoice', 'processed', '300000'],
        ['writeoff', 'deleted', null],
      ],
    );
    const bar = await bo.ops(manager.token, c.branch, 'nomenclature', {
      store: 'documents',
      from: day(-1),
      to: day(0),
      store_id: BAR,
    });
    assert.equal(bar.documents.length, 1);
    await assert.rejects(
      bo.ops(manager.token, c.branch, 'nomenclature', {
        store: 'documents',
        from: '2026-01-01',
        to: '2026-12-31',
      }),
      refused('INVALID_REQUEST'),
    );

    // The audit keeps what was before an edit.
    const audit = await c.cloud.pool.query(
      `SELECT count(*)::int n FROM bo_audit WHERE branch_id=$1 AND entity_id=$2`,
      [c.branch, r1.id],
    );
    assert.equal(audit.rows[0].n, 2);
  }));

test('replayItemMovements & storeGoodsAverageCosts: opening, transfers, inventory, closing and fallback', () => {
  const doc = (id, type, at, lines, extra = {}) => ({
    id,
    document_type: type,
    at,
    created: at,
    store_id: 'k',
    store_to_id: null,
    lines: lines.map((l, i) => ({
      line_no: i + 1,
      sum_minor: null,
      actual_amount: null,
      direction: null,
      ...l,
    })),
    ...extra,
  });
  const docs = [
    // Before window: 10 kg at 200000 tiyn/kg in kitchen.
    doc('d0', 'incoming_invoice', 10, [{ item_id: 'f', amount: q(10), sum_minor: 2000000n }]),
    // Inside window [20, 60]:
    doc('d1', 'incoming_invoice', 20, [{ item_id: 'f', amount: q(10), sum_minor: 3000000n }]),
    // Average now 250000 tiyn/kg; transfer 4 kg kitchen -> bar.
    doc('d2', 'internal_transfer', 30, [{ item_id: 'f', amount: q(4) }], { store_to_id: 'b' }),
    // Sales act consumes 6 kg from kitchen (1500000).
    doc('d3', 'sales', 40, [{ item_id: 'f', amount: q(6) }]),
    // Inventory in kitchen counts exact book amount 10 kg (diff = 0 -> direction 'none').
    doc('d4', 'inventory', 50, [{ item_id: 'f', amount: 0n, actual_amount: q(10) }]),
    // Inventory in bar counts 3 kg against book 4 kg (shortage 1 kg = -250000).
    doc('d5', 'inventory', 60, [{ item_id: 'f', amount: 0n, actual_amount: q(3) }], {
      store_id: 'b',
    }),
    // After window: ignored.
    doc('d6', 'writeoff', 70, [{ item_id: 'f', amount: q(5) }]),
  ];
  const kitchen = replayItemMovements(docs, {
    item_id: 'f',
    store_id: 'k',
    fromMs: 20,
    toMs: 60,
  });
  assert.deepEqual(kitchen.opening, { qty: q(10), value: 2000000n, avg_cost_minor: 200000n });
  assert.deepEqual(kitchen.closing, { qty: q(10), value: 2500000n, avg_cost_minor: 250000n });
  assert.equal(
    kitchen.opening.qty + kitchen.totals.in_qty - kitchen.totals.out_qty,
    kitchen.closing.qty,
  );
  assert.deepEqual(
    kitchen.rows.map((r) => [r.document_id, r.direction, r.qty_delta, r.sum_delta_minor]),
    [
      ['d1', 'in', q(10), 3000000n],
      ['d2', 'out', -q(4), -1000000n],
      ['d3', 'out', -q(6), -1500000n],
      ['d4', 'none', 0n, 0n],
    ],
  );
  const allStores = replayItemMovements(docs, { item_id: 'f', fromMs: 20, toMs: 60 });
  assert.deepEqual(allStores.opening, { qty: q(10), value: 2000000n, avg_cost_minor: 200000n });
  assert.deepEqual(allStores.closing, { qty: q(13), value: 3250000n, avg_cost_minor: 250000n });
  assert.equal(allStores.rows.length, 6); // d1, d2(out), d2(in), d3, d4, d5
  assert.equal(
    allStores.opening.qty + allStores.totals.in_qty - allStores.totals.out_qty,
    allStores.closing.qty,
  );

  // storeGoodsAverageCosts: positive weighted average across stores + last-average fallback.
  const { positions } = replayStock([
    doc('p1', 'incoming_invoice', 1, [{ item_id: 'a', amount: q(2), sum_minor: 200000n }]),
    doc('p2', 'incoming_invoice', 2, [{ item_id: 'a', amount: q(2), sum_minor: 400000n }], {
      store_id: 'b',
    }),
    doc('p3', 'incoming_invoice', 3, [{ item_id: 'gone', amount: q(1), sum_minor: 50000n }]),
    doc('p4', 'writeoff', 4, [{ item_id: 'gone', amount: q(2) }]),
    doc('p5', 'writeoff', 5, [{ item_id: 'never', amount: q(1) }]),
  ]);
  const costs = storeGoodsAverageCosts(positions, 'k');
  assert.equal(costs.get('a'), 150000n * 1_000_000n);
  assert.equal(costs.get('gone'), 50000n * 1_000_000n);
  assert.equal(costs.has('never'), false);
});

test('ops/nomenclature?store=movements on PostgreSQL: opening, period rows, store filter, errors', () =>
  withSyncDatabases(async (c) => {
    const input = syntheticIikoExport();
    input.stores.push({
      iikoUuid: BAR,
      parentId: DEPARTMENT,
      type: 'STORAGE',
      name: 'Синтетический бар',
      code: null,
      deleted: false,
    });
    await inTransaction(c, (client) =>
      applyIikoExport(client, c.org, prepareIikoExport(input), {
        sha256: createHash('sha256').update(JSON.stringify(input)).digest('hex'),
      }),
    );
    await inTransaction(c, (client) => applyStores(client, c.branch, KITCHEN));
    const manager = await person(c, 'Синтетический управляющий', 'manager');
    const bo = new Backoffice(c.cloud.pool, true, CALC);
    const req = (command) => ({
      request_id: randomUUID(),
      reason: 'Синтетическое движение товара',
      command,
    });
    const postDoc = (patch) =>
      bo.command(
        manager.token,
        c.branch,
        req({
          type: 'store_document_save',
          id: randomUUID(),
          expected_revision: 0,
          document_type: 'incoming_invoice',
          date_at: '2026-11-10T10:00',
          store_id: KITCHEN,
          store_to_id: null,
          counteragent: 'Поставщик',
          account: '',
          comment: '',
          lines: [
            {
              item_id: I.fillet,
              amount: '10',
              sum_minor: 2000000,
              actual_amount: null,
              direction: null,
            },
          ],
          post: true,
          ...patch,
        }),
      );
    // Opening balance on Nov 10: 10 kg at 200000 tiyn/kg.
    await postDoc({ date_at: '2026-11-10T10:00' });
    // Nov 11: +10 kg at 300000 tiyn/kg (avg becomes 250000), transfer 4 kg kitchen -> bar, writeoff 2 kg kitchen.
    await postDoc({
      date_at: '2026-11-11T09:00',
      lines: [
        {
          item_id: I.fillet,
          amount: '10',
          sum_minor: 3000000,
          actual_amount: null,
          direction: null,
        },
      ],
    });
    await postDoc({
      document_type: 'internal_transfer',
      date_at: '2026-11-11T12:00',
      store_id: KITCHEN,
      store_to_id: BAR,
      counteragent: '',
      lines: [
        { item_id: I.fillet, amount: '4', sum_minor: null, actual_amount: null, direction: null },
      ],
    });
    await postDoc({
      document_type: 'writeoff',
      date_at: '2026-11-12T15:00',
      store_id: KITCHEN,
      account: 'spoilage',
      counteragent: '',
      lines: [
        { item_id: I.fillet, amount: '2', sum_minor: null, actual_amount: null, direction: null },
      ],
    });
    // Nov 14: outside [Nov 11, Nov 12].
    await postDoc({
      document_type: 'writeoff',
      date_at: '2026-11-14T10:00',
      store_id: KITCHEN,
      account: 'spoilage',
      counteragent: '',
      lines: [
        { item_id: I.fillet, amount: '1', sum_minor: null, actual_amount: null, direction: null },
      ],
    });

    const kitchenMov = await bo.ops(manager.token, c.branch, 'nomenclature', {
      store: 'movements',
      item_id: I.fillet,
      from: '2026-11-11',
      to: '2026-11-12',
      store_id: KITCHEN,
    });
    assert.equal(kitchenMov.item.id, I.fillet);
    assert.deepEqual(kitchenMov.opening, {
      amount: '10',
      sum_minor: '2000000',
      avg_cost_minor: '200000',
    });
    assert.deepEqual(kitchenMov.closing, {
      amount: '14',
      sum_minor: '3500000',
      avg_cost_minor: '250000',
    });
    assert.deepEqual(kitchenMov.totals, {
      in_amount: '10',
      in_sum_minor: '3000000',
      out_amount: '6',
      out_sum_minor: '1500000',
    });
    assert.deepEqual(
      kitchenMov.movements.map((m) => [
        m.document_type,
        m.direction,
        m.qty_delta,
        m.sum_delta_minor,
        m.balance_after_amount,
      ]),
      [
        ['incoming_invoice', 'in', '10', '3000000', '20'],
        ['internal_transfer', 'out', '-4', '-1000000', '16'],
        ['writeoff', 'out', '-2', '-500000', '14'],
      ],
    );

    const allMov = await bo.ops(manager.token, c.branch, 'nomenclature', {
      store: 'movements',
      item_id: I.fillet,
      from: '2026-11-11',
      to: '2026-11-12',
    });
    assert.equal(allMov.closing.amount, '18');
    assert.equal(allMov.movements.length, 4);

    // Validation & not-found errors.
    await assert.rejects(
      bo.ops(manager.token, c.branch, 'nomenclature', {
        store: 'movements',
        item_id: I.fillet,
        from: '2026-11-12',
        to: '2026-11-11',
      }),
      refused('INVALID_REQUEST'),
    );
    await assert.rejects(
      bo.ops(manager.token, c.branch, 'nomenclature', {
        store: 'movements',
        item_id: I.fillet,
        from: '2026-01-01',
        to: '2026-12-31',
      }),
      refused('INVALID_REQUEST'),
    );
    await assert.rejects(
      bo.ops(manager.token, c.branch, 'nomenclature', {
        store: 'movements',
        item_id: '00000000-0000-4000-8000-000000000999',
        from: '2026-11-11',
        to: '2026-11-12',
      }),
      refused('NOT_FOUND'),
    );
    await assert.rejects(
      bo.ops(manager.token, c.branch, 'nomenclature', {
        store: 'movements',
        item_id: I.fillet,
        from: '2026-11-11',
        to: '2026-11-12',
        store_id: '00000000-0000-4000-8000-000000000999',
      }),
      refused('NOT_FOUND'),
    );
  }));
