// «Номенклатура и техкарты» (owner 01.12.2026, cloud 084) in the real back office (Chromium;
// nomenclature_ui.py): the list with the iiko tabs, search and group filter, the card with its
// dated versions, брутто/нетто/выход and the cost, the nested заготовка, and the shift manager
// without the money. Real API and PostgreSQL behind the operator proxy. Synthetic data only.
// Screenshots: .local/backoffice-nomenclature/.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { withCatalog } from './helpers.mjs';
import { provisionCatalogManager } from '../../packages/catalog-admin/dist/index.js';
import { designateBackoffice, grantBackoffice } from '../../packages/backoffice-core/dist/index.js';
import { applyIikoExport, prepareIikoExport } from '../../infra/staging/nomenclature-owner.mjs';
import {
  I,
  syntheticIikoExport,
} from '../../packages/backoffice-core/tests/nomenclature-fixture.mjs';

async function load(ctx) {
  const input = syntheticIikoExport();
  const client = await ctx.cloud.pool.connect();
  try {
    await client.query('BEGIN');
    await applyIikoExport(client, ctx.org, prepareIikoExport(input), {
      sha256: createHash('sha256').update(JSON.stringify(input)).digest('hex'),
    });
    await client.query('COMMIT');
  } finally {
    client.release();
  }
}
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
async function browser(ctx, extra) {
  const output = new URL('../../.local/backoffice-nomenclature/', import.meta.url);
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
        items: I,
        ...extra,
      }),
      { mode: 0o600 },
    );
    return await new Promise((resolve, reject) => {
      const child = spawn(
        process.env.BACKOFFICE_TEST_PYTHON ?? 'python3',
        [fileURLToPath(new URL('nomenclature_ui.py', import.meta.url)), file],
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
        if (signal) reject(new Error(`Nomenclature browser terminated by ${signal}`));
        else resolve(code);
      });
    });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

test('«Номенклатура и техкарты»: list, card, versions and cost at 1440 and 390 px', () =>
  withCatalog(
    async (ctx) => {
      await load(ctx);
      const shift = await person(ctx, 'Синтетический начальник смены', 'shift_manager');
      assert.equal(await browser(ctx, { shift }), 0, 'nomenclature must pass');
    },
    { staticPrefix: '/backoffice', roles: true, stockV2: true, calculator: true },
  ));
