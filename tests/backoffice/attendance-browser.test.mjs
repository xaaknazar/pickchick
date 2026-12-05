// «Явки с кассы» in the real time sheet (cloud 098, Chromium; attendance_ui.py): marks of the cash
// desk arrive through the posSales receiver, «Табель» lists them «с кассы» with «закрыл менеджер
// смены», «Подтвердить» opens the entry with the proposed interval and the manager saves it with a
// reason (the seconds of the marks are kept), the unknown cash desk account is listed apart.
// PostgreSQL schemas of the test, the built cabinet modules and a loopback page as in
// workforce-browser.mjs. Synthetic data only. Screenshots: .local/attendance-ui/. Chromium:
// Playwright's own, or BACKOFFICE_CHROME=<path>.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { provisionCatalogManager } from '../../packages/catalog-admin/dist/index.js';
import {
  Backoffice,
  edgeStaffId,
  grantBackoffice,
} from '../../packages/backoffice-core/dist/index.js';
import { Workforce } from '../../packages/backoffice-core/dist/workforce-store.js';
import { receivePosSales } from '../../packages/pos-order-sync/dist/index.js';
import { withPosSalesDatabases } from '../../packages/pos-order-sync/tests/sales-cloud-fixture.mjs';
import { authFor } from '../helpers/sync.mjs';

const mark = (branch, sequence, fields) => {
  const payload = {
    attendance_id: randomUUID(),
    personal_shift_id: randomUUID(),
    branch_id: branch,
    terminal_id: '10000000-0000-4000-8000-0000000000a1',
    direction: 'in',
    ...fields,
  };
  return {
    event_id: randomUUID(),
    branch_id: branch,
    sequence: String(sequence),
    kind: 'attendance',
    occurred_at: new Date(payload.occurred_at).toISOString(),
    payload,
  };
};

test('«Табель»: marks «с кассы» are confirmed with a reason, unknown accounts listed apart', () =>
  withPosSalesDatabases(async (c) => {
    const manager = await provisionCatalogManager(c.cloud.pool, {
      organization_id: c.org,
      name: 'Синтетический управляющий',
      branch_ids: [c.branch],
    });
    await grantBackoffice(c.cloud.pool, manager.actor_id, c.branch, 'manager');
    const bo = new Backoffice(c.cloud.pool, true),
      workforce = new Workforce(c.cloud.pool, true);
    const request = (command) => ({
      request_id: randomUUID(),
      reason: 'Синтетическая проверка',
      command,
    });
    const cards = {};
    for (const [name, role] of [
      ['Синтетическая Алия', 'cashier'],
      ['Синтетический Ерлан', 'cook'],
    ]) {
      cards[role] = randomUUID();
      await bo.command(
        manager.token,
        c.branch,
        request({
          type: 'save',
          kind: 'employee',
          id: cards[role],
          expected_revision: 0,
          payload: { name, role, active: true, note: '' },
        }),
      );
    }
    const shift = randomUUID();
    const events = [
      mark(c.branch, 1, {
        staff_id: edgeStaffId(cards.cashier, 'cashier'),
        personal_shift_id: shift,
        occurred_at: '2026-09-01T09:00:12.345+05:00',
      }),
      mark(c.branch, 2, {
        staff_id: edgeStaffId(cards.cashier, 'cashier'),
        personal_shift_id: shift,
        direction: 'out',
        occurred_at: '2026-09-01T17:30:05.000+05:00',
        closed_by_staff_id: edgeStaffId(cards.cook, 'shift_manager'),
      }),
      mark(c.branch, 3, {
        staff_id: edgeStaffId(cards.cook, 'kitchen'),
        occurred_at: '2026-09-02T08:00:00+05:00',
      }),
      mark(c.branch, 4, { staff_id: randomUUID(), occurred_at: '2026-09-03T10:00:00+05:00' }),
    ];
    const received = await receivePosSales(c.cloud.pool, authFor(c.identity), { events });
    assert.equal(received.receipts.length, 4);

    const server = createServer(async (req, res) => {
      try {
        const url = new URL(req.url, 'http://127.0.0.1');
        if (url.pathname === '/') {
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.end(`<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>PickChick - явки с кассы</title><link rel="stylesheet" href="/styles.css"><link rel="stylesheet" href="/workforce.css"><style>body{margin:0;background:#f3f5f9}main{padding:24px;max-width:1300px;margin:auto}@media(max-width:700px){main{padding:16px}}</style><main id="app"></main><script type="module">
          import {WorkforceModel} from '/workforce-model.js';import {WorkforceView} from '/workforce.js';import {ApiError} from '/api.js';
          const root=document.querySelector('#app');let view;const render=()=>{root.replaceChildren();view?.render(root)};
          const model=new WorkforceModel(async(path,r)=>{const res=await fetch('/test/'+path,{method:r?.method??'GET',headers:{'Content-Type':'application/json'},...(r?{body:JSON.stringify(r.body)}:{})});const d=await res.json();if(!res.ok)throw new ApiError(d.code,res.status);return d},sessionStorage,render);view=new WorkforceView(model,render);model.month='2026-09-01';await model.scope('${manager.actor_id}','${c.branch}');</script></html>`);
          return;
        }
        if (url.pathname.startsWith('/test/')) {
          let result;
          if (req.method === 'GET')
            result = await workforce.read(manager.token, c.branch, url.searchParams.get('month'));
          else {
            let body = '';
            for await (const chunk of req) body += chunk;
            result = await workforce.command(manager.token, c.branch, JSON.parse(body));
          }
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(result));
          return;
        }
        if (!/^\/[a-z-]+\.(css|js)$/.test(url.pathname)) {
          res.writeHead(404).end();
          return;
        }
        const bytes = await readFile(
          new URL('../../apps/backoffice/dist' + url.pathname, import.meta.url),
        );
        res.setHeader(
          'Content-Type',
          url.pathname.endsWith('.css') ? 'text/css' : 'text/javascript',
        );
        res.end(bytes);
      } catch (e) {
        res
          .writeHead(e.code === 'CONFLICT' || e.code === 'NOT_READY' ? 409 : 400, {
            'Content-Type': 'application/json',
          })
          .end(JSON.stringify({ code: e.code ?? 'INVALID_REQUEST' }));
      }
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      await mkdir('.local/attendance-ui', { recursive: true });
      await new Promise((resolve, reject) => {
        const child = spawn(
          process.env.BACKOFFICE_TEST_PYTHON ?? 'python3',
          ['tests/backoffice/attendance_ui.py', `http://127.0.0.1:${server.address().port}`],
          { stdio: 'inherit' },
        );
        child.on('error', reject);
        child.on('close', (code) =>
          code === 0 ? resolve() : reject(Error('Attendance browser failed: ' + code)),
        );
      });
    } finally {
      await new Promise((r) => server.close(r));
    }
    // The confirmed entry keeps the seconds of the marks and links both of them.
    const [entry] = (
      await c.cloud.pool.query(
        "SELECT payload FROM bo_workforce_records WHERE branch_id=$1 AND kind='time'",
        [c.branch],
      )
    ).rows;
    assert.equal(entry.payload.status, 'approved');
    assert.deepEqual(entry.payload.intervals, [
      { start: '2026-09-01T04:00:12Z', end: '2026-09-01T12:30:05Z' },
    ]);
    assert.equal(entry.payload.source_event_ids.length, 2);
    assert.equal(
      (await workforce.read(manager.token, c.branch, '2026-09-01')).unresolved_events,
      1,
    );
  }));
