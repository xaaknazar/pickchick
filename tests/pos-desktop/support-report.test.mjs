// «Собрать отчёт для поддержки» (iiko item 8, apps/pos-desktop/support-report.mjs): one zip on the
// desktop, collected by an elevated script that gets only checked values and never packs secrets.
// The script itself runs on a real point core in the Windows CI (point-server-install.yml).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { setImmediate } from 'node:timers';
import { pathToFileURL } from 'node:url';
import { desktopFile } from './support.mjs';

const {
  SUPPORT_MESSAGES,
  SUPPORT_RESULT_FORMAT,
  createSupportReport,
  parseSupportResult,
  reportName,
  supportScript,
} = await import(pathToFileURL(desktopFile('support-report.mjs')).href);
const { encodeCommand } = await import(pathToFileURL(desktopFile('point-kit.mjs')).href);

const output = 'C:\\Users\\kassa\\Desktop\\PickChick-support-20261204-010203.zip';
const result = 'C:\\Users\\kassa\\AppData\\Roaming\\PickChickPOS\\support\\support-result.json';

test('the report is named by the local time on the desktop', () => {
  assert.equal(reportName(new Date(2026, 11, 4, 1, 2, 3)), 'PickChick-support-20261204-010203.zip');
});

test('the elevated script: ASCII, fits one command line, only checked values inside', () => {
  const script = supportScript({ output, result, version: '0.6.14' });
  assert.ok(
    ![...script].some((c) => c.charCodeAt(0) > 127),
    'Windows PowerShell 5.1 reads it as ASCII',
  );
  assert.ok(encodeCommand(script).length < 30000);
  assert.ok(script.includes(`$Output = '${output}'`));
  assert.ok(script.includes(`$Result = '${result}'`));
  assert.ok(script.includes(`'${SUPPORT_RESULT_FORMAT}'`));
  // Secrets: masked text and skipped folders and file kinds.
  assert.match(script, /function Hide-Secrets/);
  for (const part of ['private', 'claim', 'env', 'key', 'pem', 'xml', 'identity', 'pgpass'])
    assert.ok(script.includes(part), part);
  for (const bad of [
    { output: 'relative.zip', result, version: '1' },
    { output: "C:\\x'; Remove-Item C:\\ -Recurse; '.zip", result, version: '1' },
    { output: 'C:\\x\\report.txt', result, version: '1' },
    { output, result: 'C:\\x\\$env.json', version: '1' },
    { output, result, version: "1'; calc; '" },
  ])
    assert.throws(() => supportScript(bad), /SUPPORT_INVALID/);
});

test('the masking patterns of the script hide tokens, passwords, keys and connection strings', () => {
  // The .NET patterns of Hide-Secrets also run as JavaScript patterns: check them here.
  const script = supportScript({ output, result, version: '0.6.14' });
  const block = script.slice(script.indexOf('function Hide-Secrets'), script.indexOf('return $t'));
  const steps = [
    ...block.matchAll(/\[regex\]::Replace\(\$\w+, '((?:[^']|'')+)', '([^']*)'\)/g),
  ].map(([, pattern, replacement]) => {
    let source = pattern.replaceAll("''", "'");
    const flags = source.startsWith('(?i)') ? 'gi' : 'g';
    source = source.replace(/^\(\?i\)/, '');
    return [new RegExp(source, flags), replacement];
  });
  assert.equal(steps.length, 6);
  const hide = (text) => steps.reduce((t, [re, to]) => t.replace(re, to), text);
  const token = 'ab'.repeat(32);
  const masked = hide(
    [
      `Authorization: Bearer ${token}`,
      'DATABASE_URL=postgres://pickchick_edge:S3cret-Pass@127.0.0.1:5432/edge',
      'password=hunter2hunter2 next',
      '{"token":"abc.def.ghi"}',
      `desk code ${'cd'.repeat(16)} expired`,
      '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----',
      'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq4dQ8xW2fVt9Tq7kz3rRZp0wQ1b2c3d4e5f6g7h8i9 pickchick',
      'edge ready on 127.0.0.1:3101 branch 6f1c2d3e-4b5a-4c6d-8e7f-0a1b2c3d4e5f',
    ].join('\n'),
  );
  for (const secret of [
    token,
    'S3cret-Pass',
    'hunter2hunter2',
    'abc.def.ghi',
    'cd'.repeat(16),
    'b3BlbnNzaC1rZXktdjEAAAAA',
    'AAAAC3NzaC1lZDI1NTE5AAAAIGq4dQ8xW2fVt9Tq7kz3rRZp0wQ1b2c3d4e5f6g7h8i9',
  ])
    assert.ok(!masked.includes(secret), secret);
  // What support needs stays readable.
  assert.match(
    masked,
    /edge ready on 127\.0\.0\.1:3101 branch 6f1c2d3e-4b5a-4c6d-8e7f-0a1b2c3d4e5f/,
  );
  assert.match(masked, /postgres:\/\/\*\*\*@127\.0\.0\.1:5432\/edge/);
});

