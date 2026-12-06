// «Установить основную кассу», the install from the register (apps/pos-desktop/point-kit.mjs):
// only checked files run, the elevated script gets only checked values, the code never leaves
// the staging file, and this desk links to its own server once the server hands it the code.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ReadableStream } from 'node:stream/web';
import test from 'node:test';
import { setImmediate } from 'node:timers';
import { pathToFileURL } from 'node:url';
import { TextEncoder } from 'node:util';
import { desktopFile } from './support.mjs';

const kitModule = await import(pathToFileURL(desktopFile('point-kit.mjs')).href);
const {
  DESK_FILE,
  PINNED,
  VC_RUNTIME,
  POINT_KIT_MESSAGES,
  STATUS_FILE,
  bootstrapScript,
  createPointInstall,
  downloadVerified,
  downloadText,
  DOWNLOAD_ATTEMPTS,
  elevationArguments,
  encodeCommand,
  kitFiles,
  parseDeskFile,
  parseKitManifest,
  parseStatus,
  parseWhoami,
  psQuote,
  readKitManifest,
  resumableInstall,
} = kitModule;

const commit = 'abcdef0'.padEnd(40, '1');
const sha = (text) => createHash('sha256').update(text).digest('hex');
const manifest = (over = {}) => ({
  format: 'pickchick-point-kit-v1',
  source_commit: commit,
  runtime: { file: 'point-runtime-abcdef0.zip', sha256: 'a'.repeat(64), bytes: 50_000_000 },
  scripts: { file: 'point-scripts-abcdef0.zip', sha256: 'b'.repeat(64), bytes: 400_000 },
  ...over,
});
const branchId = '11111111-1111-4111-8111-111111111111';
const origin = 'https://api.pickchick.kz';
const kitDirectory = join('resources', 'point-kit');
const sid = 'S-1-5-21-1004336348-1177238915-682003330-1001';
const staging = 'C:\\Users\\Kassa\\AppData\\Roaming\\PickChickPOS\\point-kit';

test('the kit manifest names this release only; anything else is refused', () => {
  const kit = parseKitManifest(manifest());
  assert.equal(kit.sourceCommit, commit);
  assert.equal(kit.runtime.file, 'point-runtime-abcdef0.zip');
  for (const broken of [
    manifest({ format: 'v2' }),
    manifest({ source_commit: 'abc' }),
    manifest({ runtime: { ...manifest().runtime, file: 'point-runtime-0000000.zip' } }),
    manifest({ scripts: { ...manifest().scripts, file: '../point-scripts-abcdef0.zip' } }),
    manifest({ scripts: { ...manifest().scripts, sha256: 'B'.repeat(64) } }),
    manifest({ scripts: { ...manifest().scripts, bytes: 9 * 1024 * 1024 } }),
    manifest({ extra: true }),
    { ...manifest(), runtime: undefined },
    null,
    [],
  ])
    assert.throws(() => parseKitManifest(broken), /POINT_KIT_INVALID/);
  // The runtime and scripts come with this build; publishers' files from the pins of
  // install-point-server.ps1.
  const files = kitFiles(kit, kitDirectory, () => false);
  assert.deepEqual(
    files.map((f) => f.path ?? f.url),
    [
      join(kitDirectory, 'point-runtime-abcdef0.zip'),
      join(kitDirectory, 'point-scripts-abcdef0.zip'),
      PINNED.node.url,
      PINNED.postgres.url,
      PINNED.winsw.url,
      VC_RUNTIME.url,
    ],
  );
  // The «PickChick Server» installer carries them all: nothing is downloaded.
  const bundled = kitFiles(kit, kitDirectory, () => true);
  assert.ok(bundled.every((f) => f.path && !f.url));
  assert.deepEqual(
    bundled.slice(2).map((f) => [f.name, f.sha256]),
    [...Object.values(PINNED), VC_RUNTIME].map((p) => [p.file, p.sha256]),
  );
  // The pinned Microsoft address carries the SHA-256 of its file.
  assert.ok(VC_RUNTIME.url.toLowerCase().includes(`/${VC_RUNTIME.sha256}/`));
});

