// «Кассовые смены» of «Касса» (stage 4, owner 04.12.2026, as iiko «Активные смены») in the real
// back office (Chromium; cash_shifts_ui.py): the tab, one table per cash desk with its totals,
// «Только принятые», the side card «Смена №N» with «Наличные в кассе», «Выручка», the Kaspi
// terminal, Webkassa and «Приём», «Принять смену» with the comment rule, a refusal, the shift
// manager without the right, a server without 095 and the phone width.
//
// The built cabinet and its operator proxy (server.mjs) run against a stub of the API that
// answers the contract of docs/operations/backoffice-cash-shifts.md (GET .../ops/cash-shifts and
// the command cash_shift_accept); a control call of the stub accepts a shift elsewhere or turns
// the acceptance off. No PostgreSQL. Synthetic data only. Screenshots:
// .local/backoffice-cash-shifts/. Chromium: Playwright's own, or BACKOFFICE_CHROME=<path>.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createBackofficeServer } from '../../apps/backoffice/server.mjs';

const almaty = (days = 0) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Almaty' }).format(
    new Date(Date.now() - days * 86400000),
  );
/** An Almaty wall clock of a day as an ISO instant (Almaty is UTC+5). */
const at = (day, time) => new Date(`${day}T${time}+05:00`).toISOString();

