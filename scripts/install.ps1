<#
.SYNOPSIS
  Installs or updates Harness Manager (hm) on Windows.

.DESCRIPTION
  By default, installs Harness Manager from a GitHub Release archive over HTTPS
  (v3 requires only Node.js >= 24.11.0; Git is NOT required). Pass -Git to install or
  fast-forward update from a Git checkout instead.

  Creates the %USERPROFILE%\.local\bin\hm.cmd shim (with the non-shadowing
  hm-shim.ps1 fallback helper so bare `hm` keeps working even under Restricted
  or AllSigned PowerShell execution policies), ensures %USERPROFILE%\.local\bin
  is on the Windows User PATH without duplicates while preserving existing User
  PATH registry value types (REG_EXPAND_SZ / REG_SZ), and verifies `hm --version`.

.PARAMETER CheckOnly
  Verify prerequisites and current install state without modifying the machine.
  Exits 0 if ready, or non-zero with actionable instructions if prerequisites
  are missing or the target install directory is in a conflicting state.

.PARAMETER InstallDir
  Target directory for Harness Manager.
  Defaults to "$env:LOCALAPPDATA\harness-mgr\app".

.PARAMETER Version
  Optional release tag/version to install in default archive mode (e.g. "v2.3.0"
  or "2.3.0"). Defaults to the latest GitHub Release. Cannot be combined with -Git.

.PARAMETER Git
  Opt-in flag to install or fast-forward update via git clone / git pull --ff-only
  instead of downloading a GitHub Release archive.

.PARAMETER Yes
  Run non-interactively without confirmation prompts and pass silent/agreement
  flags to winget when installing prerequisites.

.PARAMETER InstallFont
  Opt-in flag to install JetBrainsMono Nerd Font per-user (no administrator
  privileges required) for rich TUI/CLI icons. Optional; hm falls back to
  Unicode/ASCII when absent. In interactive mode without -Yes, the installer
  prompts [y/N] if no Nerd Font is detected. With -Yes, a font is only
  installed when -InstallFont is explicitly passed.

.EXAMPLE
  pwsh -NoProfile -File .\scripts\install.ps1 -CheckOnly

.EXAMPLE
  pwsh -NoProfile -File .\scripts\install.ps1 -Yes

.EXAMPLE
  pwsh -NoProfile -File .\scripts\install.ps1 -Version v2.3.0 -Yes

.EXAMPLE
  pwsh -NoProfile -File .\scripts\install.ps1 -Git -Yes

.EXAMPLE
  pwsh -NoProfile -File .\scripts\install.ps1 -InstallFont -Yes
#>

