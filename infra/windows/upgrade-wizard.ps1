#Requires -Version 5.1
<# Мастер обновления сервера точки до версии 038 для владельца: запускается с флешки файлом
   PickChick-Obnovlenie.cmd и вызывает windows\upgrade-point-server.ps1 (рядом на флешке).
   Сначала проверка без изменений и план, затем два вопроса «да/нет» и обновление всеми шагами
   подряд. При ошибке говорит по-русски, что делать и какая копия базы последняя. Полный вывод
   пишется в data\logs на флешке. Runbook: docs/operations/point-server-upgrade-038.md.

   -Answers 'да,да' и -NoPause только для проверки Claude через Remote Control и для CI: ответы
   подставляются по порядку. -BackupDestination - папка копий, если копии ещё не настроены.
   Файл в UTF-8 с BOM: Windows PowerShell 5.1 иначе читает русский текст неверно. #>
[CmdletBinding()]
param(
    [string]$Answers,
    [string]$BackupDestination,
    [switch]$NoPause
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$script:Tool = Join-Path $PSScriptRoot 'windows\upgrade-point-server.ps1'
$script:Logs = Join-Path $PSScriptRoot 'data\logs'
$script:Queue = [Collections.Generic.Queue[string]]::new()
if ($Answers) { foreach ($a in $Answers.Split(',')) { $script:Queue.Enqueue($a.Trim()) } }
$script:Log = $null
$script:Failed = $false

function Say([string]$Text, [string]$Color = 'Gray') { Write-Host $Text -ForegroundColor $Color; Add-Log ('> ' + $Text) }
function Title([string]$Text) { Write-Host ''; Write-Host ('=== ' + $Text + ' ===') -ForegroundColor Cyan; Add-Log ('=== ' + $Text) }
function Add-Log([string]$Text) { if ($script:Log) { Add-Content -LiteralPath $script:Log -Value $Text -Encoding UTF8 } }
function Read-Answer([string]$Prompt) {
    if ($script:Queue.Count) { $answer = $script:Queue.Dequeue(); Write-Host ($Prompt + ': ' + $answer); return $answer }
    if ($Answers) { throw 'WIZARD_NO_ANSWER: ' + $Prompt }
    return (Read-Host $Prompt)
}
function Ask([string]$Question) {
    while ($true) {
        $answer = Read-Answer ($Question + ' (да/нет)')
        Add-Log ('? ' + $Question + ' -> ' + $answer)
        $a = ([string]$answer).Trim().ToLowerInvariant()
        if ($a -in @('да', 'д', 'yes', 'y', 'lf', 'l')) { return $true }
        if ($a -in @('нет', 'н', 'no', 'n', 'ytn')) { return $false }
        Write-Host 'Напишите «да» или «нет».' -ForegroundColor Yellow
    }
}
function Wait-Close { if (-not $NoPause) { Write-Host ''; [void](Read-Host 'Нажмите Enter, чтобы закрыть окно') } }

$script:Phases = @{
    'prepare'        = 'подготовка файлов шага'
    'stop'           = 'остановка кассы, кухни и копий'
    'backup-before'  = 'копия базы перед изменением'
    'db-inspect'     = 'проверка базы'
    'db-apply'       = 'обновление базы'
    'backup-after'   = 'копия обновлённой базы'
    'runtime-verify' = 'проверка новой программы сервера'
    'runtime-apply'  = 'установка новой программы сервера и запуск'
    'start'          = 'запуск кухонного шлюза и связи'
    'health'         = 'проверка, что сервер отвечает'
}

<# Runs the tool in its own Windows PowerShell. Every line goes to the log; steps are shown in
   Russian; the last RESULT line comes back as an object. #>
function Invoke-Upgrade([string[]]$ToolArgs) {
    Add-Log ('$ upgrade-point-server.ps1 ' + ($ToolArgs -join ' '))
    $script:Result = $null
    $previous = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    try {
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $script:Tool @ToolArgs 2>&1 | ForEach-Object {
            $line = [string]$_
            Add-Log $line
            $step = [regex]::Match($line, '^STEP (\d{3}) phase=([a-z-]+)')
            if ($step.Success) {
                $what = $script:Phases[$step.Groups[2].Value]; if (-not $what) { $what = $step.Groups[2].Value }
                Write-Host ('  Шаг ' + $step.Groups[1].Value + ': ' + $what + '...')
            } elseif ($line -match '^DONE (\d{3})') {
                Write-Host ('  Шаг ' + $Matches[1] + ' готов.') -ForegroundColor Green
            } elseif ($line.StartsWith('RESULT ')) {
                try { $script:Result = $line.Substring(7) | ConvertFrom-Json } catch { $script:Result = $null }
            }
        }
        $code = $LASTEXITCODE
    } finally { $ErrorActionPreference = $previous }
    Add-Log ('exit ' + $code)
    if (-not $script:Result) { $script:Result = [pscustomobject]@{ ok = $false; code = 'NO_RESULT'; step = 0; phase = ''; recovery = 'none'; lastBackup = $null; steps = @(); runtime = 0; backupInstalled = $false } }
    return $script:Result
}

function Get-Field($Object, [string]$Name) {
    if ($null -eq $Object) { return $null }
    $p = $Object.PSObject.Properties[$Name]; if ($null -eq $p) { return $null }; return $p.Value
}
function Format-Backup($Backup) {
    if (-not $Backup) { return 'копии базы нет' }
    $at = Get-Field $Backup 'at'
    if ($at -isnot [DateTime]) { try { $at = [DateTime]::Parse([string]$at, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AdjustToUniversal -bor [Globalization.DateTimeStyles]::AssumeUniversal) } catch { $at = $null } }
    $when = if ($at) { $at.ToLocalTime().ToString('dd.MM.yyyy HH:mm') } else { 'время неизвестно' }
    $schema = ([string](Get-Field $Backup 'schema')).Replace('schema', '')
    return ('схема ' + $schema + ', ' + $when + ', папка ' + [string](Get-Field $Backup 'destination'))
}

$script:Hints = [ordered]@{
    'HOST_UNSUPPORTED'               = 'Мастер запущен не так. Запускайте файл PickChick-Obnovlenie.cmd и на вопрос Windows отвечайте «Да».'
    'KIT_INVALID'                    = 'Файлы на флешке повреждены или неполные. Попросите у Claude новый набор и скопируйте его на флешку заново.'
    'KIT_TOO_SHORT'                  = 'Этот набор не подходит для версии этого сервера. Напишите Claude, какую версию показал мастер.'
    'STATE_UNSUPPORTED'              = 'Сервер точки на версии, которую этот набор не обновляет. Напишите Claude.'
    'STATE_FOREIGN'                  = 'На сервере точки что-то не так, как ожидалось. Напишите Claude и приложите журнал с флешки.'
    'STATE_UNKNOWN'                  = 'Мастер не смог прочитать состояние сервера точки. Напишите Claude и приложите журнал с флешки.'
    'RUNTIME_ATTEMPT_RETAINED'       = 'Прошлая установка программы сервера не закончилась. Повторять её мастер сам не будет. Напишите Claude и приложите журнал.'
    'BACKUP_NOT_INSTALLED'           = 'Копии базы на этом сервере не настроены, а без копии обновлять нельзя.'
    'BACKUP_DESTINATION_MISMATCH'    = 'Копии базы уже идут в другую папку. Запустите мастер без указания папки.'
    'BACKUP_DESTINATION_UNSUPPORTED' = 'Папка для копий не подходит: нужна папка на другом диске (не C:), например D:\PickChickBackup.'
    'BACKUP_DESTINATION_REFUSED'     = 'Эта папка для копий не подходит (диск не NTFS, не готов или это диск C:). Выберите папку на другом диске.'
    'BACKUP_BUSY'                    = 'Сейчас идёт копия базы. Подождите 20 минут и запустите PickChick-Obnovlenie.cmd снова.'
    'BACKUP_FAILED'                  = 'Копия базы не получилась, поэтому дальше мастер не пошёл.'
    'STOP_FAILED'                    = 'Не все службы сервера точки остановились.'
    'PREPARE_FAILED'                 = 'Не удалось подготовить файлы набора на диске C:.'
    'DB_INSPECT_REFUSED'             = 'Проверка базы отказала, база не изменена.'
    'DB_APPLY_REFUSED'               = 'Обновление базы отказало, база на этом шаге не изменена.'
    'RUNTIME_VERIFY_REFUSED'         = 'Новая программа сервера не прошла проверку и не установлена. База уже на новой схеме, прежняя программа с ней работает.'
    'RUNTIME_APPLY_FAILED'           = 'Установка новой программы сервера не закончилась.'
    'START_FAILED'                   = 'Новая программа сервера установлена, но не все службы запустились.'
    'HEALTH_FAILED'                  = 'Новая программа сервера установлена, но сервер не ответил, что готов.'
    'INSPECT_FAILED'                 = 'Проверка перед обновлением не прошла.'
    'UPGRADE_FAILED'                 = 'Обновление остановилось.'
    'NO_RESULT'                      = 'Мастер не получил ответ от инструмента обновления.'
    'NOT_ELEVATED'                   = 'Нет прав администратора. Запускайте файл PickChick-Obnovlenie.cmd и на вопрос Windows отвечайте «Да».'
    'KIT_INCOMPLETE'                 = 'На флешке не хватает файлов набора. Попросите у Claude новый набор.'
    'WIZARD_NO_ANSWER'               = 'Проверочный запуск: ответов не хватило.'
}
$script:Recovery = @{
    'none'           = 'Ничего не изменено, точка работает как раньше.'
    'restored'       = 'Касса и кухня снова работают на прежней программе. Можно продолжать работу.'
    'restore-failed' = 'Службы не запустились сами. Перезагрузите компьютер; если касса не заработала, позвоните Claude.'
    'left'           = 'Сервер оставлен как есть, мастер его больше не трогает. Ничего не переустанавливайте, напишите Claude и приложите журнал.'
}
function Show-Failure($Result) {
    $script:Failed = $true
    $code = [string](Get-Field $Result 'code')
    Say ''; Say 'Обновление остановлено.' 'Red'
    if ($code -and $script:Hints.Contains($code)) { Say $script:Hints[$code] 'Yellow' } else { Say 'Напишите Claude и приложите журнал с флешки.' 'Yellow' }
    $recovery = [string](Get-Field $Result 'recovery'); if (-not $recovery) { $recovery = 'none' }
    if ($script:Recovery.ContainsKey($recovery)) { Say $script:Recovery[$recovery] 'White' }
    Say ('Последняя проверенная копия базы: ' + (Format-Backup (Get-Field $Result 'lastBackup')) + '.') 'White'
    Say 'Повторный запуск PickChick-Obnovlenie.cmd продолжит с той версии, что сейчас стоит на сервере.' 'Gray'
    $step = Get-Field $Result 'step'
    Say ('Код для Claude: ' + $code + ' шаг ' + ('{0:D3}' -f [int]$step) + ' этап ' + [string](Get-Field $Result 'phase')) 'DarkGray'
    if ($script:Log) { Say ('Журнал: ' + $script:Log) 'DarkGray' }
}

# ---------------------------------------------------------------- main

$exitCode = 0
try {
    $principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
    if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'NOT_ELEVATED: run PickChick-Obnovlenie.cmd and allow the administrator prompt.' }
    if (-not (Test-Path -LiteralPath $script:Tool)) { throw 'KIT_INCOMPLETE: windows\upgrade-point-server.ps1 is missing next to the wizard.' }
    $null = New-Item -ItemType Directory -Path $script:Logs -Force
    $script:Log = Join-Path $script:Logs ($env:COMPUTERNAME + '-upgrade-' + [DateTime]::Now.ToString('yyyyMMdd-HHmmss') + '.log')
    Add-Log ('wizard on ' + $env:COMPUTERNAME + ' at ' + [DateTime]::UtcNow.ToString('o'))
    Title 'PickChick: обновление сервера точки до версии 038'
    Say 'Сначала проверка: ничего не останавливается и не меняется...'
    $destination = @(); if ($BackupDestination) { $destination = @('-BackupDestination', $BackupDestination) }
    $plan = Invoke-Upgrade $destination
    if (-not $plan.ok -and (Get-Field $plan 'code') -ceq 'BACKUP_NOT_INSTALLED') {
        Say 'Копии базы на этом сервере ещё не настроены. Перед обновлением нужна копия.' 'Yellow'
        Say 'Нужна папка на ДРУГОМ диске, не на C: (например D:\PickChickBackup).' 'White'
        $folder = ([string](Read-Answer 'Папка для копий базы')).Trim().Trim('"')
        Add-Log ('? backup folder -> ' + $folder)
        if (-not $folder) { Say 'Папка не указана. Ничего не изменено.' 'Yellow'; Wait-Close; exit 1 }
        $destination = @('-BackupDestination', $folder)
        $plan = Invoke-Upgrade $destination
    }
    if (-not $plan.ok) { Show-Failure $plan }
    elseif (-not @(Get-Field $plan 'steps').Count) {
        Say ''; Say 'Сервер точки уже на версии 038. Ничего делать не нужно.' 'Green'
    } else {
        $steps = @(Get-Field $plan 'steps' | ForEach-Object { '{0:D3}' -f [int]$_ })
        $minutes = 15 * $steps.Count
        Say ''
        Say ('Сейчас на сервере: версия ' + ('{0:D3}' -f [int](Get-Field $plan 'runtime')) + '. Будет: 038.') 'White'
        Say ('Шагов: ' + $steps.Count + ' (' + ($steps -join ', ') + '). Перед каждым изменением базы делается копия.') 'White'
        if ((Get-Field $plan 'backupInstalled')) { Say ('Последняя копия базы: ' + (Format-Backup (Get-Field $plan 'lastBackup')) + '.') }
        else { Say 'Копии базы будут включены в папку, которую вы указали; первая копия - сразу.' }
        Say ''
        Say ('На время обновления касса, кухня и заказы не работают: примерно ' + $minutes + ' минут.') 'Yellow'
        if (-not (Ask 'Смены на всех кассах закрыты (Z) и заказов в работе нет?')) {
            Say 'Закройте смены на кассах и запустите PickChick-Obnovlenie.cmd снова. Ничего не изменено.'
        } elseif (-not (Ask 'Начать обновление сейчас?')) {
            Say 'Хорошо, ничего не изменено.'
        } else {
            Say 'Обновляю. Не выключайте компьютер и не вынимайте флешку...'
            $done = Invoke-Upgrade (@('-Apply') + $destination)
            if (-not $done.ok) { Show-Failure $done }
            else {
                Say ''; Say 'Готово: сервер точки обновлён до версии 038, копии базы включены.' 'Green'
                if (-not (Get-Field $plan 'backupInstalled')) {
                    Say 'Копии базы теперь делаются каждый час. Ключ копий нужно сохранить отдельно: напишите Claude, он подскажет как.' 'Yellow'
                }
                Say 'Проверьте: вход на кассе по ПИН, пробный заказ доходит до кухни, табло показывает номер.' 'White'
            }
        }
    }
} catch {
    Add-Log ('error ' + $_.Exception.Message + "`r`n" + $_.ScriptStackTrace)
    $code = ([regex]::Match($_.Exception.Message, '^[A-Z][A-Z0-9_]+')).Value
    if (-not $code) { $code = 'UPGRADE_FAILED' }
    Show-Failure ([pscustomobject]@{ code = $code; step = 0; phase = 'wizard'; recovery = 'none'; lastBackup = $null })
    $exitCode = 1
}
if ($script:Failed) { $exitCode = 1 }
Wait-Close
exit $exitCode
