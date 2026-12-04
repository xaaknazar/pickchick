// «Скидки на кассе» (04.12, docs/operations/backoffice-pos-discounts.md) in the real back office
// (Chromium; discounts_till_ui.py): the discount editor with «Процент» / «Сумма» / «Сумму вводит
// кассир», «Название в чеке» and «Минимальная сумма заказа» (whole tenge, sent as tiyn), the «На
// кассе» line of each active discount (first publish the register settings, waits, delivered,
// applied, a new version after a change) and the read-only tab «Скидки» of «Справочники кассы»;
// then a server before cloud 093 (no `discounts` in the read) and the phone width.
//
// The built cabinet and its operator proxy (server.mjs) run against a stub of the API that plays
// cloud 093 by the contract (GET .../ops/discounts, .../ops/nomenclature?register=settings,
// discount_save, discount_state, register_settings_publish); the point server is played by control
// calls of the stub. No PostgreSQL. Synthetic data only. Screenshots: .local/backoffice-discounts-till/.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createBackofficeServer } from '../../apps/backoffice/server.mjs';
import { RegisterDiscountSchema } from '../../packages/contracts/dist/index.js';

const POS = ['hall', 'yandex_eda', 'glovo'];
const CHANNELS = ['hall', 'yandex_eda', 'glovo', 'chocofood', 'mobile', 'kiosk'];
const TENGE = /^[1-9][0-9]{0,14}00$/;

