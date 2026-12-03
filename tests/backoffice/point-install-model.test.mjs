import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PointInstallModel } from '../../apps/backoffice/dist/point-install-model.js';
import { ApiError, allowedPath } from '../../apps/backoffice/dist/api.js';
import { allowed } from '../../apps/backoffice/server.mjs';

test('«Установить основную кассу»: offered only when the server answers; the code is checked', async () => {
  const branch = randomUUID(),
    actor = randomUUID();
  const calls = [];
  let answer = { code: '4827', expires_at: '2099-01-01T00:00:00Z' };
  const model = new PointInstallModel(
    async (path, request) => {
      calls.push([path, request?.method ?? 'GET', request?.body]);
      if (request) return answer;
      return { codes: [] };
    },
    () => {},
  );
  await model.load(actor, branch);
  assert.equal(model.available, true);
  assert.equal(await model.issue('Установка основной кассы точки'), true);
  assert.deepEqual(model.issued, answer);
  assert.equal(calls[1][0], `branches/${branch}/point-install-codes`);
  assert.equal(calls[1][1], 'POST');
  assert.match(calls[1][2].request_id, /^[0-9a-f-]{36}$/);
  // A desk code (085) or anything else is not shown as a main register code.
  answer = { code: 'abcd-abcd-abcd-abcd-abcd-abcd-abcd-abcd', expires_at: '2099-01-01T00:00:00Z' };
  assert.equal(await model.issue('Установка основной кассы точки'), false);
  assert.equal(model.issued, null);
  assert.equal(model.error.code, 'INVALID_RESPONSE');

  // Off on the server: no button, no error on the page.
  const off = new PointInstallModel(
    async () => {
      throw new ApiError('SERVICE_UNAVAILABLE', 503);
    },
    () => {},
  );
  await off.load(actor, branch);
  assert.equal(off.available, false);
  await assert.rejects(off.issue('x'), { code: 'FORBIDDEN' });
});

test('the back office passes only the two point install routes', () => {
  const branch = randomUUID();
  assert.equal(allowedPath(`operations/branches/${branch}/point-install-codes`), true);
  assert.equal(allowedPath(`operations/branches/${branch}/point-install-codes/x`), false);
  const path = `/v1/admin/backoffice/branches/${branch}/point-install-codes`;
  assert.equal(allowed('GET', path), true);
  assert.equal(allowed('POST', path), true);
  assert.equal(allowed('PUT', path), false);
  // The public register routes are not served through the back office.
  assert.equal(allowed('POST', '/v1/point-install/claim'), false);
});

test('«Заменить сервер точки»: the server is shown, retired once with the same request id', async () => {
  const branch = randomUUID(),
    actor = randomUUID(),
    server = randomUUID();
  const calls = [];
  let current = {
    id: server,
    name: 'Сервер точки',
    computer_name: 'PICKCHICK-01',
    since: '2026-12-03T06:00:00Z',
    seen_at: '2026-12-03T10:00:00Z',
  };
  let fail = null;
  const model = new PointInstallModel(
    async (path, request) => {
      calls.push([path, request?.method ?? 'GET', request?.body]);
      if (!request)
        return {
          codes: [
            {
              id: randomUUID(),
              created_at: '2026-12-03T06:00:00Z',
              expires_at: '2026-12-03T06:15:00Z',
              state: 'used',
              computer_name: 'PICKCHICK-01',
            },
          ],
          server: current,
          server_replace: true,
        };
      if (fail) throw fail;
      current = null;
      return { retired: [server], retired_at: '2026-12-03T11:00:00Z' };
    },
    () => {},
  );
  await model.load(actor, branch);
  assert.equal(model.installed, true);
  assert.equal(model.replaceAvailable, true);
  assert.equal(model.server.computer_name, 'PICKCHICK-01');

  // A lost answer: the retry sends the same request id, so the cloud retires once.
  fail = new ApiError('NETWORK', 0);
  const id = randomUUID();
  assert.equal(await model.retireServer('Новый моноблок', id), false);
  assert.equal(model.uncertain, true);
  fail = null;
  assert.equal(await model.retireServer('Новый моноблок', id), true);
  const posts = calls.filter((c) => c[1] === 'POST');
  assert.equal(posts.length, 2);
  assert.equal(posts[0][0], `branches/${branch}/point-server/retire`);
  assert.deepEqual(posts[0][2], posts[1][2]);
  assert.deepEqual(posts[1][2], { request_id: id, server_id: server, reason: 'Новый моноблок' });
  // Reloaded: no server any more, although a used code is in the list.
  assert.equal(model.server, null);
  assert.equal(model.installed, false);
  await assert.rejects(model.retireServer('x'), { code: 'FORBIDDEN' });

  // An API without cloud089 reports no server: the used code still means «installed».
  const old = new PointInstallModel(
    async () => ({
      codes: [
        {
          id: randomUUID(),
          created_at: '2026-12-03T06:00:00Z',
          expires_at: '2026-12-03T06:15:00Z',
          state: 'used',
          computer_name: 'PICKCHICK-01',
        },
      ],
    }),
    () => {},
  );
  await old.load(actor, branch);
  assert.equal(old.installed, true);
  assert.equal(old.replaceAvailable, false);
  await assert.rejects(old.retireServer('x'), { code: 'FORBIDDEN' });
  // A malformed server is refused, never shown.
  const bad = new PointInstallModel(
    async () => ({ codes: [], server: { id: 'x', name: 1 } }),
    () => {},
  );
  await bad.load(actor, branch);
  assert.equal(bad.available, false);
});

test('the back office passes the server retirement route, POST only', () => {
  const branch = randomUUID();
  assert.equal(allowedPath(`operations/branches/${branch}/point-server/retire`), true);
  assert.equal(allowedPath(`operations/branches/${branch}/point-server`), false);
  const path = `/v1/admin/backoffice/branches/${branch}/point-server/retire`;
  assert.equal(allowed('POST', path), true);
  assert.equal(allowed('GET', path), false);
});
