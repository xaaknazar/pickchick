#Requires -Version 5.1
<# Мастер владельца «Терминал Kaspi на кассе»: запускается с флешки файлом PickChick-Kaspi.cmd на
   сервере точки и привязывает терминал Kaspi Smart POS к кассе PickChick (или отвязывает его).
   Сам ничего не пишет в базу и не говорит с терминалом: вызывает установленные на сервере точки
   инструменты рантайма scripts\kaspi-terminal-setup.mjs (status, probe, register, unlink) и
   scripts\pos-sales-setup.mjs status (список касс) с owner-окружением, как в ADR-0017.
   Сначала только проверка и план; изменение - после явного «да». В конце - проверка привязки.
   Повторный запуск начинает с того, что реально записано на сервере точки.
   Runbook: docs/operations/owner-kit-kaspi-webkassa.md.

   -Answers 'да,нет,...' и -NoPause только для проверки Claude на тестовом моноблоке и для CI:
   ответы подставляются по порядку. Файл в UTF-8 с BOM: Windows PowerShell 5.1 иначе читает
   русский текст неверно. #>
[CmdletBinding()]
param(
    [string]$Answers,
    [switch]$NoPause
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$script:Logs = Join-Path $PSScriptRoot 'data\logs'
$script:Queue = [Collections.Generic.Queue[string]]::new()
$script:Scripted = [bool]$Answers
if ($Answers) { foreach ($a in $Answers.Split(',')) { $script:Queue.Enqueue($a.Trim()) } }
$script:Log = $null
$script:Failed = $false
$script:ResultCode = 'OK'
$script:Unlinked = $null

function Say([string]$Text, [string]$Color = 'Gray') { Write-Host $Text -ForegroundColor $Color; Add-Log ('> ' + $Text) }
function Title([string]$Text) { Write-Host ''; Write-Host ('=== ' + $Text + ' ===') -ForegroundColor Cyan; Add-Log ('=== ' + $Text) }
function Add-Log([string]$Text) { if ($script:Log) { Add-Content -LiteralPath $script:Log -Value $Text -Encoding UTF8 } }
function Read-Answer([string]$Prompt) {
    if ($script:Queue.Count) { $answer = $script:Queue.Dequeue(); Write-Host ($Prompt + ': ' + $answer); Add-Log ('? ' + $Prompt + ' -> ' + $answer); return $answer }
    if ($script:Scripted) { throw ('WIZARD_NO_ANSWER: ' + $Prompt) }
    $answer = Read-Host $Prompt
    Add-Log ('? ' + $Prompt + ' -> ' + $answer)
    return $answer
}
function Ask([string]$Question) {
    while ($true) {
        $a = ([string](Read-Answer ($Question + ' (да/нет)'))).Trim().ToLowerInvariant()
        if ($a -in @('да', 'д', 'yes', 'y', 'lf', 'l')) { return $true }
        if ($a -in @('нет', 'н', 'no', 'n', 'ytn')) { return $false }
        Write-Host 'Напишите «да» или «нет».' -ForegroundColor Yellow
    }
}
function Read-Choice([string]$Prompt, [string[]]$Allowed) {
    while ($true) {
        $a = ([string](Read-Answer $Prompt)).Trim()
        if ($Allowed -ccontains $a) { return $a }
        Write-Host ('Напишите одно из: ' + ($Allowed -join ', ')) -ForegroundColor Yellow
    }
}
function Wait-Close { if (-not $NoPause) { Write-Host ''; [void](Read-Host 'Нажмите Enter, чтобы закрыть окно') } }
function Get-Field($Object, [string]$Name) {
    if ($null -eq $Object) { return $null }
    if ($Object -is [Collections.IDictionary]) { return $Object[$Name] }
    $p = $Object.PSObject.Properties[$Name]; if ($null -eq $p) { return $null }; return $p.Value
}

# ---------------------------------------------------------------- the point server (read-only)

function New-KaspiContext {
    # The fixed native layout every head and upgrade-point-server.ps1 use.
    $program = 'C:\Program Files\PickChick'; $data = 'C:\ProgramData\PickChick'
    return @{
        node     = $program + '\Edge\edge-0186902\node\node.exe'
        ownerEnv = $data + '\EdgeTools\edge-0186902\private\edge-owner.env'
        edgeXml  = $program + '\Edge\edge-0186902\PickChickEdge.xml'
        health   = 'http://127.0.0.1:3101/health/ready'
        app      = $null
    }
}
function Get-KaspiApp($Context) {
    # The runtime the Edge service runs (its working directory) holds both owner tools.
    foreach ($path in @($Context.node, $Context.ownerEnv, $Context.edgeXml)) {
        if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw ('STATE_UNKNOWN: ' + $path + ' is missing.') }
    }
    $settings = [Xml.XmlReaderSettings]::new(); $settings.DtdProcessing = [Xml.DtdProcessing]::Prohibit; $settings.XmlResolver = $null
    $reader = [Xml.XmlReader]::Create([IO.StringReader]::new([IO.File]::ReadAllText($Context.edgeXml)), $settings)
    $doc = [Xml.XmlDocument]::new(); $doc.XmlResolver = $null
    try { $doc.Load($reader) } finally { $reader.Dispose() }
    $nodes = @($doc.SelectNodes('/service/workingdirectory'))
    if ($nodes.Count -ne 1) { throw 'STATE_UNKNOWN: PickChickEdge.xml has no single working directory.' }
    $app = [string]$nodes[0].InnerText
    if ($app -cnotmatch '^C:\\Program Files\\PickChick\\Edge\\edge-[a-f0-9]{7}\\app$') { throw 'STATE_UNKNOWN: Edge does not run from a reviewed runtime folder.' }
    foreach ($tool in @('scripts\kaspi-terminal-setup.mjs', 'scripts\pos-sales-setup.mjs')) {
        if (-not (Test-Path -LiteralPath (Join-Path $app $tool) -PathType Leaf)) { throw ('STATE_UNKNOWN: the runtime has no ' + $tool + '.') }
    }
    $Context.app = $app
}
function Test-EdgeReady($Context) {
    try { return ((Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 $Context.health).StatusCode -eq 200) } catch { return $false }
}
function ConvertFrom-ToolJson([string]$Text) {
    $start = $Text.IndexOf('{'); $end = $Text.LastIndexOf('}')
    if ($start -lt 0 -or $end -lt $start) { return $null }
    try { return (ConvertFrom-Json -InputObject $Text.Substring($start, $end - $start + 1)) } catch { return $null }
}
<# One owner tool of the runtime: node --env-file=<owner.env> <app>\<script> <args>. The tools print
   one JSON object (stdout on success, stderr on refusal) and never a token or database address. #>
