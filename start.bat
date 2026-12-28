@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 22.18+ ^(22.x^) or 24.11+ is required, but "node" was not found on PATH.
  echo Install Node.js from https://nodejs.org/ and run this file again.
  echo.
  pause
  exit /b 1
)

call npm ls --omit=dev --all >nul 2>nul
if errorlevel 1 (
  echo Installing runtime dependencies...
  call npm install --omit=dev
  if errorlevel 1 (
    echo.
    echo Dependency installation failed. Check your network connection and run this file again.
    echo.
    pause
    exit /b 1
  )
)

node server.mjs
echo.
pause
endlocal
