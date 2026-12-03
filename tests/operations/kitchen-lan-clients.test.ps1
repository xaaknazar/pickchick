$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
# Functions of the LAN client scripts, loaded from their AST without running the scripts.
# Driven by tests/operations/kitchen-lan.test.mjs, which starts synthetic gateways on loopback
# and checks every file this suite writes with the real gateway and app validators.
$windows = Join-Path $PSScriptRoot '../../infra/windows'
function Get-ScriptFunctions([string]$Path) {
  $tokens = $null; $errors = $null
  $ast = [Management.Automation.Language.Parser]::ParseFile($Path, [ref]$tokens, [ref]$errors)
  if ($errors.Count) { throw "Parse errors in $Path" }
  $map = [ordered]@{}
  foreach ($node in $ast.FindAll({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] }, $false)) {
    if ($map.Contains($node.Name)) { throw "Duplicate function $($node.Name) in $Path" }
    $map[$node.Name] = $node.Extent.Text
  }
  return $map
}
$kitchen = Get-ScriptFunctions (Join-Path $windows 'install-kitchen-client.ps1')
$pos = Get-ScriptFunctions (Join-Path $windows 'install-pos-client.ps1')
$update = Get-ScriptFunctions (Join-Path $windows 'update-kitchen-lan-clients.ps1')
$installer = Get-ScriptFunctions (Join-Path $windows 'install-kitchen-lan.ps1')
$script:count = 0
function Assert-True($Condition, [string]$Message) {
  if (-not $Condition) { throw "FAILED: $Message" }
  $script:count++
}
function Assert-Throws([scriptblock]$Block, [string]$Pattern, [string]$Message) {
  $thrown = $null
  try { $null = & $Block } catch { $thrown = $_.Exception.Message }
  if ($null -eq $thrown -or -not $thrown.Contains($Pattern)) { throw "FAILED: $Message (expected $Pattern, got [$thrown])" }
  $script:count++
}
$shared = @('Test-LanIPv4', 'Test-LanText', 'ConvertFrom-LanJsonObject', 'Read-LanPublicConfig', 'Read-LanDerLength', 'Get-LanSanIPv4', 'Get-LanCertificate', 'Assert-LanCertificate', 'Invoke-LanProbe', 'Test-LanClientProfile', 'Write-LanJsonFile', 'Get-LanAppVersion', 'Set-LanAutostart', 'Get-LanAutostart')
foreach ($name in $shared) { Assert-True ($kitchen.Contains($name) -and $pos.Contains($name) -and $kitchen[$name] -ceq $pos[$name]) "$name is the same in both client installers" }
foreach ($name in @('Test-LanIPv4', 'Test-LanText')) { Assert-True ($update[$name] -ceq $kitchen[$name]) "$name is the same in the update script" }
Assert-True ($update['Test-LanIPv4'] -ceq $installer['Test-LanIPv4']) 'Test-LanIPv4 is the installer one'
Assert-True ($update['Assert-LanAcl'] -ceq $installer['Assert-LanAcl']) 'Assert-LanAcl is the installer one'
foreach ($text in $kitchen.Values) { . ([scriptblock]::Create($text)) }
foreach ($name in @('New-PosPrinter', 'New-PosClientConfig', 'Get-PosLanKey')) { . ([scriptblock]::Create($pos[$name])) }
foreach ($name in @('Read-LanClients', 'ConvertTo-LanJsonString', 'Test-LanKeyClients', 'Get-LanPosPairing', 'Test-LanAnyAddress', 'New-LanGatewayConfig', 'Get-LanProfileCounts')) { . ([scriptblock]::Create($update[$name])) }

$utf8 = [Text.UTF8Encoding]::new($false)
$out = $env:LAN_TEST_OUT
$hostAddress = $env:LAN_TEST_HOST
$pem = [IO.File]::ReadAllText($env:LAN_TEST_CERT)
$otherPem = [IO.File]::ReadAllText($env:LAN_TEST_OTHER_CERT)
$sha = $env:LAN_TEST_CERT_SHA
$ports = $env:LAN_TEST_PORTS | ConvertFrom-Json
$id = '10000000-0000-4000-8000-000000000011'
$otherId = '10000000-0000-4000-8000-000000000012'
$label = -join [char[]](0x0422, 0x043E, 0x0447, 0x043A, 0x0430)
function Json([object]$Value) { return $utf8.GetBytes(($Value | ConvertTo-Json -Depth 5 -Compress)) }

# ---- Addresses ----
foreach ($good in @('10.0.1.2', '172.16.0.1', '172.31.255.254', '192.168.77.10')) { Assert-True (Test-LanIPv4 $good) "$good is private" }
foreach ($bad in @('127.0.0.1', '0.0.0.0', '8.8.8.8', '172.32.0.1', '10.01.1.2', '10', '::1', 'localhost', '', '192.168.1.1 ')) { Assert-True (-not (Test-LanIPv4 $bad)) "$bad is refused" }

