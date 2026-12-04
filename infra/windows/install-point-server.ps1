#Requires -Version 5.1
<#
.SYNOPSIS
Point core on a clean computer: files, PostgreSQL, the edge database at the current schema and
the Edge service, in one run (owner 02.12.2026, no historical ladder).
.DESCRIPTION
Run in elevated 64-bit Windows PowerShell 5.1 on a computer without PickChick. The layout is the
one the ladder leaves (docs/operations/point-server-install.md, «Раскладка»): the foundation
directories keep the name edge-0186902 that later upgrade tools look for, the runtime of this
release lives in Edge\edge-<sha7>\app. All secrets are generated here and never printed.
Phase «core» only: the worker services, tunnels, LAN gateway, backups and identity rotation are
separate phases of this installer (not yet written). An interrupted run is not resumed
automatically; protected partial files are kept for inspection, and the next run clears them when
no install ever finished on this computer.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][guid]$BranchId,
    [Parameter(Mandatory = $true)][ValidatePattern('^[a-f0-9]{40}$')][string]$SourceCommit,
    [Parameter(Mandatory = $true)][string]$RuntimeArchive,
    [Parameter(Mandatory = $true)][ValidatePattern('^[a-fA-F0-9]{64}$')][string]$RuntimeSha256,
    [Parameter(Mandatory = $true)][string]$NodeArchive,
    [Parameter(Mandatory = $true)][string]$PostgresArchive,
    [Parameter(Mandatory = $true)][string]$WinSwExecutable,
    [ValidatePattern('^[a-fA-F0-9]{64}$')][string]$NodeSha256 = '158f7685b44de51f6c0df1d153526cbcd3e1bc739a8dfc607721cef75de9e541',
    [ValidatePattern('^[a-fA-F0-9]{64}$')][string]$PostgresSha256 = '59f8ce701c63c2ed623c665a5e51b3ef6f2e37ccf837b68ffeed0742d0ae6abd',
    [ValidatePattern('^[a-fA-F0-9]{64}$')][string]$WinSwSha256 = 'b5066b7bbdfba1293e5d15cda3caaea88fbeab35bd5b38c41c913d492aadfc4f'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# The reviewed archive and directory helpers of stage 1, by exact bytes.
$foundationScript = Join-Path $PSScriptRoot 'install-native-foundation.ps1'
if ((Get-FileHash -LiteralPath $foundationScript -Algorithm SHA256).Hash.ToLowerInvariant() -cne '6addec134f3c5aa548406286ccf061722360cc968dee1d34743365ad61d62af5') {
    throw 'Reviewed foundation helpers differ.'
}
$tokens = $null; $errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($foundationScript, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw 'Foundation helper parse failure.' }
foreach ($name in @('Assert-LocalNtfsPath', 'Open-VerifiedFile', 'Assert-ArchiveName', 'Get-ArchivePlan', 'New-ProtectedDirectory', 'Assert-ProtectedDirectory', 'Expand-VerifiedPlan')) {
    $found = @($ast.FindAll({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq $name }, $false))
    if ($found.Count -ne 1) { throw 'Missing reviewed foundation function.' }
    . ([scriptblock]::Create($found[0].Extent.Text))
}

$FoundationCommit = '0186902b30b995ba49ab69346a2bcc1088bb3fa6'
$FoundationRelease = 'edge-0186902'
$HeadSchema = 31

function New-Secret {
    $bytes = [byte[]]::new(32)
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    return [BitConverter]::ToString($bytes).Replace('-', '').ToLowerInvariant()
}

