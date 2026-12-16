@echo off
rem Start Amalgative Server from this folder, whatever directory you run it from.
rem The first run creates server.env (settings) and data\ beside this script.
setlocal
"%~dp0node\node.exe" "%~dp0server.mjs" %*
if errorlevel 1 pause
