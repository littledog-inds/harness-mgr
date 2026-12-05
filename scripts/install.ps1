<#
.SYNOPSIS
  Installs or updates Harness Manager (hm) on Windows.

.DESCRIPTION
  By default, installs Harness Manager from a GitHub Release archive over HTTPS
  (requires only Node.js >= 20; Git is NOT required). Pass -Git to install or
  fast-forward update from a Git checkout instead.

  Creates the %USERPROFILE%\.local\bin\hm.cmd shim, ensures
  %USERPROFILE%\.local\bin is on the Windows User PATH without duplicates, and
  verifies `hm --version`.

.PARAMETER CheckOnly
  Verify prerequisites and current install state without modifying the machine.
  Exits 0 if ready, or non-zero with actionable instructions if prerequisites
  are missing or the target install directory is in a conflicting state.

.PARAMETER InstallDir
  Target directory for Harness Manager.
  Defaults to "$env:LOCALAPPDATA\harness-manager\app".

.PARAMETER Version
  Optional release tag/version to install in default archive mode (e.g. "v2.3.0"
  or "2.3.0"). Defaults to the latest GitHub Release. Cannot be combined with -Git.

.PARAMETER Git
  Opt-in flag to install or fast-forward update via git clone / git pull --ff-only
  instead of downloading a GitHub Release archive.

.PARAMETER Yes
  Run non-interactively without confirmation prompts and pass silent/agreement
  flags to winget when installing prerequisites.

.EXAMPLE
  pwsh -NoProfile -File .\scripts\install.ps1 -CheckOnly

.EXAMPLE
  pwsh -NoProfile -File .\scripts\install.ps1 -Yes

.EXAMPLE
  pwsh -NoProfile -File .\scripts\install.ps1 -Version v2.3.0 -Yes

.EXAMPLE
  pwsh -NoProfile -File .\scripts\install.ps1 -Git -Yes
#>

[CmdletBinding()]
param(
  [switch]$CheckOnly,
  [string]$InstallDir = "$env:LOCALAPPDATA\harness-manager\app",
  [string]$Version,
  [switch]$Git,
  [switch]$Yes
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$Script:RepoSlug = 'ookla-ariel-ride/harness-manager'
$Script:RepoUrl = "https://github.com/$($Script:RepoSlug).git"
$Script:LatestReleaseApiUrl = "https://api.github.com/repos/$($Script:RepoSlug)/releases/latest"
$Script:ArchiveUrlTemplate = "https://github.com/$($Script:RepoSlug)/archive/refs/tags/{0}.zip"
$Script:SemverTagPattern = '^v?\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$'
$Script:MinNodeMajor = 20
$Script:ReleaseMarkerFileName = '.hm-installer-release.json'
$Script:ReleaseMarkerOwner = 'harness-manager-installer'
$Script:ShimMarkerOwner = 'harness-manager-shim'
$Script:ShimFileNames = @('hm.cmd', 'hm-shim.json', 'hm-shim.mjs', 'hm-shim.ps1')
$Script:DangerousCmdCharsPattern = '[&|<>^%";!`\x00-\x1F]'
$Script:StrippedGitEnvKeys = @(
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE'
)

function Write-Info {
  param([Parameter(Mandatory)][string]$Message)
  Write-Host "[hm-install] $Message"
}

function Write-Ok {
  param([Parameter(Mandatory)][string]$Message)
  Write-Host "[hm-install] OK: $Message" -ForegroundColor Green
}

function Write-Warn {
  param([Parameter(Mandatory)][string]$Message)
  Write-Host "[hm-install] WARN: $Message" -ForegroundColor Yellow
}

function Write-Fail {
  param([Parameter(Mandatory)][string]$Message)
  Write-Host "[hm-install] ERROR: $Message" -ForegroundColor Red
}

function Enable-Tls12 {
  try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  } catch {
    # Ignore on runtimes that manage TLS automatically
  }
}

