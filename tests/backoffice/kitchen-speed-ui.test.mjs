// «Скорость кухни» (owner 27.11): ops/kitchen-speed must pass the cabinet allowlist, the
// operator proxy and the gateway with exactly one Almaty day, and nothing else. Pure functions
// of the built cabinet, the proxy and the Caddyfile, no PostgreSQL. Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { allowedPath } from '../../apps/backoffice/dist/api.js';
import { allowed } from '../../apps/backoffice/server.mjs';

const branch = randomUUID();

test('ops/kitchen-speed: one day in the cabinet, the proxy and the gateway', async () => {
  for (const [path, ok] of Object.entries({
    'kitchen-speed?date=2026-11-28': true,
    'kitchen-speed': false,
    'kitchen-speed?date=28.11.2026': false,
    'kitchen-speed?date=2026-11-28&date=2026-11-29': false,
    'kitchen-speed?date=2026-11-28&station=x': false,
    'kitchen-speed/x?date=2026-11-28': false,
  })) {
    assert.equal(allowedPath(`operations/branches/${branch}/ops/${path}`), ok, 'cabinet ' + path);
    assert.equal(
      allowed('GET', `/v1/admin/backoffice/branches/${branch}/ops/${path}`),
      ok,
      'proxy ' + path,
    );
  }
  assert.equal(
    allowed('POST', `/v1/admin/backoffice/branches/${branch}/ops/kitchen-speed?date=2026-11-28`),
    false,
  );
  const caddy = await readFile(
    new URL('../../infra/public-staging/gateway.Caddyfile', import.meta.url),
    'utf8',
  );
  const regex = new RegExp(/path_regexp backoffice_get (\S+)/.exec(caddy)[1]);
  assert.equal(regex.test(`/v1/admin/backoffice/branches/${branch}/ops/kitchen-speed`), true);
  assert.equal(regex.test(`/v1/admin/backoffice/branches/${branch}/ops/kitchen-speed/x`), false);
});
