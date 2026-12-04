// «Склад» как в iiko (owner 02-03.12.2026, stage 3) in the real back office (Chromium;
// store_documents_ui.py): the tab inside «Номенклатура», the journal of documents, a new
// приходная накладная posted, unposted, deleted and brought back, a conflict reloaded, the
// past closed to a shift manager without store_docs.write_past, the act of realization read
// only, the balances of a store and the phone width. «Склады списания» (04.12.2026): the table
// «тип места приготовления -> склад» saved by the manager (stock.settings), read only for the
// shift manager, and an automatic act of writeoff of the day in the journal and the dialog.
//
// The built cabinet and its operator proxy (server.mjs) run against a stub of the API that
// answers exactly the contract docs/operations/backoffice-store-documents.md (GET
// .../ops/nomenclature?store=… and the commands store_document_save / store_document_state);
// no PostgreSQL. Synthetic data only. Screenshots: .local/backoffice-store-documents/.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createBackofficeServer } from '../../apps/backoffice/server.mjs';
import { xlsx } from './xlsx-fixture.mjs';

/** Windows-1251 of Cyrillic and ASCII (Excel «CSV (разделители - точка с запятой)»). */
const cp1251 = (text) =>
  Buffer.from(
    [...text].map((ch) => {
      const c = ch.codePointAt(0);
      if (c < 0x80) return c;
      if (c >= 0x410 && c <= 0x44f) return c - 0x350;
      if (c === 0x401) return 0xa8;
      if (c === 0x451) return 0xb8;
      throw new Error('not in the fixture: ' + ch);
    }),
  );

const almaty = (now = new Date()) => {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Almaty',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(now)
      .map((x) => [x.type, x.value]),
  );
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
};
const dayBefore = (day, n) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
};