function Write-PrivateText([string]$Path, [string]$Text, [switch]$Replace) {
    $null = Assert-LocalNtfsPath $Path
    $mode = if ($Replace) { [IO.FileMode]::Create } else { [IO.FileMode]::CreateNew }
    $bytes = [Text.UTF8Encoding]::new($false).GetBytes($Text)
    $stream = [IO.File]::Open($Path, $mode, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try { $stream.Write($bytes, 0, $bytes.Length); $stream.Flush($true) } finally { $stream.Dispose() }
}

<# The backup login is born with the database (point-server-install-db.mjs), so its password is
   also left where install-edge-backup.ps1 looks for it, with that tool's own access: owner
   Administrators, only SYSTEM and Administrators, no inheritance. Without it the later backup
   install refused the existing login (04.12.2026, test monoblock: no copies on a fresh point). #>
function New-BackupToolAcl([switch]$Directory) {
    $acl = if ($Directory) { [Security.AccessControl.DirectorySecurity]::new() } else { [Security.AccessControl.FileSecurity]::new() }
    $acl.SetAccessRuleProtection($true, $false)
    $acl.SetOwner([Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))
    $inherit = if ($Directory) { 'ContainerInherit,ObjectInherit' } else { 'None' }
    foreach ($sid in @('S-1-5-18', 'S-1-5-32-544')) {
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($sid), 'FullControl', $inherit, 'None', 'Allow'))
    }
    return $acl
}
function Write-BackupCredential([string]$StateRoot, [string]$Password) {
    foreach ($path in @($StateRoot, (Join-Path $StateRoot 'private'))) {
        if (Test-Path -LiteralPath $path) { throw 'A backup folder already exists. No existing data is changed.' }
        [IO.Directory]::CreateDirectory($path, (New-BackupToolAcl -Directory)) | Out-Null
    }
    $file = Join-Path $StateRoot 'private\backup-db.json'
    Write-PrivateText $file ((([ordered]@{ format = 'pickchick-edge-backup-credential-v1'; role = 'pickchick_edge_backup'; password = $Password }) | ConvertTo-Json) + "`n")
    Set-Acl -LiteralPath $file -AclObject (New-BackupToolAcl)
}

function Quote-WindowsArgument([string]$Value) {
    if ($Value.Contains([char]0) -or $Value.Contains("`n") -or $Value.Contains("`r")) { throw 'Invalid process argument.' }
    $escaped = [regex]::Replace($Value, '(\\*)"', '$1$1\"')
    $escaped = [regex]::Replace($escaped, '(\\+)$', '$1$1')
    return '"' + $escaped + '"'
}

function Invoke-Step([string]$Exe, [string[]]$Arguments, [string]$Step, [int]$TimeoutSeconds = 180) {
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = $Exe
    $start.Arguments = ($Arguments | ForEach-Object { Quote-WindowsArgument $_ }) -join ' '
    $start.WorkingDirectory = $script:toolsRoot
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    # Inherited PG*/EDGE*/NODE_OPTIONS must not override the private files.
    $start.EnvironmentVariables.Clear()
    foreach ($key in @('SystemRoot', 'WINDIR', 'ComSpec', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'ProgramData', 'SystemDrive')) {
        $value = [Environment]::GetEnvironmentVariable($key)
        if ($value) { $start.EnvironmentVariables[$key] = $value }
    }
    $start.EnvironmentVariables['PATH'] = ([IO.Path]::GetDirectoryName($script:nodeExe), $script:pgBin, (Join-Path $env:SystemRoot 'System32')) -join ';'
    $start.EnvironmentVariables['LC_ALL'] = 'C'
    $process = [Diagnostics.Process]::new()
    $process.StartInfo = $start
    try {
        if (-not $process.Start()) { throw "Could not start step: $Step" }
        $outputTask = $process.StandardOutput.ReadToEndAsync()
        $errorTask = $process.StandardError.ReadToEndAsync()
        if (-not $process.WaitForExit($TimeoutSeconds * 1000)) { $process.Kill(); throw "Step timed out: $Step" }
        $output = $outputTask.GetAwaiter().GetResult()
        $diagnostic = $output + "`n" + $errorTask.GetAwaiter().GetResult()
        foreach ($secret in $script:secrets) { $diagnostic = $diagnostic.Replace($secret, '[redacted]') }
        Write-PrivateText (Join-Path $script:privateRoot ($Step + '.log')) $diagnostic -Replace
        if ($process.ExitCode -ne 0) { throw "Step failed: $Step (exit $($process.ExitCode)); see its protected log." }
        return $output.Trim()
    } finally { $process.Dispose() }
}

