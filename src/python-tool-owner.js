/**
 * Find which Python tool manager (pipx or `uv tool`) owns an installed command (#632).
 *
 * pipx and `uv tool` both link their entry points into `~/.local/bin`, so the bin directory alone
 * does not name the owner. The resolved link target names it on POSIX; on Windows (where both copy
 * the launcher) the manager's own receipt file names it: `pipx_metadata.json` in a pipx venv,
 * `uv-receipt.toml` in a uv tool environment. Receipts are never used on POSIX.
 */
import fs from 'node:fs';
import path from 'node:path';
import { getEnvCaseInsensitive } from './win-system-exe.js';

const PY_PKG_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,98}[A-Za-z0-9])?$/;

/** Return a PEP 508 project name, or null when the value is not a plain, safe name. */
export function sanitizePythonPkgName(name) {
  if (typeof name !== 'string') return null;
  const trimmed = name.trim();
  return PY_PKG_RE.test(trimmed) ? trimmed : null;
}

function nonEmpty(v) {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

/**
 * Return the configured pipx home, or the legacy and platform defaults in lookup order.
 */
export function getPipxHomeCandidates({ platform = process.platform, env = process.env, home = '' } = {}) {
  const isWin = platform === 'win32';
  const pathMod = isWin ? path.win32 : path.posix;
  const out = [];
  const explicit = nonEmpty(isWin ? getEnvCaseInsensitive(env, 'PIPX_HOME') : env?.PIPX_HOME);
  if (explicit) return pathMod.isAbsolute(explicit) ? [explicit] : [];
  if (!home) return out;
  out.push(pathMod.join(home, '.local', 'pipx'));
  if (isWin) {
    const localAppData = nonEmpty(getEnvCaseInsensitive(env, 'LOCALAPPDATA')) || pathMod.join(home, 'AppData', 'Local');
    out.push(pathMod.join(home, 'pipx'), pathMod.join(localAppData, 'pipx', 'pipx'));
  } else if (platform === 'darwin') {
    out.push(pathMod.join(home, 'Library', 'Application Support', 'pipx'));
  } else {
    const xdg = nonEmpty(env?.XDG_DATA_HOME);
    out.push(pathMod.join(xdg && pathMod.isAbsolute(xdg) ? xdg : pathMod.join(home, '.local', 'share'), 'pipx'));
  }
  return [...new Set(out)];
}

/** Return the configured uv tool directory, or the platform default. */
export function getUvToolDirCandidates({ platform = process.platform, env = process.env, home = '' } = {}) {
  const isWin = platform === 'win32';
  const pathMod = isWin ? path.win32 : path.posix;
  const out = [];
  const explicit = nonEmpty(isWin ? getEnvCaseInsensitive(env, 'UV_TOOL_DIR') : env?.UV_TOOL_DIR);
  if (explicit) return pathMod.isAbsolute(explicit) ? [explicit] : [];
  if (isWin) {
    const appData = nonEmpty(getEnvCaseInsensitive(env, 'APPDATA')) || (home ? pathMod.join(home, 'AppData', 'Roaming') : null);
    if (appData) out.push(pathMod.join(appData, 'uv', 'data', 'tools'));
  } else if (home) {
    const xdg = nonEmpty(env?.XDG_DATA_HOME);
    out.push(pathMod.join(xdg && pathMod.isAbsolute(xdg) ? xdg : pathMod.join(home, '.local', 'share'), 'uv', 'tools'));
  }
  return [...new Set(out)];
}

function isRegularFile(fsOps, p) {
  try {
    return fsOps.statSync(p).isFile();
  } catch {
    return false;
  }
}

// pipx 1.7 and 1.21 both prefer ~/.local/pipx but disagree on which other Windows default wins.
// Without an explicit home or an installed pipx version, select a home only when both agree.
function effectiveWindowsPipxRoots(roots, fsOps) {
  const exists = (root) => {
    try {
      return Boolean(fsOps.statSync(root, { throwIfNoEntry: false }));
    } catch {
      return false;
    }
  };
  if (exists(roots[0])) return roots.slice(0, 1);
  const others = roots.slice(1).filter(exists);
  return others.length > 1 ? null : others;
}

/**
 * Detect the owner from a resolved binary path alone (`.../pipx/venvs/<pkg>/...`, `.../uv/tools/<pkg>/...`).
 * @param {string} realPath
 * @returns {{ manager: 'pipx'|'uv', packageName: string } | null}
 */
export function detectPythonToolOwnerFromPath(realPath) {
  const lower = String(realPath || '').replace(/\\/g, '/');
  const pipx = lower.match(/\/pipx\/venvs\/([^/]+)\//i);
  if (pipx) {
    const name = sanitizePythonPkgName(pipx[1]);
    if (name) return { manager: 'pipx', packageName: name };
  }
  const uv = lower.match(/\/uv\/(?:data\/)?tools\/([^/]+)\//i);
  if (uv) {
    const name = sanitizePythonPkgName(uv[1]);
    if (name) return { manager: 'uv', packageName: name };
  }
  return null;
}

/**
 * Owner from a resolved path inside a custom `PIPX_HOME` or `UV_TOOL_DIR` (the default names miss it).
 * @returns {{ manager: 'pipx'|'uv', packageName: string } | null}
 */
function detectFromConfiguredRoots(realPath, platform, pipxRoots, uvRoots) {
  const real = String(realPath || '').replace(/\\/g, '/');
  if (!real) return null;
  const isWin = platform === 'win32';
  const norm = (p) => {
    const out = String(p).replace(/\\/g, '/').replace(/\/+$/, '');
    return isWin ? out.toLowerCase() : out;
  };
  const cmp = isWin ? real.toLowerCase() : real;
  const under = (root) => {
    const r = `${norm(root)}/`;
    if (!cmp.startsWith(r)) return null;
    const parts = real.slice(r.length).split('/');
    return parts.length === 3 && /^(?:bin|scripts)$/i.test(parts[1]) && parts[2] ? parts[0] : null;
  };
  for (const root of pipxRoots) {
    const name = sanitizePythonPkgName(under(`${norm(root)}/venvs`) || '');
    if (name) return { manager: /** @type {'pipx'} */ ('pipx'), packageName: name };
  }
  for (const root of uvRoots) {
    const name = sanitizePythonPkgName(under(root) || '');
    if (name) return { manager: /** @type {'uv'} */ ('uv'), packageName: name };
  }
  return null;
}

/**
 * Detect whether pipx or `uv tool` owns a command.
 *
 * @param {object} args
 * @param {string} [args.realPath] Resolved (symlink-followed) binary path.
 * @param {string|null} [args.pypiPackage] Catalog PyPI project expected to provide the command.
 * @param {string} [args.platform]
 * @param {Record<string,string|undefined>} [args.env]
 * @param {string} [args.home]
 * @param {Pick<typeof fs, 'statSync'>} [args.fs]
 * @returns {{ manager: 'pipx'|'uv', packageName: string } | { manager: null, ambiguous: true, packageName: string } | null}
 */
export function detectPythonToolOwner({ realPath = '', pypiPackage = null, platform = process.platform, env = process.env, home = '', fs: fsOps = fs } = {}) {
  const ctx = { platform, env, home };
  const uvRoots = getUvToolDirCandidates(ctx);
  let pipxRoots = getPipxHomeCandidates(ctx);
  const namedPath = detectPythonToolOwnerFromPath(realPath);
  if (platform === 'win32' && pipxRoots.length > 1 && (pypiPackage || namedPath?.manager === 'pipx')) {
    pipxRoots = effectiveWindowsPipxRoots(pipxRoots, fsOps);
    if (!pipxRoots) return null;
  }
  const fromPath = detectFromConfiguredRoots(realPath, platform, pipxRoots, uvRoots);
  if (fromPath) return fromPath;
  if (platform !== 'win32' && namedPath && !nonEmpty(env?.[namedPath.manager === 'pipx' ? 'PIPX_HOME' : 'UV_TOOL_DIR'])) return namedPath;
  // On POSIX both managers symlink into their environment, so the resolved path above is the proof. A
  // regular file or a link elsewhere (pip --user, a plain venv) is not theirs, even if a receipt exists.
  // Only Windows copies launchers, so only there does a receipt name the owner.
  if (platform !== 'win32') return null;
  const pkg = sanitizePythonPkgName(pypiPackage);
  if (!pkg) return null;
  if (namedPath) return null; // A launcher inside an inactive environment cannot belong to the active one.
  const pipxOwned = pipxRoots.some((root) =>
    isRegularFile(fsOps, path.win32.join(root, 'venvs', pkg, 'pipx_metadata.json'))
  );
  const uvOwned = uvRoots.some((root) => isRegularFile(fsOps, path.win32.join(root, pkg, 'uv-receipt.toml')));
  if (pipxOwned && uvOwned) return { manager: null, ambiguous: true, packageName: pkg };
  if (pipxOwned) return { manager: 'pipx', packageName: pkg };
  if (uvOwned) return { manager: 'uv', packageName: pkg };
  return null;
}