# ---- Public config ----
$public = [ordered]@{ edgeHost = $hostAddress; edgePort = 3443; edgeCertificatePem = $pem; terminalId = $id; branchLabel = $label }
$read = Read-LanPublicConfig (Json $public)
Assert-True ($read.edgeHost -ceq $hostAddress -and $read.edgePort -eq 3443 -and $read.edgePort -is [int]) 'public config address'
Assert-True ($read.edgeCertificatePem -ceq ($pem.Trim() + "`n") -and $read.branchLabel -ceq $label) 'public config certificate and label'
Assert-True (-not $read.Contains('terminalId')) 'the public terminalId is never used'
$bom = [byte[]](@(0xEF, 0xBB, 0xBF) + (Json $public))
Assert-True ((Read-LanPublicConfig $bom).edgeHost -ceq $hostAddress) 'a BOM is accepted'
Assert-Throws { Read-LanPublicConfig (Json ([ordered]@{ edgeHost = $hostAddress; edgePort = 3443; edgeCertificatePem = $pem; extra = 1 })) } 'LAN_PUBLIC_CONFIG_INVALID' 'unexpected key'
Assert-Throws { Read-LanPublicConfig (Json ([ordered]@{ edgeHost = $hostAddress; edgePort = 3443 })) } 'LAN_PUBLIC_CONFIG_INVALID' 'missing certificate'
Assert-Throws { Read-LanPublicConfig (Json ([ordered]@{ edgeHost = '8.8.8.8'; edgePort = 3443; edgeCertificatePem = $pem })) } 'LAN_PUBLIC_CONFIG_INVALID' 'public address'
Assert-Throws { Read-LanPublicConfig (Json ([ordered]@{ edgeHost = $hostAddress; edgePort = '3443'; edgeCertificatePem = $pem })) } 'LAN_PUBLIC_CONFIG_INVALID' 'port as text'
Assert-Throws { Read-LanPublicConfig (Json ([ordered]@{ edgeHost = $hostAddress; edgePort = 80; edgeCertificatePem = $pem })) } 'LAN_PUBLIC_CONFIG_INVALID' 'privileged port'
Assert-Throws { Read-LanPublicConfig $utf8.GetBytes('[1]') } 'LAN_JSON_INVALID' 'array'
Assert-Throws { Read-LanPublicConfig ([byte[]](0x7B, 0xC0, 0xAF, 0x7D)) } 'LAN_JSON_INVALID' 'invalid UTF-8'
Assert-Throws { Read-LanPublicConfig ([byte[]]::new(0)) } 'LAN_JSON_INVALID' 'empty'

# ---- Certificate ----
$certificate = Get-LanCertificate $pem
Assert-True ($certificate.Sha256 -ceq $sha) 'the DER SHA-256 of the certificate'
Assert-True (@($certificate.IPv4) -ccontains $hostAddress) 'the IP SAN'
Assert-LanCertificate $certificate $sha.ToUpperInvariant() $hostAddress (Get-Date); $script:count++
Assert-Throws { Assert-LanCertificate $certificate ('0' * 64) $hostAddress (Get-Date) } 'LAN_CERTIFICATE_SHA256_MISMATCH' 'another pin'
$other = Get-LanCertificate $otherPem
Assert-Throws { Assert-LanCertificate $other $other.Sha256 $hostAddress (Get-Date) } 'LAN_CERTIFICATE_IP_MISMATCH' 'a certificate of another IP'
Assert-Throws { Assert-LanCertificate $certificate $sha $hostAddress ((Get-Date).AddDays(30)) } 'LAN_CERTIFICATE_NOT_VALID_NOW' 'expired'
Assert-Throws { Assert-LanCertificate $certificate $sha $hostAddress ((Get-Date).AddDays(-30)) } 'LAN_CERTIFICATE_NOT_VALID_NOW' 'not yet valid'
Assert-Throws { Get-LanCertificate ($pem + $pem) } 'LAN_CERTIFICATE_INVALID' 'two certificates'
Assert-Throws { Get-LanCertificate "-----BEGIN PRIVATE KEY-----`nAAAA`n-----END PRIVATE KEY-----" } 'LAN_CERTIFICATE_INVALID' 'a key'
# subjectAltName: DNS name, IPv4, IPv6 (only the IPv4 counts), short and long DER lengths.
$san = [byte[]](0x30, 0x1D, 0x82, 0x03, 0x61, 0x2E, 0x62, 0x87, 0x04, 10, 20, 0, 1, 0x87, 0x10) + [byte[]]::new(16)
Assert-True ((@(Get-LanSanIPv4 $san) -join ',') -ceq '10.20.0.1') 'SAN IPv4 only'
$long = [byte[]](0x30, 0x81, 0x06, 0x87, 0x04, 192, 168, 7, 9)
Assert-True ((@(Get-LanSanIPv4 $long) -join ',') -ceq '192.168.7.9') 'SAN long-form length'
Assert-Throws { Get-LanSanIPv4 ([byte[]](0x30, 0x06, 0x87, 0x04, 10, 20)) } 'LAN_CERTIFICATE_INVALID' 'truncated SAN'
Assert-Throws { Get-LanSanIPv4 ([byte[]](0x31, 0x00)) } 'LAN_CERTIFICATE_INVALID' 'not a SEQUENCE'

