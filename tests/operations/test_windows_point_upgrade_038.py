"""The owner's «Обновить сервер точки» kit: infra/windows/upgrade-point-server.ps1 (orchestrator),
upgrade-wizard.ps1, PickChick-Obnovlenie.cmd and scripts/build-point-upgrade-kit.py
(docs/operations/point-server-upgrade-038.md).

Static checks keep the orchestrator equal to the reviewed per-step tools, heads and runbooks; the
builder runs on fixture archives; the PowerShell part (required in CI, skipped without pwsh) runs
the real orchestrator functions on a built kit with every side effect mocked: chain from each start
schema, inspection changes nothing, stop at the first failure with the right recovery and last
backup, and a second run continues from the schema actually installed. Never touches a service, a
database or a device.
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
import sys
import tempfile
import unittest
import zipfile

ROOT = Path(__file__).resolve().parents[2]
WINDOWS = ROOT / 'infra/windows'
SOURCE = WINDOWS / 'upgrade-point-server.ps1'
WIZARD = WINDOWS / 'upgrade-wizard.ps1'
COMMAND = WINDOWS / 'PickChick-Obnovlenie.cmd'
README = WINDOWS / 'upgrade-kit-readme.txt'
DOC = ROOT / 'docs/operations/point-server-upgrade-038.md'
spec = importlib.util.spec_from_file_location('build_point_upgrade_kit', ROOT / 'scripts/build-point-upgrade-kit.py')
builder = importlib.util.module_from_spec(spec)
spec.loader.exec_module(builder)
LEDGER = json.loads((WINDOWS / 'native-edge-backup-ledger.json').read_text(encoding='utf-8'))
COMMITS = {n: hashlib.sha1(f'pickchick runtime step {n}'.encode()).hexdigest() for n in range(32, 39)}
KIT_COMMIT = 'a' * 40


def text(path: Path) -> str:
    return path.read_text(encoding='utf-8-sig')


def ps_list(name: str, source: str) -> list:
    match = re.search(r'(?<![\w$])' + name + r'=@\(([^)]*)\)', source)
    return re.findall(r"'([^']+)'", match.group(1))


def runtime_zip(schema: int, commit: str, count=None, tool=True, checksum_at=None) -> bytes:
    """A runtime archive as scripts/build-windows-edge-runtime.py lays out its manifest."""
    rows = LEDGER[:schema if count is None else count]
    files = [{'path': 'db/edge/migrations/' + row['version'], 'sha256': row['checksum'], 'bytes': 100} for row in rows]
    if checksum_at is not None:
        files[checksum_at]['sha256'] = '0' * 64
    if tool:
        files.append({'path': 'infra/windows/' + builder.STEP_TOOLS[schema], 'sha256': '1' * 64, 'bytes': 100})
    files.append({'path': 'infra/windows/native-edge-backup-ledger.json', 'sha256': '2' * 64, 'bytes': 100})
    files.append({'path': 'app/main.mjs', 'sha256': '3' * 64, 'bytes': 100})
    manifest = {'format': 'pickchick-edge-runtime-v1', 'target': 'windows-x64', 'sourceCommit': commit, 'files': files}
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, 'w', zipfile.ZIP_DEFLATED) as archive:
        archive.writestr('runtime-manifest.json', json.dumps(manifest))
        archive.writestr('app/main.mjs', '// fixture\n')
    return buffer.getvalue()


def ci_proof(commit: str, drop=None, fail=None, **run) -> dict:
    jobs = [{'name': name, 'status': 'completed', 'conclusion': 'failure' if name == fail else 'success', 'head_sha': commit}
            for name in builder.CI_JOBS if name != drop]
    head = {'head_sha': commit, 'status': 'completed', 'conclusion': 'success',
            'head_repository': {'full_name': 'xaaknazar/pickchick'}, 'path': '.github/workflows/ci.yml'}
    head.update(run)
    return {'run': head, 'jobs': {'total_count': len(jobs), 'jobs': jobs}}


def fixture_steps(directory: Path, schemas, archives=None, proofs=None) -> list:
    steps = []
    for schema in schemas:
        commit = COMMITS[schema]
        archive = directory / f'runtime-{schema}.zip'
        proof = directory / f'ci-{schema}.json'
        archive.write_bytes((archives or {}).get(schema) or runtime_zip(schema, commit))
        proof.write_text(json.dumps((proofs or {}).get(schema) or ci_proof(commit)))
        steps.append((schema, commit, str(archive), str(proof)))
    return steps


def build_kit(output: Path, schemas, scratch: Path, **fixtures) -> str:
    scratch.mkdir(parents=True, exist_ok=True)
    return builder.build(output, fixture_steps(scratch, schemas, **fixtures), ROOT, KIT_COMMIT)


def kit_variant(base: Path, target: Path, mutate, rehash=True) -> Path:
    """A copy of a built kit with one defect; hashes are recomputed unless the defect is tampering."""
    shutil.copytree(base, target)
    manifest = json.loads((target / 'upgrade-kit.json').read_text())
    mutate(target, manifest)
    if rehash:
        for entry in manifest['files']:
            path = target / entry['path']
            if '..' not in entry['path'] and path.is_file():
                data = path.read_bytes()
                entry['sha256'] = hashlib.sha256(data).hexdigest()
                entry['bytes'] = len(data)
        hashes = {entry['path']: entry['sha256'] for entry in manifest['files']}
        for step in manifest['steps']:
            step['archiveSha256'] = hashes.get(step['archive'], step['archiveSha256'])
    (target / 'upgrade-kit.json').write_text(json.dumps(manifest, indent=1) + '\n')
    return target


def step_of(manifest: dict, schema: int) -> dict:
    return next(step for step in manifest['steps'] if step['schema'] == schema)


def replace_archive(schema: int, data: bytes):
    def mutate(root: Path, manifest: dict):
        (root / step_of(manifest, schema)['archive']).write_bytes(data)
    return mutate


def make_variants(base: Path, directory: Path) -> dict:
    def tampered(root, manifest):
        path = root / step_of(manifest, 37)['archive']
        path.write_bytes(path.read_bytes() + b'\0')

    def missing_head(root, manifest):
        manifest['files'] = [entry for entry in manifest['files'] if entry['path'] != 'windows/update-runtime-head-037.ps1']

    def gap(root, manifest):
        manifest['steps'] = [step for step in manifest['steps'] if step['schema'] != 36]

    def no_038(root, manifest):
        manifest['steps'] = [step for step in manifest['steps'] if step['schema'] != 38]

    def foreign_archive(root, manifest):
        step_of(manifest, 37)['sourceCommit'] = 'f' * 40

    def duplicate_commit(root, manifest):
        step_of(manifest, 37)['sourceCommit'] = step_of(manifest, 38)['sourceCommit']

    def bad_ci(root, manifest):
        (root / step_of(manifest, 36)['ciProof']).write_text(json.dumps(ci_proof(COMMITS[36], fail=builder.CI_JOBS[3])))

    def short_ci(root, manifest):
        (root / step_of(manifest, 36)['ciProof']).write_text(json.dumps(ci_proof(COMMITS[36], drop=builder.CI_JOBS[0])))

    def traversal(root, manifest):
        manifest['files'].append({'path': '../outside.txt', 'sha256': '0' * 64, 'bytes': 1})

    def foreign_format(root, manifest):
        manifest['format'] = 'pickchick-point-upgrade-kit-v0'

    def changed_wizard(root, manifest):
        (root / 'upgrade-wizard.ps1').write_bytes(b'# changed\n')

    mutations = {
        'tampered': (tampered, False),
        'changed-wizard': (changed_wizard, False),
        'missing-head': (missing_head, True),
        'gap': (gap, True),
        'no-038': (no_038, True),
        'foreign-archive': (foreign_archive, True),
        'duplicate-commit': (duplicate_commit, True),
        'wrong-count': (replace_archive(37, runtime_zip(37, COMMITS[37], count=36)), True),
        'checksum': (replace_archive(37, runtime_zip(37, COMMITS[37], checksum_at=20)), True),
        'no-tool': (replace_archive(37, runtime_zip(37, COMMITS[37], tool=False)), True),
        'bad-ci': (bad_ci, True),
        'short-ci': (short_ci, True),
        'traversal': (traversal, True),
        'format': (foreign_format, True),
    }
    return {name: kit_variant(base, directory / name, mutate, rehash) for name, (mutate, rehash) in mutations.items()}


# ---------------------------------------------------------------- PowerShell flow (mocked side effects)

POWERSHELL = r'''Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
function Get-SourceFunctions([string]$Encoded,[string[]]$Names) {
 $text=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Encoded))
 $tokens=$null;$errors=$null
 $ast=[Management.Automation.Language.Parser]::ParseInput($text,[ref]$tokens,[ref]$errors)
 if($errors.Count){throw ($errors|Out-String)}
 $found=@($ast.FindAll({param($n)$n -is [Management.Automation.Language.FunctionDefinitionAst]},$false)|Where-Object {$Names.Count -eq 0 -or $Names -ccontains $_.Name})
 if($Names.Count -and $found.Count -ne $Names.Count){throw 'Missing function'}
 return (@($found|ForEach-Object {$_.Extent.Text}) -join "`n")
}
# The real orchestrator functions, then the real CI check of the heads.
. ([scriptblock]::Create((Get-SourceFunctions '__ORCHESTRATOR__' @())))
. ([scriptblock]::Create((Get-SourceFunctions '__MENU__' @('Assert-UnifiedCi'))))

$script:cases=0
function Check([bool]$Value,[string]$Why){if(-not $Value){throw ('CHECK FAILED: '+$Why)};$script:cases++}
function Rejects([scriptblock]$Run,[string]$Code,[string]$Why) {
 $message=$null
 try{$null=& $Run}catch{$message=[string]$_.Exception.Message}
 Check ($null -ne $message -and $message.StartsWith($Code+':',[StringComparison]::Ordinal)) ($Why+' (got: '+$message+')')
}
function Joined($Items){return (@($Items|ForEach-Object {[string]$_}) -join '|')}

$ledger=@(Read-UpgradeLedgerFile '__LEDGER__')
$script:fullRoot='__KIT__'
$script:shortRoot='__SHORT__'
$script:fullKit=Read-UpgradeKit $script:fullRoot
$variants=@{
__VARIANTS__
}

# ---------------------------------------------------------------- the kit
Check ($script:fullKit.id -ceq '__KITID__') 'Kit id is the start of the SHA-256 of upgrade-kit.json'
Check ($script:fullKit.commit -ceq ('a'*40)) 'Kit commit read'
Check ((Joined ($script:fullKit.steps|ForEach-Object {$_.schema})) -ceq '32|33|34|35|36|37|38') 'Seven contiguous steps 032..038'
foreach($step in $script:fullKit.steps){
 Test-UpgradeStepArchive $script:fullKit $step $ledger
 Check ($step.tool -ceq (Get-UpgradeSteps)[[int]$step.schema] -and $step.operator -ceq ('update-runtime-head-{0:D3}.ps1' -f $step.schema)) ('Step '+$step.schema+' runs its reviewed tool and head')
}
foreach($name in @('tampered','changed-wizard','missing-head','gap','no-038','duplicate-commit','traversal','format')){
 $script:variantRoot=$variants[$name]
 Rejects {Read-UpgradeKit $script:variantRoot} 'KIT_INVALID' ('Kit refused: '+$name)
}
foreach($name in @('foreign-archive','wrong-count','checksum','no-tool','bad-ci','short-ci')){
 $script:variantKit=Read-UpgradeKit $variants[$name]
 Rejects {foreach($s in $script:variantKit.steps){Test-UpgradeStepArchive $script:variantKit $s $ledger}} 'KIT_INVALID' ('Step archive or CI refused: '+$name)
}
Rejects {Read-UpgradeKit (Join-Path $script:fullRoot 'windows')} 'KIT_INVALID' 'A folder without upgrade-kit.json refused'

# ---------------------------------------------------------------- chain from each start schema
for($s=31;$s -le 37;$s++){
 $chain=@(Get-UpgradeChain $s $s $script:fullKit)
 Check ((Joined ($chain|ForEach-Object {$_.schema})) -ceq (Joined (($s+1)..38))) ('Chain from schema0'+$s+' is every next step to 038')
 Check (@($chain|Where-Object {$_.databaseDone}).Count -eq 0) ('Database equal to runtime '+$s+': every step changes the database')
 Check ($chain[0].sourceCommit -ceq (@($script:fullKit.steps|Where-Object {$_.schema -eq $s+1})[0].sourceCommit)) 'Each step carries the commit of its own archive'
 $resume=@(Get-UpgradeChain ($s+1) $s $script:fullKit)
 Check ($resume.Count -eq 38-$s -and $resume[0].databaseDone -and @($resume|Where-Object {$_.databaseDone}).Count -eq 1) ('Database one ahead of runtime '+$s+': only that step skips its database part')
}
Check (@(Get-UpgradeChain 38 38 $script:fullKit).Count -eq 0) 'Nothing to do at schema038'
$tail=@(Get-UpgradeChain 38 37 $script:fullKit)
Check ($tail.Count -eq 1 -and $tail[0].databaseDone -and $tail[0].schema -eq 38) 'Database 038 with runtime 037: only the runtime of 038 remains'
Rejects {Get-UpgradeChain 30 30 $script:fullKit} 'STATE_UNSUPPORTED' 'schema030 is not upgraded by this kit'
Rejects {Get-UpgradeChain 31 30 $script:fullKit} 'STATE_UNSUPPORTED' 'runtime 030 refused even with database 031'
Rejects {Get-UpgradeChain 39 39 $script:fullKit} 'STATE_UNSUPPORTED' 'Unknown future schema refused'
Rejects {Get-UpgradeChain 36 34 $script:fullKit} 'STATE_FOREIGN' 'Database two steps ahead of the runtime refused'
Rejects {Get-UpgradeChain 33 34 $script:fullKit} 'STATE_FOREIGN' 'Database behind the runtime refused'
$script:shortKit=Read-UpgradeKit $script:shortRoot
Check ((Joined (Get-UpgradeChain 35 35 $script:shortKit|ForEach-Object {$_.schema})) -ceq '36|37|38') 'A kit 036..038 serves schema035'
Rejects {Get-UpgradeChain 34 34 $script:shortKit} 'KIT_TOO_SHORT' 'A kit 036..038 refuses schema034'

# ---------------------------------------------------------------- installed state (read-only parts)
Check ((Get-UpgradeLedgerSchema $ledger[0..34] $ledger) -eq 35) 'Ledger of the first 35 reviewed rows is schema035'
Check ((Get-UpgradeLedgerSchema $ledger $ledger) -eq 38) 'Full reviewed ledger is schema038'
$changed=@($ledger[0..35]|ForEach-Object {[pscustomobject]@{scope=$_.scope;version=$_.version;checksum=$_.checksum}});$changed[20].checksum=('0'*64)
Rejects {Get-UpgradeLedgerSchema $changed $ledger} 'STATE_FOREIGN' 'Changed migration checksum is foreign'
Rejects {Get-UpgradeLedgerSchema @() $ledger} 'STATE_FOREIGN' 'Empty ledger is foreign'
Rejects {Get-UpgradeLedgerSchema (@($ledger)+@($ledger[0])) $ledger} 'STATE_FOREIGN' 'Ledger longer than the reviewed one is foreign'
function New-TestManifest([string]$Commit,[int]$Count,[int]$Skip) {
 $files=@();for($i=1;$i -le $Count;$i++){if($i -ne $Skip){$files+=[pscustomobject]@{path=('db/edge/migrations/{0:D3}_step.sql' -f $i);sha256=('a'*64)}}}
 $files+=[pscustomobject]@{path='app/main.mjs';sha256=('b'*64)}
 return [pscustomobject]@{sourceCommit=$Commit;files=$files}
}
$rt=Get-UpgradeRuntimeSchema (New-TestManifest ('e'*40) 35 0) 'eeeeeee'
Check ($rt.schema -eq 35 -and $rt.commit -ceq ('e'*40)) 'Installed runtime schema is its migration count'
Rejects {Get-UpgradeRuntimeSchema (New-TestManifest ('e'*40) 35 7) 'eeeeeee'} 'STATE_UNKNOWN' 'Runtime with a migration gap refused'
Rejects {Get-UpgradeRuntimeSchema (New-TestManifest ('e'*40) 35 0) 'fffffff'} 'STATE_UNKNOWN' 'Runtime folder of another commit refused'

$temp=Join-Path ([IO.Path]::GetTempPath()) ('pickchick-upgrade-'+[guid]::NewGuid().ToString('N'))
function New-TestRecord([string]$Root,[string]$Name,[string]$Body) {
 $folder=Join-Path $Root $Name;$null=New-Item -ItemType Directory -Force -Path $folder
 if($Body){[IO.File]::WriteAllText((Join-Path $folder 'completed.json'),$Body)}
}
try{
 $c35=('d'*40);$body='{"sourceCommit":"'+$c35+'","schema":35,"completedAt":"2026-12-05T00:00:00Z"}'
 $one=Join-Path $temp 'one';New-TestRecord $one 'runtime-head-035-ddddddd' $body
 Check ((Find-UpgradeRecord $one $c35 35) -ceq 'runtime-head-035-ddddddd') 'Completed head record of the installed runtime found'
 Rejects {Find-UpgradeRecord $one $c35 34} 'STATE_UNKNOWN' 'Record of another schema refused'
 Rejects {Find-UpgradeRecord $one ('e'*40) 35} 'STATE_UNKNOWN' 'No record of another commit'
 $two=Join-Path $temp 'two';New-TestRecord $two 'runtime-head-035-ddddddd' $body;New-TestRecord $two 'point-install-ddddddd' $body
 Rejects {Find-UpgradeRecord $two $c35 35} 'STATE_UNKNOWN' 'Two predecessor records refused, as the heads do'
 $point=Join-Path $temp 'point';New-TestRecord $point 'point-install-ddddddd' $body
 Check ((Find-UpgradeRecord $point $c35 35) -ceq 'point-install-ddddddd') 'Clean point install accepted as the installed runtime'
 $text=Join-Path $temp 'text';New-TestRecord $text 'point-install-ddddddd' ($body.Replace('"schema":35','"schema":"35"'))
 Rejects {Find-UpgradeRecord $text $c35 35} 'STATE_UNKNOWN' 'Schema as text is not proof'
 $open=Join-Path $temp 'open';New-TestRecord $open 'runtime-head-035-ddddddd' ''
 Rejects {Find-UpgradeRecord $open $c35 35} 'RUNTIME_ATTEMPT_RETAINED' 'Head folder without completed.json is a retained attempt'

 $attempts=@{edgeTools=(Join-Path $temp 'attempts-tools');programEdge=(Join-Path $temp 'attempts-edge')}
 $null=New-Item -ItemType Directory -Force -Path $attempts.edgeTools,$attempts.programEdge
 $chain=@(Get-UpgradeChain 36 36 $script:fullKit)
 Test-UpgradeAttempts $attempts $chain;Check $true 'No earlier attempt'
 $short37=$chain[0].sourceCommit.Substring(0,7);$short38=$chain[1].sourceCommit.Substring(0,7)
 New-TestRecord $attempts.edgeTools ('runtime-head-037-'+$short37) ''
 Rejects {Test-UpgradeAttempts $attempts $chain} 'RUNTIME_ATTEMPT_RETAINED' 'Head attempt without completed.json is never replayed'
 [IO.File]::WriteAllText((Join-Path (Join-Path $attempts.edgeTools ('runtime-head-037-'+$short37)) 'completed.json'),'{}')
 Rejects {Test-UpgradeAttempts $attempts $chain} 'STATE_FOREIGN' 'Completed head that is not installed is foreign'
 Remove-Item -LiteralPath (Join-Path $attempts.edgeTools ('runtime-head-037-'+$short37)) -Recurse -Force
 $null=New-Item -ItemType Directory -Force -Path (Join-Path $attempts.programEdge ('edge-'+$short38))
 Rejects {Test-UpgradeAttempts $attempts $chain} 'RUNTIME_ATTEMPT_RETAINED' 'Runtime folder of a step without its record is retained'
}finally{if(Test-Path -LiteralPath $temp){Remove-Item -LiteralPath $temp -Recurse -Force}}

# ---------------------------------------------------------------- failures and secrets
$masked=Protect-UpgradeText "connect postgres://pickchick_edge_owner:S3cret-word@127.0.0.1:55433/pickchick_edge failed`n PASSWORD=hunter2 token: abc123def"
Check (-not $masked.Contains('S3cret-word') -and -not $masked.Contains('hunter2') -and -not $masked.Contains('abc123def') -and -not $masked.Contains('55433') -and $masked.Contains('[url]') -and $masked.Contains('[hidden]')) ('Address with credentials and secret values masked: '+$masked)
Check ((Protect-UpgradeText ('x'*2000)).Length -le 603) 'Long detail cut'
$ctx=New-UpgradeContext;$ctx.phase='db-apply';$ctx.step=37
$failure=New-UpgradeFailure $ctx 'DB_APPLY_REFUSED: receipt-texts-upgrade-db.mjs apply refused.'
Check ($failure.code -ceq 'DB_APPLY_REFUSED' -and $failure.step -eq 37 -and $failure.phase -ceq 'db-apply' -and $failure.recovery -ceq 'none' -and $failure.detail -ceq 'receipt-texts-upgrade-db.mjs apply refused.') 'Coded failure kept'
$failure=New-UpgradeFailure $ctx 'Access is denied.'
Check ($failure.code -ceq 'DB_APPLY_REFUSED' -and $failure.detail -ceq 'Access is denied.') 'Uncoded failure takes the code of its phase'
foreach($pair in @(@('prepare','PREPARE_FAILED'),@('stop','STOP_FAILED'),@('backup-before','BACKUP_FAILED'),@('db-inspect','DB_INSPECT_REFUSED'),@('backup-after','BACKUP_FAILED'),@('runtime-verify','RUNTIME_VERIFY_REFUSED'),@('runtime-apply','RUNTIME_APPLY_FAILED'),@('start','START_FAILED'),@('health','HEALTH_FAILED'),@('inspect','INSPECT_FAILED'),@('other','UPGRADE_FAILED'))){
 Check ((Get-UpgradePhaseCode $pair[0]) -ceq $pair[1]) ('Phase '+$pair[0]+' -> '+$pair[1])
}

# ---------------------------------------------------------------- the run, every side effect mocked
$script:flowRoot=Join-Path ([IO.Path]::GetTempPath()) ('pickchick-flow-'+[guid]::NewGuid().ToString('N'))
$null=New-Item -ItemType Directory -Force -Path (Join-Path $script:flowRoot 'EdgeTools'),(Join-Path $script:flowRoot 'Edge')
$script:originalContext=${function:New-UpgradeContext}
function New-UpgradeContext {$c=& $script:originalContext;$c.edgeTools=(Join-Path $script:flowRoot 'EdgeTools');$c.programEdge=(Join-Path $script:flowRoot 'Edge');return $c}
function Write-UpgradeLine([string]$Text){$script:lines+=$Text}
function Hit([string]$Name){$script:calls+=$Name;if($script:faults.ContainsKey($Name)){throw $script:faults[$Name]}}
function Get-Here($Context){return ('{0} {1:D3}' -f $Context.phase,[int]$Context.step)}
function Get-UpgradeState($Context){Hit 'state';return [pscustomobject]@{database=$script:db;runtime=$script:rt;commit=$script:commit;record='runtime-head';branchId='11111111-2222-3333-4444-555555555555';backupInstalled=$script:backupOn;destination=$script:backupDir;backupHealth=$script:health}}
function Test-UpgradeSameDisk([string]$Destination){return $script:sameDiskValue}
function Test-UpgradeBackupPlan($Context){Hit 'backup-plan'}
function Initialize-UpgradeWork($Context){Hit 'work'}
function Copy-UpgradeKit($Kit,$Context){Hit 'copy';return $Kit.root}
function Expand-UpgradeStep($Step,$Context){Hit (Get-Here $Context);return 'STEP-APP'}
function Stop-UpgradeWindow($Context){Hit (Get-Here $Context)}
function Invoke-UpgradeBackup([int]$Schema,$Context) {
 Hit (Get-Here $Context)
 if($Schema -ne $script:db){$script:copyMismatch++}
 $script:backupOn=$true;$script:backupDir=$Context.destination;$Context.backupInstalled=$true
 return [pscustomobject]@{schema=(Format-UpgradeSchema $Schema);at='2026-12-06T10:00:00Z';destination=$Context.destination}
}
function Invoke-UpgradeDatabase([string]$Mode,$Step,[string]$App,$Context) {
 Hit (Get-Here $Context)
 if($App -cne 'STEP-APP'){throw 'database tool not from the step archive'}
 if($Mode -ceq 'apply'){$script:db=[int]$Step.schema;return [pscustomobject]@{migrations=[int]$Step.schema;applied=$true;alreadyInstalled=$false}}
 if($script:inspectFor -eq $Step.schema){return $script:inspectResult}
 return [pscustomobject]@{migrations=[int]$Step.schema-1;applied=$false;alreadyInstalled=$false}
}
function Invoke-UpgradeRuntime($Step,$Context,[bool]$DoApply) {
 Hit (Get-Here $Context)
 if($Context.predecessor -cne $script:commit -or $script:db -ne $Step.schema){throw 'head started on a wrong predecessor or database'}
 if($DoApply){$script:rt=[int]$Step.schema;$script:commit=$Step.sourceCommit}
}
function Start-UpgradeServices($Context,[string[]]$Names) {
 if($Names.Count -eq 2){Hit (Get-Here $Context)}
 elseif($Names.Count -eq 8){Hit 'restore-start'}
 else{throw 'unexpected service list'}
}
function Test-UpgradeHealth($Context){if($Context.phase -ceq 'health'){Hit (Get-Here $Context)}else{Hit 'restore-health'}}
function Resume-UpgradeBackupTask($Context){Hit 'resume-backups'}
function Test-UpgradePredecessorBinding($Context){Hit 'binding';return $script:bindingKept}

function Get-CommitOf([int]$Schema){$s=@($script:fullKit.steps|Where-Object {$_.schema -eq $Schema});if($s.Count){return $s[0].sourceCommit};return ('c'*40)}
function Reset-Sim([int]$Schema) {
 $script:db=$Schema;$script:rt=$Schema;$script:commit=Get-CommitOf $Schema
 $script:backupOn=$true;$script:backupDir='D:\PickChickBackup'
 $script:health=[pscustomobject]@{state='ok';schema=(Format-UpgradeSchema $Schema);lastSuccessAt='2026-12-06T08:00:00Z'}
 $script:sameDiskValue=$false;$script:faults=@{};$script:inspectFor=0;$script:inspectResult=$null;$script:bindingKept=$true;$script:copyMismatch=0
}
function Invoke-TestRun([bool]$DoApply,[string]$Destination,[string]$Root) {
 if(-not $Root){$Root=$script:fullRoot}
 $script:calls=@();$script:lines=@();$script:UpgradeResult=$null
 $null=Invoke-PointUpgrade $Root $DoApply $Destination
 return $script:UpgradeResult
}
function Get-StepCalls([int]$Schema,[bool]$DatabaseDone) {
 $phases=@('prepare','stop');if(-not $DatabaseDone){$phases+=@('backup-before','db-inspect','db-apply')}
 $phases+=@('backup-after','runtime-verify','runtime-apply','start','health')
 return @($phases|ForEach-Object {'{0} {1:D3}' -f $_,$Schema})
}
function Get-LastResult {
 $last=@($script:lines)[-1]
 if(-not $last.StartsWith('RESULT ')){throw 'RESULT line must be last'}
 return ($last.Substring(7)|ConvertFrom-Json)
}

for($s=31;$s -le 37;$s++){
 Reset-Sim $s
 $r=Invoke-TestRun $false '' ''
 Check ($r.ok -and -not $r.apply -and (Joined $script:calls) -ceq 'state') ('Inspection from schema0'+$s+' calls nothing that changes the point: '+(Joined $script:calls))
 Check ($script:db -eq $s -and $script:rt -eq $s -and (Joined $r.steps) -ceq (Joined (($s+1)..38))) ('Inspection plans every step from schema0'+$s)
 Check (@($script:lines|Where-Object {$_ -clike 'PLAN * database=pending *'}).Count -eq 38-$s -and @($script:lines)[-2] -clike ('INSPECTED: kit '+$script:fullKit.id+'; schema0'+$s+' -> schema038 in '+(38-$s)+' step(s); nothing was changed.')) 'Plan printed, nothing changed'
 Check ((Get-LastResult).ok -eq $true -and (Get-LastResult).lastBackup.schema -ceq ('schema0'+$s)) 'RESULT JSON carries the last copy'
 $r=Invoke-TestRun $true '' ''
 $expected=@('state','work','copy');for($n=$s+1;$n -le 38;$n++){$expected+=Get-StepCalls $n $false};$expected+='resume-backups'
 Check ((Joined $script:calls) -ceq (Joined $expected)) ('Apply from schema0'+$s+' runs each step in order, a copy before every database change: '+(Joined $script:calls))
 Check ($r.ok -and $r.apply -and $r.database -eq 38 -and $r.runtime -eq 38 -and $r.lastBackup.schema -ceq 'schema038' -and $script:db -eq 38 -and $script:rt -eq 38 -and $script:copyMismatch -eq 0) ('Apply from schema0'+$s+' ends at 038 with a schema038 copy')
 Check (@($script:lines|Where-Object {$_ -clike 'DONE * commit=*'}).Count -eq 38-$s -and @($script:lines)[-2] -ceq ('READY: schema038 and its runtime installed through '+(38-$s)+' step(s); backups enabled.')) 'Every step reported done'
 $r=Invoke-TestRun $true '' ''
 Check ($r.ok -and @($r.steps).Count -eq 0 -and (Joined $script:calls) -ceq 'state' -and @($script:lines)[-2] -ceq 'READY: schema038 is already installed; nothing to do.') ('A second run after schema0'+$s+' does nothing')
}

# Stop at the first failure (start schema035, step 036 done, failure in step 037).
$before=@('state','work','copy')+(Get-StepCalls 36 $false)
$step37=Get-StepCalls 37 $false
$restored=@('restore-start','restore-health','resume-backups')
$faultCases=@(
 @{key='prepare 037';message='PREPARE_FAILED: extracted bytes differ at infra/windows/x';code='PREPARE_FAILED';recovery='restored';db=36;rt=36;backup='schema036';tail=$restored},
 @{key='stop 037';message='Service PickChickEdge did not stop.';code='STOP_FAILED';recovery='restored';db=36;rt=36;backup='schema036';tail=$restored},
 @{key='stop 037';message='BACKUP_BUSY: the running backup did not finish within 20 minutes.';code='BACKUP_BUSY';recovery='restored';db=36;rt=36;backup='schema036';tail=$restored},
 @{key='backup-before 037';message='BACKUP_FAILED: no fresh verified schema036 copy.';code='BACKUP_FAILED';recovery='restored';db=36;rt=36;backup='schema036';tail=$restored},
 @{key='db-inspect 037';message='DB_INSPECT_REFUSED: event-journal-upgrade-db.mjs inspect refused.';code='DB_INSPECT_REFUSED';recovery='restored';db=36;rt=36;backup='schema036';tail=$restored},
 @{key='db-inspect 037';message='';inspect=$true;code='DB_INSPECT_REFUSED';recovery='restored';db=36;rt=36;backup='schema036';tail=$restored},
 @{key='db-apply 037';message='DB_APPLY_REFUSED: event-journal-upgrade-db.mjs apply refused.';code='DB_APPLY_REFUSED';recovery='restored';db=36;rt=36;backup='schema036';tail=$restored},
 @{key='db-apply 037';message='connect ECONNREFUSED postgres://pickchick_edge_owner:S3cret-word@127.0.0.1:55433/pickchick_edge';code='DB_APPLY_REFUSED';recovery='restored';db=36;rt=36;backup='schema036';tail=$restored;secret='S3cret-word'},
 @{key='backup-after 037';message='BACKUP_FAILED: no fresh verified schema037 copy.';code='BACKUP_FAILED';recovery='restored';db=37;rt=36;backup='schema036';tail=$restored},
 @{key='runtime-verify 037';message='RUNTIME_VERIFY_REFUSED: update-runtime-head-037.ps1 did not report VERIFIED.';code='RUNTIME_VERIFY_REFUSED';recovery='restored';db=37;rt=36;backup='schema037';tail=$restored},
 @{key='runtime-apply 037';message='RUNTIME_APPLY_FAILED: update-runtime-head-037.ps1 -Apply did not report READY.';binding=$true;code='RUNTIME_APPLY_FAILED';recovery='restored';db=37;rt=36;backup='schema037';tail=(@('binding')+$restored)},
 @{key='runtime-apply 037';message='RUNTIME_APPLY_FAILED: update-runtime-head-037.ps1 -Apply did not report READY.';binding=$false;code='RUNTIME_APPLY_FAILED';recovery='left';db=37;rt=36;backup='schema037';tail=@('binding','resume-backups')},
 @{key='start 037';message='Service PickChickKitchenLAN cannot be started.';code='START_FAILED';recovery='left';db=37;rt=37;backup='schema037';tail=@('resume-backups')},
 @{key='health 037';message='HEALTH_FAILED: edge /health/ready did not report ready.';code='HEALTH_FAILED';recovery='left';db=37;rt=37;backup='schema037';tail=@('resume-backups')},
 @{key='stop 037';message='Service PickChickEdge did not stop.';restoreFault=$true;code='STOP_FAILED';recovery='restore-failed';db=36;rt=36;backup='schema036';tail=@('restore-start','resume-backups')}
)
foreach($c in $faultCases){
 Reset-Sim 35
 if($c.ContainsKey('inspect')){$script:inspectFor=37;$script:inspectResult=[pscustomobject]@{migrations=37;applied=$false;alreadyInstalled=$true}}else{$script:faults[$c.key]=$c.message}
 if($c.ContainsKey('binding')){$script:bindingKept=$c.binding}
 if($c.ContainsKey('restoreFault')){$script:faults['restore-start']='Service PickChickEdge cannot be started.'}
 $phase=$c.key.Split(' ')[0];$label=$c.code+' at '+$c.key+' ('+$c.recovery+')'
 $r=Invoke-TestRun $true '' ''
 $expected=$before+$step37[0..([array]::IndexOf($step37,$c.key))]+$c.tail
 Check ((Joined $script:calls) -ceq (Joined $expected)) ($label+': stops at once, nothing of step 038: '+(Joined $script:calls))
 Check (-not $r.ok -and $r.code -ceq $c.code -and $r.step -eq 37 -and $r.phase -ceq $phase -and $r.recovery -ceq $c.recovery) ($label+': code, step, phase and recovery reported')
 Check ($script:db -eq $c.db -and $script:rt -eq $c.rt) ($label+': installed state')
 Check ($r.lastBackup.schema -ceq $c.backup -and $r.lastBackup.destination -ceq 'D:\PickChickBackup') ($label+': last verified copy reported')
 $failed=@($script:lines|Where-Object {$_.StartsWith('FAILED: ')})
 Check ($failed.Count -eq 1 -and $failed[0] -clike ('FAILED: '+$c.code+' step=037 phase='+$phase+' recovery='+$c.recovery+' lastBackup='+$c.backup+' at=* destination=D:\PickChickBackup')) ($label+': FAILED line')
 $json=Get-LastResult
 Check ($json.ok -eq $false -and $json.code -ceq $c.code -and $json.step -eq 37 -and $json.lastBackup.schema -ceq $c.backup) ($label+': RESULT JSON')
 if($c.ContainsKey('secret')){Check (-not (Joined $script:lines).Contains($c.secret) -and -not $r.detail.Contains('55433')) ($label+': no secret printed')}
 if($c.ContainsKey('restoreFault')){Check (@($script:lines|Where-Object {$_.StartsWith('RECOVERY ')}).Count -eq 1) ($label+': restore failure printed')}
}

# A second run continues from the schema actually installed.
function Test-Resume([int]$Start,[string]$Fault,[int]$Db,[int]$Rt,[bool]$Binding) {
 Reset-Sim $Start;$script:faults[$Fault]='Simulated failure.';$script:bindingKept=$Binding
 $first=Invoke-TestRun $true '' ''
 Check (-not $first.ok -and $script:db -eq $Db -and $script:rt -eq $Rt) ('First run stopped at '+$Fault)
 $script:faults=@{}
 $plan=Invoke-TestRun $false '' ''
 $resumeAt=$Rt+1
 Check ($plan.ok -and (Joined $plan.steps) -ceq (Joined ($resumeAt..38)) -and (Joined $script:calls) -ceq 'state') ('Inspection after '+$Fault+' plans the rest and changes nothing')
 $doneLines=@($script:lines|Where-Object {$_ -clike ('PLAN {0:D3} * database=done *' -f $resumeAt)}).Count
 Check ($doneLines -eq [int]($Db -gt $Rt)) ('Plan after '+$Fault+' marks the database part done only when it is')
 $r=Invoke-TestRun $true '' ''
 $expected=@('state','work','copy')+(Get-StepCalls $resumeAt ($Db -gt $Rt));for($n=$resumeAt+1;$n -le 38;$n++){$expected+=Get-StepCalls $n $false};$expected+='resume-backups'
 Check ((Joined $script:calls) -ceq (Joined $expected)) ('Second run after '+$Fault+' continues: '+(Joined $script:calls))
 Check ($r.ok -and $script:db -eq 38 -and $script:rt -eq 38 -and $script:copyMismatch -eq 0) ('Second run after '+$Fault+' reaches 038')
}
Test-Resume 35 'backup-after 037' 37 36 $true
Test-Resume 35 'runtime-verify 037' 37 36 $true
Test-Resume 34 'runtime-apply 036' 36 35 $true
Test-Resume 36 'runtime-verify 038' 38 37 $true
Test-Resume 35 'health 036' 36 36 $true
Test-Resume 33 'db-apply 035' 34 34 $true

# A head attempt that left its folder is never replayed: refused before anything changes.
Reset-Sim 36
$attempt=Join-Path (Join-Path $script:flowRoot 'EdgeTools') ('runtime-head-037-'+(Get-CommitOf 37).Substring(0,7))
$null=New-Item -ItemType Directory -Force -Path $attempt
$r=Invoke-TestRun $true '' ''
Check (-not $r.ok -and $r.code -ceq 'RUNTIME_ATTEMPT_RETAINED' -and $r.recovery -ceq 'none' -and (Joined $script:calls) -ceq 'state') 'Retained head attempt refused before any change'
Remove-Item -LiteralPath $attempt -Recurse -Force

# Refusals before any change: foreign or unsupported state, short kit, backup destination.
function Test-Refused([string]$Code,[string]$Why,[string]$Destination,[string]$Root,[string]$Calls) {
 $r=Invoke-TestRun $true $Destination $Root
 Check (-not $r.ok -and $r.code -ceq $Code -and $r.step -eq 0 -and $r.phase -ceq 'inspect' -and $r.recovery -ceq 'none') ($Why+' (got '+$r.code+')')
 Check ((Joined $script:calls) -ceq $Calls) ($Why+': nothing changed ('+(Joined $script:calls)+')')
 Check (@($script:lines|Where-Object {$_ -clike ('FAILED: '+$Code+' step=000 phase=inspect recovery=none lastBackup=*')}).Count -eq 1) ($Why+': FAILED line')
}
Reset-Sim 34;$script:db=36;Test-Refused 'STATE_FOREIGN' 'Database two steps ahead of the runtime' '' '' 'state'
Reset-Sim 30;Test-Refused 'STATE_UNSUPPORTED' 'schema030 point' '' '' 'state'
Reset-Sim 34;Test-Refused 'KIT_TOO_SHORT' 'Kit 036..038 on a schema034 point' '' $script:shortRoot 'state'
Reset-Sim 35;$script:backupOn=$false;$script:backupDir='';$script:health=$null
Test-Refused 'BACKUP_NOT_INSTALLED' 'No backups and no folder given' '' '' 'state'
Test-Refused 'BACKUP_DESTINATION_UNSUPPORTED' 'Backup folder on C:' 'C:\PickChickBackup' '' 'state'
Test-Refused 'BACKUP_DESTINATION_UNSUPPORTED' 'Backup folder on a network share' '\\nas\pickchick' '' 'state'
Test-Refused 'BACKUP_DESTINATION_UNSUPPORTED' 'Bare drive root' 'D:' '' 'state'
$script:faults['backup-plan']='BACKUP_DESTINATION_REFUSED: the destination is not NTFS.'
Test-Refused 'BACKUP_DESTINATION_REFUSED' 'install-edge-backup.ps1 -DryRun refuses the folder' 'E:\PickChickBackup' '' 'state|backup-plan'
$script:faults=@{}
$r=Invoke-TestRun $false 'E:\PickChickBackup' ''
Check ($r.ok -and -not $r.backupInstalled -and $null -eq $r.lastBackup -and (Joined $script:calls) -ceq 'state|backup-plan') 'Inspection without backups checks the folder with -DryRun only'
$script:sameDiskValue=$true
$r=Invoke-TestRun $true 'E:\PickChickBackup' ''
$expected=@('state','backup-plan','work','copy');for($n=36;$n -le 38;$n++){$expected+=Get-StepCalls $n $false};$expected+='resume-backups'
Check ($r.ok -and $r.backupInstalled -and $r.sameDisk -and $script:backupDir -ceq 'E:\PickChickBackup' -and (Joined $script:calls) -ceq (Joined $expected)) 'First copy goes to the given folder before the first database change'
Reset-Sim 35
Test-Refused 'BACKUP_DESTINATION_MISMATCH' 'Another folder than the installed backups' 'E:\Other' '' 'state'
$r=Invoke-TestRun $false 'D:\PickChickBackup' ''
Check ($r.ok -and $r.backupInstalled) 'The installed backup folder given again is accepted'
Reset-Sim 35;$script:faults['state']='STATE_UNKNOWN: install-edge-backup.ps1 -Mode Inspect failed.'
Test-Refused 'STATE_UNKNOWN' 'Unreadable state' '' '' 'state'
Reset-Sim 35;$script:faults['work']='Access to the path is denied.'
$r=Invoke-TestRun $true '' ''
Check (-not $r.ok -and $r.code -ceq 'PREPARE_FAILED' -and $r.phase -ceq 'prepare' -and $r.recovery -ceq 'none' -and (Joined $script:calls) -ceq 'state|work') 'Protected work folder failure stops before any service is touched'
Remove-Item -LiteralPath $script:flowRoot -Recurse -Force
Write-Output ('point-upgrade-038: '+$script:cases+' checks passed; mocked services, database and heads')
'''


def powershell_tests(kit: Path, short: Path, kit_id: str, variants: dict) -> str:
    def encoded(path: Path) -> str:
        return base64.b64encode(path.read_bytes()).decode()

    def literal(value) -> str:
        return "'" + str(value).replace("'", "''") + "'"

    return (POWERSHELL.replace('__ORCHESTRATOR__', encoded(SOURCE))
            .replace('__MENU__', encoded(WINDOWS / 'update-native-unified-menu.ps1'))
            .replace('__LEDGER__', str(WINDOWS / 'native-edge-backup-ledger.json').replace("'", "''"))
            .replace('__KIT__', str(kit).replace("'", "''"))
            .replace('__SHORT__', str(short).replace("'", "''"))
            .replace('__KITID__', kit_id)
            .replace('__VARIANTS__', '\n'.join(f' {literal(name)}={literal(path)}' for name, path in sorted(variants.items()))))


@contextlib.contextmanager
def built_kits():
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        kit_id = build_kit(root / 'kit', range(32, 39), root / 'fixtures')
        build_kit(root / 'short', range(36, 39), root / 'fixtures-short')
        variants = make_variants(root / 'kit', root / 'variants')
        yield root / 'kit', root / 'short', kit_id, variants


# ---------------------------------------------------------------- tests


class OrchestratorStaticTests(unittest.TestCase):
    source = SOURCE.read_text(encoding='utf-8')

    def test_ascii_with_lf_and_no_bom(self):
        data = SOURCE.read_bytes()
        self.assertFalse(data.startswith(b'\xef\xbb\xbf'))
        data.decode('ascii')
        self.assertNotIn(b'\r', data)

    def test_reviewed_helpers_are_byte_pinned(self):
        pins = re.findall(r"Import-RuntimeFunctions \(Join-Path \$PSScriptRoot '([^']+)'\) '([a-f0-9]{64})'", self.source)
        self.assertEqual([name for name, _ in pins], ['install-native-foundation.ps1', 'update-native-service.ps1', 'update-native-unified-menu.ps1'])
        for name, digest in pins:
            self.assertEqual(hashlib.sha256((WINDOWS / name).read_bytes()).hexdigest(), digest, name)

    def test_steps_are_the_reviewed_tools_and_heads(self):
        body = re.search(r'function Get-UpgradeSteps \{(.*?)\n\}', self.source, re.S).group(1)
        steps = {int(n): tool for n, tool in re.findall(r"^\s+(\d+)='([^']+)'$", body, re.M)}
        self.assertEqual(steps, builder.STEP_TOOLS)
        self.assertEqual(sorted(steps), list(range(32, 39)))
        for schema, tool in steps.items():
            script = (WINDOWS / tool).read_text(encoding='utf-8')
            self.assertIn(f'PREVIOUS_LENGTH = {schema - 1}', script, tool)
            # The result the orchestrator reads after inspect and apply.
            self.assertIn('migrations: installed || applied ? PREVIOUS_LENGTH + 1 : PREVIOUS_LENGTH', script, tool)
            self.assertIn('alreadyInstalled: installed', script, tool)
            head = (WINDOWS / f'update-runtime-head-{schema:03d}.ps1').read_text(encoding='utf-8')
            for parameter in ('$SourceCommit', '$RuntimeArchive', '$RuntimeSha256', '$CiProof', '$BranchId', '$PredecessorCommit', '[switch]$AllowSameDiskBackup', '[switch]$Apply'):
                self.assertIn(parameter, head, f'head {schema:03d} {parameter}')
            for word in ('VERIFIED:', 'READY:'):
                self.assertIn(word, head, f'head {schema:03d}')

    def test_service_window_matches_the_runbooks_and_the_heads(self):
        stop = ps_list('stop', self.source)
        restore = ps_list('restore', self.source)
        head = (WINDOWS / 'update-runtime-head-038.ps1').read_text(encoding='utf-8')
        writers = ps_list(r'\$script:writers', head)
        start_order = ps_list(r'\$script:startOrder', head)
        runbook = (ROOT / 'docs/operations/backoffice-register-settings.md').read_text(encoding='utf-8')
        window = re.search(r'2\. Отключить задачу копий на время окна и остановить:(.*?)продолжают работать', runbook, re.S).group(1)
        self.assertEqual(re.findall(r'`(PickChick\w+)`', window), stop + ['PickChickPostgres', 'PickChickFulfillmentTunnel'])
        self.assertEqual(ps_list('stable', self.source), ['PickChickPostgres', 'PickChickFulfillmentTunnel'])
        self.assertEqual(ps_list('afterHead', self.source), ['PickChickKitchenLAN', 'PickChickSyncTunnel'])
        self.assertEqual(sorted(set(stop) - {'PickChickKitchenLAN', 'PickChickSyncTunnel'}), sorted(writers))
        self.assertEqual(restore[:6], start_order)
        self.assertEqual(restore[6:], ['PickChickKitchenLAN', 'PickChickSyncTunnel'])
        for schema in range(32, 39):
            other = (WINDOWS / f'update-runtime-head-{schema:03d}.ps1').read_text(encoding='utf-8')
            self.assertEqual(ps_list(r'\$script:writers', other), writers, schema)
            self.assertEqual(ps_list(r'\$script:startOrder', other), start_order, schema)

    def test_kit_files_match_the_builder(self):
        listed = ps_list(r'\$files', self.source)
        self.assertEqual(listed, [published for _, published in builder.ROOT_FILES] + ['windows/' + name for name in builder.WINDOWS_FILES])
        for name in builder.WINDOWS_FILES + tuple(name for name, _ in builder.ROOT_FILES) + (builder.README[0],):
            self.assertTrue((WINDOWS / name).is_file(), name)

    def test_ci_jobs_match_the_heads(self):
        menu = (WINDOWS / 'update-native-unified-menu.ps1').read_text(encoding='utf-8')
        self.assertEqual(tuple(ps_list(r'\$required', menu)), builder.CI_JOBS)

    def test_every_code_has_a_russian_hint(self):
        wizard = text(WIZARD)
        hints = set(re.findall(r"^\s+'([A-Z_]+)'\s+= '", wizard, re.M))
        thrown = set(re.findall(r"throw \(?'([A-Z][A-Z0-9_]{2,}): ", self.source))
        phase_codes = set(re.findall(r"='([A-Z_]+_(?:FAILED|REFUSED))'", self.source))
        self.assertTrue(thrown and phase_codes)
        self.assertEqual((thrown | phase_codes | {'HOST_UNSUPPORTED', 'KIT_INVALID', 'UPGRADE_FAILED'}) - hints, set())
        self.assertEqual(set(re.findall(r"^\s+'(\S+)'\s+= '", wizard.split('$script:Recovery')[1], re.M))
                         - {'none', 'restored', 'restore-failed', 'left'}, set())
        self.assertEqual(set(re.findall(r"recovery='([a-z-]+)'", self.source)), {'none', 'left', 'restored', 'restore-failed'})

    def test_no_secret_is_an_argument_or_printed(self):
        self.assertEqual(len(re.findall(r'\$Context\.ownerEnv', self.source)), 2)
        self.assertEqual(len(re.findall(r"\('--env-file='\+\$Context\.ownerEnv\)", self.source)), 2)
        # The database address is only read by node from the owner environment file.
        self.assertEqual(self.source.count('EDGE_DATABASE_URL'), 1)
        self.assertNotRegex(self.source, r'Write-Host|Write-Output|Get-Content[^\n]*owner')
        # Every child process line and every failure detail passes the mask.
        self.assertIn("Write-UpgradeLine ('  | '+(Protect-UpgradeText $line))", self.source)
        self.assertIn('detail=(Protect-UpgradeText $detail)', self.source)

    def test_inspection_has_no_side_effects(self):
        body = re.search(r'function Invoke-PointUpgrade\(.*?\n\}', self.source, re.S).group(0)
        inspect = body.split("if(-not $DoApply)")[0]
        for effect in ('Initialize-UpgradeWork', 'Copy-UpgradeKit', 'Invoke-UpgradeChain', 'Stop-UpgradeWindow', 'Invoke-UpgradeBackup', 'Resume-UpgradeBackupTask'):
            self.assertNotIn(effect, inspect, effect)
        for read_only in ('Read-UpgradeKit', 'Test-UpgradeStepArchive', 'Get-UpgradeState', 'Test-UpgradeAttempts', 'Test-UpgradeBackupPlan'):
            self.assertIn(read_only, inspect, read_only)
        self.assertIn("'-DryRun'", re.search(r'function Test-UpgradeBackupPlan.*?\n\}', self.source, re.S).group(0))
        self.assertIn("BEGIN READ ONLY", self.source)

    def test_every_database_change_follows_a_fresh_copy(self):
        body = re.search(r'function Invoke-UpgradeStep\(.*?\n\}', self.source, re.S).group(0)
        order = [body.index(marker) for marker in (
            "'stop'", 'Stop-UpgradeWindow', "'backup-before'", 'Invoke-UpgradeBackup ($n-1)', "'db-inspect'",
            "Invoke-UpgradeDatabase 'inspect'", "'db-apply'", "Invoke-UpgradeDatabase 'apply'", "'backup-after'",
            'Invoke-UpgradeBackup $n', "'runtime-verify'", 'Invoke-UpgradeRuntime $Step $Context $false', "'runtime-apply'",
            'Invoke-UpgradeRuntime $Step $Context $true', "'start'", "'health'")]
        self.assertEqual(order, sorted(order))


class KitFilesTests(unittest.TestCase):
    def test_wizard_command_and_readme_encodings(self):
        wizard = WIZARD.read_bytes()
        self.assertTrue(wizard.startswith(b'\xef\xbb\xbf'))
        self.assertNotIn(b'\r', wizard)
        command = COMMAND.read_bytes()
        command.decode('ascii')
        self.assertEqual(command.count(b'\n'), command.count(b'\r\n'))
        self.assertIn(b'upgrade-wizard.ps1', command)
        readme = README.read_bytes()
        self.assertTrue(readme.startswith(b'\xef\xbb\xbf'))
        self.assertEqual(readme.count(b'\n'), readme.count(b'\r\n'))
        attributes = (ROOT / '.gitattributes').read_text(encoding='utf-8')
        self.assertIn('infra/windows/upgrade-kit-readme.txt text eol=crlf', attributes)

    def test_wizard_asks_before_apply_and_reads_the_result(self):
        wizard = text(WIZARD)
        self.assertIn("windows\\upgrade-point-server.ps1", wizard)
        first_apply = wizard.index("@('-Apply')")
        for question in ('Смены на всех кассах закрыты (Z) и заказов в работе нет?', 'Начать обновление сейчас?'):
            self.assertLess(wizard.index(question), first_apply)
        self.assertIn("StartsWith('RESULT ')", wizard)
        self.assertIn('Последняя проверенная копия базы', wizard)
        self.assertEqual(set(re.findall(r"^\s+'([a-z-]+)'\s+= '", wizard.split('$script:Phases')[1].split('}')[0], re.M)),
                         set(re.findall(r"Set-UpgradePhase \$Context '([a-z-]+)'", SOURCE.read_text(encoding='utf-8'))))

    def test_runbook_names_the_tools(self):
        doc = DOC.read_text(encoding='utf-8')
        for needle in ('PickChick-Obnovlenie.cmd', 'upgrade-point-server.ps1', 'upgrade-wizard.ps1', '-Apply',
                       'scripts/build-point-upgrade-kit.py', 'tests/operations/test_windows_point_upgrade_038.py',
                       'Remote Control', 'upgrade-kit.json'):
            self.assertIn(needle, doc, needle)
        for schema, tool in builder.STEP_TOOLS.items():
            self.assertIn(tool, doc, tool)
        status = (ROOT / 'docs/project-status.md').read_text(encoding='utf-8')
        self.assertIn('point-server-upgrade-038.md', status)


class BuilderTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.root = Path(self.directory.name)

    def tearDown(self):
        self.directory.cleanup()

    def refused(self, message, schemas=range(32, 39), **fixtures):
        with self.assertRaisesRegex(builder.KitError, message):
            build_kit(self.root / 'kit', schemas, self.root / 'fixtures', **fixtures)

    def test_builds_a_pinned_kit(self):
        kit_id = build_kit(self.root / 'kit', range(35, 39), self.root / 'fixtures')
        kit = self.root / 'kit'
        data = (kit / 'upgrade-kit.json').read_bytes()
        data.decode('ascii')
        self.assertEqual(kit_id, hashlib.sha256(data).hexdigest()[:12])
        manifest = json.loads(data)
        self.assertEqual((manifest['format'], manifest['target'], manifest['kitCommit']), (builder.FORMAT, 38, KIT_COMMIT))
        self.assertEqual([step['schema'] for step in manifest['steps']], [35, 36, 37, 38])
        paths = [entry['path'] for entry in manifest['files']]
        self.assertEqual(paths, sorted(paths))
        for entry in manifest['files']:
            payload = (kit / entry['path']).read_bytes()
            self.assertEqual((entry['sha256'], entry['bytes']), (hashlib.sha256(payload).hexdigest(), len(payload)))
        for step in manifest['steps']:
            self.assertEqual(step['sourceCommit'], COMMITS[step['schema']])
            self.assertEqual(step['archive'], f"steps/{step['schema']:03d}/runtime-{COMMITS[step['schema']][:7]}.zip")
            self.assertIn(step['ciProof'], paths)
        for required in ('PickChick-Obnovlenie.cmd', 'upgrade-wizard.ps1', 'windows/upgrade-point-server.ps1',
                         'windows/update-runtime-head-035.ps1', 'windows/update-runtime-head-038.ps1'):
            self.assertIn(required, paths)
        self.assertNotIn('windows/update-runtime-head-034.ps1', paths)
        self.assertTrue((kit / 'ПРОЧТИ.txt').is_file())
        self.assertNotIn('ПРОЧТИ.txt', paths)
        self.assertEqual((kit / 'windows/upgrade-point-server.ps1').read_bytes(), SOURCE.read_bytes())

    def test_refuses_an_archive_of_another_commit(self):
        self.refused('not the runtime of', archives={37: runtime_zip(37, COMMITS[36])})

    def test_refuses_wrong_migrations(self):
        self.refused('holds 36 migrations, not 37', archives={37: runtime_zip(37, COMMITS[37], count=36)})
        self.refused('differs from the reviewed ledger', archives={37: runtime_zip(37, COMMITS[37], checksum_at=3)})

    def test_refuses_an_archive_without_its_tool(self):
        self.refused('lacks infra/windows/event-journal-upgrade-db.mjs', archives={37: runtime_zip(37, COMMITS[37], tool=False)})

    def test_refuses_an_archive_without_manifest(self):
        self.refused('no readable runtime manifest', archives={36: b'not a zip'})

    def test_refuses_incomplete_ci(self):
        self.refused('complete canonical CI', proofs={36: ci_proof(COMMITS[36], drop=builder.CI_JOBS[5])})
        self.refused('missing or not successful', proofs={36: ci_proof(COMMITS[36], fail=builder.CI_JOBS[5])})
        self.refused('complete canonical CI', proofs={36: ci_proof(COMMITS[35])})
        self.refused('complete canonical CI', proofs={36: ci_proof(COMMITS[36], conclusion='failure')})

    def test_refuses_a_broken_chain(self):
        self.refused('contiguous and end with 038', schemas=[35, 36, 38])
        self.refused('contiguous and end with 038', schemas=[35, 36, 37])
        steps = fixture_steps(self.root, [37, 38])
        steps[1] = (38, steps[0][1], steps[1][2], steps[1][3])
        with self.assertRaisesRegex(builder.KitError, 'own full commit'):
            builder.build(self.root / 'kit', steps, ROOT, KIT_COMMIT)

    def test_refuses_a_non_empty_output(self):
        (self.root / 'kit').mkdir()
        (self.root / 'kit' / 'old.txt').write_text('x')
        self.refused('exists and is not empty')

    def test_command_line(self):
        steps = fixture_steps(self.root, [37, 38])
        arguments = ['--output', str(self.root / 'cli'), '--kit-commit', KIT_COMMIT, '--allow-dirty']
        for step in steps:
            arguments += ['--step', f'{step[0]:03d}', *step[1:]]
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(builder.main(arguments), 0)
        self.assertRegex(out.getvalue(), r'^KIT [a-f0-9]{12} .* steps=037,038\n$')
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            self.assertEqual(builder.main(arguments), 1)
        self.assertIn('KIT_INVALID: ', err.getvalue())


class PowerShellFlowTests(unittest.TestCase):
    def test_powershell_chain_failures_and_resume(self):
        exe = os.environ.get('PICKCHICK_TEST_PWSH') or shutil.which('pwsh')
        if not exe:
            if os.environ.get('CI'):
                self.fail('PowerShell required in CI for the point upgrade checks')
            self.skipTest('PowerShell absent')
        with built_kits() as (kit, short, kit_id, variants), tempfile.TemporaryDirectory() as directory:
            script = Path(directory) / 'upgrade.ps1'
            script.write_text(powershell_tests(kit, short, kit_id, variants), encoding='utf-8')
            result = subprocess.run([exe, '-NoProfile', '-NonInteractive', '-File', str(script)],
                                    capture_output=True, text=True, timeout=300)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn('checks passed', result.stdout)


if __name__ == '__main__':
    if sys.argv[1:2] == ['--emit-powershell'] and len(sys.argv) == 3:
        # python3 tests/operations/test_windows_point_upgrade_038.py --emit-powershell <empty folder>
        # writes the kits there and prints the PowerShell checks (for a manual run under pwsh).
        target = Path(sys.argv[2])
        kit_id = build_kit(target / 'kit', range(32, 39), target / 'fixtures')
        build_kit(target / 'short', range(36, 39), target / 'fixtures-short')
        print(powershell_tests(target / 'kit', target / 'short', kit_id, make_variants(target / 'kit', target / 'variants')))
    else:
        unittest.main()
