import fs from 'node:fs';
import path from 'node:path';
import { IS_WIN, getPlatformLabel } from '../platform.js';
import {
  sanitizeBrewPkgName,
  sanitizeNpmPkgName,
  sanitizeScoopPkgName,
  sanitizeWingetPackageId,
} from '../package-names.js';
import { sanitizePythonPkgName } from '../python-tool-owner.js';
import { resolveHarnessInstallSpec } from '../install-spec.js';
import { TRUSTED_HOMEBREW_PREFIXES, normalizeSafeAbsoluteRootDir } from './paths.js';
import { parseVersionString } from './exec.js';
import {
  formatShellArgForLabel,
  normalizeSafeNpmDir,
  verifyInstalledNpmPackageIdentity,
} from './npm.js';

/**
 * Resolve the platform-appropriate install command for a catalog harness.
 */
export function resolveInstallAction(harness, opts = {}) {
  if (!harness) return null;
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  if (platform === 'win32') return resolveHarnessInstallSpec(harness, opts) || (harness.defaultInstall?.cmd ? null : harness.defaultInstall || null);
  // Shared with Discover (#632) so both honor `installMac` the same way.
  const spec = resolveHarnessInstallSpec(harness, opts);
  if (spec) return spec;
  const platformLabel =
    typeof opts.platform === 'string'
      ? platform === 'darwin'
        ? 'macOS'
        : platform === 'linux'
          ? 'Linux'
          : platform
      : getPlatformLabel();
  return { label: `Manual install on ${platformLabel}`, cmd: null, args: [] };
}

function shouldMigrateOpencodeToV2(item, pkgName) {
  if (item?.id !== 'opencode' || pkgName !== 'opencode-ai') return false;
  const installedStr = String(item?.installedVersion || '').trim();
  const latestStr = String(item?.latestVersion || '').trim();
  const parsedInstalled = parseVersionString(installedStr);
  const isV1 = /^v?1(?:\.|$)/i.test(parsedInstalled || installedStr);
  const latestIsV2 = /^v?2(?:\.|$)/i.test(latestStr);
  return isV1 || latestIsV2 || !parsedInstalled;
}

function resolveAppOrIdeUpdateAction(item, id, src, pm) {
  if (pm === 'app-bundle' || src.startsWith('app bundle') || src.startsWith('desktop app')) {
    if (id === 'cursor') {
      return { label: 'Auto-updates via Cursor app', cmd: null, args: [] };
    }
    if (id === 'agy') {
      return { label: 'Auto-updates via Antigravity', cmd: null, args: [] };
    }
    const appName =
      item?.managedByApp ||
      (id === 'codex' ? 'Codex desktop app' : 'parent desktop app');
    return {
      label: `Managed by ${appName} (updates via parent app)`,
      cmd: null,
      args: [],
      note: `This CLI binary is bundled inside ${appName} and updates with the parent app.`,
    };
  }
  if (src === 'VS Code shim') {
    return {
      label: 'Managed by VS Code shim',
      cmd: null,
      args: [],
      note: 'VS Code built-in shim; install the standalone CLI to manage updates directly.',
    };
  }
  if (pm === 'ide-extension' || src.startsWith('IDE extension')) {
    const extName = item?.managedByApp || src;
    return {
      label: `Managed by ${extName} (updates via extension)`,
      cmd: null,
      args: [],
      note: `This CLI binary is bundled inside ${extName}; update the extension in your IDE or install the standalone CLI.`,
    };
  }
  return null;
}

