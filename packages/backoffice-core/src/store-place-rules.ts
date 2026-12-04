import { z } from 'zod';
import type { DatabaseClient } from '@pickchick/database';
import { BackofficeError as ErrorCode } from './model.js';
import type { SalesActLine, SalesActRouting } from './store-sales-acts.js';

/**
 * «Склады списания по типам мест приготовления» (owner 04.12.2026: the stock repeats iiko; stage 3,
 * cloud 091, docs/operations/backoffice-store-documents.md «Склады списания и автоматические акты
 * списания»). In iiko the store settings of a department name, per cooking place type of a dish
 * (CookingPlaceType: «Кухня», «Гор цех», «Бар»), the store the act of realization writes that
 * dish's goods off; a dish without a cooking place type, or a type without a store, leaves the
 * main store of the department. Here: bo_store_place_rules (branch, place → store), no row = the
 * main store (bo_stores.is_default).
 *
 * - placeRouting: the SalesActRouting of the nightly documents (store-sales-acts.ts): the store of
 *   the rule of the SOLD DISH's place; a rule whose store was deleted falls back to the main store
 *   with the warning STORE_RULE_DELETED.
 * - Read: GET .../ops/nomenclature?store=place_rules (finance.read, as the other stock reads).
 * - Command: store_place_rules_save (P1 envelope, right stock.settings: the manager), patch of the
 *   listed places; store_id null removes the rule (the place goes to the main store again).
 */
type Db = Pick<DatabaseClient, 'query'>;

/** At most this many rules in one command (a department has a handful of cooking places). */
export const STORE_PLACE_RULES_MAX = 100;
/** The constraint of 091 that lets an auto document be a write-off (readiness of the split). */
const AUTO_SOURCE_CHECK = 'bo_store_documents_auto_source_check';

/** 091 is installed and readable by this role: the rule table and the auto write-off check. */
export async function placeRulesReady(db: Db) {
  const r = await db.query<{ ok: boolean }>(
    `SELECT CASE WHEN to_regclass('bo_store_place_rules') IS NULL
       OR to_regclass('bo_store_documents') IS NULL THEN false
       ELSE has_table_privilege('bo_store_place_rules','SELECT')
        AND EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('bo_store_documents')
          AND conname=$1) END ok`,
    [AUTO_SOURCE_CHECK],
  );
  return r.rows[0]?.ok === true;
}
/** The API role may write the rules (grants `write` of nomenclature-owner.mjs). */
export async function placeRulesWritable(db: Db) {
  const r = await db.query<{ ok: boolean }>(
    `SELECT CASE WHEN to_regclass('bo_store_place_rules') IS NULL THEN false
       ELSE has_table_privilege('bo_store_place_rules','INSERT')
        AND has_table_privilege('bo_store_place_rules','UPDATE')
        AND has_table_privilege('bo_store_place_rules','DELETE') END ok`,
  );
  return r.rows[0]?.ok === true;
}

export type PlaceRule = {
  place_id: string;
  store_id: string;
  /** The store of the rule is deleted (bo_stores.deleted): the main store takes it. */
  store_deleted?: boolean;
};
/** The warning of a rule whose store is deleted. */
export const STORE_RULE_DELETED = 'STORE_RULE_DELETED';

/**
 * The store of a written-off line (module comment): the rule of the sold dish's cooking place,
 * otherwise the main store. Pure.
 */
export function placeRouting(rules: PlaceRule[], defaultStore: string | null): SalesActRouting {
  const byPlace = new Map(rules.map((r) => [r.place_id, r]));
  return (line: SalesActLine) => {
    const rule = line.place_id === null ? undefined : byPlace.get(line.place_id);
    if (!rule) return defaultStore;
    if (rule.store_deleted) return { store_id: defaultStore, warning: STORE_RULE_DELETED };
    return rule.store_id;
  };
}