function Set-ServiceDirectoryAcl([string]$Path, [hashtable]$Extra) {
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetAccessRuleProtection($true, $false)
    $acl.SetOwner($script:OperatorSid)
    $grants = @{ 'S-1-5-18' = 'FullControl'; 'S-1-5-32-544' = 'FullControl' }
    $grants[$script:OperatorSid.Value] = 'FullControl'
    foreach ($sid in $Extra.Keys) { $grants[$sid] = $Extra[$sid] }
    foreach ($sid in $grants.Keys) {
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
            [Security.Principal.SecurityIdentifier]::new($sid), $grants[$sid], 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
    }
    Set-Acl -LiteralPath $Path -AclObject $acl
}

function Read-Edge([string]$Path) {
    $request = [Net.HttpWebRequest]::Create('http://127.0.0.1:3101' + $Path)
    $request.Proxy = $null; $request.AllowAutoRedirect = $false; $request.Timeout = 3000
    $response = $null
    try { $response = $request.GetResponse() }
    catch [Net.WebException] { $response = $_.Exception.Response; if (-not $response) { throw 'Edge did not answer.' } }
    try {
        $reader = [IO.StreamReader]::new($response.GetResponseStream())
        try { $body = $reader.ReadToEnd() | ConvertFrom-Json } finally { $reader.Dispose() }
        return [pscustomobject]@{ Status = [int]$response.StatusCode; Body = $body }
    } finally { $response.Dispose() }
}

