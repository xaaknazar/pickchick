// «Персонал», slice 3 in the real «Смены» tab (cloud 099, Chromium; workforce_pay_ui.py): a pay
// scheme of a position is added where the rates are, «Начисления» shows the statement with its
// four columns «до проверки бухгалтером», the staff meals of the month from cloud_pos_sales (one
// matched by the name of the card, one marked «Не удерживать»), a payment added and voided with a
// reason, the overpayment in red and the CSV. PostgreSQL schemas of the test, the built cabinet
// modules and a loopback page as in attendance-browser.test.mjs. Synthetic data only.
// Screenshots: .local/workforce-pay-ui/. Chromium: Playwright's own, or BACKOFFICE_CHROME=<path>.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { provisionCatalogManager } from '../../packages/catalog-admin/dist/index.js';
import { Backoffice, grantBackoffice } from '../../packages/backoffice-core/dist/index.js';
import { Workforce } from '../../packages/backoffice-core/dist/workforce-store.js';
import { withPosSalesDatabases } from '../../packages/pos-order-sync/tests/sales-cloud-fixture.mjs';

test('«Начисления»: scheme, statement, staff meals and payments in the browser', () =>
  withPosSalesDatabases(async (c) => {
    const manager = await provisionCatalogManager(c.cloud.pool, {
      organization_id: c.org,
      name: 'Синтетический управляющий',
      branch_ids: [c.branch],
    });
    await grantBackoffice(c.cloud.pool, manager.actor_id, c.branch, 'manager');
    const bo = new Backoffice(c.cloud.pool, true, { staffPositionsEnabled: true }),
      workforce = new Workforce(c.cloud.pool, true);
    const request = (command) => ({
      request_id: randomUUID(),
      reason: 'Синтетическая проверка',
      command,
    });
    const erlan = randomUUID();
    await bo.command(
      manager.token,
      c.branch,
      request({
        type: 'save',
        kind: 'employee',
        id: erlan,
        expected_revision: 0,
        payload: {
          name: 'Синтетический Ерлан',
          role: 'cook',
          active: true,
          note: '',
          position_code: 'fryer',
        },
      }),
    );
    await workforce.command(
      manager.token,
      c.branch,
      request({
        type: 'save',
        kind: 'time',
        id: randomUUID(),
        expected_revision: 0,
        payload: {
          employee_id: erlan,
          date: '2026-11-03',
          status: 'approved',
          attendance: 'worked',
          intervals: [{ start: '2026-11-03T09:00:00+05:00', end: '2026-11-03T17:00:00+05:00' }],
          source_event_ids: [],
          note: 'Проверено по журналу',
        },
      }),
    );
    // Staff meals as the posSales projection stores them (073).
    for (const [beneficiary, date, total, number] of [
      ['Синтетический Ерлан', '2026-11-03', '120000', 11],
      ['Гость Синтетический', '2026-11-05', '25000', 12],
    ]) {
      const shift = randomUUID();
      await c.cloud.pool.query(
        `INSERT INTO cloud_pos_sales(order_id,branch_id,device_id,shift_id,terminal_id,cashier_staff_id,
         display_number,sold_at,business_date,sales_channel,service_mode,revenue_kind,subtotal_minor,
         discount_minor,total_minor,beneficiary,release_id,menu_version,lines,state,last_sequence)
         VALUES($1,$2,$3,$4,$4,$4,$5,$6::timestamptz,$6::date,'hall','takeaway','staff_meal',$7,0,$7,$8,
           $4,1,'[]','paid',1)`,
        [
          randomUUID(),
          c.branch,
          c.device,
          shift,
          number,
          date + 'T12:00:00+05:00',
          total,
          beneficiary,
        ],
      );
    }

    const server = createServer(async (req, res) => {
      try {
        const url = new URL(req.url, 'http://127.0.0.1');
        if (url.pathname === '/') {
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.end(`<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>PickChick - начисления</title><link rel="stylesheet" href="/styles.css"><link rel="stylesheet" href="/workforce.css"><style>body{margin:0;background:#f3f5f9}main{padding:24px;max-width:1300px;margin:auto}@media(max-width:700px){main{padding:16px}}</style><main id="app"></main><script type="module">
          import {WorkforceModel} from '/workforce-model.js';import {WorkforceView} from '/workforce.js';import {ApiError} from '/api.js';
          const root=document.querySelector('#app');let view;const render=()=>{root.replaceChildren();view?.render(root)};
          const model=new WorkforceModel(async(path,r)=>{const res=await fetch('/test/'+path,{method:r?.method??'GET',headers:{'Content-Type':'application/json'},...(r?{body:JSON.stringify(r.body)}:{})});const d=await res.json();if(!res.ok)throw new ApiError(d.code,res.status);return d},sessionStorage,render);view=new WorkforceView(model,render);model.month='2026-11-01';await model.scope('${manager.actor_id}','${c.branch}');</script></html>`);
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
      await mkdir('.local/workforce-pay-ui', { recursive: true });
      await new Promise((resolve, reject) => {
        const child = spawn(
          process.env.BACKOFFICE_TEST_PYTHON ?? 'python3',
          ['tests/backoffice/workforce_pay_ui.py', `http://127.0.0.1:${server.address().port}`],
          { stdio: 'inherit' },
        );
        child.on('error', reject);
        child.on('close', (code) =>
          code === 0 ? resolve() : reject(Error('Workforce pay browser failed: ' + code)),
        );
      });
    } finally {
      await new Promise((r) => server.close(r));
    }
    const records = (
      await c.cloud.pool.query(
        'SELECT kind,payload FROM bo_workforce_records WHERE branch_id=$1 ORDER BY kind',
        [c.branch],
      )
    ).rows;
    const scheme = records.find((r) => r.kind === 'pay_scheme').payload;
    assert.deepEqual(scheme, {
      position_code: 'fryer',
      type: 'shift',
      amount_minor: '800000',
      meal_policy: 'over_limit',
      meal_limit_minor: '100000',
      effective_from: '2026-11-01',
    });
    const payment = records.find((r) => r.kind === 'payment').payload;
    assert.equal(payment.status, 'voided');
    assert.equal(payment.void_reason, 'Ошибочная выплата');
    assert.deepEqual(records.find((r) => r.kind === 'meal_match').payload, {
      month: '2026-11-01',
      beneficiary: 'гость синтетический',
      employee_id: null,
    });
  }));
