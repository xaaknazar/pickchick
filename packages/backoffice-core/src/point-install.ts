import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { transaction, type DatabaseClient, type DatabasePool } from '@pickchick/database';
import { catalogHash } from '@pickchick/catalog-admin';
import { deviceAccessEnabled, issueInstallDesk } from './device-registry.js';
import { BackofficeError, parse } from './model.js';
import {
  allocateShortCode,
  normalizeShortCode,
  recordShortCodeFailure,
  resolveShortCode,
  ShortCodeError,
  shortCodesAvailable,
  shortCodeSource,
  useShortCode,
} from './short-codes.js';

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
/** «Заменить сервер точки»: the server the manager saw on the page, so a stale page retires nothing. */
export const PointServerRetireRequest = z.strictObject({
  request_id: z.uuid(),
  server_id: z.uuid(),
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

/** What the owner types: spaces and dashes do not matter (short-codes.ts). */
export function normalizePointInstallCode(value: string) {
  return normalizeShortCode(value);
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
    ).rowCount === 1 && (await shortCodesAvailable(db))
  );
}

/**
 * «Заменить сервер точки» (cloud089) is on when the migration is applied and the API role may run
 * retire_point_server and read the retirements (point-server-replace-grants.mjs).
 */
export async function pointServerReplaceAvailable(db: DatabaseClient) {
  // CASE keeps the order: the privilege checks run only when 089 is there to be checked.
  const r = await db.query<{ v: boolean }>(
    `SELECT CASE WHEN to_regclass('point_server_retirements') IS NULL
       OR to_regprocedure('retire_point_server(uuid,uuid,uuid,uuid,text)') IS NULL THEN false
     ELSE has_table_privilege('point_server_retirements','SELECT')
       AND has_function_privilege('retire_point_server(uuid,uuid,uuid,uuid,text)','EXECUTE')
       AND has_column_privilege('pos_order_sync_bindings','retired_at','SELECT') END v`,
  );
  return r.rows[0]?.v === true;
}

/**
 * The server of the point, newest first: its active edge, else the edge of a transport or register
 * stream still bound to it (a server switched off by the operator is still the point's server).
 * With cloud089 a binding retired in the back office no longer holds the point. Before 089 (no
 * retired_at yet, or no right to read it) every binding holds it, as it always did.
 */
