@echo off
title Proyecto-Cam
cd /d "%~dp0"

if not exist "node_modules" (
  echo [Proyecto-Cam] Instalando dependencias por primera vez...
  call npm install
  if errorlevel 1 (
    echo Error instalando dependencias. Verifica que Node.js este instalado.
    pause
    exit /b 1
  )
)

if not exist "dist\server\index.js" (
  echo [Proyecto-Cam] Compilando aplicacion...
  call npm run build
  if errorlevel 1 (
    echo Error al compilar el proyecto.
    pause
    exit /b 1
  )
)

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$root = (Get-Location).Path; " ^
  "$url = 'http://localhost:3000/control'; " ^
  "$health = 'http://127.0.0.1:3000/api/health'; " ^
  "$running = $false; " ^
  "try { $r = Invoke-WebRequest -Uri $health -UseBasicParsing -TimeoutSec 1 -ErrorAction Stop; if ($r.StatusCode -eq 200) { $running = $true } } catch {} " ^
  "if (-not $running) { " ^
  "  Start-Process -FilePath 'node' -ArgumentList 'dist\server\index.js' -WorkingDirectory $root -WindowStyle Hidden; " ^
  "  for ($i = 0; $i -lt 20; $i++) { " ^
  "    Start-Sleep -Milliseconds 200; " ^
  "    try { $r = Invoke-WebRequest -Uri $health -UseBasicParsing -TimeoutSec 1 -ErrorAction Stop; if ($r.StatusCode -eq 200) { break } } catch {} " ^
  "  } " ^
  "} " ^
  "$candidates = @( " ^
  "  (Join-Path $env:ProgramFiles 'BraveSoftware\Brave-Browser\Application\brave.exe'), " ^
  "  (Join-Path ${env:ProgramFiles(x86)} 'BraveSoftware\Brave-Browser\Application\brave.exe'), " ^
  "  (Join-Path $env:LOCALAPPDATA 'BraveSoftware\Brave-Browser\Application\brave.exe'), " ^
  "  (Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe'), " ^
  "  (Join-Path $env:LOCALAPPDATA 'Google\Chrome\Application\chrome.exe'), " ^
  "  (Join-Path ${env:ProgramFiles(x86)} 'Microsoft\Edge\Application\msedge.exe'), " ^
  "  (Join-Path $env:ProgramFiles 'Microsoft\Edge\Application\msedge.exe') " ^
  "); " ^
  "$browser = $candidates | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1; " ^
  "if ($browser) { " ^
  "  Start-Process -FilePath $browser -ArgumentList ('--app=' + $url), '--window-size=1180,780'; " ^
  "} else { " ^
  "  Start-Process $url; " ^
  "}"

exit /b 0
