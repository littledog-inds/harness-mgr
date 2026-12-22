// Global npm MCPs (#1493). A config entry alone may name a remote server or a package runner.
// Prove ownership of the active launcher without starting a stdio server to ask for its version.
import fs from 'node:fs';
import path from 'node:path';
import { validateMcpCatalogConfig } from './mcp-catalog-config.js';
import { findExecutableInDirs, isEntrySupportedInEnvironment } from './discover.js';
import { isRemoteUncPath } from './ecosystem/shared.js';
import { isPathInsideDir, readRegularFileNoFollowSafe, realpathSafe } from './fs-safe.js';
import { collectExcludedCheckoutDirs, isPathInsideExcludedCheckout } from './mux/detect.js';
import { IS_WIN } from './platform.js';
import { isValidSemver } from './project-manifest.js';
import { getActiveRegistry } from './registry.js';
import { getSandboxProbeGuard } from './sandbox-probes.js';
import { resolveUpdateAction, sanitizeNpmPkgName } from './scanner.js';
import { normalizeSafeNpmDir } from './scanner/npm.js';
import { getPathDirInfo, resolveDiscoveryRoots } from './scanner/paths.js';

/** npm generates a prefix-relative, quoted .cmd invocation on Windows.
 * @param {string} text @param {string} pkg @param {string} script */
export function matchesMcpShim(text, pkg, script) {
  const tail = '/node_modules/' + pkg + '/' + script;
  const lines = text.replaceAll('\\', '/').toLowerCase().split(/\r?\n/);
  return lines.some(line => {
    const call = line.trim().replace(/^endlocal & goto #_undefined_# 2>nul \|\| title %comspec% & /, '');
    const args = call.replace(/^@?(?:"%_prog%"|node(?:\.exe)?) +/, '');
    return args !== call && ['%~dp0', '%dp0%'].some(base => args === '"' + base + tail.toLowerCase() + '" %*');
  });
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
  const owner = { source: 'npm', packageManager: 'npm', npmPackage: pkg, npmPrefix: prefix, packageDir };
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
    latestSource: { type: 'npm', pkg }, packageManager: 'npm', packageName: pkg, installRoot: prefix, updateAction,
  };
}

export function installedMcpTargets() {
  const { pathDirs } = resolveDiscoveryRoots();
  const dirs = getPathDirInfo(pathDirs).dirs.filter(dir => path.isAbsolute(dir) && !isRemoteUncPath(dir));
  if (!dirs.length) return [];
  const sandboxGuard = getSandboxProbeGuard();
  const excluded = collectExcludedCheckoutDirs({}, fs, IS_WIN);
  const targets = [];
  for (const entry of getActiveRegistry().mcps || []) {
    const pkg = sanitizeNpmPkgName(entry.npmPkg);
    if (!pkg || !isEntrySupportedInEnvironment(entry, 'mcp')) continue;
    const command = validateMcpCatalogConfig(entry.mcpConfig).value?.command;
    if (!command) continue;
    const launcher = findExecutableInDirs(command, dirs, { sandboxGuard });
    if (!launcher) continue;
    const target = npmTarget(entry, command, pkg, launcher, sandboxGuard, excluded);
    if (target) targets.push(target);
  }
  return targets;
}
