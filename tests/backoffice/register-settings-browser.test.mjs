// «Справочники кассы» (stage 4, owner 04.12.2026) in the real back office (Chromium;
// register_settings_ui.py): the section right after «Касса», the starter set as in iiko, the
// three tabs (types of payment, removal reasons, cash in and out), one «Сохранить и отправить на
// кассу», the delivery line of the point server (sent, applied, rejected), read only for the
// shift manager and the phone width.
//
// The built cabinet and its operator proxy (server.mjs) run against a stub of the API that
// answers the contract of docs/operations/backoffice-register-settings.md (GET
// .../ops/nomenclature?register=settings and the command register_settings_publish); the point
// server is played by two control calls of the stub. No PostgreSQL. Synthetic data only.
// Screenshots: .local/backoffice-register-settings/.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createBackofficeServer } from '../../apps/backoffice/server.mjs';

const CODE = /^[a-z][a-z0-9_]{1,47}$/;
const BUILTIN = [
  'guest_changed_mind',
  'wrong_order',
  'quality',
  'aggregator_cancelled',
  'cashier_error',
  'other',
];

/** The stub API: one branch, a manager and a shift manager, the register settings. */
function stubApi() {
  const branch = randomUUID();
  const manager = { token: randomBytes(32).toString('hex'), id: randomUUID() };
  const shift = { token: randomBytes(32).toString('hex'), id: randomUUID() };
  const control = randomBytes(16).toString('hex');
  const commands = [];
  const versions = [];
  let delivery = {
    state: 'none',
    reason: null,
    delivered_at: null,
    recorded_at: null,
    applied_version: null,
  };
  const starter = {
    payment_types: [
      ['cash', 'Наличные', 'manual_webkassa'],
      ['kaspi_terminal', 'Kaspi терминал', 'manual_webkassa'],
      ['kaspi_manual', 'Kaspi перевод', 'manual_webkassa'],
      ['chocofood', 'ChocoFood', 'not_required'],
      ['aggregator_yandex_eda', 'Яндекс Еда', 'not_required'],
      ['aggregator_glovo', 'Glovo', 'not_required'],
      ['staff_meal', 'Питание персонала', 'not_required'],
      ['marketing', 'Маркетинг', 'not_required'],
    ].map(([code, name, fiscal_policy], i) => ({
      code,
      name,
      enabled: true,
      fiscal_policy,
      sort: i * 10,
    })),
    removal_reasons: [
      ['guest_changed_mind', 'Гость передумал', true],
      ['wrong_order', 'Неверный заказ', true],
      ['quality', 'Качество блюда', true],
      ['aggregator_cancelled', 'Агрегатор отменил', false],
      ['cashier_error', 'Ошибка кассира', true],
      ['other', 'Другое', false],
    ].map(([code, name, writeoff], i) => ({ code, name, writeoff, active: true, sort: i * 10 })),
    cash_types: [
      ['cash_in', 'Внесение', 'in'],
      ['podotchet', 'Подотчёт', 'out'],
      ['collection', 'Инкассация', 'out'],
      ['supplier_advance', 'Аванс поставщику', 'out'],
    ].map(([code, name, direction], i) => ({
      code,
      name,
      direction,
      account: null,
      active: true,
      sort: i * 10,
    })),
  };
  const fail = (code, reason) => ({
    code,
    message_key: `errors.${code.toLowerCase()}`,
    trace_id: randomUUID(),
    retryable: false,
    ...(reason ? { error: { code: reason } } : {}),
  });
  const last = () => versions.at(-1) ?? null;
  const view = (person) => ({
    version: last()?.version ?? null,
    settings_id: last()?.id ?? null,
    published_at: last()?.at ?? null,
    starter: !last(),
    payload: last()?.payload ?? starter,
    delivery: last() ? delivery : { ...delivery, state: 'none' },
    can_edit: person === manager,
  });
  const label = (s) => typeof s === 'string' && s.trim().length >= 1 && s.trim().length <= 60;
  /** register_settings_publish as the contract checks it. */
  function command(person, c) {
    if (c.type !== 'register_settings_publish') return [400, fail('INVALID_REQUEST')];
    if (person !== manager) return [403, fail('FORBIDDEN')];
    const { payment_types: p, removal_reasons: r, cash_types: k } = c;
    if (
      !Array.isArray(p) ||
      p.length !== 8 ||
      new Set(p.map((x) => x.code)).size !== 8 ||
      !p.every((x) => label(x.name) && Number.isInteger(x.sort)) ||
      !Array.isArray(r) ||
      !r.every((x) => CODE.test(x.code) && label(x.name)) ||
      new Set(r.map((x) => x.code)).size !== r.length ||
      !Array.isArray(k) ||
      !k.every(
        (x) =>
          CODE.test(x.code) &&
          label(x.name) &&
          ['in', 'out'].includes(x.direction) &&
          (x.account === null || label(x.account)),
      ) ||
      new Set(k.map((x) => x.code)).size !== k.length
    )
      return [400, fail('INVALID_REQUEST', 'REGISTER_SETTINGS_INVALID')];
    if (!BUILTIN.every((code) => r.some((x) => x.code === code)))
      return [400, fail('INVALID_REQUEST', 'REGISTER_REASON_BUILTIN_MISSING')];
    if (!r.some((x) => x.active))
      return [400, fail('INVALID_REQUEST', 'REGISTER_NO_ACTIVE_REASON')];
    const payload = { payment_types: p, removal_reasons: r, cash_types: k };
    if (last() && JSON.stringify(last().payload) === JSON.stringify(payload))
      return [200, { version: last().version, settings_id: last().id, changed: false }];
    versions.push({
      version: versions.length + 1,
      id: randomUUID(),
      at: new Date().toISOString(),
      payload,
    });
    delivery = { ...delivery, state: 'published', reason: null, delivered_at: null };
    return [200, { version: last().version, settings_id: last().id, changed: true }];
  }
  const snapshot = (person) => ({
    schema_version: 1,
    branch_id: branch,
    as_of: new Date().toISOString(),
    role: 'manager',
    effective_role: person === manager ? 'manager' : 'shift_manager',
    permissions:
      person === manager
        ? ['finance.read', 'reports.read', 'register.settings']
        : ['finance.read', 'reports.read'],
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
    capabilities: { pos_day: true, register_settings: true },
  });

  const server = createServer(async (req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };
    const url = new URL(req.url, 'http://stub');
    const path = url.pathname;
    // The point server, played by the browser script: it takes the version and answers.
    if (req.method === 'POST' && path === `/control/${control}/receipt`) {
      const result = url.searchParams.get('result');
      const now = new Date().toISOString();
      if (!last()) return send(409, {});
      delivery =
        result === 'applied'
          ? {
              state: 'applied',
              reason: null,
              delivered_at: now,
              recorded_at: now,
              applied_version: last().version,
            }
          : {
              ...delivery,
              state: 'rejected',
              reason: url.searchParams.get('reason'),
              delivered_at: now,
              recorded_at: now,
            };
      return send(200, { ok: true });
    }
    const auth = req.headers.authorization ?? '';
    const person = [manager, shift].find((p) => auth === `Bearer ${p.token}`);
    if (!person) return send(401, { ...fail('UNAUTHORIZED') });
    if (req.method === 'GET' && path === '/v1/admin/catalog/branches')
      return send(200, {
        actor: {
          id: person.id,
          name: person === manager ? 'Синтетический управляющий' : 'Синтетический начальник смены',
        },
        branches: [{ id: branch, code: 'synthetic', name: 'Синтетическая точка' }],
      });
    if (req.method === 'GET' && path === `/v1/admin/catalog/branches/${branch}`)
      return send(200, {
        branch: { id: branch, code: 'synthetic', name: 'Синтетическая точка' },
        draft: null,
        published: null,
      });
    if (req.method === 'GET' && path === `/v1/admin/backoffice/branches/${branch}`)
      return send(200, snapshot(person));
    if (
      req.method === 'GET' &&
      path === `/v1/admin/backoffice/branches/${branch}/ops/nomenclature` &&
      url.searchParams.get('register') === 'settings' &&
      [...url.searchParams.keys()].length === 1
    )
      return send(200, view(person));
    if (req.method === 'POST' && path === `/v1/admin/backoffice/branches/${branch}/commands`) {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      commands.push({ person: person === manager ? 'manager' : 'shift', ...body });
      const [status, out] = command(person, body.command);
      return send(status, status === 200 ? { status: 'applied', result: out } : out);
    }
    return send(404, fail('NOT_FOUND'));
  });
  return { server, manager, shift, control, commands, versions };
}

