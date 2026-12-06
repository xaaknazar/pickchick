#Requires -Version 5.1
#Requires -RunAsAdministrator
<# Switch the native runtimes from the installed schema037 runtime (operator head-037, or a clean
point install at schema037 by install-point-server.ps1 and install-point-services.ps1) to the
reviewed runtime with the receipt texts of the point settings ("Nastroyki tochki", owner
05.12.2026; docs/operations/backoffice-admin.md), after the database already holds exactly
schema038. Default is inspection. No SQL is executed: migration 038 (the register settings
snapshots CHECK widened to schema 4 with the receipt block; no new table, no new rights) is
applied earlier by the guarded database tool (receipt-texts-upgrade-db.mjs) with every writer
stopped. No environment, identity, prices, catalog, flags, terminal link, LAN gateway or POS
installation changes. EDGE_REGISTER_SETTINGS_SYNC_MODE and EDGE_STAFF_ROSTER_SYNC_MODE of the
menu-sync worker must stay absent or auto. Runs only with every native writer stopped and the
shared native maintenance lease. Binary rollback is possible only before any new process starts;
after startup, retain the candidate and investigate forward. The predecessor never asks for
schema 4 and keeps taking the schema 3 form; the candidate asks for schema 4 and prints the
receipt texts once the owner saved them. A rollback of 038 itself is the restore of the verified
schema037 copy.
#>
[CmdletBinding()]
param(
 [Parameter(Mandatory=$true)][ValidatePattern('^[a-f0-9]{40}$')][string]$SourceCommit,
 [Parameter(Mandatory=$true)][string]$RuntimeArchive,
 [Parameter(Mandatory=$true)][ValidatePattern('^[a-f0-9]{64}$')][string]$RuntimeSha256,
 [Parameter(Mandatory=$true)][string]$CiProof,
 [Parameter(Mandatory=$true)][guid]$BranchId,
 [Parameter(Mandatory=$true)][ValidatePattern('^[a-f0-9]{40}$')][string]$PredecessorCommit,
 [switch]$AllowSameDiskBackup,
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
function Get-TextSha256([string]$Text) {
 $h=[Security.Cryptography.SHA256]::Create()
 try{return [BitConverter]::ToString($h.ComputeHash([Text.UTF8Encoding]::new($false).GetBytes($Text))).Replace('-','').ToLowerInvariant()}finally{$h.Dispose()}
}
function New-RuntimeBinding([string]$Text,[string]$ExpectedHash,[string]$Name,[string]$OldApp,[string]$NewApp) {
 if((Get-TextSha256 $Text) -cne $ExpectedHash){throw 'Installed XML differs from inspected baseline.'}
 $settings=[Xml.XmlReaderSettings]::new();$settings.DtdProcessing=[Xml.DtdProcessing]::Prohibit;$settings.XmlResolver=$null
 $reader=[Xml.XmlReader]::Create([IO.StringReader]::new($Text),$settings);$doc=[Xml.XmlDocument]::new();$doc.XmlResolver=$null
 try{$doc.Load($reader)}finally{$reader.Dispose()}
 foreach($key in @('id','executable','workingdirectory','arguments','serviceaccount')){if(@($doc.service.SelectNodes($key)).Count -ne 1){throw 'Ambiguous service binding.'}}
 if($doc.service.id -cne $Name -or $doc.service.executable -cne $script:node -or $doc.service.workingdirectory -cne $OldApp -or $doc.service.serviceaccount.user -cne 'LocalService' -or $doc.service.serviceaccount.domain -cne 'NT AUTHORITY'){throw 'Service identity differs.'}
 if(-not $doc.service.arguments.Contains($OldApp)){throw 'Runtime argument missing.'}
 # Only immutable application paths change; all flags, identity and config paths remain exact.
 $doc.SelectSingleNode('/service/workingdirectory').InnerText=$NewApp
 $doc.SelectSingleNode('/service/arguments').InnerText=$doc.service.arguments.Replace($OldApp,$NewApp)
 return $doc.OuterXml
}
function Get-HeadBinding([string]$Current,[string]$Original,[string]$Name,[string]$PredecessorApp,[string]$NewApp,[string]$OriginalApp) {
 # The installed XML must be exactly what the predecessor operator (head-037) wrote
 # from its saved original: that original with only its application path replaced by the
 # predecessor runtime. Anything else is a foreign change and is never rebound.
 $settings=[Xml.XmlReaderSettings]::new();$settings.DtdProcessing=[Xml.DtdProcessing]::Prohibit;$settings.XmlResolver=$null
 $reader=[Xml.XmlReader]::Create([IO.StringReader]::new($Original),$settings);$doc=[Xml.XmlDocument]::new();$doc.XmlResolver=$null
 try{$doc.Load($reader)}finally{$reader.Dispose()}
 if(@($doc.service.SelectNodes('workingdirectory')).Count -ne 1){throw 'Ambiguous service binding.'}
 # PowerShell names are case-insensitive: the saved path must not be called $originalApp.
 $savedApp=[string]$doc.service.workingdirectory
 if($savedApp -cne $OriginalApp -or $savedApp -ceq $PredecessorApp -or $savedApp -ceq $NewApp){throw 'Predecessor original binding required.'}
 $expected=New-RuntimeBinding $Original (Get-TextSha256 $Original) $Name $savedApp $PredecessorApp
 if($Current -cne $expected){throw 'Installed XML differs from the predecessor result.'}
 return New-RuntimeBinding $Current (Get-TextSha256 $Current) $Name $PredecessorApp $NewApp
}
function Read-RuntimeLedger {
 $code=@'
const{createRequire}=require('node:module');const{Client}=createRequire(process.argv[2]+'/package.json')('pg');(async()=>{const u=new URL(process.env.EDGE_DATABASE_URL??'');if(!['postgres:','postgresql:'].includes(u.protocol)||u.hostname!=='127.0.0.1'||u.port!=='55433'||u.pathname!=='/pickchick_edge'||u.username!=='pickchick_edge_owner'||u.search||u.hash)throw Error('Local owner required');const c=new Client({connectionString:u.href,connectionTimeoutMillis:3000,statement_timeout:30000});c.on('error',()=>{});await c.connect();try{await c.query('BEGIN READ ONLY');const ledger=(await c.query('SELECT scope,version,checksum FROM schema_migrations ORDER BY version')).rows;const branch=(await c.query('SELECT id FROM branch_config')).rows;const systemIdentifier=(await c.query('SELECT system_identifier::text id FROM pg_control_system()')).rows[0].id;console.log(JSON.stringify({ledger,branch,systemIdentifier}));await c.query('ROLLBACK')}finally{await c.end()}})().catch(()=>{console.error('Read-only ledger check failed');process.exitCode=1})
'@
 $saved=$OutputEncoding;try{$OutputEncoding=[Text.UTF8Encoding]::new($false);$out=$code | & $script:node ('--env-file='+$script:ownerEnv) '-' $script:oldEdge}finally{$OutputEncoding=$saved}
 if($LASTEXITCODE -ne 0){throw 'Read-only ledger failed.'};return ($out|ConvertFrom-Json)
}
function Assert-RuntimeLedger($Actual,$Expected) {
 if(@($Actual).Count -ne @($Expected).Count){throw 'Ledger length differs.'}
 for($i=0;$i -lt @($Expected).Count;$i++){foreach($key in @('scope','version','checksum')){if($Actual[$i].$key -cne $Expected[$i].$key){throw 'Migration history differs.'}}}
}
function Assert-HeadMigrationSet($Ledger) {
 # The reviewed ledger file is pinned by SHA-256 (Assert-HeadToolPins). This step takes its
 # first 38 rows, ending with 037 and 038 (rows after 038 belong to their own operators). The read is
 # not wrapped in @(): Windows PowerShell 5.1 emits a JSON array as one object, and @() around
 # the pipeline would hold it as one element.
 $reviewed=Get-Content (Join-Path $PSScriptRoot 'native-edge-backup-ledger.json') -Raw|ConvertFrom-Json
 if(@($reviewed).Count -lt 38){throw 'Reviewed schema038 ledger required.'}
 $expected=@($reviewed[0..37])
 if($expected[36].version -cne '037_edge_event_journal.sql' -or $expected[36].checksum -cne '40ad0cfd0c9a6a0fb4760fe08e0c80515277d9b47a971a1cfcec490e618c0965' -or $expected[37].version -cne '038_edge_receipt_texts.sql' -or $expected[37].checksum -cne 'a9f05e72413e20ae3c5eff696f9664b8af3509fc17637101fdcef62049886cbe'){throw 'Reviewed schema038 ledger required.'}
 Assert-RuntimeLedger $Ledger $expected
}
function Assert-HeadPredecessor($Completed,[string]$Predecessor) {
 # Operator head-037 writes this record only after runtime, schema and backup checks passed and
 # the candidate started. Its schema is a JSON number: Int32 in Windows PowerShell 5.1, Int64 in
 # PowerShell 7; the text "37" is refused.
 if($null -eq $Completed -or $Completed.sourceCommit -cne $Predecessor -or $Completed.predecessorCommit -cnotmatch '^[a-f0-9]{40}$' -or ($Completed.schema -isnot [int] -and $Completed.schema -isnot [long]) -or $Completed.schema -ne 37 -or $Completed.databasePreserved -isnot [bool] -or $Completed.databasePreserved -ne $true -or $Completed.environmentChanged -isnot [bool] -or $Completed.environmentChanged -ne $false){throw 'Completed schema037 runtime of the exact predecessor required.'}
}
function Assert-PointInstallPredecessor($Completed,$Services,[string]$Predecessor) {
 # A clean point install (docs/operations/point-server-install.md, Layout) leaves one record
 # instead of the ladder chain: completed.json of the core phase (sourceCommit = the installed
 # runtime, schema) and services.json of the services phase. Its runtime has no predecessor of
 # its own, so no predecessorCommit, databasePreserved or environmentChanged is asked for.
 if($null -eq $Completed -or $Completed.sourceCommit -cne $Predecessor -or ($Completed.schema -isnot [int] -and $Completed.schema -isnot [long]) -or $Completed.schema -ne 37){throw 'Completed schema037 point install of the exact predecessor required.'}
 if($null -eq $Services -or $Services.sourceCommit -cne $Predecessor -or $Services.phase -cne 'services'){throw 'Completed services phase of the point install required.'}
 foreach($name in @('PickChickDeviceAccessWorker','PickChickMenuSyncWorker','PickChickFulfillmentWorker','PickChickPosSync')){if(@($Services.services) -cnotcontains $name){throw 'Completed services phase of the point install required.'}}
}
function Get-PointInstallBinding([string]$Current,$Original,[string]$Name,[string]$PredecessorApp,[string]$NewApp) {
 # The point install binds every service directly to its own runtime. Where its record keeps the
 # XML it wrote (original-<i>.xml), the installed XML must still be exactly that text; every
 # binding must be the predecessor runtime under LocalService with only the path rebound.
 if($null -ne $Original -and $Current -cne [string]$Original){throw 'Installed XML differs from the point install record.'}
 return New-RuntimeBinding $Current (Get-TextSha256 $Current) $Name $PredecessorApp $NewApp
}
function Assert-HeadRegisterSettingsMode([string]$EnvText,[string]$XmlText,$MachineValue) {
 # The operator never edits the environment. The menu-sync worker reads
 # EDGE_REGISTER_SETTINGS_SYNC_MODE (absent = auto): in auto it asks the cloud for settings
 # schema 1, 2, 3 or 4 (3 once 034, 4 once 038 is in the ledger) and stays idle on a 404. Any other
 # value, a second line or a value from the service XML or the machine environment is a foreign setting; values are never printed.
 $lines=@($EnvText -split "`r?`n"|Where-Object {$_ -match 'EDGE_REGISTER_SETTINGS_SYNC_MODE' -and -not $_.TrimStart().StartsWith('#')})
 if($lines.Count -gt 1 -or ($lines.Count -eq 1 -and $lines[0] -cne 'EDGE_REGISTER_SETTINGS_SYNC_MODE=auto')){throw 'Register settings sync must stay auto.'}
 if($XmlText -match 'EDGE_REGISTER_SETTINGS_SYNC_MODE' -or ($null -ne $MachineValue -and $MachineValue -cne 'auto')){throw 'Register settings sync must stay auto.'}
}
function Assert-HeadStaffRosterMode([string]$EnvText,[string]$XmlText,$MachineValue) {
 # The operator never edits the environment. The menu-sync worker reads
 # EDGE_STAFF_ROSTER_SYNC_MODE (absent = auto): in auto it asks the cloud for the staff roster
 # once 035 and its rights are in place and stays idle on a 404. Any other value, a second line or
 # a value from the service XML or the machine environment is a foreign setting; values are never
 # printed.
 $lines=@($EnvText -split "`r?`n"|Where-Object {$_ -match 'EDGE_STAFF_ROSTER_SYNC_MODE' -and -not $_.TrimStart().StartsWith('#')})
 if($lines.Count -gt 1 -or ($lines.Count -eq 1 -and $lines[0] -cne 'EDGE_STAFF_ROSTER_SYNC_MODE=auto')){throw 'Staff roster sync must stay auto.'}
 if($XmlText -match 'EDGE_STAFF_ROSTER_SYNC_MODE' -or ($null -ne $MachineValue -and $MachineValue -cne 'auto')){throw 'Staff roster sync must stay auto.'}
}
function Assert-HeadBackupDisk([string]$Destination,[bool]$SameDiskAllowed=$false) {
 $null=Assert-LocalNtfsPath $Destination
 if($Destination -cnotmatch '^[A-Za-z]:\\'){throw 'A separate local backup disk is required.'}
 $system=@(Get-Partition -DriveLetter 'C');$backup=@(Get-Partition -DriveLetter $Destination.Substring(0,1))
 if($system.Count -ne 1 -or $backup.Count -ne 1){throw 'Backup must be on a different physical disk.'}
 # Owner decision 14.11.2026 (-AllowSameDiskBackup): another partition of the system disk, never C itself.
 if($system[0].DiskNumber -eq $backup[0].DiskNumber -and (-not $SameDiskAllowed -or $Destination.Substring(0,1) -ieq 'C')){throw 'Backup must be on a different physical disk.'}
 $disk=Get-Disk -Number $backup[0].DiskNumber
 if($disk.IsOffline -or $disk.IsReadOnly){throw 'Backup disk is not writable and online.'}
}
function Assert-HeadBackupHealth($Proof,[DateTime]$Since) {
 # After 038 the backup tool of this release takes a verified schema038 copy.
 if($Proof.lastTaskResult -ne 0 -or $null -eq $Proof.health -or $Proof.health.state -cne 'ok' -or $Proof.health.stale -or $Proof.health.schema -cne 'schema038' -or $null -eq $Proof.health.lastSuccessAt -or [DateTime]$Proof.health.lastSuccessAt -lt $Since){throw 'Fresh encrypted schema038 backup not confirmed.'}
}
function Assert-HeadWritersStopped {
 # The window stops every writer before 038 and keeps them stopped until this switch
 # (runbook docs/operations/backoffice-admin.md).
 foreach($name in $script:writers){
  $s=Get-Service $name
  if($s.Status -ne 'Stopped'){throw 'Native writers must stay stopped until the runtime switch.'}
  if(@($s.DependentServices|Where-Object {$_.Status -ne 'Stopped'}).Count){throw 'Unreviewed active service dependency.'}
 }
}
function Register-RuntimeTunnel {
 # The cloud tunnel may restart on its own during a step (Assert-RuntimeNeighbor), but its wrapper,
 # account and configuration may not change: the configuration joins the preserved files.
 $s=Get-CimInstance Win32_Service -Filter "Name='PickChickFulfillmentTunnel'"
 $xml=[IO.Path]::ChangeExtension($s.PathName.Trim('"'),'.xml')
 if(-not(Test-Path -LiteralPath $xml -PathType Leaf)){throw 'Tunnel configuration absent.'}
 $script:tunnelImage=$s.PathName;$script:tunnelAccount=$s.StartName
 $script:preserved[$xml]=(Get-FileHash -LiteralPath $xml -Algorithm SHA256).Hash
}
function Assert-RuntimeNeighbor([string]$Name,[int]$Expected) {
 # Cashier window 14.11.2026: the cloud SSH tunnel is restarted by its service wrapper after
 # every network reset (6-19 times a day on that cashier), which stopped step 024 mid-way. Such a
 # restart is not a concurrent change of the edge: the same wrapper under the same account must be
 # running again within three minutes and its new process is then the expected one. The tunnel
 # registration is compared before every accepted result, also with an unchanged process. Every
 # other neighbour, PostgreSQL first of all, must keep its process.
 $tunnel=$Name -ceq 'PickChickFulfillmentTunnel'
 for($i=0;$i -le 60;$i++){
  if($i){Start-Sleep -Seconds 3}
  $s=Get-CimInstance Win32_Service -Filter "Name='$Name'"
  if($tunnel -and $s -and ($s.PathName -cne $script:tunnelImage -or $s.StartName -cne $script:tunnelAccount)){throw 'Unrelated service changed.'}
  if($s -and $s.State -ceq 'Running' -and $s.ProcessId -eq $Expected){return $Expected}
  if(-not $tunnel){throw 'Unrelated service changed.'}
  if($s -and $s.State -ceq 'Running' -and $s.ProcessId -gt 0){return [int]$s.ProcessId}
 }
 throw 'Cloud tunnel did not return within three minutes.'
}
function Assert-RuntimePreserved {
 # Accepting a restarted tunnel may have waited for minutes: files and every neighbour are checked
 # again until one whole pass sees no change.
 for($pass=0;$pass -lt 4;$pass++){
  foreach($path in $script:preserved.Keys){if((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -cne $script:preserved[$path]){throw 'Configuration or identity changed.'}}
  $moved=$false
  foreach($name in @($script:neighbors.Keys)){$current=Assert-RuntimeNeighbor $name $script:neighbors[$name];if($current -ne $script:neighbors[$name]){$script:neighbors[$name]=$current;$moved=$true}}
  if(-not $moved){return}
 }
 throw 'Cloud tunnel keeps restarting.'
}
function Assert-HeadBindings($Bindings) {
 $old=$true;$new=$true
 foreach($binding in $Bindings){
  $actual=[IO.File]::ReadAllText($binding[0])
  $old=$old -and ($actual -ceq $binding[1]);$new=$new -and ($actual -ceq $binding[2])
 }
 if(@($Bindings).Count -ne $script:bindingCount -or (-not $old -and -not $new)){throw 'Mixed or foreign bindings retained; services left stopped for inspection.'}
 if($old){return 'old'}else{return 'candidate'}
}
function Invoke-HeadRuntimeSwitch($Bindings,$Ledger) {
 # Nothing starts unless every XML holds the candidate and the database still holds the
 # reviewed schema038. A failed switch restores every predecessor binding and leaves the writers
 # stopped; the window then starts the unchanged predecessor again (038 adds no table it reads).
 Assert-HeadWritersStopped;Assert-RuntimePreserved;Assert-RuntimeLedger (Read-RuntimeLedger).ledger $Ledger
 try{foreach($b in $Bindings){Replace-UnifiedXml $b[0] $b[1] $b[2]}}catch{Restore-UnifiedBindings $Bindings;throw}
 if((Assert-HeadBindings $Bindings) -cne 'candidate'){throw 'Candidate bindings not in place; services left stopped.'}
 Assert-RuntimePreserved;Assert-RuntimeLedger (Read-RuntimeLedger).ledger $Ledger
 # From the first start on, the candidate may write; old binaries are never restored automatically.
 $failed=@()
 foreach($name in $script:startOrder){try{if((Get-Service $name).Status -ne 'Running'){Start-Service $name};(Get-Service $name).WaitForStatus('Running',[TimeSpan]::FromSeconds(35))}catch{$failed+=$name}}
 if($failed.Count){throw ('Candidate service start needs inspection: '+($failed -join ', '))}
}
function Assert-HeadToolPins {
 foreach($pin in $script:headPins.GetEnumerator()){
  if((Get-FileHash (Join-Path $PSScriptRoot $pin.Key) -Algorithm SHA256).Hash.ToLowerInvariant() -cne $pin.Value){throw 'Head runtime delivery tool drift.'}
 }
}

$script:headPins=@{
 'native-edge-backup-ledger.json'='ebbe1f7ca432c22b8672e60c5aeaeec870002d94f012cb90989e8e843e474a1b'
 'install-edge-backup.ps1'='45b36cab5e44ebcd27cb43fa7534be9b8f0372de2d2735027c2ce9b91a39e7e0'
}
$script:writers=@('PickChickPosSync','PickChickFulfillmentWorker','PickChickMenuSyncWorker','PickChickDeviceAccessWorker','PickChickKitchenLink','PickChickEdge')
$script:startOrder=@('PickChickEdge','PickChickKitchenLink','PickChickDeviceAccessWorker','PickChickMenuSyncWorker','PickChickFulfillmentWorker','PickChickPosSync')

if([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT -or -not [Environment]::Is64BitProcess -or $PSVersionTable.PSEdition -cne 'Desktop'){throw 'Elevated x64 Windows PowerShell 5.1 required.'}
$script:OperatorSid=[Security.Principal.WindowsIdentity]::GetCurrent().User
foreach($d in (Import-RuntimeFunctions (Join-Path $PSScriptRoot 'install-native-foundation.ps1') '6addec134f3c5aa548406286ccf061722360cc968dee1d34743365ad61d62af5' @('Assert-LocalNtfsPath','Open-VerifiedFile','Assert-ArchiveName','Get-ArchivePlan','New-ProtectedDirectory','Assert-ProtectedDirectory'))){. ([scriptblock]::Create($d))}
foreach($d in (Import-RuntimeFunctions (Join-Path $PSScriptRoot 'update-native-service.ps1') '96c2b48c103d8ae74b055468c791ae048c0edb13f2093e0b26c8df2d94acdcea' @('Assert-UpdateAcl','Write-UpdateText','Read-UpdateHttp'))){. ([scriptblock]::Create($d))}
foreach($d in (Import-RuntimeFunctions (Join-Path $PSScriptRoot 'update-native-unified-menu.ps1') 'b764a8733224f951ad1543d9d1b18bf7ac269b1e034a1fbadbefbba488f903ef' @('Assert-UnifiedCi','Enter-UnifiedMaintenanceLock','Replace-UnifiedXml','Restore-UnifiedBindings','Get-UnifiedEntryHash','Wait-UnifiedReady'))){. ([scriptblock]::Create($d))}
$program='C:\Program Files\PickChick';$data='C:\ProgramData\PickChick'
$script:node=Join-Path $program 'Edge\edge-0186902\node\node.exe'
$script:toolsRoot=Join-Path $data 'EdgeTools\edge-0186902';$script:ownerEnv=Join-Path $toolsRoot 'private\edge-owner.env'
if($PredecessorCommit -ceq $SourceCommit){throw 'Exact distinct reviewed predecessor required.'}
$script:oldEdge=Join-Path $program ('Edge\edge-'+$PredecessorCommit.Substring(0,7)+'\app')
# The predecessor state of the predecessor commit: the completed run of operator head-037 or the
# clean point install of that runtime at schema037 (point-server-install.md, Layout). Exactly one.
$steps=@(@('runtime-head-037-','point-install-')|ForEach-Object {Join-Path $data ('EdgeTools\'+$_+$PredecessorCommit.Substring(0,7))}|Where-Object {Test-Path -LiteralPath $_})
if($steps.Count -ne 1){throw 'Exactly one completed schema037 runtime state of the predecessor required.'}
$step037=$steps[0];$pointInstall=(Split-Path $step037 -Leaf) -ceq ('point-install-'+$PredecessorCommit.Substring(0,7))
$newRoot=Join-Path $program ('Edge\edge-'+$SourceCommit.Substring(0,7));$script:newApp=Join-Path $newRoot 'app'
$stateRoot=Join-Path $data ('EdgeTools\runtime-head-038-'+$SourceCommit.Substring(0,7))
if((Test-Path $newRoot) -or (Test-Path $stateRoot)){throw 'Existing attempt retained; inspect outcome, no replay.'}
Assert-ProtectedDirectory $step037
foreach($p in @($CiProof,$script:ownerEnv)){Assert-UpdateAcl $p}
# No interrupted predecessor is accepted here: head-037 and the point install write completed.json
# after their checks.
$completedPath=Join-Path $step037 'completed.json'
if(-not(Test-Path -LiteralPath $completedPath)){throw 'Completed schema037 runtime of the exact predecessor required.'}
Assert-UpdateAcl $completedPath;$previous=Get-Content $completedPath -Raw|ConvertFrom-Json
if($pointInstall){
 $servicesPath=Join-Path $step037 'services.json';if(-not(Test-Path -LiteralPath $servicesPath)){throw 'Completed services phase of the point install required.'}
 Assert-UpdateAcl $servicesPath;Assert-PointInstallPredecessor $previous (Get-Content $servicesPath -Raw|ConvertFrom-Json) $PredecessorCommit
 # The point install has no KitchenLink of the ladder; one that exists is a writer like there.
 if(-not(Get-Service 'PickChickKitchenLink' -ErrorAction SilentlyContinue)){$script:writers=@($script:writers|Where-Object {$_ -cne 'PickChickKitchenLink'});$script:startOrder=@($script:startOrder|Where-Object {$_ -cne 'PickChickKitchenLink'})}
}
else{
 Assert-HeadPredecessor $previous $PredecessorCommit;$originalApp=Join-Path $program ('Edge\edge-'+$previous.predecessorCommit.Substring(0,7)+'\app')
 # A head-037 that followed a clean point install, directly or through head-036, head-035,
 # head-034, head-033, head-032 and head-031 (the test monoblock: point install at 030, head-031,
 # head-032, head-033, head-034, head-035, head-036, head-037), found no KitchenLink either. The
 # older records are read along predecessorKind (at most six steps back), never written.
 $fromInstall=$previous.predecessorKind -ceq 'point-install';$kind=$previous.predecessorKind;$commit=$previous.predecessorCommit
 for($back=0;$back -lt 6 -and -not $fromInstall -and $kind -cin @('runtime-head-036','runtime-head-035','runtime-head-034','runtime-head-033','runtime-head-032','runtime-head-031') -and $commit -cmatch '^[a-f0-9]{40}$';$back++){
  $older=Join-Path $data ('EdgeTools\'+$kind+'-'+$commit.Substring(0,7)+'\completed.json')
  if(-not(Test-Path -LiteralPath $older)){break}
  Assert-UpdateAcl $older;$record=Get-Content $older -Raw|ConvertFrom-Json
  $fromInstall=$record.predecessorKind -ceq 'point-install';$kind=$record.predecessorKind;$commit=$record.predecessorCommit
 }
 if($fromInstall -and -not(Get-Service 'PickChickKitchenLink' -ErrorAction SilentlyContinue)){$script:writers=@($script:writers|Where-Object {$_ -cne 'PickChickKitchenLink'});$script:startOrder=@($script:startOrder|Where-Object {$_ -cne 'PickChickKitchenLink'})}
}
$ci=Get-Content $CiProof -Raw|ConvertFrom-Json;Assert-UnifiedCi $ci $SourceCommit
$foundation=Get-Content (Join-Path $toolsRoot 'private\foundation-state.json') -Raw|ConvertFrom-Json
if(!$foundation.complete -or $foundation.branchId -cne $BranchId.ToString() -or $foundation.computerName -ine $env:COMPUTERNAME){throw 'Foreign foundation.'}
Assert-HeadWritersStopped
# Same five services and order as operator head-037, which saved the original-<i>.xml of every
# one of them (bound to its own predecessor runtime) before it bound the schema037 runtime; the
# point install keeps original-0.xml (Edge) and binds all five to its runtime directly.
$specs=@(
 @('PickChickEdge','Edge\edge-0186902\PickChickEdge.xml'),
 @('PickChickFulfillmentWorker','FulfillmentWorker\PickChickFulfillmentWorker.xml'),
 @('PickChickMenuSyncWorker','MenuSyncWorker\PickChickMenuSyncWorker.xml'),
 @('PickChickDeviceAccessWorker','DeviceAccess\PickChickDeviceAccessWorker.xml'),
 @('PickChickPosSync','PosSync\PickChickPosSync.xml')
)
$script:bindingCount=$specs.Count
$bindings=@();$script:preserved=@{};$script:neighbors=@{}
for($i=0;$i -lt $specs.Count;$i++){$spec=$specs[$i];$path=Join-Path $program $spec[1];Assert-UpdateAcl $path 'ReadAndExecute'
 $text=[IO.File]::ReadAllText($path)
 $original=Join-Path $step037 ('original-'+$i+'.xml')
 if($pointInstall){$saved=$null;if($i -eq 0 -or (Test-Path -LiteralPath $original)){Assert-UpdateAcl $original;$saved=[IO.File]::ReadAllText($original)};$next=Get-PointInstallBinding $text $saved $spec[0] $script:oldEdge $script:newApp}
 else{Assert-UpdateAcl $original;$next=Get-HeadBinding $text ([IO.File]::ReadAllText($original)) $spec[0] $script:oldEdge $script:newApp $originalApp}
 $bindings+=,@($path,$text,$next)
 $s=Get-CimInstance Win32_Service -Filter "Name='$($spec[0])'";if($s.State -cne 'Stopped' -or $s.StartName -ine 'NT AUTHORITY\LocalService' -or $s.PathName.Trim('"') -cne [IO.Path]::ChangeExtension($path,'.exe')){throw 'Service binding changed.'}
 $envFiles=@()
 foreach($m in [regex]::Matches(([xml]$text).service.arguments,'[A-Za-z]:\\[^"<>\r\n]+\.(?:env|json)')){$p=$m.Value;if(-not(Test-Path $p)){throw 'Bound configuration absent.'};$preserved[$p]=(Get-FileHash $p -Algorithm SHA256).Hash;if($p -like '*.env'){$envFiles+=$p}}
 if($spec[0] -ceq 'PickChickMenuSyncWorker'){if($envFiles.Count -ne 1){throw 'Menu sync configuration ambiguous.'};Assert-HeadRegisterSettingsMode ([IO.File]::ReadAllText($envFiles[0])) $text ([Environment]::GetEnvironmentVariable('EDGE_REGISTER_SETTINGS_SYNC_MODE','Machine'));Assert-HeadStaffRosterMode ([IO.File]::ReadAllText($envFiles[0])) $text ([Environment]::GetEnvironmentVariable('EDGE_STAFF_ROSTER_SYNC_MODE','Machine'))}
}
$preserved[$ownerEnv]=(Get-FileHash $ownerEnv -Algorithm SHA256).Hash
foreach($s in Get-CimInstance Win32_Service -Filter "Name LIKE 'PickChick%'"|Where-Object {$_.State -ceq 'Running'}){$neighbors[$s.Name]=$s.ProcessId}
foreach($name in @('PickChickPostgres','PickChickFulfillmentTunnel')){if(-not $neighbors.ContainsKey($name)){throw 'Required stable infrastructure missing.'}}
Register-RuntimeTunnel
$installed=@{};$m=Get-Content (Join-Path $script:oldEdge 'runtime-manifest.json') -Raw|ConvertFrom-Json;if($m.sourceCommit -cne $PredecessorCommit){throw 'Installed runtime source differs.'}
foreach($f in $m.files){$null=Assert-ArchiveName $f.path;if((Get-FileHash (Join-Path $script:oldEdge $f.path) -Algorithm SHA256).Hash.ToLowerInvariant() -cne $f.sha256){throw 'Installed runtime drift.'};$installed[$f.path]=$f.sha256}
Add-Type -AssemblyName System.IO.Compression
$lease=$null;$archive=Open-VerifiedFile $RuntimeArchive $RuntimeSha256;$zip=[IO.Compression.ZipArchive]::new($archive,[IO.Compression.ZipArchiveMode]::Read,$true)
try{
 $plan=Get-ArchivePlan $zip 'runtime' $script:newApp;$entry=$zip.GetEntry('runtime-manifest.json');if(!$entry -or $entry.Length -gt 8MB){throw 'Missing manifest.'}
 $reader=[IO.StreamReader]::new($entry.Open());try{$manifest=$reader.ReadToEnd()|ConvertFrom-Json}finally{$reader.Dispose()}
 if($manifest.sourceCommit -cne $SourceCommit -or $manifest.format -cne 'pickchick-edge-runtime-v1' -or $manifest.target -cne 'windows-x64' -or $manifest.symlinks -ne 0 -or $manifest.nativeAddons -ne 0){throw 'Candidate provenance differs.'}
 $files=@{};foreach($f in $manifest.files){if($files.ContainsKey($f.path)){throw 'Duplicate file.'};$files[$f.path]=$f};if($files.Count+1 -ne $plan.Count){throw 'Manifest file set differs.'}
 foreach($item in $plan){if($item.Relative -ceq 'runtime-manifest.json'){continue};if(!$files.ContainsKey($item.Relative) -or $files[$item.Relative].bytes -ne $item.Entry.Length -or (Get-UnifiedEntryHash $item.Entry) -cne $files[$item.Relative].sha256){throw 'Archive bytes differ.'}}
 $names=@($files.Keys|Where-Object {$_ -like 'db/edge/migrations/*.sql'}|Sort-Object);if($names.Count -ne 38){throw 'Exact schema038 required.'};$ledger=@()
 for($i=0;$i -lt 38;$i++){$p=$names[$i];$v=$p.Substring('db/edge/migrations/'.Length);if(-not $v.StartsWith(('{0:D3}_' -f ($i+1)))){throw 'Non-contiguous migrations.'};if($i -lt 37 -and (!$installed.ContainsKey($p) -or $installed[$p] -cne $files[$p].sha256)){throw 'Historical migration changed.'};$ledger+=@{scope='edge';version=$v;checksum=$files[$p].sha256}}
 Assert-HeadMigrationSet $ledger
 $db=Read-RuntimeLedger;if($db.systemIdentifier -cne $foundation.systemIdentifier){throw 'Database cluster identity changed.'};Assert-RuntimeLedger $db.ledger $ledger;if(@($db.branch).Count -ne 1 -or $db.branch[0].id -cne $BranchId.ToString()){throw 'Branch changed.'}
 Assert-HeadToolPins
 $backupConfig=Join-Path $data 'EdgeBackup\private\edge-backup.json';Assert-UpdateAcl $backupConfig
 Assert-HeadBackupDisk (Get-Content $backupConfig -Raw|ConvertFrom-Json).destination ([bool]$AllowSameDiskBackup)
 Assert-HeadBackupHealth ((& (Join-Path $PSScriptRoot 'install-edge-backup.ps1') -Mode Inspect)|ConvertFrom-Json) ([DateTime]::UtcNow.AddHours(-2))
 Assert-RuntimePreserved
 if(!$Apply){Write-Output 'VERIFIED: receipt texts runtime, CI, predecessor schema037 runtime, schema038, register settings and staff roster sync auto, stopped writers and schema038 backup; no persistent change.';return}

 $lease=Enter-UnifiedMaintenanceLock (Join-Path $data 'EdgeTools\unified-menu-maintenance.lock')
 Assert-HeadWritersStopped;Assert-RuntimePreserved
 foreach($b in $bindings){if([IO.File]::ReadAllText($b[0]) -cne $b[1]){throw 'Concurrent service change.'}}
 New-ProtectedDirectory $stateRoot;Write-UpdateText (Join-Path $stateRoot 'inputs.json') (@{sourceCommit=$SourceCommit;predecessorCommit=$PredecessorCommit;archiveSha256=$RuntimeSha256;ciRun=$ci.run.id}|ConvertTo-Json)
 New-ProtectedDirectory $newRoot 'ReadAndExecute';New-ProtectedDirectory $script:newApp 'ReadAndExecute'
 foreach($item in $plan){$null=Assert-LocalNtfsPath $item.Target;$null=[IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($item.Target));$input=$item.Entry.Open();try{$output=[IO.File]::Open($item.Target,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None);try{$input.CopyTo($output);$output.Flush($true)}finally{$output.Dispose()}}finally{$input.Dispose()};Assert-UpdateAcl $item.Target 'ReadAndExecute';if($item.Relative -cne 'runtime-manifest.json' -and (Get-FileHash $item.Target -Algorithm SHA256).Hash.ToLowerInvariant() -cne $files[$item.Relative].sha256){throw 'Extracted bytes differ.'}}
 for($i=0;$i -lt $bindings.Count;$i++){Write-UpdateText (Join-Path $stateRoot ('original-'+$i+'.xml')) $bindings[$i][1]}
 Invoke-HeadRuntimeSwitch $bindings $ledger
 Wait-UnifiedReady $script:newApp;Start-Sleep -Seconds 10
 foreach($spec in $specs){$s=Get-CimInstance Win32_Service -Filter "Name='$($spec[0])'";$children=@(Get-CimInstance Win32_Process -Filter "ParentProcessId=$($s.ProcessId)"|Where-Object {$_.Name -ieq 'node.exe' -and $_.CommandLine.Contains($script:newApp)});if($s.State -cne 'Running' -or $children.Count -ne 1){throw 'Candidate service process verification failed.'}}
 if($script:startOrder -ccontains 'PickChickKitchenLink' -and (Get-Service 'PickChickKitchenLink').Status -ne 'Running'){throw 'KitchenLink did not resume.'}
 Assert-RuntimePreserved;Assert-RuntimeLedger (Read-RuntimeLedger).ledger $ledger
 Write-UpdateText (Join-Path $stateRoot 'completed.json') (@{sourceCommit=$SourceCommit;predecessorCommit=$PredecessorCommit;schema=38;completedAt=[DateTime]::UtcNow.ToString('o');environmentChanged=$false;databasePreserved=$true;predecessorKind=$(if($pointInstall){'point-install'}else{'runtime-head-037'})}|ConvertTo-Json)
 Write-Output 'READY: schema038 and the native runtimes on the receipt texts runtime verified; credentials, terminal links, LAN gateway, optional flags and register settings and staff roster sync modes unchanged.'
}finally{$zip.Dispose();$archive.Dispose();if($lease){$lease.Dispose()}}
