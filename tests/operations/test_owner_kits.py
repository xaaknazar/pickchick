"""The owner's «Kaspi и Webkassa» kit (docs/operations/owner-kit-kaspi-webkassa.md):
infra/windows/kaspi-wizard.ps1 + PickChick-Kaspi.cmd, infra/windows/webkassa-wizard.ps1 +
PickChick-Webkassa.cmd, scripts/build-owner-kits.py and .github/workflows/owner-kits.yml.

Static checks: encodings, the wizards only wrap the existing tools (kaspi-terminal-setup.mjs,
pos-sales-setup.mjs, enable-webkassa-edge.ps1 pinned by SHA-256), every change follows an explicit
question, secrets are read hidden and never echoed or logged. The PowerShell part (required in CI,
skipped without pwsh; PICKCHICK_TEST_PWSH=powershell runs it under Windows PowerShell 5.1) runs the
real wizard functions with every side effect mocked: inspection changes nothing, link, relink,
unlink, failures and resume; Webkassa enable (test and live server), reuse, refusal, rollback,
disable, and no synthetic secret in the output, the journal or a leftover staged file.
"""
import base64
import contextlib
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
WINDOWS = ROOT / 'infra/windows'
KASPI = WINDOWS / 'kaspi-wizard.ps1'
WEBKASSA = WINDOWS / 'webkassa-wizard.ps1'
OPERATOR = WINDOWS / 'enable-webkassa-edge.ps1'
DOC = ROOT / 'docs/operations/owner-kit-kaspi-webkassa.md'
WORKFLOW = ROOT / '.github/workflows/owner-kits.yml'
spec = importlib.util.spec_from_file_location('build_owner_kits', ROOT / 'scripts/build-owner-kits.py')
builder = importlib.util.module_from_spec(spec)
spec.loader.exec_module(builder)
KIT_COMMIT = 'b' * 40


def text(path: Path) -> str:
    return path.read_text(encoding='utf-8-sig')


def function_body(source: str, name: str) -> str:
    match = re.search(r'^function ' + re.escape(name) + r'\b.*?^\}', source, re.S | re.M)
    if not match:
        raise AssertionError(f'function {name} missing')
    return match.group(0)


class EncodingTests(unittest.TestCase):
    def test_wizards_are_utf8_bom_with_lf(self):
        for path in (KASPI, WEBKASSA):
            data = path.read_bytes()
            self.assertTrue(data.startswith(b'\xef\xbb\xbf'), path.name)
            self.assertNotIn(b'\r', data, path.name)
            data.decode('utf-8')

    def test_launchers_and_readme(self):
        for name, wizard in (('PickChick-Kaspi.cmd', b'kaspi-wizard.ps1'), ('PickChick-Webkassa.cmd', b'webkassa-wizard.ps1')):
            command = (WINDOWS / name).read_bytes()
            command.decode('ascii')
            self.assertEqual(command.count(b'\n'), command.count(b'\r\n'), name)
            self.assertIn(b'-Verb RunAs', command)
            self.assertIn(b'%~dp0' + wizard, command)
            self.assertNotIn(b'TestServer', command, 'the owner launcher is always the live server')
        readme = (WINDOWS / 'owner-kit-readme.txt').read_bytes()
        self.assertTrue(readme.startswith(b'\xef\xbb\xbf'))
        self.assertEqual(readme.count(b'\n'), readme.count(b'\r\n'))
        attributes = (ROOT / '.gitattributes').read_text(encoding='utf-8')
        self.assertIn('infra/windows/owner-kit-readme.txt text eol=crlf', attributes)
        self.assertIn('infra/windows/*.cmd text eol=crlf', attributes)

    def test_operator_stays_ascii_lf_and_outside_the_cutover_package(self):
        data = OPERATOR.read_bytes()
        data.decode('ascii')
        self.assertNotIn(b'\r', data)
        package = (ROOT / 'tests/integration/cutover-lan-package.test.mjs').read_text(encoding='utf-8')
        self.assertNotIn('enable-webkassa-edge.ps1', package)


class KaspiWizardTests(unittest.TestCase):
    source = text(KASPI)
    tool = (ROOT / 'scripts/kaspi-terminal-setup.mjs').read_text(encoding='utf-8')

    def test_wraps_the_runtime_owner_tools(self):
        self.assertIn("'scripts\\kaspi-terminal-setup.mjs'", self.source)
        self.assertIn("'scripts\\pos-sales-setup.mjs' @('status')", self.source)
        self.assertIn("('--env-file=' + $Context.ownerEnv)", self.source)
        commands = set(re.findall(r"'scripts\\kaspi-terminal-setup\.mjs' \(?@\('([a-z]+)'", self.source))
        self.assertEqual(commands, {'status', 'probe', 'register', 'unlink'})
        # No own database or terminal logic: the tools own both.
        for needle in ('SELECT', 'kaspi_pos_devices', 'createRequire', '/v2/', ':8080'):
            self.assertNotIn(needle, self.source, needle)
        for path in ('scripts/kaspi-terminal-setup.mjs', 'scripts/pos-sales-setup.mjs'):
            self.assertIn(f"'{path}'", (ROOT / 'scripts/build-windows-edge-runtime.py').read_text(encoding='utf-8'))

    def test_every_tool_code_has_a_russian_hint(self):
        block = re.search(r'const MESSAGES = \{(.*?)\n\};', self.tool, re.S).group(1)
        codes = set(re.findall(r'^\s+([A-Z_]+):', block, re.M))
        self.assertGreaterEqual(len(codes), 12)
        hints = set(re.findall(r"^\s+'([A-Z_]+)'\s+= '", self.source, re.M))
        thrown = set(re.findall(r"throw '([A-Z][A-Z0-9_]+): ", self.source))
        self.assertEqual((codes | thrown | {'TOOL_FAILED', 'WIZARD_NO_ANSWER'}) - hints, set())

    def test_changes_only_after_explicit_questions(self):
        link = function_body(self.source, 'Invoke-KaspiLink')
        ready = link.index("Ask 'На терминале нажато")
        go = link.index("(Ask ('Привязать терминал '")
        self.assertLess(ready, go)
        self.assertLess(go, link.index('Invoke-KaspiUnlinkTool'))
        self.assertLess(go, link.index("@('register'"))
        self.assertLess(link.index("@('probe'"), ready, 'the probe reads only and comes first')
        unlink = function_body(self.source, 'Invoke-KaspiUnlink')
        self.assertLess(unlink.index('Ask ('), unlink.index('Invoke-KaspiUnlinkTool'))
        wizard = function_body(self.source, 'Invoke-KaspiWizard')
        self.assertLess(wizard.index('Get-KaspiState'), wizard.index('Read-Choice'))

    def test_verification_reads_the_link_back(self):
        link = function_body(self.source, 'Invoke-KaspiLink')
        after = link[link.index("@('register'"):]
        self.assertIn('Get-KaspiState $Context', after)
        self.assertIn("'serial_number'", after)
        self.assertIn("'kaspi_terminal_id'", after)