# ---- Probes against the synthetic gateways (one per client profile) ----
$k = Test-LanClientProfile $hostAddress $ports.kitchen $sha 'kitchen' '127.0.0.1' 3
Assert-True ($k.Health -eq 200 -and $k.Reached -eq 401 -and $k.Blocked -eq 404) 'kitchen profile'
$d = Test-LanClientProfile $hostAddress $ports.display $sha 'display' '127.0.0.1' 3
Assert-True ($d.Reached -eq 200 -and $d.Blocked -eq 404) 'display profile'
$p = Test-LanClientProfile $hostAddress $ports.pos $sha 'pos' '127.0.0.1' 3
Assert-True ($p.Reached -eq 401 -and $p.Blocked -eq 404) 'pos profile'
Assert-Throws { Test-LanClientProfile $hostAddress $ports.kitchen $sha 'pos' '127.0.0.1' 3 } 'LAN_PROFILE_MISMATCH' 'a kitchen IP is not a cash desk'
Assert-Throws { Test-LanClientProfile $hostAddress $ports.kitchen $sha 'display' '127.0.0.1' 3 } 'LAN_PROFILE_MISMATCH' 'a kitchen IP is not the board'
Assert-Throws { Test-LanClientProfile $hostAddress $ports.pos $sha 'kitchen' '127.0.0.1' 3 } 'LAN_PROFILE_MISMATCH' 'a desk IP is not a kitchen screen'
Assert-Throws { Test-LanClientProfile $hostAddress $ports.display $sha 'kitchen' '127.0.0.1' 3 } 'LAN_PROFILE_MISMATCH' 'the board IP is not a kitchen screen'
Assert-Throws { Test-LanClientProfile $hostAddress $ports.unlisted $sha 'kitchen' '127.0.0.1' 3 } 'LAN_CLIENT_NOT_LISTED' 'an unlisted IP'
Assert-Throws { Invoke-LanProbe $hostAddress $ports.kitchen $other.Sha256 '/healthz' '127.0.0.1' } 'LAN_PROBE_CERTIFICATE_MISMATCH' 'another certificate pin'
Assert-Throws { Invoke-LanProbe $hostAddress $ports.closed $sha '/healthz' '127.0.0.1' 2000 } 'LAN_PROBE_UNREACHABLE' 'nothing listens'
# 17.11.2026: a monoblock known by its key, from an address the server does not list.
$lanKey = $env:LAN_TEST_KEY
$kk = Test-LanClientProfile $hostAddress $ports.keyed $sha 'kitchen' '127.0.0.1' 3 $lanKey
Assert-True ($kk.Health -eq 200 -and $kk.Reached -eq 401 -and $kk.Blocked -eq 404) 'kitchen profile by key'
Assert-Throws { Test-LanClientProfile $hostAddress $ports.keyed $sha 'kitchen' '127.0.0.1' 3 } 'LAN_CLIENT_NOT_LISTED' 'the same address without the key'
Assert-Throws { Test-LanClientProfile $hostAddress $ports.keyed $sha 'kitchen' '127.0.0.1' 3 ('A' * 43) } 'LAN_CLIENT_NOT_LISTED' 'another key'
Assert-Throws { Invoke-LanProbe $hostAddress $ports.keyed $sha '/healthz' '127.0.0.1' 2000 'short' } 'LAN_KEY_INVALID' 'a malformed key is never sent'

# ---- Client list of the gateway ----
$bind = '10.20.0.1'
$clients = @(
  [ordered]@{ address = '10.20.0.11'; profile = 'kitchen'; label = $label },
  [ordered]@{ address = '10.20.0.12'; profile = 'display' },
  [ordered]@{ address = '10.20.0.21'; profile = 'pos'; label = 'Desk "1" \ A' },
  [ordered]@{ address = '10.20.0.22'; profile = 'pos' }
)
$list = @(Read-LanClients (Json $clients) $bind)
Assert-True ($list.Count -eq 4 -and $list[0].label -ceq $label -and -not $list[1].Contains('label')) 'clients are read'
$counts = Get-LanProfileCounts $list
Assert-True ($counts.kitchen -eq 1 -and $counts.display -eq 1 -and $counts.pos -eq 2) 'profile counts'
$single = @(Read-LanClients $utf8.GetBytes('[{"address":"10.20.0.11","profile":"kitchen"}]') $bind -Legacy)
Assert-True ($single.Count -eq 1 -and $single[0].address -ceq '10.20.0.11') 'one legacy kitchen client'
Assert-Throws { Read-LanClients (Json $clients) $bind -Legacy } 'LAN_CLIENTS_LEGACY_KITCHEN_ONLY' 'legacy has kitchen screens only'
$many = @(1..33 | ForEach-Object { [ordered]@{ address = "10.20.1.$_"; profile = 'kitchen' } })
Assert-Throws { Read-LanClients (Json $many) $bind } 'LAN_CLIENTS_INVALID' '33 clients'
Assert-True (@(Read-LanClients (Json ($many[0..31])) $bind).Count -eq 32) '32 clients'
Assert-Throws { Read-LanClients (Json ($many[0..20])) $bind -Legacy } 'LAN_CLIENTS_INVALID' '21 legacy clients'
foreach ($bad in @(
    '[]', '{"address":"10.20.0.11","profile":"kitchen"}', '[{"address":"10.20.0.11"}]',
    '[{"address":"10.20.0.11","profile":"Kitchen"}]', '[{"address":"10.20.0.11","profile":"owner"}]',
    '[{"address":"10.20.0.011","profile":"kitchen"}]', '[{"address":"8.8.8.8","profile":"kitchen"}]',
    '[{"address":"10.20.0.1","profile":"kitchen"}]', '[{"address":167772171,"profile":"kitchen"}]',
    '[{"address":"10.20.0.11","profile":"kitchen"},{"address":"10.20.0.11","profile":"pos"}]',
    '[{"address":"10.20.0.11","profile":"kitchen","extra":1}]', '[{"address":"10.20.0.11","profile":"kitchen","label":""}]',
    ('[{"address":"10.20.0.11","profile":"kitchen","label":"' + ('x' * 61) + '"}]'), '[{"address":"10.20.0.11","profile":"kitchen","label":"a\nb"}]', '[1]')) {
  Assert-Throws { Read-LanClients $utf8.GetBytes($bad) $bind } 'LAN_CLIENTS' "clients file $bad"
}

