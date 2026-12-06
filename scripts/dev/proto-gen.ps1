. "$PSScriptRoot\lib.ps1"

$ErrorActionPreference = "Stop"
$root = Get-RepoRoot

$buf = Join-Path $root ".local-dev\tools\buf\buf.exe"
$goPluginBin = Join-Path $root ".local-dev\tools\bin"
$esPluginBin = Join-Path $root "shared\node_modules\.bin"

if (-not (Test-Path -LiteralPath $buf)) {
  throw "buf executable not found: $buf"
}

$env:PATH = "$goPluginBin;$esPluginBin;$env:PATH"

Push-Location $root
try {
  Write-Host "== Running buf lint =="
  & $buf lint
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

  Write-Host "== Running buf generate =="
  & $buf generate
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

  Write-Host "== Building @maimai-score-hub/shared =="
  npm --prefix shared run build
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} finally {
  Pop-Location
}