test('the kit manifest of this build: missing and broken files are told apart', async () => {
  const read = (text) => async () => Buffer.from(text);
  const kit = await readKitManifest({
    readBytes: read(JSON.stringify(manifest())),
    directory: '.',
  });
  assert.equal(kit.sourceCommit, commit);
  await assert.rejects(
    readKitManifest({
      readBytes: async () => {
        throw new Error('ENOENT');
      },
      directory: '.',
    }),
    /POINT_KIT_MISSING/,
  );
  await assert.rejects(
    readKitManifest({ readBytes: read('{'), directory: '.' }),
    /POINT_KIT_INVALID/,
  );
  await assert.rejects(
    readKitManifest({ readBytes: read(' '.repeat(5000)), directory: '.' }),
    /POINT_KIT_INVALID/,
  );
});

test('the core installer pins the same publishers files', async () => {
  const core = await readFile(desktopFile('../../infra/windows/install-point-server.ps1'), 'utf8');
  for (const pin of Object.values(PINNED)) assert.ok(core.includes(`'${pin.sha256}'`), pin.file);
});

test('the elevated bootstrap: quoted checked values, no code, fits one command line', () => {
  const kit = parseKitManifest(manifest());
  const script = bootstrapScript({
    kit,
    staging: "C:\\Users\\O'Brien\\AppData\\Roaming\\PickChickPOS\\point-kit",
    branchId,
    origin,
    sid,
  });
  assert.ok(
    script.includes("Staging='C:\\Users\\O''Brien\\AppData\\Roaming\\PickChickPOS\\point-kit'"),
  );
  assert.ok(script.includes(`Branch='${branchId}'`));
  assert.ok(script.includes(`PostgresSha='${PINNED.postgres.sha256}'`));
  assert.ok(script.includes("'-MenuWaitMinutes', '0'"), 'the desk links before the kitchen waits');
  assert.ok(script.includes("'-KitchenOnly'"));
  // Copies of the database (owner 06.12.2026): after the desk code, before the kitchen waits for
  // its menu, and a failure there is recorded without stopping the install.
  const backup = script.indexOf("Invoke-Phase 'install-point-backup'");
  assert.ok(backup > script.indexOf("Write-Status 'desk_ready'"));
  assert.ok(backup < script.indexOf("'-KitchenOnly'"));
  assert.ok(script.includes("step = 'backup_missing'"));
  // A clean Windows gets the Visual C++ runtime PostgreSQL needs, only if signed by Microsoft.
  assert.ok(script.includes(`VcRedistSha='${VC_RUNTIME.sha256}'`));
  assert.ok(script.includes("'WinSw', 'VcRedist')"));
  assert.ok(script.includes('Get-AuthenticodeSignature'));
  assert.ok(script.includes("'/install', '/quiet', '/norestart'"));
  // After the kitchen phase the archives go, here and in the download folder, and older kits;
  // the current kit folder (scripts, phase logs) stays and a failure there is not a failed install.
  const cleanup = script.indexOf("phase = 'cleanup'");
  assert.ok(cleanup > script.indexOf("'-KitchenOnly'"));
  assert.ok(cleanup < script.indexOf("Write-Status 'done'"));
  assert.ok(script.includes("Where-Object { $_.Name -cne ('kit-' + $short) }"));
  assert.ok(script.includes('(Join-Path $P.Staging $P[$key])'));
  assert.equal(script.match(/\$p\s*=/gi).length, 1, 'the plan $P is never overwritten');
  assert.ok(/^[\t\n -~]*$/.test(script), 'ASCII, as every Windows script');
  assert.doesNotMatch(script, /K7M2Q9XRTP|-Code\b/);
  const encoded = encodeCommand(script);
  assert.equal(Buffer.from(encoded, 'base64').toString('utf16le'), script);
  const args = elevationArguments(encoded);
  assert.ok(args.at(-1).startsWith('Start-Process -FilePath powershell.exe -Verb RunAs'));
  assert.ok(args.at(-1).endsWith(`'-EncodedCommand','${encoded}'`));
  assert.ok(args.join(' ').length < 32000);
  for (const bad of [
    { branchId: 'x' },
    { origin: 'http://api.pickchick.kz' },
    { sid: 'S-1-5-18' },
    { staging: 'relative\\dir' },
    { staging: 'C:\\a\\..\\b' },
    { kit: { ...kit, sourceCommit: 'abc' } },
  ])
    assert.throws(
      () => bootstrapScript({ kit, staging, branchId, origin, sid, ...bad }),
      /POINT_KIT_INVALID/,
    );
  assert.equal(psQuote('a\u2019b'), "'a\u2019\u2019b'");
  assert.throws(() => psQuote('a\nb'));
  assert.throws(() => elevationArguments("x' ; calc"));
});

