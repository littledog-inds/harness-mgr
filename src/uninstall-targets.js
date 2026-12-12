// `hm uninstall` for desktop apps and harnesses (#637). Each plan names the package manager that owns
// the install (Homebrew cask/formula, winget, Flatpak, npm, uv...) and the command hm would run, or why
// the user must remove it by hand. Planning only reads; `uninstall.js` applies the plan after the #259 backup.

import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { HARNESS_CATALOG } from './catalog.js';
import { registryAppDesktopId } from './desktop-registry.js';
import { FLATPAK_APP_ID_RE, validateInstallAction } from './registry.js';

const TRUSTED_BREW_PREFIXES = ['/opt/homebrew', '/usr/local', '/home/linuxbrew/.linuxbrew'];
const WINGET_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const BREW_TOKEN_RE = /^[a-z0-9][a-z0-9._@-]{0,95}$/;

const tildify = (p, home, P = path) => {
  const rel = P.relative(home, p);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? `~/${rel.replaceAll('\\', '/')}` : p;
};
const make = (cmd, args) => ({ cmd, args, label: `${path.basename(cmd)} ${args.join(' ')}` });
const manual = (reason, extra = {}) => ({ status: 'manual', command: null, source: null, path: null, action: null, reason, ...extra });

function isDir(p, fsOps) {
  try {
    return fsOps.lstatSync(p).isDirectory();
  } catch {
    return false;
  }
}

const PLATFORM_INSTALL_FIELDS = {
  darwin: ['installMac', 'installUnix', 'install'],
  win32: ['installWin', 'install'],
  linux: ['installLinux', 'installUnix', 'install'],
};

/** The validated install action of `entry` for `cmd` (`brew`, `winget`, `flatpak`) on `platform`, if any. */
function pickInstall(entry, cmd, platform) {
  for (const raw of (PLATFORM_INSTALL_FIELDS[platform] || PLATFORM_INSTALL_FIELDS.linux).map((f) => entry?.[f])) {
    const act = validateInstallAction(raw);
    if (act && act.cmd === cmd) return act;
  }
  return null;
}

/** The Homebrew prefix whose `Caskroom/<token>` exists, or null. */
function findCaskPrefix(token, fsOps, prefixes = TRUSTED_BREW_PREFIXES) {
  if (!BREW_TOKEN_RE.test(token || '')) return null;
  return prefixes.find((prefix) => isDir(path.posix.join(prefix, 'Caskroom', token), fsOps)) || null;
}

/** `brew uninstall --cask <token>` when `realPath` lives in that cask's Caskroom directory. */
function caskActionForPath(realPath, token) {
  if (typeof realPath !== 'string' || !BREW_TOKEN_RE.test(token || '')) return null;
  const slash = realPath.replace(/\\/g, '/');
  const prefix = TRUSTED_BREW_PREFIXES.find((p) => slash.startsWith(`${p}/Caskroom/${token}/`));
  return prefix ? make(path.posix.join(prefix, 'bin', 'brew'), ['uninstall', '--cask', token]) : null;
}

