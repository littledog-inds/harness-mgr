#!/usr/bin/env pwsh
# Real WinGet install check for harness-mgr (#764), used by
# .github/workflows/verify-distribution.yml and release.yml on windows-latest.
#
#   -Source manifest -ManifestDir <dir> -ExpectedVersion <X.Y.Z>
#       winget validate, enable LocalManifestFiles, winget install --manifest.
#   -Source catalog [-ExpectedVersion <X.Y.Z>]
#       winget install --id from the live winget source.
#
# Both then check that hm.exe is on PATH, check hm --version and hm doctor --json,
# run winget uninstall, and check that the hm command alias is gone.
# LocalManifestFiles is turned back off afterwards if this script turned it on.
param(
  [Parameter(Mandatory = $true)][ValidateSet('manifest', 'catalog')][string]$Source,
  [string]$ManifestDir = '',
  [string]$ExpectedVersion = '',
  [string]$PackageId = 'LittleDogInds.HarnessManager'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$check = Join-Path $PSScriptRoot 'verify-distribution.mjs'
$agree = @('--accept-package-agreements', '--accept-source-agreements', '--disable-interactivity')

function Invoke-Native {
  param([Parameter(Mandatory = $true)][string]$File, [string[]]$Arguments = @())
  & $File @Arguments
  if ($LASTEXITCODE -ne 0) { throw "$([System.IO.Path]::GetFileName($File)) $($Arguments -join ' ') exited with code $LASTEXITCODE" }
}

# A portable package exposes hm.exe through a symlink in WinGet\Links. When winget
# cannot create the link, it puts the package folder on PATH instead.
function Find-HmExe {
  $link = Join-Path $env:LOCALAPPDATA 'Microsoft' 'WinGet' 'Links' 'hm.exe'
  if (Test-Path -LiteralPath $link -PathType Leaf) { return $link }
  $packages = Join-Path $env:LOCALAPPDATA 'Microsoft' 'WinGet' 'Packages'
  if (Test-Path -LiteralPath $packages) {
    $dirs = Get-ChildItem -LiteralPath $packages -Directory -Filter "$($PackageId)_*" -ErrorAction SilentlyContinue
    foreach ($dir in $dirs) {
      $exe = Get-ChildItem -LiteralPath $dir.FullName -Filter 'hm.exe' -File -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1
      if ($null -ne $exe) { return $exe.FullName }
    }
  }
  return $null
}

function Uninstall-Hm {
  $options = @('--silent', '--accept-source-agreements', '--disable-interactivity')
  if ($Source -eq 'manifest') {
    & $wingetExe uninstall --manifest $ManifestDir @options
    if ($LASTEXITCODE -eq -1978335212) {
      # WinGet builds the portable product code from "<id>_*DefaultSource",
      # replacing the invalid filename character "*" with "_".
      Invoke-Native $wingetExe (@('uninstall', '--product-code', "${PackageId}__DefaultSource", '--exact') + $options)
    } elseif ($LASTEXITCODE -ne 0) {
      throw "winget uninstall --manifest exited with code $LASTEXITCODE"
    }
  } else {
    Invoke-Native $wingetExe (@('uninstall', '--id', $PackageId, '--exact') + $options)
  }
  if ($null -ne (Find-HmExe)) { throw "winget uninstall left hm.exe behind" }
}

# True when $Dir is on the process PATH or the persisted User or Machine PATH, so a
# new shell can run `hm`. winget updates the User PATH, not this process.
function Test-OnPath {
  param([Parameter(Mandatory = $true)][string]$Dir)
  $want = [System.IO.Path]::GetFullPath($Dir).TrimEnd('\', '/')
  $sources = @($env:PATH, [Environment]::GetEnvironmentVariable('Path', 'User'), [Environment]::GetEnvironmentVariable('Path', 'Machine'))
  foreach ($source in $sources) {
    if (-not $source) { continue }
    foreach ($entry in $source.Split([System.IO.Path]::PathSeparator)) {
      if (-not $entry.Trim()) { continue }
      try {
        $full = [System.IO.Path]::GetFullPath([Environment]::ExpandEnvironmentVariables($entry.Trim())).TrimEnd('\', '/')
      } catch {
        continue
      }
      if ($full -ieq $want) { return $true }
    }
  }
  return $false
}

# winget settings export reports the machine-wide LocalManifestFiles admin setting.
function Get-LocalManifestsEnabled {
  $json = (& $wingetExe settings export | Out-String)
  if ($LASTEXITCODE -ne 0) { throw "winget settings export exited with code $LASTEXITCODE" }
  try {
    return [bool](($json | ConvertFrom-Json).adminSettings.LocalManifestFiles)
  } catch {
    return $false
  }
}

$winget = (Get-Command winget -ErrorAction SilentlyContinue)
if ($null -eq $winget) { throw 'winget CLI is not available on this runner.' }
$wingetExe = $winget.Source
& $wingetExe --version

if ($ExpectedVersion) {
  $ExpectedVersion = (& node $check resolve-version --input $ExpectedVersion | Out-String).Trim()
  if ($LASTEXITCODE -ne 0) { throw "Invalid -ExpectedVersion" }
  if ($ExpectedVersion -eq 'latest') { $ExpectedVersion = '' }
}
if ($null -ne (Find-HmExe)) { throw "hm.exe is already installed through winget; uninstall $PackageId first." }

if ($Source -eq 'manifest') {
  if (-not $ManifestDir -or -not (Test-Path -LiteralPath $ManifestDir -PathType Container)) {
    throw "-ManifestDir must name the rendered manifest directory."
  }
  if (-not $ExpectedVersion) { throw '-ExpectedVersion is required with -Source manifest.' }
  Invoke-Native $wingetExe @('validate', '--manifest', $ManifestDir)
  $installArgs = @('install', '--manifest', $ManifestDir, '--silent') + $agree
} else {
  $installArgs = @('install', '--id', $PackageId, '--exact', '--source', 'winget', '--silent') + $agree
  if ($ExpectedVersion) { $installArgs += @('--version', $ExpectedVersion) }
}

$work = Join-Path ([System.IO.Path]::GetTempPath()) ('hm-winget-verify-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $work -Force | Out-Null
$installed = $false
$restoreLocalManifests = $false
try {
  if ($Source -eq 'manifest' -and -not (Get-LocalManifestsEnabled)) {
    # Turn the machine-wide setting back off in finally, so a persistent host keeps its policy.
    $restoreLocalManifests = $true
    Invoke-Native $wingetExe @('settings', '--enable', 'LocalManifestFiles')
  }
  Write-Host "winget $($installArgs -join ' ')"
  $installed = $true
  Invoke-Native $wingetExe $installArgs

  $hm = Find-HmExe
  if ($null -eq $hm) { throw "winget install did not expose hm.exe under $env:LOCALAPPDATA\Microsoft\WinGet" }
  if (-not (Test-OnPath (Split-Path -Parent $hm))) {
    throw "winget installed $hm, but its folder is not on PATH, so users cannot run hm"
  }
  $versionOut = (& $hm --version | Out-String)
  if ($LASTEXITCODE -ne 0) { throw "hm --version exited with code $LASTEXITCODE" }
  $versionArgs = @($check, 'check-version', "--actual=$versionOut")
  if ($ExpectedVersion) { $versionArgs += @('--expected', $ExpectedVersion) }
  Invoke-Native node $versionArgs

  $doctor = Join-Path $work 'doctor.json'
  $env:NO_COLOR = '1'
  & $hm doctor --json | Set-Content -LiteralPath $doctor -Encoding utf8
  if ($LASTEXITCODE -ne 0) { throw "hm doctor --json exited with code $LASTEXITCODE" }
  Invoke-Native node @($check, 'check-json', '--kind', 'doctor', '--file', $doctor)

  $installed = $false
  Uninstall-Hm
  Write-Host "WinGet $Source install verified: $PackageId $($versionOut.Trim())"
} finally {
  if ($installed) {
    try { Uninstall-Hm } catch { Write-Warning "WinGet cleanup failed: $_" }
  }
  if ($restoreLocalManifests) {
    & $wingetExe settings --disable LocalManifestFiles | Out-Null
    if ($LASTEXITCODE -ne 0) { Write-Host "::warning::winget settings --disable LocalManifestFiles exited with code $LASTEXITCODE" }
  }
  Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
}
