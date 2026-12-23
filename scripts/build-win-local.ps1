param(
  [string]$Version = "0.1.17-remote.1",
  [string]$OutputDir = "release",
  [switch]$ReuseResourceMonitor,
  [switch]$SkipBuild
)

$ErrorActionPreference = "Stop"
$RepoRoot = Resolve-Path (Join-Path $PSScriptRoot "..")
Set-Location $RepoRoot

$env:PATH = "$(Join-Path $RepoRoot 'node_modules\.bin');$env:PATH"

if (-not (Get-Command pnpm -ErrorAction SilentlyContinue)) {
  $shimDir = Join-Path $env:TEMP "t3code-pnpm-shim"
  New-Item -ItemType Directory -Force -Path $shimDir | Out-Null
  Set-Content -Path (Join-Path $shimDir "pnpm.cmd") -Value "@echo off`r`ncorepack pnpm %*`r`n" -Encoding ascii
  $env:PATH = "$shimDir;$env:PATH"
}

if ($ReuseResourceMonitor) {
  $env:T3CODE_DESKTOP_REUSE_RESOURCE_MONITOR = "1"
}

$argsList = @(
  "scripts/build-desktop-artifact.ts",
  "--platform", "win",
  "--target", "nsis",
  "--arch", "x64",
  "--build-version", $Version,
  "--output-dir", $OutputDir,
  "--verbose"
)
if ($SkipBuild) {
  $argsList += "--skip-build"
}

node @argsList
if ($LASTEXITCODE -ne 0) {
  exit $LASTEXITCODE
}
