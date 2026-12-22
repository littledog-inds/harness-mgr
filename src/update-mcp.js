// Global npm MCPs (#1493). A config entry alone may name a remote server or a package runner.
// Prove ownership of the active launcher without starting a stdio server to ask for its version.
import fs from 'node:fs';
import path from 'node:path';
import { validateMcpCatalogConfig } from './mcp-catalog-config.js';
import { isEntrySupportedInEnvironment } from './discover.js';
import { isRemoteUncPath } from './ecosystem/shared.js';
import { getWinPathExts, isExecutableFile, isPathInsideDir, readRegularFileNoFollowSafe, realpathSafe } from './fs-safe.js';
import { collectExcludedCheckoutDirs, isPathInsideExcludedCheckout } from './mux/detect.js';
import { isWslInteropDir } from './inventory-cache.js';
import { IS_WIN, IS_WSL } from './platform.js';
import { isValidSemver } from './project-manifest.js';
import { getActiveRegistry } from './registry.js';
import { getSandboxProbeGuard, isSandboxBlockedStub } from './sandbox-probes.js';
import { resolveUpdateAction, sanitizeNpmPkgName } from './scanner.js';
import { normalizeSafeNpmDir } from './scanner/npm.js';
import { resolveDiscoveryRoots } from './scanner/paths.js';

// npm's cmd-shim uses a subroutine to determine the prefix, followed by a Node selector.
const NPM_HEADER = [
  '@echo off', 'goto start', ':find_dp0', 'set dp0=%~dp0', 'exit /b', ':start', 'setlocal', 'call :find_dp0',
  'if exist "%dp0%/node.exe" (', 'set "_prog=%dp0%/node.exe"', ') else (', 'set "_prog=node"',
  'set pathext=%pathext:;.js;=;%', ')',
].join('\n');

/** npm generates a prefix-relative, quoted .cmd invocation on Windows.
 * @param {string} text @param {string} pkg @param {string} script */
export function matchesMcpShim(text, pkg, script) {
  const lines = text.replaceAll('\\', '/').toLowerCase().split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const call = (lines.pop() || '').replace(/^endlocal & goto #_undefined_# 2>nul \|\| title %comspec% & /, '');
  if (lines.length && lines.join('\n') !== NPM_HEADER && lines.join('\n') !== '@echo off') return false;
  const args = call.replace(/^@?(?:"%_prog%"|node(?:\.exe)?) +/, '');
  const tail = '/node_modules/' + pkg + '/' + script;
  return args !== call && ['%~dp0', '%dp0%'].some(base => args === '"' + base + tail.toLowerCase() + '" %*');
}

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
      absolute = win ? paths.resolve(base, dir) : base.replace(/\/$/, '') + '/' + dir;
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

/** Preserve the first executable, even if npm does not own it.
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

/** @param {string} launcher @param {string} pkg @param {string} packageDir
 * @param {string} command @param {any} bin */
function ownsLauncher(launcher, pkg, packageDir, command, bin) {
  const declared = typeof bin === 'string' && command === pkg.split('/').at(-1) ? bin : bin?.[command];
  if (typeof declared !== 'string' || !declared || /[\\:"\x00-\x1f]/.test(declared)) return false;
  if (path.posix.isAbsolute(declared) || declared.split('/').includes('..')) return false;
  const script = path.posix.normalize(declared);
  const target = path.resolve(packageDir, script);
  if (!isPathInsideDir(target, packageDir) || realpathSafe(target) !== target) return false;
  if (!IS_WIN) return realpathSafe(launcher) === target;
  if (!/\.cmd$/i.test(launcher) || !fs.statSync(target, { throwIfNoEntry: false })?.isFile()) return false;
  const { raw } = readRegularFileNoFollowSafe(launcher, { skipTruncated: true });
  return Boolean(raw && matchesMcpShim(raw, pkg, script));
}

/** @param {Record<string, any>} entry @param {string} command @param {string} pkg
 * @param {string} launcher @param {ReturnType<typeof getSandboxProbeGuard>} guard @param {string[]} excluded */
function npmTarget(entry, command, pkg, launcher, guard, excluded) {
  const bin = path.dirname(launcher);
  if (!IS_WIN && path.basename(bin) !== 'bin') return null;
  const prefix = IS_WIN ? bin : path.dirname(bin);
  if (!normalizeSafeNpmDir(prefix, IS_WIN) || prefix === path.parse(prefix).root ||
      (guard && !guard.contains(prefix)) || isPathInsideExcludedCheckout(prefix, excluded, fs, IS_WIN)) return null;
  const realPrefix = realpathSafe(prefix);
  if (!realPrefix || realPrefix === path.parse(realPrefix).root || !normalizeSafeNpmDir(realPrefix, IS_WIN)) return null;
  const packageDir = path.join(realPrefix, IS_WIN ? '' : 'lib', 'node_modules', ...pkg.split('/'));
  const manifest = path.join(packageDir, 'package.json');
  // Reject linked packages, scopes and manifests, even if they resolve elsewhere inside the sandbox.
  if ((guard && !guard.contains(manifest)) || realpathSafe(manifest) !== manifest) return null;
  const owner = { source: 'npm', packageManager: 'npm', npmPackage: pkg, npmPrefix: realPrefix, packageDir };
  const { raw } = readRegularFileNoFollowSafe(manifest, { maxBytes: 512 * 1024, skipTruncated: true });
  if (!raw) return null;
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return null; // A partial or malformed install cannot prove ownership.
  }
  if (data?.name !== pkg || !isValidSemver(data.version) || data.version !== data.version.trim() ||
      !ownsLauncher(launcher, pkg, packageDir, command, data.bin)) return null;
  const updateAction = resolveUpdateAction(owner);
  if (updateAction?.cmd !== 'npm') return null;
  return {
    id: entry.id, name: entry.name, kind: 'mcp', command, installed: true,
    installedVersion: data.version, latestVersion: null, updateStatus: 'unknown',
    latestSource: { type: 'npm', pkg }, packageManager: 'npm', packageName: pkg, installRoot: realPrefix, updateAction,
  };
}

export function installedMcpTargets() {
  const { pathDirs } = resolveDiscoveryRoots();
  const raw = pathDirs ?? (process.env.PATH ?? process.env.Path)?.split(path.delimiter) ?? [];
  const dirs = [...new Set(raw.map(dir => mcpPathDir(dir)).filter(Boolean))];
  if (!dirs.length) return [];
  const sandboxGuard = getSandboxProbeGuard();
  const excluded = collectExcludedCheckoutDirs({}, fs, IS_WIN);
  const targets = [];
  for (const entry of getActiveRegistry().mcps || []) {
    const pkg = sanitizeNpmPkgName(entry.npmPkg);
    if (!pkg || !isEntrySupportedInEnvironment(entry, 'mcp')) continue;
    const command = validateMcpCatalogConfig(entry.mcpConfig).value?.command;
    if (!command) continue;
    const launcher = findMcpLauncher(command, dirs, sandboxGuard);
    if (!launcher) continue;
    const target = npmTarget(entry, command, pkg, launcher, sandboxGuard, excluded);
    if (target) targets.push(target);
  }
  return targets;
}