class WebkassaWizardTests(unittest.TestCase):
    source = text(WEBKASSA)

    def test_pins_are_the_shipped_files(self):
        pins = builder.wizard_pins(self.source)
        self.assertEqual(sorted(pins), sorted(builder.WINDOWS_FILES))
        for name, digest in pins.items():
            self.assertEqual(hashlib.sha256((WINDOWS / name).read_bytes()).hexdigest(), digest, name)
        operator = OPERATOR.read_text(encoding='utf-8')
        for name in ('install-native-menu-sync.ps1', 'reviewed-env-bytes.ps1'):
            self.assertIn(pins[name], operator, f'the operator pins the same {name}')

    def test_wraps_the_operator_and_never_writes_the_point_config(self):
        self.assertIn("'enable-webkassa-edge.ps1'", function_body(self.source, 'Invoke-WebkassaOperator'))
        for needle in ('Update-ReviewedEnvBytes', '::Replace(', 'WriteAllBytes', 'Set-Content', 'Out-File',
                       'Stop-Service', 'Start-Service', 'Restart-Service', 'Set-Acl'):
            self.assertNotIn(needle, self.source, needle)
        self.assertEqual(self.source.count("@('-Apply')"), 2)
        for name in ('Invoke-WebkassaEnable', 'Invoke-WebkassaDisable'):
            body = function_body(self.source, name)
            apply = body.index("@('-Apply')")
            self.assertLess(body.index("Ask 'Сейчас на кассах никто не проводит оплату?'"), apply, name)
            self.assertLess(body.index('(Ask \'' + ('Включить' if 'Enable' in name else 'Выключить') + ' автоматические чеки Webkassa сейчас?\')'), apply, name)
            self.assertLess(body.index("Invoke-WebkassaOperator $operatorArgs"), apply, 'inspection first: ' + name)
        self.assertIn("'-Mode', 'Disable'", self.source)

    def test_secrets_are_hidden_and_never_echoed(self):
        secret = function_body(self.source, 'Read-Secret')
        self.assertIn('Read-Host -Prompt $Prompt -AsSecureString', secret)
        self.assertIn("'? ' + $Prompt + ' -> (скрыто)'", secret)
        self.assertIn("if (-not $script:Test) { throw 'CONSOLE_REQUIRED", secret)
        account = function_body(self.source, 'Read-WebkassaAccount')
        self.assertEqual(len(re.findall(r'Read-Secret ', account)), 3)
        self.assertNotIn('Read-Answer \'Ключ', account)
        # No secret variable reaches the screen, the journal or a process argument.
        for line in self.source.splitlines():
            if re.search(r'\b(Say|Add-Log|Write-Host|Write-Output)\b', line) or 'Invoke-WebkassaOperator' in line:
                for name in ('$apiKey', '$login', '$password', '$hidden', '$bytes', '$account.', '$body'):
                    self.assertNotIn(name, line, line)
        self.assertNotIn('ConvertFrom-SecureString', self.source)
        # The staged file lives in a new protected folder and is removed whatever happens.
        stage = function_body(self.source, 'New-WebkassaStage')
        self.assertIn("Join-Path $Context.tools ('webkassa-wizard-'", stage)
        self.assertIn('Set-ProtectedAcl $directory -Directory', stage)
        self.assertIn('} finally { Remove-WebkassaStage }', function_body(self.source, 'Invoke-WebkassaEnable'))
        self.assertIn('} finally { Remove-WebkassaStage }', function_body(self.source, 'Invoke-WebkassaWizard'))

    def test_test_switch_and_non_fiscal_checks(self):
        context = function_body(self.source, 'New-WebkassaContext')
        self.assertIn("if ($script:Test) { 'https://devkkm.webkassa.kz' } else { 'https://kkm.webkassa.kz' }", context)
        ping = function_body(self.source, 'Invoke-WebkassaPing')
        self.assertIn("'/api/v4/Authorize'", ping)
        for fiscal in ('api/v4/check', 'XReport', 'ZReport', 'PrintFormat'):
            self.assertNotIn(fiscal, self.source, fiscal)
        verify = function_body(self.source, 'Test-WebkassaEnabled')
        self.assertIn('-ne 401', verify)
        self.assertIn('Invoke-WebkassaPing', verify)
        self.assertIn('-ne 404', function_body(self.source, 'Invoke-WebkassaDisable'))

    def test_every_code_has_a_russian_hint(self):
        hints = set(re.findall(r"^\s+'([A-Z_]+)'\s+= '", self.source, re.M))
        thrown = set(re.findall(r"throw \(?'([A-Z][A-Z0-9_]+): ", self.source))
        self.assertEqual((thrown | {'WIZARD_FAILED'}) - hints, set())


class BuilderTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.root = Path(self.directory.name)

    def tearDown(self):
        self.directory.cleanup()

    def test_builds_a_pinned_kit(self):
        kit = self.root / 'kit'
        kit_id = builder.build(kit, ROOT, KIT_COMMIT)
        data = (kit / 'owner-kit.json').read_bytes()
        data.decode('ascii')
        self.assertEqual(kit_id, hashlib.sha256(data).hexdigest()[:12])
        manifest = json.loads(data)
        self.assertEqual((manifest['format'], manifest['kitCommit']), (builder.FORMAT, KIT_COMMIT))
        paths = [entry['path'] for entry in manifest['files']]
        self.assertEqual(paths, sorted(list(builder.ROOT_FILES) + ['windows/' + name for name in builder.WINDOWS_FILES]))
        for entry in manifest['files']:
            payload = (kit / entry['path']).read_bytes()
            self.assertEqual((entry['sha256'], entry['bytes']), (hashlib.sha256(payload).hexdigest(), len(payload)))
            source = WINDOWS / entry['path'].replace('windows/', '')
            self.assertEqual(payload, source.read_bytes(), entry['path'])
        self.assertTrue((kit / 'ПРОЧТИ.txt').is_file())

    def test_refuses_a_non_empty_output_and_a_foreign_pin(self):
        (self.root / 'kit').mkdir()
        (self.root / 'kit' / 'old.txt').write_text('x')
        with self.assertRaisesRegex(builder.KitError, 'exists and is not empty'):
            builder.build(self.root / 'kit', ROOT, KIT_COMMIT)
        source = self.root / 'source'
        shutil.copytree(WINDOWS, source / 'infra/windows')
        with (source / 'infra/windows/enable-webkassa-edge.ps1').open('ab') as handle:
            handle.write(b'# changed\n')
        with self.assertRaisesRegex(builder.KitError, 'pins another enable-webkassa-edge.ps1'):
            builder.build(self.root / 'other', source, KIT_COMMIT)
        with self.assertRaisesRegex(builder.KitError, 'full SHA-1'):
            builder.build(self.root / 'third', ROOT, 'abc')

    def test_command_line(self):
        arguments = ['--output', str(self.root / 'cli'), '--kit-commit', KIT_COMMIT, '--allow-dirty']
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(builder.main(arguments), 0)
        self.assertRegex(out.getvalue(), r'^KIT [a-f0-9]{12} ')
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            self.assertEqual(builder.main(arguments), 1)
        self.assertIn('KIT_INVALID: ', err.getvalue())


class WorkflowAndDocTests(unittest.TestCase):
    def test_workflow_builds_and_checks_the_kit(self):
        workflow = WORKFLOW.read_text(encoding='utf-8')
        for needle in ('scripts/build-owner-kits.py', 'tests/operations/test_owner_kits.py', 'runs-on: windows-2022',
                       'PICKCHICK_TEST_PWSH', 'SHA256SUMS.txt', 'pickchick-owner-kits-', 'RESULT code=STATE_UNKNOWN',
                       'contents: read'):
            self.assertIn(needle, workflow, needle)
        for path in ('infra/windows/kaspi-wizard.ps1', 'infra/windows/webkassa-wizard.ps1', 'infra/windows/PickChick-Kaspi.cmd',
                     'infra/windows/PickChick-Webkassa.cmd', 'infra/windows/owner-kit-readme.txt',
                     'infra/windows/enable-webkassa-edge.ps1', 'scripts/build-owner-kits.py'):
            self.assertIn(f"- '{path}'", workflow, path)
        self.assertNotIn('secrets.', workflow)

    def test_runbook_and_status(self):
        doc = DOC.read_text(encoding='utf-8')
        for needle in ('PickChick-Kaspi.cmd', 'PickChick-Webkassa.cmd', 'kaspi-wizard.ps1', 'webkassa-wizard.ps1',
                       'kaspi-terminal-setup.mjs', 'enable-webkassa-edge.ps1', '-TestServer', 'Remote Control',
                       'Защита интеграции', 'Настроить доступ', 'Разрешить', 'scripts/build-owner-kits.py',
                       'tests/operations/test_owner_kits.py', '-Mode Disable'):
            self.assertIn(needle, doc, needle)
        status = (ROOT / 'docs/project-status.md').read_text(encoding='utf-8')
        self.assertIn('owner-kit-kaspi-webkassa.md', status)


# ---------------------------------------------------------------- PowerShell flows (mocked side effects)

LOADER = r'''Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
function Get-SourceAst([string]$Encoded) {
 $source=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Encoded))
 $tokens=$null;$errors=$null
 $ast=[Management.Automation.Language.Parser]::ParseInput($source,[ref]$tokens,[ref]$errors)
 if($errors.Count){throw ($errors|Out-String)}
 return $ast
}
function Get-SourceFunctions([string]$Encoded,[string[]]$Names) {
 $ast=Get-SourceAst $Encoded
 $found=@($ast.FindAll({param($n)$n -is [Management.Automation.Language.FunctionDefinitionAst]},$false)|Where-Object {$Names.Count -eq 0 -or $Names -ccontains $_.Name})
 if($Names.Count -and $found.Count -ne $Names.Count){throw 'Missing function'}
 return (@($found|ForEach-Object {$_.Extent.Text}) -join "`n")
}
function Get-SourceAssignment([string]$Encoded,[string]$Left) {
 $ast=Get-SourceAst $Encoded
 $found=@($ast.EndBlock.Statements|Where-Object {$_ -is [Management.Automation.Language.AssignmentStatementAst] -and $_.Left.Extent.Text -ceq $Left})
 if($found.Count -ne 1){throw ('Missing assignment '+$Left)}
 return $found[0].Extent.Text
}
$script:cases=0
function Check([bool]$Value,[string]$Why){if(-not $Value){throw ('CHECK FAILED: '+$Why)};$script:cases++}
$script:shown=[Collections.Generic.List[string]]::new();$script:everything=[Collections.Generic.List[string]]::new()
function Write-Host { param([Parameter(Position=0)]$Object,$ForegroundColor) $script:shown.Add([string]$Object);$script:everything.Add([string]$Object) }
$script:Queue=[Collections.Generic.Queue[string]]::new()
$script:Scripted=$true;$script:Log=$null;$script:Failed=$false;$script:ResultCode='OK';$NoPause=$true
function Set-Answers([string]$Answers){$script:Queue.Clear();foreach($a in $Answers.Split(',')){$script:Queue.Enqueue($a.Trim())};$script:Failed=$false;$script:ResultCode='OK';$script:shown.Clear()}
'''

