#Requires -Version 5.1
<# Upgrade the point server from the installed edge schema (031..037) to 038 in one guarded run
(owner decision: point updates are done by the owner himself, without Remote Control). Runbook:
docs/operations/point-server-upgrade-038.md. The owner starts it through PickChick-Obnovlenie.cmd
and upgrade-wizard.ps1 (Russian questions and messages); Claude proves it first on the test
monoblock by calling this script directly.

Default is inspection: it verifies the kit (every file by SHA-256, every runtime archive and CI
proof), reads the installed state read-only (database ledger, service bindings, the completed record
of the installed runtime, backup health) and prints the plan. Nothing is stopped, written or
started. -Apply runs the plan. For every step NN it runs exactly the reviewed per-step tools of the
step runbooks, never their guards again:

  stop the window services and the backup task -> install-edge-backup.ps1 -Mode Install (verified
  copy of schema NN-1) -> <feature>-upgrade-db.mjs inspect -> apply (from the runtime archive of the
  step) -> install-edge-backup.ps1 -Mode Install (copy of schema NN) -> update-runtime-head-0NN.ps1
  without and with -Apply (it starts the writers) -> PickChickKitchenLAN and PickChickSyncTunnel ->
  /health/ready and every service running.

Each head-0NN accepts only an archive with exactly NN migrations, the completed record of schema
NN-1 and a database at exactly NN, so every step carries its own runtime archive and CI proof (the
kit, upgrade-kit.json). It stops at the first failure and prints the code, the step, the phase and
the last verified backup. Where the step runbooks say the previous runtime keeps working (any
failure before a new runtime started), it starts the stopped services again; after a new runtime
started it touches nothing. A second run continues from the schema actually installed: database and
runtime equal, or the database one step ahead (database step done, runtime step not). No password,
key, token or database address is passed as an argument or printed. ASCII with LF only: Windows
PowerShell 5.1 reads a script without BOM in the ANSI code page. #>
[CmdletBinding()]
param(
 [string]$Kit,
 [string]$BackupDestination,
 [switch]$Apply
)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'