/** The rules of the branch with the state of their stores. */
export async function placeRulesOf(db: Db, branch: string): Promise<PlaceRule[]> {
  return (
    await db.query<PlaceRule>(
      `SELECT r.place_id,r.store_id,coalesce(s.deleted,true) store_deleted
       FROM bo_store_place_rules r
       LEFT JOIN bo_stores s ON s.branch_id=r.branch_id AND s.id=r.store_id
       WHERE r.branch_id=$1 ORDER BY r.place_id`,
      [branch],
    )
  ).rows;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
/** Is this query of GET .../ops/nomenclature the rules (`store=place_rules`)? */
export const isPlaceRulesQuery = (input: unknown) =>
  isObject(input) && input.store === 'place_rules';

async function placesOf(db: Db, branch: string) {
  const b = (
    await db.query<{ organization_id: string }>(
      'SELECT organization_id FROM branches WHERE id=$1',
      [branch],
    )
  ).rows[0];
  if (!b) throw new ErrorCode('NOT_FOUND');
  const places = (
    await db.query<{ id: string; name: string; deleted: boolean }>(
      `SELECT id,name,deleted FROM bo_nomenclature_refs
       WHERE organization_id=$1 AND kind='cooking_place' ORDER BY deleted,name,id`,
      [b.organization_id],
    )
  ).rows;
  return { org: b.organization_id, places };
}
const mainStoreOf = async (db: Db, branch: string) =>
  (
    await db.query<{ id: string }>(
      'SELECT id FROM bo_stores WHERE branch_id=$1 AND is_default AND NOT deleted',
      [branch],
    )
  ).rows[0]?.id ?? null;
const rulesView = async (db: Db, branch: string) =>
  (
    await db.query<{ place_id: string; store_id: string }>(
      'SELECT place_id,store_id FROM bo_store_place_rules WHERE branch_id=$1 ORDER BY place_id',
      [branch],
    )
  ).rows;

/**
 * GET .../ops/nomenclature?store=place_rules: the cooking places of the organization (084), the
 * rules of the branch and its main store. Before 091 (`ready: false`) there are no rules: every
 * dish leaves the main store. The caller checks 084 and 090.
 */
export async function readPlaceRules(db: Db, branch: string, input: unknown) {
  if (!isObject(input) || Object.keys(input).some((k) => k !== 'store'))
    throw new ErrorCode('INVALID_REQUEST');
  const { places } = await placesOf(db, branch);
  const ready = await placeRulesReady(db);
  return {
    places,
    rules: ready ? await rulesView(db, branch) : [],
    default_store_id: await mainStoreOf(db, branch),
    ready,
  };
}

export const StorePlaceRulesSaveCommand = z
  .strictObject({
    type: z.literal('store_place_rules_save'),
    rules: z
      .array(z.strictObject({ place_id: z.uuid(), store_id: z.uuid().nullable() }))
      .min(1)
      .max(STORE_PLACE_RULES_MAX),
  })
  .refine((c) => new Set(c.rules.map((r) => r.place_id)).size === c.rules.length, {
    message: 'place_id',
  });
export type StorePlaceRulesSaveInput = z.infer<typeof StorePlaceRulesSaveCommand>;

/**
 * store_place_rules_save in the caller's transaction (the shared envelope holds the branch lock,
 * the request id and bo_audit): the listed places take their store, or lose their rule (null).
 * A place must be a cooking place of the organization (a deleted one may only lose its rule); a
 * store must be a live store of this branch.
 */
export async function savePlaceRules(
  db: Db,
  branch: string,
  actor: string,
  c: StorePlaceRulesSaveInput,
) {
  const { org, places } = await placesOf(db, branch);
  const before = { rules: await rulesView(db, branch) };
  const known = new Map(places.map((p) => [p.id, p]));
  for (const r of c.rules) {
    const place = known.get(r.place_id);
    if (!place || (place.deleted && r.store_id !== null))
      throw new ErrorCode('INVALID_REQUEST', 'PLACE_UNKNOWN');
  }
  const stores = [...new Set(c.rules.flatMap((r) => (r.store_id === null ? [] : [r.store_id])))];
  if (stores.length > 0) {
    const live = (
      await db.query<{ id: string }>(
        'SELECT id FROM bo_stores WHERE branch_id=$1 AND NOT deleted AND id=ANY($2::uuid[])',
        [branch, stores],
      )
    ).rows;
    if (live.length !== stores.length) throw new ErrorCode('INVALID_REQUEST', 'STORE_UNKNOWN');
  }
  const removed = c.rules.filter((r) => r.store_id === null).map((r) => r.place_id);
  if (removed.length > 0)
    await db.query(
      'DELETE FROM bo_store_place_rules WHERE branch_id=$1 AND place_id=ANY($2::uuid[])',
      [branch, removed],
    );
  const set = c.rules.filter((r) => r.store_id !== null);
  if (set.length > 0)
    await db.query(
      `INSERT INTO bo_store_place_rules(branch_id,organization_id,place_id,store_id,updated_by)
       SELECT $1,$2,r.place_id,r.store_id,$3 FROM jsonb_to_recordset($4::jsonb) AS r(place_id uuid,store_id uuid)
       ON CONFLICT(branch_id,place_id) DO UPDATE SET store_id=EXCLUDED.store_id,
         updated_by=EXCLUDED.updated_by,updated_at=clock_timestamp()
       WHERE bo_store_place_rules.store_id IS DISTINCT FROM EXCLUDED.store_id`,
      [branch, org, actor, JSON.stringify(set)],
    );
  const result = {
    rules: await rulesView(db, branch),
    default_store_id: await mainStoreOf(db, branch),
  };
  return { result, before, entity: null };
}
