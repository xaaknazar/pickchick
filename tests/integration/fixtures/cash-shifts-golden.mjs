// Shared by the golden tests of the back office. Synthetic data only.
import assert from 'node:assert/strict';

/**
 * «Кассовые смены и их приём» (docs/operations/backoffice-cash-shifts.md, cloud 095) adds to
 * GET branches/:id, exactly while BACKOFFICE_POS_DAY_ENABLED is on: capabilities.cash_shifts right
 * after pos_day, and with roles the right cash_shifts.accept (the last P1 permission, before the
 * second-wave ones) for the manager and the shift manager while the API role may write cloud 095.
 * Each addition is checked here and taken out; everything else must stay the bytes of the recorded
 * build. `cloud095`: the schema has 095 (the role may accept).
 */
export function withoutCashShifts(outputs, cloud095) {
  for (const set of Object.values(outputs))
    for (const output of Object.values(set)) {
      const read = output?.ok;
      if (!read || typeof read !== 'object' || !read.capabilities) continue;
      const posDay = read.capabilities.pos_day === true;
      assert.equal('cash_shifts' in read.capabilities, posDay);
      if (!posDay) {
        assert.equal(read.permissions?.includes('cash_shifts.accept') ?? false, false);
        continue;
      }
      assert.equal(read.capabilities.cash_shifts, true);
      const keys = Object.keys(read.capabilities);
      assert.equal(keys[keys.indexOf('pos_day') + 1], 'cash_shifts');
      delete read.capabilities.cash_shifts;
      if (!Array.isArray(read.permissions)) continue;
      const may = ['manager', 'shift_manager'].includes(read.effective_role) && cloud095;
      assert.equal(read.permissions.includes('cash_shifts.accept'), may, read.effective_role);
      read.permissions = read.permissions.filter((p) => p !== 'cash_shifts.accept');
    }
  return outputs;
}
