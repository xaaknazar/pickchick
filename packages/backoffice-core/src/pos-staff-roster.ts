import { createHmac, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { transaction, type DatabaseClient, type DatabasePool } from '@pickchick/database';
import {
  STAFF_ROSTER_MAX_STAFF,
  STAFF_ROSTER_SCHEMA_VERSION,
  StaffPinClearSchema,
  StaffPinSetSchema,
  StaffRosterPullRequestSchema,
  StaffRosterReceiptSchema,
  StaffRosterSchema,
  type StaffRoster,
  type StaffRosterEntry,
  type StaffRosterPin,
  type StaffRosterPullRequest,
} from '@pickchick/contracts';
import {
  authenticateDevice,
  canonicalJson,
  hashJson,
  SyncError,
  type DeviceAuth,
} from '@pickchick/menu-sync';
import { BackofficeError as ErrorCode } from './model.js';
import { rosterEntry } from './positions.js';

/**
 * «Сотрудники и ПИН из кабинета» (stage 5 «Персонал», slice 1, owner 05.12.2026; cloud 097,
 * docs/operations/backoffice-staff.md, contract packages/contracts/src/staff-roster.ts). As in
 * iiko, the employee and the POS PIN are kept in the back office and reach the cash desk by
 * themselves, exactly like the register settings (register-settings.ts, cloud 092):
 *
 * - PIN: staff_pin_set {employee_id, pin} / staff_pin_clear {employee_id} (envelope of POST
 *   .../commands, right staff.pin: the manager). A PIN is set only on a working card with access
 *   to the cash desk (pos_access cashier or shift_manager, positions.ts rosterEntry). The PIN is
 *   hashed exactly as the edge hashes it (packages/local-orders staff-passwords.ts setStaffPin):
 *   login = HMAC-SHA256(branch PIN key as its 64-character hex text, pin) in hex; verifier =
 *   scrypt('PickChick-PIN:' + pin, 32 random bytes of salt, 32 bytes, N 32768, r 8, p 3). The PIN
 *   is never stored, logged, echoed in an answer, an audit row or bo_commands (the idempotency
 *   digest of the command leaves it out, staffPinDigestInput).
 * - Versions: syncStaffRoster in the same transaction as every command that can change the
 *   roster (a PIN set or cleared, an employee card saved or removed, the positions list saved).
 *   The roster is every working card with access to the cash desk, ordered by employee id, with
 *   its edge staff id (edge-staff.ts), name, edge role and PIN or null. A new version is written
 *   only when that content differs from the newest version.
 * - Transport: pullStaffRoster / recordStaffRosterReceipt behind
 *   POST internal/v1/edge/staff-roster/pull|receipt (services/api staff-roster-controller.ts),
 *   device auth as the register settings.
 * - Read: GET .../ops/staff-roster?delivery=status (readStaffRosterStatus): the newest version
 *   and what the edge did with it, and per employee only whether a PIN is set.
 */
type Db = Pick<DatabaseClient, 'query'>;

/** cloud 097 relations (staff-roster-grants.mjs). */
export const STAFF_ROSTER_RELATIONS = Object.freeze([
  'bo_pos_staff_pin_keys',
  'bo_pos_staff_pins',
  'bo_pos_staff_rosters',
  'bo_pos_staff_roster_deliveries',
  'bo_pos_staff_roster_receipts',
  'bo_pos_staff_roster_edge_state',
]);
/** The right of staff_pin_set and staff_pin_clear (roles.ts BACKOFFICE_P1_PERMISSIONS). */
export const STAFF_PIN_PERMISSION = 'staff.pin' as const;

// ------------------------------------------------------------------------------- PIN hash ----

/** The scrypt parameters of the edge (local-orders staff-passwords.ts SCRYPT), byte for byte. */
export const STAFF_PIN_SCRYPT = Object.freeze({
  N: 32768,
  r: 8,
  p: 3,
  maxmem: 64 * 1024 * 1024,
});
/** The edge derives the verifier of 'PickChick-PIN:' + pin (setStaffPin, loginStaffPin). */
export const STAFF_PIN_PASSWORD_PREFIX = 'PickChick-PIN:';
const KEY_BYTES = 32;

/**
 * The lookup login of a PIN: HMAC-SHA256 keyed with the branch PIN key AS TEXT (the 64 hex
 * characters, not the decoded bytes: the edge passes the `secret` column string to createHmac),
 * over the PIN digits, in lower-case hex.
 */
export function staffPinLogin(pinKey: string, pin: string): string {
  return createHmac('sha256', pinKey).update(pin).digest('hex');
}

/**
 * At most two scrypt derivations at once in this API process (each holds tens of MiB); a few more
 * wait briefly, the rest are refused SERVICE_UNAVAILABLE (503, retryable). Only the manager's
 * PIN command derives, so this is never the hot path.
 */
export class ScryptSlots {
  private active = 0;
  private readonly waiting: Array<{ grant: () => void; timer: ReturnType<typeof setTimeout> }> = [];
  constructor(
    readonly limit = 2,
    readonly maxWaiting = 16,
    readonly waitMs = 10_000,
  ) {}
  acquire(): Promise<void> {
    if (this.active < this.limit) {
      this.active++;
      return Promise.resolve();
    }
    if (this.waiting.length >= this.maxWaiting)
      return Promise.reject(new ErrorCode('SERVICE_UNAVAILABLE'));
    return new Promise((resolve, reject) => {
      const entry = {
        grant: () => {
          clearTimeout(entry.timer);
          resolve();
        },
        timer: setTimeout(() => {
          const index = this.waiting.indexOf(entry);
          if (index >= 0) this.waiting.splice(index, 1);
          reject(new ErrorCode('SERVICE_UNAVAILABLE'));
        }, this.waitMs),
      };
      this.waiting.push(entry);
    });
  }
  release() {
    const next = this.waiting.shift();
    if (next) next.grant();
    else this.active = Math.max(0, this.active - 1);
  }
  get inUse() {
    return this.active;
  }
  get queued() {
    return this.waiting.length;
  }
}
export const staffPinSlots = new ScryptSlots();

function derive(pin: string, salt: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      STAFF_PIN_PASSWORD_PREFIX + pin,
      Buffer.from(salt, 'hex'),
      KEY_BYTES,
      STAFF_PIN_SCRYPT,
      (error, key) => (error ? reject(new ErrorCode('SERVICE_UNAVAILABLE')) : resolve(key)),
    );
  });
}