KASPI_FLOW = r'''
. ([scriptblock]::Create((Get-SourceFunctions '__WIZARD__' @())))
. ([scriptblock]::Create((Get-SourceAssignment '__WIZARD__' '$script:Hints')))
$script:Unlinked=$null
$D1='11111111-1111-4111-8111-111111111111';$D2='22222222-2222-4222-8222-222222222222'
$script:calls=[Collections.Generic.List[string]]::new()
$script:linked=@{}
function New-Device([string]$Id,[string]$Ip,[string]$Transport,[int]$Open=0){[pscustomobject]@{terminal_id=$Id;host=$Ip;transport=$Transport;integration_name='PickChick-Kassa1';kaspi_terminal_id='30001234';serial_number='ND310344850';token_expires_at='2026-12-08T00:00:00.000Z';created_at='2026-12-07T00:00:00.000Z';open_attempts=$Open;attention_attempts=0}}
function Get-KaspiApp($Context){$Context.app='C:\Program Files\PickChick\Edge\edge-1234567\app'}
function Test-EdgeReady($Context){return $true}
function Ok($Json){return [pscustomobject]@{code=0;json=$Json}}
function Refused([string]$Code){return [pscustomobject]@{code=1;json=[pscustomobject]@{event='kaspi_terminal_setup_refused';code=$Code}}}
function Invoke-KaspiNode($Context,[string]$Script,[string[]]$ToolArgs) {
 $script:calls.Add(($Script -replace '^scripts\\','')+' '+($ToolArgs -join ' '))
 if($Script -ceq 'scripts\pos-sales-setup.mjs'){return (Ok ([pscustomobject]@{event='pos_sales_status';view=[pscustomobject]@{cash_desks=@($script:desks|ForEach-Object {[pscustomobject]$_})}}))}
 Check ($Script -ceq 'scripts\kaspi-terminal-setup.mjs') 'Only the two runtime tools run'
 switch($ToolArgs[0]){
  'status' {return (Ok ([pscustomobject]@{event='kaspi_terminal_status';devices=@($script:linked.Values)}))}
  'probe' {return $script:probe}
  'unlink' {if(-not $script:linked.ContainsKey($ToolArgs[2])){return (Refused 'NOT_LINKED')};$script:linked.Remove($ToolArgs[2]);return (Ok ([pscustomobject]@{unlinked=$true}))}
  'register' {
   if($script:registerCode){return (Refused $script:registerCode)}
   if($script:linked.ContainsKey($ToolArgs[2])){return (Refused 'ALREADY_LINKED')}
   $transport='https';if($ToolArgs -ccontains '--transport'){$transport='http'}
   $d=New-Device $ToolArgs[2] $ToolArgs[4] $transport;$d.serial_number=$script:registerSerial;$script:linked[$ToolArgs[2]]=$d
   return (Ok ([pscustomobject]@{linked=$true}))
  }
 }
 throw 'unexpected tool call'
}
$httpProbe=Ok ([pscustomobject]@{host='192.168.1.50';transport='http';kaspi_terminal_id='30001234';serial_number='ND310344850'})
$fingerprint='ab'*32
$httpsProbe=Ok ([pscustomobject]@{host='192.168.1.60';transport='https';certificate_sha256=$fingerprint})
function Run([string]$Answers) {
 Set-Answers $Answers
 $script:calls.Clear();$script:Unlinked=$null
 Invoke-KaspiWizard
 return (@($script:calls|Where-Object {$_ -notmatch ' status$'}) -join '|')
}
function Reset {$script:linked=@{};$script:desks=@(@{terminal_id=$D2;desk_number=2},@{terminal_id=$D1;desk_number=1});$script:probe=$httpProbe;$script:registerCode='';$script:registerSerial='ND310344850'}
$register1="kaspi-terminal-setup.mjs register --terminal $D1 --host 192.168.1.50 --transport http --name PickChick-Kassa1"

Reset;$c=Run '0'
Check ($c -ceq '' -and -not $script:Failed) 'Inspection and «0» run only the two status calls'
Check (@($script:shown|Where-Object {$_ -like '*1) Касса 1*'}).Count -eq 1 -and @($script:shown|Where-Object {$_ -like '*2) Касса 2*'}).Count -eq 1) 'Desks listed by number'

Reset;$c=Run '1,1,192.168.1.50,да,да,да'
Check ($c -ceq ('kaspi-terminal-setup.mjs probe --host 192.168.1.50|'+$register1) -and -not $script:Failed) ('Link over http: probe, then register ('+$c+')')
Check ($script:linked.ContainsKey($D1) -and $script:linked[$D1].host -ceq '192.168.1.50') 'Desk 1 linked'

Reset;$c=Run '1,1,8.8.8.8'
Check ($c -ceq '' -and $script:ResultCode -ceq 'ADDRESS_INVALID') 'A public address is refused before the probe'
Reset;$c=Run '1,2,192.168.1.50,да,да,нет'
Check ($c -ceq 'kaspi-terminal-setup.mjs probe --host 192.168.1.50' -and -not $script:Failed -and $script:linked.Count -eq 0) '«нет» at the last question changes nothing'
Reset;$c=Run '1,1,192.168.1.50,да,нет'
Check ($c -ceq 'kaspi-terminal-setup.mjs probe --host 192.168.1.50' -and $script:linked.Count -eq 0) 'Not prepared on the terminal: nothing changes'
Reset;$c=Run '1,1,192.168.1.50,нет'
Check ($script:ResultCode -ceq 'SERIAL_MISMATCH' -and $script:linked.Count -eq 0 -and $c -notmatch 'register') 'Serial not confirmed: nothing changes'

Reset;$script:linked[$D1]=New-Device $D1 '192.168.1.40' 'http'
$c=Run '1,1,192.168.1.50,да,да,да'
Check ($c -ceq ('kaspi-terminal-setup.mjs probe --host 192.168.1.50|kaspi-terminal-setup.mjs unlink --terminal '+$D1+'|'+$register1) -and -not $script:Failed) ('Relink: unlink, then register ('+$c+')')
Check ($script:linked[$D1].host -ceq '192.168.1.50') 'Relinked to the new address'

Reset;$script:linked[$D1]=New-Device $D1 '192.168.1.40' 'http';$script:registerCode='REGISTER_REFUSED'
$c=Run '1,1,192.168.1.50,да,да,да'
Check ($script:ResultCode -ceq 'REGISTER_REFUSED' -and $null -ne $script:Unlinked -and -not $script:linked.ContainsKey($D1)) 'Register refused after unlink: reported, desk left in manual mode'
Check (@($script:shown|Where-Object {$_ -like '*без терминала*'}).Count -ge 1) 'Owner is told the desk is manual now'
$script:registerCode='';$c=Run '1,1,192.168.1.50,да,да,да'
Check (-not $script:Failed -and $script:linked.ContainsKey($D1) -and $c -notmatch 'unlink') 'Second run resumes from the unlinked desk'

Reset;$script:linked[$D1]=New-Device $D1 '192.168.1.40' 'http' 1
$c=Run '1,1'
Check ($script:ResultCode -ceq 'OPEN_ATTEMPTS' -and $c -ceq '') 'Unfinished payment: nothing is probed or changed'

Reset;$script:linked[$D2]=New-Device $D2 '192.168.1.41' 'http'
$c=Run '2,2,нет'
Check ($c -ceq '' -and $script:linked.ContainsKey($D2)) 'Unlink declined: nothing changes'
$c=Run '2,2,да'
Check ($c -ceq ('kaspi-terminal-setup.mjs unlink --terminal '+$D2) -and -not $script:linked.ContainsKey($D2) -and -not $script:Failed) 'Unlink (rollback) runs the tool and reads back'
$c=Run '2,2'
Check ($c -ceq '' -and -not $script:Failed) 'Unlink of an unlinked desk changes nothing'

Reset;$script:probe=$httpsProbe
$c=Run '1,1,192.168.1.60,да,да,нет'
Check ($c -ceq ('kaspi-terminal-setup.mjs probe --host 192.168.1.60|kaspi-terminal-setup.mjs register --terminal '+$D1+' --host 192.168.1.60 --certificate-sha256 '+$fingerprint+' --name PickChick-Kassa1|kaspi-terminal-setup.mjs unlink --terminal '+$D1)) ('https: pinned register, serial not confirmed, unlinked again ('+$c+')')
Check ($script:ResultCode -ceq 'SERIAL_MISMATCH' -and $script:linked.Count -eq 0) 'https serial mismatch leaves no link'
Reset;$script:probe=$httpsProbe;$c=Run '1,1,192.168.1.60,да,да,да'
Check (-not $script:Failed -and $script:linked[$D1].transport -ceq 'https') 'https link confirmed'

Reset;$script:registerSerial=$null
$c=Run '1,1,192.168.1.50,да,да,да'
Check ($script:ResultCode -ceq 'VERIFY_FAILED' -and $script:linked.Count -eq 0 -and $c -match 'unlink') 'No answer with the new token: unlinked, VERIFY_FAILED'

Reset;$script:desks=@(@{terminal_id=$D1;desk_number=1})
$c=Run '1,192.168.1.50,да,да,да'
Check (-not $script:Failed -and $script:linked.ContainsKey($D1)) 'One desk: no desk question'
Reset;$script:desks=@()
$c=Run '1'
Check ($script:ResultCode -ceq 'NO_DESKS') 'No cash desk: stop'
Reset;$script:probe=Refused 'UNREACHABLE'
$c=Run '1,1,192.168.1.50'
Check ($script:ResultCode -ceq 'UNREACHABLE' -and $c -ceq 'kaspi-terminal-setup.mjs probe --host 192.168.1.50') 'Unreachable terminal: stop after the probe'
Reset;$c=Run '1'
Check ($script:ResultCode -ceq 'WIZARD_NO_ANSWER') 'Scripted run without enough answers stops'

foreach($ok in @('10.0.0.1','172.16.5.5','172.31.255.254','192.168.2.66')){Check (Test-KaspiAddress $ok) ('Private address '+$ok)}
foreach($bad in @('172.32.0.1','192.169.1.1','256.1.1.1','01.2.3.4','192.168.1','8.8.8.8','192.168.1.50 ','')){Check (-not (Test-KaspiAddress $bad)) ('Refused address '+$bad)}
Write-Output ("$script:cases kaspi wizard checks passed")
'''

