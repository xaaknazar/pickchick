#Requires -Version 5.1
<#
.SYNOPSIS
Point server, phase 'services' (owner 02.12.2026): the back-office code makes this computer the
server of its point; tunnels, background services and the order streams, in one run.
.DESCRIPTION
Run in elevated 64-bit Windows PowerShell 5.1 after install-point-server.ps1 (phase 'core') of
the same release. Steps, each with one JSON progress line on standard output:
  1. directories of the services with their protected ACLs;
  2. the tunnel key (Windows ssh-keygen), private half owned by LocalService;
  3. the claim: the 4-digit code from -CodeFile (deleted after reading) and the public key go to
     the cloud once (point-install-claim.mjs); the answer lands in the private claim directory;
  4. every service file (point-services.mjs), the edge environment switched to the server identity;
  5. the WinSW services registered, Edge restarted on the new environment;
  6. the register sales stream bound in the edge database (point-streams-db.mjs pos);
  7. the services started in order, both private tunnels listening;
  8. the LAN gateway (TLS 3443, every address, desks link by back-office code, no kitchen
     screens yet: update-kitchen-lan-clients.ps1 adds them later);
  9. the kitchen of the point once the first back-office menu is active (point-streams-db.mjs
     fulfillment; waits up to -MenuWaitMinutes, then reports waiting_menu: run again with
     -KitchenOnly later);
 10. identity renewal (install-identity-rotation.ps1 next to this script, automatic, with the
     POS sync copy).
