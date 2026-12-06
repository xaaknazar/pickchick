/**
 * «Установить основную кассу», the install itself (owner 02.12.2026: the owner types the code,
 * everything else sets itself up). Main only. Steps:
 *
 *   1. the point kit of this build: `resources/point-kit/point-kit.json` (runtime and installer
 *      scripts of the same commit, both by SHA-256, packed in by the Windows POS workflow), plus
 *      Node, PostgreSQL and WinSW from their publishers at the versions the core installer pins
 *      (same SHA-256 as install-point-server.ps1); every file is copied or downloaded into the
 *      desk's own folder and checked before anything runs;
 *   2. one Windows permission prompt: an elevated Windows PowerShell runs the bootstrap below,
 *      passed whole as -EncodedCommand, so nothing from a user-writable folder runs elevated
 *      unchecked. The bootstrap copies the files into an administrators-only folder, checks every
 *      SHA-256 again, unpacks the scripts and runs install-point-server.ps1 (core) and
 *      install-point-services.ps1 (claim with the code, services, LAN gateway), then hands this
 *      desk the «Касса 1» code of the claim in a file only this Windows user may read;
 *   3. main links this desk to its own server over 127.0.0.1 (lan-pairing.mjs linkDesk), while the
 *      bootstrap waits for the first back-office menu and sets up the kitchen (-KitchenOnly).
 *
 * Progress is one JSON object per line in C:\ProgramData\PickChickPointKit\out\status.jsonl. The
 * code is never logged, printed or put on a command line.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { join, win32 } from 'node:path';
import { TextDecoder } from 'node:util';

export const KIT_FORMAT = 'pickchick-point-kit-v1';
export const MAX_KIT_MANIFEST_BYTES = 4096;
/** The publishers' files the core installer pins by default (install-point-server.ps1). */
export const PINNED = Object.freeze({
  node: Object.freeze({
    url: 'https://nodejs.org/dist/v24.21.0/node-v24.21.0-win-x64.zip',
    file: 'node-v24.21.0-win-x64.zip',
    sha256: '158f7685b44de51f6c0df1d153526cbcd3e1bc739a8dfc607721cef75de9e541',
    maxBytes: 120 * 1024 * 1024,
  }),
  postgres: Object.freeze({
    url: 'https://get.enterprisedb.com/postgresql/postgresql-18.6-3-windows-x64-binaries.zip',
    file: 'postgresql-18.6-3-windows-x64-binaries.zip',
    sha256: '59f8ce701c63c2ed623c665a5e51b3ef6f2e37ccf837b68ffeed0742d0ae6abd',
    maxBytes: 800 * 1024 * 1024,
  }),
  winsw: Object.freeze({
    url: 'https://github.com/winsw/winsw/releases/download/v2.12.0/WinSW.NET461.exe',
    file: 'WinSW.NET461.exe',
    sha256: 'b5066b7bbdfba1293e5d15cda3caaea88fbeab35bd5b38c41c913d492aadfc4f',
    maxBytes: 8 * 1024 * 1024,
  }),
});
/**
 * The Microsoft Visual C++ x64 runtime: PostgreSQL's Windows binaries do not start without it
 * (0xC0000135 on the first point cashier, infra/windows/native-foundation-stage1.md). Pinned by
 * the versioned download address and its SHA-256 (the address carries it); the elevated bootstrap
 * also requires a valid Microsoft Authenticode signature and runs it only when a DLL is missing.
 */
export const VC_RUNTIME = Object.freeze({
  url: 'https://download.visualstudio.microsoft.com/download/pr/e9604e21-4b79-4096-a4b3-1b63d4b55b4d/CC0FF0EB1DC3F5188AE6300FAEF32BF5BEEBA4BDD6E8E445A9184072096B713B/VC_redist.x64.exe',
  file: 'VC_redist.x64.exe',
  sha256: 'cc0ff0eb1dc3f5188ae6300faef32bf5beeba4bdd6e8e445a9184072096b713b',
  maxBytes: 40 * 1024 * 1024,
});
const MAX_RUNTIME_BYTES = 400 * 1024 * 1024;
const MAX_SCRIPTS_BYTES = 8 * 1024 * 1024;
const HEX64 = /^[a-f0-9]{64}$/;
const COMMIT = /^[a-f0-9]{40}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ORIGIN = /^https:\/\/[a-z0-9.-]+$/;
const SID = /^S-1-5-21(-\d{1,10}){4}$/;
const DESK_CODE = /^([0-9a-f]{4}-){7}[0-9a-f]{4}$/;
/** Where the elevated bootstrap keeps the kit and its progress (not under PickChick itself). */
export const KIT_ROOT = 'C:\\ProgramData\\PickChickPointKit';
export const STATUS_FILE = KIT_ROOT + '\\out\\status.jsonl';
export const DESK_FILE = KIT_ROOT + '\\out\\desk.json';