function Invoke-KaspiNode($Context, [string]$Script, [string[]]$ToolArgs) {
    Add-Log ('$ node ' + $Script + ' ' + ($ToolArgs -join ' '))
    $savedPreference = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    $savedEncoding = $null
    try { $savedEncoding = [Console]::OutputEncoding; [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false) } catch { $savedEncoding = $null }
    Push-Location -LiteralPath $Context.app
    try {
        $out = & $Context.node ('--env-file=' + $Context.ownerEnv) (Join-Path $Context.app $Script) @ToolArgs 2>&1
        $code = $LASTEXITCODE
    } finally {
        Pop-Location
        if ($savedEncoding) { try { [Console]::OutputEncoding = $savedEncoding } catch { } }
        $ErrorActionPreference = $savedPreference
    }
    $text = (@($out) | ForEach-Object { [string]$_ }) -join "`n"
    Add-Log $text; Add-Log ('exit ' + $code)
    return [pscustomobject]@{ code = $code; json = (ConvertFrom-ToolJson $text) }
}
function Get-ToolCode($Result) {
    $code = [string](Get-Field $Result.json 'code')
    if ($code -cmatch '^[A-Z][A-Z_]+$') { return $code }
    return 'TOOL_FAILED'
}
function Get-KaspiState($Context) {
    $kaspi = Invoke-KaspiNode $Context 'scripts\kaspi-terminal-setup.mjs' @('status')
    if ($kaspi.code -ne 0) { throw ((Get-ToolCode $kaspi) + ': kaspi-terminal-setup.mjs status refused.') }
    $pos = Invoke-KaspiNode $Context 'scripts\pos-sales-setup.mjs' @('status')
    if ($pos.code -ne 0) { throw 'STATE_UNKNOWN: pos-sales-setup.mjs status refused.' }
    $devices = @(Get-Field $kaspi.json 'devices' | Where-Object { $null -ne $_ })
    $desks = @(Get-Field (Get-Field $pos.json 'view') 'cash_desks' | Where-Object { $null -ne $_ } | Sort-Object -Property @{ Expression = { $n = Get-Field $_ 'desk_number'; if ($null -eq $n) { 999 } else { [int]$n } } }, @{ Expression = { [string](Get-Field $_ 'terminal_id') } })
    $list = @()
    $index = 0
    foreach ($desk in $desks) {
        $index++
        $id = [string](Get-Field $desk 'terminal_id')
        $number = Get-Field $desk 'desk_number'
        $device = @($devices | Where-Object { [string](Get-Field $_ 'terminal_id') -ceq $id }) | Select-Object -First 1
        $list += [pscustomobject]@{ choice = [string]$index; id = $id; number = $number; device = $device }
    }
    $orphans = @($devices | Where-Object { $d = $_; -not @($list | Where-Object { $_.id -ceq [string](Get-Field $d 'terminal_id') }).Count })
    return [pscustomobject]@{ desks = $list; orphans = $orphans }
}
function Format-Desk($Desk) {
    $short = if ($Desk.id.Length -ge 8) { $Desk.id.Substring($Desk.id.Length - 8) } else { $Desk.id }
    if ($null -ne $Desk.number) { return ('Касса ' + $Desk.number + ' (…' + $short + ')') }
    return ('Касса без номера (…' + $short + ')')
}
function Format-Device($Device) {
    $transport = if ((Get-Field $Device 'transport') -ceq 'http') { 'без шифрования (http)' } else { 'защищённая (https)' }
    $serial = [string](Get-Field $Device 'serial_number'); if (-not $serial) { $serial = 'не получен' }
    $text = 'терминал ' + [string](Get-Field $Device 'host') + ', связь ' + $transport + ', серийный номер ' + $serial
    $open = Get-Field $Device 'open_attempts'
    if ($open) { $text += ', НЕЗАВЕРШЁННАЯ ОПЛАТА: ' + $open }
    return $text
}
function Show-KaspiState($State) {
    if (-not @($State.desks).Count) { return }
    foreach ($desk in $State.desks) {
        if ($desk.device) { Say ('  ' + $desk.choice + ') ' + (Format-Desk $desk) + ': ' + (Format-Device $desk.device)) 'White' }
        else { Say ('  ' + $desk.choice + ') ' + (Format-Desk $desk) + ': терминал не привязан, оплату Kaspi кассир отмечает вручную') 'White' }
    }
    foreach ($device in $State.orphans) { Say ('  Привязка к кассе, которой нет в списке касс: ' + (Format-Device $device)) 'Yellow' }
}
function Test-KaspiAddress([string]$Address) {
    # The rule of privateIPv4 (packages/local-orders): 10/8, 172.16/12, 192.168/16.
    $m = [regex]::Match($Address, '^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$')
    if (-not $m.Success) { return $false }
    $parts = @(1..4 | ForEach-Object { [int]$m.Groups[$_].Value })
    if (@($parts | Where-Object { $_ -gt 255 }).Count) { return $false }
    if (@(1..4 | Where-Object { $m.Groups[$_].Value.Length -gt 1 -and $m.Groups[$_].Value.StartsWith('0') }).Count) { return $false }
    return ($parts[0] -eq 10 -or ($parts[0] -eq 172 -and $parts[1] -ge 16 -and $parts[1] -le 31) -or ($parts[0] -eq 192 -and $parts[1] -eq 168))
}
function Get-KaspiName($Desk) {
    if ($null -ne $Desk.number) { return ('PickChick-Kassa' + $Desk.number) }
    return 'PickChick-POS'
}
function Select-KaspiDesk($State) {
    $desks = @($State.desks)
    if ($desks.Count -eq 1) { return $desks[0] }
    $choice = Read-Choice 'Какая касса? Напишите цифру из списка выше' @($desks | ForEach-Object { $_.choice })
    return @($desks | Where-Object { $_.choice -ceq $choice })[0]
}
function Find-LinkedDevice($State, [string]$DeskId) {
    $desk = @($State.desks | Where-Object { $_.id -ceq $DeskId }) | Select-Object -First 1
    if ($desk) { return $desk.device }
    return $null
}

