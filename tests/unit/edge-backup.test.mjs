import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile, symlink, utimes, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  ARCHIVE_EXTENSION,
  EDGE_BACKUP_SCHEMAS,
  EdgeBackupError,
  LOCK_STALE_MS,
  acquireRunLock,
  archiveName,
  backupExitCode,
  backupLayout,
  backupLogEntry,
  backupStatus,
  createBackupKey,
  keyIdOf,
  listBackupCopies,
  parseBackupKey,
  parseEdgeBackupConfig,
  planRetention,
  readEncryptedArchive,
  verifiedSchema,
  writeEncryptedArchive,
} from '../../infra/windows/edge-backup-lib.mjs';

const pinned = JSON.parse(
  await readFile(new URL('../../infra/windows/native-edge-backup-ledger.json', import.meta.url)),
);
const branchId = '7a6f6d98-395d-4462-b5e4-b0364a4a8ec1';
const code = (expected) => (error) => error instanceof EdgeBackupError && error.code === expected;
const rows = (count) =>
  pinned.slice(0, count).map(({ version, checksum, scope }) => ({ version, checksum, scope }));

test('only the reviewed edge schemas 020-034 are backed up; anything else is refused', () => {
  assert.deepEqual(EDGE_BACKUP_SCHEMAS, {
    schema020: 20,
    schema021: 21,
    schema022: 22,
    schema023: 23,
    schema024: 24,
    schema025: 25,
    schema026: 26,
    schema027: 27,
    schema028: 28,
    schema029: 29,
    schema030: 30,
    schema031: 31,
    schema032: 32,
    schema033: 33,
    schema034: 34,
    schema035: 35,
    schema036: 36,
    schema037: 37,
    schema038: 38,
  });
  for (const [name, length] of Object.entries(EDGE_BACKUP_SCHEMAS))
    assert.equal(verifiedSchema(rows(length), pinned), name);
  // Column order of a database row does not matter, values do.
  assert.equal(
    verifiedSchema(
      rows(23).map(({ version, checksum, scope }) => ({ scope, checksum, version })),
      pinned,
    ),
    'schema023',
  );
  const future = {
    version: String(pinned.length + 1).padStart(3, '0') + '_edge_future.sql',
    checksum: 'a'.repeat(64),
    scope: 'edge',
  };
  for (const ledger of [
    rows(19),
    rows(14),
    [],
    [...rows(pinned.length), future],
    // 024 is reviewed by its exact file bytes: another 024 is not schema024.
    rows(23).concat([{ ...pinned[23], checksum: 'd'.repeat(64) }]),
    rows(23).concat([{ ...pinned[23], version: '024_edge_other.sql' }]),
    rows(22).concat([{ ...pinned[22], checksum: 'b'.repeat(64) }]),
    rows(21).map((row, index) => (index === 4 ? { ...row, checksum: 'c'.repeat(64) } : row)),
    rows(20).map((row, index) => (index === 7 ? { ...row, version: '008_other.sql' } : row)),
    rows(20).map((row, index) => (index === 1 ? { ...row, scope: 'cloud' } : row)),
    rows(20).map((row, index) => (index === 2 ? { ...row, extra: 1 } : row)),
    [...rows(19), pinned[20], pinned[19]],
    'schema023',
    null,
  ])
    assert.throws(() => verifiedSchema(ledger, pinned), code('UNREVIEWED_SCHEMA'));
  for (const tampered of [
    pinned.slice(0, 22),
    pinned.slice(0, 23),
    pinned.map((row, index) => (index === 5 ? { ...row, checksum: 'X'.repeat(64) } : row)),
    pinned.map((row, index) => (index === 5 ? { ...row, scope: 'cloud' } : row)),
    pinned.map((row, index) => (index === 5 ? pinned[6] : row)),
    {},
  ])
    assert.throws(() => verifiedSchema(rows(20), tampered), code('TOOL_INVALID'));
});

test('schema024 (stage 2 station plans) is reviewed by the exact bytes of the edge 024 migration', async () => {
  const name = '024_edge_station_plans.sql';
  const bytes = await readFile(new URL('../../db/edge/migrations/' + name, import.meta.url));
  assert.deepEqual(pinned[23], {
    version: name,
    checksum: createHash('sha256').update(bytes).digest('hex'),
    scope: 'edge',
  });
  // The guarded 023 -> 024 upgrade applies exactly this file, so a cashier after it is backed up.
  const { STATION_PLAN_MIGRATION } =
    await import('../../infra/windows/station-plan-upgrade-db.mjs');
  assert.equal(STATION_PLAN_MIGRATION, name);
  assert.equal(verifiedSchema(rows(24), pinned), 'schema024');
  // The pending runtime release (schema023) is still accepted by the same tool.
  assert.equal(verifiedSchema(rows(23), pinned), 'schema023');
});