function resolveSystemPmUpdateAction(item, id, src, pm, isOpencodeV1) {
  if (src === 'scoop' || pm === 'scoop') {
    const pkg = sanitizeScoopPkgName(item?.packageName || item?.scoopPackage || item?.activeCommand || id);
    if (!pkg) {
      return {
        label: 'Run `scoop update` manually',
        cmd: null,
        args: [],
        note: 'Scoop install detected, but the Scoop package name could not be verified safely.',
      };
    }
    const isGlobalScoop = item?.scoopScope === 'global';
    const args = isGlobalScoop ? ['update', pkg, '--global'] : ['update', pkg];
    const label = isGlobalScoop ? `scoop update ${pkg} --global` : `scoop update ${pkg}`;
    if (isOpencodeV1) {
      const uninstallCmd = isGlobalScoop ? `scoop uninstall ${pkg} --global` : `scoop uninstall ${pkg}`;
      return {
        label,
        cmd: 'scoop',
        args,
        note: `OpenCode 1.x is managed by Scoop (${pkg}${isGlobalScoop ? ', global' : ''}); \`opencode upgrade --major\` is rejected on Scoop installs. If your Scoop bucket still ships 1.x, migrate in two steps: (1) ${uninstallCmd}  (2) After uninstall succeeds, run: npm install -g @opencode/cli@latest`,
      };
    }
    return { label, cmd: 'scoop', args };
  }

  if (src === 'homebrew' || pm === 'homebrew') {
    const brewKind =
      item?.brewKind === 'cask' || (item?.brewKind !== 'formula' && item?.brewCask && !item?.brewFormula)
        ? 'cask'
        : 'formula';
    const pkg = sanitizeBrewPkgName(
      item?.packageName || (brewKind === 'cask' ? item?.brewCask : item?.brewFormula) || item?.brewFormula || item?.brewCask
    );
    if (!pkg) {
      return {
        label: 'Run `brew upgrade` manually',
        cmd: null,
        args: [],
        note: 'Homebrew install detected, but the formula or cask name could not be determined automatically.',
      };
    }
    let brewCmd = 'brew';
    if (item?.brewPrefix !== undefined && item?.brewPrefix !== null && item?.brewPrefix !== '') {
      const normPrefix = normalizeSafeAbsoluteRootDir(item.brewPrefix, false);
      if (!normPrefix || !TRUSTED_HOMEBREW_PREFIXES.has(normPrefix)) {
        return {
          label: 'Run `brew upgrade` manually',
          cmd: null,
          args: [],
          note: 'Custom Homebrew prefix detected; run your Homebrew binary directly to upgrade.',
        };
      }
      brewCmd = path.posix.join(normPrefix, 'bin', 'brew');
    }
    return brewKind === 'cask'
      ? { label: `${brewCmd} upgrade --cask ${pkg}`, cmd: brewCmd, args: ['upgrade', '--cask', pkg] }
      : { label: `${brewCmd} upgrade ${pkg}`, cmd: brewCmd, args: ['upgrade', pkg] };
  }

  if (src === 'winget' || pm === 'winget') {
    const wingetId = sanitizeWingetPackageId(item?.packageName || item?.wingetId);
    if (!wingetId) {
      return {
        label: 'Run `winget upgrade` manually',
        cmd: null,
        args: [],
        note: 'WinGet install detected, but the WinGet package ID could not be determined automatically.',
      };
    }
    return {
      label: `winget upgrade --id ${wingetId} -e`,
      cmd: 'winget',
      args: ['upgrade', '--id', wingetId, '-e'],
    };
  }

  return null;
}