/** The kit manifest of this build; throws POINT_KIT_INVALID on any other shape. */
export function parseKitManifest(raw) {
  const fail = () => {
    throw new Error('POINT_KIT_INVALID');
  };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail();
  if (Object.keys(raw).sort().join(',') !== 'format,runtime,scripts,source_commit') fail();
  if (raw.format !== KIT_FORMAT || !COMMIT.test(raw.source_commit ?? '')) fail();
  const short = raw.source_commit.slice(0, 7);
  const part = (value, kind, max) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail();
    if (Object.keys(value).sort().join(',') !== 'bytes,file,sha256') fail();
    if (value.file !== `point-${kind}-${short}.zip` || !HEX64.test(value.sha256 ?? '')) fail();
    if (!Number.isSafeInteger(value.bytes) || value.bytes < 1024 || value.bytes > max) fail();
    return { file: value.file, sha256: value.sha256, bytes: value.bytes };
  };
  return {
    sourceCommit: raw.source_commit,
    runtime: part(raw.runtime, 'runtime', MAX_RUNTIME_BYTES),
    scripts: part(raw.scripts, 'scripts', MAX_SCRIPTS_BYTES),
  };
}

/** Reads `point-kit.json` of the kit shipped in this build (`directory`). */
export async function readKitManifest({ readBytes, directory }) {
  let bytes;
  try {
    bytes = await readBytes(join(directory, 'point-kit.json'));
  } catch {
    throw new Error('POINT_KIT_MISSING');
  }
  if (bytes.length > MAX_KIT_MANIFEST_BYTES) throw new Error('POINT_KIT_INVALID');
  let raw;
  try {
    raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new Error('POINT_KIT_INVALID');
  }
  return parseKitManifest(raw);
}

/**
 * Every file of the kit: name in the staging folder, SHA-256, size limit, and where it comes from:
 * `path` in this build's kit folder, or `url` of the publisher. The «PickChick Server» installer
 * (owner 03.12: one installer with everything inside) carries the publishers' files in the same
 * folder; then nothing is downloaded. `exists` tells whether a file is in the kit folder.
 */
export function kitFiles(kit, directory, exists = fs.existsSync) {
  return [
    {
      name: kit.runtime.file,
      path: join(directory, kit.runtime.file),
      sha256: kit.runtime.sha256,
      maxBytes: kit.runtime.bytes,
    },
    {
      name: kit.scripts.file,
      path: join(directory, kit.scripts.file),
      sha256: kit.scripts.sha256,
      maxBytes: kit.scripts.bytes,
    },
    ...[...Object.values(PINNED), VC_RUNTIME].map((p) => {
      const local = join(directory, p.file);
      return {
        name: p.file,
        ...(exists(local) ? { path: local } : { url: p.url }),
        sha256: p.sha256,
        maxBytes: p.maxBytes,
      };
    }),
  ];
}

