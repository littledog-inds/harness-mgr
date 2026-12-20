import fs from 'node:fs';
import path from 'node:path';
import { IS_WIN } from '../platform.js';
import { deriveWingetUpgradeAction, pickValidatedWingetUpgrade } from '../winget-owner.js';
import { buildNodeUtilityAction, resolveNodeWingetUninstallId } from '../node-utility.js';
import { resolveRegistryInstallAction, validateInstallAction } from '../registry.js';
import { buildStandaloneRustupUpdateAction } from '../utility-version-helpers.js';
import { normalizeCrossPlatformPath, SAFE_NPM_PKG_RE } from './paths.js';
import {
  TRUSTED_BREW_PREFIXES,
  isGlobalScoopPath,
  isOsManagedUtilitySource,
  resolveBrewKeg,
  resolveScoopApp,
} from './os-owners.js';
import {
  classifyExternalManagedPath,
  detectBundledUtilityHarness,
  hasPyvenvCfgForExecutable,
  isStandaloneUvExecutable,
} from './classify.js';
import { cloneInstallAction } from './installers.js';

function deriveUvUpgradeAction(rawAct) {
  const validated = validateInstallAction(rawAct);
  if (
    !validated ||
    validated.cmd !== 'uv' ||
    validated.args.length !== 3 ||
    validated.args[0] !== 'tool' ||
    validated.args[1] !== 'install'
  ) {
    return null;
  }
  const pkg = validated.args[2];
  return {
    cmd: 'uv',
    args: ['tool', 'upgrade', pkg],
    label: `uv tool upgrade ${pkg}`,
  };
}

function pickValidatedActionByCmd(u, targetCmd, platform = process.platform) {
  // Keep existing owner matches first. A Unix fallback can own the binary even when
  // a fresh install would prefer Homebrew (e.g. Cargo-installed Atuin on macOS).
  const candidates = [u?.install];
  if (platform === 'win32') candidates.push(u?.installWin);
  if (platform === 'darwin') candidates.push(u?.installMac, u?.installUnix);
  if (platform === 'linux' || platform === 'wsl') candidates.push(u?.installLinux, u?.installUnix);
  for (const cand of candidates) {
    const validated = validateInstallAction(cand);
    if (validated && validated.cmd === targetCmd) {
      return cloneInstallAction(validated);
    }
  }
  return null;
}

/**
 * Return a human-readable explanation when an installed utility's automatic `updateAction` is withheld (`null`).
 */
export function buildUtilityUpdateWithheldReason({
  source = null,
  activePath = null,
  bundledByHarnessName = null,
  inExcludedCheckout = false,
  platform = process.platform,
  existsSync = null,
  osPackageName = null,
  updateGuidance = null,
} = {}) {
  if (inExcludedCheckout) {
    return 'Binary lives inside the current project checkout — automatic update is withheld for safety.';
  }
  if (isOsManagedUtilitySource(source) && source !== 'system') {
    const pkgNote = osPackageName ? ` (package ${osPackageName})` : '';
    return updateGuidance
      ? `Managed by ${source}${pkgNote} — update with \`${updateGuidance}\`.`
      : `Managed by ${source}${pkgNote} — update it with ${source}.`;
  }
  if (source === 'choco') {
    return updateGuidance
      ? `Managed by Chocolatey — update with \`${updateGuidance}\` from an elevated shell.`
      : 'Managed by Chocolatey — run `choco upgrade` to update.';
  }
  const isWin = platform === 'win32';
  const bundledLabel =
    typeof bundledByHarnessName === 'string' && bundledByHarnessName.trim()
      ? bundledByHarnessName.trim()
      : typeof source === 'string' && source.startsWith('bundled (') && source.endsWith(')')
        ? source.slice('bundled ('.length, -1).trim()
        : null;
  if (bundledLabel) {
    return `Bundled with ${bundledLabel} — update ${bundledLabel} or install a standalone copy.`;
  }
  if (source === 'brew') {
    return 'Managed by Homebrew — upgrade this package via Homebrew (`brew upgrade <formula>`).';
  }
  if (source === 'scoop') {
    return 'Managed by Scoop — upgrade this package via Scoop (`scoop update <app>`).';
  }
  if (source === 'winget') {
    return 'Managed by WinGet — upgrade this package via WinGet (`winget upgrade <id>`).';
  }
  if (source === 'bun') {
    return 'Installed via Bun — update with `bun update -g`.';
  }
  if (source === 'cargo') {
    return 'Installed via Cargo — update with `cargo install` or check the project homepage.';
  }
  if (source === 'go') {
    return 'Installed via Go — update with `go install` or check the project homepage.';
  }
  if (source === 'npm') {
    return 'Installed via npm — update manually with `npm update -g`.';
  }
  if (source === 'uv') {
    return 'Managed by uv tool — run `uv tool upgrade` to update.';
  }
  const existsSyncFn =
    typeof existsSync === 'function'
      ? existsSync
      : platform === process.platform
        ? fs.existsSync
        : null;
  if (activePath && hasPyvenvCfgForExecutable(activePath, { isWin, existsSyncFn })) {
    return 'Managed by a Python virtualenv (pyvenv.cfg) — update via pip inside that environment.';
  }
  const extManaged = activePath ? classifyExternalManagedPath(activePath, isWin) : null;
  if (extManaged) {
    if (extManaged.kind === 'system') {
      return `Managed by system package manager (${extManaged.dir}) — update via your OS package manager.`;
    }
    if (extManaged.kind === 'nix') {
      return 'Managed by Nix — update via your Nix profile or flake.';
    }
    if (extManaged.kind === 'snap') {
      return 'Managed by Snap — run `snap refresh` to update.';
    }
    if (extManaged.kind === 'chocolatey') {
      return 'Managed by Chocolatey — run `choco upgrade` to update.';
    }
    if (extManaged.kind === 'python') {
      return 'Managed by a Python environment — update via pip, pipx, or conda.';
    }
    if (extManaged.kind === 'shim') {
      return 'Managed by a version manager shim — update through your version manager.';
    }
    if (extManaged.kind === 'brew') {
      return 'Managed by Homebrew — upgrade this package via Homebrew (`brew upgrade <formula>`).';
    }
    if (extManaged.kind === 'scoop') {
      return 'Managed by Scoop — upgrade this package via Scoop (`scoop update <app>`).';
    }
    if (extManaged.kind === 'winget') {
      return 'Managed by WinGet — upgrade this package via WinGet (`winget upgrade <id>`).';
    }
  }
  if (source === 'user-bin') {
    return 'Installed manually in user bin — update manually.';
  }
  return 'Managed externally on PATH — update via the tool that installed it.';
}