function resolveLocalProjectUpdateAction(item, npmPackage, packageDir, src) {
  if (!src.startsWith('local ')) return null;
  const pkg = sanitizeNpmPkgName(npmPackage || item?.packageName);
  const dirBase = packageDir ? path.basename(packageDir) : 'project';
  const localPm =
    item?.localPackageManager ||
    (src.startsWith('local pnpm')
      ? 'pnpm'
      : src.startsWith('local yarn')
        ? 'yarn'
        : src.startsWith('local bun')
          ? 'bun'
          : src.startsWith('local package')
            ? 'ambiguous'
            : 'npm');
  if (!pkg || !packageDir) {
    return {
      label: `Manual update required (local ${localPm} install)`,
      cmd: null,
      args: [],
      ...(packageDir ? { cwd: packageDir } : {}),
      note: 'Project-local installation detected, but the owning package name could not be determined safely; update inside the project directly.',
    };
  }
  if (item?.localRegistrySpecValid === false) {
    return {
      label: `Update ${pkg} manually (in ${dirBase})`,
      cmd: null,
      args: [],
      cwd: packageDir,
      note: `Project ${dirBase} declares ${pkg} using a non-registry, linked, or aliased dependency spec; update it manually so local forks/links are not overwritten.`,
    };
  }
  if (localPm === 'pnpm') {
    if (shouldMigrateOpencodeToV2(item, pkg)) {
      return {
        label: `pnpm remove opencode-ai && pnpm add @opencode/cli@latest (in ${dirBase})`,
        cmd: null,
        args: [],
        cwd: packageDir,
        note: `OpenCode 1.x (\`opencode-ai\`) and 2.x (\`@opencode/cli\`) both publish the \`opencode\` binary; remove \`opencode-ai\` before adding \`@opencode/cli@latest\` in ${dirBase}.`,
      };
    }
    return {
      label: `pnpm update ${pkg} --latest (in ${dirBase})`,
      cmd: 'pnpm',
      args: ['update', pkg, '--latest'],
      cwd: packageDir,
    };
  }
  if (localPm === 'npm') {
    if (shouldMigrateOpencodeToV2(item, pkg)) {
      return {
        label: `npm uninstall opencode-ai && npm install @opencode/cli@latest (in ${dirBase})`,
        cmd: null,
        args: [],
        cwd: packageDir,
        note: `OpenCode 1.x (\`opencode-ai\`) and 2.x (\`@opencode/cli\`) both publish the \`opencode\` binary; uninstall \`opencode-ai\` first to avoid bin collisions, then install \`@opencode/cli@latest\` in ${dirBase}.`,
      };
    }
    return {
      label: `npm install ${pkg}@latest (in ${dirBase})`,
      cmd: 'npm',
      args: ['install', `${pkg}@latest`],
      cwd: packageDir,
    };
  }
  return {
    label: `Update ${pkg} with project package manager (in ${dirBase})`,
    cmd: null,
    args: [],
    cwd: packageDir,
    note: `Project ${dirBase} uses ${localPm === 'ambiguous' ? 'multiple or unrecognized lockfiles' : localPm}; update ${pkg} using the project's own package manager so lockfiles stay consistent.`,
  };
}

function resolveJsAndPythonPmUpdateAction(item, npmPackage, src, pm) {
  if (src.startsWith('pnpm') || pm === 'pnpm') {
    const pkg = sanitizeNpmPkgName(npmPackage || item?.packageName || item?.npmPackages?.[0]);
    if (pkg) {
      if (item?.managerRootMismatch) {
        return {
          label: `Update ${pkg} in the active pnpm global home`,
          cmd: null,
          args: [],
          note: 'Active pnpm shim belongs to a different global directory than PNPM_HOME; update manually with the matching PNPM_HOME.',
        };
      }
      if (shouldMigrateOpencodeToV2(item, pkg)) {
        return {
          label: 'pnpm remove -g opencode-ai && pnpm add -g @opencode/cli@latest',
          cmd: null,
          args: [],
          note: 'OpenCode 1.x (`opencode-ai`) and 2.x (`@opencode/cli`) both publish the `opencode` binary; remove `opencode-ai` first to avoid a bin collision, then install `@opencode/cli@latest`.',
        };
      }
      return { label: `pnpm add -g ${pkg}@latest`, cmd: 'pnpm', args: ['add', '-g', `${pkg}@latest`] };
    }
  }

  if (src.startsWith('volta') || pm === 'volta') {
    const pkg = sanitizeNpmPkgName(npmPackage || item?.packageName || item?.npmPackages?.[0]);
    if (pkg) {
      if (item?.voltaRootMismatch) {
        return {
          label: `Update ${pkg} in the active Volta root`,
          cmd: null,
          args: [],
          note: 'Active Volta shim belongs to a different Volta root than VOLTA_HOME; update manually with the matching VOLTA_HOME so the active installation is updated.',
        };
      }
      if (shouldMigrateOpencodeToV2(item, pkg)) {
        return {
          label: 'volta uninstall opencode-ai && volta install @opencode/cli@latest',
          cmd: null,
          args: [],
          note: 'OpenCode 1.x (`opencode-ai`) and 2.x (`@opencode/cli`) both publish the `opencode` binary; uninstall `opencode-ai` first before installing `@opencode/cli@latest`.',
        };
      }
      return { label: `volta install ${pkg}@latest`, cmd: 'volta', args: ['install', `${pkg}@latest`] };
    }
  }

  if (src === 'mise' || pm === 'mise') {
    return {
      label: 'Update via mise (e.g. mise upgrade)',
      cmd: null,
      args: [],
      note: 'Managed by mise shim; update via mise so shims and pinned tool versions stay in sync.',
    };
  }

  if (src === 'asdf' || pm === 'asdf') {
    return {
      label: 'Update via asdf',
      cmd: null,
      args: [],
      note: 'Managed by asdf shim; update via asdf so shims and pinned tool versions stay in sync.',
    };
  }

  if (src === 'bun global' || pm === 'bun') {
    const pkg = sanitizeNpmPkgName(npmPackage || item?.packageName || item?.npmPackages?.[0]);
    if (pkg) {
      if (item?.managerRootMismatch) {
        return {
          label: `Update ${pkg} in the active Bun global root`,
          cmd: null,
          args: [],
          note: 'Active Bun shim belongs to a different global directory than BUN_INSTALL; update manually with the matching BUN_INSTALL.',
        };
      }
      if (shouldMigrateOpencodeToV2(item, pkg)) {
        return {
          label: 'bun remove -g opencode-ai && bun add -g @opencode/cli@latest',
          cmd: null,
          args: [],
          note: 'OpenCode 1.x (`opencode-ai`) and 2.x (`@opencode/cli`) both publish the `opencode` binary; remove `opencode-ai` first before installing `@opencode/cli@latest`.',
        };
      }
      return { label: `bun add -g ${pkg}@latest`, cmd: 'bun', args: ['add', '-g', `${pkg}@latest`] };
    }
  }

  // Python tool managers (#632): upgrade through the manager that owns the venv.
  if (pm === 'pipx' || pm === 'uv') {
    const pkg = sanitizePythonPkgName(item?.packageName || item?.pypiPackage);
    if (!pkg) {
      return {
        label: pm === 'pipx' ? 'Run `pipx upgrade` manually' : 'Run `uv tool upgrade` manually',
        cmd: null,
        args: [],
        note: 'The Python package name could not be verified safely.',
      };
    }
    return pm === 'pipx'
      ? { label: `pipx upgrade ${pkg}`, cmd: 'pipx', args: ['upgrade', pkg] }
      : { label: `uv tool upgrade ${pkg}`, cmd: 'uv', args: ['tool', 'upgrade', pkg] };
  }
  if (item?.pythonToolAmbiguous) {
    return {
      label: 'Manual update required',
      cmd: null,
      args: [],
      note: 'Both pipx and `uv tool` have a copy of this package; upgrade the one you use, then remove the other.',
    };
  }

  return null;
}