WEBKASSA_FLOW = r'''
. ([scriptblock]::Create((Get-SourceFunctions '__WIZARD__' @())))
. ([scriptblock]::Create((Get-SourceFunctions '__OPERATOR__' @('Assert-WebkassaAccount','Get-WebkassaBytesHash'))))
. ([scriptblock]::Create((Get-SourceAssignment '__WIZARD__' '$script:Hints')))
. ([scriptblock]::Create((Get-SourceAssignment '__WIZARD__' '$script:Pins')))
$script:Stage=$null;$script:SecretInput=$null;$script:Test=$true
function Set-ProtectedAcl {param([Parameter(Position=0)]$Path,[switch]$Directory,[switch]$ServiceRead) if($Directory -and -not (Test-Path -LiteralPath $Path)){$null=New-Item -ItemType Directory -Path $Path}}
function Assert-Acl {param([Parameter(Position=0)]$Path,[switch]$Foundation,[switch]$ServiceRead,[switch]$InheritedAllowed)}
function Assert-NtfsPath {param($Path)}
function Start-Sleep {param($Seconds)}
$root=Join-Path ([IO.Path]::GetTempPath()) ('owner-webkassa-'+[guid]::NewGuid().ToString('N'))
$null=[IO.Directory]::CreateDirectory($root)
$ctx=New-WebkassaContext $root
$null=[IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($ctx.edgeEnv))
$null=[IO.Directory]::CreateDirectory($ctx.tools)
$script:Log=Join-Path $root 'wizard.log'
$secretLines="synthetic-secret-key-1`nsynthetic-secret@example.test`nsynthetic-secret-pass`n"
function Set-Key($Value){
 $t="APP_ENV=local`r`nEDGE_BRANCH_ID=7a6f6d98-395d-4462-b5e4-b0364a4a8ec1`r`n"
 if($null -ne $Value){$t+='EDGE_WEBKASSA_ACCOUNT_FILE='+$Value+"`r`n"}
 [IO.File]::WriteAllBytes($ctx.edgeEnv,[Text.Encoding]::UTF8.GetBytes($t))
}
function Get-Key {return (Get-EnvValue ([IO.File]::ReadAllBytes($ctx.edgeEnv)) 'EDGE_WEBKASSA_ACCOUNT_FILE')}
function Write-Account([string]$Base){
 $a=[ordered]@{baseUrl=$Base;apiKey='synthetic-secret-old';login='synthetic-secret-old@example.test';password='synthetic-secret-oldpass';cashboxUniqueNumber='SWK00036966'}
 [IO.File]::WriteAllBytes($ctx.target,[Text.Encoding]::UTF8.GetBytes(($a|ConvertTo-Json -Compress)))
}
function Get-EdgeStatus([string]$Url){
 if($Url -ceq $ctx.health){return 200}
 if($Url -ceq $ctx.route){if(Get-Key){return 401};return 404}
 throw 'unexpected url'
}
$script:pings=[Collections.Generic.List[string]]::new();$script:pingKinds=[Collections.Generic.Queue[string]]::new()
function Invoke-WebkassaPing([string]$BaseUrl,$ApiKey,$Login,$Password){
 $script:pings.Add($BaseUrl+' '+(ConvertFrom-Secret $Login)+' '+(ConvertFrom-Secret $ApiKey).Length)
 $kind='ok';if($script:pingKinds.Count){$kind=$script:pingKinds.Dequeue()}
 return [pscustomobject]@{kind=$kind;status=200;codes=@(if($kind -ceq 'refused'){1})}
}
$script:ops=[Collections.Generic.List[string]]::new();$script:operatorFail=$false;$script:staged=$null
function Invoke-WebkassaOperator([string[]]$ToolArgs){
 $a=@($ToolArgs);$mode=$a[[Array]::IndexOf($a,'-Mode')+1];$apply=$a -ccontains '-Apply'
 $expected=$a[[Array]::IndexOf($a,'-ExpectedEdgeEnvSha256')+1]
 Check ($expected -ceq (Get-WebkassaBytesHash ([IO.File]::ReadAllBytes($ctx.edgeEnv)))) 'The operator gets the hash of the current edge.env'
 $i=[Array]::IndexOf($a,'-AccountFile');$bytes=$null
 if($i -ge 0){
  $path=$a[$i+1];Check ((Test-Path -LiteralPath $path) -and $path.StartsWith((Join-Path $ctx.tools 'webkassa-wizard-'))) 'Staged file in a new EdgeTools folder while the operator runs'
  $bytes=[IO.File]::ReadAllBytes($path);$script:staged=[Text.Encoding]::UTF8.GetString($bytes);$a[$i+1]='STAGED'
 }
 $script:ops.Add((($a -join ' ') -replace '[a-f0-9]{64}','SHA'))
 if($apply -and $script:operatorFail){return [pscustomobject]@{ok=$false;json=$null;detail='Webkassa activation did not complete; inspect the retained attempt before another command.'}}
 $account=$null
 if($mode -ceq 'Enable'){if($null -eq $bytes){$bytes=[IO.File]::ReadAllBytes($ctx.target)};$account=Assert-WebkassaAccount $bytes}
 if(-not $apply){return [pscustomobject]@{ok=$true;json=[pscustomobject]@{format='pickchick-webkassa-edge-plan-v1';mode=$mode;account=$account};detail=''}}
 if($mode -ceq 'Enable'){if($i -ge 0){[IO.File]::WriteAllBytes($ctx.target,$bytes)};Set-Key $ctx.target}else{Set-Key ''}
 return [pscustomobject]@{ok=$true;json=[pscustomobject]@{format='pickchick-webkassa-edge-ready-v1';mode=$mode;account=$account};detail=''}
}
function Reset($Key,[string]$File){
 Set-Key $Key;if(Test-Path -LiteralPath $ctx.target){Remove-Item -LiteralPath $ctx.target -Force}
 if($File){Write-Account $File}
 $script:ops.Clear();$script:pings.Clear();$script:pingKinds.Clear();$script:operatorFail=$false;$script:staged=$null
 $script:SecretInput=[IO.StringReader]::new($secretLines+$secretLines+$secretLines)
}
function Run([string]$Answers){Set-Answers $Answers;Invoke-WebkassaWizard $root;return ($script:ops -join '|')}
function Left {return @(Get-ChildItem -LiteralPath $ctx.tools -Force).Count}
function Target {if(Test-Path -LiteralPath $ctx.target){return ([IO.File]::ReadAllText($ctx.target)|ConvertFrom-Json)};return $null}
$enableArgs='-Mode Enable -ExpectedEdgeEnvSha256 SHA'
try{
 Reset $null '';$o=Run '0'
 Check ($o -ceq '' -and -not $script:Failed -and $script:pings.Count -eq 0) 'Inspection and «0» change nothing and contact nobody'

 Reset $null '';$o=Run '1,SWK00036966,,да,да,да'
 Check ($o -ceq ($enableArgs+' -AccountFile STAGED|'+$enableArgs+' -AccountFile STAGED -Apply') -and -not $script:Failed) ('Fresh enable: plan, then apply ('+$o+')')
 $t=Target
 Check ($t.baseUrl -ceq 'https://devkkm.webkassa.kz' -and $t.cashboxUniqueNumber -ceq 'SWK00036966' -and $t.apiKey -ceq 'synthetic-secret-key-1' -and $t.login -ceq 'synthetic-secret@example.test' -and $t.password -ceq 'synthetic-secret-pass') 'Typed values reach only the operator file'
 Check (-not ($t.PSObject.Properties.Name -ccontains 'kioskCashboxUniqueNumber')) 'No kiosk cashbox without an answer'
 Check ((Get-Key) -ceq $ctx.target) 'Enabled by the operator'
 Check ($script:pings.Count -eq 2 -and @($script:pings|Where-Object {$_ -notlike 'https://devkkm.webkassa.kz *'}).Count -eq 0) 'Test server: two non-fiscal sign-ins (typed, then the placed file)'
 Check ((Left) -eq 0) 'Staged folder removed after success'

 Reset $null '';$o=Run '1,swk00036966,SWK00036967,да,да,да'
 $t=Target
 Check (-not $script:Failed -and $t.cashboxUniqueNumber -ceq 'SWK00036966' -and $t.kioskCashboxUniqueNumber -ceq 'SWK00036967') 'Second cashbox becomes the kiosk cashbox'
 Reset $null '';$o=Run '1,SWK00036966,SWK00036966'
 Check ($script:ResultCode -ceq 'CASHBOX_INVALID' -and $o -ceq '') 'Equal cashboxes refused'
 Reset $null '';$o=Run '1,SWK00036966,,нет'
 Check ($o -ceq '' -and -not $script:Failed -and $script:pings.Count -eq 0) 'Cashbox not confirmed: nothing typed, nothing changed'

 Reset $null '';foreach($k in 1..3){$script:pingKinds.Enqueue('refused')}
 $o=Run '1,SWK00036966,,да,да,да'
 Check ($script:ResultCode -ceq 'WEBKASSA_REFUSED' -and $o -ceq '' -and $script:pings.Count -eq 3 -and $null -eq (Target) -and (Left) -eq 0) 'Refused three times: nothing staged or changed'
 Reset $null '';$script:pingKinds.Enqueue('refused')
 $o=Run '1,SWK00036966,,да,да,да,да'
 Check (-not $script:Failed -and $script:pings.Count -eq 3 -and (Get-Key) -ceq $ctx.target) 'Second attempt after a wrong password enables'
 Reset $null '';$script:pingKinds.Enqueue('unreachable')
 $o=Run '1,SWK00036966,,да'
 Check ($script:ResultCode -ceq 'WEBKASSA_UNREACHABLE' -and $o -ceq '') 'No connection to Webkassa: nothing changed'

 Reset $null '';$o=Run '1,SWK00036966,,да,да,нет'
 Check ($o -ceq ($enableArgs+' -AccountFile STAGED') -and -not $script:Failed -and $null -eq (Target) -and (Left) -eq 0 -and -not (Get-Key)) '«нет» after the plan: staged file removed, nothing changed'

 Reset $null '';$script:operatorFail=$true;$o=Run '1,SWK00036966,,да,да,да'
 Check ($script:ResultCode -ceq 'APPLY_FAILED' -and (Left) -eq 0) 'Apply failure reported, staged folder removed'

 Reset '' 'https://devkkm.webkassa.kz';$o=Run '1,да,да,да'
 Check ($o -ceq ($enableArgs+'|'+$enableArgs+' -Apply') -and -not $script:Failed -and $script:pings.Count -eq 1) 'Resume: the key left on the server is reused without typing'
 Check ($script:SecretInput.ReadLine() -ceq 'synthetic-secret-key-1') 'No secret was read for a reuse'

 Reset $null 'https://devkkm.webkassa.kz';$o=Run '1,нет,нет'
 Check ($o -ceq '' -and $null -ne (Target)) 'Reuse and replacement declined: the old key stays'
 Reset $null 'https://devkkm.webkassa.kz';$o=Run '1,нет,да,SWK00036967,,да,да,да'
 Check (-not $script:Failed -and (Target).cashboxUniqueNumber -ceq 'SWK00036967' -and (Target).apiKey -ceq 'synthetic-secret-key-1') 'Old key removed and replaced by the typed one'

 Reset $ctx.target 'https://devkkm.webkassa.kz';$o=Run '1'
 Check ($o -ceq '' -and -not $script:Failed -and $script:pings.Count -eq 1) 'Already enabled: only verified'

 Reset $ctx.target 'https://devkkm.webkassa.kz';$o=Run '2,да,да,нет'
 Check ($o -ceq ('-Mode Disable -ExpectedEdgeEnvSha256 SHA|-Mode Disable -ExpectedEdgeEnvSha256 SHA -Apply') -and -not $script:Failed) ('Disable (rollback): plan, then apply ('+$o+')')
 Check ((Get-Key) -ceq '' -and $null -ne (Target)) 'Disabled, key file kept on request'
 $script:ops.Clear();$o=Run '2,да'
 Check ($o -ceq '' -and $null -eq (Target) -and -not $script:Failed) 'Disabled point: the old key is removed on request'
 Reset $ctx.target 'https://devkkm.webkassa.kz';$o=Run '2,да,нет'
 Check ($o -ceq '-Mode Disable -ExpectedEdgeEnvSha256 SHA' -and (Get-Key) -ceq $ctx.target) 'Disable declined: nothing changed'

 Reset ($root+'\other.json') '';$o=Run '1'
 Check ($script:ResultCode -ceq 'STATE_FOREIGN' -and $o -ceq '') 'Another account file in edge.env: not touched'
 Remove-Item -LiteralPath $ctx.edgeEnv -Force;$o=Run '1'
 Check ($script:ResultCode -ceq 'STATE_UNKNOWN') 'No edge.env: not a point server'

 # Live server.
 $script:Test=$false
 Reset $null 'https://devkkm.webkassa.kz';$o=Run '1,нет'
 Check ($o -ceq '' -and $null -ne (Target)) 'Live: a test key is never reused; declining its removal changes nothing'
 Reset $null '';$o=Run '1,SWK00036966,,да'
 Check ($script:ResultCode -ceq 'CONSOLE_REQUIRED' -and $o -ceq '' -and $null -eq (Target)) 'Live: secrets only from the console'
 Reset $ctx.target 'https://devkkm.webkassa.kz';$o=Run '1'
 Check ($script:ResultCode -ceq 'MODE_MISMATCH') 'Live: a point enabled on the test server is reported'
 function Read-Secret([string]$Prompt){Add-Log ('? '+$Prompt+' -> (скрыто)');return (ConvertTo-Secret ('synthetic-secret-live-'+$Prompt.Length))}
 Reset $null '';$o=Run '1,SWK00012345,,да,да,да'
 Check (-not $script:Failed -and (Target).baseUrl -ceq 'https://kkm.webkassa.kz' -and @($script:pings|Where-Object {$_ -notlike 'https://kkm.webkassa.kz *'}).Count -eq 0) 'Live: kkm.webkassa.kz only'

 $all=(($script:everything -join "`n")+"`n"+[IO.File]::ReadAllText($script:Log))
 Check (-not ($all -match 'synthetic-secret')) 'No secret on screen or in the journal'
 Check ($all -match '\(скрыто\)') 'The journal marks hidden answers'
 Check ((Left) -eq 0) 'No staged folder left'

 $script:Windows='__WINDOWS__';Test-WebkassaKit;Check $true 'The repository files match the pins'
 $copy=Join-Path $root 'kitcopy';$null=New-Item -ItemType Directory -Path $copy
 foreach($n in $script:Pins.Keys){Copy-Item -LiteralPath (Join-Path '__WINDOWS__' $n) -Destination (Join-Path $copy $n)}
 Add-Content -LiteralPath (Join-Path $copy 'enable-webkassa-edge.ps1') -Value '# changed'
 $script:Windows=$copy;$m=$null;try{Test-WebkassaKit}catch{$m=$_.Exception.Message}
 Check ($null -ne $m -and $m.StartsWith('KIT_INVALID:')) 'A changed operator is refused'
}finally{Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue}
Write-Output ("$script:cases webkassa wizard checks passed")
'''


