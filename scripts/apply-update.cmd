@echo off
chcp 65001 >nul
setlocal
set "ROOT=%~dp0.."
set "SRC=%ROOT%\rust\update-staging\dev-epoch-workbench-tauri.exe"
set "DST=%ROOT%\rust\target\release\dev-epoch-workbench-tauri.exe"

if not exist "%SRC%" (
  echo [ERROR] Staged binary not found: %SRC%
  pause
  exit /b 1
)

echo Waiting for AgentSymphony to exit...
echo (Please close the AgentSymphony window if it is still open.)
:wait_loop
tasklist /FI "IMAGENAME eq dev-epoch-workbench-tauri.exe" 2>nul | find /I "dev-epoch-workbench-tauri.exe" >nul
if %ERRORLEVEL%==0 (
  timeout /t 1 /nobreak >nul
  goto wait_loop
)

echo Updating desktop binary...
copy /Y "%SRC%" "%DST%" >nul
if errorlevel 1 (
  echo [ERROR] Failed to overwrite %DST%. Waiting 2s and retrying...
  timeout /t 2 /nobreak >nul
  copy /Y "%SRC%" "%DST%" >nul
  if errorlevel 1 (
    echo [ERROR] Update failed. Make sure no process is locking the file.
    pause
    exit /b 1
  )
)

echo Update complete! Launching AgentSymphony...
start "" "%DST%"
exit /b 0