function resolveGlobalNpmUpdateAction(item, id, npmPackage, src) {
  if (!src.startsWith('npm')) return null;
  const fallbackNpmById = {
    claude: '@anthropic-ai/claude-code',
    codex: '@openai/codex',
    opencode: '@opencode/cli',
    gemini: '@google/gemini-cli',
    pi: '@earendil-works/pi-coding-agent',
    grok: '@xai-official/grok',
  };
  const pkg = sanitizeNpmPkgName(npmPackage || item?.packageName || item?.npmPackages?.[0] || fallbackNpmById[id]);
  if (!pkg) return null;

  // Verify catalog & on-disk package identity so aliased or `npm link`ed packages are never replaced with an unrelated registry name
  const identity = verifyInstalledNpmPackageIdentity(item, pkg, false);
  if (!identity.ok) {
    return {
      label: 'Manual npm update required',
      cmd: null,
      args: [],
      note: `Installed npm package (${pkg}) is aliased, linked, or does not match the expected catalog package; update manually.`,
    };
  }
  let safePrefix = null;
  let prefixIsWin = IS_WIN;
  if (item?.npmPrefix !== undefined && item?.npmPrefix !== null && item?.npmPrefix !== '') {
    prefixIsWin = /^[A-Za-z]:[\\/]/.test(String(item.npmPrefix));
    safePrefix = normalizeSafeNpmDir(item.npmPrefix, prefixIsWin);
    if (!safePrefix) {
      return {
        label: 'Manual npm update required',
        cmd: null,
        args: [],
        note: 'Detected npm prefix could not be validated safely; update manually in the owning npm prefix.',
      };
    }
  }
  const prefixArgs = safePrefix ? ['--prefix', safePrefix] : [];
  const prefixLabel = safePrefix ? ` --prefix ${formatShellArgForLabel(safePrefix, prefixIsWin)}` : '';

  if (shouldMigrateOpencodeToV2(item, pkg)) {
    return {
      label: `npm uninstall -g${prefixLabel} opencode-ai && npm install -g${prefixLabel} @opencode/cli@latest`,
      cmd: null,
      args: [],
      note: `OpenCode 1.x (\`opencode-ai\`) and 2.x (\`@opencode/cli\`) both publish the \`opencode\` binary; uninstall \`opencode-ai\` first to avoid an npm EEXIST bin collision, then install \`@opencode/cli@latest\`.`,
    };
  }
  return {
    label: `npm install -g${prefixLabel} ${pkg}@latest`,
    cmd: 'npm',
    args: ['install', '-g', ...prefixArgs, `${pkg}@latest`],
  };
}

