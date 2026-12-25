// MCP registration alone can mean a remote server or an on-demand npx invocation.
// Only update a package whose declared entry point owns the active PATH command.
import fs from 'node:fs';
import path from 'node:path';
import { isEntrySupportedInEnvironment } from './discover.js';
import { getWinPathExts, isExecutableFile, lstatSafe, readRegularFileNoFollowSafe, realpathSafe } from './fs-safe.js';
import { sanitizeNpmPkgName } from './package-names.js';
import { getUvToolDirCandidates, isWindowsPythonToolLauncherPath } from './python-tool-owner.js';
import { readMcpUvVersion, uvMcpPackage } from './update-target-mcp-uv.js';
import { HOME, isDirSafeForProbe } from './utilities/paths.js';
import { isRemoteUncPath } from './ecosystem/shared.js';
import { isWslInteropDir } from './inventory-cache.js';
import { collectExcludedCheckoutDirs, isPathInsideExcludedCheckout } from './mux/detect.js';
import { IS_WIN, IS_WSL } from './platform.js';
import { getActiveRegistry } from './registry.js';
import { getSandboxProbeGuard, isSandboxBlockedStub } from './sandbox-probes.js';
import { normalizeSafeNpmDir, SAFE_SEMVER_VER_RE } from './scanner/npm.js';
import { resolveUpdateAction } from './scanner/update-actions.js';
import { resolveWindowsNpmNodeShim } from './updater.js';
import { hostDiscoveryDisabledByEnv } from './scanner/paths.js';

/** Reject remote paths both before and after resolving a relative entry.
 * @param {string} entry @param {typeof path} [paths] @param {string} [cwd] @param {boolean} [isWsl] */
export function mcpPathDir(entry, paths = path, cwd, isWsl = IS_WSL) {
  const win = paths.sep === '\\';
  const dir = win ? entry.replace(/^"|"$/g, '') : entry;
  const remote = value => isRemoteUncPath(value) || (isWsl && isWslInteropDir(value, { isWsl }));
  // An extended local drive is independent of cwd and must still shadow later PATH entries.
  const extendedDrive = /^[\\/]{2}[?][\\/][a-z]:[\\/]/i;
  if (win && extendedDrive.test(dir)) {
    const normalized = paths.normalize(dir);
    return extendedDrive.test(normalized) && !dir.split(/[\\/]/).includes('..') ? normalized : null;
  }
  if (remote(dir)) return null;
  let absolute = dir;
  try {
    const fullyQualified = win ? /^[a-z]:[\\/]/i.test(dir) : paths.isAbsolute(dir);
    if (!fullyQualified) {
      const base = cwd ?? process.cwd();
      if (remote(base)) return null;
      if (win) absolute = paths.resolve(base, dir);
      else absolute = dir ? base.replace(/\/$/, '') + '/' + dir : base;
    }
  } catch {
    return null; // The working directory may no longer exist.
  }
  const resolved = paths.normalize(absolute);
  if (remote(resolved)) return null;
  // POSIX resolves symlinks and checks the preceding directory before traversing "..".
  if (!win && dir.split('/').includes('..')) {
    if (isWsl) {
      let prefix = '/';
      for (const part of absolute.split('/')) {
        prefix = paths.join(prefix, part);
        if (remote(prefix)) return null;
      }
    }
    const physical = realpathSafe(absolute);
    return physical && !remote(physical) ? physical : null;
  }
  return resolved;
}

/** Preserve the first executable, even if no supported package owns it.
 * @param {string} command @param {string[]} dirs @param {ReturnType<typeof getSandboxProbeGuard>} guard
 * @param {string|null} [pathExt] */
export function findMcpLauncher(command, dirs, guard, pathExt = IS_WIN ? process.env.PATHEXT : null) {
  const exts = pathExt === null ? [] : pathExt === undefined ? getWinPathExts() :
    pathExt.toLowerCase().split(';').map(ext => ext.trim()).filter(ext => /^\.[a-z0-9]+$/.test(ext));
  const suffixes = pathExt === null || exts.some(ext => command.toLowerCase().endsWith(ext)) ? [''] : exts;
  for (const dir of dirs) {
    for (const ext of suffixes) {
      const file = path.join(dir, command + ext);
      if (guard && !guard.contains(file)) continue;
      if (isExecutableFile(file)) return guard && isSandboxBlockedStub(file) ? null : file;
    }
  }
  return null;
}

// npm permits up to 256 characters. Reject empty identifiers and leading zeroes
// on numeric prerelease identifiers, but allow zero-padded build metadata.
function validNpmVersion(version) {
  if (typeof version !== 'string' || version.length > 256 || !SAFE_SEMVER_VER_RE.test(version)) return false;
  const [release, build] = version.split('+');
  const [core, ...prerelease] = release.split('-');
  if (core.split('.').some(n => /^0\d/.test(n) || !Number.isSafeInteger(Number(n)))) return false;
  if (build?.split('.').includes('')) return false;
  return !prerelease.length || prerelease.join('-').split('.').every(id => id && !/^0\d+$/.test(id));
}

