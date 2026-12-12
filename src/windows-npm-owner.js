// Identify an npm-owned Windows launcher before offering a catalog package action.
import fs from 'node:fs';
import path from 'node:path';
import { lstatSafe, readRegularFileNoFollowSafe, realpathSafe } from './fs-safe.js';
import { isSafeNpmPackageName, resolveWindowsNpmNodeShim } from './updater.js';
import { getEnvCaseInsensitive } from './win-system-exe.js';

function declaresBin(packageDir, pkg, command, script) {
  const manifest = readRegularFileNoFollowSafe(path.join(packageDir, 'package.json'), { maxBytes: 512 * 1024 });
  if (manifest.status !== 'ok' || manifest.truncated) return false;
  try {
    const { name, bin } = JSON.parse(manifest.raw);
    if (name !== pkg) return false;
    if (typeof bin === 'string' && command !== pkg.split('/').pop()) return false;
    const entry = typeof bin === 'string' ? bin : bin?.[command];
    return typeof entry === 'string' && !path.win32.isAbsolute(entry) && path.resolve(packageDir, entry) === script;
  } catch {
    return false;
  }
}

/**
 * @param {string} activePath
 * @param {string | undefined} pkg Catalog package expected to own the command.
 * @param {Record<string, string | undefined>} env
 */
export function isConfiguredWindowsNpmShim(activePath, pkg, env) {
  if (path.extname(activePath).toLowerCase() !== '.cmd' || !isSafeNpmPackageName(pkg)) return false;
  const prefix = getEnvCaseInsensitive(env, 'npm_config_prefix');
  // A root-relative prefix changes meaning if npm starts on a different drive.
  if (typeof prefix !== 'string' || !/^[a-z]:[\\/]/i.test(prefix)) return false;
  if (!lstatSafe(activePath)?.isFile()) return false;
  const shim = realpathSafe(activePath);
  if (!shim) return false;
  const dir = path.dirname(shim);
  // Aliases can name the same directory, and Windows also supports case-sensitive directories.
  try {
    const configured = fs.statSync(prefix, { bigint: true });
    const active = fs.statSync(dir, { bigint: true });
    if (!active.ino || active.ino !== configured.ino || active.dev !== configured.dev) return false;
  } catch {
    return false;
  }
  const script = resolveWindowsNpmNodeShim(shim, fs, { forOwnership: true });
  if (!script) return false;
  const packageDir = path.join(dir, 'node_modules', pkg);
  const packageRoot = packageDir + path.sep;
  if (!script.startsWith(packageRoot) || !realpathSafe(script)?.startsWith(packageRoot)) return false;
  const command = path.basename(shim, path.extname(shim));
  return declaresBin(packageDir, pkg, command, script);
}
