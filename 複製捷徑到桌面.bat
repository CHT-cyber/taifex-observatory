@echo off
chcp 65001 >nul
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -Command "$desktop = [Environment]::GetFolderPath('Desktop'); Copy-Item -Force (Join-Path $PWD '台指期點數跳動觀測站.lnk') (Join-Path $desktop '台指期點數跳動觀測站.lnk'); Write-Host '已成功複製小貓捷徑到桌面！' -ForegroundColor Green"
pause
