/**
 * «Собрать отчёт для поддержки» (iiko item 8, owner 03.12.2026): one button on the register
 * puts one zip on this Windows user's desktop with what support needs to see why the point
 * misbehaves, without remote access: the services and their state, /health/ready of the edge,
 * disks, the clock and Windows Time, the install records, the last part of every PickChick log
 * of the past 14 days, and Windows errors of the past 3 days. Main only.
 *
 * The server's logs are readable by administrators only, so Windows asks once for permission
 * (the same elevation as the point install: the whole script goes as -EncodedCommand, nothing
 * from a user-writable folder runs elevated). Secrets never enter the zip: private folders, the
 * claim, the database files, keys, certificates, *.env and *.xml are skipped by path, and every
 * text that goes in is masked (tokens, passwords, keys, connection strings, long hex values).
 */
import { win32 } from 'node:path';
import { elevationArguments, encodeCommand } from './point-kit.mjs';

export const SUPPORT_RESULT_FORMAT = 'pickchick-support-report-v1';
/** How long a report may take before the register says it failed. */
export const SUPPORT_TOTAL_MS = 10 * 60 * 1000;

export const SUPPORT_MESSAGES = Object.freeze({
  PERMISSION:
    'Windows не дал разрешение. Нажмите «Собрать отчёт» ещё раз и в окне Windows нажмите «Да».',
  FAILED: 'Не удалось собрать отчёт. Перезапустите программу кассы и повторите.',
  NOT_READY: 'Отчёт собирается только в программе PickChick POS на Windows.',
  BUSY: 'Отчёт уже собирается.',
});