function Normalize-WindowsPath {
  param([AllowEmptyString()][string]$PathValue)
  if ([string]::IsNullOrWhiteSpace($PathValue)) {
    return ''
  }
  $trimmed = $PathValue.Trim().Trim('"')
  if ([string]::IsNullOrWhiteSpace($trimmed)) {
    return ''
  }
  $expanded = [Environment]::ExpandEnvironmentVariables($trimmed)
  $normalized = $expanded.Replace('/', '\')
  try {
    $normalized = [System.IO.Path]::GetFullPath($normalized)
  } catch {
    # Keep best-effort normalized string for non-standard PATH entries
  }
  if ($normalized.Length -gt 3) {
    $normalized = $normalized.TrimEnd('\')
  }
  return $normalized
}

function Test-SamePath {
  param(
    [Parameter(Mandatory)][string]$PathA,
    [Parameter(Mandatory)][string]$PathB
  )
  $normA = Normalize-WindowsPath -PathValue $PathA
  $normB = Normalize-WindowsPath -PathValue $PathB
  if ([string]::IsNullOrWhiteSpace($normA) -or [string]::IsNullOrWhiteSpace($normB)) {
    return $false
  }
  return [string]::Equals($normA, $normB, [System.StringComparison]::OrdinalIgnoreCase)
}

function Resolve-SafeDirectoryPath {
  param(
    [Parameter(Mandatory)][string]$RawPath,
    [Parameter(Mandatory)][string]$Label
  )
  if ([string]::IsNullOrWhiteSpace($RawPath)) {
    throw "$Label cannot be empty."
  }
  if ($RawPath -match $Script:DangerousCmdCharsPattern) {
    throw "$Label contains unsupported or unsafe shell characters (& | < > ^ % `" ; ! `` or control chars): $RawPath"
  }
  try {
    $provider = $null
    $drive = $null
    $providerPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($RawPath, [ref]$provider, [ref]$drive)
  } catch {
    throw "$Label is not a valid PowerShell filesystem path: $RawPath ($($_.Exception.Message))"
  }
  if ($null -eq $provider -or -not [string]::Equals($provider.Name, 'FileSystem', [System.StringComparison]::OrdinalIgnoreCase)) {
    $providerName = if ($null -ne $provider) { $provider.Name } else { 'unknown' }
    throw "$Label must resolve to a FileSystem path (resolved provider: $providerName): $RawPath"
  }
  try {
    $fullPath = [System.IO.Path]::GetFullPath($providerPath)
  } catch {
    throw "$Label is not a valid Windows path: $RawPath ($($_.Exception.Message))"
  }
  if ($fullPath.Length -gt 3) {
    $fullPath = $fullPath.TrimEnd('\', '/')
  }
  if ($fullPath -match $Script:DangerousCmdCharsPattern) {
    throw "Resolved $Label contains unsupported or unsafe shell characters: $fullPath"
  }
  $root = [System.IO.Path]::GetPathRoot($fullPath)
  if ([string]::IsNullOrWhiteSpace($root) -or [string]::Equals($fullPath.TrimEnd('\'), $root.TrimEnd('\'), [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "$Label cannot be a drive root ($fullPath). Specify a dedicated subdirectory."
  }
  return $fullPath
}

function Get-PathEntryInfo {
  param([Parameter(Mandatory)][string]$Path)
  try {
    $attrs = [System.IO.File]::GetAttributes($Path)
    return [pscustomobject]@{
      Exists         = $true
      IsDirectory    = (($attrs -band [System.IO.FileAttributes]::Directory) -ne 0)
      IsReparsePoint = (($attrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)
      Attributes     = $attrs
      Error          = $null
    }
  } catch [System.IO.FileNotFoundException] {
    return [pscustomobject]@{
      Exists         = $false
      IsDirectory    = $false
      IsReparsePoint = $false
      Attributes     = $null
      Error          = $null
    }
  } catch [System.IO.DirectoryNotFoundException] {
    return [pscustomobject]@{
      Exists         = $false
      IsDirectory    = $false
      IsReparsePoint = $false
      Attributes     = $null
      Error          = $null
    }
  } catch {
    return [pscustomobject]@{
      Exists         = $false
      IsDirectory    = $false
      IsReparsePoint = $false
      Attributes     = $null
      Error          = $_.Exception.Message
    }
  }
}

function Acquire-InstallLock {
  param([Parameter(Mandatory)][string]$TargetDir)
  $parentDir = Split-Path -Parent $TargetDir
  if (-not [string]::IsNullOrWhiteSpace($parentDir) -and -not (Test-Path -LiteralPath $parentDir -PathType Container)) {
    New-Item -ItemType Directory -Path $parentDir -Force | Out-Null
  }
  $lockPath = "$TargetDir.lock"
  try {
    $stream = [System.IO.File]::Open(
      $lockPath,
      [System.IO.FileMode]::CreateNew,
      [System.IO.FileAccess]::ReadWrite,
      [System.IO.FileShare]::None
    )
    $lockInfo = "pid=$PID`ntarget=$TargetDir`nstarted=$([DateTime]::UtcNow.ToString('o'))`n"
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($lockInfo)
    $stream.Write($bytes, 0, $bytes.Length)
    $stream.Flush()
    return [pscustomobject]@{
      Path   = $lockPath
      Stream = $stream
    }
  } catch [System.IO.IOException] {
    throw "Another Harness Manager installation or update is already in progress for '$TargetDir' (lock file exists or is held: $lockPath). Wait for it to finish, or remove the lock file if a previous installer terminated abnormally."
  }
}

function Release-InstallLock {
  param($LockHandle)
  if ($null -eq $LockHandle) {
    return
  }
  $lockPath = $LockHandle.Path
  if ($null -ne $LockHandle.Stream) {
    try { $LockHandle.Stream.Dispose() } catch { }
  }
  if (-not [string]::IsNullOrWhiteSpace($lockPath) -and (Test-Path -LiteralPath $lockPath)) {
    try { [System.IO.File]::Delete($lockPath) } catch { }
  }
}

function Resolve-ValidatedReleaseTag {
  param([Parameter(Mandatory)][string]$RawVersion)
  $trimmed = $RawVersion.Trim()
  if ($trimmed -cnotmatch $Script:SemverTagPattern) {
    throw "Invalid release version '$RawVersion'. Expected semver format like 'v2.3.0' or '2.3.0'."
  }
  if ($trimmed.StartsWith('v', [System.StringComparison]::Ordinal)) {
    return $trimmed
  }
  return "v$trimmed"
}

function Invoke-NativeCapture {
  param(
    [Parameter(Mandatory)][string]$FilePath,
    [string[]]$Arguments = @(),
    [switch]$CleanGitEnv
  )
  $savedEnv = @{}
  $prevEap = $ErrorActionPreference
  try {
    if ($CleanGitEnv) {
      foreach ($key in $Script:StrippedGitEnvKeys) {
        $existing = [Environment]::GetEnvironmentVariable($key, 'Process')
        if ($null -ne $existing) {
          $savedEnv[$key] = $existing
          [Environment]::SetEnvironmentVariable($key, $null, 'Process')
        }
      }
    }
    $ErrorActionPreference = 'Continue'
    $global:LASTEXITCODE = 0
    $stdoutLines = @(& $FilePath @Arguments 2>$null)
    $exitCode = if (Test-Path Variable:LASTEXITCODE) { [int]$LASTEXITCODE } else { 0 }
    return [pscustomobject]@{
      ExitCode = $exitCode
      Lines    = @($stdoutLines | ForEach-Object { [string]$_ })
      Text     = (@($stdoutLines | ForEach-Object { [string]$_ }) -join "`n")
    }
  } finally {
    $ErrorActionPreference = $prevEap
    if ($CleanGitEnv) {
      foreach ($key in $savedEnv.Keys) {
        [Environment]::SetEnvironmentVariable($key, $savedEnv[$key], 'Process')
      }
    }
  }
}

function Invoke-NativePassthrough {
  param(
    [Parameter(Mandatory)][string]$FilePath,
    [string[]]$Arguments = @(),
    [switch]$CleanGitEnv
  )
  $savedEnv = @{}
  $prevEap = $ErrorActionPreference
  try {
    if ($CleanGitEnv) {
      foreach ($key in $Script:StrippedGitEnvKeys) {
        $existing = [Environment]::GetEnvironmentVariable($key, 'Process')
        if ($null -ne $existing) {
          $savedEnv[$key] = $existing
          [Environment]::SetEnvironmentVariable($key, $null, 'Process')
        }
      }
    }
    $ErrorActionPreference = 'Continue'
    $global:LASTEXITCODE = 0
    & $FilePath @Arguments | Out-Host
    return $(if (Test-Path Variable:LASTEXITCODE) { [int]$LASTEXITCODE } else { 0 })
  } finally {
    $ErrorActionPreference = $prevEap
    if ($CleanGitEnv) {
      foreach ($key in $savedEnv.Keys) {
        [Environment]::SetEnvironmentVariable($key, $savedEnv[$key], 'Process')
      }
    }
  }
}

function Refresh-SessionPath {
  $currentProcessPath = $env:Path
  $machinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')

  $registryNormSet = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
  foreach ($segmentSource in @($machinePath, $userPath)) {
    if (-not [string]::IsNullOrWhiteSpace($segmentSource)) {
      foreach ($entry in ($segmentSource -split ';')) {
        $norm = Normalize-WindowsPath -PathValue $entry
        if (-not [string]::IsNullOrWhiteSpace($norm)) {
          [void]$registryNormSet.Add($norm)
        }
      }
    }
  }

  $candidates = New-Object 'System.Collections.Generic.List[string]'

  # Preserve process-only PATH entries (e.g. CI toolcaches, fnm, nvm, session overrides)
  if (-not [string]::IsNullOrWhiteSpace($currentProcessPath)) {
    foreach ($entry in ($currentProcessPath -split ';')) {
      if (-not [string]::IsNullOrWhiteSpace($entry)) {
        $trimmed = $entry.Trim()
        $norm = Normalize-WindowsPath -PathValue $trimmed
        if (-not [string]::IsNullOrWhiteSpace($norm) -and -not $registryNormSet.Contains($norm)) {
          $candidates.Add($trimmed)
        }
      }
    }
  }

  foreach ($segmentSource in @($machinePath, $userPath)) {
    if (-not [string]::IsNullOrWhiteSpace($segmentSource)) {
      foreach ($entry in ($segmentSource -split ';')) {
        if (-not [string]::IsNullOrWhiteSpace($entry)) {
          $candidates.Add($entry.Trim())
        }
      }
    }
  }

  $progFiles = [Environment]::GetEnvironmentVariable('ProgramFiles')
  $progFilesX86 = [Environment]::GetEnvironmentVariable('ProgramFiles(x86)')
  $localAppData = [Environment]::GetEnvironmentVariable('LOCALAPPDATA')
  $userProfile = [Environment]::GetEnvironmentVariable('USERPROFILE')

  $standardDirs = @(
    $(if ($progFiles) { Join-Path $progFiles 'Git\cmd' }),
    $(if ($progFilesX86) { Join-Path $progFilesX86 'Git\cmd' }),
    $(if ($localAppData) { Join-Path $localAppData 'Programs\Git\cmd' }),
    $(if ($progFiles) { Join-Path $progFiles 'nodejs' }),
    $(if ($localAppData) { Join-Path $localAppData 'Programs\nodejs' }),
    $(if ($userProfile) { Join-Path $userProfile '.local\bin' })
  )

  foreach ($dir in $standardDirs) {
    if (-not [string]::IsNullOrWhiteSpace($dir) -and (Test-Path -LiteralPath $dir -PathType Container)) {
      $candidates.Add($dir)
    }
  }

  $seen = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
  $merged = New-Object 'System.Collections.Generic.List[string]'
  foreach ($entry in $candidates) {
    $norm = Normalize-WindowsPath -PathValue $entry
    if (-not [string]::IsNullOrWhiteSpace($norm) -and $seen.Add($norm)) {
      $merged.Add($entry)
    }
  }

  $env:Path = ($merged -join ';')
}

function Get-GitStatus {
  $cmd = Get-Command git -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $cmd) {
    return [pscustomobject]@{
      Found   = $false
      Path    = $null
      Version = $null
    }
  }
  $res = Invoke-NativeCapture -FilePath $cmd.Source -Arguments @('--version')
  if ($res.ExitCode -ne 0) {
    return [pscustomobject]@{
      Found   = $false
      Path    = $cmd.Source
      Version = $null
    }
  }
  $ver = $res.Text.Trim()
  if ($ver -match '(\d+\.\d+\.\d+[^\s]*)') {
    $ver = $Matches[1]
  }
  return [pscustomobject]@{
    Found   = $true
    Path    = $cmd.Source
    Version = $ver
  }
}

function Get-NodeStatus {
  $cmd = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $cmd) {
    return [pscustomobject]@{
      Found            = $false
      MeetsRequirement = $false
      Path             = $null
      Version          = $null
      Major            = 0
    }
  }
  $res = Invoke-NativeCapture -FilePath $cmd.Source -Arguments @('--version')
  if ($res.ExitCode -ne 0) {
    return [pscustomobject]@{
      Found            = $false
      MeetsRequirement = $false
      Path             = $cmd.Source
      Version          = $null
      Major            = 0
    }
  }
  $raw = $res.Text.Trim()
  $major = 0
  $parsedVersion = $raw
  if ($raw -match '^v?(\d+)\.(\d+)\.(\d+)') {
    $major = [int]$Matches[1]
    $parsedVersion = "$($Matches[1]).$($Matches[2]).$($Matches[3])"
  }
  return [pscustomobject]@{
    Found            = $true
    MeetsRequirement = ($major -ge $Script:MinNodeMajor)
    Path             = $cmd.Source
    Version          = $parsedVersion
    Major            = $major
  }
}

function Get-WingetCommand {
  return (Get-Command winget -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1)
}

function Show-ManualPrereqInstructions {
  param(
    [bool]$NeedGit,
    [bool]$NeedNode
  )
  Write-Host ''
  Write-Host 'Manual prerequisite installation instructions:' -ForegroundColor Yellow
  if ($NeedGit) {
    Write-Host '  - Git for Windows (only required for -Git mode):'
    Write-Host '      winget install --id Git.Git --exact'
    Write-Host '      or download from: https://git-scm.com/download/win'
  }
  if ($NeedNode) {
    Write-Host "  - Node.js LTS (>= $($Script:MinNodeMajor).0.0):"
    Write-Host '      winget install --id OpenJS.NodeJS.LTS --exact'
    Write-Host '      or download from: https://nodejs.org/'
  }
  Write-Host 'After installing, open a new terminal and re-run this installer.'
}

function Confirm-WingetInstall {
  param([Parameter(Mandatory)][string]$DisplayName)
  if ($Yes) {
    return $true
  }
  if ([Console]::IsInputRedirected) {
    return $true
  }
  $answer = Read-Host "Install/upgrade $DisplayName via winget? [Y/n]"
  if ([string]::IsNullOrWhiteSpace($answer)) {
    return $true
  }
  return ($answer.Trim() -match '^(y|yes)$')
}

function Install-PrereqWithWinget {
  param(
    [Parameter(Mandatory)][string]$PackageId,
    [Parameter(Mandatory)][string]$DisplayName,
    [switch]$PreferUpgrade
  )
  $winget = Get-WingetCommand
  if (-not $winget) {
    Write-Fail "winget is not available, so $DisplayName cannot be installed automatically."
    return $false
  }
  if (-not (Confirm-WingetInstall -DisplayName $DisplayName)) {
    Write-Warn "Skipped installing $DisplayName."
    return $false
  }

  $commonArgs = @(
    '--id', $PackageId,
    '--exact',
    '--source', 'winget',
    '--accept-package-agreements',
    '--accept-source-agreements'
  )
  if ($Yes) {
    $commonArgs += @('--silent', '--disable-interactivity')
  }

  if ($PreferUpgrade) {
    Write-Info "Upgrading $DisplayName ($PackageId) via winget..."
    $upgradeCode = Invoke-NativePassthrough -FilePath $winget.Source -Arguments (@('upgrade') + $commonArgs)
    if ($upgradeCode -eq 0) {
      return $true
    }
    Write-Info "winget upgrade exited with code $upgradeCode; trying winget install..."
  }

  Write-Info "Installing $DisplayName ($PackageId) via winget..."
  $installCode = Invoke-NativePassthrough -FilePath $winget.Source -Arguments (@('install') + $commonArgs)
  if ($installCode -ne 0) {
    Write-Warn "winget install for $PackageId exited with code $installCode."
    return $false
  }
  return $true
}

function Read-HarnessManagerPackage {
  param([Parameter(Mandatory)][string]$DirectoryPath)
  $pkgPath = Join-Path $DirectoryPath 'package.json'
  if (-not (Test-Path -LiteralPath $pkgPath -PathType Leaf)) {
    return $null
  }
  try {
    $raw = Get-Content -LiteralPath $pkgPath -Raw -Encoding UTF8
    $pkg = $raw | ConvertFrom-Json
    if ($null -eq $pkg) {
      return $null
    }
    $nameProp = $pkg.PSObject.Properties['name']
    if ($null -eq $nameProp -or [string]$nameProp.Value -ne 'harness-manager') {
      return $null
    }
    $verProp = $pkg.PSObject.Properties['version']
    $ver = if ($null -ne $verProp -and -not [string]::IsNullOrWhiteSpace([string]$verProp.Value)) {
      ([string]$verProp.Value).Trim()
    } else {
      'unknown'
    }
    return [pscustomobject]@{
      Name    = 'harness-manager'
      Version = $ver
    }
  } catch {
    return $null
  }
}

function Read-ReleaseOwnershipMarker {
  param([Parameter(Mandatory)][string]$DirectoryPath)
  $markerPath = Join-Path $DirectoryPath $Script:ReleaseMarkerFileName
  $entry = Get-PathEntryInfo -Path $markerPath
  if (-not $entry.Exists -or $entry.IsDirectory -or $entry.IsReparsePoint) {
    return $null
  }
  try {
    $raw = Get-Content -LiteralPath $markerPath -Raw -Encoding UTF8
    $data = $raw | ConvertFrom-Json
    if ($null -eq $data) {
      return $null
    }
    $managedByProp = $data.PSObject.Properties['managedBy']
    if ($null -eq $managedByProp -or -not [string]::Equals([string]$managedByProp.Value, $Script:ReleaseMarkerOwner, [System.StringComparison]::Ordinal)) {
      return $null
    }
    $modeProp = $data.PSObject.Properties['mode']
    $modeVal = if ($null -ne $modeProp) { [string]$modeProp.Value } else { '' }
    if (-not [string]::IsNullOrWhiteSpace($modeVal) -and -not [string]::Equals($modeVal, 'release', [System.StringComparison]::Ordinal)) {
      return $null
    }
    $verProp = $data.PSObject.Properties['version']
    $verVal = if ($null -ne $verProp -and -not [string]::IsNullOrWhiteSpace([string]$verProp.Value)) {
      ([string]$verProp.Value).Trim()
    } else {
      'unknown'
    }
    return [pscustomobject]@{
      ManagedBy = $Script:ReleaseMarkerOwner
      Mode      = 'release'
      Version   = $verVal
    }
  } catch {
    return $null
  }
}

function Write-ReleaseOwnershipMarker {
  param(
    [Parameter(Mandatory)][string]$DirectoryPath,
    [Parameter(Mandatory)][string]$ReleaseTag
  )
  $markerPath = Join-Path $DirectoryPath $Script:ReleaseMarkerFileName
  $utf8NoBom = New-Object 'System.Text.UTF8Encoding' ($false)
  $markerJson = ([ordered]@{
      managedBy = $Script:ReleaseMarkerOwner
      mode      = 'release'
      version   = $ReleaseTag
    } | ConvertTo-Json -Depth 2)
  [System.IO.File]::WriteAllText($markerPath, "$markerJson`n", $utf8NoBom)
}

function Test-HarnessManagerRemoteUrl {
  param([AllowEmptyString()][string]$RemoteUrl)
  if ([string]::IsNullOrWhiteSpace($RemoteUrl)) {
    return $false
  }
  $trimmed = $RemoteUrl.Trim()
  return ($trimmed -imatch '^(https://github\.com/ookla-ariel-ride/harness-manager(\.git)?/?|git@github\.com:ookla-ariel-ride/harness-manager(\.git)?|ssh://git@github\.com/ookla-ariel-ride/harness-manager(\.git)?)$')
}

function Inspect-ArchiveInstallDirectory {
  param([Parameter(Mandatory)][string]$TargetDir)

  if (-not (Test-Path -LiteralPath $TargetDir)) {
    return [pscustomobject]@{
      State   = 'Absent'
      Ready   = $true
      Message = "Not yet installed ($TargetDir)"
    }
  }
  if (Test-Path -LiteralPath $TargetDir -PathType Leaf) {
    return [pscustomobject]@{
      State   = 'FileConflict'
      Ready   = $false
      Message = "Target install path exists and is a file, not a directory: $TargetDir"
    }
  }

  $entries = @(Get-ChildItem -LiteralPath $TargetDir -Force)
  if ($entries.Count -eq 0) {
    return [pscustomobject]@{
      State   = 'EmptyDir'
      Ready   = $true
      Message = "Empty directory ready for release archive ($TargetDir)"
    }
  }

  $gitMarker = Join-Path $TargetDir '.git'
  if (Test-Path -LiteralPath $gitMarker) {
    return [pscustomobject]@{
      State   = 'ExistingGitCheckout'
      Ready   = $false
      Message = "Target directory is an existing Git checkout ($TargetDir). Pass -Git to safely fast-forward update it, or specify a different -InstallDir."
    }
  }

  $pkg = Read-HarnessManagerPackage -DirectoryPath $TargetDir
  if ($null -eq $pkg) {
    return [pscustomobject]@{
      State   = 'UnrelatedNonEmpty'
      Ready   = $false
      Message = "Install directory exists and does not contain a harness-manager installation (missing package.json with name 'harness-manager'): $TargetDir"
    }
  }

  $marker = Read-ReleaseOwnershipMarker -DirectoryPath $TargetDir
  if ($null -eq $marker) {
    return [pscustomobject]@{
      State   = 'UnmanagedHarnessManagerDir'
      Ready   = $false
      Message = "Install directory contains harness-manager files but is missing the installer ownership marker ($($Script:ReleaseMarkerFileName)): $TargetDir. Refusing to overwrite a manually managed directory; remove it manually or pass a different -InstallDir."
    }
  }

  return [pscustomobject]@{
    State   = 'ExistingRelease'
    Ready   = $true
    Message = "Existing installer-managed harness-manager v$($pkg.Version) release install ($TargetDir)"
  }
}

function Inspect-GitInstallDirectory {
  param(
    [Parameter(Mandatory)][string]$TargetDir,
    [AllowNull()][AllowEmptyString()][string]$GitExe
  )
  if (-not (Test-Path -LiteralPath $TargetDir)) {
    return [pscustomobject]@{
      State          = 'Absent'
      Ready          = $true
      Message        = "Not yet installed ($TargetDir)"
      Branch         = $null
      UpstreamBranch = $null
      Remote         = $null
    }
  }
  if (Test-Path -LiteralPath $TargetDir -PathType Leaf) {
    return [pscustomobject]@{
      State          = 'FileConflict'
      Ready          = $false
      Message        = "Target install path exists and is a file, not a directory: $TargetDir"
      Branch         = $null
      UpstreamBranch = $null
      Remote         = $null
    }
  }

  $entries = @(Get-ChildItem -LiteralPath $TargetDir -Force)
  if ($entries.Count -eq 0) {
    return [pscustomobject]@{
      State          = 'EmptyDir'
      Ready          = $true
      Message        = "Empty directory ready for git clone ($TargetDir)"
      Branch         = $null
      UpstreamBranch = $null
      Remote         = $null
    }
  }

  $gitMarker = Join-Path $TargetDir '.git'
  if (-not (Test-Path -LiteralPath $gitMarker)) {
    return [pscustomobject]@{
      State          = 'NonGitNonEmpty'
      Ready          = $false
      Message        = "Install directory exists and is not a git repository: $TargetDir"
      Branch         = $null
      UpstreamBranch = $null
      Remote         = $null
    }
  }

  if ([string]::IsNullOrWhiteSpace($GitExe)) {
    return [pscustomobject]@{
      State          = 'GitUnknown'
      Ready          = $false
      Message        = "Existing git checkout found at $TargetDir, but git is unavailable to inspect it."
      Branch         = $null
      UpstreamBranch = $null
      Remote         = $null
    }
  }

  $topRes = Invoke-NativeCapture -FilePath $GitExe -Arguments @('-C', $TargetDir, 'rev-parse', '--show-toplevel') -CleanGitEnv
  $topLevel = $topRes.Text.Trim()
  if ($topRes.ExitCode -ne 0 -or [string]::IsNullOrWhiteSpace($topLevel) -or -not (Test-SamePath -PathA $topLevel -PathB $TargetDir)) {
    return [pscustomobject]@{
      State          = 'GitRootMismatch'
      Ready          = $false
      Message        = "Directory has .git but git top-level ('$topLevel') does not match '$TargetDir'."
      Branch         = $null
      UpstreamBranch = $null
      Remote         = $null
    }
  }

  $remoteRes = Invoke-NativeCapture -FilePath $GitExe -Arguments @('-C', $TargetDir, 'remote', 'get-url', 'origin') -CleanGitEnv
  $remoteUrl = $remoteRes.Text.Trim()
  if ($remoteRes.ExitCode -ne 0 -or [string]::IsNullOrWhiteSpace($remoteUrl)) {
    return [pscustomobject]@{
      State          = 'WrongRepo'
      Ready          = $false
      Message        = "Existing git repository at $TargetDir does not have an 'origin' remote configured. Expected $($Script:RepoUrl)."
      Branch         = $null
      UpstreamBranch = $null
      Remote         = $null
    }
  }
  if (-not (Test-HarnessManagerRemoteUrl -RemoteUrl $remoteUrl)) {
    return [pscustomobject]@{
      State          = 'WrongRepo'
      Ready          = $false
      Message        = "Existing git repository at $TargetDir has an 'origin' remote that does not match $($Script:RepoUrl) (raw URL omitted for safety)."
      Branch         = $null
      UpstreamBranch = $null
      Remote         = $null
    }
  }

  $statusRes = Invoke-NativeCapture -FilePath $GitExe -Arguments @('-C', $TargetDir, 'status', '--porcelain') -CleanGitEnv
  if ($statusRes.ExitCode -ne 0) {
    return [pscustomobject]@{
      State          = 'GitError'
      Ready          = $false
      Message        = "Failed to inspect git status in $TargetDir."
      Branch         = $null
      UpstreamBranch = $null
      Remote         = $remoteUrl
    }
  }
  if ($statusRes.Text.Trim().Length -gt 0) {
    return [pscustomobject]@{
      State          = 'DirtyRepo'
      Ready          = $false
      Message        = "Uncommitted local changes detected in $TargetDir. Commit or stash your changes before updating, or pass a different -InstallDir."
      Branch         = $null
      UpstreamBranch = $null
      Remote         = $remoteUrl
    }
  }

  $branchRes = Invoke-NativeCapture -FilePath $GitExe -Arguments @('-C', $TargetDir, 'rev-parse', '--abbrev-ref', 'HEAD') -CleanGitEnv
  $branch = $branchRes.Text.Trim()
  if ($branchRes.ExitCode -ne 0 -or [string]::IsNullOrWhiteSpace($branch) -or $branch -eq 'HEAD' -or $branch.StartsWith('-')) {
    return [pscustomobject]@{
      State          = 'DetachedHead'
      Ready          = $false
      Message        = "Repository at $TargetDir is on a detached HEAD. Run 'git -C `"$TargetDir`" checkout main' before updating."
      Branch         = $branch
      UpstreamBranch = $null
      Remote         = $remoteUrl
    }
  }

  $branchRemoteRes = Invoke-NativeCapture -FilePath $GitExe -Arguments @('-C', $TargetDir, 'config', '--get', "branch.$branch.remote") -CleanGitEnv
  $branchRemote = $branchRemoteRes.Text.Trim()
  $upstreamBranch = $null
  if ($branchRemoteRes.ExitCode -eq 0 -and -not [string]::IsNullOrWhiteSpace($branchRemote)) {
    if (-not [string]::Equals($branchRemote, 'origin', [System.StringComparison]::Ordinal)) {
      return [pscustomobject]@{
        State          = 'UntrustedUpstream'
        Ready          = $false
        Message        = "Current branch '$branch' in $TargetDir is configured to track a remote other than 'origin'. Switch to a branch tracking 'origin' (e.g. 'git -C `"$TargetDir`" checkout main') or pass a different -InstallDir."
        Branch         = $branch
        UpstreamBranch = $null
        Remote         = $remoteUrl
      }
    }
    $branchMergeRes = Invoke-NativeCapture -FilePath $GitExe -Arguments @('-C', $TargetDir, 'config', '--get', "branch.$branch.merge") -CleanGitEnv
    $branchMerge = $branchMergeRes.Text.Trim()
    if ($branchMergeRes.ExitCode -eq 0 -and -not [string]::IsNullOrWhiteSpace($branchMerge)) {
      if ($branchMerge.StartsWith('refs/heads/', [System.StringComparison]::Ordinal)) {
        $upstreamBranch = $branchMerge.Substring('refs/heads/'.Length)
      } else {
        return [pscustomobject]@{
          State          = 'InvalidUpstream'
          Ready          = $false
          Message        = "Current branch '$branch' in $TargetDir has an unsupported upstream ref configuration. Switch to 'main' tracking 'origin' or pass a different -InstallDir."
          Branch         = $branch
          UpstreamBranch = $null
          Remote         = $remoteUrl
        }
      }
    } else {
      $upstreamBranch = $branch
    }
  } elseif ([string]::Equals($branch, 'main', [System.StringComparison]::Ordinal)) {
    $upstreamBranch = 'main'
  } else {
    return [pscustomobject]@{
      State          = 'NoOriginUpstream'
      Ready          = $false
      Message        = "Current branch '$branch' in $TargetDir is not configured to track 'origin'. Switch to 'main' or set upstream to 'origin' before updating, or pass a different -InstallDir."
      Branch         = $branch
      UpstreamBranch = $null
      Remote         = $remoteUrl
    }
  }

  if ([string]::IsNullOrWhiteSpace($upstreamBranch) -or $upstreamBranch.StartsWith('-') -or $upstreamBranch -match '[\s:\x00-\x1F]') {
    return [pscustomobject]@{
      State          = 'InvalidUpstream'
      Ready          = $false
      Message        = "Current branch '$branch' in $TargetDir has an unsafe upstream branch name. Switch to 'main' or pass a different -InstallDir."
      Branch         = $branch
      UpstreamBranch = $null
      Remote         = $remoteUrl
    }
  }

  return [pscustomobject]@{
    State          = 'CleanRepo'
    Ready          = $true
    Message        = "Clean harness-manager checkout on branch '$branch' tracking origin/$upstreamBranch ($TargetDir)"
    Branch         = $branch
    UpstreamBranch = $upstreamBranch
    Remote         = $remoteUrl
  }
}

function Get-LatestReleaseTag {
  Enable-Tls12
  $headers = @{
    'User-Agent' = 'harness-manager-installer'
    'Accept'     = 'application/vnd.github+json'
  }
  Write-Info "Fetching latest release metadata from $($Script:LatestReleaseApiUrl)..."
  $release = Invoke-RestMethod -Uri $Script:LatestReleaseApiUrl -Headers $headers -TimeoutSec 30 -UseBasicParsing
  if ($null -eq $release) {
    throw 'GitHub Releases API returned an empty response.'
  }
  $tagProp = $release.PSObject.Properties['tag_name']
  if ($null -eq $tagProp -or [string]::IsNullOrWhiteSpace([string]$tagProp.Value)) {
    throw 'GitHub Releases API response did not include a tag_name.'
  }
  return (Resolve-ValidatedReleaseTag -RawVersion ([string]$tagProp.Value))
}

function Assert-SafeZipEntries {
  param(
    [Parameter(Mandatory)][string]$ZipPath,
    [Parameter(Mandatory)][string]$ExtractRoot
  )
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $fullExtractRoot = [System.IO.Path]::GetFullPath($ExtractRoot)
  if (-not $fullExtractRoot.EndsWith('\')) {
    $fullExtractRoot = "$fullExtractRoot\"
  }
  $archive = [System.IO.Compression.ZipFile]::OpenRead($ZipPath)
  try {
    if ($archive.Entries.Count -eq 0) {
      throw 'Downloaded release archive is empty.'
    }
    foreach ($entry in $archive.Entries) {
      $relative = $entry.FullName.Replace('/', '\')
      if ([System.IO.Path]::IsPathRooted($relative)) {
        throw "Refusing archive with rooted path entry: $($entry.FullName)"
      }
      $destPath = [System.IO.Path]::GetFullPath((Join-Path $ExtractRoot $relative))
      if (-not $destPath.StartsWith($fullExtractRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "Refusing archive with path traversal entry: $($entry.FullName)"
      }
    }
  } finally {
    $archive.Dispose()
  }
}

function Install-FromReleaseArchive {
  param(
    [Parameter(Mandatory)][string]$TargetDir,
    [Parameter(Mandatory)][string]$ReleaseTag,
    [Parameter(Mandatory)][string]$NodePath
  )
  Enable-Tls12

  $archiveUrl = [string]::Format($Script:ArchiveUrlTemplate, $ReleaseTag)
  $parentDir = Split-Path -Parent $TargetDir
  if (-not [string]::IsNullOrWhiteSpace($parentDir) -and -not (Test-Path -LiteralPath $parentDir -PathType Container)) {
    New-Item -ItemType Directory -Path $parentDir -Force | Out-Null
  }

  $nonce = [Guid]::NewGuid().ToString('N').Substring(0, 12)
  $workDir = Join-Path $parentDir ".hm-install-tmp-$nonce"
  $zipPath = Join-Path $workDir 'release.zip'
  $extractDir = Join-Path $workDir 'extract'
  $stageDir = Join-Path $parentDir ".hm-install-stage-$nonce"
  $backupDir = Join-Path $parentDir ".hm-install-backup-$nonce"

  try {
    New-Item -ItemType Directory -Path $extractDir -Force | Out-Null

    Write-Info "Downloading release archive $ReleaseTag from $archiveUrl..."
    $headers = @{ 'User-Agent' = 'harness-manager-installer' }
    Invoke-WebRequest -Uri $archiveUrl -OutFile $zipPath -Headers $headers -TimeoutSec 60 -UseBasicParsing

    if (-not (Test-Path -LiteralPath $zipPath -PathType Leaf) -or (Get-Item -LiteralPath $zipPath).Length -le 0) {
      throw "Downloaded release archive is missing or empty: $zipPath"
    }

    Assert-SafeZipEntries -ZipPath $zipPath -ExtractRoot $extractDir

    Write-Info 'Extracting release archive...'
    Expand-Archive -LiteralPath $zipPath -DestinationPath $extractDir -Force

    $extractedDirs = @(Get-ChildItem -LiteralPath $extractDir -Directory)
    if ($extractedDirs.Count -ne 1) {
      throw "Unexpected archive layout: expected 1 top-level directory, found $($extractedDirs.Count)."
    }
    $sourceAppDir = $extractedDirs[0].FullName

    $hmEntry = Join-Path $sourceAppDir 'bin\hm.js'
    if (-not (Test-Path -LiteralPath $hmEntry -PathType Leaf)) {
      throw "Release archive is missing expected CLI entry point: bin\hm.js"
    }
    $pkg = Read-HarnessManagerPackage -DirectoryPath $sourceAppDir
    if ($null -eq $pkg) {
      throw "Release archive is missing a valid package.json with name 'harness-manager'."
    }

    # Stage onto same parent directory for atomic NTFS directory swap
    [System.IO.Directory]::Move($sourceAppDir, $stageDir)

    # Stamp installer ownership marker before smoke-test and swap
    Write-ReleaseOwnershipMarker -DirectoryPath $stageDir -ReleaseTag $ReleaseTag

    # Smoke-test staged release entry point before moving existing install aside
    $stagedHmEntry = Join-Path $stageDir 'bin\hm.js'
    Write-Info "Smoke-testing staged CLI entry point ($stagedHmEntry --version)..."
    $smokeRes = Invoke-NativeCapture -FilePath $NodePath -Arguments @($stagedHmEntry, '--version')
    if ($smokeRes.ExitCode -ne 0) {
      throw "Staged release smoke-test failed: '$NodePath $stagedHmEntry --version' exited with code $($smokeRes.ExitCode). Existing installation was left untouched."
    }

    # Re-verify target directory right before swap to avoid racing/clobbering
    $targetCheck = Inspect-ArchiveInstallDirectory -TargetDir $TargetDir
    if (-not $targetCheck.Ready) {
      throw $targetCheck.Message
    }

    $hadExistingTarget = Test-Path -LiteralPath $TargetDir
    if ($hadExistingTarget) {
      [System.IO.Directory]::Move($TargetDir, $backupDir)
      try {
        [System.IO.Directory]::Move($stageDir, $TargetDir)
      } catch {
        # Roll back previous install if swap fails
        if (-not (Test-Path -LiteralPath $TargetDir) -and (Test-Path -LiteralPath $backupDir)) {
          try { [System.IO.Directory]::Move($backupDir, $TargetDir) } catch { }
        }
        throw
      }
      Remove-Item -LiteralPath $backupDir -Recurse -Force -ErrorAction SilentlyContinue
    } else {
      [System.IO.Directory]::Move($stageDir, $TargetDir)
    }

    return $pkg.Version
  } finally {
    if (Test-Path -LiteralPath $stageDir) {
      Remove-Item -LiteralPath $stageDir -Recurse -Force -ErrorAction SilentlyContinue
    }
    if (Test-Path -LiteralPath $workDir) {
      Remove-Item -LiteralPath $workDir -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
}

function Test-PathContainsDir {
  param(
    [AllowEmptyString()][string]$PathEnvValue,
    [Parameter(Mandatory)][string]$TargetDir
  )
  if ([string]::IsNullOrWhiteSpace($PathEnvValue)) {
    return $false
  }
  $targetNorm = Normalize-WindowsPath -PathValue $TargetDir
  foreach ($entry in ($PathEnvValue -split ';')) {
    if ([string]::IsNullOrWhiteSpace($entry)) { continue }
    $entryNorm = Normalize-WindowsPath -PathValue $entry
    if ([string]::Equals($entryNorm, $targetNorm, [System.StringComparison]::OrdinalIgnoreCase)) {
      return $true
    }
  }
  return $false
}

function Ensure-UserAndSessionPath {
  param([Parameter(Mandatory)][string]$BinDir)

  $userPathRaw = [Environment]::GetEnvironmentVariable('Path', 'User')
  $addedToUserPath = $false

  if (-not (Test-PathContainsDir -PathEnvValue $userPathRaw -TargetDir $BinDir)) {
    $existingEntries = New-Object 'System.Collections.Generic.List[string]'
    if (-not [string]::IsNullOrWhiteSpace($userPathRaw)) {
      foreach ($entry in ($userPathRaw -split ';')) {
        if (-not [string]::IsNullOrWhiteSpace($entry)) {
          $existingEntries.Add($entry)
        }
      }
    }
    $existingEntries.Add($BinDir)
    $newUserPath = ($existingEntries -join ';')
    [Environment]::SetEnvironmentVariable('Path', $newUserPath, 'User')
    $addedToUserPath = $true
  }

  if (-not (Test-PathContainsDir -PathEnvValue $env:Path -TargetDir $BinDir)) {
    if ([string]::IsNullOrWhiteSpace($env:Path)) {
      $env:Path = $BinDir
    } else {
      $env:Path = "$BinDir;$env:Path"
    }
  }

  return $addedToUserPath
}

function Test-OwnedShimFile {
  param(
    [Parameter(Mandatory)][string]$FileName,
    [Parameter(Mandatory)][string]$FilePath
  )
  try {
    $raw = [System.IO.File]::ReadAllText($FilePath, [System.Text.Encoding]::UTF8)
  } catch {
    return $false
  }
  if ([string]::IsNullOrEmpty($raw)) {
    return $false
  }

  switch ($FileName.ToLowerInvariant()) {
    'hm.cmd' {
      if ($raw -imatch '(?m)^\s*::\s*harness-manager-shim\b') { return $true }
      if ($raw -imatch 'hm-shim\.(mjs|ps1)') { return $true }
      if ($raw -imatch 'harness-manager[\\/]bin[\\/]hm\.js') { return $true }
      return $false
    }
    'hm-shim.json' {
      try {
        $obj = $raw | ConvertFrom-Json
        if ($null -eq $obj) { return $false }
        $managedByProp = $obj.PSObject.Properties['managedBy']
        if ($null -ne $managedByProp -and [string]::Equals([string]$managedByProp.Value, $Script:ShimMarkerOwner, [System.StringComparison]::Ordinal)) {
          return $true
        }
        $nodeProp = $obj.PSObject.Properties['node']
        $entryProp = $obj.PSObject.Properties['entry']
        if ($null -ne $nodeProp -and $null -ne $entryProp) {
          $nodeVal = [string]$nodeProp.Value
          $entryVal = [string]$entryProp.Value
          if (-not [string]::IsNullOrWhiteSpace($nodeVal) -and ($entryVal -imatch '[\\/]bin[\\/]hm\.js$')) {
            return $true
          }
        }
        return $false
      } catch {
        return $false
      }
    }
    'hm-shim.mjs' {
      if ($raw -imatch '(?m)^\s*//\s*harness-manager-shim\b') { return $true }
      if (($raw -match 'hm-shim\.json') -and ($raw -match 'pathToFileURL\(config\.entry\)')) { return $true }
      return $false
    }
    'hm-shim.ps1' {
      if ($raw -imatch '(?m)^\s*#\s*harness-manager-shim\b') { return $true }
      if (($raw -match 'hm-shim\.json') -and ($raw -match 'hm-shim: invalid hm-shim\.json configuration\.')) { return $true }
      return $false
    }
    default {
      return $false
    }
  }
}

function Inspect-ShimDirectory {
  param([Parameter(Mandatory)][string]$BinDir)

  $hmCmdPath = Join-Path $BinDir 'hm.cmd'
  $conflicts = New-Object 'System.Collections.Generic.List[string]'

  $binInfo = Get-PathEntryInfo -Path $BinDir
  if ($binInfo.Error) {
    $conflicts.Add("Cannot inspect shim directory '$BinDir': $($binInfo.Error)")
    return [pscustomobject]@{
      State     = 'Error'
      Ready     = $false
      Conflicts = @($conflicts)
      Message   = ($conflicts -join '; ')
    }
  }
  if ($binInfo.Exists -and -not $binInfo.IsDirectory) {
    $conflicts.Add("Shim bin path exists and is not a directory: $BinDir")
    return [pscustomobject]@{
      State     = 'BinDirConflict'
      Ready     = $false
      Conflicts = @($conflicts)
      Message   = ($conflicts -join '; ')
    }
  }
  if (-not $binInfo.Exists) {
    return [pscustomobject]@{
      State     = 'Absent'
      Ready     = $true
      Conflicts = @()
      Message   = "not yet created ($hmCmdPath)"
    }
  }

  $hmCmdPresent = $false
  foreach ($fileName in $Script:ShimFileNames) {
    $filePath = Join-Path $BinDir $fileName
    $entry = Get-PathEntryInfo -Path $filePath
    if ($entry.Error) {
      $conflicts.Add("Cannot inspect shim path '$filePath': $($entry.Error)")
      continue
    }
    if (-not $entry.Exists) {
      continue
    }
    if ($entry.IsReparsePoint) {
      $conflicts.Add("Refusing to overwrite symlink/reparse point at shim path: $filePath")
      continue
    }
    if ($entry.IsDirectory) {
      $conflicts.Add("Refusing to overwrite directory at shim path: $filePath")
      continue
    }
    if (-not (Test-OwnedShimFile -FileName $fileName -FilePath $filePath)) {
      $conflicts.Add("Refusing to overwrite unrelated existing file at shim path: $filePath")
      continue
    }
    if ([string]::Equals($fileName, 'hm.cmd', [System.StringComparison]::OrdinalIgnoreCase)) {
      $hmCmdPresent = $true
    }
  }

  if ($conflicts.Count -gt 0) {
    return [pscustomobject]@{
      State     = 'Conflict'
      Ready     = $false
      Conflicts = @($conflicts)
      Message   = ($conflicts -join '; ')
    }
  }

  if ($hmCmdPresent) {
    return [pscustomobject]@{
      State     = 'Present'
      Ready     = $true
      Conflicts = @()
      Message   = "present ($hmCmdPath)"
    }
  }

  return [pscustomobject]@{
    State     = 'Absent'
    Ready     = $true
    Conflicts = @()
    Message   = "not yet created ($hmCmdPath)"
  }
}

function Write-OwnedShimFileAtomic {
  param(
    [Parameter(Mandatory)][string]$BinDir,
    [Parameter(Mandatory)][string]$FileName,
    [Parameter(Mandatory)][string]$Content,
    [Parameter(Mandatory)][System.Text.Encoding]$Encoding
  )
  $destPath = Join-Path $BinDir $FileName
  $nonce = [Guid]::NewGuid().ToString('N').Substring(0, 12)
  $tempPath = Join-Path $BinDir ".hm-shim-tmp-$nonce-$FileName"

  $tempCreated = $false
  try {
    $bytes = $Encoding.GetBytes($Content)
    $fs = [System.IO.File]::Open(
      $tempPath,
      [System.IO.FileMode]::CreateNew,
      [System.IO.FileAccess]::Write,
      [System.IO.FileShare]::None
    )
    try {
      $tempCreated = $true
      $fs.Write($bytes, 0, $bytes.Length)
      $fs.Flush($true)
    } finally {
      $fs.Dispose()
    }

    $destInfo = Get-PathEntryInfo -Path $destPath
    if ($destInfo.Error) {
      throw "Cannot inspect shim destination '$destPath': $($destInfo.Error)"
    }
    if ($destInfo.Exists) {
      if ($destInfo.IsReparsePoint) {
        throw "Refusing to overwrite symlink/reparse point at shim path: $destPath"
      }
      if ($destInfo.IsDirectory) {
        throw "Refusing to overwrite directory at shim path: $destPath"
      }
      if (-not (Test-OwnedShimFile -FileName $FileName -FilePath $destPath)) {
        throw "Refusing to overwrite unrelated existing file at shim path: $destPath"
      }
      [System.IO.File]::Replace($tempPath, $destPath, [NullString]::Value)
      $tempCreated = $false
    } else {
      [System.IO.File]::Move($tempPath, $destPath)
      $tempCreated = $false
    }
  } finally {
    if ($tempCreated -and (Test-Path -LiteralPath $tempPath)) {
      try { [System.IO.File]::Delete($tempPath) } catch { }
    }
  }
}

function Write-HmCmdShim {
  param(
    [Parameter(Mandatory)][string]$BinDir,
    [Parameter(Mandatory)][string]$AppDir,
    [Parameter(Mandatory)][string]$NodePath
  )
  $hmEntry = Join-Path $AppDir 'bin\hm.js'
  if (-not (Test-Path -LiteralPath $hmEntry -PathType Leaf)) {
    throw "Expected CLI entry point was not found: $hmEntry"
  }
  if ([string]::IsNullOrWhiteSpace($NodePath) -or -not [System.IO.Path]::IsPathRooted($NodePath)) {
    throw "Validated Node.js path must be an absolute path: $NodePath"
  }
  $resolvedNodePath = [System.IO.Path]::GetFullPath($NodePath)
  if (-not (Test-Path -LiteralPath $resolvedNodePath -PathType Leaf)) {
    throw "Validated Node.js executable was not found: $resolvedNodePath"
  }

  $shimPreflight = Inspect-ShimDirectory -BinDir $BinDir
  if (-not $shimPreflight.Ready) {
    throw $shimPreflight.Message
  }

  if (-not (Test-Path -LiteralPath $BinDir -PathType Container)) {
    New-Item -ItemType Directory -Path $BinDir -Force | Out-Null
  }

  $utf8NoBom = New-Object 'System.Text.UTF8Encoding' ($false)
  $ascii = [System.Text.Encoding]::ASCII

  $shimConfigJson = ([ordered]@{
      managedBy = $Script:ShimMarkerOwner
      node      = $resolvedNodePath
      entry     = $hmEntry
    } | ConvertTo-Json -Depth 2)
  Write-OwnedShimFileAtomic -BinDir $BinDir -FileName 'hm-shim.json' -Content "$shimConfigJson`n" -Encoding $utf8NoBom

  $mjsShimContent = @(
    '// harness-manager-shim'
    "import { readFileSync } from 'node:fs';"
    "import { pathToFileURL } from 'node:url';"
    ''
    "const configPath = new URL('./hm-shim.json', import.meta.url);"
    "const config = JSON.parse(readFileSync(configPath, 'utf8'));"
    "if (!config || typeof config.entry !== 'string' || !config.entry) {"
    "  console.error('hm-shim: missing entry path in hm-shim.json');"
    '  process.exit(1);'
    '}'
    'await import(pathToFileURL(config.entry).href);'
  ) -join "`n"
  Write-OwnedShimFileAtomic -BinDir $BinDir -FileName 'hm-shim.mjs' -Content "$mjsShimContent`n" -Encoding $utf8NoBom

  # Always write hm-shim.ps1 so non-ASCII node paths AND fallback lookup (if recorded node.exe is later removed) work safely without using CWD.
  $ps1ShimContent = @(
    '# harness-manager-shim'
    "`$ErrorActionPreference = 'Stop'"
    "`$cfgPath = Join-Path `$PSScriptRoot 'hm-shim.json'"
    "`$cfg = Get-Content -LiteralPath `$cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json"
    "`$recordedNode = [string]`$cfg.node"
    "`$entryPath = [string]`$cfg.entry"
    "if ([string]::IsNullOrWhiteSpace(`$entryPath) -or -not (Test-Path -LiteralPath `$entryPath -PathType Leaf)) {"
    "  [Console]::Error.WriteLine('hm-shim: invalid or missing entry path in hm-shim.json.')"
    '  exit 1'
    '}'
    ''
    'function Test-HmNodeCandidate {'
    '  param([string]$CandidatePath)'
    '  if ([string]::IsNullOrWhiteSpace($CandidatePath) -or -not (Test-Path -LiteralPath $CandidatePath -PathType Leaf)) {'
    '    return $false'
    '  }'
    '  $prevEap = $ErrorActionPreference'
    '  try {'
    "    `$ErrorActionPreference = 'Continue'"
    '    $global:LASTEXITCODE = 0'
    '    $verOut = (& $CandidatePath --version 2>$null | Select-Object -First 1)'
    '    $code = if (Test-Path Variable:LASTEXITCODE) { [int]$LASTEXITCODE } else { 0 }'
    '    if ($code -ne 0 -or [string]::IsNullOrWhiteSpace([string]$verOut)) {'
    '      return $false'
    '    }'
    "    if ([string]`$verOut -match '^v?(\d+)\.') {"
    "      return ([int]`$Matches[1] -ge $($Script:MinNodeMajor))"
    '    }'
    '    return $false'
    '  } catch {'
    '    return $false'
    '  } finally {'
    '    $ErrorActionPreference = $prevEap'
    '  }'
    '}'
    ''
    '$nodeExe = $null'
    'if (-not [string]::IsNullOrWhiteSpace($recordedNode) -and (Test-Path -LiteralPath $recordedNode -PathType Leaf)) {'
    '  $nodeExe = $recordedNode'
    '} else {'
    "  `$cwdSet = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)"
    '  foreach ($cwdCandidate in @([Environment]::CurrentDirectory, (Get-Location).ProviderPath)) {'
    '    if ([string]::IsNullOrWhiteSpace($cwdCandidate)) { continue }'
    '    try {'
    '      $cwdNorm = [System.IO.Path]::GetFullPath($cwdCandidate)'
    "      if (`$cwdNorm.Length -gt 3) { `$cwdNorm = `$cwdNorm.TrimEnd('\') }"
    '      [void]$cwdSet.Add($cwdNorm)'
    '    } catch { }'
    '  }'
    ''
    "  `$searchDirs = New-Object 'System.Collections.Generic.List[string]'"
    '  if (-not [string]::IsNullOrWhiteSpace($env:Path)) {'
    "    foreach (`$seg in (`$env:Path -split ';')) {"
    '      if (-not [string]::IsNullOrWhiteSpace($seg)) {'
    "        `$searchDirs.Add(`$seg.Trim().Trim('`"'))"
    '      }'
    '    }'
    '  }'
    '  foreach ($std in @('
    "    `$(if (`$env:ProgramFiles) { Join-Path `$env:ProgramFiles 'nodejs' }),"
    "    `$(if (`$env:LOCALAPPDATA) { Join-Path `$env:LOCALAPPDATA 'Programs\nodejs' })"
    '  )) {'
    '    if (-not [string]::IsNullOrWhiteSpace($std)) {'
    '      $searchDirs.Add($std)'
    '    }'
    '  }'
    ''
    "  `$seen = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)"
    '  foreach ($rawDir in $searchDirs) {'
    '    if ([string]::IsNullOrWhiteSpace($rawDir)) { continue }'
    '    $expanded = [Environment]::ExpandEnvironmentVariables($rawDir).Trim()'
    '    if ([string]::IsNullOrWhiteSpace($expanded)) { continue }'
    '    if (-not [System.IO.Path]::IsPathRooted($expanded)) { continue }'
    '    try {'
    '      $fullDir = [System.IO.Path]::GetFullPath($expanded)'
    "      if (`$fullDir.Length -gt 3) { `$fullDir = `$fullDir.TrimEnd('\') }"
    '    } catch {'
    '      continue'
    '    }'
    '    if ($cwdSet.Contains($fullDir)) { continue }'
    '    if (-not $seen.Add($fullDir)) { continue }'
    "    `$candidate = Join-Path `$fullDir 'node.exe'"
    '    if (Test-HmNodeCandidate -CandidatePath $candidate) {'
    '      $nodeExe = $candidate'
    '      break'
    '    }'
    '  }'
    '}'
    ''
    'if ([string]::IsNullOrWhiteSpace($nodeExe)) {'
    "  [Console]::Error.WriteLine('hm-shim: Node.js (>= $($Script:MinNodeMajor)) was not found. Re-run the Harness Manager installer or install Node.js LTS.')"
    '  exit 1'
    '}'
    ''
    "`$ErrorActionPreference = 'Continue'"
    '& $nodeExe $entryPath @args'
    'exit $(if (Test-Path Variable:LASTEXITCODE) { [int]$LASTEXITCODE } else { 0 })'
  ) -join "`r`n"
  Write-OwnedShimFileAtomic -BinDir $BinDir -FileName 'hm-shim.ps1' -Content "$ps1ShimContent`r`n" -Encoding $ascii

  $shimPath = Join-Path $BinDir 'hm.cmd'

  # Fast ASCII path: invoke recorded absolute node.exe directly when it exists; fall back to hm-shim.ps1 (CWD-safe PATH lookup) if removed or non-ASCII.
  $canInvokeNodeDirectly = ($resolvedNodePath -match '^[\x20-\x7E]+$') -and ($resolvedNodePath -notmatch $Script:DangerousCmdCharsPattern)
  if ($canInvokeNodeDirectly) {
    $shimContent = @(
      '@echo off'
      ':: harness-manager-shim'
      'setlocal'
      "if exist `"$resolvedNodePath`" goto :hm_direct"
      '"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0hm-shim.ps1" %*'
      'exit /b %ERRORLEVEL%'
      ':hm_direct'
      "`"$resolvedNodePath`" `"%~dp0hm-shim.mjs`" %*"
      'exit /b %ERRORLEVEL%'
    ) -join "`r`n"
  } else {
    $shimContent = @(
      '@echo off'
      ':: harness-manager-shim'
      'setlocal'
      '"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0hm-shim.ps1" %*'
      'exit /b %ERRORLEVEL%'
    ) -join "`r`n"
  }
  Write-OwnedShimFileAtomic -BinDir $BinDir -FileName 'hm.cmd' -Content "$shimContent`r`n" -Encoding $ascii

  return $shimPath
}

# --- Main ---

if ($Git -and -not [string]::IsNullOrWhiteSpace($Version)) {
  Write-Fail '-Version cannot be combined with -Git. Use -Version with default release archive mode, or omit -Version with -Git.'
  exit 1
}

$requestedTag = $null
if (-not [string]::IsNullOrWhiteSpace($Version)) {
  try {
    $requestedTag = Resolve-ValidatedReleaseTag -RawVersion $Version
  } catch {
    Write-Fail $_.Exception.Message
    exit 1
  }
}

if (-not $PSBoundParameters.ContainsKey('InstallDir') -and [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
  Write-Fail 'LOCALAPPDATA environment variable is not set. Pass -InstallDir explicitly.'
  exit 1
}

if ([string]::IsNullOrWhiteSpace($env:USERPROFILE)) {
  Write-Fail 'USERPROFILE environment variable is not set; cannot determine %USERPROFILE%\.local\bin.'
  exit 1
}

try {
  $resolvedInstallDir = Resolve-SafeDirectoryPath -RawPath $InstallDir -Label 'InstallDir'
  $binDir = Resolve-SafeDirectoryPath -RawPath (Join-Path $env:USERPROFILE '.local\bin') -Label 'BinDir'
} catch {
  Write-Fail $_.Exception.Message
  exit 1
}

$shimPath = Join-Path $binDir 'hm.cmd'
$nodeStatus = Get-NodeStatus
$gitStatus = if ($Git) { Get-GitStatus } else { $null }
$wingetCmd = Get-WingetCommand
$dirInfo = if ($Git) {
  Inspect-GitInstallDirectory -TargetDir $resolvedInstallDir -GitExe $gitStatus.Path
} else {
  Inspect-ArchiveInstallDirectory -TargetDir $resolvedInstallDir
}
$shimInfo = Inspect-ShimDirectory -BinDir $binDir
$userPathRaw = [Environment]::GetEnvironmentVariable('Path', 'User')
$inUserPath = Test-PathContainsDir -PathEnvValue $userPathRaw -TargetDir $binDir

if ($CheckOnly) {
  $modeLabel = if ($Git) {
    'Git checkout (-Git)'
  } elseif ($requestedTag) {
    "GitHub Release archive ($requestedTag; no git required)"
  } else {
    'GitHub Release archive (latest; no git required)'
  }
  Write-Info "Check-only mode (no changes will be made) - mode: $modeLabel"
  Write-Host ''

  $issues = New-Object 'System.Collections.Generic.List[string]'

  if ($Git) {
    if ($gitStatus.Found) {
      Write-Ok "git $($gitStatus.Version) ($($gitStatus.Path))"
    } else {
      Write-Fail 'git: not found on PATH (required for -Git mode)'
      $issues.Add('Install Git for Windows (winget install --id Git.Git --exact) or omit -Git to install from a GitHub Release archive')
    }
  } else {
    Write-Info 'git: not required (release archive mode)'
  }

  if ($nodeStatus.Found -and $nodeStatus.MeetsRequirement) {
    Write-Ok "node v$($nodeStatus.Version) (>= $($Script:MinNodeMajor).0.0) ($($nodeStatus.Path))"
  } elseif ($nodeStatus.Found) {
    Write-Fail "node v$($nodeStatus.Version) is below required >= $($Script:MinNodeMajor).0.0 ($($nodeStatus.Path))"
    $issues.Add("Upgrade Node.js to LTS >= $($Script:MinNodeMajor).0.0 (winget install --id OpenJS.NodeJS.LTS --exact)")
  } else {
    Write-Fail "node: not found on PATH (requires >= $($Script:MinNodeMajor).0.0)"
    $issues.Add("Install Node.js LTS >= $($Script:MinNodeMajor).0.0 (winget install --id OpenJS.NodeJS.LTS --exact)")
  }

  if ($wingetCmd) {
    Write-Info "winget: available ($($wingetCmd.Source))"
  } else {
    Write-Warn 'winget: not found (manual prerequisite install would be required if prerequisites are missing)'
  }

  if ($dirInfo.Ready) {
    Write-Info "Install dir: $($dirInfo.Message)"
  } else {
    Write-Fail "Install dir: $($dirInfo.Message)"
    $issues.Add($dirInfo.Message)
  }

  if ($shimInfo.Ready) {
    Write-Info "Shim: $($shimInfo.Message)"
  } else {
    foreach ($conflict in $shimInfo.Conflicts) {
      Write-Fail "Shim: $conflict"
      $issues.Add($conflict)
    }
  }

  if ($inUserPath) {
    Write-Info "User PATH: contains $binDir"
  } else {
    Write-Info "User PATH: does not yet contain $binDir (installer will add it)"
  }

  Write-Host ''
  if ($issues.Count -gt 0) {
    Write-Fail 'System is not ready for installation/update:'
    foreach ($issue in $issues) {
      Write-Host "  - $issue"
    }
    $needGit = ($Git -and (-not $gitStatus.Found))
    $needNode = (-not $nodeStatus.MeetsRequirement)
    if ($needGit -or $needNode) {
      Show-ManualPrereqInstructions -NeedGit $needGit -NeedNode $needNode
    }
    exit 1
  }

  Write-Ok 'All prerequisites are satisfied and the target install directory and shim paths are ready.'
  exit 0
}

# --- Preflight shim paths before making any changes ---

if (-not $shimInfo.Ready) {
  foreach ($conflict in $shimInfo.Conflicts) {
    Write-Fail "Shim preflight failed: $conflict"
  }
  exit 1
}

# --- Install / upgrade prerequisites if needed ---

if ($Git) {
  if (-not $gitStatus.Found) {
    Write-Warn 'Git was not found on PATH (required for -Git mode).'
    $installedGit = Install-PrereqWithWinget -PackageId 'Git.Git' -DisplayName 'Git for Windows'
    Refresh-SessionPath
    $gitStatus = Get-GitStatus
    $nodeStatus = Get-NodeStatus
    if (-not $gitStatus.Found) {
      Write-Fail 'Git is still not available on PATH after installation attempt.'
      Show-ManualPrereqInstructions -NeedGit $true -NeedNode (-not $nodeStatus.MeetsRequirement)
      exit 1
    }
    if (-not $installedGit) {
      Write-Info "Found existing git on refreshed PATH: $($gitStatus.Path)"
    }
  }
  Write-Ok "git $($gitStatus.Version) ($($gitStatus.Path))"
}

if (-not $nodeStatus.Found -or -not $nodeStatus.MeetsRequirement) {
  $hadOldNode = $nodeStatus.Found
  if ($hadOldNode) {
    Write-Warn "Node.js v$($nodeStatus.Version) is below the minimum required version ($($Script:MinNodeMajor).0.0)."
  } else {
    Write-Warn "Node.js (>= $($Script:MinNodeMajor).0.0) was not found on PATH."
  }

  $null = Install-PrereqWithWinget -PackageId 'OpenJS.NodeJS.LTS' -DisplayName 'Node.js LTS' -PreferUpgrade:$hadOldNode
  Refresh-SessionPath
  $nodeStatus = Get-NodeStatus
  if ($Git) {
    $gitStatus = Get-GitStatus
    if (-not $gitStatus.Found) {
      Write-Fail 'Git is no longer available on PATH after refreshing environment.'
      exit 1
    }
  }
  if (-not $nodeStatus.Found -or -not $nodeStatus.MeetsRequirement) {
    if ($nodeStatus.Found) {
      Write-Fail "Node.js is still v$($nodeStatus.Version) at $($nodeStatus.Path). If you use a version manager (nvm/fnm/volta) or have an older Node earlier in PATH, switch to Node >= $($Script:MinNodeMajor) and re-run."
    } else {
      Write-Fail "Node.js (>= $($Script:MinNodeMajor).0.0) is still not available on PATH after installation attempt."
    }
    Show-ManualPrereqInstructions -NeedGit $false -NeedNode $true
    exit 1
  }
}
Write-Ok "node v$($nodeStatus.Version) ($($nodeStatus.Path))"

# --- Re-check shim paths before touching InstallDir ---

$shimInfo = Inspect-ShimDirectory -BinDir $binDir
if (-not $shimInfo.Ready) {
  foreach ($conflict in $shimInfo.Conflicts) {
    Write-Fail "Shim preflight failed: $conflict"
  }
  exit 1
}

# --- Install or update harness-manager (serialized with exclusive target lock) ---

$installLock = $null
$installFailed = $false
try {
  $installLock = Acquire-InstallLock -TargetDir $resolvedInstallDir

  if ($Git) {
    $dirInfo = Inspect-GitInstallDirectory -TargetDir $resolvedInstallDir -GitExe $gitStatus.Path

    switch ($dirInfo.State) {
      { $_ -in @('Absent', 'EmptyDir') } {
        $parentDir = Split-Path -Parent $resolvedInstallDir
        if (-not [string]::IsNullOrWhiteSpace($parentDir) -and -not (Test-Path -LiteralPath $parentDir -PathType Container)) {
          New-Item -ItemType Directory -Path $parentDir -Force | Out-Null
        }
        Write-Info "Cloning harness-manager into $resolvedInstallDir..."
        $cloneCode = Invoke-NativePassthrough -FilePath $gitStatus.Path -Arguments @('clone', $Script:RepoUrl, $resolvedInstallDir) -CleanGitEnv
        if ($cloneCode -ne 0) {
          throw "git clone failed with exit code $cloneCode."
        }
        Write-Ok "Cloned harness-manager to $resolvedInstallDir"
      }
      'CleanRepo' {
        $pullBranch = $dirInfo.UpstreamBranch
        Write-Info "Updating existing harness-manager checkout in $resolvedInstallDir from origin/$pullBranch (branch '$($dirInfo.Branch)')..."
        $pullCode = Invoke-NativePassthrough -FilePath $gitStatus.Path -Arguments @('-C', $resolvedInstallDir, 'pull', '--ff-only', 'origin', $pullBranch) -CleanGitEnv
        if ($pullCode -ne 0) {
          throw "git pull --ff-only origin $pullBranch failed with exit code $pullCode. Check your network connection or branch history in $resolvedInstallDir."
        }
        Write-Ok "Updated harness-manager in $resolvedInstallDir"
      }
      default {
        throw $dirInfo.Message
      }
    }
  } else {
    $dirInfo = Inspect-ArchiveInstallDirectory -TargetDir $resolvedInstallDir
    if (-not $dirInfo.Ready) {
      throw $dirInfo.Message
    }

    $releaseTag = if ($requestedTag) { $requestedTag } else { Get-LatestReleaseTag }
    $installedPkgVersion = Install-FromReleaseArchive -TargetDir $resolvedInstallDir -ReleaseTag $releaseTag -NodePath $nodeStatus.Path
    Write-Ok "Installed harness-manager $releaseTag (v$installedPkgVersion) to $resolvedInstallDir"
  }
} catch {
  if ($Git) {
    Write-Fail $_.Exception.Message
  } else {
    Write-Fail "Release archive installation failed: $($_.Exception.Message)"
  }
  $installFailed = $true
} finally {
  Release-InstallLock -LockHandle $installLock
}

if ($installFailed) {
  exit 1
}

# --- Write shim & update User PATH ---

try {
  $shimPath = Write-HmCmdShim -BinDir $binDir -AppDir $resolvedInstallDir -NodePath $nodeStatus.Path
} catch {
  Write-Fail $_.Exception.Message
  exit 1
}
Write-Ok "Wrote shim: $shimPath"

$addedToUserPath = Ensure-UserAndSessionPath -BinDir $binDir
if ($addedToUserPath) {
  Write-Ok "Added $binDir to Windows User PATH and current session PATH"
} else {
  Write-Ok "$binDir is already on Windows User PATH"
}

# --- Final verification ---

Write-Info "Verifying installation via $shimPath --version..."
$verifyRes = Invoke-NativeCapture -FilePath $shimPath -Arguments @('--version')
$reportedVersion = $verifyRes.Text.Trim()
if ($verifyRes.ExitCode -ne 0 -or [string]::IsNullOrWhiteSpace($reportedVersion)) {
  Write-Fail "Verification failed: '$shimPath --version' exited with code $($verifyRes.ExitCode)."
  exit 1
}

Write-Host ''
Write-Ok "Harness Manager installed successfully ($reportedVersion)"
Write-Host "  Install dir : $resolvedInstallDir"
Write-Host "  Shim        : $shimPath"
if ($addedToUserPath) {
  Write-Host '  Note        : Open a new terminal (or restart existing shells) for PATH changes to take effect everywhere.'
}
Write-Host ''
Write-Host 'Next steps:'
Write-Host '  hm             Launch the interactive TUI'
Write-Host '  hm status      View installed AI harnesses and versions'
Write-Host '  hm doctor      Check duplicates, off-PATH bins, and repairs'
exit 0
