// «Администрирование», slice 1 «Пользователи и роли» over HTTP (cloud 100;
// docs/operations/backoffice-admin.md «Срез 1»): the first owner from the owner tool, an invite,
// the password set by the person through the internal route of the cabinet server, a cabinet
// session bearer on every cabinet module, the pause after five failures, own roles, disabling
// that ends the session at once, the protected last owner, the grants of the API role, the flag
// off (nothing of 100 is read) and /health/ready. Synthetic names and passwords only.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createApi } from '@pickchick/api';
import { provisionCatalogManager } from '../../packages/catalog-admin/dist/index.js';
import { SYSTEM_ROLE_IDS, grantBackoffice } from '../../packages/backoffice-core/dist/index.js';
import { withSyncDatabases, running, request } from '../helpers/sync.mjs';
import { designateFirstOwner } from '../../infra/staging/admin-users-owner.mjs';
import { adminUsersGrants } from '../../infra/staging/admin-users-grants.mjs';
import { main as accounts } from '../../infra/backoffice-login/accounts.mjs';
import { passwordHash } from '../../apps/backoffice/staff-auth.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const KEY = randomBytes(32).toString('hex');
const PASSWORD = 'Синтетический-пароль-2026';

async function withEnv(values, run) {
  const previous = Object.fromEntries(Object.keys(values).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(values))
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  try {
    return await run();
  } finally {
    for (const [k, v] of Object.entries(previous))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  }
}
const ON = { BACKOFFICE_USERS_ENABLED: 'true', BACKOFFICE_USERS_SERVICE_KEY: KEY };
const OFF = { BACKOFFICE_USERS_ENABLED: undefined, BACKOFFICE_USERS_SERVICE_KEY: undefined };
async function api(c, run) {
  const server = await running(createApi, {
    ...c.cloud.config,
    backofficeEnabled: true,
    catalogAdminEnabled: true,
  });
  try {
    return await run(server.url);
  } finally {
    await server.app.close();
  }
}
const json = async (response) => ({ status: response.status, body: await response.json() });
const get = (url, token) =>
  request(url, { headers: { Authorization: `Bearer ${token}` } }).then(json);
const post = (url, token, body) =>
  request(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).then(json);
