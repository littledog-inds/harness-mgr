// Shell profile viewer: discovery, redacted contents, and backup drift (issue #668).

import { decodeBackupTextBuffer } from '../backup-catalog-helpers.js';
import { maskShellSecrets } from './mask.js';
import { readShellProfileBytes, scanShellProfiles } from './scan.js';
import { attachShellProfileDrift } from './drift.js';

export { maskShellSecrets, parseShellProfile, isAiEnvName, isSensitiveEnvName, REDACTED } from './mask.js';
export { scanShellProfiles, resolveShellProfile, listShellProfileLocations, displayShellPath, MAX_PROFILE_BYTES } from './scan.js';
export { attachShellProfileDrift, diffShellProfile, driftLabel, createSnapshotLookup } from './drift.js';

/**
 * Structurally redacted contents of one profile.
 *
 * @param {{ path: string, name: string, exists: boolean }} profile
 * @returns {{ ok: boolean, text?: string, truncated?: boolean, size?: number, code?: string, error?: string }}
 */
export function showShellProfile(profile) {
  if (!profile.exists) return { ok: false, code: 'ENOENT', error: `${profile.name} does not exist` };
  const read = readShellProfileBytes(profile.path);
  if (!read.ok) return { ok: false, code: read.code, error: `Cannot read ${profile.name}: ${read.error}` };
  const text = decodeBackupTextBuffer(read.buffer, profile.path, 'shell-profile', { partial: Boolean(read.truncated) }).text;
  return { ok: true, text: maskShellSecrets(text), truncated: read.truncated, size: read.size };
}

/** TUI loader: never throws, returns an empty list when discovery or the backup store fails. */
export function loadShellProfilesSafe(opts = {}) {
  try {
    return inspectShellProfiles(opts);
  } catch {
    return [];
  }
}

/** Discover profiles and attach backup drift. */
export function inspectShellProfiles(opts = {}) {
  return attachShellProfileDrift(scanShellProfiles(opts), opts.backup || {});
}
