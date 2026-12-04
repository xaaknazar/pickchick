#Requires -Version 5.1
# Clean Windows computer (GitHub windows-2022, elevated): the point core installer end to end.
param(
    [Parameter(Mandatory = $true)][guid]$BranchId,
    [Parameter(Mandatory = $true)][string]$SourceCommit,
    [Parameter(Mandatory = $true)][string]$RuntimeArchive,
    [Parameter(Mandatory = $true)][string]$RuntimeSha256,
    [Parameter(Mandatory = $true)][string]$NodeArchive,
    [Parameter(Mandatory = $true)][string]$PostgresArchive,
    [Parameter(Mandatory = $true)][string]$WinSwExecutable
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$installer = Join-Path $PSScriptRoot '..\..\infra\windows\install-point-server.ps1'
$program = 'C:\Program Files\PickChick'
$data = 'C:\ProgramData\PickChick'
$tools = Join-Path $data 'EdgeTools\edge-0186902'
$private = Join-Path $tools 'private'
$arguments = @{
    BranchId = $BranchId; SourceCommit = $SourceCommit; RuntimeArchive = $RuntimeArchive; RuntimeSha256 = $RuntimeSha256
    NodeArchive = $NodeArchive; PostgresArchive = $PostgresArchive; WinSwExecutable = $WinSwExecutable
}
function Show-Logs {
    if (Test-Path -LiteralPath $private) {
        foreach ($log in Get-ChildItem -LiteralPath $private -Filter '*.log') { Write-Host "---- $($log.Name)"; Get-Content -LiteralPath $log.FullName | Select-Object -Last 60 | Write-Host }
    }
    $edgeLogs = Join-Path $data 'Edge\logs'
    if (Test-Path -LiteralPath $edgeLogs) {
        foreach ($log in Get-ChildItem -LiteralPath $edgeLogs -File) { Write-Host "---- $($log.Name)"; Get-Content -LiteralPath $log.FullName | Select-Object -Last 60 | Write-Host }
    }
}
function Read-Edge([string]$Path) {
    $request = [Net.HttpWebRequest]::Create('http://127.0.0.1:3101' + $Path)
    $request.Proxy = $null; $request.Timeout = 5000
    $response = $null
    try { $response = $request.GetResponse() } catch [Net.WebException] { $response = $_.Exception.Response }
    try {
        $reader = [IO.StreamReader]::new($response.GetResponseStream())
        try { return [pscustomobject]@{ Status = [int]$response.StatusCode; Body = ($reader.ReadToEnd() | ConvertFrom-Json) } } finally { $reader.Dispose() }
    } finally { $response.Dispose() }
}

$short = $SourceCommit.Substring(0, 7)
try {
    $output = & $installer @arguments
    $result = $output | Select-Object -Last 1 | ConvertFrom-Json
    if ($result.event -ne 'point_core_installed' -or $result.schema -ne 31 -or $result.sourceCommit -ne $SourceCommit) { throw "Installer result differs: $output" }
    Write-Host "installed: $output"

    # Services, accounts and loopback listeners.
    $pg = Get-CimInstance Win32_Service -Filter "Name='PickChickPostgres'"
    $edge = Get-CimInstance Win32_Service -Filter "Name='PickChickEdge'"
    if ($pg.State -ne 'Running' -or $pg.StartName -ne 'NT SERVICE\PickChickPostgres' -or $pg.StartMode -ne 'Auto') { throw 'PostgreSQL service differs.' }
    if ($edge.State -ne 'Running' -or $edge.StartName -ne 'NT AUTHORITY\LocalService' -or $edge.PathName.Trim('"') -ne (Join-Path $program 'Edge\edge-0186902\PickChickEdge.exe')) { throw 'Edge service differs.' }
    foreach ($port in @(55433, 3101)) {
        $listen = @(Get-NetTCPConnection -State Listen -LocalPort $port)
        if (-not $listen.Count -or @($listen | Where-Object { $_.LocalAddress -ne '127.0.0.1' }).Count) { throw "Port $port is not loopback-only." }
    }
    $xml = [xml](Get-Content -LiteralPath (Join-Path $program 'Edge\edge-0186902\PickChickEdge.xml') -Raw)
    if ($xml.service.workingdirectory -ne (Join-Path $program "Edge\edge-$short\app")) { throw 'Edge is not bound to this release runtime.' }

    # Health: alive, database up, not ready until the cloud binds the branch.
    $live = Read-Edge '/health/live'
    $ready = Read-Edge '/health/ready'
    if ($live.Status -ne 200 -or -not $live.Body.alive) { throw 'Edge is not alive.' }
    if ($ready.Body.dependencies.database -ne 'up') { throw 'Edge database dependency is not up.' }
    if ($ready.Status -ne 503 -or $ready.Body.ready) { throw 'An unbound point must not report ready.' }

    # Records later tools read.
    $state = Get-Content -LiteralPath (Join-Path $private 'foundation-state.json') -Raw | ConvertFrom-Json
    if ($state.format -ne 'pickchick-native-state-v1' -or -not $state.complete -or $state.branchId -ne $BranchId.ToString() -or
        $state.computerName -ne $env:COMPUTERNAME -or $state.sourceCommit -ne '0186902b30b995ba49ab69346a2bcc1088bb3fa6' -or $state.systemIdentifier -notmatch '^\d{10,20}$') { throw 'Foundation state differs.' }
    $stage = Get-Content -LiteralPath (Join-Path $tools 'foundation-stage1.json') -Raw | ConvertFrom-Json
    if ($stage.sourceCommit -ne '0186902b30b995ba49ab69346a2bcc1088bb3fa6' -or -not $stage.nodeVersionVerified -or $stage.winSwSha256 -notmatch '^[a-f0-9]{64}$') { throw 'Stage record differs.' }
    $done = Get-Content -LiteralPath (Join-Path $data "EdgeTools\point-install-$short\completed.json") -Raw | ConvertFrom-Json
    if ($done.schema -ne 31 -or $done.sourceCommit -ne $SourceCommit -or $done.systemIdentifier -ne $state.systemIdentifier) { throw 'Install record differs.' }

    # Private files: protected and never printed.
    foreach ($file in @('foundation-credentials.json', 'service-credentials.json', 'edge-owner.env')) {
        $acl = Get-Acl -LiteralPath (Join-Path $private $file)
        foreach ($ace in $acl.Access) {
            $sid = $ace.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value
            if ($sid -notin @('S-1-5-18', 'S-1-5-32-544', ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value))) { throw "$file is readable by $sid" }
        }
    }
    $secrets = (Get-Content -LiteralPath (Join-Path $private 'service-credentials.json') -Raw | ConvertFrom-Json).passwords.PSObject.Properties.Value
    foreach ($secret in $secrets) { if (($output -join "`n").Contains($secret)) { throw 'A secret reached the installer output.' } }

    # Database at head, read back with the installed runtime and the owner login.
    $node = Join-Path $program 'Edge\edge-0186902\node\node.exe'
    $probe = @'
const{createRequire}=require('node:module');const{pathToFileURL}=require('node:url');
const root=process.argv[2];const{Client}=createRequire(root+'/package.json')('pg');
(async()=>{const c=new Client({connectionString:process.env.EDGE_DATABASE_URL});await c.connect();
const{privilegeCatalog}=await import(pathToFileURL(root+'/infra/windows/point-server-install-db.mjs').href);
const ledger=(await c.query("SELECT count(*)::int n FROM schema_migrations WHERE scope='edge'")).rows[0].n;
const catalog=await privilegeCatalog(c);await c.end();
console.log(JSON.stringify({ledger,rows:catalog.length,roles:catalog.filter(r=>r.startsWith('role|')).length}));})()
.catch(e=>{console.error(e.message);process.exit(1)});
'@
    $saved = $OutputEncoding
    try { $OutputEncoding = [Text.UTF8Encoding]::new($false); $read = $probe | & $node ('--env-file=' + (Join-Path $private 'edge-owner.env')) '-' $tools } finally { $OutputEncoding = $saved }
    if ($LASTEXITCODE -ne 0) { throw 'Database probe failed.' }
    $db = $read | ConvertFrom-Json
    if ($db.ledger -ne 31 -or $db.roles -ne 8) { throw "Database differs: $read" }
    Write-Host "database: $read"

    # The backup login's password waits where install-edge-backup.ps1 reads it, with that tool's
    # access (owner Administrators; only SYSTEM and Administrators), so copies can be set up later.
    $backupFile = Join-Path $data 'EdgeBackup\private\backup-db.json'
    foreach ($path in @((Join-Path $data 'EdgeBackup'), (Join-Path $data 'EdgeBackup\private'), $backupFile)) {
        $acl = Get-Acl -LiteralPath $path
        if (-not $acl.AreAccessRulesProtected -or $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne 'S-1-5-32-544') { throw "$path is not protected for the backup tool." }
        foreach ($ace in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
            if ($ace.AccessControlType -ne 'Allow' -or $ace.IdentityReference.Value -notin @('S-1-5-18', 'S-1-5-32-544')) { throw "$path is accessible to $($ace.IdentityReference.Value)" }
        }
    }
    $credential = Get-Content -LiteralPath $backupFile -Raw | ConvertFrom-Json
    $names = @($credential.PSObject.Properties.Name | Sort-Object) -join ','
    $servicePasswords = (Get-Content -LiteralPath (Join-Path $private 'service-credentials.json') -Raw | ConvertFrom-Json).passwords
    if ($names -cne 'format,password,role' -or $credential.format -cne 'pickchick-edge-backup-credential-v1' -or $credential.role -cne 'pickchick_edge_backup' -or
        $credential.password -cne $servicePasswords.pickchick_edge_backup) { throw 'Backup credential differs.' }

    # A second run on the installed computer is refused before any change.
    $refused = $false
    try { $null = & $installer @arguments 2>$null } catch { $refused = $_.Exception.Message -match 'already' }
    if (-not $refused) { throw 'A second install was not refused.' }
    if ((Get-Service PickChickEdge).Status -ne 'Running') { throw 'The refused run touched the running point.' }
    Write-Host 'PASS: clean Windows point core install'
} catch {
    Write-Host "FAILED: $($_.Exception.Message)"
    Write-Host $_.ScriptStackTrace
    Show-Logs
    exit 1
}
exit 0
