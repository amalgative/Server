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
  [string]$FromDir = "",
  [switch]$AutoStart
)

$ErrorActionPreference = "Stop"
$Repo = "amalgative/Server"

$Arch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture
$Target = if ($Arch -eq [System.Runtime.InteropServices.Architecture]::Arm64) { "windows-arm64" } else { "windows-x64" }

if ($FromDir) {
  if (-not (Test-Path $FromDir)) { throw "FromDir does not exist: $FromDir" }
  if (-not (Test-Path (Join-Path $FromDir "SHA256SUMS.txt"))) { throw "SHA256SUMS.txt not found in $FromDir" }
  if (-not $Version) {
    $LocalZip = Get-ChildItem -Path $FromDir -Filter "amalgative-server-*-$Target.zip" | Sort-Object Name | Select-Object -Last 1
    if (-not $LocalZip) { throw "No amalgative-server-*-$Target.zip found in $FromDir" }
    if ($LocalZip.Name -match "^amalgative-server-(.+)-$Target\.zip$") { $Version = "v$($Matches[1])" }
  }
} elseif (-not $Version) {
  Write-Host "Checking latest Amalgative Server release..."
  $Rel = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/latest" -Headers @{ "User-Agent" = "amalgative-installer" }
  $Version = $Rel.tag_name
}
if (-not $Version) {
  throw "Could not resolve release tag."
}

$VerNum = $Version.TrimStart("v")
$ZipName = "amalgative-server-$VerNum-$Target.zip"
$BaseUrl = "https://github.com/$Repo/releases/download/$Version"

$Tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("amed-install-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $Tmp -Force | Out-Null

try {
  $ZipPath = Join-Path $Tmp $ZipName
  $SumsPath = Join-Path $Tmp "SHA256SUMS.txt"

  if ($FromDir) {
    Write-Host "Installing $ZipName ($Version) from $FromDir..."
    Copy-Item -Path (Join-Path $FromDir $ZipName) -Destination $ZipPath -Force
    Copy-Item -Path (Join-Path $FromDir "SHA256SUMS.txt") -Destination $SumsPath -Force
  } else {
    Write-Host "Downloading $ZipName ($Version)..."
    Invoke-WebRequest -Uri "$BaseUrl/$ZipName" -OutFile $ZipPath -UseBasicParsing
    Invoke-WebRequest -Uri "$BaseUrl/SHA256SUMS.txt" -OutFile $SumsPath -UseBasicParsing
  }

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

  [System.IO.File]::WriteAllText((Join-Path $Dir "VERSION"), "$VerNum`n")

  $WrapperCmd = @'
@echo off
setlocal
set "DIR=%~dp0"
set "CMD=%~1"
if /I "%CMD%"=="doctor" (
  shift
  call "%DIR%doctor.cmd" %*
  exit /b %ERRORLEVEL%
)
if /I "%CMD%"=="version" (
  type "%DIR%VERSION"
  exit /b %ERRORLEVEL%
)
if /I "%CMD%"=="service" goto :do_service
if /I "%CMD%"=="update" goto :do_update
if /I "%CMD%"=="upgrade" goto :do_update
if /I "%CMD%"=="start" (
  shift
  call "%DIR%start.cmd" %*
  exit /b %ERRORLEVEL%
)
call "%DIR%start.cmd" %*
exit /b %ERRORLEVEL%
:do_service
set "SUB=%~2"
if "%SUB%"=="" set "SUB=status"
powershell -NoProfile -ExecutionPolicy Bypass -Command "$dir='%DIR%'.TrimEnd('\'); $sub='%SUB%'.ToLowerInvariant(); switch ($sub) { 'install' { $a=New-ScheduledTaskAction -Execute 'cmd.exe' -Argument ('/c \"' + $dir + '\start.cmd\"') -WorkingDirectory $dir; $t=New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME; Register-ScheduledTask -TaskName 'AmalgativeServer' -Action $a -Trigger $t -Force | Out-Null; Write-Host 'Installed AmalgativeServer scheduled task' } 'start' { Start-ScheduledTask -TaskName 'AmalgativeServer'; Write-Host 'Started AmalgativeServer' } 'stop' { Stop-ScheduledTask -TaskName 'AmalgativeServer' -ErrorAction SilentlyContinue; Write-Host 'Stopped AmalgativeServer' } 'status' { $x=Get-ScheduledTask -TaskName 'AmalgativeServer' -ErrorAction SilentlyContinue; if (-not $x) { Write-Host 'Service not installed (run: amalgative-server service install)' } else { Write-Host ('AmalgativeServer: ' + $x.State) } } 'restart' { Stop-ScheduledTask -TaskName 'AmalgativeServer' -ErrorAction SilentlyContinue; Start-ScheduledTask -TaskName 'AmalgativeServer'; Write-Host 'Restarted AmalgativeServer' } 'logs' { $lf=Join-Path $dir 'data\server.log'; if (Test-Path $lf) { Get-Content $lf -Tail 80 } else { Write-Host 'No log file found at data\server.log' } } 'uninstall' { Unregister-ScheduledTask -TaskName 'AmalgativeServer' -Confirm:$false -ErrorAction SilentlyContinue; Write-Host 'Removed AmalgativeServer' } default { Write-Error 'Usage: amalgative-server service [install|start|stop|status|restart|logs|uninstall]'; exit 2 } }"
exit /b %ERRORLEVEL%
:do_update
if /I "%~2"=="--check" (
  powershell -NoProfile -ExecutionPolicy Bypass -Command "$cur=(Get-Content '%DIR%VERSION' -Raw).Trim(); $rel=Invoke-RestMethod -Uri 'https://api.github.com/repos/amalgative/Server/releases/latest' -Headers @{'User-Agent'='amalgative-server-cli'}; $latest=($rel.tag_name -replace '^v',''); if ($cur -eq $latest) { Write-Host ('Up to date: v' + $cur) } else { Write-Host ('Update available: v' + $cur + ' -> v' + $latest + ' (run: amalgative-server update)') }"
  exit /b %ERRORLEVEL%
)
powershell -NoProfile -ExecutionPolicy Bypass -Command "& ([scriptblock]::Create((irm https://amalgative.com/install-server.ps1))) -Dir '%DIR%'"
'@
  [System.IO.File]::WriteAllText((Join-Path $Dir "amalgative-server.cmd"), $WrapperCmd.Replace("`n", "`r`n"))

  if ($AutoStart) {
    $Action = New-ScheduledTaskAction -Execute "cmd.exe" -Argument "/c `"$Dir\start.cmd`"" -WorkingDirectory $Dir
    $Trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
    Register-ScheduledTask -TaskName "AmalgativeServer" -Action $Action -Trigger $Trigger -Force | Out-Null
    Write-Host "Registered scheduled logon task: AmalgativeServer"
  } else {
    try {
      $ExistingTask = Get-ScheduledTask -TaskName "AmalgativeServer" -ErrorAction SilentlyContinue
      if ($ExistingTask -and $ExistingTask.State -eq "Running") {
        Stop-ScheduledTask -TaskName "AmalgativeServer"
        Start-ScheduledTask -TaskName "AmalgativeServer"
        Write-Host "Restarted scheduled task: AmalgativeServer"
      }
    } catch {}
  }

  Write-Host ""
  Write-Host "Installed Amalgative Server $Version ($Target) to: $Dir"
  Write-Host "Start server:        $Dir\start.cmd"
  Write-Host "Diagnostics/backup:  $Dir\doctor.cmd check"
  Write-Host "Self-update CLI:     $Dir\amalgative-server.cmd update"
} finally {
  if (Test-Path $Tmp) { Remove-Item -Path $Tmp -Recurse -Force }
}
