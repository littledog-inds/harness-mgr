// Sandbox-confined real probes (#627). A sandbox session (`HM_SANDBOX_ROOT`, #443) normally skips
// host probes and takes "installed" from its fixtures. With `HM_SANDBOX_PROBES=1` as well, the
// binary, npm-global, language-server and doctor-fixer probes run for real, but only on paths whose
// real location is inside the sandbox root.

import path from 'node:path';
import { isPathInsideDir, realpathSafe } from './fs-safe.js';

const TRUTHY_RE = /^(?:1|true|yes)$/i;

/**
 * The confinement guard for confined real probes, or `null` when they are off: no sandbox root,
 * `HM_SANDBOX_PROBES` unset, or a root that is relative, missing, or a filesystem root.
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {{ root: string, realRoot: string, contains: (target: unknown) => boolean } | null}
 */
export function getSandboxProbeGuard(env = process.env) {
  const root = String(env?.HM_SANDBOX_ROOT || '').trim();
  if (!root || !TRUTHY_RE.test(String(env?.HM_SANDBOX_PROBES || '').trim())) return null;
  if (!path.isAbsolute(root) || root.includes('\0')) return null;
  const realRoot = realpathSafe(root);
  if (!realRoot || realRoot === path.parse(realRoot).root) return null;
  const lexicalRoot = path.resolve(root);
  return {
    root: lexicalRoot,
    realRoot,
    contains: (target) => isConfinedToSandbox(target, lexicalRoot, realRoot),
  };
}

/**
 * True when `target` is inside the root both as written and as resolved on disk. A path that does
 * not exist yet is judged by its nearest existing ancestor, so a link cannot send a later read or
 * write outside the root.
 *
 * @param {unknown} target
 * @param {string} lexicalRoot
 * @param {string} realRoot
 * @returns {boolean}
 */
export function isConfinedToSandbox(target, lexicalRoot, realRoot) {
  if (typeof target !== 'string' || !target || target.includes('\0') || !path.isAbsolute(target)) return false;
  const resolved = path.resolve(target);
  if (!isPathInsideDir(resolved, lexicalRoot) && !isPathInsideDir(resolved, realRoot)) return false;
  let probe = resolved;
  const rest = [];
  for (;;) {
    const real = realpathSafe(probe);
    if (real) return isPathInsideDir(path.join(real, ...rest), realRoot);
    const parent = path.dirname(probe);
    if (parent === probe) return false;
    rest.unshift(path.basename(probe));
    probe = parent;
  }
}
