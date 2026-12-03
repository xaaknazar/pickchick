# Tests for infra/windows/move-point-server.ps1 (runbook docs/operations/point-server-move.md).
#   -Unit       pure functions: container, SID mapping, manifest lines, state rewrite (PowerShell 7 or 5.1)
#   -EndToEnd   elevated Windows PowerShell 5.1 on a disposable Windows machine (CI): builds a small
#               point server (WinSW services, task, firewall rule, protected ACLs owned by a local
#               account that is then deleted), runs Prepare, Export, Rollback, Export, removes it all
#               as if this were a new computer, then Import, Discard, Import and Start.
#   -ViaWizard  the same move driven only through move-wizard.ps1 (the owner's USB kit), answers given.
[CmdletBinding()]
param([switch]$Unit, [switch]$EndToEnd, [switch]$ViaWizard, [string]$WinSw)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$tool = Join-Path $PSScriptRoot '..\..\infra\windows\move-point-server.ps1'
$script:failures = 0
function Check([bool]$Condition, [string]$Name) { if ($Condition) { Write-Output "ok   $Name" } else { Write-Output "FAIL $Name"; $script:failures++ } }
function Throws([scriptblock]$Block, [string]$Pattern, [string]$Name) {
    try { & $Block; Check $false "$Name (no error)" } catch { Check ($_.Exception.Message -match $Pattern) "$Name [$($_.Exception.Message)]" }
}

. $tool
trap { Write-Output ('UNHANDLED: ' + $_.Exception.Message + "`n" + $_.ScriptStackTrace); exit 2 }

