// Shared by backoffice-p1-golden and backoffice-p2-golden. Synthetic data only.
import assert from 'node:assert/strict';

/**
 * «Скидки на кассе» (docs/operations/backoffice-pos-discounts.md) adds keys to three views the
 * bo-ui build already had, whatever the flags: ops sales (coverage.discounts is true with cloud 094,
 * and the discounts section), ops pos-day (discount_minor of the totals, channels and lines, the
 * discounts of a check) and ops discounts (register_fields, and receipt_name and min_order_minor of
 * a discount). Each addition is checked here with its value on this seed (no discounts sold, none
 * of the 094 fields set) and taken out; everything else must stay the bytes of the recorded build
 * (the cloud lane build 43806cf4 for the P1 golden, the bo-ui build aff89ce6 for the P2 golden).
 */
export function withoutPosDiscounts(outputs, cloud094) {
  for (const set of Object.values(outputs)) {
    const sales = set['ops sales']?.ok;
    if (sales) {
      assert.equal(sales.coverage.discounts, cloud094);
      sales.coverage.discounts = false;
      assert.deepEqual(sales.discounts, []);
      delete sales.discounts;
    }
    const day = set['ops pos-day']?.ok;
    if (day) {
      for (const part of [day.totals, ...day.channels]) {
        assert.equal(part.discount_minor, '0');
        delete part.discount_minor;
      }
      for (const sale of day.sales) {
        assert.deepEqual(sale.discounts, []);
        delete sale.discounts;
        for (const line of sale.lines) {
          assert.equal(line.discount_minor, '0');
          delete line.discount_minor;
        }
      }
    }
    const discounts = set['ops discounts']?.ok;
    if (discounts) {
      assert.equal(discounts.register_fields, cloud094);
      delete discounts.register_fields;
      for (const discount of discounts.discounts) {
        assert.equal(discount.receipt_name, null);
        assert.equal(discount.min_order_minor, null);
        delete discount.receipt_name;
        delete discount.min_order_minor;
      }
    }
  }
  return outputs;
}
