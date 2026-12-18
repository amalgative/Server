# Amalgative Server installer & upgrader for Windows (Apache-2.0).
# Downloads the official standalone release ZIP from GitHub Releases, verifies its
# SHA-256 checksum against SHA256SUMS.txt, and preserves existing server.env and data\.
#
# Usage:
#   irm https://amalgative.com/install-server.ps1 | iex
#   .\install.ps1 [-Version v0.2.9] [-Dir PATH] [-AutoStart]
[CmdletBinding()]
param(
  [string]$Version = "",
  [string]$Dir = "$env:LOCALAPPDATA\AmalgativeServer",
  [switch]$AutoStart
)

$ErrorActionPreference = "Stop"
$Repo = "amalgative/Server"

$Arch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture
$Target = if ($Arch -eq [System.Runtime.InteropServices.Architecture]::Arm64) { "windows-arm64" } else { "windows-x64" }

if (-not $Version) {
  Write-Host "Checking latest Amalgative Server release..."
  $Rel = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/latest" -Headers @{ "User-Agent" = "amalgative-installer" }
  $Version = $Rel.tag_name
}
if (-not $Version) {
  throw "Could not resolve latest release tag from GitHub."
}

$VerNum = $Version.TrimStart("v")
$ZipName = "amalgative-server-$VerNum-$Target.zip"
$BaseUrl = "https://github.com/$Repo/releases/download/$Version"

$Tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("amed-install-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $Tmp -Force | Out-Null

try {
  $ZipPath = Join-Path $Tmp $ZipName
  $SumsPath = Join-Path $Tmp "SHA256SUMS.txt"

  Write-Host "Downloading $ZipName ($Version)..."
  Invoke-WebRequest -Uri "$BaseUrl/$ZipName" -OutFile $ZipPath -UseBasicParsing
  Invoke-WebRequest -Uri "$BaseUrl/SHA256SUMS.txt" -OutFile $SumsPath -UseBasicParsing

  $Expected = $null
  foreach ($Line in Get-Content $SumsPath) {
    if ($Line -match "^([0-9a-fA-F]{64})\s+\*?(.+)$" -and $Matches[2].Trim() -eq $ZipName) {
      $Expected = $Matches[1].ToLowerInvariant()
      break
    }
  }
  if (-not $Expected) {
    throw "$ZipName not found in SHA256SUMS.txt"
  }

  $Actual = (Get-FileHash -Path $ZipPath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($Actual -ne $Expected) {
    throw "SHA-256 mismatch for $ZipName (expected $Expected, got $Actual)"
  }
  Write-Host "SHA-256 verified ($Actual)."

  $Unpack = Join-Path $Tmp "unpack"
  Expand-Archive -Path $ZipPath -DestinationPath $Unpack -Force
  $SrcDir = Join-Path $Unpack "amalgative-server-$VerNum-$Target"
  if (-not (Test-Path $SrcDir)) {
    $SrcDir = (Get-ChildItem -Path $Unpack -Directory | Select-Object -First 1).FullName
  }

  New-Item -ItemType Directory -Path $Dir -Force | Out-Null
  $ExistingDb = Join-Path $Dir "data\rooms.db"
  $DoctorCmd = Join-Path $Dir "doctor.cmd"
  if ((Test-Path $ExistingDb) -and (Test-Path $DoctorCmd)) {
    $BkpDir = Join-Path $Dir "data\backups"
    New-Item -ItemType Directory -Path $BkpDir -Force | Out-Null
    try { & $DoctorCmd backup (Join-Path $BkpDir "pre-upgrade-$VerNum.sqlite") | Out-Null } catch {}
  }

  $NodeDest = Join-Path $Dir "node"
  if (Test-Path $NodeDest) { Remove-Item -Path $NodeDest -Recurse -Force }
  Copy-Item -Path (Join-Path $SrcDir "node") -Destination $NodeDest -Recurse -Force

  foreach ($File in @("server.mjs", "doctor.mjs", "admin.html", "server.env.example", "README.txt", "THIRD_PARTY_NOTICES.txt", "start.cmd", "doctor.cmd")) {
    $SrcFile = Join-Path $SrcDir $File
    if (Test-Path $SrcFile) {
      Copy-Item -Path $SrcFile -Destination (Join-Path $Dir $File) -Force
    }
  }

  if ($AutoStart) {
    $Action = New-ScheduledTaskAction -Execute "cmd.exe" -Argument "/c `"$Dir\start.cmd`"" -WorkingDirectory $Dir
    $Trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
    Register-ScheduledTask -TaskName "AmalgativeServer" -Action $Action -Trigger $Trigger -Force | Out-Null
    Write-Host "Registered scheduled logon task: AmalgativeServer"
  }

  Write-Host ""
  Write-Host "Installed Amalgative Server $Version ($Target) to: $Dir"
  Write-Host "Start server:        $Dir\start.cmd"
  Write-Host "Diagnostics/backup:  $Dir\doctor.cmd check"
} finally {
  if (Test-Path $Tmp) { Remove-Item -Path $Tmp -Recurse -Force }
}