async function hashFile(path) {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

/** How a download of the publishers' files rides out a weak link (Wi-Fi at a point, owner 03.12). */
export const DOWNLOAD_ATTEMPTS = 12;
export const DOWNLOAD_IDLE_MS = 60 * 1000;
const DOWNLOAD_BACKOFF_MS = Object.freeze([2000, 5000, 10000, 20000, 30000]);

/**
 * One file into `directory`: kept when it is already there with its SHA-256, else copied from
 * `file.path` or downloaded from `file.url` to a `.part` file, checked and renamed.
 * `progress({ bytes, retry })` reports the bytes of this file so far and the attempt that failed.
 *
 * A download resumes: the `.part` file stays across failed attempts and across a new press of the
 * button, and the next attempt asks for the rest with `Range`. A dropped or stalled link (no byte
 * for DOWNLOAD_IDLE_MS) is retried with a growing pause, DOWNLOAD_ATTEMPTS times in all, before
 * POINT_KIT_OFFLINE. A disk that refuses the file is POINT_KIT_DISK, not a network fault. A
 * resumed file with a wrong SHA-256 is fetched once more from the start before POINT_KIT_INVALID.
 */
export async function downloadVerified({
  fetch: fetchImpl,
  file,
  directory,
  progress = () => {},
  sleep = sleepMs,
}) {
  const target = join(directory, file.name);
  try {
    if ((await hashFile(target)) === file.sha256) return target;
  } catch {
    // Not there yet.
  }
  const partial = target + '.part';
  if (file.path) return copyVerified({ file, target, partial });
  let fresh = false;
  for (let attempt = 1; ; attempt++) {
    let failure;
    try {
      if (fresh) await fs.promises.rm(partial, { force: true });
      await fetchRest({ fetchImpl, file, partial, progress });
      const hash = await hashFile(partial);
      if (hash === file.sha256) {
        await fs.promises.rename(partial, target);
        return target;
      }
      await fs.promises.rm(partial, { force: true });
      // A resumed file that does not add up is fetched once more from its first byte.
      if (fresh) throw new Error('POINT_KIT_INVALID');
      fresh = true;
      continue;
    } catch (error) {
      if (error.message === 'POINT_KIT_INVALID' || error.message === 'POINT_KIT_DISK') {
        if (error.message === 'POINT_KIT_INVALID') await fs.promises.rm(partial, { force: true });
        throw error;
      }
      failure = error;
    }
    if (attempt >= DOWNLOAD_ATTEMPTS) throw new Error('POINT_KIT_OFFLINE', { cause: failure });
    progress({ bytes: await partSize(partial), retry: attempt });
    await sleep(DOWNLOAD_BACKOFF_MS[Math.min(attempt, DOWNLOAD_BACKOFF_MS.length) - 1]);
  }
}

async function partSize(path) {
  try {
    return (await fs.promises.stat(path)).size;
  } catch {
    return 0;
  }
}

/** One attempt: the rest of `file.url` after the bytes `partial` already has. */
async function fetchRest({ fetchImpl, file, partial, progress }) {
  let have = await partSize(partial);
  if (have > file.maxBytes) {
    await fs.promises.rm(partial, { force: true });
    have = 0;
  }
  const abort = new AbortController();
  let idle = setTimeout(() => abort.abort(), DOWNLOAD_IDLE_MS);
  const touch = () => {
    clearTimeout(idle);
    idle = setTimeout(() => abort.abort(), DOWNLOAD_IDLE_MS);
  };
  try {
    let response;
    try {
      response = await fetchImpl(file.url, {
        redirect: 'follow',
        cache: 'no-store',
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(45 * 60 * 1000)]),
        ...(have > 0 ? { headers: { Range: `bytes=${have}-` } } : {}),
      });
    } catch {
      throw new Error('POINT_KIT_OFFLINE');
    }
    // Electron's net.fetch answers with an empty `url` (checked on 44.2.0, 03.12.2026); the pinned
    // URL is https and the SHA-256 decides, so only a known non-https final URL is refused.
    if (response.url && !response.url.startsWith('https://')) throw new Error('POINT_KIT_OFFLINE');
    // 416: the part already holds the whole file; the hash decides.
    if (have > 0 && response.status === 416) return;
    const resumed =
      have > 0 &&
      response.status === 206 &&
      new RegExp(`^bytes ${have}-\\d+/\\d+$`).test(response.headers.get('content-range') ?? '');
    if ((!resumed && response.status !== 200) || !response.body)
      throw new Error('POINT_KIT_OFFLINE');
    if (!resumed) have = 0;
    let out;
    try {
      out = await fs.promises.open(partial, resumed ? 'a' : 'w');
    } catch {
      throw new Error('POINT_KIT_DISK');
    }
    let bytes = have;
    try {
      const reader = response.body[Symbol.asyncIterator]();
      for (;;) {
        let next;
        try {
          next = await reader.next();
        } catch {
          throw new Error('POINT_KIT_OFFLINE');
        }
        if (next.done) break;
        const chunk = next.value;
        touch();
        bytes += chunk.length;
        if (bytes > file.maxBytes) throw new Error('POINT_KIT_INVALID');
        try {
          await out.write(chunk);
        } catch {
          throw new Error('POINT_KIT_DISK');
        }
        progress({ bytes });
      }
      try {
        await out.sync();
      } catch {
        throw new Error('POINT_KIT_DISK');
      }
    } finally {
      await out.close().catch(() => {});
    }
  } finally {
    clearTimeout(idle);
  }
}

/** A file of this build: copied and checked; one that cannot be read is missing from the build. */
async function copyVerified({ file, target, partial }) {
  await fs.promises.rm(partial, { force: true });
  try {
    await fs.promises.access(file.path, fs.constants.R_OK);
  } catch {
    throw new Error('POINT_KIT_MISSING');
  }
  const hash = createHash('sha256');
  const out = await fs.promises.open(partial, 'wx');
  let bytes = 0;
  try {
    for await (const chunk of fs.createReadStream(file.path)) {
      bytes += chunk.length;
      if (bytes > file.maxBytes) throw new Error('POINT_KIT_INVALID');
      hash.update(chunk);
      await out.write(chunk);
    }
    await out.sync();
  } catch (error) {
    await out.close();
    await fs.promises.rm(partial, { force: true });
    throw error.message === 'POINT_KIT_INVALID' ? error : new Error('POINT_KIT_MISSING');
  }
  await out.close();
  if (hash.digest('hex') !== file.sha256) {
    await fs.promises.rm(partial, { force: true });
    throw new Error('POINT_KIT_INVALID');
  }
  await fs.promises.rename(partial, target);
  return target;
}