if ($Unit) {
    $dir = Join-Path ([IO.Path]::GetTempPath()) ('pcmove-' + [guid]::NewGuid().ToString('N')); $null = New-Item -ItemType Directory -Path $dir
    try {
        $key = New-ReceiverKeyPair; $other = New-ReceiverKeyPair
        Check ($key.keyId -match '^[a-f0-9]{16}$' -and $key.keyId -ne $other.keyId) 'receiver key ids'
        Check ((Get-PublicKeyId $key.publicXml) -ceq $key.keyId) 'key id from public key'
        foreach ($size in @(0, 1, 15, 16, 1048576, 1048577, 3670021)) {
            $plain = Join-Path $dir "plain-$size"; $enc = Join-Path $dir "enc-$size"; $back = Join-Path $dir "back-$size"
            [IO.File]::WriteAllBytes($plain, (New-RandomBytes $size))
            $h = Protect-MoveContainer $plain $enc $key.publicXml ([ordered]@{ sourceComputer = 'OLD' })
            $r = Unprotect-MoveContainer $enc $back $key.privateXml
            Check ((Get-FileSha256 $back) -ceq (Get-FileSha256 $plain) -and $r.keyId -ceq $key.keyId -and $h.sourceComputer -ceq 'OLD') "container round trip $size bytes"
        }
        $enc = Join-Path $dir 'enc-1048577'
        $bytes = [IO.File]::ReadAllBytes($enc); $bytes[$bytes.Length - 100] = $bytes[$bytes.Length - 100] -bxor 1; $bad = Join-Path $dir 'tampered'; [IO.File]::WriteAllBytes($bad, $bytes)
        Throws { Unprotect-MoveContainer $bad (Join-Path $dir 'x1') $key.privateXml } 'authentication failed' 'tampered ciphertext refused'
        Check (-not (Test-Path (Join-Path $dir 'x1'))) 'nothing decrypted from a tampered bundle'
        Throws { Unprotect-MoveContainer $enc (Join-Path $dir 'x2') $other.privateXml } '.' 'another receiver cannot open it'
        $bytes = [IO.File]::ReadAllBytes($enc); $bad2 = Join-Path $dir 'short'; [IO.File]::WriteAllBytes($bad2, [byte[]]$bytes[0..($bytes.Length - 17)])
        Throws { Unprotect-MoveContainer $bad2 (Join-Path $dir 'x3') $key.privateXml } 'BUNDLE_INVALID' 'truncated bundle refused'
        [IO.File]::WriteAllText((Join-Path $dir 'junk'), 'not a bundle')
        Throws { $s = [IO.File]::OpenRead((Join-Path $dir 'junk')); try { Read-MoveHeader $s } finally { $s.Dispose() } } 'not a server move bundle' 'foreign file refused'

        $machine = 'S-1-5-21-111-222-333'; $target = 'S-1-5-21-900-800-700-1001'
        $sddl = "O:S-1-5-21-111-222-333-1001D:PAI(A;OICI;FA;;;S-1-5-21-111-222-333-1001)(A;OICI;FA;;;SY)(A;OICI;0x1200a9;;;LS)(A;;FA;;;S-1-5-21-111-222-3333-1001)(A;;FA;;;S-1-5-80-1-2-3-4-5)"
        $mapped = ConvertTo-MappedSddl $sddl $machine $target
        Check ($mapped -ceq "O:${target}D:PAI(A;OICI;FA;;;$target)(A;OICI;FA;;;SY)(A;OICI;0x1200a9;;;LS)(A;;FA;;;S-1-5-21-111-222-3333-1001)(A;;FA;;;S-1-5-80-1-2-3-4-5)") 'only accounts of the source computer are mapped'
        Throws { Assert-MovableSids (Get-SddlSids $sddl) $machine 'x' } 'FOREIGN_SID: S-1-5-21-111-222-3333-1001' 'account of another computer refused'
        Assert-MovableSids (Get-SddlSids 'O:BAD:(A;;FA;;;S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464)(A;;FA;;;S-1-5-21-111-222-333-500)') $machine 'y'
        Check $true 'service SIDs and local accounts accepted'
        Throws { Assert-MovableSids @('S-1-12-1-1-2-3-4') $machine 'z' } 'FOREIGN_SID' 'Azure AD account refused'

        $onWindows = $PSVersionTable.PSEdition -ceq 'Desktop' -or (Get-Variable IsWindows -ValueOnly -ErrorAction SilentlyContinue)
        if ($onWindows) {
        $withInherited = 'O:BAD:AI(A;;FA;;;S-1-5-21-111-222-333-1001)(A;ID;FA;;;SY)(A;OICIID;FA;;;BA)'
        $explicit = Get-ExplicitSddl $withInherited
        Check ($explicit.explicit -and -not $explicit.protected -and $explicit.sddl -notmatch 'ID') 'inherited ACEs are dropped, explicit kept'
        Check (-not (Get-ExplicitSddl 'O:SYD:AI(A;ID;FA;;;SY)').explicit) 'fully inherited ACL has nothing explicit'
        Check ((Get-AclShape 'O:BAD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)').aces -ceq (Get-AclShape 'O:BAD:PARAI(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)(A;ID;FA;;;WD)').aces) 'ACL shape ignores flag spelling, order and inherited ACEs'
        Check ((Get-AclShape 'O:BAD:PAI(A;OICI;FA;;;SY)').protected -and -not (Get-AclShape 'O:BAD:AI(A;OICI;FA;;;SY)').protected) 'ACL shape sees protection'
        } else { Write-Output 'skip ACL parsing checks (Windows only)' }

        $state = "{`r`n  ""format"": ""pickchick-native-state-v1"",`r`n  ""computerName"": ""WIN-C583E2V3LH9"",`r`n  ""operatorSid"": ""S-1-5-21-111-222-333-1001"",`r`n  ""note"": ""computerName WIN-C583E2V3LH9""`r`n}`r`n"
        $next = Get-JsonStateRewrite $state 'win-c583e2v3lh9' 'NEW-SERVER' $machine $target
        Check ($next -ceq $state.Replace('"computerName": "WIN-C583E2V3LH9"', '"computerName": "NEW-SERVER"').Replace('"operatorSid": "S-1-5-21-111-222-333-1001"', ('"operatorSid": "' + $target + '"'))) 'state record: only computerName and operatorSid values change'
        Check ((Get-JsonStateRewrite $state 'WIN-C583E2V3LH9' 'WIN-C583E2V3LH9' 'S-1-5-21-5-5-5' $target) -ceq $state) 'same computer, other machine SID: unchanged'

        $item = [pscustomobject]@{ root = 'ProgramData'; path = "Edge\config\a ""b"" \ кассa`t.json"; dir = $false; attributes = 32; created = '2026-12-02T10:00:00.0000000Z'; modified = '2026-12-02T10:00:01.0000000Z'; sddl = 'O:BAD:PAI(A;;FA;;;SY)'; bytes = 5000000000; sha256 = ('ab' * 32) }
        $line = ConvertTo-ManifestLine $item; $round = $line | ConvertFrom-Json
        Check ($round.path -ceq $item.path -and $round.bytes -eq 5000000000 -and $round.dir -eq $false -and $round.sddl -ceq $item.sddl -and $round.sha256 -ceq $item.sha256) 'manifest line round trip'
        Check ((ConvertTo-ManifestLine ([pscustomobject]@{ root = 'ProgramFiles'; path = ''; dir = $true; attributes = 16; created = 'c'; modified = 'm'; sddl = 's'; bytes = 0; sha256 = $null }) | ConvertFrom-Json).sha256 -eq $null) 'directory line has no hash'

        foreach ($bad in @('ProgramData/../x', 'Other/x', 'ProgramData/a\b', 'ProgramData/c:x', 'ProgramData//x', 'ProgramData/./x')) { Throws { Assert-EntryName $bad } 'BUNDLE_INVALID' "entry $bad refused" }
        Assert-EntryName 'ProgramFiles/Edge/edge-5cd694b/app/dist/main.js'; Check $true 'normal entry accepted'
        Check ((ConvertTo-EntryName 'ProgramData' 'Edge\config\edge.env') -ceq 'ProgramData/Edge/config/edge.env') 'entry name from path'

        $fa = [byte[]]::new(44); [BitConverter]::GetBytes([uint32]3600).CopyTo($fa, 0); [BitConverter]::GetBytes([uint32]3).CopyTo($fa, 12)
        foreach ($i in 0..2) { [BitConverter]::GetBytes([uint32]1).CopyTo($fa, 20 + 8 * $i); [BitConverter]::GetBytes([uint32](@(5000, 15000, 60000)[$i])).CopyTo($fa, 24 + 8 * $i) }
        $p = ConvertFrom-FailureActions $fa
        Check ($p.reset -eq 3600 -and (@($p.types) -join ',') -eq '1,1,1' -and (@($p.delays) -join ',') -eq '5000,15000,60000') 'failure actions parsed'
        Throws { ConvertFrom-FailureActions ([byte[]]::new(24)) } 'layout|Unexpected' 'odd failure actions refused'

        $taskXml = '<?xml version="1.0" encoding="UTF-16"?><Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"><Settings><Enabled>true</Enabled></Settings><Actions><Exec><Command>x</Command></Exec></Actions></Task>'
        Check ((Disable-TaskXml $taskXml) -match '<Enabled>false</Enabled>' -and (Disable-TaskXml $taskXml) -notmatch '<Enabled>true') 'task registered disabled'
        Check ((Disable-TaskXml '<Task xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"><Settings/></Task>') -match '<Enabled>false</Enabled>') 'task without Enabled gets it'
        Check ((@(Get-OrderedServices @('PickChickPostgres', 'PickChickX', 'PickChickEdge', 'PickChickPosSync') $script:StopOrder)) -join ',' -ceq 'PickChickPosSync,PickChickEdge,PickChickX') 'stop order: known writers first, PostgreSQL excluded'
    } finally { Remove-Item -LiteralPath $dir -Recurse -Force }
}

