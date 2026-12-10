// Temp-dir cleanup for `finally` / `after` blocks (#475).
import fs from 'node:fs';

// On Windows a just-exited child process can hold a handle on its directory for a moment.
const RESIDUAL_CODES = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY']);

/**
 * Remove a temp directory, retrying while Windows releases handles. A directory that is still held
 * after the retries is left for the OS to reap: cleanup must not fail a test that passed.
 * Use it only for teardown, never where a test asserts that something was removed.
 *
 * @param {string} dir
 */
export function rmTemp(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch (err) {
    if (process.platform !== 'win32' || !RESIDUAL_CODES.has(err?.code)) throw err;
  }
}