export function buildUtilityUpdateAction(u, source = null, opts = {}) {
  if (u?.id === 'util-node') {
    return source?.startsWith('bundled (') ? null : buildNodeUtilityAction(u, opts);
  }
  const isWin = typeof opts.platform === 'string' ? opts.platform === 'win32' : IS_WIN;
  const hasSafeNpm = typeof u?.npmPkg === 'string' && SAFE_NPM_PKG_RE.test(u.npmPkg.trim());
  const makeValidatedNpm = () => {
    if (!hasSafeNpm) return null;
    const pkg = u.npmPkg.trim();
    const candidate = {
      cmd: 'npm',
      args: ['install', '-g', `${pkg}@latest`],
      label: `npm install -g ${pkg}@latest`,
    };
    return validateInstallAction(candidate) ? candidate : null;
  };

  const toUpdateAction = (rawAct) => {
    const validated = validateInstallAction(rawAct);
    if (!validated) return null;
    if (validated.cmd === 'uv') return deriveUvUpgradeAction(validated);
    if (validated.cmd === 'winget') return deriveWingetUpgradeAction(validated);
    return cloneInstallAction(validated);
  };

  // For installed utilities (source !== null), only offer an automatic update command when
  // the detected package manager owns the active binary (never overwrite distro /usr/bin, brew, etc.).
  if (source !== null && source !== undefined) {
    if (typeof source === 'string' && source.startsWith('bundled (')) return null;
    const ownerAction = () => pickValidatedActionByCmd(u, source, opts.platform);
    if (source === 'npm') return makeValidatedNpm() || ownerAction();
    // Select cargo action directly even on Windows where installWin (WinGet) is preferred for fresh installs.
    if (source === 'cargo') {
      const cargoAct = ownerAction();
      if (cargoAct) return cargoAct;
    }
    if (source === 'go') return ownerAction();
    if (source === 'winget') return isWin ? pickValidatedWingetUpgrade(u) : null;
    if (source === 'uv') return deriveUvUpgradeAction(ownerAction());
    if (source === 'brew' && !isWin && opts.activePath) {
      // `brew upgrade <formula>` needs no sudo and only touches the keg that owns the active binary.
      // Run the brew that owns the keg (an Intel and an ARM Homebrew can coexist); a custom prefix is
      // guidance only.
      const keg = resolveBrewKeg(opts.activePath, opts);
      if (!keg || !TRUSTED_BREW_PREFIXES.has(keg.prefix)) return null;
      return {
        cmd: path.posix.join(keg.prefix, 'bin', 'brew'),
        args: ['upgrade', keg.formula],
        label: `brew upgrade ${keg.formula}`,
      };
    }
    if (source === 'scoop' && isWin && opts.activePath && !isGlobalScoopPath(opts.activePath)) {
      // User-scope Scoop only: a global Scoop app needs an elevated shell.
      const app = resolveScoopApp(opts.activePath, opts);
      return app ? { cmd: 'scoop', args: ['update', app], label: `scoop update ${app}` } : null;
    }
    if (isStandaloneUvExecutable(u, source, opts)) {
      const cmd = typeof opts.activePath === 'string' && opts.activePath.trim() ? opts.activePath.trim() : 'uv';
      return { cmd, args: ['self', 'update'], label: 'uv self update' };
    }
    // OS package managers (apt/dnf/yum/zypper/pacman/apk/snap/nix/port/system), choco, bun, or
    // unknown ownership: no automatic update; standalone `util-rustup` self-updates via `rustup self update`.
    return buildStandaloneRustupUpdateAction(u, source, opts, { detectBundled: detectBundledUtilityHarness, classifyExternal: classifyExternalManagedPath, hasPyvenvCfg: hasPyvenvCfgForExecutable, normalizePath: normalizeCrossPlatformPath });
  }

  // Uninstalled catalog metadata fallback
  if (hasSafeNpm) {
    return makeValidatedNpm();
  }
  const resolved = resolveRegistryInstallAction(u, 'utility', opts);
  const resolvedUpd = toUpdateAction(resolved);
  if (resolvedUpd) return resolvedUpd;
  const primaryUpd = toUpdateAction(u?.install);
  if (primaryUpd) return primaryUpd;
  if (isWin) {
    const winFallback = toUpdateAction(u?.installWin);
    if (winFallback) return winFallback;
  }
  return null;
}