/** `user` for a per-user copy (LocalAppData, MSIX), `machine` for Program Files, else null (hm cannot tell). */
function windowsInstallScope(app) {
  if (app.source === 'MSIX Store') return 'user';
  const p = String(app.installPath || '').replace(/\//g, '\\').toLowerCase();
  if (/^[a-z]:\\users\\[^\\]+\\appdata\\local\\/.test(p)) return 'user';
  if (/^[a-z]:\\program files(?: \(x86\))?\\/.test(p)) return 'machine';
  return null;
}

/**
 * The `.app` paths that `brew list --cask <token>` reports, from the trusted Homebrew binary, without a
 * shell and with auto-update off. Any failure returns no paths, so the plan stays manual.
 *
 * @feature subprocess
 * @boundary Runs the read-only `brew list --cask <token>` from a trusted Homebrew prefix (shell: false, 20 s timeout, auto-update off) to check that the cask owns the detected app bundle before planning its uninstall.
 */
function caskAppPaths(brewBin, token, opts) {
  if (typeof opts.brewListCask === 'function') return opts.brewListCask(brewBin, token) || [];
  const res = spawnSync(brewBin, ['list', '--cask', token], {
    shell: false,
    encoding: 'utf8',
    timeout: 20000,
    maxBuffer: 1024 * 1024,
    env: { ...process.env, HOMEBREW_NO_AUTO_UPDATE: '1', HOMEBREW_NO_ANALYTICS: '1', HOMEBREW_NO_ENV_HINTS: '1' },
  });
  if (res.status !== 0 || typeof res.stdout !== 'string') return [];
  // Lines look like `/Applications/Zed.app (1,234 files, 400MB)`.
  return res.stdout
    .split('\n')
    .map((l) => l.trim().replace(/\s+\([^()]*\)$/, ''))
    .filter((l) => l.startsWith('/') && /\.app$/i.test(l));
}

/**
 * Which package manager owns an installed desktop app, and the command that removes it.
 *
 * @param {any} item Registry/Discover app item (install actions come from it).
 * @param {any} app Scanned desktop app (installed).
 * @param {{ platform?: string, homeDir?: string, fs?: any, realpathSync?: (p: string) => string, brewPrefixes?: string[], brewListCask?: (brew: string, token: string) => string[] }} [opts]
 */
export function resolveAppUninstallAction(item, app, opts = {}) {
  const platform = opts.platform || process.platform;
  const fsOps = opts.fs || fs;
  // Paths follow the scanned platform, so a Linux or macOS plan reads the same on any host.
  const P = platform === 'win32' ? path.win32 : path.posix;
  const home = P.resolve(opts.homeDir || os.homedir());
  const shown = app.installPath ? tildify(app.installPath, home, P) : null;
  const base = { command: null, source: app.source || null, path: shown };
  if (app.headless) return manual('only its companion server is installed; remove it with the installer you used', base);
  if (platform === 'darwin') {
    const cask = pickInstall(item, 'brew', 'darwin');
    const token = cask?.args[1] === '--cask' ? cask.args[2] : null;
    const prefix = token ? findCaskPrefix(token, fsOps, opts.brewPrefixes) : null;
    // The cask must own the scanned bundle: `brew list --cask <token>` names the app path it installed.
    const brewBin = prefix ? path.posix.join(prefix, 'bin', 'brew') : null;
    const owned = brewBin && app.installPath ? caskAppPaths(brewBin, token, opts).includes(app.installPath) : false;
    if (owned) {
      const action = make(brewBin, ['uninstall', '--cask', token]);
      return { ...base, status: 'uninstall', source: 'brew cask', action, reason: `runs \`${action.label}\`` };
    }
    if (prefix) return manual(`Homebrew cask ${token} does not list ${shown}; remove it with \`brew uninstall --cask ${token}\` or move it to the Trash`, base);
    return manual(`${shown || 'the app'} is not a Homebrew cask; move it to the Trash`, base);
  }
  if (platform === 'win32') {
    const winget = pickInstall(item, 'winget', 'win32');
    const id = winget?.args[2];
    // Bind winget to the scope of the detected copy, so it can never remove a copy in the other scope.
    const scope = windowsInstallScope(app);
    if (id && WINGET_ID_RE.test(id) && scope) {
      const action = make('winget', ['uninstall', '--id', id, '-e', '--scope', scope]);
      return { ...base, status: 'uninstall', source: 'winget', action, reason: `runs \`${action.label}\`` };
    }
    return manual(`remove ${shown || 'it'} in Settings > Apps > Installed apps`, base);
  }
  // Linux: a per-user Flatpak or a Homebrew formula hm can remove; anything else belongs to the system.
  const flat = pickInstall(item, 'flatpak', 'linux');
  const appId = flat?.args[4];
  // Only when the detected copy IS the per-user Flatpak (its exported launcher), so another copy is never removed.
  const flatRoot = P.join(home, '.local', 'share', 'flatpak');
  const rel = app.installPath ? P.relative(flatRoot, app.installPath) : '..';
  const isUserFlatpakCopy = Boolean(appId) && !rel.startsWith('..') && !P.isAbsolute(rel) && P.basename(app.installPath).startsWith(`${appId}.`);
  if (appId && FLATPAK_APP_ID_RE.test(appId) && isUserFlatpakCopy && isDir(P.join(flatRoot, 'app', appId), fsOps)) {
    const action = make('flatpak', ['uninstall', '--user', '-y', appId]);
    return { ...base, status: 'uninstall', source: 'flatpak', action, reason: `runs \`${action.label}\`` };
  }
  const brew = pickInstall(item, 'brew', 'linux');
  if (brew && brew.args.length === 2 && app.installPath) {
    let real = app.installPath;
    try {
      real = (opts.realpathSync || fsOps.realpathSync)(app.installPath);
    } catch {}
    const slash = String(real).replace(/\\/g, '/');
    const prefix = TRUSTED_BREW_PREFIXES.find((p) => slash.startsWith(`${p}/Cellar/${brew.args[1]}/`));
    if (prefix) {
      const action = make(path.posix.join(prefix, 'bin', 'brew'), ['uninstall', brew.args[1]]);
      return { ...base, status: 'uninstall', source: 'brew', action, reason: `runs \`${action.label}\`` };
    }
  }
  if (app.source === 'Snap') return manual('installed as a Snap; run `sudo snap remove` for it', base);
  return manual('owned by the system package manager or a manual download; remove it with that tool', base);
}

/**
 * Plan the uninstall of a desktop app: find it with a desktop scan, then pick its owning manager.
 *
 * @param {any} item
 * @param {{ platform?: string, homeDir?: string, fs?: any, scanDesktop?: () => Promise<any>, brewPrefixes?: string[] }} [opts]
 */
export async function planAppUninstall(item, opts = {}) {
  const desktopId = registryAppDesktopId(item);
  const scan = opts.scanDesktop || (async () => (await import('./desktop.js')).scanDesktopApps({ cliCompanions: false }));
  const res = await scan();
  const app = (res?.installed || []).find((a) => String(a.id).toLowerCase() === desktopId) || null;
  if (!app) {
    return {
      app: { desktopId, installed: false },
      package: { status: 'not-found', command: null, source: null, path: null, action: null, reason: 'the desktop scan does not find it' },
      backupHarnessIds: [],
    };
  }
  const pkg = resolveAppUninstallAction(item, app, opts);
  const home = path.resolve(opts.homeDir || os.homedir());
  return {
    app: { desktopId, installed: true, installPath: app.installPath ? tildify(app.installPath, home) : null, source: app.source || null, version: app.version || null, _installPath: app.installPath || null },
    package: pkg,
    // The harness the app shares its config with (Claude Desktop -> Claude Code) is backed up first.
    backupHarnessIds: app.harnessId ? [app.harnessId] : [],
  };
}

/** The HARNESS_CATALOG entry for `item` (by id), or the item itself when it already lists commands. */
export function findHarnessEntry(item) {
  // Exact ids only: a custom `cli-gemini` harness is never planned as the built-in `gemini`.
  const id = String(item?.id || '').toLowerCase();
  return HARNESS_CATALOG.find((h) => h.id === id) || (Array.isArray(item?.commands) ? item : null);
}

/**
 * Turn a harness entry into the utility-shaped item `planPackageUninstall` takes: its commands, npm
 * packages and winget id become validated install actions, so the owning manager can be dispatched.
 * With `ownerText` (the active command's real path, plus a Windows shim's text), only the npm package
 * named there is listed; when several packages could own the command and none is named, none is listed.
 */
export function harnessPackageItem(h, ownerText = null) {
  const npm = (Array.isArray(h.npmPackages) ? h.npmPackages : []).filter((p) => typeof p === 'string');
  const slash = typeof ownerText === 'string' ? ownerText.replace(/\\/g, '/') : '';
  const active = npm.find((p) => slash.includes(`/node_modules/${p}/`));
  const pkgs = active ? [active] : ownerText !== null ? [] : npm.slice(0, 3);
  return {
    id: h.id,
    name: h.name,
    checkCmd: h.commands?.[0] || h.id,
    commands: h.commands || [h.id],
    ...(pkgs.length ? { install: validateInstallAction({ cmd: 'npm', args: ['install', '-g', ...pkgs] }) } : {}),
    ...(h.wingetId ? { installWin: validateInstallAction({ cmd: 'winget', args: ['install', '--id', h.wingetId, '-e'] }) } : {}),
    ...(h.brewFormula ? { brewFormula: h.brewFormula } : {}),
    // A validated catalog installer (Aider: `uv tool install aider-chat`) names the package for its manager.
    ...(validateInstallAction(h.defaultInstall) ? { defaultInstall: validateInstallAction(h.defaultInstall) } : {}),
  };
}

/**
 * Pin `npm uninstall -g` to the prefix that holds the active package (`<prefix>/lib/node_modules/<pkg>` on
 * POSIX, `<prefix>/node_modules/<pkg>` on Windows), so a second Node install's copy is never removed.
 * Without a prefix hm can prove, the plan becomes manual.
 */
function bindNpmPrefix(pkg, owner, activePath, opts) {
  const name = pkg.action.args[pkg.action.args.length - 1];
  const P = (opts.platform || process.platform) === 'win32' ? path.win32 : path.posix;
  const lines = String(owner).split('\n');
  const real = (lines[0] || '').replace(/\\/g, '/');
  const marker = `/node_modules/${name}/`;
  let prefix = null;
  const at = real.indexOf(marker);
  if (at > 0) {
    const before = real.slice(0, at);
    prefix = before.endsWith('/lib') ? before.slice(0, -4) : before;
  } else if (lines.slice(1).join('\n').replace(/\\/g, '/').includes(marker) && typeof activePath === 'string') {
    // A Windows shim names `%~dp0\node_modules\<pkg>`: the prefix is the shim's own directory.
    prefix = P.dirname(activePath).replace(/\\/g, '/');
  }
  if (!prefix || !P.isAbsolute(prefix) || /[\0\r\n]/.test(prefix)) {
    return { ...pkg, status: 'manual', action: null, reason: `hm cannot find the npm prefix of ${pkg.path}; remove it with \`npm uninstall -g ${name}\`` };
  }
  const home = P.resolve(opts.homeDir || os.homedir()).replace(/\\/g, '/');
  const shownPrefix = tildify(prefix, home, path.posix);
  const action = { cmd: 'npm', args: ['uninstall', '-g', '--prefix', prefix, name], label: `npm uninstall -g --prefix ${shownPrefix} ${name}` };
  return { ...pkg, action, reason: `runs \`${action.label}\`` };
}

/** The first 16 KB of a Windows npm shim (`.cmd`/`.ps1`/extensionless), which names the package path. */
function readShimText(activePath, opts) {
  if (typeof activePath !== 'string' || !/(?:\.cmd|\.ps1|[\\/][^.\\/]+)$/i.test(activePath)) return '';
  if (typeof opts.readShim === 'function') return String(opts.readShim(activePath) || '');
  let fd = null;
  try {
    fd = fs.openSync(activePath, 'r');
    const buf = Buffer.alloc(16384);
    return buf.toString('utf8', 0, fs.readSync(fd, buf, 0, buf.length, 0));
  } catch {
    return '';
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/**
 * Plan the uninstall of a harness through the manager that owns its active command.
 *
 * @param {any} item
 * @param {{ homeDir?: string, platform?: string, pathEnv?: string, resolveCommand?: (cmd: string) => string | null, classify?: (p: string) => string | null, realpathSync?: (p: string) => string, readShim?: (p: string) => string }} opts
 * @param {(item: any, opts: any) => Promise<any>} planPackage `planPackageUninstall` from uninstall.js.
 */
export async function planHarnessUninstall(item, opts, planPackage) {
  const h = findHarnessEntry(item);
  if (!h) {
    return { package: manual(`"${item?.id}" is not a known harness`), backupHarnessIds: [] };
  }
  const first = await planPackage(harnessPackageItem(h), opts);
  const activePath = first._activePath || null;
  let real = activePath;
  if (activePath) {
    try {
      real = (opts.realpathSync || fs.realpathSync)(activePath);
    } catch {}
  }
  // A Homebrew cask (Claude Code, Codex) keeps its binary in the Caskroom, which the formula path misses.
  const cask = activePath && first.status !== 'uninstall' ? caskActionForPath(real, h.brewCask) : null;
  let pkg = first;
  if (cask) {
    pkg = { ...first, status: 'uninstall', source: 'brew cask', action: cask, reason: `runs \`${cask.label}\`` };
  } else if (first.status === 'uninstall' && first.source === 'npm') {
    // Narrow `npm uninstall -g` to the package that owns the active command, never a second copy.
    const owner = `${real || ''}\n${readShimText(activePath, opts)}`;
    pkg = await planPackage(harnessPackageItem(h, owner), opts);
    if (pkg.status === 'uninstall') pkg = bindNpmPrefix(pkg, owner, activePath, opts);
    if (pkg.status !== 'uninstall') {
      pkg = { ...pkg, reason: `hm cannot tell which of ${h.npmPackages.join(', ')} owns ${pkg.path || first.path}; remove it with \`npm uninstall -g\`` };
    }
  } else if (first.status === 'manual' && (first.source === 'user-bin' || first.source === 'PATH')) {
    // A vendor install script (for example `~/.local/bin/claude`) has no package manager hm can call.
    const how = h.homepage ? `; see ${h.homepage} for its uninstall steps` : '';
    pkg = { ...first, reason: `${first.path} comes from the vendor installer${how}` };
  }
  return { package: pkg, backupHarnessIds: [h.id], harnessId: h.id, name: h.name };
}
