import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { hashJson } from '@pickchick/menu-sync';
import {
  MAX_POS_SALE_BATCH,
  MAX_POS_SALE_BATCH_BYTES,
  POS_SALES_SYNC_PATH,
  PosSaleBatchResultSchema,
  parsePosSaleBatch,
  parsePosSaleEvent,
  posSaleEventViolation,
  posSalePayloadHash,
  posSaleReceiptFor,
  PosSaleEventSchema,
} from '../dist/index.js';

// Synthetic vectors shared with the cloud receiver (contracts 5.6); payload_hash is pinned so a
// change of canonical JSON or of the payload shapes is visible on both sides.
const { vectors } = JSON.parse(
  await readFile(new URL('./fixtures/pos-sale-vectors.json', import.meta.url), 'utf8'),
);
const copy = (value) => globalThis.structuredClone(value);
const mutate = (name, change) => {
  const event = copy(vectors[name].event);
  change(event.payload, event);
  return event;
};

test('every wire vector parses, keeps its bytes and pins its payload hash and receipt', () => {
  assert.equal(POS_SALES_SYNC_PATH, '/internal/v1/edge/pos-orders/sales');
  assert.equal(Object.keys(vectors).length, 14);
  for (const [name, { event, payload_hash }] of Object.entries(vectors)) {
    const parsed = parsePosSaleEvent(event);
    assert.deepEqual(parsed, event, name);
    assert.equal(hashJson(event.payload), payload_hash, name);
    assert.equal(posSalePayloadHash(parsed), payload_hash, name);
    assert.deepEqual(posSaleReceiptFor(parsed), {
      event_id: event.event_id,
      sequence: event.sequence,
      payload_hash,
      acknowledged: true,
    });
  }
  // All eight methods of contracts section 00 appear in the vectors.
  const methods = new Set(
    Object.values(vectors)
      .filter(({ event }) => event.kind === 'sale')
      .flatMap(({ event }) => event.payload.tenders.map((tender) => tender.method)),
  );
  assert.deepEqual([...methods].sort(), [
    'aggregator_glovo',
    'aggregator_yandex_eda',
    'cash',
    'chocofood',
    'kaspi_manual',
    'kaspi_terminal',
    'marketing',
    'staff_meal',
  ]);
});

test('sale invariants of contracts 2.2 and section 00 reject each broken rule', () => {
  const cases = [
    ['sale_cash_with_change', (p) => (p.tenders[0].amount_minor = '340000'), 'tender_sum'],
    ['sale_cash_with_change', (p) => (p.change_minor = '140000'), 'cash'],
    [
      'sale_cash_with_change',
      (p) => {
        p.cash_tendered_minor = '300000';
        p.change_minor = '0';
      },
      'cash',
    ],
    ['sale_cash_with_change', (p) => (p.cash_tendered_minor = p.change_minor = null), 'cash'],
    [
      'sale_cash_with_change',
      (p) => (p.tenders[0].confirmation = 'cashier_attested'),
      'tender_method',
    ],
    [
      'sale_mixed_cash_kaspi_terminal',
      (p) => {
        p.tenders[0].amount_minor = '20050';
        p.tenders[1].amount_minor = '399950';
      },
      'tender_method',
    ],
    [
      'sale_mixed_cash_kaspi_terminal',
      (p) => {
        p.tenders[1].method = 'cash';
        p.tenders[1].confirmation = 'drawer';
      },
      'mix',
    ],
    [
      'sale_mixed_cash_kaspi_terminal',
      (p) => {
        p.tenders[1].method = 'chocofood';
        p.tenders[1].confirmation = 'aggregator_attested';
        p.external_order_ref = 'CF-SYN-9';
      },
      'mix',
    ],
    ['sale_yandex_eda', (p) => (p.external_order_ref = null), 'external_order_ref'],
    [
      'sale_yandex_eda',
      (p) => {
        p.service_mode = 'dine_in';
        p.quote.service_mode = 'dine_in';
      },
      'external_order_ref',
    ],
    ['sale_yandex_eda', (p) => (p.sales_channel = 'glovo'), 'quote'],
    [
      'sale_yandex_eda',
      (p) => {
        p.sales_channel = 'glovo';
        p.quote.sales_channel = 'glovo';
      },
      'tender_method',
    ],
    ['sale_chocofood', (p) => (p.external_order_ref = null), 'external_order_ref'],
    ['sale_kaspi_manual', (p) => (p.external_order_ref = 'SYN-REF'), 'external_order_ref'],
    ['sale_staff_meal', (p) => (p.approval = null), 'revenue_kind'],
    ['sale_staff_meal', (p) => (p.approval.action = 'marketing'), 'revenue_kind'],
    ['sale_staff_meal', (p) => (p.beneficiary = null), 'revenue_kind'],
    ['sale_marketing', (p) => (p.reason = null), 'revenue_kind'],
    ['sale_marketing', (p) => (p.revenue_kind = 'revenue'), 'revenue_kind'],
    ['sale_cash_with_change', (p, e) => (e.branch_id = p.order_id), 'quote'],
    // A quote whose own total is wrong fails QuoteSchema itself (subtotal - discount = total,
    // «Скидки на кассе»); the sale total must still equal the quote total.
    ['sale_cash_with_change', (p) => (p.total_minor = '350001'), 'quote'],
    // QuoteSchema itself (caa2b923) refuses subtotal - discount != total; a quote that is
    // consistent but not the sale's total is the sale's violation.
    [
      'sale_cash_with_change',
      (p) => (p.quote.total_minor = p.quote.subtotal_minor = '350001'),
      'quote',
    ],
    ['sale_cash_with_change', (p) => (p.quote.lines[0].quantity = 2), 'quote'],
  ];
  for (const [name, change, expected] of cases) {
    const event = mutate(name, change);
    const parsed = PosSaleEventSchema.parse(event);
    assert.equal(posSaleEventViolation(parsed), expected, `${name}: ${change}`);
    assert.throws(() => parsePosSaleEvent(event), { code: 'INVALID_REQUEST' });
  }
});