/**
 * The command that uninstalls a catalog utility, LSP or MCP package through the package manager that
 * owns its active binary (#614), or null when hm cannot do it safely (OS packages, `go install`,
 * bundled copies, unknown owners). Package names come only from validated catalog install actions.
 *
 * @param {any} u Catalog/Discover item.
 * @param {string | null} source `classifyUtilitySource` result for the active binary.
 * @param {{ platform?: string, activePath?: string, realpathSync?: Function, readFileSync?: Function }} [opts]
 * @returns {{ cmd: string, args: string[], label: string } | null}
 */
export function buildUtilityUninstallAction(u, source, opts = {}) {
  const isWin = typeof opts.platform === 'string' ? opts.platform === 'win32' : IS_WIN;
  if (typeof source !== 'string' || source.startsWith('bundled (')) return null;
  const pick = (cmd) => {
    for (const cand of [u?.install, u?.installWin, u?.installMac, u?.installUnix, u?.installLinux, u?.defaultInstall]) {
      const v = validateInstallAction(cand);
      if (v && v.cmd === cmd) return v;
    }
    return null;
  };
  const make = (cmd, args) => ({ cmd, args, label: `${path.basename(cmd)} ${args.join(' ')}` });
  if (source === 'npm') {
    // `pkg@latest` -> `pkg`; a scoped name keeps its leading `@`.
    const strip = (spec) => spec.replace(/(?!^)@[^/]*$/, '');
    const pkgs =
      typeof u?.npmPkg === 'string' && SAFE_NPM_PKG_RE.test(u.npmPkg.trim())
        ? [u.npmPkg.trim()]
        : (pick('npm')?.args.slice(2) || []).map(strip).filter((p) => SAFE_NPM_PKG_RE.test(p));
    return pkgs.length ? make('npm', ['uninstall', '-g', ...pkgs]) : null;
  }
  if (source === 'uv') {
    const pkg = pick('uv')?.args[2]?.split(/[[<>=!~;@ ]/)[0];
    return pkg ? make('uv', ['tool', 'uninstall', pkg]) : null;
  }
  if (source === 'cargo') {
    const comp = pick('rustup');
    if (comp) return make('rustup', ['component', 'remove', comp.args[2]]);
    const crate = pick('cargo')?.args[1];
    return crate ? make('cargo', ['uninstall', crate]) : null;
  }
  if (source === 'winget') {
    const id = !isWin
      ? null
      : u?.id === 'util-node'
        ? resolveNodeWingetUninstallId(u, opts)
        : pick('winget')?.args[2];
    return id ? make('winget', ['uninstall', '--id', id, '-e']) : null;
  }
  if (source === 'brew' && !isWin && opts.activePath) {
    const keg = resolveBrewKeg(opts.activePath, opts);
    if (!keg || !TRUSTED_BREW_PREFIXES.has(keg.prefix)) return null;
    // Only the formula the catalog installs (or one named after the command): a binary from a bigger
    // keg such as `llvm` must never take the whole toolchain with it.
    const brewInstall = pick('brew');
    const owned = new Set([brewInstall?.args.length === 2 ? brewInstall.args[1] : null, u?.brewFormula, u?.checkCmd].filter(Boolean));
    if (!owned.has(keg.formula)) return null;
    return make(path.posix.join(keg.prefix, 'bin', 'brew'), ['uninstall', keg.formula]);
  }
  if (source === 'scoop' && isWin && opts.activePath && !isGlobalScoopPath(opts.activePath)) {
    const app = resolveScoopApp(opts.activePath, opts);
    return app ? make('scoop', ['uninstall', app]) : null;
  }
  return null;
}
