// Бухгалтер-калькулятор (owner 28.11.2026, BACKOFFICE_CALCULATOR_ENABLED) in the real back office
// (Chromium; calculator_ui.py): «Калькуляция» with the dish food cost from the published menu and
// a semi-finished good per kilogram, the count sheet buttons, the accountant who keeps the
// ingredients, and the shift manager without the money. Real API and PostgreSQL behind the
// operator proxy. Synthetic data only. Screenshots: .local/backoffice-calculator/.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { withCatalog } from './helpers.mjs';
import { provisionCatalogManager } from '../../packages/catalog-admin/dist/index.js';
import { designateBackoffice, grantBackoffice } from '../../packages/backoffice-core/dist/index.js';
import { publishDiscountCatalog } from '../../packages/backoffice-core/tests/discounts-fixture.mjs';

async function person(ctx, name, designation) {
  const login = await provisionCatalogManager(ctx.cloud.pool, {
    organization_id: ctx.org,
    name,
    branch_ids: [ctx.branch],
  });
  await grantBackoffice(ctx.cloud.pool, login.actor_id, ctx.branch, 'analyst');
  await designateBackoffice(ctx.cloud.pool, login.actor_id, ctx.branch, designation, 'Синтетика');
  return login;
}
async function seed(ctx) {
  const run = (command) =>
    ctx.backoffice.command(ctx.manager.token, ctx.branch, {
      request_id: randomUUID(),
      reason: 'Синтетическая подготовка',
      command,
    });
  const ids = {};
  for (const [key, name, unit] of [
    ['wing', 'Синтетическое крыло', 'pcs'],
    ['flour', 'Синтетическая мука', 'g'],
    ['spice', 'Синтетические специи', 'g'],
    ['breading', 'Синтетическая панировка', 'g'],
  ]) {
    ids[key] = randomUUID();
    await run({
      type: 'save',
      kind: 'ingredient',
      id: ids[key],
      expected_revision: 0,
      payload: { name, unit, minimum: '0', active: true },
    });
  }
  for (const [id, quantity, value] of [
    [ids.wing, '100', '1500000'],
    [ids.flour, '10000', '600000'],
  ])
    await run({
      type: 'stock',
      kind: 'receipt',
      reference: 'SYN-1',
      meta: { supplier_kind: 'supplier', document_date: '2026-11-28' },
      lines: [{ ingredient_id: id, quantity, value_minor: value, expected_revision: 0 }],
    });
  ids.breadingRecipe = randomUUID();
  await run({
    type: 'save',
    kind: 'recipe',
    id: ids.breadingRecipe,
    expected_revision: 0,
    payload: {
      name: 'Синтетическая панировка',
      product_id: 'ttk:breading',
      output_ingredient_id: ids.breading,
      yield_quantity: '1000',
      lines: [
        { ingredient_id: ids.flour, quantity: '900' },
        { ingredient_id: ids.spice, quantity: '100' },
      ],
    },
  });
  ids.wingsRecipe = randomUUID();
  await run({
    type: 'save',
    kind: 'recipe',
    id: ids.wingsRecipe,
    expected_revision: 0,
    payload: {
      name: 'Синтетические крылья',
      product_id: 'wings',
      output_ingredient_id: null,
      yield_quantity: '1',
      lines: [
        { ingredient_id: ids.wing, quantity: '4' },
        { ingredient_id: ids.breading, quantity: '50' },
      ],
    },
  });
  return ids;
}
async function browser(ctx, extra) {
  const output = new URL('../../.local/backoffice-calculator/', import.meta.url);
  await mkdir(output, { recursive: true, mode: 0o700 });
  const temp = await mkdtemp(fileURLToPath(new URL('run-', output))),
    file = temp + '/fixture.json';
  try {
    await writeFile(
      file,
      JSON.stringify({
        url: ctx.url + '/backoffice/',
        branch: ctx.branch,
        manager: ctx.manager,
        output: fileURLToPath(output),
        ...extra,
      }),
      { mode: 0o600 },
    );
    return await new Promise((resolve, reject) => {
      const child = spawn(
        process.env.BACKOFFICE_TEST_PYTHON ?? 'python3',
        [fileURLToPath(new URL('calculator_ui.py', import.meta.url)), file],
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
        if (signal) reject(new Error(`Calculator browser terminated by ${signal}`));
        else resolve(code);
      });
    });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

test('calculator on: «Калькуляция», count sheets and the accountant at 1440 and 390 px', () =>
  withCatalog(
    async (ctx) => {
      await publishDiscountCatalog(ctx);
      const ids = await seed(ctx);
      const accountant = await person(ctx, 'Синтетический бухгалтер', 'accountant');
      const shift = await person(ctx, 'Синтетический начальник смены', 'shift_manager');
      assert.equal(await browser(ctx, { ...ids, accountant, shift }), 0, 'calculator must pass');
    },
    { staticPrefix: '/backoffice', roles: true, stockV2: true, calculator: true },
  ));
