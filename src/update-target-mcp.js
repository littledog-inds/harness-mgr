// MCP registration alone can mean a remote server or an on-demand npx invocation.
// Only update a package whose declared entry point owns the active PATH command.
import fs from 'node:fs';
import path from 'node:path';
import { isEntrySupportedInEnvironment } from './discover.js';
import { getWinPathExts, lstatSafe, readRegularFileNoFollowSafe, realpathSafe } from './fs-safe.js';
import { sanitizeNpmPkgName } from './package-names.js';
import { IS_WIN } from './platform.js';
import { getUvToolDirCandidates, isWindowsPythonToolLauncherPath } from './python-tool-owner.js';
import { readMcpUvVersion, uvMcpPackage } from './update-target-mcp-uv.js';
import { getActiveRegistry } from './registry.js';
import { getSandboxProbeGuard } from './sandbox-probes.js';
import { normalizeSafeNpmDir, SAFE_SEMVER_VER_RE } from './scanner/npm.js';
import { resolveUpdateAction } from './scanner/update-actions.js';
import { resolveWindowsNpmNodeShim } from './updater.js';
import { findCommandInDirs, HOME, isDirSafeForProbe, parseSafePathDirs } from './utilities/paths.js';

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
  if (manifest?.name !== pkg || typeof manifest.version !== 'string' || !SAFE_SEMVER_VER_RE.test(manifest.version)) return null;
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
  if (process.env.HM_SANDBOX_ROOT && !guard) return [];
  const { dirs, safeProbeDirs, excludedRoots } = parseSafePathDirs(process.env.PATH || process.env.Path);
  const searchDirs = guard ? dirs.filter(guard.contains) : dirs;
  const exts = IS_WIN ? getWinPathExts().filter((ext) => /^\.[a-z0-9]+$/.test(ext)) : [];
  const targets = [];
  for (const item of getActiveRegistry().mcps || []) {
    const uv = uvMcpPackage(item.install);
    const pkg = uv || sanitizeNpmPkgName(item.npmPkg);
    const command = item.mcpConfig?.command;
    if (!pkg || item.archived || item.mcpConfig?.transport !== 'stdio' || !isEntrySupportedInEnvironment(item, 'mcp') ||
        typeof command !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(command)) continue;
    // A checkout launcher shadows later global copies even though we cannot update it.
    const hit = findCommandInDirs([command], searchDirs, exts, { sandboxGuard: guard });
    if (!hit || !safeProbeDirs.includes(hit.dir)) continue;
    if (uv) {
      if (IS_WIN && (hit.ext !== '.exe' || !isWindowsPythonToolLauncherPath(hit.path, { home: HOME, manager: 'uv' }))) continue;
      const [root] = getUvToolDirCandidates({ home: HOME });
      if (!root || !isDirSafeForProbe(root, excludedRoots) || (guard && !guard.contains(root))) continue;
      const tools = realpathSafe(root);
      if (!tools || !isDirSafeForProbe(tools, excludedRoots)) continue;
      const installedVersion = readMcpUvVersion(tools, uv, command, hit.path);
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
    if (IS_WIN ? hit.ext !== '.cmd' : path.basename(hit.dir) !== 'bin') continue;
    const prefix = IS_WIN ? hit.dir : path.dirname(hit.dir);
    const npmPrefix = normalizeSafeNpmDir(realpathSafe(prefix), IS_WIN);
    if (!npmPrefix || (guard && !guard.contains(npmPrefix))) continue;
    const packageDir = path.join(npmPrefix, IS_WIN ? '' : 'lib', 'node_modules', pkg);
    const installedVersion = readMcpNpmVersion(packageDir, pkg, command, hit.path);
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
