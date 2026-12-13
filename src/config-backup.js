// Pre-save backup for the public `saveConfig()` API (#644).
import { getConfigPath } from './config.js';
import { readFileHash } from './fs-safe.js';
import { hmConfigTargets, snapshotBeforeMutation } from './auto-backup.js';

/**
 * Back up the config file before `saveConfig()` writes it. The hash is read before the snapshot
 * and passed to the write as `expectedHash`: a config that changed after it was read (and so maybe
 * after it was backed up) makes the write fail with ECONFLICT instead of replacing unbacked bytes.
 *
 * @param {{ configDir?: string }} cfgOpts
 * @param {AbortSignal | null} signal
 * @returns {Promise<{ ok: boolean, backupId: string | null, error?: string, expectedHash: string | null | undefined }>}
 * @feature backup-store
 * @boundary Reads hm's config file to hash it and snapshots it into the local backup store; never writes the config.
 */
export async function backupConfigBeforeSave(cfgOpts, signal) {
  let expectedHash;
  try {
    expectedHash = readFileHash(getConfigPath(cfgOpts)); // null when there is no config yet
  } catch {
    expectedHash = undefined; // not a regular file: the write runs its own checks and reports it
  }
  const res = await snapshotBeforeMutation('config', hmConfigTargets(cfgOpts), { ...cfgOpts, signal }).catch((err) => ({
    ok: false,
    backupId: null,
    error: err?.message || String(err),
  }));
  return { ...res, expectedHash };
}
