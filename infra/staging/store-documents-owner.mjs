/**
 * «Склад как в iiko» (owner 03.12.2026; docs/operations/backoffice-store-documents.md): the
 * guarded owner steps of cloud 090.
 *
 *   node infra/staging/store-documents-owner.mjs inspect-090
 *   node infra/staging/store-documents-owner.mjs deploy-090
 *   node infra/staging/store-documents-owner.mjs stores --branch <uuid> [--default <store uuid>]
 *   node infra/staging/store-documents-owner.mjs stores --branch <uuid> [--default <uuid>] --apply
 *   node infra/staging/store-documents-owner.mjs inspect-091
 *   node infra/staging/store-documents-owner.mjs deploy-091
 *   node infra/staging/store-documents-owner.mjs place-rules --branch <uuid> [--apply]
 *
 * Run inside the candidate API image as the cloud owner (CLOUD_DATABASE_URL of pickchick_owner on
 * pickchick_cloud), in ONE transaction each.
 * - deploy-090: every applied migration must match its file byte for byte, 084 must be applied and
 *   nothing but 090 and the tolerated 078 may be pending (later files are not looked at); then 090
 *   with its ledger row. The grants ride `nomenclature-owner.mjs grants on|write|off` (run it
 *   after). inspect-090 does the same and rolls back.
 * - stores: the stores of the branch = the iiko stores (bo_nomenclature_refs kind store, imported
 *   with the nomenclature) of the branch's department (the only live department of the
 *   organization, or the one named like the branch). The default store is --default, otherwise
 *   the one store whose name holds «кухня». Without --apply it prints the plan; with it the stores
 *   are written (a store already there keeps its id, takes the iiko name; a store no longer in iiko
 *   is marked deleted).
 * - deploy-091 (owner 04.12.2026: «Склады списания по типам мест приготовления» and the automatic
 *   write-offs of the day): every applied migration must match its file byte for byte, 090 must be
 *   applied and nothing but 091 and the tolerated 078 may be pending up to 091; then 091 with its
 *   ledger row. Then `nomenclature-owner.mjs grants write` (bo_store_place_rules). inspect-091
 *   does the same and rolls back.
 * - place-rules: proposes the store of each live cooking place type of the organization by name,
 *   as at the owner's point: «Бар» → the one live store of the branch whose name holds «бар»;
 *   «Кухня» and any «… цех» («Гор цех») → the main store; any other place is left without a
 *   rule (the main store takes it anyway) and listed. Without --apply it prints the plan; with it the rules are written
 *   (a rule of another place is kept; the manager edits them in the back office).
 * Output is names, counts and ids, never the connection string.
 */
import { readFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { TOLERATED_PENDING } from './nomenclature-owner.mjs';

export const MIGRATION_090 = '090_cloud_backoffice_store_documents.sql';
export const MIGRATION_091 = '091_cloud_backoffice_store_auto_writeoffs.sql';
const NOMENCLATURE_084 = '084_cloud_backoffice_nomenclature.sql';
export class StoreDocumentsGuardError extends Error {}
const guard = (value, message) => {
  if (!value) throw new StoreDocumentsGuardError(message);
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Ledger-exact migrate() for 090 on the owner's open transaction: every applied file byte for
 * byte, 084 applied, pending up to 090 only 090 and the tolerated 078.
 */
export async function migrateStoreDocuments(client, directory) {
  const files = (await readdir(directory)).filter((n) => /^\d{3}_[a-z0-9_]+\.sql$/.test(n)).sort();
  const rows = (await client.query('SELECT version,checksum,scope FROM schema_migrations')).rows;
  const source = (name) => readFile(new URL(name, `file://${directory}/`), 'utf8');
  const sha = (text) => createHash('sha256').update(text).digest('hex');
  for (const r of rows) {
    guard(r.scope === 'cloud' && files.includes(r.version), 'Unexpected migration ledger');
    guard(sha(await source(r.version)) === r.checksum, `Changed migration: ${r.version}`);
  }
  guard(
    rows.some((r) => r.version === NOMENCLATURE_084),
    '084 is not applied',
  );
  guard(!rows.some((r) => r.version === MIGRATION_090), 'Already deployed');
  const pending = files.filter((f) => f <= MIGRATION_090 && !rows.some((r) => r.version === f));
  guard(
    pending.at(-1) === MIGRATION_090 &&
      pending.slice(0, -1).every((f) => TOLERATED_PENDING.includes(f)),
    'Unexpected pending migrations',
  );
  const sql = await source(MIGRATION_090);
  await client.query(sql);
  await client.query('INSERT INTO schema_migrations(version,checksum,scope) VALUES($1,$2,$3)', [
    MIGRATION_090,
    sha(sql),
    'cloud',
  ]);
  return [MIGRATION_090];
}

/**
 * Ledger-exact migrate() for 091 on the owner's open transaction: every applied file byte for
 * byte, 090 applied, pending up to 091 only 091 and the tolerated 078.
 */
export async function migrateStoreAutoWriteoffs(client, directory) {
  const files = (await readdir(directory)).filter((n) => /^\d{3}_[a-z0-9_]+\.sql$/.test(n)).sort();
  const rows = (await client.query('SELECT version,checksum,scope FROM schema_migrations')).rows;
  const source = (name) => readFile(new URL(name, `file://${directory}/`), 'utf8');
  const sha = (text) => createHash('sha256').update(text).digest('hex');
  for (const r of rows) {
    guard(r.scope === 'cloud' && files.includes(r.version), 'Unexpected migration ledger');
    guard(sha(await source(r.version)) === r.checksum, `Changed migration: ${r.version}`);
  }
  guard(
    rows.some((r) => r.version === MIGRATION_090),
    '090 is not applied',
  );
  guard(!rows.some((r) => r.version === MIGRATION_091), 'Already deployed');
  const pending = files.filter((f) => f <= MIGRATION_091 && !rows.some((r) => r.version === f));
  guard(
    pending.at(-1) === MIGRATION_091 &&
      pending.slice(0, -1).every((f) => TOLERATED_PENDING.includes(f)),
    'Unexpected pending migrations',
  );
  const sql = await source(MIGRATION_091);
  await client.query(sql);
  await client.query('INSERT INTO schema_migrations(version,checksum,scope) VALUES($1,$2,$3)', [
    MIGRATION_091,
    sha(sql),
    'cloud',
  ]);
  return [MIGRATION_091];
}

/** The proposed store of each cooking place (module comment); pure over the read rows. */
export function planPlaceRules({ places, stores }) {
  const live = stores.filter((s) => !s.deleted);
  const main = live.find((s) => s.is_default);
  guard(main, 'The branch has no main store');
  const bars = live.filter((s) => /бар/i.test(s.name));
  const rules = [];
  const skipped = [];
  for (const p of places.filter((x) => !x.deleted)) {
    const name = p.name.trim();
    if (/бар/i.test(name)) {
      if (bars.length === 1)
        rules.push({ place_id: p.id, place: name, store_id: bars[0].id, store: bars[0].name });
      else
        skipped.push({
          place_id: p.id,
          place: name,
          reason: bars.length === 0 ? 'no bar store' : 'several bar stores',
        });
    } else if (/кухня|цех/i.test(name))
      rules.push({ place_id: p.id, place: name, store_id: main.id, store: main.name });
    else skipped.push({ place_id: p.id, place: name, reason: 'not known: the main store' });
  }
  return { main_store: { id: main.id, name: main.name }, rules, skipped };
}

async function readPlaceRulesInput(client, branchId) {
  const branch = (
    await client.query('SELECT id,organization_id FROM branches WHERE id=$1', [branchId])
  ).rows[0];
  guard(branch, 'Unknown branch');
  guard(
    (await client.query("SELECT to_regclass('bo_store_place_rules') t")).rows[0].t !== null,
    '091 is not applied',
  );
  const places = (
    await client.query(
      `SELECT id,name,deleted FROM bo_nomenclature_refs
       WHERE organization_id=$1 AND kind='cooking_place' ORDER BY name,id`,
      [branch.organization_id],
    )
  ).rows;
  const stores = (
    await client.query(
      'SELECT id,name,is_default,deleted FROM bo_stores WHERE branch_id=$1 ORDER BY name,id',
      [branchId],
    )
  ).rows;
  return { branch, places, stores };
}

/** Write the proposed rules (the caller's transaction). */
export async function applyPlaceRules(client, branchId) {
  const input = await readPlaceRulesInput(client, branchId);
  const plan = planPlaceRules(input);
  for (const r of plan.rules)
    await client.query(
      `INSERT INTO bo_store_place_rules(branch_id,organization_id,place_id,store_id,updated_by)
       VALUES($1,$2,$3,$4,NULL)
       ON CONFLICT(branch_id,place_id) DO UPDATE SET store_id=EXCLUDED.store_id,updated_by=NULL,
         updated_at=clock_timestamp()`,
      [branchId, input.branch.organization_id, r.place_id, r.store_id],
    );
  return plan;
}

/** The stores of the branch's department (module comment); pure over the read rows. */
export function planStores({ branch, departments, stores, existing, defaultStore }) {
  const live = departments.filter((d) => !d.deleted);
  const department =
    live.length === 1
      ? live[0]
      : live.find((d) => d.name.trim().toLowerCase() === branch.name.trim().toLowerCase());
  guard(department, 'The department of the branch is not known');
  const own = stores.filter((s) => s.parent_id === department.id && !s.deleted);
  guard(own.length > 0, 'The department has no stores');
  let main = defaultStore;
  if (main === undefined) {
    const kitchens = own.filter((s) => /кухня/i.test(s.name));
    guard(kitchens.length === 1, 'Name the default store with --default');
    main = kitchens[0].id;
  }
  guard(
    own.some((s) => s.id === main),
    'The default store is not a store of the department',
  );
  const write = own.map((s) => ({ id: s.id, name: s.name, is_default: s.id === main }));
  const gone = existing
    .filter((e) => !e.deleted && !own.some((s) => s.id === e.id))
    .map((e) => e.id);
  return { department: { id: department.id, name: department.name }, stores: write, deleted: gone };
}

async function readStoresInput(client, branchId) {
  const branch = (
    await client.query('SELECT id,name,organization_id FROM branches WHERE id=$1', [branchId])
  ).rows[0];
  guard(branch, 'Unknown branch');
  const refs = (
    await client.query(
      `SELECT kind,id,name,parent_id,deleted FROM bo_nomenclature_refs
       WHERE organization_id=$1 AND kind IN ('department','store')`,
      [branch.organization_id],
    )
  ).rows;
  const existing = (
    await client.query('SELECT id,deleted FROM bo_stores WHERE branch_id=$1', [branchId])
  ).rows;
  return {
    branch,
    departments: refs.filter((r) => r.kind === 'department'),
    stores: refs.filter((r) => r.kind === 'store'),
    existing,
  };
}

/** Write the planned stores (the caller's transaction). */
export async function applyStores(client, branchId, defaultStore) {
  const input = await readStoresInput(client, branchId);
  const plan = planStores({ ...input, defaultStore });
  // The partial unique index holds one default: clear it before the new one is set.
  await client.query('UPDATE bo_stores SET is_default=false WHERE branch_id=$1', [branchId]);
  for (const s of plan.stores)
    await client.query(
      `INSERT INTO bo_stores(branch_id,organization_id,id,name,is_default,deleted)
       VALUES($1,$2,$3,$4,$5,false)
       ON CONFLICT(branch_id,id) DO UPDATE SET name=EXCLUDED.name,is_default=EXCLUDED.is_default,
         deleted=false,updated_at=clock_timestamp()`,
      [branchId, input.branch.organization_id, s.id, s.name, s.is_default],
    );
  if (plan.deleted.length > 0)
    await client.query(
      `UPDATE bo_stores SET deleted=true,updated_at=clock_timestamp()
       WHERE branch_id=$1 AND id=ANY($2::uuid[])`,
      [branchId, plan.deleted],
    );
  return plan;
}

function parseArguments(argv) {
  const [command, ...rest] = argv;
  const flag = (name) => {
    const at = rest.indexOf(name);
    return at >= 0 ? rest[at + 1] : undefined;
  };
  if (
    command === 'inspect-090' ||
    command === 'deploy-090' ||
    command === 'inspect-091' ||
    command === 'deploy-091'
  ) {
    guard(rest.length === 0, `${command} takes no arguments`);
    return { command };
  }
  if (command === 'stores') {
    const branch = flag('--branch');
    guard(UUID.test(branch ?? ''), 'stores takes --branch <uuid>');
    const main = flag('--default');
    guard(main === undefined || UUID.test(main), '--default takes a store uuid');
    return { command, branch, defaultStore: main, apply: rest.includes('--apply') };
  }
  if (command === 'place-rules') {
    const branch = flag('--branch');
    guard(UUID.test(branch ?? ''), 'place-rules takes --branch <uuid>');
    guard(
      rest.every((a, i) => a === '--apply' || a === '--branch' || rest[i - 1] === '--branch'),
      'place-rules takes --branch <uuid> [--apply]',
    );
    return { command, branch, apply: rest.includes('--apply') };
  }
  throw new StoreDocumentsGuardError('Unknown command');
}

async function main(argv) {
  const args = parseArguments(argv);
  let url;
  try {
    url = new URL(process.env.CLOUD_DATABASE_URL ?? '');
  } catch {
    url = null;
  }
  guard(
    url?.username === 'pickchick_owner' && url.pathname === '/pickchick_cloud',
    'Owner database required',
  );
  const { createPool } = await import('@pickchick/database');
  const pool = createPool(url.href),
    c = await pool.connect();
  try {
    if (args.command === 'stores' && !args.apply) {
      await c.query('BEGIN READ ONLY');
      const input = await readStoresInput(c, args.branch);
      await c.query('ROLLBACK');
      console.log(JSON.stringify(planStores({ ...input, defaultStore: args.defaultStore })));
      return;
    }
    if (args.command === 'place-rules' && !args.apply) {
      await c.query('BEGIN READ ONLY');
      const input = await readPlaceRulesInput(c, args.branch);
      await c.query('ROLLBACK');
      console.log(JSON.stringify(planPlaceRules(input)));
      return;
    }
    await c.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
    let result;
    const inspect = args.command === 'inspect-090' || args.command === 'inspect-091';
    if (args.command === 'stores') result = await applyStores(c, args.branch, args.defaultStore);
    else if (args.command === 'place-rules') result = await applyPlaceRules(c, args.branch);
    else {
      const directory = fileURLToPath(new URL('../../db/cloud/migrations/', import.meta.url));
      result = {
        inspect,
        applied: await (args.command.endsWith('-091')
          ? migrateStoreAutoWriteoffs(c, directory)
          : migrateStoreDocuments(c, directory)),
      };
    }
    await c.query(inspect ? 'ROLLBACK' : 'COMMIT');
    console.log(JSON.stringify(result));
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
    await pool.end();
  }
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1])
  main(process.argv.slice(2)).catch((e) => {
    console.error(
      e instanceof StoreDocumentsGuardError
        ? `Store documents owner guard: ${e.message}`
        : 'Store documents owner transaction failed; inspect state before retry.',
    );
    process.exitCode = 1;
  });