const PIN = z.string().regex(/^[0-9]{4}$/);
/**
 * The scrypt-v1 salt and verifier of a PIN, as the edge's makeStaffPasswordVerifier makes them
 * for 'PickChick-PIN:' + pin. `salt` only for pinned test vectors; a new random one otherwise.
 */
export async function staffPinVerifier(
  pin: string,
  salt: string = randomBytes(KEY_BYTES).toString('hex'),
  slots: ScryptSlots = staffPinSlots,
): Promise<{ algorithm: 'scrypt-v1'; salt: string; verifier: string }> {
  if (!PIN.safeParse(pin).success || !/^[a-f0-9]{64}$/.test(salt))
    throw new ErrorCode('INVALID_REQUEST');
  await slots.acquire();
  try {
    const key = await derive(pin, salt);
    try {
      return { algorithm: 'scrypt-v1', salt, verifier: key.toString('hex') };
    } finally {
      key.fill(0);
    }
  } finally {
    slots.release();
  }
}
/** Does `pin` match a stored salt and verifier (the edge's comparison; tests and tools only). */
export async function staffPinMatches(pin: string, salt: string, verifier: string) {
  const key = await derive(pin, salt);
  try {
    return timingSafeEqual(key, Buffer.from(verifier, 'hex'));
  } finally {
    key.fill(0);
  }
}

// ------------------------------------------------------------------------------ readiness ----

const privileges = async (db: Db, pairs: readonly (readonly [string, string])[]) =>
  (
    await db.query<{ ok: boolean | null }>(
      `SELECT bool_and(to_regclass(p.name) IS NOT NULL
         AND coalesce(has_table_privilege(current_user, to_regclass(p.name), p.privilege), false)) AS ok
       FROM unnest($1::text[], $2::text[]) AS p(name, privilege)`,
      [pairs.map(([name]) => name), pairs.map(([, right]) => right)],
    )
  ).rows[0]?.ok === true;

/** cloud 097 is installed and every relation is readable by this role (grants `on`). */
export const staffRosterReady = (db: Db) =>
  privileges(
    db,
    STAFF_ROSTER_RELATIONS.map((name) => [name, 'SELECT'] as const),
  );