/** A PowerShell single-quoted literal. */
export function psQuote(value) {
  if (typeof value !== 'string' || /[\0\r\n]/.test(value)) throw new Error('POINT_KIT_INVALID');
  return "'" + value.replace(/['\u2018\u2019\u201a\u201b]/g, (q) => q + q) + "'";
}

/** The SID of this Windows user from `whoami /user /fo csv /nh`. */
export function parseWhoami(text) {
  const match = /"([^"]*)","(S-1-5-21(?:-\d{1,10}){4})"\s*$/.exec(String(text).trim());
  if (!match) throw new Error('POINT_KIT_USER');
  return match[2];
}

/**
 * The elevated bootstrap: every value is checked here and enters the script as a quoted literal.
 * `staging` holds the downloaded files and `code.txt`; `sid` is the Windows user of this desk.
 */
export function bootstrapScript({ kit, staging, branchId, origin, sid, resume = false }) {
  if (
    !COMMIT.test(kit?.sourceCommit ?? '') ||
    // A continued install has no code and no point: the core and the claim are on this computer.
    !(resume ? branchId === null : UUID.test(branchId ?? '')) ||
    !ORIGIN.test(origin ?? '') ||
    !SID.test(sid ?? '') ||
    typeof staging !== 'string' ||
    !/^[A-Za-z]:\\/.test(staging) ||
    staging.length > 200 ||
    win32.normalize(staging) !== staging
  )
    throw new Error('POINT_KIT_INVALID');
  const files = {
    Runtime: kit.runtime,
    Scripts: kit.scripts,
    Node: PINNED.node,
    Postgres: PINNED.postgres,
    WinSw: PINNED.winsw,
    VcRedist: VC_RUNTIME,
  };
  const plan = [
    `Staging=${psQuote(staging)}`,
    `Commit=${psQuote(kit.sourceCommit)}`,
    `Branch=${psQuote(branchId ?? '')}`,
    `Origin=${psQuote(origin)}`,
    `Sid=${psQuote(sid)}`,
    ...Object.entries(files).flatMap(([key, f]) => [
      `${key}=${psQuote(f.file)}`,
      `${key}Sha=${psQuote(f.sha256)}`,
    ]),
  ].join('; ');
  return `$ErrorActionPreference = 'Stop'
$P = @{ ${plan} }
$short = $P.Commit.Substring(0, 7)
$root = ${psQuote(KIT_ROOT)}
$out = Join-Path $root 'out'
$kit = Join-Path $root ('kit-' + $short)
$status = Join-Path $out 'status.jsonl'
$edgeRecord = Join-Path $env:ProgramData ('PickChick\\EdgeTools\\point-install-' + $short)
function New-KitAcl([bool]$Desk, [bool]$Dir) {
  $a = if ($Dir) { [Security.AccessControl.DirectorySecurity]::new() } else { [Security.AccessControl.FileSecurity]::new() }
  $a.SetAccessRuleProtection($true, $false)
  $a.SetOwner([Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))
  $i = if ($Dir) { [Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit' } else { [Security.AccessControl.InheritanceFlags]::None }
  $g = @(@('S-1-5-18', 'FullControl'), @('S-1-5-32-544', 'FullControl'))
  if ($Desk) { $g += , @($P.Sid, 'Modify') }
  foreach ($x in $g) { $a.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($x[0]), [Security.AccessControl.FileSystemRights]$x[1], $i, 'None', 'Allow')) }
  return $a
}
function Write-Status([string]$State, [hashtable]$Extra = @{}) {
  $line = [ordered]@{ state = $State; at = [DateTime]::UtcNow.ToString('o') }
  foreach ($k in $Extra.Keys) { $line[$k] = $Extra[$k] }
  [IO.File]::AppendAllText($status, (($line | ConvertTo-Json -Compress) + [Environment]::NewLine), [Text.UTF8Encoding]::new($false))
}
function Get-Sha([string]$Path) { (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant() }
function Invoke-Phase([string]$Name, [string[]]$Arguments) {
  $log = Join-Path $kit ($Name + '.log')
  $failure = ''
  # Windows PowerShell 5.1 turns a child's standard error into a terminating error under Stop.
  $ErrorActionPreference = 'Continue'
  & (Join-Path $env:SystemRoot 'System32\\WindowsPowerShell\\v1.0\\powershell.exe') -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $kit ('scripts\\' + $Name + '.ps1')) @Arguments 2>&1 | ForEach-Object {
    $text = [string]$_
    [IO.File]::AppendAllText($log, $text + [Environment]::NewLine)
    if ($text.StartsWith('{')) {
      try { $j = $text | ConvertFrom-Json } catch { $j = $null }
      if ($j -and $j.PSObject.Properties.Name -contains 'step') {
        Write-Status 'step' @{ phase = $Name; step = [string]$j.step }
        if ($j.step -ceq 'claim_failed') { $failure = [string]$j.code }
      }
    }
  }
  if ($LASTEXITCODE -ne 0) { if ($failure) { throw ('CLAIM_' + $failure) } throw ($Name.ToUpperInvariant().Replace('-', '_') + '_FAILED') }
}
try {
  foreach ($d in @($root, $out)) {
    if (Test-Path -LiteralPath $d) {
      if (((Get-Item -LiteralPath $d -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'KIT_PATH' }
      Set-Acl -LiteralPath $d -AclObject (New-KitAcl ($d -eq $out) $true)
    } else { $null = [IO.Directory]::CreateDirectory($d, (New-KitAcl ($d -eq $out) $true)) }
  }
  Write-Status 'elevated' @{ commit = $short }
  if (Test-Path -LiteralPath $kit) { Remove-Item -LiteralPath $kit -Recurse -Force }
  $null = [IO.Directory]::CreateDirectory($kit, (New-KitAcl $false $true))
  foreach ($key in @('Runtime', 'Scripts', 'Node', 'Postgres', 'WinSw', 'VcRedist')) {
    $target = Join-Path $kit $P[$key]
    [IO.File]::Copy((Join-Path $P.Staging $P[$key]), $target, $false)
    if ((Get-Sha $target) -cne $P[$key + 'Sha']) { throw 'KIT_HASH' }
  }
  Expand-Archive -LiteralPath (Join-Path $kit $P.Scripts) -DestinationPath (Join-Path $kit 'scripts')
  Write-Status 'checked'
  # PostgreSQL needs the Microsoft Visual C++ x64 runtime; a clean Windows may not have it.
  $sys = Join-Path $env:SystemRoot 'System32'
  $missing = @('vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll') | Where-Object { -not (Test-Path -LiteralPath (Join-Path $sys $_)) }
  if (@($missing).Count) {
    Write-Status 'step' @{ phase = 'vc-runtime'; step = 'install' }
    $vc = Join-Path $kit $P.VcRedist
    $sig = Get-AuthenticodeSignature -LiteralPath $vc
    if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notmatch 'O=Microsoft Corporation') { throw 'VC_RUNTIME_SIGNATURE' }
    $proc = Start-Process -FilePath $vc -ArgumentList '/install', '/quiet', '/norestart' -Wait -PassThru -WindowStyle Hidden
    if (@(0, 1638, 3010) -notcontains $proc.ExitCode) { throw 'VC_RUNTIME_FAILED' }
    $missing = @('vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll') | Where-Object { -not (Test-Path -LiteralPath (Join-Path $sys $_)) }
    if (@($missing).Count) { throw 'VC_RUNTIME_FAILED' }
    Write-Status 'step' @{ phase = 'vc-runtime'; step = 'installed' }
  }
  if (-not (Test-Path -LiteralPath (Join-Path $edgeRecord 'completed.json'))) {
    if (-not $P.Branch) { throw 'RESUME_NO_CORE' }
    Invoke-Phase 'install-point-server' @('-BranchId', $P.Branch, '-SourceCommit', $P.Commit, '-RuntimeArchive', (Join-Path $kit $P.Runtime), '-RuntimeSha256', $P.RuntimeSha, '-NodeArchive', (Join-Path $kit $P.Node), '-PostgresArchive', (Join-Path $kit $P.Postgres), '-WinSwExecutable', (Join-Path $kit $P.WinSw))
  }
  Write-Status 'core_ready'
  if (-not (Test-Path -LiteralPath (Join-Path $edgeRecord 'services.json'))) {
    # A continued install has no code: the services phase goes on from its own claim.
    $phase = @('-SourceCommit', $P.Commit, '-CloudOrigin', $P.Origin, '-MenuWaitMinutes', '0')
    $staged = Join-Path $P.Staging 'code.txt'
    if (Test-Path -LiteralPath $staged) {
      $codeFile = Join-Path $kit 'code.txt'
      [IO.File]::Copy($staged, $codeFile, $false)
      [IO.File]::Delete($staged)
      $phase += @('-CodeFile', $codeFile)
    }
    Invoke-Phase 'install-point-services' $phase
  }
  Write-Status 'services_ready'
  $deskClaim = Join-Path $edgeRecord 'claim\\desk.json'
  if (Test-Path -LiteralPath $deskClaim) {
    $d = [IO.File]::ReadAllText($deskClaim) | ConvertFrom-Json
    $deskFile = Join-Path $out 'desk.json'
    [IO.File]::WriteAllText($deskFile, (([ordered]@{ code = [string]$d.code; expires_at = [string]$d.expires_at }) | ConvertTo-Json -Compress), [Text.UTF8Encoding]::new($false))
    Set-Acl -LiteralPath $deskFile -AclObject (New-KitAcl $true $false)
    Write-Status 'desk_ready'
  } else { Write-Status 'desk_missing' }
  # Copies of the point database (owner 06.12.2026): after the desk code, so the register links
  # while the first copy runs. Without them the point still sells: the failure is recorded and the
  # install goes on (the support report and status.jsonl show it).
  try {
    Invoke-Phase 'install-point-backup' @('-SourceCommit', $P.Commit)
    Write-Status 'step' @{ phase = 'install-point-backup'; step = 'backup_ready' }
  } catch { Write-Status 'step' @{ phase = 'install-point-backup'; step = 'backup_missing'; code = [string]$_.Exception.Message } }
  Invoke-Phase 'install-point-services' @('-SourceCommit', $P.Commit, '-KitchenOnly', '-MenuWaitMinutes', '30')
  # Installed (iiko item 5, 03.12.2026): the archives are no longer needed, here or in the desk's
  # download folder, nor are kits of earlier versions (about 800 MB on the monoblock). The
  # scripts and phase logs stay for support. A failure here never fails the install.
  try {
    foreach ($key in @('Runtime', 'Scripts', 'Node', 'Postgres', 'WinSw', 'VcRedist')) {
      foreach ($file in @((Join-Path $kit $P[$key]), (Join-Path $P.Staging $P[$key]))) {
        if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file -Force }
      }
    }
    Get-ChildItem -LiteralPath $root -Directory -Filter 'kit-*' | Where-Object { $_.Name -cne ('kit-' + $short) } | Remove-Item -Recurse -Force
    Write-Status 'step' @{ phase = 'cleanup'; step = 'archives_removed' }
  } catch { Write-Status 'step' @{ phase = 'cleanup'; step = 'kept' } }
  Write-Status 'done'
} catch {
  $code = if ($_.Exception.Message -match '^[A-Z_]{3,40}$') { $_.Exception.Message } else { 'FAILED' }
  try { Write-Status 'failed' @{ code = $code } } catch { }
  exit 1
}
`;
}

