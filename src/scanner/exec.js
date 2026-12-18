import { captureSubprocess } from '../subprocess.js';

/**
 * Run a short probe command with timeout and capture stdout + stderr.
 * Kills the entire process tree on timeout so lingering child processes cannot hang the CLI.
 * @feature subprocess
 * @boundary Runs a short probe command through captureSubprocess with a timeout and process-tree teardown.
 */
export function execCapture(cmd, args = [], opts = {}) {
  return captureSubprocess(cmd, args, opts);
}

/**
 * Extract a clean semver-ish string (e.g., 2.1.337, 0.174.0-beta.1) from version output.
 */
export function parseVersionString(text) {
  if (!text) return null;
  const clean = text.replace(/\x1b\[[0-9;]*m/g, '');
  const m = clean.match(/\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/);
  return m ? m[1] : null;
}