/**
 * The role may set PINs, write versions and record the edge transport (grants `write`: INSERT,
 * and UPDATE of only the PIN columns, the delivery counter and the edge report columns).
 */
export async function staffRosterWritable(db: Db) {
  if (
    !(await privileges(
      db,
      STAFF_ROSTER_RELATIONS.map((name) => [name, 'INSERT'] as const),
    ))
  )
    return false;
  const r = await db.query<{ ok: boolean }>(
    `SELECT has_column_privilege('bo_pos_staff_pins','verifier','UPDATE')
      AND has_column_privilege('bo_pos_staff_roster_deliveries','deliveries','UPDATE')
      AND has_column_privilege('bo_pos_staff_roster_edge_state','active_version','UPDATE') ok`,
  );
  return r.rows[0]?.ok === true;
}

/** Serializes PINs, versions, deliveries and receipts of one branch. */
async function lockRoster(db: Db, branch: string) {
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
    'bo:staff-roster:' + branch,
  ]);
}

async function pinKey(db: Db, branch: string, create: boolean): Promise<string | null> {
  if (create)
    await db.query(
      'INSERT INTO bo_pos_staff_pin_keys(branch_id,secret) VALUES($1,$2) ON CONFLICT DO NOTHING',
      [branch, randomBytes(32).toString('hex')],
    );
  return (
    (
      await db.query<{ secret: string }>(
        'SELECT secret FROM bo_pos_staff_pin_keys WHERE branch_id=$1',
        [branch],
      )
    ).rows[0]?.secret ?? null
  );
}

// -------------------------------------------------------------------------------- content ----

/** Name of a card as the roster carries it (the contract allows 1-100 characters). */
const rosterName = (name: string) => name.trim().slice(0, 100).trim();

/**
 * Every working card of the branch with access to the cash desk, by employee id, with its PIN
 * (or null). CONFLICT/STAFF_ROSTER_LIMIT above the 200 people of one version.
 */
export async function staffRosterContent(db: Db, branch: string): Promise<StaffRosterEntry[]> {
  const cards = (
    await db.query<{ id: string; payload: Record<string, unknown> }>(
      `SELECT id::text AS id,payload FROM bo_records WHERE branch_id=$1 AND kind='employee'
       ORDER BY id LIMIT 1001`,
      [branch],
    )
  ).rows;
  if (cards.length > 1000) throw new ErrorCode('NOT_READY');
  const pins = new Map(
    (
      await db.query<{ employee_id: string; login: string; salt: string; verifier: string }>(
        `SELECT employee_id::text employee_id,login,salt,verifier FROM bo_pos_staff_pins
         WHERE branch_id=$1 AND login IS NOT NULL`,
        [branch],
      )
    ).rows.map((p) => [
      p.employee_id.toLowerCase(),
      {
        algorithm: 'scrypt-v1' as const,
        login: p.login,
        salt: p.salt,
        verifier: p.verifier,
      } satisfies StaffRosterPin,
    ]),
  );
  const staff: StaffRosterEntry[] = [];
  for (const card of cards) {
    const entry = rosterEntry(card.id, card.payload);
    const name = rosterName(entry.name);
    if (!entry.role || !entry.edge_staff_id || !name) continue;
    staff.push({
      edge_staff_id: entry.edge_staff_id,
      employee_id: entry.employee_id,
      name,
      role: entry.role,
      pin: pins.get(entry.employee_id) ?? null,
    });
  }
  staff.sort((a, b) =>
    a.employee_id < b.employee_id ? -1 : a.employee_id > b.employee_id ? 1 : 0,
  );
  if (staff.length > STAFF_ROSTER_MAX_STAFF) throw new ErrorCode('CONFLICT', 'STAFF_ROSTER_LIMIT');
  return staff;
}

/** What a version says, for "nothing changed": the PIN key and the staff list. */
const contentOf = (key: string, staff: readonly StaffRosterEntry[]) =>
  canonicalJson({ pin_key: key, staff });