[CmdletBinding()]
param(
  [switch]$CheckOnly,
  [string]$InstallDir = "$env:LOCALAPPDATA\harness-mgr\app",
  [string]$Version,
  [switch]$Git,
  [switch]$Yes,
  [switch]$InstallFont
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$Script:RepoSlug = 'littledog-inds/harness-mgr'
$Script:RepoUrl = "https://github.com/$($Script:RepoSlug).git"
$Script:LatestReleaseApiUrl = "https://api.github.com/repos/$($Script:RepoSlug)/releases/latest"
$Script:ArchiveUrlTemplate = "https://github.com/$($Script:RepoSlug)/archive/refs/tags/{0}.zip"
$Script:NerdFontWingetId = 'DEVCOM.JetBrainsMonoNerdFont'
$Script:NerdFontArchiveUrl = 'https://github.com/ryanoasis/nerd-fonts/releases/latest/download/JetBrainsMono.zip'
$Script:NerdFontAllowedHost = 'github.com'
$Script:NerdFontNamePattern = '(?i)(?:nerd\s*font|\bNF[MP]?\b|Caskaydia|MesloLG[SM]?|Hack\s*NF|FiraCode\s*NF|JetBrainsMono\s*NF)'
$Script:NerdFontFilePattern = '(?i)(?:NerdFont|Nerd[_ -]?Font|Caskaydia|MesloLG[SM]?.*NF|NF[MP]?[-_.])'
$Script:NerdFontPrimaryFilePattern = '(?i)^JetBrainsMonoNerdFont-[A-Za-z0-9._ -]+\.(ttf|otf)$'
$Script:NerdFontMaxEntries = 2048
$Script:NerdFontMaxEntryBytes = 25MB
$Script:NerdFontMaxTotalBytes = 200MB
$Script:SemverTagPattern = '^v?\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$'
$Script:MinNodeVersion = [version]'24.11.0'
$Script:ReleaseMarkerFileName = '.hm-installer-release.json'
$Script:ReleaseMarkerOwner = 'harness-mgr-installer'
$Script:AcceptedReleaseMarkerOwners = @('harness-mgr-installer', 'harness-manager-installer')
$Script:ShimMarkerOwner = 'harness-mgr-shim'
$Script:AcceptedShimMarkerOwners = @('harness-mgr-shim', 'harness-manager-shim')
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
  param(
    [AllowEmptyString()][string]$PathValue,
    [bool]$ExpandEnvVars = $true
  )
  if ([string]::IsNullOrWhiteSpace($PathValue)) {
    return ''
  }
  $trimmed = $PathValue.Trim().Trim('"')
  if ([string]::IsNullOrWhiteSpace($trimmed)) {
    return ''
  }
  $expanded = if ($ExpandEnvVars) { [Environment]::ExpandEnvironmentVariables($trimmed) } else { $trimmed }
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

function Test-PathEqualOrAncestor {
  param(
    [Parameter(Mandatory)][string]$CandidateAncestor,
    [Parameter(Mandatory)][string]$Path
  )
  $anc = [System.IO.Path]::GetFullPath($CandidateAncestor)
  if ($anc.Length -gt 3) {
    $anc = $anc.TrimEnd('\', '/')
  }
  $target = [System.IO.Path]::GetFullPath($Path)
  if ($target.Length -gt 3) {
    $target = $target.TrimEnd('\', '/')
  }
  if ([string]::Equals($anc, $target, [System.StringComparison]::OrdinalIgnoreCase)) {
    return $true
  }
  $ancPrefix = if ($anc.EndsWith('\')) { $anc } else { "$anc\" }
  return $target.StartsWith($ancPrefix, [System.StringComparison]::OrdinalIgnoreCase)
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

function Find-ReparsePointInPath {
  param([Parameter(Mandatory)][string]$Path)
  $fullPath = [System.IO.Path]::GetFullPath($Path)
  if ($fullPath.Length -gt 3) {
    $fullPath = $fullPath.TrimEnd('\', '/')
  }
  $root = [System.IO.Path]::GetPathRoot($fullPath)
  $current = $fullPath
  while (-not [string]::IsNullOrWhiteSpace($current)) {
    if (-not [string]::IsNullOrWhiteSpace($root) -and [string]::Equals($current.TrimEnd('\'), $root.TrimEnd('\'), [System.StringComparison]::OrdinalIgnoreCase)) {
      break
    }
    $info = Get-PathEntryInfo -Path $current
    if ($info.Error) {
      return [pscustomobject]@{
        Found = $false
        Path  = $current
        Error = $info.Error
      }
    }
    if ($info.Exists -and $info.IsReparsePoint) {
      return [pscustomobject]@{
        Found = $true
        Path  = $current
        Error = $null
      }
    }
    $next = Split-Path -Parent $current
    if ([string]::IsNullOrWhiteSpace($next) -or [string]::Equals($next, $current, [System.StringComparison]::OrdinalIgnoreCase)) {
      break
    }
    $current = $next
  }
  return [pscustomobject]@{
    Found = $false
    Path  = $null
    Error = $null
  }
}

function Ensure-SafeFsHelper {
  if ('HmInstaller.SafeFs' -as [type]) {
    return
  }
  Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace HmInstaller {
  public static class SafeFs {
    private const uint FILE_LIST_DIRECTORY = 0x00000001;
    private const uint FILE_READ_ATTRIBUTES = 0x00000080;
    private const uint FILE_WRITE_ATTRIBUTES = 0x00000100;
    private const uint DELETE = 0x00010000;
    private const uint FILE_SHARE_READ = 0x00000001;
    private const uint OPEN_EXISTING = 3;
    private const uint FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000;
    private const uint FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;
    private const uint FILE_ATTRIBUTE_READONLY = 0x00000001;
    private const uint FILE_ATTRIBUTE_DIRECTORY = 0x00000010;
    private const uint FILE_ATTRIBUTE_REPARSE_POINT = 0x00000400;
    private const uint FILE_ATTRIBUTE_NORMAL = 0x00000080;
    private const int FileBasicInfo = 0;
    private const int FileDispositionInfo = 4;

    [StructLayout(LayoutKind.Sequential)]
    private struct FILETIME {
      public uint dwLowDateTime;
      public uint dwHighDateTime;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BY_HANDLE_FILE_INFORMATION {
      public uint dwFileAttributes;
      public FILETIME ftCreationTime;
      public FILETIME ftLastAccessTime;
      public FILETIME ftLastWriteTime;
      public uint dwVolumeSerialNumber;
      public uint nFileSizeHigh;
      public uint nFileSizeLow;
      public uint nNumberOfLinks;
      public uint nFileIndexHigh;
      public uint nFileIndexLow;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct FILE_BASIC_INFO {
      public long CreationTime;
      public long LastAccessTime;
      public long LastWriteTime;
      public long ChangeTime;
      public uint FileAttributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct FILE_DISPOSITION_INFO {
      [MarshalAs(UnmanagedType.U1)]
      public bool DeleteFile;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFileW(
      string lpFileName,
      uint dwDesiredAccess,
      uint dwShareMode,
      IntPtr lpSecurityAttributes,
      uint dwCreationDisposition,
      uint dwFlagsAndAttributes,
      IntPtr hTemplateFile
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetFileInformationByHandle(
      SafeFileHandle hFile,
      out BY_HANDLE_FILE_INFORMATION lpFileInformation
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetFileInformationByHandle(
      SafeFileHandle hFile,
      int FileInformationClass,
      ref FILE_BASIC_INFO lpFileInformation,
      uint dwBufferSize
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetFileInformationByHandle(
      SafeFileHandle hFile,
      int FileInformationClass,
      ref FILE_DISPOSITION_INFO lpFileInformation,
      uint dwBufferSize
    );

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint GetFinalPathNameByHandleW(
      SafeFileHandle hFile,
      System.Text.StringBuilder lpszFilePath,
      uint cchFilePath,
      uint dwFlags
    );

    public static string ResolveCanonicalPath(string path) {
      if (string.IsNullOrWhiteSpace(path)) return null;
      string extPath = ToExtendedPath(path);
      uint share = FILE_SHARE_READ | 0x00000002 | 0x00000004;
      SafeFileHandle handle = CreateFileW(extPath, FILE_READ_ATTRIBUTES, share, IntPtr.Zero, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, IntPtr.Zero);
      if (handle.IsInvalid) {
        handle.Dispose();
        return null;
      }
      try {
        var sb = new System.Text.StringBuilder(1024);
        uint len = GetFinalPathNameByHandleW(handle, sb, (uint)sb.Capacity, 0);
        if (len == 0) return null;
        if (len >= sb.Capacity) {
          sb = new System.Text.StringBuilder((int)len + 2);
          len = GetFinalPathNameByHandleW(handle, sb, (uint)sb.Capacity, 0);
          if (len == 0) return null;
        }
        string raw = sb.ToString();
        if (raw.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase)) {
          return @"\\" + raw.Substring(8);
        }
        if (raw.StartsWith(@"\\?\", StringComparison.Ordinal)) {
          return raw.Substring(4);
        }
        return raw;
      } finally {
        handle.Dispose();
      }
    }

    private static string ToExtendedPath(string path) {
      if (string.IsNullOrEmpty(path)) return path;
      string full = Path.GetFullPath(path);
      if (full.StartsWith(@"\\?\", StringComparison.Ordinal)) return full;
      if (full.StartsWith(@"\\", StringComparison.Ordinal)) return @"\\?\UNC\" + full.Substring(2);
      return @"\\?\" + full;
    }

    private static SafeFileHandle OpenPinned(string extendedPath) {
      // Share READ only (no FILE_SHARE_WRITE and no FILE_SHARE_DELETE) so another process
      // cannot rename, unlink, replace with a junction, or call FSCTL_SET_REPARSE_POINT while open.
      uint share = FILE_SHARE_READ;
      uint flags = FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT;
      uint access = FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES | DELETE;
      SafeFileHandle handle = CreateFileW(extendedPath, access, share, IntPtr.Zero, OPEN_EXISTING, flags, IntPtr.Zero);
      if (handle.IsInvalid && Marshal.GetLastWin32Error() == 5) {
        handle.Dispose();
        uint fallbackAccess = FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES | DELETE;
        handle = CreateFileW(extendedPath, fallbackAccess, share, IntPtr.Zero, OPEN_EXISTING, flags, IntPtr.Zero);
      }
      return handle;
    }

    private static void ClearReadOnlyOnHandle(SafeFileHandle handle, uint currentAttrs) {
      if ((currentAttrs & FILE_ATTRIBUTE_READONLY) == 0 || (currentAttrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
        return;
      }
      uint newAttrs = currentAttrs & ~FILE_ATTRIBUTE_READONLY;
      if (newAttrs == 0) newAttrs = FILE_ATTRIBUTE_NORMAL;
      FILE_BASIC_INFO basic = new FILE_BASIC_INFO();
      basic.FileAttributes = newAttrs;
      SetFileInformationByHandle(handle, FileBasicInfo, ref basic, (uint)Marshal.SizeOf(typeof(FILE_BASIC_INFO)));
    }

    private static void MarkDeleteOnHandle(SafeFileHandle handle, string path, bool ignoreErrors) {
      FILE_DISPOSITION_INFO disp = new FILE_DISPOSITION_INFO();
      disp.DeleteFile = true;
      if (!SetFileInformationByHandle(handle, FileDispositionInfo, ref disp, (uint)Marshal.SizeOf(typeof(FILE_DISPOSITION_INFO)))) {
        int err = Marshal.GetLastWin32Error();
        if (!ignoreErrors) {
          throw new IOException("Failed to mark '" + path + "' for deletion (Win32 error " + err + ").");
        }
      }
    }

    private sealed class DirFrame {
      public string Path;
      public SafeFileHandle Handle;
      public uint Attributes;
      public IEnumerator<string> Children;
    }

    public static void RemovePathSafe(string rootPath, bool ignoreErrors) {
      if (string.IsNullOrWhiteSpace(rootPath)) return;
      Stack<DirFrame> stack = new Stack<DirFrame>();
      try {
        if (!TryOpenAndPushOrDelete(rootPath, stack, ignoreErrors)) {
          return;
        }
        while (stack.Count > 0) {
          DirFrame frame = stack.Peek();
          bool hasNext = false;
          string child = null;
          try {
            hasNext = frame.Children.MoveNext();
            if (hasNext) child = frame.Children.Current;
          } catch {
            if (!ignoreErrors) throw;
            hasNext = false;
          }
          if (hasNext) {
            TryOpenAndPushOrDelete(child, stack, ignoreErrors);
          } else {
            stack.Pop();
            try {
              if (frame.Children != null) frame.Children.Dispose();
              ClearReadOnlyOnHandle(frame.Handle, frame.Attributes);
              MarkDeleteOnHandle(frame.Handle, frame.Path, ignoreErrors);
            } catch {
              if (!ignoreErrors) throw;
            } finally {
              if (frame.Handle != null) frame.Handle.Dispose();
            }
          }
        }
      } finally {
        while (stack.Count > 0) {
          DirFrame f = stack.Pop();
          if (f.Children != null) { try { f.Children.Dispose(); } catch { } }
          if (f.Handle != null) { try { f.Handle.Dispose(); } catch { } }
        }
      }
    }

    private static bool TryOpenAndPushOrDelete(string path, Stack<DirFrame> stack, bool ignoreErrors) {
      string extPath = ToExtendedPath(path);
      SafeFileHandle handle = OpenPinned(extPath);
      if (handle.IsInvalid) {
        int err = Marshal.GetLastWin32Error();
        handle.Dispose();
        if (err == 2 || err == 3) return false; // ERROR_FILE_NOT_FOUND / ERROR_PATH_NOT_FOUND
        if (ignoreErrors) return false;
        throw new IOException("Failed to open '" + path + "' for safe removal (Win32 error " + err + ").");
      }

      BY_HANDLE_FILE_INFORMATION info;
      if (!GetFileInformationByHandle(handle, out info)) {
        int err = Marshal.GetLastWin32Error();
        handle.Dispose();
        if (ignoreErrors) return false;
        throw new IOException("Failed to query handle attributes for '" + path + "' (Win32 error " + err + ").");
      }

      bool isReparse = (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
      bool isDir = (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;

      if (isReparse || !isDir) {
        // Never descend into junctions/symlinks; delete the pinned handle directly.
        try {
          if (!isReparse) {
            ClearReadOnlyOnHandle(handle, info.dwFileAttributes);
          }
          MarkDeleteOnHandle(handle, path, ignoreErrors);
        } finally {
          handle.Dispose();
        }
        return false;
      }

      // Regular directory pinned without FILE_SHARE_DELETE: enumerate while handle stays open.
      IEnumerator<string> enumerator;
      try {
        enumerator = Directory.EnumerateFileSystemEntries(extPath).GetEnumerator();
      } catch {
        handle.Dispose();
        if (ignoreErrors) return false;
        throw;
      }

      DirFrame frame = new DirFrame();
      frame.Path = path;
      frame.Handle = handle;
      frame.Attributes = info.dwFileAttributes;
      frame.Children = enumerator;
      stack.Push(frame);
      return true;
    }
  }
}
'@
}

function Resolve-PhysicalPathSafe {
  param([Parameter(Mandatory)][string]$Path)
  try {
    Ensure-SafeFsHelper
    return [HmInstaller.SafeFs]::ResolveCanonicalPath($Path)
  } catch {
    return $null
  }
}

function Remove-DirectorySafe {
  param(
    [Parameter(Mandatory)][string]$Path,
    [switch]$IgnoreErrors
  )
  if ([string]::IsNullOrWhiteSpace($Path)) {
    return
  }
  try {
    Ensure-SafeFsHelper
    [HmInstaller.SafeFs]::RemovePathSafe($Path, [bool]$IgnoreErrors)
  } catch {
    if (-not $IgnoreErrors) { throw }
  }
}

function Acquire-FileLock {
  param(
    [Parameter(Mandatory)][string]$LockPath,
    [Parameter(Mandatory)][string]$TargetDescription,
    [Parameter(Mandatory)][string]$BusyMessage
  )
  $parentDir = Split-Path -Parent $LockPath
  if (-not [string]::IsNullOrWhiteSpace($parentDir)) {
    $parentReparse = Find-ReparsePointInPath -Path $parentDir
    if ($parentReparse.Error) {
      throw "Cannot inspect lock parent directory '$parentDir': $($parentReparse.Error)"
    }
    if ($parentReparse.Found) {
      throw "Refusing to create lock file '$LockPath' under symlink/junction/reparse point: $($parentReparse.Path)"
    }
    if (-not (Test-Path -LiteralPath $parentDir -PathType Container)) {
      New-Item -ItemType Directory -Path $parentDir -Force | Out-Null
    }
  }
  $existingLock = Get-PathEntryInfo -Path $LockPath
  if ($existingLock.Exists -and $existingLock.IsReparsePoint) {
    throw "Refusing to use symlink/reparse point as lock file: $LockPath"
  }
  try {
    $stream = [System.IO.File]::Open(
      $LockPath,
      [System.IO.FileMode]::CreateNew,
      [System.IO.FileAccess]::ReadWrite,
      [System.IO.FileShare]::None
    )
    $lockInfo = "pid=$PID`ntarget=$TargetDescription`nstarted=$([DateTime]::UtcNow.ToString('o'))`n"
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($lockInfo)
    $stream.Write($bytes, 0, $bytes.Length)
    $stream.Flush()
    return [pscustomobject]@{
      Path   = $LockPath
      Stream = $stream
    }
  } catch [System.IO.IOException] {
    throw $BusyMessage
  }
}

function Acquire-InstallLock {
  param([Parameter(Mandatory)][string]$TargetDir)
  $lockPath = "$TargetDir.lock"
  return (Acquire-FileLock -LockPath $lockPath -TargetDescription $TargetDir -BusyMessage "Another Harness Manager installation or update is already in progress for '$TargetDir' (lock file exists or is held: $lockPath). Wait for it to finish, or remove the lock file if a previous installer terminated abnormally.")
}

function Acquire-ShimLock {
  param([Parameter(Mandatory)][string]$BinDir)
  $lockPath = "$BinDir.hm-shim.lock"
  return (Acquire-FileLock -LockPath $lockPath -TargetDescription $BinDir -BusyMessage "Another Harness Manager installation or update is currently updating shared shims in '$BinDir' (lock file exists or is held: $lockPath). Wait for it to finish, or remove the lock file if a previous installer terminated abnormally.")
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
  $meetsMinimum = $false
  if ($raw -match '^v?([0-9]{1,9})\.([0-9]{1,9})\.([0-9]{1,9})$') {
    $major = [int]$Matches[1]
    $parsedVersion = "$($Matches[1]).$($Matches[2]).$($Matches[3])"
    $meetsMinimum = [version]$parsedVersion -ge $Script:MinNodeVersion
  }
  return [pscustomobject]@{
    Found            = $true
    MeetsRequirement = $meetsMinimum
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
    Write-Host "  - Node.js LTS (>= $($Script:MinNodeVersion)):"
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
  $pkgEntry = Get-PathEntryInfo -Path $pkgPath
  if (-not $pkgEntry.Exists -or $pkgEntry.IsDirectory -or $pkgEntry.IsReparsePoint) {
    return $null
  }
  try {
    $raw = Get-Content -LiteralPath $pkgPath -Raw -Encoding UTF8
    $pkg = $raw | ConvertFrom-Json
    if ($null -eq $pkg) {
      return $null
    }
    $nameProp = $pkg.PSObject.Properties['name']
    $pkgName = if ($null -ne $nameProp) { [string]$nameProp.Value } else { '' }
    if ($pkgName -ne 'harness-mgr' -and $pkgName -ne 'harness-manager') {
      return $null
    }
    $verProp = $pkg.PSObject.Properties['version']
    $ver = if ($null -ne $verProp -and -not [string]::IsNullOrWhiteSpace([string]$verProp.Value)) {
      ([string]$verProp.Value).Trim()
    } else {
      'unknown'
    }
    return [pscustomobject]@{
      Name    = $pkgName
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
    $matchedOwner = $null
    if ($null -ne $managedByProp) {
      $candidateOwner = [string]$managedByProp.Value
      foreach ($allowedOwner in $Script:AcceptedReleaseMarkerOwners) {
        if ([string]::Equals($candidateOwner, $allowedOwner, [System.StringComparison]::Ordinal)) {
          $matchedOwner = $allowedOwner
          break
        }
      }
    }
    if ($null -eq $matchedOwner) {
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
      ManagedBy = $matchedOwner
      Mode      = 'release'
      Version   = $verVal
    }
  } catch {
    return $null
  }
}

function Get-ReleaseMarkerOwnerForVersion {
  param([AllowEmptyString()][string]$ReleaseTag)
  if (-not [string]::IsNullOrWhiteSpace($ReleaseTag) -and ($ReleaseTag.Trim() -match '^[vV]?(\d+)\.(\d+)\.(\d+)')) {
    $major = [int]$Matches[1]
    $minor = [int]$Matches[2]
    if ($major -lt 2 -or ($major -eq 2 -and $minor -lt 7)) {
      return 'harness-manager-installer'
    }
  }
  return $Script:ReleaseMarkerOwner
}

function Write-ReleaseOwnershipMarker {
  param(
    [Parameter(Mandatory)][string]$DirectoryPath,
    [Parameter(Mandatory)][string]$ReleaseTag
  )
  $markerPath = Join-Path $DirectoryPath $Script:ReleaseMarkerFileName
  $utf8NoBom = New-Object 'System.Text.UTF8Encoding' ($false)
  $owner = Get-ReleaseMarkerOwnerForVersion -ReleaseTag $ReleaseTag
  $markerJson = ([ordered]@{
      managedBy = $owner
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
  return ($trimmed -imatch '^(https://github\.com/(littledog-inds|ookla-ariel-ride)/harness-(mgr|manager)(\.git)?/?|git@github\.com:(littledog-inds|ookla-ariel-ride)/harness-(mgr|manager)(\.git)?|ssh://git@github\.com/(littledog-inds|ookla-ariel-ride)/harness-(mgr|manager)(\.git)?)$')
}

function Inspect-ArchiveInstallDirectory {
  param([Parameter(Mandatory)][string]$TargetDir)

  $reparse = Find-ReparsePointInPath -Path $TargetDir
  if ($reparse.Error) {
    return [pscustomobject]@{
      State   = 'Error'
      Ready   = $false
      Message = "Cannot inspect install path '$TargetDir': $($reparse.Error)"
    }
  }
  if ($reparse.Found) {
    $msg = if (Test-SamePath -PathA $reparse.Path -PathB $TargetDir) {
      "Refusing to use symlink/junction/reparse point as install directory: $TargetDir"
    } else {
      "Refusing to use install directory '$TargetDir' because parent path '$($reparse.Path)' is a symlink/junction/reparse point."
    }
    return [pscustomobject]@{
      State   = 'ReparsePointConflict'
      Ready   = $false
      Message = $msg
    }
  }

  $targetInfo = Get-PathEntryInfo -Path $TargetDir
  if ($targetInfo.Error) {
    return [pscustomobject]@{
      State   = 'Error'
      Ready   = $false
      Message = "Cannot inspect install path '$TargetDir': $($targetInfo.Error)"
    }
  }
  if (-not $targetInfo.Exists) {
    return [pscustomobject]@{
      State   = 'Absent'
      Ready   = $true
      Message = "Not yet installed ($TargetDir)"
    }
  }
  if (-not $targetInfo.IsDirectory) {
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
      Message = "Install directory exists and does not contain a harness-mgr installation (missing package.json with name 'harness-mgr' or 'harness-manager'): $TargetDir"
    }
  }

  $marker = Read-ReleaseOwnershipMarker -DirectoryPath $TargetDir
  if ($null -eq $marker) {
    return [pscustomobject]@{
      State   = 'UnmanagedHarnessManagerDir'
      Ready   = $false
      Message = "Install directory contains harness-mgr files but is missing the installer ownership marker ($($Script:ReleaseMarkerFileName)): $TargetDir. Refusing to overwrite a manually managed directory; remove it manually or pass a different -InstallDir."
    }
  }

  return [pscustomobject]@{
    State   = 'ExistingRelease'
    Ready   = $true
    Message = "Existing installer-managed harness-mgr v$($pkg.Version) release install ($TargetDir)"
  }
}

function Inspect-GitInstallDirectory {
  param(
    [Parameter(Mandatory)][string]$TargetDir,
    [AllowNull()][AllowEmptyString()][string]$GitExe
  )
  $reparse = Find-ReparsePointInPath -Path $TargetDir
  if ($reparse.Error) {
    return [pscustomobject]@{
      State          = 'Error'
      Ready          = $false
      Message        = "Cannot inspect install path '$TargetDir': $($reparse.Error)"
      Branch         = $null
      UpstreamBranch = $null
      Remote         = $null
    }
  }
  if ($reparse.Found) {
    $msg = if (Test-SamePath -PathA $reparse.Path -PathB $TargetDir) {
      "Refusing to use symlink/junction/reparse point as install directory: $TargetDir"
    } else {
      "Refusing to use install directory '$TargetDir' because parent path '$($reparse.Path)' is a symlink/junction/reparse point."
    }
    return [pscustomobject]@{
      State          = 'ReparsePointConflict'
      Ready          = $false
      Message        = $msg
      Branch         = $null
      UpstreamBranch = $null
      Remote         = $null
    }
  }

  $targetInfo = Get-PathEntryInfo -Path $TargetDir
  if ($targetInfo.Error) {
    return [pscustomobject]@{
      State          = 'Error'
      Ready          = $false
      Message        = "Cannot inspect install path '$TargetDir': $($targetInfo.Error)"
      Branch         = $null
      UpstreamBranch = $null
      Remote         = $null
    }
  }
  if (-not $targetInfo.Exists) {
    return [pscustomobject]@{
      State          = 'Absent'
      Ready          = $true
      Message        = "Not yet installed ($TargetDir)"
      Branch         = $null
      UpstreamBranch = $null
      Remote         = $null
    }
  }
  if (-not $targetInfo.IsDirectory) {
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

  $statusRes = Invoke-NativeCapture -FilePath $GitExe -Arguments @('--no-optional-locks', '-C', $TargetDir, 'status', '--porcelain') -CleanGitEnv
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
    Message        = "Clean harness-mgr checkout on branch '$branch' tracking origin/$upstreamBranch ($TargetDir)"
    Branch         = $branch
    UpstreamBranch = $upstreamBranch
    Remote         = $remoteUrl
  }
}

function Get-LatestReleaseTag {
  Enable-Tls12
  $headers = @{
    'User-Agent' = 'harness-mgr-installer'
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
    $headers = @{ 'User-Agent' = 'harness-mgr-installer' }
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
      throw "Release archive is missing a valid package.json with name 'harness-mgr' or 'harness-manager'."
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
      Remove-DirectorySafe -Path $backupDir -IgnoreErrors
    } else {
      [System.IO.Directory]::Move($stageDir, $TargetDir)
    }

    return $pkg.Version
  } finally {
    if (Test-Path -LiteralPath $stageDir) {
      Remove-DirectorySafe -Path $stageDir -IgnoreErrors
    }
    if (Test-Path -LiteralPath $workDir) {
      Remove-DirectorySafe -Path $workDir -IgnoreErrors
    }
  }
}

function Test-PathContainsDir {
  param(
    [AllowEmptyString()][string]$PathEnvValue,
    [Parameter(Mandatory)][string]$TargetDir,
    [bool]$ExpandEnvVars = $true
  )
  if ([string]::IsNullOrWhiteSpace($PathEnvValue)) {
    return $false
  }
  $targetNorm = Normalize-WindowsPath -PathValue $TargetDir -ExpandEnvVars:$true
  foreach ($entry in ($PathEnvValue -split ';')) {
    if ([string]::IsNullOrWhiteSpace($entry)) { continue }
    $entryNorm = Normalize-WindowsPath -PathValue $entry -ExpandEnvVars:$ExpandEnvVars
    if ([string]::Equals($entryNorm, $targetNorm, [System.StringComparison]::OrdinalIgnoreCase)) {
      return $true
    }
  }
  return $false
}

function Get-UserPathRegistryInfo {
  $envKey = $null
  try {
    $envKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $false)
    if ($null -eq $envKey) {
      return [pscustomobject]@{
        Exists = $false
        Value  = ''
        Kind   = [Microsoft.Win32.RegistryValueKind]::ExpandString
      }
    }
    $rawValue = $envKey.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    if ($null -eq $rawValue) {
      return [pscustomobject]@{
        Exists = $false
        Value  = ''
        Kind   = [Microsoft.Win32.RegistryValueKind]::ExpandString
      }
    }
    $kind = $envKey.GetValueKind('Path')
    return [pscustomobject]@{
      Exists = $true
      Value  = [string]$rawValue
      Kind   = $kind
    }
  } finally {
    if ($null -ne $envKey) {
      $envKey.Dispose()
    }
  }
}

function Send-EnvironmentSettingChange {
  try {
    if (-not ('HmInstaller.NativeMethods' -as [type])) {
      Add-Type -Namespace 'HmInstaller' -Name 'NativeMethods' -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll", SetLastError = true, CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
public static extern System.IntPtr SendMessageTimeout(
  System.IntPtr hWnd,
  uint Msg,
  System.UIntPtr wParam,
  string lParam,
  uint fuFlags,
  uint uTimeout,
  out System.UIntPtr lpdwResult
);
'@
    }
    $result = [System.UIntPtr]::Zero
    $null = [HmInstaller.NativeMethods]::SendMessageTimeout(
      [System.IntPtr]0xffff,
      0x001A,
      [System.UIntPtr]::Zero,
      'Environment',
      0x0002,
      5000,
      [ref]$result
    )
  } catch {
    # Best-effort broadcast; User PATH registry value is already persisted
  }
}

function Add-SessionFontResource {
  param([Parameter(Mandatory)][string]$FontPath)
  try {
    if (-not ('HmInstaller.FontNative' -as [type])) {
      Add-Type -Namespace 'HmInstaller' -Name 'FontNative' -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("gdi32.dll", SetLastError = true, CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
public static extern int AddFontResourceW(string lpszFilename);
'@
    }
    return ([HmInstaller.FontNative]::AddFontResourceW($FontPath) -gt 0)
  } catch {
    return $false
  }
}

function Send-FontChangeBroadcast {
  try {
    if (-not ('HmInstaller.NativeMethods' -as [type])) {
      Add-Type -Namespace 'HmInstaller' -Name 'NativeMethods' -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll", SetLastError = true, CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
public static extern System.IntPtr SendMessageTimeout(
  System.IntPtr hWnd,
  uint Msg,
  System.UIntPtr wParam,
  string lParam,
  uint fuFlags,
  uint uTimeout,
  out System.UIntPtr lpdwResult
);
'@
    }
    $result = [System.UIntPtr]::Zero
    $null = [HmInstaller.NativeMethods]::SendMessageTimeout(
      [System.IntPtr]0xffff,
      0x001D,
      [System.UIntPtr]::Zero,
      [NullString]::Value,
      0x0002,
      5000,
      [ref]$result
    )
  } catch {
    # Best-effort WM_FONTCHANGE broadcast; per-user font registry values are already persisted
  }
}

function Ensure-UserAndSessionPath {
  param([Parameter(Mandatory)][string]$BinDir)

  $addedToUserPath = $false
  $envKey = $null
  try {
    $envKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
    if ($null -eq $envKey) {
      $envKey = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
    }
    $rawObj = $envKey.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    $userPathRaw = if ($null -ne $rawObj) { [string]$rawObj } else { '' }
    $valueKind = [Microsoft.Win32.RegistryValueKind]::ExpandString
    if ($null -ne $rawObj) {
      $existingKind = $envKey.GetValueKind('Path')
      if ($existingKind -eq [Microsoft.Win32.RegistryValueKind]::String -or
          $existingKind -eq [Microsoft.Win32.RegistryValueKind]::ExpandString) {
        $valueKind = $existingKind
      }
    }
    $expandUserPath = ($valueKind -eq [Microsoft.Win32.RegistryValueKind]::ExpandString)

    if (-not (Test-PathContainsDir -PathEnvValue $userPathRaw -TargetDir $BinDir -ExpandEnvVars:$expandUserPath)) {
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
      $envKey.SetValue('Path', $newUserPath, $valueKind)
      $addedToUserPath = $true
    }
  } finally {
    if ($null -ne $envKey) {
      $envKey.Dispose()
    }
  }

  if ($addedToUserPath) {
    Send-EnvironmentSettingChange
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

function Test-ReportedVersionMatches {
  param(
    [Parameter(Mandatory)][string]$ReportedOutput,
    [AllowNull()][AllowEmptyString()][string]$ExpectedVersion
  )
  $reportedTrimmed = $ReportedOutput.Trim()
  if ([string]::IsNullOrWhiteSpace($reportedTrimmed)) {
    return $false
  }
  if ([string]::IsNullOrWhiteSpace($ExpectedVersion) -or [string]::Equals($ExpectedVersion, 'unknown', [System.StringComparison]::OrdinalIgnoreCase)) {
    return $true
  }
  $expectedClean = $ExpectedVersion.Trim().TrimStart('v', 'V')
  $escaped = [regex]::Escape($expectedClean)
  return ($reportedTrimmed -imatch "(^|\s)v?$escaped(\s|`$)")
}

function Test-IsWslUncPath {
  param([AllowEmptyString()][string]$PathValue)
  if ([string]::IsNullOrWhiteSpace($PathValue)) { return $false }
  return ($PathValue.Trim() -imatch '^(?:(?:\\\\|//)(?:\?|\.)[\\/]UNC[\\/]|\\\\|//)wsl(?:\.localhost|\$)(?:[\\/]|$)')
}

function Format-PowerShellSingleQuotedLiteral {
  param([Parameter(Mandatory)][string]$Value)
  if ($Value -match '[\x00-\x1F\x7F-\x9F]') {
    return $null
  }
  $escaped = [regex]::Replace($Value, "['" + [char]0x2018 + [char]0x2019 + [char]0x201A + [char]0x201B + "]", '$&$&')
  return "'$escaped'"
}

function Read-SmallTextFileSafe {
  param(
    [Parameter(Mandatory)][string]$FilePath,
    [int]$MaxBytes = 16384
  )
  $fs = $null
  try {
    $fs = [System.IO.File]::Open($FilePath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
    if ($fs.Length -gt $MaxBytes) {
      return $null
    }
    $len = [int]$fs.Length
    $bytes = New-Object byte[] $len
    $read = 0
    while ($read -lt $len) {
      $n = $fs.Read($bytes, $read, $len - $read)
      if ($n -le 0) { break }
      $read += $n
    }
    for ($i = 0; $i -lt $read; $i++) {
      if ($bytes[$i] -eq 0) { return $null }
    }
    return [System.Text.Encoding]::UTF8.GetString($bytes, 0, $read)
  } catch {
    return $null
  } finally {
    if ($null -ne $fs) { try { $fs.Dispose() } catch { } }
  }
}

function Get-NormalizedWslTargetKey {
  param([Parameter(Mandatory)][string]$RawPath)
  $slash = $RawPath.Replace('/', '\').TrimEnd('\')
  if ($slash -imatch '^(\\\\(?:[?.]\\UNC\\)?wsl(?:\.localhost|\$))\\([^\\]+)(.*)$') {
    return "wsl:$($Matches[1].ToLowerInvariant())\$($Matches[2].ToLowerInvariant())$($Matches[3])"
  }
  return "wsl:$slash"
}

function Get-VerifiedGlobalNpmPackageInfo {
  param([string]$InstallDir)
  if ([string]::IsNullOrWhiteSpace($InstallDir)) { return $null }
  $pkgBase = [System.IO.Path]::GetFileName($InstallDir)
  $nmDir = Split-Path -Parent $InstallDir
  if ([string]::IsNullOrWhiteSpace($nmDir)) { return $null }
  $nmBase = [System.IO.Path]::GetFileName($nmDir)
  if (-not [string]::Equals($nmBase, 'node_modules', [System.StringComparison]::OrdinalIgnoreCase)) { return $null }
  if (-not ($pkgBase -iin @('harness-mgr', 'harness-manager'))) { return $null }
  foreach ($seg in ($InstallDir -split '[\\/]+')) {
    if ($seg -iin @('_npx', '.npx')) { return $null }
  }
  $npmPrefix = Split-Path -Parent $nmDir
  if ([string]::IsNullOrWhiteSpace($npmPrefix)) { return $null }
  foreach ($marker in @('package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb', '.git')) {
    $markerInfo = Get-PathEntryInfo -Path (Join-Path $npmPrefix $marker)
    if ($markerInfo.Exists) { return $null }
  }
  $pkgJsonPath = Join-Path $InstallDir 'package.json'
  $pkgInfo = Get-PathEntryInfo -Path $pkgJsonPath
  if (-not $pkgInfo.Exists -or $pkgInfo.IsDirectory -or $pkgInfo.IsReparsePoint) { return $null }
  $pkgRaw = Read-SmallTextFileSafe -FilePath $pkgJsonPath -MaxBytes 65536
  if ([string]::IsNullOrEmpty($pkgRaw)) { return $null }
  try {
    $parsedPkg = $pkgRaw | ConvertFrom-Json
    $pkgName = ([string](Get-JsonPropertyValue -Object $parsedPkg -Name 'name')).Trim()
    if (-not [string]::Equals($pkgName, $pkgBase, [System.StringComparison]::OrdinalIgnoreCase)) { return $null }
    if (-not ($pkgName -cin @('harness-mgr', 'harness-manager'))) { return $null }
    return [pscustomobject]@{
      Prefix      = $npmPrefix
      PackageName = $pkgName
    }
  } catch {
    return $null
  }
}

function Get-InferredHmInstallDir {
  param([string]$EntryPath)
  if ([string]::IsNullOrWhiteSpace($EntryPath)) { return $null }
  try {
    $full = [System.IO.Path]::GetFullPath($EntryPath)
    $fileName = [System.IO.Path]::GetFileName($full).ToLowerInvariant()
    $parent = Split-Path -Parent $full
    if ([string]::IsNullOrWhiteSpace($parent)) { return $null }
    $parentName = [System.IO.Path]::GetFileName($parent).ToLowerInvariant()
    if (($fileName -in @('hm.js', 'hm.mjs', 'hm.cjs', 'hm', 'harness-mgr')) -and $parentName -eq 'bin') {
      return (Split-Path -Parent $parent)
    }
  } catch { }
  return $null
}

function Resolve-HmCandidateTarget {
  param(
    [Parameter(Mandatory)][string]$CandidatePath,
    [Parameter(Mandatory)][string]$DirNorm
  )
  $fileName = [System.IO.Path]::GetFileName($CandidatePath)
  $fileNameLower = $fileName.ToLowerInvariant()
  $rawText = Read-SmallTextFileSafe -FilePath $CandidatePath -MaxBytes 16384
  $entryPath = $null
  $installDir = $null
  $shimKind = 'unknown'
  $ownedFiles = New-Object 'System.Collections.Generic.List[string]'

  # 1. Windows install.ps1 shim (`hm.cmd` or owned legacy `hm.ps1` + sibling `hm-shim.json`)
  if (-not [string]::IsNullOrEmpty($rawText) -and ($fileNameLower -eq 'hm.cmd' -or $fileNameLower -eq 'hm.ps1')) {
    $mentionsHmShim = ($rawText -imatch '(?m)^\s*(::|#)\s*harness-(mgr|manager)-shim\s*$') -or
      ($rawText -imatch '%~dp0hm-shim\.(mjs|ps1)') -or
      ($rawText -imatch "Join-Path\s+\`$PSScriptRoot\s+'hm-shim\.json'")
    if ($mentionsHmShim) {
      $shimJsonPath = Join-Path $DirNorm 'hm-shim.json'
      $shimJsonInfo = Get-PathEntryInfo -Path $shimJsonPath
      if ($shimJsonInfo.Exists -and -not $shimJsonInfo.IsDirectory -and -not $shimJsonInfo.IsReparsePoint) {
        $shimRaw = Read-SmallTextFileSafe -FilePath $shimJsonPath -MaxBytes 8192
        if (-not [string]::IsNullOrEmpty($shimRaw)) {
          try {
            $parsed = $shimRaw | ConvertFrom-Json
            $entryProp = Get-JsonPropertyValue -Object $parsed -Name 'entry'
            $ownerProp = Get-JsonPropertyValue -Object $parsed -Name 'managedBy'
            if (-not [string]::IsNullOrWhiteSpace([string]$entryProp)) {
              $entryStr = ([string]$entryProp).Trim()
              if (Test-IsWslUncPath -PathValue $entryStr) {
                $entryPath = $entryStr
              } else {
                if (-not [System.IO.Path]::IsPathRooted($entryStr)) {
                  $entryStr = Join-Path $DirNorm $entryStr
                }
                $entryPath = Normalize-WindowsPath -PathValue $entryStr -ExpandEnvVars:$false
                $installDir = Get-InferredHmInstallDir -EntryPath $entryPath
              }
              if ($Script:AcceptedShimMarkerOwners -contains ([string]$ownerProp).Trim() -or ($rawText -imatch '%~dp0hm-shim\.(mjs|ps1)')) {
                $shimKind = 'hm-installer-shim'
                # Verify launcher itself and all hm-shim.* referencing launchers are owned before suggesting cleanup;
                # bound every sibling read to 16 KiB so oversized unrelated files are never loaded into memory.
                $launcherInfo = Get-PathEntryInfo -Path $CandidatePath
                $launcherOwned = $launcherInfo.Exists -and -not $launcherInfo.IsDirectory -and -not $launcherInfo.IsReparsePoint -and (Test-OwnedShimFile -FileName $fileName -FilePath $CandidatePath)
                $hasUnownedDependent = -not $launcherOwned
                if (-not $hasUnownedDependent) {
                  foreach ($lName in @('hm.cmd', 'hm.ps1')) {
                    $lPath = Join-Path $DirNorm $lName
                    $lInfo = Get-PathEntryInfo -Path $lPath
                    if (-not $lInfo.Exists) { continue }
                    # Fail closed if an existing sibling launcher is a symlink/reparse point, directory, or unreadable/oversized
                    if ($lInfo.IsDirectory -or $lInfo.IsReparsePoint) {
                      $hasUnownedDependent = $true
                      break
                    }
                    $lRaw = Read-SmallTextFileSafe -FilePath $lPath -MaxBytes 16384
                    if ($null -eq $lRaw) {
                      $hasUnownedDependent = $true
                      break
                    }
                    if (($lRaw -imatch 'hm-shim\.(json|mjs|ps1)') -and -not (Test-OwnedShimFile -FileName $lName -FilePath $lPath)) {
                      $hasUnownedDependent = $true
                      break
                    }
                  }
                }
                if (-not $hasUnownedDependent) {
                  foreach ($sf in @('hm.cmd', 'hm-shim.json', 'hm-shim.mjs', 'hm-shim.ps1', 'hm.ps1')) {
                    $sfPath = Join-Path $DirNorm $sf
                    $sfInfo = Get-PathEntryInfo -Path $sfPath
                    if ($sfInfo.Exists -and -not $sfInfo.IsDirectory -and -not $sfInfo.IsReparsePoint) {
                      $sfText = Read-SmallTextFileSafe -FilePath $sfPath -MaxBytes 16384
                      if (-not [string]::IsNullOrEmpty($sfText) -and (Test-OwnedShimFile -FileName $sf -FilePath $sfPath)) {
                        $ownedFiles.Add($sfPath)
                      }
                    }
                  }
                }
              }
            }
          } catch { }
        }
      }
    }
  }

  # 2. npm / pnpm / yarn shim (.cmd, .ps1, or extensionless sh)
  if ([string]::IsNullOrWhiteSpace($entryPath) -and -not [string]::IsNullOrEmpty($rawText)) {
    $npmMatch = $null
    if ($rawText -imatch '"%(?:~dp0|dp0%)([\\/][^"\r\n%<>|&^]+?\.(?:m?js|cjs))"') {
      $npmMatch = $Matches[1]
    } elseif ($rawText -imatch '"(?:\$basedir|\$PSScriptRoot|\$\{basedir\})([\\/][^"\r\n]+?\.(?:m?js|cjs))"') {
      $npmMatch = $Matches[1]
    }
    if (-not [string]::IsNullOrWhiteSpace($npmMatch)) {
      $rel = $npmMatch.TrimStart('\', '/')
      $entryPath = Normalize-WindowsPath -PathValue (Join-Path $DirNorm $rel) -ExpandEnvVars:$false
      $installDir = Get-InferredHmInstallDir -EntryPath $entryPath
      $shimKind = 'npm'
    }
  }

  # 3. Direct physical target (e.g. symlink to bin\hm.js)
  $physCand = Resolve-PhysicalPathSafe -Path $CandidatePath
  $resolvedCand = if (-not [string]::IsNullOrWhiteSpace($physCand)) { Normalize-WindowsPath -PathValue $physCand -ExpandEnvVars:$false } else { Normalize-WindowsPath -PathValue $CandidatePath -ExpandEnvVars:$false }
  if ([string]::IsNullOrWhiteSpace($installDir)) {
    $inferredPhys = Get-InferredHmInstallDir -EntryPath $resolvedCand
    if (-not [string]::IsNullOrWhiteSpace($inferredPhys)) {
      $entryPath = $resolvedCand
      $installDir = $inferredPhys
    }
  }

  $canonicalInstallDir = $null
  if (-not [string]::IsNullOrWhiteSpace($installDir) -and -not (Test-IsWslUncPath -PathValue $installDir)) {
    $physDir = Resolve-PhysicalPathSafe -Path $installDir
    $canonicalInstallDir = if (-not [string]::IsNullOrWhiteSpace($physDir)) { Normalize-WindowsPath -PathValue $physDir -ExpandEnvVars:$false } else { Normalize-WindowsPath -PathValue $installDir -ExpandEnvVars:$false }
  }

  $installType = 'manual'
  $verifiedGlobalNpm = $null
  if (-not [string]::IsNullOrWhiteSpace($canonicalInstallDir)) {
    if (Test-Path -LiteralPath (Join-Path $canonicalInstallDir '.git')) {
      $installType = 'git'
    } elseif (Test-Path -LiteralPath (Join-Path $canonicalInstallDir $Script:ReleaseMarkerFileName) -PathType Leaf) {
      $installType = 'release'
    } else {
      $verifiedGlobalNpm = Get-VerifiedGlobalNpmPackageInfo -InstallDir $canonicalInstallDir
      if ($null -ne $verifiedGlobalNpm) {
        $installType = 'npm'
      } elseif ($shimKind -eq 'hm-installer-shim') {
        $installType = 'release'
      }
    }
  } elseif ($shimKind -eq 'hm-installer-shim') {
    $installType = 'release'
  }

  $targetKey = if (-not [string]::IsNullOrWhiteSpace($canonicalInstallDir)) {
    "dir:$canonicalInstallDir"
  } elseif (-not [string]::IsNullOrWhiteSpace($entryPath) -and (Test-IsWslUncPath -PathValue $entryPath)) {
    Get-NormalizedWslTargetKey -RawPath $entryPath
  } else {
    "bin:$resolvedCand"
  }

  $cleanupCommand = $null
  if ($installType -eq 'npm' -and $null -ne $verifiedGlobalNpm) {
    $qPrefix = Format-PowerShellSingleQuotedLiteral -Value $verifiedGlobalNpm.Prefix
    if (-not [string]::IsNullOrWhiteSpace($qPrefix)) {
      $cleanupCommand = "npm uninstall -g --prefix $qPrefix $($verifiedGlobalNpm.PackageName)"
    }
  } elseif ($shimKind -eq 'hm-installer-shim' -and $ownedFiles.Count -gt 0) {
    $quoted = @($ownedFiles | ForEach-Object { Format-PowerShellSingleQuotedLiteral -Value $_ } | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
    if ($quoted.Count -eq $ownedFiles.Count) {
      $cleanupCommand = "Remove-Item -Force -LiteralPath $($quoted -join ', ')"
    }
  }

  return [pscustomobject]@{
    Path           = $CandidatePath
    InstallType    = $installType
    InstallDir     = $canonicalInstallDir
    ShimKind       = $shimKind
    TargetKey      = $targetKey
    CleanupCommand = $cleanupCommand
  }
}

function Find-ShadowingHmCommands {
  param(
    [Parameter(Mandatory)][string]$BinDir,
    [string]$AppDir = ''
  )

  $binNorm = Normalize-WindowsPath -PathValue $BinDir
  $targetAppKey = $null
  if (-not [string]::IsNullOrWhiteSpace($AppDir)) {
    $physApp = Resolve-PhysicalPathSafe -Path $AppDir
    $normApp = if (-not [string]::IsNullOrWhiteSpace($physApp)) { Normalize-WindowsPath -PathValue $physApp -ExpandEnvVars:$false } else { Normalize-WindowsPath -PathValue $AppDir -ExpandEnvVars:$false }
    if (-not [string]::IsNullOrWhiteSpace($normApp)) {
      $targetAppKey = "dir:$normApp"
    }
  }

  $pathextList = New-Object 'System.Collections.Generic.List[string]'
  $pathextSeen = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
  if (-not [string]::IsNullOrWhiteSpace($env:PATHEXT)) {
    foreach ($rawExt in ($env:PATHEXT -split ';')) {
      $ext = $rawExt.Trim()
      if ([string]::IsNullOrWhiteSpace($ext)) { continue }
      if (-not $ext.StartsWith('.')) { $ext = ".$ext" }
      if ($pathextSeen.Add($ext)) {
        $pathextList.Add($ext)
      }
    }
  }
  if ($pathextList.Count -eq 0) {
    foreach ($defaultExt in @('.com', '.exe', '.bat', '.cmd')) {
      if ($pathextSeen.Add($defaultExt)) {
        $pathextList.Add($defaultExt)
      }
    }
  }

  $extList = New-Object 'System.Collections.Generic.List[string]'
  $extSeen = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
  foreach ($ext in $pathextList) {
    if ($extSeen.Add($ext)) { $extList.Add($ext) }
  }
  foreach ($baseExt in @('.com', '.exe', '.bat', '.cmd', '.ps1')) {
    if ($extSeen.Add($baseExt)) { $extList.Add($baseExt) }
  }

  # In the same directory as hm.cmd, only .ps1 (PowerShell precedence) and PATHEXT entries
  # that appear strictly before .cmd can shadow hm.cmd.
  $sameDirExts = New-Object 'System.Collections.Generic.List[string]'
  $sameDirSeen = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
  if ($sameDirSeen.Add('.ps1')) { $sameDirExts.Add('.ps1') }
  foreach ($ext in $pathextList) {
    if ([string]::Equals($ext, '.cmd', [System.StringComparison]::OrdinalIgnoreCase)) {
      break
    }
    if ($sameDirSeen.Add($ext)) {
      $sameDirExts.Add($ext)
    }
  }

  $found = New-Object 'System.Collections.Generic.List[psobject]'
  $targetSeen = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
  $wslTargetSeen = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::Ordinal)

  $machinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
  $userPathInfo = Get-UserPathRegistryInfo
  $expandUserPath = ($userPathInfo.Kind -eq [Microsoft.Win32.RegistryValueKind]::ExpandString)

  $newShellEntries = New-Object 'System.Collections.Generic.List[object]'
  if (-not [string]::IsNullOrWhiteSpace($machinePath)) {
    foreach ($seg in ($machinePath -split ';')) {
      $newShellEntries.Add([pscustomobject]@{ Raw = $seg; Expand = $true })
    }
  }
  if (-not [string]::IsNullOrWhiteSpace($userPathInfo.Value)) {
    foreach ($seg in ($userPathInfo.Value -split ';')) {
      $newShellEntries.Add([pscustomobject]@{ Raw = $seg; Expand = $expandUserPath })
    }
  }

  $sessionEntries = New-Object 'System.Collections.Generic.List[object]'
  if (-not [string]::IsNullOrWhiteSpace($env:Path)) {
    foreach ($seg in ($env:Path -split ';')) {
      $sessionEntries.Add([pscustomobject]@{ Raw = $seg; Expand = $true })
    }
  }

  foreach ($entryList in @($newShellEntries, $sessionEntries)) {
    if ($entryList.Count -eq 0) { continue }
    $dirSeen = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($entrySpec in $entryList) {
      $dirNorm = Normalize-WindowsPath -PathValue $entrySpec.Raw -ExpandEnvVars:$entrySpec.Expand
      if ([string]::IsNullOrWhiteSpace($dirNorm)) { continue }
      if (Test-IsWslUncPath -PathValue $dirNorm) { continue }
      if (-not $dirSeen.Add($dirNorm)) { continue }

      if ([string]::Equals($dirNorm, $binNorm, [System.StringComparison]::OrdinalIgnoreCase)) {
        # Within BinDir itself, only .ps1 and PATHEXT entries strictly before .cmd shadow hm.cmd
        foreach ($ext in $sameDirExts) {
          $sameDirCand = Join-Path $dirNorm "hm$ext"
          $info = Get-PathEntryInfo -Path $sameDirCand
          if ($info.Exists -and -not $info.IsDirectory) {
            $resolved = Resolve-HmCandidateTarget -CandidatePath $sameDirCand -DirNorm $dirNorm
            if (-not [string]::IsNullOrWhiteSpace($targetAppKey) -and [string]::Equals($resolved.TargetKey, $targetAppKey, [System.StringComparison]::OrdinalIgnoreCase)) {
              continue
            }
            $isNewTarget = if ($resolved.TargetKey.StartsWith('wsl:', [System.StringComparison]::Ordinal)) { $wslTargetSeen.Add($resolved.TargetKey) } else { $targetSeen.Add($resolved.TargetKey) }
            if ($isNewTarget) {
              $found.Add($resolved)
            }
          }
        }
        break
      }

      if (-not (Test-Path -LiteralPath $dirNorm -PathType Container)) { continue }
      foreach ($ext in $extList) {
        $cand = Join-Path $dirNorm "hm$ext"
        $info = Get-PathEntryInfo -Path $cand
        if ($info.Exists -and -not $info.IsDirectory) {
          $resolved = Resolve-HmCandidateTarget -CandidatePath $cand -DirNorm $dirNorm
          if (-not [string]::IsNullOrWhiteSpace($targetAppKey) -and [string]::Equals($resolved.TargetKey, $targetAppKey, [System.StringComparison]::OrdinalIgnoreCase)) {
            continue
          }
          $isNewTarget = if ($resolved.TargetKey.StartsWith('wsl:', [System.StringComparison]::Ordinal)) { $wslTargetSeen.Add($resolved.TargetKey) } else { $targetSeen.Add($resolved.TargetKey) }
          if ($isNewTarget) {
            $found.Add($resolved)
          }
        }
      }
    }
  }

  return $found.ToArray()
}

function Write-ShadowingHmWarning {
  param(
    [Parameter(Mandatory)][object[]]$ShadowingItems,
    [Parameter(Mandatory)][string]$BinDir,
    [string]$ShimPath = ''
  )
  if ($ShadowingItems.Count -eq 0) { return }
  $targetLabel = if (-not [string]::IsNullOrWhiteSpace($ShimPath)) { "the installed shim ($ShimPath)" } else { $BinDir }
  Write-Warn "Another 'hm' / 'harness-mgr' command appears earlier on PATH and may shadow ${targetLabel}:"
  foreach ($item in $ShadowingItems) {
    Write-Host "    - $($item.Path) ($($item.InstallType))" -ForegroundColor Yellow
    if (-not [string]::IsNullOrWhiteSpace($item.CleanupCommand)) {
      Write-Host "      Remove stale shim/install: $($item.CleanupCommand)" -ForegroundColor Cyan
    }
  }
  Write-Warn "Remove the shadowing installation above or move $BinDir earlier in your User PATH so 'hm' invokes the newly installed version."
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
      if ($raw -imatch '(?m)^\s*::\s*harness-(mgr|manager)-shim\s*$') { return $true }
      # Strict legacy fallback: only accept the exact minimal wrapper generated by earlier
      # Harness Manager installers so unrelated or user-customized hm.cmd files are never overwritten.
      $lines = @($raw -split "\r?\n" | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' })
      if ($lines.Count -lt 2 -or $lines.Count -gt 10) { return $false }
      if (-not [string]::Equals($lines[0], '@echo off', [System.StringComparison]::OrdinalIgnoreCase)) { return $false }
      $hasLegacyInvocation = $false
      foreach ($line in $lines) {
        if ($line -imatch '^@echo off$' -or
            $line -imatch '^setlocal(\s+DisableDelayedExpansion)?$' -or
            $line -imatch '^if\s+exist\s+"[^"]+"\s+goto\s+:hm_direct$' -or
            $line -imatch '^:hm_direct$' -or
            $line -imatch '^exit\s+/b\s+%ERRORLEVEL%$' -or
            $line -imatch '^(::|REM\b)') {
          continue
        }
        if ($line -imatch '^("[^"]+"|node(\.exe)?)\s+"%~dp0hm-shim\.mjs"\s+%\*$' -or
            $line -imatch '^"%SystemRoot%\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe"\s+-NoProfile\s+-NonInteractive\s+-ExecutionPolicy\s+Bypass\s+-File\s+"%~dp0(hm-shim|hm)\.ps1"\s+%\*$' -or
            $line -imatch '^("[^"]*node(\.exe)?"|node(\.exe)?)\s+"[^"]*harness-(mgr|manager)([\\/]app)?[\\/]bin[\\/]hm\.js"\s+%\*$') {
          $hasLegacyInvocation = $true
          continue
        }
        return $false
      }
      return $hasLegacyInvocation
    }
    'hm.ps1' {
      # Only treat an hm.ps1 carrying our exact ownership marker as installer-owned (for safe cleanup).
      return ($raw -imatch '(?m)^\s*#\s*harness-(mgr|manager)-shim\s*$')
    }
    'hm-shim.json' {
      try {
        $obj = $raw | ConvertFrom-Json
        if ($null -eq $obj) { return $false }
        $managedByProp = $obj.PSObject.Properties['managedBy']
        if ($null -ne $managedByProp) {
          $candidateOwner = [string]$managedByProp.Value
          foreach ($allowedOwner in $Script:AcceptedShimMarkerOwners) {
            if ([string]::Equals($candidateOwner, $allowedOwner, [System.StringComparison]::Ordinal)) {
              return $true
            }
          }
        }
        # Strict legacy schema: must contain exclusively 'node' and 'entry' pointing to harness-mgr or harness-manager
        $propNames = @($obj.PSObject.Properties | ForEach-Object { $_.Name })
        if ($propNames.Count -ne 2) { return $false }
        $nodeProp = $obj.PSObject.Properties['node']
        $entryProp = $obj.PSObject.Properties['entry']
        if ($null -eq $nodeProp -or $null -eq $entryProp) { return $false }
        $nodeVal = [string]$nodeProp.Value
        $entryVal = [string]$entryProp.Value
        if ([string]::IsNullOrWhiteSpace($nodeVal) -or ($nodeVal -inotmatch '(^|[\\/])node(\.exe)?$')) {
          return $false
        }
        if ([string]::IsNullOrWhiteSpace($entryVal) -or -not [System.IO.Path]::IsPathRooted($entryVal)) {
          return $false
        }
        if ($entryVal -inotmatch '[\\/]bin[\\/]hm\.js$') {
          return $false
        }
        if ($entryVal -imatch '[\\/]harness-(mgr|manager)([\\/][^\\/]+)?[\\/]bin[\\/]hm\.js$') {
          return $true
        }
        $binParent = Split-Path -Parent $entryVal
        $appRoot = if (-not [string]::IsNullOrWhiteSpace($binParent)) { Split-Path -Parent $binParent } else { $null }
        if (-not [string]::IsNullOrWhiteSpace($appRoot) -and $null -ne (Read-HarnessManagerPackage -DirectoryPath $appRoot)) {
          return $true
        }
        return $false
      } catch {
        return $false
      }
    }
    'hm-shim.mjs' {
      if ($raw -imatch '(?m)^\s*//\s*harness-(mgr|manager)-shim\s*$') { return $true }
      $lines = @($raw -split "\r?\n" | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' })
      if ($lines.Count -le 15 -and
          ($raw -match "new URL\('\./hm-shim\.json',\s*import\.meta\.url\)") -and
          ($raw -match 'hm-shim: missing entry path in hm-shim\.json') -and
          ($raw -match 'await import\(pathToFileURL\(config\.entry\)\.href\);')) {
        return $true
      }
      return $false
    }
    'hm-shim.ps1' {
      if ($raw -imatch '(?m)^\s*#\s*harness-(mgr|manager)-shim\s*$') { return $true }
      if (($raw -match 'Join-Path \$PSScriptRoot ''hm-shim\.json''') -and ($raw -match 'hm-shim: invalid hm-shim\.json configuration\.')) { return $true }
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

  $binReparse = Find-ReparsePointInPath -Path $BinDir
  if ($binReparse.Error) {
    $conflicts.Add("Cannot inspect shim directory '$BinDir': $($binReparse.Error)")
    return [pscustomobject]@{
      State     = 'Error'
      Ready     = $false
      Conflicts = @($conflicts)
      Message   = ($conflicts -join '; ')
    }
  }
  if ($binReparse.Found) {
    $msg = if (Test-SamePath -PathA $binReparse.Path -PathB $BinDir) {
      "Refusing to use symlink/junction/reparse point as shim directory: $BinDir"
    } else {
      "Refusing to use shim directory '$BinDir' because parent path '$($binReparse.Path)' is a symlink/junction/reparse point."
    }
    $conflicts.Add($msg)
    return [pscustomobject]@{
      State     = 'ReparsePointConflict'
      Ready     = $false
      Conflicts = @($conflicts)
      Message   = ($conflicts -join '; ')
    }
  }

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

function Get-ShimMarkerOwnerForVersion {
  param([AllowEmptyString()][string]$Version)
  if (-not [string]::IsNullOrWhiteSpace($Version) -and ($Version.Trim() -match '^[vV]?(\d+)\.(\d+)\.(\d+)')) {
    $major = [int]$Matches[1]
    $minor = [int]$Matches[2]
    if ($major -lt 2 -or ($major -eq 2 -and $minor -lt 7)) {
      return 'harness-manager-shim'
    }
  }
  return $Script:ShimMarkerOwner
}

function Write-HmCmdShim {
  param(
    [Parameter(Mandatory)][string]$BinDir,
    [Parameter(Mandatory)][string]$AppDir,
    [Parameter(Mandatory)][string]$NodePath,
    [AllowEmptyString()][string]$AppVersion = ''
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

  $resolvedAppVersion = $AppVersion
  if ([string]::IsNullOrWhiteSpace($resolvedAppVersion)) {
    $pkgMeta = Read-HarnessManagerPackage -DirectoryPath $AppDir
    if ($null -ne $pkgMeta -and -not [string]::IsNullOrWhiteSpace($pkgMeta.Version)) {
      $resolvedAppVersion = $pkgMeta.Version
    }
  }
  $activeShimOwner = Get-ShimMarkerOwnerForVersion -Version $resolvedAppVersion

  $shimConfigJson = ([ordered]@{
      managedBy = $activeShimOwner
      node      = $resolvedNodePath
      entry     = $hmEntry
    } | ConvertTo-Json -Depth 2)
  Write-OwnedShimFileAtomic -BinDir $BinDir -FileName 'hm-shim.json' -Content "$shimConfigJson`n" -Encoding $utf8NoBom

  $mjsShimContent = @(
    "// $activeShimOwner"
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

  # Write the PowerShell helper under the non-shadowing name hm-shim.ps1 (NOT hm.ps1)
  # so bare `hm` stays usable under Restricted/AllSigned PowerShell execution policies.
  $ps1ShimContent = @(
    "# $activeShimOwner"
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
    "    if ([string]`$verOut -match '^v?([0-9]{1,9}\.[0-9]{1,9}\.[0-9]{1,9})$') {"
    "      return ([version]`$Matches[1] -ge [version]'$($Script:MinNodeVersion)')"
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
    "  [Console]::Error.WriteLine('hm-shim: Node.js (>= $($Script:MinNodeVersion)) was not found. Re-run the Harness Manager installer or install Node.js LTS.')"
    '  exit 1'
    '}'
    ''
    "`$ErrorActionPreference = 'Continue'"
    '& $nodeExe $entryPath @args'
    'exit $(if (Test-Path Variable:LASTEXITCODE) { [int]$LASTEXITCODE } else { 0 })'
  ) -join "`r`n"
  Write-OwnedShimFileAtomic -BinDir $BinDir -FileName 'hm-shim.ps1' -Content "$ps1ShimContent`r`n" -Encoding $ascii

  $shimCmdPath = Join-Path $BinDir 'hm.cmd'

  # Hardened cmd.exe shim (DisableDelayedExpansion, direct node invocation with no call/extra shell layer,
  # and ExecutionPolicy Bypass fallback to non-shadowing hm-shim.ps1 if node.exe was moved or non-ASCII).
  $canInvokeNodeDirectly = ($resolvedNodePath -match '^[\x20-\x7E]+$') -and ($resolvedNodePath -notmatch $Script:DangerousCmdCharsPattern)
  if ($canInvokeNodeDirectly) {
    $shimContent = @(
      '@echo off'
      ":: $activeShimOwner"
      'setlocal DisableDelayedExpansion'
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
      ":: $activeShimOwner"
      'setlocal DisableDelayedExpansion'
      '"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0hm-shim.ps1" %*'
      'exit /b %ERRORLEVEL%'
    ) -join "`r`n"
  }
  Write-OwnedShimFileAtomic -BinDir $BinDir -FileName 'hm.cmd' -Content "$shimContent`r`n" -Encoding $ascii

  # If an installer-owned hm.ps1 (with exact # harness-manager-shim marker) exists from a prior
  # revision, remove it cleanly so it does not shadow hm.cmd under Restricted/AllSigned policies.
  $ownedHmPs1Path = Join-Path $BinDir 'hm.ps1'
  $ownedHmPs1Info = Get-PathEntryInfo -Path $ownedHmPs1Path
  if ($ownedHmPs1Info.Exists -and -not $ownedHmPs1Info.IsDirectory -and -not $ownedHmPs1Info.IsReparsePoint -and (Test-OwnedShimFile -FileName 'hm.ps1' -FilePath $ownedHmPs1Path)) {
    try { [System.IO.File]::Delete($ownedHmPs1Path) } catch { }
  }

  return $shimCmdPath
}

function Get-JsonPropertyValue {
  param(
    [AllowNull()]$Object,
    [Parameter(Mandatory)][string]$Name
  )
  if ($null -eq $Object) {
    return $null
  }
  $prop = $Object.PSObject.Properties[$Name]
  if ($null -eq $prop) {
    return $null
  }
  return $prop.Value
}

function Remove-JsonComments {
  param([AllowEmptyString()][string]$Text)
  if ([string]::IsNullOrEmpty($Text)) {
    return ''
  }
  $clean = $Text -replace '^\uFEFF', ''
  $len = $clean.Length
  $sb = New-Object 'System.Text.StringBuilder' ($len)
  $inString = $false
  $escaped = $false
  $i = 0

  while ($i -lt $len) {
    $ch = $clean[$i]
    if ($inString) {
      [void]$sb.Append($ch)
      if ($escaped) {
        $escaped = $false
      } elseif ($ch -eq '\') {
        $escaped = $true
      } elseif ($ch -eq '"') {
        $inString = $false
      }
      $i++
      continue
    }

    if ($ch -eq '"') {
      $inString = $true
      [void]$sb.Append($ch)
      $i++
      continue
    }

    if ($ch -eq '/' -and ($i + 1) -lt $len) {
      $next = $clean[$i + 1]
      if ($next -eq '/') {
        $i += 2
        while ($i -lt $len -and $clean[$i] -ne "`n" -and $clean[$i] -ne "`r") {
          $i++
        }
        continue
      }
      if ($next -eq '*') {
        $i += 2
        while (($i + 1) -lt $len -and -not ($clean[$i] -eq '*' -and $clean[$i + 1] -eq '/')) {
          $i++
        }
        if (($i + 1) -lt $len) {
          $i += 2
        } else {
          $i = $len
        }
        continue
      }
    }

    [void]$sb.Append($ch)
    $i++
  }

  # Remove trailing commas before '}' or ']' outside strings (Windows Terminal JSONC)
  $noComments = $sb.ToString()
  $out = New-Object 'System.Text.StringBuilder' ($noComments.Length)
  $inString = $false
  $escaped = $false
  $nLen = $noComments.Length
  for ($j = 0; $j -lt $nLen; $j++) {
    $c = $noComments[$j]
    if ($inString) {
      [void]$out.Append($c)
      if ($escaped) {
        $escaped = $false
      } elseif ($c -eq '\') {
        $escaped = $true
      } elseif ($c -eq '"') {
        $inString = $false
      }
      continue
    }
    if ($c -eq '"') {
      $inString = $true
      [void]$out.Append($c)
      continue
    }
    if ($c -eq ',') {
      $k = $j + 1
      while ($k -lt $nLen -and [char]::IsWhiteSpace($noComments[$k])) {
        $k++
      }
      if ($k -lt $nLen -and ($noComments[$k] -eq '}' -or $noComments[$k] -eq ']')) {
        continue
      }
    }
    [void]$out.Append($c)
  }
  return $out.ToString()
}

function Get-WindowsTerminalSettingsFiles {
  $candidates = New-Object 'System.Collections.Generic.List[string]'
  $localAppData = [Environment]::GetEnvironmentVariable('LOCALAPPDATA')
  if ([string]::IsNullOrWhiteSpace($localAppData)) {
    return @()
  }

  $pkgRoot = Join-Path $localAppData 'Packages'
  if (Test-Path -LiteralPath $pkgRoot -PathType Container) {
    try {
      foreach ($dir in @(Get-ChildItem -LiteralPath $pkgRoot -Directory -ErrorAction SilentlyContinue)) {
        if ($dir.Name -imatch '^Microsoft\.WindowsTerminal') {
          $settingsPath = Join-Path $dir.FullName 'LocalState\settings.json'
          if (Test-Path -LiteralPath $settingsPath -PathType Leaf) {
            $candidates.Add($settingsPath)
          }
        }
      }
    } catch {
      # Ignore unreadable Packages directories
    }
  }

  $unpackaged = Join-Path $localAppData 'Microsoft\Windows Terminal\settings.json'
  if (Test-Path -LiteralPath $unpackaged -PathType Leaf) {
    $candidates.Add($unpackaged)
  }

  return @($candidates)
}

function Get-WindowsTerminalFontInfo {
  $files = @(Get-WindowsTerminalSettingsFiles)
  $firstParsed = $null

  foreach ($file in $files) {
    try {
      $raw = Get-Content -LiteralPath $file -Raw -Encoding UTF8
      $parsed = (Remove-JsonComments -Text $raw) | ConvertFrom-Json
      if ($null -eq $parsed) {
        continue
      }

      $profilesObj = Get-JsonPropertyValue -Object $parsed -Name 'profiles'
      $defaultFace = $null
      $profileList = @()

      if ($profilesObj -is [System.Array]) {
        $profileList = @($profilesObj)
      } elseif ($null -ne $profilesObj) {
        $defaultsObj = Get-JsonPropertyValue -Object $profilesObj -Name 'defaults'
        $defaultsFontObj = Get-JsonPropertyValue -Object $defaultsObj -Name 'font'
        $rawDefaultFace = Get-JsonPropertyValue -Object $defaultsFontObj -Name 'face'
        if (-not [string]::IsNullOrWhiteSpace([string]$rawDefaultFace)) {
          $defaultFace = ([string]$rawDefaultFace).Trim()
        }
        $rawList = Get-JsonPropertyValue -Object $profilesObj -Name 'list'
        if ($null -ne $rawList) {
          $profileList = @($rawList)
        }
      }

      $defaultGuidRaw = Get-JsonPropertyValue -Object $parsed -Name 'defaultProfile'
      $defaultGuid = if ($null -ne $defaultGuidRaw) { ([string]$defaultGuidRaw).Trim() } else { '' }

      $defaultProfileFace = $null
      $anyProfileNerdFace = $null
      foreach ($prof in $profileList) {
        if ($null -eq $prof) { continue }
        $profFont = Get-JsonPropertyValue -Object $prof -Name 'font'
        $profFaceRaw = Get-JsonPropertyValue -Object $profFont -Name 'face'
        $profFace = if ($null -ne $profFaceRaw -and -not [string]::IsNullOrWhiteSpace([string]$profFaceRaw)) {
          ([string]$profFaceRaw).Trim()
        } else {
          $null
        }

        if (-not [string]::IsNullOrWhiteSpace($defaultGuid)) {
          $profGuidRaw = Get-JsonPropertyValue -Object $prof -Name 'guid'
          $profGuid = if ($null -ne $profGuidRaw) { ([string]$profGuidRaw).Trim() } else { '' }
          if ([string]::Equals($profGuid, $defaultGuid, [System.StringComparison]::OrdinalIgnoreCase)) {
            $defaultProfileFace = $profFace
          }
        }

        if ($null -eq $anyProfileNerdFace -and -not [string]::IsNullOrWhiteSpace($profFace) -and ($profFace -match $Script:NerdFontNamePattern)) {
          $anyProfileNerdFace = $profFace
        }
      }

      $activeFace = if (-not [string]::IsNullOrWhiteSpace($defaultProfileFace)) { $defaultProfileFace } else { $defaultFace }
      $hasNerd = (-not [string]::IsNullOrWhiteSpace($activeFace)) -and ($activeFace -match $Script:NerdFontNamePattern)

      $info = [pscustomobject]@{
        SettingsPath        = $file
        TerminalFont        = $activeFace
        DefaultFont         = $defaultFace
        TerminalHasNerdFont = $hasNerd
        AnyProfileNerdFace  = $anyProfileNerdFace
      }

      if ($hasNerd) {
        return $info
      }
      if ($null -eq $firstParsed) {
        $firstParsed = $info
      }
    } catch {
      # Ignore malformed or unreadable Windows Terminal settings.json
    }
  }

  if ($null -ne $firstParsed) {
    return $firstParsed
  }

  return [pscustomobject]@{
    SettingsPath        = $null
    TerminalFont        = $null
    DefaultFont         = $null
    TerminalHasNerdFont = $false
    AnyProfileNerdFace  = $null
  }
}

function Get-InstalledNerdFonts {
  $dirs = New-Object 'System.Collections.Generic.List[string]'
  $overrideDirs = [Environment]::GetEnvironmentVariable('HM_FONT_SEARCH_DIRS')
  if ($null -ne $overrideDirs) {
    foreach ($seg in ($overrideDirs -split ';')) {
      $trimmed = $seg.Trim()
      if (-not [string]::IsNullOrWhiteSpace($trimmed)) {
        $dirs.Add($trimmed)
      }
    }
  } else {
    $localAppData = [Environment]::GetEnvironmentVariable('LOCALAPPDATA')
    if (-not [string]::IsNullOrWhiteSpace($localAppData)) {
      $dirs.Add((Join-Path $localAppData 'Microsoft\Windows\Fonts'))
    }
    $winDir = [Environment]::GetEnvironmentVariable('WINDIR')
    if ([string]::IsNullOrWhiteSpace($winDir)) {
      $winDir = 'C:\Windows'
    }
    $dirs.Add((Join-Path $winDir 'Fonts'))
  }

  $families = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::Ordinal)
  foreach ($dir in $dirs) {
    if ([string]::IsNullOrWhiteSpace($dir) -or -not (Test-Path -LiteralPath $dir -PathType Container)) {
      continue
    }
    try {
      foreach ($file in @(Get-ChildItem -LiteralPath $dir -File -ErrorAction SilentlyContinue)) {
        if ($file.Name -imatch '\.(ttf|otf|ttc)$' -and $file.Name -match $Script:NerdFontFilePattern) {
          $family = $file.Name -ireplace '\.(ttf|otf|ttc)$', ''
          $family = $family -ireplace '[-_](?:Regular|Bold|Italic|Light|Medium|SemiBold|ExtraBold|ExtraLight|Thin|Black|Heavy).*$', ''
          $family = $family -ireplace '(?:Mono|Propo)$', ''
          if ([string]::IsNullOrWhiteSpace($family)) {
            $family = $file.Name
          }
          [void]$families.Add($family)
        }
      }
    } catch {
      # Ignore unreadable font directories
    }
  }

  $sorted = @($families | Sort-Object)
  return $sorted
}

function Get-NerdFontStatus {
  $wt = Get-WindowsTerminalFontInfo
  $installedFonts = @(Get-InstalledNerdFonts)
  $detected = ($wt.TerminalHasNerdFont -or $installedFonts.Count -gt 0)

  $hasJetBrains = $false
  foreach ($fam in $installedFonts) {
    if ($fam -imatch 'JetBrainsMono') {
      $hasJetBrains = $true
      break
    }
  }

  $reason = 'No Nerd Font detected'
  if ($wt.TerminalHasNerdFont -and $installedFonts.Count -gt 0) {
    $reason = "Windows Terminal uses `"$($wt.TerminalFont)`" ($($installedFonts[0]) installed)"
  } elseif ($wt.TerminalHasNerdFont) {
    $reason = "Windows Terminal uses `"$($wt.TerminalFont)`""
  } elseif ($installedFonts.Count -gt 0) {
    $termLabel = if (-not [string]::IsNullOrWhiteSpace($wt.TerminalFont)) { $wt.TerminalFont } else { 'default' }
    $reason = "$($installedFonts[0]) installed (terminal font: $termLabel)"
  }

  return [pscustomobject]@{
    Detected            = $detected
    TerminalFont        = $wt.TerminalFont
    TerminalHasNerdFont = $wt.TerminalHasNerdFont
    InstalledFonts      = $installedFonts
    HasJetBrainsMono    = $hasJetBrains
    SettingsPath        = $wt.SettingsPath
    Reason              = $reason
  }
}

function Confirm-NerdFontInstall {
  if ($InstallFont) {
    return $true
  }
  if ($Yes) {
    return $false
  }
  if ([Console]::IsInputRedirected) {
    return $false
  }
  $answer = Read-Host 'No Nerd Font detected. Install JetBrainsMono Nerd Font (per-user, no admin required) for rich icons? [y/N]'
  if ([string]::IsNullOrWhiteSpace($answer)) {
    return $false
  }
  return ($answer.Trim() -imatch '^(y|yes)$')
}

function Expand-NerdFontArchive {
  param(
    [Parameter(Mandatory)][string]$ZipPath,
    [Parameter(Mandatory)][string]$DestinationDir,
    [Parameter(Mandatory)][string]$StageDir,
    [Parameter(Mandatory)][string]$BackupDir
  )

  $fullFontsRoot = [System.IO.Path]::GetFullPath($DestinationDir)
  if (-not $fullFontsRoot.EndsWith('\')) {
    $fullFontsRoot = "$fullFontsRoot\"
  }

  $stagedFiles = New-Object 'System.Collections.Generic.List[object]'
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $archive = [System.IO.Compression.ZipFile]::OpenRead($ZipPath)
  try {
    if ($archive.Entries.Count -eq 0) {
      throw 'Downloaded JetBrainsMono Nerd Font archive is empty.'
    }
    if ($archive.Entries.Count -gt $Script:NerdFontMaxEntries) {
      throw 'Font archive exceeds maximum entry count.'
    }

    # Pass 1: Validate every archive entry and collect candidate .ttf/.otf font files.
    $candidates = New-Object 'System.Collections.Generic.List[object]'
    $seenFileNames = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
    $entryIdx = 0

    foreach ($entry in $archive.Entries) {
      $entryIdx++
      $rawFullName = $entry.FullName
      if ([string]::IsNullOrEmpty($rawFullName)) {
        continue
      }

      if ($rawFullName -match '[\x00-\x1F\x7F]') {
        throw "Refusing font archive entry with control characters: $rawFullName"
      }

      $normalizedRel = $rawFullName.Replace('/', '\')
      if ($normalizedRel.StartsWith('\') -or $normalizedRel.Contains(':') -or [System.IO.Path]::IsPathRooted($normalizedRel)) {
        throw "Refusing font archive entry with rooted path: $rawFullName"
      }
      foreach ($seg in ($normalizedRel -split '\\')) {
        if ($seg -eq '..') {
          throw "Refusing font archive entry with path traversal: $rawFullName"
        }
      }

      $unixMode = ([int64]$entry.ExternalAttributes -shr 16) -band 0xF000
      if ($unixMode -eq 0xA000) {
        throw "Refusing symlink entry in font archive: $rawFullName"
      }

      if ($rawFullName.EndsWith('/') -or $rawFullName.EndsWith('\') -or [string]::IsNullOrEmpty($entry.Name)) {
        continue
      }

      $fileName = [System.IO.Path]::GetFileName($normalizedRel)
      if ($fileName -inotmatch '\.(ttf|otf)$') {
        continue
      }
      if ($fileName -cnotmatch '^[A-Za-z0-9._ -]+\.(ttf|TTF|otf|OTF)$') {
        throw "Refusing font archive entry with unsupported filename: $fileName"
      }
      if ($entry.Length -eq 0) {
        continue
      }
      if (-not $seenFileNames.Add($fileName)) {
        continue
      }

      $candidates.Add([pscustomobject]@{
        EntryIndex  = $entryIdx
        Entry       = $entry
        RawFullName = $rawFullName
        FileName    = $fileName
      })
    }

    if ($candidates.Count -eq 0) {
      throw 'No .ttf or .otf font files were found in the downloaded JetBrainsMono Nerd Font archive.'
    }

    # Prefer the primary JetBrainsMono Nerd Font family (~39 MiB) when present so we do not unpack
    # all 6 bundled families (>230 MiB). Fall back to all valid font files for other archive layouts.
    $primaryCandidates = New-Object 'System.Collections.Generic.List[object]'
    foreach ($cand in $candidates) {
      if ($cand.FileName -match $Script:NerdFontPrimaryFilePattern) {
        $primaryCandidates.Add($cand)
      }
    }
    $selectedCandidates = if ($primaryCandidates.Count -gt 0) { $primaryCandidates } else { $candidates }

    # Pass 2: Extract and stage only the selected font files with strict per-file and total size limits.
    [int64]$totalBytes = 0
    $buffer = New-Object 'byte[]' 65536

    foreach ($cand in $selectedCandidates) {
      $entry = $cand.Entry
      $fileName = $cand.FileName
      $rawFullName = $cand.RawFullName
      $candIdx = $cand.EntryIndex

      if ($entry.Length -lt 0 -or $entry.Length -gt $Script:NerdFontMaxEntryBytes) {
        throw "Font archive entry exceeds size limit: $fileName"
      }
      if (($totalBytes + $entry.Length) -gt $Script:NerdFontMaxTotalBytes) {
        throw 'Font archive exceeds maximum total uncompressed size limit.'
      }

      $destPath = [System.IO.Path]::GetFullPath((Join-Path $DestinationDir $fileName))
      if (-not $destPath.StartsWith($fullFontsRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "Refusing font archive entry escaping fonts directory: $rawFullName"
      }

      $destInfo = Get-PathEntryInfo -Path $destPath
      if ($destInfo.Error) {
        throw "Cannot inspect font destination '$destPath': $($destInfo.Error)"
      }
      if ($destInfo.Exists -and ($destInfo.IsReparsePoint -or $destInfo.IsDirectory)) {
        throw "Refusing to overwrite symlink/reparse point or directory in fonts folder: $destPath"
      }

      $stageFontPath = Join-Path $StageDir "$candIdx-$fileName"
      [int64]$entryWritten = 0
      $inStream = $entry.Open()
      try {
        $outStream = [System.IO.File]::Open(
          $stageFontPath,
          [System.IO.FileMode]::CreateNew,
          [System.IO.FileAccess]::Write,
          [System.IO.FileShare]::None
        )
        try {
          while ($true) {
            $read = $inStream.Read($buffer, 0, $buffer.Length)
            if ($read -le 0) { break }
            $entryWritten += $read
            $totalBytes += $read
            if ($entryWritten -gt $Script:NerdFontMaxEntryBytes) {
              throw "Font archive entry exceeds size limit: $fileName"
            }
            if ($totalBytes -gt $Script:NerdFontMaxTotalBytes) {
              throw 'Font archive exceeds maximum total uncompressed size limit.'
            }
            $outStream.Write($buffer, 0, $read)
          }
        } finally {
          $outStream.Dispose()
        }
      } finally {
        $inStream.Dispose()
      }

      if ($entryWritten -le 0) {
        if (Test-Path -LiteralPath $stageFontPath -PathType Leaf) {
          [System.IO.File]::Delete($stageFontPath)
        }
        continue
      }

      $stagedFiles.Add([pscustomobject]@{
        FileName   = $fileName
        StagePath  = $stageFontPath
        DestPath   = $destPath
        BackupPath = (Join-Path $BackupDir "$candIdx-$fileName")
      })
    }
  } finally {
    $archive.Dispose()
  }

  if ($stagedFiles.Count -eq 0) {
    throw 'No .ttf or .otf font files were found in the downloaded JetBrainsMono Nerd Font archive.'
  }

  return $stagedFiles
}

function Install-JetBrainsMonoNerdFontFromArchive {
  Enable-Tls12

  $parsedUri = [Uri]$Script:NerdFontArchiveUrl
  if (-not [string]::Equals($parsedUri.Scheme, 'https', [System.StringComparison]::OrdinalIgnoreCase) -or
      -not [string]::Equals($parsedUri.Host, $Script:NerdFontAllowedHost, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "Refusing untrusted Nerd Font download URL: $($Script:NerdFontArchiveUrl)"
  }

  $localAppData = [Environment]::GetEnvironmentVariable('LOCALAPPDATA')
  if ([string]::IsNullOrWhiteSpace($localAppData)) {
    throw 'LOCALAPPDATA environment variable is not set; cannot install per-user fonts.'
  }

  $userFontsDir = Resolve-SafeDirectoryPath -RawPath (Join-Path $localAppData 'Microsoft\Windows\Fonts') -Label 'UserFontsDir'
  $fontsReparse = Find-ReparsePointInPath -Path $userFontsDir
  if ($fontsReparse.Error) {
    throw "Cannot inspect user fonts directory '$userFontsDir': $($fontsReparse.Error)"
  }
  if ($fontsReparse.Found) {
    throw "Refusing to install fonts into symlink/junction/reparse point path: $($fontsReparse.Path)"
  }
  $fontsDirInfo = Get-PathEntryInfo -Path $userFontsDir
  if ($fontsDirInfo.Exists -and -not $fontsDirInfo.IsDirectory) {
    throw "User fonts path exists and is not a directory: $userFontsDir"
  }
  if (-not $fontsDirInfo.Exists) {
    New-Item -ItemType Directory -Path $userFontsDir -Force | Out-Null
  }
  $fontsReparseAfter = Find-ReparsePointInPath -Path $userFontsDir
  if ($fontsReparseAfter.Found) {
    throw "Refusing to install fonts into symlink/junction/reparse point path: $($fontsReparseAfter.Path)"
  }

  $tempBase = Join-Path $localAppData 'harness-mgr'
  $tempBaseReparse = Find-ReparsePointInPath -Path $tempBase
  if ($tempBaseReparse.Found) {
    throw "Refusing to use temporary directory under symlink/junction/reparse point: $($tempBaseReparse.Path)"
  }
  if (-not (Test-Path -LiteralPath $tempBase -PathType Container)) {
    New-Item -ItemType Directory -Path $tempBase -Force | Out-Null
  }

  $nonce = [Guid]::NewGuid().ToString('N').Substring(0, 12)
  $fontWorkDir = Join-Path $tempBase ".hm-font-tmp-$nonce"
  $zipPath = Join-Path $fontWorkDir 'JetBrainsMono.zip'
  $stageFontsDir = Join-Path $fontWorkDir 'staged'
  $backupFontsDir = Join-Path $fontWorkDir 'backup'

  $publishedActions = New-Object 'System.Collections.Generic.List[object]'
  $installedFiles = New-Object 'System.Collections.Generic.List[object]'
  try {
    New-Item -ItemType Directory -Path $stageFontsDir -Force | Out-Null
    New-Item -ItemType Directory -Path $backupFontsDir -Force | Out-Null

    Write-Info "Downloading JetBrainsMono Nerd Font from $($Script:NerdFontArchiveUrl)..."
    $headers = @{ 'User-Agent' = 'harness-mgr-installer' }
    Invoke-WebRequest -Uri $Script:NerdFontArchiveUrl -OutFile $zipPath -Headers $headers -TimeoutSec 120 -UseBasicParsing

    if (-not (Test-Path -LiteralPath $zipPath -PathType Leaf) -or (Get-Item -LiteralPath $zipPath).Length -le 0) {
      throw 'Downloaded JetBrainsMono Nerd Font archive is missing or empty.'
    }

    # Phase 1: Validate the entire ZIP archive and stage selected .ttf/.otf files before modifying userFontsDir.
    $stagedFiles = @(Expand-NerdFontArchive -ZipPath $zipPath -DestinationDir $userFontsDir -StageDir $stageFontsDir -BackupDir $backupFontsDir)

    # Phase 2: Publish all validated font files into userFontsDir with rollback on failure.
    try {
      foreach ($item in $stagedFiles) {
        $destInfo = Get-PathEntryInfo -Path $item.DestPath
        if ($destInfo.Error) {
          throw "Cannot inspect font destination '$($item.DestPath)': $($destInfo.Error)"
        }
        if ($destInfo.Exists -and ($destInfo.IsReparsePoint -or $destInfo.IsDirectory)) {
          throw "Refusing to overwrite symlink/reparse point or directory in fonts folder: $($item.DestPath)"
        }

        if ($destInfo.Exists) {
          [System.IO.File]::Copy($item.DestPath, $item.BackupPath, $true)
          $overwritten = $false
          try {
            [System.IO.File]::Copy($item.StagePath, $item.DestPath, $true)
            $overwritten = $true
          } catch [System.IO.IOException] {
            # Existing installed font file may be locked by the Windows font cache; keep it and ensure registration.
          }
          if ($overwritten) {
            $publishedActions.Add([pscustomobject]@{
              DestPath   = $item.DestPath
              BackupPath = $item.BackupPath
              WasNew     = $false
            })
          }
        } else {
          [System.IO.File]::Move($item.StagePath, $item.DestPath)
          $publishedActions.Add([pscustomobject]@{
            DestPath   = $item.DestPath
            BackupPath = $null
            WasNew     = $true
          })
        }

        $installedFiles.Add($item)
      }

      # Phase 3: Persist per-user registry entries and activate fonts in the current Windows session.
      $fontsKey = $null
      try {
        $fontsKey = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Software\Microsoft\Windows NT\CurrentVersion\Fonts')
        if ($null -eq $fontsKey) {
          throw 'Failed to open HKCU:\Software\Microsoft\Windows NT\CurrentVersion\Fonts for registration.'
        }
        foreach ($item in $installedFiles) {
          $baseName = [System.IO.Path]::GetFileNameWithoutExtension($item.FileName)
          $suffix = if ($item.FileName -imatch '\.otf$') { ' (OpenType)' } else { ' (TrueType)' }
          $fontsKey.SetValue("$baseName$suffix", $item.DestPath, [Microsoft.Win32.RegistryValueKind]::String)
        }
      } finally {
        if ($null -ne $fontsKey) {
          $fontsKey.Dispose()
        }
      }
    } catch {
      # Roll back published font files if publishing or registration failed midway.
      for ($r = $publishedActions.Count - 1; $r -ge 0; $r--) {
        $act = $publishedActions[$r]
        try {
          if ($act.WasNew) {
            if (Test-Path -LiteralPath $act.DestPath -PathType Leaf) {
              [System.IO.File]::Delete($act.DestPath)
            }
          } elseif ($null -ne $act.BackupPath -and (Test-Path -LiteralPath $act.BackupPath -PathType Leaf)) {
            [System.IO.File]::Copy($act.BackupPath, $act.DestPath, $true)
          }
        } catch {
          # Best-effort rollback
        }
      }
      throw
    }

    $activatedCount = 0
    foreach ($item in $installedFiles) {
      if (Add-SessionFontResource -FontPath $item.DestPath) {
        $activatedCount++
      }
    }

    Send-FontChangeBroadcast
    return [pscustomobject]@{
      Count     = $installedFiles.Count
      Activated = ($activatedCount -gt 0)
    }
  } finally {
    if (Test-Path -LiteralPath $fontWorkDir) {
      Remove-DirectorySafe -Path $fontWorkDir -IgnoreErrors
    }
  }
}

function Install-JetBrainsMonoNerdFont {
  $winget = Get-WingetCommand
  if ($winget) {
    $wingetArgs = @(
      'install',
      '--id', $Script:NerdFontWingetId,
      '--exact',
      '--source', 'winget',
      '--scope', 'user',
      '--accept-package-agreements',
      '--accept-source-agreements'
    )
    if ($Yes) {
      $wingetArgs += @('--silent', '--disable-interactivity')
    }

    Write-Info "Installing JetBrainsMono Nerd Font ($($Script:NerdFontWingetId)) via winget (user scope)..."
    try {
      $code = Invoke-NativePassthrough -FilePath $winget.Source -Arguments $wingetArgs
      if ($code -eq 0) {
        $afterWinget = Get-NerdFontStatus
        if ($afterWinget.HasJetBrainsMono) {
          Write-Ok 'Installed JetBrainsMono Nerd Font via winget.'
          return [pscustomobject]@{
            Installed = $true
            Method    = 'winget'
            Count     = $afterWinget.InstalledFonts.Count
            Activated = $true
            Error     = $null
          }
        }
      }
      Write-Info "winget user-scope font install did not complete (exit $code); falling back to official per-user archive..."
    } catch {
      Write-Info "winget user-scope font install failed ($($_.Exception.Message)); falling back to official per-user archive..."
    }
  }

  try {
    $archiveRes = Install-JetBrainsMonoNerdFontFromArchive
    Write-Ok "Installed JetBrainsMono Nerd Font ($($archiveRes.Count) font files) into $env:LOCALAPPDATA\Microsoft\Windows\Fonts."
    if (-not $archiveRes.Activated) {
      Write-Warn 'Could not load font resources into the current Windows session automatically; sign out and back in if the font does not appear immediately.'
    }
    return [pscustomobject]@{
      Installed = $true
      Method    = 'archive'
      Count     = $archiveRes.Count
      Activated = $archiveRes.Activated
      Error     = $null
    }
  } catch {
    return [pscustomobject]@{
      Installed = $false
      Method    = 'archive'
      Count     = 0
      Activated = $false
      Error     = $_.Exception.Message
    }
  }
}

function Invoke-OptionalNerdFontStep {
  $status = Get-NerdFontStatus
  if ($InstallFont) {
    if ($status.HasJetBrainsMono) {
      Write-Ok "JetBrainsMono Nerd Font is already installed ($($status.Reason))."
      return [pscustomobject]@{
        StatusNote      = "already installed ($($status.Reason))"
        ShowTerminalTip = (-not $status.TerminalHasNerdFont)
      }
    }
    $res = Install-JetBrainsMonoNerdFont
    if ($res.Installed) {
      $refreshed = Get-NerdFontStatus
      return [pscustomobject]@{
        StatusNote      = "installed JetBrainsMono Nerd Font ($($res.Method))"
        ShowTerminalTip = (-not $refreshed.TerminalHasNerdFont)
      }
    }
    Write-Warn "Optional JetBrainsMono Nerd Font installation failed: $($res.Error)"
    Write-Warn 'Harness Manager is installed and will fall back to Unicode/ASCII icons. You can install a Nerd Font manually from: https://github.com/ryanoasis/nerd-fonts/releases'
    return [pscustomobject]@{
      StatusNote      = 'install failed (optional; hm falls back to Unicode/ASCII)'
      ShowTerminalTip = $false
    }
  }

  if ($status.Detected) {
    return [pscustomobject]@{
      StatusNote      = "detected ($($status.Reason))"
      ShowTerminalTip = $false
    }
  }

  if (Confirm-NerdFontInstall) {
    $res = Install-JetBrainsMonoNerdFont
    if ($res.Installed) {
      $refreshed = Get-NerdFontStatus
      return [pscustomobject]@{
        StatusNote      = "installed JetBrainsMono Nerd Font ($($res.Method))"
        ShowTerminalTip = (-not $refreshed.TerminalHasNerdFont)
      }
    }
    Write-Warn "Optional JetBrainsMono Nerd Font installation failed: $($res.Error)"
    Write-Warn 'Harness Manager is installed and will fall back to Unicode/ASCII icons. You can install a Nerd Font manually from: https://github.com/ryanoasis/nerd-fonts/releases'
    return [pscustomobject]@{
      StatusNote      = 'install failed (optional; hm falls back to Unicode/ASCII)'
      ShowTerminalTip = $false
    }
  }

  return [pscustomobject]@{
    StatusNote      = 'not detected (optional; hm falls back to Unicode/ASCII - pass -InstallFont to install JetBrainsMono Nerd Font)'
    ShowTerminalTip = $false
  }
}

function Remove-VerifiedLegacyAppInstall {
  param(
    [AllowEmptyString()][string]$LocalAppData,
    [Parameter(Mandatory)][string]$NewInstallDir,
    [Parameter(Mandatory)][string]$BinDir
  )
  if ([string]::IsNullOrWhiteSpace($LocalAppData)) {
    return
  }
  $legacyParent = Join-Path $LocalAppData 'harness-manager'
  $legacyAppDir = Join-Path $legacyParent 'app'
  if ((Test-SamePath -PathA $legacyAppDir -PathB $NewInstallDir) -or
      (Test-PathEqualOrAncestor -CandidateAncestor $legacyAppDir -Path $NewInstallDir) -or
      (Test-PathEqualOrAncestor -CandidateAncestor $NewInstallDir -Path $legacyAppDir)) {
    return
  }
  if ((Test-PathEqualOrAncestor -CandidateAncestor $legacyAppDir -Path $BinDir) -or
      (Test-PathEqualOrAncestor -CandidateAncestor $BinDir -Path $legacyAppDir)) {
    return
  }
  $legacyInfo = Inspect-ArchiveInstallDirectory -TargetDir $legacyAppDir
  if ($legacyInfo.State -ne 'ExistingRelease') {
    return
  }
  # Compare physical canonical paths (resolving junctions/symlinks/subst drives) and fail closed if overlapping.
  $physLegacy = Resolve-PhysicalPathSafe -Path $legacyAppDir
  $physNew = Resolve-PhysicalPathSafe -Path $NewInstallDir
  if ([string]::IsNullOrWhiteSpace($physLegacy) -or [string]::IsNullOrWhiteSpace($physNew)) {
    return
  }
  if ((Test-SamePath -PathA $physLegacy -PathB $physNew) -or
      (Test-PathEqualOrAncestor -CandidateAncestor $physLegacy -Path $physNew) -or
      (Test-PathEqualOrAncestor -CandidateAncestor $physNew -Path $physLegacy)) {
    return
  }
  Write-Info "Migrated from legacy installer-managed directory '$legacyAppDir' -> '$NewInstallDir'; cleaning up legacy app directory..."
  try {
    Remove-DirectorySafe -Path $legacyAppDir
  } catch {
    Write-Warn "Could not remove legacy directory '$legacyAppDir': $($_.Exception.Message)"
    return
  }
  try {
    $parentInfo = Get-PathEntryInfo -Path $legacyParent
    if ($parentInfo.Exists -and $parentInfo.IsDirectory -and -not $parentInfo.IsReparsePoint) {
      $remaining = @(Get-ChildItem -LiteralPath $legacyParent -Force)
      if ($remaining.Count -eq 0) {
        [System.IO.Directory]::Delete($legacyParent, $false)
      }
    }
  } catch {
    # Leave non-empty or busy legacy parent directory intact
  }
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

$usingDefaultInstallDir = -not $PSBoundParameters.ContainsKey('InstallDir')
if ($usingDefaultInstallDir -and [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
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

if (Test-PathEqualOrAncestor -CandidateAncestor $resolvedInstallDir -Path $binDir) {
  Write-Fail "InstallDir ('$resolvedInstallDir') cannot be equal to or an ancestor of the shim directory ('$binDir'). Specify a dedicated subdirectory."
  exit 1
}
if (Test-PathEqualOrAncestor -CandidateAncestor $binDir -Path $resolvedInstallDir) {
  Write-Fail "InstallDir ('$resolvedInstallDir') cannot be inside the shim directory ('$binDir'). Specify a dedicated directory outside $binDir."
  exit 1
}

$shimPath = Join-Path $binDir 'hm.cmd'
if (-not $Git) {
  try {
    if (-not $requestedTag -and -not $CheckOnly) {
      $requestedTag = Get-LatestReleaseTag
    }
    if ($requestedTag -cmatch '^v([01]\.|2\.([0-9]|1[0-6])\.)') {
      $Script:MinNodeVersion = [version]'20.0.0'
    } elseif ($requestedTag -cmatch '^v2\.') {
      $Script:MinNodeVersion = [version]'22.0.0'
    }
  } catch {
    Write-Fail $_.Exception.Message
    exit 1
  }
}
$nodeStatus = Get-NodeStatus
$gitStatus = if ($Git) { Get-GitStatus } else { $null }
$wingetCmd = Get-WingetCommand
$dirInfo = if ($Git) {
  Inspect-GitInstallDirectory -TargetDir $resolvedInstallDir -GitExe $gitStatus.Path
} else {
  Inspect-ArchiveInstallDirectory -TargetDir $resolvedInstallDir
}
$shimInfo = Inspect-ShimDirectory -BinDir $binDir
$userPathInfo = Get-UserPathRegistryInfo
$expandUserPath = ($userPathInfo.Kind -eq [Microsoft.Win32.RegistryValueKind]::ExpandString)
$inUserPath = Test-PathContainsDir -PathEnvValue $userPathInfo.Value -TargetDir $binDir -ExpandEnvVars:$expandUserPath
$shadowingHm = @(Find-ShadowingHmCommands -BinDir $binDir -AppDir $resolvedInstallDir)

if ($CheckOnly) {
  $modeLabel = if ($Git) {
    'Git checkout (-Git)'
  } elseif ($requestedTag) {
    "GitHub Release archive ($requestedTag; no git required)"
  } else {
    'GitHub Release archive (no git required). Offline check assumes v3. Use -CheckOnly -Version <tag> to check a specific release.'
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
    Write-Ok "node v$($nodeStatus.Version) (>= $($Script:MinNodeVersion)) ($($nodeStatus.Path))"
  } elseif ($nodeStatus.Found) {
    Write-Fail "node v$($nodeStatus.Version) is below required >= $($Script:MinNodeVersion) ($($nodeStatus.Path))"
    $issues.Add("Upgrade Node.js to LTS >= $($Script:MinNodeVersion) (winget install --id OpenJS.NodeJS.LTS --exact)")
  } else {
    Write-Fail "node: not found on PATH (requires >= $($Script:MinNodeVersion))"
    $issues.Add("Install Node.js LTS >= $($Script:MinNodeVersion) (winget install --id OpenJS.NodeJS.LTS --exact)")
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

  if ($usingDefaultInstallDir -and -not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
    $legacyAppCandidate = Join-Path (Join-Path $env:LOCALAPPDATA 'harness-manager') 'app'
    if (-not (Test-SamePath -PathA $legacyAppCandidate -PathB $resolvedInstallDir)) {
      $legacyDirInfo = Inspect-ArchiveInstallDirectory -TargetDir $legacyAppCandidate
      if ($legacyDirInfo.State -eq 'ExistingRelease') {
        Write-Info "Legacy dir : FOUND ($legacyAppCandidate - will migrate to $resolvedInstallDir and clean up after install)"
      }
    }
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

  if ($shadowingHm.Count -gt 0) {
    Write-ShadowingHmWarning -ShadowingItems $shadowingHm -BinDir $binDir
  }

  $nerdFontStatus = Get-NerdFontStatus
  if ($nerdFontStatus.Detected) {
    Write-Ok "Nerd Font: $($nerdFontStatus.Reason)"
  } else {
    Write-Info 'Nerd Font: not detected (optional; hm falls back to Unicode/ASCII - pass -InstallFont to install JetBrainsMono Nerd Font)'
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
    Write-Warn "Node.js v$($nodeStatus.Version) is below the minimum required version ($($Script:MinNodeVersion))."
  } else {
    Write-Warn "Node.js (>= $($Script:MinNodeVersion)) was not found on PATH."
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
      Write-Fail "Node.js is still v$($nodeStatus.Version) at $($nodeStatus.Path). If you use a version manager (nvm/fnm/volta) or have an older Node earlier in PATH, switch to Node >= $($Script:MinNodeVersion) and re-run."
    } else {
      Write-Fail "Node.js (>= $($Script:MinNodeVersion)) is still not available on PATH after installation attempt."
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

# --- Install, write shims, update PATH, and verify under locks ---
# Lock ordering is strictly: 1) target install lock, 2) shared shim lock.
# Both locks are held through post-install shim verification and released in finally.

$installLock = $null
$shimLock = $null
$installFailed = $false
$addedToUserPath = $false
$reportedVersion = $null

try {
  $installLock = Acquire-InstallLock -TargetDir $resolvedInstallDir
  # Acquire shared shim lock before mutating InstallDir (strict lock order: installLock -> shimLock)
  $shimLock = Acquire-ShimLock -BinDir $binDir

  if ($Git) {
    $dirInfo = Inspect-GitInstallDirectory -TargetDir $resolvedInstallDir -GitExe $gitStatus.Path

    switch ($dirInfo.State) {
      { $_ -in @('Absent', 'EmptyDir') } {
        $parentDir = Split-Path -Parent $resolvedInstallDir
        if (-not [string]::IsNullOrWhiteSpace($parentDir) -and -not (Test-Path -LiteralPath $parentDir -PathType Container)) {
          New-Item -ItemType Directory -Path $parentDir -Force | Out-Null
        }
        Write-Info "Cloning harness-mgr into $resolvedInstallDir..."
        $cloneCode = Invoke-NativePassthrough -FilePath $gitStatus.Path -Arguments @('clone', $Script:RepoUrl, $resolvedInstallDir) -CleanGitEnv
        if ($cloneCode -ne 0) {
          throw "git clone failed with exit code $cloneCode."
        }
        Write-Ok "Cloned harness-mgr to $resolvedInstallDir"
      }
      'CleanRepo' {
        $pullBranch = $dirInfo.UpstreamBranch
        Write-Info "Updating existing harness-mgr checkout in $resolvedInstallDir from origin/$pullBranch (branch '$($dirInfo.Branch)')..."
        $pullCode = Invoke-NativePassthrough -FilePath $gitStatus.Path -Arguments @('-C', $resolvedInstallDir, 'pull', '--ff-only', 'origin', $pullBranch) -CleanGitEnv
        if ($pullCode -ne 0) {
          throw "git pull --ff-only origin $pullBranch failed with exit code $pullCode. Check your network connection or branch history in $resolvedInstallDir."
        }
        Write-Ok "Updated harness-mgr in $resolvedInstallDir"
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

    $releaseTag = $requestedTag
    $installedPkgVersion = Install-FromReleaseArchive -TargetDir $resolvedInstallDir -ReleaseTag $releaseTag -NodePath $nodeStatus.Path
    Write-Ok "Installed harness-mgr $releaseTag (v$installedPkgVersion) to $resolvedInstallDir"
  }

  $installedPkg = Read-HarnessManagerPackage -DirectoryPath $resolvedInstallDir
  if ($null -eq $installedPkg) {
    throw "Installed directory '$resolvedInstallDir' is missing a valid package.json with name 'harness-mgr' or 'harness-manager'."
  }
  $expectedVersion = $installedPkg.Version

  $shimPath = Write-HmCmdShim -BinDir $binDir -AppDir $resolvedInstallDir -NodePath $nodeStatus.Path -AppVersion $expectedVersion
  Write-Ok "Wrote shim: $shimPath"

  $addedToUserPath = Ensure-UserAndSessionPath -BinDir $binDir
  if ($addedToUserPath) {
    Write-Ok "Added $binDir to Windows User PATH and current session PATH"
  } else {
    Write-Ok "$binDir is already on Windows User PATH"
  }

  # Final verification (while both installLock and shimLock remain held)
  Write-Info "Verifying installation via $shimPath --version..."
  $verifyRes = Invoke-NativeCapture -FilePath $shimPath -Arguments @('--version')
  $reportedVersion = $verifyRes.Text.Trim()
  if ($verifyRes.ExitCode -ne 0 -or [string]::IsNullOrWhiteSpace($reportedVersion)) {
    throw "Verification failed: '$shimPath --version' exited with code $($verifyRes.ExitCode)."
  }
  if (-not (Test-ReportedVersionMatches -ReportedOutput $reportedVersion -ExpectedVersion $expectedVersion)) {
    throw "Verification failed: '$shimPath --version' reported '$reportedVersion', expected version '$expectedVersion' from $resolvedInstallDir\package.json."
  }

  # Clean up verified legacy installer-managed directory while install & shim locks remain held
  if ($usingDefaultInstallDir -and -not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
    Remove-VerifiedLegacyAppInstall -LocalAppData $env:LOCALAPPDATA -NewInstallDir $resolvedInstallDir -BinDir $binDir
  }
} catch {
  Write-Fail $_.Exception.Message
  $installFailed = $true
} finally {
  Release-InstallLock -LockHandle $shimLock
  Release-InstallLock -LockHandle $installLock
}

if ($installFailed) {
  exit 1
}

$shadowingAfterInstall = @(Find-ShadowingHmCommands -BinDir $binDir -AppDir $resolvedInstallDir)
if ($shadowingAfterInstall.Count -gt 0) {
  Write-ShadowingHmWarning -ShadowingItems $shadowingAfterInstall -BinDir $binDir -ShimPath $shimPath
}

$nerdFontOutcome = try {
  Invoke-OptionalNerdFontStep
} catch {
  Write-Warn "Optional Nerd Font step failed: $($_.Exception.Message)"
  [pscustomobject]@{
    StatusNote      = 'install failed (optional; hm falls back to Unicode/ASCII)'
    ShowTerminalTip = $false
  }
}

Write-Host ''
Write-Ok "Harness Manager installed successfully ($reportedVersion)"
Write-Host "  Install dir : $resolvedInstallDir"
Write-Host "  Shim        : $shimPath"
Write-Host "  Nerd Font   : $($nerdFontOutcome.StatusNote)"
if ($nerdFontOutcome.ShowTerminalTip) {
  Write-Host '  Font tip    : Select "JetBrainsMono Nerd Font" in Windows Terminal (Settings -> Profiles -> Defaults -> Appearance -> Font face) and restart your terminal.'
}
if ($addedToUserPath) {
  Write-Host '  Note        : Open a new terminal (or restart existing shells) for PATH changes to take effect everywhere.'
}
Write-Host ''
Write-Host 'Next steps:'
Write-Host '  hm             Launch the interactive TUI'
Write-Host '  hm status      View installed AI harnesses and versions'
Write-Host '  hm doctor      Check duplicates, off-PATH bins, and repairs'
exit 0
