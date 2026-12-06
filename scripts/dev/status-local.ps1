. "$PSScriptRoot\lib.ps1"

$root = Get-RepoRoot

Write-Host "== PM2 =="
Invoke-Pm2 status

Write-Host ""
Write-Host "== Native Daemons =="
foreach ($daemon in @(
  @{ Name = "Memurai"; PidFile = (Join-Path $root ".local-dev\memurai.pid"); ProcessName = "memurai" },
  @{ Name = "NATS";    PidFile = (Join-Path $root ".local-dev\nats.pid");    ProcessName = "nats-server" }
)) {
  if (Test-Path -LiteralPath $daemon.PidFile) {
    $pidVal = [int](Get-Content -LiteralPath $daemon.PidFile -Raw)
    $proc = Get-Process -Id $pidVal -ErrorAction SilentlyContinue
    if ($proc -and $proc.ProcessName -eq $daemon.ProcessName) {
      Write-Host ("{0}: running (PID {1})" -f $daemon.Name, $pidVal)
    } else {
      Write-Host ("{0}: stale pid file (PID {1})" -f $daemon.Name, $pidVal)
    }
  } else {
    Write-Host ("{0}: not managed by supervisor" -f $daemon.Name)
  }
}

Write-Host ""
Write-Host "== Ports =="
foreach ($port in @(4222, 8222, 6379, 9050, 19100, 3001, 3002, 3999, 2222, 8080)) {
  $ok = Test-NetConnection -ComputerName 127.0.0.1 -Port $port -InformationLevel Quiet -WarningAction SilentlyContinue
  Write-Host ("{0}: {1}" -f $port, $ok)
}

Write-Host ""
Write-Host "== Frontend dev tunnel logs =="
Invoke-Pm2 logs msh-devtunnel --lines 20 --nostream

Write-Host ""
Write-Host "== Admin dev tunnel logs =="
Invoke-Pm2 logs msh-admin-devtunnel --lines 20 --nostream
