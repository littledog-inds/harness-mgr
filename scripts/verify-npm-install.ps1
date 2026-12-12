#!/usr/bin/env pwsh
# Real npm global install check for harness-mgr (#764), used by
# .github/workflows/verify-distribution.yml on Linux, macOS, and Windows.
#
# Installs -Package (a registry spec such as harness-mgr@latest, or a local
# npm pack .tgz) into a throwaway --prefix and npm cache, runs hm --version,
# hm list --json, and hm doctor --json under a throwaway HOME, then runs
# npm uninstall -g and checks that the shim and package are gone.
param(
  [Parameter(Mandatory = $true)][string]$Package,
  # Defaults to `npm view <Package> version` for registry specs.
  [string]$ExpectedVersion = ''
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$check = Join-Path $PSScriptRoot 'verify-distribution.mjs'

function Invoke-Native {
  param([Parameter(Mandatory = $true)][string]$File, [string[]]$Arguments = @())
  & $File @Arguments
  if ($LASTEXITCODE -ne 0) { throw "$File $($Arguments -join ' ') exited with code $LASTEXITCODE" }
}

$root = Join-Path ([System.IO.Path]::GetTempPath()) ('hm-npm-verify-' + [guid]::NewGuid().ToString('N'))
$prefix = Join-Path $root 'prefix'
$sandbox = Join-Path $root 'home'
New-Item -ItemType Directory -Path $prefix, $sandbox -Force | Out-Null

$envNames = @('HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'NO_COLOR', 'npm_config_cache')
$saved = @{}
foreach ($name in $envNames) { $saved[$name] = [Environment]::GetEnvironmentVariable($name) }

try {
  $env:npm_config_cache = Join-Path $root 'npm-cache'

  if ([string]::IsNullOrWhiteSpace($ExpectedVersion)) {
    $viewed = (& npm view $Package version | Out-String).Trim()
    if ($LASTEXITCODE -ne 0) { throw "npm view $Package version exited with code $LASTEXITCODE" }
    $ExpectedVersion = $viewed
  }
  $ExpectedVersion = (& node $check resolve-version --input $ExpectedVersion | Out-String).Trim()
  if ($LASTEXITCODE -ne 0 -or $ExpectedVersion -eq 'latest') { throw "Cannot resolve the expected version for $Package" }
  Write-Host "Installing $Package with npm (expect v$ExpectedVersion)"

  Invoke-Native npm @('install', '--global', '--prefix', $prefix, '--no-audit', '--no-fund', $Package)

  if ($IsWindows) {
    $hm = Join-Path $prefix 'hm.cmd'
    $pkgDir = Join-Path $prefix 'node_modules\harness-mgr'
    $env:USERPROFILE = $sandbox
    $env:APPDATA = Join-Path $sandbox 'AppData\Roaming'
    $env:LOCALAPPDATA = Join-Path $sandbox 'AppData\Local'
  } else {
    $hm = Join-Path $prefix 'bin/hm'
    $pkgDir = Join-Path $prefix 'lib/node_modules/harness-mgr'
    $env:HOME = $sandbox
    $env:XDG_CONFIG_HOME = Join-Path $sandbox '.config'
    $env:XDG_CACHE_HOME = Join-Path $sandbox '.cache'
    $env:XDG_DATA_HOME = Join-Path $sandbox '.local/share'
  }
  $env:NO_COLOR = '1'
  if (-not (Test-Path -LiteralPath $hm -PathType Leaf)) { throw "npm install did not create $hm" }

  $versionOut = (& $hm --version | Out-String)
  if ($LASTEXITCODE -ne 0) { throw "hm --version exited with code $LASTEXITCODE" }
  Invoke-Native node @($check, 'check-version', '--expected', $ExpectedVersion, "--actual=$versionOut")

  foreach ($kind in @('list', 'doctor')) {
    $out = Join-Path $root "$kind.json"
    & $hm $kind --json | Set-Content -LiteralPath $out -Encoding utf8
    if ($LASTEXITCODE -ne 0) { throw "hm $kind --json exited with code $LASTEXITCODE" }
    Invoke-Native node @($check, 'check-json', '--kind', $kind, '--file', $out)
  }

  foreach ($name in $envNames) { [Environment]::SetEnvironmentVariable($name, $saved[$name]) }
  $env:npm_config_cache = Join-Path $root 'npm-cache'
  Invoke-Native npm @('uninstall', '--global', '--prefix', $prefix, 'harness-mgr')
  if ((Test-Path -LiteralPath $hm) -or (Test-Path -LiteralPath $pkgDir)) {
    throw "npm uninstall left $hm or $pkgDir behind"
  }
  Write-Host "npm install verified: $Package v$ExpectedVersion"
} finally {
  foreach ($name in $envNames) { [Environment]::SetEnvironmentVariable($name, $saved[$name]) }
  Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
}