/** The stub API: one branch, a manager, the discounts and the register settings of cloud 093. */
function stubApi() {
  const branch = randomUUID();
  const manager = { token: randomBytes(32).toString('hex'), id: randomUUID() };
  const control = randomBytes(16).toString('hex');
  const commands = [];
  const discounts = new Map();
  const versions = [];
  let delivery = { state: 'none', reason: null, delivered_at: null, recorded_at: null };
  let applied = null;
  /** A server before cloud 093: the read has no `discounts`. */
  let legacy = false;
  const lists = {
    payment_types: [
      'cash',
      'kaspi_terminal',
      'kaspi_manual',
      'chocofood',
      'aggregator_yandex_eda',
      'aggregator_glovo',
      'staff_meal',
      'marketing',
    ].map((code, sort) => ({
      code,
      name: 'Оплата ' + (sort + 1),
      enabled: true,
      fiscal_policy: 'not_required',
      sort,
    })),
    removal_reasons: [
      'guest_changed_mind',
      'wrong_order',
      'quality',
      'aggregator_cancelled',
      'cashier_error',
      'other',
    ].map((code, sort) => ({
      code,
      name: 'Причина ' + (sort + 1),
      writeoff: false,
      active: true,
      sort,
    })),
    cash_types: [],
  };
  const fail = (code, reason) => ({
    code,
    message_key: `errors.${code.toLowerCase()}`,
    trace_id: randomUUID(),
    retryable: false,
    ...(reason ? { error: { code: reason } } : {}),
  });
  const now = () => new Date().toISOString();
  const last = () => versions.at(-1) ?? null;
  /** The active discounts with a cash desk channel, as cloud 093 puts them into a version. */
  const live = () =>
    [...discounts.values()]
      .filter((d) => d.state === 'active' && d.scope.channels.some((c) => POS.includes(c)))
      .map((d) => ({
        id: d.id,
        revision: d.revision,
        name: d.name,
        receipt_name: d.receipt_name,
        kind: d.kind,
        percent_bp: d.percent_bp,
        value_minor: d.value_minor,
        min_order_minor: d.min_order_minor,
        scope: { categories: d.scope.categories, products: d.scope.products },
        channels: d.scope.channels.filter((c) => POS.includes(c)),
        schedule: d.schedule,
        requires_manager_pin: d.requires_manager_pin,
        combinable: d.combinable,
      }));
  const newVersion = (payload) => {
    versions.push({ version: versions.length + 1, id: randomUUID(), at: now(), payload });
    delivery = { state: 'published', reason: null, delivered_at: null, recorded_at: null };
  };
  const registerView = () => ({
    version: last()?.version ?? null,
    settings_id: last()?.id ?? null,
    published_at: last()?.at ?? null,
    starter: !last(),
    payload: last()
      ? legacy
        ? { ...last().payload, discounts: undefined }
        : last().payload
      : lists,
    delivery: last() ? { ...delivery, applied_version: applied } : { ...delivery, state: 'none' },
    delivery_enabled: true,
    can_edit: true,
  });
  const discountView = (d) => ({
    ...d,
    created_by_name: 'Синтетический управляющий',
    updated_by_name: 'Синтетический управляющий',
    period: 'always',
    unknown_items: { categories: [], products: [] },
    valid: true,
  });
  const discountsView = (id) => ({
    schema_version: 1,
    branch_id: branch,
    view: 'discounts',
    timezone: 'Asia/Almaty',
    as_of: now(),
    applied_at_pos: false,
    published_to_edge: false,
    channels: CHANNELS,
    catalog: null,
    discounts: [...discounts.values()]
      .sort((a, b) =>
        a.state === b.state ? a.name.localeCompare(b.name) : a.state < b.state ? -1 : 1,
      )
      .map(discountView),
    truncated: false,
    ...(id ? { id, history: [], history_truncated: false } : {}),
  });
  /** discount_save as cloud 093 checks it (the new kind and fields, whole tenge). */
  function save(c) {
    const p = c.payload ?? {};
    const old = discounts.get(c.id);
    if ((old?.revision ?? 0) !== c.expected_revision) return [409, fail('CONFLICT')];
    const okKind =
      p.kind === 'percent'
        ? Number.isInteger(p.percent_bp) && p.value_minor === null
        : p.kind === 'amount'
          ? p.percent_bp === null && TENGE.test(p.value_minor ?? '')
          : p.kind === 'open_amount' && p.percent_bp === null && p.value_minor === null;
    const receipt = p.receipt_name ?? null;
    const min = p.min_order_minor ?? null;
    if (
      !okKind ||
      !(
        receipt === null ||
        (typeof receipt === 'string' && receipt.length >= 1 && receipt.length <= 40)
      ) ||
      !(min === null || TENGE.test(min))
    )
      return [400, fail('INVALID_REQUEST')];
    discounts.set(c.id, {
      id: c.id,
      name: p.name,
      kind: p.kind,
      percent_bp: p.percent_bp,
      value_minor: p.value_minor,
      receipt_name: receipt,
      min_order_minor: min,
      scope: p.scope,
      schedule: p.schedule,
      requires_manager_pin: p.requires_manager_pin,
      combinable: p.combinable,
      state: 'draft',
      revision: (old?.revision ?? 0) + 1,
      created_at: old?.created_at ?? now(),
      updated_at: now(),
    });
    // An active discount went back to draft: a new version without it (once a version exists).
    if (old?.state === 'active' && last()) newVersion({ ...last().payload, discounts: live() });
    return [200, discountView(discounts.get(c.id))];
  }
  function state(c) {
    const d = discounts.get(c.id);
    if (!d) return [404, fail('NOT_FOUND')];
    if (d.revision !== c.expected_revision) return [409, fail('CONFLICT')];
    d.state = c.state;
    d.revision += 1;
    d.updated_at = now();
    // Cloud 093: a change of an active discount makes a new version, only once one exists.
    if (last()) newVersion({ ...last().payload, discounts: live() });
    return [200, discountView(d)];
  }
  function command(c) {
    if (c.type === 'discount_save') return save(c);
    if (c.type === 'discount_state') return state(c);
    if (c.type === 'register_settings_publish') {
      const { payment_types, removal_reasons, cash_types } = c;
      newVersion({ payment_types, removal_reasons, cash_types, discounts: live() });
      return [200, { version: last().version, settings_id: last().id, changed: true }];
    }
    return [400, fail('INVALID_REQUEST')];
  }
  const snapshot = () => ({
    schema_version: 1,
    branch_id: branch,
    as_of: now(),
    role: 'manager',
    effective_role: 'manager',
    permissions: ['finance.read', 'reports.read', 'register.settings', 'discounts.write'],
    records: [],
    stock: [],
    orders: [],
    pos: [],
    chart: [],
    finance: [],
    refunds: [],
    issues: [],
    devices: [],
    kitchen: [],
    guests: [],
    audit: [],
    catalog_audit: [],
    documents: [],
    publications: [],
    metrics: {},
    capabilities: { pos_day: true, register_settings: true, discounts: true },
  });

  const server = createServer(async (req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };
    const url = new URL(req.url, 'http://stub');
    const path = url.pathname;
    // The point server and the release of the cloud, played by the browser script.
    if (req.method === 'POST' && path === `/control/${control}/receipt`) {
      if (!last()) return send(409, {});
      const result = url.searchParams.get('result');
      delivery = { ...delivery, state: result, delivered_at: delivery.delivered_at ?? now() };
      if (result !== 'delivered') delivery.recorded_at = now();
      if (result === 'applied') applied = last().version;
      return send(200, { ok: true });
    }
    if (req.method === 'POST' && path === `/control/${control}/legacy`) {
      legacy = url.searchParams.get('on') === '1';
      return send(200, { ok: true });
    }
    const auth = req.headers.authorization ?? '';
    if (auth !== `Bearer ${manager.token}`) return send(401, fail('UNAUTHORIZED'));
    if (req.method === 'GET' && path === '/v1/admin/catalog/branches')
      return send(200, {
        actor: { id: manager.id, name: 'Синтетический управляющий' },
        branches: [{ id: branch, code: 'synthetic', name: 'Синтетическая точка' }],
      });
    if (req.method === 'GET' && path === `/v1/admin/catalog/branches/${branch}`)
      return send(200, {
        branch: { id: branch, code: 'synthetic', name: 'Синтетическая точка' },
        draft: null,
        published: null,
      });
    if (req.method === 'GET' && path === `/v1/admin/backoffice/branches/${branch}`)
      return send(200, snapshot());
    if (req.method === 'GET' && path === `/v1/admin/backoffice/branches/${branch}/ops/discounts`)
      return send(200, discountsView(url.searchParams.get('id')));
    if (
      req.method === 'GET' &&
      path === `/v1/admin/backoffice/branches/${branch}/ops/nomenclature` &&
      url.searchParams.get('register') === 'settings' &&
      [...url.searchParams.keys()].length === 1
    )
      return send(200, registerView());
    if (req.method === 'POST' && path === `/v1/admin/backoffice/branches/${branch}/commands`) {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      commands.push(body);
      const [status, out] = command(body.command);
      return send(status, status === 200 ? { status: 'applied', result: out } : out);
    }
    return send(404, fail('NOT_FOUND'));
  });
  return { server, manager, control, commands, versions };
}