test('refund, fiscal and Z report invariants; schema rejects unknown keys and bad money', () => {
  const cases = [
    ['void_cash_sale', (p) => (p.kind = 'refund'), 'kind'],
    ['refund_terminal_part', (p) => (p.amount_minor = '100001'), 'tender_sum'],
    [
      'refund_terminal_part',
      (p) => p.tenders.push({ ...p.tenders[0], amount_minor: '1' }),
      'tender_sum',
    ],
    ['fiscal_sale_recorded', (p) => (p.receipt_number = null), 'receipt'],
    ['fiscal_sale_pending', (p) => (p.recorded_at = '2026-11-19T07:00:00.000Z'), 'receipt'],
    ['fiscal_refund_pending', (p) => (p.refund_id = null), 'receipt'],
    ['shift_report_z', (p) => (p.report.expected_cash_minor = '820001'), 'cash'],
    ['shift_report_z', (p) => (p.report.discrepancy_minor = '5000'), 'cash'],
    ['shift_report_z', (p) => (p.report.methods[0].sales_minor = '1'), 'cash'],
    ['shift_report_z', (p) => (p.report.terminal_discrepancy_minor = '1'), 'terminal'],
    ['shift_report_z', (p) => (p.report.terminal_discrepancy_minor = null), 'terminal'],
    ['shift_report_z', (p) => (p.report.kind = 'x'), 'identity'],
    ['shift_report_z', (p) => (p.report.shift_id = p.terminal_id), 'identity'],
    // «Итоговое изъятие» (edge 033): both keys or neither, withdrawal <= counted, the rest stays.
    ['shift_report_z', (p) => (p.report.final_withdrawal_minor = '815000'), 'cash'],
    ['shift_report_z', (p) => (p.report.closing_balance_minor = '0'), 'cash'],
    [
      'shift_report_z',
      (p) =>
        Object.assign(p.report, { final_withdrawal_minor: '815001', closing_balance_minor: '0' }),
      'cash',
    ],
    [
      'shift_report_z',
      (p) =>
        Object.assign(p.report, {
          final_withdrawal_minor: '800000',
          closing_balance_minor: '15001',
        }),
      'cash',
    ],
  ];
  for (const [name, change, expected] of cases) {
    const event = mutate(name, change);
    assert.equal(posSaleEventViolation(PosSaleEventSchema.parse(event)), expected, name);
    assert.throws(() => parsePosSaleEvent(event), { code: 'INVALID_REQUEST' });
  }
  for (const change of [
    (p, e) => (e.extra = true),
    (p) => (p.extra = true),
    (p) => (p.tenders[0].amount_minor = '0'),
    (p) => (p.tenders[0].amount_minor = '01'),
    (p) => (p.total_minor = '9223372036854775808'),
    (p) => (p.tenders[0].method = 'kaspi_ailillu'),
    (p) => (p.external_order_ref = 'cf-lower'),
    (p, e) => (e.sequence = '0'),
    (p) => (p.quote.discount_minor = '100'),
  ])
    assert.throws(() => parsePosSaleEvent(mutate('sale_cash_with_change', change)), {
      code: 'INVALID_REQUEST',
    });
  // A trimmed value would change the canonical bytes: refused rather than silently rewritten.
  assert.throws(
    () =>
      parsePosSaleEvent(
        mutate('sale_staff_meal', (p) => (p.beneficiary = ' Синтетический сотрудник')),
      ),
    { code: 'INVALID_REQUEST' },
  );
});

