. "$PSScriptRoot\lib.ps1"

$root = Get-RepoRoot
Import-LocalDevEnv

$nats = Join-Path $root ".local-dev\tools\nats\nats-server.exe"
$conf = Join-Path $PSScriptRoot "nats-local.conf"
$logDir = Join-Path $root ".local-dev"
$logFile = Join-Path $logDir "nats.log"

if (-not (Test-Path -LiteralPath $nats)) {
  Write-Error "nats-server executable not found: $nats"
  exit 1
}

New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$jsStoreDir = Join-Path $logDir "nats-jetstream"
New-Item -ItemType Directory -Force -Path $jsStoreDir | Out-Null
$natsArgs = @("-c", $conf, "-sd", $jsStoreDir, "-l", $logFile)
if (-not [string]::IsNullOrWhiteSpace($env:NATS_TOKEN)) {
  $natsArgs += @("--auth", $env:NATS_TOKEN)
}

& $nats @natsArgs
exit $LASTEXITCODE