const listen = (server) =>
  new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const close = (server) => new Promise((resolve) => server.close(() => resolve()));

async function browser(file) {
  return await new Promise((resolve, reject) => {
    const child = spawn(
      process.env.BACKOFFICE_TEST_PYTHON ?? 'python3',
      [fileURLToPath(new URL('discounts_till_ui.py', import.meta.url)), file],
      { stdio: ['ignore', 'pipe', 'inherit'], detached: process.platform !== 'win32' },
    );
    let out = '';
    child.stdout.on('data', (chunk) => {
      out += chunk;
      process.stdout.write(chunk);
    });
    const timer = setTimeout(() => {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }, 300000);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (signal) reject(new Error(`Discounts on the till browser terminated by ${signal}`));
      else resolve({ code, out });
    });
  });
}

test('«Скидки на кассе»: three kinds, receipt name, minimum order, «На кассе», tab «Скидки», 1440 and 390 px', async () => {
  const stub = stubApi();
  const apiPort = await listen(stub.server);
  const cabinet = createBackofficeServer({ apiPort });
  const port = await listen(cabinet);
  const output = new URL('../../.local/backoffice-discounts-till/', import.meta.url);
  await mkdir(output, { recursive: true, mode: 0o700 });
  const temp = await mkdtemp(fileURLToPath(new URL('run-', output))),
    file = temp + '/fixture.json';
  try {
    await writeFile(
      file,
      JSON.stringify({
        url: `http://127.0.0.1:${port}/`,
        control: `http://127.0.0.1:${apiPort}/control/${stub.control}`,
        manager: { token: stub.manager.token },
        output: process.env.DISCOUNTS_TILL_SHOTS ?? fileURLToPath(output),
      }),
      { mode: 0o600 },
    );
    const run = await browser(file);
    assert.equal(run.code, 0, 'discounts on the till must pass');
  } finally {
    await rm(temp, { recursive: true, force: true });
    await close(cabinet);
    await close(stub.server);
  }
  const saves = stub.commands.filter((c) => c.command.type === 'discount_save');
  // Only valid forms reached the server: FreedomSR, «Только приложение», FreedomSR again.
  assert.deepEqual(
    saves.map((c) => [c.command.payload.name, c.command.expected_revision]),
    [
      ['FreedomSR', 0],
      ['Только приложение', 0],
      ['FreedomSR', 2],
    ],
  );
  const [open, app, edited] = saves.map((c) => c.command.payload);
  assert.deepEqual(
    [open.kind, open.percent_bp, open.value_minor, open.receipt_name, open.min_order_minor],
    ['open_amount', null, null, 'Скидка кассира', '500000'],
  );
  // Optional fields left empty are not sent; the amount is whole tenge in tiyn.
  assert.deepEqual([app.kind, app.percent_bp, app.value_minor], ['amount', null, '50000']);
  assert.equal('receipt_name' in app, false);
  assert.equal('min_order_minor' in app, false);
  assert.deepEqual(app.scope.channels, ['mobile']);
  assert.equal(edited.min_order_minor, '700000');
  // Versions: the first publish (FreedomSR on; «Только приложение» has no cash desk channel), the
  // edit of FreedomSR back to draft, FreedomSR on again.
  assert.deepEqual(
    stub.versions.map((v) => v.payload.discounts.map((d) => [d.name, d.revision])),
    [[['FreedomSR', 2]], [], [['FreedomSR', 4]]],
  );
  for (const v of stub.versions)
    for (const d of v.payload.discounts)
      assert.equal(RegisterDiscountSchema.safeParse(d).success, true, JSON.stringify(d));
});