Nothing secret is printed. A stopped run is continued by running this phase again (03.12.2026,
as iiko applies its numbered steps in order): every step keeps what an earlier run of it left and
does the rest. Before the claim a new code is needed; after it the code file is not read, the
claim is never repeated (the point already has this server) and the files of the claim are used.
Only a claim without its tunnel key, or a broken claim directory, still needs 'Replace the point
server' in the back office and a new code.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][ValidatePattern('^[a-f0-9]{40}$')][string]$SourceCommit,
    [ValidatePattern('^https://[a-z0-9.-]+$')][string]$CloudOrigin = '',
    [string]$CodeFile = '',
    [ValidateRange(0, 60)][int]$MenuWaitMinutes = 10,
    [switch]$KitchenOnly
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$FoundationRelease = 'edge-0186902'
# The delivered files beside this script (install-identity-rotation.ps1, the LAN gateway); as in
# install-kitchen-lan.ps1, fall back to the invocation path when $PSScriptRoot is empty.
$scriptRoot = $PSScriptRoot
if (-not $scriptRoot -and $MyInvocation.MyCommand.Path) { $scriptRoot = Split-Path -Parent $MyInvocation.MyCommand.Path }
if (-not $scriptRoot) { throw 'The folder of this script is unknown.' }
$short = $SourceCommit.Substring(0, 7)
$program = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'PickChick'
$data = Join-Path ([Environment]::GetFolderPath('CommonApplicationData')) 'PickChick'
$appRoot = Join-Path $program ('Edge\edge-' + $short + '\app')
$toolsRoot = Join-Path $data ('EdgeTools\' + $FoundationRelease)
$privateRoot = Join-Path $toolsRoot 'private'
$ownerEnv = Join-Path $privateRoot 'edge-owner.env'
$recordRoot = Join-Path $data ('EdgeTools\point-install-' + $short)
$claimDir = Join-Path $recordRoot 'claim'
$servicesRecord = Join-Path $recordRoot 'services.json'
$script:logRoot = $recordRoot
$ssh = Join-Path $env:SystemRoot 'System32\OpenSSH\ssh.exe'
$keygen = Join-Path $env:SystemRoot 'System32\OpenSSH\ssh-keygen.exe'
$script:nodeExe = Join-Path $program ('Edge\' + $FoundationRelease + '\node\node.exe')
$wrapperSource = Join-Path $program ('Edge\' + $FoundationRelease + '\PickChickEdge.exe')
# LAN gateway (TLS 3443) in the layout of install-kitchen-lan.ps1, so that
# update-kitchen-lan-clients.ps1 later adds the kitchen screens to it.
$lanServiceRoot = Join-Path $program 'KitchenLAN'
$lanDataRoot = Join-Path $data 'KitchenLAN'
$lanPrivateRoot = Join-Path $lanDataRoot 'private'
$lanLogs = Join-Path $lanDataRoot 'logs'
$lanPort = 3443

function Write-Step([string]$Step, [hashtable]$Extra = @{}) {
    $line = [ordered]@{ event = 'point_services'; step = $Step }
    foreach ($key in $Extra.Keys) { $line[$key] = $Extra[$key] }
    Write-Output (($line | ConvertTo-Json -Compress))
}

function Quote-WindowsArgument([string]$Value) {
    if ($Value.Contains([char]0) -or $Value.Contains("`n") -or $Value.Contains("`r")) { throw 'Invalid process argument.' }
    $escaped = [regex]::Replace($Value, '(\\*)"', '$1$1\"')
    $escaped = [regex]::Replace($escaped, '(\\+)$', '$1$1')
    return '"' + $escaped + '"'
}

function Write-PrivateText([string]$Path, [string]$Text, [switch]$Replace) {
    $mode = if ($Replace) { [IO.FileMode]::Create } else { [IO.FileMode]::CreateNew }
    $bytes = [Text.UTF8Encoding]::new($false).GetBytes($Text)
    $stream = [IO.File]::Open($Path, $mode, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try { $stream.Write($bytes, 0, $bytes.Length); $stream.Flush($true) } finally { $stream.Dispose() }
}

# One native step with a clean environment; output kept in a protected log, never printed.
function Invoke-Native([string]$Exe, [string]$ArgumentText, [string]$Step, [string]$InputText = $null, [int]$TimeoutSeconds = 180, [switch]$AllowFailure) {
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = $Exe
    $start.Arguments = $ArgumentText
    $start.WorkingDirectory = $toolsRoot
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.RedirectStandardInput = $true
    # Node writes UTF-8; the console code page (866) turned the point name into mojibake.
    $start.StandardOutputEncoding = [Text.UTF8Encoding]::new($false)
    $start.StandardErrorEncoding = [Text.UTF8Encoding]::new($false)
    $start.EnvironmentVariables.Clear()
    foreach ($key in @('SystemRoot', 'WINDIR', 'ComSpec', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'ProgramData', 'SystemDrive', 'ProgramFiles')) {
        $value = [Environment]::GetEnvironmentVariable($key)
        if ($value) { $start.EnvironmentVariables[$key] = $value }
    }
    $start.EnvironmentVariables['PATH'] = ([IO.Path]::GetDirectoryName($script:nodeExe), (Join-Path $env:SystemRoot 'System32')) -join ';'
    $process = [Diagnostics.Process]::new()
    $process.StartInfo = $start
    try {
        if (-not $process.Start()) { throw "Could not start step: $Step" }
        $outputTask = $process.StandardOutput.ReadToEndAsync()
        $errorTask = $process.StandardError.ReadToEndAsync()
        if ($null -ne $InputText) { $process.StandardInput.Write($InputText) }
        $process.StandardInput.Close()
        if (-not $process.WaitForExit($TimeoutSeconds * 1000)) { $process.Kill(); throw "Step timed out: $Step" }
        $output = $outputTask.GetAwaiter().GetResult()
        $diagnostic = $errorTask.GetAwaiter().GetResult()
        # Standard output of the helpers carries no secrets; standard error one code word.
        Write-PrivateText (Join-Path $script:logRoot ($Step + '.log')) ($output + "`n" + $diagnostic) -Replace
        if ($process.ExitCode -ne 0 -and -not $AllowFailure) { throw "Step failed: $Step (exit $($process.ExitCode)); see its protected log." }
        return [pscustomobject]@{ ExitCode = $process.ExitCode; Output = $output.Trim(); Error = $diagnostic.Trim() }
    } finally { $process.Dispose() }
}

function Invoke-Node([string[]]$Arguments, [string]$Step, [string]$InputText = $null, [int]$TimeoutSeconds = 180, [switch]$AllowFailure) {
    $text = ($Arguments | ForEach-Object { Quote-WindowsArgument $_ }) -join ' '
    return Invoke-Native $script:nodeExe $text $Step $InputText $TimeoutSeconds -AllowFailure:$AllowFailure
}

function New-Acl([string]$Access, [bool]$Directory) {
    $acl = if ($Directory) { [Security.AccessControl.DirectorySecurity]::new() } else { [Security.AccessControl.FileSecurity]::new() }
    $acl.SetAccessRuleProtection($true, $false)
    $owner = if ($Access -ceq 'key') { 'S-1-5-19' } else { 'S-1-5-32-544' }
    $acl.SetOwner([Security.Principal.SecurityIdentifier]::new($owner))
    $inherit = if ($Directory) { [Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit' } else { [Security.AccessControl.InheritanceFlags]::None }
    $grants = @(@('S-1-5-18', 'FullControl'), @('S-1-5-32-544', 'FullControl'))
    switch ($Access) {
        'private' { }
        'read' { $grants += , @('S-1-5-19', 'ReadAndExecute') }
        'identity' { $grants += , @('S-1-5-19', 'ReadAndExecute') }
        'key' { $grants += , @('S-1-5-19', 'Read') }
        'modify' { $grants += , @('S-1-5-19', 'Modify') }
        default { throw 'Unknown access.' }
    }
    foreach ($grant in $grants) {
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
            [Security.Principal.SecurityIdentifier]::new($grant[0]), [Security.AccessControl.FileSystemRights]$grant[1], $inherit,
            [Security.AccessControl.PropagationFlags]::None, [Security.AccessControl.AccessControlType]::Allow))
    }
    return $acl
}

function Assert-OrdinaryPath([string]$Path) {
    if ($Path -notmatch '^[A-Za-z]:\\' -or $Path.Substring(2).Contains(':')) { throw 'Unexpected path.' }
    $cursor = [IO.Path]::GetFullPath($Path)
    while ($cursor) {
        if (Test-Path -LiteralPath $cursor) {
            if (((Get-Item -LiteralPath $cursor -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'Reparse path rejected.' }
        }
        $parent = [IO.Directory]::GetParent($cursor)
        $cursor = if ($null -eq $parent) { $null } else { $parent.FullName }
    }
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

function Wait-EdgeDatabase {
    $deadline = [DateTime]::UtcNow.AddSeconds(90)
    do {
        $ready = $null
        try { $ready = Read-Edge '/health/ready' } catch { }
        if ($ready -and $ready.Body.dependencies.database -eq 'up') { return }
        Start-Sleep -Seconds 1
    } while ([DateTime]::UtcNow -lt $deadline)
    throw 'Edge did not return on the server environment.'
}

function Wait-Listener([string]$Service, [int]$Port) {
    $deadline = [DateTime]::UtcNow.AddSeconds(60)
    do {
        $listeners = @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)
        if ($listeners.Count) { break }
        Start-Sleep -Milliseconds 500
    } while ([DateTime]::UtcNow -lt $deadline)
    if ($listeners.Count -ne 1 -or $listeners[0].LocalAddress -ne '127.0.0.1') { throw "Private tunnel did not open: $Service" }
    $process = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $listeners[0].OwningProcess)
    $installed = Get-CimInstance Win32_Service -Filter "Name='$Service'"
    if ($process.ExecutablePath -ine $ssh -or $process.ParentProcessId -ne $installed.ProcessId -or $installed.StartName -ine 'NT AUTHORITY\LocalService') {
        throw "Unexpected tunnel listener: $Service"
    }
}

function Invoke-Kitchen {
    # The first back-office menu arrives through menu sync; the kitchen follows it.
    $deadline = [DateTime]::UtcNow.AddMinutes($MenuWaitMinutes)
    do {
        $result = Invoke-Node @(('--env-file=' + $ownerEnv), (Join-Path $appRoot 'infra\windows\point-streams-db.mjs'), 'fulfillment', $appRoot, $claimDir) 'kitchen' -AllowFailure
        # A menu the kitchen cannot route is reported, the running services stay as they are.
        if ($result.ExitCode -ne 0) { return [pscustomobject]@{ state = 'kitchen_failed' } }
        $state = ($result.Output | ConvertFrom-Json)
        if ($state.state -ceq 'provisioned') { return $state }
        Start-Sleep -Seconds 15
    } while ([DateTime]::UtcNow -lt $deadline)
    return $state
}

# Private IPv4 of the interface that carries the default route (the restaurant router).
function Get-LanAddress {
    $route = @(Get-NetRoute -AddressFamily IPv4 -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | Sort-Object { $_.RouteMetric + $_.InterfaceMetric })
    foreach ($candidate in $route) {
        foreach ($ip in @(Get-NetIPAddress -AddressFamily IPv4 -InterfaceIndex $candidate.InterfaceIndex -ErrorAction SilentlyContinue | Where-Object { $_.AddressState -eq 'Preferred' })) {
            $parsed = $null
            if (-not [Net.IPAddress]::TryParse($ip.IPAddress, [ref]$parsed)) { continue }
            $b = $parsed.GetAddressBytes()
            if ($b[0] -eq 10 -or ($b[0] -eq 172 -and $b[1] -ge 16 -and $b[1] -le 31) -or ($b[0] -eq 192 -and $b[1] -eq 168)) {
                return [pscustomobject]@{ Address = $parsed.ToString(); InterfaceIndex = $candidate.InterfaceIndex }
            }
        }
    }
    throw 'This computer has no private network address behind a router. Connect it to the point network and run the installation again.'
}

function Get-FileSha256([string]$Path) {
    $stream = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
    try {
        $hash = [Security.Cryptography.SHA256]::Create()
        try { return [BitConverter]::ToString($hash.ComputeHash($stream)).Replace('-', '').ToLowerInvariant() } finally { $hash.Dispose() }
    } finally { $stream.Dispose() }
}

# The LAN gateway of a new point server: listens on every address of the server (anyAddress, the
# router may change the address), no clients yet, and posPairing on, so the desks of the point,
# this computer's own desk over 127.0.0.1 included, link themselves with a back-office code.
# Same files, ACLs, service and record as install-kitchen-lan.ps1 + update-kitchen-lan-clients.ps1
# (format pickchick-kitchen-lan-v2), so the kitchen screens are added later by the updater.
function Install-LanGateway([string]$BranchLabel) {
    $lan = Get-LanAddress
    $connection = @(Get-NetConnectionProfile -InterfaceIndex $lan.InterfaceIndex -ErrorAction SilentlyContinue)
    if ($connection.Count -and [string]$connection[0].NetworkCategory -ceq 'Public') {
        # The rule admits Private and Domain networks only; the point network is private.
        Set-NetConnectionProfile -InterfaceIndex $lan.InterfaceIndex -NetworkCategory Private
    }
    $null = [IO.Directory]::CreateDirectory($lanServiceRoot, (New-Acl 'read' $true))
    $null = [IO.Directory]::CreateDirectory($lanDataRoot, (New-Acl 'private' $true))
    $null = [IO.Directory]::CreateDirectory($lanPrivateRoot, (New-Acl 'read' $true))
    $null = [IO.Directory]::CreateDirectory($lanLogs, (New-Acl 'modify' $true))
    $gateway = Join-Path $lanServiceRoot 'kitchen-lan-gateway.mjs'
    $profiles = Join-Path $lanServiceRoot 'lan-route-profiles.mjs'
    $check = Join-Path $lanServiceRoot 'kitchen-lan-check.mjs'
    foreach ($pair in @(@('kitchen-lan-gateway.mjs', $gateway), @('lan-route-profiles.mjs', $profiles), @('kitchen-lan-check.mjs', $check))) {
        $source = Join-Path $scriptRoot $pair[0]
        Assert-OrdinaryPath $source
        [IO.File]::Copy($source, $pair[1], $false)
    }
    $image = Join-Path $lanServiceRoot 'PickChickKitchenLAN.exe'
    [IO.File]::Copy($wrapperSource, $image, $false)
    $configPath = Join-Path $lanPrivateRoot 'gateway.json'
    $pfxPath = Join-Path $lanPrivateRoot 'server.pfx'
    $random = [byte[]]::new(48)
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($random) } finally { $rng.Dispose() }
    $passphrase = [Convert]::ToBase64String($random); [Array]::Clear($random, 0, $random.Length)
    $secure = ConvertTo-SecureString $passphrase -AsPlainText -Force
    # CertSign as in install-kitchen-lan.ps1: Electron accepts the pinned self-signed certificate
    # as its own issuer only with keyCertSign.
    $cert = New-SelfSignedCertificate -Type SSLServerAuthentication -KeyUsage DigitalSignature,KeyEncipherment,CertSign -Subject 'CN=PickChick Kitchen LAN' -KeyAlgorithm RSA -KeyLength 3072 -HashAlgorithm SHA256 -KeyExportPolicy Exportable -CertStoreLocation 'Cert:\LocalMachine\My' -NotAfter (Get-Date).AddYears(1) -TextExtension @("2.5.29.17={text}IPAddress=$($lan.Address)")
    $null = Export-PfxCertificate -Cert $cert -FilePath $pfxPath -Password $secure -CryptoAlgorithmOption AES256_SHA256 -ChainOption EndEntityCertOnly -NoProperties
    $secure.Dispose()
    Write-PrivateText $configPath (([ordered]@{
        bindAddress = $lan.Address; port = $lanPort; anyAddress = $true; posPairing = $true; clients = @()
        edgePort = 3101; pfxPath = $pfxPath; passphrase = $passphrase
    }) | ConvertTo-Json -Depth 3)
    $passphrase = $null
    foreach ($path in @($configPath, $pfxPath)) { Set-Acl -LiteralPath $path -AclObject (New-Acl 'read' $false) }
    $checked = Invoke-Node @($gateway, '--check', $configPath) 'lan-check-config' -AllowFailure
    if ($checked.ExitCode -ne 0 -or $checked.Output -notmatch '"LAN_GATEWAY_CONFIG_OK"') { throw 'The LAN gateway refused its configuration.' }
    $pem = "-----BEGIN CERTIFICATE-----`n" + [Convert]::ToBase64String($cert.RawData, [Base64FormattingOptions]::InsertLineBreaks).Replace("`r`n", "`n") + "`n-----END CERTIFICATE-----`n"
    $publicPath = Join-Path $lanDataRoot 'public-kitchen-config.json'
    Write-PrivateText $publicPath (([ordered]@{ edgeHost = $lan.Address; edgePort = $lanPort; edgeCertificatePem = $pem; branchLabel = $BranchLabel }) | ConvertTo-Json)
    Write-PrivateText (Join-Path $lanDataRoot 'public-lan-config.json') (([ordered]@{ edgeHost = $lan.Address; edgePort = $lanPort; edgeCertificatePem = $pem; branchLabel = $BranchLabel }) | ConvertTo-Json -Compress)
    $esc = { param([string]$v) [Security.SecurityElement]::Escape($v) }
    Write-PrivateText (Join-Path $lanServiceRoot 'PickChickKitchenLAN.xml') @"
<service>
  <id>PickChickKitchenLAN</id><name>PickChick Kitchen LAN</name>
  <description>Authenticated kitchen and cash desk access through pinned TLS on the restaurant network.</description>
  <executable>$(& $esc $script:nodeExe)</executable>
  <arguments>&quot;$(& $esc $gateway)&quot; &quot;$(& $esc $configPath)&quot;</arguments>
  <workingdirectory>$(& $esc $lanServiceRoot)</workingdirectory>
  <serviceaccount><domain>NT AUTHORITY</domain><user>LocalService</user></serviceaccount>
  <startmode>Automatic</startmode><delayedAutoStart>true</delayedAutoStart>
  <depend>PickChickEdge</depend><stoptimeout>15 sec</stoptimeout>
  <onfailure action="restart" delay="5 sec"/><onfailure action="restart" delay="15 sec"/><onfailure action="restart" delay="60 sec"/>
  <resetfailure>1 hour</resetfailure><logpath>$(& $esc $lanLogs)</logpath>
  <log mode="roll-by-size"><sizeThreshold>10240</sizeThreshold><keepFiles>5</keepFiles></log>
</service>
"@
    $null = Invoke-Native $image 'install' 'register-PickChickKitchenLAN'
    # Any address of this computer, the local subnet only, private and domain networks only.
    $null = New-NetFirewallRule -Name PickChickKitchenLAN -DisplayName 'PickChick LAN TLS only' -Direction Inbound -Action Allow -Enabled True -Profile Private, Domain -Protocol TCP -LocalAddress Any -LocalPort $lanPort -RemoteAddress LocalSubnet -Program $script:nodeExe
    Start-Service -Name PickChickKitchenLAN
    (Get-Service PickChickKitchenLAN).WaitForStatus('Running', [TimeSpan]::FromSeconds(30))
    $deadline = [DateTime]::UtcNow.AddSeconds(30)
    do {
        $listeners = @(Get-NetTCPConnection -LocalPort $lanPort -State Listen -ErrorAction SilentlyContinue)
        if ($listeners.Count) { break }
        Start-Sleep -Milliseconds 500
    } while ([DateTime]::UtcNow -lt $deadline)
    $installed = Get-CimInstance Win32_Service -Filter "Name='PickChickKitchenLAN'"
    if ($listeners.Count -ne 1 -or $listeners[0].LocalAddress -ne '0.0.0.0') { throw 'The LAN gateway did not open its port.' }
    $process = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $listeners[0].OwningProcess)
    if ($process.ExecutablePath -ine $script:nodeExe -or $process.ParentProcessId -ne $installed.ProcessId -or $installed.StartName -ine 'NT AUTHORITY\LocalService') { throw 'Unexpected LAN gateway listener.' }
    $null = Invoke-Node @($check, $publicPath, '--loopback') 'lan-check'
    $certificateSha256 = [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($cert.RawData)).Replace('-', '').ToLowerInvariant()
    Write-PrivateText (Join-Path $lanDataRoot 'installation.json') (([ordered]@{
        format = 'pickchick-kitchen-lan-v2'; completed = $true; cashierAddress = $lan.Address; configFormat = 'clients'
        anyAddress = $true; posPairing = 'on'; clients = @()
        certificateSha256 = $certificateSha256; certificateExpiresAt = $cert.NotAfter.ToUniversalTime().ToString('o')
        gatewaySha256 = (Get-FileSha256 $gateway); checkSha256 = (Get-FileSha256 $check); profilesSha256 = (Get-FileSha256 $profiles)
        installedBy = 'install-point-services.ps1'; checkedAt = [DateTime]::UtcNow.ToString('o')
    }) | ConvertTo-Json -Depth 3)
    return [pscustomobject]@{ Address = $lan.Address; CertificateSha256 = $certificateSha256 }
}

# A continued run: the gateway this phase finished is kept (and started); a half-made one is
# removed so that Install-LanGateway makes it again; one installed otherwise is refused.
function Resume-LanGateway {
    $record = Join-Path $lanDataRoot 'installation.json'
    if (Test-Path -LiteralPath $record -PathType Leaf) {
        $done = [IO.File]::ReadAllText($record) | ConvertFrom-Json
        if ($done.installedBy -cne 'install-point-services.ps1' -or -not $done.completed) { throw 'A LAN gateway is already installed on this computer; nothing was changed.' }
        Start-Service -Name PickChickKitchenLAN
        (Get-Service PickChickKitchenLAN).WaitForStatus('Running', [TimeSpan]::FromSeconds(30))
        return [pscustomobject]@{ Address = [string]$done.cashierAddress; CertificateSha256 = [string]$done.certificateSha256 }
    }
    if (Get-Service -Name PickChickKitchenLAN -ErrorAction SilentlyContinue) {
        Stop-Service -Name PickChickKitchenLAN -Force -ErrorAction SilentlyContinue
        $null = & (Join-Path $env:SystemRoot 'System32\sc.exe') delete PickChickKitchenLAN
        $deadline = [DateTime]::UtcNow.AddSeconds(30)
        while ((Get-Service -Name PickChickKitchenLAN -ErrorAction SilentlyContinue) -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 500 }
        if (Get-Service -Name PickChickKitchenLAN -ErrorAction SilentlyContinue) { throw 'The half-made LAN gateway could not be removed.' }
    }
    Remove-NetFirewallRule -Name PickChickKitchenLAN -ErrorAction SilentlyContinue
    foreach ($path in @($lanServiceRoot, $lanDataRoot)) {
        if (Test-Path -LiteralPath $path) { Assert-OrdinaryPath $path; Remove-Item -LiteralPath $path -Recurse -Force }
    }
    return $null
}

if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT -or -not [Environment]::Is64BitProcess -or $PSVersionTable.PSEdition -ne 'Desktop') {
    throw 'Use elevated 64-bit Windows PowerShell 5.1.'
}
if (-not ([Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'An elevated administrator shell is required.'
}
foreach ($path in @($program, $data, $script:nodeExe, $wrapperSource, $appRoot, $toolsRoot, $recordRoot)) { Assert-OrdinaryPath $path }
$core = Join-Path $recordRoot 'completed.json'
if (-not (Test-Path -LiteralPath $core -PathType Leaf)) { throw 'The point core of this release is not installed (install-point-server.ps1).' }
$coreRecord = [IO.File]::ReadAllText($core) | ConvertFrom-Json
if ($coreRecord.phase -cne 'core' -or $coreRecord.sourceCommit -cne $SourceCommit) { throw 'The point core belongs to another release.' }

if ($KitchenOnly) {
    if (-not (Test-Path -LiteralPath $servicesRecord -PathType Leaf)) { throw 'The services of this point are not installed.' }
    $kitchen = Invoke-Kitchen
    Write-Step 'kitchen' @{ state = [string]$kitchen.state }
    return
}

if (Test-Path -LiteralPath $servicesRecord) { throw 'The services phase already ran on this computer; nothing was repeated.' }
# A claim directory without services.json: an earlier run of this phase stopped; continue it.
$resume = Test-Path -LiteralPath $claimDir
$claimIdentity = Join-Path $claimDir 'device-identity.json'
$alreadyClaimed = Test-Path -LiteralPath $claimIdentity -PathType Leaf
if ($resume) {
    Assert-OrdinaryPath $claimDir
    $claimFiles = @(Get-ChildItem -LiteralPath $claimDir -Force)
    # writeClaim writes device-identity.json first: other files without it are a broken claim.
    if (-not $alreadyClaimed -and $claimFiles.Count) { throw 'The claim of this computer is incomplete. Replace the point server in the back office and install from a new code.' }
}
if ($alreadyClaimed) {
    # The code is not needed any more; it is never sent twice.
    if ($CodeFile -and (Test-Path -LiteralPath $CodeFile -PathType Leaf)) { Assert-OrdinaryPath $CodeFile; [IO.File]::Delete($CodeFile) }
} elseif (-not $CloudOrigin -or -not $CodeFile) { throw 'The cloud origin and the code file are required.' }
if ($resume) { Write-Step 'resume' @{ claimed = $alreadyClaimed } }
if (-not $resume) {
    foreach ($name in @('PickChickFulfillmentTunnel', 'PickChickSyncTunnel', 'PickChickFulfillmentWorker', 'PickChickMenuSyncWorker', 'PickChickDeviceAccessWorker', 'PickChickPosSync')) {
        if (Get-Service -Name $name -ErrorAction SilentlyContinue) { throw 'A service of this phase already exists; nothing was changed.' }
    }
    foreach ($port in @(43100, 43110)) {
        if (@(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue).Count) { throw 'A tunnel port is occupied.' }
    }
    if ((Get-Service -Name PickChickKitchenLAN -ErrorAction SilentlyContinue) -or (Test-Path -LiteralPath $lanServiceRoot) -or (Test-Path -LiteralPath $lanDataRoot) -or (Get-NetFirewallRule -Name PickChickKitchenLAN -ErrorAction SilentlyContinue)) {
        throw 'A LAN gateway is already installed on this computer; nothing was changed.'
    }
    if (@(Get-NetTCPConnection -LocalPort $lanPort -State Listen -ErrorAction SilentlyContinue).Count) { throw 'The LAN port 3443 is occupied.' }
}
foreach ($name in @('kitchen-lan-gateway.mjs', 'lan-route-profiles.mjs', 'kitchen-lan-check.mjs')) {
    if (-not (Test-Path -LiteralPath (Join-Path $scriptRoot $name) -PathType Leaf)) { throw 'The LAN gateway files are missing next to this script.' }
}
$null = Get-LanAddress
foreach ($tool in @($ssh, $keygen)) {
    if (-not (Test-Path -LiteralPath $tool -PathType Leaf) -or (Get-AuthenticodeSignature -LiteralPath $tool).Status -ne 'Valid') {
        throw 'The Windows OpenSSH client is missing. Settings, Apps, Optional features: add ''OpenSSH Client'', then run the installation again.'
    }
}

# 1. Directories.
$layout = (Invoke-Node @((Join-Path $appRoot 'infra\windows\point-services.mjs'), 'layout', $SourceCommit) 'services-layout').Output | ConvertFrom-Json
foreach ($directory in $layout.directories) {
    Assert-OrdinaryPath $directory.path
    if (Test-Path -LiteralPath $directory.path) {
        if (-not $resume) { throw 'A directory of this phase already exists; nothing was overwritten.' }
        Set-Acl -LiteralPath $directory.path -AclObject (New-Acl $directory.access $true)
        continue
    }
    $null = [IO.Directory]::CreateDirectory($directory.path, (New-Acl $directory.access $true))
}
if (-not $resume) { $null = [IO.Directory]::CreateDirectory($claimDir, (New-Acl 'private' $true)) }
Write-Step 'directories'

# 2. Tunnel key, born here.
$key = [string]$layout.tunnel_key
$keyReady = (Test-Path -LiteralPath $key -PathType Leaf) -and (Test-Path -LiteralPath ($key + '.pub') -PathType Leaf)
if ($alreadyClaimed -and -not $keyReady) { throw 'The tunnel key this server gave the cloud is missing. Replace the point server in the back office and install from a new code.' }
if (-not $keyReady) {
    # Not claimed yet: a half-made key is made again.
    foreach ($path in @($key, ($key + '.pub'))) { if (Test-Path -LiteralPath $path) { [IO.File]::Delete($path) } }
    $null = Invoke-Native $keygen ('-q -t ed25519 -N "" -C pickchick-point-server -f ' + (Quote-WindowsArgument $key)) 'tunnel-key'
}
foreach ($path in @($key, ($key + '.pub'))) { if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw 'Tunnel key was not created.' } }
Set-Acl -LiteralPath $key -AclObject (New-Acl 'key' $false)
Set-Acl -LiteralPath ($key + '.pub') -AclObject (New-Acl 'read' $false)
Write-Step 'tunnel_key'

# 3. Claim: the code is read once and its file removed; a continued run uses the claim it has.
if ($alreadyClaimed) {
    $branchFile = Join-Path $claimDir 'branch.json'
    $branchName = if (Test-Path -LiteralPath $branchFile -PathType Leaf) { [string]([IO.File]::ReadAllText($branchFile) | ConvertFrom-Json).name } else { '' }
    $claimed = [pscustomobject]@{ branch_name = $branchName; desk = (Test-Path -LiteralPath (Join-Path $claimDir 'desk.json') -PathType Leaf) }
    Write-Step 'claimed' @{ branch_name = [string]$claimed.branch_name; desk = [bool]$claimed.desk; kept = $true }
} else {
    Assert-OrdinaryPath $CodeFile
    $codeItem = Get-Item -LiteralPath $CodeFile -Force
    if ($codeItem.PSIsContainer -or $codeItem.Length -gt 64) { throw 'Unexpected code file.' }
    $code = [IO.File]::ReadAllText($CodeFile).Trim()
    [IO.File]::Delete($CodeFile)
    $claim = Invoke-Node @((Join-Path $appRoot 'infra\windows\point-install-claim.mjs'), $CloudOrigin, $claimDir, ($key + '.pub')) 'claim' $code 60 -AllowFailure
    $code = $null
    if ($claim.ExitCode -ne 0) {
        $reason = if ($claim.Error -match '^[A-Z_]{4,20}$') { $claim.Error } else { 'FAILED' }
        Write-Step 'claim_failed' @{ code = $reason }
        throw "The cloud did not accept the code: $reason"
    }
    $claimed = $claim.Output | ConvertFrom-Json
    Write-Step 'claimed' @{ branch_name = [string]$claimed.branch_name; desk = [bool]$claimed.desk }
}

# 4. Service files; a continued run keeps the files an earlier run wrote (the identity may be
# renewed already) and writes the missing ones.
$writeArguments = @((Join-Path $appRoot 'infra\windows\point-services.mjs'), 'write', $toolsRoot, $claimDir, $SourceCommit)
if ($resume) { $writeArguments += '--resume' }
$written = (Invoke-Node $writeArguments 'services-write').Output | ConvertFrom-Json
foreach ($file in $written.files) {
    Assert-OrdinaryPath $file.path
    $access = if ($file.access -ceq 'identity') { 'identity' } else { [string]$file.access }
    Set-Acl -LiteralPath $file.path -AclObject (New-Acl $access $false)
}
Write-Step 'files' @{ count = @($written.files).Count }

# 5. Services registered; Edge on the server environment.
foreach ($service in $written.services) {
    Assert-OrdinaryPath $service.image
    if (-not (Test-Path -LiteralPath $service.image -PathType Leaf)) { [IO.File]::Copy($wrapperSource, $service.image, $false) }
    Set-Acl -LiteralPath $service.image -AclObject (New-Acl 'read' $false)
    if (-not (Get-Service -Name $service.id -ErrorAction SilentlyContinue)) { $null = Invoke-Native $service.image 'install' ('register-' + $service.id) }
}
Restart-Service -Name PickChickEdge
(Get-Service PickChickEdge).WaitForStatus('Running', [TimeSpan]::FromSeconds(40))
Wait-EdgeDatabase
Write-Step 'registered'

# 6. Register sales stream with the producer the cloud bound.
$null = Invoke-Node @(('--env-file=' + $ownerEnv), (Join-Path $appRoot 'infra\windows\point-streams-db.mjs'), 'pos', $appRoot, $claimDir) 'pos-stream'
Write-Step 'pos_stream'

# 7. Start in order; both tunnels must listen privately.
foreach ($name in $written.start_order) {
    Start-Service -Name $name
    (Get-Service $name).WaitForStatus('Running', [TimeSpan]::FromSeconds(40))
    $spec = @($written.services | Where-Object { $_.id -ceq $name })[0]
    if ($spec.PSObject.Properties.Name -contains 'listen') { Wait-Listener $name ([int]$spec.listen) }
}
Write-Step 'started'

# 8. LAN gateway: desks link by code, kitchen screens are added later. A continued run keeps a
# gateway this phase finished and makes a half-made one again.
$lan = $null
if ($resume) { $lan = Resume-LanGateway }
if (-not $lan) { $lan = Install-LanGateway ([string]$claimed.branch_name) }
Write-Step 'lan_gateway' @{ address = $lan.Address }

# 9. Kitchen after the first menu.
$kitchen = Invoke-Kitchen
Write-Step 'kitchen' @{ state = [string]$kitchen.state }

# 10. Identity renewal before the 30 days of the claimed identity run out.
$rotation = & (Join-Path $scriptRoot 'install-identity-rotation.ps1') -Mode Install -BranchId $written.branch_id -DeviceId $written.device_id -AutoRotate -IncludePosSync
Write-PrivateText (Join-Path $recordRoot 'identity-rotation.log') ([string]($rotation -join "`n")) -Replace
Write-Step 'identity_rotation'

# 11. The server's clock (iiko item 4, 03.12.2026): shifts, sign-in and the cloud's signed
# answers need the right time, and Windows Time was found stopped (Manual) on a monoblock.
# It now starts with Windows and syncs every hour. Not fatal: a failure here leaves the clock
# as it was and the register's header warns when it drifts past a minute.
$timeSync = $false
try {
    $system32 = Join-Path $env:SystemRoot 'System32'
    $null = Invoke-Native (Join-Path $system32 'sc.exe') 'config w32time start= delayed-auto' 'time-service'
    $ntpClient = 'HKLM:\SYSTEM\CurrentControlSet\Services\W32Time\TimeProviders\NtpClient'
    if (Test-Path -LiteralPath $ntpClient) { Set-ItemProperty -LiteralPath $ntpClient -Name 'SpecialPollInterval' -Type DWord -Value 3600 }
    $w32time = Get-Service -Name 'W32Time'
    if ($w32time.Status -ne 'Running') {
        Start-Service -Name 'W32Time'
        $w32time.WaitForStatus('Running', [TimeSpan]::FromSeconds(30))
    }
    $null = Invoke-Native (Join-Path $system32 'w32tm.exe') '/config /manualpeerlist:"time.windows.com,0x9 pool.ntp.org,0x9" /syncfromflags:manual /update' 'time-config'
    $null = Invoke-Native (Join-Path $system32 'w32tm.exe') '/resync /nowait' 'time-resync' -AllowFailure
    $timeSync = $true
} catch { $timeSync = $false }
Write-Step 'time_sync' @{ ok = $timeSync }

Write-PrivateText $servicesRecord (([ordered]@{
    sourceCommit = $SourceCommit; phase = 'services'; completedAt = [DateTime]::UtcNow.ToString('o')
    branchId = [string]$written.branch_id; deviceId = [string]$written.device_id
    services = @($written.start_order); kitchen = [string]$kitchen.state; desk = [bool]$claimed.desk
    lanAddress = $lan.Address; lanCertificateSha256 = $lan.CertificateSha256
}) | ConvertTo-Json)
Write-Step 'done' @{ kitchen = [string]$kitchen.state }