if ($EndToEnd) {
    if ($PSVersionTable.PSEdition -cne 'Desktop') { throw 'End-to-end needs Windows PowerShell 5.1.' }
    if (-not $WinSw -or -not (Test-Path -LiteralPath $WinSw)) { throw 'Pass -WinSw with WinSW.NET461.exe.' }
    $pf = 'C:\Program Files\PickChick'; $pd = 'C:\ProgramData\PickChick'; $mv = 'C:\ProgramData\PickChickMove'
    foreach ($p in @($pf, $pd, $mv)) { if (Test-Path -LiteralPath $p) { throw "Disposable machine expected: $p exists." } }
    $bundle = Join-Path $env:RUNNER_TEMP 'pcmove-bundle'; $null = New-Item -ItemType Directory -Path $bundle -Force
    $node = (Get-Command node.exe).Source
    $address = @(Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -ne '127.0.0.1' -and $_.AddressState -eq 'Preferred' })[0].IPAddress
    $me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value

    # The new computer first: Prepare refuses a computer that already holds a point server.
    $run = { param([string[]]$ToolArgs) $ErrorActionPreference = 'Continue'; $out = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $tool @ToolArgs 2>&1; $code = $LASTEXITCODE; $text = ($out | Out-String); Write-Output $text; if ($code -ne 0) { Write-Host "---- tool $($ToolArgs -join ' ') exited $($code):"; Write-Host $text; throw "tool exit $code" }; return }
    $wizard = Join-Path $PSScriptRoot '..\..\infra\windows\move-wizard.ps1'
    $runWizard = { param([string]$Answers) $ErrorActionPreference = 'Continue'; $out = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $wizard -KitData $bundle -NoPause -KeepAddress -Answers $Answers 2>&1; $code = $LASTEXITCODE; Write-Host ('---- wizard [' + $Answers + '] exited ' + $code); if ($code -ne 0) { Write-Host (($out | Out-String)); Get-ChildItem -LiteralPath (Join-Path $bundle 'logs') -Filter '*.log' | Sort-Object LastWriteTime | Select-Object -Last 1 | Get-Content | Write-Host; throw "wizard exit $code" } }
    if ($ViaWizard) {
        & $runWizard 'yes'
        Check ((Test-Path -LiteralPath (Join-Path $bundle 'pickchick-move-receiver.json')) -and @(Get-ChildItem -LiteralPath (Join-Path $mv 'receiver') -Filter '*.xml').Count -eq 1) 'wizard: prepare'
        & $runWizard 'unused'
        Check (@(Get-ChildItem -LiteralPath (Join-Path $mv 'receiver') -Filter '*.xml').Count -eq 1) 'wizard: a prepared computer is only told what is next'
    } else {
        $out = & $run @('-Mode', 'Prepare', '-Bundle', $bundle) | Out-String
        Check ($out -match 'PREPARED keyId=([a-f0-9]{16})') 'prepare'
    }

    # The old operator: a local account that owns the protected folders and is deleted later, as on a new computer.
    $password = ConvertTo-SecureString ([Convert]::ToBase64String((New-RandomBytes 24)) + 'aA1!') -AsPlainText -Force
    $old = New-LocalUser -Name 'pcmoveold' -Password $password -AccountNeverExpires
    $oldSid = $old.SID.Value
    function New-Protected([string]$Path, [string]$Owner, [string]$Service) {
        $acl = [Security.AccessControl.DirectorySecurity]::new(); $acl.SetAccessRuleProtection($true, $false); $acl.SetOwner([Security.Principal.SecurityIdentifier]::new($Owner))
        foreach ($sid in @($oldSid, 'S-1-5-18', 'S-1-5-32-544')) { $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($sid), 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')) }
        if ($Service) { $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new('S-1-5-19'), $Service, 'ContainerInherit,ObjectInherit', 'None', 'Allow')) }
        $null = [IO.Directory]::CreateDirectory($Path, $acl)
    }
    Initialize-Native; foreach ($p in @('SeRestorePrivilege', 'SeTakeOwnershipPrivilege')) { [PcMoveNative]::EnablePrivilege($p) }
    New-Protected $pf $oldSid 'ReadAndExecute'; New-Protected $pd $oldSid 'ReadAndExecute'
    $edgeRoot = Join-Path $pf 'Edge\edge-test'; $null = New-Item -ItemType Directory -Path (Join-Path $edgeRoot 'node') -Force; Copy-Item $node (Join-Path $edgeRoot 'node\node.exe')
    $app = Join-Path $edgeRoot 'app'; $null = New-Item -ItemType Directory -Path $app
    Set-Content -LiteralPath (Join-Path $app 'main.js') -Encoding ASCII -Value "require('http').createServer((q,r)=>{r.statusCode=q.url==='/health/ready'?200:404;r.end('ok')}).listen(3101,'127.0.0.1')"
    Set-Content -LiteralPath (Join-Path $app 'worker.js') -Encoding ASCII -Value 'setInterval(()=>{},1000)'
    New-Protected (Join-Path $pd 'Edge') $oldSid ''; New-Protected (Join-Path $pd 'Edge\logs') $oldSid 'Modify'
    New-Protected (Join-Path $pd 'EdgeTools') $oldSid ''; New-Protected (Join-Path $pd 'EdgeTools\edge-test') $oldSid ''; New-Protected (Join-Path $pd 'EdgeTools\edge-test\private') $oldSid ''
    $stateText = '{"format":"pickchick-native-state-v1","complete":true,"computerName":"' + $env:COMPUTERNAME + '","operatorSid":"' + $oldSid + '","systemIdentifier":"7400000000000000001"}'
    [IO.File]::WriteAllText((Join-Path $pd 'EdgeTools\edge-test\private\foundation-state.json'), $stateText)
    $tunnel = Join-Path $pd 'FulfillmentSync'; New-Protected $tunnel 'S-1-5-32-544' 'ReadAndExecute'
    [IO.File]::WriteAllText((Join-Path $tunnel 'cloud-tunnel_ed25519'), 'not a real key')
    $keyAcl = [IO.File]::GetAccessControl((Join-Path $tunnel 'cloud-tunnel_ed25519')); $keyAcl.SetOwner([Security.Principal.SecurityIdentifier]::new('S-1-5-19')); [IO.File]::SetAccessControl((Join-Path $tunnel 'cloud-tunnel_ed25519'), $keyAcl)
    $data = Join-Path $pd 'Data'; New-Protected $data $oldSid ''
    $virtualSid = 'S-1-5-80-' + (& { $sha = [Security.Cryptography.SHA1]::Create(); $h = $sha.ComputeHash([Text.Encoding]::Unicode.GetBytes('PICKCHICKTESTVIRTUAL')); (0..4 | ForEach-Object { [BitConverter]::ToUInt32($h, $_ * 4) }) -join '-' })
    $dacl = [IO.Directory]::GetAccessControl($data); $dacl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($virtualSid), 'Modify', 'ContainerInherit,ObjectInherit', 'None', 'Allow')); [IO.Directory]::SetAccessControl($data, $dacl)
    [IO.File]::WriteAllBytes((Join-Path $data 'big.bin'), (New-RandomBytes 3145733)); [IO.File]::WriteAllText((Join-Path $data 'empty.txt'), ''); Set-ItemProperty -LiteralPath (Join-Path $data 'empty.txt') -Name IsReadOnly -Value $true
    function Add-WinSwService([string]$Id, [string]$Script, [string]$Depend, [string]$Account) {
        $dir = Join-Path $pf $Id; $null = New-Item -ItemType Directory -Path $dir; Copy-Item $WinSw (Join-Path $dir ($Id + '.exe'))
        $dep = if ($Depend) { "<depend>$Depend</depend>" } else { '' }
        [IO.File]::WriteAllText((Join-Path $dir ($Id + '.xml')), @"
<service><id>$Id</id><name>$Id test</name><description>Move test $Id</description>
<executable>$(Join-Path $edgeRoot 'node\node.exe')</executable><arguments>"$(Join-Path $app $Script)"</arguments>
<serviceaccount><domain>NT AUTHORITY</domain><user>LocalService</user></serviceaccount>
<startmode>Automatic</startmode><delayedAutoStart>true</delayedAutoStart>$dep<stoptimeout>15 sec</stoptimeout>
<onfailure action="restart" delay="5 sec"/><onfailure action="restart" delay="15 sec"/><onfailure action="restart" delay="60 sec"/><resetfailure>1 hour</resetfailure>
<logpath>$(Join-Path $pd 'Edge\logs')</logpath></service>
"@)
        & (Join-Path $dir ($Id + '.exe')) install; if ($LASTEXITCODE -ne 0) { throw "WinSW install $Id" }
        if ($Account) { & sc.exe config $Id obj= $Account | Out-Null; if ($LASTEXITCODE -ne 0) { throw "sc config $Id" } }
    }
    Add-WinSwService 'PickChickEdge' 'main.js' '' ''
    Add-WinSwService 'PickChickTestWorker' 'worker.js' 'PickChickEdge' ''
    Add-WinSwService 'PickChickTestVirtual' 'worker.js' '' 'NT SERVICE\PickChickTestVirtual'
    & sc.exe sidtype PickChickTestVirtual unrestricted | Out-Null; & sc.exe failureflag PickChickTestWorker 1 | Out-Null; & sc.exe privs PickChickTestWorker SeChangeNotifyPrivilege/SeCreateGlobalPrivilege | Out-Null
    & sc.exe config PickChickTestVirtual start= demand | Out-Null
    Start-Service PickChickEdge, PickChickTestWorker
    $null = Register-ScheduledTask -TaskPath '\PickChick\' -TaskName 'PickChickTestTask' -Action (New-ScheduledTaskAction -Execute 'cmd.exe' -Argument '/c exit 0') -Trigger (New-ScheduledTaskTrigger -Once -At ([DateTime]::Now.Date.AddMinutes(17)) -RepetitionInterval (New-TimeSpan -Hours 1)) -Principal (New-ScheduledTaskPrincipal -UserId 'S-1-5-18' -LogonType ServiceAccount -RunLevel Highest)
    $null = New-NetFirewallRule -Name PickChickKitchenLAN -DisplayName 'PickChick kitchen TLS only' -Direction Inbound -Action Allow -Enabled True -Profile Any -Protocol TCP -LocalAddress $address -LocalPort 3443 -RemoteAddress '192.168.3.67' -Program (Join-Path $edgeRoot 'node\node.exe')
    $before = @{}; foreach ($n in @('PickChickEdge', 'PickChickTestWorker', 'PickChickTestVirtual')) { $before[$n] = Get-ServiceRecord $n }

    $inspect = (& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $tool -Mode Inspect | Out-String) | ConvertFrom-Json
    Check ($inspect.role -eq 'source' -and @($inspect.listeners | Where-Object { $_.service -eq 'PickChickEdge' -and $_.port -eq 3101 }).Count -eq 1) 'inspect sees the source server and its listener'
    if ($ViaWizard) {
        & $runWizard 'no'
        Check ((Get-Service PickChickEdge).Status -eq 'Running' -and -not (Get-ChildItem -LiteralPath $bundle -Filter '*.pcmove')) 'wizard: answering no stops nothing'
        & $runWizard 'yes'
        $network = Get-Content -LiteralPath (Join-Path $bundle 'server-network.json') -Raw | ConvertFrom-Json
        Check (@($network.addresses | Where-Object { $_.address -eq $address -and $_.prefix -gt 0 }).Count -eq 1) 'wizard: export saves the server address for the new computer'
    } else {
        $out = & $run @('-Mode', 'Export', '-Bundle', $bundle) | Out-String
        Check ($out -match 'VERIFIED' -and (Get-Service PickChickEdge).Status -eq 'Running') 'export without -Apply changes nothing'
        $out = & $run @('-Mode', 'Export', '-Bundle', $bundle, '-Apply') | Out-String
        Check ($out -match 'EXPORTED file=\S+ sha256=([a-f0-9]{64})') 'export'
    }
    Check ((Get-Service PickChickEdge).Status -eq 'Stopped' -and (Get-CimInstance Win32_Service -Filter "Name='PickChickEdge'").StartMode -eq 'Disabled' -and (Get-ScheduledTask -TaskName PickChickTestTask -TaskPath '\PickChick\').State -eq 'Disabled') 'old server stopped and disabled'
    if ($ViaWizard) { & $runWizard 'yes,yes'; $out = 'ROLLED_BACK' } else { $out = & $run @('-Mode', 'Rollback', '-TargetNeverStarted', '-Apply') | Out-String }
    Check ($out -match 'ROLLED_BACK' -and (Get-Service PickChickEdge).Status -eq 'Running' -and (Get-Service PickChickTestVirtual).Status -eq 'Stopped' -and (Get-ScheduledTask -TaskName PickChickTestTask -TaskPath '\PickChick\').State -ne 'Disabled') 'rollback restores the old server'
    if ($ViaWizard) {
        Check (-not (Get-ChildItem -LiteralPath $bundle -Filter '*.pcmove*')) 'wizard: rollback removes the stale bundle'
        & $runWizard 'yes'
        $sha = (Get-Content -LiteralPath (@(Get-ChildItem -LiteralPath $bundle -Filter '*.pcmove.json')[0].FullName) -Raw | ConvertFrom-Json).sha256
    } else {
        Remove-Item -Path (Join-Path $bundle '*.pcmove*') -Force
        $out = & $run @('-Mode', 'Export', '-Bundle', $bundle, '-Apply') | Out-String
        $null = $out -match 'EXPORTED file=\S+ sha256=([a-f0-9]{64})'; $sha = $Matches[1]
    }
    # Services are stopped now, so logs are still; these are the bytes the bundle must carry.
    $hashes = @{}; foreach ($f in Get-ChildItem -LiteralPath $pf, $pd -Recurse -File -Force) { $hashes[$f.FullName] = Get-FileSha256 $f.FullName }

    # Becomes a new computer: nothing of the server left, the old operator account gone.
    foreach ($n in @('PickChickEdge', 'PickChickTestWorker', 'PickChickTestVirtual')) { & sc.exe delete $n | Out-Null }
    Unregister-ScheduledTask -TaskName PickChickTestTask -TaskPath '\PickChick\' -Confirm:$false; Remove-NetFirewallRule -Name PickChickKitchenLAN
    Remove-Item -LiteralPath $pf, $pd -Recurse -Force; Remove-LocalUser -SID $oldSid
    Get-ChildItem -LiteralPath $mv -Directory -Filter 'export-*' | Remove-Item -Recurse -Force
    Start-Sleep -Seconds 2

    if ($ViaWizard) {
        # Load, then "old server off?" no, "undo the load?" yes: Discard. Load again and stop before Start.
        & $runWizard 'yes,no,yes'
        Check (-not (Test-Path -LiteralPath $pf) -and -not (Get-Service PickChickEdge -ErrorAction SilentlyContinue)) 'wizard: import, then undo it'
        & $runWizard 'yes,no,no'
        Check ((Test-Path -LiteralPath $pf) -and (Get-Service PickChickEdge).Status -eq 'Stopped') 'wizard: import again, not started yet'
    } else {
        Throws { & $run @('-Mode', 'Import', '-Bundle', $bundle, '-BundleSha256', ('0' * 64)) } 'tool exit' 'import refuses a wrong bundle hash'
        $out = & $run @('-Mode', 'Import', '-Bundle', $bundle, '-BundleSha256', $sha) | Out-String
        Check ($out -match 'VERIFIED' -and -not (Test-Path -LiteralPath $pf)) 'import without -Apply lays nothing down'
        $out = & $run @('-Mode', 'Import', '-Bundle', $bundle, '-BundleSha256', $sha, '-Apply') | Out-String
        Check ($out -match 'IMPORTED') 'import'
        $out = & $run @('-Mode', 'Discard', '-Apply') | Out-String
        Check ($out -match 'DISCARDED' -and -not (Test-Path -LiteralPath $pf) -and -not (Get-Service PickChickEdge -ErrorAction SilentlyContinue)) 'discard removes an import that never started'
        $out = & $run @('-Mode', 'Import', '-Bundle', $bundle, '-BundleSha256', $sha, '-Apply') | Out-String
        Check ($out -match 'IMPORTED') 'import again after discard'
    }
    $bad = 0; foreach ($p in $hashes.Keys) { if ($p -like '*foundation-state.json') { continue }; if (-not (Test-Path -LiteralPath $p) -or (Get-FileSha256 $p) -cne $hashes[$p]) { $bad++ } }
    Check ($bad -eq 0) 'every file has its bytes'
    Check ((Get-Item -LiteralPath (Join-Path $data 'empty.txt')).IsReadOnly) 'attributes kept'
    $state = Get-Content -LiteralPath (Join-Path $pd 'EdgeTools\edge-test\private\foundation-state.json') -Raw | ConvertFrom-Json
    Check ($state.computerName -ceq $env:COMPUTERNAME -and $state.operatorSid -ceq $me -and $state.systemIdentifier -ceq '7400000000000000001') ('state record rebound to this computer and operator [' + $state.computerName + ' ' + $state.operatorSid + ']')
    $acl = Get-Acl -LiteralPath $pf
    Check ($acl.AreAccessRulesProtected -and $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ceq $me -and @($acl.Access | Where-Object { $_.IdentityReference.Value -like 'S-1-5-21-*' -or $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value -eq $oldSid }).Count -eq 0) 'old operator replaced by this operator'
    Check ((Get-Acl -LiteralPath (Join-Path $tunnel 'cloud-tunnel_ed25519')).GetOwner([Security.Principal.SecurityIdentifier]).Value -ceq 'S-1-5-19') 'LocalService still owns the tunnel key'
    Check (@((Get-Acl -LiteralPath $data).GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier]) | Where-Object { $_.IdentityReference.Value -ceq $virtualSid }).Count -eq 1) 'virtual service account keeps its access'
    # Repository operators trust only the current operator, SYSTEM and Administrators.
    foreach ($d in ([Management.Automation.Language.Parser]::ParseFile((Join-Path $PSScriptRoot '..\..\infra\windows\update-native-service.ps1'), [ref]$null, [ref]$null).FindAll({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Assert-UpdateAcl' }, $true))) { . ([scriptblock]::Create($d.Extent.Text)) }
    foreach ($d in ([Management.Automation.Language.Parser]::ParseFile((Join-Path $PSScriptRoot '..\..\infra\windows\install-native-foundation.ps1'), [ref]$null, [ref]$null).FindAll({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -in @('Assert-LocalNtfsPath', 'Assert-ProtectedDirectory') }, $true))) { . ([scriptblock]::Create($d.Extent.Text)) }
    $script:OperatorSid = [Security.Principal.SecurityIdentifier]::new($me)
    try { Assert-ProtectedDirectory $pf 'ReadAndExecute'; Assert-UpdateAcl (Join-Path $pd 'EdgeTools\edge-test\private\foundation-state.json'); Assert-UpdateAcl (Join-Path $edgeRoot 'node\node.exe') 'ReadAndExecute'; Check $true 'repository ACL checks accept the moved files' } catch { Check $false ('repository ACL checks: ' + $_.Exception.Message) }
    foreach ($n in $before.Keys) {
        $now = Get-ServiceRecord $n
        Check ((Get-CimInstance Win32_Service -Filter "Name='$n'").StartMode -eq 'Disabled') "$n registered disabled"
        foreach ($v in $script:ServiceValues) { if ($v -eq 'Start') { continue }; Check ((ConvertTo-Json -InputObject (Get-RecordValue $before[$n] $v) -Compress) -ceq (ConvertTo-Json -InputObject (Get-RecordValue $now $v) -Compress)) "$n $v identical" }
    }
    Check ((Get-ScheduledTask -TaskName PickChickTestTask -TaskPath '\PickChick\').State -eq 'Disabled' -and (Get-NetFirewallRule -Name PickChickKitchenLAN).Enabled -eq 'True') 'task disabled until Start, firewall rule back'
    if ($ViaWizard) { & $runWizard 'yes,yes'; $out = 'READY' } else { $out = & $run @('-Mode', 'Start', '-Apply') | Out-String }
    Check ($out -match 'READY') 'start'
    Check ((Get-Service PickChickEdge).Status -eq 'Running' -and (Get-Service PickChickTestWorker).Status -eq 'Running' -and (Get-Service PickChickTestVirtual).Status -eq 'Stopped') 'services that ran before run again'
    Check ((Invoke-WebRequest -UseBasicParsing 'http://127.0.0.1:3101/health/ready').StatusCode -eq 200) 'edge answers on the same port'
    foreach ($n in $before.Keys) { Check ((ConvertTo-Json -InputObject (Get-RecordValue $before[$n] 'Start') -Compress) -ceq (ConvertTo-Json -InputObject (Get-RecordValue (Get-ServiceRecord $n) 'Start') -Compress)) "$n start type restored" }
    Check ((Get-ScheduledTask -TaskName PickChickTestTask -TaskPath '\PickChick\').State -ne 'Disabled' -and -not (Get-ChildItem -LiteralPath (Join-Path $mv 'receiver') -Filter '*.xml')) 'task enabled, receiver key removed'
    Throws { & $run @('-Mode', 'Discard', '-Apply') } 'tool exit' 'discard refused after Start'
    if ($ViaWizard) { & $runWizard 'unused'; Check ((Get-Service PickChickEdge).Status -eq 'Running') 'wizard: a moved server is only reported' }
}

if ($script:failures) { Write-Output "$($script:failures) check(s) failed"; exit 1 }
Write-Output 'all checks passed'
exit 0
