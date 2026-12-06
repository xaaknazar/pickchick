#Requires -Version 5.1
<# Мастер владельца «Автоматические чеки Webkassa»: запускается с флешки файлом PickChick-Webkassa.cmd
   на сервере точки. Включает или выключает автоматические чеки Webkassa только проверенным
   оператором windows\enable-webkassa-edge.ps1 (рядом на флешке, закреплён по SHA-256): сам мастер
   не меняет edge.env, службы и файл ключа сервера точки.

   Ключ API, логин и пароль владелец вводит здесь, на сервере точки, скрытым вводом
   (Read-Host -AsSecureString). Они не показываются, не пишутся в журнал и не передаются
   аргументом: только вход в Webkassa (api/v4/Authorize, без чека и без смены) и один файл в новой
   защищённой папке EdgeTools\webkassa-wizard-<id> (только Администраторы и SYSTEM), из которого
   оператор кладёт ключ в Edge\config\webkassa.json. Папка удаляется в конце, при любом исходе.

   Сначала только проверка и план; изменение - после явного «да». В конце - проверка: сервер точки
   готов, маршрут чеков Webkassa включён (401 без сессии; выключен - 404), Webkassa принимает ключ
   из файла сервера точки (вход без чека). Откат: пункт 2 «выключить» (оператор -Mode Disable).
   Runbook: docs/operations/owner-kit-kaspi-webkassa.md.

   -TestServer - тестовый сервер Webkassa devkkm.webkassa.kz (чеки не уходят в ОФД) для проверки
   мастера на тестовом моноблоке; без него - только боевой kkm.webkassa.kz. -Answers 'да,нет,...'
   и -NoPause только для проверки Claude и CI; скрытые значения тогда читаются из перенаправленного
   ввода, и только вместе с -TestServer. Файл в UTF-8 с BOM: Windows PowerShell 5.1 иначе читает
   русский текст неверно. #>
