// Pure path classification, WinGet upgrade derivation, and `winget list` output parsing helpers (#933, #1019, #1021, #1074).
import fs from 'node:fs';
import path from 'node:path';
import { IS_WIN } from './platform.js';
import { validateInstallAction } from './registry.js';
import { WINGET_SOURCE_ERROR_RE } from './node-win-paths.js';
import { getEnvCaseInsensitive } from './win-system-exe.js';

const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;
const NON_WS_CTRL_RE_G = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const ANSI_CSI_RE_G = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_OSC_RE_G = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
export const WINGET_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,95}$/;
export const NODE_WINGET_IDS = Object.freeze(['OpenJS.NodeJS.LTS', 'OpenJS.NodeJS']);
export const NODE_WINGET_ID_SET = new Set(NODE_WINGET_IDS.map((id) => id.toLowerCase()));
const WINGET_NO_APP_FOUND_CODES = new Set([-1978335212, 0x8a150014]);

const EXCLUDED_MSI_PATH_RE =
  /(?:^|\/)(?:microsoft\/windowsapps|program files(?: \((?:x86|arm)\))?\/windowsapps|site-packages|dist-packages|pipx\/venvs|uv\/tools|\.venv|venv|virtualenv|conda|miniconda\d*|anaconda\d*|mambaforge|pyenv(?:-win)?|node_modules|\.cargo\/bin|\.bun\/bin|scoop|chocolatey)\//i;
const PYTHON_SCRIPTS_RE = /\/python[^/]*\/scripts\//i;
const DIRECT_WINGET_PKG_RE = /\/(?:microsoft|program files(?: \((?:x86|arm)\))?)\/winget\/packages\//i;
const DIRECT_WINGET_LINKS_RE = /\/winget\/links\//i;
const STANDARD_PROGRAM_FILES_RE = /^[a-z]:\/program files(?: \((?:x86|arm)\))?\//i;
const STANDARD_LOCAL_PROGRAMS_RE = /^[a-z]:\/users\/[^/]+\/appdata\/local\/programs\//i;
const EXTENDED_WIN_DRIVE_RE = /^(?:\\\\\?\\|\/\/\?\/)([A-Za-z]:[\\/])/;
const WINGET_TABLE_SEP_RE = /^-{5,}$/;
const WINGET_VERSION_TOKEN_RE = /^(?:v?\d+(?:\.\d+){0,3}(?:[-+][A-Za-z0-9._-]+)?|unknown)$/i;

function stripExtendedWinDrivePrefix(raw) {
  return raw.replace(EXTENDED_WIN_DRIVE_RE, '$1');
}

function isUncPath(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (EXTENDED_WIN_DRIVE_RE.test(trimmed)) return false;
  return /^(?:\\\\|\/\/|\\\\\?\\UNC\\)/i.test(trimmed);
}