test('batch: probe, order, one branch, size budget; result shape with prefix rejection', () => {
  assert.deepEqual(parsePosSaleBatch({ events: [] }), { events: [] });
  const events = Object.values(vectors).map(({ event }) => event);
  assert.equal(parsePosSaleBatch({ events }).events.length, events.length);
  assert.throws(() => parsePosSaleBatch({ events: [events[1], events[0]] }), {
    code: 'INVALID_REQUEST',
  });
  assert.throws(() => parsePosSaleBatch({ events: [events[0], events[0]] }), {
    code: 'INVALID_REQUEST',
  });
  const other = copy(events[1]);
  other.branch_id = events[1].payload.order_id;
  assert.throws(() => parsePosSaleBatch({ events: [events[0], other] }), {
    code: 'INVALID_REQUEST',
  });
  assert.throws(() => parsePosSaleBatch({ events: [], extra: 1 }), { code: 'INVALID_REQUEST' });
  const many = Array.from({ length: MAX_POS_SALE_BATCH + 1 }, (_, index) => ({
    ...copy(events[0]),
    event_id: `20000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    sequence: String(index + 1),
  }));
  assert.throws(() => parsePosSaleBatch({ events: many }), { code: 'INVALID_REQUEST' });
  assert.equal(parsePosSaleBatch({ events: many.slice(0, 50) }).events.length, 50);
  // A 50-line quote with long names (about 60 KB): two such sales exceed the request budget.
  const big = mutate('sale_cash_with_change', (p) => {
    const name = { ru: 'Б'.repeat(300), kk: 'К'.repeat(300) };
    p.quote.lines = Array.from({ length: 50 }, (_, index) => ({
      ...p.quote.lines[0],
      product_id: `30000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      variant_id: `40000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      name,
      unit_price_minor: '7000',
      total_minor: '7000',
    }));
  });
  assert.equal(parsePosSaleEvent(big).payload.quote.lines.length, 50);
  const heavy = [0, 1].map((index) => ({
    ...copy(big),
    event_id: `50000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    sequence: String(index + 1),
  }));
  assert.ok(Buffer.byteLength(JSON.stringify({ events: heavy })) > MAX_POS_SALE_BATCH_BYTES);
  assert.throws(() => parsePosSaleBatch({ events: heavy }), { code: 'INVALID_REQUEST' });
  assert.equal(parsePosSaleBatch({ events: heavy.slice(0, 1) }).events.length, 1);
  const receipt = posSaleReceiptFor(events[0]);
  assert.deepEqual(
    PosSaleBatchResultSchema.parse({
      receipts: [receipt],
      rejected: { event_id: events[1].event_id, code: 'CONFLICT' },
    }).rejected,
    { event_id: events[1].event_id, code: 'CONFLICT' },
  );
  assert.equal(
    PosSaleBatchResultSchema.safeParse({ receipts: [], rejected: { event_id: receipt.event_id } })
      .success,
    false,
  );
});

