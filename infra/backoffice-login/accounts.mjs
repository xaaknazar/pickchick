// Local operator command for the per-person staff accounts file. Never prints a password,
// hash or bearer token. Every output is created exclusively (0600); nothing is overwritten,
// so the previous file stays available for rollback until the operator removes it.
//
//   node infra/backoffice-login/accounts.mjs migrate <current.json> <new.json>
//   node infra/backoffice-login/accounts.mjs add <current.json> <credential.json> <username> <new.json> <delivery.txt>
//   node infra/backoffice-login/accounts.mjs remove <current.json> <username> <new.json>
//   node infra/backoffice-login/accounts.mjs rotate <current.json> <username> <password-file> <new.json>
//   node infra/backoffice-login/accounts.mjs to-db <current.json> <username> <new.json>
//
// <credential.json> is that person's own catalog_manager credential ({token, actor_id}),
// issued separately; a token already used by another account is refused.
//
// to-db («Администрирование», cloud 100; docs/operations/backoffice-admin.md «Перенос входа из
// файла в базу»): moves one login of the file into the cloud database, so the owner keeps it in
// the cabinet (disable, new password, role). Run it in the candidate API image as the cloud owner
// (CLOUD_DATABASE_URL of pickchick_owner on pickchick_cloud), with the private file mounted. It
// creates the bo_cabinet_accounts row of that person's actor (found by the file's credential) with
// the same scrypt verifier, active, in one SERIALIZABLE transaction, and only while the API
// verifies exactly the file's scrypt (CABINET_SCRYPT = STAFF_SCRYPT; otherwise the person needs
// an invite in the cabinet). <new.json> is reserved first (exclusive, 0600) and written after the
// commit; a refused move leaves no database row and no new file.
import { open, readFile, stat, unlink } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TextDecoder } from 'node:util';
import {
  STAFF_MAX_ACCOUNTS,
  STAFF_SCRYPT,
  STAFF_USERNAME,
  assertPrivateStaffFile,
  parseStaffConfig,
  passwordHash,
} from '../../apps/backoffice/staff-auth.mjs';

/** A refusal of this tool: its message is curated and never quotes a file or a secret. */
export class StaffAccountsError extends Error {}
const fail = (message) => {
  throw new StaffAccountsError(message);
};

/** Pure: returns a new version 2 configuration with one more person. */
export function addStaffAccount(config, entry) {
  const current = parseStaffConfig(config);
  if (!STAFF_USERNAME.test(entry.username ?? '')) fail('Invalid username');
  if (current.accounts.length >= STAFF_MAX_ACCOUNTS) fail('Too many staff accounts');
  if (current.accounts.some((a) => a.username === entry.username)) fail('Username already exists');
  if (current.accounts.some((a) => a.token === entry.token))
    fail('Credential already belongs to another account');
  if (entry.actor_id && current.accounts.some((a) => a.actor_id === entry.actor_id))
    fail('Actor already has an account');
  return parseStaffConfig({ ...current, accounts: [...current.accounts, entry] });
}

/** Pure: removes one person; the last account cannot be removed (the portal needs one). */
export function removeStaffAccount(config, username) {
  const current = parseStaffConfig(config);
  const accounts = current.accounts.filter((a) => a.username !== username);
  if (accounts.length === current.accounts.length) fail('Unknown username');
  if (accounts.length === 0) fail('The last account cannot be removed');
  return parseStaffConfig({ ...current, accounts });
}

/**
 * Pure: the account `username` of the file and the file without it (to-db). The portal keeps at
 * least one login of the file, so its last account (usually the CEO) stays there.
 */
export function moveStaffAccount(config, username) {
  const current = parseStaffConfig(config);
  const entry = current.accounts.find((a) => a.username === username);
  if (!entry) fail('Unknown username');
  return { entry, remaining: removeStaffAccount(current, username) };
}

/** The verifier of the file is the one the API checks (same scrypt, same key length). */
export function sameScrypt(cabinet) {
  return (
    !!cabinet &&
    ['N', 'r', 'p', 'keylen'].every((k) => cabinet[k] === STAFF_SCRYPT[k]) &&
    Object.keys(cabinet).length === Object.keys(STAFF_SCRYPT).length
  );
}

/**
 * to-db on the owner's open transaction: the bo_cabinet_accounts row of the account's actor with
 * the file's salt and hash, state active. The actor is the catalog_manager of the file's token
 * (and must equal its actor_id when the file names one). Refused, with nothing written: cloud 100
 * missing, unknown or revoked credential, an actor that already has a cabinet account, a login
 * taken in the database. Returns ids and the login only, never the verifier or the token.
 */