const listen = (server) =>
  new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const close = (server) => new Promise((resolve) => server.close(() => resolve()));

async function browser(file) {
  return await new Promise((resolve, reject) => {
    const child = spawn(
      process.env.BACKOFFICE_TEST_PYTHON ?? 'python3',
      [fileURLToPath(new URL('register_settings_ui.py', import.meta.url)), file],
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
      if (signal) reject(new Error(`Register settings browser terminated by ${signal}`));
      else resolve({ code, out });
    });
  });
}

test('«Справочники кассы»: tabs, one send, delivery line, read only, 1440 and 390 px', async () => {
  const stub = stubApi();
  const apiPort = await listen(stub.server);
  const cabinet = createBackofficeServer({ apiPort });
  const port = await listen(cabinet);
  const output = new URL('../../.local/backoffice-register-settings/', import.meta.url);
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
        shift: { token: stub.shift.token },
        output: process.env.REGISTER_SETTINGS_SHOTS ?? fileURLToPath(output),
      }),
      { mode: 0o600 },
    );
    const run = await browser(file);
    assert.equal(run.code, 0, 'register settings must pass');
  } finally {
    await rm(temp, { recursive: true, force: true });
    await close(cabinet);
    await close(stub.server);
  }
  // Two versions, both by the manager; the shift manager sent nothing.
  const sent = stub.commands.filter((c) => c.command.type === 'register_settings_publish');
  assert.deepEqual(
    sent.map((c) => c.person),
    ['manager', 'manager'],
  );
  assert.equal(stub.versions.length, 2);
  for (const c of sent) {
    assert.match(c.reason, /^Касса: справочники кассы/);
    assert.match(c.request_id, /^[0-9a-f-]{36}$/);
  }
  const first = sent[0].command;
  // Payments: «Kaspi перевод» moved up, marketing off, cash renamed, sort 0…7.
  assert.deepEqual(
    first.payment_types.map((p) => [p.code, p.name, p.enabled, p.fiscal_policy, p.sort]),
    [
      ['cash', 'Наличка', true, 'manual_webkassa', 0],
      ['kaspi_manual', 'Kaspi перевод', true, 'manual_webkassa', 1],
      ['kaspi_terminal', 'Kaspi терминал', true, 'manual_webkassa', 2],
      ['chocofood', 'ChocoFood', true, 'not_required', 3],
      ['aggregator_yandex_eda', 'Яндекс Еда', true, 'not_required', 4],
      ['aggregator_glovo', 'Glovo', true, 'not_required', 5],
      ['staff_meal', 'Питание персонала', true, 'not_required', 6],
      ['marketing', 'Маркетинг', false, 'not_required', 7],
    ],
  );
  // Reasons: the six built-ins («Другое» hidden) and «Пролил гость» with writeoff.
  assert.deepEqual(
    first.removal_reasons.map((r) => [r.code, r.writeoff, r.active]),
    [
      ['guest_changed_mind', true, true],
      ['wrong_order', true, true],
      ['quality', true, true],
      ['aggregator_cancelled', false, true],
      ['cashier_error', true, true],
      ['other', false, false],
      ['prolil_gost', true, true],
    ],
  );
  assert.equal(first.removal_reasons.at(-1).name, 'Пролил гость');
  // Cash: «Аванс поставщику» removed before the first send, «Размен» added as внесение.
  assert.deepEqual(
    first.cash_types.map((c) => [c.code, c.name, c.direction, c.account, c.sort]),
    [
      ['cash_in', 'Внесение', 'in', null, 0],
      ['podotchet', 'Подотчёт', 'out', null, 1],
      ['collection', 'Инкассация', 'out', null, 2],
      ['razmen', 'Размен', 'in', 'Размен денег', 3],
    ],
  );
  // The second version: every payment switched off (the point then rejects it).
  assert.ok(sent[1].command.payment_types.every((p) => !p.enabled));
});
