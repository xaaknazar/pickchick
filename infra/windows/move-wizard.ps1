#Requires -Version 5.1
<# Мастер переноса сервера точки для владельца: запускается с флешки файлом PickChick-Perenos.cmd,
   сам понимает, где он запущен, и по шагам вызывает move-point-server.ps1 (рядом в той же папке).
   Порядок: новый компьютер (подготовка) -> старый сервер (выгрузка) -> новый компьютер (загрузка,
   адрес старого сервера, запуск). Перед каждым важным шагом спрашивает «да/нет». Полный вывод
   инструмента пишется в data\logs на флешке. Runbook: docs/operations/point-server-move.md.

   -Answers 'yes,no,...', -NoPause и -KeepAddress только для автоматической проверки (CI): ответы
   подставляются по порядку, адрес сети не меняется.
   Файл в UTF-8 с BOM: Windows PowerShell 5.1 иначе читает русский текст неверно. #>
[CmdletBinding()]
param(
    [string]$KitData,
    [string]$Answers,
    [switch]$NoPause,
    [switch]$KeepAddress
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$script:Tool = Join-Path $PSScriptRoot 'move-point-server.ps1'
if (-not $KitData) { $KitData = Join-Path $PSScriptRoot 'data' }
$script:Data = $KitData
$script:Logs = Join-Path $KitData 'logs'
$script:Queue = [Collections.Generic.Queue[string]]::new()
if ($Answers) { foreach ($a in $Answers.Split(',')) { $script:Queue.Enqueue($a.Trim()) } }
$script:Log = $null
$script:Failed = $false

function Say([string]$Text, [string]$Color = 'Gray') { Write-Host $Text -ForegroundColor $Color; Add-Log ('> ' + $Text) }
function Title([string]$Text) { Write-Host ''; Write-Host ('=== ' + $Text + ' ===') -ForegroundColor Cyan; Add-Log ('=== ' + $Text) }
function Add-Log([string]$Text) { if ($script:Log) { Add-Content -LiteralPath $script:Log -Value $Text -Encoding UTF8 } }
function Ask([string]$Question) {
    while ($true) {
        if ($script:Queue.Count) { $answer = $script:Queue.Dequeue(); Write-Host ($Question + ' (да/нет): ' + $answer) }
        elseif ($Answers) { throw 'WIZARD_NO_ANSWER: ' + $Question }
        else { $answer = Read-Host ($Question + ' (да/нет)') }
        Add-Log ('? ' + $Question + ' -> ' + $answer)
        $a = ([string]$answer).Trim().ToLowerInvariant()
        if ($a -in @('да', 'д', 'yes', 'y', 'lf', 'l')) { return $true }
        if ($a -in @('нет', 'н', 'no', 'n', 'ytn')) { return $false }
        Write-Host 'Напишите «да» или «нет».' -ForegroundColor Yellow
    }
}
function Wait-Close { if (-not $NoPause) { Write-Host ''; [void](Read-Host 'Нажмите Enter, чтобы закрыть окно') } }

<# Runs the tool in its own Windows PowerShell; the whole output goes to the log, the result back. #>
function Invoke-Tool([string[]]$ToolArgs) {
    Add-Log ('$ move-point-server.ps1 ' + ($ToolArgs -join ' '))
    $previous = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    try { $out = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $script:Tool @ToolArgs 2>&1; $code = $LASTEXITCODE }
    finally { $ErrorActionPreference = $previous }
    $text = (@($out) | ForEach-Object { [string]$_ }) -join "`r`n"
    Add-Log $text; Add-Log ('exit ' + $code)
    $failure = $null
    if ($code -ne 0) {
        $m = [regex]::Match($text, 'FAILED: ([^\r\n]+)')
        $failure = if ($m.Success) { $m.Groups[1].Value.Trim() } else { 'exit ' + $code }
    }
    [pscustomobject]@{ ok = ($code -eq 0); text = $text; failure = $failure }
}
function Get-JsonBlock([string]$Text) {
    $start = $Text.IndexOf('{'); $end = $Text.LastIndexOf('}')
    if ($start -lt 0 -or $end -lt $start) { return $null }
    try { return ($Text.Substring($start, $end - $start + 1) | ConvertFrom-Json) } catch { return $null }
}

$script:Hints = [ordered]@{
    'TARGET_NOT_EMPTY'   = 'На этом компьютере уже есть сервер PickChick. Перенос делается только на чистый компьютер.'
    'TARGET_WINDOWS'     = 'Нужна Windows 10 версии 1909 или новее.'
    'TARGET_DOTNET'      = 'Нужен .NET Framework 4.8 (ставится через Центр обновления Windows).'
    'TARGET_VCRUNTIME'   = 'Нужен «Microsoft Visual C++ Redistributable x64» с сайта Microsoft. Установите его и запустите этот файл снова.'
    'TARGET_SPACE'       = 'На диске C: мало свободного места.'
    'TARGET_PROGRAM'     = 'Не хватает программы Windows (например, клиента OpenSSH). Подробности в журнале.'
    'TARGET_PORT'        = 'Нужный порт занят другой программой. Подробности в журнале.'
    'SOURCE_SPACE'       = 'На диске C: старого сервера мало места для временной копии.'
    'BUNDLE_SPACE'       = 'На флешке мало места.'
    'BUNDLE_FAT32'       = 'Флешка в формате FAT32 не подходит для такого большого файла. Отформатируйте её в exFAT и начните заново с нового компьютера.'
    'ALREADY_EXPORTED'   = 'Этот сервер уже выгружен.'
    'TASK_BUSY'          = 'Сейчас идёт копия базы. Подождите 20 минут и запустите снова.'
    'POSTGRES_NOT_CLEAN' = 'База остановилась не чисто. Переносить нельзя: верните этот сервер в работу и напишите Claude.'
    'RECEIVER_INVALID'   = 'Файл подготовки на флешке испорчен. Начните заново с нового компьютера.'
    'RECEIVER_KEY'       = 'Этот файл выгрузки сделан для другого компьютера или подготовка была сделана заново. Начните заново с нового компьютера.'
    'BUNDLE_SHA256'      = 'Файл на флешке не совпадает с выгруженным. Скопируйте заново или выгрузите заново.'
    'BUNDLE_INVALID'     = 'Файл на флешке повреждён. Попробуйте другую флешку или выгрузите заново.'
    'ADDRESS_REQUIRED'   = 'У этого компьютера ещё нет адреса старого сервера.'
    'ADDRESS_CONFLICT'   = 'Адрес старого сервера занят: старый сервер ещё включён или адрес у другого устройства.'
    'START_FAILED'       = 'Не все службы запустились. Старый сервер не включайте, напишите Claude и приложите журнал с флешки.'
    'LISTENERS_MISSING'  = 'Службы запустились, но не все отвечают. Старый сервер не включайте, напишите Claude и приложите журнал с флешки.'
    'EDGE_NOT_READY'     = 'Сервер точки не ответил «готов». Старый сервер не включайте, напишите Claude и приложите журнал с флешки.'
    'FOREIGN_SID'        = 'В правах файлов есть чужая учётная запись. Ничего не остановлено; напишите Claude и приложите журнал.'
    'SERVICE_UNREVIEWED' = 'У службы есть настройка, которую перенос не умеет. Ничего не остановлено; напишите Claude и приложите журнал.'
    'SERVICE_ACCOUNT'    = 'Служба работает под учётной записью, которую перенос не умеет. Ничего не остановлено; напишите Claude и приложите журнал.'
    'SERVICE_OUTSIDE'    = 'Служба запускает программу вне папок PickChick. Ничего не остановлено; напишите Claude и приложите журнал.'
}
function Show-Failure([string]$Failure) {
    $script:Failed = $true
    Say '' ; Say 'Не получилось.' 'Red'
    $code = ([regex]::Match($Failure, '^[A-Z][A-Z0-9_]+')).Value
    if ($code -and $script:Hints.Contains($code)) { Say $script:Hints[$code] 'Yellow' } else { Say 'Напишите Claude и приложите журнал с флешки.' 'Yellow' }
    Say ('Код для Claude: ' + $Failure) 'DarkGray'
    if ($script:Log) { Say ('Журнал: ' + $script:Log) 'DarkGray' }
}

# ---------------------------------------------------------------- state of this computer and the drive

function Get-ComputerState {
    $roots = @('C:\Program Files\PickChick', 'C:\ProgramData\PickChick') | Where-Object { Test-Path -LiteralPath $_ }
    $services = @(Get-CimInstance Win32_Service -Filter "Name LIKE 'PickChick%'")
    $move = 'C:\ProgramData\PickChickMove'
    $import = $null; $export = $null
    if (Test-Path -LiteralPath $move) {
        $import = Get-ChildItem -LiteralPath $move -Directory -Filter 'import-*' -ErrorAction SilentlyContinue | Sort-Object Name | Select-Object -Last 1
        $export = Get-ChildItem -LiteralPath $move -Directory -Filter 'export-*' -ErrorAction SilentlyContinue | Sort-Object Name | Select-Object -Last 1
    }
    $role = 'unknown'
    if ($import -and (Test-Path -LiteralPath (Join-Path $import.FullName 'imported.json')) -and -not (Test-Path -LiteralPath (Join-Path $import.FullName 'discarded.json'))) {
        $role = if (Test-Path -LiteralPath (Join-Path $import.FullName 'starting.json')) { 'started' } else { 'imported' }
    } elseif ($export -and (Test-Path -LiteralPath (Join-Path $export.FullName 'record.json')) -and -not (Test-Path -LiteralPath (Join-Path $export.FullName 'rolled-back.json'))) {
        $role = 'exported'
    } elseif ($services.Count -and @($roots).Count) { $role = 'source' }
    elseif (-not $services.Count -and -not @($roots).Count) { $role = 'empty' }
    else { $role = 'mixed' }
    $receiverKeys = @(); if (Test-Path -LiteralPath (Join-Path $move 'receiver')) { $receiverKeys = @(Get-ChildItem -LiteralPath (Join-Path $move 'receiver') -Filter '*.xml' -ErrorAction SilentlyContinue | ForEach-Object { $_.BaseName }) }
    [pscustomobject]@{ role = $role; services = $services; import = $import; export = $export; receiverKeys = $receiverKeys }
}
function Get-Receiver { $p = Join-Path $script:Data 'pickchick-move-receiver.json'; if (Test-Path -LiteralPath $p) { Get-Content -LiteralPath $p -Raw -Encoding UTF8 | ConvertFrom-Json } else { $null } }
function Get-BundlePassport {
    $files = @(Get-ChildItem -LiteralPath $script:Data -Filter '*.pcmove' -File -ErrorAction SilentlyContinue)
    if ($files.Count -ne 1) { return [pscustomobject]@{ count = $files.Count; passport = $null } }
    $p = $files[0].FullName + '.json'
    $passport = if (Test-Path -LiteralPath $p) { Get-Content -LiteralPath $p -Raw -Encoding UTF8 | ConvertFrom-Json } else { $null }
    [pscustomobject]@{ count = 1; file = $files[0].FullName; passport = $passport }
}

# ---------------------------------------------------------------- network: the new server takes the old address

<# The LAN gateway, its certificate and firewall rule are bound to the old server's address; recorded
   with its prefix, gateway and DNS so that the new computer can take exactly the same settings. #>
function Save-ServerNetwork {
    $addresses = @(Get-NetFirewallRule -ErrorAction SilentlyContinue | Where-Object { $_.Name -like 'PickChick*' } | Get-NetFirewallAddressFilter |
        ForEach-Object { @($_.LocalAddress) } | Where-Object { $_ -and $_ -notin @('Any', 'LocalSubnet') } | Select-Object -Unique)
    $list = @()
    foreach ($a in $addresses) {
        $ip = Get-NetIPAddress -AddressFamily IPv4 -IPAddress $a -ErrorAction SilentlyContinue | Select-Object -First 1
        if (-not $ip) { continue }
        $config = Get-NetIPConfiguration -InterfaceIndex $ip.InterfaceIndex
        $gateway = @($config.IPv4DefaultGateway | Where-Object { $null -ne $_ } | ForEach-Object { $_.NextHop }) | Select-Object -First 1
        $dns = @((Get-DnsClientServerAddress -InterfaceIndex $ip.InterfaceIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue).ServerAddresses)
        $list += [ordered]@{ address = $a; prefix = [int]$ip.PrefixLength; gateway = [string]$gateway; dns = $dns; origin = $ip.PrefixOrigin.ToString(); interface = $ip.InterfaceAlias }
    }
    $path = Join-Path $script:Data 'server-network.json'
    ([ordered]@{ computer = $env:COMPUTERNAME; savedAt = [DateTime]::UtcNow.ToString('o'); addresses = $list } | ConvertTo-Json -Depth 5) | Set-Content -LiteralPath $path -Encoding UTF8
    return $list
}
function Get-SavedNetwork { $p = Join-Path $script:Data 'server-network.json'; if (Test-Path -LiteralPath $p) { @((Get-Content -LiteralPath $p -Raw -Encoding UTF8 | ConvertFrom-Json).addresses) } else { @() } }
function Test-AddressHere([string]$Address) { [bool](Get-NetIPAddress -AddressFamily IPv4 -IPAddress $Address -ErrorAction SilentlyContinue | Where-Object { $_.AddressState -eq 'Preferred' }) }
function Test-AddressAnswers([string]$Address) {
    try { return [bool](Test-Connection -ComputerName $Address -Count 2 -Quiet -ErrorAction SilentlyContinue) } catch { return $false }
}
function Set-ServerAddress($Entry) {
    $config = @(Get-NetIPConfiguration | Where-Object { $_.NetAdapter -and $_.NetAdapter.Status -eq 'Up' -and $_.IPv4DefaultGateway })
    if (-not $config.Count) { $config = @(Get-NetIPConfiguration | Where-Object { $_.NetAdapter -and $_.NetAdapter.Status -eq 'Up' }) }
    if (-not $config.Count) { throw 'NETWORK_DOWN: no connected network adapter.' }
    $nic = $config[0]; $index = $nic.InterfaceIndex
    $gateway = if ($Entry.gateway) { $Entry.gateway } else { @($nic.IPv4DefaultGateway | Where-Object { $null -ne $_ } | ForEach-Object { $_.NextHop }) | Select-Object -First 1 }
    $dns = @($Entry.dns | Where-Object { $_ }); if (-not $dns.Count -and $gateway) { $dns = @($gateway) }
    $before = [ordered]@{ interface = $nic.InterfaceAlias; addresses = @(Get-NetIPAddress -InterfaceIndex $index -AddressFamily IPv4 | ForEach-Object { $_.IPAddress + '/' + $_.PrefixLength + ' ' + $_.PrefixOrigin })
        gateway = @($nic.IPv4DefaultGateway | Where-Object { $null -ne $_ } | ForEach-Object { $_.NextHop }); dns = @((Get-DnsClientServerAddress -InterfaceIndex $index -AddressFamily IPv4).ServerAddresses) }
    Add-Log ('network before: ' + ($before | ConvertTo-Json -Compress -Depth 4))
    Set-NetIPInterface -InterfaceIndex $index -AddressFamily IPv4 -Dhcp Disabled
    Get-NetIPAddress -InterfaceIndex $index -AddressFamily IPv4 -ErrorAction SilentlyContinue | Remove-NetIPAddress -Confirm:$false -ErrorAction SilentlyContinue
    Get-NetRoute -InterfaceIndex $index -AddressFamily IPv4 -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | Remove-NetRoute -Confirm:$false -ErrorAction SilentlyContinue
    if ($gateway) { $null = New-NetIPAddress -InterfaceIndex $index -AddressFamily IPv4 -IPAddress $Entry.address -PrefixLength ([int]$Entry.prefix) -DefaultGateway $gateway }
    else { $null = New-NetIPAddress -InterfaceIndex $index -AddressFamily IPv4 -IPAddress $Entry.address -PrefixLength ([int]$Entry.prefix) }
    if ($dns.Count) { Set-DnsClientServerAddress -InterfaceIndex $index -ServerAddresses $dns }
    $deadline = [DateTime]::UtcNow.AddSeconds(30)
    while (-not (Test-AddressHere $Entry.address) -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Seconds 2 }
    Add-Log ('network after: ' + $Entry.address + '/' + $Entry.prefix + ' gw ' + $gateway + ' dns ' + ($dns -join ','))
    return (Test-AddressHere $Entry.address)
}

# ---------------------------------------------------------------- steps

function Step-Prepare {
    Title 'Новый компьютер: подготовка'
    Say 'Этот компьютер станет сервером точки. Сейчас он только проверит себя и запишет на флешку ключ.'
    Say 'Ничего не устанавливается, касса и кухня продолжают работать.'
    if (-not (Ask 'Подготовить этот компьютер?')) { Say 'Хорошо, ничего не сделано.'; return }
    $r = Invoke-Tool @('-Mode', 'Prepare', '-Bundle', $script:Data)
    if (-not $r.ok) { Show-Failure $r.failure; return }
    Say ''; Say 'Готово.' 'Green'
    Say 'Дальше: выньте флешку, вставьте её в СТАРЫЙ сервер точки и запустите там PickChick-Perenos.cmd.' 'White'
}

function Step-Export {
    Title 'Старый сервер: выгрузка на флешку'
    $receiver = Get-Receiver
    if (-not $receiver) {
        Say 'На флешке нет подготовки нового компьютера.' 'Yellow'
        Say 'Сначала вставьте флешку в НОВЫЙ компьютер и запустите там PickChick-Perenos.cmd.' 'White'
        return
    }
    Say ('Флешка подготовлена компьютером ' + $receiver.computerName + '.')
    Say 'Проверяю сервер, ничего не останавливаю...'
    $check = Invoke-Tool @('-Mode', 'Export', '-Bundle', $script:Data)
    if (-not $check.ok) { Show-Failure $check.failure; return }
    $plan = Get-JsonBlock $check.text
    $gb = if ($plan) { [Math]::Round([double]$plan.bytes / 1GB, 2) } else { '?' }
    $network = @(Save-ServerNetwork)
    Say ('Проверка прошла. Данных: ' + $gb + ' ГБ. Адрес сервера: ' + ((@($network | ForEach-Object { $_.address })) -join ', ') + '.')
    Say ''
    Say 'Сейчас сервер точки будет остановлен и записан на флешку.' 'Yellow'
    Say 'Касса, кухня и заказы не будут работать, пока новый сервер не запустится (обычно 15-40 минут).' 'Yellow'
    if (-not (Ask 'Остановить сервер и выгрузить на флешку?')) { Say 'Хорошо, ничего не остановлено.'; return }
    Say 'Выгружаю. Не вынимайте флешку и не выключайте компьютер...'
    $r = Invoke-Tool @('-Mode', 'Export', '-Bundle', $script:Data, '-Apply')
    if (-not $r.ok) {
        Show-Failure $r.failure
        if ((Get-ComputerState).role -eq 'exported') { Say 'Чтобы вернуть этот сервер в работу, запустите PickChick-Perenos.cmd ещё раз и выберите возврат.' 'White' }
        return
    }
    Say ''; Say 'Готово: сервер выгружен и остановлен.' 'Green'
    Say 'Дальше: ВЫКЛЮЧИТЕ этот компьютер, вставьте флешку в НОВЫЙ компьютер и запустите там PickChick-Perenos.cmd.' 'White'
}

function Step-Exported {
    Title 'Старый сервер уже выгружен'
    Say 'Этот компьютер уже остановлен и записан на флешку. Продолжайте на НОВОМ компьютере.'
    Say 'Вернуть этот сервер в работу можно, только если на новом компьютере ещё НЕ делали «Запуск».' 'Yellow'
    if (-not (Ask 'Вернуть ЭТОТ сервер в работу?')) { Say 'Хорошо, ничего не сделано.'; return }
    if (-not (Ask 'Подтвердите: на новом компьютере запуск сервера НЕ делался')) { Say 'Тогда этот сервер включать нельзя. Ничего не сделано.' 'Yellow'; return }
    $r = Invoke-Tool @('-Mode', 'Rollback', '-TargetNeverStarted', '-Apply')
    if (-not $r.ok) { Show-Failure $r.failure; return }
    Get-ChildItem -LiteralPath $script:Data -Filter '*.pcmove*' -File -ErrorAction SilentlyContinue | Remove-Item -Force
    Say 'Готово: этот сервер снова работает, файл выгрузки с флешки удалён.' 'Green'
}

function Step-Import {
    Title 'Новый компьютер: загрузка сервера с флешки'
    $bundle = Get-BundlePassport
    if ($bundle.count -ne 1 -or -not $bundle.passport) { Say 'На флешке должен быть один файл выгрузки (.pcmove) с его описанием (.json).' 'Yellow'; return }
    Say ('На флешке сервер ' + $bundle.passport.sourceComputer + ', выгружен ' + ([DateTime]$bundle.passport.createdAt).ToLocalTime().ToString('dd.MM HH:mm') + '.')
    if (-not (Ask 'Загрузить этот сервер на этот компьютер?')) { Say 'Хорошо, ничего не сделано.'; return }
    Say 'Проверяю файл...'
    $check = Invoke-Tool @('-Mode', 'Import', '-Bundle', $bundle.file, '-BundleSha256', $bundle.passport.sha256)
    if (-not $check.ok) { Show-Failure $check.failure; return }
    Say 'Загружаю. Не вынимайте флешку и не выключайте компьютер...'
    $r = Invoke-Tool @('-Mode', 'Import', '-Bundle', $bundle.file, '-BundleSha256', $bundle.passport.sha256, '-Apply')
    if (-not $r.ok) { Show-Failure $r.failure; return }
    Say 'Загружено. Службы пока выключены.' 'Green'
    Step-Start
}

function Step-Start {
    Title 'Новый компьютер: запуск сервера точки'
    Say 'Перед запуском старый сервер должен быть выключен.' 'Yellow'
    if (-not (Ask 'Старый сервер выключен?')) {
        Say 'Выключите старый сервер и запустите PickChick-Perenos.cmd здесь ещё раз.' 'White'
        if (Ask 'Или отменить загрузку на этом компьютере (старый сервер можно будет вернуть)?') {
            $d = Invoke-Tool @('-Mode', 'Discard', '-Apply')
            if ($d.ok) { Say 'Загрузка отменена, этот компьютер снова пустой.' 'Green' } else { Show-Failure $d.failure }
        }
        return
    }
    $saved = @(Get-SavedNetwork)
    if (-not $saved.Count) {
        $plan = Get-JsonBlock (Invoke-Tool @('-Mode', 'Start')).text
        if ($plan) { $saved = @($plan.addresses | ForEach-Object { [pscustomobject]@{ address = $_; prefix = 24; gateway = ''; dns = @() } }) }
    }
    foreach ($entry in $saved) {
        if (Test-AddressHere $entry.address) { Say ('Адрес ' + $entry.address + ' уже у этого компьютера.'); continue }
        if ($KeepAddress) { Say ('Адрес ' + $entry.address + ' не меняю (режим проверки).'); continue }
        if (Test-AddressAnswers $entry.address) {
            Say ('Адрес ' + $entry.address + ' ещё отвечает в сети: старый сервер включён или адрес у другого устройства.') 'Yellow'
            Say 'Выключите старый сервер и запустите PickChick-Perenos.cmd здесь ещё раз.' 'White'
            return
        }
        Say ('Этому компьютеру нужен адрес старого сервера: ' + $entry.address + '. Тогда касса, кухня и экраны найдут его сами.')
        if (-not (Ask ('Поставить этому компьютеру адрес ' + $entry.address + '?'))) { Say 'Без этого адреса сервер не запустится. Ничего не сделано.' 'Yellow'; return }
        if (-not (Set-ServerAddress $entry)) { Show-Failure ('ADDRESS_CONFLICT: ' + $entry.address); return }
        Say ('Адрес ' + $entry.address + ' поставлен.') 'Green'
    }
    $check = Invoke-Tool @('-Mode', 'Start')
    if (-not $check.ok) { Show-Failure $check.failure; return }
    Say 'После запуска старый сервер включать в сеть НЕЛЬЗЯ: точкой будет этот компьютер.' 'Yellow'
    if (-not (Ask 'Запустить сервер точки на этом компьютере?')) { Say 'Хорошо, не запущено. Запустите PickChick-Perenos.cmd ещё раз, когда будете готовы.'; return }
    Say 'Запускаю службы, это до нескольких минут...'
    $r = Invoke-Tool @('-Mode', 'Start', '-Apply')
    if (-not $r.ok) { Show-Failure $r.failure; return }
    Say ''; Say 'Готово: сервер точки работает на этом компьютере.' 'Green'
    if ($r.text -match 'BACKUP_DESTINATION_MISSING') { Say 'Копии базы пока выключены: на этом компьютере нет прежней папки для копий. Напишите Claude, он подскажет.' 'Yellow' }
    Say 'Проверьте кассу и кухню: пробный заказ должен дойти до кухни. Старый сервер оставьте выключенным.' 'White'
}

function Step-Started {
    Title 'Сервер точки уже перенесён на этот компьютер'
    $stopped = @(Get-CimInstance Win32_Service -Filter "Name LIKE 'PickChick%'" | Where-Object { $_.StartMode -eq 'Auto' -and $_.State -ne 'Running' })
    if ($stopped.Count) { Say ('Не работают службы: ' + (($stopped | ForEach-Object { $_.Name }) -join ', ') + '. Перезагрузите компьютер; если не помогло, напишите Claude.') 'Yellow' }
    else { Say 'Все службы работают.' 'Green' }
}

# ---------------------------------------------------------------- main

$exitCode = 0
try {
    $principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
    if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'NOT_ELEVATED: run PickChick-Perenos.cmd and allow the administrator prompt.' }
    if (-not (Test-Path -LiteralPath $script:Tool)) { throw 'KIT_INCOMPLETE: move-point-server.ps1 is missing next to the wizard.' }
    $null = New-Item -ItemType Directory -Path $script:Logs -Force
    $script:Log = Join-Path $script:Logs ($env:COMPUTERNAME + '-' + [DateTime]::Now.ToString('yyyyMMdd-HHmmss') + '.log')
    Add-Log ('wizard on ' + $env:COMPUTERNAME + ' at ' + [DateTime]::UtcNow.ToString('o'))
    Write-Host ''; Write-Host 'PickChick: перенос сервера точки' -ForegroundColor Cyan
    $state = Get-ComputerState
    Add-Log ('role ' + $state.role)
    switch ($state.role) {
        'empty' {
            $receiver = Get-Receiver; $bundle = Get-BundlePassport
            if ($bundle.count -ge 1) {
                if ($receiver -and $receiver.keyId -notin $state.receiverKeys) {
                    Say 'Флешка подготовлена другим компьютером, этот компьютер не сможет открыть файл выгрузки.' 'Yellow'
                    Say ('Запустите это на компьютере ' + $receiver.computerName + '.') 'White'
                } else { Step-Import }
            } elseif ($receiver -and $receiver.keyId -in $state.receiverKeys) {
                Say 'Этот компьютер уже подготовлен.' 'Green'
                Say 'Дальше: вставьте флешку в СТАРЫЙ сервер точки и запустите там PickChick-Perenos.cmd.' 'White'
            } else { Step-Prepare }
        }
        'source' { Step-Export }
        'exported' { Step-Exported }
        'imported' { Step-Start }
        'started' { Step-Started }
        default { Say 'На этом компьютере сервер PickChick установлен не полностью. Перенос сюда невозможен; напишите Claude и приложите журнал.' 'Yellow' }
    }
} catch {
    Add-Log ('error ' + $_.Exception.Message + "`r`n" + $_.ScriptStackTrace)
    Show-Failure $_.Exception.Message
    $exitCode = 1
}
if ($script:Failed) { $exitCode = 1 }
Wait-Close
exit $exitCode