/** The stub API: one branch, two people, the nomenclature, the stores and the documents. */
function stubApi() {
  const branch = randomUUID();
  const manager = { token: randomBytes(32).toString('hex'), id: randomUUID() };
  const shift = { token: randomBytes(32).toString('hex'), id: randomUUID() };
  const today = almaty().slice(0, 10);
  const yesterday = dayBefore(today, 1);
  const KITCHEN = randomUUID(),
    BAR = randomUUID(),
    SUPPLIES = randomUUID(),
    INVENTORY = randomUUID();
  const stores = [
    { id: KITCHEN, name: 'Склад Кухня', is_default: true, deleted: false },
    { id: BAR, name: 'Склад Бар', is_default: false, deleted: false },
    { id: SUPPLIES, name: 'Склад Расходный материал', is_default: false, deleted: false },
    { id: INVENTORY, name: 'Склад Инвентарь', is_default: false, deleted: false },
  ];
  const item = (name, num, type, unit) => ({
    id: randomUUID(),
    type,
    name,
    num,
    code: num,
    group_id: null,
    unit,
    category_id: null,
    accounting_category_id: null,
    cooking_place_id: null,
    sale_price_minor: '0',
    deleted: false,
    versions: 0,
    chart: null,
    cost_minor: null,
    cost_source: null,
    complete: true,
    missing: [],
    iiko_cost_minor: null,
  });
  const FILLET = item('С* Синтетическое филе', '00001', 'GOODS', 'кг');
  const OIL = item('С* Синтетическое масло', '00002', 'GOODS', 'л');
  const SAUCE = item('С* Синтетический соус', '00010', 'PREPARED', 'кг');
  const SERVICE = item('Синтетическая доставка', '00099', 'SERVICE', 'шт');
  const items = [FILLET, OIL, SAUCE, SERVICE];
  const byId = new Map(items.map((i) => [i.id, i]));
  const numbers = {};
  const docs = new Map();
  const commands = [];
  const doc = (over, lines) => {
    const type = over.document_type;
    numbers[type] = (numbers[type] ?? 0) + 1;
    const d = {
      id: randomUUID(),
      number: String(numbers[type]),
      status: 'processed',
      store_id: KITCHEN,
      store_to_id: null,
      counteragent: '',
      account: '',
      comment: '',
      revision: 1,
      source: 'manager',
      source_day: null,
      updated_at: new Date().toISOString(),
      ...over,
      lines,
    };
    docs.set(d.id, d);
    return d;
  };
  const line = (i, amount, extra = {}) => ({
    item_id: i.id,
    amount,
    sum_minor: null,
    actual_amount: null,
    direction: null,
    ...extra,
  });
  doc(
    {
      document_type: 'incoming_invoice',
      date_at: `${yesterday}T09:00`,
      counteragent: 'ТОО Синтетический поставщик',
    },
    [line(FILLET, '10', { sum_minor: '2000000' }), line(OIL, '5', { sum_minor: '500000' })],
  );
  const sales = doc(
    {
      document_type: 'sales',
      date_at: `${yesterday}T23:59`,
      source: 'auto',
      source_day: yesterday,
    },
    [line(FILLET, '1.2')],
  );
  const oldWriteoff = doc(
    { document_type: 'writeoff', date_at: `${yesterday}T12:00`, account: 'spoilage' },
    [line(OIL, '0.5')],
  );
  // A transfer of oil to the bar written off there before it arrived: the bar goes below zero.
  doc(
    {
      document_type: 'writeoff',
      date_at: `${yesterday}T10:00`,
      store_id: BAR,
      account: 'staff_meal',
    },
    [line(OIL, '2')],
  );
  // An automatic act of writeoff of the day (staff meal), read only as the act of realization.
  const autoWriteoff = doc(
    {
      document_type: 'writeoff',
      date_at: `${yesterday}T23:59`,
      store_id: SUPPLIES,
      account: 'staff_meal',
      source: 'auto',
      source_day: yesterday,
    },
    [line(SAUCE, '0.4')],
  );
  // «Склады списания»: the cooking places of iiko and their stores (the bar to the bar).
  const KITCHEN_PLACE = randomUUID(),
    BAR_PLACE = randomUUID(),
    HOT_PLACE = randomUUID();
  const places = [
    { id: KITCHEN_PLACE, name: 'Кухня', deleted: false },
    { id: BAR_PLACE, name: 'Бар', deleted: false },
    { id: HOT_PLACE, name: 'Гор цех', deleted: false },
  ];
  let placeRules = [{ place_id: BAR_PLACE, store_id: BAR }];
  // Someone else changes this one after the page opened it: the first read is one revision behind.
  const raced = doc(
    { document_type: 'writeoff', date_at: `${today}T08:00`, account: 'staff_meal', revision: 3 },
    [line(FILLET, '0.3')],
  );
  let racedReads = 0;

  /** Posted lines replayed at a moment: quantity and sum per store and item (average cost). */
  function balances(at) {
    const pos = new Map();
    const get = (s, i) => {
      const k = `${s}|${i}`;
      if (!pos.has(k)) pos.set(k, { store_id: s, item_id: i, qty: 0, value: 0 });
      return pos.get(k);
    };
    const posted = [...docs.values()]
      .filter((d) => d.status === 'processed' && d.date_at <= at)
      .sort((a, b) => a.date_at.localeCompare(b.date_at));
    for (const d of posted)
      for (const l of d.lines) {
        const p = get(d.store_id, l.item_id);
        const qty = Number(l.amount);
        if (d.document_type === 'incoming_invoice') {
          p.qty += qty;
          p.value += Number(l.sum_minor);
        } else {
          const avg = p.qty > 0 ? p.value / p.qty : 0;
          p.qty -= qty;
          p.value -= Math.round(avg * qty);
        }
      }
    return [...pos.values()].map((p) => {
      const i = byId.get(p.item_id);
      return {
        store_id: p.store_id,
        item_id: p.item_id,
        num: i.num,
        name: i.name,
        type: i.type,
        unit: i.unit,
        amount: p.qty.toFixed(9),
        sum_minor: String(p.value),
        avg_cost_minor: p.qty > 0 ? String(Math.round(p.value / p.qty)) : '0',
      };
    });
  }
  const headerOf = (d) => {
    const { lines, ...h } = d;
    void lines;
    return h;
  };
  function storeView(q) {
    const kind = q.get('store');
    if (kind === 'stores') return { stores };
    if (kind === 'place_rules')
      return { places, rules: placeRules, default_store_id: KITCHEN, ready: true };
    if (kind === 'balances') {
      const at = q.get('at') ?? almaty();
      return { at, stores, rows: balances(at) };
    }
    if (kind === 'documents') {
      const from = q.get('from'),
        to = q.get('to'),
        type = q.get('type'),
        store = q.get('store_id');
      const list = [...docs.values()]
        .filter(
          (d) =>
            d.date_at.slice(0, 10) >= from &&
            d.date_at.slice(0, 10) <= to &&
            (!type || d.document_type === type) &&
            (!store || d.store_id === store || d.store_to_id === store),
        )
        .sort((a, b) => b.date_at.localeCompare(a.date_at));
      return {
        stores,
        documents: list.map((d) => ({
          ...headerOf(d),
          sum_minor:
            d.document_type === 'incoming_invoice'
              ? String(d.lines.reduce((s, l) => s + Number(l.sum_minor ?? 0), 0))
              : null,
          lines: d.lines.length,
        })),
        truncated: false,
      };
    }
    const d = docs.get(q.get('id'));
    if (!d) return null;
    let revision = d.revision;
    if (d.id === raced.id && racedReads++ === 0) revision -= 1;
    return {
      stores,
      document: {
        ...headerOf(d),
        revision,
        lines: d.lines.map((l, n) => {
          const i = byId.get(l.item_id);
          return {
            line_no: n + 1,
            item_id: l.item_id,
            num: i.num,
            name: i.name,
            type: i.type,
            unit: i.unit,
            amount: Number(l.amount).toFixed(9),
            sum_minor: l.sum_minor,
            actual_amount: l.actual_amount,
            book_amount: null,
            direction: l.direction,
            cost_minor: d.document_type === 'incoming_invoice' ? null : '15000',
          };
        }),
      },
    };
  }
  const fail = (code, reason) => ({
    code,
    message_key: `errors.${code.toLowerCase()}`,
    trace_id: randomUUID(),
    retryable: false,
    ...(reason ? { error: { code: reason } } : {}),
  });
  /** The commands as the server takes them (contract + store-documents.ts). */
  function command(person, c) {
    const past = (m) => m.slice(0, 10) < today;
    const canPast = person === manager;
    // «Склады списания»: stock.settings (the manager); null is no rule (the main store).
    if (c.type === 'store_place_rules_save') {
      if (person !== manager) return [403, fail('FORBIDDEN')];
      if (!Array.isArray(c.rules)) return [400, fail('INVALID_REQUEST')];
      for (const r of c.rules) {
        if (!places.some((p) => p.id === r.place_id))
          return [400, fail('INVALID_REQUEST', 'PLACE_UNKNOWN')];
        if (r.store_id !== null && !stores.some((x) => x.id === r.store_id && !x.deleted))
          return [400, fail('INVALID_REQUEST', 'STORE_UNKNOWN')];
      }
      placeRules = c.rules.filter((r) => r.store_id !== null);
      return [200, { rules: placeRules }];
    }
    // «Сформировать акт реализации» (store_sales_act_post): the act of the day by the tech cards.
    if (c.type === 'store_sales_act_post') {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(c.day ?? '')) return [400, fail('INVALID_REQUEST')];
      if (c.day > today) return [400, fail('INVALID_REQUEST', 'SALES_DAY_FUTURE')];
      if (c.day < today && !canPast) return [403, fail('FORBIDDEN', 'STORE_PAST_DATE')];
      const lines = [line(FILLET, '1.5'), line(SAUCE, '0.25')];
      let d = [...docs.values()].find((x) => x.document_type === 'sales' && x.source_day === c.day);
      let action = 'updated';
      // The dishes removed with writeoff go to their own act, on the bar (its cooking place).
      const removal = doc(
        {
          document_type: 'writeoff',
          date_at: `${c.day}T23:59`,
          store_id: BAR,
          account: 'dish_removal',
          source: 'auto',
          source_day: c.day,
        },
        [line(OIL, '0.1')],
      );
      if (d) {
        d.lines = lines;
        d.revision += 1;
      } else {
        action = 'created';
        d = doc(
          {
            document_type: 'sales',
            date_at: `${c.day}T23:59`,
            source: 'auto',
            source_day: c.day,
          },
          lines,
        );
      }
      return [
        200,
        {
          day: c.day,
          date_at: `${c.day}T23:59`,
          documents: [
            {
              id: removal.id,
              number: removal.number,
              store_id: BAR,
              status: 'processed',
              revision: 1,
              lines: 1,
              action: 'created',
              document_type: 'writeoff',
              account: 'dish_removal',
            },
            {
              id: d.id,
              number: d.number,
              store_id: d.store_id,
              status: 'processed',
              revision: d.revision,
              lines: lines.length,
              action,
              document_type: 'sales',
              account: '',
            },
          ],
          warnings: [
            {
              code: 'no_link',
              channel: 'pos',
              catalog_key: 'synthetic-burger',
              kind: 'product',
              name: 'Синтетический бургер',
              product_name: null,
              quantity: '2',
              item_id: null,
            },
            {
              code: 'no_chart',
              channel: 'kiosk',
              catalog_key: 'synthetic-cheese',
              kind: 'option',
              name: 'Синтетический сырный соус',
              product_name: 'Синтетический бургер',
              quantity: '1',
              item_id: SAUCE.id,
            },
          ],
          item_warnings: [],
          truncated: false,
          totals: { positions: 4, sold_quantity: '5', not_written_off: '3', lines: 2 },
        },
      ];
    }
    if (c.type === 'store_document_state') {
      const d = docs.get(c.id);
      if (!d) return [404, fail('NOT_FOUND')];
      if (d.revision !== c.expected_revision || d.status === c.state)
        return [409, fail('CONFLICT')];
      if (d.source === 'auto') return [400, fail('INVALID_REQUEST', 'AUTO_DOCUMENT')];
      if (past(d.date_at) && !canPast) return [403, fail('FORBIDDEN', 'STORE_PAST_DATE')];
      d.status = c.state;
      d.revision += 1;
      return [200, { id: d.id, number: d.number, status: d.status, revision: d.revision }];
    }
    if (c.type !== 'store_document_save') return [400, fail('INVALID_REQUEST')];
    const old = docs.get(c.id);
    if (old ? old.revision !== c.expected_revision : c.expected_revision !== 0)
      return [409, fail('CONFLICT')];
    if (old && old.status === 'deleted') return [400, fail('INVALID_REQUEST', 'DOCUMENT_DELETED')];
    if ((old && past(old.date_at) && !canPast) || (past(c.date_at) && !canPast))
      return [403, fail('FORBIDDEN', 'STORE_PAST_DATE')];
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(c.date_at) || !c.lines.length)
      return [400, fail('INVALID_REQUEST')];
    const status = c.post ? 'processed' : (old?.status ?? 'new');
    if (old) {
      Object.assign(old, {
        date_at: c.date_at,
        store_id: c.store_id,
        store_to_id: c.store_to_id,
        counteragent: c.counteragent,
        account: c.account,
        comment: c.comment,
        status,
        revision: old.revision + 1,
        lines: c.lines.map((l) => ({
          ...l,
          sum_minor: l.sum_minor === null ? null : String(l.sum_minor),
        })),
      });
      return [200, { id: old.id, number: old.number, status, revision: old.revision }];
    }
    const d = doc(
      {
        id: c.id,
        document_type: c.document_type,
        date_at: c.date_at,
        store_id: c.store_id,
        store_to_id: c.store_to_id,
        counteragent: c.counteragent,
        account: c.account,
        comment: c.comment,
        status,
      },
      c.lines.map((l) => ({ ...l, sum_minor: l.sum_minor === null ? null : String(l.sum_minor) })),
    );
    docs.delete(d.id);
    d.id = c.id;
    docs.set(d.id, d);
    return [200, { id: d.id, number: d.number, status, revision: d.revision }];
  }
  const snapshot = (person) => ({
    schema_version: 1,
    branch_id: branch,
    as_of: new Date().toISOString(),
    role: 'manager',
    effective_role: person === manager ? 'manager' : 'shift_manager',
    permissions:
      person === manager
        ? [
            'finance.read',
            'reports.read',
            'store_docs.write',
            'store_docs.write_past',
            'stock.settings',
          ]
        : ['finance.read', 'reports.read', 'store_docs.write'],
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
    capabilities: {
      nomenclature: true,
      store_documents: true,
      store_documents_edit: true,
      store_place_rules: true,
    },
  });
  const nomenclature = (date) => ({
    schema_version: 1,
    view: 'nomenclature',
    branch_id: branch,
    as_of: new Date().toISOString(),
    date,
    imported: null,
    groups: [],
    refs: [],
    items,
  });

  const server = createServer(async (req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };
    const auth = req.headers.authorization ?? '';
    const person = [manager, shift].find((p) => auth === `Bearer ${p.token}`);
    if (!person) return send(401, { ...fail('UNAUTHORIZED') });
    const url = new URL(req.url, 'http://stub');
    const path = url.pathname;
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
      path === `/v1/admin/backoffice/branches/${branch}/ops/nomenclature`
    ) {
      if (url.searchParams.get('store')) {
        const v = storeView(url.searchParams);
        return v ? send(200, v) : send(404, fail('NOT_FOUND'));
      }
      if (!url.searchParams.get('id'))
        return send(200, nomenclature(url.searchParams.get('date') ?? today));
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
  return {
    server,
    branch,
    manager,
    shift,
    today,
    yesterday,
    docs,
    commands,
    sales,
    oldWriteoff,
    raced,
    autoWriteoff,
    stores,
    places: { KITCHEN_PLACE, BAR_PLACE, HOT_PLACE },
    rules: () => placeRules,
    items: { FILLET, OIL, SAUCE, SERVICE },
  };
}

