// «Журнал событий» in the real cabinet modules (cloud 101, Chromium; event_journal_ui.py): the cash
// desk rows of the posSales receiver and a cabinet change of today in one list, the type filter,
// the CSV (BOM, «;», no formula from a reason), refusals in words, and the same page at 1280 and
// 390 px. PostgreSQL schemas of the test, the built modules and a loopback page as in
// admin-users-browser.test.mjs. Synthetic data only. Screenshots: .local/event-journal-ui/.
// Chromium: Playwright's own, or BACKOFFICE_CHROME=<path>.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { readFile, mkdir } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { provisionCatalogManager } from '../../packages/catalog-admin/dist/index.js';
import {
  Backoffice,
  EventJournal,
  edgeStaffId,
  grantBackoffice,
} from '../../packages/backoffice-core/dist/index.js';
import { receivePosSales } from '../../packages/pos-order-sync/dist/index.js';
import { withPosSalesDatabases } from '../../packages/pos-order-sync/tests/sales-cloud-fixture.mjs';
import { authFor } from '../helpers/sync.mjs';

const page = (script) =>
  `<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>PickChick - журнал событий</title><link rel="stylesheet" href="/styles.css"><link rel="stylesheet" href="/inventory.css"><link rel="stylesheet" href="/audit-fixes.css"><style>body{margin:0;background:#f3f5f9}main{padding:24px;max-width:1300px;margin:auto}@media(max-width:700px){main{padding:16px}}</style><main id="app"></main><script type="module">${script}</script></html>`;

test('«Журнал событий»: the cash desk and the cabinet of today, a filter, the CSV, 1280 and 390 px', () =>
  withPosSalesDatabases(async (c) => {
    const manager = await provisionCatalogManager(c.cloud.pool, {
      organization_id: c.org,
      name: 'Синтетический управляющий',
      branch_ids: [c.branch],
    });
    await grantBackoffice(c.cloud.pool, manager.actor_id, c.branch, 'manager');
    const card = randomUUID();
    await new Backoffice(c.cloud.pool, true).command(manager.token, c.branch, {
      request_id: randomUUID(),
      reason: 'Новая кассирша на точке',
      command: {
        type: 'save',
        kind: 'employee',
        id: card,
        expected_revision: 0,
        payload: { name: 'Синтетическая Алия', role: 'cashier', active: true, note: '' },
      },
    });
    const staff = edgeStaffId(card, 'cashier');
    const at = (minutesAgo) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
    const terminal = randomUUID();
    const audit = (sequence, minutesAgo, fields) => {
      const payload = {
        audit_id: randomUUID(),
        branch_id: c.branch,
        staff_id: staff,
        action: 'staff.pin_login',
        resource_id: randomUUID(),
        occurred_at: at(minutesAgo),
        terminal_id: terminal,
        ...fields,
      };
      return {
        event_id: randomUUID(),
        branch_id: c.branch,
        sequence: String(sequence),
        kind: 'audit',
        occurred_at: payload.occurred_at,
        payload,
      };
    };
    const events = [
      audit(1, 3),
      audit(2, 2, {
        action: 'cash_shift.movement',
        details: {
          cash_shift_id: randomUUID(),
          direction: 'in',
          amount_minor: '1234550',
          reason: '=SUM(A1) размен',
        },
      }),
      audit(3, 1, {
        staff_id: randomUUID(),
        staff_name: 'Синтетический гость кассы',
        action: 'ordering.closed',
      }),
    ];
    const answer = await receivePosSales(c.cloud.pool, authFor(c.identity), { events });
    assert.equal(answer.receipts.length, 3);

    const journal = new EventJournal(c.cloud.pool, { enabled: true });
    const server = createServer(async (req, res) => {
      try {
        const url = new URL(req.url, 'http://127.0.0.1');
        if (url.pathname === '/') {
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.end(
            page(`import {AdminUsersPage} from '/admin-users.js';import {EventJournalView} from '/event-journal.js';import {parseJournal} from '/event-journal-model.js';import {ApiError} from '/api.js';
            const root=document.querySelector('#app');let view;const render=()=>{root.replaceChildren();view.render(root)};
            const call=async(query)=>{const res=await fetch('/test/journal'+(query?'?'+query:''));const d=await res.json();if(!res.ok)throw new ApiError(d.code,res.status,d.reason);return d};
            const journal=new EventJournalView({load:async(q)=>parseJournal(await call(q)),scope:()=>'manager:${c.branch}',changed:()=>render(),manyBranches:()=>false});
            view=new AdminUsersPage({load:async()=>{throw new ApiError('NOT_FOUND')},send:async()=>{throw new ApiError('NOT_FOUND')},scope:()=>'manager:${c.branch}',changed:()=>render(),origin:()=>location.origin,users:()=>false,journal:{shown:()=>true,view:journal}});render();`),
          );
          return;
        }
        if (url.pathname === '/test/journal') {
          const result = await journal.read(
            manager.token,
            c.branch,
            Object.fromEntries(url.searchParams),
          );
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
          .writeHead(e.code === 'NOT_FOUND' ? 404 : 400, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ code: e.code ?? 'INVALID_REQUEST', reason: e.reason }));
      }
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      await mkdir('.local/event-journal-ui', { recursive: true });
      await new Promise((resolve, reject) => {
        const child = spawn(
          process.env.BACKOFFICE_TEST_PYTHON ?? 'python3',
          ['tests/backoffice/event_journal_ui.py', `http://127.0.0.1:${server.address().port}`],
          { stdio: 'inherit' },
        );
        child.on('error', reject);
        child.on('close', (code) =>
          code === 0 ? resolve() : reject(Error('Event journal browser failed: ' + code)),
        );
      });
    } finally {
      await new Promise((r) => server.close(r));
    }
  }));
