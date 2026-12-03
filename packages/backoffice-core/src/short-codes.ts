import { createHash, randomInt, randomUUID } from 'node:crypto';
import { transaction, type DatabaseClient, type DatabasePool } from '@pickchick/database';

/**
 * «Код из 4 цифр» (owner 03.12.2026, migration 088): one cloud-wide space of 4-digit codes for
 * «Добавить кассу» (kind 'desk') and «Установить кассу» (kind 'point_install'). No two open
 * codes share their digits, so the register needs only the digits and asks the cloud which code
 * they stand for. 4 digits are guessable, so they are never checked on the point's network and
 * wrong tries of both kinds share one tight limit: 5 per source and 20 in the whole cloud per
 * 10 minutes. With the limits a guesser wins with well under 1% per open code over its life.
 *
 * Calls run inside the caller's transaction, except recordShortCodeFailure, which writes on the
 * pool so that the refusal that follows cannot roll the wrong try back.
 */
export type ShortCodeKind = 'desk' | 'point_install';
export const SHORT_CODE_FAILURES_PER_SOURCE_10_MIN = 5;
export const SHORT_CODE_FAILURES_TOTAL_10_MIN = 20;
const DIGITS = /^[0-9]{4}$/;
const LOCK = 'pairing:short-codes';

export class ShortCodeError extends Error {
  constructor(public readonly code: 'RATE_LIMITED' | 'NO_FREE_CODE' | 'UNAVAILABLE') {
    super(code);
  }
}

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
/** The stored hash of a code: bound to its row, so equal digits of two rows differ. */
export const shortCodeHash = (id: string, digits: string) =>
  sha('pairing-short-v1|' + id + '|' + digits);
/** The wrong-try source of a client address; one namespace for both kinds. */
export const shortCodeSource = (client: string) => sha('pairing-short:' + client);
/** What a person types: spaces and dashes do not matter. */
export function normalizeShortCode(value: unknown) {
  if (typeof value !== 'string' || value.length > 16) return null;
  const digits = value.replace(/[\s-]/g, '');
  return DIGITS.test(digits) ? digits : null;
}

/** True when 088 is there and this role may use it. */
export async function shortCodesAvailable(db: DatabaseClient) {
  return (
    (
      await db.query(
        `SELECT 1 WHERE to_regclass('pairing_short_codes') IS NOT NULL
         AND has_table_privilege('pairing_short_codes','INSERT')
         AND has_table_privilege('pairing_short_code_failures','INSERT')`,
      )
    ).rowCount === 1
  );
}

type Open = { id: string; code_hash: string };
async function openCodes(db: DatabaseClient) {
  return (
    await db.query<Open & { kind: ShortCodeKind }>(
      `SELECT id,kind,code_hash FROM pairing_short_codes
       WHERE used_at IS NULL AND expires_at>clock_timestamp()`,
    )
  ).rows;
}
/** Long codes of desk commands that can no longer pair are wiped, never kept. */
async function wipeExpired(db: DatabaseClient) {
  await db.query(
    `UPDATE pairing_short_codes SET secret=NULL
     WHERE secret IS NOT NULL AND expires_at<=clock_timestamp()`,
  );
}

/**
 * A new open code of `kind` for `refId`, unique among all open codes of both kinds. `secret` is
 * the long desk code (32 hex) the register gets back for these digits; none for point_install.
 */
export async function allocateShortCode(
  db: DatabaseClient,
  input: {
    kind: ShortCodeKind;
    refId: string;
    branchId: string;
    ttlSeconds: number;
    secret?: string | null;
  },
) {
  if (!Number.isInteger(input.ttlSeconds) || input.ttlSeconds < 60 || input.ttlSeconds > 3600)
    throw new Error('Invalid short code lifetime');
  const secret = input.secret ?? null;
  if ((input.kind === 'desk') !== (secret !== null) || (secret && !/^[a-f0-9]{32}$/.test(secret)))
    throw new Error('Invalid short code secret');
  // One cloud-wide lock: no two open codes may have the same digits.
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [LOCK]);
  await wipeExpired(db);
  const open = await openCodes(db);
  const taken = new Set<string>();
  for (let n = 0; n < 10000; n++) {
    const digits = String(randomInt(10000)).padStart(4, '0');
    if (taken.has(digits)) continue;
    if (open.some((r) => r.code_hash === shortCodeHash(r.id, digits))) {
      taken.add(digits);
      continue;
    }
    const id = randomUUID();
    const row = (
      await db.query<{ expires_at: Date }>(
        `INSERT INTO pairing_short_codes(id,kind,ref_id,branch_id,code_hash,secret,expires_at)
         VALUES($1,$2,$3,$4,$5,$6,clock_timestamp()+$7*interval '1 second') RETURNING expires_at`,
        [
          id,
          input.kind,
          input.refId,
          input.branchId,
          shortCodeHash(id, digits),
          secret,
          input.ttlSeconds,
        ],
      )
    ).rows[0]!;
    return { id, digits, expires_at: new Date(row.expires_at) };
  }
  throw new ShortCodeError('NO_FREE_CODE');
}

/** Throws RATE_LIMITED when this source or the whole cloud made too many wrong tries. */
export async function shortCodeThrottle(db: DatabaseClient, source: string) {
  const counts = (
    await db.query<{ mine: string; total: string }>(
      `SELECT count(*) FILTER (WHERE source_hash=$1) mine, count(*) total
       FROM pairing_short_code_failures WHERE failed_at>clock_timestamp()-interval '10 minutes'`,
      [source],
    )
  ).rows[0]!;
  if (
    Number(counts.mine) >= SHORT_CODE_FAILURES_PER_SOURCE_10_MIN ||
    Number(counts.total) >= SHORT_CODE_FAILURES_TOTAL_10_MIN
  )
    throw new ShortCodeError('RATE_LIMITED');
}

