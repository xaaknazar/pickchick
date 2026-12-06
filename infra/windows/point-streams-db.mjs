// «Установить основную кассу» (owner 02.12.2026): the edge side of the order streams the cloud
// bound to the new point server in the claim (point-install-claim.mjs). Run by the elevated
// installer with the installed Node and the owner environment:
//
//   node --env-file=<edge-owner.env> point-streams-db.mjs pos <appRoot> <claimDir>
//     before PickChickPosSync starts: branch_config gets the point's row (branch.json of the
//     claim) when the fresh database has none, local_order_streams the producer of the cloud binding
//     (pos-sync.json), then provisionEdgePosSync keeps it, exactly as the operator setup
//     (scripts/pos-order-sync-setup.mjs edge) on a server whose producer the cloud already knows.
//   node --env-file=<edge-owner.env> point-streams-db.mjs fulfillment <appRoot> <claimDir>
//     after the first menu from the back office is active: kitchen stations and the first
//     kitchen routing of that menu, fulfillment_config with the cloud producer (fulfillment.json),
//     then the six KDS stations with the layout off (provisionKdsStations, as edge 027).
//     Answers {"state":"waiting_menu"} while no menu is active; the installer repeats it.
//
// The first routing is what menu sync itself would derive (deriveRouting) from an empty one:
// «prep» items go to the prep station, «assembly_item» items to assembly, a whole-product combo
// keeps its flag. Later menus extend it in the menu transaction as on every other point.
// Output: one JSON line without secrets; a failure is one line on standard error, exit 1.
import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Stable station id of this point (the same on a reinstall of the same branch). */
export function pointStationId(branchId, kind) {
  if (!UUID.test(branchId ?? '') || !['prep', 'assembly'].includes(kind))
    throw new Error('Invalid station');
  const hash = createHash('sha256')
    .update(`pickchick-point-install-v1:${branchId}:station:${kind}`)
    .digest('hex')
    .slice(0, 32)
    .split('');
  hash[12] = '8';
  hash[16] = (8 | (parseInt(hash[16], 16) & 3)).toString(16);
  const h = hash.join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** The two stations every order passes on a new point (local-pos-service.md). */
export function pointStations(branchId) {
  return [
    { id: pointStationId(branchId, 'prep'), kind: 'prep', name: 'Приготовление' },
    { id: pointStationId(branchId, 'assembly'), kind: 'assembly', name: 'Сборка и выдача' },
  ];
}

/** Routing version 1 of a menu snapshot; every item must carry the published kitchen field. */
export function firstRouting(menu, stations) {
  const prep = stations.find((s) => s.kind === 'prep');
  const assembly = stations.find((s) => s.kind === 'assembly');
  if (!prep || !assembly || !Array.isArray(menu?.items) || !menu.items.length)
    throw new Error('MENU_NOT_READY');
  const routes = new Map();
  for (const item of menu.items) {
    const route = item?.kitchen?.route;
    if (!['prep', 'assembly_item'].includes(route)) throw new Error('MENU_WITHOUT_KITCHEN');
    const whole = item.kitchen.unexpanded_combo === 'whole_product';
    for (const key of item.source_id === undefined
      ? [item.product_id]
      : [item.product_id, item.source_id]) {
      if (typeof key !== 'string' || !key || routes.has(key)) continue;
      routes.set(key, {
        productId: key,
        stationId: route === 'prep' ? prep.id : assembly.id,
        kind: route,
        ...(whole ? { unexpandedCombo: 'whole_product' } : {}),
      });
    }
  }
  return { version: 1, assemblyStationId: assembly.id, routes: [...routes.values()] };
}

async function readClaimJson(dir, name) {
  const path = join(dir, name);
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.size > 4096)
    throw new Error('Invalid claim file');
  return JSON.parse(await readFile(path, 'utf8'));
}

/** The scope of the claim: branch, organization, device and both producers. */
export async function readClaimScope(claimDir, read = readClaimJson) {
  const identity = await read(claimDir, 'device-identity.json');
  const fulfillment = await read(claimDir, 'fulfillment.json');
  const pos = await read(claimDir, 'pos-sync.json');
  // Claims before 03.12.2026 have no branch.json; bindPosStream then names the point itself.
  const optional = (name) =>
    read(claimDir, name).catch((error) => {
      if (error?.code === 'ENOENT') return null;
      throw error;
    });
  const branch = await optional('branch.json');
  // Only a replacement server of a point that already published menus has menu.json.
  const menu = await optional('menu.json');
  const scope = {
    branchId: identity.branch_id,
    deviceId: identity.device_id,
    organizationId: fulfillment.organization_id,
    fulfillmentProducerId: fulfillment.producer_id,
    posProducerId: pos.producer_id,
  };
  if (
    Object.values(scope).some((v) => !UUID.test(v ?? '')) ||
    pos.organization_id !== scope.organizationId ||
    scope.posProducerId === scope.fulfillmentProducerId
  )
    throw new Error('Invalid claim scope');
  if (branch) {
    if (
      branch.id !== scope.branchId ||
      typeof branch.code !== 'string' ||
      !/^[\w.-]{1,40}$/.test(branch.code) ||
      typeof branch.name !== 'string' ||
      branch.name.length < 1 ||
      branch.name.length > 200
    )
      throw new Error('Invalid claim scope');
    scope.branch = { code: branch.code, name: branch.name };
  }
  if (menu) {
    if (!UUID.test(menu.producer_id ?? '')) throw new Error('Invalid claim scope');
    scope.menuProducerId = menu.producer_id;
  }
  return scope;
}