const listen = (server) =>
  new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const close = (server) => new Promise((resolve) => server.close(() => resolve()));

async function browser(file) {
  return await new Promise((resolve, reject) => {
    const child = spawn(
      process.env.BACKOFFICE_TEST_PYTHON ?? 'python3',
      [fileURLToPath(new URL('store_documents_ui.py', import.meta.url)), file],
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
      if (signal) reject(new Error(`Store documents browser terminated by ${signal}`));
      else resolve({ code, out });
    });
  });
}

test('«Склад»: documents, balances and the editor at 1440 and 390 px', async () => {
  const stub = stubApi();
  const apiPort = await listen(stub.server);
  const cabinet = createBackofficeServer({ apiPort });
  const port = await listen(cabinet);
  const output = new URL('../../.local/backoffice-store-documents/', import.meta.url);
  await mkdir(output, { recursive: true, mode: 0o700 });
  const temp = await mkdtemp(fileURLToPath(new URL('run-', output))),
    file = temp + '/fixture.json';
  // «Остатки на складах» as iiko exports them: a title, the header, two stores and the total.
  const openingXlsx = temp + '/Остатки на складах кухня.xlsx',
    openingCsv = temp + '/ostatki.csv';
  await writeFile(
    openingXlsx,
    xlsx([
      ['Остатки на складах на 01.12.2026'],
      [],
      ['Склад', 'Артикул', 'Товар', 'Ед. изм.', 'Конечный остаток', 'Сумма'],
      ['Склад Кухня', '00001', 'С* Синтетическое филе', 'кг', 12.5, 25000.5],
      ['Склад Кухня', null, 'с* синтетическое МАСЛО', 'л', 3, 1500],
      ['Склад Кухня', '00010', 'С* Синтетический соус', 'кг', 0, 0],
      ['Склад Кухня', '555', 'С* Неизвестная позиция', 'кг', 4, 400],
      ['Склад Кухня', '00099', 'Синтетическая доставка', 'шт', 1, 0],
      ['Склад Бар', '00002', 'С* Синтетическое масло', 'л', 7, 700],
      [null, null, 'Итого', null, 27.5, 27600.5],
    ]),
  );
  // The same report saved by Excel as CSV in Windows-1251, without a store column.
  await writeFile(
    openingCsv,
    cp1251(
      'Артикул;Наименование;Ед. изм.;Остаток;Себестоимость\r\n00001;С* Синтетическое филе;кг;2,5;5 000,50\r\n',
    ),
  );
  try {
    await writeFile(
      file,
      JSON.stringify({
        url: `http://127.0.0.1:${port}/`,
        manager: { token: stub.manager.token },
        shift: { token: stub.shift.token },
        today: stub.today,
        yesterday: stub.yesterday,
        sales: stub.sales.id,
        old_writeoff: stub.oldWriteoff.id,
        raced: stub.raced.id,
        auto_writeoff: stub.autoWriteoff.id,
        opening_xlsx: openingXlsx,
        opening_csv: openingCsv,
        output: fileURLToPath(output),
      }),
      { mode: 0o600 },
    );
    const run = await browser(file);
    assert.equal(run.code, 0, 'store documents must pass');
  } finally {
    await rm(temp, { recursive: true, force: true });
    await close(cabinet);
    await close(stub.server);
  }
  // The commands the cabinet sent, as the contract has them.
  const saves = stub.commands.filter((c) => c.command.type === 'store_document_save');
  const posted = saves.find((c) => c.command.document_type === 'incoming_invoice');
  assert.ok(posted, 'an incoming invoice was saved');
  const c = posted.command;
  assert.equal(c.expected_revision, 0);
  assert.equal(c.post, true);
  assert.equal(c.store_id, stub.stores[0].id);
  assert.equal(c.store_to_id, null);
  assert.equal(c.account, '');
  assert.equal(c.counteragent, 'ТОО Синтетическая птица');
  assert.match(c.date_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
  assert.deepEqual(c.lines, [
    {
      item_id: stub.items.FILLET.id,
      amount: '2.5',
      sum_minor: 500050,
      actual_amount: null,
      direction: null,
    },
  ]);
  assert.match(posted.reason, /^Склад: проведение, Приходная накладная от /);
  assert.match(posted.request_id, /^[0-9a-f-]{36}$/);
  const states = stub.commands
    .filter((x) => x.command.type === 'store_document_state' && x.command.id === c.id)
    .map((x) => [x.command.state, x.command.expected_revision]);
  assert.deepEqual(states, [
    ['new', 1],
    ['deleted', 2],
    ['new', 3],
  ]);
  // The conflict: the stale revision first, then the reloaded one.
  const raced = saves
    .filter((x) => x.command.id === stub.raced.id)
    .map((x) => x.command.expected_revision);
  assert.deepEqual(raced, [2, 3]);
  assert.equal(stub.docs.get(stub.raced.id).comment, 'Обед смены');
  // The shift manager never wrote in the past, the act of realization was never written.
  assert.equal(stub.commands.filter((x) => x.person === 'shift').length, 0);
  assert.equal(stub.commands.filter((x) => x.command.id === stub.sales.id).length, 0);
  assert.equal(stub.docs.get(c.id).status, 'new');
  // «Сформировать акт реализации»: one command for yesterday, by the manager.
  const acts = stub.commands.filter((x) => x.command.type === 'store_sales_act_post');
  assert.deepEqual(
    acts.map((x) => [x.person, x.command]),
    [['manager', { type: 'store_sales_act_post', day: stub.yesterday }]],
  );
  assert.match(acts[0].reason, /^Склад: акт реализации за \d{2}\.\d{2}\.\d{4}$/);
  // The automatic act of writeoff was never written by hand.
  assert.equal(stub.commands.filter((x) => x.command.id === stub.autoWriteoff.id).length, 0);
  // «Склады списания»: one save by the manager, every place, null for the main store.
  const rules = stub.commands.filter((x) => x.command.type === 'store_place_rules_save');
  const [, BAR, SUPPLIES] = stub.stores.map((x) => x.id);
  assert.deepEqual(
    rules.map((x) => [x.person, x.reason]),
    [['manager', 'Склад: склады списания по типам мест приготовления']],
  );
  assert.deepEqual(rules[0].command.rules, [
    { place_id: stub.places.BAR_PLACE, store_id: null },
    { place_id: stub.places.HOT_PLACE, store_id: BAR },
    { place_id: stub.places.KITCHEN_PLACE, store_id: SUPPLIES },
  ]);
  assert.deepEqual(stub.rules(), [
    { place_id: stub.places.HOT_PLACE, store_id: BAR },
    { place_id: stub.places.KITCHEN_PLACE, store_id: SUPPLIES },
  ]);
  // «Ввод остатков из iiko»: one draft приходная накладная of the two found rows, then posted.
  const opening = saves.filter((x) => x.command.counteragent === 'Ввод остатков iiko');
  assert.equal(opening.length, 2, 'created as a draft, then posted in the editor');
  const draft = opening[0].command;
  assert.equal(draft.post, false);
  assert.equal(draft.expected_revision, 0);
  assert.equal(draft.document_type, 'incoming_invoice');
  assert.equal(draft.date_at, `${stub.yesterday}T00:00`);
  assert.equal(draft.store_id, stub.stores[0].id);
  assert.equal(draft.comment, 'Ввод остатков из iiko: Остатки на складах кухня.xlsx');
  assert.deepEqual(draft.lines, [
    {
      item_id: stub.items.FILLET.id,
      amount: '12.5',
      sum_minor: 2500050,
      actual_amount: null,
      direction: null,
    },
    {
      item_id: stub.items.OIL.id,
      amount: '3',
      sum_minor: 150000,
      actual_amount: null,
      direction: null,
    },
  ]);
  assert.equal(opening[0].reason, 'Склад: ввод остатков из iiko, Остатки на складах кухня.xlsx');
  assert.equal(opening[1].command.id, draft.id);
  assert.equal(opening[1].command.post, true);
  assert.equal(stub.docs.get(draft.id).status, 'processed');
});