const serverSql = (replace: boolean) => {
  const bound = replace ? 'b.retired_at IS NULL' : 'true';
  return `SELECT x.id FROM (
    SELECT id,created_at FROM devices WHERE branch_id=$1 AND kind='edge' AND status='active'
    UNION SELECT d.id,d.created_at FROM fulfillment_transport_bindings b
      JOIN devices d ON d.id=b.device_id WHERE b.branch_id=$1 AND ${bound}
    UNION SELECT d.id,d.created_at FROM pos_order_sync_bindings b
      JOIN devices d ON d.id=b.device_id WHERE b.branch_id=$1 AND ${bound}) x
  ORDER BY x.created_at DESC, x.id`;
};
async function serverOf(db: DatabaseClient, branch: string) {
  const replace = await pointServerReplaceAvailable(db);
  return (await db.query<{ id: string }>(serverSql(replace) + ' LIMIT 1', [branch])).rows[0]?.id;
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
      // The digits are unique among the open codes of both kinds in the whole cloud (088).
      const id = randomUUID();
      const chosen = (
        await allocateShortCode(db, {
          kind: 'point_install',
          refId: id,
          branchId: branch,
          ttlSeconds: POINT_INSTALL_TTL_SECONDS,
        }).catch((error: unknown) => {
          if (error instanceof ShortCodeError)
            throw new BackofficeError('CONFLICT', 'POINT_INSTALL_LIMIT');
          throw error;
        })
      ).digits;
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
      const server = await this.server(db, branch);
      const replace = await pointServerReplaceAvailable(db);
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
        server,
        server_replace: replace,
      };
    });
  }

  /**
   * The point's server as the manager sees it: its name, the computer it was installed on from a
   * code (if it was), when it was set up and when it last reported to the cloud.
   */
  private async server(db: DatabaseClient, branch: string) {
    const id = await serverOf(db, branch);
    if (!id) return null;
    const row = (
      await db.query<{
        id: string;
        name: string;
        created_at: Date;
        computer_name: string | null;
        seen_at: Date | null;
      }>(
        `SELECT d.id,d.name,d.created_at,
           (SELECT c.computer_name FROM point_install_codes c WHERE c.edge_device_id=d.id) computer_name,
           (SELECT max(a.observed_at) FROM cloud_branch_availability a
             WHERE a.branch_id=d.branch_id AND a.device_id=d.id) seen_at
         FROM devices d WHERE d.id=$1 AND d.branch_id=$2`,
        [id, branch],
      )
    ).rows[0]!;
    return {
      id: row.id,
      name: row.name,
      computer_name: row.computer_name,
      since: new Date(row.created_at).toISOString(),
      seen_at: row.seen_at ? new Date(row.seen_at).toISOString() : null,
    };
  }

  /**
   * «Заменить сервер точки» (owner 03.12.2026, cloud089): the point's server is retired, so the
   * next main register installs from a code as on a new point. The old server is fenced from the
   * commit on and its registers and screens are disconnected with it. Repeating the same request
   * answers the same result.
   */
  async retire(token: string, branch: string, input: unknown) {
    return transaction(this.pool, async (db) => {
      const actor = await this.manager(db, token, branch);
      if (!(await pointServerReplaceAvailable(db)))
        throw new BackofficeError('SERVICE_UNAVAILABLE', 'POINT_INSTALL_DISABLED');
      const body = parse(PointServerRetireRequest, input);
      const prior = (
        await db.query<{ device_id: string; branch_id: string; retired_at: Date }>(
          `SELECT device_id,branch_id,retired_at FROM point_server_retirements
           WHERE actor_id=$1 AND request_id=$2 ORDER BY device_id`,
          [actor.id, body.request_id],
        )
      ).rows;
      if (prior.length) {
        if (
          prior.some((r) => r.branch_id !== branch) ||
          !prior.some((r) => r.device_id === body.server_id)
        )
          throw new BackofficeError('CONFLICT');
        return {
          retired: prior.map((r) => r.device_id),
          retired_at: new Date(
            Math.max(...prior.map((r) => new Date(r.retired_at).getTime())),
          ).toISOString(),
        };
      }
      // The same locks retire_point_server takes, so the server read here is the one retired.
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        'point-install:' + branch,
      ]);
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        'transport-setup:' + branch,
      ]);
      const current = await serverOf(db, branch);
      if (!current) throw new BackofficeError('CONFLICT', 'POINT_SERVER_NONE');
      if (current !== body.server_id) throw new BackofficeError('CONFLICT', 'POINT_SERVER_CHANGED');
      const retired = (
        await db.query<{ device_id: string }>(
          'SELECT device_id FROM retire_point_server($1,$2,$3,$4,$5)',
          [branch, actor.organization_id, actor.id, body.request_id, body.reason],
        )
      ).rows.map((r) => r.device_id);
      if (!retired.includes(body.server_id))
        throw new BackofficeError('CONFLICT', 'POINT_SERVER_CHANGED');
      const at = (
        await db.query<{ retired_at: Date }>(
          'SELECT max(retired_at) retired_at FROM point_server_retirements WHERE actor_id=$1 AND request_id=$2',
          [actor.id, body.request_id],
        )
      ).rows[0]!;
      return { retired, retired_at: new Date(at.retired_at).toISOString() };
    });
  }

  /** A wrong code is recorded in its own transaction, so the refusal cannot roll it back. */
  private async fail(source: string): Promise<never> {
    await recordShortCodeFailure(this.pool, source);
    throw new PointInstallError('INVALID_CODE');
  }

  /**
   * The open install code of these digits, through the shared 4-digit space and its wrong-try
   * limit (short-codes.ts), or null.
   */
  private async open(db: DatabaseClient, raw: string, source: string, lock: boolean) {
    const short = await resolveShortCode(db, raw, 'point_install', source, { lock }).catch(
      (error: unknown) => {
        if (error instanceof ShortCodeError) throw new PointInstallError('RATE_LIMITED');
        throw error;
      },
    );
    if (!short) return null;
    const row = (
      await db.query<Code & { code_hash: string }>(
        `SELECT id,actor_id,organization_id,branch_id,expires_at,claimed_at,code_hash
         FROM point_install_codes WHERE id=$1 AND branch_id=$2 ${lock ? 'FOR UPDATE' : ''}`,
        [short.ref_id, short.branch_id],
      )
    ).rows[0];
    const digits = normalizePointInstallCode(raw);
    if (
      !row ||
      !digits ||
      row.code_hash !== pointInstallCodeHash(row.id, digits) ||
      row.claimed_at ||
      new Date(row.expires_at).getTime() <= Date.now()
    )
      return null;
    const code: Code = {
      id: row.id,
      actor_id: row.actor_id,
      organization_id: row.organization_id,
      branch_id: row.branch_id,
      expires_at: row.expires_at,
      claimed_at: row.claimed_at,
    };
    return { code, short: short.id };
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
    // A bound transport means the point has a server, even if it is off now; a server retired
    // in the back office (cloud089) is not the point's server any more.
    const bound = await serverOf(db, code.branch_id);
    const server =
      devices.find((d) => d.kind === 'edge' && d.status === 'active') ??
      (bound ? { id: bound, name: 'Сервер точки' } : undefined);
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
    const source = shortCodeSource(client);
    const found = await transaction(this.pool, async (db) => {
      if (!(await pointInstallAvailable(db))) throw new PointInstallError('SERVICE_UNAVAILABLE');
      const open = await this.open(db, body.data.code, source, false);
      return open ? this.point(db, open.code) : null;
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
    const source = shortCodeSource(client);
    const result = await transaction(this.pool, async (db) => {
      if (!(await pointInstallAvailable(db))) throw new PointInstallError('SERVICE_UNAVAILABLE');
      const open = await this.open(db, body.data.code, source, true);
      if (!open) return null;
      const code = open.code;
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        'point-install:' + code.branch_id,
      ]);
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        'transport-setup:' + code.branch_id,
      ]);
      // One server per point: a working one is first retired in the back office («Заменить
      // сервер точки», cloud089) or moved with the move kit.
      if (await serverOf(db, code.branch_id)) throw new PointInstallError('POINT_HAS_SERVER');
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
      await useShortCode(db, open.short);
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
      // The point's menu stream (menu-sync publishMenu). A replacement server starts with an
      // empty cursor while the cloud offers the oldest publication the old server left
      // unacknowledged; the installer fences the new cursor on this producer (03.12.2026).
      const menuStream = (
        await db.query<{ producer_id: string }>(
          'SELECT producer_id FROM menu_streams WHERE branch_id=$1',
          [code.branch_id],
        )
      ).rows[0];
      const point = await this.point(db, code);
      return {
        ...point,
        menu: menuStream ? { producer_id: menuStream.producer_id } : null,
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
      constraint === 'pos_order_sync_bindings_pkey' ||
      constraint === 'fulfillment_transport_bindings_current_idx' ||
      constraint === 'pos_order_sync_bindings_current_idx'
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