function Import-RuntimeFunctions([string]$File,[string]$Hash,[string[]]$Names) {
 if((Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash.ToLowerInvariant() -cne $Hash){throw 'Reviewed helper bytes differ.'}
 $tokens=$null;$errors=$null;$ast=[Management.Automation.Language.Parser]::ParseFile($File,[ref]$tokens,[ref]$errors)
 if($errors.Count){throw 'Helper parse failure.'}
 foreach($name in $Names){$found=@($ast.FindAll({param($n)$n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq $name},$false));if($found.Count -ne 1){throw 'Missing reviewed function.'};$found[0].Extent.Text}
}

# ---------------------------------------------------------------- reviewed chain and service window

function Get-UpgradeSteps {
 # Schema NN -> the guarded database tool of step NN-1 -> NN (step runbooks: backoffice-pos-discounts.md,
 # backoffice-cash-shifts.md, backoffice-wolt.md, backoffice-staff.md (two), backoffice-admin.md (two)).
 return @{
  32='pos-discounts-upgrade-db.mjs'
  33='cash-shift-withdrawal-upgrade-db.mjs'
  34='wolt-upgrade-db.mjs'
  35='staff-roster-upgrade-db.mjs'
  36='personal-shifts-upgrade-db.mjs'
  37='event-journal-upgrade-db.mjs'
  38='receipt-texts-upgrade-db.mjs'
 }
}
function Get-UpgradeServices {
 # Step 2 of every step runbook: these stop (in this order), PostgreSQL and the cloud tunnel keep
 # running. The head starts the writers itself; KitchenLAN and SyncTunnel follow it (step 6).
 return @{
  stop=@('PickChickPosSync','PickChickFulfillmentWorker','PickChickMenuSyncWorker','PickChickDeviceAccessWorker','PickChickKitchenLink','PickChickKitchenLAN','PickChickEdge','PickChickSyncTunnel')
  restore=@('PickChickEdge','PickChickKitchenLink','PickChickDeviceAccessWorker','PickChickMenuSyncWorker','PickChickFulfillmentWorker','PickChickPosSync','PickChickKitchenLAN','PickChickSyncTunnel')
  afterHead=@('PickChickKitchenLAN','PickChickSyncTunnel')
  stable=@('PickChickPostgres','PickChickFulfillmentTunnel')
 }
}
function Get-UpgradeKitFiles([int[]]$Schemas) {
 # What the heads, the backup tool and this script read next to themselves.
 $files=@('PickChick-Obnovlenie.cmd','upgrade-wizard.ps1','windows/upgrade-point-server.ps1','windows/install-native-foundation.ps1','windows/update-native-service.ps1','windows/update-native-unified-menu.ps1','windows/install-edge-backup.ps1','windows/edge-backup-lib.mjs','windows/edge-backup-restore.mjs','windows/edge-backup-setup.mjs','windows/edge-backup-task.mjs','windows/native-edge-backup-ledger.json')
 foreach($n in $Schemas){$files+=('windows/update-runtime-head-{0:D3}.ps1' -f $n)}
 return $files
}
function Get-UpgradePhaseCode([string]$Phase) {
 $codes=@{inspect='INSPECT_FAILED';prepare='PREPARE_FAILED';stop='STOP_FAILED';'backup-before'='BACKUP_FAILED';'db-inspect'='DB_INSPECT_REFUSED';'db-apply'='DB_APPLY_REFUSED';'backup-after'='BACKUP_FAILED';'runtime-verify'='RUNTIME_VERIFY_REFUSED';'runtime-apply'='RUNTIME_APPLY_FAILED';start='START_FAILED';health='HEALTH_FAILED'}
 if($codes.ContainsKey($Phase)){return $codes[$Phase]}
 return 'UPGRADE_FAILED'
}

# ---------------------------------------------------------------- small pure helpers

function Get-UpgradeField($Object,[string]$Name) {
 if($null -eq $Object){return $null}
 if($Object -is [Collections.IDictionary]){return $Object[$Name]}
 $property=$Object.PSObject.Properties[$Name]
 if($null -eq $property){return $null}
 return $property.Value
}
function Format-UpgradeSchema([int]$Schema){return ('schema{0:D3}' -f $Schema)}
function Join-UpgradePath([string]$Root,[string]$Relative){return (Join-Path $Root ($Relative.Replace('/',[string][IO.Path]::DirectorySeparatorChar)))}
function Get-UpgradeSha256([string]$Path){return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()}
function Get-UpgradeSha256Bytes([byte[]]$Bytes) {
 $h=[Security.Cryptography.SHA256]::Create()
 try{return [BitConverter]::ToString($h.ComputeHash($Bytes)).Replace('-','').ToLowerInvariant()}finally{$h.Dispose()}
}
function Test-UpgradeNumber($Value){return ($Value -is [int] -or $Value -is [long])}
function Format-UpgradeTime($Value) {
 if($Value -is [DateTime]){$t=$Value;if($t.Kind -eq [DateTimeKind]::Local){$t=$t.ToUniversalTime()};return $t.ToString("yyyy-MM-dd'T'HH:mm:ss'Z'")}
 return [string]$Value
}
function Protect-UpgradeText([string]$Text) {
 # Output and failure details never carry an address with credentials or a secret value.
 $t=[regex]::Replace([string]$Text,'(?i)\b[a-z][a-z0-9+.-]*://[^\s"'']+','[url]')
 $t=[regex]::Replace($t,'(?i)(password|passwd|pwd|token|secret|apikey|api_key|authorization)(\s*[=:]\s*)[^\s,;"'']+','$1$2[hidden]')
 $t=($t -replace '\s+',' ').Trim()
 if($t.Length -gt 600){$t=$t.Substring(0,600)+'...'}
 return $t
}
function ConvertFrom-UpgradeJson([string]$Text) {
 $start=$Text.IndexOf('{');$end=$Text.LastIndexOf('}')
 if($start -lt 0 -or $end -lt $start){throw 'No JSON result.'}
 return (ConvertFrom-Json -InputObject $Text.Substring($start,$end-$start+1))
}
function Write-UpgradeLine([string]$Text) {
 [Console]::Out.WriteLine($Text);[Console]::Out.Flush()
}

# ---------------------------------------------------------------- the kit

function Read-UpgradeKit([string]$Root) {
 # upgrade-kit.json (scripts/build-point-upgrade-kit.py): every file by SHA-256 and one step per
 # schema, contiguous up to 038. The kit id is the start of the SHA-256 of that file.
 $manifestPath=Join-Path $Root 'upgrade-kit.json'
 if(-not(Test-Path -LiteralPath $manifestPath -PathType Leaf)){throw 'KIT_INVALID: upgrade-kit.json is missing.'}
 $bytes=[IO.File]::ReadAllBytes($manifestPath)
 $raw=ConvertFrom-Json -InputObject ([Text.UTF8Encoding]::new($false).GetString($bytes))
 if((Get-UpgradeField $raw 'format') -cne 'pickchick-point-upgrade-kit-v1' -or [string](Get-UpgradeField $raw 'target') -cne '38' -or [string](Get-UpgradeField $raw 'kitCommit') -cnotmatch '^[a-f0-9]{40}$'){throw 'KIT_INVALID: unknown kit format.'}
 $files=@{}
 foreach($f in @(Get-UpgradeField $raw 'files')){
  $path=[string](Get-UpgradeField $f 'path');$hash=[string](Get-UpgradeField $f 'sha256')
  if($path -cnotmatch '^[A-Za-z0-9_-][A-Za-z0-9._-]*(/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$' -or $path.Contains('..') -or $hash -cnotmatch '^[a-f0-9]{64}$' -or $files.ContainsKey($path)){throw ('KIT_INVALID: bad file entry '+$path)}
  $full=Join-UpgradePath $Root $path
  if(-not(Test-Path -LiteralPath $full -PathType Leaf)){throw ('KIT_INVALID: missing '+$path)}
  if((Get-UpgradeSha256 $full) -cne $hash){throw ('KIT_INVALID: changed '+$path)}
  $files[$path]=$hash
 }
 $catalog=Get-UpgradeSteps;$steps=@();$commits=@{}
 foreach($s in @(Get-UpgradeField $raw 'steps')){
  $schema=Get-UpgradeField $s 'schema'
  if(-not(Test-UpgradeNumber $schema) -or -not $catalog.ContainsKey([int]$schema)){throw 'KIT_INVALID: unknown step.'}
  $n=[int]$schema;$commit=[string](Get-UpgradeField $s 'sourceCommit');$archive=[string](Get-UpgradeField $s 'archive');$proof=[string](Get-UpgradeField $s 'ciProof')
  if($commit -cnotmatch '^[a-f0-9]{40}$' -or $commits.ContainsKey($commit) -or -not $files.ContainsKey($archive) -or -not $files.ContainsKey($proof) -or $files[$archive] -cne [string](Get-UpgradeField $s 'archiveSha256')){throw ('KIT_INVALID: step '+$n)}
  $commits[$commit]=$n
  $steps+=[pscustomobject]@{schema=$n;sourceCommit=$commit;archive=$archive;archiveSha256=$files[$archive];ciProof=$proof;tool=$catalog[$n];operator=('update-runtime-head-{0:D3}.ps1' -f $n)}
 }
 $steps=@($steps|Sort-Object -Property schema)
 if($steps.Count -lt 1 -or $steps[-1].schema -ne 38){throw 'KIT_INVALID: the kit must end with step 038.'}
 for($i=1;$i -lt $steps.Count;$i++){if($steps[$i].schema -ne $steps[$i-1].schema+1){throw 'KIT_INVALID: steps are not contiguous.'}}
 foreach($required in @(Get-UpgradeKitFiles @($steps|ForEach-Object {[int]$_.schema}))){if(-not $files.ContainsKey($required)){throw ('KIT_INVALID: missing '+$required)}}
 return [pscustomobject]@{id=(Get-UpgradeSha256Bytes $bytes).Substring(0,12);root=$Root;commit=[string](Get-UpgradeField $raw 'kitCommit');steps=$steps;files=$files}
}
function Read-UpgradeLedgerFile([string]$Path) {
 # Windows PowerShell 5.1 returns a JSON array as one object: assign first, then enumerate.
 $rows=ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($Path))
 return $rows
}
function Test-UpgradeStepArchive($Kit,$Step,$Ledger) {
 # Read-only early check of what the head checks again in full: the archive of exact commit with
 # exactly NN reviewed migrations, the database tool of the step and the CI of that commit.
 Add-Type -AssemblyName System.IO.Compression
 Add-Type -AssemblyName System.IO.Compression.FileSystem
 $zip=[IO.Compression.ZipFile]::OpenRead((Join-UpgradePath $Kit.root $Step.archive))
 try{
  $entry=$zip.GetEntry('runtime-manifest.json')
  if(-not $entry -or $entry.Length -gt 8MB){throw ('KIT_INVALID: step '+$Step.schema+' archive has no runtime manifest.')}
  $reader=[IO.StreamReader]::new($entry.Open());try{$manifest=ConvertFrom-Json -InputObject $reader.ReadToEnd()}finally{$reader.Dispose()}
 }finally{$zip.Dispose()}
 if((Get-UpgradeField $manifest 'sourceCommit') -cne $Step.sourceCommit -or (Get-UpgradeField $manifest 'format') -cne 'pickchick-edge-runtime-v1' -or (Get-UpgradeField $manifest 'target') -cne 'windows-x64'){throw ('KIT_INVALID: step '+$Step.schema+' archive is not of its commit.')}
 $entries=@(Get-UpgradeField $manifest 'files')
 $migrations=@($entries|Where-Object {[string](Get-UpgradeField $_ 'path') -like 'db/edge/migrations/*.sql'}|Sort-Object -Property path)
 $reviewed=@($Ledger)
 if($migrations.Count -ne $Step.schema -or $reviewed.Count -lt $Step.schema){throw ('KIT_INVALID: step '+$Step.schema+' archive does not hold exactly its migrations.')}
 for($i=0;$i -lt $migrations.Count;$i++){
  $name=([string]$migrations[$i].path).Substring('db/edge/migrations/'.Length)
  if($name -cne [string]$reviewed[$i].version -or [string]$migrations[$i].sha256 -cne [string]$reviewed[$i].checksum){throw ('KIT_INVALID: step '+$Step.schema+' migration '+$name+' differs from the reviewed ledger.')}
 }
 foreach($needed in @(('infra/windows/'+$Step.tool),'infra/windows/native-edge-backup-ledger.json')){if(@($entries|Where-Object {[string](Get-UpgradeField $_ 'path') -ceq $needed}).Count -ne 1){throw ('KIT_INVALID: step '+$Step.schema+' archive lacks '+$needed)}}
 $proof=ConvertFrom-Json -InputObject ([IO.File]::ReadAllText((Join-UpgradePath $Kit.root $Step.ciProof)))
 try{Assert-UnifiedCi $proof $Step.sourceCommit}catch{throw ('KIT_INVALID: step '+$Step.schema+' CI proof: '+$_.Exception.Message)}
}