const quote = (value) => `'${String(value).replaceAll("'", "''")}'`;
const plainPath = (value) =>
  typeof value === 'string' &&
  value.length > 3 &&
  value.length < 260 &&
  win32.isAbsolute(value) &&
  !/[\0\r\n"'`$]/.test(value);
const plainVersion = (value) => typeof value === 'string' && /^[0-9A-Za-z.+-]{1,40}$/.test(value);

/** The file name on the desktop: PickChick-support-YYYYMMDD-HHMMSS.zip (local time). */
export function reportName(date) {
  const p = (n) => String(n).padStart(2, '0');
  return (
    `PickChick-support-${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-` +
    `${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}.zip`
  );
}

/**
 * The elevated Windows PowerShell 5.1 script. `output`: the zip to write; `result`: a JSON file
 * main reads ({format, state:'done'|'failed', bytes?, files?, code?}); `version`: this POS.
 */
export function supportScript({ output, result, version }) {
  if (!plainPath(output) || !output.toLowerCase().endsWith('.zip') || !plainPath(result))
    throw new Error('SUPPORT_INVALID');
  if (!plainVersion(version)) throw new Error('SUPPORT_INVALID');
  return `$ErrorActionPreference = 'Stop'
$Output = ${quote(output)}
$Result = ${quote(result)}
$PosVersion = ${quote(version)}
function Write-Result([hashtable]$Value) {
  $Value.format = '${SUPPORT_RESULT_FORMAT}'
  [IO.File]::WriteAllText($Result, ($Value | ConvertTo-Json -Compress), [Text.UTF8Encoding]::new($false))
}
function Hide-Secrets([string]$Text) {
  if (-not $Text) { return '' }
  $t = [regex]::Replace($Text, '-----BEGIN [A-Z ]+-----[\\s\\S]*?(-----END [A-Z ]+-----|$)', '<pem>')
  $t = [regex]::Replace($t, '(?i)\\b(bearer|basic)\\s+[A-Za-z0-9._~+/=-]{8,}', '$1 ***')
  $t = [regex]::Replace($t, '(?i)([a-z][a-z0-9+.-]*://)[^/@\\s:]+:[^@\\s]*@', '$1***@')
  $t = [regex]::Replace($t, '(?i)(pass(word|wd)?|pwd|secret|token|api[_-]?key|private[_-]?key|authorization|cookie|code)(["'']?\\s*[:=]\\s*["'']?)[^\\s"'',;&<>]+', '$1$3***')
  $t = [regex]::Replace($t, '\\b[A-Za-z0-9+/]{40,}={0,2}', '<base64>')
  $t = [regex]::Replace($t, '\\b[0-9A-Fa-f]{32,}\\b', '<hex>')
  return $t
}
function Add-Text([string]$Name, [string]$Text) {
  $path = Join-Path $work $Name
  $null = New-Item -ItemType Directory -Force -Path (Split-Path $path)
  [IO.File]::WriteAllText($path, (Hide-Secrets $Text), [Text.UTF8Encoding]::new($false))
  $script:count++
}
function Read-Tail([string]$Path, [long]$Max) {
  $stream = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete)
  try {
    $start = [Math]::Max([long]0, $stream.Length - $Max)
    $null = $stream.Seek($start, [IO.SeekOrigin]::Begin)
    $buffer = New-Object byte[] ($stream.Length - $start)
    $read = $stream.Read($buffer, 0, $buffer.Length)
    return [Text.Encoding]::UTF8.GetString($buffer, 0, $read)
  } finally { $stream.Dispose() }
}
function Run([string]$Label, [scriptblock]$Block) {
  try { $value = (& $Block | Out-String -Width 220) } catch { $value = 'ERROR: ' + $_.Exception.Message }
  return "== $Label ==\`r\`n$value\`r\`n"
}
$work = Join-Path $env:TEMP ('pickchick-support-' + [guid]::NewGuid().ToString('N'))
$script:count = 0
try {
  $null = New-Item -ItemType Directory -Path $work
  $sys = Join-Path $env:SystemRoot 'System32'
  $summary = "PickChick POS $PosVersion\`r\`nCollected: " + [DateTime]::Now.ToString('o') + ' (UTC ' + [DateTime]::UtcNow.ToString('o') + ")\`r\`n\`r\`n"
  $summary += Run 'Computer' { $os = Get-CimInstance Win32_OperatingSystem; [ordered]@{ Name = $env:COMPUTERNAME; Windows = $os.Caption + ' ' + $os.Version; Booted = $os.LastBootUpTime; MemoryFreeMB = [int]($os.FreePhysicalMemory / 1024) } | Format-List }
  $summary += Run 'Disks' { Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | Select-Object DeviceID, @{n='FreeGB';e={[math]::Round($_.FreeSpace/1GB,1)}}, @{n='SizeGB';e={[math]::Round($_.Size/1GB,1)}} | Format-Table -AutoSize }
  $summary += Run 'PickChick services' { Get-CimInstance Win32_Service | Where-Object { $_.Name -like 'PickChick*' } | Select-Object Name, State, StartMode, ProcessId | Format-Table -AutoSize }
  $summary += Run 'Edge /health/ready' { try { $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 10 -Uri 'http://127.0.0.1:3101/health/ready'; "$($r.StatusCode) $($r.Content)" } catch { 'NOT READY: ' + $_.Exception.Message } }
  $summary += Run 'Listening ports' { Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $_.LocalPort -in 3101, 3443, 55433, 43100, 43110 } | Select-Object LocalAddress, LocalPort, OwningProcess | Format-Table -AutoSize }
  $summary += Run 'Clock' { (Get-Service W32Time | Select-Object Status, StartType | Format-List | Out-String); & (Join-Path $sys 'w32tm.exe') /query /status }
  $summary += Run 'PickChick processes' { Get-Process | Where-Object { $_.Path -like '*PickChick*' } | Select-Object Name, Id, @{n='MemoryMB';e={[int]($_.WorkingSet64/1MB)}}, StartTime | Format-Table -AutoSize }
  $summary += Run 'Network' { Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress -ne '127.0.0.1' } | Select-Object InterfaceAlias, IPAddress, PrefixLength | Format-Table -AutoSize }
  Add-Text 'summary.txt' $summary
  $since = [DateTime]::Now.AddDays(-14)
  $skip = '(?i)\\\\(private|claim|data\\\\(base|global|pg_[a-z]+)|keys?|certs?|ssh|node_modules)(\\\\|$)|\\.(env|key|pem|pfx|p12|crt|cer|xml|exe|dll|zip|node)$|id_[a-z0-9]+|identity|secret|token|credential|pgpass'
  $roots = @((Join-Path $env:ProgramData 'PickChick'), (Join-Path $env:ProgramFiles 'PickChick'), (Join-Path $env:ProgramData 'PickChickPointKit\\out'))
  $total = [long]0
  foreach ($root in $roots) {
    if (-not (Test-Path -LiteralPath $root)) { continue }
    $files = Get-ChildItem -Path $root -Recurse -File -Force -Include '*.log', '*.jsonl', 'completed.json', 'services.json', 'installation.json' -ErrorAction SilentlyContinue |
      Where-Object { $_.LastWriteTime -ge $since -and $_.FullName -notmatch $skip } | Sort-Object LastWriteTime -Descending
    foreach ($file in $files) {
      if ($total -ge 60MB) { break }
      try { $text = Read-Tail $file.FullName 2MB } catch { continue }
      $total += $text.Length
      $relative = $file.FullName.Substring([IO.Path]::GetPathRoot($file.FullName).Length) -replace '[:*?"<>|]', '_'
      Add-Text ('files\\' + $relative) $text
    }
  }
  $events = Run 'Windows errors and warnings, 3 days' {
    Get-WinEvent -FilterHashtable @{ LogName = 'System', 'Application'; Level = 1, 2, 3; StartTime = [DateTime]::Now.AddDays(-3) } -MaxEvents 400 -ErrorAction SilentlyContinue |
      Select-Object TimeCreated, LogName, ProviderName, Id, LevelDisplayName, @{n='Message';e={ ($_.Message -split "\`n")[0] }} | Format-List
  }
  Add-Text 'windows-events.txt' $events
  if (Test-Path -LiteralPath $Output) { Remove-Item -LiteralPath $Output -Force }
  Compress-Archive -Path (Join-Path $work '*') -DestinationPath $Output -CompressionLevel Optimal
  Write-Result @{ state = 'done'; bytes = (Get-Item -LiteralPath $Output).Length; files = $script:count }
} catch {
  try { Write-Result @{ state = 'failed'; code = 'FAILED' } } catch { }
} finally {
  if (Test-Path -LiteralPath $work) { Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue }
}
`;
}

/** main's answer for the register from the result file; null while it is not written yet. */
export function parseSupportResult(text) {
  let value;
  try {
    value = JSON.parse(String(text).replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
  if (value?.format !== SUPPORT_RESULT_FORMAT) return null;
  if (value.state === 'done' && Number.isSafeInteger(value.bytes) && value.bytes > 0)
    return { state: 'done', bytes: value.bytes };
  if (value.state === 'failed') return { state: 'failed' };
  return null;
}

/**
 * One report at a time. `elevate(args)` starts powershell.exe and resolves with its exit code
 * (main.mjs, the same as the point install); `desktop` is this user's desktop folder and
 * `staging` a folder of this desk's profile for the result file.
 */
export function createSupportReport({
  desktop,
  staging,
  version,
  elevate,
  readText,
  remove,
  makeDirectory,
  now = Date.now,
  date = () => new Date(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  pollMs = 1000,
}) {
  let running = false;
  return {
    get running() {
      return running;
    },
    /** {ok:true, file, bytes} or {ok:false, code, message}. */
    async collect() {
      if (running) return { ok: false, code: 'BUSY', message: SUPPORT_MESSAGES.BUSY };
      running = true;
      const fail = (code) => ({ ok: false, code, message: SUPPORT_MESSAGES[code] });
      try {
        const output = win32.join(desktop, reportName(date()));
        const result = win32.join(staging, 'support-result.json');
        let script;
        try {
          script = supportScript({ output, result, version });
        } catch {
          return fail('NOT_READY');
        }
        await makeDirectory(staging);
        await remove(result);
        const started = now();
        if ((await elevate(elevationArguments(encodeCommand(script)))) !== 0)
          return fail('PERMISSION');
        for (;;) {
          const answer = await readText(result).then(parseSupportResult, () => null);
          if (answer?.state === 'done') return { ok: true, file: output, bytes: answer.bytes };
          if (answer?.state === 'failed') return fail('FAILED');
          if (now() - started > SUPPORT_TOTAL_MS) return fail('FAILED');
          await sleep(pollMs);
        }
      } finally {
        running = false;
      }
    },
  };
}