export async function moveAccountToDatabase(client, entry) {
  if (!(await client.query("SELECT to_regclass('bo_cabinet_accounts') t")).rows[0]?.t)
    fail('100 is not applied');
  const actor = (
    await client.query(
      'SELECT id,organization_id,revoked_at FROM catalog_managers WHERE token_hash=$1 FOR UPDATE',
      [createHash('sha256').update(entry.token).digest('hex')],
    )
  ).rows[0];
  if (!actor) fail('The credential of the account is unknown to the database');
  if (actor.revoked_at !== null) fail('The actor of the account is revoked');
  if (entry.actor_id !== undefined && entry.actor_id !== actor.id)
    fail('The actor of the account differs from its credential');
  // The lock of the cabinet commands: an invite of the same login never interleaves.
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
    'bo:users:' + actor.organization_id,
  ]);
  if (
    (await client.query('SELECT 1 FROM bo_cabinet_accounts WHERE actor_id=$1', [actor.id])).rows[0]
  )
    fail('The actor already has a cabinet account');
  if (
    (await client.query('SELECT 1 FROM bo_cabinet_accounts WHERE username=$1', [entry.username]))
      .rows[0]
  )
    fail('The username is taken in the database');
  await client.query(
    `INSERT INTO bo_cabinet_accounts(actor_id,organization_id,username,state,password_salt,
       password_hash) VALUES($1,$2,$3,'active',$4,$5)`,
    [actor.id, actor.organization_id, entry.username, entry.salt, entry.hash],
  );
  return { actor_id: actor.id, organization_id: actor.organization_id, username: entry.username };
}

/** The owner database of to-db: pickchick_owner on pickchick_cloud, never printed. */
async function ownerPool() {
  let url;
  try {
    url = new URL(process.env.CLOUD_DATABASE_URL ?? '');
  } catch {
    url = null;
  }
  if (url?.username !== 'pickchick_owner' || url.pathname !== '/pickchick_cloud')
    fail('Owner database required');
  const { createPool } = await import('@pickchick/database');
  return createPool(url.href);
}

/** Preserve the input format and every field except the selected person's salt/hash. */
export async function rotateStaffPassword(config, username, password) {
  const current = parseStaffConfig(config);
  const selected = current.accounts.find((entry) => entry.username === username);
  if (!selected) fail('Unknown username');
  if (typeof password !== 'string' || /[\p{Cc}\p{Cs}]/u.test(password))
    fail('Password must be a single UTF-8 line without control characters');
  const previous = await passwordHash(password, selected.salt);
  if (timingSafeEqual(Buffer.from(previous.hash, 'hex'), Buffer.from(selected.hash, 'hex')))
    fail('New password must differ from the current password');
  const replacement = await passwordHash(password);
  const next =
    config.version === 1
      ? { ...config, ...replacement }
      : {
          ...config,
          accounts: config.accounts.map((entry) =>
            entry.username === username ? { ...entry, ...replacement } : { ...entry },
          ),
        };
  parseStaffConfig(next);
  return next;
}

// Rotation is a Mac/Linux operator command. Check the opened descriptor (not only its
// pathname), refuse links/FIFOs/shared files, bound the read, and never echo parse errors.
async function readRotationFile(path, maximum) {
  let file;
  let buffer;
  try {
    if (process.platform === 'win32') fail('Use the Mac/Linux rotation operator');
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const before = await file.stat();
    if (
      !before.isFile() ||
      before.nlink !== 1 ||
      before.uid !== process.getuid() ||
      (before.mode & 0o777) !== 0o600 ||
      before.size > maximum
    )
      fail('Private input required');
    buffer = Buffer.alloc(maximum + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    const after = await file.stat();
    if (
      bytesRead !== before.size ||
      bytesRead > maximum ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs
    )
      fail('Private input changed');
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead));
  } catch {
    return fail('Rotation input must be an unchanged, owned regular UTF-8 file with mode 0600');
  } finally {
    buffer?.fill(0);
    await file?.close();
  }
}

// JSON.parse errors quote the input; private files are only ever reported generically.
async function readPrivateJson(path) {
  await assertPrivateStaffFile(path);
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return fail('Private file is not valid JSON');
  }
}
const readPrivate = readPrivateJson;

async function writeExclusive(path, text) {
  const output = await open(path, 'wx', 0o600);
  try {
    await output.writeFile(text);
    await output.sync();
  } finally {
    await output.close();
  }
  if ((await stat(path)).mode & 0o077) fail('Private file permissions required');
}

async function credentialOf(path) {
  const credential = await readPrivateJson(path);
  if (!/^[a-f0-9]{64}$/.test(credential?.token ?? '')) fail('Invalid catalog credential');
  if (
    credential.actor_id !== undefined &&
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(credential.actor_id)
  )
    fail('Invalid catalog credential');
  return credential;
}