# ---------------------------------------------------------------- installed state (read-only)

function Get-UpgradeLedgerSchema($Rows,$Reviewed) {
 $rows=@($Rows);$reviewed=@($Reviewed)
 if($rows.Count -lt 1 -or $rows.Count -gt $reviewed.Count){throw 'STATE_FOREIGN: the database ledger is not a reviewed schema.'}
 for($i=0;$i -lt $rows.Count;$i++){foreach($key in @('scope','version','checksum')){if([string](Get-UpgradeField $rows[$i] $key) -cne [string](Get-UpgradeField $reviewed[$i] $key)){throw 'STATE_FOREIGN: the database ledger is not a reviewed schema.'}}}
 return $rows.Count
}
function Get-UpgradeRuntimeSchema($Manifest,[string]$Short) {
 $commit=[string](Get-UpgradeField $Manifest 'sourceCommit')
 if($commit -cnotmatch '^[a-f0-9]{40}$' -or $commit.Substring(0,7) -cne $Short){throw 'STATE_UNKNOWN: the installed runtime manifest differs from its folder.'}
 $names=@(@(Get-UpgradeField $Manifest 'files')|ForEach-Object {[string](Get-UpgradeField $_ 'path')}|Where-Object {$_ -like 'db/edge/migrations/*.sql'}|Sort-Object)
 for($i=0;$i -lt $names.Count;$i++){if(-not $names[$i].StartsWith(('db/edge/migrations/{0:D3}_' -f ($i+1)),[StringComparison]::Ordinal)){throw 'STATE_UNKNOWN: the installed runtime has non-contiguous migrations.'}}
 return [pscustomobject]@{commit=$commit;schema=$names.Count}
}
function Find-UpgradeRecord([string]$EdgeTools,[string]$Commit,[int]$Schema) {
 # The same predecessor rule as every head: exactly one of runtime-head-0NN-<sha7> and
 # point-install-<sha7>, with completed.json of that commit and schema (a JSON number).
 $short=$Commit.Substring(0,7)
 $found=@(@(('runtime-head-{0:D3}-{1}' -f $Schema,$short),('point-install-'+$short))|Where-Object {Test-Path -LiteralPath (Join-Path $EdgeTools $_)})
 if($found.Count -ne 1){throw ('STATE_UNKNOWN: expected exactly one completed record of the installed runtime '+$short+'.')}
 $completed=Join-Path (Join-Path $EdgeTools $found[0]) 'completed.json'
 if(-not(Test-Path -LiteralPath $completed -PathType Leaf)){throw ('RUNTIME_ATTEMPT_RETAINED: '+$found[0]+' has no completed.json.')}
 $record=ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($completed))
 $recordSchema=Get-UpgradeField $record 'schema'
 if((Get-UpgradeField $record 'sourceCommit') -cne $Commit -or -not(Test-UpgradeNumber $recordSchema) -or $recordSchema -ne $Schema){throw ('STATE_UNKNOWN: '+$found[0]+' is not the completed record of the installed runtime.')}
 return $found[0]
}
function Test-UpgradeAttempts($Context,$Chain) {
 # A head writes its state folder and the runtime folder before it starts anything; without
 # completed.json such an attempt is never replayed (head: "Existing attempt retained").
 foreach($step in $Chain){
  $short=$step.sourceCommit.Substring(0,7)
  $state=Join-Path $Context.edgeTools ('runtime-head-{0:D3}-{1}' -f $step.schema,$short)
  if(Test-Path -LiteralPath $state){
   if(Test-Path -LiteralPath (Join-Path $state 'completed.json')){throw ('STATE_FOREIGN: runtime-head-{0:D3}-{1} completed but is not installed.' -f $step.schema,$short)}
   throw ('RUNTIME_ATTEMPT_RETAINED: runtime-head-{0:D3}-{1} exists without completed.json.' -f $step.schema,$short)
  }
  if(Test-Path -LiteralPath (Join-Path $Context.programEdge ('edge-'+$short))){throw ('RUNTIME_ATTEMPT_RETAINED: edge-'+$short+' exists without its completed step.')}
 }
}
function Get-UpgradeChain([int]$Database,[int]$Runtime,$Kit) {
 # Database equal to the runtime: full steps from the next schema. Database one ahead: that step's
 # database part is done (resume), its backup and runtime parts follow. Anything else is foreign.
 if($Runtime -lt 31 -or $Runtime -gt 38){throw ('STATE_UNSUPPORTED: the kit upgrades schema031..037, installed runtime is '+(Format-UpgradeSchema $Runtime)+'.')}
 if($Database -ne $Runtime -and $Database -ne $Runtime+1){throw ('STATE_FOREIGN: database '+(Format-UpgradeSchema $Database)+' and runtime '+(Format-UpgradeSchema $Runtime)+' do not belong to one step.')}
 for($n=$Runtime+1;$n -le 38;$n++){
  $step=@($Kit.steps|Where-Object {$_.schema -eq $n})
  if($step.Count -ne 1){throw ('KIT_TOO_SHORT: the kit has no step '+('{0:D3}' -f $n)+'.')}
  [pscustomobject]@{schema=$n;sourceCommit=$step[0].sourceCommit;archive=$step[0].archive;archiveSha256=$step[0].archiveSha256;ciProof=$step[0].ciProof;tool=$step[0].tool;operator=$step[0].operator;databaseDone=($n -eq $Database)}
 }
}
function Read-UpgradeDatabase($Context) {
 $code=@'
const{createRequire}=require('node:module');const{Client}=createRequire(process.argv[2]+'/package.json')('pg');(async()=>{const u=new URL(process.env.EDGE_DATABASE_URL??'');if(!['postgres:','postgresql:'].includes(u.protocol)||u.hostname!=='127.0.0.1'||u.port!=='55433'||u.pathname!=='/pickchick_edge'||u.username!=='pickchick_edge_owner'||u.search||u.hash)throw Error('Local owner required');const c=new Client({connectionString:u.href,connectionTimeoutMillis:3000,statement_timeout:30000});c.on('error',()=>{});await c.connect();try{await c.query('BEGIN READ ONLY');const ledger=(await c.query('SELECT scope,version,checksum FROM schema_migrations ORDER BY version')).rows;const branch=(await c.query('SELECT id FROM branch_config')).rows;const systemIdentifier=(await c.query('SELECT system_identifier::text id FROM pg_control_system()')).rows[0].id;console.log(JSON.stringify({ledger,branch,systemIdentifier}));await c.query('ROLLBACK')}finally{await c.end()}})().catch(()=>{console.error('Read-only ledger check failed');process.exitCode=1})
'@
 $saved=$OutputEncoding;try{$OutputEncoding=[Text.UTF8Encoding]::new($false);$out=$code | & $Context.node ('--env-file='+$Context.ownerEnv) '-' $Context.toolsRoot}finally{$OutputEncoding=$saved}
 if($LASTEXITCODE -ne 0){throw 'STATE_UNKNOWN: the read-only database check failed.'}
 return (ConvertFrom-Json -InputObject ((@($out)|ForEach-Object {[string]$_}) -join "`n"))
}
function Get-UpgradeBindings($Context) {
 # The five service XML files every head rebinds; only their application folder is read.
 $paths=@('Edge\edge-0186902\PickChickEdge.xml','FulfillmentWorker\PickChickFulfillmentWorker.xml','MenuSyncWorker\PickChickMenuSyncWorker.xml','DeviceAccess\PickChickDeviceAccessWorker.xml','PosSync\PickChickPosSync.xml')
 foreach($relative in $paths){
  $path=Join-Path $Context.program $relative
  if(-not(Test-Path -LiteralPath $path -PathType Leaf)){throw ('STATE_UNKNOWN: '+$relative+' is missing.')}
  $settings=[Xml.XmlReaderSettings]::new();$settings.DtdProcessing=[Xml.DtdProcessing]::Prohibit;$settings.XmlResolver=$null
  $reader=[Xml.XmlReader]::Create([IO.StringReader]::new([IO.File]::ReadAllText($path)),$settings);$doc=[Xml.XmlDocument]::new();$doc.XmlResolver=$null
  try{$doc.Load($reader)}finally{$reader.Dispose()}
  $nodes=@($doc.SelectNodes('/service/workingdirectory'))
  if($nodes.Count -ne 1){throw ('STATE_UNKNOWN: '+$relative+' has no single working directory.')}
  [string]$nodes[0].InnerText
 }
}
function Read-UpgradeBackup($Context) {
 $r=Invoke-UpgradeScript (Join-Path $Context.windows 'install-edge-backup.ps1') @('-Mode','Inspect')
 if($r.code -ne 0){throw 'STATE_UNKNOWN: install-edge-backup.ps1 -Mode Inspect failed.'}
 return (ConvertFrom-UpgradeJson $r.text)
}
function Get-UpgradeState($Context) {
 $foundation=ConvertFrom-Json -InputObject ([IO.File]::ReadAllText((Join-Path $Context.toolsRoot 'private\foundation-state.json')))
 $branch=[string](Get-UpgradeField $foundation 'branchId')
 if((Get-UpgradeField $foundation 'complete') -ne $true -or $branch -cnotmatch '^[a-f0-9-]{36}$' -or [string](Get-UpgradeField $foundation 'computerName') -ine $env:COMPUTERNAME){throw 'STATE_UNKNOWN: the native foundation of this computer is not complete.'}
 $db=Read-UpgradeDatabase $Context
 $branches=@(Get-UpgradeField $db 'branch')
 if([string](Get-UpgradeField $db 'systemIdentifier') -cne [string](Get-UpgradeField $foundation 'systemIdentifier') -or $branches.Count -ne 1 -or [string](Get-UpgradeField $branches[0] 'id') -cne $branch){throw 'STATE_FOREIGN: the database is not the one of this point.'}
 $database=Get-UpgradeLedgerSchema @(Get-UpgradeField $db 'ledger') $Context.ledger
 $apps=@(Get-UpgradeBindings $Context|Select-Object -Unique)
 if($apps.Count -ne 1){throw 'STATE_FOREIGN: the five services are bound to different runtimes.'}
 $m=[regex]::Match($apps[0],'^C:\\Program Files\\PickChick\\Edge\\edge-([a-f0-9]{7})\\app$')
 if(-not $m.Success){throw 'STATE_UNKNOWN: the services are not bound to a reviewed runtime folder.'}
 $runtime=Get-UpgradeRuntimeSchema (ConvertFrom-Json -InputObject ([IO.File]::ReadAllText((Join-Path $apps[0] 'runtime-manifest.json')))) $m.Groups[1].Value
 $record=Find-UpgradeRecord $Context.edgeTools $runtime.commit $runtime.schema
 $backup=Read-UpgradeBackup $Context
 $destination=[string](Get-UpgradeField $backup 'destination')
 return [pscustomobject]@{database=$database;runtime=$runtime.schema;commit=$runtime.commit;record=$record;branchId=$branch;backupInstalled=([bool](Get-UpgradeField $backup 'taskInstalled') -and [bool]$destination);destination=$destination;backupHealth=(Get-UpgradeField $backup 'health')}
}
function Test-UpgradeSameDisk([string]$Destination) {
 # Owner decision 14.11.2026: until a second disk exists the copies may go to another partition of
 # the system disk (install-edge-backup.ps1 -AllowSameDisk, head -AllowSameDiskBackup), never C:.
 if($Destination -cnotmatch '^[A-Za-z]:\\'){return $false}
 $letter=$Destination.Substring(0,1);if($letter -ieq 'C'){return $false}
 $system=@(Get-Partition -DriveLetter 'C');$backup=@(Get-Partition -DriveLetter $letter)
 return ($system.Count -eq 1 -and $backup.Count -eq 1 -and $system[0].DiskNumber -eq $backup[0].DiskNumber)
}
function Test-UpgradeBackupPlan($Context) {
 # Backups not installed yet: install-edge-backup.ps1 -DryRun validates the destination; nothing persists.
 $arguments=@('-Mode','Install','-BranchId',$Context.branchId,'-Destination',$Context.destination,'-DryRun')
 if($Context.sameDisk){$arguments+='-AllowSameDisk'}
 $r=Invoke-UpgradeScript (Join-Path $Context.windows 'install-edge-backup.ps1') $arguments
 if($r.code -ne 0){throw ('BACKUP_DESTINATION_REFUSED: '+$r.text)}
}