# ---------------------------------------------------------------- changes (only after «да»)

function Invoke-KaspiUnlinkTool($Context, $Desk) {
    $r = Invoke-KaspiNode $Context 'scripts\kaspi-terminal-setup.mjs' @('unlink', '--terminal', $Desk.id)
    if ($r.code -ne 0) { throw ((Get-ToolCode $r) + ': unlink refused.') }
}
function Invoke-KaspiLink($Context, $State, $Desk) {
    $old = $Desk.device
    if ($old -and (Get-Field $old 'open_attempts')) { throw 'OPEN_ATTEMPTS: the desk has an unfinished terminal payment.' }
    Say ''
    Say 'IP-адрес терминала: на терминале «Настройки» → «Kaspi Гид» → «О терминале».' 'White'
    $address = ([string](Read-Answer 'IP-адрес терминала (например 192.168.1.50)')).Trim()
    if (-not (Test-KaspiAddress $address)) { throw 'ADDRESS_INVALID: not a private IPv4 address.' }
    Say 'Проверяю, как отвечает терминал (на терминале ничего не меняется)...'
    $probe = Invoke-KaspiNode $Context 'scripts\kaspi-terminal-setup.mjs' @('probe', '--host', $address)
    if ($probe.code -ne 0) { throw ((Get-ToolCode $probe) + ': probe refused.') }
    $transport = [string](Get-Field $probe.json 'transport')
    if ($transport -ceq 'http') {
        $serial = [string](Get-Field $probe.json 'serial_number'); if (-not $serial) { $serial = 'не сообщил' }
        Say ('Терминал ответил: серийный номер ' + $serial + ', номер терминала ' + [string](Get-Field $probe.json 'kaspi_terminal_id') + '.') 'White'
        Say 'Связь без шифрования (так отвечает и тестовый терминал PickChick): токен идёт только по сети точки.' 'Gray'
        if (-not (Ask 'Серийный номер совпадает с экраном «О терминале» на этом терминале?')) { throw 'SERIAL_MISMATCH: the owner did not confirm the serial number.' }
        $linkArgs = @('--transport', 'http')
    } elseif ($transport -ceq 'https') {
        $fingerprint = [string](Get-Field $probe.json 'certificate_sha256')
        if ($fingerprint -cnotmatch '^[a-f0-9]{64}$') { throw 'TOOL_FAILED: probe gave no certificate.' }
        Say ('Терминал ответил по защищённому каналу. Отпечаток сертификата: ' + $fingerprint.Substring(0, 16) + '… (касса будет доверять только ему).') 'White'
        $linkArgs = @('--certificate-sha256', $fingerprint)
    } else { throw 'TOOL_FAILED: probe gave no transport.' }

    Say ''
    if ($old) { Say ('Будет: у ' + (Format-Desk $Desk) + ' снимается прежняя привязка (' + [string](Get-Field $old 'host') + '), затем привязывается терминал ' + $address + '.') 'White' }
    else { Say ('Будет: ' + (Format-Desk $Desk) + ' ← терминал ' + $address + '. Касса сама отправит сумму на терминал; ручная отметка Kaspi останется запасной.') 'White' }
    Say 'На терминале: «Настройки» → «Панель администратора» (пароль администратора терминала) → «Защита интеграции» → «Настроить доступ».' 'Yellow'
    Say '«Только интеграция» на терминале НЕ включать: возврат пока делается на самом терминале.' 'Yellow'
    if (-not (Ask 'На терминале нажато «Настроить доступ» и iiko на кассах закрыт?')) { Say 'Сделайте это и запустите PickChick-Kaspi.cmd снова. Ничего не изменено.'; return }
    if (-not (Ask ('Привязать терминал ' + $address + ' к ' + (Format-Desk $Desk) + ' сейчас?'))) { Say 'Хорошо, ничего не изменено.'; return }

    $script:Unlinked = $null
    if ($old) {
        Invoke-KaspiUnlinkTool $Context $Desk
        $script:Unlinked = $Desk
        Say 'Прежняя привязка снята.' 'Gray'
    }
    Say 'Сейчас на экране терминала появится запрос. Нажмите на терминале «Разрешить» (есть одна минута)...' 'Yellow'
    $r = Invoke-KaspiNode $Context 'scripts\kaspi-terminal-setup.mjs' (@('register', '--terminal', $Desk.id, '--host', $address) + $linkArgs + @('--name', (Get-KaspiName $Desk)))
    if ($r.code -ne 0) { throw ((Get-ToolCode $r) + ': register refused.') }
    $script:Unlinked = $null

    Say 'Проверяю привязку...'
    $after = Get-KaspiState $Context
    $device = Find-LinkedDevice $after $Desk.id
    if (-not $device -or [string](Get-Field $device 'host') -cne $address) { throw 'VERIFY_FAILED: the desk shows no link to this terminal.' }
    $serial = [string](Get-Field $device 'serial_number')
    if (-not $serial -or -not [string](Get-Field $device 'kaspi_terminal_id')) {
        Say 'Терминал не ответил на запрос с новым токеном. Привязка снимается.' 'Yellow'
        Invoke-KaspiUnlinkTool $Context $Desk
        throw 'VERIFY_FAILED: the terminal did not answer deviceinfo with the new token.'
    }
    if ($transport -ceq 'https' -and -not (Ask ('Терминал сообщил серийный номер ' + $serial + '. Он совпадает с экраном «О терминале»?'))) {
        Invoke-KaspiUnlinkTool $Context $Desk
        throw 'SERIAL_MISMATCH: unlinked again after the owner did not confirm the serial number.'
    }
    Say ''
    Say ('Готово: ' + (Format-Desk $Desk) + ' привязана к терминалу ' + $address + ' (серийный номер ' + $serial + ').') 'Green'
    Say 'Через 30 секунд на этой кассе в оплате «Kaspi терминал» появится «Отправить сумму на терминал».' 'White'
    Say 'Проверьте оплатой 100 ₸, затем сделайте возврат этих 100 ₸ на самом терминале.' 'White'
}
function Invoke-KaspiUnlink($Context, $Desk) {
    if (-not $Desk.device) { Say ((Format-Desk $Desk) + ': терминал не привязан. Ничего не изменено.') 'Green'; return }
    if (Get-Field $Desk.device 'open_attempts') { throw 'OPEN_ATTEMPTS: the desk has an unfinished terminal payment.' }
    Say ('Будет: у ' + (Format-Desk $Desk) + ' снимается привязка к терминалу ' + [string](Get-Field $Desk.device 'host') + '. Оплату Kaspi кассир снова отмечает вручную.') 'White'
    if (-not (Ask ('Отвязать терминал от ' + (Format-Desk $Desk) + '?'))) { Say 'Хорошо, ничего не изменено.'; return }
    Invoke-KaspiUnlinkTool $Context $Desk
    $after = Get-KaspiState $Context
    if (Find-LinkedDevice $after $Desk.id) { throw 'VERIFY_FAILED: the desk is still linked.' }
    Say ''
    Say ('Готово: ' + (Format-Desk $Desk) + ' без терминала, оплата Kaspi отмечается вручную.') 'Green'
    Say 'Чтобы терминал снова работал с iiko, подключите его в iiko так же, как подключали раньше (на терминале снова «Настроить доступ»).' 'White'
}