type Latest = {
  id: string;
  version: number;
  payload: StaffRoster;
  checksum: string;
  created_at: Date;
  delivered_at: Date | null;
  result: 'applied' | 'rejected' | null;
  reason: string | null;
  recorded_at: Date | null;
};
async function latestOf(db: Db, branch: string): Promise<Latest | undefined> {
  return (
    await db.query<Latest>(
      `SELECT s.id,s.version,s.payload,s.checksum,s.created_at,d.first_delivered_at delivered_at,
         r.result,r.reason,r.recorded_at
       FROM bo_pos_staff_rosters s
       LEFT JOIN bo_pos_staff_roster_deliveries d ON d.roster_id=s.id
       LEFT JOIN bo_pos_staff_roster_receipts r ON r.roster_id=s.id
       WHERE s.branch_id=$1 ORDER BY s.version DESC LIMIT 1`,
      [branch],
    )
  ).rows[0];
}

export interface StaffRosterVersion {
  version: number;
  roster_id: string;
  /** false: the roster is the newest version already (nothing was written). */
  changed: boolean;
}

/**
 * The roster of the branch after a change, in the caller's back-office transaction (the envelope
 * holds the branch lock, the request id and bo_audit): a new version when the content differs
 * from the newest version, written by `actor`. null without cloud 097 (or its read rights), and
 * before the first version while nobody has access to the cash desk. A role that may read but not
 * write the 097 relations refuses a change: NOT_READY/STAFF_ROSTER_READ_ONLY, so the cash desk
 * never keeps an old roster silently. The version is above every cloud version and above the
 * version the edge reports as active.
 */
export async function syncStaffRoster(
  db: Db,
  branch: string,
  actor: string,
): Promise<StaffRosterVersion | null> {
  if (!(await staffRosterReady(db))) return null;
  await lockRoster(db, branch);
  const staff = await staffRosterContent(db, branch);
  const latest = await latestOf(db, branch);
  if (!latest && staff.length === 0) return null;
  const writable = await staffRosterWritable(db);
  const key = (await pinKey(db, branch, writable)) ?? latest?.payload.pin_key ?? null;
  if (
    latest &&
    key &&
    contentOf(latest.payload.pin_key, latest.payload.staff) === contentOf(key, staff)
  )
    return { version: latest.version, roster_id: latest.id, changed: false };
  if (!writable || !key) throw new ErrorCode('NOT_READY', 'STAFF_ROSTER_READ_ONLY');
  const org = (
    await db.query<{ organization_id: string }>(
      'SELECT organization_id FROM branches WHERE id=$1',
      [branch],
    )
  ).rows[0]?.organization_id;
  if (!org) throw new ErrorCode('NOT_FOUND');
  const edge = (
    await db.query<{ active_version: number | null }>(
      'SELECT active_version FROM bo_pos_staff_roster_edge_state WHERE branch_id=$1',
      [branch],
    )
  ).rows[0];
  const version = Math.max(latest?.version ?? 0, edge?.active_version ?? 0) + 1;
  if (version > 2147483647) throw new ErrorCode('CONFLICT');
  const now = (await db.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0]!.now;
  const parsed = StaffRosterSchema.safeParse({
    schema_version: STAFF_ROSTER_SCHEMA_VERSION,
    roster_id: randomUUID(),
    branch_id: branch,
    version,
    created_at: now.toISOString(),
    pin_key: key,
    staff,
  });
  // Only a stored PIN that breaks uniqueness could fail here; the table forbids it.
  if (!parsed.success) throw new ErrorCode('CONFLICT');
  const roster = parsed.data;
  await db.query(
    `INSERT INTO bo_pos_staff_rosters(id,branch_id,organization_id,version,schema_version,payload,checksum,actor_id,created_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      roster.roster_id,
      branch,
      org,
      version,
      STAFF_ROSTER_SCHEMA_VERSION,
      roster,
      hashJson(roster),
      actor,
      now,
    ],
  );
  return { version, roster_id: roster.roster_id, changed: true };
}

// ------------------------------------------------------------------------------- commands ----

export const StaffPinSetCommand = StaffPinSetSchema.extend({
  type: z.literal('staff_pin_set'),
});
export const StaffPinClearCommand = StaffPinClearSchema.extend({
  type: z.literal('staff_pin_clear'),
});
/** POST .../commands body of staff_pin_set / staff_pin_clear (the envelope of model.ts Request). */
export const StaffPinRequest = z.strictObject({
  request_id: z.uuid(),
  reason: z.string().trim().min(3).max(500),
  command: z.discriminatedUnion('type', [StaffPinSetCommand, StaffPinClearCommand]),
});
export type StaffPinRequestInput = z.infer<typeof StaffPinRequest>;
export const STAFF_PIN_COMMANDS = Object.freeze(['staff_pin_set', 'staff_pin_clear'] as const);

/**
 * The request as the idempotency digest of bo_commands sees it: the PIN left out, nothing derived
 * from it either (a digest or an HMAC of 4 digits would give the PIN back). A repeat of the same
 * request id therefore answers the first result whatever PIN it carries; the cabinet makes a new
 * request id for every PIN it sends.
 */
export function staffPinDigestInput(req: StaffPinRequestInput) {
  if (req.command.type !== 'staff_pin_set') return req;
  return { ...req, command: { ...req.command, pin: 'redacted' } };
}

type PinRow = { revision: number; login: string | null; set_at: Date };
async function pinRow(db: Db, branch: string, employee: string) {
  return (
    await db.query<PinRow>(
      `SELECT revision,login,set_at FROM bo_pos_staff_pins WHERE branch_id=$1 AND employee_id=$2
       FOR UPDATE`,
      [branch, employee],
    )
  ).rows[0];
}
async function card(db: Db, branch: string, employee: string) {
  return (
    await db.query<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM bo_records WHERE branch_id=$1 AND kind='employee' AND id=$2 FOR SHARE`,
      [branch, employee],
    )
  ).rows[0];
}

