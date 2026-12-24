$ErrorActionPreference = 'SilentlyContinue'
$projectRoot = Split-Path -Parent $PSScriptRoot
$url = 'http://127.0.0.1:3888'
$healthUrl = "$url/api/health"

function Test-ServerUp {
    try {
        $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 1 $healthUrl
        return ($r.StatusCode -eq 200)
    } catch {
        return $false
    }
}

if (Test-ServerUp) {
    Start-Process $url
    exit 0
}

Start-Process -FilePath 'node' -ArgumentList 'server/index.mjs' -WorkingDirectory $projectRoot -WindowStyle Minimized

for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Milliseconds 250
    if (Test-ServerUp) {
        break
    }
}

Start-Process $url