test('a Z with the final withdrawal (edge 033) is accepted beside the Z without it', () => {
  const plain = vectors.shift_report_z.event;
  assert.equal(plain.payload.report.counted_cash_minor, '815000');
  assert.equal('final_withdrawal_minor' in plain.payload.report, false);
  assert.deepEqual(parsePosSaleEvent(plain), plain);
  for (const [withdrawal, closing] of [
    ['815000', '0'],
    ['800050', '14950'],
    ['0', '815000'],
  ]) {
    const event = mutate('shift_report_z', (p) =>
      Object.assign(p.report, {
        final_withdrawal_minor: withdrawal,
        closing_balance_minor: closing,
      }),
    );
    assert.equal(posSaleEventViolation(PosSaleEventSchema.parse(event)), null, withdrawal);
    const parsed = parsePosSaleEvent(event);
    assert.deepEqual(parsed, event);
    // The two keys come last, after every key of the Z without them.
    assert.deepEqual(Object.keys(parsed.payload.report), [
      ...Object.keys(plain.payload.report),
      'final_withdrawal_minor',
      'closing_balance_minor',
    ]);
  }
  for (const bad of ['-1', '01', '1.5'])
    assert.throws(
      () =>
        parsePosSaleEvent(
          mutate('shift_report_z', (p) =>
            Object.assign(p.report, { final_withdrawal_minor: bad, closing_balance_minor: '0' }),
          ),
        ),
      { code: 'INVALID_REQUEST' },
    );
});

// «Wolt на кассе» (contracts d536cc6b; docs/operations/backoffice-wolt.md): a Wolt sale is the
// Glovo vector with the channel wolt and aggregator_wolt; the 14 pinned vectors stay as they are.
const woltSale = (change = () => {}) =>
  mutate('sale_glovo', (p, e) => {
    p.sales_channel = 'wolt';
    p.quote.sales_channel = 'wolt';
    p.tenders[0].method = 'aggregator_wolt';
    p.external_order_ref = 'WO-SYN-0001';
    change(p, e);
  });

test('a Wolt sale follows the Glovo rules: own channel, own method, numbered takeaway', () => {
  const event = woltSale();
  assert.deepEqual(parsePosSaleEvent(event), event);
  assert.equal(posSaleEventViolation(PosSaleEventSchema.parse(event)), null);
  for (const [change, expected] of [
    [(p) => (p.tenders[0].method = 'aggregator_glovo'), 'tender_method'],
    [(p) => (p.external_order_ref = null), 'external_order_ref'],
    [(p) => (p.quote.sales_channel = 'glovo'), 'quote'],
  ]) {
    const broken = woltSale(change);
    assert.equal(posSaleEventViolation(PosSaleEventSchema.parse(broken)), expected, `${change}`);
    assert.throws(() => parsePosSaleEvent(broken), { code: 'INVALID_REQUEST' });
  }
  // aggregator_wolt pays nothing but Wolt.
  const glovo = mutate('sale_glovo', (p) => (p.tenders[0].method = 'aggregator_wolt'));
  assert.equal(posSaleEventViolation(PosSaleEventSchema.parse(glovo)), 'tender_method');
});

// «Явки с кассы» (edge 036, cloud 098; packages/contracts/src/pos-attendance.ts): one open or
// close of a personal shift travels as kind 'attendance'; the 14 pinned vectors stay as they are.
const attendance = (change = () => {}) => {
  const event = copy(vectors.sale_cash_with_change.event);
  const payload = {
    attendance_id: '6f1c3a52-6a7e-4c8f-9d1e-1a2b3c4d5e60',
    personal_shift_id: '6f1c3a52-6a7e-4c8f-9d1e-1a2b3c4d5e61',
    branch_id: event.branch_id,
    staff_id: '6f1c3a52-6a7e-4c8f-9d1e-1a2b3c4d5e62',
    terminal_id: '6f1c3a52-6a7e-4c8f-9d1e-1a2b3c4d5e63',
    direction: 'out',
    occurred_at: '2026-12-05T13:00:00.000Z',
    closed_by_staff_id: '6f1c3a52-6a7e-4c8f-9d1e-1a2b3c4d5e64',
  };
  const result = { ...event, kind: 'attendance', payload };
  change(payload, result);
  return result;
};

