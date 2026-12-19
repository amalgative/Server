# Windows installer + bundled doctor smoke test for GitHub Actions (windows-latest).
$ErrorActionPreference = "Stop"

$Work = Join-Path ([System.IO.Path]::GetTempPath()) ("amed-win-smoke-" + [guid]::NewGuid().ToString("N"))
$DistDir = Join-Path $Work "dist"
$InstallDir = Join-Path $Work "installed"
$AdminToken = "smoke-win-admin-0123456789"
$Port = 18799

try {
  Write-Host "smoke-install-win: packaging windows-x64..."
  node tools/package-server.mjs --targets windows-x64 --out $DistDir
  if ($LASTEXITCODE -ne 0) { throw "package-server failed" }

  Write-Host "smoke-install-win: installing from $DistDir..."
  & "$PWD\infra\install\install.ps1" -FromDir $DistDir -Dir $InstallDir

  foreach ($File in @("server.mjs", "doctor.mjs", "doctor.cmd", "start.cmd", "amalgative-server.cmd", "VERSION")) {
    if (-not (Test-Path (Join-Path $InstallDir $File))) {
      throw "Missing expected file: $File"
    }
  }
  & cmd.exe /c "`"$InstallDir\amalgative-server.cmd`" service status"
  if ($LASTEXITCODE -ne 0) { throw "amalgative-server service status failed" }

  $EnvFile = Join-Path $InstallDir "server.env"
  "AMED_SERVER_HOST=127.0.0.1`r`nAMED_SERVER_PORT=$Port`r`nAMED_ADMIN_TOKEN=$AdminToken`r`nAMED_JOIN_CODE=win-join`r`n" | Set-Content -Path $EnvFile -NoNewline

  $env:AMED_SERVER_HOST = "127.0.0.1"
  $env:AMED_SERVER_PORT = "$Port"
  $env:AMED_DATA_DIR = (Join-Path $InstallDir "data")
  $env:AMED_ENV_FILE = $EnvFile
  $env:AMED_ADMIN_TOKEN = $AdminToken
  $env:AMED_JOIN_CODE = "win-join"

  $Proc = Start-Process -FilePath "cmd.exe" -ArgumentList "/c `"$InstallDir\start.cmd`"" -WorkingDirectory $InstallDir -PassThru -WindowStyle Hidden
  try {
    $Base = "http://127.0.0.1:$Port"
    $Healthy = $false
    for ($i = 0; $i -lt 50; $i++) {
      try {
        $r = Invoke-WebRequest -Uri "$Base/health" -UseBasicParsing -TimeoutSec 2
        if ($r.StatusCode -eq 200) { $Healthy = $true; break }
      } catch {}
      Start-Sleep -Milliseconds 250
    }
    if (-not $Healthy) { throw "Installed Windows server never became healthy" }

    $Info = Invoke-RestMethod -Uri "$Base/info"
    if ($Info.license -ne "Apache-2.0") { throw "Unexpected license: $($Info.license)" }
    if (-not $Info.resumableUploads.enabled) { throw "resumableUploads not enabled on /info" }

    $State = Invoke-WebRequest -Uri "$Base/admin/state" -Headers @{ Authorization = "Bearer $AdminToken" } -UseBasicParsing
    if ($State.StatusCode -ne 200) { throw "/admin/state returned $($State.StatusCode)" }
  } finally {
    if ($Proc -and -not $Proc.HasExited) {
      & taskkill.exe /F /T /PID $Proc.Id 2>$null | Out-Null
    }
    Get-Process -Name "node" -ErrorAction SilentlyContinue | Where-Object {
      try { $_.Path -and $_.Path.StartsWith($InstallDir, [System.StringComparison]::OrdinalIgnoreCase) } catch { $false }
    } | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 500
  }

  Write-Host "smoke-install-win: running doctor.cmd check..."
  & cmd.exe /c "`"$InstallDir\doctor.cmd`" check"
  if ($LASTEXITCODE -ne 0) { throw "doctor.cmd check failed" }

  Write-Host "smoke-install-win: testing in-place upgrade preservation..."
  & "$PWD\infra\install\install.ps1" -FromDir $DistDir -Dir $InstallDir
  if ((Get-Content $EnvFile -Raw) -notmatch "AMED_JOIN_CODE=win-join") {
    throw "server.env was not preserved across upgrade"
  }
  if (-not (Test-Path (Join-Path $InstallDir "data\rooms.db"))) {
    throw "data\rooms.db was not preserved across upgrade"
  }

  Write-Host "smoke-install-win: ALL CHECKS PASSED."
} finally {
  if (Test-Path $Work) { Remove-Item -Path $Work -Recurse -Force -ErrorAction SilentlyContinue }
}