/** The stub API: one branch, a manager and a shift manager, two cash desks. */
function stubApi() {
  const branch = randomUUID();
  const manager = { token: randomBytes(32).toString('hex'), id: randomUUID() };
  const shift = { token: randomBytes(32).toString('hex'), id: randomUUID() };
  const control = randomBytes(16).toString('hex');
  const commands = [];
  const reads = [];
  let acceptAvailable = true;
  const desks = [
    { terminal_id: randomUUID(), desk_number: 3, label: 'Касса 3' },
    { terminal_id: randomUUID(), desk_number: 4, label: 'Касса 4' },
  ];
  const cashier = { staff_id: randomUUID(), name: 'Айгерим Синтетическая' };
  const second = { staff_id: randomUUID(), name: 'Данияр Синтетический' };
  const methods = (cash, card, meal = '0') => [
    { method: 'cash', sales_minor: cash, refunds_minor: '0', count: 40 },
    { method: 'kaspi_terminal', sales_minor: card, refunds_minor: '0', count: 12 },
    { method: 'kaspi_manual', sales_minor: '0', refunds_minor: '0', count: 0 },
    { method: 'staff_meal', sales_minor: meal, refunds_minor: '0', count: meal === '0' ? 0 : 2 },
    { method: 'marketing', sales_minor: '0', refunds_minor: '0', count: 0 },
  ];
  /** A shift as the server keeps it (status and acceptance change by the command). */
  const make = (desk, number, daysBack, o = {}) => {
    const day = almaty(daysBack);
    const cash = o.cash ?? '22292000',
      card = o.card ?? '5000000';
    const counted = o.counted ?? String(BigInt(cash) + 185000n);
    const expected = String(BigInt(cash) + 185000n);
    return {
      terminal_id: desks[desk].terminal_id,
      shift_id: randomUUID(),
      number,
      business_date: day,
      opened_at: at(day, '09:00:00'),
      closed_at: o.open ? null : at(day, '23:10:00'),
      status: o.open ? 'open' : (o.status ?? 'closed'),
      cash_minor: cash,
      cashless_minor: card,
      total_minor: String(BigInt(cash) + BigInt(card)),
      opened_by: cashier,
      closed_by: o.open ? null : (o.closedBy ?? cashier),
      discrepancy_minor: o.open ? null : String(BigInt(counted) - BigInt(expected)),
      terminal_discrepancy_minor: o.open ? null : (o.terminal ?? '0'),
      pending_fiscal: o.pending ?? 0,
      card: o.open
        ? null
        : {
            opening_cash_minor: '0',
            cash_sales_minor: cash,
            cash_refunds_minor: '0',
            cash_in_minor: '185000',
            cash_out_minor: '0',
            expected_cash_minor: expected,
            counted_cash_minor: counted,
            final_withdrawal_minor: o.final ?? null,
            closing_balance_minor: o.final ? '0' : null,
            methods: methods(cash, card, o.meal),
            channels: [{ channel: 'hall_dine_in', total_minor: cash, count: 52 }],
          },
      acceptance: o.acceptance ?? null,
    };
  };
  const shifts = [
    make(0, 158, 2, { final: String(-(22292000n + 185000n)) }),
    // Short by 500 ₸ and one receipt not in Webkassa: a comment is required.
    make(0, 159, 1, { counted: String(22292000n + 185000n - 50000n), pending: 1, meal: '300000' }),
    make(0, 160, 0, { open: true }),
    make(1, 41, 3, {
      status: 'accepted',
      closedBy: second,
      acceptance: {
        actor: { id: randomUUID(), name: 'Синтетический управляющий' },
        accepted_at: at(almaty(2), '10:00:00'),
        comment: null,
      },
    }),
    make(1, 42, 2, { terminal: '-20000' }),
    make(1, 43, 1),
    // Outside the default 7 days: never shown.
    make(1, 30, 12),
  ];
  const fail = (code, reason) => ({
    code,
    message_key: `errors.${code.toLowerCase()}`,
    trace_id: randomUUID(),
    retryable: false,
    ...(reason ? { error: { code: reason } } : {}),
  });
  const people = new Map([
    [manager, { name: 'Синтетический управляющий' }],
    [shift, { name: 'Синтетический старший смены' }],
  ]);
  const sum = (list, key) => String(list.reduce((s, x) => s + BigInt(x[key]), 0n));
  function view(q) {
    const from = q.get('from'),
      to = q.get('to'),
      terminal = q.get('terminal_id'),
      only = q.get('accepted') === 'only';
    return {
      schema_version: 1,
      branch_id: branch,
      timezone: 'Asia/Almaty',
      from,
      to,
      accept_available: acceptAvailable,
      coverage: { pos_tables: true, acceptances: true },
      desks: desks
        .filter((d) => !terminal || d.terminal_id === terminal)
        .map((d) => {
          const list = shifts
            .filter(
              (s) =>
                s.terminal_id === d.terminal_id &&
                s.business_date >= from &&
                s.business_date <= to &&
                (!only || s.status === 'accepted'),
            )
            .sort((a, b) => b.opened_at.localeCompare(a.opened_at));
          return {
            ...d,
            shifts: list.map((s) => {
              const out = { ...s };
              delete out.terminal_id;
              return out;
            }),
            totals: {
              cash_minor: sum(list, 'cash_minor'),
              cashless_minor: sum(list, 'cashless_minor'),
              total_minor: sum(list, 'total_minor'),
            },
          };
        }),
    };
  }
  /** cash_shift_accept as the contract checks it. */
  function command(person, c) {
    if (c.type !== 'cash_shift_accept') return [400, fail('INVALID_REQUEST')];
    if (!acceptAvailable) return [409, fail('NOT_READY')];
    if (person !== manager) return [403, fail('FORBIDDEN')];
    const s = shifts.find((x) => x.shift_id === c.shift_id);
    if (!s) return [404, fail('NOT_FOUND')];
    if (s.status !== 'closed') return [409, fail('CONFLICT')];
    const comment = typeof c.comment === 'string' ? c.comment.trim() : '';
    const needs =
      BigInt(s.discrepancy_minor ?? '0') !== 0n ||
      BigInt(s.terminal_discrepancy_minor ?? '0') !== 0n ||
      s.pending_fiscal > 0;
    if ((needs && comment.length < 3) || comment.length > 300 || (comment && comment.length < 3))
      return [400, fail('INVALID_REQUEST')];
    s.status = 'accepted';
    s.acceptance = {
      actor: { id: person.id, name: people.get(person).name },
      accepted_at: new Date().toISOString(),
      comment: comment || null,
    };
    return [200, { shift_id: s.shift_id, accepted_at: s.acceptance.accepted_at }];
  }
  const snapshot = (person) => ({
    schema_version: 1,
    branch_id: branch,
    as_of: new Date().toISOString(),
    role: person === manager ? 'manager' : 'analyst',
    effective_role: person === manager ? 'manager' : 'shift_manager',
    permissions:
      person === manager
        ? ['finance.read', 'reports.read', 'cash_shifts.accept']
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
    capabilities: { pos_day: true },
  });
  /** An empty cashier day: «Касса» opens on «Смены и Z». */
  const posDay = (date) => ({
    schema_version: 1,
    branch_id: branch,
    view: 'pos-day',
    date,
    terminal_id: null,
    as_of: new Date().toISOString(),
    coverage: {
      pos_tables: true,
      cashier_reports: true,
      last_received_at: null,
      cashier_reports_at: null,
    },
    terminals: desks.map((d) => ({
      terminal_id: d.terminal_id,
      label: d.label,
      first_seen_at: null,
    })),
    shifts: [],
    totals: null,
    channels: [],
    methods: [],
    sales: [],
    fiscal_summary: null,
    staff: {},
    truncated: { sales: false, earlier_sales: false },
    limits: { sales: 2000, earlier_sales: 200 },
  });

  const server = createServer(async (req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };
    const url = new URL(req.url, 'http://stub');
    const path = url.pathname;
    // Another window accepts a shift, or the server goes back to one without 095.
    if (req.method === 'POST' && path === `/control/${control}/accept`) {
      const s = shifts.find((x) => x.number === Number(url.searchParams.get('number')));
      if (!s || s.status !== 'closed') return send(409, {});
      s.status = 'accepted';
      s.acceptance = {
        actor: { id: randomUUID(), name: 'Другой управляющий' },
        accepted_at: new Date().toISOString(),
        comment: 'Принята в другом окне',
      };
      return send(200, { ok: true });
    }
    if (req.method === 'POST' && path === `/control/${control}/available`) {
      acceptAvailable = url.searchParams.get('value') === 'true';
      return send(200, { ok: true });
    }
    const auth = req.headers.authorization ?? '';
    const person = [manager, shift].find((p) => auth === `Bearer ${p.token}`);
    if (!person) return send(401, { ...fail('UNAUTHORIZED') });
    if (req.method === 'GET' && path === '/v1/admin/catalog/branches')
      return send(200, {
        actor: { id: person.id, name: people.get(person).name },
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
    if (req.method === 'GET' && path === `/v1/admin/backoffice/branches/${branch}/ops/pos-day`)
      return send(200, posDay(url.searchParams.get('date')));
    if (
      req.method === 'GET' &&
      path === `/v1/admin/backoffice/branches/${branch}/ops/cash-shifts`
    ) {
      reads.push(Object.fromEntries(url.searchParams));
      return send(200, view(url.searchParams));
    }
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
  return { server, manager, shift, control, commands, reads, shifts };
}

const listen = (server) =>
  new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const close = (server) => new Promise((resolve) => server.close(() => resolve()));

async function browser(file) {
  return await new Promise((resolve, reject) => {
    const child = spawn(
      process.env.BACKOFFICE_TEST_PYTHON ?? 'python3',
      [fileURLToPath(new URL('cash_shifts_ui.py', import.meta.url)), file],
      { stdio: ['ignore', 'inherit', 'inherit'], detached: process.platform !== 'win32' },
    );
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
      if (signal) reject(new Error(`Cash shifts browser terminated by ${signal}`));
      else resolve(code);
    });
  });
}

test('«Кассовые смены»: desks, card, accept with comment, refusal, rights, no 095, 390 px', async () => {
  const stub = stubApi();
  const apiPort = await listen(stub.server);
  const cabinet = createBackofficeServer({ apiPort });
  const port = await listen(cabinet);
  const output = new URL('../../.local/backoffice-cash-shifts/', import.meta.url);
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
        from: almaty(6),
        to: almaty(0),
        chrome: process.env.BACKOFFICE_CHROME ?? '',
        output: process.env.CASH_SHIFTS_SHOTS ?? fileURLToPath(output),
      }),
      { mode: 0o600 },
    );
    assert.equal(await browser(file), 0, 'cash shifts must pass');
  } finally {
    await rm(temp, { recursive: true, force: true });
    await close(cabinet);
    await close(stub.server);
  }
  // The default period and the filters reached the server as the contract names them.
  assert.deepEqual(stub.reads[0], { from: almaty(6), to: almaty(0) });
  assert.ok(stub.reads.some((r) => r.accepted === 'only'));
  // Accepted by the manager: №159 with its comment, №158 without; the refused №42 stays the
  // other window's; the shift manager sent nothing.
  const sent = stub.commands.filter((c) => c.command.type === 'cash_shift_accept');
  assert.ok(sent.every((c) => c.person === 'manager'));
  for (const c of sent) {
    assert.match(c.request_id, /^[0-9a-f-]{36}$/);
    assert.match(c.reason, /^Касса: приём кассовой смены №\d+, Касса \d$/);
  }
  const by = (n) => stub.shifts.find((s) => s.number === n);
  assert.deepEqual(
    sent.map((c) => [c.command.shift_id, c.command.comment]),
    [
      [by(159).shift_id, 'Недостача 500 ₸: кассир дал сдачу больше, чек внесём завтра'],
      [by(158).shift_id, undefined],
      [by(42).shift_id, 'Разница терминала: возврат прошёл на другой карте'],
    ],
  );
  assert.equal(by(159).acceptance.comment, sent[0].command.comment);
  assert.equal(by(158).status, 'accepted');
  assert.equal(by(42).acceptance.actor.name, 'Другой управляющий');
  assert.equal(by(43).status, 'closed');
  assert.equal(by(160).status, 'open');
});