test('an attendance mark is a posSales event of its own kind, in its own branch', () => {
  const event = attendance();
  assert.deepEqual(parsePosSaleEvent(event), event);
  assert.equal(posSaleEventViolation(PosSaleEventSchema.parse(event)), null);
  const opening = attendance((p) => {
    p.direction = 'in';
    delete p.closed_by_staff_id;
  });
  assert.deepEqual(parsePosSaleEvent(opening), opening);
  for (const broken of [
    // Only a close names who closed it.
    attendance((p) => (p.direction = 'in')),
    attendance((p) => (p.direction = 'late')),
    attendance((p) => (p.extra = true)),
    attendance((p) => (p.occurred_at = 'today')),
    // A sale payload under the attendance kind and the other way round.
    attendance((p, e) => (e.payload = vectors.sale_cash_with_change.event.payload)),
    { ...copy(vectors.sale_cash_with_change.event), payload: attendance().payload },
  ])
    assert.throws(() => parsePosSaleEvent(broken), { code: 'INVALID_REQUEST' });
  const elsewhere = attendance((p) => (p.branch_id = '6f1c3a52-6a7e-4c8f-9d1e-1a2b3c4d5e65'));
  assert.equal(posSaleEventViolation(PosSaleEventSchema.parse(elsewhere)), 'attendance_branch');
  assert.throws(() => parsePosSaleEvent(elsewhere), { code: 'INVALID_REQUEST' });
});

// «Журнал событий» (edge 037, cloud 101; packages/contracts/src/pos-audit.ts): one listed row of
// local_audit travels as kind 'audit'; the pinned vectors stay as they are.
const audit = (change = () => {}) => {
  const event = copy(vectors.sale_cash_with_change.event);
  const payload = {
    audit_id: '6f1c3a52-6a7e-4c8f-9d1e-1a2b3c4d5e70',
    branch_id: event.branch_id,
    staff_id: '6f1c3a52-6a7e-4c8f-9d1e-1a2b3c4d5e71',
    staff_name: 'Синтетический "менеджер" \\ 🍗',
    action: 'cash_shift.movement',
    resource_id: '6f1c3a52-6a7e-4c8f-9d1e-1a2b3c4d5e72',
    occurred_at: '2026-12-05T13:00:00.123456Z',
    terminal_id: '6f1c3a52-6a7e-4c8f-9d1e-1a2b3c4d5e73',
    details: {
      cash_shift_id: '6f1c3a52-6a7e-4c8f-9d1e-1a2b3c4d5e74',
      direction: 'out',
      amount_minor: '250000',
      reason: 'Синтетическая инкассация',
    },
  };
  const result = { ...event, kind: 'audit', payload };
  change(payload, result);
  return result;
};

test('an audit row is a posSales event of its own kind, in its own branch, without secrets', () => {
  const event = audit();
  assert.deepEqual(parsePosSaleEvent(event), event);
  assert.equal(posSaleEventViolation(PosSaleEventSchema.parse(event)), null);
  const login = audit((p) => {
    p.action = 'staff.pin_login';
    delete p.details;
  });
  assert.deepEqual(parsePosSaleEvent(login), login);
  const closed = audit((p) => {
    p.action = 'cash_shift.closed';
    p.details = {
      cash_shift_id: p.details.cash_shift_id,
      counted_cash_minor: '507000',
      discrepancy_minor: '-500',
    };
  });
  assert.deepEqual(parsePosSaleEvent(closed), closed);
  for (const broken of [
    audit((p) => (p.action = 'personal_shift.opened')),
    audit((p) => (p.action = 'staff.roster_pin_set')),
    audit((p) => (p.token = 'a'.repeat(64))),
    audit((p) => (p.details.pin = '1234')),
    audit((p) => (p.details.amount_minor = '-1')),
    audit((p) => (p.details.direction = 'sideways')),
    audit((p) => (p.occurred_at = 'today')),
    audit((p, e) => (e.payload = vectors.sale_cash_with_change.event.payload)),
    { ...copy(vectors.sale_cash_with_change.event), payload: audit().payload },
  ])
    assert.throws(() => parsePosSaleEvent(broken), { code: 'INVALID_REQUEST' });
  const elsewhere = audit((p) => (p.branch_id = '6f1c3a52-6a7e-4c8f-9d1e-1a2b3c4d5e75'));
  assert.equal(posSaleEventViolation(PosSaleEventSchema.parse(elsewhere)), 'audit_branch');
  assert.throws(() => parsePosSaleEvent(elsewhere), { code: 'INVALID_REQUEST' });
  // The canonical hash is the one the edge trigger computes (event-journal-edge.test.mjs).
  assert.equal(posSalePayloadHash(event), hashJson(event.payload));
});
