. "$PSScriptRoot\lib.ps1"

$ErrorActionPreference = "Stop"
$root = Get-RepoRoot
Import-LocalDevEnv
$env:NODE_OPTIONS = "--max-old-space-size=4096"

$sdgbTransport = if ($env:SDGB_TRANSPORT) {
  $env:SDGB_TRANSPORT.Trim().ToLowerInvariant()
} else {
  "nats"
}
[Environment]::SetEnvironmentVariable("SDGB_TRANSPORT", $sdgbTransport, "Process")
Set-DefaultEnv NATS_URL "nats://127.0.0.1:4222"

Write-Host "== Checking local prerequisites =="
$mongoOk = Test-NetConnection -ComputerName 127.0.0.1 -Port 27017 -InformationLevel Quiet
if (-not $mongoOk) {
  throw "MongoDB is not reachable on 127.0.0.1:27017"
}
$memuraiBinary = "C:\ProgramData\chocolatey\lib\memurai-developer.portable\tools\memurai.exe"
if (-not (Test-Path $memuraiBinary)) {
  throw "Memurai not found at $memuraiBinary"
}
$natsBinary = Join-Path $root ".local-dev\tools\nats\nats-server.exe"
$goBinary = Join-Path $root ".local-dev\tools\go\bin\go.exe"
if ($sdgbTransport -eq "nats" -and -not (Test-Path -LiteralPath $natsBinary)) {
  throw "NATS server binary not found at $natsBinary"
}

Write-Host "== Building shared, backend, and sdgb-worker ($sdgbTransport) =="
$ocrApiRoot = Join-Path $root "ocr-api"
$automationRoot = Join-Path $root "automation"
$ocrMode = if ($env:OCR_MODE) { $env:OCR_MODE } else { "real" }
$ocrPipelineRoot = if ($env:OCR_PIPELINE_ROOT) { $env:OCR_PIPELINE_ROOT } else { Join-Path $ocrApiRoot "pipeline" }
$apiPython = Join-Path $ocrApiRoot ".venv\Scripts\python.exe"
$pipelinePython = if ($env:OCR_PYTHON) {
  $env:OCR_PYTHON
} else {
  "D:\ocr\ocr\.venv\Scripts\python.exe"
}
$ocrPython = if ($ocrMode -eq "real") { $pipelinePython } else { $apiPython }
if (-not (Test-Path -LiteralPath $ocrPython)) {
  if ($ocrMode -eq "real") {
    throw "Real OCR Python environment not found: $ocrPython"
  }
  Write-Host "== Creating fake OCR API virtual environment =="
  python -m venv (Join-Path $ocrApiRoot ".venv")
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}
& $ocrPython -c "import app, fastapi, httpx, multipart, uvicorn" 2>$null
if ($LASTEXITCODE -ne 0) {
  Write-Host "== Installing OCR API into selected Python environment =="
  & $ocrPython -m pip install --disable-pip-version-check -e $ocrApiRoot
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}
Push-Location $automationRoot
try {
  python -c "import adbutils, aiosqlite, fastapi, httpx, uvicorn"
  if ($LASTEXITCODE -ne 0) {
    throw "Automation Python dependencies are unavailable"
  }
} finally {
  Pop-Location
}

$sdgbWorkerGoDir = Join-Path $root "sdgb-worker\go"
$sdgbWorkerGoBin = Join-Path $sdgbWorkerGoDir "bin\sdgb-worker.exe"
$hasGoSdgbWorker = (Test-Path -LiteralPath (Join-Path $sdgbWorkerGoDir "go.mod")) -and `
  (Test-Path -LiteralPath (Join-Path $sdgbWorkerGoDir "cmd\sdgb-worker\main.go"))
$hasLegacySdgbWorker = Test-Path -LiteralPath (Join-Path $root "sdgb-worker\package.json")

Push-Location $root
try {
  npm --prefix shared run build
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  npm --prefix backend run build
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  if ($sdgbTransport -eq "nats") {
    if ($hasGoSdgbWorker) {
      if (-not (Test-Path -LiteralPath $goBinary)) {
        throw "Portable Go binary not found at $goBinary"
      }
      New-Item -ItemType Directory -Force -Path (Join-Path $sdgbWorkerGoDir "bin") | Out-Null
      Write-Host "== Building Go sdgb-worker =="
      Push-Location $sdgbWorkerGoDir
      try {
        $prevGoToolchain = $env:GOTOOLCHAIN
        $env:GOTOOLCHAIN = "local"
        try {
          # Disable optimizations/inlining for local Windows dev builds so
          # local AV engines do not false-positive quarantine the unsigned exe.
          & $goBinary build -gcflags="all=-N -l" -o $sdgbWorkerGoBin ./cmd/sdgb-worker
          if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        } finally {
          $env:GOTOOLCHAIN = $prevGoToolchain
        }
      } finally {
        Pop-Location
      }
      if (-not (Test-Path -LiteralPath $sdgbWorkerGoBin)) {
        throw "Go sdgb-worker binary missing immediately after build ($sdgbWorkerGoBin). Check local antivirus quarantine."
      }
    } else {
      Write-Warning "sdgb-worker/go not found; skipping Go sdgb-worker build and startup."
    }
  } elseif ($hasLegacySdgbWorker) {
    npm --prefix sdgb-worker run build
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  }
} finally {
  Pop-Location
}

$localDevDir = Join-Path $root ".local-dev"
New-Item -ItemType Directory -Force -Path $localDevDir | Out-Null

Write-Host "== Starting local Memurai =="
$memuraiPidFile = Join-Path $localDevDir "memurai.pid"
$redisReady = Test-NetConnection -ComputerName 127.0.0.1 -Port 6379 -InformationLevel Quiet -WarningAction SilentlyContinue
if (-not $redisReady) {
  $memurai = Start-Process `
    -FilePath $memuraiBinary `
    -ArgumentList @("--port", "6379", "--dir", "C:\ProgramData\MemuraiDev") `
    -WorkingDirectory $root `
    -WindowStyle Hidden `
    -PassThru
  Set-Content -LiteralPath $memuraiPidFile -Value $memurai.Id
}
$redisReady = $false
for ($attempt = 0; $attempt -lt 40; $attempt++) {
  if (Test-NetConnection -ComputerName 127.0.0.1 -Port 6379 -InformationLevel Quiet -WarningAction SilentlyContinue) {
    $redisReady = $true
    break
  }
  Start-Sleep -Milliseconds 250
}
if (-not $redisReady) {
  throw "Memurai did not bind 127.0.0.1:6379"
}