function resolveNativeHarnessUpdateAction(item, id, npmPackage, src, pm, isOpencodeV1) {
  if (id === 'claude') return { label: 'claude update', cmd: 'claude', args: ['update'] };
  if (id === 'codex') return { label: 'codex update', cmd: 'codex', args: ['update'] };

  if (id === 'opencode') {
    const opencodeCmd =
      item.inPath === false && typeof item.activePath === 'string' && path.isAbsolute(item.activePath)
        ? item.activePath
        : 'opencode';
    if (isOpencodeV1) {
      return { label: 'opencode upgrade --major', cmd: opencodeCmd, args: ['upgrade', '--major'] };
    }
    return { label: 'opencode upgrade', cmd: opencodeCmd, args: ['upgrade'] };
  }

  if (id === 'hermes') return { label: 'hermes update', cmd: 'hermes', args: ['update'] };

  if (id === 'pi') {
    if (src.startsWith('managed')) {
      return { label: 'pi update', cmd: 'pi', args: ['update'] };
    }
    const pkg = sanitizeNpmPkgName(npmPackage) || '@earendil-works/pi-coding-agent';
    return { label: `npm install -g ${pkg}@latest`, cmd: 'npm', args: ['install', '-g', `${pkg}@latest`] };
  }

  if (id === 'agy') return { label: 'Auto-updates via Antigravity', cmd: null, args: [] };
  if (id === 'cursor') return { label: 'Auto-updates via Cursor app', cmd: null, args: [] };
  if (id === 'goose') return { label: 'goose update', cmd: 'goose', args: ['update'] };

  if (id === 'aider') {
    // No pipx/uv receipt found (#632): `uv tool upgrade` would fail on a pip or system install.
    return {
      label: 'Manual update required',
      cmd: null,
      args: [],
      note: 'Aider was not installed by pipx or `uv tool`; update aider-chat with the tool that installed it.',
    };
  }

  if (id === 'herdr') return { label: 'herdr update', cmd: 'herdr', args: ['update'] };
  if (id === 'grok') return { label: 'grok update', cmd: 'grok', args: ['update'] };

  // Harnesses whose official installer is also their updater (#632): re-run it for its own native install.
  if (item?.reinstallUpdates && pm === 'native' && item?.defaultInstall?.cmd) {
    const inst = item.defaultInstall;
    return { label: inst.label, cmd: inst.cmd, args: Array.isArray(inst.args) ? [...inst.args] : [] };
  }

  const safeFallbackNpm = sanitizeNpmPkgName(npmPackage);
  if (safeFallbackNpm) {
    return { label: `npm install -g ${safeFallbackNpm}@latest`, cmd: 'npm', args: ['install', '-g', `${safeFallbackNpm}@latest`] };
  }

  return { label: 'Manual update required', cmd: null, args: [] };
}

/**
 * Determine the best update command for an installed harness based on how it was installed.
 * Routes package-manager installs (Scoop, Homebrew, WinGet, npm, pnpm, Volta, Bun) to their
 * package manager BEFORE falling back to native self-updaters.
 */
