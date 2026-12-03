import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { transaction, type DatabaseClient, type DatabasePool } from '@pickchick/database';
import { catalogHash } from '@pickchick/catalog-admin';
import { deviceAccessEnabled, issueInstallDesk } from './device-registry.js';
import { BackofficeError, parse } from './model.js';

/**
 * «Установить кассу» (owner 02.12.2026, decision «Сначала код»). A branch manager issues a
 * one-time code in the back office. The register being set up sends it to the cloud and sees
 * its point and the point's registers (inspect); when it becomes the main register, the point
 * server, it claims the code and receives the edge device identity that `pnpm device:setup`
 * gives today, and the cloud records the server's tunnel public key. The same transaction binds
 * the point's order transport to the new server (as `provisionFulfillmentTransport` does) and,
 * with device access on, issues the ordinary «Добавить кассу» code (085) of «Касса 1» for the
 * register on that computer, on behalf of the manager who issued the install code. A second
 * register goes on with the existing desk pairing by code (085), not here. A point whose
 * transport is already bound (a server set up before, even if now off) is moved with the move
 * kit, never claimed.
 *
 * Codes (owner 03.12.2026: «4 цифры»): 4 digits, 15 minutes, shown once, never two open codes
 * with the same digits in the whole cloud. Stored as SHA-256 of the row id and the digits, so an
 * old code can repeat later and the hash of 10 000 values is not a lookup table across rows.
 * 4 digits are guessable, so wrong codes are tightly limited: 5 per source and 20 in the whole
 * cloud per 10 minutes. A guesser wins with about 0.3% per open code over its 15 minutes, and
 * only on a point that has no server yet; the manager sees the computer name of every use.
 */
export const POINT_INSTALL_TTL_SECONDS = 900;
const PER_ACTOR_10_MIN = 5;
const OPEN_PER_BRANCH = 3;
const FAILURES_PER_SOURCE_10_MIN = 5;
const FAILURES_TOTAL_10_MIN = 20;
const CODE = /^[0-9]{4}$/;

export class PointInstallError extends Error {
  constructor(
    public readonly code:
      | 'INVALID_REQUEST'
      | 'INVALID_CODE'
      | 'RATE_LIMITED'
      | 'POINT_HAS_SERVER'
      | 'SERVICE_UNAVAILABLE',
  ) {
    super(code);
  }
}

export const PointInstallIssueRequest = z.strictObject({
  request_id: z.uuid(),
  reason: z.string().trim().min(3).max(500),
});
const InspectRequest = z.strictObject({ code: z.string().min(1).max(40) });
const ClaimRequest = z.strictObject({
  code: z.string().min(1).max(40),
  computer_name: z.string().regex(/^[A-Za-z0-9-]{1,15}$/),
  tunnel_public_key: z.string().regex(/^ssh-ed25519 [A-Za-z0-9+/]{68}$/),
});

export type PointInstallTunnel = { host: string; port: number; user: string; hostKey: string };
export type PointInstallOptions = { tunnel: PointInstallTunnel | null };

/** 4 digits without bias; `taken` are the digits of codes still open anywhere. */
export function pointInstallCode(taken: ReadonlySet<string> = new Set()) {
  if (taken.size >= 10000) throw new BackofficeError('CONFLICT', 'POINT_INSTALL_LIMIT');
  for (;;) {
    const code = String(randomInt(10000)).padStart(4, '0');
    if (!taken.has(code)) return code;
  }
}
/** What the owner types: spaces and dashes do not matter. */
export function normalizePointInstallCode(value: string) {
  const code = value.replace(/[\s-]/g, '');
  return CODE.test(code) ? code : null;
}
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const digest = (value: unknown) => sha(JSON.stringify(value));
/** The stored hash of a code: bound to its row, so equal digits of different rows differ. */
export const pointInstallCodeHash = (id: string, code: string) =>
  sha('point-install-code-v2|' + id + '|' + code);
export const formatPointInstallCode = (code: string) => code;