export interface StaffPinResult {
  employee_id: string;
  /** Never the PIN or anything derived from it. */
  pin_set: boolean;
  /** false: nothing changed (the same PIN again, or no PIN to clear). */
  changed: boolean;
  revision: number;
  /** The roster version after the command (null: no version, see syncStaffRoster). */
  roster: StaffRosterVersion | null;
}

/**
 * staff_pin_set / staff_pin_clear in the caller's back-office command transaction. `hashed` is
 * the scrypt result of staffPinVerifier, derived before the transaction (no lock held during the
 * work). The caller checked that 097 is readable and writable.
 */
export async function staffPinCommand(
  db: Db,
  branch: string,
  actor: string,
  c: StaffPinRequestInput['command'],
  hashed: { salt: string; verifier: string } | null,
): Promise<{
  result: StaffPinResult;
  before: { employee_id: string; pin_set: boolean; revision: number };
  entity: string;
}> {
  await lockRoster(db, branch);
  const employee = c.employee_id.toLowerCase();
  const row = await card(db, branch, employee);
  if (!row) throw new ErrorCode('NOT_FOUND');
  const previous = await pinRow(db, branch, employee);
  const before = {
    employee_id: employee,
    pin_set: previous?.login != null,
    revision: previous?.revision ?? 0,
  };
  let changed = false;
  let pinSet = before.pin_set;
  let revision = before.revision;
  if (c.type === 'staff_pin_set') {
    const entry = rosterEntry(employee, row.payload);
    if (!entry.role) throw new ErrorCode('CONFLICT', 'STAFF_PIN_NO_ACCESS');
    if (!hashed) throw new ErrorCode('INVALID_REQUEST');
    const key = (await pinKey(db, branch, true))!;
    const login = staffPinLogin(key, c.pin);
    const taken = await db.query(
      'SELECT 1 FROM bo_pos_staff_pins WHERE branch_id=$1 AND login=$2 AND employee_id<>$3',
      [branch, login, employee],
    );
    if (taken.rowCount) throw new ErrorCode('CONFLICT', 'STAFF_PIN_TAKEN');
    // The same PIN again (the same login: the same digits under the same key) changes nothing.
    if (previous?.login !== login) {
      revision = (
        await db.query<{ revision: number }>(
          `INSERT INTO bo_pos_staff_pins AS p(branch_id,employee_id,algorithm,login,salt,verifier,revision,set_by)
           VALUES($1,$2,'scrypt-v1',$3,$4,$5,1,$6)
           ON CONFLICT(branch_id,employee_id) DO UPDATE SET algorithm=EXCLUDED.algorithm,
             login=EXCLUDED.login,salt=EXCLUDED.salt,verifier=EXCLUDED.verifier,
             revision=p.revision+1,set_at=greatest(p.set_at,clock_timestamp()),set_by=EXCLUDED.set_by
           RETURNING revision`,
          [branch, employee, login, hashed.salt, hashed.verifier, actor],
        )
      ).rows[0]!.revision;
      changed = true;
    }
    pinSet = true;
  } else if (previous?.login != null) {
    revision = (
      await db.query<{ revision: number }>(
        `UPDATE bo_pos_staff_pins SET algorithm=NULL,login=NULL,salt=NULL,verifier=NULL,
           revision=revision+1,set_at=greatest(set_at,clock_timestamp()),set_by=$3
         WHERE branch_id=$1 AND employee_id=$2 RETURNING revision`,
        [branch, employee, actor],
      )
    ).rows[0]!.revision;
    changed = true;
    pinSet = false;
  }
  const roster = await syncStaffRoster(db, branch, actor);
  return {
    result: { employee_id: employee, pin_set: pinSet, changed, revision, roster },
    before,
    entity: employee,
  };
}

