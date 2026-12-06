// «Настройки точки» in the real cabinet modules (cloud 102, Chromium; branch_settings_ui.py): the
// legal entity read only, the problems of the form in words, a save with its reason as version 1,
// the receipt preview (Kazakh first and larger), the delivery state, a stale save after a save in
// another window, and the same page at 1280 and 390 px. PostgreSQL schemas of the test, the built
// modules and a loopback page as in event-journal-browser.test.mjs. Synthetic data only.
// Screenshots: .local/branch-settings-ui/. Chromium: Playwright's own, or BACKOFFICE_CHROME=<path>.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile, mkdir } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { provisionCatalogManager } from '../../packages/catalog-admin/dist/index.js';
import { Backoffice, grantBackoffice } from '../../packages/backoffice-core/dist/index.js';
import { designateFirstOwner } from '../../infra/staging/admin-users-owner.mjs';
import { withSyncDatabases } from '../helpers/sync.mjs';

const page = (script) =>
  `<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>PickChick - настройки точки</title><link rel="stylesheet" href="/styles.css"><link rel="stylesheet" href="/inventory.css"><link rel="stylesheet" href="/audit-fixes.css"><style>body{margin:0;background:#f3f5f9}main{padding:24px;max-width:1300px;margin:auto}@media(max-width:700px){main{padding:16px}}</style><main id="app"></main><script type="module">${script}</script></html>`;

const KEY = randomBytes(32).toString('hex');
const ON = { BACKOFFICE_USERS_ENABLED: 'true', BACKOFFICE_USERS_SERVICE_KEY: KEY };

test('«Настройки точки»: read only facts, problems in words, a save with its reason, the preview, a stale save, 1280 and 390 px', () =>
  withSyncDatabases(async (c) => {
    const previous = Object.fromEntries(Object.keys(ON).map((k) => [k, process.env[k]]));
    Object.assign(process.env, ON);
    try {
      const owner = await provisionCatalogManager(c.cloud.pool, {
        organization_id: c.org,
        name: 'Синтетический владелец',
        branch_ids: [c.branch],
      });
      await grantBackoffice(c.cloud.pool, owner.actor_id, c.branch, 'manager');
      const client = await c.cloud.pool.connect();
      try {
        await designateFirstOwner(client, owner.actor_id);
      } finally {
        client.release();
      }
      const bo = new Backoffice(c.cloud.pool, true, {
        rolesEnabled: true,
        discountsEnabled: true,
        registerSettingsDeliveryEnabled: true,
      });
      const first = await bo.branchSettings(owner.token, c.branch);
      assert.equal(first.version, null);
      const bin = first.legal_entity?.bin ?? 'Нет доступа';
      const json = (res, status, body) =>
        res
          .writeHead(status, { 'Content-Type': 'application/json' })
          .end(JSON.stringify(body ?? null));
      const body = async (req) => {
        let text = '';
        for await (const chunk of req) text += chunk;
        return JSON.parse(text || '{}');
      };
      const server = createServer(async (req, res) => {
        try {
          const url = new URL(req.url, 'http://127.0.0.1');
          if (url.pathname === '/') {
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.end(
              page(`import {AdminUsersPage} from '/admin-users.js';import {BranchSettingsView} from '/branch-settings.js';import {parseBranchSettings} from '/branch-settings-model.js';import {ApiError} from '/api.js';
            const root=document.querySelector('#app');let view;const render=()=>{root.replaceChildren();view.render(root)};
            const call=async(path,init)=>{const res=await fetch(path,init);const d=await res.json();if(!res.ok)throw new ApiError(d.code,res.status,d.reason);return d};
            const settings=new BranchSettingsView({load:async()=>parseBranchSettings(await call('/test/settings')),execute:async(command,reason)=>{try{await call('/test/command',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({reason,command})});return null}catch(e){return e}},scope:()=>'owner:${c.branch}',changed:()=>render()});
            view=new AdminUsersPage({load:async()=>{throw new ApiError('NOT_FOUND')},send:async()=>{throw new ApiError('NOT_FOUND')},scope:()=>'owner:${c.branch}',changed:()=>render(),origin:()=>location.origin,users:()=>false,settings:{shown:()=>true,view:settings}});render();`),
            );
            return;
          }
          if (url.pathname === '/test/settings') {
            json(res, 200, await bo.branchSettings(owner.token, c.branch));
            return;
          }
          if (url.pathname === '/test/command' && req.method === 'POST') {
            const { reason, command } = await body(req);
            json(
              res,
              200,
              await bo.command(owner.token, c.branch, {
                request_id: randomUUID(),
                reason,
                command,
              }),
            );
            return;
          }
          // «Another window»: a save on top of the newest version, from the server side.
          if (url.pathname === '/test/other' && req.method === 'POST') {
            const now = await bo.branchSettings(owner.token, c.branch);
            json(
              res,
              200,
              await bo.command(owner.token, c.branch, {
                request_id: randomUUID(),
                reason: 'Правка из другого окна',
                command: {
                  type: 'branch_settings_save',
                  expected_version: now.version ?? 0,
                  settings: { ...now.settings, business_day_start: 0 },
                },
              }),
            );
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
          const status = { NOT_FOUND: 404, FORBIDDEN: 403, CONFLICT: 409, NOT_READY: 503 };
          json(res, status[e.code] ?? 400, { code: e.code ?? 'INVALID_REQUEST', reason: e.reason });
        }
      });
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      try {
        await mkdir('.local/branch-settings-ui', { recursive: true });
        await new Promise((resolve, reject) => {
          const child = spawn(
            process.env.BACKOFFICE_TEST_PYTHON ?? 'python3',
            [
              'tests/backoffice/branch_settings_ui.py',
              `http://127.0.0.1:${server.address().port}`,
              bin,
            ],
            { stdio: 'inherit' },
          );
          child.on('error', reject);
          child.on('close', (code) =>
            code === 0 ? resolve() : reject(Error('Branch settings browser failed: ' + code)),
          );
        });
      } finally {
        await new Promise((r) => server.close(r));
      }
      const last = await bo.branchSettings(owner.token, c.branch);
      assert.deepEqual(
        last.history.map((h) => [h.version, h.reason]),
        [
          [2, 'Правка из другого окна'],
          [1, 'Новый адрес, часы и тексты чека'],
        ],
      );
      assert.equal(last.settings.phone, '+77000000000');
      assert.equal(last.settings.opening_hours[6], null);
      assert.deepEqual(last.settings.receipt.thanks_kk, ['Рахмет, тағы келіңіз!']);
    } finally {
      for (const [k, v] of Object.entries(previous))
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
  }));