test('schema026 (cutover POS sales) is reviewed by the exact bytes of the edge 026 migration', async () => {
  const name = '026_edge_pos_sales.sql';
  const bytes = await readFile(new URL('../../db/edge/migrations/' + name, import.meta.url));
  const checksum = createHash('sha256').update(bytes).digest('hex');
  // CR pos-6 section 2: the 026 with the posSales restore fence.
  assert.equal(checksum, '921c526320f6b878f592949d7ca2ebc71e28a1ceb14881c74909314ed46d057c');
  assert.deepEqual(pinned[25], { version: name, checksum, scope: 'edge' });
  // The guarded 025 -> 026 upgrade applies exactly this file.
  const { POS_SALES_MIGRATION } = await import('../../infra/windows/pos-sales-upgrade-db.mjs');
  assert.equal(POS_SALES_MIGRATION, name);
  assert.equal(verifiedSchema(rows(26), pinned), 'schema026');
  // A cashier still on 025 before the window is backed up by the same tool.
  assert.equal(verifiedSchema(rows(25), pinned), 'schema025');
  // The superseded 026 drafts (CR pos-1, CR pos-5) are never a reviewed schema.
  for (const superseded of [
    '9e3ab95a851bae3bb7383e9517d5fcc76f6f0b92bacc98d12f3292309226e8be',
    '4ff8da34df867929269b7554a61182741840a2300f7a406d4e33748e99a0d873',
  ])
    assert.throws(
      () => verifiedSchema(rows(25).concat([{ ...pinned[25], checksum: superseded }]), pinned),
      code('UNREVIEWED_SCHEMA'),
    );
});

test('schema027 (cutover KDS foundation) is reviewed by the exact bytes of the edge 027 migration', async () => {
  const name = '027_edge_kds_foundation.sql';
  const bytes = await readFile(new URL('../../db/edge/migrations/' + name, import.meta.url));
  const checksum = createHash('sha256').update(bytes).digest('hex');
  // CR kds-1 section 1 (unchanged by CR kds-3, kds-5).
  assert.equal(checksum, '41e55b450721646e45be599cf58626fd52328113f5a8165bb8fa5edf1e3a2a97');
  assert.deepEqual(pinned[26], { version: name, checksum, scope: 'edge' });
  const { KDS_MIGRATION, KDS_SHA256 } = await import('../../infra/windows/kds-upgrade-db.mjs');
  assert.equal(KDS_MIGRATION, name);
  assert.equal(KDS_SHA256, checksum);
  assert.equal(verifiedSchema(rows(27), pinned), 'schema027');
  assert.equal(verifiedSchema(rows(26), pinned), 'schema026');
  assert.throws(
    () => verifiedSchema(rows(26).concat([{ ...pinned[26], checksum: 'e'.repeat(64) }]), pinned),
    code('UNREVIEWED_SCHEMA'),
  );
});

test('schema028 (cutover desk number) is reviewed by the exact bytes of the edge 028 migration', async () => {
  const name = '028_edge_pos_desk_number.sql';
  const bytes = await readFile(new URL('../../db/edge/migrations/' + name, import.meta.url));
  const checksum = createHash('sha256').update(bytes).digest('hex');
  // CR pos-7 section 1.1.
  assert.equal(checksum, '684ffa9c5265d32fd3c33e6190ca3126c83c5cb47974aa274cf198fc905d0abf');
  assert.deepEqual(pinned[27], { version: name, checksum, scope: 'edge' });
  // The guarded 027 -> 028 step (pos-sales-upgrade-db.mjs apply-028) applies exactly this file.
  const { DESK_NUMBER_MIGRATION, DESK_NUMBER_SHA256 } =
    await import('../../infra/windows/pos-sales-upgrade-db.mjs');
  assert.equal(DESK_NUMBER_MIGRATION, name);
  assert.equal(DESK_NUMBER_SHA256, checksum);
  assert.equal(verifiedSchema(rows(28), pinned), 'schema028');
  // A cashier still on 027 before the 028 step is backed up by the same tool.
  assert.equal(verifiedSchema(rows(27), pinned), 'schema027');
  assert.throws(
    () => verifiedSchema(rows(27).concat([{ ...pinned[27], checksum: 'e'.repeat(64) }]), pinned),
    code('UNREVIEWED_SCHEMA'),
  );
});
const config = {
  format: 'pickchick-edge-backup-config-v1',
  branchId,
  systemIdentifier: '7412345678901234567',
  stateRoot: 'C:\\ProgramData\\PickChick\\EdgeBackup',
  toolsRoot: 'C:\\ProgramData\\PickChick\\EdgeTools\\edge-0186902',
  pgBin: 'C:\\Program Files\\PickChick\\Postgres\\18.6-3\\bin',
  maintenanceLock: 'C:\\ProgramData\\PickChick\\EdgeTools\\unified-menu-maintenance.lock',
  destination: 'D:\\PickChickBackup\\cashier',
  retention: { hourly: 48, daily: 14 },
  timeZone: 'Asia/Almaty',
  maxAgeMinutes: 120,
  reportInHeartbeat: false,
};

