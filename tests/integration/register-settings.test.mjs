// «Справочники кассы» over HTTP (cloud 092; docs/operations/backoffice-register-settings.md): the
// back-office read and command routes, and the private edge transport behind
// BACKOFFICE_ENABLED and BACKOFFICE_REGISTER_SETTINGS_DELIVERY_ENABLED (404 otherwise).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createApi } from '@pickchick/api';
import { hashJson, provisionDevice } from '@pickchick/menu-sync';
import { provisionCatalogManager } from '../../packages/catalog-admin/dist/index.js';
import {
  grantBackoffice,
  registerSettingsStarter,
} from '../../packages/backoffice-core/dist/index.js';
import { withSyncDatabases, running, headersFor, request } from '../helpers/sync.mjs';

const FLAG = 'BACKOFFICE_REGISTER_SETTINGS_DELIVERY_ENABLED';
const root = fileURLToPath(new URL('../../', import.meta.url));

const CALCULATOR = 'BACKOFFICE_CALCULATOR_ENABLED';
/** Sets the delivery flag (and the calculator flag, default off) around `run`. */
async function withEnv(value, run, calculator) {
  const previous = { [FLAG]: process.env[FLAG], [CALCULATOR]: process.env[CALCULATOR] };
  const set = (name, v) => {
    if (v === undefined) delete process.env[name];
    else process.env[name] = v;
  };
  set(FLAG, value);
  set(CALCULATOR, calculator);
  try {
    return await run();
  } finally {
    set(FLAG, previous[FLAG]);
    set(CALCULATOR, previous[CALCULATOR]);
  }
}

