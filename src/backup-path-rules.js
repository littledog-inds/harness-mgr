// Backwards-compatible wrapper around canonical path rules in `src/backup-policy.js` (#647).
import {
  AUTH_DIR_SEGMENTS,
  EXCLUDED_DIR_SEGMENTS,
  classifyPolicyPathExclusion,
  classifyWalkedDirExclusion,
  isProtectedBackupAuthPath,
} from './backup-policy.js';

export { AUTH_DIR_SEGMENTS, EXCLUDED_DIR_SEGMENTS, classifyWalkedDirExclusion, isProtectedBackupAuthPath };

/**
 * Return the canonical backup exclusion reason for `absPath`, or `null` if eligible.
 *
 * @param {string} absPath
 * @param {{ roots?: readonly string[] | null, allowedJournalPaths?: readonly string[] | null }} [opts]
 * @returns {string | null}
 */
export function excludedBackupPathReason(absPath, opts = {}) {
  return classifyPolicyPathExclusion(absPath, {
    roots: opts.roots,
    checkRemoteUnc: false,
    allowedJournalPaths: opts.allowedJournalPaths,
  });
}
