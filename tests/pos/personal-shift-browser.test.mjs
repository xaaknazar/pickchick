import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { withSyncDatabases, running } from '../helpers/sync.mjs';
import { applyMenu, publishMenu } from '@pickchick/menu-sync';
import { provisionStaff, setStaffPin, setOrdering } from '@pickchick/local-orders';
import { createEdge } from '@pickchick/edge';
import { createPosServer } from '../../apps/pos/server.mjs';

const auth = (c) => ({ sessionId: c.session_id, token: c.token });
const names = (ru) => ({ ru, kk: ru });

/**
 * «Явки с кассы» (edge 036) at the cash desk, on the real edge: a cashier without a cash shift
 * marks attendance alone, the shift manager starts their own shift after the PIN, lists the open
 * shifts, closes the cashier's one and ends their own; the next sign-in is offered again.
 */
test('POS personal shift: «Начать смену» after PIN, alone without a cash shift, «Открытые смены», «Закончить смену»', async () => {
  await withSyncDatabases(async (ctx) => {
    const category = randomUUID();
    await applyMenu(
      ctx.edge.pool,
      ctx.branch,
      await publishMenu(ctx.cloud.pool, {
        schema_version: 1,
        release_id: randomUUID(),
        branch_id: ctx.branch,
        version: 1,
        published_at: new Date().toISOString(),
        items: [
          {
            product_id: randomUUID(),
            variant_id: randomUUID(),
            category_id: category,
            name: names('Комбо дня'),
            currency: 'KZT',
            price_minor: '250000',
            sort_order: 0,
          },
        ],
        categories: [{ id: category, source_id: 'combo', name: names('Комбо'), sort_order: 0 }],
      }),
    );
    const terminal = randomUUID();
    const manager = await provisionStaff(ctx.edge.pool, ctx.branch, {
      staff_id: randomUUID(),
      terminal_id: terminal,
      name: 'Асель Нурланова',
      role: 'shift_manager',
    });
    const cashier = await provisionStaff(ctx.edge.pool, ctx.branch, {
      staff_id: randomUUID(),
      terminal_id: terminal,
      name: 'Данияр Сапаров',
      role: 'cashier',
    });
    await setOrdering(ctx.edge.pool, ctx.branch, auth(manager), randomUUID(), true, {
      expected_version: 1,
    });
    await setStaffPin(ctx.edge.pool, ctx.branch, auth(manager), '2468');
    await setStaffPin(ctx.edge.pool, ctx.branch, auth(cashier), '1357');
    const edge = await running(createEdge, ctx.edge.config);
    const pos = createPosServer({
      edgePort: Number(new URL(edge.url).port),
      branchLabel: 'Абая 62',
      categories: { [category]: 'Комбо' },
      terminalId: terminal,
      appVersion: '0.5.0',
    });
    await new Promise((r) => pos.listen(0, '127.0.0.1', r));
    const output = new URL('../../.local/pos-personal-shift/', import.meta.url);
    await mkdir(output, { recursive: true, mode: 0o700 });
    const temp = await mkdtemp(fileURLToPath(new URL('run-', output)));
    try {
      const file = temp + '/fixture.json';
      await writeFile(
        file,
        JSON.stringify({
          url: `http://127.0.0.1:${pos.address().port}`,
          manager: 'Асель Нурланова',
          cashier: 'Данияр Сапаров',
          output: fileURLToPath(output),
        }),
        { mode: 0o600 },
      );
      const exit = await new Promise((resolve, reject) => {
        const child = spawn(
          process.env.POS_TEST_PYTHON ?? 'python3',
          [fileURLToPath(new URL('personal_shift_ui.py', import.meta.url)), file],
          { stdio: ['ignore', 'pipe', 'pipe'] },
        );
        child.stdout.on('data', (d) => process.stdout.write(d));
        child.stderr.on('data', (d) => process.stderr.write(d));
        child.on('error', reject);
        child.on('exit', resolve);
      });
      assert.equal(exit, 0, 'Browser scenario must pass');

      // Two shifts, both closed: the cashier's by the shift manager, the manager's by themself.
      const shifts = (
        await ctx.edge.pool.query(
          `SELECT staff_id,state,closed_by_staff_id,terminal_id,closed_terminal_id
           FROM local_personal_shifts ORDER BY opened_at`,
        )
      ).rows;
      assert.deepEqual(shifts, [
        {
          staff_id: cashier.staff_id,
          state: 'closed',
          closed_by_staff_id: manager.staff_id,
          terminal_id: terminal,
          closed_terminal_id: terminal,
        },
        {
          staff_id: manager.staff_id,
          state: 'closed',
          closed_by_staff_id: manager.staff_id,
          terminal_id: terminal,
          closed_terminal_id: terminal,
        },
      ]);
      const marks = (
        await ctx.edge.pool.query(
          'SELECT id,staff_id,direction,closed_by_staff_id FROM local_attendance_marks ORDER BY occurred_at,direction',
        )
      ).rows;
      assert.deepEqual(
        marks.map((m) => [m.staff_id, m.direction, m.closed_by_staff_id]),
        [
          [cashier.staff_id, 'in', null],
          [manager.staff_id, 'in', null],
          [cashier.staff_id, 'out', manager.staff_id],
          [manager.staff_id, 'out', null],
        ],
      );
      // Every mark is one posSales event, in the order it happened.
      const events = (
        await ctx.edge.pool.query(
          "SELECT entity_id FROM pos_sale_outbox WHERE kind='attendance' ORDER BY sequence",
        )
      ).rows.map((r) => r.entity_id);
      assert.deepEqual(
        events,
        marks.map((m) => m.id),
      );
      // Selling was never blocked: the cash shift is open as before.
      assert.equal(
        (
          await ctx.edge.pool.query(
            "SELECT count(*)::int AS n FROM local_cash_shifts WHERE state='open'",
          )
        ).rows[0].n,
        1,
      );
    } finally {
      await new Promise((r) => pos.close(r));
      await edge.app.close();
      await rm(temp, { recursive: true, force: true });
    }
  });
});