test('configuration accepts a second disk or a NAS share and refuses unsafe locations', () => {
  assert.deepEqual(parseEdgeBackupConfig(config), config);
  assert.equal(
    parseEdgeBackupConfig({ ...config, destination: '\\\\nas01\\pickchick\\cashier' }).destination,
    '\\\\nas01\\pickchick\\cashier',
  );
  assert.ok(Object.isFrozen(parseEdgeBackupConfig(config)));
  const refuse = (change) =>
    assert.throws(
      () => parseEdgeBackupConfig({ ...config, ...change }),
      code('CONFIG_INVALID'),
      JSON.stringify(change),
    );
  for (const destination of [
    'C:\\PickChickBackup', // same volume as the PostgreSQL data directory
    'c:\\PickChickBackup',
    'D:\\',
    'D:',
    'D:PickChick',
    'PickChickBackup',
    'D:\\PickChick\\..\\Other',
    'D:\\PickChick\\.\\Other',
    'D:\\PickChick\\',
    'D:\\PickChick:stream',
    'D:/PickChick',
    '\\\\?\\D:\\PickChick',
    '\\\\.\\pipe\\backup',
    '\\\\nas01',
    '\\\\nas01\\',
    '\\\\nas01\\share\\..\\x',
    '\\\\nas01\\share\\x\\',
    'D:\\Pick\nChick',
    '',
    7,
  ])
    refuse({ destination });
  refuse({ format: 'pickchick-edge-backup-config-v2' });
  refuse({ branchId: 'not-a-branch' });
  refuse({ systemIdentifier: '12' });
  refuse({ stateRoot: 'EdgeBackup' });
  refuse({ pgBin: 'C:\\Program Files\\..\\bin' });
  refuse({ maintenanceLock: 'C:\\ProgramData\\PickChick\\EdgeTools\\other.lock' });
  for (const retention of [
    { hourly: 0, daily: 14 },
    { hourly: 48, daily: 0 },
    { hourly: 169, daily: 14 },
    { hourly: 48, daily: 91 },
    { hourly: 1.5, daily: 14 },
    { hourly: '48', daily: 14 },
    { hourly: 48, daily: 14, weekly: 4 },
    { hourly: 48 },
  ])
    refuse({ retention });
  refuse({ timeZone: 'Mars/Olympus' });
  refuse({ timeZone: '' });
  refuse({ maxAgeMinutes: 59 });
  refuse({ maxAgeMinutes: 4321 });
  refuse({ reportInHeartbeat: 'false' });
  refuse({ extra: true });
  const { timeZone, ...missing } = config;
  void timeZone;
  assert.throws(() => parseEdgeBackupConfig(missing), code('CONFIG_INVALID'));
  assert.throws(() => parseEdgeBackupConfig(null), code('CONFIG_INVALID'));
});

test('state layout is fixed below the protected state root', () => {
  assert.deepEqual(backupLayout(config.stateRoot), {
    keyFile: 'C:\\ProgramData\\PickChick\\EdgeBackup\\private\\backup-key.json',
    credentialFile: 'C:\\ProgramData\\PickChick\\EdgeBackup\\private\\backup-db.json',
    stagingDir: 'C:\\ProgramData\\PickChick\\EdgeBackup\\staging',
    lockFile: 'C:\\ProgramData\\PickChick\\EdgeBackup\\staging\\run.lock',
    logFile: 'C:\\ProgramData\\PickChick\\EdgeBackup\\logs\\edge-backup.log',
    statusFile: 'C:\\ProgramData\\PickChick\\EdgeBackup\\health\\status.json',
  });
});

test('backup key files carry a key id and refuse tampering', () => {
  const key = createBackupKey(new Date('2026-10-24T10:00:00Z'));
  assert.match(key.key, /^[a-f0-9]{64}$/);
  assert.equal(key.keyId, keyIdOf(Buffer.from(key.key, 'hex')));
  assert.match(key.keyId, /^[a-f0-9]{16}$/);
  assert.deepEqual(parseBackupKey(key).keyId, key.keyId);
  assert.ok(Buffer.isBuffer(parseBackupKey(key).key));
  assert.notEqual(createBackupKey().key, key.key);
  for (const broken of [
    { ...key, keyId: '0'.repeat(16) },
    { ...key, key: key.key.slice(2) },
    { ...key, key: key.key.toUpperCase() },
    { ...key, format: 'other' },
    { ...key, extra: 1 },
    null,
  ])
    assert.throws(() => parseBackupKey(broken), code('KEY_INVALID'));
});

