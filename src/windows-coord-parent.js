// Validate the account profile before using it as a parent for predictable lock and epoch names.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runTrustedPowerShell, TRUSTED_WINDOWS_OWNER_SIDS } from './remote/win-security.js';

// Ancestors may allow users to add siblings (the drive root commonly does). They must not
// allow replacement of an existing child, a reparse point, or a change of owner or DACL.
// The storage parent must also protect new names and the permissions its children inherit.
const checkProfile = `$ErrorActionPreference = 'Stop'
trap { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
$trusted = @([Security.Principal.WindowsIdentity]::GetCurrent().User.Value, ${TRUSTED_WINDOWS_OWNER_SIDS.map(sid => `'${sid}'`).join(', ')})
$dir = [IO.DirectoryInfo]::new($env:HM_COORD_DEEPEST)
$privateDirs = [int]$env:HM_COORD_PRIVATE_DIRS
$sections = [Security.AccessControl.AccessControlSections]'Owner, Access'
while ($null -ne $dir) {
  $leaf = $privateDirs -gt 0
  $privateDirs--
  $attrs = [IO.File]::GetAttributes($dir.FullName)
  if (-not $attrs.HasFlag([IO.FileAttributes]::Directory) -or $attrs.HasFlag([IO.FileAttributes]::ReparsePoint)) { throw "Unsafe directory: $dir" }
  $sd = [Security.AccessControl.DirectorySecurity]::new($dir.FullName, $sections)
  if ($trusted -notcontains $sd.GetOwner([Security.Principal.SecurityIdentifier]).Value) { throw "Untrusted owner: $dir" }
  $raw = [Security.AccessControl.RawSecurityDescriptor]::new($sd.GetSecurityDescriptorBinaryForm(), 0)
  if ($null -eq $raw.DiscretionaryAcl) { throw "Missing DACL: $dir" }
  foreach ($ace in $raw.DiscretionaryAcl) {
    if ($ace.AceQualifier -eq 'AccessDenied') { continue }
    if ($ace.AceQualifier -ne 'AccessAllowed') { throw "Unknown access rule: $dir" }
    if ($trusted -contains $ace.SecurityIdentifier.Value) { continue }
    $inheritOnly = ($ace.AceFlags -band [Security.AccessControl.AceFlags]::InheritOnly) -ne 0
    if ($inheritOnly -and (-not $leaf -or $ace.SecurityIdentifier.Value -eq 'S-1-3-0')) { continue }
    $rights = [Security.AccessControl.FileSystemRights]'Delete, DeleteSubdirectoriesAndFiles, ChangePermissions, TakeOwnership, WriteAttributes, WriteExtendedAttributes'
    if ($leaf) { $rights = $rights -bor [Security.AccessControl.FileSystemRights]'CreateFiles, CreateDirectories' }
    # GENERIC_WRITE and GENERIC_ALL also grant writes.
    if (($ace.AccessMask -band ([int]$rights -bor 0x50000000)) -ne 0) { throw "Untrusted write access: $dir ($($ace.SecurityIdentifier))" }
  }
  $dir = $dir.Parent
}
[Console]::WriteLine('trusted=yes')`;

/**
 * Filesystem and ACL errors propagate to the lock and marker callers, which return null.
 * @param {string} coordName Name of the directory that holds lock and epoch files.
 * @param {boolean} create Whether an absent coordination directory can be created.
 */
export function windowsCoordParent(coordName, create) {
  const profile = os.userInfo().homedir;
  if (!path.isAbsolute(profile) || profile === path.parse(profile).root) return null;
  const entry = path.join(profile, coordName);
  const st = fs.lstatSync(entry, { throwIfNoEntry: false });
  if (st ? !st.isDirectory() : !create) return null;
  // Walk the OS spelling, including every ancestor, before returning the canonical path.
  // An NTFS short name can differ from realpath without traversing a reparse point.
  const result = runTrustedPowerShell(checkProfile, {
    env: { HM_COORD_DEEPEST: st ? entry : profile, HM_COORD_PRIVATE_DIRS: st ? '2' : '1' },
  });
  return result.get('trusted') === 'yes' ? fs.realpathSync.native(profile) : null;
}