/** -EncodedCommand: UTF-16LE base64, inside Windows' 32767-character command line. */
export function encodeCommand(text) {
  const encoded = Buffer.from(text, 'utf16le').toString('base64');
  if (encoded.length > 30000) throw new Error('POINT_KIT_TOO_LONG');
  return encoded;
}

/** Arguments of the non-elevated powershell.exe that asks Windows for the elevated one. */
export function elevationArguments(encoded) {
  if (!/^[A-Za-z0-9+/=]+$/.test(encoded)) throw new Error('POINT_KIT_INVALID');
  return [
    '-NoProfile',
    '-NonInteractive',
    '-WindowStyle',
    'Hidden',
    '-Command',
    `Start-Process -FilePath powershell.exe -Verb RunAs -WindowStyle Hidden -ArgumentList '-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-EncodedCommand','${encoded}'`,
  ];
}

/** The status lines written so far (unknown lines are skipped). */
export function parseStatus(text) {
  const lines = [];
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.startsWith('{') || line.length > 512) continue;
    try {
      const value = JSON.parse(line);
      if (value && typeof value.state === 'string') lines.push(value);
    } catch {
      // A line being written.
    }
  }
  return lines;
}

/** The «Касса 1» code the bootstrap handed this desk; null when it is not there or wrong. */
export function parseDeskFile(text) {
  try {
    const value = JSON.parse(text);
    if (!DESK_CODE.test(value?.code ?? '') || !Number.isFinite(Date.parse(value.expires_at)))
      return null;
    return { code: value.code, expiresAt: Date.parse(value.expires_at) };
  } catch {
    return null;
  }
}

