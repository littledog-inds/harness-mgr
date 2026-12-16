// Read-only, secret-masked preview of one shell profile for the TUI viewer (no backup access).

import { decodeBackupTextBuffer } from '../backup-catalog-helpers.js';
import { maskShellSecrets, parseShellProfile } from './mask.js';
import { scanShellProfiles, resolveShellProfile, readShellProfileBytes } from './scan.js';

/**
 * Only profiles discovered by `scanShellProfiles` can be previewed: the item's path is a selector, not a file to open.
 *
 * @param {{ shell?: { path?: string }, path?: string, name?: string }} item
 */
export function previewShellProfile(item) {
  const wanted = item?.shell?.path || item?.path;
  const fail = (text) => ({ ok: false, protected: false, kind: 'shell', notice: { level: 'warn', text }, lines: [] });
  if (typeof wanted !== 'string' || !wanted) return fail('No shell profile selected');
  const resolved = resolveShellProfile(scanShellProfiles(), wanted);
  if (!resolved.ok) return fail(resolved.error);
  const p = resolved.profile;
  if (!p.exists) return fail(`${p.name} does not exist`);
  const read = readShellProfileBytes(p.path);
  if (!read.ok) return fail(`Cannot read ${p.name}: ${read.error}`);
  const text = decodeBackupTextBuffer(read.buffer, p.path, 'shell-profile', { partial: Boolean(read.truncated) }).text;
  const parsed = parseShellProfile(text);
  const masked = maskShellSecrets(text);
  const lines = [
    `Path:     ${p.displayPath}`,
    `Size:     ${read.size} bytes${read.truncated ? ' (truncated)' : ''}`,
    `Modified: ${new Date(read.mtimeMs).toISOString()}`,
    `Masked:   ${parsed.maskedAssignments} secret assignment(s) shown as [REDACTED]`,
    '',
    ...masked.split('\n'),
  ];
  return { ok: true, protected: false, kind: 'shell', title: `${p.name} (redacted)`, subtitle: `${p.shell} profile · read-only`, lines };
}
