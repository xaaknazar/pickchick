// Shared by the golden tests of the back office. Synthetic data only.
import assert from 'node:assert/strict';

const zeroMoney = (row) =>
  Object.entries(row).every(([key, value]) =>
    key.endsWith('_minor') ? value === '0' : typeof value !== 'number' || value === 0,
  );

/** Takes the row of `code` out of `rows` (by `key`), after checking it is there and all zero. */
function withoutZeroRow(rows, key, code, where) {
  const index = rows.findIndex((row) => row[key] === code);
  assert.notEqual(index, -1, `${where}: ${code} listed`);
  assert.equal(zeroMoney(rows[index]), true, `${where}: ${code} is zero on this seed`);
  rows.splice(index, 1);
}

/**
 * «Wolt на кассе» (docs/operations/backoffice-wolt.md, cloud 096) adds Wolt where the reports list
 * every cashier channel and method, whatever the flags: ops sales (the pos channel wolt after
 * glovo and the method aggregator_wolt after aggregator_glovo), ops pos-day (the same two rows,
 * and the method in what the cloud received of each shift) and ops discounts (the channel wolt
 * after glovo). The seed sells nothing through Wolt: each row is checked to be there with zero
 * money and taken out; everything else must stay the bytes of the recorded build.
 */
export function withoutWolt(outputs) {
  for (const [set, reads] of Object.entries(outputs)) {
    const sales = reads['ops sales']?.ok;
    if (sales) {
      if (sales.channels.some((row) => row.source === 'pos'))
        withoutZeroRow(sales.channels, 'channel', 'wolt', `${set}: ops sales`);
      if (sales.methods.some((row) => row.source === 'pos'))
        withoutZeroRow(sales.methods, 'method', 'aggregator_wolt', `${set}: ops sales`);
    }
    const day = reads['ops pos-day']?.ok;
    if (day) {
      if (day.channels.length) withoutZeroRow(day.channels, 'channel', 'wolt', `${set}: pos-day`);
      if (day.methods.length)
        withoutZeroRow(day.methods, 'method', 'aggregator_wolt', `${set}: pos-day`);
      for (const [i, shift] of (day.shifts ?? []).entries())
        if (shift.received?.methods)
          withoutZeroRow(shift.received.methods, 'method', 'aggregator_wolt', `${set}: shift ${i}`);
    }
    const discounts = reads['ops discounts']?.ok;
    if (discounts?.channels) {
      const at = discounts.channels.indexOf('wolt');
      assert.equal(discounts.channels[at - 1], 'glovo', `${set}: discount channels`);
      discounts.channels.splice(at, 1);
    }
  }
  return outputs;
}