export async function main(argv, { pool: given } = {}) {
  const [command, ...rest] = argv;
  if (command === 'to-db' && rest.length === 3) {
    const [current, username, next] = rest;
    if (resolve(current) === resolve(next)) fail('Output must be a new file');
    const { entry, remaining } = moveStaffAccount(await readPrivate(current), username);
    let cabinet;
    try {
      ({ CABINET_SCRYPT: cabinet } =
        await import('../../packages/backoffice-core/dist/admin-users.js'));
    } catch {
      return fail('Run to-db in the API image: the cabinet verifier is not available here');
    }
    if (!sameScrypt(cabinet))
      fail('The API verifies another scrypt: invite the person in the cabinet instead');
    // Reserve the output first: an existing file refuses the move before the database changes.
    const output = await open(next, 'wx', 0o600);
    let moved;
    try {
      const pool = given ?? (await ownerPool());
      try {
        const client = await pool.connect();
        try {
          await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
          moved = await moveAccountToDatabase(client, entry);
          await client.query('COMMIT');
        } catch (e) {
          await client.query('ROLLBACK').catch(() => {});
          throw e;
        } finally {
          client.release();
        }
      } finally {
        if (!given) await pool.end();
      }
    } catch (e) {
      await output.close();
      await unlink(next);
      // Only the curated messages of this file; a database error says nothing more.
      throw e instanceof StaffAccountsError
        ? e
        : new StaffAccountsError('The move transaction failed; nothing was written');
    }
    try {
      await output.writeFile(JSON.stringify(remaining) + '\n');
      await output.sync();
    } finally {
      await output.close();
    }
    if ((await stat(next)).mode & 0o077) fail('Private file permissions required');
    return `Login ${moved.username} of actor ${moved.actor_id} moved to the cloud database; the new private file is without it. Credentials not printed.`;
  }
  if (command === 'rotate' && rest.length === 4) {
    const [current, username, passwordFile, next] = rest;
    if (new Set([current, passwordFile, next].map((path) => resolve(path))).size !== 3)
      fail('Inputs and output must be distinct files');
    let config;
    try {
      config = JSON.parse(await readRotationFile(current, 256 * 1024));
    } catch {
      return fail('Invalid private rotation configuration');
    }
    // Permit one editor-added line ending; never trim meaningful password spaces.
    const password = (await readRotationFile(passwordFile, 1026)).replace(/\r?\n$/, '');
    const rotated = await rotateStaffPassword(config, username, password);
    await writeExclusive(next, JSON.stringify(rotated) + '\n');
    return 'Password hash rotated in a new private configuration; live portal unchanged.';
  }
  if (command === 'migrate' && rest.length === 2) {
    const [current, next] = rest;
    if (current === next) fail('Output must be a new file');
    await writeExclusive(next, JSON.stringify(parseStaffConfig(await readPrivate(current))) + '\n');
    return 'Staff accounts migrated to version 2; credentials not printed.';
  }
  if (command === 'add' && rest.length === 5) {
    const [current, credentialPath, username, next, delivery] = rest;
    if (new Set([current, credentialPath, next, delivery]).size !== 4)
      fail('Inputs and outputs must be distinct files');
    const credential = await credentialOf(credentialPath);
    const password = randomBytes(24).toString('base64url');
    const config = addStaffAccount(await readPrivate(current), {
      username,
      token: credential.token,
      ...(credential.actor_id ? { actor_id: credential.actor_id } : {}),
      ...(await passwordHash(password)),
    });
    const origin = new URL(config.origin);
    // Delivery file first: if it cannot be created, no account file exists without a password.
    await writeExclusive(
      delivery,
      `PickChick - личный кабинет\n\nАдрес: ${origin.origin}/backoffice/\nЛогин: ${username}\nПароль: ${password}\n\nЭто ваш личный доступ: все изменения меню и стоп-листа записываются на ваше имя.\nНе передавайте пароль другим сотрудникам. Сохраните его в менеджере паролей.\n`,
    );
    await writeExclusive(next, JSON.stringify(config) + '\n');
    return 'Staff account added; password written only to the private delivery file.';
  }
  if (command === 'remove' && rest.length === 3) {
    const [current, username, next] = rest;
    if (current === next) fail('Output must be a new file');
    await writeExclusive(
      next,
      JSON.stringify(removeStaffAccount(await readPrivate(current), username)) + '\n',
    );
    return 'Staff account removed; restart the portal so its sessions end.';
  }
  fail('Usage: accounts.mjs migrate|add|remove|rotate|to-db ... (see the header of this file)');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).then(
    (message) => console.log(message),
    (error) => {
      // Only curated messages; never file contents.
      console.error(error instanceof Error ? error.message : 'Staff accounts command failed');
      process.exitCode = 1;
    },
  );
}
