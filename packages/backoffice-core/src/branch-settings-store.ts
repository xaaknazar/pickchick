import type { DatabaseClient } from '@pickchick/database';
import { registerReceiptFilled, type RegisterReceipt } from '@pickchick/contracts';

/**
 * «Настройки точки» (cloud 102, «Администрирование» slice 3; docs/operations/backoffice-admin.md
 * «Срез 3»): what the rest of the back office reads from the newest settings version of a point,
 * apart from the screen (branch-settings.ts):
 *
 * - the start of the business day (minutes after Almaty midnight, 0-360, step 30) for the reports
 *   that bucket by day (sales-report.ts, expenses.ts): an event belongs to the business day
 *   `(Almaty time - start)::date`. With 0 (no version, 102 missing or not readable) every report
 *   keeps exactly its SQL of before;
 * - the receipt block for the register settings versions (register-settings.ts schema 4): the
 *   address and the receipt texts, or null when the point has none (then schema 3 as before).
 *
 * Nothing here fails because 102 is missing: without it or without SELECT the answers are the
 * defaults of before 102.
 */
type Db = Pick<DatabaseClient, 'query'>;

/** cloud 102 relations (branch-settings-grants.mjs). */
export const BRANCH_SETTINGS_RELATIONS = Object.freeze(['bo_branch_settings']);
/** The business day starts at most at 06:00, every 30 minutes. */
export const BUSINESS_DAY_START_MAX = 360;
export const BUSINESS_DAY_START_STEP = 30;

const privilege = async (db: Db, right: 'SELECT' | 'INSERT') =>
  (
    await db.query<{ ok: boolean | null }>(
      `SELECT to_regclass('bo_branch_settings') IS NOT NULL
        AND has_table_privilege(current_user, to_regclass('bo_branch_settings'), $1) AS ok`,
      [right],
    )
  ).rows[0]?.ok === true;
/** cloud 102 is installed and readable by this role (grants `on`). */
export const branchSettingsReady = (db: Db) => privilege(db, 'SELECT');
/** The role may save a new version (grants `on`: SELECT and INSERT). */
export const branchSettingsWritable = async (db: Db) =>
  (await branchSettingsReady(db)) && (await privilege(db, 'INSERT'));

const validStart = (minutes: number) =>
  Number.isInteger(minutes) &&
  minutes >= 0 &&
  minutes <= BUSINESS_DAY_START_MAX &&
  minutes % BUSINESS_DAY_START_STEP === 0;

/**
 * The start of the business day of each point (minutes; 0 for a point without a version, and for
 * every point without 102 or its read right).
 */
export async function businessDayStarts(
  db: Db,
  branches: readonly string[],
): Promise<Map<string, number>> {
  const out = new Map(branches.map((b) => [b, 0]));
  if (!branches.length || !(await branchSettingsReady(db))) return out;
  for (const r of (
    await db.query<{ branch_id: string; start: number }>(
      `SELECT DISTINCT ON (branch_id) branch_id::text,business_day_start start FROM bo_branch_settings
       WHERE branch_id=ANY($1::uuid[]) ORDER BY branch_id,version DESC`,
      [[...branches]],
    )
  ).rows)
    if (validStart(r.start)) out.set(r.branch_id, r.start);
  return out;
}
/** The start of the business day of one point (minutes, 0 by default). */
export const businessDayStart = async (db: Db, branch: string) =>
  (await businessDayStarts(db, [branch])).get(branch) ?? 0;

/**
 * SQL of the business day of the timestamptz expression `ts`. With 0 exactly the expression the
 * reports used before 102 (Almaty calendar date), so their SQL does not change at all.
 */
export function businessDaySql(ts: string, minutes: number): string {
  if (!validStart(minutes)) throw new Error('Invalid business day start');
  return minutes === 0
    ? `(${ts} AT TIME ZONE 'Asia/Almaty')::date`
    : `((${ts} AT TIME ZONE 'Asia/Almaty') - interval '${minutes} minutes')::date`;
}

/**
 * The window of instants of the business days start_date..end_date (YYYY-MM-DD): from the start
 * of the first day to the start of the day after the last one. Almaty is UTC+5 all year (no
 * daylight saving since 2004; the reports assume it already, +05:00 in expenses.ts).
 */
export function businessDayWindow(startDate: string, endDate: string, minutes: number) {
  if (!validStart(minutes)) throw new Error('Invalid business day start');
  const at = (day: string) => Date.parse(`${day}T00:00:00+05:00`) + minutes * 60000;
  return {
    start: new Date(at(startDate)),
    end: new Date(at(endDate) + 86400000),
  };
}

/** The business day (YYYY-MM-DD) of an instant with the start `minutes` (pure, for the tests). */
export function businessDayOf(instant: Date | string | number, minutes: number): string {
  if (!validStart(minutes)) throw new Error('Invalid business day start');
  return new Date(new Date(instant).getTime() + 5 * 3600000 - minutes * 60000)
    .toISOString()
    .slice(0, 10);
}

/** «HH:MM» of a start in minutes. */
export const businessDayStartText = (minutes: number) =>
  `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

/**
 * The receipt block of the newest version of a point for the register settings (schema 4), or
 * null when there is none that says something (no version, no address and no texts) or 102 is not
 * readable.
 */
export async function branchReceipt(db: Db, branch: string): Promise<RegisterReceipt | null> {
  if (!(await branchSettingsReady(db))) return null;
  const r = (
    await db.query<{
      address_kk: string | null;
      address_ru: string | null;
      thanks_kk: string[];
      thanks_ru: string[];
      footer_kk: string[];
      footer_ru: string[];
    }>(
      `SELECT address_kk,address_ru,receipt_thanks_kk thanks_kk,receipt_thanks_ru thanks_ru,
         receipt_footer_kk footer_kk,receipt_footer_ru footer_ru
       FROM bo_branch_settings WHERE branch_id=$1 ORDER BY version DESC LIMIT 1`,
      [branch],
    )
  ).rows[0];
  if (!r) return null;
  const receipt: RegisterReceipt = {
    address_kk: r.address_kk,
    address_ru: r.address_ru,
    thanks_kk: r.thanks_kk,
    thanks_ru: r.thanks_ru,
    footer_kk: r.footer_kk,
    footer_ru: r.footer_ru,
  };
  return registerReceiptFilled(receipt) ? receipt : null;
}