/** `pos` (module comment). `lib` is @pickchick/pos-order-sync. */
export async function bindPosStream(pool, scope, lib) {
  // A fresh point database has no branch yet (03.12.2026 monoblock: local_order_streams
  // branch_id_fkey): its row comes from the claim, as the old installer's local draft made it.
  const branch = scope.branch ?? { code: 'point', name: 'PickChick' };
  await pool.query(
    "INSERT INTO branch_config(id,code,name,timezone) VALUES($1,$2,$3,'Asia/Almaty') ON CONFLICT DO NOTHING",
    [scope.branchId, branch.code, branch.name],
  );
  const present = (await pool.query('SELECT id FROM branch_config')).rows;
  if (present.length !== 1 || present[0].id !== scope.branchId) throw new Error('BRANCH_CONFLICT');
  // A replacement server starts with an empty menu cursor, while the cloud offers the oldest
  // publication the old server left unacknowledged (03.12.2026: No. 17, refused as CONFLICT
  // forever). The same fence a restored edge gets (edge023): one forward skip from 0, then
  // strict order again. Never over a cursor this database already has.
  if (scope.menuProducerId)
    await pool.query(
      `INSERT INTO menu_sync_state(branch_id,producer_id,last_sequence,restore_resync_from)
       VALUES($1,$2,0,0) ON CONFLICT(branch_id) DO NOTHING`,
      [scope.branchId, scope.menuProducerId],
    );
  await pool.query(
    'INSERT INTO local_order_streams(branch_id,producer_id) VALUES($1,$2) ON CONFLICT(branch_id) DO NOTHING',
    [scope.branchId, scope.posProducerId],
  );
  const bound = await lib.provisionEdgePosSync(pool, {
    organizationId: scope.organizationId,
    branchId: scope.branchId,
    deviceId: scope.deviceId,
  });
  // A server whose stream already had another producer is not this claim's server.
  if (bound.producerId !== scope.posProducerId) throw new Error('POS_STREAM_CONFLICT');
  return { state: 'bound', producer_id: bound.producerId };
}

/** `fulfillment` (module comment). `db` is @pickchick/database, `fulfillment` edge-fulfillment. */
export async function provisionPointFulfillment(pool, scope, { db, fulfillment }) {
  return db.transaction(pool, async (client) => {
    const existing = (
      await client.query(
        'SELECT organization_id,device_id,cloud_producer_id FROM fulfillment_config WHERE branch_id=$1 FOR SHARE',
        [scope.branchId],
      )
    ).rows[0];
    if (existing) {
      if (
        existing.organization_id !== scope.organizationId ||
        existing.device_id !== scope.deviceId ||
        existing.cloud_producer_id !== scope.fulfillmentProducerId
      )
        throw new Error('FULFILLMENT_CONFLICT');
      return { state: 'provisioned', created: false };
    }
    const menu = (
      await client.query(
        `SELECT m.payload FROM active_menu a JOIN menu_snapshots m ON m.id=a.release_id
         AND m.branch_id=a.branch_id WHERE a.branch_id=$1`,
        [scope.branchId],
      )
    ).rows[0]?.payload;
    if (!menu) return { state: 'waiting_menu' };
    const stations = pointStations(scope.branchId);
    const routing = firstRouting(menu, stations);
    await fulfillment.provisionFulfillmentInTransaction(client, {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      deviceId: scope.deviceId,
      producerId: scope.fulfillmentProducerId,
      stations,
      routing,
    });
    const kds = await fulfillment.provisionKdsStations(client, scope.branchId);
    // Menu and kitchen are ready: the point takes orders (04.12.2026 monoblock: a fresh server kept
    // the 001 default «closed», every sale BRANCH_UNAVAILABLE, and the register has no switch).
    // Only a branch nobody ever switched (version 1); the old installer's local service did the same.
    const opened = (
      await client.query(
        `UPDATE branch_config SET ordering_enabled=true,ordering_version=ordering_version+1
         WHERE id=$1 AND NOT ordering_enabled AND ordering_version=1 RETURNING id`,
        [scope.branchId],
      )
    ).rows.length;
    return {
      state: 'provisioned',
      created: true,
      routes: routing.routes.length,
      kds_stations: kds.stations.length,
      ordering: opened ? 'opened' : 'kept',
    };
  });
}

async function main(argv) {
  const [mode, appRoot, claimDir, ...extra] = argv;
  if (extra.length || !['pos', 'fulfillment'].includes(mode) || !appRoot || !claimDir)
    throw new Error('Invalid invocation');
  // Packages of the installed release, never a user-selected module directory.
  const require = createRequire(join(resolve(appRoot), 'package.json'));
  const load = (name) => import(pathToFileURL(require.resolve(name)).href);
  const [{ loadConfig }, db] = await Promise.all([
    load('@pickchick/platform'),
    load('@pickchick/database'),
  ]);
  const config = loadConfig('edge');
  const url = new URL(config.databaseUrl);
  if (url.username !== 'pickchick_edge_owner' || url.hostname !== '127.0.0.1')
    throw new Error('Owner connection required');
  const scope = await readClaimScope(resolve(claimDir));
  if (scope.branchId !== config.branchId) throw new Error('Foreign branch');
  const pool = db.createPool(config.databaseUrl, 1);
  try {
    const result =
      mode === 'pos'
        ? await bindPosStream(pool, scope, await load('@pickchick/pos-order-sync'))
        : await provisionPointFulfillment(pool, scope, {
            db,
            fulfillment: await load('@pickchick/edge-fulfillment'),
          });
    process.stdout.write(JSON.stringify(result) + '\n');
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    const code = /^[A-Z_]+$/.test(error?.message ?? '') ? error.message : 'FAILED';
    console.error(JSON.stringify({ event: 'point_streams_failed', code }));
    process.exitCode = 1;
  });
}
