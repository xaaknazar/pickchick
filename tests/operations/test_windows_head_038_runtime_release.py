"""Run the actual schema037 -> 038 runtime switch guard functions (receipt texts of the point
settings, docs/operations/backoffice-admin.md) with mocked SCM/SQL/files.

Never invokes the operator entrypoint, a service manager or a database.
"""
import base64
import hashlib
import importlib.util
import json
from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('stage2_guards', Path(__file__).with_name('test_windows_stage2_release.py'))
base = importlib.util.module_from_spec(spec)
spec.loader.exec_module(base)
base.SOURCE = ROOT / 'infra/windows/update-runtime-head-038.ps1'
LISTS = re.findall(r"^\$script:(?:writers|startOrder)=@\([^\n]+\)$", base.SOURCE.read_text(encoding='utf-8'), re.M)
base.CASES = r'''
$script:cases=0
function Check([bool]$Value,[string]$Why){if(!$Value){throw $Why};$script:cases++}
function Rejects([scriptblock]$Run,[string]$Why){$bad=$false;try{& $Run|Out-Null}catch{$bad=$true};Check $bad $Why}
$script:node='C:\node.exe'
# The same lists as the operator (test_service_lists_match_the_operator keeps them equal).
__SERVICE_LISTS__
# Before the mocked Assert-RuntimePreserved below: the real neighbour checks of the operator.
__NEIGHBOR_CASES__
function Xml([string]$App){return '<service><id>Example</id><executable>C:\node.exe</executable><workingdirectory>'+$App+'</workingdirectory><arguments>--env-file="C:\private\worker.env" "'+$App+'\worker.mjs" "C:\private\identity.json"</arguments><serviceaccount><user>LocalService</user><domain>NT AUTHORITY</domain></serviceaccount></service>'}
# head-037 saved the binding to the 036 runtime (all five services) and bound the 037 runtime.
$original=Xml 'C:\edge-036\app'
$after037=New-RuntimeBinding $original (Get-TextSha256 $original) 'Example' 'C:\edge-036\app' 'C:\edge-037\app'
$next=[xml](Get-HeadBinding $after037 $original 'Example' 'C:\edge-037\app' 'C:\edge-new\app' 'C:\edge-036\app')
Check ($next.service.workingdirectory -ceq 'C:\edge-new\app') 'Candidate runtime path bound'
Check ($next.service.arguments -ceq '--env-file="C:\private\worker.env" "C:\edge-new\app\worker.mjs" "C:\private\identity.json"') 'Config and identity arguments exact'
Rejects {Get-HeadBinding ($after037.Replace('worker.env','other.env')) $original 'Example' 'C:\edge-037\app' 'C:\edge-new\app' 'C:\edge-036\app'} 'Changed configuration after 037 refused'
Rejects {Get-HeadBinding $original $original 'Example' 'C:\edge-037\app' 'C:\edge-new\app' 'C:\edge-036\app'} 'Binding that never went through 037 refused'
Rejects {Get-HeadBinding $after037 $original 'Other' 'C:\edge-037\app' 'C:\edge-new\app' 'C:\edge-036\app'} 'Wrong service refused'
Rejects {Get-HeadBinding $after037 $original 'Example' 'C:\edge-other\app' 'C:\edge-new\app' 'C:\edge-036\app'} 'Other predecessor refused'
Rejects {Get-HeadBinding $after037 $original 'Example' 'C:\edge-037\app' 'C:\edge-new\app' 'C:\edge-other\app'} 'Original of another predecessor refused'
$already=New-RuntimeBinding $after037 (Get-TextSha256 $after037) 'Example' 'C:\edge-037\app' 'C:\edge-new\app'
Rejects {Get-HeadBinding $already $original 'Example' 'C:\edge-037\app' 'C:\edge-new\app' 'C:\edge-036\app'} 'Already switched binding is not switched again'
Rejects {Get-HeadBinding $after037 ($original.Replace('LocalService','System')) 'Example' 'C:\edge-037\app' 'C:\edge-new\app' 'C:\edge-036\app'} 'Original under another account refused'
# Clean point install as predecessor: every service bound to its own runtime, Edge XML kept.
$point=Xml 'C:\edge-037\app'
$pointNext=[xml](Get-PointInstallBinding $point $point 'Example' 'C:\edge-037\app' 'C:\edge-new\app')
Check ($pointNext.service.workingdirectory -ceq 'C:\edge-new\app') 'Point install binding rebound'
Check ($pointNext.service.arguments -ceq '--env-file="C:\private\worker.env" "C:\edge-new\app\worker.mjs" "C:\private\identity.json"') 'Point install config and identity exact'
$workerNext=[xml](Get-PointInstallBinding $point $null 'Example' 'C:\edge-037\app' 'C:\edge-new\app')
Check ($workerNext.service.workingdirectory -ceq 'C:\edge-new\app') 'Worker without a saved XML rebound by its identity checks'
Rejects {Get-PointInstallBinding ($point.Replace('worker.env','other.env')) $point 'Example' 'C:\edge-037\app' 'C:\edge-new\app'} 'Edge XML changed after the point install refused'
Rejects {Get-PointInstallBinding $point $point 'Example' 'C:\edge-other\app' 'C:\edge-new\app'} 'Point install of another runtime refused'
Rejects {Get-PointInstallBinding $point $point 'Other' 'C:\edge-037\app' 'C:\edge-new\app'} 'Wrong service refused on a point install'
$system=$point.Replace('LocalService','System')
Rejects {Get-PointInstallBinding $system $null 'Example' 'C:\edge-037\app' 'C:\edge-new\app'} 'Point install service under another account refused'
$switched=Xml 'C:\edge-new\app'
Rejects {Get-PointInstallBinding $switched $null 'Example' 'C:\edge-037\app' 'C:\edge-new\app'} 'Already switched point install binding refused'
$core=[pscustomobject]@{sourceCommit=('a'*40);schema=37;completedAt='2026-12-05T00:00:00Z'}
$phase=[pscustomobject]@{sourceCommit=('a'*40);phase='services';services=@('PickChickFulfillmentTunnel','PickChickSyncTunnel','PickChickDeviceAccessWorker','PickChickMenuSyncWorker','PickChickFulfillmentWorker','PickChickPosSync')}
Assert-PointInstallPredecessor $core $phase ('a'*40);Check $true 'Point install record of schema037 accepted without ladder fields'
$fromJson='{"sourceCommit":"'+('a'*40)+'","schema":37,"completedAt":"2026-12-05T00:00:00Z","phase":"core","runtimeSha256":"'+('b'*64)+'","systemIdentifier":"7400000000000000001"}'|ConvertFrom-Json
Assert-PointInstallPredecessor $fromJson $phase ('a'*40);Check $true 'The core record as install-point-server.ps1 writes it accepted'
Rejects {Assert-PointInstallPredecessor $core $phase ('b'*40)} 'Point install of another commit refused'
Rejects {Assert-PointInstallPredecessor $null $phase ('a'*40)} 'Missing point install record refused'
Rejects {Assert-PointInstallPredecessor $core $null ('a'*40)} 'Point install without its services phase refused'
$core.schema=38;Rejects {Assert-PointInstallPredecessor $core $phase ('a'*40)} 'A schema038 point install is not a predecessor';$core.schema=36
Rejects {Assert-PointInstallPredecessor $core $phase ('a'*40)} 'A schema036 point install refused';$core.schema='37'
Rejects {Assert-PointInstallPredecessor $core $phase ('a'*40)} 'Schema as text is not proof';$core.schema=[long]37
Assert-PointInstallPredecessor $core $phase ('a'*40);Check $true 'Schema as Int64 (PowerShell 7 JSON) accepted';$core.schema=37
$phase.sourceCommit=('b'*40);Rejects {Assert-PointInstallPredecessor $core $phase ('a'*40)} 'Services phase of another commit refused';$phase.sourceCommit=('a'*40)
$phase.phase='core';Rejects {Assert-PointInstallPredecessor $core $phase ('a'*40)} 'A second core record is not the services phase';$phase.phase='services'
$phase.services=@('PickChickFulfillmentTunnel','PickChickSyncTunnel','PickChickMenuSyncWorker','PickChickFulfillmentWorker','PickChickPosSync')
Rejects {Assert-PointInstallPredecessor $core $phase ('a'*40)} 'Services phase without the device access worker refused'
# Register settings sync mode of the menu-sync worker: absent or auto only, never edited.
$envText="EDGE_MENU_SYNC_MODE=apply`nEDGE_STATION_PLAN_SYNC_MODE=apply`n"
$xmlText=Xml 'C:\edge-037\app'
Assert-HeadRegisterSettingsMode $envText $xmlText $null;Check $true 'Absent mode (auto) accepted'
Assert-HeadRegisterSettingsMode ($envText+"EDGE_REGISTER_SETTINGS_SYNC_MODE=auto`n") $xmlText $null;Check $true 'Explicit auto accepted'
Assert-HeadRegisterSettingsMode ($envText+"# EDGE_REGISTER_SETTINGS_SYNC_MODE=off`r`n") $xmlText 'auto';Check $true 'Comment and machine auto accepted'
Rejects {Assert-HeadRegisterSettingsMode ($envText+"EDGE_REGISTER_SETTINGS_SYNC_MODE=off`n") $xmlText $null} 'off refused'
Rejects {Assert-HeadRegisterSettingsMode ($envText+"EDGE_REGISTER_SETTINGS_SYNC_MODE=apply`n") $xmlText $null} 'apply refused'
Rejects {Assert-HeadRegisterSettingsMode ($envText+"EDGE_REGISTER_SETTINGS_SYNC_MODE=auto`nEDGE_REGISTER_SETTINGS_SYNC_MODE=auto`n") $xmlText $null} 'Two lines refused'
Rejects {Assert-HeadRegisterSettingsMode ($envText+"EDGE_REGISTER_SETTINGS_SYNC_MODE = auto`n") $xmlText $null} 'Other spelling refused'
Rejects {Assert-HeadRegisterSettingsMode $envText ($xmlText.Replace('</service>','<env name="EDGE_REGISTER_SETTINGS_SYNC_MODE" value="apply"/></service>')) $null} 'Mode in the service XML refused'
Rejects {Assert-HeadRegisterSettingsMode $envText $xmlText 'off'} 'Machine environment off refused'
# Staff roster sync mode of the menu-sync worker: absent or auto only, never edited.
Assert-HeadStaffRosterMode $envText $xmlText $null;Check $true 'Absent staff roster mode (auto) accepted'
Assert-HeadStaffRosterMode ($envText+"EDGE_STAFF_ROSTER_SYNC_MODE=auto`n") $xmlText $null;Check $true 'Explicit staff roster auto accepted'
Assert-HeadStaffRosterMode ($envText+"# EDGE_STAFF_ROSTER_SYNC_MODE=off`r`nEDGE_REGISTER_SETTINGS_SYNC_MODE=auto`n") $xmlText 'auto';Check $true 'Staff roster comment and machine auto accepted'
Rejects {Assert-HeadStaffRosterMode ($envText+"EDGE_STAFF_ROSTER_SYNC_MODE=off`n") $xmlText $null} 'Staff roster off refused'
Rejects {Assert-HeadStaffRosterMode ($envText+"EDGE_STAFF_ROSTER_SYNC_MODE=apply`n") $xmlText $null} 'Staff roster apply refused'
Rejects {Assert-HeadStaffRosterMode ($envText+"EDGE_STAFF_ROSTER_SYNC_MODE=auto`nEDGE_STAFF_ROSTER_SYNC_MODE=auto`n") $xmlText $null} 'Two staff roster lines refused'
Rejects {Assert-HeadStaffRosterMode ($envText+"EDGE_STAFF_ROSTER_SYNC_MODE = auto`n") $xmlText $null} 'Other staff roster spelling refused'
Rejects {Assert-HeadStaffRosterMode $envText ($xmlText.Replace('</service>','<env name="EDGE_STAFF_ROSTER_SYNC_MODE" value="off"/></service>')) $null} 'Staff roster mode in the service XML refused'
Rejects {Assert-HeadStaffRosterMode $envText $xmlText 'off'} 'Staff roster machine environment off refused'
Assert-HeadRegisterSettingsMode ($envText+"EDGE_STAFF_ROSTER_SYNC_MODE=auto`n") $xmlText $null;Check $true 'The staff roster line is not a register settings line'
$done=[pscustomobject]@{sourceCommit=('a'*40);predecessorCommit=('c'*40);schema=37;databasePreserved=$true;environmentChanged=$false;predecessorKind='runtime-head-036'}
Assert-HeadPredecessor $done ('a'*40);Check $true 'Completed schema037 runtime accepted'
$fromJson037=('{"sourceCommit":"'+('a'*40)+'","predecessorCommit":"'+('c'*40)+'","schema":37,"completedAt":"2026-12-05T00:00:00Z","environmentChanged":false,"databasePreserved":true,"predecessorKind":"point-install"}')|ConvertFrom-Json
Assert-HeadPredecessor $fromJson037 ('a'*40);Check $true 'The head-037 record as it writes it accepted (Int32 in 5.1, Int64 in 7)'
Rejects {Assert-HeadPredecessor $done ('b'*40)} 'Other predecessor refused'
Rejects {Assert-HeadPredecessor $null ('a'*40)} 'Missing predecessor record refused'
$done.schema=36;Rejects {Assert-HeadPredecessor $done ('a'*40)} 'A schema036 record is not a schema037 record';$done.schema=38
Rejects {Assert-HeadPredecessor $done ('a'*40)} 'A schema038 record is not a predecessor';$done.schema='37'
Rejects {Assert-HeadPredecessor $done ('a'*40)} 'Schema as text is not proof';$done.schema=37
$done.predecessorCommit='';Rejects {Assert-HeadPredecessor $done ('a'*40)} 'A record without its own predecessor refused';$done.predecessorCommit=('c'*40)
$done.databasePreserved='true';Rejects {Assert-HeadPredecessor $done ('a'*40)} 'String is not proof';$done.databasePreserved=$true
$done.environmentChanged=$true;Rejects {Assert-HeadPredecessor $done ('a'*40)} 'Changed environment refused';$done.environmentChanged=$false
$now=[DateTime]::UtcNow
$proof=[pscustomobject]@{lastTaskResult=0;health=[pscustomobject]@{state='ok';stale=$false;schema='schema038';lastSuccessAt=$now}}
Assert-HeadBackupHealth $proof $now.AddSeconds(-1);Check $true 'Fresh schema038 backup accepted'
Rejects {Assert-HeadBackupHealth $proof $now.AddSeconds(1)} 'Old backup refused'
$proof.health.schema='schema037';Rejects {Assert-HeadBackupHealth $proof $now.AddSeconds(-1)} 'schema037 backup (before 038) refused';$proof.health.schema='schema038'
$proof.health.state='failed';Rejects {Assert-HeadBackupHealth $proof $now.AddSeconds(-1)} 'Failed backup refused';$proof.health.state='ok'
$proof.lastTaskResult=1;Rejects {Assert-HeadBackupHealth $proof $now.AddSeconds(-1)} 'Failed task refused';$proof.lastTaskResult=0
function Assert-LocalNtfsPath([string]$Path){}
$script:backupDisk=1;$script:diskOffline=$false;$script:diskReadonly=$false
function Get-Partition([string]$DriveLetter){return [pscustomobject]@{DiskNumber=$(if($DriveLetter -eq 'C'){0}else{$script:backupDisk})}}
function Get-Disk([int]$Number){return [pscustomobject]@{IsOffline=$script:diskOffline;IsReadOnly=$script:diskReadonly}}
Assert-HeadBackupDisk 'D:\Backups';Check $true 'Separate physical disk accepted'
Rejects {Assert-HeadBackupDisk 'C:\Backups'} 'System disk refused'
$script:backupDisk=0;Rejects {Assert-HeadBackupDisk 'D:\Backups'} 'Second partition of the system disk refused'
Assert-HeadBackupDisk 'D:\Backups' $true;Check $true 'Second partition accepted by the owner switch'
Rejects {Assert-HeadBackupDisk 'C:\Backups' $true} 'System partition refused even with the owner switch'
$script:diskOffline=$true;Rejects {Assert-HeadBackupDisk 'D:\Backups' $true} 'Offline same disk refused';$script:diskOffline=$false;$script:backupDisk=1
$script:diskOffline=$true;Rejects {Assert-HeadBackupDisk 'D:\Backups'} 'Offline disk refused';$script:diskOffline=$false
$script:diskReadonly=$true;Rejects {Assert-HeadBackupDisk 'D:\Backups'} 'Readonly disk refused';$script:diskReadonly=$false
Rejects {Assert-HeadBackupDisk '\\server\share'} 'UNC refused'
function Reset-Mock {
 $script:states=@{};$script:log=@();$script:foreign=$false;$script:startFault=''
 foreach($name in $script:writers){$script:states[$name]='Stopped'}
}
function Get-Service([string]$Name){
 $s=[pscustomobject]@{Name=$Name;Status=$script:states[$Name];DependentServices=@()}
 if($script:foreign){$s.DependentServices=@([pscustomobject]@{Name='PickChickKitchenLAN';Status='Running'})}
 $s|Add-Member ScriptMethod WaitForStatus {param($status,$timeout);if($script:states[$this.Name] -ne $status){throw 'Wrong simulated status'}}
 return $s
}
function Start-Service([string]$Name){$script:log+='start:'+$Name;if($Name -ceq $script:startFault){throw 'Startup failed'};$script:states[$Name]='Running'}
Reset-Mock;Assert-HeadWritersStopped;Check $true 'Stopped writers accepted'
Reset-Mock;$script:states['PickChickEdge']='Running';Rejects {Assert-HeadWritersStopped} 'Running edge refused'
Reset-Mock;$script:states['PickChickKitchenLink']='Running';Rejects {Assert-HeadWritersStopped} 'Running KitchenLink refused'
Reset-Mock;$script:foreign=$true;Rejects {Assert-HeadWritersStopped} 'Running KitchenLAN gateway refused'
Reset-Mock;$script:states['PickChickPosSync']='Running';Rejects {Assert-HeadWritersStopped} 'Running POS-sync refused'

$temp=Join-Path ([IO.Path]::GetTempPath()) ('head-guards-'+[guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory($temp)|Out-Null
try {
 $script:bindingCount=5;$bindings=@();for($i=0;$i -lt 5;$i++){$path=Join-Path $temp ($i.ToString()+'.xml');$bindings+=,@($path,('old'+$i),('new'+$i));[IO.File]::WriteAllText($path,('old'+$i))}
 Check ((Assert-HeadBindings $bindings) -ceq 'old') 'All old bindings recognised'
 [IO.File]::WriteAllText($bindings[0][0],$bindings[0][2]);Rejects {Assert-HeadBindings $bindings} 'Mixed bindings refused'
 [IO.File]::WriteAllText($bindings[0][0],'foreign');Rejects {Assert-HeadBindings $bindings} 'Foreign binding refused'
 $ledger=@();for($i=1;$i -le 38;$i++){$ledger+=@{scope='edge';version=('{0:D3}_fixture.sql' -f $i);checksum=('a'*64)}}
 function Reset-Transition {
  Reset-Mock
  $script:ledgerSnapshot=$ledger;$script:replaceFault=-1;$script:restoreFault=$false;$script:replaces=0;$script:restores=0
  foreach($b in $bindings){[IO.File]::WriteAllText($b[0],$b[1])}
 }
 function Assert-RuntimePreserved {}
 function Read-RuntimeLedger {return @{ledger=$script:ledgerSnapshot}}
 function Replace-UnifiedXml([string]$Path,[string]$Old,[string]$New){$script:replaces++;if($script:replaceFault -eq $script:replaces){throw 'Partial XML replace'};[IO.File]::WriteAllText($Path,$New)}
 function Restore-UnifiedBindings($Items){$script:restores++;if($script:restoreFault){throw 'Restore interrupted'};foreach($b in $Items){[IO.File]::WriteAllText($b[0],$b[1])}}
 Reset-Transition;Invoke-HeadRuntimeSwitch $bindings $ledger
 Check ($script:replaces -eq 5 -and $script:restores -eq 0) 'All five bindings switched once'
 foreach($b in $bindings){Check ([IO.File]::ReadAllText($b[0]) -ceq $b[2]) 'Candidate binding in place'}
 Check (@($script:states.Values|Where-Object {$_ -ne 'Running'}).Count -eq 0) 'All six writers started'
 Check ($script:log[-1] -ceq 'start:PickChickPosSync') 'POS-sync starts last, after the edge it depends on'
 Check ($script:log[0] -ceq 'start:PickChickEdge') 'Edge starts first'
 Reset-Transition;$script:ledgerSnapshot=@($ledger[0..36])
 Rejects {Invoke-HeadRuntimeSwitch $bindings $ledger} 'schema037 database (038 not applied) refused'
 Check ($script:replaces -eq 0 -and $script:log.Count -eq 0) 'Nothing switched or started on schema037'
 Reset-Transition;$script:states['PickChickMenuSyncWorker']='Running'
 Rejects {Invoke-HeadRuntimeSwitch $bindings $ledger} 'Running writer refused'
 Check ($script:replaces -eq 0) 'No switch with a running writer'
 foreach($failAt in 1..5){
  Reset-Transition;$script:replaceFault=$failAt
  Rejects {Invoke-HeadRuntimeSwitch $bindings $ledger} ('Partial switch reported '+$failAt)
  Check ($script:restores -eq 1) 'Original bindings restored'
  foreach($b in $bindings){Check ([IO.File]::ReadAllText($b[0]) -ceq $b[1]) 'Predecessor binding retained'}
  Check ($script:log.Count -eq 0) 'Writers stay stopped after a failed switch'
 }
 Reset-Transition;$script:replaceFault=2;$script:restoreFault=$true
 Rejects {Invoke-HeadRuntimeSwitch $bindings $ledger} 'Failed rollback reported'
 Check ($script:log.Count -eq 0) 'Mixed bindings never start a service'
 Reset-Transition;$script:startFault='PickChickEdge'
 Rejects {Invoke-HeadRuntimeSwitch $bindings $ledger} 'Startup failure reported'
 Check ($script:restores -eq 0) 'No old binaries restored after the candidate started'
 Check (@($script:log|Where-Object {$_ -like 'start:*'}).Count -eq 6) 'Every start still attempted'
 foreach($b in $bindings){Check ([IO.File]::ReadAllText($b[0]) -ceq $b[2]) 'Candidate binding retained after startup failure'}
} finally {[IO.Directory]::Delete($temp,$true)}
# The reviewed ledger file, read the way the operator reads it: from the file next to the script.
$dir=Join-Path ([IO.Path]::GetTempPath()) ('pickchick-head038-ledger-'+[guid]::NewGuid().ToString('N'));$null=[IO.Directory]::CreateDirectory($dir)
try {
 $ledgerFile=Join-Path $dir 'native-edge-backup-ledger.json'
 $ledgerBytes=[Convert]::FromBase64String('__REVIEWED_LEDGER__')
 [IO.File]::WriteAllBytes($ledgerFile,$ledgerBytes)
 $ledgerFunctions=@($functions|Where-Object {$_.Name -cin @('Assert-RuntimeLedger','Assert-HeadMigrationSet')})
 Check ($ledgerFunctions.Count -eq 2) 'Both ledger checks found in the operator'
 [IO.File]::WriteAllText((Join-Path $dir 'head-ledger.ps1'),(($ledgerFunctions|ForEach-Object {$_.Extent.Text}) -join "`n"))
 . (Join-Path $dir 'head-ledger.ps1')
 $rows=[Text.Encoding]::UTF8.GetString($ledgerBytes)|ConvertFrom-Json
 Check (@($rows).Count -eq 38) 'The reviewed ledger has 38 rows (037 plus the receipt texts 038 row)'
 function Copy-LedgerRows($Rows){return @($Rows|ForEach-Object {@{scope=$_.scope;version=$_.version;checksum=$_.checksum}})}
 Assert-HeadMigrationSet (Copy-LedgerRows $rows[0..37]);Check $true 'The reviewed 038 candidate is accepted'
 Rejects {Assert-HeadMigrationSet (Copy-LedgerRows $rows[0..36])} 'A 037 candidate is not a 038 candidate'
 Rejects {Assert-HeadMigrationSet (Copy-LedgerRows $rows[0..35])} 'A 036 candidate is refused'
 Rejects {Assert-HeadMigrationSet (Copy-LedgerRows $rows[0..24])} 'A 025 candidate is refused'
 $changed=Copy-LedgerRows $rows[0..37];$changed[37].checksum='0'*64
 Rejects {Assert-HeadMigrationSet $changed} 'A changed 038 migration is refused'
 $changed=Copy-LedgerRows $rows[0..37];$changed[37].version='038_edge_other.sql'
 Rejects {Assert-HeadMigrationSet $changed} 'Another 038 file is refused'
 $changed=Copy-LedgerRows $rows[0..37];$changed[36].checksum='0'*64
 Rejects {Assert-HeadMigrationSet $changed} 'A changed 037 migration is refused'
 $changed=Copy-LedgerRows $rows[0..37];$changed[5].checksum='0'*64
 Rejects {Assert-HeadMigrationSet $changed} 'A changed historical migration is refused'
 [IO.File]::WriteAllText($ledgerFile,(ConvertTo-Json @(Copy-LedgerRows $rows[0..36]) -Depth 3))
 Rejects {Assert-HeadMigrationSet (Copy-LedgerRows $rows[0..37])} 'A ledger file without 038 is refused'
} finally {[IO.Directory]::Delete($dir,$true)}
Write-Output ('head-runtime-038: '+$script:cases+' checks passed; mocked SCM/SQL, no installation')
'''.replace('__NEIGHBOR_CASES__', base.NEIGHBOR_CASES.strip()).replace('__SERVICE_LISTS__', '\n'.join(LISTS)).replace(
    '__REVIEWED_LEDGER__',
    base64.b64encode((ROOT / 'infra/windows/native-edge-backup-ledger.json').read_bytes()).decode(),
)


