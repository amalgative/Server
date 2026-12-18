@echo off
rem Run Amalgative Server diagnostics, backups, restores, or blob offload from this package.
setlocal
if "%AMED_DATA_DIR%"=="" set "AMED_DATA_DIR=%~dp0data"
"%~dp0node\node.exe" "%~dp0doctor.mjs" %*
if errorlevel 1 pause
