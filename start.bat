@echo off
chcp 65001 >nul
title 台指期點數跳動觀測站 Server
cd /d "%~dp0"

:: Check if Observatory server is already running on 127.0.0.1:3888
powershell -NoProfile -Command "try { $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 1 http://127.0.0.1:3888/api/health; if ($r.StatusCode -eq 200) { exit 0 } else { exit 1 } } catch { exit 1 }"
if %errorlevel%==0 (
    echo 觀測站已在運行中，直接開啟瀏覽器...
    start "" "http://127.0.0.1:3888"
    exit /b 0
)

echo 正在啟動【台指期點數跳動觀測站】...
echo 服務網址: http://127.0.0.1:3888

:: Open browser once server is ready (in background waiter)
start "" /b powershell -NoProfile -WindowStyle Hidden -Command "for ($i=0; $i -lt 25; $i++) { try { $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 1 http://127.0.0.1:3888/api/health; if ($r.StatusCode -eq 200) { Start-Process 'http://127.0.0.1:3888'; exit 0 } } catch {}; Start-Sleep -Milliseconds 300 }; Start-Process 'http://127.0.0.1:3888'"

node server/index.mjs
pause
