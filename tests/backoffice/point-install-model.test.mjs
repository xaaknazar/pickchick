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
  let answer = { code: 'K7M2Q-9XRTP', expires_at: '2099-01-01T00:00:00Z' };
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
