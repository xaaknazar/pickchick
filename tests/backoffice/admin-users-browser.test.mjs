// «Администрирование» in the real cabinet modules (cloud 100, Chromium; admin_users_ui.py): the
// owner invites a person, the one-time link is shown once, an own role is made from the rights of
// the owner, the role is given on the point, the person opens the link and sets a password of 16
// signs, then is disabled, enabled and gets a new link. PostgreSQL schemas of the test, the built
// modules and a loopback page as in workforce-pay-browser.test.mjs. Synthetic data only.
// Screenshots: .local/admin-users-ui/. Chromium: Playwright's own, or BACKOFFICE_CHROME=<path>.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { provisionCatalogManager } from '../../packages/catalog-admin/dist/index.js';
import { AdminUsers, grantBackoffice } from '../../packages/backoffice-core/dist/index.js';
import { designateFirstOwner } from '../../infra/staging/admin-users-owner.mjs';
import { withSyncDatabases } from '../helpers/sync.mjs';

const page = (script) =>
  `<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>PickChick - администрирование</title><link rel="stylesheet" href="/styles.css"><link rel="stylesheet" href="/inventory.css"><link rel="stylesheet" href="/audit-fixes.css"><style>body{margin:0;background:#f3f5f9}main{padding:24px;max-width:1300px;margin:auto}@media(max-width:700px){main{padding:16px}}</style><main id="app"></main><script type="module">${script}</script></html>`;

test('«Пользователи» и «Роли»: invite, own role, the link, disable and a new link in the browser', () =>
  withSyncDatabases(async (c) => {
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
    // «Журнал событий» on, every other feature off: the editor shows audit.read, no discounts.
    const admin = new AdminUsers(c.cloud.pool, {
      enabled: true,
      features: { eventJournalEnabled: true },
    });
    const body = async (req) => {
      let text = '';
      for await (const chunk of req) text += chunk;
      return JSON.parse(text);
    };
    const server = createServer(async (req, res) => {
      try {
        const url = new URL(req.url, 'http://127.0.0.1');
        if (url.pathname === '/') {
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.end(
            page(`import {AdminUsersPage} from '/admin-users.js';import {adminView} from '/admin-users-model.js';import {ApiError} from '/api.js';
            const root=document.querySelector('#app');let view;const render=()=>{root.replaceChildren();view.render(root)};
            const call=async(path,r)=>{const res=await fetch('/test/'+path,{method:r?'POST':'GET',headers:{'Content-Type':'application/json'},...(r?{body:JSON.stringify(r)}:{})});const d=await res.json();if(!res.ok)throw new ApiError(d.code,res.status,d.reason);return d};
            view=new AdminUsersPage({load:async()=>adminView(await call('users'),'${c.branch}'),send:(reason,command)=>call('commands',{reason,command}),scope:()=>'owner:${c.branch}',changed:render,origin:()=>location.origin});render();`),
          );
          return;
        }
        if (url.pathname === '/invite') {
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.end(
            page(`import {InvitePage} from '/admin-users.js';import {inviteFromHash} from '/admin-users-model.js';import {ApiError} from '/api.js';
            const root=document.querySelector('#app');const token=inviteFromHash(location.hash);history.replaceState(null,'',location.pathname);
            const call=async(r)=>{const res=await fetch('/test/session',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(r)});const d=await res.json();if(!res.ok)throw new ApiError(d.code,res.status,d.reason);return d};
            let done=false;const render=()=>{if(done){const p=document.createElement('p');p.dataset.testid='signed-in';p.textContent='Вы вошли в кабинет.';root.replaceChildren(p);return}view.render(root)};
            const view=new InvitePage(token,{info:(invite)=>call({action:'invite',invite}),accept:async(invite,password,remember)=>{await call({action:'accept',invite,password,remember});done=true;render()},leave:()=>{location.href='/'},enabled:()=>true},render);render();`),
          );
          return;
        }
        if (url.pathname.startsWith('/test/')) {
          let result;
          if (url.pathname === '/test/users') result = await admin.read(owner.token, c.branch);
          else if (url.pathname === '/test/commands')
            result = await admin.command(owner.token, c.branch, await body(req));
          else if (url.pathname === '/test/session') {
            result = await admin.session(await body(req));
            // The cabinet server keeps the session token; the browser never sees it.
            if (result.token) result = { ok: true };
          } else throw Object.assign(new Error(), { code: 'NOT_FOUND' });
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
        const status =
          e.code === 'NOT_FOUND'
            ? 404
            : e.code === 'CONFLICT' || e.code === 'NOT_READY'
              ? 409
              : 400;
        res
          .writeHead(status, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ code: e.code ?? 'INVALID_REQUEST', reason: e.reason }));
      }
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      await mkdir('.local/admin-users-ui', { recursive: true });
      await new Promise((resolve, reject) => {
        const child = spawn(
          process.env.BACKOFFICE_TEST_PYTHON ?? 'python3',
          ['tests/backoffice/admin_users_ui.py', `http://127.0.0.1:${server.address().port}`],
          { stdio: 'inherit' },
        );
        child.on('error', reject);
        child.on('close', (code) =>
          code === 0 ? resolve() : reject(Error('Admin users browser failed: ' + code)),
        );
      });
    } finally {
      await new Promise((r) => server.close(r));
    }
    const account = (
      await c.cloud.pool.query(
        `SELECT a.state,a.invite_hash IS NOT NULL invited,a.password_hash IS NOT NULL has_password
         FROM bo_cabinet_accounts a WHERE a.username='synth.cook'`,
      )
    ).rows[0];
    // After the reset: a new link, the old password gone.
    assert.deepEqual(account, { state: 'invited', invited: true, has_password: false });
    const actions = (
      await c.cloud.pool.query(
        `SELECT action FROM bo_access_audit WHERE organization_id=$1 ORDER BY created_at,id`,
        [c.org],
      )
    ).rows.map((r) => r.action);
    assert.deepEqual(actions, [
      'owner',
      'invite',
      'save_role',
      'set_role',
      'disable',
      'enable',
      'reset_password',
    ]);
    const role = (
      await c.cloud.pool.query(
        `SELECT name,base_role,permissions FROM bo_roles WHERE organization_id=$1`,
        [c.org],
      )
    ).rows;
    assert.deepEqual(role, [
      { name: 'Кассир плюс', base_role: 'analyst', permissions: role[0].permissions },
    ]);
    assert.ok(role[0].permissions.includes('stops.write'));
    assert.ok(!role[0].permissions.includes('admin.users'));
  }));