$keySha = 'ab' * 32
$keyed = @(Read-LanClients $utf8.GetBytes('[{"keySha256":"' + $keySha + '","profile":"kitchen","label":"Kitchen"},{"address":"10.20.0.21","profile":"pos"}]') $bind)
Assert-True ($keyed.Count -eq 2 -and $keyed[0].keySha256 -ceq $keySha -and -not $keyed[0].Contains('address') -and $keyed[0].label -ceq 'Kitchen') 'a key client is read'
Assert-True ((Test-LanKeyClients $keyed) -and -not (Test-LanKeyClients $list)) 'a key client makes the list a key list'
Assert-Throws { Read-LanClients $utf8.GetBytes('[{"keySha256":"' + $keySha + '","profile":"kitchen"}]') $bind -Legacy } 'LAN_CLIENTS_LEGACY_NO_KEYS' 'legacy has no key clients'
foreach ($bad in @(
    ('[{"keySha256":"' + $keySha.ToUpperInvariant() + '","profile":"kitchen"}]'),
    ('[{"keySha256":"' + $keySha.Substring(1) + '","profile":"kitchen"}]'),
    ('[{"keySha256":"' + $keySha + '","address":"10.20.0.11","profile":"kitchen"}]'),
    '[{"profile":"kitchen"}]', '[{"keySha256":1,"profile":"kitchen"}]',
    ('[{"keySha256":"' + $keySha + '","profile":"kitchen"},{"keySha256":"' + $keySha + '","profile":"pos"}]'))) {
  Assert-Throws { Read-LanClients $utf8.GetBytes($bad) $bind } 'LAN_CLIENTS_INVALID' "key clients file $bad"
}

