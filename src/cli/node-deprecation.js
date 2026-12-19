import fs from 'node:fs';
import path from 'node:path';
import { withCacheWipeLock, writeFileAtomic } from '../fs-safe.js';

/** harness-mgr v3.0.0 raises `engines.node` to `>=24.0.0` (#300, #502). */
export const NEXT_MIN_NODE_MAJOR = 24;

const NOTICE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const QUIET_FLAGS = ['--json', '--plain', '-q', '--quiet', '--version', '-v', '-V'];
// `mcp-server` speaks a protocol over stdio; `completion` is evaluated at every shell startup.
const QUIET_COMMANDS = new Set(['mcp-server', 'completion', 'version']);

/** @param {string} dir */
function safeCachePath(dir) {
  const root = path.parse(dir).root;
  if (!root || dir === root) return false;
  let current = root;
  for (const part of dir.slice(root.length).split(path.sep)) {
    current = path.join(current, part);
    // macOS maps the system temp directories into /private.
    if (process.platform === 'darwin' && (current === '/var' || current === '/tmp')) continue;
    const entry = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!entry) break;
    if (!entry.isDirectory()) return false;
  }
  return true;
}

/**
 * The empty marker's mtime records the last warning. Never open its contents.
 * @param {string} marker
 */
function markerState(marker) {
  const entry = fs.lstatSync(marker, { throwIfNoEntry: false });
  if (!entry) return 'due';
  if (!entry.isFile() || entry.size !== 0 || entry.nlink !== 1) return 'unsafe';
  const age = Date.now() - Math.floor(entry.mtimeMs);
  return age >= 0 && age < NOTICE_INTERVAL_MS ? 'recent' : 'due';
}

/**
 * @param {string} cacheDir
 * @feature config-writes
 * @boundary Atomically writes an empty node-deprecation.stamp with mode 0600 under the cache lock to limit Node.js warnings to once per 24 hours.
 */
function alreadyWarned(cacheDir) {
  try {
    const dir = path.resolve(cacheDir);
    if (!safeCachePath(dir)) return false;
    const marker = path.join(dir, 'node-deprecation.stamp');
    const state = markerState(marker);
    if (state !== 'due') return state === 'recent';
    // Recheck under the cache lock so concurrent starts share one warning.
    return withCacheWipeLock(dir, () => {
      if (!safeCachePath(dir)) return false;
      const lockedState = markerState(marker);
      if (lockedState !== 'due') return lockedState === 'recent';
      writeFileAtomic(marker, '', { mode: 0o600 });
      return false;
    }, { busyValue: false, waitMs: 100 });
  } catch {
    return false; // A cache failure must never hide the notice or fail the command.
  }
}

/**
 * Decide whether this invocation should warn about an old Node.js release.
 * The caller writes the result to stderr, never stdout.
 *
 * @param {object} options
 * @param {string} [options.nodeVersion] `process.versions.node`
 * @param {Set<string>} options.flags Parsed CLI flags.
 * @param {Record<string, string | undefined>} options.env
 * @param {string | null} [options.resolvedCmdName] Canonical command name.
 * @param {boolean} [options.isMachineFormat] `--format json|github`
 * @param {string} [options.cacheDir] Omit for read-only invocations.
 * @returns {string | null}
 */
export function getNodeDeprecationNotice({ nodeVersion, flags, env, resolvedCmdName = null, isMachineFormat = false, cacheDir }) {
  if (!nodeVersion || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(nodeVersion)) return null;
  if (Number.parseInt(nodeVersion, 10) >= NEXT_MIN_NODE_MAJOR) return null;
  if (env.HM_NO_DEPRECATION === '1') return null;
  if (isMachineFormat || QUIET_FLAGS.some((flag) => flags.has(flag))) return null;
  if (resolvedCmdName === 'remote' && flags.has('--stdio')) return null;
  if (resolvedCmdName !== null && QUIET_COMMANDS.has(resolvedCmdName)) return null;
  const cacheDisabled = /^(?:1|true|yes)$/i.test(env.HM_NO_CACHE?.trim() ?? '');
  if (resolvedCmdName !== 'doctor' && cacheDir && !cacheDisabled && alreadyWarned(cacheDir)) return null;
  return `Deprecated: Node.js v${nodeVersion} detected. Node.js v20 is EOL and v22 reaches EOL on 2027-04-30. ` +
    'harness-mgr v3.0.0 will require Node.js >= 24.0.0 (silence with HM_NO_DEPRECATION=1)';
}