$script:Hints = [ordered]@{
    'HOST_UNSUPPORTED'     = 'Мастер запущен не так. Запускайте файл PickChick-Kaspi.cmd и на вопрос Windows отвечайте «Да».'
    'NOT_ELEVATED'         = 'Нет прав администратора. Запускайте файл PickChick-Kaspi.cmd и на вопрос Windows отвечайте «Да».'
    'STATE_UNKNOWN'        = 'Это не сервер точки PickChick или он установлен не так, как ожидалось. Запускайте мастер на компьютере, где работает сервер точки.'
    'EDGE_NOT_READY'       = 'Сервер точки сейчас не отвечает. Подождите минуту или перезагрузите компьютер и запустите мастер снова.'
    'NO_DESKS'             = 'Сервер точки не видит ни одной кассы. Включите кассу, войдите на ней по ПИН кассира и запустите мастер снова.'
    'ADDRESS_INVALID'      = 'Это не адрес терминала в сети точки. Нужен адрес вида 192.168.x.x или 10.x.x.x с экрана «О терминале».'
    'SERIAL_MISMATCH'      = 'Серийный номер не подтверждён: возможно, это другой терминал. Проверьте IP-адрес на экране «О терминале».'
    'VERIFY_FAILED'        = 'Привязка не подтвердилась. Касса работает с ручной отметкой Kaspi. Запустите мастер снова.'
    'TOOL_FAILED'          = 'Инструмент сервера точки не ответил понятно. Напишите Claude и приложите журнал с флешки.'
    'WIZARD_NO_ANSWER'     = 'Проверочный запуск: ответов не хватило.'
    'INVALID_ARGUMENTS'    = 'Инструмент не принял данные. Напишите Claude и приложите журнал с флешки.'
    'NOT_INSTALLED'        = 'Сервер точки старой версии, без терминала Kaspi. Сначала обновите сервер точки (PickChick-Obnovlenie.cmd).'
    'NOT_OWNER'            = 'Нет доступа владельца к базе сервера точки. Напишите Claude.'
    'TERMINAL_UNKNOWN'     = 'Этой кассы нет на сервере точки. Запустите мастер снова и выберите кассу из списка.'
    'TERMINAL_INACTIVE'    = 'Эта касса выключена на сервере точки. Выберите другую кассу.'
    'ALREADY_LINKED'       = 'У этой кассы уже есть терминал. Запустите мастер снова: он сначала снимет прежнюю привязку.'
    'NOT_LINKED'           = 'У этой кассы нет терминала, снимать нечего.'
    'CERTIFICATE_MISMATCH' = 'Терминал сменил сертификат во время привязки. Запустите мастер снова.'
    'UNREACHABLE'          = 'Нет связи с терминалом: он выключен, адрес неверный или он в другой сети. Проверьте IP на экране «О терминале» и что терминал в той же сети (Wi-Fi или кабель), что сервер точки.'
    'REGISTER_REFUSED'     = 'Терминал отказал. На терминале снова «Защита интеграции» → «Настроить доступ», запустите мастер и нажмите «Разрешить» в течение минуты.'
    'REGISTER_ANSWER'      = 'Терминал ответил без токена, привязка не записана. Запустите мастер снова.'
    'OPEN_ATTEMPTS'        = 'На этой кассе есть незавершённая оплата на терминале. Завершите или отмените её на кассе и терминале, затем запустите мастер снова.'
}
function Show-Failure([string]$Code) {
    $script:Failed = $true; $script:ResultCode = $Code
    Say ''; Say 'Мастер остановился.' 'Red'
    if ($script:Hints.Contains($Code)) { Say $script:Hints[$Code] 'Yellow' } else { Say 'Напишите Claude и приложите журнал с флешки.' 'Yellow' }
    if ($script:Unlinked) {
        Say ((Format-Desk $script:Unlinked) + ' сейчас без терминала: оплату Kaspi кассир отмечает вручную. Запустите PickChick-Kaspi.cmd снова, чтобы привязать терминал.') 'White'
    } elseif ($Code -notin @('VERIFY_FAILED', 'SERIAL_MISMATCH')) {
        Say 'Привязки касс не изменены.' 'White'
    }
    Say ('Код для Claude: ' + $Code) 'DarkGray'
    if ($script:Log) { Say ('Журнал: ' + $script:Log) 'DarkGray' }
}