export async function pointInstallAvailable(db: DatabaseClient) {
  return (
    (
      await db.query(
        `SELECT 1 WHERE to_regclass('point_install_codes') IS NOT NULL
         AND has_table_privilege('point_install_codes','SELECT')`,
      )
    ).rowCount === 1
  );
}

type Actor = { id: string; organization_id: string };
type Code = {
  id: string;
  actor_id: string;
  organization_id: string;
  branch_id: string;
  expires_at: Date;
  claimed_at: Date | null;
};

export class PointInstall {
  constructor(
    private readonly pool: DatabasePool,
    private readonly enabled: boolean,
    private readonly options: PointInstallOptions = { tunnel: null },
  ) {}

  private async manager(db: DatabaseClient, token: string, branch: string): Promise<Actor> {
    if (!this.enabled) throw new BackofficeError('SERVICE_UNAVAILABLE', 'POINT_INSTALL_DISABLED');
    parse(z.uuid(), branch);
    if (!/^[a-f0-9]{64}$/.test(token)) throw new BackofficeError('UNAUTHORIZED');
    const actor = (
      await db.query<Actor>(
        `SELECT id,organization_id FROM catalog_managers
         WHERE token_hash=$1 AND revoked_at IS NULL FOR SHARE`,
        [catalogHash(token)],
      )
    ).rows[0];
    if (!actor) throw new BackofficeError('UNAUTHORIZED');
    const grant = (
      await db.query<{ role: string }>(
        `SELECT g.role FROM bo_access_grants g
         JOIN catalog_manager_branches s ON s.actor_id=g.actor_id AND s.branch_id=g.branch_id
         WHERE g.actor_id=$1 AND g.branch_id=$2 AND s.organization_id=$3 FOR SHARE OF g,s`,
        [actor.id, branch, actor.organization_id],
      )
    ).rows[0];
    if (grant?.role !== 'manager') throw new BackofficeError('FORBIDDEN');
    if (!(await pointInstallAvailable(db)))
      throw new BackofficeError('SERVICE_UNAVAILABLE', 'POINT_INSTALL_DISABLED');
    return actor;
  }

