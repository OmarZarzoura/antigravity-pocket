@echo off
setlocal
cd /d "%~dp0"

if not exist "server\node_modules" (
  echo [Antigravity Pocket] Installing server dependencies...
  call npm.cmd --prefix server install
  if errorlevel 1 (
    echo Failed to install server dependencies.
    pause
    exit /b 1
  )
)

echo [Antigravity Pocket] Starting Laptop Host + Cloudflare Tunnel...
echo [Antigravity Pocket] Local Companion UI will open at http://127.0.0.1:4790
start "" /b powershell -NoProfile -WindowStyle Hidden -Command "Start-Sleep -Seconds 3; Start-Process 'http://127.0.0.1:4790'"
node server/src/index.mjs
pause
