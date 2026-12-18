// Validate the account profile before using it as a parent for predictable lock and epoch names.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runTrustedPowerShell, TRUSTED_WINDOWS_OWNER_SIDS } from './remote/win-security.js';

// Ancestors may allow users to add siblings (the drive root commonly does). They must not
// allow replacement of an existing child, a reparse point, or a change of owner or DACL.
// The storage parent must also protect new names and the permissions its children inherit.
const checkProfile = `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
trap { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
$trusted = @([Security.Principal.WindowsIdentity]::GetCurrent().User.Value, ${TRUSTED_WINDOWS_OWNER_SIDS.map(sid => `'${sid}'`).join(', ')})
$dir = [IO.DirectoryInfo]::new($env:HM_COORD_DEEPEST)
$privateDirs = [int]$env:HM_COORD_PRIVATE_DIRS
$sections = [Security.AccessControl.AccessControlSections]6 # Access (2) and Owner (4)
while ($null -ne $dir) {
  $leaf = $privateDirs -gt 0
  $privateDirs--
  $attrs = [int][IO.File]::GetAttributes($dir.FullName)
  # Directory is 0x10 and ReparsePoint is 0x400.
  if (($attrs -band 0x10) -eq 0 -or ($attrs -band 0x400) -ne 0) { throw "Unsafe directory: $dir" }
  $sd = $dir.GetAccessControl($sections)
  if ($trusted -notcontains $sd.GetOwner([Security.Principal.SecurityIdentifier]).Value) { throw "Untrusted owner: $dir" }
  $raw = [Security.AccessControl.RawSecurityDescriptor]::new($sd.GetSecurityDescriptorBinaryForm(), 0)
  if ($null -eq $raw.DiscretionaryAcl) { throw "Missing DACL: $dir" }
  foreach ($ace in $raw.DiscretionaryAcl) {
    if ($ace -isnot [Security.AccessControl.QualifiedAce]) { throw "Unknown access rule: $dir" }
    $qualifier = [int]$ace.AceQualifier # AccessAllowed is 0 and AccessDenied is 1.
    if ($qualifier -eq 1) { continue }
    if ($qualifier -ne 0) { throw "Unknown access rule: $dir" }
    if ($trusted -contains $ace.SecurityIdentifier.Value) { continue }
    $inheritOnly = ([int]$ace.AceFlags -band 8) -ne 0
    if ($inheritOnly -and (-not $leaf -or $ace.SecurityIdentifier.Value -eq 'S-1-3-0')) { continue }
    # Delete, DeleteSubdirectoriesAndFiles, ChangePermissions, TakeOwnership, WriteAttributes, WriteExtendedAttributes.
    $rights = 0xD0150
    # CreateFiles and CreateDirectories.
    if ($leaf) { $rights = $rights -bor 0x6 }
    # GENERIC_WRITE and GENERIC_ALL also grant writes.
    if (([int]$ace.AccessMask -band ($rights -bor 0x50000000)) -ne 0) { throw "Untrusted write access: $dir ($($ace.SecurityIdentifier))" }
  }
  $dir = $dir.Parent
}
[Console]::WriteLine("self=$($trusted[0])")
[Console]::WriteLine('trusted=yes')`;

/** @type {Array<{ profile: string, parent: string }>} */
const activeWindowsCoordParents = [];

/**
 * Reuse an already-validated Windows coordination parent for the synchronous duration of `fn`
 * (used by `withCacheWipeLock` so nested marker reads/writes do not spawn PowerShell while holding
 * the exclusive lock).
 *
 * @template T
 * @param {string} profile Raw OS profile path from `os.userInfo().homedir`.
 * @param {string} parent Canonical realpath of `profile`.
 * @param {() => T} fn
 * @returns {T}
 */
export function runWithActiveWindowsCoordParent(profile, parent, fn) {
  if (!profile || !parent) return fn();
  activeWindowsCoordParents.push({ profile, parent });
  try {
    return fn();
  } finally {
    activeWindowsCoordParents.pop();
  }
}

/**
 * Validate ownership and discretionary ACLs for `dirPath` and every ancestor above it on Windows,
 * rejecting any directory that allows untrusted replacement or competing sibling creation.
 * Returns the validated current-user SID.
 *
 * @param {string} dirPath
 * @param {Record<string, any>} [winOps]
 * @returns {string}
 */
export function assertWindowsTrustedParentDir(dirPath, winOps) {
  const resolved = path.resolve(dirPath);
  if (/[\r\n]/.test(resolved)) {
    throw Object.assign(new Error('Refusing a staging parent path containing a line break.'), { code: 'EACCES' });
  }
  const result = runTrustedPowerShell(checkProfile, {
    ...winOps,
    env: { HM_COORD_DEEPEST: resolved, HM_COORD_PRIVATE_DIRS: '1' },
  });
  const selfSid = result.get('self') || '';
  if (result.get('trusted') !== 'yes' || !/^S-\d-\d+(?:-\d+)+$/.test(selfSid)) {
    throw Object.assign(
      new Error(`Export destination parent directory failed Windows ACL trust verification: ${resolved}`),
      { code: 'EACCES' }
    );
  }
  return selfSid;
}

/**
 * Filesystem and ACL errors propagate to the lock and marker callers, which return null.
 * @param {string} coordName Name of the directory that holds lock and epoch files.
 * @param {boolean} create Whether an absent coordination directory can be created.
 */
export function windowsCoordParent(coordName, create) {
  const profile = os.userInfo().homedir;
  if (!path.isAbsolute(profile) || profile === path.parse(profile).root) return null;
  const profileSt = fs.lstatSync(profile, { throwIfNoEntry: false });
  if (!profileSt?.isDirectory()) return null;
  const entry = path.join(profile, coordName);
  const st = fs.lstatSync(entry, { throwIfNoEntry: false });
  if (st ? !st.isDirectory() : !create) return null;
  const active = activeWindowsCoordParents[activeWindowsCoordParents.length - 1];
  if (active && active.profile === profile && st?.isDirectory()) return active.parent;
  // Walk the OS spelling, including every ancestor, before returning the canonical path.
  // An NTFS short name can differ from realpath without traversing a reparse point.
  const result = runTrustedPowerShell(checkProfile, {
    env: { HM_COORD_DEEPEST: st ? entry : profile, HM_COORD_PRIVATE_DIRS: st ? '2' : '1' },
  });
  return result.get('trusted') === 'yes' ? fs.realpathSync.native(profile) : null;
}