/** What the register shows for a state of the install. */
export const POINT_KIT_STEPS = Object.freeze({
  manifest: 'Проверяем файлы сервера…',
  download: 'Готовим файлы сервера…',
  retry: 'Связь прервалась, докачиваем с того же места…',
  permission: 'Windows просит разрешение: нажмите «Да».',
  elevated: 'Проверяем файлы…',
  checked: 'Устанавливаем базу данных и сервер точки. Это займёт несколько минут.',
  core_ready: 'Связываем сервер с облаком по коду…',
  services_ready: 'Запускаем службы сервера…',
  desk_ready: 'Подключаем эту кассу к серверу…',
  linked: 'Касса подключена. Открываем вход по PIN…',
});
export const POINT_KIT_MESSAGES = Object.freeze({
  POINT_KIT_OFFLINE:
    'Не удалось скачать файлы сервера. Проверьте интернет и нажмите кнопку ещё раз.',
  POINT_KIT_MISSING: 'В этой версии кассы нет файлов сервера. Обновите кассу и начните заново.',
  POINT_KIT_INVALID: 'Файлы сервера не прошли проверку. Нажмите кнопку ещё раз.',
  POINT_KIT_DISK:
    'Не удалось записать файлы сервера на диск. Проверьте, что свободно не меньше 3 ГБ и антивирус не блокирует PickChick, затем нажмите кнопку ещё раз.',
  POINT_KIT_USER:
    'Не удалось определить пользователя Windows. Войдите в Windows обычным пользователем-администратором.',
  PERMISSION:
    'Без разрешения Windows сервер не установить. Нажмите кнопку ещё раз и выберите «Да».',
  CLAIM_INVALID_CODE: 'Код не подошёл или истёк. Получите новый код в бэк-офисе и начните заново.',
  CLAIM_POINT_HAS_SERVER:
    'У этой точки уже есть сервер. Для этого компьютера нужен код «Добавить кассу».',
  DESK: 'Сервер установлен, но кассу подключить не удалось. Получите в бэк-офисе код «Добавить кассу» для этой кассы.',
  VC_RUNTIME_FAILED:
    'Не удалось установить компонент Microsoft Visual C++, нужный базе данных. Перезагрузите компьютер и нажмите кнопку ещё раз.',
  VC_RUNTIME_SIGNATURE:
    'Файл компонента Microsoft Visual C++ не прошёл проверку подписи. Нажмите кнопку ещё раз.',
  INSTALL_POINT_SERVER_FAILED:
    'Не удалось установить базу данных и сервер точки. Журнал сохранён: C:\\ProgramData\\PickChickPointKit. Напишите в поддержку PickChick.',
  INSTALL_POINT_SERVICES_FAILED:
    'Сервер установлен, но не удалось запустить его службы. Журнал сохранён: C:\\ProgramData\\PickChickPointKit. Напишите в поддержку PickChick.',
  RESUME_NO_CORE:
    'Установку на этом компьютере продолжить нельзя. Получите в бэк-офисе новый код и начните заново.',
  FAILED: 'Установка остановилась. Файлы сохранены для проверки; напишите в поддержку PickChick.',
});