test('result file: only a finished report of this format counts', () => {
  const line = (value) => JSON.stringify({ format: SUPPORT_RESULT_FORMAT, ...value });
  assert.deepEqual(parseSupportResult(line({ state: 'done', bytes: 1234, files: 9 })), {
    state: 'done',
    bytes: 1234,
  });
  assert.deepEqual(parseSupportResult('\uFEFF' + line({ state: 'failed', code: 'FAILED' })), {
    state: 'failed',
  });
  assert.equal(parseSupportResult(line({ state: 'done', bytes: 0 })), null);
  assert.equal(parseSupportResult(JSON.stringify({ state: 'done', bytes: 5 })), null);
  assert.equal(parseSupportResult('{"format":'), null);
});

function harness({ exit = 0, answer = { state: 'done', bytes: 4096 } } = {}) {
  const files = new Map();
  const calls = { elevate: [], removed: [], dirs: [] };
  let clock = 0;
  const report = createSupportReport({
    desktop: 'C:\\Users\\kassa\\Desktop',
    staging: 'C:\\Users\\kassa\\AppData\\Roaming\\PickChickPOS\\support',
    version: '0.6.14',
    elevate: async (args) => {
      calls.elevate.push(args);
      if (exit === 0 && answer)
        files.set(result, JSON.stringify({ format: SUPPORT_RESULT_FORMAT, ...answer }));
      return exit;
    },
    readText: async (path) => {
      if (!files.has(path)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return files.get(path);
    },
    remove: async (path) => {
      calls.removed.push(path);
      files.delete(path);
    },
    makeDirectory: async (path) => calls.dirs.push(path),
    now: () => clock,
    date: () => new Date(2026, 11, 4, 1, 2, 3),
    sleep: async (ms) => {
      clock += ms;
    },
  });
  return { report, calls, files };
}

test('collect: one prompt, the zip on the desktop; refused, failed and slow runs say so', async () => {
  const ok = harness();
  assert.deepEqual(await ok.report.collect(), { ok: true, file: output, bytes: 4096 });
  assert.equal(ok.calls.elevate.length, 1);
  assert.deepEqual(ok.calls.removed, [result], 'an old result never counts');
  assert.ok(ok.calls.elevate[0].some((arg) => arg.includes('-Verb RunAs')));

  const refused = await harness({ exit: 1 }).report.collect();
  assert.deepEqual(refused, {
    ok: false,
    code: 'PERMISSION',
    message: SUPPORT_MESSAGES.PERMISSION,
  });
  const failed = await harness({ answer: { state: 'failed', code: 'FAILED' } }).report.collect();
  assert.equal(failed.code, 'FAILED');
  const silent = await harness({ answer: null }).report.collect();
  assert.equal(silent.code, 'FAILED', 'gives up after ten minutes');
  for (const text of Object.values(SUPPORT_MESSAGES)) assert.doesNotMatch(text, /тест|TEST/i);
});

test('collect: one report at a time', async () => {
  let release;
  const slow = createSupportReport({
    desktop: 'C:\\Users\\kassa\\Desktop',
    staging: 'C:\\Users\\kassa\\AppData\\Roaming\\PickChickPOS\\support',
    version: '0.6.14',
    elevate: () => new Promise((resolve) => (release = resolve)),
    readText: async () =>
      JSON.stringify({ format: SUPPORT_RESULT_FORMAT, state: 'done', bytes: 1 }),
    remove: async () => {},
    makeDirectory: async () => {},
  });
  const first = slow.collect();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(await slow.collect(), {
    ok: false,
    code: 'BUSY',
    message: SUPPORT_MESSAGES.BUSY,
  });
  release(0);
  assert.equal((await first).ok, true);
  assert.equal(slow.running, false);
});

test('the register reaches it from the lock screen through its own channel', async () => {
  const preload = await readFile(desktopFile('preload.cjs'), 'utf8');
  assert.match(preload, /pickchickPosSupport/);
  assert.match(preload, /pickchick-pos:support-v1', 'collect'/);
  const main = await readFile(desktopFile('main.mjs'), 'utf8');
  assert.match(main, /ipcMain\.handle\('pickchick-pos:support-v1'/);
  assert.match(main, /\['collect', 'show'\]\.includes\(operation\)/);
  const builder = await readFile(desktopFile('electron-builder.yml'), 'utf8');
  assert.match(builder, /^\s*- support-report\.mjs$/m);
  const template = await readFile(desktopFile('../pos/src/v2/template.html'), 'utf8');
  assert.match(template, /onClick="\{\{ supportTap \}\}"/);
  const app = await readFile(desktopFile('../pos/src/v2/app.js'), 'utf8');
  assert.match(app, /Собрать отчёт для поддержки/);
});