  /** Back office «Установить кассу»: a new code, shown once. */
  async issue(token: string, branch: string, input: unknown) {
    return transaction(this.pool, async (db) => {
      const actor = await this.manager(db, token, branch);
      const body = parse(PointInstallIssueRequest, input);
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        'point-install:' + branch,
      ]);
      const hash = digest({ branch, body });
      const prior = (
        await db.query<{ request_digest: string }>(
          'SELECT request_digest FROM point_install_codes WHERE actor_id=$1 AND request_id=$2',
          [actor.id, body.request_id],
        )
      ).rows[0];
      if (prior) {
        if (prior.request_digest !== hash) throw new BackofficeError('CONFLICT');
        throw new BackofficeError('CONFLICT', 'POINT_INSTALL_ALREADY_ISSUED');
      }
      const limits = (
        await db.query<{ recent: string; open: string }>(
          `SELECT (SELECT count(*) FROM point_install_codes WHERE actor_id=$1
             AND created_at>clock_timestamp()-interval '10 minutes') recent,
           (SELECT count(*) FROM point_install_codes WHERE branch_id=$2
             AND claimed_at IS NULL AND expires_at>clock_timestamp()) open`,
          [actor.id, branch],
        )
      ).rows[0]!;
      if (Number(limits.recent) >= PER_ACTOR_10_MIN || Number(limits.open) >= OPEN_PER_BRANCH)
        throw new BackofficeError('CONFLICT', 'POINT_INSTALL_LIMIT');
      // One cloud-wide lock: no two open codes may have the same 4 digits.
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        'point-install:codes',
      ]);
      const id = randomUUID();
      const open = (
        await db.query<{ id: string; code_hash: string }>(
          `SELECT id,code_hash FROM point_install_codes
           WHERE claimed_at IS NULL AND expires_at>clock_timestamp()`,
        )
      ).rows;
      // The open codes are few (3 per point, 15 minutes): draw again while one has these digits.
      const taken = new Set<string>();
      let chosen = pointInstallCode(taken);
      while (open.some((r) => r.code_hash === pointInstallCodeHash(r.id, chosen))) {
        taken.add(chosen);
        chosen = pointInstallCode(taken);
      }
      const row = (
        await db.query<{ expires_at: Date }>(
          `INSERT INTO point_install_codes(id,organization_id,branch_id,code_hash,reason,actor_id,
             request_id,request_digest,expires_at)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,clock_timestamp()+$9*interval '1 second')
           RETURNING expires_at`,
          [
            id,
            actor.organization_id,
            branch,
            pointInstallCodeHash(id, chosen),
            body.reason,
            actor.id,
            body.request_id,
            hash,
            POINT_INSTALL_TTL_SECONDS,
          ],
        )
      ).rows[0]!;
      return {
        code: formatPointInstallCode(chosen),
        expires_at: new Date(row.expires_at).toISOString(),
      };
    });
  }

  /** The back office list: open and used codes of the point, never the code itself. */
  async list(token: string, branch: string) {
    return transaction(this.pool, async (db) => {
      await this.manager(db, token, branch);
      const rows = (
        await db.query<{
          id: string;
          created_at: Date;
          expires_at: Date;
          claimed_at: Date | null;
          computer_name: string | null;
        }>(
          `SELECT id,created_at,expires_at,claimed_at,computer_name FROM point_install_codes
           WHERE branch_id=$1 ORDER BY created_at DESC LIMIT 20`,
          [branch],
        )
      ).rows;
      return {
        codes: rows.map((r) => ({
          id: r.id,
          created_at: new Date(r.created_at).toISOString(),
          expires_at: new Date(r.expires_at).toISOString(),
          state: r.claimed_at
            ? 'used'
            : new Date(r.expires_at).getTime() > Date.now()
              ? 'waiting'
              : 'expired',
          computer_name: r.computer_name,
        })),
      };
    });
  }

  private async throttle(db: DatabaseClient, source: string) {
    const counts = (
      await db.query<{ mine: string; total: string }>(
        `SELECT count(*) FILTER (WHERE source_hash=$1) mine, count(*) total
         FROM point_install_failures WHERE failed_at>clock_timestamp()-interval '10 minutes'`,
        [source],
      )
    ).rows[0]!;
    if (
      Number(counts.mine) >= FAILURES_PER_SOURCE_10_MIN ||
      Number(counts.total) >= FAILURES_TOTAL_10_MIN
    )
      throw new PointInstallError('RATE_LIMITED');
  }

  /** A wrong code is recorded in its own transaction, so the refusal cannot roll it back. */
  private async fail(source: string): Promise<never> {
    await this.pool.query('INSERT INTO point_install_failures(source_hash) VALUES($1)', [source]);
    throw new PointInstallError('INVALID_CODE');
  }

  private async open(db: DatabaseClient, raw: string, lock: boolean) {
    const code = normalizePointInstallCode(raw);
    if (!code) return null;
    // Open codes are few; the hash binds each to its row, so it is compared row by row.
    const rows = (
      await db.query<Code & { code_hash: string }>(
        `SELECT id,actor_id,organization_id,branch_id,expires_at,claimed_at,code_hash
         FROM point_install_codes WHERE claimed_at IS NULL AND expires_at>clock_timestamp()`,
      )
    ).rows;
    const match = rows.find((r) => r.code_hash === pointInstallCodeHash(r.id, code));
    if (!match) return null;
    const row = (
      await db.query<Code>(
        `SELECT id,actor_id,organization_id,branch_id,expires_at,claimed_at FROM point_install_codes
         WHERE id=$1 ${lock ? 'FOR UPDATE' : ''}`,
        [match.id],
      )
    ).rows[0];
    if (!row || row.claimed_at || new Date(row.expires_at).getTime() <= Date.now()) return null;
    return row;
  }

  private async point(db: DatabaseClient, code: Code) {
    const branch = (
      await db.query<{ id: string; code: string; name: string }>(
        'SELECT id,code,name FROM branches WHERE id=$1 AND organization_id=$2',
        [code.branch_id, code.organization_id],
      )
    ).rows[0]!;
    const devices = (
      await db.query<{ id: string; name: string; kind: string; status: string }>(
        `SELECT id,name,kind,status FROM devices WHERE branch_id=$1 AND kind IN ('edge','pos')
         AND status<>'revoked' ORDER BY kind,created_at,id`,
        [code.branch_id],
      )
    ).rows;
    // A bound transport means the point already had a server, even if it is off now.
    const bound = (
      await db.query<{ device_id: string }>(
        `SELECT device_id FROM fulfillment_transport_bindings WHERE branch_id=$1
         UNION ALL SELECT device_id FROM pos_order_sync_bindings WHERE branch_id=$1 LIMIT 1`,
        [code.branch_id],
      )
    ).rows[0];
    const server =
      devices.find((d) => d.kind === 'edge' && d.status === 'active') ??
      (bound ? { id: bound.device_id, name: 'Сервер точки' } : undefined);
    return {
      branch: { id: branch.id, code: branch.code, name: branch.name },
      server: server ? { id: server.id, name: server.name } : null,
      registers: devices
        .filter((d) => d.kind === 'pos')
        .map((d) => ({ id: d.id, name: d.name, status: d.status })),
      expires_at: new Date(code.expires_at).toISOString(),
    };
  }

  /** The register shows the point and its registers; the code stays open. */
  async inspect(input: unknown, client: string) {
    if (!this.enabled) throw new PointInstallError('SERVICE_UNAVAILABLE');
    const body = InspectRequest.safeParse(input);
    if (!body.success) throw new PointInstallError('INVALID_REQUEST');
    const source = sha('point-install:' + client);
    const found = await transaction(this.pool, async (db) => {
      if (!(await pointInstallAvailable(db))) throw new PointInstallError('SERVICE_UNAVAILABLE');
      await this.throttle(db, source);
      const code = await this.open(db, body.data.code, false);
      return code ? this.point(db, code) : null;
    });
    return found ?? this.fail(source);
  }

  /** The main register becomes the point server: edge identity and tunnel key, once. */
  async claim(input: unknown, client: string) {
    if (!this.enabled) throw new PointInstallError('SERVICE_UNAVAILABLE');
    const body = ClaimRequest.safeParse(input);
    if (!body.success) throw new PointInstallError('INVALID_REQUEST');
    if (!this.options.tunnel) throw new PointInstallError('SERVICE_UNAVAILABLE');
    const tunnel = this.options.tunnel;
    const source = sha('point-install:' + client);
    const result = await transaction(this.pool, async (db) => {
      if (!(await pointInstallAvailable(db))) throw new PointInstallError('SERVICE_UNAVAILABLE');
      await this.throttle(db, source);
      const code = await this.open(db, body.data.code, true);
      if (!code) return null;
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        'point-install:' + code.branch_id,
      ]);
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        'transport-setup:' + code.branch_id,
      ]);
      const server = await db.query(
        `SELECT 1 FROM devices WHERE branch_id=$1 AND kind='edge' AND status='active'
         UNION ALL SELECT 1 FROM fulfillment_transport_bindings WHERE branch_id=$1
         UNION ALL SELECT 1 FROM pos_order_sync_bindings WHERE branch_id=$1`,
        [code.branch_id],
      );
      // One server per point: a working one is replaced with the move kit, not from a code.
      if (server.rowCount) throw new PointInstallError('POINT_HAS_SERVER');
      // The same device and credential the trusted operator setup creates (menu-sync
      // provisionDevice); a leftover pending edge stays as it is.
      const deviceId = randomUUID();
      await db.query(
        `INSERT INTO devices(id,branch_id,organization_id,kind,name,status)
         VALUES($1,$2,$3,'edge',$4,'active')`,
        [deviceId, code.branch_id, code.organization_id, 'Сервер точки'],
      );
      const token = randomBytes(32).toString('hex');
      const credential = (
        await db.query<{ expires_at: Date }>(
          `INSERT INTO device_credentials(device_id,token_hash,expires_at)
           VALUES($1,$2,now()+interval '30 days') RETURNING expires_at`,
          [deviceId, sha(token)],
        )
      ).rows[0]!;
      await db.query(
        `INSERT INTO device_audit(id,device_id,action,actor) VALUES($1,$2,'provisioned','point_install')`,
        [randomUUID(), deviceId],
      );
      await db.query(
        `UPDATE point_install_codes SET claimed_at=clock_timestamp(),edge_device_id=$2,
           computer_name=$3,tunnel_public_key=$4 WHERE id=$1`,
        [code.id, deviceId, body.data.computer_name, body.data.tunnel_public_key],
      );
      // Orders of the point go to this server from now on (provisionFulfillmentTransport).
      const producerId = randomUUID();
      await db.query(
        `INSERT INTO fulfillment_transport_bindings(organization_id,branch_id,device_id,producer_id)
         VALUES($1,$2,$3,$4)`,
        [code.organization_id, code.branch_id, deviceId, producerId],
      );
      // Register sales and kitchen progress of the point come from this server too
      // (provisionCloudPosSync); its own producer, which the installer gives the edge stream.
      const posProducerId = randomUUID();
      await db.query(
        `INSERT INTO pos_order_sync_bindings(branch_id,organization_id,device_id,producer_id)
         VALUES($1,$2,$3,$4)`,
        [code.branch_id, code.organization_id, deviceId, posProducerId],
      );
      // The register on this computer pairs with its own server like any other desk.
      const desk = deviceAccessEnabled()
        ? await issueInstallDesk(db, {
            branch: code.branch_id,
            organizationId: code.organization_id,
            edgeDeviceId: deviceId,
            managerId: code.actor_id,
            requestId: code.id,
          })
        : null;
      const point = await this.point(db, code);
      return {
        ...point,
        fulfillment: { organization_id: code.organization_id, producer_id: producerId },
        pos_sync: { organization_id: code.organization_id, producer_id: posProducerId },
        desk: desk
          ? {
              terminal_id: desk.device_id,
              code: desk.code,
              expires_at: new Date(desk.expires_at).toISOString(),
            }
          : null,
        device_identity: {
          device_id: deviceId,
          branch_id: code.branch_id,
          token,
          expires_at: new Date(credential.expires_at).toISOString(),
        },
        tunnel: {
          host: tunnel.host,
          port: tunnel.port,
          user: tunnel.user,
          host_key: tunnel.hostKey,
        },
      };
    }).catch((error: unknown) => {
      throw unique(error);
    });
    return result ?? this.fail(source);
  }
}
/** A second active server or order stream of the point, or a tunnel key used before. */
function unique(error: unknown) {
  if ((error as { code?: string })?.code !== '23505') return error;
  const constraint = (error as { constraint?: string }).constraint;
  return new PointInstallError(
    constraint === 'devices_one_active_edge_idx' ||
      constraint === 'fulfillment_transport_bindings_pkey' ||
      constraint === 'pos_order_sync_bindings_pkey'
      ? 'POINT_HAS_SERVER'
      : 'INVALID_REQUEST',
  );
}

/** Keys the tunnel account accepts: every claimed server of a point that is still active. */
export async function pointTunnelKeys(pool: DatabasePool) {
  const rows = (
    await pool.query<{ tunnel_public_key: string; edge_device_id: string }>(
      `SELECT c.tunnel_public_key,c.edge_device_id FROM point_install_codes c
       JOIN devices d ON d.id=c.edge_device_id AND d.status='active'
       WHERE c.claimed_at IS NOT NULL ORDER BY c.claimed_at`,
    )
  ).rows;
  return rows.map((r) => ({ key: r.tunnel_public_key, device_id: r.edge_device_id }));
}
