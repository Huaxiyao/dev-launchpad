@echo off
setlocal EnableExtensions EnableDelayedExpansion
cd /d "%~dp0"
chcp 65001 >nul
title Dev Launchpad - Local Dev Server Control Panel

rem ---------------------------------------------------------------
rem  Dev Launchpad - one-click launcher
rem  Closing this window (or Ctrl+C) reclaims every managed child process.
rem ---------------------------------------------------------------

where node >nul 2>nul
if errorlevel 1 (
    echo.
    echo   [X] Node.js not found.
    echo       Please install Node.js 18.17 or newer: https://nodejs.org/
    echo.
    pause
    exit /b 1
)

for /f "tokens=*" %%v in ('node -v') do set NODE_VERSION=%%v
echo.
echo   Starting Dev Launchpad  ^(Node !NODE_VERSION!^)
echo   Working directory: %CD%
echo.
node src/server.js %*
set EXIT_CODE=%ERRORLEVEL%
echo.
if not "%EXIT_CODE%"=="0" (
    echo   [!] Launchpad exited with code %EXIT_CODE%
) else (
    echo   Launchpad stopped - all managed processes have been reclaimed.
)
echo.
pause
endlocal
