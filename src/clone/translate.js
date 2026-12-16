// @ts-check
// Cross-OS package-manager & install-action translation for harnesses, utilities, LSPs, and desktop apps (#664).

import { getEffectiveCatalog } from '../catalog.js';
import { getActiveRegistry, resolveRegistryInstallAction } from '../registry.js';
import { resolveHarnessInstallSpec } from '../install-spec.js';
import { isEntrySupportedInEnvironment } from '../discover.js';

/**
 * Classify a package manager / install source name from an install action or scanned item.
 *
 * @param {{ cmd?: string | null, args?: string[] } | null | undefined} action
 * @param {string | null | undefined} fallbackSource
 * @returns {string}
 */
export function inferPackageManagerName(action, fallbackSource = null) {
  const cmd = typeof action?.cmd === 'string' ? action.cmd.trim() : '';
  const args = Array.isArray(action?.args) ? action.args : [];
  if (cmd) {
    const base = (cmd.split(/[\\/]/).pop() || '').toLowerCase().replace(/\.(?:exe|cmd|bat)$/, '');
    if (base === 'brew') return args.includes('--cask') ? 'homebrew-cask' : 'homebrew';
    if (base === 'winget') return 'winget';
    if (base === 'scoop') return 'scoop';
    if (base === 'choco') return 'chocolatey';
    if (base === 'npm' || base === 'pnpm' || base === 'bun') return base;
    if (base === 'npx' && args.includes('skills')) return 'skills';
    if (base === 'uv' || base === 'uvx' || base === 'pip' || base === 'pipx') return base;
    if (base === 'cargo') return 'cargo';
    if (base === 'go') return 'go';
    if (base === 'apt' || base === 'apt-get' || base === 'dnf' || base === 'pacman' || base === 'apk' || base === 'zypper' || base === 'flatpak' || base === 'snap') {
      return base;
    }
    if (base === 'bash' || base === 'sh' || base === 'pwsh' || base === 'powershell') return 'script';
    return base;
  }
  const src = String(fallbackSource || '').trim().toLowerCase();
  return src || 'manual';
}

/**
 * Look up a catalog entry by kind & id across effective harnesses and active registry.
 *
 * @param {string} id
 * @param {'harness' | 'utility' | 'lsp' | 'app' | 'mcp' | 'skill'} kind
 * @param {{ registry?: any, catalog?: any[] }} [opts]
 * @returns {any | null}
 */
export function findCatalogEntryForTool(id, kind, opts = {}) {
  const norm = String(id || '').trim().toLowerCase();
  if (!norm) return null;
  const registry = opts.registry || getActiveRegistry({ readOnly: true });
  if (kind === 'harness') {
    const baseList = Array.isArray(opts.catalog) ? opts.catalog : getEffectiveCatalog();
    const regHarness = (registry?.harnesses || []).find((h) => String(h?.id || '').toLowerCase() === norm) || null;
    const baseHarness = baseList.find((h) => String(h?.id || '').toLowerCase() === norm) || null;
    if (!regHarness && !baseHarness) return null;
    return regHarness ? { ...baseHarness, ...regHarness } : baseHarness;
  }
  const listKey =
    kind === 'utility'
      ? 'utilities'
      : kind === 'lsp'
        ? 'lsps'
        : kind === 'app'
          ? 'apps'
          : kind === 'mcp'
            ? 'mcps'
            : 'skills';
  return (registry?.[listKey] || []).find((x) => String(x?.id || '').toLowerCase() === norm) || null;
}

const NPM_PKG_NAME_RE = /^(?:@[a-z0-9-~][a-z0-9-._~]{0,100}\/)?[a-z0-9-~][a-z0-9-._~]{0,100}$/;

function isSafeNpmPackageName(pkg) {
  if (typeof pkg !== 'string') return false;
  const trimmed = pkg.trim();
  if (!trimmed || trimmed.length > 214 || trimmed.startsWith('-') || trimmed.includes('..')) return false;
  return NPM_PKG_NAME_RE.test(trimmed);
}

/**
 * Translate a source-machine tool record into the target OS's native package-manager install action.
 *
 * @param {{ id: string, name?: string, source?: string, packageManager?: string, npmPackage?: string | null, homepage?: string | null }} item
 * @param {'harness' | 'utility' | 'lsp' | 'app'} kind
 * @param {{
 *   platform: string,
 *   isWsl?: boolean,
 *   brewCmd?: string | null,
 *   hasBrew?: boolean,
 *   nativePackageManager?: any,
 *   env?: Record<string, string | undefined>,
 *   registry?: any,
 *   catalog?: any[],
 * }} targetCtx
 * @returns {{
 *   id: string,
 *   name: string,
 *   kind: string,
 *   sourceManager: string,
 *   targetManager: string,
 *   translated: boolean,
 *   supported: boolean,
 *   installAction: { label: string, cmd: string | null, args: string[], cwd?: string } | null,
 *   nonCatalogNpm?: boolean,
 *   manualRequired: boolean,
 *   manualReason: string | null,
 *   homepage: string | null,
 *   docsUrl: string | null,
 * }}
 */
