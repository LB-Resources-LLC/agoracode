param(
  [int]$Port = 4789,
  [switch]$NoBrowser
)

$ErrorActionPreference = "SilentlyContinue"
$repoRoot = Split-Path -Parent $PSScriptRoot
$url = "http://127.0.0.1:$Port"
$healthUrl = "$url/api/health"
$dataDir = if ($env:CROSS_SWARM_HOME) { $env:CROSS_SWARM_HOME } else { Join-Path $env:USERPROFILE ".cross-swarm" }
$logFile = Join-Path $dataDir "daemon.log"

function Test-CrossSwarmHealth {
  try {
    $res = Invoke-RestMethod -Uri $healthUrl -Method Get -TimeoutSec 1
    return ($null -ne $res -and $res.ok -eq $true)
  } catch {
    return $false
  }
}

if (-not (Test-CrossSwarmHealth)) {
  if (-not (Test-Path $dataDir)) {
    New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
  }
  $nodeExe = (Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source)
  if (-not $nodeExe) { $nodeExe = "node" }

  $cliPath = Join-Path $repoRoot "src\cli.mjs"
  Start-Process -FilePath $nodeExe `
    -ArgumentList @("`"$cliPath`"", "serve", "--port", "$Port") `
    -WorkingDirectory $repoRoot `
    -WindowStyle Hidden `
    -RedirectStandardOutput $logFile `
    -RedirectStandardError "$logFile.err" | Out-Null

  $deadline = (Get-Date).AddSeconds(8)
  while ((Get-Date) -lt $deadline) {
    if (Test-CrossSwarmHealth) { break }
    Start-Sleep -Milliseconds 200
  }
}

if (-not $NoBrowser) {
  $candidates = @(
    "$env:ProgramFiles (x86)\Microsoft\Edge\Application\msedge.exe",
    "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe",
    "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
    "$env:ProgramFiles (x86)\Google\Chrome\Application\chrome.exe",
    "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe"
  )
  $browser = $candidates | Where-Object { Test-Path $_ } | Select-Object -First 1
  if ($browser) {
    Start-Process -FilePath $browser -ArgumentList @("--app=$url", "--window-size=1440,920") | Out-Null
  } else {
    Start-Process $url | Out-Null
  }
}