const sessions = (url, body, key = KEY) =>
  request(`${url}/internal/v1/backoffice/sessions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  }).then(json);

/** An organization with two points, a legacy owner (file login token) and the first owner. */
const setup = (run, options) =>
  withSyncDatabases(async (c) => {
    const second = randomUUID();
    await c.cloud.pool.query(
      `INSERT INTO branches(id,organization_id,legal_entity_id,code,name)
       SELECT $1,organization_id,legal_entity_id,'SYNC2','Synthetic second' FROM branches WHERE id=$2`,
      [second, c.branch],
    );
    const owner = await provisionCatalogManager(c.cloud.pool, {
      organization_id: c.org,
      name: 'Синтетический владелец',
      branch_ids: [c.branch, second],
    });
    await grantBackoffice(c.cloud.pool, owner.actor_id, c.branch, 'manager');
    await grantBackoffice(c.cloud.pool, owner.actor_id, second, 'manager');
    const q = async (sql, params) => (await c.cloud.pool.query(sql, params)).rows;
    await run({ ...c, second, owner, q });
  }, options);

const admin = (url, c, token, branch = c.branch) => ({
  read: () => get(`${url}/v1/admin/backoffice/branches/${branch}/admin/users`, token),
  send: (command, reason = 'Синтетическая проверка доступа') =>
    post(`${url}/v1/admin/backoffice/branches/${branch}/admin/commands`, token, {
      reason,
      command,
    }),
});

test('100: invite, own password, session bearer everywhere, pause, disable ends the session', () =>
  setup(async (c) => {
    // The first owner: only the owner tool gives it, and only once per organization.
    const client = await c.cloud.pool.connect();
    try {
      assert.deepEqual(await designateFirstOwner(client, c.owner.actor_id), {
        owner: c.owner.actor_id,
        branches: 2,
      });
      await assert.rejects(designateFirstOwner(client, c.owner.actor_id), /already has an owner/);
    } finally {
      client.release();
    }
    await withEnv(ON, () =>
      api(c, async (url) => {
        const ready = await request(`${url}/health/ready`);
        assert.equal(ready.status, 200);
        await ready.body?.cancel();
        const owner = admin(url, c, c.owner.token);
        const first = await owner.read();
        assert.equal(first.status, 200, JSON.stringify(first.body));
        assert.ok(first.body.me.permissions.includes('admin.users'));
        assert.deepEqual(
          first.body.roles.filter((r) => r.system).map((r) => r.name),
          ['Владелец', 'Управляющий', 'Старший смены', 'Бухгалтер', 'Аналитик'],
        );
        assert.equal(first.body.users.length, 1);
        assert.equal(first.body.users[0].roles[0].role_code, 'owner');
        assert.equal(first.body.users[0].account, 'operator');
        // The owner sees admin.users in the branch answer too.
        const branchRead = await get(
          `${url}/v1/admin/backoffice/branches/${c.branch}`,
          c.owner.token,
        );
        assert.equal(branchRead.status, 200);
        assert.equal(branchRead.body.capabilities.admin_users, true);
        assert.equal(branchRead.body.effective_role, 'manager');
        assert.equal(branchRead.body.role_name, 'Владелец');

        // Invite a shift manager on the first point.
        const invited = await owner.send({
          type: 'invite',
          name: 'Синтетическая старшая смены',
          username: 'synth.shift',
          branch_id: c.branch,
          role_id: SYSTEM_ROLE_IDS.shift_manager,
        });
        assert.equal(invited.status, 200, JSON.stringify(invited.body));
        assert.match(invited.body.invite_token, /^[a-f0-9]{64}$/);
        const person = invited.body.actor_id;
        // Only the hash is kept, the token is never readable again.
        const [account] = await c.q('SELECT * FROM bo_cabinet_accounts WHERE actor_id=$1', [
          person,
        ]);
        assert.equal(account.state, 'invited');
        assert.notEqual(account.invite_hash, invited.body.invite_token);
        assert.equal(
          (await owner.send({ ...invitedCommand(c), username: 'synth.shift' })).body.error?.code,
          'USERNAME_TAKEN',
        );

        // The internal route: only with the service key.
        assert.equal(
          (
            await sessions(
              url,
              { action: 'invite', invite: invited.body.invite_token },
              'f'.repeat(64),
            )
          ).status,
          401,
        );
        const info = await sessions(url, { action: 'invite', invite: invited.body.invite_token });
        assert.deepEqual(info, {
          status: 200,
          body: { username: 'synth.shift', name: 'Синтетическая старшая смены' },
        });
        const short = await sessions(url, {
          action: 'accept',
          invite: invited.body.invite_token,
          password: 'короткий',
          remember: false,
        });
        assert.equal(short.status, 400);
        const accepted = await sessions(url, {
          action: 'accept',
          invite: invited.body.invite_token,
          password: PASSWORD,
          remember: false,
        });
        assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
        assert.equal(accepted.body.username, 'synth.shift');
        const hours = (Date.parse(accepted.body.expires_at) - Date.now()) / 3600_000;
        assert.ok(hours > 11.9 && hours <= 12, String(hours));
        // The invite is single use.
        assert.equal(
          (await sessions(url, { action: 'invite', invite: invited.body.invite_token })).status,
          404,
        );

        // The session bearer works on every cabinet module, with the role of the cabinet.
        const token = accepted.body.token;
        const branches = await get(`${url}/v1/admin/catalog/branches`, token);
        assert.equal(branches.status, 200);
        assert.deepEqual(
          branches.body.branches.map((b) => b.id),
          [c.branch],
        );
        const mine = await get(`${url}/v1/admin/backoffice/branches/${c.branch}`, token);
        assert.equal(mine.status, 200);
        assert.equal(mine.body.effective_role, 'shift_manager');
        assert.ok(!mine.body.permissions.includes('finance.read'));
        assert.equal(mine.body.capabilities.admin_users, undefined);
        assert.equal(
          (await get(`${url}/v1/admin/backoffice/branches/${c.second}`, token)).status,
          403,
        );
        const finance = await get(
          `${url}/v1/admin/backoffice/branches/${c.branch}/finance?start_date=2026-11-01&end_date=2026-11-30`,
          token,
        );
        assert.equal(finance.status, 403);
        // No admin.users: the screens are closed.
        assert.equal((await admin(url, c, token).read()).status, 403);

        // Login with the password; five failures pause the login for 15 minutes.
        const login = (password) =>
          sessions(url, { action: 'login', username: 'Synth.Shift', password, remember: true });
        const ok = await login(PASSWORD);
        assert.equal(ok.status, 200);
        const days = (Date.parse(ok.body.expires_at) - Date.now()) / 86400_000;
        assert.ok(days > 29.9 && days <= 30, String(days));
        for (let i = 0; i < 5; i++)
          assert.equal((await login('Неверный-пароль-синтетика')).status, 401);
        assert.equal((await login(PASSWORD)).status, 401);
        const [paused] = await c.q(
          'SELECT locked_until FROM bo_cabinet_accounts WHERE actor_id=$1',
          [person],
        );
        assert.ok(paused.locked_until.getTime() > Date.now() + 14 * 60_000);
        await c.q(
          "UPDATE bo_cabinet_accounts SET locked_until=now()-interval '1 minute' WHERE actor_id=$1",
          [person],
        );
        const again = await login(PASSWORD);
        assert.equal(again.status, 200);
        // An unknown login answers exactly like a wrong password.
        assert.equal(
          (
            await sessions(url, {
              action: 'login',
              username: 'nobody',
              password: PASSWORD,
              remember: true,
            })
          ).status,
          401,
        );

        // The forbidden cases.
        const self = await owner.send({ type: 'disable', actor_id: c.owner.actor_id });
        assert.equal(self.body.error?.code, 'SELF');
        // The owner of two points may step down on one of them, not on the last one.
        const stepDown = await owner.send({
          type: 'set_role',
          actor_id: c.owner.actor_id,
          branch_id: c.second,
          role_id: SYSTEM_ROLE_IDS.manager,
        });
        assert.equal(stepDown.status, 200, JSON.stringify(stepDown.body));
        const lastOwner = await owner.send({
          type: 'set_role',
          actor_id: c.owner.actor_id,
          branch_id: c.branch,
          role_id: SYSTEM_ROLE_IDS.manager,
        });
        assert.equal(lastOwner.status, 409);
        assert.equal(lastOwner.body.error?.code, 'LAST_OWNER');
        const fileLogin = await owner.send({ type: 'reset_password', actor_id: c.owner.actor_id });
        assert.equal(fileLogin.body.error?.code, 'SELF');

        // An own role: a copy of «Старший смены» without refunds; admin.users is never in it.
        const noAdmin = await owner.send({
          type: 'save_role',
          name: 'Синтетическая роль',
          base_role: 'shift_manager',
          permissions: ['stops.write', 'admin.users'],
        });
        assert.equal(noAdmin.body.error?.code, 'RIGHT_NOT_HELD');
        const saved = await owner.send({
          type: 'save_role',
          name: 'Синтетическая роль',
          base_role: 'shift_manager',
          permissions: ['stops.write', 'orders.cancel'],
        });
        assert.equal(saved.status, 200, JSON.stringify(saved.body));
        assert.deepEqual(saved.body.permissions, ['reports.read', 'stops.write', 'orders.cancel']);
        const taken = await owner.send({
          type: 'save_role',
          name: 'Владелец',
          base_role: 'analyst',
          permissions: [],
        });
        assert.equal(taken.body.error?.code, 'ROLE_NAME_TAKEN');
        const system = await owner.send({
          type: 'save_role',
          role_id: SYSTEM_ROLE_IDS.analyst,
          name: 'Синтетический аналитик',
          base_role: 'analyst',
          permissions: [],
        });
        assert.equal(system.body.error?.code, 'SYSTEM_ROLE');
        const changed = await owner.send({
          type: 'set_role',
          actor_id: person,
          branch_id: c.branch,
          role_id: saved.body.role_id,
        });
        assert.equal(changed.status, 200);
        const custom = await get(`${url}/v1/admin/backoffice/branches/${c.branch}`, token);
        assert.equal(custom.body.effective_role, 'shift_manager');
        assert.equal(custom.body.role_name, 'Синтетическая роль');
        assert.deepEqual(custom.body.permissions, ['reports.read', 'stops.write', 'orders.cancel']);

        // Disable: the next request of the session is 401 at once, sign-in refused.
        const disabled = await owner.send({ type: 'disable', actor_id: person });
        assert.equal(disabled.status, 200);
        assert.equal(disabled.body.sessions_revoked, 3);
        assert.equal(
          (await get(`${url}/v1/admin/backoffice/branches/${c.branch}`, token)).status,
          401,
        );
        assert.equal((await get(`${url}/v1/admin/catalog/branches`, token)).status, 401);
        assert.equal((await login(PASSWORD)).status, 401);
        // Enable and reset: a new invite, the old password stops working.
        assert.equal((await owner.send({ type: 'enable', actor_id: person })).status, 200);
        const back = await login(PASSWORD);
        assert.equal(back.status, 200);
        // «Выйти» of the cabinet server revokes that session.
        assert.equal(
          (await get(`${url}/v1/admin/backoffice/branches/${c.branch}`, back.body.token)).status,
          200,
        );
        assert.deepEqual(await sessions(url, { action: 'logout', token: back.body.token }), {
          status: 200,
          body: { ok: true },
        });
        assert.equal(
          (await get(`${url}/v1/admin/backoffice/branches/${c.branch}`, back.body.token)).status,
          401,
        );
        const reset = await owner.send({ type: 'reset_password', actor_id: person });
        assert.match(reset.body.invite_token, /^[a-f0-9]{64}$/);
        assert.equal((await login(PASSWORD)).status, 401);

        // The journal: every change with its reason and who did it, append only.
        const journal = await owner.read();
        const actions = journal.body.journal.map((j) => j.action);
        for (const action of [
          'invite',
          'set_role',
          'save_role',
          'disable',
          'enable',
          'reset_password',
        ])
          assert.ok(actions.includes(action), action);
        // The first owner came from the owner tool (no issuer); every cabinet row names who did it.
        assert.ok(
          journal.body.journal.every(
            (j) =>
              j.reason &&
              (j.action === 'owner' ? j.issuer === null : j.issuer === 'Синтетический владелец'),
          ),
        );
        await assert.rejects(c.q('DELETE FROM bo_user_roles'), /immutable/);
        await assert.rejects(c.q('UPDATE bo_cabinet_sessions SET revoked_at=NULL'), /only revoked/);
        await assert.rejects(c.q("UPDATE bo_roles SET name='x' WHERE system"), /migration/);
        const sessionsAfter = await c.q('SELECT count(*)::int n FROM bo_cabinet_sessions');
        assert.ok(sessionsAfter[0].n >= 4);
      }),
    );
  }));

const invitedCommand = (c) => ({
  type: 'invite',
  name: 'Синтетический повтор',
  branch_id: c.branch,
  role_id: SYSTEM_ROLE_IDS.analyst,
});

test('100: the role editor shows a P1 right only while its feature is on; a save keeps it', () =>
  setup(async (c) => {
    const client = await c.cloud.pool.connect();
    try {
      await designateFirstOwner(client, c.owner.actor_id);
    } finally {
      client.release();
    }
    const JOURNAL = { ...ON, BACKOFFICE_EVENT_JOURNAL_ENABLED: 'true' };
    const NO_JOURNAL = { ...ON, BACKOFFICE_EVENT_JOURNAL_ENABLED: 'false' };
    const rights = (body) => body.groups.flatMap((g) => g.permissions.map((p) => p.code));
    const stored = async (id) =>
      (await c.q('SELECT permissions,revision FROM bo_roles WHERE id=$1', [id]))[0];
    let role;
    // «Журнал событий» on: audit.read is a right of the editor, the owner holds it.
    await withEnv(JOURNAL, () =>
      api(c, async (url) => {
        const owner = admin(url, c, c.owner.token);
        const read = await owner.read();
        assert.equal(read.status, 200, JSON.stringify(read.body));
        assert.ok(rights(read.body).includes('audit.read'));
        assert.ok(read.body.me.permissions.includes('audit.read'));
        // No other P1 feature is on: none of its rights is shown, not even in a ready role.
        assert.ok(!rights(read.body).includes('discounts.write'));
        assert.ok(!read.body.me.permissions.includes('discounts.write'));
        const manager = read.body.roles.find((r) => r.id === SYSTEM_ROLE_IDS.manager);
        assert.ok(manager.permissions.includes('audit.read'));
        assert.ok(!manager.permissions.includes('discounts.write'));
        assert.ok(!read.body.groups.some((g) => g.code === 'discounts'));
        const saved = await owner.send({
          type: 'save_role',
          name: 'Синтетический ревизор',
          base_role: 'accountant',
          permissions: ['finance.read', 'audit.read'],
        });
        assert.equal(saved.status, 200, JSON.stringify(saved.body));
        assert.deepEqual(saved.body.permissions, ['reports.read', 'finance.read', 'audit.read']);
        role = saved.body.role_id;
      }),
    );
    // Off: the right is not shown anywhere, a save neither takes it away nor gives it.
    await withEnv(NO_JOURNAL, () =>
      api(c, async (url) => {
        const owner = admin(url, c, c.owner.token);
        const read = await owner.read();
        assert.equal(read.status, 200);
        assert.ok(!rights(read.body).includes('audit.read'));
        assert.ok(!read.body.me.permissions.includes('audit.read'));
        const own = read.body.roles.find((r) => r.id === role);
        assert.deepEqual(own.permissions, ['reports.read', 'finance.read']);
        // The editor sends what it shows; a hidden right in the request changes nothing.
        const changed = await owner.send({
          type: 'save_role',
          role_id: role,
          expected_revision: 1,
          name: 'Синтетический ревизор',
          base_role: 'accountant',
          permissions: ['finance.read', 'reconciliation.read'],
        });
        assert.equal(changed.status, 200, JSON.stringify(changed.body));
        assert.deepEqual(changed.body.permissions, [
          'reports.read',
          'finance.read',
          'reconciliation.read',
        ]);
        assert.deepEqual(await stored(role), {
          permissions: ['reports.read', 'finance.read', 'reconciliation.read', 'audit.read'],
          revision: 2,
        });
        const fresh = await owner.send({
          type: 'save_role',
          name: 'Синтетический ревизор два',
          base_role: 'analyst',
          permissions: ['audit.read', 'discounts.write'],
        });
        assert.equal(fresh.status, 200, JSON.stringify(fresh.body));
        assert.deepEqual((await stored(fresh.body.role_id)).permissions, ['reports.read']);
        // A person with the role keeps reading nothing the feature does not offer.
        const invited = await owner.send({
          type: 'invite',
          name: 'Синтетический ревизор',
          username: 'synth.auditor',
          branch_id: c.branch,
          role_id: role,
        });
        assert.equal(invited.status, 200, JSON.stringify(invited.body));
      }),
    );
    // On again: the kept right is back in the editor and in the role.
    await withEnv(JOURNAL, () =>
      api(c, async (url) => {
        const read = await admin(url, c, c.owner.token).read();
        assert.deepEqual(read.body.roles.find((r) => r.id === role).permissions, [
          'reports.read',
          'finance.read',
          'reconciliation.read',
          'audit.read',
        ]);
      }),
    );
  }));

test('100: the operator moves a login of the private file into the database (to-db)', () =>
  setup(async (c) => {
    const client = await c.cloud.pool.connect();
    try {
      await designateFirstOwner(client, c.owner.actor_id);
    } finally {
      client.release();
    }
    const person = await provisionCatalogManager(c.cloud.pool, {
      organization_id: c.org,
      name: 'Синтетический старожил',
      branch_ids: [c.branch],
    });
    await grantBackoffice(c.cloud.pool, person.actor_id, c.branch, 'analyst');
    const dir = await mkdtemp(join(tmpdir(), 'pickchick-to-db-'));
    try {
      const path = (name) => join(dir, name);
      const entry = (username, credential, password = PASSWORD) =>
        passwordHash(password).then((h) => ({
          username,
          token: credential.token,
          actor_id: credential.actor_id,
          ...h,
        }));
      const ceo = await entry('ceo', c.owner, 'Синтетический-пароль-директора');
      const old = await entry('synth.old', person);
      const stranger = await entry('synth.stranger', {
        token: 'e'.repeat(64),
        actor_id: randomUUID(),
      });
      const write = (name, accountsList) =>
        writeFile(
          path(name),
          JSON.stringify({
            version: 2,
            origin: 'https://pickchick.example',
            accounts: accountsList,
          }),
          { mode: 0o600 },
        );
      await write('current.json', [ceo, old, stranger]);
      const run = (args) => accounts(['to-db', ...args], { pool: c.cloud.pool });
      const rows = () => c.q('SELECT * FROM bo_cabinet_accounts ORDER BY created_at');
      const exists = (name) =>
        stat(path(name)).then(
          () => true,
          () => false,
        );

      // Refusals write nothing: no row, no new file.
      await assert.rejects(run([path('current.json'), 'synth.stranger', path('a.json')]), {
        message: 'The credential of the account is unknown to the database',
      });
      await write('mismatch.json', [ceo, { ...old, actor_id: randomUUID() }]);
      await assert.rejects(run([path('mismatch.json'), 'synth.old', path('a.json')]), {
        message: 'The actor of the account differs from its credential',
      });
      await assert.rejects(
        run([path('current.json'), 'nobody', path('a.json')]),
        /Unknown username/,
      );
      await write('alone.json', [old]);
      await assert.rejects(run([path('alone.json'), 'synth.old', path('a.json')]), /last account/);
      await writeFile(path('taken.json'), 'x', { mode: 0o600 });
      await assert.rejects(run([path('current.json'), 'synth.old', path('taken.json')]), /EEXIST/);
      assert.equal(await exists('a.json'), false);
      assert.deepEqual(await rows(), []);

      // The move: the same verifier, active, the file without the account.
      const message = await run([path('current.json'), 'synth.old', path('next.json')]);
      assert.equal(
        message,
        `Login synth.old of actor ${person.actor_id} moved to the cloud database; the new private file is without it. Credentials not printed.`,
      );
      for (const secret of [old.salt, old.hash, person.token]) assert.ok(!message.includes(secret));
      assert.equal((await stat(path('next.json'))).mode & 0o777, 0o600);
      const next = JSON.parse(await readFile(path('next.json'), 'utf8'));
      assert.deepEqual(
        next.accounts.map((a) => a.username),
        ['ceo', 'synth.stranger'],
      );
      const [row] = await rows();
      assert.deepEqual(
        [row.actor_id, row.username, row.state, row.password_salt, row.password_hash],
        [person.actor_id, 'synth.old', 'active', old.salt, old.hash],
      );
      assert.equal(row.organization_id, c.org);
      assert.equal(row.created_by, null);
      // Once: the actor has a cabinet account now; another login of the same name is refused too.
      await assert.rejects(run([path('current.json'), 'synth.old', path('again.json')]), {
        message: 'The actor already has a cabinet account',
      });
      assert.equal(await exists('again.json'), false);

      await withEnv(ON, () =>
        api(c, async (url) => {
          // The person signs in with the password of the file, through the API.
          const login = await sessions(url, {
            action: 'login',
            username: 'synth.old',
            password: PASSWORD,
            remember: false,
          });
          assert.equal(login.status, 200, JSON.stringify(login.body));
          const mine = await get(
            `${url}/v1/admin/backoffice/branches/${c.branch}`,
            login.body.token,
          );
          assert.equal(mine.status, 200);
          assert.equal(mine.body.effective_role, 'analyst');
          // The owner keeps the login in the cabinet now.
          const owner = admin(url, c, c.owner.token);
          const users = (await owner.read()).body.users;
          const moved = users.find((u) => u.actor_id === person.actor_id);
          assert.deepEqual(
            [moved.username, moved.account, moved.state],
            ['synth.old', 'cabinet', 'active'],
          );
          // A login the cabinet already gave cannot be taken by a file account.
          const invited = await owner.send({
            type: 'invite',
            name: 'Синтетический новичок',
            username: 'synth.new',
            branch_id: c.branch,
            role_id: SYSTEM_ROLE_IDS.analyst,
          });
          assert.equal(invited.status, 200);
          const other = await provisionCatalogManager(c.cloud.pool, {
            organization_id: c.org,
            name: 'Синтетический тёзка',
            branch_ids: [c.branch],
          });
          await write('clash.json', [ceo, await entry('synth.new', other)]);
          await assert.rejects(run([path('clash.json'), 'synth.new', path('clash-next.json')]), {
            message: 'The username is taken in the database',
          });
          assert.equal(await exists('clash-next.json'), false);
          const disabled = await owner.send({ type: 'disable', actor_id: person.actor_id });
          assert.equal(disabled.status, 200, JSON.stringify(disabled.body));
          assert.equal(disabled.body.sessions_revoked, 1);
          assert.equal(
            (await get(`${url}/v1/admin/backoffice/branches/${c.branch}`, login.body.token)).status,
            401,
          );
        }),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }));

test('100: the flag off reads nothing of 100; the API role gets exactly the grants', () =>
  setup(async (c) => {
    const client = await c.cloud.pool.connect();
    try {
      await designateFirstOwner(client, c.owner.actor_id);
    } finally {
      client.release();
    }
    let token;
    await withEnv(ON, () =>
      api(c, async (url) => {
        const invited = await admin(url, c, c.owner.token).send({
          type: 'invite',
          name: 'Синтетический аналитик',
          username: 'synth.analyst',
          branch_id: c.branch,
          role_id: SYSTEM_ROLE_IDS.analyst,
        });
        const accepted = await sessions(url, {
          action: 'accept',
          invite: invited.body.invite_token,
          password: PASSWORD,
          remember: true,
        });
        token = accepted.body.token;
        assert.equal(
          (await get(`${url}/v1/admin/backoffice/branches/${c.branch}`, token)).status,
          200,
        );
      }),
    );
    // Flag off: a session bearer is unknown, the routes answer 404, the owner keeps the grant role.
    await withEnv(OFF, () =>
      api(c, async (url) => {
        assert.equal(
          (await get(`${url}/v1/admin/backoffice/branches/${c.branch}`, token)).status,
          401,
        );
        assert.equal((await admin(url, c, c.owner.token).read()).status, 404);
        assert.equal((await sessions(url, { action: 'logout', token })).status, 404);
        const owner = await get(`${url}/v1/admin/backoffice/branches/${c.branch}`, c.owner.token);
        assert.equal(owner.status, 200);
        assert.equal(owner.body.role, 'manager');
        assert.equal(owner.body.effective_role, undefined);
        assert.equal(owner.body.capabilities.admin_users, undefined);
      }),
    );

    // The grants: SELECT/INSERT and the listed columns, the three functions, nothing more.
    const role = 'admin_users_' + randomUUID().replaceAll('-', '').slice(0, 12);
    await c.q(`CREATE ROLE ${role} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
    try {
      await c.q(adminUsersGrants(role, { enabled: true }, c.cloud.schema));
      const has = async (sql) => (await c.q(`SELECT ${sql} ok`))[0].ok;
      for (const t of ['bo_roles', 'bo_user_roles', 'bo_cabinet_accounts', 'bo_cabinet_sessions']) {
        assert.equal(await has(`has_table_privilege('${role}','${t}','SELECT,INSERT')`), true, t);
        assert.equal(await has(`has_table_privilege('${role}','${t}','DELETE')`), false, t);
        assert.equal(await has(`has_table_privilege('${role}','${t}','UPDATE')`), false, t);
      }
      assert.equal(
        await has(`has_column_privilege('${role}','bo_cabinet_sessions','revoked_at','UPDATE')`),
        true,
      );
      assert.equal(
        await has(`has_column_privilege('${role}','bo_cabinet_sessions','expires_at','UPDATE')`),
        false,
      );
      assert.equal(
        await has(`has_column_privilege('${role}','bo_cabinet_accounts','username','UPDATE')`),
        false,
      );
      assert.equal(
        await has(`has_column_privilege('${role}','bo_user_roles','role_id','UPDATE')`),
        false,
      );
      assert.equal(await has(`has_table_privilege('${role}','catalog_managers','INSERT')`), false);
      assert.equal(await has(`has_table_privilege('${role}','bo_access_audit','INSERT')`), false);
      assert.equal(
        await has(
          `has_function_privilege('${role}','bo_cabinet_add_manager(uuid,uuid,text,text)','EXECUTE')`,
        ),
        true,
      );
      await c.q(adminUsersGrants(role, { enabled: false }, c.cloud.schema));
      assert.equal(await has(`has_table_privilege('${role}','bo_roles','SELECT')`), false);
      assert.equal(
        await has(
          `has_function_privilege('${role}','bo_cabinet_audit(uuid,uuid,uuid,text,text,uuid,text,text,jsonb)','EXECUTE')`,
        ),
        false,
      );
    } finally {
      await c.q(`DROP OWNED BY ${role}`);
      await c.q(`DROP ROLE ${role}`);
    }
  }));

test('100: /health/ready is 503 with the flag on and no 100, 200 with the flag off', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pickchick-cloud-before-100-'));
  try {
    const source = join(root, 'db', 'cloud', 'migrations');
    for (const name of await readdir(source))
      if (/^\d{3}_[a-z0-9_]+\.sql$/.test(name) && name < '100_')
        await copyFile(join(source, name), join(dir, name));
    await setup(
      async (c) => {
        for (const [env, status] of [
          [OFF, 200],
          [ON, 503],
          [{ BACKOFFICE_USERS_ENABLED: 'true', BACKOFFICE_USERS_SERVICE_KEY: undefined }, 503],
        ])
          await withEnv(env, () =>
            api(c, async (url) => {
              const ready = await request(`${url}/health/ready`);
              assert.equal(ready.status, status, JSON.stringify(env));
              await ready.body?.cancel();
            }),
          );
        // Flag off on the older schema: the owner works exactly as before.
        await withEnv(OFF, () =>
          api(c, async (url) => {
            const r = await get(`${url}/v1/admin/backoffice/branches/${c.branch}`, c.owner.token);
            assert.equal(r.status, 200);
          }),
        );
      },
      { cloudMigrationDirectory: dir },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
