#Requires -Version 5.1
<#
.SYNOPSIS
Point server, phase 'backup' (owner 06.12.2026): hourly encrypted copies of the point database
on a fresh install, without an operator.
.DESCRIPTION
Run in elevated 64-bit Windows PowerShell 5.1 after install-point-server.ps1 (phase 'core') of
the same release, from the folder that also holds install-edge-backup.ps1 and its pinned files.
Steps, each with one JSON progress line on standard output:
  1. the point of this server, from the core's foundation-state.json;
  2. nothing to do when the backup task is already installed (a continued install);
  3. the place for the copies: an NTFS partition other than the database's (a partition labelled
     PickChickBackup first, then the one with most free space). Without one, owner decision
     06.12.2026 "10 GB partition from disk C:": -CarveGigabytes of free space on the database disk
     become the partition PickChickBackup (unallocated space first, else C: is shrunk while at
     least -KeepFreeGigabytes stay free on C:);
  4. install-edge-backup.ps1 -Mode Install with -AllowSameDisk (owner decision 14.11.2026: until
     a second disk is connected another partition of the database disk is accepted) and the first
     verified copy.
The backup login and its password were left by the core (install-point-server.ps1). Nothing
secret is printed; the archive key stays in EdgeBackup\private and the owner copies it to a USB
stick later (infra/windows/edge-backup.md, section on the key). A failure throws; the register's bootstrap
records it and the install of the point goes on.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][ValidatePattern('^[a-f0-9]{40}$')][string]$SourceCommit,
    [ValidateRange(5, 50)][int]$CarveGigabytes = 10,
    [ValidateRange(5, 200)][int]$KeepFreeGigabytes = 20,
    [ValidateRange(1, 100)][int]$MinimumFreeGigabytes = 3
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$FoundationRelease = 'edge-0186902'
$BackupLabel = 'PickChickBackup'
$BackupFolder = 'PickChickBackups'
$scriptRoot = $PSScriptRoot
if (-not $scriptRoot -and $MyInvocation.MyCommand.Path) { $scriptRoot = Split-Path -Parent $MyInvocation.MyCommand.Path }
if (-not $scriptRoot) { throw 'The folder of this script is unknown.' }
$data = Join-Path ([Environment]::GetFolderPath('CommonApplicationData')) 'PickChick'
$stateFile = Join-Path $data ('EdgeTools\' + $FoundationRelease + '\private\foundation-state.json')
$recordRoot = Join-Path $data ('EdgeTools\point-install-' + $SourceCommit.Substring(0, 7))

function Write-Step([string]$Step, [hashtable]$Extra = @{}) {
    $line = [ordered]@{ event = 'point_backup'; step = $Step }
    foreach ($key in $Extra.Keys) { $line[$key] = $Extra[$key] }
    Write-Output (($line | ConvertTo-Json -Compress))
}

<# Partitions that may hold the copies: NTFS, fixed, healthy, with a letter other than the
   database's and enough free space. The PickChickBackup partition first, then most free space. #>
function Get-BackupVolumes([string]$DataLetter, [long]$MinimumFree) {
    $found = @(Get-Volume | Where-Object {
            $_.DriveLetter -and ([string]$_.DriveLetter).ToUpperInvariant() -ne $DataLetter -and
            $_.FileSystem -eq 'NTFS' -and [string]$_.DriveType -eq 'Fixed' -and
            [string]$_.HealthStatus -eq 'Healthy' -and $_.SizeRemaining -ge $MinimumFree
        })
    return @($found | Sort-Object -Property @{ Expression = { $_.FileSystemLabel -ceq $BackupLabel }; Descending = $true }, @{ Expression = { $_.SizeRemaining }; Descending = $true })
}

<# Owner decision 06.12.2026: a partition of -CarveGigabytes on the database disk. Returns its
   letter and whether the database partition was shrunk, or throws with a reason that names no
   secret. Prints nothing: the caller reports. #>
function New-BackupPartition([string]$DataLetter, [long]$Carve, [long]$KeepFree) {
    $system = Get-Partition -DriveLetter $DataLetter
    $disk = Get-Disk -Number $system.DiskNumber
    $shrunk = $false
    if ($disk.LargestFreeExtent -lt $Carve) {
        $volume = Get-Volume -DriveLetter $DataLetter
        if ($volume.SizeRemaining - $Carve -lt $KeepFree) { throw 'BACKUP_NO_SPACE' }
        $supported = Get-PartitionSupportedSize -DiskNumber $system.DiskNumber -PartitionNumber $system.PartitionNumber
        $target = $system.Size - $Carve
        if ($target -lt $supported.SizeMin) { throw 'BACKUP_CANNOT_SHRINK' }
        Resize-Partition -DiskNumber $system.DiskNumber -PartitionNumber $system.PartitionNumber -Size $target
        $shrunk = $true
    }
    try {
        $partition = New-Partition -DiskNumber $system.DiskNumber -UseMaximumSize -AssignDriveLetter
        $null = Format-Volume -Partition $partition -FileSystem NTFS -NewFileSystemLabel $BackupLabel -Confirm:$false
    } catch {
        if ($shrunk) {
            # Give the space back to the database partition; the copies then wait for a disk.
            try {
                $max = (Get-PartitionSupportedSize -DiskNumber $system.DiskNumber -PartitionNumber $system.PartitionNumber).SizeMax
                Resize-Partition -DiskNumber $system.DiskNumber -PartitionNumber $system.PartitionNumber -Size $max
            } catch { }
        }
        throw 'BACKUP_PARTITION_FAILED'
    }
    $deadline = [DateTime]::UtcNow.AddSeconds(30)
    do {
        $letter = (Get-Partition -DiskNumber $partition.DiskNumber -PartitionNumber $partition.PartitionNumber).DriveLetter
        if ($letter -and [string]$letter -match '^[A-Za-z]$') { return [pscustomobject]@{ letter = ([string]$letter).ToUpperInvariant(); shrunk = $shrunk } }
        Start-Sleep -Seconds 1
    } while ([DateTime]::UtcNow -lt $deadline)
    throw 'BACKUP_PARTITION_FAILED'
}

if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT -or -not [Environment]::Is64BitProcess -or $PSVersionTable.PSEdition -ne 'Desktop') { throw 'Use elevated x64 Windows PowerShell 5.1.' }
if (-not ([Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Elevated administrator shell required.' }
if (-not (Test-Path -LiteralPath (Join-Path $recordRoot 'completed.json') -PathType Leaf)) { throw 'The core of this release is not installed.' }
if (-not (Test-Path -LiteralPath $stateFile -PathType Leaf)) { throw 'The point core left no state.' }

# 1. The point.
$state = [IO.File]::ReadAllText($stateFile) | ConvertFrom-Json
$branch = [guid]::Empty
if (-not [guid]::TryParse([string]$state.branchId, [ref]$branch) -or $branch -eq [guid]::Empty) { throw 'The point core state has no point.' }
Write-Step 'point'

# 2. A continued install: the task of an earlier run stays as it is.
if (Get-ScheduledTask -TaskPath '\PickChick\' -TaskName 'PickChickEdgeBackup' -ErrorAction SilentlyContinue) {
    Write-Step 'already_installed'
    return
}

# 3. The place for the copies.
$dataLetter = $data.Substring(0, 1).ToUpperInvariant()
$volumes = @(Get-BackupVolumes $dataLetter ([long]$MinimumFreeGigabytes * 1GB))
if ($volumes.Count) {
    $letter = ([string]$volumes[0].DriveLetter).ToUpperInvariant()
    Write-Step 'partition_found' @{ drive = $letter }
} else {
    $created = New-BackupPartition $dataLetter ([long]$CarveGigabytes * 1GB) ([long]$KeepFreeGigabytes * 1GB)
    $letter = $created.letter
    Write-Step 'partition_created' @{ drive = $letter; gigabytes = $CarveGigabytes; shrunk = $created.shrunk }
}
$destination = $letter + ':\' + $BackupFolder

# 4. The backup task and its first verified copy.
Write-Step 'installing' @{ destination = $destination }
$text = & (Join-Path $scriptRoot 'install-edge-backup.ps1') -Mode Install -BranchId $branch -Destination $destination -AllowSameDisk | Out-String
$result = $text | ConvertFrom-Json
$health = $result.health
if ($result.lastTaskResult -ne 0 -or $null -eq $health -or [string]$health.state -cne 'ok') {
    Write-Step 'first_copy_failed' @{ destination = $destination; lastTaskResult = $result.lastTaskResult; health = [string]$health.state; error = [string]$health.error }
    throw 'BACKUP_FIRST_COPY_FAILED'
}
Write-Step 'installed' @{ destination = $destination; destinationKind = [string]$result.destinationKind; copies = $health.copies; schema = $health.schema; keyId = [string]$health.keyId }