if ($sdgbTransport -eq "nats" -or (Test-Path -LiteralPath $natsBinary)) {
  Write-Host "== Starting local NATS Core =="
  $natsPidFile = Join-Path $localDevDir "nats.pid"
  $natsConf = Join-Path $PSScriptRoot "nats-local.conf"
  $natsLog = Join-Path $localDevDir "nats.log"
  $natsReady = Test-NetConnection -ComputerName 127.0.0.1 -Port 4222 -InformationLevel Quiet -WarningAction SilentlyContinue
  if (-not $natsReady) {
    $natsArgs = @("-c", $natsConf, "-l", $natsLog)
    if (-not [string]::IsNullOrWhiteSpace($env:NATS_TOKEN)) {
      $natsArgs += @("--auth", $env:NATS_TOKEN)
    }
    $natsProc = Start-Process `
      -FilePath $natsBinary `
      -ArgumentList $natsArgs `
      -WorkingDirectory $root `
      -WindowStyle Hidden `
      -PassThru
    Set-Content -LiteralPath $natsPidFile -Value $natsProc.Id
  }
  $natsReady = $false
  for ($attempt = 0; $attempt -lt 40; $attempt++) {
    if (Test-NetConnection -ComputerName 127.0.0.1 -Port 4222 -InformationLevel Quiet -WarningAction SilentlyContinue) {
      $natsReady = $true
      break
    }
    Start-Sleep -Milliseconds 250
  }
  if (-not $natsReady) {
    throw "NATS server did not bind 127.0.0.1:4222"
  }
}

Write-Host "== Starting PM2 local dev services =="
$serviceAppList = [System.Collections.Generic.List[string]]@(
  "msh-ocr-api",
  "msh-backend",
  "msh-frontend",
  "msh-admin",
  "msh-worker",
  "msh-automation"
)

$staleSdgbApps = @()
if ($sdgbTransport -eq "nats") {
  $staleSdgbApps = @(
    "msh-sdgb-stable-a",
    "msh-sdgb-stable-b",
    "msh-sdgb-recoverable-a",
    "msh-sdgb-recoverable-b"
  )
  if ($hasGoSdgbWorker -and (Test-Path -LiteralPath $sdgbWorkerGoBin)) {
    $serviceAppList.Add("msh-sdgb-go-stable")
    $serviceAppList.Add("msh-sdgb-go-recoverable")
  }
} else {
  $staleSdgbApps = @(
    "msh-sdgb-go-stable",
    "msh-sdgb-go-recoverable"
  )
  if ($hasLegacySdgbWorker) {
    $serviceAppList.Add("msh-sdgb-stable-a")
    $serviceAppList.Add("msh-sdgb-stable-b")
    $serviceAppList.Add("msh-sdgb-recoverable-a")
    $serviceAppList.Add("msh-sdgb-recoverable-b")
  }
}

$serviceAppList.Add("msh-devtunnel")
$serviceAppList.Add("msh-admin-devtunnel")
$serviceApps = $serviceAppList -join ","

# PM2 keeps the original executable when an existing app changes Python env
# or transport worker mode. Recreate msh-ocr-api and remove stale sdgb apps.
$previousErrorActionPreference = $ErrorActionPreference
$ErrorActionPreference = "SilentlyContinue"
Invoke-Pm2 delete msh-ocr-api *> $null
foreach ($stale in $staleSdgbApps) {
  Invoke-Pm2 delete $stale *> $null
}
$ErrorActionPreference = $previousErrorActionPreference

Invoke-Pm2 start ecosystem.local-dev.config.cjs --only $serviceApps --update-env
Invoke-Pm2 status

Write-Host ""
Write-Host "Services started (SDGB_TRANSPORT=$sdgbTransport). Useful commands:"
Write-Host "  npm run dev:local:status"
Write-Host "  npm run dev:local:logs"
Write-Host "  npm run dev:local:stop"
Write-Host ""
Write-Host "Dev tunnel URLs appear in these logs:"
Invoke-Pm2 logs msh-devtunnel --lines 20 --nostream
Invoke-Pm2 logs msh-admin-devtunnel --lines 20 --nostream
