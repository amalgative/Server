<#
.SYNOPSIS
Registers Amalgative Server as a Windows service using NSSM (or sc.exe fallback).
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\install-windows-service.ps1 -BundleDir "C:\AmalgativeServer"
#>
param(
  [string]$BundleDir = "C:\AmalgativeServer",
  [string]$ServiceName = "AmalgativeServer"
)

$ErrorActionPreference = "Stop"
$NodeExe = Join-Path $BundleDir "node.exe"
if (-not (Test-Path $NodeExe)) {
  $NodeCmd = Get-Command node -ErrorAction Stop
  $NodeExe = $NodeCmd.Source
}
$Entry = Join-Path $BundleDir "apps\self-hosted\src\server.ts"
if (-not (Test-Path $Entry)) {
  $Entry = Join-Path $BundleDir "server.mjs"
}
if (-not (Test-Path $Entry)) {
  throw "Could not find Amalgative Server entrypoint under $BundleDir"
}

$Nssm = Get-Command nssm -ErrorAction SilentlyContinue
if ($Nssm) {
  & $Nssm.Source install $ServiceName $NodeExe $Entry
  & $Nssm.Source set $ServiceName AppDirectory $BundleDir
  & $Nssm.Source set $ServiceName Start SERVICE_AUTO_START
  & $Nssm.Source start $ServiceName
  Write-Host "Installed and started $ServiceName via NSSM."
} else {
  $BinPath = "`"$NodeExe`" `"$Entry`""
  sc.exe create $ServiceName binPath= $BinPath start= auto DisplayName= "Amalgative Server" | Out-Null
  sc.exe start $ServiceName | Out-Null
  Write-Host "Installed and started $ServiceName via sc.exe."
}