/** A wrong try, on the pool (its own transaction), so the refusal cannot roll it back. */
export async function recordShortCodeFailure(pool: DatabasePool, source: string) {
  await pool.query('INSERT INTO pairing_short_code_failures(source_hash) VALUES($1)', [source]);
}

export type ShortCode = {
  id: string;
  kind: ShortCodeKind;
  ref_id: string;
  branch_id: string;
  secret: string | null;
  expires_at: Date;
};

/**
 * The open code of these digits (any kind when `kind` is null), after the wrong-try limit, or
 * null: the caller then records the wrong try (recordShortCodeFailure) and refuses. `lock` takes
 * the row FOR UPDATE, for a caller that uses the code in the same transaction.
 */
export async function resolveShortCode(
  db: DatabaseClient,
  raw: unknown,
  kind: ShortCodeKind | null,
  source: string,
  { lock = false }: { lock?: boolean } = {},
): Promise<ShortCode | null> {
  await shortCodeThrottle(db, source);
  const digits = normalizeShortCode(raw);
  if (!digits) return null;
  const match = (await openCodes(db)).find(
    (r) => (kind === null || r.kind === kind) && r.code_hash === shortCodeHash(r.id, digits),
  );
  if (!match) return null;
  const row = (
    await db.query<ShortCode & { used_at: Date | null }>(
      `SELECT id,kind,ref_id,branch_id,secret,expires_at,used_at FROM pairing_short_codes
       WHERE id=$1 ${lock ? 'FOR UPDATE' : ''}`,
      [match.id],
    )
  ).rows[0];
  if (!row || row.used_at || new Date(row.expires_at).getTime() <= Date.now()) return null;
  return {
    id: row.id,
    kind: row.kind,
    ref_id: row.ref_id,
    branch_id: row.branch_id,
    secret: row.secret,
    expires_at: row.expires_at,
  };
}

/** The code is used: it never resolves again and its long code is wiped. */
export async function useShortCode(db: DatabaseClient, id: string) {
  await db.query(
    `UPDATE pairing_short_codes SET used_at=clock_timestamp(),secret=NULL
     WHERE id=$1 AND used_at IS NULL`,
    [id],
  );
}
/** Use the open code of a referenced row (a desk command replaced, a point install claimed). */
export async function useShortCodeOf(db: DatabaseClient, kind: ShortCodeKind, refId: string) {
  if (!(await shortCodesAvailable(db))) return;
  await db.query(
    `UPDATE pairing_short_codes SET used_at=clock_timestamp(),secret=NULL
     WHERE kind=$1 AND ref_id=$2 AND used_at IS NULL`,
    [kind, refId],
  );
}

/** A grouped long desk code, as the back office shows it. */
const grouped = (code: string) => code.match(/.{4}/g)!.join('-');

export type ShortCodeClaim =
  | { kind: 'point_install'; expires_at: string }
  | { kind: 'desk'; code: string; name: string; expires_at: string };

/**
 * POST v1/pairing/claim: what 4 digits stand for, for a register on the point's network.
 * - point_install: only the kind; the register opens its install screen with the digits, and
 *   the code is used later by the server claim (point-install.ts).
 * - desk: the long one-time code of the same command; the register pairs with it on the point's
 *   network as before. The code stays open while its command can pair, so a register that loses
 *   the network can try again; a desk paired or a command replaced makes it used.
 * Throws ShortCodeError('RATE_LIMITED' or 'UNAVAILABLE'); returns null for a wrong code after recording it.
 */
export async function claimShortCode(
  pool: DatabasePool,
  raw: unknown,
  client: string,
): Promise<ShortCodeClaim | null> {
  const source = shortCodeSource(client);
  const found = await transaction(pool, async (db) => {
    if (!(await shortCodesAvailable(db))) throw new ShortCodeError('UNAVAILABLE');
    const code = await resolveShortCode(db, raw, null, source, { lock: true });
    if (!code) return null;
    if (code.kind === 'point_install')
      return {
        kind: 'point_install' as const,
        expires_at: new Date(code.expires_at).toISOString(),
      };
    const command = (
      await db.query<{ name: string; expires_at: Date }>(
        `SELECT d.name,c.expires_at FROM cloud_device_commands c
         JOIN devices d ON d.id=c.device_id AND d.branch_id=c.branch_id
         JOIN device_terminal_registry r ON r.device_id=c.device_id AND r.generation=c.generation
         WHERE c.id=$1 AND c.branch_id=$2 AND c.action='pair' AND r.mode='pos'
           AND c.state IN ('pending','delivered','applied') AND c.expires_at>clock_timestamp()
           AND r.paired_at IS NULL AND d.status<>'revoked'`,
        [code.ref_id, code.branch_id],
      )
    ).rows[0];
    if (!command || !code.secret) {
      await useShortCode(db, code.id);
      return 'stale' as const;
    }
    return {
      kind: 'desk' as const,
      code: grouped(code.secret),
      name: command.name,
      expires_at: new Date(
        Math.min(new Date(command.expires_at).getTime(), new Date(code.expires_at).getTime()),
      ).toISOString(),
    };
  });
  if (found && found !== 'stale') return found;
  await recordShortCodeFailure(pool, source);
  return null;
}
