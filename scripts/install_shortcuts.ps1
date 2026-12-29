param(
  [switch]$AutoStart,
  [switch]$RemoveAutoStart
)

$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent $PSScriptRoot
$vbsPath = Join-Path $repoRoot "scripts\launch_app.vbs"
$iconPath = Join-Path $repoRoot "ui\cross-swarm.ico"
$wscriptExe = Join-Path $env:SystemRoot "System32\wscript.exe"

if (-not (Test-Path $vbsPath)) {
  throw "Missing launcher script: $vbsPath"
}

$shell = New-Object -ComObject WScript.Shell

function New-AppShortcut([string]$lnkPath, [string]$arguments, [string]$description) {
  $sc = $shell.CreateShortcut($lnkPath)
  $sc.TargetPath = $wscriptExe
  $sc.Arguments = $arguments
  $sc.WorkingDirectory = $repoRoot
  $sc.Description = $description
  if (Test-Path $iconPath) {
    $sc.IconLocation = "$iconPath,0"
  }
  $sc.Save()
}

$desktopLnk = Join-Path ([Environment]::GetFolderPath("Desktop")) "Cross-Swarm.lnk"
$startMenuLnk = Join-Path ([Environment]::GetFolderPath("Programs")) "Cross-Swarm.lnk"
$startupLnk = Join-Path ([Environment]::GetFolderPath("Startup")) "Cross-Swarm Daemon.lnk"

New-AppShortcut -lnkPath $desktopLnk -arguments "`"$vbsPath`"" -description "Launch Cross-Swarm Multi-LLM Swarm Board (silent background daemon + app window)"
New-AppShortcut -lnkPath $startMenuLnk -arguments "`"$vbsPath`"" -description "Launch Cross-Swarm Multi-LLM Swarm Board (silent background daemon + app window)"

Write-Output "Created Desktop shortcut   : $desktopLnk"
Write-Output "Created Start Menu shortcut: $startMenuLnk"

if ($AutoStart) {
  New-AppShortcut -lnkPath $startupLnk -arguments "`"$vbsPath`" -NoBrowser" -description "Start Cross-Swarm background daemon at Windows login"
  Write-Output "Enabled login auto-start   : $startupLnk"
} elseif ($RemoveAutoStart -and (Test-Path $startupLnk)) {
  Remove-Item -LiteralPath $startupLnk -Force
  Write-Output "Removed login auto-start   : $startupLnk"
}