# ---------------------------------------------------------------- side effects (Apply only)

function Invoke-UpgradeProcess([string]$Exe,[string[]]$Arguments) {
 $saved=$ErrorActionPreference;$ErrorActionPreference='Continue'
 try{$out=& $Exe @Arguments 2>&1;$code=$LASTEXITCODE}finally{$ErrorActionPreference=$saved}
 $text=(@($out)|ForEach-Object {[string]$_}) -join "`n"
 foreach($line in @($text -split "`n")){if($line.Trim()){Write-UpgradeLine ('  | '+(Protect-UpgradeText $line))}}
 return [pscustomobject]@{code=$code;text=$text}
}
function Invoke-UpgradeScript([string]$Script,[string[]]$Arguments) {
 $shell=Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
 return (Invoke-UpgradeProcess $shell (@('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',$Script)+$Arguments))
}
function Initialize-UpgradeWork($Context) {
 if(Test-Path -LiteralPath $Context.workRoot){Assert-ProtectedDirectory $Context.workRoot}else{New-ProtectedDirectory $Context.workRoot}
}
function Copy-UpgradeKit($Kit,$Context) {
 # The heads accept only protected local NTFS inputs: the kit is copied into
 # EdgeTools\up038\kit-<id> (Administrators and SYSTEM) and every byte is checked there.
 $target=Join-Path $Context.workRoot ('kit-'+$Kit.id)
 if(-not(Test-Path -LiteralPath $target)){
  $part=$target+'.part'
  if(Test-Path -LiteralPath $part){Assert-ProtectedDirectory $part;Remove-Item -LiteralPath $part -Recurse -Force}
  New-ProtectedDirectory $part
  foreach($path in @($Kit.files.Keys)+@('upgrade-kit.json')){
   $destination=Join-UpgradePath $part $path
   $null=[IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($destination))
   [IO.File]::Copy((Join-UpgradePath $Kit.root $path),$destination,$false)
  }
  Move-Item -LiteralPath $part -Destination $target
 }
 Assert-ProtectedDirectory $target
 foreach($path in @($Kit.files.Keys)){if((Get-UpgradeSha256 (Join-UpgradePath $target $path)) -cne $Kit.files[$path]){throw ('PREPARE_FAILED: the protected kit copy differs at '+$path)}}
 return $target
}
function Test-UpgradeApp([string]$App,$Step) {
 $manifest=ConvertFrom-Json -InputObject ([IO.File]::ReadAllText((Join-Path $App 'runtime-manifest.json')))
 if((Get-UpgradeField $manifest 'sourceCommit') -cne $Step.sourceCommit){throw 'PREPARE_FAILED: the extracted step runtime is of another commit.'}
 $count=0
 foreach($f in @(Get-UpgradeField $manifest 'files')){
  $path=[string]$f.path
  if(-not($path.StartsWith('infra/windows/',[StringComparison]::Ordinal) -or $path.StartsWith('db/edge/migrations/',[StringComparison]::Ordinal))){continue}
  if((Get-UpgradeSha256 (Join-UpgradePath $App $path)) -cne [string]$f.sha256){throw ('PREPARE_FAILED: extracted bytes differ at '+$path)}
  $count++
 }
 if($count -lt $Step.schema+1){throw 'PREPARE_FAILED: the extracted step runtime is incomplete.'}
}
function Expand-UpgradeStep($Step,$Context) {
 # The database tool runs as in the step runbook from <appRoot>\infra\windows of the step archive.
 # Only infra/windows and db/edge/migrations are extracted (the tools import nothing else), with the
 # reviewed archive helpers and every file checked against the runtime manifest.
 $app=Join-Path $Context.workRoot ('a{0:D3}-{1}' -f $Step.schema,$Step.sourceCommit.Substring(0,7))
 if(Test-Path -LiteralPath $app){Assert-ProtectedDirectory $app;Test-UpgradeApp $app $Step;return $app}
 $part=$app+'.part'
 if(Test-Path -LiteralPath $part){Assert-ProtectedDirectory $part;Remove-Item -LiteralPath $part -Recurse -Force}
 New-ProtectedDirectory $part
 Add-Type -AssemblyName System.IO.Compression
 $archive=Open-VerifiedFile (Join-UpgradePath $Context.kitRoot $Step.archive) $Step.archiveSha256
 $zip=[IO.Compression.ZipArchive]::new($archive,[IO.Compression.ZipArchiveMode]::Read,$true)
 try{
  foreach($item in (Get-ArchivePlan $zip 'runtime' $part)){
   $relative=[string]$item.Relative
   if($relative -cne 'runtime-manifest.json' -and -not $relative.StartsWith('infra/windows/',[StringComparison]::Ordinal) -and -not $relative.StartsWith('db/edge/migrations/',[StringComparison]::Ordinal)){continue}
   $null=[IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($item.Target))
   $source=$item.Entry.Open();try{$output=[IO.File]::Open($item.Target,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None);try{$source.CopyTo($output);$output.Flush($true)}finally{$output.Dispose()}}finally{$source.Dispose()}
  }
 }finally{$zip.Dispose();$archive.Dispose()}
 Test-UpgradeApp $part $Step
 Move-Item -LiteralPath $part -Destination $app
 return $app
}
function Suspend-UpgradeBackupTask($Context) {
 $task=Get-ScheduledTask -TaskPath '\PickChick\' -TaskName 'PickChickEdgeBackup' -ErrorAction SilentlyContinue
 if(-not $task){return}
 $null=Disable-ScheduledTask -TaskPath '\PickChick\' -TaskName 'PickChickEdgeBackup'
 # A copy already running finishes first (at most 20 minutes, like the backup tool itself).
 $deadline=[DateTime]::UtcNow.AddMinutes(20)
 while((Get-ScheduledTask -TaskPath '\PickChick\' -TaskName 'PickChickEdgeBackup').State -eq 'Running'){
  if([DateTime]::UtcNow -gt $deadline){throw 'BACKUP_BUSY: the running backup did not finish within 20 minutes.'}
  Start-Sleep -Seconds 5
 }
}
function Resume-UpgradeBackupTask($Context) {
 if(Get-ScheduledTask -TaskPath '\PickChick\' -TaskName 'PickChickEdgeBackup' -ErrorAction SilentlyContinue){$null=Enable-ScheduledTask -TaskPath '\PickChick\' -TaskName 'PickChickEdgeBackup'}
}
function Stop-UpgradeWindow($Context) {
 $services=Get-UpgradeServices
 foreach($name in $services.stable){$s=Get-Service -Name $name -ErrorAction SilentlyContinue;if(-not $s -or $s.Status -ne 'Running'){throw ('STATE_UNKNOWN: '+$name+' must keep running.')}}
 Suspend-UpgradeBackupTask $Context
 foreach($name in $services.stop){
  $s=Get-Service -Name $name -ErrorAction SilentlyContinue
  if(-not $s -or $s.Status -eq 'Stopped'){continue}
  Stop-Service -Name $name -ErrorAction Stop
  (Get-Service -Name $name).WaitForStatus('Stopped',[TimeSpan]::FromSeconds(90))
 }
 foreach($name in $services.stop){$s=Get-Service -Name $name -ErrorAction SilentlyContinue;if($s -and $s.Status -ne 'Stopped'){throw ('STOP_FAILED: '+$name+' did not stop.')}}
}
function Start-UpgradeServices($Context,[string[]]$Names) {
 foreach($name in $Names){
  $s=Get-CimInstance Win32_Service -Filter "Name='$name'"
  if(-not $s -or $s.StartMode -eq 'Disabled'){continue}
  if($s.State -ne 'Running'){Start-Service -Name $name -ErrorAction Stop}
  (Get-Service -Name $name).WaitForStatus('Running',[TimeSpan]::FromSeconds(60))
 }
}
function Test-UpgradeHealth($Context) {
 $deadline=[DateTime]::UtcNow.AddSeconds(90);$ready=$false
 do{
  try{$r=Read-UpdateHttp '/health/ready';$ready=(Get-UpgradeField $r 'service') -ceq 'edge' -and (Get-UpgradeField $r 'ready') -eq $true}catch{$ready=$false}
  if(-not $ready){Start-Sleep -Seconds 2}
 }while(-not $ready -and [DateTime]::UtcNow -lt $deadline)
 if(-not $ready){throw 'HEALTH_FAILED: edge /health/ready did not report ready.'}
 $services=Get-UpgradeServices
 foreach($name in @($services.restore)+@($services.stable)){
  $s=Get-CimInstance Win32_Service -Filter "Name='$name'"
  if($s -and $s.StartMode -ne 'Disabled' -and $s.State -ne 'Running'){throw ('HEALTH_FAILED: '+$name+' is not running.')}
 }
}
function Invoke-UpgradeBackup([int]$Schema,$Context) {
 # The backup tool of this kit (knows 001-038) takes and verifies a copy now; the result must be a
 # fresh ok copy of exactly this schema. Install re-registers the task enabled: it is paused again.
 $arguments=@('-Mode','Install','-BranchId',$Context.branchId,'-Destination',$Context.destination)
 if($Context.sameDisk){$arguments+='-AllowSameDisk'}
 $started=[DateTime]::UtcNow
 try{$r=Invoke-UpgradeScript (Join-Path $Context.windows 'install-edge-backup.ps1') $arguments}finally{Suspend-UpgradeBackupTask $Context}
 if($r.code -ne 0){throw 'BACKUP_FAILED: install-edge-backup.ps1 refused or failed.'}
 $result=ConvertFrom-UpgradeJson $r.text
 $health=Get-UpgradeField $result 'health'
 $at=Get-UpgradeField $health 'lastSuccessAt'
 if($null -ne $at){$at=[DateTime]$at;if($at.Kind -eq [DateTimeKind]::Local){$at=$at.ToUniversalTime()}}
 if((Get-UpgradeField $result 'lastTaskResult') -ne 0 -or (Get-UpgradeField $health 'state') -cne 'ok' -or (Get-UpgradeField $health 'schema') -cne (Format-UpgradeSchema $Schema) -or $null -eq $at -or $at -lt $started.AddMinutes(-1)){throw ('BACKUP_FAILED: no fresh verified '+(Format-UpgradeSchema $Schema)+' copy.')}
 $Context.backupInstalled=$true
 return [pscustomobject]@{schema=(Format-UpgradeSchema $Schema);at=(Format-UpgradeTime $at);destination=$Context.destination}
}
function Invoke-UpgradeDatabase([string]$Mode,$Step,[string]$App,$Context) {
 # Step runbook, item 3: the node of the edge service, the owner environment file (read by node,
 # never printed), <appRoot>\infra\windows\<tool> inspect|apply <toolsRoot> <appRoot> <branch>.
 $tool=Join-Path $App ('infra\windows\'+$Step.tool)
 $r=Invoke-UpgradeProcess $Context.node @(('--env-file='+$Context.ownerEnv),$tool,$Mode,$Context.toolsRoot,$App,$Context.branchId)
 if($r.code -ne 0){throw ((Get-UpgradePhaseCode ('db-'+$Mode))+': '+$Step.tool+' '+$Mode+' refused.')}
 return (ConvertFrom-UpgradeJson $r.text)
}
function Invoke-UpgradeRuntime($Step,$Context,[bool]$DoApply) {
 # Step runbook, item 5: the head of the step from the protected kit, first without -Apply
 # (VERIFIED) then with -Apply (READY); its predecessor is the runtime installed now.
 $arguments=@('-SourceCommit',$Step.sourceCommit,'-RuntimeArchive',(Join-UpgradePath $Context.kitRoot $Step.archive),'-RuntimeSha256',$Step.archiveSha256,'-CiProof',(Join-UpgradePath $Context.kitRoot $Step.ciProof),'-BranchId',$Context.branchId,'-PredecessorCommit',$Context.predecessor)
 if($Context.sameDisk){$arguments+='-AllowSameDiskBackup'}
 if($DoApply){$arguments+='-Apply';$expected='READY:'}else{$expected='VERIFIED:'}
 $r=Invoke-UpgradeScript (Join-Path $Context.windows $Step.operator) $arguments
 if($r.code -ne 0 -or -not $r.text.Contains($expected)){
  if($DoApply){throw ('RUNTIME_APPLY_FAILED: '+$Step.operator+' -Apply did not report READY.')}
  throw ('RUNTIME_VERIFY_REFUSED: '+$Step.operator+' did not report VERIFIED.')
 }
}
function Test-UpgradePredecessorBinding($Context) {
 # True only while all five services are still bound to the runtime installed before this step.
 $app=Join-Path $Context.programEdge ('edge-'+$Context.predecessor.Substring(0,7)+'\app')
 $apps=@(Get-UpgradeBindings $Context)
 return ($apps.Count -eq 5 -and @($apps|Where-Object {$_ -cne $app}).Count -eq 0)
}

# ---------------------------------------------------------------- the run

function Set-UpgradePhase($Context,[string]$Phase) {
 $Context.phase=$Phase
 Write-UpgradeLine ('STEP {0:D3} phase={1}' -f $Context.step,$Phase)
}
function Invoke-UpgradeStep($Step,$Context) {
 $n=[int]$Step.schema;$Context.step=$n
 Set-UpgradePhase $Context 'prepare'
 $app=Expand-UpgradeStep $Step $Context
 Set-UpgradePhase $Context 'stop'
 Stop-UpgradeWindow $Context
 if(-not $Step.databaseDone){
  Set-UpgradePhase $Context 'backup-before'
  $Context.lastBackup=Invoke-UpgradeBackup ($n-1) $Context
  Set-UpgradePhase $Context 'db-inspect'
  $r=Invoke-UpgradeDatabase 'inspect' $Step $app $Context
  if((Get-UpgradeField $r 'migrations') -ne ($n-1) -or (Get-UpgradeField $r 'applied') -ne $false -or (Get-UpgradeField $r 'alreadyInstalled') -ne $false){throw ('DB_INSPECT_REFUSED: '+$Step.tool+' inspect did not see exactly '+(Format-UpgradeSchema ($n-1))+'.')}
  Set-UpgradePhase $Context 'db-apply'
  $r=Invoke-UpgradeDatabase 'apply' $Step $app $Context
  if((Get-UpgradeField $r 'migrations') -ne $n -or (Get-UpgradeField $r 'applied') -ne $true){throw ('DB_APPLY_REFUSED: '+$Step.tool+' apply did not report '+(Format-UpgradeSchema $n)+'.')}
 }
 Set-UpgradePhase $Context 'backup-after'
 $Context.lastBackup=Invoke-UpgradeBackup $n $Context
 Set-UpgradePhase $Context 'runtime-verify'
 Invoke-UpgradeRuntime $Step $Context $false
 Set-UpgradePhase $Context 'runtime-apply'
 Invoke-UpgradeRuntime $Step $Context $true
 $Context.predecessor=$Step.sourceCommit;$Context.runtime=$n;$Context.database=$n
 Set-UpgradePhase $Context 'start'
 Start-UpgradeServices $Context @((Get-UpgradeServices).afterHead)
 Set-UpgradePhase $Context 'health'
 Test-UpgradeHealth $Context
 Write-UpgradeLine ('DONE {0:D3} commit={1}' -f $n,$Step.sourceCommit)
}
function Restore-UpgradeAfterFailure($Context) {
 # Step runbook tables: a refused database step changes nothing, and before a new runtime starts
 # the bindings stay on the previous runtime, which works on the new schema - start the services.
 # After a new runtime started: "investigate forward", nothing is touched here.
 $restore=$Context.phase -cin @('prepare','stop','backup-before','db-inspect','db-apply','backup-after','runtime-verify')
 if($Context.phase -ceq 'runtime-apply'){try{$restore=Test-UpgradePredecessorBinding $Context}catch{$restore=$false}}
 $recovery='left'
 if($restore){
  try{Start-UpgradeServices $Context @((Get-UpgradeServices).restore);Test-UpgradeHealth $Context;$recovery='restored'}catch{$recovery='restore-failed';Write-UpgradeLine ('RECOVERY '+(Protect-UpgradeText $_.Exception.Message))}
 }
 # Copies run again in every case: a backup only reads the database.
 try{Resume-UpgradeBackupTask $Context}catch{Write-UpgradeLine 'RECOVERY the backup task could not be enabled.'}
 return $recovery
}
function Invoke-UpgradeChain($Chain,$Context) {
 foreach($step in $Chain){
  try{$null=Invoke-UpgradeStep $step $Context}
  catch{
   $failure=New-UpgradeFailure $Context ([string]$_.Exception.Message)
   $failure.recovery=Restore-UpgradeAfterFailure $Context
   return $failure
  }
 }
 return $null
}
function New-UpgradeFailure($Context,[string]$Message) {
 $m=[regex]::Match($Message,'^([A-Z][A-Z0-9_]{2,}): ?(.*)$',[Text.RegularExpressions.RegexOptions]::Singleline)
 if($m.Success){$code=$m.Groups[1].Value;$detail=$m.Groups[2].Value}else{$code=Get-UpgradePhaseCode ([string]$Context.phase);$detail=$Message}
 return @{code=$code;detail=(Protect-UpgradeText $detail);step=$Context.step;phase=[string]$Context.phase;recovery='none'}
}
function Complete-UpgradeRun($Context,$Failure,[string]$Message) {
 $result=[ordered]@{ok=($null -eq $Failure);apply=[bool]$Context.apply;kit=$Context.kitId;database=$Context.database;runtime=$Context.runtime;target=38;steps=@($Context.planned);backupInstalled=[bool]$Context.backupInstalled;sameDisk=[bool]$Context.sameDisk;lastBackup=$Context.lastBackup;code=$null;step=$null;phase=$null;recovery=$null;detail=$null}
 if($Failure){
  foreach($key in @('code','step','phase','recovery','detail')){$result[$key]=$Failure[$key]}
  $last='none'
  if($Context.lastBackup){$last=('{0} at={1} destination={2}' -f $Context.lastBackup.schema,$Context.lastBackup.at,$Context.lastBackup.destination)}
  Write-UpgradeLine ('FAILED: {0} step={1:D3} phase={2} recovery={3} lastBackup={4}' -f $Failure.code,[int]$Failure.step,$Failure.phase,$Failure.recovery,$last)
  Write-UpgradeLine ('DETAIL '+$Failure.detail)
 }elseif($Message){Write-UpgradeLine $Message}
 Write-UpgradeLine ('RESULT '+(ConvertTo-Json -InputObject $result -Compress -Depth 4))
 $script:UpgradeResult=[pscustomobject]$result
}
function New-UpgradeContext {
 # Fixed paths of every head (plain strings: the flow tests run this under pwsh on Linux too).
 $program='C:\Program Files\PickChick';$data='C:\ProgramData\PickChick';$tools=$data+'\EdgeTools\edge-0186902'
 return @{program=$program;programEdge=($program+'\Edge');edgeTools=($data+'\EdgeTools');workRoot=($data+'\EdgeTools\up038');toolsRoot=$tools;ownerEnv=($tools+'\private\edge-owner.env');node=($program+'\Edge\edge-0186902\node\node.exe');phase='inspect';step=0;planned=@();lastBackup=$null;apply=$false;backupInstalled=$false;sameDisk=$false;kitId=$null;kitRoot=$null;windows=$null;ledger=@();branchId=$null;predecessor=$null;database=0;runtime=0;destination=$null}
}
function Write-UpgradePlan($Context,$State,$Chain) {
 Write-UpgradeLine ('STATE database={0} runtime={1} commit={2} record={3} branch={4}' -f (Format-UpgradeSchema $State.database),(Format-UpgradeSchema $State.runtime),$State.commit,$State.record,$State.branchId)
 $last='none';if($Context.lastBackup){$last=('{0} at={1}' -f $Context.lastBackup.schema,$Context.lastBackup.at)}
 Write-UpgradeLine ('BACKUP installed={0} destination={1} sameDisk={2} last={3}' -f $Context.backupInstalled,$Context.destination,$Context.sameDisk,$last)
 foreach($step in $Chain){
  $db='pending';if($step.databaseDone){$db='done'}
  Write-UpgradeLine ('PLAN {0:D3} commit={1} database={2} tool={3} operator={4}' -f $step.schema,$step.sourceCommit,$db,$step.tool,$step.operator)
 }
 $services=Get-UpgradeServices
 Write-UpgradeLine ('WINDOW stop={0} keep={1}' -f ($services.stop -join ','),($services.stable -join ','))
}
function Invoke-PointUpgrade([string]$KitRoot,[bool]$DoApply,[string]$Destination) {
 $ctx=New-UpgradeContext;$ctx.apply=$DoApply
 try{
  $kit=Read-UpgradeKit $KitRoot;$ctx.kitId=$kit.id
  $ctx.windows=Join-UpgradePath $KitRoot 'windows'
  $ctx.ledger=@(Read-UpgradeLedgerFile (Join-UpgradePath $KitRoot 'windows/native-edge-backup-ledger.json'))
  foreach($step in $kit.steps){Test-UpgradeStepArchive $kit $step $ctx.ledger}
  $state=Get-UpgradeState $ctx
  $ctx.branchId=$state.branchId;$ctx.predecessor=$state.commit;$ctx.database=$state.database;$ctx.runtime=$state.runtime
  $health=$state.backupHealth
  if($state.backupInstalled -and (Get-UpgradeField $health 'lastSuccessAt')){$ctx.lastBackup=[pscustomobject]@{schema=[string](Get-UpgradeField $health 'schema');at=(Format-UpgradeTime (Get-UpgradeField $health 'lastSuccessAt'));destination=$state.destination}}
  $ctx.backupInstalled=[bool]$state.backupInstalled
  if($state.backupInstalled){
   if($Destination -and $Destination -cne $state.destination){throw 'BACKUP_DESTINATION_MISMATCH: backups already go to another folder; change it with install-edge-backup.ps1 first.'}
   $ctx.destination=$state.destination
  }elseif($Destination){$ctx.destination=$Destination}
  else{throw 'BACKUP_NOT_INSTALLED: database backups are not installed; give the backup folder (-BackupDestination).'}
  # The heads accept only a local backup disk (Assert-HeadBackupDisk), never a network share or C:.
  if($ctx.destination -cnotmatch '^[A-Za-z]:\\[^\\]' -or $ctx.destination.Substring(0,1) -ieq 'C'){throw 'BACKUP_DESTINATION_UNSUPPORTED: the backup folder must be on a local drive other than C:.'}
  $ctx.sameDisk=[bool](Test-UpgradeSameDisk $ctx.destination)
  $chain=@(Get-UpgradeChain $state.database $state.runtime $kit)
  $ctx.planned=@($chain|ForEach-Object {[int]$_.schema})
  Test-UpgradeAttempts $ctx $chain
  Write-UpgradePlan $ctx $state $chain
  if($chain.Count -and -not $ctx.backupInstalled){Test-UpgradeBackupPlan $ctx}
 }catch{
  Complete-UpgradeRun $ctx (New-UpgradeFailure $ctx ([string]$_.Exception.Message)) ''
  return
 }
 if(-not $chain.Count){Complete-UpgradeRun $ctx $null 'READY: schema038 is already installed; nothing to do.';return}
 if(-not $DoApply){Complete-UpgradeRun $ctx $null ('INSPECTED: kit {0}; {1} -> schema038 in {2} step(s); nothing was changed.' -f $kit.id,(Format-UpgradeSchema $state.runtime),$chain.Count);return}
 try{
  $ctx.phase='prepare'
  Initialize-UpgradeWork $ctx
  $ctx.kitRoot=Copy-UpgradeKit $kit $ctx
  $ctx.windows=Join-UpgradePath $ctx.kitRoot 'windows'
 }catch{
  # Nothing is stopped yet.
  Complete-UpgradeRun $ctx (New-UpgradeFailure $ctx ([string]$_.Exception.Message)) ''
  return
 }
 $failure=Invoke-UpgradeChain $chain $ctx
 if($failure){Complete-UpgradeRun $ctx $failure '';return}
 Resume-UpgradeBackupTask $ctx
 Complete-UpgradeRun $ctx $null ('READY: schema038 and its runtime installed through {0} step(s); backups enabled.' -f $chain.Count)
}

$script:UpgradeResult=$null
try{
 if([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT -or -not [Environment]::Is64BitProcess -or $PSVersionTable.PSEdition -cne 'Desktop'){throw 'HOST_UNSUPPORTED: use x64 Windows PowerShell 5.1.'}
 if(-not ([Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)){throw 'HOST_UNSUPPORTED: run as administrator.'}
 $script:OperatorSid=[Security.Principal.WindowsIdentity]::GetCurrent().User
 foreach($d in (Import-RuntimeFunctions (Join-Path $PSScriptRoot 'install-native-foundation.ps1') '6addec134f3c5aa548406286ccf061722360cc968dee1d34743365ad61d62af5' @('Assert-LocalNtfsPath','Open-VerifiedFile','Assert-ArchiveName','Get-ArchivePlan','New-ProtectedDirectory','Assert-ProtectedDirectory'))){. ([scriptblock]::Create($d))}
 foreach($d in (Import-RuntimeFunctions (Join-Path $PSScriptRoot 'update-native-service.ps1') '96c2b48c103d8ae74b055468c791ae048c0edb13f2093e0b26c8df2d94acdcea' @('Read-UpdateHttp'))){. ([scriptblock]::Create($d))}
 foreach($d in (Import-RuntimeFunctions (Join-Path $PSScriptRoot 'update-native-unified-menu.ps1') 'b764a8733224f951ad1543d9d1b18bf7ac269b1e034a1fbadbefbba488f903ef' @('Assert-UnifiedCi'))){. ([scriptblock]::Create($d))}
}catch{
 $code='HOST_UNSUPPORTED';if(-not $_.Exception.Message.StartsWith('HOST_UNSUPPORTED')){$code='KIT_INVALID'}
 Write-UpgradeLine ('FAILED: {0} step=000 phase=inspect recovery=none lastBackup=none' -f $code)
 Write-UpgradeLine ('DETAIL '+(Protect-UpgradeText $_.Exception.Message))
 Write-UpgradeLine ('RESULT '+(ConvertTo-Json -InputObject ([ordered]@{ok=$false;apply=[bool]$Apply;code=$code;step=0;phase='inspect';recovery='none';detail=(Protect-UpgradeText $_.Exception.Message)}) -Compress))
 exit 1
}
if(-not $Kit){$Kit=Split-Path -Parent $PSScriptRoot}
$null=Invoke-PointUpgrade $Kit ([bool]$Apply) $BackupDestination
if($null -eq $script:UpgradeResult -or -not $script:UpgradeResult.ok){exit 1}
exit 0
