#!/usr/bin/env pwsh
# Real WinGet install check for harness-mgr (#764), used by
# .github/workflows/verify-distribution.yml and release.yml on windows-latest.
#
#   -Source manifest -ManifestDir <dir> -ExpectedVersion <X.Y.Z>
#       winget validate, enable LocalManifestFiles, winget install --manifest.
#   -Source catalog [-ExpectedVersion <X.Y.Z>]
#       winget install --id from the live winget source.
#
# Both then check hm --version and hm doctor --json, run winget uninstall, and
# check that the hm command alias is gone.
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
  Invoke-Native $wingetExe @('settings', '--enable', 'LocalManifestFiles')
  $installArgs = @('install', '--manifest', $ManifestDir, '--silent') + $agree
} else {
  $installArgs = @('install', '--id', $PackageId, '--exact', '--source', 'winget', '--silent') + $agree
  if ($ExpectedVersion) { $installArgs += @('--version', $ExpectedVersion) }
}

$work = Join-Path ([System.IO.Path]::GetTempPath()) ('hm-winget-verify-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $work -Force | Out-Null
$installed = $false
try {
  Write-Host "winget $($installArgs -join ' ')"
  $installed = $true
  Invoke-Native $wingetExe $installArgs

  $hm = Find-HmExe
  if ($null -eq $hm) { throw "winget install did not expose hm.exe under $env:LOCALAPPDATA\Microsoft\WinGet" }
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
  Invoke-Native $wingetExe (@('uninstall', '--id', $PackageId, '--exact', '--silent', '--accept-source-agreements', '--disable-interactivity'))
  if ($null -ne (Find-HmExe)) { throw "winget uninstall left hm.exe behind" }
  Write-Host "WinGet $Source install verified: $PackageId $($versionOut.Trim())"
} finally {
  if ($installed) {
    & $wingetExe uninstall --id $PackageId --exact --silent --accept-source-agreements --disable-interactivity | Out-Null
  }
  Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
}
