$ErrorActionPreference = 'Stop'

$projectRoot  = Split-Path -Parent $PSScriptRoot
$vbsPath      = Join-Path $projectRoot 'scripts\launch.vbs'
$iconPath     = Join-Path $projectRoot 'assets\cat-observatory.ico'
$shortcutPath = Join-Path $projectRoot '台指期點數跳動觀測站.lnk'

if (!(Test-Path $iconPath)) {
    throw "找不到圖示檔案: $iconPath"
}

$wsh = New-Object -ComObject WScript.Shell
$sc = $wsh.CreateShortcut($shortcutPath)
# Use Microsoft-signed wscript.exe to avoid SmartScreen warnings while supporting Taskbar pinning
$sc.TargetPath = "$env:SystemRoot\System32\wscript.exe"
$sc.Arguments = "`"$vbsPath`""
$sc.WorkingDirectory = $projectRoot
$sc.IconLocation = "$iconPath,0"
$sc.Description = '台指期點數跳動觀測站 (日盤/夜盤 · 五分K/小時K/日K/周K · 均線與扣抵值)'
$sc.WindowStyle = 1
$sc.Save()

Write-Output "Shortcut Updated: $shortcutPath -> $($sc.TargetPath) $($sc.Arguments)"