/** Copies the cloud migrations that sort before `before` (an installed older schema). */
async function olderSchema(before, run) {
  const dir = await mkdtemp(join(tmpdir(), `pickchick-cloud-before-${before}-`));
  try {
    const source = join(root, 'db', 'cloud', 'migrations');
    for (const name of await readdir(source))
      if (/^\d{3}_[a-z0-9_]+\.sql$/.test(name) && name < before)
        await copyFile(join(source, name), join(dir, name));
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function api(c, run) {
  const server = await running(createApi, { ...c.cloud.config, backofficeEnabled: true });
  try {
    return await run(server.url);
  } finally {
    await server.app.close();
  }
}

test('register settings: cabinet read and publish, edge pull and receipt over HTTP', () =>
  withSyncDatabases(async (c) => {
    const manager = await provisionCatalogManager(c.cloud.pool, {
      organization_id: c.org,
      name: 'Синтетический управляющий кассой',
      branch_ids: [c.branch],
    });
    await grantBackoffice(c.cloud.pool, manager.actor_id, c.branch, 'manager');
    const identity = await provisionDevice(c.cloud.pool, c.device);
    const edge = headersFor(identity);
    const admin = {
      Authorization: `Bearer ${manager.token}`,
      'Content-Type': 'application/json',
    };
    const lists = registerSettingsStarter();
    lists.payment_types[0].enabled = true;

    // Both flags off: the cabinet has no register settings (the command is unknown).
    await withEnv(undefined, () =>
      api(c, async (url) => {
        const unknown = await request(`${url}/v1/admin/backoffice/branches/${c.branch}/commands`, {
          method: 'POST',
          headers: admin,
          body: JSON.stringify({
            request_id: randomUUID(),
            reason: 'Синтетическая проверка',
            command: { type: 'register_settings_publish', ...lists },
          }),
        });
        assert.equal(unknown.status, 400);
        assert.equal((await unknown.json()).error, undefined);
      }),
    );
    // Delivery off, calculator on: the edge routes are 404, the cabinet works (a version waits
    // as «published»).
    await withEnv(
      undefined,
      () =>
        api(c, async (url) => {
          for (const path of ['pull', 'receipt']) {
            const r = await request(`${url}/internal/v1/edge/register-settings/${path}`, {
              method: 'POST',
              headers: edge,
              body: JSON.stringify({ active: null }),
            });
            assert.equal(r.status, 404, path);
            await r.body?.cancel();
          }
          const read = await request(
            `${url}/v1/admin/backoffice/branches/${c.branch}/ops/nomenclature?register=settings`,
            { headers: admin },
          );
          assert.equal(read.status, 200);
          const view = await read.json();
          assert.equal(view.starter, true);
          assert.equal(view.delivery_enabled, false);
          assert.equal(view.can_edit, true);

          // A refusal carries the reason code and the path of the wrong field.
          const bad = JSON.parse(JSON.stringify(lists));
          bad.payment_types[2].name = '';
          const refused = await request(
            `${url}/v1/admin/backoffice/branches/${c.branch}/commands`,
            {
              method: 'POST',
              headers: admin,
              body: JSON.stringify({
                request_id: randomUUID(),
                reason: 'Синтетическая проверка',
                command: { type: 'register_settings_publish', ...bad },
              }),
            },
          );
          assert.equal(refused.status, 400);
          const body = await refused.json();
          assert.equal(body.code, 'INVALID_REQUEST');
          assert.deepEqual(body.error, {
            code: 'REGISTER_SETTINGS_INVALID',
            path: 'payment_types.2.name',
          });

          const published = await request(
            `${url}/v1/admin/backoffice/branches/${c.branch}/commands`,
            {
              method: 'POST',
              headers: admin,
              body: JSON.stringify({
                request_id: randomUUID(),
                reason: 'Синтетическая проверка',
                command: { type: 'register_settings_publish', ...lists },
              }),
            },
          );
          assert.equal(published.status, 200);
          const result = await published.json();
          assert.equal(result.version, 1);
          assert.equal(result.changed, true);
        }),
      'true',
    );

    // Flag on: the edge pulls the version and answers with a receipt.
    await withEnv('true', () =>
      api(c, async (url) => {
        const post = (path, body, headers = edge) =>
          request(`${url}/internal/v1/edge/register-settings/${path}`, {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
          });
        const unauthorized = await post(
          'pull',
          { active: null },
          { ...edge, Authorization: `Bearer ${'0'.repeat(64)}` },
        );
        assert.equal(unauthorized.status, 401);
        await unauthorized.body?.cancel();
        const invalid = await post('pull', { active: null, extra: true });
        assert.equal(invalid.status, 400);
        await invalid.body?.cancel();

        // «Скидки на кассе» (cloud 094): an edge 032 (`accepts` [1, 2]) gets schema 2 with the
        // discounts (none here) and its checksum; an edge 031 (no `accepts`) the schema 1 form.
        const v2 = await post('pull', { active: null, accepts: [1, 2] });
        assert.equal(v2.status, 200);
        const current = (await v2.json()).delivery;
        assert.equal(current.settings.schema_version, 2);
        assert.deepEqual(current.settings.discounts, []);
        assert.equal(current.checksum, hashJson(current.settings));
        const pulled = await post('pull', { active: null });
        assert.equal(pulled.status, 200);
        const { delivery } = await pulled.json();
        assert.equal(delivery.settings.version, 1);
        assert.equal(delivery.settings.schema_version, 1);
        assert.equal('discounts' in delivery.settings, false);
        assert.equal(delivery.checksum, hashJson(delivery.settings));
        assert.notEqual(delivery.checksum, current.checksum);
        const receipt = {
          settings_id: delivery.settings.settings_id,
          branch_id: c.branch,
          version: 1,
          checksum: delivery.checksum,
          result: 'applied',
        };
        const recorded = await post('receipt', receipt);
        assert.equal(recorded.status, 200);
        assert.deepEqual(await recorded.json(), {
          settings_id: receipt.settings_id,
          recorded: true,
        });
        const conflict = await post('receipt', {
          ...receipt,
          result: 'rejected',
          reason: 'INVALID_SETTINGS',
        });
        assert.equal(conflict.status, 409);
        await conflict.body?.cancel();
        const unknown = await post('receipt', { ...receipt, settings_id: randomUUID() });
        assert.equal(unknown.status, 404);
        await unknown.body?.cancel();

        const read = await request(
          `${url}/v1/admin/backoffice/branches/${c.branch}/ops/nomenclature?register=settings`,
          { headers: admin },
        );
        const view = await read.json();
        assert.equal(view.delivery_enabled, true);
        assert.deepEqual([view.delivery.state, view.delivery.applied_version], ['applied', 1]);
      }),
    );
  }));

test('register settings: the flag on before cloud 092 keeps the API out of service', () =>
  olderSchema('092', (cloudMigrationDirectory) =>
    withSyncDatabases(
      async (c) => {
        for (const [flag, status] of [
          [undefined, 200],
          ['true', 503],
        ])
          await withEnv(flag, () =>
            api(c, async (url) => {
              const ready = await request(`${url}/health/ready`);
              assert.equal(ready.status, status, `flag ${flag}`);
              await ready.body?.cancel();
            }),
          );
      },
      { cloudMigrationDirectory },
    ),
  ));