export function resolveUpdateAction(item) {
  const { id, npmPackage, packageDir, health } = item || {};
  const src = typeof item?.source === 'string' ? item.source : '';
  const pm = typeof item?.packageManager === 'string' ? item.packageManager : null;
  const isOpencodeV1 = id === 'opencode' && /^v?1(?:\.|$)/i.test(String(item?.installedVersion || '').trim());

  if (health === 'needs-repair' && id === 'hermes') {
    return {
      label: 'hermes pm repair',
      cmd: 'hermes',
      args: ['pm', 'repair'],
      cwd: undefined,
      isRepair: true,
    };
  }

  // 1. Desktop app bundles, IDE extensions, and built-in shims (managed by parent app)
  const appOrIde = resolveAppOrIdeUpdateAction(item, id, src, pm);
  if (appOrIde) return appOrIde;

  // 2. Package-manager-first routing (never invoke native self-updaters on package-manager-owned binaries)
  const sysPm = resolveSystemPmUpdateAction(item, id, src, pm, isOpencodeV1);
  if (sysPm) return sysPm;

  // Project-local installs (checked BEFORE global pnpm/bun/npm handlers; NEVER fall through to global scope)
  const localAction = resolveLocalProjectUpdateAction(item, npmPackage, packageDir, src);
  if (localAction) return localAction;

  const jsOrPyAction = resolveJsAndPythonPmUpdateAction(item, npmPackage, src, pm);
  if (jsOrPyAction) return jsOrPyAction;

  const globalNpmAction = resolveGlobalNpmUpdateAction(item, id, npmPackage, src);
  if (globalNpmAction) return globalNpmAction;

  // 3. Native self-updaters & harness-specific defaults
  return resolveNativeHarnessUpdateAction(item, id, npmPackage, src, pm, isOpencodeV1);
}

/**
 * Build a safe removal action for a duplicate (or swappable primary) install.
 */
export function buildRemoveAction(meta, hitPath) {
  const src = typeof meta?.source === 'string' ? meta.source : '';
  const pm = typeof meta?.packageManager === 'string' ? meta.packageManager : null;
  if (
    pm === 'app-bundle' ||
    pm === 'ide-extension' ||
    pm === 'scoop' ||
    pm === 'winget' ||
    pm === 'homebrew' ||
    pm === 'pnpm' ||
    pm === 'volta' ||
    pm === 'mise' ||
    pm === 'asdf' ||
    pm === 'bun' ||
    pm === 'yarn' ||
    pm === 'local-ambiguous' ||
    src === 'scoop' ||
    src === 'winget' ||
    src === 'homebrew' ||
    src === 'mise' ||
    src === 'asdf' ||
    src === 'bun global' ||
    src.startsWith('pnpm') ||
    src.startsWith('volta') ||
    src.startsWith('local pnpm') ||
    src.startsWith('local yarn') ||
    src.startsWith('local bun') ||
    src.startsWith('local package') ||
    src.startsWith('app bundle') ||
    src.startsWith('IDE extension') ||
    (typeof hitPath === 'string' && (/\.app[\\/]contents[\\/]/i.test(hitPath) || /[\\/]windowsapps[\\/]/i.test(hitPath)))
  ) {
    // Never delete individual files inside app bundles, IDE extensions, or package-manager-owned directories during duplicate cleanup.
    return null;
  }
  if (meta.source?.startsWith('npm (') && meta.npmPackage) {
    const prefixArg = meta.npmPrefix ? ` --prefix ${meta.npmPrefix}` : '';
    return {
      type: 'npm-global',
      pkg: meta.npmPackage,
      prefix: meta.npmPrefix || null,
      label: `npm uninstall -g${prefixArg} ${meta.npmPackage}`,
    };
  }
  if (meta.source?.startsWith('local npm') && meta.packageDir) {
    if (meta.verifiedWrapper) {
      return {
        type: 'local-npm-dir',
        dir: meta.packageDir,
        pkg: meta.npmPackage || null,
        verifiedWrapper: true,
        binDir: path.join(meta.packageDir, 'node_modules', '.bin'),
        label: `Remove wrapper ${meta.packageDir} and clean User PATH entry`,
      };
    }
    if (meta.npmPackage) {
      return {
        type: 'npm-local',
        dir: meta.packageDir,
        pkg: meta.npmPackage,
        label: `npm uninstall ${meta.npmPackage} (in ${path.basename(meta.packageDir)})`,
      };
    }
    return null;
  }
  if (hitPath && fs.existsSync(hitPath)) {
    return {
      type: 'file',
      filePath: hitPath,
      label: `Delete ${hitPath}`,
    };
  }
  return null;
}