// ----------------------------------------------------------------------------------- read ----

const iso = (value: Date | null | undefined) => (value ? value.toISOString() : null);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
/** Is this query of GET .../ops/staff-roster the cloud roster status (`delivery=status`)? */
export const isStaffRosterStatusQuery = (input: unknown) =>
  isObject(input) && input['delivery'] === 'status';
const StatusQuery = z.strictObject({ delivery: z.literal('status') });

export type StaffRosterDeliveryState = 'none' | 'published' | 'delivered' | 'applied' | 'rejected';
export interface StaffRosterStatusView {
  schema_version: 1;
  branch_id: string;
  /** Newest version, null before the first one. */
  version: number | null;
  roster_id: string | null;
  created_at: string | null;
  /** People in the newest version, and how many of them have a PIN. */
  staff_count: number;
  pins_in_roster: number;
  delivery: {
    /** Of the newest version: none (no version), published, delivered, applied or rejected. */
    state: StaffRosterDeliveryState;
    /** Reason code of a rejected newest version (SCHEMA_UNSUPPORTED, PIN_CONFLICT, ...). */
    reason: string | null;
    delivered_at: string | null;
    /** When the edge answered for the newest version. */
    recorded_at: string | null;
    /** Newest version the edge applied, and when (it serves this one while a newer is pending). */
    applied_version: number | null;
    applied_at: string | null;
  };
  /** Every card with a PIN row: whether a PIN is set now and when it last changed. */
  pins: { employee_id: string; pin_set: boolean; changed_at: string }[];
  /** BACKOFFICE_STAFF_ROSTER_ENABLED (with the positions): the edge routes answer. */
  delivery_enabled: boolean;
  /** The actor has staff.pin and the role may write the 097 relations. */
  can_edit: boolean;
}

/** GET .../ops/staff-roster?delivery=status. The caller checks that 097 is readable. */
export async function readStaffRosterStatus(
  db: Db,
  branch: string,
  input: unknown,
  access: { canEdit: boolean; deliveryEnabled: boolean },
): Promise<StaffRosterStatusView> {
  if (!StatusQuery.safeParse(input).success) throw new ErrorCode('INVALID_REQUEST');
  const latest = await latestOf(db, branch);
  const applied = (
    await db.query<{ version: number; recorded_at: Date }>(
      `SELECT version,recorded_at FROM bo_pos_staff_roster_receipts
       WHERE branch_id=$1 AND result='applied' ORDER BY version DESC LIMIT 1`,
      [branch],
    )
  ).rows[0];
  const pins = (
    await db.query<{ employee_id: string; pin_set: boolean; set_at: Date }>(
      `SELECT employee_id::text employee_id,login IS NOT NULL pin_set,set_at FROM bo_pos_staff_pins
       WHERE branch_id=$1 ORDER BY employee_id`,
      [branch],
    )
  ).rows;
  const staff = latest?.payload.staff ?? [];
  return {
    schema_version: 1,
    branch_id: branch,
    version: latest?.version ?? null,
    roster_id: latest?.id ?? null,
    created_at: iso(latest?.created_at),
    staff_count: staff.length,
    pins_in_roster: staff.filter((s) => s.pin !== null).length,
    delivery: {
      state: !latest
        ? 'none'
        : (latest.result ?? (latest.delivered_at ? 'delivered' : 'published')),
      reason: latest?.reason ?? null,
      delivered_at: iso(latest?.delivered_at),
      recorded_at: iso(latest?.recorded_at),
      applied_version: applied?.version ?? null,
      applied_at: iso(applied?.recorded_at),
    },
    pins: pins.map((p) => ({
      employee_id: p.employee_id,
      pin_set: p.pin_set,
      changed_at: p.set_at.toISOString(),
    })),
    delivery_enabled: access.deliveryEnabled,
    can_edit: access.canEdit,
  };
}