/**
 * An install of this kit (`commit`, 7 letters) that stopped after the cloud took its code: the
 * register offers «Продолжить установку» without a code (03.12.2026: three manual finishes on
 * the monoblock). Read from status.jsonl, which the desk may read.
 */
export function resumableInstall(text, commit) {
  const lines = parseStatus(text);
  const started = lines.findLastIndex((line) => line.state === 'elevated');
  if (started < 0 || lines[started].commit !== commit) return false;
  const claimed = lines.some(
    (line) =>
      line.state === 'step' && line.phase === 'install-point-services' && line.step === 'claimed',
  );
  const last = lines
    .slice(started)
    .filter((line) => line.state !== 'step')
    .at(-1);
  return claimed && last?.state === 'failed';
}

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The register's line for the download step: file N of M, megabytes so far, a resumed link. */
export function downloadText({ file, files, mb, retry }) {
  const base = `${POINT_KIT_STEPS.download} ${file} из ${files}`;
  const size = Number.isInteger(mb) && mb > 0 ? `, ${mb} МБ` : '';
  return retry ? `${base}${size}. ${POINT_KIT_STEPS.retry}` : base + size;
}

/**
 * The install as main runs it. `link(code)` links this desk to its own server (linkDesk with
 * hosts ['127.0.0.1']) and throws while the server does not know the code yet. `whoami()` gives
 * the text of `whoami /user /fo csv /nh`; `elevate(args)` starts powershell.exe with `args` and
 * resolves with its exit code. status() is what the register shows; start() answers at once.
 */