function normalizeWinPath(raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = stripExtendedWinDrivePrefix(raw.replace(/^"|"$/g, '').trim());
  if (!cleaned || CTRL_CHAR_RE.test(cleaned) || isUncPath(cleaned)) return '';
  const norm = path.win32.normalize(cleaned.replace(/\//g, '\\')).replace(/\\/g, '/');
  const stripped = norm.length > 1 && !/^[A-Za-z]:\/$/.test(norm) ? norm.replace(/\/+$/, '') : norm;
  return stripped.toLowerCase();
}

export function resolveOptionalRealpath(rawPath, opts = {}) {
  const isWin = typeof opts.platform === 'string' ? opts.platform === 'win32' : IS_WIN;
  if (!isWin || typeof rawPath !== 'string' || !rawPath) return null;
  if (opts.realpathSync === null) return null;
  const realpathFn =
    typeof opts.realpathSync === 'function'
      ? opts.realpathSync
      : typeof opts.platform !== 'string' || opts.platform === process.platform
        ? fs.realpathSync?.native || fs.realpathSync
        : null;
  if (!realpathFn) return null;
  try {
    const resolved = realpathFn(rawPath);
    return typeof resolved === 'string' && resolved ? resolved : null;
  } catch {
    // Missing or unreadable target falls back to the literal path.
    return null;
  }
}

function isDirectWingetNormalizedPath(norm) {
  return Boolean(norm && (DIRECT_WINGET_LINKS_RE.test(norm) || DIRECT_WINGET_PKG_RE.test(norm)));
}

/**
 * Return true when `rawPath` (or its resolved Windows physical path) lives inside a direct WinGet
 * portable package or Links directory (both user-scope `%LOCALAPPDATA%\Microsoft\WinGet\{Links,Packages}`
 * and machine-scope `%ProgramFiles%\WinGet\{Links,Packages}`, including Windows ARM64).
 *
 * @param {string | null | undefined} rawPath
 * @param {{ platform?: string, realpathSync?: ((p: string) => string) | null }} [opts]
 * @returns {boolean}
 */
export function isDirectWingetUtilityPath(rawPath, opts = {}) {
  if (typeof rawPath !== 'string' || !rawPath || CTRL_CHAR_RE.test(rawPath) || isUncPath(rawPath)) return false;
  const cleaned = stripExtendedWinDrivePrefix(rawPath.replace(/^"|"$/g, '').trim());
  if (!cleaned) return false;
  const norm = cleaned.replace(/\\/g, '/').toLowerCase();
  if (isDirectWingetNormalizedPath(norm)) return true;
  const real = resolveOptionalRealpath(rawPath, opts);
  if (!real || CTRL_CHAR_RE.test(real) || isUncPath(real)) return false;
  const normReal = stripExtendedWinDrivePrefix(real.replace(/^"|"$/g, '').trim()).replace(/\\/g, '/').toLowerCase();
  return isDirectWingetNormalizedPath(normReal);
}

function isExcludedMsiNormPath(norm) {
  if (!norm) return true;
  if (isDirectWingetNormalizedPath(norm)) return true;
  if (/^[a-z]:\/windows\//.test(norm)) return true;
  return EXCLUDED_MSI_PATH_RE.test(norm) || PYTHON_SCRIPTS_RE.test(norm);
}

function matchesMsiRoots(norm, roots) {
  if (STANDARD_PROGRAM_FILES_RE.test(norm) || STANDARD_LOCAL_PROGRAMS_RE.test(norm)) return true;
  for (const root of roots) {
    const normRoot = normalizeWinPath(root);
    if (normRoot && norm.startsWith(`${normRoot}/`)) return true;
  }
  return false;
}

/**
 * Return true when `rawPath` (or its resolved Windows physical path, e.g. from an 8.3 short path or
 * symlink/junction) is a Windows MSI/EXE installer location (Program Files, Program Files (x86),
 * Program Files (Arm), or `%LOCALAPPDATA%\Programs`) that could be owned by a WinGet package like
 * `GitHub.cli` (`C:\Program Files\GitHub CLI\gh.exe`), excluding direct WinGet dirs, WindowsApps,
 * Windows system dirs, Python Scripts/venvs, and other package managers.
 *
 * @param {string | null | undefined} rawPath
 * @param {{ platform?: string, env?: Record<string, string | undefined>, localAppDataDir?: string | null, realpathSync?: ((p: string) => string) | null }} [opts]
 * @returns {boolean}
 */
export function isWindowsMsiUtilityPath(rawPath, opts = {}) {
  const isWin = typeof opts.platform === 'string' ? opts.platform === 'win32' : IS_WIN;
  if (!isWin) return false;
  const norm = normalizeWinPath(rawPath);
  if (isExcludedMsiNormPath(norm)) return false;

  const realRaw = resolveOptionalRealpath(rawPath, opts);
  let normReal = '';
  if (realRaw) {
    normReal = normalizeWinPath(realRaw);
    if (isExcludedMsiNormPath(normReal)) return false;
  }

  const canReadEnv =
    (opts.env && typeof opts.env === 'object') ||
    typeof opts.platform !== 'string' ||
    opts.platform === process.platform;
  const envObj = opts.env && typeof opts.env === 'object' ? opts.env : canReadEnv ? process.env : {};
  const roots = [
    getEnvCaseInsensitive(envObj, 'ProgramFiles'),
    getEnvCaseInsensitive(envObj, 'ProgramFiles(x86)'),
    getEnvCaseInsensitive(envObj, 'ProgramFiles(Arm)'),
    getEnvCaseInsensitive(envObj, 'ProgramW6432'),
  ];
  const localAppData =
    (typeof opts.localAppDataDir === 'string' && opts.localAppDataDir.trim()) ||
    String(getEnvCaseInsensitive(envObj, 'LOCALAPPDATA') || '').trim();
  if (localAppData) roots.push(path.win32.join(localAppData, 'Programs'));

  const resolvedRoots = [];
  for (const root of roots) {
    if (typeof root !== 'string' || !root.trim()) continue;
    resolvedRoots.push(root);
    const realRoot = resolveOptionalRealpath(root, opts);
    if (realRoot) resolvedRoots.push(realRoot);
  }

  if (!normReal) return matchesMsiRoots(norm, roots);
  if (matchesMsiRoots(normReal, resolvedRoots)) return true;
  if (!matchesMsiRoots(norm, roots)) return false;
  // Allow directory junctions under an installer root (e.g. C:\Program Files\GitHub CLI -> D:\Apps\GitHub CLI),
  // while rejecting file symlinks that redirect an executable to an unrelated location (e.g. D:\Tools\gh.exe).
  const cleanedRaw = stripExtendedWinDrivePrefix(String(rawPath).replace(/^"|"$/g, '').trim());
  const parentReal = resolveOptionalRealpath(path.win32.dirname(cleanedRaw), opts);
  const normParentReal = parentReal ? normalizeWinPath(parentReal) : '';
  return Boolean(normParentReal && path.posix.dirname(normReal) === normParentReal);
}

/**
 * Derive a validated `winget upgrade --id <id> -e` action from a catalog `winget install --id <id> -e` action.
 *
 * @param {unknown} rawAct
 * @returns {{ cmd: string, args: string[], label: string } | null}
 */
export function deriveWingetUpgradeAction(rawAct) {
  const validated = validateInstallAction(rawAct);
  if (
    !validated ||
    validated.cmd !== 'winget' ||
    validated.args.length !== 4 ||
    validated.args[0] !== 'install' ||
    validated.args[1] !== '--id' ||
    validated.args[3] !== '-e'
  ) {
    return null;
  }
  const id = validated.args[2];
  return {
    cmd: 'winget',
    args: ['upgrade', '--id', id, '-e'],
    label: `winget upgrade --id ${id} -e`,
  };
}

/**
 * Pick the first validated WinGet upgrade action for a catalog utility (preferring `installWin`).
 *
 * @param {any} u
 * @returns {{ cmd: string, args: string[], label: string } | null}
 */
export function pickValidatedWingetUpgrade(u) {
  for (const cand of [u?.installWin, u?.install, u?.installMac]) {
    const upgraded = deriveWingetUpgradeAction(cand);
    if (upgraded) return upgraded;
  }
  return null;
}

/**
 * Extract the validated WinGet package ID from a catalog utility entry, or null.
 *
 * @param {any} u
 * @returns {string | null}
 */
export function extractValidatedWingetId(u) {
  const act = pickValidatedWingetUpgrade(u);
  return act ? act.args[2] : null;
}

/**
 * Extract all validated candidate WinGet package IDs that may own a catalog utility
 * (for `util-node`, both `OpenJS.NodeJS.LTS` and Current-channel `OpenJS.NodeJS`).
 *
 * @param {any} u
 * @returns {string[]}
 */
export function extractValidatedWingetIds(u) {
  const primary = extractValidatedWingetId(u);
  if (!primary) return [];
  if (u?.id === 'util-node') {
    return [...NODE_WINGET_IDS];
  }
  return [primary];
}

/**
 * Resolve the single WinGet package ID from `wingetIds` confirmed by `resolver`, or `null`.
 * Supports both resolvers implementing `resolveOwner` and legacy/mock resolvers with only `isOwned`.
 *
 * @param {{ isOwned?: (id: string, p: string) => boolean, resolveOwner?: (ids: string | string[], p: string) => string | null } | null | undefined} resolver
 * @param {string | string[] | null | undefined} wingetIds
 * @param {string} activePath
 * @returns {string | null}
 */
export function resolveWingetOwnerId(resolver, wingetIds, activePath) {
  if (!resolver) return null;
  const ids = Array.isArray(wingetIds) ? wingetIds : typeof wingetIds === 'string' && wingetIds ? [wingetIds] : [];
  if (ids.length === 0) return null;
  if (typeof resolver.resolveOwner === 'function') return resolver.resolveOwner(ids, activePath);
  if (typeof resolver.isOwned !== 'function') return null;
  const matched = [];
  for (const id of ids) {
    if (resolver.isOwned(id, activePath)) matched.push(id);
  }
  return matched.length === 1 ? matched[0] : null;
}

function cleanWingetOutput(stdout) {
  return stdout
    .replace(/\uFEFF/g, '')
    .replace(ANSI_OSC_RE_G, '')
    .replace(ANSI_CSI_RE_G, '')
    .replace(NON_WS_CTRL_RE_G, ' ');
}

/**
 * Check whether `winget list --id <wingetId> -e` stdout reports `wingetId` as an exact whitespace-delimited token.
 *
 * @param {string | null | undefined} stdout
 * @param {string | null | undefined} wingetId
 * @returns {boolean}
 */
export function parseWingetListHasPackageId(stdout, wingetId) {
  if (typeof stdout !== 'string' || !stdout || typeof wingetId !== 'string') return false;
  const target = wingetId.trim();
  if (!WINGET_ID_RE.test(target)) return false;
  const targetLower = target.toLowerCase();
  const clean = cleanWingetOutput(stdout);
  for (const tok of clean.split(/\s+/)) {
    if (tok && tok.toLowerCase() === targetLower) return true;
  }
  return false;
}

function hasWingetVersionAfterId(tokens, idIndex) {
  if (idIndex < 0 || idIndex + 1 >= tokens.length) return false;
  const next = tokens[idIndex + 1];
  if (WINGET_VERSION_TOKEN_RE.test(next)) return true;
  if ((next === '<' || next === '>' || next === '<=' || next === '>=') && idIndex + 2 < tokens.length) {
    return WINGET_VERSION_TOKEN_RE.test(tokens[idIndex + 2]);
  }
  return false;
}

/**
 * Stricter table-row check used when `winget list` exits non-zero (e.g. partial source failure when
 * `msstore` fails or requires agreements while `winget` still emitted the package table). Requires
 * a horizontal separator line (`-----`) followed by a data row containing `wingetId` as an exact
 * token immediately followed by a version column token.
 *
 * @param {string | null | undefined} stdout
 * @param {string | null | undefined} wingetId
 * @returns {boolean}
 */
export function parseWingetListTableHasPackageId(stdout, wingetId) {
  if (typeof stdout !== 'string' || !stdout || typeof wingetId !== 'string') return false;
  const target = wingetId.trim();
  if (!WINGET_ID_RE.test(target)) return false;
  const targetLower = target.toLowerCase();
  const lines = cleanWingetOutput(stdout).split(/\r?\n|\r/);
  let inTable = false;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      if (inTable) inTable = false;
      continue;
    }
    if (!inTable) {
      if (WINGET_TABLE_SEP_RE.test(trimmed)) inTable = true;
      continue;
    }
    const tokens = trimmed.split(/\s+/);
    const idIdx = tokens.findIndex((tok) => tok.toLowerCase() === targetLower);
    if (idIdx >= 1 && hasWingetVersionAfterId(tokens, idIdx)) {
      return true;
    }
  }
  return false;
}

export function isCleanNotFoundResult(res) {
  if (!res || res.error || res.truncated) return false;
  const combined = cleanWingetOutput(`${res.stdout || ''}\n${res.stderr || ''}`).toLowerCase();
  if (WINGET_SOURCE_ERROR_RE.test(combined)) return false;
  return WINGET_NO_APP_FOUND_CODES.has(Number(res.code)) || combined.includes('no installed package found');
}

export function shouldRetryWithWingetSource(res) {
  if (!res || res.timedOut || res.aborted || res.truncated) return false;
  if (typeof res.error === 'string' && /ENOENT/i.test(res.error)) return false;
  if (isCleanNotFoundResult(res)) return false;
  const combined = cleanWingetOutput(`${res.stdout || ''}\n${res.stderr || ''}`);
  return WINGET_SOURCE_ERROR_RE.test(combined);
}

export function isWingetProbeResultOwned(res, wingetId) {
  if (!res || res.timedOut || res.aborted || res.truncated || res.error) return false;
  if (res.ok) {
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`.toLowerCase();
    if (combined.includes('agreement')) return false;
    return parseWingetListHasPackageId(res.stdout, wingetId);
  }
  if (parseWingetListTableHasPackageId(res.stdout, wingetId)) return true;
  return false;
}