test('whoami, status lines and the desk file are read strictly', () => {
  assert.equal(parseWhoami(`"kassa-pc\\kassa","${sid}"\r\n`), sid);
  assert.throws(() => parseWhoami('"nt authority\\system","S-1-5-18"'), /POINT_KIT_USER/);
  assert.deepEqual(
    parseStatus('{"state":"elevated","at":"x"}\n{bad\n\n{"state":"step","step":"claimed"}\r\n').map(
      (l) => l.state,
    ),
    ['elevated', 'step'],
  );
  const code = 'abcd-abcd-abcd-abcd-abcd-abcd-abcd-abcd';
  assert.equal(
    parseDeskFile(JSON.stringify({ code, expires_at: '2099-01-01T00:00:00Z' })).code,
    code,
  );
  assert.equal(parseDeskFile(JSON.stringify({ code: 'K7M2Q9XRTP', expires_at: 'x' })), null);
  assert.equal(parseDeskFile('nope'), null);
});

test('download: kept when already checked, refused on a wrong hash or an oversized body', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'point-kit-'));
  try {
    const body = 'kit file';
    const file = { name: 'a.zip', url: 'https://x/a.zip', sha256: sha(body), maxBytes: 100 };
    let calls = 0;
    const fetch = async (url) => {
      calls++;
      const response = new Response(body, { status: 200 });
      Object.defineProperty(response, 'url', { value: url });
      return response;
    };
    const path = await downloadVerified({ fetch, file, directory });
    assert.equal(await readFile(path, 'utf8'), body);
    await downloadVerified({ fetch, file, directory });
    assert.equal(calls, 1, 'a checked file is not fetched again');
    await assert.rejects(
      downloadVerified({
        fetch,
        file: { ...file, name: 'b.zip', sha256: 'c'.repeat(64) },
        directory,
      }),
      /POINT_KIT_INVALID/,
    );
    await assert.rejects(
      downloadVerified({ fetch, file: { ...file, name: 'c.zip', maxBytes: 3 }, directory }),
      /POINT_KIT_INVALID/,
    );
    let pauses = 0;
    await assert.rejects(
      downloadVerified({
        fetch: async () => new Response('', { status: 404 }),
        file: { ...file, name: 'd.zip' },
        directory,
        sleep: async () => {
          pauses++;
        },
      }),
      /POINT_KIT_OFFLINE/,
    );
    assert.equal(pauses, DOWNLOAD_ATTEMPTS - 1, 'a failing link is tried again before OFFLINE');
    // A file of this build is copied and checked the same way; an absent one is "missing".
    const local = join(directory, 'source.zip');
    await writeFile(local, body);
    const copied = await downloadVerified({
      file: { name: 'e.zip', path: local, sha256: sha(body), maxBytes: 100 },
      directory,
    });
    assert.equal(await readFile(copied, 'utf8'), body);
    await assert.rejects(
      downloadVerified({
        file: {
          name: 'f.zip',
          path: join(directory, 'absent.zip'),
          sha256: sha(body),
          maxBytes: 100,
        },
        directory,
      }),
      /POINT_KIT_MISSING/,
    );
    await assert.rejects(
      downloadVerified({
        file: { name: 'g.zip', path: local, sha256: 'c'.repeat(64), maxBytes: 100 },
        directory,
      }),
      /POINT_KIT_INVALID/,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('download: Electron net.fetch answers with an empty url, and that is not offline', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'point-kit-'));
  try {
    const body = 'kit file';
    const file = { name: 'a.zip', url: 'https://x/a.zip', sha256: sha(body), maxBytes: 100 };
    // new Response() has url '' exactly like Electron 44 net.fetch (checked on 44.2.0).
    const path = await downloadVerified({ fetch: async () => new Response(body), file, directory });
    assert.equal(await readFile(path, 'utf8'), body);
    const plain = Object.defineProperty(new Response(body), 'url', { value: 'http://x/a.zip' });
    await assert.rejects(
      downloadVerified({
        fetch: async () => plain,
        file: { ...file, name: 'b.zip' },
        directory,
        sleep: async () => {},
      }),
      /POINT_KIT_OFFLINE/,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('download: a dropped link resumes from the same byte with Range', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'point-kit-'));
  try {
    const body = 'abcdefghijklmnopqrstuvwxyz'.repeat(40);
    const file = { name: 'pg.zip', url: 'https://x/pg.zip', sha256: sha(body), maxBytes: 10_000 };
    const ranges = [];
    let calls = 0;
    const fetch = async (_url, init) => {
      calls++;
      const range = init?.headers?.Range;
      ranges.push(range ?? null);
      if (calls === 1) {
        // 300 bytes, then the Wi-Fi drops.
        let pulls = 0;
        const stream = new ReadableStream({
          pull(controller) {
            if (pulls++ === 0) controller.enqueue(new TextEncoder().encode(body.slice(0, 300)));
            else controller.error(new Error('reset'));
          },
        });
        return new Response(stream, { status: 200 });
      }
      if (calls === 2) throw new TypeError('fetch failed');
      const from = Number(/^bytes=(\d+)-$/.exec(range)[1]);
      return new Response(body.slice(from), {
        status: 206,
        headers: { 'content-range': `bytes ${from}-${body.length - 1}/${body.length}` },
      });
    };
    const seen = [];
    const path = await downloadVerified({
      fetch,
      file,
      directory,
      sleep: async () => {},
      progress: (p) => seen.push(p),
    });
    assert.equal(await readFile(path, 'utf8'), body);
    assert.deepEqual(ranges, [null, 'bytes=300-', 'bytes=300-']);
    assert.deepEqual(
      seen.filter((p) => p.retry).map((p) => [p.retry, p.bytes]),
      [
        [1, 300],
        [2, 300],
      ],
    );
    // A server that ignores Range sends the whole file again: the part starts over.
    const again = { ...file, name: 'pg2.zip' };
    await writeFile(join(directory, 'pg2.zip.part'), body.slice(0, 100));
    const whole = await downloadVerified({
      fetch: async () => new Response(body, { status: 200 }),
      file: again,
      directory,
    });
    assert.equal(await readFile(whole, 'utf8'), body);
    // A resumed part that does not add up is fetched once more from the start.
    const bad = { ...file, name: 'pg3.zip' };
    await writeFile(join(directory, 'pg3.zip.part'), 'X'.repeat(100));
    const starts = [];
    const fixed = await downloadVerified({
      fetch: async (_url, init) => {
        const range = init?.headers?.Range;
        starts.push(range ?? null);
        if (!range) return new Response(body, { status: 200 });
        return new Response(body.slice(100), {
          status: 206,
          headers: { 'content-range': `bytes 100-${body.length - 1}/${body.length}` },
        });
      },
      file: bad,
      directory,
    });
    assert.equal(await readFile(fixed, 'utf8'), body);
    assert.deepEqual(starts, ['bytes=100-', null]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('download: the register line shows the file, megabytes and a resumed link', () => {
  assert.equal(downloadText({ file: 3, files: 5 }), 'Готовим файлы сервера… 3 из 5');
  assert.equal(
    downloadText({ file: 4, files: 5, mb: 120 }),
    'Готовим файлы сервера… 4 из 5, 120 МБ',
  );
  assert.equal(
    downloadText({ file: 4, files: 5, mb: 120, retry: 2 }),
    'Готовим файлы сервера… 4 из 5, 120 МБ. Связь прервалась, докачиваем с того же места…',
  );
});

/** A whole install with fakes: the bootstrap's status lines appear as the clock moves. */
async function runInstall({ lines, desk, linkFailures = 0, elevateCode = 0, resume = false }) {
  const directory = await mkdtemp(join(tmpdir(), 'point-kit-'));
  let clock = Date.parse('2026-12-02T20:00:00Z');
  const at = (offset) => new Date(clock + offset).toISOString();
  const files = { [STATUS_FILE]: '', [DESK_FILE]: desk };
  const linked = [];
  let elevated = null;
  const removed = [];
  const written = [];
  const job = createPointInstall({
    fetch: async () => {
      throw new Error('no network in this test');
    },
    kitDirectory,
    readBytes: async () => Buffer.from(JSON.stringify(manifest())),
    origin,
    staging,
    makeDirectory: async () => {},
    writeCode: async (path, code) => {
      written.push([path, code]);
    },
    whoami: async () => `"kassa-pc\\kassa","${sid}"`,
    elevate: async (args) => {
      elevated = args;
      return elevateCode;
    },
    link: async (code) => {
      if (linked.length < linkFailures) {
        linked.push('fail');
        throw Object.assign(new Error('NOT_FOUND'), { retryAfter: 0 });
      }
      linked.push(code);
    },
    download: async ({ file }) => join(directory, file.name),
    readText: async (path) => {
      if (files[path] === undefined) throw new Error('ENOENT');
      return files[path];
    },
    remove: async (path) => {
      removed.push(path);
    },
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
      const next = lines.shift();
      if (next) files[STATUS_FILE] += JSON.stringify({ at: at(0), ...next }) + '\n';
    },
    permissionMs: 60_000,
  });
  if (resume) {
    assert.equal(job.resume(), true);
    assert.equal(job.resume(), false, 'one install at a time');
  } else {
    assert.equal(job.start('K7M2Q9XRTP', branchId), true);
    assert.equal(job.start('K7M2Q9XRTP', branchId), false, 'one install at a time');
  }
  for (let i = 0; i < 400 && !['linked', 'failed'].includes(job.status().phase); i++)
    await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  await rm(directory, { recursive: true, force: true });
  return { status: job.status(), linked, elevated, removed, written };
}

test('install: download, one permission, the server phases, then this desk links by its code', async () => {
  const deskCode = 'abcd-abcd-abcd-abcd-abcd-abcd-abcd-abcd';
  const result = await runInstall({
    lines: [
      { state: 'elevated' },
      { state: 'checked' },
      { state: 'step', phase: 'install-point-services', step: 'claimed' },
      { state: 'core_ready' },
      { state: 'services_ready' },
      { state: 'desk_ready' },
    ],
    desk: JSON.stringify({ code: deskCode, expires_at: '2099-01-01T00:00:00Z' }),
    linkFailures: 2,
  });
  assert.equal(result.status.phase, 'linked');
  assert.deepEqual(result.linked, ['fail', 'fail', deskCode], 'retries until the server knows it');
  assert.ok(result.elevated.at(-1).includes('-EncodedCommand'));
  const script = Buffer.from(
    /'-EncodedCommand','([^']+)'/.exec(result.elevated.at(-1))[1],
    'base64',
  ).toString('utf16le');
  assert.doesNotMatch(script, /K7M2Q9XRTP/, 'the code is never on a command line');
  assert.ok(result.removed.includes(DESK_FILE));
  assert.ok(
    result.removed.some((p) => p.endsWith('code.txt')),
    'the staged code is removed',
  );
});

test('install: a refused permission, a failed claim and a missing desk code are told plainly', async () => {
  const refused = await runInstall({ lines: [], desk: undefined, elevateCode: 1 });
  assert.equal(refused.status.phase, 'failed');
  assert.equal(refused.status.message, POINT_KIT_MESSAGES.PERMISSION);
  const silent = await runInstall({ lines: [], desk: undefined });
  assert.equal(silent.status.message, POINT_KIT_MESSAGES.PERMISSION, 'no answer from Windows');
  const claim = await runInstall({
    lines: [{ state: 'elevated' }, { state: 'failed', code: 'CLAIM_INVALID_CODE' }],
    desk: undefined,
  });
  assert.equal(claim.status.message, POINT_KIT_MESSAGES.CLAIM_INVALID_CODE);
  const noDesk = await runInstall({
    lines: [{ state: 'elevated' }, { state: 'desk_missing' }],
    desk: undefined,
  });
  assert.equal(noDesk.status.message, POINT_KIT_MESSAGES.DESK);
  const odd = await runInstall({
    lines: [{ state: 'elevated' }, { state: 'failed', code: 'SOMETHING_ELSE' }],
    desk: undefined,
  });
  // An unknown code of the bootstrap is shown for support.
  assert.equal(odd.status.message, `${POINT_KIT_MESSAGES.FAILED} Код: SOMETHING_ELSE.`);
  const core = await runInstall({
    lines: [{ state: 'elevated' }, { state: 'failed', code: 'INSTALL_POINT_SERVER_FAILED' }],
    desk: undefined,
  });
  assert.equal(core.status.code, 'INSTALL_POINT_SERVER_FAILED');
  assert.match(core.status.message, /базу данных и сервер точки/);
});

test('the register ships the install module and asks main for progress on its channel', async () => {
  const builder = await readFile(desktopFile('electron-builder.yml'), 'utf8');
  assert.match(builder, /^\s*- point-kit\.mjs$/m);
  // The kit of the same commit travels inside the installer (windows-pos.yml lays it out).
  assert.match(builder, /from: build\/point-kit\r?\n\s+to: point-kit/);
  const preload = await readFile(desktopFile('preload.cjs'), 'utf8');
  assert.match(preload, /operation: 'status'/);
  const view = await readFile(desktopFile('../pos/src/v2/install-view.js'), 'utf8');
  assert.match(view, /api\.status\(\)/);
  for (const text of Object.values(kitModule.POINT_KIT_STEPS).concat(
    Object.values(POINT_KIT_MESSAGES),
  ))
    assert.doesNotMatch(text, /тест|test/i);
});

test('an install that stopped after its claim goes on without a code, from the same kit', async () => {
  const line = (value) => JSON.stringify({ at: '2026-12-03T17:19:00Z', ...value });
  const text = (...values) => values.map(line).join('\n') + '\n';
  const elevated = { state: 'elevated', commit: 'abcdef0' };
  const claimed = { state: 'step', phase: 'install-point-services', step: 'claimed' };
  const failed = { state: 'failed', code: 'INSTALL_POINT_SERVICES_FAILED' };
  assert.equal(resumableInstall(text(elevated, claimed, failed), 'abcdef0'), true);
  // Another kit (the register was updated): its own core would be installed; not offered.
  assert.equal(resumableInstall(text(elevated, claimed, failed), '1234567'), false);
  assert.equal(resumableInstall(text(elevated, failed), 'abcdef0'), false, 'not claimed: a code');
  assert.equal(
    resumableInstall(text(elevated, claimed, failed, elevated, { state: 'done' }), 'abcdef0'),
    false,
  );
  assert.equal(resumableInstall(text(elevated, claimed, failed, elevated), 'abcdef0'), false);
  assert.equal(resumableInstall('', 'abcdef0'), false);

  const kit = parseKitManifest(manifest());
  const script = bootstrapScript({ kit, staging, branchId: null, origin, sid, resume: true });
  assert.ok(script.includes("Branch=''"));
  assert.ok(script.includes("throw 'RESUME_NO_CORE'"), 'no core: never installed without a point');
  assert.ok(script.includes("$phase += @('-CodeFile', $codeFile)"), 'a code only when staged');
  assert.ok(/^[\t\n -~]*$/.test(script));
  assert.throws(
    () => bootstrapScript({ kit, staging, branchId, origin, sid, resume: true }),
    /POINT_KIT_INVALID/,
  );
  assert.throws(
    () => bootstrapScript({ kit, staging, branchId: null, origin, sid }),
    /POINT_KIT_INVALID/,
  );

  const result = await runInstall({
    resume: true,
    lines: [
      { state: 'elevated' },
      { state: 'checked' },
      { state: 'core_ready' },
      { state: 'step', phase: 'install-point-services', step: 'resume' },
      { state: 'services_ready' },
      { state: 'desk_ready' },
    ],
    desk: JSON.stringify({
      code: 'abcd-abcd-abcd-abcd-abcd-abcd-abcd-abcd',
      expires_at: '2099-01-01T00:00:00Z',
    }),
  });
  assert.equal(result.status.phase, 'linked');
  assert.deepEqual(result.written, [], 'no code is written');
  assert.equal(POINT_KIT_MESSAGES.RESUME_NO_CORE.includes('новый код'), true);
});