/** @param {string} packageDir @param {string} pkg @param {string} command @param {string} launcher */
export function readMcpNpmVersion(packageDir, pkg, command, launcher, isWin = IS_WIN) {
  // Reject linked packages, scoped directories and redirected node_modules.
  if (realpathSafe(packageDir) !== packageDir) return null;
  const result = readRegularFileNoFollowSafe(path.join(packageDir, 'package.json'), { maxBytes: 512 * 1024 });
  if (result.status !== 'ok' || result.truncated) return null;
  let manifest;
  try {
    manifest = JSON.parse(result.raw);
  } catch {
    return null; // An invalid manifest cannot establish ownership.
  }
  if (manifest?.name !== pkg || !validNpmVersion(manifest.version)) return null;
  const { bin } = manifest;
  const entry = typeof bin === 'string' ? (command === pkg.split('/').at(-1) ? bin : null) : bin?.[command];
  if (typeof entry !== 'string' || !entry || /[\\:\x00-\x1f]/.test(entry) || entry.startsWith('/') || entry.split('/').includes('..')) return null;
  const script = path.join(packageDir, entry);
  if (realpathSafe(script) !== script) return null;
  if (isWin && !lstatSafe(launcher)?.isFile()) return null;
  // Windows expands %~dp0 from the invoked path. Resolve any '..' before following junctions.
  const target = isWin ? resolveWindowsNpmNodeShim(launcher, fs, { forOwnership: true }) : launcher;
  if (!target || (isWin && target !== path.join(path.dirname(launcher), 'node_modules', pkg, entry))) return null;
  return realpathSafe(target) === script ? manifest.version : null;
}

export function installedMcpTargets() {
  const guard = getSandboxProbeGuard();
  if (!guard && (process.env.HM_SANDBOX_ROOT || hostDiscoveryDisabledByEnv())) return [];
  // Preserve literal POSIX entries. Never resolve a traversal outside the sandbox.
  const raw = (process.env.PATH ?? process.env.Path)?.split(path.delimiter) ?? [];
  const dirs = [...new Set(raw.flatMap(entry => {
    if (guard && !IS_WIN && (!path.isAbsolute(entry) || entry.split('/').includes('..'))) return [];
    const dir = mcpPathDir(entry);
    return dir && (!guard || guard.contains(dir)) ? [dir] : [];
  }))];
  if (!dirs.length) return [];
  const excluded = collectExcludedCheckoutDirs({}, fs, IS_WIN);
  const targets = [];
  for (const item of getActiveRegistry().mcps || []) {
    const uv = uvMcpPackage(item.install);
    const pkg = uv || sanitizeNpmPkgName(item.npmPkg);
    const command = item.mcpConfig?.command;
    if (!pkg || item.archived || item.mcpConfig?.transport !== 'stdio' || !isEntrySupportedInEnvironment(item, 'mcp') ||
        typeof command !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(command)) continue;
    // A checkout launcher shadows later global copies even though we cannot update it.
    const launcher = findMcpLauncher(command, dirs, guard);
    if (!launcher) continue;
    const bin = path.dirname(launcher);
    if (uv) {
      if (!isDirSafeForProbe(bin, excluded)) continue;
      if (IS_WIN && (!/\.exe$/i.test(launcher) || !isWindowsPythonToolLauncherPath(launcher, { home: HOME, manager: 'uv' }))) continue;
      const [root] = getUvToolDirCandidates({ home: HOME });
      if (!root || !isDirSafeForProbe(root, excluded) || (guard && !guard.contains(root))) continue;
      const tools = realpathSafe(root);
      if (!tools || !isDirSafeForProbe(tools, excluded)) continue;
      const installedVersion = readMcpUvVersion(tools, uv, command, launcher);
      if (!installedVersion) continue;
      const owner = { packageManager: 'uv', packageName: uv };
      const updateAction = resolveUpdateAction(owner);
      if (!updateAction?.cmd) continue;
      targets.push({
        kind: 'mcp', id: item.id, name: item.name, command, installed: true, installedVersion,
        ...owner, updateAction, latestSource: { type: 'pypi', pkg: uv }, latestVersion: null, updateStatus: 'unknown',
      });
      continue;
    }
    if (IS_WIN ? !/\.cmd$/i.test(launcher) : path.basename(bin) !== 'bin') continue;
    const prefix = IS_WIN ? bin : path.dirname(bin);
    const npmPrefix = normalizeSafeNpmDir(realpathSafe(prefix), IS_WIN);
    if (!npmPrefix || npmPrefix === path.parse(npmPrefix).root || (guard && !guard.contains(npmPrefix)) ||
        isPathInsideExcludedCheckout(bin, excluded, fs, IS_WIN) ||
        (bin !== prefix && isPathInsideExcludedCheckout(prefix, excluded, fs, IS_WIN))) continue;
    const packageDir = path.join(npmPrefix, IS_WIN ? '' : 'lib', 'node_modules', pkg);
    const installedVersion = readMcpNpmVersion(packageDir, pkg, command, launcher);
    if (!installedVersion) continue;
    const owner = { source: 'npm', packageManager: 'npm', npmPackage: pkg, packageDir, npmPrefix };
    const updateAction = resolveUpdateAction(owner);
    if (!updateAction?.cmd) continue;
    targets.push({
      kind: 'mcp', id: item.id, name: item.name, command, installed: true, installedVersion,
      packageManager: 'npm', packageName: pkg, npmPrefix, updateAction,
      latestSource: { type: 'npm', pkg }, latestVersion: null, updateStatus: 'unknown',
    });
  }
  return targets;
}