# ---- Gateway config text (the Node test runs the gateway --check on these files) ----
foreach ($text in @('plain', 'quote " and \ back', ("tab`tnew`n"), $label, ([string][char]0xD83C + [char]0xDF57))) {
  Assert-True ((ConvertFrom-Json -InputObject ('{"v":' + (ConvertTo-LanJsonString $text) + '}')).v -ceq $text) "JSON string round trip"
}
$current = ConvertFrom-Json -InputObject (@{ bindAddress = $bind; port = 3443; clientAddresses = @('10.20.0.11'); edgePort = 3101; pfxPath = $env:LAN_TEST_PFX; passphrase = $env:LAN_TEST_PASSPHRASE } | ConvertTo-Json -Compress)
$profiled = New-LanGatewayConfig $current $list
Assert-True ($profiled -cmatch '^[\x20-\x7e]+$' -and $profiled.Contains('\' + 'u0422')) 'the gateway config is ASCII JSON'
$parsed = ConvertFrom-Json -InputObject $profiled
Assert-True (@($parsed.PSObject.Properties.Name) -join ',' -ceq 'bindAddress,port,clients,maxConnections,edgePort,pfxPath,passphrase') 'gateway config keys'
Assert-True (@($parsed.clients).Count -eq 4 -and $parsed.clients[2].label -ceq 'Desk "1" \ A' -and $parsed.maxConnections -eq 64 -and $parsed.passphrase -ceq $env:LAN_TEST_PASSPHRASE) 'gateway clients'
[IO.File]::WriteAllText((Join-Path $out 'gateway-clients.json'), $profiled, $utf8)
$legacy = New-LanGatewayConfig $current $single -Legacy
$parsed = ConvertFrom-Json -InputObject $legacy
Assert-True ((@($parsed.PSObject.Properties.Name) -join ',') -ceq 'bindAddress,port,clientAddresses,edgePort,pfxPath,passphrase' -and @($parsed.clientAddresses).Count -eq 1) 'legacy gateway config'
[IO.File]::WriteAllText((Join-Path $out 'gateway-legacy.json'), $legacy, $utf8)
$keyedConfig = New-LanGatewayConfig $current $keyed
$parsed = ConvertFrom-Json -InputObject $keyedConfig
Assert-True ((@($parsed.PSObject.Properties.Name) -join ',') -ceq 'bindAddress,port,anyAddress,clients,maxConnections,edgePort,pfxPath,passphrase' -and $parsed.anyAddress -eq $true) 'a key client: the gateway listens on every address'
Assert-True ($parsed.clients[0].keySha256 -ceq $keySha -and (@($parsed.clients[0].PSObject.Properties.Name) -join ',') -ceq 'keySha256,profile,label' -and $parsed.clients[1].address -ceq '10.20.0.21') 'the key client entry'
[IO.File]::WriteAllText((Join-Path $out 'gateway-keys.json'), $keyedConfig, $utf8)
Assert-True ((New-LanGatewayConfig $parsed $list) -cnotmatch 'anyAddress') 'addresses only again: bound to one address'
$withExtra = ConvertFrom-Json -InputObject '{"bindAddress":"10.20.0.1","port":3443,"edgePort":3101,"pfxPath":"x","passphrase":"0123456789abcdef0123456789abcdef","owner":1}'
Assert-Throws { New-LanGatewayConfig $withExtra $list } 'LAN_CONFIG_INVALID' 'unknown key in the installed config'
$short = ConvertFrom-Json -InputObject '{"bindAddress":"10.20.0.1","port":3443,"edgePort":3101,"pfxPath":"x","passphrase":"short"}'
Assert-Throws { New-LanGatewayConfig $short $list } 'LAN_CONFIG_INVALID' 'short passphrase'

# ---- Cash desk pairing by code (-PosPairing On|Off, 02.12.2026) ----
# State after a run: the switch wins, otherwise installation.json; config and record must agree.
Assert-True ((Get-LanPosPairing '' $false '') -ceq '') 'never switched on: no pairing'
Assert-True ((Get-LanPosPairing 'On' $false '') -ceq 'on') 'On switches pairing on'
Assert-True ((Get-LanPosPairing 'on' $false '') -ceq 'on') 'the switch value is not case sensitive'
Assert-True ((Get-LanPosPairing '' $true 'on') -ceq 'on') 'a run without the switch keeps pairing on'
Assert-True ((Get-LanPosPairing 'Off' $true 'on') -ceq 'off') 'Off after On'
Assert-True ((Get-LanPosPairing '' $false 'off') -ceq 'off') 'a run without the switch keeps it off'
Assert-True ((Get-LanPosPairing 'On' $false 'off') -ceq 'on') 'On again after Off'
Assert-True ((Get-LanPosPairing 'Off' $false '') -ceq '') 'Off on a gateway that never paired changes nothing'
Assert-True ((Get-LanPosPairing '' $false 'off' -Legacy) -ceq '') 'legacy after Off'
Assert-Throws { Get-LanPosPairing '' $true '' } 'LAN_POS_PAIRING_RECORD' 'config on, record without pairing'
Assert-Throws { Get-LanPosPairing '' $false 'on' } 'LAN_POS_PAIRING_RECORD' 'record on, config without pairing'
Assert-Throws { Get-LanPosPairing '' $false 'yes' } 'LAN_POS_PAIRING_RECORD' 'unknown recorded value'
Assert-Throws { Get-LanPosPairing 'On' $false '' -Legacy } 'LAN_POS_PAIRING_LEGACY' 'no pairing in the legacy format'
Assert-Throws { Get-LanPosPairing '' $true 'on' -Legacy } 'LAN_POS_PAIRING_LEGACY' 'legacy while pairing is on'
Assert-True ((Test-LanAnyAddress $list 'on') -and (Test-LanAnyAddress $list 'off') -and -not (Test-LanAnyAddress $list '') -and (Test-LanAnyAddress $keyed '')) 'pairing and paired desks need every address'
$pairingConfig = New-LanGatewayConfig $current $list -PosPairing 'on'
$parsed = ConvertFrom-Json -InputObject $pairingConfig
Assert-True ((@($parsed.PSObject.Properties.Name) -join ',') -ceq 'bindAddress,port,anyAddress,posPairing,clients,maxConnections,edgePort,pfxPath,passphrase' -and $parsed.anyAddress -eq $true -and $parsed.posPairing -eq $true) 'On: every address and the pairing routes'
[IO.File]::WriteAllText((Join-Path $out 'gateway-pairing.json'), $pairingConfig, $utf8)
$offConfig = New-LanGatewayConfig $parsed $list -PosPairing 'off'
$parsed = ConvertFrom-Json -InputObject $offConfig
Assert-True ((@($parsed.PSObject.Properties.Name) -join ',') -ceq 'bindAddress,port,anyAddress,clients,maxConnections,edgePort,pfxPath,passphrase' -and $parsed.anyAddress -eq $true) 'Off: the pairing routes close, every address stays for paired desks'
[IO.File]::WriteAllText((Join-Path $out 'gateway-paired-off.json'), $offConfig, $utf8)
Assert-True ((New-LanGatewayConfig $parsed $list) -cnotmatch 'anyAddress|posPairing') 'no pairing state: bound to one address as before'
Assert-True ((New-LanGatewayConfig (ConvertFrom-Json -InputObject $pairingConfig) $keyed -PosPairing 'on') -cmatch '"anyAddress":true,"posPairing":true,"clients":\[\{"keySha256"') 'pairing with key clients'
Assert-Throws { New-LanGatewayConfig $current $single -Legacy -PosPairing 'on' } 'LAN_CONFIG_INVALID' 'legacy format with pairing'
Assert-Throws { New-LanGatewayConfig $current $list -PosPairing 'yes' } 'LAN_CONFIG_INVALID' 'unknown pairing state'
# A new point server from the main-desk installer: pairing on and no clients yet; the first
# kitchen is added by a normal run without the switch (install-point-services.ps1, 02.12.2026).
$serverOnly = New-LanGatewayConfig $current @() -PosPairing 'on'
$parsed = ConvertFrom-Json -InputObject $serverOnly
Assert-True ($serverOnly -cmatch '"anyAddress":true,"posPairing":true,"clients":\[\],' -and @($parsed.clients).Count -eq 0) 'pairing on with no clients yet'
[IO.File]::WriteAllText((Join-Path $out 'gateway-server-only.json'), $serverOnly, $utf8)
$firstKitchen = New-LanGatewayConfig $parsed $single -PosPairing (Get-LanPosPairing '' $true 'on')
$parsed = ConvertFrom-Json -InputObject $firstKitchen
Assert-True ($parsed.anyAddress -eq $true -and $parsed.posPairing -eq $true -and @($parsed.clients).Count -eq 1 -and $parsed.clients[0].profile -ceq 'kitchen') 'the first kitchen keeps pairing on'
[IO.File]::WriteAllText((Join-Path $out 'gateway-server-first-kitchen.json'), $firstKitchen, $utf8)
$badPairing = ConvertFrom-Json -InputObject '{"bindAddress":"10.20.0.1","port":3443,"anyAddress":true,"posPairing":false,"edgePort":3101,"pfxPath":"x","passphrase":"0123456789abcdef0123456789abcdef"}'
Assert-Throws { New-LanGatewayConfig $badPairing $list } 'LAN_CONFIG_INVALID' 'installed posPairing other than true'

# ---- Kitchen client config (the Node test validates every file with kitchen-desktop) ----
$publicRead = Read-LanPublicConfig (Json $public)
function Save([string]$Name, $Config) { [IO.File]::WriteAllText((Join-Path $out $Name), ($Config | ConvertTo-Json -Depth 5 -Compress), $utf8) }
$fresh = New-KitchenClientConfig $null $publicRead 'prep' ([guid]::Empty)
Assert-True ($fresh.terminalMode -ceq 'prep' -and $fresh.edgeHost -ceq $hostAddress -and $fresh.branchLabel -ceq $label -and -not $fresh.Contains('terminalId')) 'fresh paired kitchen screen'
Save 'kitchen-prep.json' $fresh
Save 'kitchen-display.json' (New-KitchenClientConfig $null $publicRead 'display' ([guid]::Empty))
$staffExisting = ConvertFrom-Json -InputObject ('{"edgePort":3101,"branchLabel":"Old","terminalId":"' + $id + '"}')
$staff = New-KitchenClientConfig $staffExisting $publicRead 'staff' ([guid]::Empty)
Assert-True ($staff.terminalId -ceq $id -and $staff.branchLabel -ceq 'Old' -and $staff.edgePort -eq 3443 -and -not $staff.Contains('terminalMode')) 'staff screen keeps its terminal and label'
Save 'kitchen-staff.json' $staff
Assert-Throws { New-KitchenClientConfig $staffExisting $publicRead 'staff' ([guid]$otherId) } 'KITCHEN_TERMINAL_CHANGE' 'another terminal'
Assert-True ((New-KitchenClientConfig $staffExisting $publicRead 'staff' ([guid]$otherId) -Replace).terminalId -ceq $otherId) 'terminal change with -Replace'
Assert-Throws { New-KitchenClientConfig $staffExisting $publicRead 'prep' ([guid]::Empty) } 'KITCHEN_MODE_CHANGE' 'staff to paired'
$paired = ConvertFrom-Json -InputObject '{"terminalMode":"prep"}'
Assert-Throws { New-KitchenClientConfig $paired $publicRead 'display' ([guid]::Empty) } 'KITCHEN_MODE_CHANGE' 'another paired mode'
Assert-True ((New-KitchenClientConfig $paired $publicRead 'display' ([guid]::Empty) -Replace).terminalMode -ceq 'display') 'mode change with -Replace'
Assert-Throws { New-KitchenClientConfig $paired $publicRead 'staff' ([guid]$id) } 'KITCHEN_MODE_CHANGE' 'paired to staff'
Assert-Throws { New-KitchenClientConfig $null $publicRead 'staff' ([guid]::Empty) } 'KITCHEN_TERMINAL_REQUIRED' 'staff without terminal'
Assert-Throws { New-KitchenClientConfig $null $publicRead 'prep' ([guid]$id) } 'KITCHEN_TERMINAL_UNUSED' 'paired with terminal'
Assert-Throws { New-KitchenClientConfig (ConvertFrom-Json -InputObject '{"proxy":"x"}') $publicRead 'prep' ([guid]::Empty) } 'KITCHEN_CONFIG_INVALID' 'unknown key'
$withKey = New-KitchenClientConfig $staffExisting $publicRead 'staff' ([guid]::Empty) -DeviceKey $lanKey
Assert-True ($withKey.lanKey -ceq $lanKey -and $withKey.terminalId -ceq $id) 'the LAN key goes into the config'
Save 'kitchen-key.json' $withKey
$keyExisting = ConvertFrom-Json -InputObject ($withKey | ConvertTo-Json -Depth 5 -Compress)
Assert-True (-not (New-KitchenClientConfig $keyExisting $publicRead 'staff' ([guid]::Empty)).Contains('lanKey')) 'a run without -LanKey removes the key'
Assert-True ((New-KitchenClientConfig $keyExisting $publicRead 'staff' ([guid]::Empty) -DeviceKey $lanKey).lanKey -ceq $lanKey) 'a run with -LanKey keeps it'
Assert-Throws { New-KitchenClientConfig $null $publicRead 'prep' ([guid]::Empty) -DeviceKey 'short' } 'KITCHEN_CONFIG_INVALID' 'a malformed key'
$keyFile = Join-Path $out 'lan-key.json'
Assert-Throws { Get-KitchenLanKey $keyFile } 'KITCHEN_LAN_KEY_MISSING' 'no key before -ShowLanKey'
$made = Get-KitchenLanKey $keyFile -Create
Assert-True ($made -cmatch '\A[A-Za-z0-9_-]{43}\z') 'a new key is 43 base64url characters'
Assert-True ((Get-KitchenLanKey $keyFile -Create) -ceq $made -and (Get-KitchenLanKey $keyFile) -ceq $made) 'the key is made once and kept'
[IO.File]::WriteAllText((Join-Path $out 'lan-key-sha.txt'), (Get-KitchenLanKeySha256 $made), $utf8)
[IO.File]::WriteAllText((Join-Path $out 'bad-key.json'), '{"lanKey":"short"}', $utf8)
Assert-Throws { Get-KitchenLanKey (Join-Path $out 'bad-key.json') } 'KITCHEN_LAN_KEY_INVALID' 'a damaged key file'

# ---- POS client config (the Node test validates every file with pos-desktop) ----
$posExisting = ConvertFrom-Json -InputObject ('{"edgePort":3101,"branchLabel":"' + $label + '","categories":{"' + $otherId + '":"Combo"},"terminalId":"' + $id + '","pinLength":4,"printer":{"mode":"windows-driver","deviceName":"Old queue"}}')
$escpos = New-PosPrinter '' '10.20.0.50' 9100 $true
$posConfig = New-PosClientConfig $posExisting $publicRead ([guid]::Empty) $escpos
Assert-True ($posConfig.terminalId -ceq $id -and $posConfig.edgeHost -ceq $hostAddress -and $posConfig.edgePort -eq 3443 -and $posConfig.pinLength -eq 4 -and $posConfig.printer.mode -ceq 'escpos-tcp' -and $posConfig.printer.drawerKick -eq $true) 'desk config keeps its keys'
Save 'pos-escpos.json' $posConfig
$kept = New-PosClientConfig $posExisting $publicRead ([guid]::Empty) (New-PosPrinter '' '' 9100 $false)
Assert-True ($kept.printer.deviceName -ceq 'Old queue') 'no printer argument keeps the printer'
Save 'pos-kept.json' $kept
$freshPos = New-PosClientConfig $null $publicRead ([guid]$id) (New-PosPrinter ' Receipt 80 ' '' 9100 $false)
Assert-True ($freshPos.terminalId -ceq $id -and $freshPos.branchLabel -ceq $label -and $freshPos.printer.deviceName -ceq 'Receipt 80') 'fresh desk config'
Save 'pos-fresh.json' $freshPos
Assert-Throws { New-PosClientConfig $null $publicRead ([guid]::Empty) $null } 'POS_TERMINAL_REQUIRED' 'desk without terminal'
Assert-Throws { New-PosClientConfig $posExisting $publicRead ([guid]$otherId) $null } 'POS_TERMINAL_CHANGE' 'another terminal'
Assert-True ((New-PosClientConfig $posExisting $publicRead ([guid]$otherId) $null -Replace).terminalId -ceq $otherId) 'terminal change with -Replace'
Assert-Throws { New-PosClientConfig (ConvertFrom-Json -InputObject ('{"terminalId":"' + $id + '","pinLength":5}')) $publicRead ([guid]::Empty) $null } 'POS_CONFIG_INVALID' 'pinLength'
Assert-Throws { New-PosClientConfig (ConvertFrom-Json -InputObject ('{"terminalId":"' + $id + '","edgeUrl":"x"}')) $publicRead ([guid]::Empty) $null } 'POS_CONFIG_INVALID' 'unknown key'
# A desk linked by a back-office code (POS 0.6.6): lanKey stays true, the key file is only read.
$linked = ConvertFrom-Json -InputObject ('{"edgeHost":"10.20.0.99","edgePort":3443,"edgeCertificatePem":"old","terminalId":"' + $id + '","lanKey":true,"pinLength":4}')
$linkedConfig = New-PosClientConfig $linked $publicRead ([guid]::Empty) $escpos
Assert-True ($linkedConfig.lanKey -eq $true -and $linkedConfig.lanKey -is [bool] -and $linkedConfig.terminalId -ceq $id -and $linkedConfig.edgeHost -ceq $hostAddress -and $linkedConfig.printer.mode -ceq 'escpos-tcp') 'a desk linked by code keeps lanKey'
Assert-True (@($linkedConfig.Keys)[4] -ceq 'lanKey') 'lanKey keeps its place'
Save 'pos-lankey.json' $linkedConfig
Assert-True (-not (New-PosClientConfig $posExisting $publicRead ([guid]::Empty) $null).Contains('lanKey')) 'no lanKey is added to a desk listed by IP'
Assert-Throws { New-PosClientConfig (ConvertFrom-Json -InputObject ('{"terminalId":"' + $id + '","lanKey":false}')) $publicRead ([guid]::Empty) $null } 'POS_CONFIG_INVALID: lanKey' 'lanKey false'
Assert-Throws { New-PosClientConfig (ConvertFrom-Json -InputObject ('{"terminalId":"' + $id + '","lanKey":"' + ('a' * 43) + '"}')) $publicRead ([guid]::Empty) $null } 'POS_CONFIG_INVALID: lanKey' 'lanKey as a string'
$deskKeyFile = Join-Path $out 'pos-lan-key.json'
Assert-Throws { Get-PosLanKey $deskKeyFile } 'POS_LAN_KEY_MISSING' 'no desk key file'
$deskKey = 'B' * 43
[IO.File]::WriteAllText($deskKeyFile, '{"format":"pickchick-pos-lan-key-v1","key":"' + $deskKey + '"}' + "`n", $utf8)
Assert-True ((Get-PosLanKey $deskKeyFile) -ceq $deskKey) 'the desk key written by POS 0.6.6 is read'
Assert-True ([IO.File]::ReadAllText($deskKeyFile) -ceq ('{"format":"pickchick-pos-lan-key-v1","key":"' + $deskKey + '"}' + "`n")) 'the desk key file is not changed'
foreach ($bad in @('{"format":"pickchick-pos-lan-key-v1","key":"short"}', ('{"format":"other","key":"' + $deskKey + '"}'), ('{"key":"' + $deskKey + '"}'), ('{"lanKey":"' + $deskKey + '"}'))) {
  [IO.File]::WriteAllText($deskKeyFile, $bad, $utf8)
  Assert-Throws { Get-PosLanKey $deskKeyFile } 'POS_LAN_KEY_INVALID' "damaged desk key file $bad"
}
Assert-Throws { New-PosPrinter 'Queue' '10.20.0.50' 9100 $false } 'POS_PRINTER_INVALID' 'two printers'
Assert-Throws { New-PosPrinter 'Queue' '' 9100 $true } 'POS_PRINTER_INVALID' 'drawer kick on the driver'
Assert-Throws { New-PosPrinter '' '' 9100 $true } 'POS_PRINTER_INVALID' 'drawer kick without a printer'
Assert-Throws { New-PosPrinter '' '8.8.8.8' 9100 $false } 'POS_PRINTER_INVALID' 'public printer address'
Assert-Throws { New-PosPrinter '' '10.20.0.50' 9101 $false } 'POS_PRINTER_INVALID' 'raw printing port other than 9100'

# ---- Files, versions, autostart of a missing app ----
$file = Join-Path $out 'written.json'
Write-LanJsonFile $file '{"a":1}' 'S1'
Write-LanJsonFile $file '{"a":2}' 'S2'
$bytes = [IO.File]::ReadAllBytes($file)
Assert-True ($bytes[0] -eq 0x7B -and $utf8.GetString($bytes) -ceq '{"a":2}' -and [IO.File]::ReadAllText("$file.bak-S2") -ceq '{"a":1}') 'atomic write keeps the previous file, no BOM'
Assert-True (-not (Test-Path -LiteralPath "$file.new-S2")) 'no temporary file is left'
Assert-Throws { Get-LanAppVersion (Join-Path $out 'missing.exe') } 'LAN_APP_MISSING' 'app not installed'
Assert-Throws { Set-LanAutostart 'PickChickPOS' (Join-Path $out 'missing.exe') 'On' } 'LAN_APP_MISSING' 'autostart of an app that is not installed'
"LAN client script checks passed: $script:count"
