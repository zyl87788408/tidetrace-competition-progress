@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0acceptance.ps1" %*
set EXITCODE=%ERRORLEVEL%
if not "%EXITCODE%"=="0" (
  echo.
  echo TideTrace Windows acceptance did not complete. Review the report and fix the failed or untested item.
  pause
)
exit /b %EXITCODE%