export function translateToolForTarget(item, kind, targetCtx) {
  const platform = targetCtx.platform || process.platform;
  const isWsl = Boolean(targetCtx.isWsl);
  const sourceManager = String(item.packageManager || item.source || 'unknown').toLowerCase();
  const entry = findCatalogEntryForTool(item.id, kind, targetCtx);

  if (!entry) {
    // Non-catalog npm package fallback when package metadata passes strict npm package-name validation
    if (typeof item.npmPackage === 'string' && isSafeNpmPackageName(item.npmPackage)) {
      const pkg = item.npmPackage.trim();
      const action = { label: `npm install -g ${pkg}@latest`, cmd: 'npm', args: ['install', '-g', `${pkg}@latest`] };
      return {
        id: item.id,
        name: item.name || item.id,
        kind,
        sourceManager,
        targetManager: 'npm',
        translated: sourceManager !== 'npm',
        supported: true,
        installAction: action,
        nonCatalogNpm: true,
        manualRequired: false,
        manualReason: null,
        homepage: item.homepage || null,
        docsUrl: null,
      };
    }
    return {
      id: item.id,
      name: item.name || item.id,
      kind,
      sourceManager,
      targetManager: 'manual',
      translated: false,
      supported: true,
      installAction: null,
      manualRequired: true,
      manualReason: 'Custom/non-catalog tool has no automated cross-OS installer.',
      homepage: item.homepage || null,
      docsUrl: null,
    };
  }

  const runtimeEnv = { platform, isWsl };
  if (kind === 'app' && isWsl) {
    return {
      id: entry.id,
      name: entry.name || item.name || entry.id,
      kind,
      sourceManager,
      targetManager: 'windows-host',
      translated: true,
      supported: false,
      installAction: null,
      manualRequired: true,
      manualReason: 'Desktop apps install on the Windows host rather than inside WSL.',
      homepage: entry.homepage || item.homepage || null,
      docsUrl: entry.docsUrl || null,
    };
  }

  if (!isEntrySupportedInEnvironment(entry, kind === 'harness' ? 'cli' : kind, runtimeEnv)) {
    return {
      id: entry.id,
      name: entry.name || item.name || entry.id,
      kind,
      sourceManager,
      targetManager: 'unsupported',
      translated: true,
      supported: false,
      installAction: null,
      manualRequired: true,
      manualReason: `${entry.name || entry.id} does not support ${isWsl ? 'WSL' : platform}.`,
      homepage: entry.homepage || item.homepage || null,
      docsUrl: entry.docsUrl || null,
    };
  }

  const resolveOpts = {
    platform,
    isWsl,
    ...(targetCtx.brewCmd !== undefined ? { brewCmd: targetCtx.brewCmd } : {}),
    ...(targetCtx.hasBrew !== undefined ? { hasBrew: targetCtx.hasBrew } : {}),
    ...(targetCtx.nativePackageManager !== undefined ? { nativePackageManager: targetCtx.nativePackageManager } : {}),
    ...(targetCtx.env ? { env: targetCtx.env } : {}),
  };

  let action = null;
  if (kind === 'harness') {
    const regAction = resolveRegistryInstallAction(entry, 'harness', resolveOpts);
    const hasPlatformSpecific =
      (platform === 'win32' && Boolean(entry.installWin)) ||
      (platform === 'darwin' && Boolean(entry.installMac || entry.installUnix)) ||
      (platform === 'linux' && Boolean(entry.installLinux || entry.installUnix));
    if (hasPlatformSpecific && regAction?.cmd) {
      action = regAction;
    } else {
      const spec = resolveHarnessInstallSpec(entry, {
        platform,
        brewCmd: targetCtx.brewCmd !== undefined ? targetCtx.brewCmd : platform === 'darwin' ? 'brew' : null,
        env: targetCtx.env,
      });
      action = spec?.cmd ? spec : regAction?.cmd ? regAction : null;
    }
  } else {
    const regAction = resolveRegistryInstallAction(entry, kind, resolveOpts);
    action = regAction?.cmd ? regAction : null;
  }

  const targetManager = action?.cmd ? inferPackageManagerName(action) : 'manual';
  const manualRequired = !action?.cmd;
  return {
    id: entry.id,
    name: entry.name || item.name || entry.id,
    kind,
    sourceManager,
    targetManager,
    translated: sourceManager !== targetManager,
    supported: true,
    installAction: action,
    manualRequired,
    manualReason: manualRequired
      ? `No native automated package manager installer available on ${isWsl ? 'WSL' : platform}; install manually.`
      : null,
    homepage: entry.homepage || item.homepage || null,
    docsUrl: entry.docsUrl || null,
  };
}
