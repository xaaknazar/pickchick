#Requires -Version 5.1
<# Move the whole point server (edge, PostgreSQL, workers, tunnels, LAN gateway, tasks) from one
   Windows computer to another and keep its identity. Runbook: docs/operations/point-server-move.md.

   The move is a cold copy, not a fresh install plus restore: after a clean stop of every service the
   two trees C:\Program Files\PickChick and C:\ProgramData\PickChick (PostgreSQL data included) are
   packed with every owner and ACL, encrypted for the receiving computer and laid down there under the
   same paths. The PostgreSQL cluster keeps its system identifier and database OID, so the cloud sees
   the same device, every role, password and grant stays valid and edge_restore_fence does not fire.
   Local accounts of the old computer in owners/ACLs and in state records (foundation-state.json and
   others: computerName, operatorSid) are mapped to the administrator who runs Import, because every
   later operator trusts only the current operator, SYSTEM and Administrators.

   Inspect   read-only, either computer: role, services, tasks, firewall, listeners, sizes, SIDs.
   Prepare   new computer: prerequisites, one-time receiver key; writes its public half to -Bundle.
   Export    old computer: without -Apply only checks. With -Apply: disables the PickChick tasks,
             stops and disables every PickChick service, packs and encrypts both trees to -Bundle.
   Rollback  old computer, only while the new computer never ran Start: -TargetNeverStarted -Apply
             restores start types and tasks and starts what ran before Export.
   Import    new computer: without -Apply decrypts and verifies everything, nothing persists. With
             -Apply lays the trees down, registers services (disabled), ACLs, tasks, firewall rules.
   Start     new computer, the point of no return: requires the LAN addresses of the old server on
             this computer, sets the recorded start types, starts the services that ran before
             Export, checks listeners and edge readiness, enables the tasks.
   Discard   new computer, only before Start: removes what a failed or unwanted Import laid down
             (services, tasks, firewall rules, both trees) so that Import can run again.
   Nothing is printed or passed on a command line that is secret. Elevated x64 Windows PowerShell 5.1. #>
[CmdletBinding()]
param(
    [ValidateSet('Inspect', 'Prepare', 'Export', 'Rollback', 'Import', 'Start', 'Discard')][string]$Mode = 'Inspect',
    [string]$Bundle,
    [ValidatePattern('^[a-f0-9]{64}$')][string]$BundleSha256,
    [switch]$Apply,
    [switch]$TargetNeverStarted,
    [string]$ProgramRoot = 'C:\Program Files\PickChick',
    [string]$DataRoot = 'C:\ProgramData\PickChick',
    [string]$MoveRoot = 'C:\ProgramData\PickChickMove'
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$script:Format = 'pickchick-server-move-v1'
$script:Magic = [Text.Encoding]::ASCII.GetBytes("PCMOVE1`n")
$script:Roots = [ordered]@{ ProgramFiles = $ProgramRoot; ProgramData = $DataRoot }
$script:StopOrder = @('PickChickPosSync', 'PickChickFulfillmentWorker', 'PickChickMenuSyncWorker', 'PickChickDeviceAccessWorker',
    'PickChickKitchenLAN', 'PickChickKitchenLink', 'PickChickEdge', 'PickChickSyncTunnel', 'PickChickFulfillmentTunnel')
$script:StartOrder = @('PickChickPostgres', 'PickChickFulfillmentTunnel', 'PickChickSyncTunnel', 'PickChickEdge', 'PickChickKitchenLink',
    'PickChickDeviceAccessWorker', 'PickChickMenuSyncWorker', 'PickChickFulfillmentWorker', 'PickChickPosSync', 'PickChickKitchenLAN')
# Service registry values this tool recreates exactly; any other value stops Export (see Inspect).
$script:ServiceValues = @('Type', 'Start', 'ErrorControl', 'ImagePath', 'ObjectName', 'DisplayName', 'Description', 'DependOnService',
    'DependOnGroup', 'Group', 'DelayedAutostart', 'FailureActions', 'FailureActionsOnNonCrashFailures', 'FailureCommand',
    'RebootMessage', 'ServiceSidType', 'RequiredPrivileges', 'PreshutdownTimeout')
$script:BufferSize = 1MB

# ------------------------------------------------------------------ pure helpers (tested anywhere)

function ConvertTo-Hex([byte[]]$Bytes) { [BitConverter]::ToString($Bytes).Replace('-', '').ToLowerInvariant() }
function New-RandomBytes([int]$Count) {
    $bytes = [byte[]]::new($Count); $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    return , $bytes
}
function Get-FileSha256([string]$Path) { (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant() }
function Get-TextSha256([string]$Text) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { ConvertTo-Hex $sha.ComputeHash([Text.UTF8Encoding]::new($false).GetBytes($Text)) } finally { $sha.Dispose() }
}
function Test-BytesEqual([byte[]]$A, [byte[]]$B) {
    if ($A.Length -ne $B.Length) { return $false }
    $diff = 0; for ($i = 0; $i -lt $A.Length; $i++) { $diff = $diff -bor ($A[$i] -bxor $B[$i]) }
    return $diff -eq 0
}
function Read-Fully([IO.Stream]$Stream, [byte[]]$Buffer, [int]$Count) {
    $total = 0
    while ($total -lt $Count) { $n = $Stream.Read($Buffer, $total, $Count - $total); if ($n -le 0) { break }; $total += $n }
    return $total
}
function New-MoveRsa {
    # RSACng gives OAEP-SHA256 on .NET Framework; PowerShell 7 (tests) uses the platform RSA.
    if ($PSVersionTable.PSEdition -ceq 'Desktop') { return [Security.Cryptography.RSACng]::new() }
    return [Security.Cryptography.RSA]::Create()
}
function New-ReceiverKeyPair {
    if ($PSVersionTable.PSEdition -ceq 'Desktop') { $rsa = [Security.Cryptography.RSACryptoServiceProvider]::new(3072); $rsa.PersistKeyInCsp = $false }
    else { $rsa = [Security.Cryptography.RSA]::Create(); $rsa.KeySize = 3072 }
    try {
        $public = $rsa.ToXmlString($false); $private = $rsa.ToXmlString($true)
        $modulus = $rsa.ExportParameters($false).Modulus
    } finally { $rsa.Dispose() }
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $keyId = (ConvertTo-Hex $sha.ComputeHash($modulus)).Substring(0, 16) } finally { $sha.Dispose() }
    [pscustomobject]@{ keyId = $keyId; publicXml = $public; privateXml = $private }
}
function Get-PublicKeyId([string]$PublicXml) {
    $rsa = New-MoveRsa; try { $rsa.FromXmlString($PublicXml); $modulus = $rsa.ExportParameters($false).Modulus } finally { $rsa.Dispose() }
    $sha = [Security.Cryptography.SHA256]::Create()
    try { (ConvertTo-Hex $sha.ComputeHash($modulus)).Substring(0, 16) } finally { $sha.Dispose() }
}

<# Container: magic(8) | header length (4, LE) | header JSON | AES-256-CBC ciphertext | HMAC-SHA256(32)
   over everything before it. A random 64-byte secret (encryption key | MAC key) is wrapped with
   RSA-OAEP-SHA256 for the receiver. The receiver's public key is not secret, so the SHA-256 of the
   whole file, printed by Export, is what Import authenticates the bundle with (-BundleSha256). #>