def encoded(path: Path) -> str:
    return base64.b64encode(path.read_bytes().removeprefix(b'\xef\xbb\xbf')).decode('ascii')


def kaspi_script() -> str:
    return LOADER + KASPI_FLOW.replace('__WIZARD__', encoded(KASPI))


def webkassa_script() -> str:
    return (LOADER + WEBKASSA_FLOW.replace('__WIZARD__', encoded(WEBKASSA)).replace('__OPERATOR__', encoded(OPERATOR))
            .replace('__WINDOWS__', str(WINDOWS).replace("'", "''")))


class PowerShellFlowTests(unittest.TestCase):
    def run_flow(self, script: str, marker: str):
        exe = os.environ.get('PICKCHICK_TEST_PWSH') or shutil.which('pwsh')
        if not exe:
            if os.environ.get('CI'):
                self.fail('PowerShell required in CI for the owner kit checks')
            self.skipTest('PowerShell absent')
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'flow.ps1'
            # With BOM: Windows PowerShell 5.1 reads the Russian answers correctly.
            path.write_text(script, encoding='utf-8-sig')
            result = subprocess.run([exe, '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', str(path)],
                                    capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=300)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn(marker, result.stdout)
        self.assertNotIn('synthetic-secret', result.stdout + result.stderr)

    def test_kaspi_wizard_flows(self):
        self.run_flow(kaspi_script(), 'kaspi wizard checks passed')

    def test_webkassa_wizard_flows(self):
        self.run_flow(webkassa_script(), 'webkassa wizard checks passed')


if __name__ == '__main__':
    import sys
    if sys.argv[1:2] == ['--emit-powershell'] and len(sys.argv) == 3:
        # python3 tests/operations/test_owner_kits.py --emit-powershell kaspi|webkassa
        print(kaspi_script() if sys.argv[2] == 'kaspi' else webkassa_script())
    else:
        unittest.main()