class ReceiptTextsHeadRuntime038Guards(base.RuntimeGuardTests):
    def test_stage2_helpers_are_byte_pinned(self):
        pins = re.findall(r" '([^']+)'='([a-f0-9]{64})'", base.SOURCE.read_text())
        self.assertEqual(len(pins), 2)
        for name, digest in pins:
            self.assertEqual(hashlib.sha256((base.SOURCE.parent/name).read_bytes()).hexdigest(), digest)

    def test_operator_runs_no_sql_and_reads_a_schema037_predecessor(self):
        text = base.SOURCE.read_text(encoding='utf-8')
        self.assertNotIn('Invoke-RuntimeSchema', text)
        self.assertNotIn('upgrade-db.mjs ', text)
        # Predecessor: head-037 or the clean point install of the same commit, exactly one of them.
        self.assertIn("@('runtime-head-037-','point-install-')", text)
        self.assertIn("if($steps.Count -ne 1){throw 'Exactly one completed schema037 runtime state of the predecessor required.'}", text)
        self.assertIn("if($pointInstall){$saved=$null;if($i -eq 0 -or (Test-Path -LiteralPath $original))", text)
        self.assertIn("Assert-PointInstallPredecessor $previous (Get-Content $servicesPath -Raw|ConvertFrom-Json) $PredecessorCommit", text)
        self.assertIn(" Assert-HeadPredecessor $previous $PredecessorCommit;", text)
        # A head-037 that followed a point install, directly or through head-036, head-035,
        # head-034, head-033, head-032 and head-031 (the test monoblock), has no KitchenLink
        # either; older records are read (six steps at most), never written.
        self.assertIn("$fromInstall=$previous.predecessorKind -ceq 'point-install';$kind=$previous.predecessorKind;$commit=$previous.predecessorCommit", text)
        self.assertIn("for($back=0;$back -lt 6 -and -not $fromInstall -and $kind -cin @('runtime-head-036','runtime-head-035','runtime-head-034','runtime-head-033','runtime-head-032','runtime-head-031') -and $commit -cmatch '^[a-f0-9]{40}$';$back++){", text)
        self.assertIn("$older=Join-Path $data ('EdgeTools\\'+$kind+'-'+$commit.Substring(0,7)+'\\completed.json')", text)
        self.assertIn("if(-not(Test-Path -LiteralPath $older)){break}", text)
        self.assertIn("Assert-UpdateAcl $older;$record=Get-Content $older -Raw|ConvertFrom-Json", text)
        self.assertIn("if($fromInstall -and -not(Get-Service 'PickChickKitchenLink'", text)
        self.assertNotIn('Write-UpdateText $older', text)
        self.assertIn("'EdgeTools\\runtime-head-038-'", text)
        self.assertIn("if($names.Count -ne 38){throw 'Exact schema038 required.'}", text)
        self.assertIn("if($i -lt 37 -and (!$installed", text)
        self.assertIn("schema=38;", text)
        self.assertIn("else{'runtime-head-037'}", text)
        self.assertNotIn('AcceptInterruptedPredecessor', text)
        # Every one of the five bindings goes through the original that head-037 saved.
        self.assertIn("$original=Join-Path $step037 ('original-'+$i+'.xml')", text)
        self.assertNotIn('else{$next=New-RuntimeBinding', text)
        # The sync mode is read from the menu-sync worker's own bound env file and never written.
        self.assertIn("if($spec[0] -ceq 'PickChickMenuSyncWorker'){if($envFiles.Count -ne 1)", text)
        self.assertEqual(text.count('Assert-HeadRegisterSettingsMode '), 1)
        self.assertEqual(text.count('Assert-HeadStaffRosterMode '), 1)
        self.assertIn("Assert-HeadStaffRosterMode ([IO.File]::ReadAllText($envFiles[0])) $text ([Environment]::GetEnvironmentVariable('EDGE_STAFF_ROSTER_SYNC_MODE','Machine'))", text)
        self.assertNotIn('SetEnvironmentVariable', text)
        self.assertIn('environmentChanged=$false', text)
        # Windows PowerShell 5.1 reads a script without BOM in the ANSI code page; LF only.
        self.assertTrue(text.isascii())
        self.assertNotIn(b'\r', base.SOURCE.read_bytes())

    def test_shared_guards_are_the_head_037_ones(self):
        head = (ROOT / 'infra/windows/update-runtime-head-037.ps1').read_text(encoding='utf-8')
        text = base.SOURCE.read_text(encoding='utf-8')
        pick = lambda t, name: re.search(r'^function ' + name + r'\b.*?^}', t, re.S | re.M).group(0)
        code = lambda t: '\n'.join(line for line in t.splitlines() if not line.lstrip().startswith('#'))
        for name in ('Import-RuntimeFunctions', 'Get-TextSha256', 'New-RuntimeBinding', 'Get-HeadBinding',
                     'Read-RuntimeLedger', 'Assert-RuntimeLedger', 'Assert-HeadBackupDisk',
                     'Register-RuntimeTunnel', 'Assert-RuntimeNeighbor', 'Assert-RuntimePreserved',
                     'Assert-HeadBindings', 'Assert-HeadWritersStopped', 'Invoke-HeadRuntimeSwitch',
                     'Assert-HeadToolPins', 'Assert-HeadRegisterSettingsMode', 'Assert-HeadStaffRosterMode',
                     'Get-PointInstallBinding'):
            self.assertEqual(code(pick(text, name)), code(pick(head, name)), name)
        for line in ('$script:writers=', '$script:startOrder=', '$script:headPins=',
                     " 'native-edge-backup-ledger.json'=", " 'install-edge-backup.ps1'=", " @('PickChick"):
            ours = [l for l in text.splitlines() if l.startswith(line)]
            self.assertEqual(ours, [l for l in head.splitlines() if l.startswith(line)], line)
            self.assertTrue(ours, line)
        import_lines = lambda t: [l for l in t.splitlines() if 'Import-RuntimeFunctions (Join-Path' in l]
        self.assertEqual(import_lines(text), import_lines(head))
        self.assertEqual(len(import_lines(text)), 3)

    def test_ledger_pins_match_the_receipt_texts_tool(self):
        text = base.SOURCE.read_text(encoding='utf-8')
        tool = (ROOT / 'infra/windows/receipt-texts-upgrade-db.mjs').read_text(encoding='utf-8')
        ledger = json.loads((ROOT / 'infra/windows/native-edge-backup-ledger.json').read_text())
        for constant, migration, row in (('EVENT_JOURNAL_SHA256', '037_edge_event_journal.sql', 36),
                                         ('RECEIPT_TEXTS_SHA256', '038_edge_receipt_texts.sql', 37)):
            digest = re.search(r"export const " + constant + r" =\s*'([a-f0-9]{64})'", tool).group(1)
            self.assertEqual(hashlib.sha256((ROOT / 'db/edge/migrations' / migration).read_bytes()).hexdigest(), digest)
            self.assertIn("$expected[%d].version -cne '%s'" % (row, migration), text)
            self.assertIn("$expected[%d].checksum -cne '%s'" % (row, digest), text)
            self.assertEqual((ledger[row]['version'], ledger[row]['checksum']), (migration, digest))

    def test_point_install_layout_matches_the_installers(self):
        # The record and service files the clean point install writes, read where it writes them.
        server = (ROOT / 'infra/windows/install-point-server.ps1').read_text(encoding='utf-8')
        services = (ROOT / 'infra/windows/install-point-services.ps1').read_text(encoding='utf-8')
        layout = (ROOT / 'infra/windows/point-services.mjs').read_text(encoding='utf-8')
        text = base.SOURCE.read_text(encoding='utf-8')
        self.assertIn("$recordRoot = Join-Path $toolsParent ('point-install-' + $short)", server)
        self.assertIn("Write-PrivateText (Join-Path $recordRoot 'original-0.xml') $xml", server)
        self.assertIn("sourceCommit = $SourceCommit; schema = $HeadSchema; completedAt", server)
        self.assertIn("$FoundationRelease = 'edge-0186902'", server)
        self.assertIn("$recordRoot = Join-Path $data ('EdgeTools\\point-install-' + $short)", services)
        self.assertIn("$servicesRecord = Join-Path $recordRoot 'services.json'", services)
        self.assertIn("sourceCommit = $SourceCommit; phase = 'services'", services)
        self.assertIn("services = @($written.start_order)", services)
        for folder, service in (('FulfillmentWorker', 'PickChickFulfillmentWorker'),
                                ('MenuSyncWorker', 'PickChickMenuSyncWorker'),
                                ('DeviceAccess', 'PickChickDeviceAccessWorker'),
                                ('PosSync', 'PickChickPosSync')):
            self.assertIn(" @('%s','%s\\%s.xml')" % (service, folder, service), text)
            self.assertIn("'%s'" % service, layout)
            self.assertIn("win32.join(PROGRAM, '%s')" % folder, layout)
        self.assertIn(" @('PickChickEdge','Edge\\edge-0186902\\PickChickEdge.xml')", text)

    def test_service_lists_match_the_operator(self):
        self.assertEqual(len(LISTS), 2)
        self.assertIn('__SERVICE_LISTS__', base.CASES.replace('\n'.join(LISTS), '__SERVICE_LISTS__'))

    def test_runbook_names_the_operator_and_the_database_step(self):
        guide = (ROOT / 'docs/operations/backoffice-admin.md').read_text(encoding='utf-8')
        for name in ('update-runtime-head-038.ps1', 'receipt-texts-upgrade-db.mjs', 'schema037',
                     'schema038', 'EDGE_REGISTER_SETTINGS_SYNC_MODE', 'EDGE_STAFF_ROSTER_SYNC_MODE',
                     'runtime-head-038-', 'runtime-head-037-', 'Действующая точка: 037 -> 038'):
            self.assertIn(name, guide)


if __name__ == '__main__':
    unittest.main()