[CmdletBinding()]
param(
    [string]$Answers,
    [switch]$TestServer,
    [switch]$NoPause
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$script:Windows = Join-Path $PSScriptRoot 'windows'
$script:Logs = Join-Path $PSScriptRoot 'data\logs'
$script:Queue = [Collections.Generic.Queue[string]]::new()
$script:Scripted = [bool]$Answers
if ($Answers) { foreach ($a in $Answers.Split(',')) { $script:Queue.Enqueue($a.Trim()) } }
$script:Test = [bool]$TestServer
$script:SecretInput = $null
$script:Stage = $null
$script:Log = $null
$script:Failed = $false
$script:ResultCode = 'OK'
# The reviewed operator and the two helpers it pins (tests/operations/test_owner_kits.py).
$script:Pins = [ordered]@{
    'enable-webkassa-edge.ps1'     = '6d14d630efaf3be340b343d186c38414468ea79d948c83be93c0223a891fe191'
    'install-native-menu-sync.ps1' = 'ff955a154aa4cfa8507474cef2ac37ae19b9b1d7e4fc46b8fe0f14a5a323831c'
    'reviewed-env-bytes.ps1'       = '00412db264f47a3b7c2996fb44115e46ae63a965710943f1b5c725e9156137c3'
}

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

# ---------------------------------------------------------------- secrets (memory only)

function ConvertTo-Secret([string]$Text) {
    $secret = [Security.SecureString]::new()
    foreach ($c in $Text.ToCharArray()) { $secret.AppendChar($c) }
    $secret.MakeReadOnly()
    return $secret
}
function ConvertFrom-Secret([Security.SecureString]$Secret) {
    $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($Secret)
    try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
}
<# Hidden input. The journal gets only the question; the value is never echoed or logged. A
   redirected input (Claude's proof on the test monoblock) is accepted only with -TestServer. #>
function Read-Secret([string]$Prompt) {
    Add-Log ('? ' + $Prompt + ' -> (скрыто)')
    if ($script:SecretInput) {
        if (-not $script:Test) { throw 'CONSOLE_REQUIRED: live credentials are typed in the console only.' }
        $hidden = $script:SecretInput.ReadLine()
        if ($null -eq $hidden) { throw ('WIZARD_NO_ANSWER: ' + $Prompt) }
        return (ConvertTo-Secret $hidden)
    }
    if ($script:Scripted) { throw ('WIZARD_NO_ANSWER: ' + $Prompt) }
    return (Read-Host -Prompt $Prompt -AsSecureString)
}
function ConvertTo-WebkassaAccountBytes([string]$BaseUrl, [Security.SecureString]$ApiKey, [Security.SecureString]$Login, [Security.SecureString]$Password, [string]$Cashbox, [string]$Kiosk) {
    # The account JSON of readWebkassaAccount (packages/webkassa) and the operator.
    $account = [ordered]@{ baseUrl = $BaseUrl; apiKey = (ConvertFrom-Secret $ApiKey); login = (ConvertFrom-Secret $Login); password = (ConvertFrom-Secret $Password); cashboxUniqueNumber = $Cashbox }
    if ($Kiosk) { $account['kioskCashboxUniqueNumber'] = $Kiosk }
    $bytes = [Text.UTF8Encoding]::new($false).GetBytes((ConvertTo-Json -Compress -InputObject $account))
    $account.Clear()
    return , $bytes
}
<# Non-fiscal check: api/v4/Authorize (x-api-key, Login, Password) signs in; it issues no receipt and
   opens no shift. Only the outcome, the HTTP status and Webkassa error codes come back. #>
function Invoke-WebkassaPing([string]$BaseUrl, [Security.SecureString]$ApiKey, [Security.SecureString]$Login, [Security.SecureString]$Password) {
    try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { }
    $body = [Text.UTF8Encoding]::new($false).GetBytes((ConvertTo-Json -Compress -InputObject ([ordered]@{ Login = (ConvertFrom-Secret $Login); Password = (ConvertFrom-Secret $Password) })))
    $status = 0; $text = ''
    try {
        $r = Invoke-WebRequest -UseBasicParsing -Method Post -Uri ($BaseUrl.TrimEnd('/') + '/api/v4/Authorize') -Headers @{ 'x-api-key' = (ConvertFrom-Secret $ApiKey) } -ContentType 'application/json' -Body $body -TimeoutSec 20 -MaximumRedirection 0
        $status = [int]$r.StatusCode; $text = [string]$r.Content
    } catch {
        $response = $null; try { $response = $_.Exception.Response } catch { $response = $null }
        if ($null -eq $response) { return [pscustomobject]@{ kind = 'unreachable'; status = 0; codes = @() } }
        try { $status = [int]$response.StatusCode } catch { $status = 0 }
        try { $reader = [IO.StreamReader]::new($response.GetResponseStream()); try { $text = $reader.ReadToEnd() } finally { $reader.Dispose() } } catch { $text = '' }
    } finally { [Array]::Clear($body, 0, $body.Length) }
    $answer = $null; try { $answer = ConvertFrom-Json -InputObject $text } catch { $answer = $null }
    $codes = @(Get-Field $answer 'Errors' | Where-Object { $null -ne $_ } | ForEach-Object { Get-Field $_ 'Code' } | Where-Object { $_ -is [int] -or $_ -is [long] })
    if ($codes.Count) { return [pscustomobject]@{ kind = 'refused'; status = $status; codes = $codes } }
    $data = Get-Field $answer 'Data'
    if ($status -eq 200 -and [string](Get-Field $data 'Token')) { return [pscustomobject]@{ kind = 'ok'; status = $status; codes = @() } }
    return [pscustomobject]@{ kind = 'answer'; status = $status; codes = @() }
}

# ---------------------------------------------------------------- the point server (read-only)

function Import-KitFunctions([string]$File, [string]$Hash, [string[]]$Names) {
    if ((Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash.ToLowerInvariant() -cne $Hash) { throw ('KIT_INVALID: ' + $File + ' differs from the reviewed bytes.') }
    $tokens = $null; $errors = $null
    $ast = [Management.Automation.Language.Parser]::ParseFile($File, [ref]$tokens, [ref]$errors)
    if ($errors.Count) { throw ('KIT_INVALID: ' + $File + ' does not parse.') }
    foreach ($name in $Names) {
        $found = @($ast.FindAll({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq $name }, $false))
        if ($found.Count -ne 1) { throw ('KIT_INVALID: ' + $name + ' is missing.') }
        $found[0].Extent.Text
    }
}
function Test-WebkassaKit {
    foreach ($name in $script:Pins.Keys) {
        $path = Join-Path $script:Windows $name
        if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw ('KIT_INCOMPLETE: windows\' + $name + ' is missing.') }
        if ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant() -cne $script:Pins[$name]) { throw ('KIT_INVALID: windows\' + $name + ' differs from the reviewed bytes.') }
    }
}
function New-WebkassaContext([string]$Data = 'C:\ProgramData\PickChick') {
    # The same paths as enable-webkassa-edge.ps1.
    $base = if ($script:Test) { 'https://devkkm.webkassa.kz' } else { 'https://kkm.webkassa.kz' }
    return @{
        edgeEnv = (Join-Path $Data 'Edge\config\edge.env')
        target  = (Join-Path $Data 'Edge\config\webkassa.json')
        tools   = (Join-Path $Data 'EdgeTools')
        baseUrl = $base
        host    = ([Uri]$base).Host
        health  = 'http://127.0.0.1:3101/health/ready'
        route   = 'http://127.0.0.1:3101/edge/v1/pos/fiscal-receipts/00000000-0000-4000-8000-000000000000/webkassa'
    }
}
function Get-EnvValue([byte[]]$Bytes, [string]$Key) {
    # Reads one key only; nothing else of edge.env is kept, shown or logged.
    $text = [Text.UTF8Encoding]::new($false, $true).GetString($Bytes)
    $found = $null
    foreach ($line in ($text -split "`r?`n")) {
        if ($line.StartsWith($Key + '=', [StringComparison]::Ordinal)) {
            if ($null -ne $found) { throw ('STATE_FOREIGN: edge.env names ' + $Key + ' twice.') }
            $found = $line.Substring($Key.Length + 1)
        }
    }
    return $found
}
function Get-WebkassaState($Context) {
    if (-not (Test-Path -LiteralPath $Context.edgeEnv -PathType Leaf)) { throw 'STATE_UNKNOWN: edge.env of the point server is missing.' }
    $bytes = [IO.File]::ReadAllBytes($Context.edgeEnv)
    $value = Get-EnvValue $bytes 'EDGE_WEBKASSA_ACCOUNT_FILE'
    $enabled = [bool]$value
    if ($enabled -and $value -cne $Context.target) { throw 'STATE_FOREIGN: Webkassa is enabled with another account file.' }
    $exists = Test-Path -LiteralPath $Context.target -PathType Leaf
    $account = $null
    if ($exists) { try { $account = Assert-WebkassaAccount ([IO.File]::ReadAllBytes($Context.target)) } catch { $account = $null } }
    return [pscustomobject]@{ envSha = (Get-WebkassaBytesHash $bytes); enabled = $enabled; fileExists = $exists; account = $account; requireLive = (Get-EnvValue $bytes 'EDGE_WEBKASSA_REQUIRE_LIVE') }
}
function Format-Account($Account) {
    if ($null -eq $Account) { return 'ключ на сервере точки не читается' }
    $server = [string](Get-Field $Account 'host')
    $text = if ($server -ceq 'kkm.webkassa.kz') { 'боевой сервер ' + $server } else { 'ТЕСТОВЫЙ сервер ' + $server }
    $text += ', касса точки ' + [string](Get-Field $Account 'cashbox')
    $kiosk = Get-Field $Account 'kiosk_cashbox'
    if ($kiosk) { $text += ', касса приложения и киоска ' + $kiosk }
    return $text
}
function Get-EdgeStatus([string]$Url) {
    try { return [int](Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 -Uri $Url).StatusCode }
    catch {
        $response = $null; try { $response = $_.Exception.Response } catch { $response = $null }
        if ($null -ne $response) { try { return [int]$response.StatusCode } catch { return 0 } }
        return 0
    }
}
function Wait-EdgeReady($Context, [int]$Seconds = 120) {
    $until = [DateTime]::UtcNow.AddSeconds($Seconds)
    while ($true) {
        if ((Get-EdgeStatus $Context.health) -eq 200) { return $true }
        if ([DateTime]::UtcNow -ge $until) { return $false }
        Start-Sleep -Seconds 2
    }
}
<# The reviewed operator in its own Windows PowerShell. Its output is the plan or the result JSON
   without any value of the account file; failures are its own messages. #>
function Invoke-WebkassaOperator([string[]]$ToolArgs) {
    Add-Log ('$ enable-webkassa-edge.ps1 ' + ($ToolArgs -join ' '))
    $shell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $saved = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    try { $out = & $shell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $script:Windows 'enable-webkassa-edge.ps1') @ToolArgs 2>&1; $code = $LASTEXITCODE }
    finally { $ErrorActionPreference = $saved }
    $lines = @(@($out) | ForEach-Object { [string]$_ })
    foreach ($line in $lines) { Add-Log ('  | ' + $line) }
    Add-Log ('exit ' + $code)
    $json = $null
    foreach ($line in $lines) { if ($line.StartsWith('{')) { try { $json = ConvertFrom-Json -InputObject $line } catch { $json = $null } } }
    $detail = [string](@($lines | Where-Object { $_.Trim() }) | Select-Object -First 1)
    return [pscustomobject]@{ ok = ($code -eq 0 -and $null -ne $json); json = $json; detail = $detail }
}

# ---------------------------------------------------------------- changes (only after «да»)

function New-WebkassaStage($Context, [byte[]]$Bytes) {
    # A new folder only Administrators and SYSTEM can open, as for every staged operator input.
    $directory = Join-Path $Context.tools ('webkassa-wizard-' + [guid]::NewGuid().ToString('N'))
    Set-ProtectedAcl $directory -Directory
    $script:Stage = $directory
    $file = Join-Path $directory 'account.json'
    $stream = [IO.File]::Open($file, 'CreateNew', 'Write', 'None')
    try { $stream.Write($Bytes, 0, $Bytes.Length); $stream.Flush($true) } finally { $stream.Dispose() }
    Set-ProtectedAcl $file
    Assert-Acl $file -Foundation -InheritedAllowed
    return $file
}
function Remove-WebkassaStage {
    if ($script:Stage -and (Test-Path -LiteralPath $script:Stage)) { Remove-Item -LiteralPath $script:Stage -Recurse -Force }
    $script:Stage = $null
}
function Remove-WebkassaAccountFile($Context) {
    # Only while Edge does not use it: the key in edge.env is empty or absent.
    if (Get-EnvValue ([IO.File]::ReadAllBytes($Context.edgeEnv)) 'EDGE_WEBKASSA_ACCOUNT_FILE') { throw 'STATE_FOREIGN: Webkassa is enabled; the account file stays.' }
    Assert-Acl $Context.target -ServiceRead
    Remove-Item -LiteralPath $Context.target -Force
    if (Test-Path -LiteralPath $Context.target) { throw 'STATE_FOREIGN: the account file could not be removed.' }
}
function Read-Cashbox([string]$Prompt, [switch]$Optional) {
    for ($i = 0; $i -lt 3; $i++) {
        $a = ([string](Read-Answer $Prompt)).Trim().ToUpperInvariant()
        if ($Optional -and -not $a) { return '' }
        if ($a -cmatch '^SWK\d{8}$') { return $a }
        Say 'Номер кассы Webkassa - буквы SWK и 8 цифр, например SWK00012345.' 'Yellow'
    }
    throw 'CASHBOX_INVALID: no valid cashbox number.'
}
function Read-WebkassaAccount($Context) {
    Say 'Номер кассы - заводской номер в кабинете Webkassa (SWK и 8 цифр).' 'White'
    $cashbox = Read-Cashbox 'Касса Webkassa для чеков этой точки'
    $kiosk = Read-Cashbox 'Вторая касса Webkassa - для чеков приложения и киоска (если её нет - просто Enter)' -Optional
    if ($kiosk -and $kiosk -ceq $cashbox) { throw 'CASHBOX_INVALID: the second cashbox equals the first one.' }
    if (-not (Ask ('Касса точки ' + $cashbox + ' - это номер из кабинета Webkassa для этой точки?'))) { return $null }
    Say 'Теперь ключ API, логин и пароль Webkassa. При вводе символы не видны - так и должно быть.' 'White'
    for ($attempt = 1; $attempt -le 3; $attempt++) {
        $apiKey = Read-Secret 'Ключ API Webkassa (x-api-key)'
        $login = Read-Secret 'Логин Webkassa'
        $password = Read-Secret 'Пароль Webkassa'
        Say ('Проверяю вход в Webkassa (' + $Context.host + '): только вход, без чека и без смены...')
        $ping = Invoke-WebkassaPing $Context.baseUrl $apiKey $login $password
        if ($ping.kind -ceq 'ok') {
            Say 'Webkassa приняла ключ, логин и пароль.' 'Green'
            $bytes = ConvertTo-WebkassaAccountBytes $Context.baseUrl $apiKey $login $password $cashbox $kiosk
            $null = Assert-WebkassaAccount $bytes
            return [pscustomobject]@{ cashbox = $cashbox; kiosk = $kiosk; bytes = $bytes }
        }
        if ($ping.kind -ceq 'unreachable') { throw 'WEBKASSA_UNREACHABLE: Authorize did not connect.' }
        if (@($ping.codes) -contains 1) { Say 'Webkassa: неверный логин или пароль.' 'Yellow' }
        else { Say ('Webkassa не приняла вход (HTTP ' + $ping.status + ', коды ' + (@($ping.codes) -join ', ') + '). Проверьте ключ API.') 'Yellow' }
        if ($attempt -lt 3 -and -not (Ask 'Ввести ключ, логин и пароль ещё раз?')) { break }
    }
    throw 'WEBKASSA_REFUSED: Authorize refused the credentials.'
}
function Show-WebkassaPlan($Plan) {
    if ([string](Get-Field $Plan 'mode') -ceq 'Disable') {
        Say 'Будет: автоматические чеки выключаются, кассир снова вводит номер чека Webkassa вручную. Ключ пока остаётся на сервере точки.' 'White'
    } else {
        Say ('Будет: автоматические чеки Webkassa, ' + (Format-Account (Get-Field $Plan 'account')) + '.') 'White'
    }
    Say 'Сервер точки, кухня и связь касс перезапускаются примерно на минуту; касса потом переподключится сама.' 'Yellow'
}
function Say-Unchanged { Say 'Webkassa не изменена: касса работает как до запуска мастера.' }
function Test-WebkassaEnabled($Context) {
    if (-not (Wait-EdgeReady $Context)) { throw 'VERIFY_FAILED: the point server is not ready.' }
    $route = Get-EdgeStatus $Context.route
    if ($route -ne 401) { throw ('VERIFY_FAILED: the Webkassa route answered ' + $route + ', not 401.') }
    $bytes = [IO.File]::ReadAllBytes($Context.target)
    try {
        $summary = Assert-WebkassaAccount $bytes
        if ([string](Get-Field $summary 'host') -cne $Context.host) { throw 'MODE_MISMATCH: the point server uses another Webkassa server.' }
        $account = ConvertFrom-Json -InputObject ([Text.UTF8Encoding]::new($false).GetString($bytes).TrimStart([char]0xFEFF))
        $ping = Invoke-WebkassaPing ([string]$account.baseUrl) (ConvertTo-Secret ([string]$account.apiKey)) (ConvertTo-Secret ([string]$account.login)) (ConvertTo-Secret ([string]$account.password))
        $account = $null
    } finally { [Array]::Clear($bytes, 0, $bytes.Length) }
    if ($ping.kind -cne 'ok') { throw ('VERIFY_FAILED: Webkassa did not accept the key of the point server (' + $ping.kind + ').') }
    Say 'Проверка: сервер точки готов, чеки Webkassa включены, Webkassa принимает ключ сервера точки (вход без чека).' 'Green'
}
function Invoke-WebkassaEnable($Context, $State) {
    if ($State.enabled) {
        Say ('Автоматические чеки Webkassa уже включены: ' + (Format-Account $State.account) + '. Проверяю...') 'White'
        Test-WebkassaEnabled $Context
        Say 'Чтобы сменить ключ: пункт 2 (выключить и удалить ключ), затем пункт 1.' 'Gray'
        return
    }
    $reuse = $false
    if ($State.fileExists) {
        if ($State.account -and [string](Get-Field $State.account 'host') -ceq $Context.host) {
            Say ('На сервере точки уже лежит ключ Webkassa: ' + (Format-Account $State.account) + '.') 'White'
            $reuse = Ask 'Включить с этим ключом, без ввода заново?'
        } else {
            Say ('На сервере точки лежит прежний ключ, он не подходит: ' + (Format-Account $State.account) + '.') 'Yellow'
        }
        if (-not $reuse) {
            if (-not (Ask 'Удалить прежний ключ с сервера точки и ввести новый?')) { Say-Unchanged; return }
            Remove-WebkassaAccountFile $Context
            Say 'Прежний ключ удалён с сервера точки.' 'Gray'
        }
    }
    $operatorArgs = @('-Mode', 'Enable', '-ExpectedEdgeEnvSha256', $State.envSha)
    $typed = $null
    if (-not $reuse) {
        $typed = Read-WebkassaAccount $Context
        if ($null -eq $typed) { Say-Unchanged; return }
        $file = New-WebkassaStage $Context $typed.bytes
        [Array]::Clear($typed.bytes, 0, $typed.bytes.Length)
        $operatorArgs += @('-AccountFile', $file)
    }
    try {
        $plan = Invoke-WebkassaOperator $operatorArgs
        if (-not $plan.ok) { throw ('OPERATOR_REFUSED: ' + $plan.detail) }
        $account = Get-Field $plan.json 'account'
        if ([string](Get-Field $account 'host') -cne $Context.host) { throw 'MODE_MISMATCH: the account is for another Webkassa server.' }
        if ($typed -and [string](Get-Field $account 'cashbox') -cne $typed.cashbox) { throw 'OPERATOR_REFUSED: the plan names another cashbox.' }
        Show-WebkassaPlan $plan.json
        if (-not (Ask 'Сейчас на кассах никто не проводит оплату?')) { Say 'Запустите мастер, когда касса свободна.'; Say-Unchanged; return }
        if (-not (Ask 'Включить автоматические чеки Webkassa сейчас?')) { Say-Unchanged; return }
        Say 'Включаю. Не выключайте компьютер...'
        $done = Invoke-WebkassaOperator ($operatorArgs + @('-Apply'))
        if (-not $done.ok) { throw ('APPLY_FAILED: ' + $done.detail) }
    } finally { Remove-WebkassaStage }
    Test-WebkassaEnabled $Context
    Say ''
    Say ('Готово: автоматические чеки Webkassa включены, ' + (Format-Account (Get-Field $done.json 'account')) + '.') 'Green'
    if ($script:Test) { Say 'Это ТЕСТОВЫЙ сервер Webkassa: касса покажет жёлтую строку «тестовая касса», чеки не уходят в ОФД.' 'Yellow' }
    Say 'Проверьте: продажа на кассе - чек Webkassa печатается сам, с QR-кодом. Если чек не пробился, номер можно ввести вручную во вкладке «Чеки».' 'White'
}
function Invoke-WebkassaDisable($Context, $State) {
    if (-not $State.enabled) {
        Say 'Автоматические чеки Webkassa уже выключены: номер чека кассир вводит вручную.' 'Green'
        if ($State.fileExists -and (Ask 'На сервере точки лежит ключ Webkassa. Удалить его?')) { Remove-WebkassaAccountFile $Context; Say 'Ключ удалён с сервера точки.' 'Green' }
        return
    }
    $operatorArgs = @('-Mode', 'Disable', '-ExpectedEdgeEnvSha256', $State.envSha)
    $plan = Invoke-WebkassaOperator $operatorArgs
    if (-not $plan.ok) { throw ('OPERATOR_REFUSED: ' + $plan.detail) }
    Show-WebkassaPlan $plan.json
    if (-not (Ask 'Сейчас на кассах никто не проводит оплату?')) { Say 'Запустите мастер, когда касса свободна.'; Say-Unchanged; return }
    if (-not (Ask 'Выключить автоматические чеки Webkassa сейчас?')) { Say-Unchanged; return }
    Say 'Выключаю. Не выключайте компьютер...'
    $done = Invoke-WebkassaOperator ($operatorArgs + @('-Apply'))
    if (-not $done.ok) { throw ('APPLY_FAILED: ' + $done.detail) }
    if (-not (Wait-EdgeReady $Context)) { throw 'VERIFY_FAILED: the point server is not ready.' }
    $route = Get-EdgeStatus $Context.route
    if ($route -ne 404) { throw ('VERIFY_FAILED: the Webkassa route answered ' + $route + ', not 404.') }
    Say 'Готово: автоматические чеки Webkassa выключены, кассир снова вводит номер чека вручную во вкладке «Чеки».' 'Green'
    if (Ask 'Удалить ключ Webkassa с сервера точки? Если оставить, его можно снова включить без ввода') { Remove-WebkassaAccountFile $Context; Say 'Ключ удалён с сервера точки.' 'Green' }
}

$script:Hints = [ordered]@{
    'HOST_UNSUPPORTED'     = 'Мастер запущен не так. Запускайте файл PickChick-Webkassa.cmd и на вопрос Windows отвечайте «Да».'
    'NOT_ELEVATED'         = 'Нет прав администратора. Запускайте файл PickChick-Webkassa.cmd и на вопрос Windows отвечайте «Да».'
    'KIT_INCOMPLETE'       = 'На флешке не хватает файлов набора. Попросите у Claude новый набор.'
    'KIT_INVALID'          = 'Файлы на флешке повреждены или из другого набора. Попросите у Claude новый набор.'
    'STATE_UNKNOWN'        = 'Это не сервер точки PickChick или он установлен не так, как ожидалось. Запускайте мастер на компьютере, где работает сервер точки.'
    'STATE_FOREIGN'        = 'Webkassa на сервере точки настроена не так, как ожидает мастер. Ничего не трогайте, напишите Claude и приложите журнал с флешки.'
    'EDGE_NOT_READY'       = 'Сервер точки сейчас не отвечает. Подождите минуту или перезагрузите компьютер и запустите мастер снова.'
    'CONSOLE_REQUIRED'     = 'Ключ, логин и пароль вводятся только руками в окне мастера. Запускайте файл PickChick-Webkassa.cmd.'
    'CASHBOX_INVALID'      = 'Номер кассы Webkassa: SWK и 8 цифр, у двух касс разные номера. Посмотрите их в кабинете Webkassa.'
    'WEBKASSA_UNREACHABLE' = 'Нет связи с Webkassa. Проверьте интернет на сервере точки и запустите мастер снова.'
    'WEBKASSA_REFUSED'     = 'Webkassa не приняла ключ API, логин или пароль. Проверьте их у Webkassa и запустите мастер снова.'
    'MODE_MISMATCH'        = 'Ключ на сервере точки от другого сервера Webkassa (тестового или боевого). Выключите Webkassa и удалите ключ (пункт 2), затем включите заново (пункт 1).'
    'OPERATOR_REFUSED'     = 'Проверка перед включением отказала. Webkassa не изменена.'
    'APPLY_FAILED'         = 'Изменение не закончилось. Сервер точки вернул прежние настройки Webkassa и перезапустился. Ключ, если уже был положен, остаётся на сервере: повторный запуск предложит его без ввода.'
    'VERIFY_FAILED'        = 'Изменение сделано, но проверка после него не прошла.'
    'WIZARD_NO_ANSWER'     = 'Проверочный запуск: ответов не хватило.'
    'WIZARD_FAILED'        = 'Мастер остановился на неожиданной ошибке.'
}
function Show-Failure([string]$Code) {
    $script:Failed = $true; $script:ResultCode = $Code
    Say ''; Say 'Мастер остановился.' 'Red'
    if ($script:Hints.Contains($Code)) { Say $script:Hints[$Code] 'Yellow' } else { Say 'Напишите Claude и приложите журнал с флешки.' 'Yellow' }
    if ($Code -notin @('APPLY_FAILED', 'VERIFY_FAILED', 'STATE_FOREIGN', 'WIZARD_FAILED')) { Say-Unchanged }
    if ($Code -ceq 'VERIFY_FAILED') { Say 'Если чеки не печатаются сами, вводите номер чека вручную и напишите Claude, приложив журнал с флешки. Выключение - пункт 2.' 'White' }
    Say 'Ключ, логин и пароль в журнал не попадают.' 'DarkGray'
    Say ('Код для Claude: ' + $Code) 'DarkGray'
    if ($script:Log) { Say ('Журнал: ' + $script:Log) 'DarkGray' }
}
function Get-FailureCode([string]$Message) {
    $code = ([regex]::Match($Message, '^[A-Z][A-Z0-9_]+(?=:)')).Value
    if (-not $code) { $code = 'WIZARD_FAILED' }
    return $code
}

function Invoke-WebkassaWizard([string]$Data = 'C:\ProgramData\PickChick') {
    try {
        Title 'PickChick: автоматические чеки Webkassa'
        if ($script:Test) { Say 'Режим проверки: ТЕСТОВЫЙ сервер Webkassa devkkm.webkassa.kz, чеки не уходят в ОФД.' 'Yellow' }
        else { Say 'Боевой сервер Webkassa kkm.webkassa.kz: чеки уходят в ОФД.' 'White' }
        Say 'Сначала проверка: ничего не меняется...'
        $context = New-WebkassaContext $Data
        $state = Get-WebkassaState $context
        if (-not (Wait-EdgeReady $context 10)) { throw 'EDGE_NOT_READY: /health/ready did not answer 200.' }
        Add-Log ('state enabled=' + $state.enabled + ' file=' + $state.fileExists + ' requireLive=' + $state.requireLive + ' env=' + $state.envSha)
        if ($state.enabled) { Say ('Сейчас: автоматические чеки Webkassa включены, ' + (Format-Account $state.account) + '.') 'White' }
        else {
            Say 'Сейчас: автоматические чеки Webkassa выключены, номер чека кассир вводит вручную.' 'White'
            if ($state.fileExists) { Say ('На сервере точки лежит ключ Webkassa: ' + (Format-Account $state.account) + '.') 'White' }
        }
        Say ''
        $choice = Read-Choice 'Что сделать? 1 - включить автоматические чеки Webkassa, 2 - выключить их (номер чека вручную), 0 - ничего' @('1', '2', '0')
        if ($choice -ceq '0') { Say 'Хорошо, ничего не изменено.'; return }
        if ($choice -ceq '1') { Invoke-WebkassaEnable $context $state } else { Invoke-WebkassaDisable $context $state }
    } catch {
        Add-Log ('error ' + $_.Exception.Message + "`r`n" + $_.ScriptStackTrace)
        Show-Failure (Get-FailureCode ([string]$_.Exception.Message))
    } finally { Remove-WebkassaStage }
}

# ---------------------------------------------------------------- main

if ($MyInvocation.InvocationName -eq '.') { return }
$exitCode = 0
try {
    if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT -or -not [Environment]::Is64BitProcess -or $PSVersionTable.PSEdition -cne 'Desktop') { throw 'HOST_UNSUPPORTED: use x64 Windows PowerShell 5.1.' }
    $principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
    if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'NOT_ELEVATED: run PickChick-Webkassa.cmd and allow the administrator prompt.' }
    $null = New-Item -ItemType Directory -Path $script:Logs -Force
    $script:Log = Join-Path $script:Logs ($env:COMPUTERNAME + '-webkassa-' + [DateTime]::Now.ToString('yyyyMMdd-HHmmss') + '.log')
    Add-Log ('webkassa wizard on ' + $env:COMPUTERNAME + ' at ' + [DateTime]::UtcNow.ToString('o') + ' test=' + $script:Test)
    Test-WebkassaKit
    $script:operatorSid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    foreach ($d in (Import-KitFunctions (Join-Path $script:Windows 'install-native-menu-sync.ps1') $script:Pins['install-native-menu-sync.ps1'] @('Assert-NtfsPath', 'Assert-Acl', 'Set-ProtectedAcl'))) { . ([scriptblock]::Create($d)) }
    foreach ($d in (Import-KitFunctions (Join-Path $script:Windows 'enable-webkassa-edge.ps1') $script:Pins['enable-webkassa-edge.ps1'] @('Assert-WebkassaAccount', 'Get-WebkassaBytesHash'))) { . ([scriptblock]::Create($d)) }
    try { if ([Console]::IsInputRedirected) { $script:SecretInput = [Console]::In } } catch { $script:SecretInput = $null }
    Invoke-WebkassaWizard
} catch {
    Add-Log ('error ' + $_.Exception.Message)
    Show-Failure (Get-FailureCode ([string]$_.Exception.Message))
}
Add-Log ('RESULT code=' + $script:ResultCode)
if ($script:Failed) { $exitCode = 1 }
Wait-Close
exit $exitCode
