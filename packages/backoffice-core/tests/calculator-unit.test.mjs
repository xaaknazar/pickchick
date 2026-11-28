// Бухгалтер-калькулятор (owner 28.11.2026, BACKOFFICE_CALCULATOR_ENABLED): pure checks, no database.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  BACKOFFICE_PERMISSIONS,
  CALCULATOR_ACCOUNTANT_PERMISSIONS,
  Command,
  backofficeOptions,
  can,
  commandPermission,
  permissionsOf,
  requirePermission,
} from '../dist/index.js';

const ROLES = ['manager', 'shift_manager', 'accountant', 'analyst'];

test('the flag defaults off and accepts only true or false', () => {
  assert.equal(backofficeOptions({}).calculatorEnabled, false);
  assert.equal(
    backofficeOptions({ BACKOFFICE_CALCULATOR_ENABLED: 'true' }).calculatorEnabled,
    true,
  );
  for (const value of ['1', 'TRUE', 'yes', ''])
    assert.throws(() => backofficeOptions({ BACKOFFICE_CALCULATOR_ENABLED: value }));
});

test('flag off: every role keeps exactly the rights of today', () => {
  for (const role of ROLES)
    for (const permission of CALCULATOR_ACCOUNTANT_PERMISSIONS)
      assert.equal(can(role, permission, false), can(role, permission), `${role} ${permission}`);
  assert.equal(can('accountant', 'stock.count'), false);
  assert.equal(can('accountant', 'stock.waste'), false);
  assert.equal(can('accountant', 'stock_records.write'), false);
  assert.deepEqual(permissionsOf('accountant', [], [], false), permissionsOf('accountant'));
});

test('flag on: the accountant counts, writes off, produces and keeps recipes; nothing else moves', () => {
  for (const permission of CALCULATOR_ACCOUNTANT_PERMISSIONS)
    assert.equal(can('accountant', permission, true), true, permission);
  // The manager keeps everything, the shift manager and the analyst gain nothing.
  for (const role of ['manager', 'shift_manager', 'analyst'])
    for (const permission of CALCULATOR_ACCOUNTANT_PERMISSIONS)
      assert.equal(can(role, permission, true), can(role, permission), `${role} ${permission}`);
  // Still never: menu content, approval of links, cancellations, refunds, devices, payroll.
  for (const permission of [
    'records.write',
    'menu_links.approve',
    'orders.cancel',
    'orders.refund',
    'devices.write',
    'workforce.write',
    'stock.settings',
  ])
    assert.equal(can('accountant', permission, true), false, permission);
  assert.doesNotThrow(() => requirePermission('accountant', 'stock.count', true));
  assert.throws(() => requirePermission('accountant', 'stock.count', false), /FORBIDDEN/);
  // permissions[]: P0 order first, then the P1 permissions asked for.
  const listed = permissionsOf(
    'accountant',
    ['stock.reverse', 'menu_links.write', 'menu_links.approve', 'stock_records.write'],
    [],
    true,
  );
  assert.deepEqual(
    listed.filter((p) => BACKOFFICE_PERMISSIONS.includes(p)),
    BACKOFFICE_PERMISSIONS.filter((p) => can('accountant', p, true)),
  );
  assert.deepEqual(listed.slice(-3), ['stock.reverse', 'menu_links.write', 'stock_records.write']);
});

test('a save of an ingredient or a recipe needs stock_records.write only with the flag', () => {
  const id = randomUUID();
  for (const kind of ['ingredient', 'recipe']) {
    const save = Command.parse({ type: 'save', kind, id, expected_revision: 0, payload: {} });
    assert.equal(commandPermission(save), 'records.write', kind);
    assert.equal(commandPermission(save, true), 'stock_records.write', kind);
  }
  for (const kind of ['promo', 'game', 'station', 'employee']) {
    const save = Command.parse({ type: 'save', kind, id, expected_revision: 0, payload: {} });
    assert.equal(commandPermission(save, true), 'records.write', kind);
  }
  const publish = Command.parse({ type: 'publish', kind: 'promo', id, expected_revision: 1 });
  assert.equal(commandPermission(publish, true), 'records.write');
});
