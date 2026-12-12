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
 * Candidate pipx home directories, in pipx's own lookup order: `PIPX_HOME`, the legacy `~/.local/pipx`
 * (still used when present), then the platformdirs user-data location for the platform.
 */
export function getPipxHomeCandidates({ platform = process.platform, env = process.env, home = '' } = {}) {
  const isWin = platform === 'win32';
  const pathMod = isWin ? path.win32 : path.posix;
  const out = [];
  const explicit = nonEmpty(env?.PIPX_HOME);
  if (explicit) out.push(explicit);
  if (!home) return out;
  out.push(pathMod.join(home, '.local', 'pipx'));
  if (isWin) {
    const localAppData = nonEmpty(env?.LOCALAPPDATA) || pathMod.join(home, 'AppData', 'Local');
    out.push(pathMod.join(localAppData, 'pipx', 'pipx'), pathMod.join(home, 'pipx'));
  } else if (platform === 'darwin') {
    out.push(pathMod.join(home, 'Library', 'Application Support', 'pipx'));
  } else {
    const xdg = nonEmpty(env?.XDG_DATA_HOME);
    out.push(pathMod.join(xdg && pathMod.isAbsolute(xdg) ? xdg : pathMod.join(home, '.local', 'share'), 'pipx'));
  }
  return [...new Set(out)];
}

/** Candidate `uv tool dir` locations: `UV_TOOL_DIR`, then uv's default for the platform. */
export function getUvToolDirCandidates({ platform = process.platform, env = process.env, home = '' } = {}) {
  const isWin = platform === 'win32';
  const pathMod = isWin ? path.win32 : path.posix;
  const out = [];
  const explicit = nonEmpty(env?.UV_TOOL_DIR);
  if (explicit) out.push(explicit);
  if (isWin) {
    const appData = nonEmpty(env?.APPDATA) || (home ? pathMod.join(home, 'AppData', 'Roaming') : null);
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
function detectFromConfiguredRoots(realPath, ctx) {
  const real = String(realPath || '').replace(/\\/g, '/');
  if (!real) return null;
  const isWin = ctx.platform === 'win32';
  const norm = (p) => {
    const out = String(p).replace(/\\/g, '/').replace(/\/+$/, '');
    return isWin ? out.toLowerCase() : out;
  };
  const cmp = isWin ? real.toLowerCase() : real;
  const under = (root) => {
    const r = `${norm(root)}/`;
    return r.length > 1 && cmp.startsWith(r) ? real.slice(r.length).split('/')[0] : null;
  };
  for (const root of getPipxHomeCandidates(ctx)) {
    const name = sanitizePythonPkgName(under(`${root}/venvs`) || '');
    if (name) return { manager: /** @type {'pipx'} */ ('pipx'), packageName: name };
  }
  for (const root of getUvToolDirCandidates(ctx)) {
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
  const fromPath = detectPythonToolOwnerFromPath(realPath) || detectFromConfiguredRoots(realPath, { platform, env, home });
  if (fromPath) return fromPath;
  // On POSIX both managers symlink into their environment, so the resolved path above is the proof. A
  // regular file or a link elsewhere (pip --user, a plain venv) is not theirs, even if a receipt exists.
  // Only Windows copies launchers, so only there does a receipt name the owner.
  if (platform !== 'win32') return null;
  const pkg = sanitizePythonPkgName(pypiPackage);
  if (!pkg) return null;
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const ctx = { platform, env, home };
  const pipxOwned = getPipxHomeCandidates(ctx).some((root) =>
    isRegularFile(fsOps, pathMod.join(root, 'venvs', pkg, 'pipx_metadata.json'))
  );
  const uvOwned = getUvToolDirCandidates(ctx).some((root) => isRegularFile(fsOps, pathMod.join(root, pkg, 'uv-receipt.toml')));
  if (pipxOwned && uvOwned) return { manager: null, ambiguous: true, packageName: pkg };
  if (pipxOwned) return { manager: 'pipx', packageName: pkg };
  if (uvOwned) return { manager: 'uv', packageName: pkg };
  return null;
}
