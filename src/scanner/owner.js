import path from 'node:path';
import { resolveDiscoveryRoots } from './paths.js';
import { readGlobalNpmPackages } from './npm.js';
import { classifyInstall } from './classify.js';
import { resolveUpdateAction } from './update-actions.js';

/**
 * Share npm discovery roots and a lazy package lookup across all binary owners in one scan.
 * Non-npm installs never enumerate global manifests.
 * @param {Record<string, any>} [opts] Discovery roots and optional preloaded globalNpm map.
 */
export function createBinaryOwnerLookup(opts = {}) {
  const { npmRoots, npmBinDirs } = resolveDiscoveryRoots(opts);
  let inventory = opts.globalNpm;
  return {
    npmBinDirs,
    globalNpm: {
      get(name) {
        inventory ??= readGlobalNpmPackages(npmRoots);
        return inventory.get(name);
      },
    },
  };
}

/**
 * Resolve the owning package manager and its update command for one installed binary (#632).
 * Reuses the harness classifier, so a language server or other tool installed by npm, pnpm, Bun,
 * Volta, Homebrew, Scoop, pipx, or `uv tool` updates through that manager. The caller's descriptor
 * supplies identity hints (`id`, `npmPackages`, `pypiPackage`); harness-specific self-updaters
 * never apply to it.
 *
 * @param {string} binPath Absolute path of the installed command.
 * @param {{ id: string, npmPackages?: string[], pypiPackage?: string|null, installedVersion?: string|null }} descriptor
 * @param {Record<string, any>} [opts] Forwarded to the classifier and discovery roots (tests inject roots).
 * @returns {{ meta: Record<string, any>, updateAction: { label: string, cmd: string|null, args: string[], cwd?: string, note?: string } } | null}
 */
export function resolveBinaryOwnerUpdate(binPath, descriptor, opts = {}) {
  if (typeof binPath !== 'string' || !binPath.trim() || !descriptor?.id) return null;
  const isWin = (typeof opts.platform === 'string' ? opts.platform : process.platform) === 'win32';
  const pathMod = isWin ? path.win32 : path.posix;
  const p = binPath.trim();
  const hit = { path: p, dir: pathMod.dirname(p), command: pathMod.basename(p).replace(/\.(?:exe|cmd|bat|ps1)$/i, '') };
  const { globalNpm, npmBinDirs } = opts.ownerLookup || createBinaryOwnerLookup(opts);
  const harnessLike = {
    id: `owner:${descriptor.id}`,
    commands: [hit.command],
    npmPackages: Array.isArray(descriptor.npmPackages) ? descriptor.npmPackages.filter((x) => typeof x === 'string' && x) : [],
    pypiPackage: descriptor.pypiPackage || null,
  };
  const meta = classifyInstall(hit, harnessLike, globalNpm, npmBinDirs, opts);
  // npm rechecks the manifest on disk before offering an update. Keep that check inside the sandbox.
  if (opts.canReadOwner && ((meta.packageDir && !opts.canReadOwner(pathMod.join(meta.packageDir, 'package.json'))) ||
      (meta.npmPrefix && !opts.canReadOwner(meta.npmPrefix)))) return null;
  const updateAction = resolveUpdateAction({
    ...harnessLike,
    ...meta,
    ...(meta.pythonToolAmbiguous ? { pythonToolAmbiguous: true } : {}),
    activePath: p,
    activeCommand: hit.command,
    installedVersion: descriptor.installedVersion || null,
  });
  return { meta, updateAction };
}
