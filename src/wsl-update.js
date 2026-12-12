/**
 * Owning-manager update commands for harnesses inside WSL (#632).
 *
 * The probe reports each command's path and its resolved (`readlink -f`) target. That target names the
 * owner: an npm/pnpm/Bun/Volta global package, a pipx venv, a `uv tool` environment, a Linuxbrew
 * formula, a distro package, or a native install. The update then runs through that owner, so an
 * npm-installed `claude` is not re-installed natively and a pipx `aider` is not handed to `uv`.
 * Pure functions only: nothing here touches the host filesystem.
 */
import { posix } from 'node:path';
import { resolveUpdateAction, sanitizeBrewPkgName, sanitizeNpmPkgName } from './scanner.js';
import { detectPythonToolOwnerFromPath } from './python-tool-owner.js';

const SYSTEM_DIR_RE = /^\/(?:usr\/)?s?bin\//;
const SCRIPT_INSTALL_RE = /^\s*(?:curl|wget)\s/;

/** POSIX single-quote one argument when it is not a plain word. */
export function shQuote(arg) {
  const s = String(arg);
  return /^[A-Za-z0-9@%+=:,./_-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

function npmPackageFromPath(real) {
  const m = real.match(/\/node_modules\/((?:@[^/]+\/)?[^/]+)\//);
  return m ? sanitizeNpmPkgName(m[1]) : null;
}

/**
 * Classify who owns a WSL command from its path and resolved target.
 * @param {string} binPath Command path found on the WSL PATH.
 * @param {string} [realPath] `readlink -f` of that path (empty when the probe could not resolve it).
 * @returns {{ manager: string, packageName?: string|null, prefix?: string|null }}
 */
export function classifyWslInstall(binPath, realPath = '') {
  const bin = String(binPath || '');
  const real = String(realPath || '') || bin;
  const py = detectPythonToolOwnerFromPath(real) || detectPythonToolOwnerFromPath(bin);
  if (py) return { manager: py.manager, packageName: py.packageName };
  // Version-manager shims are regular files, so `readlink -f` does not reach the package: leave them manual.
  if (/\/\.volta\/bin\//.test(bin) || real.endsWith('/volta-shim')) return { manager: 'volta-shim' };
  if (/\/(?:\.asdf|\.local\/share\/mise|\.mise)\/shims\//.test(bin)) return { manager: 'version-shim' };
  // A Linuxbrew formula that bundles npm packages under its own libexec is still owned by the formula.
  const brewCellar = real.match(/^\/home\/linuxbrew\/\.linuxbrew\/Cellar\/([^/]+)\//) || real.match(/\/\.linuxbrew\/Cellar\/([^/]+)\//);
  if (brewCellar && !/^node(?:@\d+)?$/.test(brewCellar[1])) {
    return { manager: 'homebrew', packageName: sanitizeBrewPkgName(brewCellar[1]) };
  }
  const pkg = npmPackageFromPath(real);
  if (pkg) {
    // Only a global package root proves a global install; a project's node_modules stays manual.
    if (real.includes('/.volta/tools/image/packages/')) return { manager: 'volta', packageName: pkg };
    if (real.includes('/.bun/install/global/node_modules/')) return { manager: 'bun', packageName: pkg };
    if (/\/pnpm\/global\/\d+\/node_modules\//.test(real)) return { manager: 'pnpm', packageName: pkg };
    const idx = real.indexOf('/lib/node_modules/');
    if (idx > 0) return { manager: 'npm', packageName: pkg, prefix: real.slice(0, idx) };
    return { manager: 'project-local', packageName: pkg };
  }
  if (/\/(?:\.local\/share\/pnpm|\.pnpm-global)\//.test(bin)) return { manager: 'pnpm-shim' };
  if (real.includes('/.cargo/bin/')) return { manager: 'cargo' };
  if (real.startsWith('/snap/') || bin.startsWith('/snap/')) return { manager: 'snap' };
  if (SYSTEM_DIR_RE.test(real)) return { manager: 'system' };
  return { manager: 'native' };
}

function npmAllowed(entry, pkg) {
  const allowed = new Set(Array.isArray(entry?.npmPackages) ? entry.npmPackages : []);
  if (entry?.latestSource?.type === 'npm' && entry.latestSource.pkg) allowed.add(entry.latestSource.pkg);
  return allowed.has(pkg);
}

function actionToScript(action) {
  if (!action?.cmd) return null;
  const args = Array.isArray(action.args) ? action.args : [];
  if (action.cmd === 'bash' && args[0] === '-lc' && typeof args[1] === 'string') return args[1];
  return [action.cmd, ...args].map(shQuote).join(' ');
}

/**
 * Build the WSL update for one detected harness.
 *
 * @param {Record<string, any>} entry Catalog harness.
 * @param {{ manager: string, packageName?: string|null, prefix?: string|null }} owner From `classifyWslInstall`.
 * @param {{ path?: string, version?: string|null, hasPrefixNpm?: boolean }} [probe] The command, version, and npm runtime check from the distro.
 * @returns {{ label: string|null, owner: string, note: string|null }} `label` is the bash script to run, or null (manual).
 */
export function buildWslUpdate(entry, owner, probe = {}) {
  const m = owner?.manager || 'native';
  const pkg = owner?.packageName || null;
  const done = (label, note = null) => ({ label, owner: m, note });
  if (m === 'pipx') return pkg ? done(`pipx upgrade ${shQuote(pkg)}`) : done(null, 'pipx install; run `pipx upgrade` yourself.');
  if (m === 'uv') return pkg ? done(`uv tool upgrade ${shQuote(pkg)}`) : done(null, 'uv tool install; run `uv tool upgrade` yourself.');
  if (m === 'volta-shim') return done(null, 'Volta shim; update the package with `volta install <package>@latest`.');
  if (m === 'pnpm-shim') return done(null, 'pnpm shim; update the package with `pnpm add -g <package>@latest`.');
  if (m === 'version-shim') return done(null, 'Version-manager shim (asdf or mise); update the tool through that manager.');
  if (m === 'project-local') return done(null, 'Installed inside a project; update it in that project.');
  if (m === 'npm' || m === 'pnpm' || m === 'bun' || m === 'volta') {
    if (!pkg || !npmAllowed(entry, pkg)) {
      return done(null, `Installed from an npm package hm does not expect for ${entry?.name || 'this harness'}; update it yourself.`);
    }
    // OpenCode 1.x (`opencode-ai`) and 2.x (`@opencode/cli`) both ship `opencode`: a plain upgrade stays on 1.x.
    if (entry?.id === 'opencode' && pkg === 'opencode-ai') {
      return done(null, 'OpenCode 1.x (`opencode-ai`): uninstall it, then install `@opencode/cli@latest` with the same package manager.');
    }
    if (m === 'pnpm') return done(`pnpm add -g ${shQuote(`${pkg}@latest`)}`);
    if (m === 'bun') return done(`bun add -g ${shQuote(`${pkg}@latest`)}`);
    if (m === 'volta') return done(`volta install ${shQuote(`${pkg}@latest`)}`);
    const prefix = owner.prefix;
    if (
      !probe.hasPrefixNpm || typeof prefix !== 'string' || !posix.isAbsolute(prefix) ||
      posix.normalize(prefix) !== prefix || /[:\x00-\x1f\x7f]/.test(prefix) || /^\/mnt\/[a-z](?:\/|$)/i.test(prefix)
    ) {
      return done(null, 'No verified Node and npm in the package prefix. Update it with its owning npm installation.');
    }
    const bin = prefix + '/bin';
    // Pin npm and its interpreter, including the Node used by package lifecycle scripts.
    return done(`PATH=${shQuote(bin)}:"$PATH" ${shQuote(bin + '/node')} ${shQuote(bin + '/npm')} install -g --prefix ${shQuote(prefix)} ${shQuote(`${pkg}@latest`)}`);
  }
  if (m === 'homebrew') return pkg ? done(`brew upgrade ${shQuote(pkg)}`) : done(null, 'Linuxbrew install; run `brew upgrade` yourself.');
  if (m === 'cargo') return done(null, 'Installed with cargo; reinstall it with `cargo install`.');
  if (m === 'snap') return done(null, 'Snap package; run `sudo snap refresh` yourself.');
  if (m === 'system') return done(null, 'Distro package; update it with the distro package manager (for example `sudo apt upgrade`).');
  // Native install: the harness's own self-updater, else its official script installer, which owns the copy.
  const scriptInstall = typeof entry?.wslInstall === 'string' && SCRIPT_INSTALL_RE.test(entry.wslInstall) ? entry.wslInstall.trim() : null;
  const action = resolveUpdateAction({
    ...entry,
    source: 'native (WSL)',
    packageManager: 'native',
    npmPackage: null,
    packageDir: null,
    // The probed version picks version-specific updaters (OpenCode 1.x needs `opencode upgrade --major`).
    installedVersion: typeof probe.version === 'string' ? probe.version : null,
    defaultInstall: scriptInstall ? { label: scriptInstall, cmd: 'bash', args: ['-lc', scriptInstall] } : null,
  });
  // A self-updater runs from the probed path: the probe may have found it outside the login PATH.
  // Any declared command alias counts (OpenCode probes as `opencode` or `opencode2`).
  const probedPath = typeof probe.path === 'string' && probe.path.startsWith('/') ? probe.path : null;
  const aliases = new Set(Array.isArray(entry?.commands) ? entry.commands : []);
  const probedName = probedPath ? probedPath.split('/').pop() : null;
  const isSelf = (cmd) => cmd === probedName || (aliases.has(cmd) && aliases.has(probedName));
  const runAction =
    probedPath && action?.cmd && !action.cmd.includes('/') && isSelf(action.cmd) ? { ...action, cmd: probedPath } : action;
  const script = actionToScript(runAction);
  if (script) return done(script);
  if (scriptInstall) return done(scriptInstall);
  return done(null, action?.note || 'No update command is known for this install; update it yourself.');
}
