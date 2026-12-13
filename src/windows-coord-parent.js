// Validate the account profile before using it as a parent for predictable lock and epoch names.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runTrustedPowerShell, TRUSTED_WINDOWS_OWNER_SIDS } from './remote/win-security.js';

// Ancestors may allow users to add siblings (the drive root commonly does). They must not
// allow replacement of an existing child, a reparse point, or a change of owner or DACL.
// The storage parent must also protect new names and the permissions its children inherit.
const checkProfile = `$ErrorActionPreference = 'Stop'
$trusted = @([Security.Principal.WindowsIdentity]::GetCurrent().User.Value, ${TRUSTED_WINDOWS_OWNER_SIDS.map(sid => `'${sid}'`).join(', ')})
$accountDir = [IO.DirectoryInfo]::new($env:HM_COORD_PROFILE)
$dir = $accountDir
try {
  $attrs = [IO.File]::GetAttributes($env:HM_COORD_ENTRY)
  if (($attrs -band [IO.FileAttributes]::Directory) -eq 0) { exit 1 }
  $dir = [IO.DirectoryInfo]::new($env:HM_COORD_ENTRY)
} catch [IO.FileNotFoundException] {}
while ($null -ne $dir) {
  $leaf = ($dir.FullName -eq $env:HM_COORD_ENTRY -or $dir.FullName -eq $accountDir.FullName)
  if (($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { exit 1 }
  $sd = $dir.GetAccessControl([Security.AccessControl.AccessControlSections]'Owner, Access')
  if ($trusted -notcontains $sd.GetOwner([Security.Principal.SecurityIdentifier]).Value) { exit 1 }
  $raw = [Security.AccessControl.RawSecurityDescriptor]::new($sd.GetSecurityDescriptorBinaryForm(), 0)
  if ($null -eq $raw.DiscretionaryAcl) { exit 1 }
  foreach ($ace in $raw.DiscretionaryAcl) {
    if ($ace.AceQualifier -eq 'AccessDenied') { continue }
    if ($ace.AceQualifier -ne 'AccessAllowed') { exit 1 }
    if ($trusted -contains $ace.SecurityIdentifier.Value) { continue }
    $inheritOnly = ($ace.AceFlags -band [Security.AccessControl.AceFlags]::InheritOnly) -ne 0
    if ($inheritOnly -and (-not $leaf -or $ace.SecurityIdentifier.Value -eq 'S-1-3-0')) { continue }
    $rights = [Security.AccessControl.FileSystemRights]'Delete, DeleteSubdirectoriesAndFiles, ChangePermissions, TakeOwnership, WriteAttributes, WriteExtendedAttributes'
    if ($leaf) { $rights = $rights -bor [Security.AccessControl.FileSystemRights]'CreateFiles, CreateDirectories' }
    # GENERIC_WRITE and GENERIC_ALL also grant writes.
    if (($ace.AccessMask -band ([int]$rights -bor 0x50000000)) -ne 0) { exit 1 }
  }
  $dir = $dir.Parent
}
[Console]::WriteLine('trusted=yes')`;

/**
 * @param {string} coordName Name of the directory that holds lock and epoch files.
 * @param {boolean} create Whether an absent coordination directory can be created.
 */
export function windowsCoordParent(coordName, create) {
  try {
    const profile = os.userInfo().homedir;
    if (!path.isAbsolute(profile) || profile === path.parse(profile).root) return null;
    const real = fs.realpathSync.native(profile);
    if (real.toLowerCase() !== profile.toLowerCase() || !fs.lstatSync(real).isDirectory()) return null;
    const entry = path.join(real, coordName);
    if (!create && !fs.lstatSync(entry, { throwIfNoEntry: false })?.isDirectory()) return null;
    const result = runTrustedPowerShell(checkProfile, {
      env: { HM_COORD_PROFILE: real, HM_COORD_ENTRY: entry },
    });
    return result.get('trusted') === 'yes' ? real : null;
  } catch {
    return null;
  }
}