function Invoke-KaspiWizard {
    $script:Unlinked = $null
    try {
        Title 'PickChick: терминал Kaspi на кассе'
        Say 'Сначала проверка: ничего не меняется...'
        $context = New-KaspiContext
        Get-KaspiApp $context
        if (-not (Test-EdgeReady $context)) { throw 'EDGE_NOT_READY: /health/ready did not answer 200.' }
        $state = Get-KaspiState $context
        if (-not @($state.desks).Count) { throw 'NO_DESKS: pos-sales-setup.mjs lists no cash desk.' }
        Say 'Кассы этой точки:' 'White'
        Show-KaspiState $state
        Say ''
        $choice = Read-Choice 'Что сделать? 1 - привязать терминал к кассе, 2 - отвязать терминал от кассы, 0 - ничего' @('1', '2', '0')
        if ($choice -ceq '0') { Say 'Хорошо, ничего не изменено.'; return }
        $desk = Select-KaspiDesk $state
        if ($choice -ceq '1') { Invoke-KaspiLink $context $state $desk } else { Invoke-KaspiUnlink $context $desk }
    } catch {
        Add-Log ('error ' + $_.Exception.Message + "`r`n" + $_.ScriptStackTrace)
        $code = ([regex]::Match($_.Exception.Message, '^[A-Z][A-Z0-9_]+(?=:)')).Value
        if (-not $code) { $code = 'TOOL_FAILED' }
        Show-Failure $code
    }
}

# ---------------------------------------------------------------- main

if ($MyInvocation.InvocationName -eq '.') { return }
$exitCode = 0
try {
    if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT -or $PSVersionTable.PSEdition -cne 'Desktop') { throw 'HOST_UNSUPPORTED: use Windows PowerShell 5.1.' }
    $principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
    if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'NOT_ELEVATED: run PickChick-Kaspi.cmd and allow the administrator prompt.' }
    $null = New-Item -ItemType Directory -Path $script:Logs -Force
    $script:Log = Join-Path $script:Logs ($env:COMPUTERNAME + '-kaspi-' + [DateTime]::Now.ToString('yyyyMMdd-HHmmss') + '.log')
    Add-Log ('kaspi wizard on ' + $env:COMPUTERNAME + ' at ' + [DateTime]::UtcNow.ToString('o'))
    Invoke-KaspiWizard
} catch {
    $code = ([regex]::Match($_.Exception.Message, '^[A-Z][A-Z0-9_]+(?=:)')).Value
    if (-not $code) { $code = 'TOOL_FAILED' }
    Show-Failure $code
}
Add-Log ('RESULT code=' + $script:ResultCode)
if ($script:Failed) { $exitCode = 1 }
Wait-Close
exit $exitCode