async function withDirectory(run) {
  const dir = await mkdtemp(join(tmpdir(), 'pickchick-edge-backup-unit-'));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const meta = (dump) => ({
  format: 'pickchick-edge-backup-meta-v1',
  runId: '0f1e2d3c-4b5a-4978-8695-a4b3c2d1e0f9',
  branchId,
  systemIdentifier: config.systemIdentifier,
  schema: 'schema023',
  ledger: rows(23),
  tableCounts: { branch_config: '1', schema_migrations: '23' },
  dumpSha256: createHash('sha256').update(dump).digest('hex'),
  dumpBytes: dump.length,
  createdAt: '2026-10-24T10:17:00.000Z',
});

test('encrypted archive round-trips and authenticates every byte', async () => {
  await withDirectory(async (dir) => {
    const dump = randomBytes(300_001);
    const source = join(dir, 'source.dump');
    await writeFile(source, dump);
    const key = parseBackupKey(createBackupKey());
    const target = join(dir, 'copy' + ARCHIVE_EXTENSION);
    const written = await writeEncryptedArchive({ source, target, key, meta: meta(dump) });
    const bytes = await readFile(target);
    assert.equal(written.archiveBytes, bytes.length);
    assert.equal(written.archiveSha256, createHash('sha256').update(bytes).digest('hex'));
    // No plaintext dump bytes, branch or counts are readable in the stored copy.
    assert.equal(bytes.includes(dump.subarray(1000, 1064)), false);
    assert.equal(bytes.includes(Buffer.from(branchId)), false);
    assert.equal(bytes.includes(Buffer.from('schema_migrations')), false);
    const read = await readEncryptedArchive({ file: target, key });
    assert.deepEqual(read.meta, meta(dump));
    assert.equal(read.dumpSha256, meta(dump).dumpSha256);
    assert.equal(read.dumpBytes, dump.length);
    assert.equal(read.archiveSha256, written.archiveSha256);
    assert.equal(read.header.keyId, key.keyId);
    const output = join(dir, 'restored.dump');
    await readEncryptedArchive({ file: target, key, output });
    assert.deepEqual(await readFile(output), dump);
    // The output is created exclusively and never overwritten.
    await assert.rejects(readEncryptedArchive({ file: target, key, output }));

    const other = parseBackupKey(createBackupKey());
    await assert.rejects(readEncryptedArchive({ file: target, key: other }), code('KEY_MISMATCH'));
    const headerLength = bytes.readUInt32BE(8);
    const metaStart = 12 + headerLength;
    const metaLength = bytes.readUInt32BE(metaStart);
    const dataStart = metaStart + 4 + metaLength + 16;
    for (const [label, offset] of Object.entries({
      magic: 0,
      headerLength: 9,
      header: 12 + Math.floor(headerLength / 2),
      metaLength: metaStart + 2,
      meta: metaStart + 4 + 3,
      metaTag: dataStart - 5,
      data: dataStart + 1234,
      lastData: bytes.length - 17,
      dataTag: bytes.length - 3,
    })) {
      const changed = Buffer.from(bytes);
      changed[offset] ^= 0x40;
      const file = join(dir, label + ARCHIVE_EXTENSION);
      await writeFile(file, changed);
      await assert.rejects(readEncryptedArchive({ file, key }), /./, label);
      // A failed verification never leaves a decrypted file behind.
      const out = join(dir, label + '.dump');
      await assert.rejects(readEncryptedArchive({ file, key, output: out }), /./, label);
      await assert.rejects(readFile(out), { code: 'ENOENT' });
    }
    for (const [label, changed] of Object.entries({
      truncated: bytes.subarray(0, bytes.length - 1),
      appended: Buffer.concat([bytes, Buffer.from([0])]),
      headerOnly: bytes.subarray(0, metaStart),
      empty: Buffer.alloc(0),
    })) {
      const file = join(dir, label + ARCHIVE_EXTENSION);
      await writeFile(file, changed);
      await assert.rejects(readEncryptedArchive({ file, key }), code('VERIFY_FAILED'), label);
    }
    const empty = join(dir, 'empty.dump');
    await writeFile(empty, '');
    await assert.rejects(
      writeEncryptedArchive({ source: empty, target: join(dir, 'e.pcbak'), key, meta: meta(dump) }),
      code('ARCHIVE_INCOMPLETE'),
    );
    // A dump changed between hashing and encryption is refused before anything is kept.
    await assert.rejects(
      writeEncryptedArchive({
        source,
        target: join(dir, 'changed.pcbak'),
        key,
        meta: { ...meta(dump), dumpSha256: 'f'.repeat(64) },
      }),
      code('ARCHIVE_INCOMPLETE'),
    );
    await assert.rejects(readFile(join(dir, 'changed.pcbak')), { code: 'ENOENT' });
  });
});

const hourly = (start, count, stepHours = 1) =>
  Array.from({ length: count }, (_, index) => {
    const createdAt = new Date(Date.parse(start) + index * stepHours * 3600_000).toISOString();
    return { name: 'copy-' + createdAt, createdAt };
  });
const almatyDay = (iso) => new Date(Date.parse(iso) + 5 * 3600_000).toISOString().slice(0, 10); // UTC+5 since 2024

test('retention keeps the newest copy of 48 hours and 14 days, nothing else', () => {
  const policy = { hourly: 48, daily: 14, timeZone: 'Asia/Almaty' };
  const copies = hourly('2026-10-01T00:37:00.000Z', 24 * 20);
  const plan = planRetention(copies, policy);
  const newest = [...copies].reverse();
  const expected = new Set(newest.slice(0, 48).map((c) => c.name));
  const days = new Map();
  for (const copy of newest)
    if (!days.has(almatyDay(copy.createdAt))) days.set(almatyDay(copy.createdAt), copy.name);
  for (const name of [...days.values()].slice(0, 14)) expected.add(name);
  assert.deepEqual(new Set(plan.keep), expected);
  assert.equal(plan.keep.length + plan.remove.length, copies.length);
  assert.ok(plan.keep.includes(newest[0].name));
  assert.equal(new Set([...plan.keep, ...plan.remove]).size, copies.length);
  // Newest first, deterministic.
  assert.deepEqual(
    plan.keep,
    newest.filter((c) => expected.has(c.name)).map((c) => c.name),
  );

  // A cashier switched off at night: buckets are hours that have a copy, not wall-clock hours.
  const workday = (day) => hourly(`2026-10-${day}T04:37:00.000Z`, 14);
  const gaps = ['10', '11', '12', '13', '14'].flatMap(workday);
  const kept = planRetention(gaps, policy);
  // The 48 newest hours cover three and a half workdays; the fifth day adds its newest copy.
  assert.equal(kept.keep.length, 48 + 1);
  assert.equal(kept.remove.length, gaps.length - 49);
  assert.ok(kept.keep.includes('copy-2026-10-10T17:37:00.000Z'));

  // Several copies within one hour (manual runs): only the newest of that hour stays.
  const same = [
    { name: 'a', createdAt: '2026-10-24T10:05:00.000Z' },
    { name: 'b', createdAt: '2026-10-24T10:40:00.000Z' },
    { name: 'c', createdAt: '2026-10-24T09:59:00.000Z' },
  ];
  assert.deepEqual(planRetention(same, { ...policy, daily: 1 }).keep, ['b', 'c']);
  assert.deepEqual(planRetention(same, { hourly: 1, daily: 1, timeZone: 'UTC' }), {
    keep: ['b'],
    remove: ['a', 'c'],
  });
  // 23:30 and 00:30 Almaty are different days even though they share a UTC date.
  const boundary = [
    { name: 'late', createdAt: '2026-10-24T18:30:00.000Z' },
    { name: 'early', createdAt: '2026-10-24T19:30:00.000Z' },
    { name: 'older', createdAt: '2026-10-24T17:10:00.000Z' },
  ];
  assert.deepEqual(planRetention(boundary, { hourly: 1, daily: 2, timeZone: 'Asia/Almaty' }), {
    keep: ['early', 'late'],
    remove: ['older'],
  });
  assert.deepEqual(planRetention([], policy), { keep: [], remove: [] });
});

test('copy listing only accepts complete copies of this branch and old leftovers', async () => {
  await withDirectory(async (dir) => {
    const now = new Date('2026-10-24T12:00:00.000Z');
    const name = (at, run) => archiveName(branchId, new Date(at), run);
    assert.equal(
      name('2026-10-24T10:17:05.123Z', 'a1b2c3d4'),
      'pickchick-edge-7a6f6d98-20261024T101705Z-a1b2c3d4.pcbak',
    );
    assert.throws(() => archiveName(branchId, now, 'XYZ'));
    const sidecar = (archive, bytes, extra = {}) =>
      JSON.stringify({
        format: 'pickchick-edge-backup-copy-v1',
        archive,
        branchId,
        createdAt: '2026-10-24T10:17:05.000Z',
        schema: 'schema023',
        keyId: 'a'.repeat(16),
        archiveBytes: bytes,
        archiveSha256: 'b'.repeat(64),
        dumpSha256: 'c'.repeat(64),
        dumpBytes: 10,
        verifiedAt: '2026-10-24T10:18:00.000Z',
        ...extra,
      });
    const old = new Date('2026-10-24T01:00:00.000Z');
    const complete = name('2026-10-24T10:17:05Z', '00000001');
    await writeFile(join(dir, complete), 'x'.repeat(5));
    await writeFile(join(dir, complete + '.json'), sidecar(complete, 5));
    const fresh = name('2026-10-24T11:58:00Z', '00000002'); // being written right now
    await writeFile(join(dir, fresh), 'x');
    const orphan = name('2026-10-24T00:17:00Z', '00000003');
    await writeFile(join(dir, orphan), 'x');
    await utimes(join(dir, orphan), old, old);
    const wrongSize = name('2026-10-24T09:17:00Z', '00000004');
    await writeFile(join(dir, wrongSize), 'xx');
    await writeFile(join(dir, wrongSize + '.json'), sidecar(wrongSize, 5));
    await utimes(join(dir, wrongSize), old, old);
    await utimes(join(dir, wrongSize + '.json'), old, old);
    const lonely = name('2026-10-23T09:17:00Z', '00000005') + '.json';
    await writeFile(join(dir, lonely), sidecar(lonely.slice(0, -5), 1));
    await utimes(join(dir, lonely), old, old);
    const temp = '.' + name('2026-10-24T02:17:00Z', '00000006') + '.tmp-0a0b0c0d';
    await writeFile(join(dir, temp), 'x');
    await utimes(join(dir, temp), old, old);
    const freshTemp = '.' + name('2026-10-24T11:59:00Z', '00000007') + '.json.tmp-0a0b0c0e';
    await writeFile(join(dir, freshTemp), 'x');
    // Other cashiers, unrelated files and links are never listed for removal.
    const foreign = 'pickchick-edge-11111111-20261024T101705Z-00000008.pcbak';
    await writeFile(join(dir, foreign), 'x');
    await utimes(join(dir, foreign), old, old);
    await writeFile(join(dir, 'notes.txt'), 'owner notes');
    // Same 8-character prefix, different branch in its sidecar: also never removed.
    const twin = name('2026-10-21T09:17:00Z', '0000000a');
    await writeFile(join(dir, twin), 'x');
    await writeFile(
      join(dir, twin + '.json'),
      sidecar(twin, 1, { branchId: '7a6f6d98-0000-4000-8000-000000000000' }),
    );
    for (const file of [twin, twin + '.json']) await utimes(join(dir, file), old, old);
    const linked = name('2026-10-22T09:17:00Z', '00000009');
    await symlink(join(dir, 'notes.txt'), join(dir, linked));
    // A sidecar this version cannot read (newer schema after a tool rollback, or damaged):
    // that copy may hold the newest data, so it is neither a copy nor a leftover here.
    const newer = name('2026-10-20T09:17:00Z', '0000000b');
    await writeFile(join(dir, newer), 'x');
    const unreviewed =
      'schema' + String(Math.max(...Object.values(EDGE_BACKUP_SCHEMAS)) + 1).padStart(3, '0');
    await writeFile(join(dir, newer + '.json'), sidecar(newer, 1, { schema: unreviewed }));
    const damaged = name('2026-10-20T08:17:00Z', '0000000c');
    await writeFile(join(dir, damaged), 'x');
    await writeFile(join(dir, damaged + '.json'), '{"format":');
    for (const file of [newer, newer + '.json', damaged, damaged + '.json'])
      await utimes(join(dir, file), old, old);
    const listed = await listBackupCopies(dir, { branchId, now });
    assert.deepEqual(
      listed.copies.map((copy) => copy.name),
      [complete],
    );
    assert.equal(listed.copies[0].createdAt, '2026-10-24T10:17:05.000Z');
    assert.equal(listed.copies[0].sidecar.schema, 'schema023');
    assert.deepEqual(
      listed.strays.sort(),
      [orphan, temp, wrongSize, wrongSize + '.json', lonely].sort(),
    );
    assert.ok((await readdir(dir)).includes(fresh));
    await assert.rejects(
      listBackupCopies(join(dir, 'missing'), { branchId, now }),
      code('DESTINATION_UNAVAILABLE'),
    );
  });
});

test('status, log line and exit code expose only whitelisted facts', () => {
  const status = backupStatus({
    state: 'failed',
    error: 'DUMP_FAILED',
    startedAt: new Date('2026-10-24T10:17:00.000Z'),
    finishedAt: new Date('2026-10-24T10:17:09.500Z'),
    previous: { lastSuccessAt: '2026-10-24T09:17:12.000Z' },
    config,
    password: 'must-not-appear',
    destination: config.destination,
  });
  assert.deepEqual(status, {
    format: 'pickchick-edge-backup-status-v1',
    state: 'failed',
    error: 'DUMP_FAILED',
    warning: null,
    lastAttemptAt: '2026-10-24T10:17:00.000Z',
    lastSuccessAt: '2026-10-24T09:17:12.000Z',
    schema: null,
    copies: null,
    archiveBytes: null,
    durationMs: 9500,
    keyId: null,
    maxAgeMinutes: 120,
    reportInHeartbeat: false,
  });
  const ok = backupStatus({
    state: 'ok',
    startedAt: new Date('2026-10-24T11:17:00.000Z'),
    finishedAt: new Date('2026-10-24T11:17:30.000Z'),
    previous: status,
    config: { ...config, reportInHeartbeat: true },
    schema: 'schema023',
    copies: 3,
    archiveBytes: 1234,
    keyId: 'a'.repeat(16),
    warning: 'RETENTION_FAILED',
  });
  assert.equal(ok.lastSuccessAt, '2026-10-24T11:17:30.000Z');
  assert.equal(ok.reportInHeartbeat, true);
  assert.equal(ok.warning, 'RETENTION_FAILED');
  const failure = {
    state: 'failed',
    startedAt: new Date('2026-10-24T10:17:00.000Z'),
    finishedAt: new Date('2026-10-24T10:17:09.500Z'),
    config,
  };
  assert.equal(backupStatus({ ...failure, error: 'INTERNAL' }).lastSuccessAt, null);
  assert.throws(() => backupStatus({ ...failure, error: 'secret text' }));
  assert.throws(() => backupStatus({ ...failure, state: 'unknown', error: 'INTERNAL' }));
  assert.throws(() => backupStatus({ ...failure, state: 'ok', warning: 'free text' }));
  const line = backupLogEntry(ok, new Date('2026-10-24T11:17:30.000Z'));
  assert.deepEqual(Object.keys(line).sort(), [
    'archive_bytes',
    'at',
    'copies',
    'duration_ms',
    'event',
    'schema',
    'state',
    'warning',
  ]);
  assert.equal(line.event, 'edge_backup');
  assert.equal(JSON.stringify(line).includes('PickChickBackup'), false);
  assert.equal(backupExitCode('ok'), 0);
  assert.equal(backupExitCode('skipped'), 0);
  assert.equal(backupExitCode('failed'), 1);
  assert.equal(backupExitCode('anything'), 1);
});

test('the run lock skips a live run and takes over after the task limit or a restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pickchick-edge-lock-'));
  try {
    const path = join(dir, 'run.lock');
    const now = Date.now();
    const bootedAt = now - 5 * 3600_000;
    // The task limit (50 min) ends a run before its lock counts as stale.
    assert.ok(LOCK_STALE_MS > 50 * 60_000 && LOCK_STALE_MS < 60 * 60_000);
    await acquireRunLock(path, { now, bootedAt });
    for (const later of [0, 60_000, LOCK_STALE_MS - 60_000])
      await assert.rejects(acquireRunLock(path, { now: now + later, bootedAt }), code('LOCKED'));
    // The next hourly run after a stopped or crashed run is not skipped.
    const next = await acquireRunLock(path, { now: now + 60 * 60_000, bootedAt });
    await next.release();
    await assert.rejects(readFile(path), { code: 'ENOENT' });
    // Power cut during a copy: a lock from before this start-up does not skip the start-up copy.
    await writeFile(path, '{}');
    const written = new Date(now - 20 * 60_000);
    await utimes(path, written, written);
    await assert.rejects(
      acquireRunLock(path, { now, bootedAt: now - 30 * 60_000 }),
      code('LOCKED'),
    );
    const restarted = await acquireRunLock(path, { now, bootedAt: now - 10 * 60_000 });
    assert.equal(JSON.parse(await readFile(path, 'utf8')).pid, process.pid);
    await restarted.release();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('schema029 (Kaspi Smart POS, ADR-0017) is reviewed by the exact bytes of the edge 029 migration', async () => {
  const name = '029_edge_kaspi_pos.sql';
  const bytes = await readFile(new URL('../../db/edge/migrations/' + name, import.meta.url));
  const checksum = createHash('sha256').update(bytes).digest('hex');
  assert.equal(checksum, 'edf0f0cbce196dc6601c5bcb2d9457ac2d43e12a51916d52d5cd6824f5339784');
  assert.deepEqual(pinned[28], { version: name, checksum, scope: 'edge' });
  assert.equal(verifiedSchema(rows(29), pinned), 'schema029');
  // A cashier still on 028 before the 029 step is backed up by the same tool.
  assert.equal(verifiedSchema(rows(28), pinned), 'schema028');
  assert.throws(
    () => verifiedSchema(rows(28).concat([{ ...pinned[28], checksum: 'e'.repeat(64) }]), pinned),
    code('UNREVIEWED_SCHEMA'),
  );
});

test('schema030 (cash desk pairing by code, ADR-0020) is reviewed by the exact bytes of the edge 030 migration', async () => {
  const name = '030_edge_pos_pairing.sql';
  const bytes = await readFile(new URL('../../db/edge/migrations/' + name, import.meta.url));
  const checksum = createHash('sha256').update(bytes).digest('hex');
  assert.equal(checksum, 'fa68919a50255dfa5aa449401925c1715b4a05c0c85ab5ed35a4bf7c7708e344');
  assert.deepEqual(pinned[29], { version: name, checksum, scope: 'edge' });
  assert.equal(verifiedSchema(rows(30), pinned), 'schema030');
  // A cashier still on 029 before the 030 step is backed up by the same tool.
  assert.equal(verifiedSchema(rows(29), pinned), 'schema029');
  assert.throws(
    () => verifiedSchema(rows(29).concat([{ ...pinned[29], checksum: 'e'.repeat(64) }]), pinned),
    code('UNREVIEWED_SCHEMA'),
  );
  // 030 right after 028 (the Kaspi 029 skipped) is no reviewed schema.
  assert.throws(
    () => verifiedSchema(rows(28).concat([pinned[29]]), pinned),
    code('UNREVIEWED_SCHEMA'),
  );
});

test('schema031 (register settings, owner 04.12.2026) is reviewed by the exact bytes of the edge 031 migration', async () => {
  const name = '031_edge_register_settings.sql';
  const bytes = await readFile(new URL('../../db/edge/migrations/' + name, import.meta.url));
  const checksum = createHash('sha256').update(bytes).digest('hex');
  assert.equal(checksum, '966e7fb524a5b853fc657008a7289e4375e82013b4e8ad151367fd484e0102f6');
  assert.deepEqual(pinned[30], { version: name, checksum, scope: 'edge' });
  assert.equal(verifiedSchema(rows(31), pinned), 'schema031');
  // A cashier still on 030 before the 031 step is backed up by the same tool.
  assert.equal(verifiedSchema(rows(30), pinned), 'schema030');
  assert.throws(
    () => verifiedSchema(rows(30).concat([{ ...pinned[30], checksum: 'e'.repeat(64) }]), pinned),
    code('UNREVIEWED_SCHEMA'),
  );
});

test('schema032 (POS discounts, owner 04.12.2026) is reviewed by the exact bytes of the edge 032 migration', async () => {
  const name = '032_edge_pos_discounts.sql';
  const bytes = await readFile(new URL('../../db/edge/migrations/' + name, import.meta.url));
  const checksum = createHash('sha256').update(bytes).digest('hex');
  assert.equal(checksum, '5f72d3d1c8dcc3ec8ea218e1164e808097cf4bbe51225c283f2f7b158b9db830');
  assert.deepEqual(pinned[31], { version: name, checksum, scope: 'edge' });
  assert.equal(verifiedSchema(rows(32), pinned), 'schema032');
  // A point still on 031 before the 032 step is backed up by the same tool.
  assert.equal(verifiedSchema(rows(31), pinned), 'schema031');
  assert.throws(
    () => verifiedSchema(rows(31).concat([{ ...pinned[31], checksum: 'e'.repeat(64) }]), pinned),
    code('UNREVIEWED_SCHEMA'),
  );
});

test('schema033 (cash shift final withdrawal) is reviewed by the exact bytes of the edge 033 migration', async () => {
  const name = '033_edge_cash_shift_final_withdrawal.sql';
  const bytes = await readFile(new URL('../../db/edge/migrations/' + name, import.meta.url));
  const checksum = createHash('sha256').update(bytes).digest('hex');
  assert.equal(checksum, '23ba0b51980ba9fbada91b2e9cf33c225ae0f322cfc32525c35f98946c7a005c');
  assert.deepEqual(pinned[32], { version: name, checksum, scope: 'edge' });
  assert.equal(verifiedSchema(rows(33), pinned), 'schema033');
  // A point still on 032 before the 033 step is backed up by the same tool.
  assert.equal(verifiedSchema(rows(32), pinned), 'schema032');
  assert.throws(
    () => verifiedSchema(rows(32).concat([{ ...pinned[32], checksum: 'e'.repeat(64) }]), pinned),
    code('UNREVIEWED_SCHEMA'),
  );
});

test('schema034 (Wolt) is reviewed by the exact bytes of the edge 034 migration', async () => {
  const name = '034_edge_wolt_channel.sql';
  const bytes = await readFile(new URL('../../db/edge/migrations/' + name, import.meta.url));
  const checksum = createHash('sha256').update(bytes).digest('hex');
  assert.equal(checksum, '76c88c2aeba155e67d8538dcea9ae3cbb101e8722655be442d43f07d9ce2c01d');
  assert.deepEqual(pinned[33], { version: name, checksum, scope: 'edge' });
  assert.equal(verifiedSchema(rows(34), pinned), 'schema034');
  // A point still on 033 before the 034 step is backed up by the same tool.
  assert.equal(verifiedSchema(rows(33), pinned), 'schema033');
  assert.throws(
    () => verifiedSchema(rows(33).concat([{ ...pinned[33], checksum: 'e'.repeat(64) }]), pinned),
    code('UNREVIEWED_SCHEMA'),
  );
});

test('schema035 (staff roster) is reviewed by the exact bytes of the edge 035 migration', async () => {
  const name = '035_edge_staff_roster.sql';
  const bytes = await readFile(new URL('../../db/edge/migrations/' + name, import.meta.url));
  const checksum = createHash('sha256').update(bytes).digest('hex');
  assert.equal(checksum, 'da4bfb4db9ff5df2ecbca9019ca5c84aa416b5a2ea6d3fc499c8c451f3ce27fa');
  assert.deepEqual(pinned[34], { version: name, checksum, scope: 'edge' });
  assert.equal(verifiedSchema(rows(35), pinned), 'schema035');
  // A point still on 034 before the 035 step is backed up by the same tool.
  assert.equal(verifiedSchema(rows(34), pinned), 'schema034');
  assert.throws(
    () => verifiedSchema(rows(34).concat([{ ...pinned[34], checksum: 'e'.repeat(64) }]), pinned),
    code('UNREVIEWED_SCHEMA'),
  );
});

test('schema036 (attendance from the cash desk) is reviewed by the exact bytes of the edge 036 migration', async () => {
  const name = '036_edge_personal_shifts.sql';
  const bytes = await readFile(new URL('../../db/edge/migrations/' + name, import.meta.url));
  const checksum = createHash('sha256').update(bytes).digest('hex');
  assert.equal(checksum, 'a7e18d93be0bbce5ed99c62a096a0b641dce49b1c021f0ae03c2d86d808b06fb');
  assert.deepEqual(pinned[35], { version: name, checksum, scope: 'edge' });
  assert.equal(verifiedSchema(rows(36), pinned), 'schema036');
  // A point still on 035 before the 036 step is backed up by the same tool.
  assert.equal(verifiedSchema(rows(35), pinned), 'schema035');
  assert.throws(
    () => verifiedSchema(rows(35).concat([{ ...pinned[35], checksum: 'e'.repeat(64) }]), pinned),
    code('UNREVIEWED_SCHEMA'),
  );
});

test('schema037 (event journal) is reviewed by the exact bytes of the edge 037 migration', async () => {
  const name = '037_edge_event_journal.sql';
  const bytes = await readFile(new URL('../../db/edge/migrations/' + name, import.meta.url));
  const checksum = createHash('sha256').update(bytes).digest('hex');
  assert.equal(checksum, '40ad0cfd0c9a6a0fb4760fe08e0c80515277d9b47a971a1cfcec490e618c0965');
  assert.deepEqual(pinned[36], { version: name, checksum, scope: 'edge' });
  assert.equal(verifiedSchema(rows(37), pinned), 'schema037');
  // A point still on 036 before the 037 step is backed up by the same tool.
  assert.equal(verifiedSchema(rows(36), pinned), 'schema036');
  assert.throws(
    () => verifiedSchema(rows(36).concat([{ ...pinned[36], checksum: 'e'.repeat(64) }]), pinned),
    code('UNREVIEWED_SCHEMA'),
  );
});

test('schema038 (receipt texts) is reviewed by the exact bytes of the edge 038 migration', async () => {
  const name = '038_edge_receipt_texts.sql';
  const bytes = await readFile(new URL('../../db/edge/migrations/' + name, import.meta.url));
  const checksum = createHash('sha256').update(bytes).digest('hex');
  assert.equal(checksum, 'a9f05e72413e20ae3c5eff696f9664b8af3509fc17637101fdcef62049886cbe');
  assert.deepEqual(pinned[37], { version: name, checksum, scope: 'edge' });
  assert.equal(verifiedSchema(rows(38), pinned), 'schema038');
  // A point still on 037 before the 038 step is backed up by the same tool.
  assert.equal(verifiedSchema(rows(37), pinned), 'schema037');
  assert.throws(
    () => verifiedSchema(rows(37).concat([{ ...pinned[37], checksum: 'e'.repeat(64) }]), pinned),
    code('UNREVIEWED_SCHEMA'),
  );
});