// ------------------------------------------------------------------------------ transport ----

async function recordEdgeState(
  db: Db,
  branch: string,
  device: string,
  request: StaffRosterPullRequest,
) {
  await db.query(
    `INSERT INTO bo_pos_staff_roster_edge_state AS s(branch_id,device_id,active_roster_id,active_version,observed_at)
     VALUES($1,$2,$3,$4,clock_timestamp())
     ON CONFLICT(branch_id) DO UPDATE SET device_id=EXCLUDED.device_id,
       active_roster_id=EXCLUDED.active_roster_id,active_version=EXCLUDED.active_version,
       observed_at=greatest(s.observed_at,EXCLUDED.observed_at)`,
    [branch, device, request.active?.roster_id ?? null, request.active?.version ?? null],
  );
}

/**
 * The newest version of the device's branch when it is newer than the version the edge reports
 * (`active`), else null. A rejected newest version is not offered again (a new version follows
 * the next change). An applied newest version is offered again to an edge that reports an older
 * one (restored from a backup, a replaced point server): each version is the complete roster.
 */
export async function pullStaffRoster(pool: DatabasePool, auth: DeviceAuth, input: unknown) {
  const parsed = StaffRosterPullRequestSchema.safeParse(input);
  if (!parsed.success) throw new SyncError('INVALID_REQUEST');
  return transaction(pool, async (db) => {
    const branch = await authenticateDevice(db, auth);
    await lockRoster(db, branch);
    await recordEdgeState(db, branch, auth.deviceId, parsed.data);
    const latest = await latestOf(db, branch);
    if (
      !latest ||
      latest.result === 'rejected' ||
      (parsed.data.active !== null && parsed.data.active.version >= latest.version)
    )
      return { delivery: null };
    await db.query(
      `INSERT INTO bo_pos_staff_roster_deliveries AS d(roster_id,branch_id,device_id) VALUES($1,$2,$3)
       ON CONFLICT(roster_id) DO UPDATE SET device_id=EXCLUDED.device_id,
         last_delivered_at=greatest(d.last_delivered_at,clock_timestamp()),
         deliveries=least(d.deliveries+1,2147483647)`,
      [latest.id, branch, auth.deviceId],
    );
    return { delivery: { roster: latest.payload, checksum: latest.checksum } };
  });
}

/**
 * Stores the edge verdict once. The receipt must match the version and checksum; an identical
 * repeat returns the same answer, a different verdict for the same version conflicts.
 */
export async function recordStaffRosterReceipt(
  pool: DatabasePool,
  auth: DeviceAuth,
  input: unknown,
) {
  const parsed = StaffRosterReceiptSchema.safeParse(input);
  if (!parsed.success) throw new SyncError('INVALID_REQUEST');
  const receipt = parsed.data;
  return transaction(pool, async (db) => {
    const branch = await authenticateDevice(db, auth);
    if (receipt.branch_id !== branch) throw new SyncError('NOT_FOUND');
    await lockRoster(db, branch);
    const roster = (
      await db.query<{ version: number; checksum: string }>(
        'SELECT version,checksum FROM bo_pos_staff_rosters WHERE id=$1 AND branch_id=$2',
        [receipt.roster_id, branch],
      )
    ).rows[0];
    if (!roster) throw new SyncError('NOT_FOUND');
    if (roster.version !== receipt.version || roster.checksum !== receipt.checksum)
      throw new SyncError('CONFLICT');
    const payloadHash = hashJson(receipt);
    const result = { roster_id: receipt.roster_id, recorded: true as const };
    const previous = (
      await db.query<{ payload_hash: string }>(
        'SELECT payload_hash FROM bo_pos_staff_roster_receipts WHERE roster_id=$1',
        [receipt.roster_id],
      )
    ).rows[0];
    if (previous) {
      if (previous.payload_hash !== payloadHash) throw new SyncError('CONFLICT');
      return result;
    }
    await db.query(
      `INSERT INTO bo_pos_staff_roster_receipts(roster_id,branch_id,device_id,version,checksum,result,reason,payload_hash)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        receipt.roster_id,
        branch,
        auth.deviceId,
        receipt.version,
        receipt.checksum,
        receipt.result,
        receipt.reason ?? null,
        payloadHash,
      ],
    );
    return result;
  });
}
