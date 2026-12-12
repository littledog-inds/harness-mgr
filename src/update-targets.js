/**
 * Non-harness `hm update` targets (#632): utilities, language servers, and desktop apps, each updated
 * through the package manager that owns the installed copy. Harnesses keep their own path in
 * `src/cli/packages.js`; this module only builds and scans the other kinds.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createBinaryOwnerLookup, resolveBinaryOwnerUpdate, sanitizeBrewPkgName, sanitizeNpmPkgName, sanitizeWingetPackageId } from './scanner.js';
import { isRemoteUncPath } from './ecosystem/shared.js';
import { getSandboxProbeGuard } from './sandbox-probes.js';

export { UPDATE_TARGET_KINDS, parseUpdateTargetId, updateTargetAliases } from './update-target-id.js';

const HOMEBREW_PREFIXES = Object.freeze(['/opt/homebrew', '/usr/local']);
const FLATPAK_ID_RE = /^[A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+){2,}$/;
const SNAP_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

/** One printable line: control characters (C0, DEL, C1) become spaces. */
function singleLine(v) {
  return String(v ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .trim()
    .slice(0, 200);
}

function manual(label, note = null) {
  return { label, cmd: null, args: [], ...(note ? { note } : {}) };
}

/**
 * Create an LSP target builder with one lazy npm inventory for the lifetime of this scan.
 * @param {Record<string, any>} [opts] Options for binary ownership and discovery roots.
 */
export function createLspUpdateTargetResolver(opts = {}) {
  const env = opts.env || process.env;
  if (env.HM_SANDBOX_ROOT) {
    const guard = getSandboxProbeGuard(env);
    if (!guard) return (lsp) => buildLspUpdateTarget(lsp, { canReadOwner: () => false });
    // The sandbox classifier can read only the selected launcher's confined metadata.
    const fsOps = opts.fs || fs;
    const scopedFs = Object.fromEntries(['statSync', 'lstatSync', 'realpathSync', 'existsSync', 'readFileSync'].map((method) => [
      method, (p, ...args) => guard.contains(p) ? fsOps[method](p, ...args) : undefined,
    ]));
    opts = { ...opts, fs: scopedFs, canReadOwner: guard.contains, globalNpm: new Map(), disableHostDiscoveryRoots: true };
  }
  const scanOpts = { ...opts, ownerLookup: createBinaryOwnerLookup(opts) };
  return (lsp) => buildLspUpdateTarget(lsp, scanOpts);
}

/**
 * Build the update target for one scanned language server. The owning package manager comes from the
 * resolved binary (npm global, pnpm, Bun, Volta, Homebrew, Scoop, pipx, `uv tool`).
 *
 * @param {Record<string, any>} lsp Record from `scanLsps`.
 * @param {Record<string, any>} [opts] Forwarded to `resolveBinaryOwnerUpdate` (platform, roots, fs).
 */
export function buildLspUpdateTarget(lsp, opts = {}) {
  if (!lsp || typeof lsp !== 'object') return null;
  const binPath = typeof lsp.path === 'string' ? lsp.path : '';
  const base = {
    kind: 'lsp',
    // Names can come from project OpenCode config keys: never let control characters reach a terminal.
    id: singleLine(lsp.id || lsp.name || lsp.command || ''),
    name: singleLine(lsp.name || lsp.command || lsp.id || 'LSP'),
    command: lsp.command || null,
    installed: true,
    installedVersion: lsp.version || null,
    latestVersion: null,
    latestSource: { type: 'none' },
    updateStatus: 'managed',
    source: lsp.source || null,
    packageManager: null,
  };
  if (!base.id) return null;
  if (lsp.broken || lsp.workspaceRelative || !binPath) {
    return { ...base, updateStatus: 'unknown', updateAction: manual('Manual update required', 'The server binary was not found on this machine.') };
  }
  if (isRemoteUncPath(binPath)) return { ...base, updateAction: manual('Manual update required', 'This server uses a remote path.') };
  if (opts.canReadOwner && !opts.canReadOwner(binPath)) return { ...base, updateAction: manual('Manual update required') };
  // A server started through an interpreter (`node server.js`, `python -m ...`) records the interpreter's
  // path: its owner is the runtime, not the server, so upgrading it would not update the server.
  const exe = (binPath.split(/[\\/]/).pop() || '').toLowerCase().replace(/\.(?:exe|cmd|bat)$/, '');
  if (INTERPRETER_RE.test(exe)) {
    return { ...base, updateAction: manual('Manual update required', `This server runs through ${exe}; update the server package itself.`) };
  }
  // The catalog npm package (when valid) lets a Bun or npm global install be matched to its manifest.
  const npmPkg = sanitizeNpmPkgName(typeof lsp.npmPkg === 'string' ? lsp.npmPkg : '');
  const owner = resolveBinaryOwnerUpdate(binPath, { id: base.id, npmPackages: npmPkg ? [npmPkg] : [], installedVersion: base.installedVersion }, opts);
  if (!owner) return { ...base, updateAction: manual('Manual update required') };
  const { meta } = owner;
  let { updateAction } = owner;
  const pm = meta.packageManager || null;
  let packageName = meta.packageName || null;
  if (pm === 'homebrew') {
    // The formula is the Cellar directory the binary resolves into, not the command name (#632).
    const brew = homebrewFormulaForBinary(binPath, opts.fs || fs);
    packageName = brew?.formula || null;
    if (!brew) {
      updateAction = manual('Run `brew upgrade` manually', 'The owning Homebrew formula could not be read from the install path.');
    } else if (RUSTUP_FORMULAS.has(brew.formula)) {
      // A rustup proxy: the server is a toolchain component, so upgrading the rustup formula would not update it.
      updateAction = manual('rustup update', 'This server is a rustup toolchain component; run `rustup update` to update it.');
    } else {
      updateAction = { label: `${brew.brew} upgrade ${brew.formula}`, cmd: brew.brew, args: ['upgrade', brew.formula] };
    }
  }
  let latestSource = { type: 'none' };
  if (meta.npmPackage && updateAction?.cmd) latestSource = { type: 'npm', pkg: meta.npmPackage };
  else if ((pm === 'pipx' || pm === 'uv') && meta.packageName) latestSource = { type: 'pypi', pkg: meta.packageName };
  const pathMod = (opts.platform || process.platform) === 'win32' ? path.win32 : path.posix;
  let installRoot = meta.brewPrefix || meta.npmPrefix || meta.packageDir;
  if (!installRoot && updateAction?.cmd) {
    let launcher = binPath;
    if (pm === 'pipx' || pm === 'uv') {
      try {
        launcher = (opts.fs || fs).realpathSync(binPath);
      } catch {
        // Windows receipts can establish ownership even without a resolvable symlink.
      }
    }
    installRoot = pathMod.dirname(launcher);
  }
  return { ...base, source: meta.source || base.source, packageManager: pm, packageName, installRoot, latestSource, updateAction };
}

const RUSTUP_FORMULAS = new Set(['rustup', 'rustup-init']);
const INTERPRETER_RE =
  /^(?:node|nodejs|bun|deno|npx|bunx|pnpx|uvx|pipx|python\d*(?:\.\d+)?|pypy\d*|ruby|perl|java|dotnet|php|sh|bash|zsh|env|cmd|pwsh|powershell)$/;

/**
 * Resolve an update target's command outside the active project checkout before it runs (#632), so a
 * checkout-local `npm`, `pipx`, or `brew` shim on PATH never runs instead of the real manager.
 * Returns the target with the absolute command plus the checkout-filtered child `env`, or an error.
 *
 * @param {Record<string, any>} target
 * @param {(item: any, opts?: any) => any} resolveOutsideCheckout `resolveInstallItemOutsideCheckout` from utilities.js
 * @returns {{ ok: true, target: Record<string, any>, env?: Record<string, string|undefined> } | { ok: false, error: string }}
 */
export function resolveUpdateTargetOutsideCheckout(target, resolveOutsideCheckout) {
  const act = target?.updateAction;
  if (!act?.cmd) return { ok: true, target };
  const safe = resolveOutsideCheckout({ defaultInstall: { ...act } });
  if (!safe?.ok) return { ok: false, error: safe?.error || `Refused to run "${act.cmd}" from the current project checkout.` };
  const resolved = safe.item.defaultInstall;
  // Without a configured cwd the resolver returns its checked directory in `safe.cwd`: start the
  // manager there, never in the active checkout, where project-local config could steer it.
  const cwd = resolved.cwd || safe.cwd;
  return {
    ok: true,
    target: { ...target, updateAction: { ...act, cmd: resolved.cmd, ...(cwd ? { cwd } : {}) } },
    ...(safe.env ? { env: safe.env } : {}),
  };
}
const HOMEBREW_ROOTS = Object.freeze(['/opt/homebrew', '/usr/local', '/home/linuxbrew/.linuxbrew']);

/**
 * Owning Homebrew formula of a binary: the `<prefix>/Cellar/<formula>/` its realpath lands in, for a
 * trusted prefix only. Returns `{ formula, brew }` (the prefix's own `brew`) or null.
 * @param {string} binPath
 * @param {{ realpathSync?: (p: string) => string }} fsOps
 */
export function homebrewFormulaForBinary(binPath, fsOps = fs) {
  let real = String(binPath || '');
  try {
    if (typeof fsOps.realpathSync === 'function') real = fsOps.realpathSync(real);
  } catch {
    // If realpath fails, the supplied path can still name a formula under a known Cellar.
  }
  real = real.replace(/\\/g, '/');
  for (const root of HOMEBREW_ROOTS) {
    const head = `${root}/Cellar/`;
    if (!real.startsWith(head)) continue;
    const formula = sanitizeBrewPkgName(real.slice(head.length).split('/')[0] || '');
    return formula ? { formula, brew: `${root}/bin/brew` } : null;
  }
  return null;
}

function findArgAfter(args, flag) {
  if (!Array.isArray(args)) return null;
  const i = args.indexOf(flag);
  return i >= 0 && typeof args[i + 1] === 'string' ? args[i + 1] : null;
}

/** Cask token from a registry `installMac` action (`brew install --cask <token>`). */
export function caskFromInstallAction(act) {
  if (!act || path.posix.basename(String(act.cmd || '')) !== 'brew') return null;
  const args = Array.isArray(act.args) ? act.args : [];
  if (!args.includes('--cask')) return null;
  const token = args.filter((a) => typeof a === 'string' && !a.startsWith('-') && a !== 'install').pop();
  return sanitizeBrewPkgName(token || '');
}

/** WinGet id from a registry `installWin` action (`winget install --id <Id> -e`). */
export function wingetIdFromInstallAction(act) {
  if (!act || path.win32.basename(String(act.cmd || '')).toLowerCase().replace(/\.exe$/, '') !== 'winget') return null;
  return sanitizeWingetPackageId(findArgAfter(act.args, '--id') || '');
}

function linuxAppOwner(app, home) {
  const p = String(app?.installPath || '').replace(/\\/g, '/');
  const src = String(app?.source || '');
  if (src === 'Flatpak' || p.includes('/flatpak/exports/')) {
    const base = path.posix.basename(p).replace(/\.desktop$/, '');
    const appId = FLATPAK_ID_RE.test(base) ? base : null;
    if (!appId) return { manager: 'flatpak', action: manual('Update with `flatpak update`') };
    const userRoot = home ? `${home.replace(/\/+$/, '')}/.local/share/flatpak/` : null;
    if (userRoot && p.startsWith(userRoot)) {
      return {
        manager: 'flatpak',
        action: { label: `flatpak update --user -y --noninteractive ${appId}`, cmd: 'flatpak', args: ['update', '--user', '-y', '--noninteractive', appId] },
      };
    }
    // A system-wide Flatpak needs an administrator prompt: leave it to the user.
    return { manager: 'flatpak', action: manual(`flatpak update --system ${appId}`, 'System-wide Flatpak; run the command yourself (it needs administrator approval).') };
  }
  if (src === 'Snap' || p.startsWith('/snap/') || p.includes('/snapd/desktop/')) {
    const base = path.posix.basename(p).replace(/\.desktop$/, '').split('_')[0];
    const snap = SNAP_NAME_RE.test(base) ? base : null;
    return {
      manager: 'snap',
      action: manual(snap ? `sudo snap refresh ${snap}` : 'sudo snap refresh', 'Snap refreshes need root; run the command yourself.'),
    };
  }
  return null;
}

/**
 * Build the update target for one detected desktop app. The owner comes from the registry's install
 * metadata plus on-disk evidence: a Homebrew Caskroom entry on macOS, a WinGet id for a non-Store
 * install on Windows, or a Flatpak/Snap location on Linux. Every other app updates itself.
 *
 * @param {Record<string, any>} app Record from `scanDesktopApps`.
 * @param {Record<string, any>|null} regEntry Matching registry `apps[]` entry (by `desktopId`).
 * @param {{ platform?: string, home?: string, fs?: Pick<typeof fs, 'statSync'> }} [opts]
 */
export function buildAppUpdateTarget(app, regEntry, opts = {}) {
  if (!app || typeof app !== 'object' || !app.id) return null;
  const platform = opts.platform || process.platform;
  const fsOps = opts.fs || fs;
  const base = {
    kind: 'app',
    id: singleLine(app.id),
    name: singleLine(app.name || app.id),
    installed: true,
    installedVersion: app.version && app.version !== 'installed' ? app.version : null,
    latestVersion: null,
    latestSource: { type: 'none' },
    updateStatus: 'managed',
    source: app.source || null,
    packageManager: null,
    registryId: regEntry?.id || null,
  };
  const selfUpdating = manual('Updates itself (in-app updater)', `${base.name} is not managed by a package manager hm can drive.`);
  if (platform === 'darwin') {
    const cask = caskFromInstallAction(regEntry?.installMac);
    const prefix = cask
      ? HOMEBREW_PREFIXES.find((root) => {
          try {
            return fsOps.statSync(path.posix.join(root, 'Caskroom', cask)).isDirectory();
          } catch {
            return false;
          }
        })
      : null;
    if (!cask || !prefix) return { ...base, updateAction: selfUpdating };
    const brew = path.posix.join(prefix, 'bin', 'brew');
    return {
      ...base,
      packageManager: 'homebrew',
      packageName: cask,
      brewPrefix: prefix,
      updateAction: { label: `${brew} upgrade --cask ${cask}`, cmd: brew, args: ['upgrade', '--cask', cask] },
    };
  }
  if (platform === 'win32') {
    if (base.source === 'MSIX Store') return { ...base, updateAction: manual('Updates through the Microsoft Store') };
    const wingetId = wingetIdFromInstallAction(regEntry?.installWin);
    if (!wingetId) return { ...base, updateAction: selfUpdating };
    return {
      ...base,
      packageManager: 'winget',
      packageName: wingetId,
      updateAction: { label: `winget upgrade --id ${wingetId} -e`, cmd: 'winget', args: ['upgrade', '--id', wingetId, '-e'] },
    };
  }
  const owner = linuxAppOwner(app, opts.home || '');
  if (!owner) return { ...base, updateAction: selfUpdating };
  return { ...base, packageManager: owner.manager, updateAction: owner.action };
}

/** The registry `apps[]` entry for a desktop app id (registry entries link back through `desktopId`). */
export function findRegistryAppEntry(registry, desktopId) {
  const want = String(desktopId || '').toLowerCase();
  if (!want) return null;
  return (Array.isArray(registry?.apps) ? registry.apps : []).find((a) => String(a?.desktopId || '').toLowerCase() === want) || null;
}

/**
 * Parse `brew outdated --json=v2` output into `Map<name, latestVersion>` for casks or formulae, or null
 * when the output is not a JSON object (a failed check, never "nothing outdated").
 * @param {string} stdout
 * @param {'cask'|'formula'} [kind]
 */
export function parseBrewOutdated(stdout, kind = 'cask') {
  const out = new Map();
  let data;
  try {
    data = JSON.parse(String(stdout || ''));
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object') return null;
  const list = kind === 'formula' ? data?.formulae : data?.casks;
  for (const c of Array.isArray(list) ? list : []) {
    // Tapped formulae report `vendor/tap/name`: every segment must be safe, and the last one is the
    // installed (Cellar) name the targets carry.
    const parts = typeof c?.name === 'string' ? c.name.split('/') : [];
    if (parts.length === 0 || parts.length > 3 || parts.some((seg) => !sanitizeBrewPkgName(seg))) continue;
    const name = parts[parts.length - 1];
    const latest = typeof c.current_version === 'string' ? c.current_version.split(',')[0].trim() : '';
    out.set(name, latest || null);
  }
  return out;
}