export function createPointInstall({
  fetch: fetchImpl,
  kitDirectory,
  origin,
  staging,
  whoami,
  elevate,
  link,
  download = downloadVerified,
  readText = (path) => fs.promises.readFile(path, 'utf8'),
  readBytes = (path) => fs.promises.readFile(path),
  remove = (path) => fs.promises.rm(path, { force: true }),
  makeDirectory = (path) => fs.promises.mkdir(path, { recursive: true }),
  writeCode = (path, code) => fs.promises.writeFile(path, code, { mode: 0o600 }),
  now = Date.now,
  sleep = sleepMs,
  pollMs = 2000,
  permissionMs = 3 * 60 * 1000,
  totalMs = 90 * 60 * 1000,
}) {
  let state = { phase: 'idle' };
  let running = false;
  const set = (phase, extra = {}) => {
    state = { phase, ...extra };
  };
  async function run(code, branchId) {
    set('manifest');
    const kit = await readKitManifest({ readBytes, directory: kitDirectory });
    await makeDirectory(staging);
    const files = kitFiles(kit, kitDirectory);
    for (const [index, file] of files.entries()) {
      set('download', { file: index + 1, files: files.length });
      await download({
        fetch: fetchImpl,
        file,
        directory: staging,
        sleep,
        progress: ({ bytes, retry }) =>
          set('download', {
            file: index + 1,
            files: files.length,
            mb: Math.floor(bytes / (1024 * 1024)),
            ...(retry ? { retry } : {}),
          }),
      });
    }
    const sid = parseWhoami(await whoami());
    const resume = code === null;
    const script = bootstrapScript({ kit, staging, branchId, origin, sid, resume });
    if (!resume) await writeCode(win32.join(staging, 'code.txt'), code);
    const started = now();
    set('permission');
    if ((await elevate(elevationArguments(encodeCommand(script)))) !== 0)
      throw new Error('PERMISSION');
    let seen = false;
    for (;;) {
      if (now() - started > totalMs) throw new Error('FAILED');
      const lines = await readText(STATUS_FILE).then(
        (text) => parseStatus(text).filter((line) => Date.parse(line.at) >= started - 5000),
        () => [],
      );
      const last = lines.filter((line) => line.state !== 'step').at(-1);
      if (last) seen = true;
      if (!seen && now() - started > permissionMs) throw new Error('PERMISSION');
      if (last?.state === 'failed')
        throw new Error(typeof last.code === 'string' ? last.code : 'FAILED');
      if (last?.state === 'desk_missing') throw new Error('DESK');
      if (last?.state === 'desk_ready' || last?.state === 'done') break;
      if (last && POINT_KIT_STEPS[last.state]) set(last.state);
      await sleep(pollMs);
    }
    set('desk_ready');
    const desk = await readText(DESK_FILE).then(parseDeskFile, () => null);
    if (!desk) throw new Error('DESK');
    // The server learns the code from the cloud with its first device exchange: retry until the
    // code itself expires.
    for (;;) {
      try {
        await link(desk.code);
        break;
      } catch (error) {
        if (now() >= desk.expiresAt) throw new Error('DESK', { cause: error });
        await sleep(Math.max(5000, (error?.retryAfter ?? 0) * 1000));
      }
    }
    await remove(DESK_FILE).catch(() => {});
    set('linked');
  }
  function begin(code, branchId) {
    if (running) return false;
    running = true;
    run(code, branchId)
      .catch((error) => {
        const raw = typeof error?.message === 'string' ? error.message : '';
        const reason = POINT_KIT_MESSAGES[raw]
          ? raw
          : raw === 'CLAIM_RATE_LIMITED'
            ? 'POINT_KIT_OFFLINE'
            : 'FAILED';
        // The bootstrap's own code (A-Z and _ only) goes on screen for support.
        const shown = reason === 'FAILED' && /^[A-Z_]{3,40}$/.test(raw) ? ` Код: ${raw}.` : '';
        set('failed', { code: reason, message: POINT_KIT_MESSAGES[reason] + shown });
      })
      .finally(async () => {
        running = false;
        await remove(win32.join(staging, 'code.txt')).catch(() => {});
      });
    return true;
  }
  return {
    status: () => ({ ...state }),
    start: (code, branchId) => begin(code, branchId),
    /** «Продолжить установку»: the same kit, no code, the server goes on from its claim. */
    resume: () => begin(null, null),
    /** True when an install of this kit stopped after its claim (resumableInstall). */
    async resumable() {
      if (running) return false;
      try {
        const kit = await readKitManifest({ readBytes, directory: kitDirectory });
        return resumableInstall(await readText(STATUS_FILE), kit.sourceCommit.slice(0, 7));
      } catch {
        return false;
      }
    },
  };
}