if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT -or -not [Environment]::Is64BitProcess -or $PSVersionTable.PSEdition -ne 'Desktop') {
    throw 'Use elevated 64-bit Windows PowerShell 5.1.'
}
$script:OperatorSid = [Security.Principal.WindowsIdentity]::GetCurrent().User
if (-not ([Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'An elevated administrator shell is required.'
}
if ($BranchId -eq [guid]::Empty) { throw 'A branch from the back office is required.' }
$branch = $BranchId.ToString()
$short = $SourceCommit.Substring(0, 7)

$programRoot = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'PickChick'
$dataRoot = Join-Path ([Environment]::GetFolderPath('CommonApplicationData')) 'PickChick'
$edgeRoot = Join-Path $programRoot 'Edge'
$foundationRoot = Join-Path $edgeRoot $FoundationRelease
$releaseRoot = Join-Path $edgeRoot ('edge-' + $short)
$appRoot = Join-Path $releaseRoot 'app'
$nodeRoot = Join-Path $foundationRoot 'node'
$script:nodeExe = Join-Path $nodeRoot 'node.exe'
$postgresRoot = Join-Path $programRoot 'Postgres'
$pgRoot = Join-Path $postgresRoot '18.6-3'
$script:pgBin = Join-Path $pgRoot 'bin'
$edgeDataRoot = Join-Path $dataRoot 'Edge'
$toolsParent = Join-Path $dataRoot 'EdgeTools'
$script:toolsRoot = Join-Path $toolsParent $FoundationRelease
$script:privateRoot = Join-Path $toolsRoot 'private'
$recordRoot = Join-Path $toolsParent ('point-install-' + $short)
$postgresDataRoot = Join-Path $dataRoot 'Postgres'
$pgData = Join-Path $postgresDataRoot '18\data'
$runtimeEnv = Join-Path $edgeDataRoot 'config\edge.env'
$ownerEnv = Join-Path $privateRoot 'edge-owner.env'
$script:secrets = @()

$backupStateRoot = Join-Path $dataRoot 'EdgeBackup'
$footprint = @($edgeRoot, $postgresRoot, $edgeDataRoot, $toolsParent, $postgresDataRoot, $backupStateRoot)
foreach ($path in $footprint) { $null = Assert-LocalNtfsPath $path }
# A run of this installer that stopped half way (03.12.2026: PostgreSQL without the Visual C++
# runtime) leaves protected partial files and maybe the two services it registers. That computer
# never served a point: no install finished (no foundation-state.json, no completed.json) and no
# other PickChick service exists. Only then are the leftovers cleared so the owner can press
# the button again; anything else is a real point server and stays untouched.
$leftover = @($footprint | Where-Object { Test-Path -LiteralPath $_ })
if ($leftover.Count) {
    $finished = @()
    if (Test-Path -LiteralPath $toolsParent) {
        $finished = @(Get-ChildItem -LiteralPath $toolsParent -Recurse -Force -File -ErrorAction SilentlyContinue | Where-Object { $_.Name -in @('foundation-state.json', 'completed.json', 'services.json') })
    }
    $otherServices = @(Get-Service | Where-Object { $_.Name -like 'PickChick*' -and $_.Name -notin @('PickChickPostgres', 'PickChickEdge') })
    if ($finished.Count -or $otherServices.Count) { throw 'PickChick is already on this computer. To replace a working main register use the move kit.' }
    foreach ($name in @('PickChickEdge', 'PickChickPostgres')) {
        $service = Get-Service -Name $name -ErrorAction SilentlyContinue
        if (-not $service) { continue }
        if ($service.Status -ne 'Stopped') { Stop-Service -Name $name -Force; $service.WaitForStatus('Stopped', [TimeSpan]::FromSeconds(60)) }
        & (Join-Path $env:SystemRoot 'System32\sc.exe') delete $name | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "Could not remove the service of the stopped install: $name" }
    }
    Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($programRoot + '\', [StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    foreach ($path in $leftover) {
        & (Join-Path $env:SystemRoot 'System32\takeown.exe') /F $path /R /A /D Y | Out-Null
        & (Join-Path $env:SystemRoot 'System32\icacls.exe') $path /grant '*S-1-5-32-544:(OI)(CI)F' /T /C /Q | Out-Null
        Remove-Item -LiteralPath $path -Recurse -Force
        if (Test-Path -LiteralPath $path) { throw 'Could not clear the files of the stopped install.' }
    }
    # Empty roots are made again below with their protected access.
    foreach ($path in @($programRoot, $dataRoot)) {
        if ((Test-Path -LiteralPath $path) -and -not @(Get-ChildItem -LiteralPath $path -Force).Count) { Remove-Item -LiteralPath $path -Force }
    }
    Write-Output (([ordered]@{ step = 'cleared_stopped_install'; paths = $leftover.Count }) | ConvertTo-Json -Compress)
}
if (@(Get-Service | Where-Object { $_.Name -like 'PickChick*' }).Count) { throw 'A PickChick service already exists on this computer.' }
if (@([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() | Where-Object { $_.Port -in @(55433, 3101) }).Count) {
    throw 'The PostgreSQL or edge port is occupied.'
}
foreach ($root in @($programRoot, $dataRoot)) {
    if ([IO.DriveInfo]::new([IO.Path]::GetPathRoot($root)).AvailableFreeSpace -lt 4GB) { throw 'At least 4 GiB free space is required.' }
}

Add-Type -AssemblyName System.IO.Compression
$handles = [Collections.Generic.List[IDisposable]]::new()
try {
    # 1. Every input verified and planned before the first change.
    $runtimeFile = Open-VerifiedFile $RuntimeArchive $RuntimeSha256; $handles.Add($runtimeFile)
    $nodeFile = Open-VerifiedFile $NodeArchive $NodeSha256; $handles.Add($nodeFile)
    $postgresFile = Open-VerifiedFile $PostgresArchive $PostgresSha256; $handles.Add($postgresFile)
    $winswFile = Open-VerifiedFile $WinSwExecutable $WinSwSha256; $handles.Add($winswFile)
    $runtimeZip = [IO.Compression.ZipArchive]::new($runtimeFile, [IO.Compression.ZipArchiveMode]::Read, $true); $handles.Add($runtimeZip)
    $nodeZip = [IO.Compression.ZipArchive]::new($nodeFile, [IO.Compression.ZipArchiveMode]::Read, $true); $handles.Add($nodeZip)
    $postgresZip = [IO.Compression.ZipArchive]::new($postgresFile, [IO.Compression.ZipArchiveMode]::Read, $true); $handles.Add($postgresZip)
    $appPlan = Get-ArchivePlan $runtimeZip 'runtime' $appRoot
    $toolsPlan = Get-ArchivePlan $runtimeZip 'runtime' $script:toolsRoot
    $nodePlan = Get-ArchivePlan $nodeZip 'node' $nodeRoot
    $postgresPlan = Get-ArchivePlan $postgresZip 'postgres' $pgRoot
    $entry = $runtimeZip.GetEntry('runtime-manifest.json')
    if ($null -eq $entry -or $entry.Length -gt 8MB) { throw 'Missing or oversized runtime manifest.' }
    $reader = [IO.StreamReader]::new($entry.Open())
    try { $manifest = $reader.ReadToEnd() | ConvertFrom-Json } finally { $reader.Dispose() }
    if ($manifest.format -cne 'pickchick-edge-runtime-v1' -or $manifest.target -cne 'windows-x64' -or $manifest.sourceCommit -cne $SourceCommit) {
        throw 'Runtime package differs from the requested release.'
    }
    $migrations = @($appPlan | Where-Object { $_.Relative -match '^db/edge/migrations/\d{3}_.*\.sql$' } | ForEach-Object { $_.Relative } | Sort-Object)
    if ($migrations.Count -ne $HeadSchema) { throw "This installer sets up exactly schema $HeadSchema." }
    for ($i = 0; $i -lt $migrations.Count; $i++) {
        if (-not $migrations[$i].Substring(19).StartsWith(('{0:D3}_' -f ($i + 1)))) { throw 'Non-contiguous migrations.' }
    }
    foreach ($required in @('infra/windows/point-server-install-db.mjs', 'dist/main.js')) {
        if (-not @($appPlan | Where-Object { $_.Relative -ceq $required }).Count) { throw "Runtime package lacks $required." }
    }

    # 2. Files.
    foreach ($path in @($programRoot, $dataRoot)) { if (-not (Test-Path -LiteralPath $path)) { New-ProtectedDirectory $path } else { Assert-ProtectedDirectory $path } }
    New-ProtectedDirectory $edgeRoot 'ReadAndExecute'
    New-ProtectedDirectory $postgresRoot 'ReadAndExecute'
    New-ProtectedDirectory $edgeDataRoot
    New-ProtectedDirectory $toolsParent
    New-ProtectedDirectory $postgresDataRoot
    New-ProtectedDirectory $foundationRoot 'ReadAndExecute'
    New-ProtectedDirectory $releaseRoot 'ReadAndExecute'
    New-ProtectedDirectory $appRoot 'ReadAndExecute'
    New-ProtectedDirectory $nodeRoot 'ReadAndExecute'
    New-ProtectedDirectory $pgRoot 'ReadAndExecute'
    New-ProtectedDirectory $script:toolsRoot
    New-ProtectedDirectory (Join-Path $edgeDataRoot 'config') 'ReadAndExecute'
    New-ProtectedDirectory (Join-Path $edgeDataRoot 'logs') 'Modify'
    New-ProtectedDirectory (Join-Path $postgresDataRoot '18')
    New-ProtectedDirectory $pgData
    New-ProtectedDirectory $script:privateRoot
    New-ProtectedDirectory $recordRoot
    Expand-VerifiedPlan $appPlan
    Expand-VerifiedPlan $toolsPlan
    Expand-VerifiedPlan $nodePlan
    Expand-VerifiedPlan $postgresPlan
    $edgeWrapper = Join-Path $foundationRoot 'PickChickEdge.exe'
    $destination = [IO.File]::Open($edgeWrapper, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try { $winswFile.CopyTo($destination); $destination.Flush($true) } finally { $destination.Dispose() }
    $nodeVersion = & $script:nodeExe --version
    if ($LASTEXITCODE -ne 0 -or "$nodeVersion".Trim() -ne 'v24.21.0') { throw 'Node startup/version check failed.' }
    $postgresVersion = & (Join-Path $script:pgBin 'postgres.exe') --version
    if ($LASTEXITCODE -ne 0 -or "$postgresVersion".Trim() -ne 'postgres (PostgreSQL) 18.6') { throw 'PostgreSQL startup/version check failed.' }
    $os = Get-CimInstance Win32_OperatingSystem
    # Later tools read this record; its sourceCommit names the foundation layout, not the runtime.
    $record = [ordered]@{
        stage = 'files_prepared_only'; recordedAt = [DateTime]::UtcNow.ToString('o'); branchId = $branch
        releaseName = $FoundationRelease; sourceCommit = $FoundationCommit; windowsVersion = $os.Version
        serviceRoot = $foundationRoot; operatorRoot = $script:toolsRoot; postgresBinaries = $pgRoot
        runtimeSha256 = $RuntimeSha256.ToLowerInvariant(); nodeSha256 = $NodeSha256; postgresSha256 = $PostgresSha256; winSwSha256 = $WinSwSha256
        nodeVersionVerified = $true; postgresVersionVerified = $true
        databaseInitialized = $false; credentialsIssued = $false; migrationsApplied = $false
        servicesRegistered = $false; healthVerified = $false; fulfillmentEnabled = $false
        installedBy = 'point-install'; runtimeCommit = $SourceCommit
    }
    Write-PrivateText (Join-Path $script:toolsRoot 'foundation-stage1.json') ($record | ConvertTo-Json -Depth 3)

    # 3. Secrets, born here.
    $installId = [guid]::NewGuid().ToString()
    $foundationSecrets = [ordered]@{ pickchick_bootstrap = New-Secret; pickchick_edge_owner = New-Secret; pickchick_edge_runtime = New-Secret }
    $serviceSecrets = [ordered]@{}
    foreach ($role in @('pickchick_fulfillment_sync', 'pickchick_device_access_sync', 'pickchick_pos_sync', 'pickchick_menu_sync', 'pickchick_edge_backup')) { $serviceSecrets[$role] = New-Secret }
    $script:secrets = @($foundationSecrets.Values) + @($serviceSecrets.Values)
    Write-PrivateText (Join-Path $script:privateRoot 'foundation-credentials.json') (([ordered]@{ format = 'pickchick-native-secrets-v1'; installId = $installId; branchId = $branch; passwords = $foundationSecrets }) | ConvertTo-Json -Depth 3)
    Write-PrivateText (Join-Path $script:privateRoot 'service-credentials.json') (([ordered]@{ format = 'pickchick-point-services-v1'; passwords = $serviceSecrets }) | ConvertTo-Json -Depth 3)

    # 4. PostgreSQL cluster and service (as stage 2).
    $pwFile = Join-Path $script:privateRoot 'initdb-password.tmp'
    Write-PrivateText $pwFile ($foundationSecrets.pickchick_bootstrap + "`n")
    try {
        $null = Invoke-Step (Join-Path $script:pgBin 'initdb.exe') @('-D', $pgData, '--username=pickchick_bootstrap', ('--pwfile=' + $pwFile), '--encoding=UTF8', '--locale=C', '--data-checksums', '--auth-host=scram-sha-256', '--auth-local=scram-sha-256', '--no-clean') 'initdb'
    } finally { if (Test-Path -LiteralPath $pwFile) { [IO.File]::Delete($pwFile) } }
    $pgConfig = @"
listen_addresses = '127.0.0.1'
port = 55433
password_encryption = 'scram-sha-256'
max_connections = 40
shared_buffers = '128MB'
timezone = 'Asia/Almaty'
logging_collector = on
log_directory = 'log'
log_filename = 'postgresql-%a.log'
log_rotation_age = '1d'
log_rotation_size = '10MB'
log_truncate_on_rotation = on
log_statement = 'none'
log_min_error_statement = 'panic'
log_parameter_max_length_on_error = 0
"@
    Write-PrivateText (Join-Path $pgData 'postgresql.conf') ($pgConfig + "`n") -Replace
    Write-PrivateText (Join-Path $pgData 'pg_hba.conf') "host all all 127.0.0.1/32 scram-sha-256`nhost all all ::0/0 reject`nhost all all 0.0.0.0/0 reject`n" -Replace
    $pgCtl = Join-Path $script:pgBin 'pg_ctl.exe'
    $null = Invoke-Step $pgCtl @('register', '-D', $pgData, '-N', 'PickChickPostgres', '-U', 'NT SERVICE\PickChickPostgres', '-S', 'demand', '-t', '30') 'register-postgres'
    $pgSid = ([Security.Principal.NTAccount]::new('NT SERVICE\PickChickPostgres')).Translate([Security.Principal.SecurityIdentifier]).Value
    Set-ServiceDirectoryAcl $pgRoot @{ 'S-1-5-19' = 'ReadAndExecute'; $pgSid = 'ReadAndExecute' }
    Set-ServiceDirectoryAcl $pgData @{ $pgSid = 'Modify' }
    # pg_ctl gives the first start 30 s; on a fresh computer antivirus can read the new binaries longer.
    for ($attempt = 1; ; $attempt++) {
        try {
            Start-Service -Name PickChickPostgres
            (Get-Service PickChickPostgres).WaitForStatus('Running', [TimeSpan]::FromSeconds(40))
            break
        } catch {
            if ($attempt -ge 3) { throw }
            Start-Sleep -Seconds 10
        }
    }

    # 5. Database at head: roles, migrations and service privileges in one helper.
    $installed = Invoke-Step $script:nodeExe @((Join-Path $script:toolsRoot 'infra\windows\point-server-install-db.mjs'), 'install', $script:toolsRoot, $branch, $pgData) 'database-install' 600 | ConvertFrom-Json
    if (-not $installed.installed -or $installed.migrations -ne $HeadSchema -or $installed.systemIdentifier -notmatch '^\d{10,20}$') { throw 'Database installation result differs.' }
    Write-BackupCredential $backupStateRoot $serviceSecrets.pickchick_edge_backup

    # 6. Edge on the runtime of this release.
    $envCommon = "APP_ENV=local`nEDGE_BRANCH_ID=$branch`nEDGE_PORT=3101`nEDGE_FULFILLMENT_ENABLED=false`n"
    Write-PrivateText $ownerEnv ($envCommon + 'EDGE_DATABASE_URL=postgresql://pickchick_edge_owner:' + $foundationSecrets.pickchick_edge_owner + "@127.0.0.1:55433/pickchick_edge`n")
    Write-PrivateText $runtimeEnv ($envCommon + 'EDGE_DATABASE_URL=postgresql://pickchick_edge_runtime:' + $foundationSecrets.pickchick_edge_runtime + "@127.0.0.1:55433/pickchick_edge`n")
    $e = { param($v) [Security.SecurityElement]::Escape($v) }
    $xml = @"
<service>
  <id>PickChickEdge</id><name>PickChick Edge</name>
  <description>Local PickChick foundation. Restaurant provisioning is separate.</description>
  <executable>$(& $e $script:nodeExe)</executable><arguments>--env-file="$(& $e $runtimeEnv)" "$(& $e (Join-Path $appRoot 'dist\main.js'))"</arguments>
  <workingdirectory>$(& $e $appRoot)</workingdirectory>
  <serviceaccount><domain>NT AUTHORITY</domain><user>LocalService</user></serviceaccount>
  <startmode>Automatic</startmode><delayedAutoStart>true</delayedAutoStart>
  <depend>PickChickPostgres</depend><stoptimeout>30 sec</stoptimeout>
  <onfailure action="restart" delay="5 sec"/><onfailure action="restart" delay="15 sec"/><onfailure action="restart" delay="60 sec"/>
  <resetfailure>1 hour</resetfailure><logpath>$(& $e (Join-Path $edgeDataRoot 'logs'))</logpath>
  <log mode="roll-by-size"><sizeThreshold>10240</sizeThreshold><keepFiles>5</keepFiles></log>
</service>
"@
    $null = [xml]$xml
    $xmlPath = Join-Path $foundationRoot 'PickChickEdge.xml'
    Write-PrivateText $xmlPath $xml
    $null = Invoke-Step $edgeWrapper @('install') 'register-edge'
    Start-Service PickChickEdge
    (Get-Service PickChickEdge).WaitForStatus('Running', [TimeSpan]::FromSeconds(40))
    $deadline = [DateTime]::UtcNow.AddSeconds(60)
    do {
        $live = $null
        try { $live = Read-Edge '/health/live' } catch { }
        if ($live -and $live.Status -eq 200 -and $live.Body.alive) { break }
        Start-Sleep -Milliseconds 500
    } while ([DateTime]::UtcNow -lt $deadline)
    if (-not $live -or $live.Status -ne 200) { throw 'Edge did not become alive.' }
    $ready = Read-Edge '/health/ready'
    if ($ready.Body.dependencies.database -ne 'up') { throw 'Edge does not reach its database.' }
    Set-Service PickChickPostgres -StartupType Automatic

    # 7. Records in the form later tools read.
    Write-PrivateText (Join-Path $script:privateRoot 'foundation-state.json') (([ordered]@{
        format = 'pickchick-native-state-v1'; installId = $installId; branchId = $branch
        releaseName = $FoundationRelease; sourceCommit = $FoundationCommit; computerName = $env:COMPUTERNAME; operatorSid = $script:OperatorSid.Value
        credentialsReady = $true; clusterReady = $true; pgRegistered = $true; databaseReady = $true
        migrationsReady = $true; edgeRegistered = $true; complete = $true; branchReady = [bool]$ready.Body.ready
        systemIdentifier = $installed.systemIdentifier; updatedAt = [DateTime]::UtcNow.ToString('o'); rebootVerified = $false; wanVerified = $false
        installedBy = 'point-install'; runtimeCommit = $SourceCommit
    }) | ConvertTo-Json -Depth 3)
    Write-PrivateText (Join-Path $recordRoot 'original-0.xml') $xml
    Write-PrivateText (Join-Path $recordRoot 'completed.json') (([ordered]@{
        sourceCommit = $SourceCommit; schema = $HeadSchema; completedAt = [DateTime]::UtcNow.ToString('o')
        phase = 'core'; runtimeSha256 = $RuntimeSha256.ToLowerInvariant(); systemIdentifier = $installed.systemIdentifier
    }) | ConvertTo-Json)
    Write-Output (([ordered]@{ event = 'point_core_installed'; schema = $HeadSchema; sourceCommit = $SourceCommit; branchReady = [bool]$ready.Body.ready }) | ConvertTo-Json -Compress)
} catch {
    Write-Warning 'The point core is not installed. Protected partial files are kept for inspection.'
    throw
} finally {
    for ($index = $handles.Count - 1; $index -ge 0; $index--) { $handles[$index].Dispose() }
    $script:secrets = @()
}