function Protect-MoveContainer([string]$PlainPath, [string]$OutPath, [string]$PublicXml, $Info) {
    $secret = New-RandomBytes 64; $iv = New-RandomBytes 16
    $encKey = [byte[]]$secret[0..31]; $macKey = [byte[]]$secret[32..63]
    $rsa = New-MoveRsa
    try { $rsa.FromXmlString($PublicXml); $wrapped = $rsa.Encrypt($secret, [Security.Cryptography.RSAEncryptionPadding]::OaepSHA256) } finally { $rsa.Dispose() }
    $plainLength = (Get-Item -LiteralPath $PlainPath).Length
    $header = [ordered]@{ format = $script:Format; keyId = (Get-PublicKeyId $PublicXml); wrappedKey = [Convert]::ToBase64String($wrapped)
        iv = [Convert]::ToBase64String($iv); plainBytes = $plainLength; plainSha256 = (Get-FileSha256 $PlainPath) }
    foreach ($p in $Info.GetEnumerator()) { $header[$p.Key] = $p.Value }
    $headerBytes = [Text.UTF8Encoding]::new($false).GetBytes(($header | ConvertTo-Json -Compress -Depth 6))
    $aes = [Security.Cryptography.Aes]::Create(); $aes.Mode = 'CBC'; $aes.Padding = 'PKCS7'; $aes.Key = $encKey; $aes.IV = $iv
    $hmac = [Security.Cryptography.HMACSHA256]::new($macKey)
    $out = [IO.File]::Open($OutPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    $in = [IO.File]::Open($PlainPath, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
    $enc = $aes.CreateEncryptor()
    try {
        $prefix = [byte[]]($script:Magic + [BitConverter]::GetBytes([int]$headerBytes.Length) + $headerBytes)
        $out.Write($prefix, 0, $prefix.Length); $null = $hmac.TransformBlock($prefix, 0, $prefix.Length, $null, 0)
        $buffer = [byte[]]::new($script:BufferSize); $cipher = [byte[]]::new($script:BufferSize + 32)
        $remaining = $plainLength
        while ($true) {
            $n = Read-Fully $in $buffer ([int][Math]::Min([long]$script:BufferSize, $remaining))
            $remaining -= $n
            if ($remaining -gt 0) {
                if ($n -ne $script:BufferSize) { throw 'Source changed while encrypting.' }
                $c = $enc.TransformBlock($buffer, 0, $n, $cipher, 0)
                $out.Write($cipher, 0, $c); $null = $hmac.TransformBlock($cipher, 0, $c, $null, 0)
            } else {
                $last = $enc.TransformFinalBlock($buffer, 0, $n)
                $out.Write($last, 0, $last.Length); $null = $hmac.TransformBlock($last, 0, $last.Length, $null, 0)
                break
            }
        }
        if ($in.Read($buffer, 0, 1) -ne 0) { throw 'Source grew while encrypting.' }
        $null = $hmac.TransformFinalBlock([byte[]]::new(0), 0, 0)
        $out.Write($hmac.Hash, 0, 32); $out.Flush($true)
    } finally { $enc.Dispose(); $in.Dispose(); $out.Dispose(); $aes.Dispose(); $hmac.Dispose(); [Array]::Clear($secret, 0, 64); [Array]::Clear($encKey, 0, 32); [Array]::Clear($macKey, 0, 32) }
    return [pscustomobject]$header
}
function Read-MoveHeader([IO.Stream]$Stream) {
    $prefix = [byte[]]::new(12)
    if ((Read-Fully $Stream $prefix 12) -ne 12 -or -not (Test-BytesEqual ([byte[]]$prefix[0..7]) $script:Magic)) { throw 'BUNDLE_INVALID: not a server move bundle.' }
    $length = [BitConverter]::ToInt32($prefix, 8)
    if ($length -le 0 -or $length -gt 65536) { throw 'BUNDLE_INVALID: header size.' }
    $headerBytes = [byte[]]::new($length)
    if ((Read-Fully $Stream $headerBytes $length) -ne $length) { throw 'BUNDLE_INVALID: truncated header.' }
    $header = [Text.UTF8Encoding]::new($false, $true).GetString($headerBytes) | ConvertFrom-Json
    if ($header.format -cne $script:Format) { throw 'BUNDLE_INVALID: unknown format.' }
    [pscustomobject]@{ header = $header; prefix = [byte[]]($prefix + $headerBytes) }
}
function Unprotect-MoveContainer([string]$Path, [string]$OutPath, [string]$PrivateXml) {
    $file = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
    $secret = $null; $out = $null; $dec = $null; $aes = $null; $hmac = $null
    try {
        $read = Read-MoveHeader $file; $header = $read.header
        $rsa = New-MoveRsa
        try { $rsa.FromXmlString($PrivateXml); $secret = $rsa.Decrypt([Convert]::FromBase64String($header.wrappedKey), [Security.Cryptography.RSAEncryptionPadding]::OaepSHA256) } finally { $rsa.Dispose() }
        if ($secret.Length -ne 64) { throw 'BUNDLE_INVALID: key.' }
        $hmac = [Security.Cryptography.HMACSHA256]::new([byte[]]$secret[32..63])
        $cipherLength = $file.Length - $read.prefix.Length - 32
        if ($cipherLength -lt 16 -or ($cipherLength % 16) -ne 0) { throw 'BUNDLE_INVALID: size.' }
        # Pass 1: authenticate every byte before anything is decrypted.
        $null = $hmac.TransformBlock($read.prefix, 0, $read.prefix.Length, $null, 0)
        $buffer = [byte[]]::new($script:BufferSize); $remaining = $cipherLength
        while ($remaining -gt 0) {
            $n = Read-Fully $file $buffer ([int][Math]::Min([long]$script:BufferSize, $remaining))
            if ($n -le 0) { throw 'BUNDLE_INVALID: truncated.' }
            $null = $hmac.TransformBlock($buffer, 0, $n, $null, 0); $remaining -= $n
        }
        $null = $hmac.TransformFinalBlock([byte[]]::new(0), 0, 0)
        $tag = [byte[]]::new(32)
        if ((Read-Fully $file $tag 32) -ne 32 -or -not (Test-BytesEqual $tag $hmac.Hash)) { throw 'BUNDLE_INVALID: authentication failed (damaged copy or another receiver).' }
        # Pass 2: decrypt.
        $aes = [Security.Cryptography.Aes]::Create(); $aes.Mode = 'CBC'; $aes.Padding = 'PKCS7'
        $aes.Key = [byte[]]$secret[0..31]; $aes.IV = [Convert]::FromBase64String($header.iv)
        $dec = $aes.CreateDecryptor()
        $null = $file.Seek($read.prefix.Length, [IO.SeekOrigin]::Begin)
        $out = [IO.File]::Open($OutPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
        $plain = [byte[]]::new($script:BufferSize + 32); $remaining = $cipherLength
        while ($remaining -gt 0) {
            $n = Read-Fully $file $buffer ([int][Math]::Min([long]$script:BufferSize, $remaining)); $remaining -= $n
            if ($remaining -gt 0) { $c = $dec.TransformBlock($buffer, 0, $n, $plain, 0); $out.Write($plain, 0, $c) }
            else { $last = $dec.TransformFinalBlock($buffer, 0, $n); $out.Write($last, 0, $last.Length) }
        }
        $out.Flush($true)
    } finally {
        if ($dec) { $dec.Dispose() }; if ($aes) { $aes.Dispose() }; if ($hmac) { $hmac.Dispose() }; if ($out) { $out.Dispose() }; $file.Dispose()
        if ($secret) { [Array]::Clear($secret, 0, $secret.Length) }
    }
    if ((Get-Item -LiteralPath $OutPath).Length -ne $header.plainBytes -or (Get-FileSha256 $OutPath) -cne $header.plainSha256) { throw 'BUNDLE_INVALID: decrypted bytes differ.' }
    return $header
}

function Test-WellKnownSid([string]$Sid) {
    if ($Sid -in @('S-1-1-0', 'S-1-3-0', 'S-1-3-1', 'S-1-5-2', 'S-1-5-4', 'S-1-5-6', 'S-1-5-11', 'S-1-5-18', 'S-1-5-19', 'S-1-5-20', 'S-1-5-80-0')) { return $true }
    return $Sid -match '^S-1-5-32-\d+$' -or $Sid -match '^S-1-5-80-\d+(-\d+){4}$' -or $Sid -match '^S-1-15-2-\d+$' -or $Sid -match '^S-1-15-2(-\d+){7}$'
}
<# Classifies every SID of an SDDL string: well-known and service SIDs move unchanged, local accounts of
   the source computer are mapped, anything else (domain, Azure AD, other computers) stops the move. #>
function Get-SddlSids([string]$Sddl) { @([regex]::Matches($Sddl, 'S-1-[0-9-]+') | ForEach-Object { $_.Value } | Select-Object -Unique) }
function Assert-MovableSids([string[]]$Sids, [string]$MachineSid, [string]$Where) {
    foreach ($sid in $Sids) {
        if (Test-WellKnownSid $sid) { continue }
        if ($MachineSid -and $sid -match ('^' + [regex]::Escape($MachineSid) + '-\d+$')) { continue }
        throw "FOREIGN_SID: $sid at $Where is neither well-known nor a local account of this computer; the move cannot map it."
    }
}
function ConvertTo-MappedSddl([string]$Sddl, [string]$SourceMachineSid, [string]$TargetSid) {
    if (-not $SourceMachineSid) { return $Sddl }
    $pattern = [regex]::Escape($SourceMachineSid) + '-\d+(?![0-9-])'
    return [regex]::Replace($Sddl, $pattern, $TargetSid)
}
<# Keeps owner, protection and explicit ACEs; inherited ACEs are recomputed from the new parent. #>
function Get-ExplicitSddl([string]$Sddl) {
    $raw = [Security.AccessControl.RawSecurityDescriptor]::new($Sddl)
    $explicit = $false
    if ($raw.DiscretionaryAcl) {
        $acl = [Security.AccessControl.RawAcl]::new($raw.DiscretionaryAcl.Revision, $raw.DiscretionaryAcl.Count)
        foreach ($ace in $raw.DiscretionaryAcl) {
            if ((([int]$ace.AceFlags) -band 0x10) -ne 0) { continue }
            $acl.InsertAce($acl.Count, $ace); $explicit = $true
        }
        $raw.DiscretionaryAcl = $acl
    }
    $protected = (([int]$raw.ControlFlags) -band 0x1000) -ne 0
    [pscustomobject]@{ sddl = $raw.GetSddlForm([Security.AccessControl.AccessControlSections]'Owner,Access'); explicit = ($explicit -or $protected); protected = $protected }
}
function Assert-EntryName([string]$Name) {
    if ($Name -cnotmatch '^(ProgramFiles|ProgramData)/' -or $Name.Contains('\') -or $Name.Contains(':') -or $Name -match '(^|/)\.\.?(/|$)' -or $Name -match '//' -or $Name.Length -gt 400) { throw "BUNDLE_INVALID: entry name $Name." }
}
function ConvertTo-EntryName([string]$Root, [string]$Relative) { if ($Relative) { $Root + '/' + $Relative.Replace('\', '/') } else { $Root + '/' } }
<# State records (foundation-state.json, POS sync and upgrade states) name the computer and the operator
   account; later operators compare both with the current ones. Only those two JSON string values change. #>
function Get-JsonStateRewrite([string]$Text, [string]$OldComputer, [string]$NewComputer, [string]$SourceMachineSid, [string]$TargetSid) {
    $changed = $Text
    if ($OldComputer -and $NewComputer -and $OldComputer -cne $NewComputer) {
        $computer = $NewComputer
        $changed = [regex]::Replace($changed, '("computerName"\s*:\s*")' + [regex]::Escape($OldComputer) + '(")', { param($m) $m.Groups[1].Value + $computer + $m.Groups[2].Value }.GetNewClosure(), 'IgnoreCase')
    }
    if ($SourceMachineSid -and $TargetSid) {
        $sid = $TargetSid
        $changed = [regex]::Replace($changed, '("operatorSid"\s*:\s*")' + [regex]::Escape($SourceMachineSid) + '-\d+(")', { param($m) $m.Groups[1].Value + $sid + $m.Groups[2].Value }.GetNewClosure())
    }
    return $changed
}
<# Explicit ACEs as comparable lines: control-flag spelling (AI/AR) may differ between computers. #>
function Get-AclShape([string]$Sddl) {
    $raw = [Security.AccessControl.RawSecurityDescriptor]::new($Sddl)
    $aces = @()
    if ($raw.DiscretionaryAcl) {
        foreach ($ace in $raw.DiscretionaryAcl) {
            if ((([int]$ace.AceFlags) -band 0x10) -ne 0) { continue }
            $sid = if ($ace -is [Security.AccessControl.KnownAce]) { $ace.SecurityIdentifier.Value } else { '' }
            $mask = if ($ace -is [Security.AccessControl.KnownAce]) { $ace.AccessMask } else { 0 }
            $aces += ('{0}|{1}|{2}|{3}' -f $ace.AceType, [int]$ace.AceFlags, $mask, $sid)
        }
    }
    [pscustomobject]@{ owner = $raw.Owner.Value; protected = ((([int]$raw.ControlFlags) -band 0x1000) -ne 0); aces = (@($aces | Sort-Object) -join ';') }
}
function ConvertTo-JsonText($Value) {
    if ($null -eq $Value) { return 'null' }
    $Value = [string]$Value
    $b = [Text.StringBuilder]::new('"')
    foreach ($c in $Value.ToCharArray()) {
        switch ([int]$c) { 34 { $null = $b.Append('\"') } 92 { $null = $b.Append('\\') } default { if ([int]$c -lt 32) { $null = $b.Append(('\u{0:x4}' -f [int]$c)) } else { $null = $b.Append($c) } } }
    }
    $null = $b.Append('"'); return $b.ToString()
}
<# One manifest item per line: PowerShell 5.1 parses a large single JSON document badly. #>
function ConvertTo-ManifestLine($Item) {
    '{"root":' + (ConvertTo-JsonText $Item.root) + ',"path":' + (ConvertTo-JsonText $Item.path) + ',"dir":' + $(if ($Item.dir) { 'true' } else { 'false' }) +
    ',"attributes":' + [int]$Item.attributes + ',"created":' + (ConvertTo-JsonText $Item.created) + ',"modified":' + (ConvertTo-JsonText $Item.modified) +
    ',"sddl":' + (ConvertTo-JsonText $Item.sddl) + ',"bytes":' + [long]$Item.bytes + ',"sha256":' + (ConvertTo-JsonText $Item.sha256) + '}'
}
function Disable-TaskXml([string]$Xml) {
    $doc = [xml]$Xml
    $ns = [Xml.XmlNamespaceManager]::new($doc.NameTable); $ns.AddNamespace('t', 'http://schemas.microsoft.com/windows/2004/02/mit/task')
    $settings = $doc.SelectSingleNode('/t:Task/t:Settings', $ns)
    if (-not $settings) { throw 'TASK_INVALID: no Settings.' }
    $enabled = $settings.SelectSingleNode('t:Enabled', $ns)
    if (-not $enabled) { $enabled = $doc.CreateElement('Enabled', 'http://schemas.microsoft.com/windows/2004/02/mit/task'); $null = $settings.AppendChild($enabled) }
    $enabled.InnerText = 'false'
    return $doc.OuterXml
}
function ConvertFrom-FailureActions([byte[]]$Bytes) {
    # SERVICE_FAILURE_ACTIONS as SCM stores it: reset, reboot msg, command (32-bit slots), count, slot, then SC_ACTION pairs.
    if ($null -eq $Bytes -or $Bytes.Length -lt 20) { throw 'Unexpected FailureActions value.' }
    $count = [BitConverter]::ToUInt32($Bytes, 12)
    if ($Bytes.Length -ne 20 + 8 * $count) { throw 'Unexpected FailureActions layout.' }
    $types = @(); $delays = @()
    for ($i = 0; $i -lt $count; $i++) { $types += [int][BitConverter]::ToUInt32($Bytes, 20 + 8 * $i); $delays += [uint32][BitConverter]::ToUInt32($Bytes, 24 + 8 * $i) }
    [pscustomobject]@{ reset = [BitConverter]::ToUInt32($Bytes, 0); types = $types; delays = $delays }
}

# ------------------------------------------------------------------ Windows helpers

function Assert-Elevated {
    if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT -or -not [Environment]::Is64BitProcess -or $PSVersionTable.PSEdition -cne 'Desktop') { throw 'Elevated x64 Windows PowerShell 5.1 required.' }
    if (-not ([Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Elevated administrator shell required.' }
}
function Initialize-Native {
    if ('PcMoveNative' -as [type]) { return }
    Add-Type -TypeDefinition @'
using System; using System.ComponentModel; using System.Runtime.InteropServices;
public static class PcMoveNative {
  const uint SC_MANAGER_ALL = 0xF003F, SERVICE_ALL = 0xF01FF;
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern IntPtr OpenSCManager(string m, string d, uint a);
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern IntPtr CreateService(IntPtr scm, string name, string display, uint access, uint type, uint start, uint error, string path, string group, IntPtr tag, string deps, string account, string password);
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern IntPtr OpenService(IntPtr scm, string name, uint access);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool CloseServiceHandle(IntPtr h);
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool ChangeServiceConfig(IntPtr s, uint type, uint start, uint error, string path, string group, IntPtr tag, string deps, string account, string password, string display);
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool ChangeServiceConfig2(IntPtr s, uint level, IntPtr info);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool SetServiceObjectSecurity(IntPtr s, uint info, byte[] sd);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool OpenProcessToken(IntPtr p, uint a, out IntPtr t);
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool LookupPrivilegeValue(string s, string n, out long luid);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool AdjustTokenPrivileges(IntPtr t, bool off, ref TP n, int len, IntPtr prev, IntPtr ret);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [StructLayout(LayoutKind.Sequential, Pack=4)] struct TP { public int Count; public long Luid; public int Attr; }
  [StructLayout(LayoutKind.Sequential)] struct SC_ACTION { public int Type; public uint Delay; }
  [StructLayout(LayoutKind.Sequential)] struct FAILURE { public uint Reset; public IntPtr Reboot; public IntPtr Command; public uint Count; public IntPtr Actions; }
  static void Check(bool ok, string what) { if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error(), what); }
  static IntPtr Open(string name, out IntPtr scm) {
    scm = OpenSCManager(null, null, SC_MANAGER_ALL); Check(scm != IntPtr.Zero, "OpenSCManager");
    IntPtr s = OpenService(scm, name, SERVICE_ALL); if (s == IntPtr.Zero) { int e = Marshal.GetLastWin32Error(); CloseServiceHandle(scm); throw new Win32Exception(e, "OpenService " + name); }
    return s;
  }
  public static void EnablePrivilege(string name) {
    IntPtr token; Check(OpenProcessToken(GetCurrentProcess(), 0x28, out token), "OpenProcessToken");
    try { long luid; Check(LookupPrivilegeValue(null, name, out luid), name); TP tp = new TP(); tp.Count = 1; tp.Luid = luid; tp.Attr = 2;
      Check(AdjustTokenPrivileges(token, false, ref tp, 0, IntPtr.Zero, IntPtr.Zero), name); if (Marshal.GetLastWin32Error() != 0) throw new Win32Exception(Marshal.GetLastWin32Error(), "Privilege not held: " + name); }
    finally { CloseHandle(token); }
  }
  public static void Create(string name, string display, uint type, uint error, string path, string group, string deps, string account) {
    IntPtr scm = OpenSCManager(null, null, SC_MANAGER_ALL); Check(scm != IntPtr.Zero, "OpenSCManager");
    // Built-in accounts take an empty password, virtual accounts (NT SERVICE\name) must get NULL.
    string password = account.StartsWith("NT SERVICE\\", StringComparison.OrdinalIgnoreCase) ? null : "";
    try { IntPtr s = CreateService(scm, name, display, SERVICE_ALL, type, 4, error, path, group, IntPtr.Zero, deps, account, password);
      Check(s != IntPtr.Zero, "CreateService " + name); CloseServiceHandle(s); } finally { CloseServiceHandle(scm); }
  }
  public static void SetStart(string name, uint start) {
    IntPtr scm; IntPtr s = Open(name, out scm);
    try { Check(ChangeServiceConfig(s, 0xFFFFFFFF, start, 0xFFFFFFFF, null, null, IntPtr.Zero, null, null, null, null), "ChangeServiceConfig " + name); }
    finally { CloseServiceHandle(s); CloseServiceHandle(scm); }
  }
  static void Config2(string name, uint level, IntPtr info) {
    IntPtr scm; IntPtr s = Open(name, out scm);
    try { Check(ChangeServiceConfig2(s, level, info), "ChangeServiceConfig2 " + level + " " + name); } finally { CloseServiceHandle(s); CloseServiceHandle(scm); }
  }
  static void Config2Pointer(string name, uint level, IntPtr value) {
    IntPtr info = Marshal.AllocHGlobal(IntPtr.Size);
    try { Marshal.WriteIntPtr(info, value); Config2(name, level, info); } finally { Marshal.FreeHGlobal(info); }
  }
  static void Config2Dword(string name, uint level, uint value) {
    IntPtr info = Marshal.AllocHGlobal(4);
    try { Marshal.WriteInt32(info, (int)value); Config2(name, level, info); } finally { Marshal.FreeHGlobal(info); }
  }
  public static void SetDescription(string name, string text) { IntPtr p = Marshal.StringToHGlobalUni(text); try { Config2Pointer(name, 1, p); } finally { Marshal.FreeHGlobal(p); } }
  public static void SetPrivileges(string name, string multiSz) { IntPtr p = Marshal.StringToHGlobalUni(multiSz); try { Config2Pointer(name, 6, p); } finally { Marshal.FreeHGlobal(p); } }
  public static void SetDelayed(string name, bool on) { Config2Dword(name, 3, on ? 1u : 0u); }
  public static void SetFailureFlag(string name, bool on) { Config2Dword(name, 4, on ? 1u : 0u); }
  public static void SetSidType(string name, uint type) { Config2Dword(name, 5, type); }
  public static void SetPreshutdown(string name, uint ms) { Config2Dword(name, 7, ms); }
  public static void SetFailure(string name, uint reset, string reboot, string command, int[] types, uint[] delays) {
    int size = Marshal.SizeOf(typeof(SC_ACTION)); IntPtr actions = Marshal.AllocHGlobal(size * Math.Max(1, types.Length));
    IntPtr r = reboot == null ? IntPtr.Zero : Marshal.StringToHGlobalUni(reboot); IntPtr c = command == null ? IntPtr.Zero : Marshal.StringToHGlobalUni(command);
    IntPtr info = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(FAILURE)));
    try {
      for (int i = 0; i < types.Length; i++) { SC_ACTION a = new SC_ACTION(); a.Type = types[i]; a.Delay = delays[i]; Marshal.StructureToPtr(a, new IntPtr(actions.ToInt64() + i * size), false); }
      FAILURE f = new FAILURE(); f.Reset = reset; f.Reboot = r; f.Command = c; f.Count = (uint)types.Length; f.Actions = actions;
      Marshal.StructureToPtr(f, info, false); Config2(name, 2, info);
    } finally { Marshal.FreeHGlobal(info); Marshal.FreeHGlobal(actions); if (r != IntPtr.Zero) Marshal.FreeHGlobal(r); if (c != IntPtr.Zero) Marshal.FreeHGlobal(c); }
  }
  public static void SetSecurity(string name, byte[] sd) {
    IntPtr scm; IntPtr s = Open(name, out scm);
    try { Check(SetServiceObjectSecurity(s, 4, sd), "SetServiceObjectSecurity " + name); } finally { CloseServiceHandle(s); CloseServiceHandle(scm); }
  }
}
'@
}
function Get-MachineSid {
    $account = @(Get-CimInstance Win32_UserAccount -Filter 'LocalAccount=True' | Where-Object { $_.SID -match '^S-1-5-21-\d+-\d+-\d+-500$' })
    if ($account.Count -ne 1) { throw 'Local computer SID not found.' }
    return [Security.Principal.SecurityIdentifier]::new($account[0].SID).AccountDomainSid.Value
}
function Get-OperatorSid { [Security.Principal.WindowsIdentity]::GetCurrent().User.Value }
function Assert-NoReparse([string]$Path) {
    $cursor = [IO.Path]::GetFullPath($Path)
    while ($cursor) {
        if ((Test-Path -LiteralPath $cursor) -and (((Get-Item -LiteralPath $cursor -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0)) { throw "Reparse point rejected: $cursor" }
        $parent = [IO.Directory]::GetParent($cursor); $cursor = if ($null -eq $parent) { $null } else { $parent.FullName }
    }
}
function New-PrivateDirectory([string]$Path) {
    # Administrators and SYSTEM only; the receiver key and plain staging live here.
    if (Test-Path -LiteralPath $Path) { return }
    $acl = [Security.AccessControl.DirectorySecurity]::new(); $acl.SetAccessRuleProtection($true, $false)
    $acl.SetOwner([Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))
    foreach ($sid in @('S-1-5-18', 'S-1-5-32-544')) {
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($sid), 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
    }
    $null = [IO.Directory]::CreateDirectory($Path, $acl)
}
function Assert-PrivateDirectory([string]$Path) {
    Assert-NoReparse $Path
    $acl = Get-Acl -LiteralPath $Path
    if (-not $acl.AreAccessRulesProtected) { throw "Private directory not protected: $Path" }
    foreach ($ace in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
        if ($ace.AccessControlType -ne 'Allow' -or $ace.IdentityReference.Value -notin @('S-1-5-18', 'S-1-5-32-544')) { throw "Private directory grants access to others: $Path" }
    }
}
function Write-NewText([string]$Path, [string]$Text) {
    $bytes = [Text.UTF8Encoding]::new($false).GetBytes($Text)
    $stream = [IO.File]::Open($Path, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try { $stream.Write($bytes, 0, $bytes.Length); $stream.Flush($true) } finally { $stream.Dispose() }
}
function Write-Record([string]$Path, $Value) { Write-NewText $Path ($Value | ConvertTo-Json -Depth 12) }
function Read-Json([string]$Path) { Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json }
function Get-Stamp { [DateTime]::UtcNow.ToString('yyyyMMddTHHmmssZ') }

function Get-PickChickServiceNames { @(Get-CimInstance Win32_Service -Filter "Name LIKE 'PickChick%'" | ForEach-Object { $_.Name } | Sort-Object) }
function Get-ServiceRecord([string]$Name) {
    $key = Get-Item -LiteralPath ("HKLM:\SYSTEM\CurrentControlSet\Services\" + $Name)
    $values = [ordered]@{}; $unknown = @()
    foreach ($valueName in $key.GetValueNames()) {
        if ($valueName -notin $script:ServiceValues) { $unknown += $valueName; continue }
        $kind = $key.GetValueKind($valueName).ToString()
        $data = $key.GetValue($valueName, $null, 'DoNotExpandEnvironmentNames')
        if ($data -is [byte[]]) { $data = [Convert]::ToBase64String($data) }
        $values[$valueName] = [pscustomobject]@{ kind = $kind; data = $data }
    }
    $security = $null
    $securityKey = Get-Item -LiteralPath ("HKLM:\SYSTEM\CurrentControlSet\Services\" + $Name + '\Security') -ErrorAction SilentlyContinue
    if ($securityKey -and $securityKey.GetValue('Security')) { $security = [Security.AccessControl.RawSecurityDescriptor]::new([byte[]]$securityKey.GetValue('Security'), 0).GetSddlForm('Access') }
    $live = Get-CimInstance Win32_Service -Filter "Name='$Name'"
    [pscustomobject][ordered]@{ name = $Name; values = [pscustomobject]$values; unknownValues = $unknown; security = $security; state = $live.State; startMode = $live.StartMode; account = $live.StartName; image = $live.PathName; processId = [int]$live.ProcessId }
}
function Get-RecordValue($Record, [string]$Name) {
    $p = $Record.values.PSObject.Properties[$Name]; if ($p) { return $p.Value.data }; return $null
}
function Get-ServiceExecutable([string]$ImagePath) {
    if ($ImagePath -match '^"([^"]+)"') { return $Matches[1] }
    return ($ImagePath -split ' ')[0]
}
function Get-ListenerRecords([string[]]$Services) {
    $processes = @{}; foreach ($p in Get-CimInstance Win32_Process) { $processes[[int]$p.ProcessId] = $p }
    $servicePids = @{}; foreach ($s in Get-CimInstance Win32_Service -Filter "Name LIKE 'PickChick%'") { if ($s.ProcessId) { $servicePids[[int]$s.ProcessId] = $s.Name } }
    $result = @()
    foreach ($l in @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue)) {
        $cursor = [int]$l.OwningProcess; $owner = $null
        for ($depth = 0; $depth -lt 4 -and $cursor; $depth++) {
            if ($servicePids.ContainsKey($cursor)) { $owner = $servicePids[$cursor]; break }
            if (-not $processes.ContainsKey($cursor)) { break }; $cursor = [int]$processes[$cursor].ParentProcessId
        }
        if ($owner -and $owner -in $Services) { $result += [ordered]@{ service = $owner; address = $l.LocalAddress; port = [int]$l.LocalPort } }
    }
    @($result | Sort-Object { $_.service + '|' + $_.address + '|' + $_.port } -Unique)
}
function Get-FirewallRecords {
    $rules = @(Get-NetFirewallRule -ErrorAction SilentlyContinue | Where-Object { $_.Name -like 'PickChick*' -or $_.DisplayName -like 'PickChick*' })
    foreach ($r in $rules) {
        $a = $r | Get-NetFirewallAddressFilter; $p = $r | Get-NetFirewallPortFilter; $app = $r | Get-NetFirewallApplicationFilter
        [ordered]@{ name = $r.Name; displayName = $r.DisplayName; description = $r.Description; direction = $r.Direction.ToString(); action = $r.Action.ToString()
            enabled = $r.Enabled.ToString(); profile = $r.Profile.ToString(); protocol = [string]$p.Protocol; localPort = @($p.LocalPort); remotePort = @($p.RemotePort)
            localAddress = @($a.LocalAddress); remoteAddress = @($a.RemoteAddress); program = [string]$app.Program }
    }
}
function Get-TaskRecords {
    foreach ($t in @(Get-ScheduledTask -TaskPath '\PickChick\' -ErrorAction SilentlyContinue)) {
        [ordered]@{ name = $t.TaskName; path = $t.TaskPath; state = $t.State.ToString(); xml = (Export-ScheduledTask -TaskName $t.TaskName -TaskPath $t.TaskPath) }
    }
}
function Get-MachineRecord {
    $build = [int](Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion').CurrentBuildNumber
    $net = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full' -ErrorAction SilentlyContinue)
    $ssh = Join-Path $env:WINDIR 'System32\OpenSSH\ssh.exe'
    $vc = @('vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll') | Where-Object { -not (Test-Path -LiteralPath (Join-Path $env:WINDIR ('System32\' + $_))) }
    $addresses = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress -ne '127.0.0.1' } | ForEach-Object {
            [ordered]@{ address = $_.IPAddress; prefix = [int]$_.PrefixLength; interface = $_.InterfaceAlias; state = $_.AddressState.ToString(); origin = $_.PrefixOrigin.ToString() } })
    $drives = @([IO.DriveInfo]::GetDrives() | Where-Object { $_.IsReady -and $_.DriveType -eq 'Fixed' } | ForEach-Object { [ordered]@{ name = $_.Name; format = $_.DriveFormat; freeBytes = $_.AvailableFreeSpace; totalBytes = $_.TotalSize } })
    [ordered]@{ computerName = $env:COMPUTERNAME; build = $build; netRelease = if ($net) { [int]$net.Release } else { 0 }
        sshPresent = (Test-Path -LiteralPath $ssh); sshSha256 = if (Test-Path -LiteralPath $ssh) { Get-FileSha256 $ssh } else { $null }
        missingVcRuntime = @($vc); addresses = $addresses; drives = $drives; operatorSid = (Get-OperatorSid); machineSid = (Get-MachineSid) }
}
function Get-TreeScan([string]$RootName, [string]$Root, [string]$MachineSid) {
    # Directories first, parents before children; files after. Reparse points stop the move.
    $items = [Collections.Generic.List[object]]::new()
    $stack = [Collections.Generic.Stack[string]]::new(); $stack.Push($Root)
    $dirs = [Collections.Generic.List[string]]::new()
    while ($stack.Count) {
        $dir = $stack.Pop(); $dirs.Add($dir)
        foreach ($child in [IO.Directory]::GetDirectories($dir)) { $stack.Push($child) }
    }
    $dirList = @($dirs | Sort-Object { $_.Length }, { $_ })
    $files = [Collections.Generic.List[string]]::new()
    foreach ($dir in $dirList) { foreach ($f in [IO.Directory]::GetFiles($dir)) { $files.Add($f) } }
    foreach ($path in @($dirList) + @($files)) {
        $isDir = [IO.Directory]::Exists($path)
        $info = if ($isDir) { [IO.DirectoryInfo]::new($path) } else { [IO.FileInfo]::new($path) }
        if (($info.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw "REPARSE_POINT: $path" }
        $relative = if ($path.Length -gt $Root.Length) { $path.Substring($Root.Length + 1) } else { '' }
        $security = if ($isDir) { [IO.Directory]::GetAccessControl($path, [Security.AccessControl.AccessControlSections]'Owner,Access') } else { [IO.File]::GetAccessControl($path, [Security.AccessControl.AccessControlSections]'Owner,Access') }
        $sddl = $security.GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]'Owner,Access')
        Assert-MovableSids (Get-SddlSids $sddl) $MachineSid $path
        $items.Add([pscustomobject]@{ root = $RootName; path = $relative; dir = $isDir; attributes = [int]$info.Attributes
                created = $info.CreationTimeUtc.ToString('o'); modified = $info.LastWriteTimeUtc.ToString('o'); sddl = $sddl; bytes = $(if ($isDir) { 0L } else { $info.Length }); sha256 = $null })
    }
    return , $items
}
function Get-SidSummary($Items) {
    $counts = @{}
    foreach ($i in $Items) { foreach ($sid in Get-SddlSids $i.sddl) { if (-not $counts.ContainsKey($sid)) { $counts[$sid] = 0 }; $counts[$sid]++ } }
    @($counts.Keys | Sort-Object | ForEach-Object { [ordered]@{ sid = $_; items = $counts[$_]; wellKnown = (Test-WellKnownSid $_) } })
}
function Get-OrderedServices([string[]]$Names, [string[]]$Order) {
    @(@($Order | Where-Object { $_ -in $Names }) + @($Names | Where-Object { $_ -notin $Order -and $_ -ne 'PickChickPostgres' } | Sort-Object))
}
function Wait-ServiceStatus([string]$Name, [string]$Status, [int]$Seconds) {
    (Get-Service -Name $Name).WaitForStatus($Status, [TimeSpan]::FromSeconds($Seconds))
}
function Get-PostgresDataDirectory($Record) {
    $image = [string](Get-RecordValue $Record 'ImagePath')
    if ($image -match '\s-D\s+"([^"]+)"') { return $Matches[1] }
    if ($image -match '\s-D\s+(\S+)') { return $Matches[1] }
    throw 'PostgreSQL data directory not found in its service command.'
}
function Get-LatestRecord([string]$Prefix) {
    if (-not (Test-Path -LiteralPath $MoveRoot)) { return $null }
    $dirs = @(Get-ChildItem -LiteralPath $MoveRoot -Directory | Where-Object { $_.Name -like ($Prefix + '-*') } | Sort-Object Name)
    if (-not $dirs.Count) { return $null }
    return $dirs[-1].FullName
}

# ------------------------------------------------------------------ modes

function Invoke-Inspect {
    $machine = Get-MachineRecord
    $names = Get-PickChickServiceNames
    $services = @($names | ForEach-Object { Get-ServiceRecord $_ })
    $roots = @()
    foreach ($r in $script:Roots.GetEnumerator()) {
        if (-not (Test-Path -LiteralPath $r.Value)) { $roots += [ordered]@{ root = $r.Key; path = $r.Value; exists = $false }; continue }
        $error1 = $null; $items = $null
        try { $items = Get-TreeScan $r.Key $r.Value -MachineSid $machine.machineSid } catch { $error1 = $_.Exception.Message }
        if ($items) {
            $roots += [ordered]@{ root = $r.Key; path = $r.Value; exists = $true; files = @($items | Where-Object { -not $_.dir }).Count; directories = @($items | Where-Object { $_.dir }).Count
                bytes = [long]($items | Measure-Object -Property bytes -Sum).Sum; explicitAcl = @($items | Where-Object { (Get-ExplicitSddl $_.sddl).explicit }).Count; sids = (Get-SidSummary $items) }
        } else { $roots += [ordered]@{ root = $r.Key; path = $r.Value; exists = $true; error = $error1 } }
    }
    $role = if ($services.Count -and ($roots | Where-Object { $_.exists }).Count) { 'source' } elseif (-not $services.Count -and -not @($roots | Where-Object { $_.exists }).Count) { 'target' } else { 'mixed' }
    $records = @(); if (Test-Path -LiteralPath $MoveRoot) { $records = @(Get-ChildItem -LiteralPath $MoveRoot -Directory | ForEach-Object { $_.Name }) }
    [ordered]@{ format = $script:Format; mode = 'inspect'; role = $role; machine = $machine
        services = @($services | ForEach-Object { [ordered]@{ name = $_.name; state = $_.state; startMode = $_.startMode; account = $_.account; image = $_.image; unknownValues = $_.unknownValues; delayed = (Get-RecordValue $_ 'DelayedAutostart') } })
        listeners = @(Get-ListenerRecords $names); tasks = @(Get-TaskRecords | ForEach-Object { [ordered]@{ name = $_.name; state = $_.state } }); firewall = @(Get-FirewallRecords)
        roots = $roots; moveRecords = $records } | ConvertTo-Json -Depth 8
}

function Assert-TargetPrerequisites($Machine, [long]$NeedBytes, [bool]$NeedsPostgres) {
    if ($Machine.build -lt 18363) { throw 'TARGET_WINDOWS: Windows 10 1909 (build 18363) or newer required.' }
    if ($Machine.netRelease -lt 528040) { throw 'TARGET_DOTNET: .NET Framework 4.8 required.' }
    if ($NeedsPostgres -and @($Machine.missingVcRuntime).Count) { throw ('TARGET_VCRUNTIME: install the Microsoft Visual C++ x64 runtime first, missing: ' + (@($Machine.missingVcRuntime) -join ', ')) }
    $system = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($DataRoot))
    if ($system.DriveFormat -ne 'NTFS' -or ($NeedBytes -gt 0 -and $system.AvailableFreeSpace -lt $NeedBytes)) { throw ('TARGET_SPACE: ' + [Math]::Ceiling($NeedBytes / 1GB) + ' GiB free NTFS space required on ' + $system.Name) }
    foreach ($root in $script:Roots.Values) { if (Test-Path -LiteralPath $root) { throw "TARGET_NOT_EMPTY: $root already exists; this computer already has a point server." } }
    if (@(Get-PickChickServiceNames).Count) { throw 'TARGET_NOT_EMPTY: PickChick services already exist.' }
    if (@(Get-ScheduledTask -TaskPath '\PickChick\' -ErrorAction SilentlyContinue).Count) { throw 'TARGET_NOT_EMPTY: PickChick tasks already exist.' }
    if (@(Get-FirewallRecords).Count) { throw 'TARGET_NOT_EMPTY: PickChick firewall rules already exist.' }
}

function Invoke-Prepare {
    Assert-Elevated
    if (-not $Bundle) { throw 'Pass -Bundle <folder for the move file, for example a USB drive>.' }
    if (-not (Test-Path -LiteralPath $Bundle -PathType Container)) { throw 'Bundle folder not found.' }
    $machine = Get-MachineRecord
    Assert-TargetPrerequisites $machine 1GB $false
    New-PrivateDirectory $MoveRoot; Assert-PrivateDirectory $MoveRoot
    $receiverDir = Join-Path $MoveRoot 'receiver'; New-PrivateDirectory $receiverDir; Assert-PrivateDirectory $receiverDir
    $key = New-ReceiverKeyPair
    Write-NewText (Join-Path $receiverDir ($key.keyId + '.xml')) $key.privateXml
    $publicPath = Join-Path $Bundle 'pickchick-move-receiver.json'
    if (Test-Path -LiteralPath $publicPath) { Remove-Item -LiteralPath $publicPath -Force }
    Write-Record $publicPath ([ordered]@{ format = $script:Format; kind = 'receiver'; keyId = $key.keyId; computerName = $env:COMPUTERNAME; createdAt = [DateTime]::UtcNow.ToString('o'); publicKey = $key.publicXml })
    [ordered]@{ format = $script:Format; mode = 'prepare'; keyId = $key.keyId; receiverFile = $publicPath; computerName = $env:COMPUTERNAME
        missingVcRuntime = @($machine.missingVcRuntime); sshPresent = $machine.sshPresent; addresses = $machine.addresses } | ConvertTo-Json -Depth 6
    Write-Output ('PREPARED keyId=' + $key.keyId + ': carry -Bundle to the old server and run Export there.')
}

function Invoke-Export {
    Assert-Elevated
    if (-not $Bundle -or -not (Test-Path -LiteralPath $Bundle -PathType Container)) { throw 'Pass -Bundle with the folder that holds pickchick-move-receiver.json.' }
    $receiver = Read-Json (Join-Path $Bundle 'pickchick-move-receiver.json')
    if ($receiver.format -cne $script:Format -or $receiver.kind -cne 'receiver' -or (Get-PublicKeyId $receiver.publicKey) -cne $receiver.keyId) { throw 'RECEIVER_INVALID: run Prepare on the new computer again.' }
    if ($receiver.computerName -ieq $env:COMPUTERNAME) { Write-Warning 'The receiver has the same computer name as this server; check by its keyId that it really is the new computer.' }
    $previous = Get-LatestRecord 'export'
    if ($previous -and (Test-Path -LiteralPath (Join-Path $previous 'record.json')) -and -not (Test-Path -LiteralPath (Join-Path $previous 'rolled-back.json'))) { throw "ALREADY_EXPORTED: $previous. Use Rollback first if the new computer never started." }
    foreach ($root in $script:Roots.Values) { if (-not (Test-Path -LiteralPath $root -PathType Container)) { throw "SOURCE_INCOMPLETE: $root missing." }; Assert-NoReparse $root }
    $machine = Get-MachineRecord
    $names = Get-PickChickServiceNames
    if ('PickChickEdge' -notin $names) { throw 'SOURCE_INCOMPLETE: PickChickEdge service missing.' }
    $services = @($names | ForEach-Object { Get-ServiceRecord $_ })
    foreach ($s in $services) {
        if (@($s.unknownValues).Count) { throw ('SERVICE_UNREVIEWED: ' + $s.name + ' has registry values this move does not recreate: ' + (@($s.unknownValues) -join ', ')) }
        $exe = Get-ServiceExecutable ([string](Get-RecordValue $s 'ImagePath'))
        $inside = $false; foreach ($root in $script:Roots.Values) { if ($exe.StartsWith($root + '\', [StringComparison]::OrdinalIgnoreCase)) { $inside = $true } }
        if (-not $inside) { throw ('SERVICE_OUTSIDE: ' + $s.name + ' runs ' + $exe + ' outside the PickChick folders.') }
        $account = [string](Get-RecordValue $s 'ObjectName')
        if ($account -and $account -ine 'LocalSystem' -and $account -notmatch '^NT AUTHORITY\\(LocalService|NetworkService)$' -and $account -ine ('NT SERVICE\' + $s.name)) { throw ('SERVICE_ACCOUNT: ' + $s.name + ' runs as ' + $account + '; only built-in and its own virtual account move.') }
    }
    $listeners = @(Get-ListenerRecords $names); $tasks = @(Get-TaskRecords); $firewall = @(Get-FirewallRecords)
    # Pre-scan: SIDs and reparse points are refused before anything stops.
    $total = 0L; $count = 0
    foreach ($r in $script:Roots.GetEnumerator()) { $scan = Get-TreeScan $r.Key $r.Value -MachineSid $machine.machineSid; $total += [long]($scan | Measure-Object -Property bytes -Sum).Sum; $count += $scan.Count }
    $bundleDrive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot([IO.Path]::GetFullPath($Bundle)))
    $stagingDrive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($MoveRoot))
    if ($stagingDrive.AvailableFreeSpace -lt $total + 2GB) { throw ('SOURCE_SPACE: ' + [Math]::Ceiling(($total + 2GB) / 1GB) + ' GiB free needed on ' + $stagingDrive.Name) }
    if ($bundleDrive.AvailableFreeSpace -lt $total + 256MB) { throw ('BUNDLE_SPACE: up to ' + [Math]::Ceiling(($total + 256MB) / 1GB) + ' GiB free needed on ' + $bundleDrive.Name) }
    if ($bundleDrive.DriveFormat -eq 'FAT32' -and $total -gt 3.5GB) { throw 'BUNDLE_FAT32: the bundle may exceed 4 GiB; use an exFAT or NTFS drive.' }
    $plan = [ordered]@{ format = $script:Format; mode = 'export'; apply = [bool]$Apply; receiverKeyId = $receiver.keyId; receiverComputer = $receiver.computerName
        services = @($services | ForEach-Object { $_.name + ' ' + $_.state + ' ' + $_.startMode }); tasks = @($tasks | ForEach-Object { $_.name + ' ' + $_.state })
        firewall = @($firewall | ForEach-Object { $_.name }); listeners = $listeners; items = $count; bytes = $total }
    if (-not $Apply) { $plan | ConvertTo-Json -Depth 6; Write-Output 'VERIFIED: nothing stopped or changed. Run again with -Apply in the move window.'; return }

    Initialize-Native
    New-PrivateDirectory $MoveRoot; Assert-PrivateDirectory $MoveRoot
    $stamp = Get-Stamp; $work = Join-Path $MoveRoot ('export-' + $stamp); New-PrivateDirectory $work
    $record = [ordered]@{ format = $script:Format; kind = 'export'; createdAt = [DateTime]::UtcNow.ToString('o'); machine = $machine; receiverKeyId = $receiver.keyId
        services = $services; tasks = $tasks; firewall = $firewall; listeners = $listeners; roots = $script:Roots }
    Write-Record (Join-Path $work 'record.json') $record
    # 1. Tasks: wait for a running copy or rotation, then disable.
    foreach ($t in $tasks) {
        $deadline = [DateTime]::UtcNow.AddMinutes(20)
        while ((Get-ScheduledTask -TaskName $t.name -TaskPath $t.path).State -eq 'Running') { if ([DateTime]::UtcNow -gt $deadline) { throw ('TASK_BUSY: ' + $t.name) }; Start-Sleep -Seconds 5 }
        $null = Disable-ScheduledTask -TaskName $t.name -TaskPath $t.path
    }
    # 2. Services: writers, gateway, edge, tunnels, then PostgreSQL; all disabled so the old server never comes back by itself.
    $order = @(Get-OrderedServices $names $script:StopOrder) + @($names | Where-Object { $_ -eq 'PickChickPostgres' })
    foreach ($name in $order) { if ((Get-Service $name).Status -ne 'Stopped') { Stop-Service -Name $name -Force; Wait-ServiceStatus $name 'Stopped' 90 } }
    foreach ($name in $names) { if ((Get-Service $name).Status -ne 'Stopped') { throw "SERVICE_RUNNING: $name" }; [PcMoveNative]::SetStart($name, 4) }
    $pg = @($services | Where-Object { $_.name -eq 'PickChickPostgres' })
    if ($pg.Count) { if (Test-Path -LiteralPath (Join-Path (Get-PostgresDataDirectory $pg[0]) 'postmaster.pid')) { throw 'POSTGRES_NOT_CLEAN: postmaster.pid remains after stop.' } }
    Write-NewText (Join-Path $work 'stopped.json') (@{ stoppedAt = [DateTime]::UtcNow.ToString('o'); services = $names } | ConvertTo-Json)
    # 3. Pack: manifest with owners/ACLs and hashes, then every file.
    Add-Type -AssemblyName System.IO.Compression
    $zipPath = Join-Path $work 'bundle.zip'
    $manifestCount = 0
    $manifestPath = Join-Path $work 'manifest.jsonl'
    $zipStream = [IO.File]::Open($zipPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
    $zip = [IO.Compression.ZipArchive]::new($zipStream, [IO.Compression.ZipArchiveMode]::Create, $false)
    $lines = [IO.StreamWriter]::new($manifestPath, $false, [Text.UTF8Encoding]::new($false))
    try {
        $head = [ordered]@{ format = $script:Format; createdAt = [DateTime]::UtcNow.ToString('o'); sourceComputer = $env:COMPUTERNAME; sourceMachineSid = $machine.machineSid
            sourceOperatorSid = $machine.operatorSid; roots = $script:Roots }
        $lines.WriteLine(($head | ConvertTo-Json -Compress -Depth 4))
        $buffer = [byte[]]::new($script:BufferSize)
        foreach ($r in $script:Roots.GetEnumerator()) {
            foreach ($item in (Get-TreeScan $r.Key $r.Value -MachineSid $machine.machineSid)) {
                if (-not $item.dir) {
                    $full = Join-Path $r.Value $item.path
                    $entry = $zip.CreateEntry((ConvertTo-EntryName $r.Key $item.path), [IO.Compression.CompressionLevel]::Fastest)
                    $sha = [Security.Cryptography.SHA256]::Create(); $in = [IO.File]::Open($full, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read); $out = $entry.Open()
                    try {
                        $length = 0L
                        while (($n = $in.Read($buffer, 0, $buffer.Length)) -gt 0) { $null = $sha.TransformBlock($buffer, 0, $n, $null, 0); $out.Write($buffer, 0, $n); $length += $n }
                        $null = $sha.TransformFinalBlock([byte[]]::new(0), 0, 0)
                        if ($length -ne $item.bytes) { throw "SOURCE_CHANGED: $full" }
                        $item.sha256 = ConvertTo-Hex $sha.Hash
                    } finally { $out.Dispose(); $in.Dispose(); $sha.Dispose() }
                }
                $lines.WriteLine((ConvertTo-ManifestLine $item)); $manifestCount++
            }
        }
        $lines.Dispose(); $lines = $null
        $e = $zip.CreateEntry('manifest.jsonl'); $w = $e.Open(); $m = [IO.File]::OpenRead($manifestPath); try { $m.CopyTo($w) } finally { $m.Dispose(); $w.Dispose() }
        $e = $zip.CreateEntry('record.json'); $w = [IO.StreamWriter]::new($e.Open(), [Text.UTF8Encoding]::new($false)); try { $w.Write(($record | ConvertTo-Json -Depth 12 -Compress)) } finally { $w.Dispose() }
    } finally { if ($lines) { $lines.Dispose() }; $zip.Dispose(); $zipStream.Dispose(); Remove-Item -LiteralPath $manifestPath -Force -ErrorAction SilentlyContinue }
    # 4. Encrypt for the receiver, re-read once, drop the plain archive.
    $name = 'pickchick-server-' + $env:COMPUTERNAME + '-' + $stamp + '.pcmove'
    $out = Join-Path $Bundle $name
    try {
        $header = Protect-MoveContainer $zipPath $out $receiver.publicKey ([ordered]@{ sourceComputer = $env:COMPUTERNAME; createdAt = [DateTime]::UtcNow.ToString('o'); items = $manifestCount; bytes = $total })
    } finally { Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue }
    $sha = Get-FileSha256 $out
    Write-Record ($out + '.json') ([ordered]@{ format = $script:Format; kind = 'bundle'; file = $name; sha256 = $sha; bytes = (Get-Item -LiteralPath $out).Length; receiverKeyId = $header.keyId; sourceComputer = $env:COMPUTERNAME; createdAt = $header.createdAt })
    Write-NewText (Join-Path $work 'exported.json') (@{ file = $out; sha256 = $sha; exportedAt = [DateTime]::UtcNow.ToString('o') } | ConvertTo-Json)
    Write-Output ("EXPORTED file=$name sha256=$sha keyId=" + $header.keyId)
    Write-Output 'This server is stopped and disabled. Next: Import on the new computer with -BundleSha256 above.'
}

function Invoke-Rollback {
    Assert-Elevated
    $work = Get-LatestRecord 'export'
    if (-not $work -or -not (Test-Path -LiteralPath (Join-Path $work 'record.json'))) { throw 'No export record on this computer.' }
    if (Test-Path -LiteralPath (Join-Path $work 'rolled-back.json')) { throw 'Already rolled back.' }
    if (-not $TargetNeverStarted) { throw 'ROLLBACK_UNSAFE: pass -TargetNeverStarted only if Start was never run on the new computer; after it the new computer owns the database and the cloud sequence.' }
    $record = Read-Json (Join-Path $work 'record.json')
    $plan = @($record.services | ForEach-Object { $_.name + ' -> ' + $_.startMode + ' ' + $_.state })
    if (-not $Apply) { [ordered]@{ mode = 'rollback'; apply = $false; services = $plan } | ConvertTo-Json; Write-Output 'VERIFIED: run again with -Apply.'; return }
    Initialize-Native
    foreach ($s in $record.services) { [PcMoveNative]::SetStart($s.name, [uint32](Get-RecordValue $s 'Start')) }
    $names = @($record.services | ForEach-Object { $_.name }); $running = @($record.services | Where-Object { $_.state -eq 'Running' } | ForEach-Object { $_.name })
    $order = @(@('PickChickPostgres') | Where-Object { $_ -in $names }) + @(Get-OrderedServices $names $script:StartOrder)
    foreach ($name in $order | Where-Object { $_ -in $running }) { Start-Service -Name $name; Wait-ServiceStatus $name 'Running' 90 }
    foreach ($t in $record.tasks) { if ($t.state -ne 'Disabled') { $null = Enable-ScheduledTask -TaskName $t.name -TaskPath $t.path } }
    Write-NewText (Join-Path $work 'rolled-back.json') (@{ rolledBackAt = [DateTime]::UtcNow.ToString('o') } | ConvertTo-Json)
    Write-Output 'ROLLED_BACK: the old server runs again. Delete the bundle file from the drive.'
}

function Find-BundleFile {
    if (-not $Bundle) { throw 'Pass -Bundle with the folder (or the .pcmove file).' }
    if (Test-Path -LiteralPath $Bundle -PathType Leaf) { return (Resolve-Path -LiteralPath $Bundle).Path }
    $files = @(Get-ChildItem -LiteralPath $Bundle -Filter '*.pcmove' -File)
    if ($files.Count -ne 1) { throw 'Exactly one .pcmove file expected in -Bundle (or pass the file itself).' }
    return $files[0].FullName
}
function Get-RecordString($Record, [string]$Name) { $v = Get-RecordValue $Record $Name; if ($null -eq $v) { return $null }; return [string]$v }
function Register-MovedService($Record, [string]$TargetSid, [string]$SourceMachineSid) {
    $name = $Record.name
    $deps = @(@(Get-RecordValue $Record 'DependOnService') | Where-Object { $_ }) + @(@(Get-RecordValue $Record 'DependOnGroup') | Where-Object { $_ } | ForEach-Object { '+' + $_ })
    $multi = if ($deps.Count) { ($deps -join "`0") + "`0`0" } else { $null }
    $account = Get-RecordString $Record 'ObjectName'; if (-not $account) { $account = 'LocalSystem' }
    [PcMoveNative]::Create($name, (Get-RecordString $Record 'DisplayName'), [uint32](Get-RecordValue $Record 'Type'), [uint32](Get-RecordValue $Record 'ErrorControl'),
        (Get-RecordString $Record 'ImagePath'), (Get-RecordString $Record 'Group'), $multi, $account)
    $description = Get-RecordString $Record 'Description'; if ($null -ne $description) { [PcMoveNative]::SetDescription($name, $description) }
    $fa = Get-RecordString $Record 'FailureActions'
    if ($fa) {
        $parsed = ConvertFrom-FailureActions ([Convert]::FromBase64String($fa))
        [PcMoveNative]::SetFailure($name, $parsed.reset, (Get-RecordString $Record 'RebootMessage'), (Get-RecordString $Record 'FailureCommand'), [int[]]$parsed.types, [uint32[]]$parsed.delays)
    }
    if ($null -ne (Get-RecordValue $Record 'FailureActionsOnNonCrashFailures')) { [PcMoveNative]::SetFailureFlag($name, [int](Get-RecordValue $Record 'FailureActionsOnNonCrashFailures') -ne 0) }
    if ($null -ne (Get-RecordValue $Record 'DelayedAutostart')) { [PcMoveNative]::SetDelayed($name, [int](Get-RecordValue $Record 'DelayedAutostart') -ne 0) }
    if ($null -ne (Get-RecordValue $Record 'ServiceSidType')) { [PcMoveNative]::SetSidType($name, [uint32](Get-RecordValue $Record 'ServiceSidType')) }
    $privs = @(@(Get-RecordValue $Record 'RequiredPrivileges') | Where-Object { $_ })
    if ($privs.Count) { [PcMoveNative]::SetPrivileges($name, ($privs -join "`0") + "`0`0") }
    if ($null -ne (Get-RecordValue $Record 'PreshutdownTimeout')) { [PcMoveNative]::SetPreshutdown($name, [uint32](Get-RecordValue $Record 'PreshutdownTimeout')) }
    if ($Record.security) {
        $sd = [Security.AccessControl.RawSecurityDescriptor]::new((ConvertTo-MappedSddl $Record.security $SourceMachineSid $TargetSid))
        $bytes = [byte[]]::new($sd.BinaryLength); $sd.GetBinaryForm($bytes, 0); [PcMoveNative]::SetSecurity($name, $bytes)
    }
}
<# Kind and data of one registry value as text; a missing value is 'null'. #>
function Get-ServiceValueText($Record, [string]$Name) {
    $p = $Record.values.PSObject.Properties[$Name]
    if (-not $p -or $null -eq $p.Value) { return 'null' }
    return ([string]$p.Value.kind + ':' + (ConvertTo-Json -InputObject $p.Value.data -Compress -Depth 4))
}
function Compare-MovedService($Record, [switch]$WithStart) {
    $now = Get-ServiceRecord $Record.name
    $differs = @()
    foreach ($valueName in $script:ServiceValues) {
        if ($valueName -eq 'Start' -and -not $WithStart) { continue }
        $a = Get-ServiceValueText $Record $valueName; $b = Get-ServiceValueText $now $valueName
        if ($valueName -eq 'ObjectName' -and $a -ieq $b) { continue }
        if ($a -cne $b) { $differs += ($valueName + ' was ' + $a + ' now ' + $b) }
    }
    if ($differs.Count) { throw ('SERVICE_DIFFERS: ' + $Record.name + ': ' + ($differs -join '; ')) }
}
function New-ItemSecurity([bool]$IsDir, [string]$Sddl) {
    $explicit = Get-ExplicitSddl $Sddl
    $security = if ($IsDir) { [Security.AccessControl.DirectorySecurity]::new() } else { [Security.AccessControl.FileSecurity]::new() }
    if ($explicit.explicit) { $security.SetSecurityDescriptorSddlForm($explicit.sddl, [Security.AccessControl.AccessControlSections]'Owner,Access') }
    else { $security.SetOwner([Security.AccessControl.RawSecurityDescriptor]::new($explicit.sddl).Owner) }
    return $security
}
function Set-ItemSecurity([string]$Path, [bool]$IsDir, [string]$Sddl) {
    $security = New-ItemSecurity $IsDir $Sddl
    if ($IsDir) { [IO.Directory]::SetAccessControl($Path, $security) } else { [IO.File]::SetAccessControl($Path, $security) }
}
function Assert-ItemSecurity([string]$Path, [bool]$IsDir, [string]$Sddl) {
    $security = if ($IsDir) { [IO.Directory]::GetAccessControl($Path, [Security.AccessControl.AccessControlSections]'Owner,Access') } else { [IO.File]::GetAccessControl($Path, [Security.AccessControl.AccessControlSections]'Owner,Access') }
    $actual = Get-AclShape ($security.GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]'Owner,Access'))
    $expected = Get-AclShape $Sddl
    if ($actual.owner -cne $expected.owner) { throw "ACL_DIFFERS owner: $Path" }
    if ($actual.protected -ne $expected.protected -or $actual.aces -cne $expected.aces) { throw "ACL_DIFFERS access: $Path" }
}
function Get-ItemPath($Item) { if ($Item.path) { Join-Path $script:Roots[$Item.root] $Item.path } else { $script:Roots[$Item.root] } }
function Read-ZipText($Zip, [string]$Name) {
    $e = $Zip.GetEntry($Name); if (-not $e) { throw "BUNDLE_INVALID: $Name missing." }
    $r = [IO.StreamReader]::new($e.Open(), [Text.UTF8Encoding]::new($false, $true)); try { return $r.ReadToEnd() } finally { $r.Dispose() }
}
function Read-Manifest($Zip) {
    $e = $Zip.GetEntry('manifest.jsonl'); if (-not $e) { throw 'BUNDLE_INVALID: manifest missing.' }
    $r = [IO.StreamReader]::new($e.Open(), [Text.UTF8Encoding]::new($false, $true))
    $items = [Collections.Generic.List[object]]::new()
    try {
        $head = $r.ReadLine() | ConvertFrom-Json
        while ($null -ne ($line = $r.ReadLine())) { $items.Add(($line | ConvertFrom-Json)) }
    } finally { $r.Dispose() }
    [pscustomobject]@{ head = $head; items = $items }
}

function Invoke-Import {
    Assert-Elevated
    $file = Find-BundleFile
    if (-not $BundleSha256) { throw 'Pass -BundleSha256 printed by Export on the old server.' }
    $actualSha = Get-FileSha256 $file
    if ($actualSha -cne $BundleSha256) { throw "BUNDLE_SHA256: file $actualSha differs from the Export output." }
    Assert-PrivateDirectory $MoveRoot
    $stream = [IO.File]::OpenRead($file); try { $header = (Read-MoveHeader $stream).header } finally { $stream.Dispose() }
    $keyPath = Join-Path $MoveRoot ('receiver\' + $header.keyId + '.xml')
    if (-not (Test-Path -LiteralPath $keyPath)) { throw 'RECEIVER_KEY: this computer did not Prepare this bundle (or it was already started).' }
    Assert-PrivateDirectory (Split-Path $keyPath)
    $machine = Get-MachineRecord
    Assert-TargetPrerequisites $machine ([long]$header.bytes * 2 + 2GB) $false
    $stamp = Get-Stamp; $work = Join-Path $MoveRoot ('import-' + $stamp); New-PrivateDirectory $work
    $zipPath = Join-Path $work 'bundle.zip'
    Add-Type -AssemblyName System.IO.Compression
    $zip = $null; $zipStream = $null
    try {
        $null = Unprotect-MoveContainer $file $zipPath ([IO.File]::ReadAllText($keyPath))
        $zipStream = [IO.File]::OpenRead($zipPath); $zip = [IO.Compression.ZipArchive]::new($zipStream, [IO.Compression.ZipArchiveMode]::Read, $false)
        $manifest = Read-Manifest $zip; $head = $manifest.head; $items = $manifest.items
        $record = Read-ZipText $zip 'record.json' | ConvertFrom-Json
        if ($head.format -cne $script:Format -or $record.format -cne $script:Format) { throw 'BUNDLE_INVALID: format.' }
        if ($head.roots.ProgramFiles -cne $ProgramRoot -or $head.roots.ProgramData -cne $DataRoot) { throw 'BUNDLE_INVALID: the bundle was made for other folders.' }
        $entries = @{}
        foreach ($e in $zip.Entries) {
            if ($e.FullName -in @('manifest.jsonl', 'record.json')) { continue }
            Assert-EntryName $e.FullName
            if ($entries.ContainsKey($e.FullName)) { throw 'BUNDLE_INVALID: duplicate entry.' }; $entries[$e.FullName] = $e
        }
        $files = @($items | Where-Object { -not $_.dir }); $dirs = @($items | Where-Object { $_.dir })
        if ($files.Count -ne $entries.Count) { throw 'BUNDLE_INVALID: file set differs from the manifest.' }
        foreach ($root in @('ProgramFiles', 'ProgramData')) { if (@($dirs | Where-Object { $_.root -eq $root -and -not $_.path }).Count -ne 1) { throw 'BUNDLE_INVALID: root record.' } }
        foreach ($i in $items) {
            if ($i.root -notin @('ProgramFiles', 'ProgramData')) { throw 'BUNDLE_INVALID: root.' }
            if ($i.path) { Assert-EntryName (ConvertTo-EntryName $i.root $i.path) }
            if (-not $i.dir -and ($null -eq $i.sha256 -or -not $entries.ContainsKey((ConvertTo-EntryName $i.root $i.path)) -or $entries[(ConvertTo-EntryName $i.root $i.path)].Length -ne $i.bytes)) { throw "BUNDLE_INVALID: $($i.path)" }
            Assert-MovableSids (Get-SddlSids $i.sddl) $head.sourceMachineSid $i.path
        }
        $operator = $machine.operatorSid
        $needsPg = [bool]@($record.services | Where-Object { $_.name -eq 'PickChickPostgres' }).Count
        Assert-TargetPrerequisites $machine 0 $needsPg
        foreach ($s in $record.services) {
            $xml = Join-Path ([IO.Path]::GetDirectoryName((Get-ServiceExecutable (Get-RecordString $s 'ImagePath')))) ($s.name + '.xml')
            $entry = $null
            foreach ($r in $script:Roots.GetEnumerator()) { if ($xml.StartsWith($r.Value + '\', [StringComparison]::OrdinalIgnoreCase)) { $entry = $entries[(ConvertTo-EntryName $r.Key $xml.Substring($r.Value.Length + 1))] } }
            if ($entry) {
                $reader = [IO.StreamReader]::new($entry.Open()); try { $config = [xml]$reader.ReadToEnd() } finally { $reader.Dispose() }
                $exe = [string]$config.service.executable
                $inside = $false; foreach ($root in $script:Roots.Values) { if ($exe.StartsWith($root + '\', [StringComparison]::OrdinalIgnoreCase)) { $inside = $true } }
                if (-not $inside -and -not (Test-Path -LiteralPath $exe -PathType Leaf)) { throw ('TARGET_PROGRAM: ' + $s.name + ' needs ' + $exe + ' (for ssh.exe: add the Windows OpenSSH Client feature).') }
            }
        }
        $ports = @($record.listeners | ForEach-Object { [int]$_.port } | Select-Object -Unique)
        foreach ($l in @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue)) { if ([int]$l.LocalPort -in $ports) { throw ('TARGET_PORT: port ' + $l.LocalPort + ' is already in use on this computer.') } }
        $mapped = @{}; foreach ($i in $items) { foreach ($sid in Get-SddlSids $i.sddl) { if (-not (Test-WellKnownSid $sid)) { $mapped[$sid] = $operator } } }
        $plan = [ordered]@{ format = $script:Format; mode = 'import'; apply = [bool]$Apply; sourceComputer = $head.sourceComputer; targetComputer = $env:COMPUTERNAME
            items = $items.Count; bytes = [long]($files | Measure-Object -Property bytes -Sum).Sum; sidMap = $mapped
            services = @($record.services | ForEach-Object { $_.name }); tasks = @($record.tasks | ForEach-Object { $_.name }); firewall = @($record.firewall | ForEach-Object { $_.name }) }
        if (-not $Apply) {
            $plan | ConvertTo-Json -Depth 6
            Write-Output 'VERIFIED: bundle authenticated and complete, this computer is ready; nothing was laid down. Run again with -Apply.'
            return
        }

        Initialize-Native
        foreach ($p in @('SeRestorePrivilege', 'SeTakeOwnershipPrivilege', 'SeBackupPrivilege')) { [PcMoveNative]::EnablePrivilege($p) }
        Write-Record (Join-Path $work 'import.json') ([ordered]@{ format = $script:Format; kind = 'import'; bundleSha256 = $actualSha; keyId = $header.keyId; sourceComputer = $head.sourceComputer
                sourceMachineSid = $head.sourceMachineSid; targetComputer = $env:COMPUTERNAME; operatorSid = $operator; startedAt = [DateTime]::UtcNow.ToString('o'); record = $record })
        # 1. Both roots are created with their final protected ACL, so nothing below is ever readable by others.
        foreach ($i in @($dirs | Where-Object { -not $_.path })) {
            $null = [IO.Directory]::CreateDirectory((Get-ItemPath $i), (New-ItemSecurity $true (ConvertTo-MappedSddl $i.sddl $head.sourceMachineSid $operator)))
        }
        foreach ($i in @($dirs | Where-Object { $_.path } | Sort-Object { $_.path.Length })) { $null = [IO.Directory]::CreateDirectory((Get-ItemPath $i)) }
        # 2. Every file with its hash checked while writing.
        $buffer = [byte[]]::new($script:BufferSize)
        foreach ($i in $files) {
            $path = Get-ItemPath $i
            $in = $entries[(ConvertTo-EntryName $i.root $i.path)].Open(); $out = [IO.File]::Open($path, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None); $sha = [Security.Cryptography.SHA256]::Create()
            try {
                while (($n = $in.Read($buffer, 0, $buffer.Length)) -gt 0) { $null = $sha.TransformBlock($buffer, 0, $n, $null, 0); $out.Write($buffer, 0, $n) }
                $null = $sha.TransformFinalBlock([byte[]]::new(0), 0, 0); $out.Flush($true)
                $got = ConvertTo-Hex $sha.Hash
            } finally { $sha.Dispose(); $out.Dispose(); $in.Dispose() }
            if ($got -cne $i.sha256) { throw "BUNDLE_INVALID: bytes of $($i.path)" }
        }
        # 3. Services exist before ACLs that name their service SIDs; all start disabled.
        foreach ($s in $record.services) { Register-MovedService $s $operator $head.sourceMachineSid; Compare-MovedService $s }
        # 4. Owners and ACLs, parents first; accounts of the source computer become this operator.
        foreach ($i in $items) { Set-ItemSecurity (Get-ItemPath $i) ([bool]$i.dir) (ConvertTo-MappedSddl $i.sddl $head.sourceMachineSid $operator) }
        foreach ($i in $items) { Assert-ItemSecurity (Get-ItemPath $i) ([bool]$i.dir) (ConvertTo-MappedSddl $i.sddl $head.sourceMachineSid $operator) }
        # 5. State records name the computer and the operator; later operators compare both.
        $rewritten = @(); $original = Join-Path $work 'original-state'; New-PrivateDirectory $original
        foreach ($i in @($files | Where-Object { $_.path -like '*.json' -and $_.bytes -le 4MB })) {
            $path = Get-ItemPath $i
            $text = [IO.File]::ReadAllText($path, [Text.UTF8Encoding]::new($false))
            $next = Get-JsonStateRewrite $text $head.sourceComputer $env:COMPUTERNAME $head.sourceMachineSid $operator
            if ($next -cne $text) {
                $copy = Join-Path $original ((Get-TextSha256 ($i.root + '/' + $i.path)).Substring(0, 16) + '.json'); [IO.File]::Copy($path, $copy, $false)
                $security = [IO.File]::GetAccessControl($path, [Security.AccessControl.AccessControlSections]'Owner,Access')
                $temp = $path + '.' + [guid]::NewGuid().ToString() + '.tmp'
                Write-NewText $temp $next; [IO.File]::SetAccessControl($temp, $security)
                [IO.File]::Replace($temp, $path, [NullString]::Value)
                Assert-ItemSecurity $path $false (ConvertTo-MappedSddl $i.sddl $head.sourceMachineSid $operator)
                $rewritten += [ordered]@{ root = $i.root; path = $i.path; before = $i.sha256; after = (Get-FileSha256 $path); copy = $copy }
            }
        }
        # 6. Attributes and times: files, then directories deepest first.
        foreach ($i in $files) {
            $info = [IO.FileInfo]::new((Get-ItemPath $i))
            $info.CreationTimeUtc = [DateTime]::Parse($i.created).ToUniversalTime(); $info.LastWriteTimeUtc = [DateTime]::Parse($i.modified).ToUniversalTime()
            $info.Attributes = [IO.FileAttributes]$i.attributes
        }
        foreach ($i in @($dirs | Sort-Object { $_.path.Length } -Descending)) {
            $info = [IO.DirectoryInfo]::new((Get-ItemPath $i)); $info.CreationTimeUtc = [DateTime]::Parse($i.created).ToUniversalTime(); $info.LastWriteTimeUtc = [DateTime]::Parse($i.modified).ToUniversalTime()
        }
        # 7. Tasks (registered disabled, enabled by Start) and firewall rules.
        foreach ($t in $record.tasks) { $null = Register-ScheduledTask -Xml (Disable-TaskXml $t.xml) -TaskName $t.name -TaskPath $t.path }
        foreach ($t in $record.tasks) { if ((Get-ScheduledTask -TaskName $t.name -TaskPath $t.path).State -ne 'Disabled') { throw ('TASK_ENABLED: ' + $t.name) } }
        foreach ($f in $record.firewall) {
            $rule = @{ Name = $f.name; DisplayName = $f.displayName; Direction = $f.direction; Action = $f.action; Enabled = $f.enabled; Profile = $f.profile; Protocol = $f.protocol
                LocalAddress = @($f.localAddress); RemoteAddress = @($f.remoteAddress); LocalPort = @($f.localPort); RemotePort = @($f.remotePort) }
            if ($f.description) { $rule.Description = $f.description }
            if ($f.program -and $f.program -ne 'Any') { $rule.Program = $f.program }
            $null = New-NetFirewallRule @rule
        }
        $moved = @(Get-FirewallRecords)
        foreach ($f in $record.firewall) {
            $m = @($moved | Where-Object { $_.name -eq $f.name })
            if ($m.Count -ne 1 -or (ConvertTo-Json -InputObject ([pscustomobject]$m[0]) -Compress) -cne (ConvertTo-Json -InputObject $f -Compress)) { throw ('FIREWALL_DIFFERS: ' + $f.name) }
        }
        Write-Record (Join-Path $work 'imported.json') ([ordered]@{ importedAt = [DateTime]::UtcNow.ToString('o'); rewritten = $rewritten; sidMap = $mapped })
        Write-Output ('IMPORTED from ' + $head.sourceComputer + ': ' + $items.Count + ' items, ' + @($record.services).Count + ' services registered disabled, ' + $rewritten.Count + ' state records rebound to this computer.')
        Write-Output 'Next: give this computer the LAN address of the old server, then Start.'
    } finally {
        if ($zip) { $zip.Dispose() }; if ($zipStream) { $zipStream.Dispose() }
        Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue
        if (-not $Apply -and (Test-Path -LiteralPath $work)) { Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue }
    }
}

function Invoke-Start {
    Assert-Elevated
    $work = Get-LatestRecord 'import'
    if (-not $work -or -not (Test-Path -LiteralPath (Join-Path $work 'imported.json'))) { throw 'No completed Import on this computer.' }
    if (Test-Path -LiteralPath (Join-Path $work 'starting.json')) { throw 'Start already ran here; inspect the services instead of running it again.' }
    $import = Read-Json (Join-Path $work 'import.json'); $record = $import.record
    # The LAN gateway and its firewall rule are bound to the old server's address: it must be here, unique.
    $required = @($record.firewall | ForEach-Object { @($_.localAddress) } | Where-Object { $_ -and $_ -notin @('Any', 'LocalSubnet') } | Select-Object -Unique)
    $here = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue)
    foreach ($a in $required) {
        $match = @($here | Where-Object { $_.IPAddress -eq $a })
        if (-not $match.Count) { throw "ADDRESS_REQUIRED: $a is not assigned to this computer. Give it the old server's address (router reservation or static), then Start again." }
        if (@($match | Where-Object { $_.AddressState -ne 'Preferred' }).Count) { throw "ADDRESS_CONFLICT: $a is not usable here (another device still has it?)." }
    }
    $names = @($record.services | ForEach-Object { $_.name })
    foreach ($s in $record.services) { if ((Get-Service $s.name).Status -ne 'Stopped') { throw ('SERVICE_RUNNING: ' + $s.name) } }
    $backupConfig = Join-Path $DataRoot 'EdgeBackup\private\edge-backup.json'; $backupMissing = $null
    if (Test-Path -LiteralPath $backupConfig) { $dest = [string](Read-Json $backupConfig).destination; if ($dest -and -not (Test-Path -LiteralPath $dest)) { $backupMissing = $dest } }
    $running = @($record.services | Where-Object { $_.state -eq 'Running' } | ForEach-Object { $_.name })
    $order = @(@(@('PickChickPostgres') | Where-Object { $_ -in $names }) + @(Get-OrderedServices $names $script:StartOrder) | Where-Object { $_ -in $running })
    if (-not $Apply) { [ordered]@{ mode = 'start'; apply = $false; addresses = $required; start = $order; backupDestinationMissing = $backupMissing } | ConvertTo-Json; Write-Output 'VERIFIED: run again with -Apply. After it the old server must never start again.'; return }
    Initialize-Native
    Write-NewText (Join-Path $work 'starting.json') (@{ at = [DateTime]::UtcNow.ToString('o') } | ConvertTo-Json)
    foreach ($s in $record.services) { [PcMoveNative]::SetStart($s.name, [uint32](Get-RecordValue $s 'Start')); Compare-MovedService $s -WithStart }
    $failed = @()
    foreach ($name in $order) { try { Start-Service -Name $name; Wait-ServiceStatus $name 'Running' 90 } catch { $failed += $name } }
    if ($failed.Count) { throw ('START_FAILED: ' + ($failed -join ', ') + '. Services stay as they are for inspection; do not start the old server.') }
    # Same listeners as before Export, owned by the same services. A cloud tunnel may be reconnecting.
    $expected = @($record.listeners | ForEach-Object { $_.service + '|' + $_.address + '|' + $_.port })
    $hard = @($expected | Where-Object { $_ -notlike '*Tunnel|*' })
    $deadline = [DateTime]::UtcNow.AddSeconds(120)
    do {
        $actual = @(Get-ListenerRecords $names | ForEach-Object { $_.service + '|' + $_.address + '|' + $_.port })
        $missing = @($expected | Where-Object { $_ -notin $actual }); if (-not $missing.Count) { break }; Start-Sleep -Seconds 3
    } while ([DateTime]::UtcNow -lt $deadline)
    if (@($missing | Where-Object { $_ -in $hard }).Count) { throw ('LISTENERS_MISSING: ' + ($missing -join ', ')) }
    foreach ($m in $missing) { Write-Warning ('Cloud tunnel not listening yet: ' + $m + '; check the internet connection of this computer.') }
    foreach ($l in @($record.listeners | Where-Object { $_.service -eq 'PickChickEdge' -and $_.address -eq '127.0.0.1' })) {
        $deadline = [DateTime]::UtcNow.AddSeconds(120); $ready = $false
        do { try { $r = Invoke-WebRequest -UseBasicParsing -Uri ('http://127.0.0.1:' + $l.port + '/health/ready') -TimeoutSec 5; $ready = $r.StatusCode -eq 200 } catch { $ready = $false }; if (-not $ready) { Start-Sleep -Seconds 3 } } while (-not $ready -and [DateTime]::UtcNow -lt $deadline)
        if (-not $ready) { throw ('EDGE_NOT_READY on port ' + $l.port) }
    }
    $enabled = @()
    foreach ($t in $record.tasks) {
        if ($t.state -eq 'Disabled') { continue }
        if ($backupMissing -and $t.name -eq 'PickChickEdgeBackup') { continue }
        $null = Enable-ScheduledTask -TaskName $t.name -TaskPath $t.path; $enabled += $t.name
    }
    Remove-Item -LiteralPath (Join-Path $MoveRoot ('receiver\' + $import.keyId + '.xml')) -Force -ErrorAction SilentlyContinue
    Write-Record (Join-Path $work 'started.json') ([ordered]@{ startedAt = [DateTime]::UtcNow.ToString('o'); services = $order; tasks = $enabled; backupDestinationMissing = $backupMissing })
    Write-Output ('READY: ' + $order.Count + ' services running with the listeners of the old server; edge ready; tasks enabled: ' + ($enabled -join ', ') + '.')
    if ($backupMissing) { Write-Output ("BACKUP_DESTINATION_MISSING: $backupMissing does not exist here; the backup task stays disabled. Run install-edge-backup.ps1 -Mode Install with a destination on this computer.") }
}

function Invoke-Discard {
    Assert-Elevated
    $work = Get-LatestRecord 'import'
    if (-not $work -or -not (Test-Path -LiteralPath (Join-Path $work 'import.json'))) { throw 'No Import on this computer.' }
    if (Test-Path -LiteralPath (Join-Path $work 'starting.json')) { throw 'DISCARD_UNSAFE: Start ran here; this computer owns the point now.' }
    if (Test-Path -LiteralPath (Join-Path $work 'discarded.json')) { throw 'Already discarded.' }
    $record = (Read-Json (Join-Path $work 'import.json')).record
    $plan = [ordered]@{ mode = 'discard'; apply = [bool]$Apply; services = @($record.services | ForEach-Object { $_.name }); tasks = @($record.tasks | ForEach-Object { $_.name }); firewall = @($record.firewall | ForEach-Object { $_.name }); roots = @($script:Roots.Values) }
    if (-not $Apply) { $plan | ConvertTo-Json; Write-Output 'VERIFIED: run again with -Apply to remove all of it.'; return }
    foreach ($s in $record.services) { if (Get-Service -Name $s.name -ErrorAction SilentlyContinue) { if ((Get-Service $s.name).Status -ne 'Stopped') { throw ('SERVICE_RUNNING: ' + $s.name) }; & sc.exe delete $s.name | Out-Null; if ($LASTEXITCODE -ne 0) { throw ('Service removal failed: ' + $s.name) } } }
    foreach ($t in $record.tasks) { if (Get-ScheduledTask -TaskName $t.name -TaskPath $t.path -ErrorAction SilentlyContinue) { Unregister-ScheduledTask -TaskName $t.name -TaskPath $t.path -Confirm:$false } }
    foreach ($f in $record.firewall) { Remove-NetFirewallRule -Name $f.name -ErrorAction SilentlyContinue }
    foreach ($root in $script:Roots.Values) { if (Test-Path -LiteralPath $root) { Remove-Item -LiteralPath $root -Recurse -Force } }
    Write-NewText (Join-Path $work 'discarded.json') (@{ discardedAt = [DateTime]::UtcNow.ToString('o') } | ConvertTo-Json)
    Write-Output 'DISCARDED: services, tasks, firewall rules and both folders removed; the receiver key stays for another Import.'
}

if ($MyInvocation.InvocationName -ne '.') {
    try {
        switch ($Mode) {
            'Inspect' { Invoke-Inspect }
            'Prepare' { Invoke-Prepare }
            'Export' { Invoke-Export }
            'Rollback' { Invoke-Rollback }
            'Import' { Invoke-Import }
            'Start' { Invoke-Start }
            'Discard' { Invoke-Discard }
        }
    } catch {
        # The message carries the code (TARGET_NOT_EMPTY, BUNDLE_INVALID, ...); the trace names the line for support.
        [Console]::Error.WriteLine('FAILED: ' + $_.Exception.Message)
        [Console]::Error.WriteLine($_.ScriptStackTrace)
        exit 1
    }
}
