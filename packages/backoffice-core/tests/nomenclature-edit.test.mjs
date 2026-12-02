// «Номенклатура и техкарты»: editing in the back office as iiko edits (owner 02.12.2026: the back
// office is the master of the nomenclature). On PostgreSQL with the synthetic iiko export.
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
} from '../dist/index.js';
import {
  applyIikoExport,
  keptLocal,
  prepareIikoExport,
} from '../../../infra/staging/nomenclature-owner.mjs';
import {
  BACKOFFICE_NOMENCLATURE_RELATIONS,
  backofficeNomenclatureGrants,
} from '../../../infra/staging/backoffice-nomenclature-grants.mjs';
import { ACCOUNTING, I, UNIT, syntheticIikoExport } from './nomenclature-fixture.mjs';

const CALC = { stockV2Enabled: true, rolesEnabled: true, calculatorEnabled: true };
const day = (offset) => {
  const d = new Date(
    `${new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Almaty' }).format(new Date())}T00:00:00Z`,
  );
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
};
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
async function load(c, input = syntheticIikoExport()) {
  const prepared = prepareIikoExport(input);
  const client = await c.cloud.pool.connect();
  try {
    await client.query('BEGIN');
    const sha256 = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    const result = await applyIikoExport(client, c.org, prepared, { sha256 });
    await client.query('COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}
const request = (command, reason = 'Синтетическая правка номенклатуры') => ({
  request_id: randomUUID(),
  reason,
  command,
});
const refused = (code, reason) => (e) =>
  e instanceof BackofficeError && e.code === code && (reason === undefined || e.reason === reason);
const editable = (card) => ({
  type: card.item.type,
  name: card.item.name,
  num: card.item.num,
  code: card.item.code,
  group_id: card.item.group_id,
  unit_id: card.item.unit_id,
  category_id: card.item.category_id,
  accounting_category_id: card.item.accounting_category_id,
  tax_category_id: card.item.tax_category_id,
  cooking_place_id: card.item.cooking_place_id,
  sale_price_minor: card.item.sale_price_minor,
  unit_weight: card.item.unit_weight,
  description: card.item.description,
  containers: card.item.containers.map((x) => ({
    id: x.id,
    name: x.name,
    num: x.num,
    count: x.count,
    full_weight: x.full_weight,
    deleted: x.deleted,
  })),
});
const chartOf = (version) => ({
  assembled_amount: version.assembled_amount,
  writeoff_strategy: version.writeoff_strategy,
  output_comment: version.output_comment,
  technology: version.technology,
  description: version.description,
  appearance: version.appearance,
  organoleptic: version.organoleptic,
  lines: version.lines.map((l) => ({
    item_id: l.item_id,
    amount_in: l.amount_in,
    amount_middle: l.amount_middle,
    amount_out: l.amount_out,
  })),
});

test('grants: write adds only the rights of the editor', () => {
  const write = backofficeNomenclatureGrants('pickchick_app', { enabled: true, write: true });
  for (const r of BACKOFFICE_NOMENCLATURE_RELATIONS)
    assert.match(write, new RegExp(`GRANT SELECT[A-Z, ]* ON "public"."${r}" TO "pickchick_app"`));
  assert.match(write, /GRANT SELECT, INSERT, UPDATE ON "public"."bo_nomenclature_items"/);
  assert.match(write, /GRANT SELECT, INSERT, UPDATE, DELETE ON "public"."bo_assembly_charts"/);
  assert.match(write, /GRANT SELECT, INSERT, DELETE ON "public"."bo_assembly_chart_lines"/);
  assert.match(write, /GRANT SELECT ON "public"."bo_nomenclature_imports"/);
  assert.doesNotMatch(write, /UPDATE ON "public"."bo_nomenclature_groups"/);
  assert.throws(() =>
    backofficeNomenclatureGrants('pickchick_app', { enabled: false, write: true }),
  );
});

test('edit: rights as in iiko, cards and versions by date, the import keeps our edits', () =>
  withSyncDatabases(async (c) => {
    await load(c);
    const manager = await person(c, 'Синтетический управляющий', 'manager');
    const accountant = await person(c, 'Синтетический бухгалтер', 'analyst', 'accountant');
    const shift = await person(c, 'Синтетический начальник смены', 'analyst', 'shift_manager');
    const off = new Backoffice(c.cloud.pool, true, { stockV2Enabled: true, rolesEnabled: true });
    const bo = new Backoffice(c.cloud.pool, true, CALC);
    const card = (id, date) =>
      bo.ops(manager.token, c.branch, 'nomenclature', date ? { id, date } : { id });

    // Capabilities and the three rights of iiko.
    const read = await bo.read(manager.token, c.branch);
    assert.equal(read.capabilities.nomenclature_edit, true);
    for (const p of ['nomenclature.write', 'charts.write', 'charts.write_past'])
      assert.ok(read.permissions.includes(p), p);
    const acc = await bo.read(accountant.token, c.branch);
    assert.ok(acc.permissions.includes('nomenclature.write'));
    assert.ok(acc.permissions.includes('charts.write'));
    assert.ok(!acc.permissions.includes('charts.write_past'));
    const sh = await bo.read(shift.token, c.branch);
    assert.ok(!sh.permissions.includes('nomenclature.write'));
    assert.equal(
      'nomenclature_edit' in (await off.read(manager.token, c.branch)).capabilities,
      false,
    );

    // A new товар: the next free артикул, kept by the back office.
    const sugar = randomUUID();
    const newItem = {
      type: 'GOODS',
      name: 'С* Синтетический сахар',
      num: '',
      code: '',
      group_id: null,
      unit_id: UNIT.kg,
      category_id: null,
      accounting_category_id: ACCOUNTING,
      tax_category_id: null,
      cooking_place_id: null,
      sale_price_minor: '0',
      unit_weight: '1',
      description: '',
      containers: [
        {
          id: randomUUID(),
          name: 'Мешок 50 кг',
          num: '1',
          count: '50',
          full_weight: '50.2',
          deleted: false,
        },
      ],
    };
    const save = (id, expected, item) => ({
      type: 'nomenclature_item_save',
      id,
      expected_updated_at: expected,
      item,
    });
    await assert.rejects(
      off.command(manager.token, c.branch, request(save(sugar, null, newItem))),
      refused('INVALID_REQUEST'),
      'with the flag off the command does not exist',
    );
    await assert.rejects(
      bo.command(shift.token, c.branch, request(save(sugar, null, newItem))),
      refused('FORBIDDEN'),
    );
    const created = await bo.command(
      accountant.token,
      c.branch,
      request(save(sugar, null, newItem)),
    );
    assert.equal(created.num, '00042');
    assert.equal(created.created, true);
    const sugarCard = await card(sugar);
    assert.equal(sugarCard.item.local, true);
    assert.equal(sugarCard.item.containers[0].count, '50');
    assert.equal(sugarCard.item.updated_at, created.updated_at);
    await assert.rejects(
      bo.command(
        manager.token,
        c.branch,
        request(save(randomUUID(), null, { ...newItem, num: '00001' })),
      ),
      refused('CONFLICT', 'NOMENCLATURE_NUM_TAKEN'),
    );

    // Edit a dish: the card's updated_at is the token; a stale token is a CONFLICT.
    const burger = await card(I.burger);
    assert.equal(burger.item.local, false);
    const renamed = {
      ...editable(burger),
      name: 'Синтетический бургер новый',
      sale_price_minor: '260000',
    };
    const edited = await bo.command(
      manager.token,
      c.branch,
      request(save(I.burger, burger.item.updated_at, renamed)),
    );
    assert.equal(edited.created, false);
    await assert.rejects(
      bo.command(manager.token, c.branch, request(save(I.burger, burger.item.updated_at, renamed))),
      refused('CONFLICT'),
    );
    const audit = await c.cloud.pool.query(
      "SELECT before_value,after_value FROM bo_audit WHERE action='nomenclature_item_save' AND entity_id=$1",
      [I.burger],
    );
    assert.equal(audit.rows[0].before_value.name, 'Синтетический бургер');
    assert.equal(audit.rows[0].after_value.item.name, 'Синтетический бургер новый');
    // A card keeps its type and unit while other cards count in them.
    const marinated = await card(I.marinated);
    await assert.rejects(
      bo.command(
        manager.token,
        c.branch,
        request(
          save(I.marinated, marinated.item.updated_at, { ...editable(marinated), type: 'GOODS' }),
        ),
      ),
      refused('CONFLICT', 'NOMENCLATURE_HAS_CHART'),
    );
    const fillet = await card(I.fillet);
    await assert.rejects(
      bo.command(
        manager.token,
        c.branch,
        request(save(I.fillet, fillet.item.updated_at, { ...editable(fillet), unit_id: UNIT.pcs })),
      ),
      refused('CONFLICT', 'NOMENCLATURE_IN_CHARTS'),
    );

    // A new version of the card from tomorrow (the accountant may): the version in force ends the
    // day before, the cost changes only from tomorrow.
    const today = day(0),
      tomorrow = day(1);
    const now = marinated.versions.find((v) => v.date_to === null);
    const next = randomUUID();
    const newChart = {
      ...chartOf(now),
      lines: [
        { item_id: I.fillet, amount_in: '1.2', amount_middle: '1.1', amount_out: '1.1' },
        { item_id: I.salt, amount_in: '0.02', amount_middle: '0.02', amount_out: '0.02' },
      ],
    };
    const chartSave = (token, extra) => ({
      type: 'assembly_chart_save',
      item_id: I.marinated,
      expected_updated_at: token,
      mode: 'create',
      chart_id: next,
      date_from: tomorrow,
      chart: newChart,
      ...extra,
    });
    const made = await bo.command(
      accountant.token,
      c.branch,
      request(chartSave(marinated.item.updated_at)),
    );
    assert.equal(made.chart_id, next);
    assert.equal(made.date_to, null);
    const after = await card(I.marinated, today);
    assert.deepEqual(
      after.versions.map((v) => [v.date_from, v.date_to]),
      [
        ['2026-11-01', '2026-12-01'],
        ['2026-12-01', tomorrow],
        [tomorrow, null],
      ],
    );
    assert.equal(after.item.cost_minor, '200100', 'today: the old card');
    assert.equal(
      (await card(I.marinated, tomorrow)).item.cost_minor,
      '240200',
      '1.2 × 2000 + 0.02 × 100',
    );
    assert.equal(after.item.local, true);
    // The same date again: «Перезаписать технологическую карту?»
    await assert.rejects(
      bo.command(
        accountant.token,
        c.branch,
        request(chartSave(after.item.updated_at, { chart_id: randomUUID() })),
      ),
      refused('CONFLICT', 'CHART_EXISTS'),
    );
    const over = await bo.command(
      accountant.token,
      c.branch,
      request(
        chartSave(after.item.updated_at, {
          chart_id: randomUUID(),
          overwrite: true,
          chart: { ...newChart, assembled_amount: '2' },
        }),
      ),
    );
    assert.equal(over.chart_id, next, 'overwritten in place');
    assert.equal(over.overwritten, true);
    assert.equal((await card(I.marinated, tomorrow)).item.cost_minor, '120100');
    // The past is the manager's: the accountant may not change the version in force.
    const inForce = await card(I.marinated, today);
    const editNow = (token) => ({
      type: 'assembly_chart_save',
      item_id: I.marinated,
      expected_updated_at: token,
      mode: 'edit',
      chart_id: now.id,
      date_from: now.date_from,
      chart: { ...chartOf(now), technology: 'Синтетическая технология 2' },
    });
    await assert.rejects(
      bo.command(accountant.token, c.branch, request(editNow(inForce.item.updated_at))),
      refused('FORBIDDEN', 'CHART_PAST_DATE'),
    );
    await assert.rejects(
      bo.command(
        accountant.token,
        c.branch,
        request(chartSave(inForce.item.updated_at, { chart_id: randomUUID(), date_from: day(-3) })),
      ),
      refused('FORBIDDEN', 'CHART_PAST_DATE'),
    );
    await bo.command(manager.token, c.branch, request(editNow(inForce.item.updated_at)));
    const edited2 = await card(I.marinated, today);
    assert.equal(
      edited2.versions.find((v) => v.id === now.id).technology,
      'Синтетическая технология 2',
    );
    assert.equal(edited2.item.cost_minor, '200100', 'the lines are the same');
    // An item is never in its own card, also through заготовки.
    await assert.rejects(
      bo.command(
        manager.token,
        c.branch,
        request({
          ...chartSave(edited2.item.updated_at, { chart_id: randomUUID(), date_from: day(5) }),
          chart: {
            ...newChart,
            lines: [{ item_id: I.fried, amount_in: '1', amount_middle: '1', amount_out: '1' }],
          },
        }),
      ),
      refused('CONFLICT', 'CHART_CYCLE'),
    );
    await assert.rejects(
      bo.command(
        manager.token,
        c.branch,
        request({
          ...chartSave(edited2.item.updated_at, { chart_id: randomUUID(), date_from: day(5) }),
          chart: {
            ...newChart,
            lines: [{ item_id: I.salt, amount_in: '0', amount_middle: '0', amount_out: '0' }],
          },
        }),
      ),
      refused('INVALID_REQUEST', 'CHART_EMPTY'),
    );
    // Deleting the version from tomorrow gives its period back to the version before it.
    await bo.command(
      accountant.token,
      c.branch,
      request({
        type: 'assembly_chart_delete',
        item_id: I.marinated,
        expected_updated_at: edited2.item.updated_at,
        chart_id: next,
      }),
    );
    assert.deepEqual(
      (await card(I.marinated, today)).versions.map((v) => [v.date_from, v.date_to]),
      [
        ['2026-11-01', '2026-12-01'],
        ['2026-12-01', null],
      ],
    );
    // A товар has no card.
    await assert.rejects(
      bo.command(
        manager.token,
        c.branch,
        request({
          type: 'assembly_chart_save',
          item_id: sugar,
          expected_updated_at: sugarCard.item.updated_at,
          mode: 'create',
          chart_id: randomUUID(),
          date_from: tomorrow,
          chart: newChart,
        }),
      ),
      refused('CONFLICT', 'NOMENCLATURE_HAS_CHART'),
    );

    // Delete and restore: a taken артикул is renumbered only on request.
    const state = (id, token, deleted, renumber) => ({
      type: 'nomenclature_item_state',
      id,
      expected_updated_at: token,
      deleted,
      ...(renumber ? { renumber } : {}),
    });
    const gone = await bo.command(
      manager.token,
      c.branch,
      request(state(sugar, sugarCard.item.updated_at, true)),
    );
    await bo.command(
      manager.token,
      c.branch,
      request(
        save(randomUUID(), null, { ...newItem, name: 'С* Синтетический сахар 2', num: '00042' }),
      ),
    );
    await assert.rejects(
      bo.command(manager.token, c.branch, request(state(sugar, gone.updated_at, false))),
      refused('CONFLICT', 'NOMENCLATURE_NUM_TAKEN'),
    );
    const back = await bo.command(
      manager.token,
      c.branch,
      request(state(sugar, gone.updated_at, false, true)),
    );
    assert.equal(back.num, '00043');

    // A repeated iiko import keeps what the back office changed and lists it.
    const client = await c.cloud.pool.connect();
    let kept;
    try {
      kept = await keptLocal(client, c.org);
    } finally {
      client.release();
    }
    assert.deepEqual(
      kept.map((k) => k.name).sort(),
      [
        'П* Синтетическое филе маринованное',
        'С* Синтетический сахар',
        'С* Синтетический сахар 2',
        'Синтетический бургер новый',
      ].sort(),
    );
    const changed = syntheticIikoExport();
    changed.details[I.burger].name.customValue = 'Бургер из iiko';
    changed.details[I.oil].name.customValue = 'Масло из iiko';
    changed.charts[I.marinated] = changed.charts[I.marinated].slice(0, 1);
    const result = await load(c, changed);
    assert.equal(result.kept_local.length, 4);
    assert.equal(result.kept_local.find((k) => k.id === I.burger).in_export, true);
    assert.equal(result.kept_local.find((k) => k.id === sugar).in_export, false);
    assert.equal(result.removed_charts, 0, 'the versions of a kept item stay');
    assert.equal((await card(I.burger)).item.name, 'Синтетический бургер новый');
    assert.equal((await card(I.oil)).item.name, 'Масло из iiko', 'the rest follows iiko');
    assert.equal((await card(I.marinated)).versions.length, 2);
    assert.equal((await card(sugar)).item.name, 'С* Синтетический сахар');
  }));
