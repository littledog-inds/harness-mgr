// @ts-check
// Read-only HM_REPRO_OVERLAY loader for cross-OS `--simulate-host` replay (#1070),
// same-OS sandbox desktop overlay loader, and sandbox-confined discovery/probe guards.
// Zero overhead when HM_REPRO_OVERLAY and HM_SANDBOX_ROOT are unset.

import fs from 'node:fs';
import path from 'node:path';
import { isPathInsideDir, readRegularFileNoFollowSafe } from '../fs-safe.js';
import { getSandboxProbeGuard } from '../sandbox-probes.js';

export const REPRO_OVERLAY_SCHEMA_VERSION = 1;
const MAX_OVERLAY_BYTES = 4 * 1024 * 1024;
const UNC_PREFIX_RE = /^[\\/]{2}/;

// Strict display-only allowlists: executable actions (`launchAction`, `updateAction`, `removeAction`, etc.) are NEVER carried.
const SAFE_HARNESS_FIELDS = Object.freeze([
  'id', 'name', 'vendor', 'category', 'tier', 'installed', 'ignored', 'inPath', 'shimOnly',
  'activeCommand', 'activePath', 'activeDir', 'installedVersion', 'latestVersion', 'updateStatus',
  'pinnedVersion', 'source', 'packageManager', 'packageName', 'npmPackage',
  'arch', 'hostArch', 'archStatus', 'archMismatch', 'archLabel', 'sizeBytes', 'health', 'healthNote',
]);
const SAFE_UTILITY_FIELDS = Object.freeze([
  'id', 'name', 'vendor', 'category', 'kind', 'type', 'installed', 'inPath',
  'version', 'versionTool', 'latestVersion', 'outdated', 'updateStatus',
  'activePath', 'activeDir', 'source', 'packageManager', 'packageName', 'npmPkg', 'osPackageName',
  'brewFormula', 'wingetId', 'pypiPkg', 'cargoCrate', 'scoopPkg',
  'arch', 'archStatus', 'archMismatch', 'bundledByHarnessId', 'bundledByHarnessName', 'worksWithLabel',
]);
const SAFE_DESKTOP_FIELDS = Object.freeze([
  'id', 'name', 'vendor', 'category', 'harnessId', 'installed', 'version',
  'source', 'installPath', 'bundleId', 'arch', 'hostArch', 'archStatus', 'archMismatch', 'archLabel',
]);
const SAFE_DUPLICATE_FIELDS = Object.freeze([
  'command', 'path', 'version', 'source', 'packageManager', 'packageName', 'npmPackage', 'offPath', 'arch', 'archMismatch', 'reason',
]);

/**
 * Copy only allowlisted primitive fields from an untrusted overlay row so no action object or command spec survives.
 *
 * @param {any} row
 * @param {readonly string[]} fields
 * @returns {Record<string, any> | null}
 */
function pickDisplayFields(row, fields) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  /** @type {Record<string, any>} */
  const out = {};
  for (const key of fields) {
    if (!Object.hasOwn(row, key)) continue;
    const v = row[key];
    if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      out[key] = v;
    }
  }
  return out;
}

/** @param {any} row */
function sanitizeOverlayHarness(row) {
  const base = pickDisplayFields(row, SAFE_HARNESS_FIELDS);
  if (!base || typeof base.id !== 'string' || !base.id) return null;
  const rawCmds = Array.isArray(row.commands)
    ? row.commands.filter((c) => typeof c === 'string' && c.trim().length > 0 && c.trim().length <= 64).map((c) => c.trim())
    : [];
  base.commands = rawCmds.length > 0 ? rawCmds : [typeof base.activeCommand === 'string' && base.activeCommand ? base.activeCommand : base.id];
  base.duplicates = Array.isArray(row.duplicates)
    ? row.duplicates.map((d) => pickDisplayFields(d, SAFE_DUPLICATE_FIELDS)).filter(Boolean)
    : [];
  base.fromReproOverlay = true;
  return base;
}

/** @param {any} row */
function sanitizeOverlayUtility(row) {
  const base = pickDisplayFields(row, SAFE_UTILITY_FIELDS);
  if (!base || typeof base.id !== 'string' || !base.id) return null;
  base.duplicates = Array.isArray(row.duplicates)
    ? row.duplicates.map((d) => pickDisplayFields(d, SAFE_DUPLICATE_FIELDS)).filter(Boolean)
    : [];
  base.fromReproOverlay = true;
  return base;
}

/** @param {any} row */
function sanitizeOverlayDesktopApp(row) {
  const base = pickDisplayFields(row, SAFE_DESKTOP_FIELDS);
  if (!base || typeof base.id !== 'string' || !base.id) return null;
  base.fromReproOverlay = true;
  return base;
}

/**
 * Check if a string is a UNC path (`\\server\share` or `//server/share`).
 *
 * @param {unknown} p
 * @returns {boolean}
 */
export function isUncPath(p) {
  return typeof p === 'string' && UNC_PREFIX_RE.test(p.trim());
}

/**
 * Read and parse an overlay JSON file safely (regular non-symlink file confined to HM_SANDBOX_ROOT when active).
 *
 * @param {string} rawPath
 * @param {Record<string, string | undefined>} env
 * @returns {Record<string, any> | null}
 */
function readOverlayFileSafe(rawPath, env) {
  if (!rawPath || rawPath.includes('\0') || isUncPath(rawPath) || !path.isAbsolute(rawPath)) return null;
  const sandboxRoot = typeof env?.HM_SANDBOX_ROOT === 'string' ? env.HM_SANDBOX_ROOT.trim() : '';
  if (sandboxRoot) {
    const guard = getSandboxProbeGuard({ HM_SANDBOX_ROOT: sandboxRoot, HM_SANDBOX_PROBES: '1' });
    if (!guard || !guard.contains(rawPath)) return null;
  }
  const read = readRegularFileNoFollowSafe(rawPath, { maxBytes: MAX_OVERLAY_BYTES, skipTruncated: true });
  if (read.status !== 'ok' || read.truncated || typeof read.raw !== 'string') return null;
  try {
    const parsed = JSON.parse(read.raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (parsed.schemaVersion !== REPRO_OVERLAY_SCHEMA_VERSION) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Load and validate the read-only `HM_REPRO_OVERLAY` JSON file when active.
 * Returns `null` immediately with zero filesystem I/O when `HM_REPRO_OVERLAY` is unset.
 * Every returned row is stripped to display-only allowlisted fields (zero executable actions).
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {{
 *   schemaVersion: number,
 *   host: Record<string, any>,
 *   harnesses: any[],
 *   utilities: any[],
 *   desktopApps: { apps: any[], installed: any[], appxAvailable: boolean },
 *   wslDistros: any[],
 *   packageManagers: any[],
 *   shadows: any[],
 * } | null}
 * @feature config-writes
 * @boundary Loads a read-only HM_REPRO_OVERLAY snapshot for cross-OS replay, stripping executable actions to display-only fields and refusing symlinks, UNC paths, oversized files, and paths outside HM_SANDBOX_ROOT.
 */
export function readReproOverlay(env = process.env) {
  const rawPath = typeof env?.HM_REPRO_OVERLAY === 'string' ? env.HM_REPRO_OVERLAY.trim() : '';
  if (!rawPath) return null;
  const parsed = readOverlayFileSafe(rawPath, env);
  if (!parsed) return null;

  const harnesses = (Array.isArray(parsed.harnesses) ? parsed.harnesses : []).map(sanitizeOverlayHarness).filter(Boolean);
  const utilities = (Array.isArray(parsed.utilities) ? parsed.utilities : []).map(sanitizeOverlayUtility).filter(Boolean);
  const desktopRaw = Array.isArray(parsed.desktopApps)
    ? parsed.desktopApps
    : Array.isArray(parsed.desktopApps?.apps)
      ? parsed.desktopApps.apps
      : [];
  const apps = desktopRaw.map(sanitizeOverlayDesktopApp).filter(Boolean);
  return {
    schemaVersion: REPRO_OVERLAY_SCHEMA_VERSION,
    host: parsed.host && typeof parsed.host === 'object' ? parsed.host : {},
    harnesses,
    utilities,
    desktopApps: {
      apps,
      installed: apps.filter((a) => Boolean(a.installed)),
      appxAvailable: Boolean(parsed.desktopApps?.appxAvailable || parsed.host?.platform === 'win32'),
    },
    wslDistros: Array.isArray(parsed.wslDistros) ? parsed.wslDistros : [],
    packageManagers: Array.isArray(parsed.packageManagers) ? parsed.packageManagers : [],
    shadows: Array.isArray(parsed.shadows) ? parsed.shadows : [],
  };
}

/**
 * Return simulated harness scan result when `HM_REPRO_OVERLAY` is active, else `null`.
 *
 * @param {Record<string, any>} [opts]
 * @returns {{ harnesses: any[], artifacts: any[] } | null}
 */
export function getReproOverlayHarnesses(opts = {}) {
  const env = opts?.env || process.env;
  if (!env?.HM_REPRO_OVERLAY) return null;
  const overlay = readReproOverlay(env);
  if (!overlay) return null;
  const onlyIds = Array.isArray(opts?.onlyIds) || opts?.onlyIds instanceof Set
    ? new Set([...opts.onlyIds].map((id) => String(id).trim().toLowerCase()).filter(Boolean))
    : null;
  const harnesses = overlay.harnesses.filter((h) => !onlyIds || onlyIds.has(String(h.id).toLowerCase()));
  return { harnesses, artifacts: [] };
}

/**
 * Return simulated utility scan result when `HM_REPRO_OVERLAY` is active, else `null`.
 *
 * @param {Record<string, any>} [opts]
 * @returns {any[] | null}
 */
export function getReproOverlayUtilities(opts = {}) {
  const env = opts?.env || process.env;
  if (!env?.HM_REPRO_OVERLAY) return null;
  const overlay = readReproOverlay(env);
  if (!overlay) return null;
  return opts?.onlyInstalled ? overlay.utilities.filter((u) => Boolean(u.installed)) : overlay.utilities;
}

/**
 * Return simulated desktop app scan result when `HM_REPRO_OVERLAY` is active, OR captured desktop
 * inventory from `<HM_SANDBOX_ROOT>/desktop-overlay.json` during same-OS repro sandbox replay
 * (preventing host `/Applications` scans inside a sandbox). Returns `null` on normal host runs.
 *
 * @param {Record<string, any>} [opts]
 * @returns {{ apps: any[], installed: any[], appxAvailable: boolean, simulatedHost?: boolean } | null}
 */
export function getReproOverlayDesktopApps(opts = {}) {
  const env = opts?.env || process.env;
  if (env?.HM_REPRO_OVERLAY) {
    const overlay = readReproOverlay(env);
    // Fail closed when HM_REPRO_OVERLAY is set: never fall back to scanning host /Applications.
    if (!overlay) {
      return { apps: [], installed: [], appxAvailable: false, simulatedHost: true };
    }
    return {
      apps: overlay.desktopApps.apps,
      installed: overlay.desktopApps.installed,
      appxAvailable: overlay.desktopApps.appxAvailable,
      simulatedHost: true,
    };
  }
  // Same-OS repro sandbox: never scan host /Applications or WindowsApps; return captured desktop apps or empty list.
  // Regular non-repro HM_SANDBOX_ROOT sandboxes (e.g. MCP E2E with planted desktop fixtures) have neither
  // `desktop-overlay.json` nor `path-slots` and fall through to normal desktop discovery.
  const sandboxRoot = typeof env?.HM_SANDBOX_ROOT === 'string' ? env.HM_SANDBOX_ROOT.trim() : '';
  if (sandboxRoot && !sandboxRoot.includes('\0') && !isUncPath(sandboxRoot) && !opts?.platform && !opts?.fs) {
    const resolvedRoot = path.resolve(sandboxRoot);
    const desktopOverlayPath = path.join(resolvedRoot, 'desktop-overlay.json');
    let isReproSandbox = false;
    try {
      isReproSandbox =
        Boolean(fs.lstatSync(desktopOverlayPath, { throwIfNoEntry: false })) ||
        Boolean(fs.lstatSync(path.join(resolvedRoot, 'path-slots'), { throwIfNoEntry: false }));
    } catch {
      isReproSandbox = false;
    }
    if (isReproSandbox) {
      const parsed = readOverlayFileSafe(desktopOverlayPath, env);
      if (parsed) {
        const rawApps = Array.isArray(parsed.apps) ? parsed.apps : [];
        const apps = rawApps.map(sanitizeOverlayDesktopApp).filter(Boolean);
        return { apps, installed: apps.filter((a) => Boolean(a.installed)), appxAvailable: Boolean(parsed.appxAvailable) };
      }
      return { apps: [], installed: [], appxAvailable: false };
    }
  }
  return null;
}

/**
 * Verify that an executable path (and its realpath target after symlinks) stays confined inside `HM_SANDBOX_ROOT`
 * whenever confined sandbox probes (`HM_SANDBOX_ROOT` + `HM_SANDBOX_PROBES=1`) are active.
 *
 * @param {unknown} candidatePath
 * @param {Record<string, string | undefined>} [env]
 * @returns {boolean}
 */
export function isConfinedSandboxExecutable(candidatePath, env = process.env) {
  const guard = getSandboxProbeGuard(env);
  if (!guard) return true;
  if (!guard.contains(candidatePath)) return false;
  // In a repro sandbox (which contains `path-slots/`), NEVER execute restored config/AppData files —
  // allow ONLY executables generated by hm under `<root>/path-slots/` or `<root>/off-path-shims/`.
  const sandboxRoot = typeof env?.HM_SANDBOX_ROOT === 'string' ? env.HM_SANDBOX_ROOT.trim() : '';
  if (!sandboxRoot) return true;
  try {
    const realRoot = fs.realpathSync(path.resolve(sandboxRoot));
    const slotsDir = path.join(realRoot, 'path-slots');
    if (fs.existsSync(slotsDir)) {
      const realCand = fs.realpathSync(String(candidatePath));
      const offPathDir = path.join(realRoot, 'off-path-shims');
      return isPathInsideDir(realCand, slotsDir) || (fs.existsSync(offPathDir) && isPathInsideDir(realCand, offPathDir));
    }
  } catch {
    return false;
  }
  return true;
}

/**
 * Confine harness discovery roots to `HM_SANDBOX_ROOT` when sandboxed (with or without `HM_SANDBOX_PROBES=1`).
 * Returns `null` when not running inside `HM_SANDBOX_ROOT`, leaving normal host discovery untouched.
 *
 * @param {Record<string, any>} [opts]
 * @returns {{ isolateHost: boolean, confinedProbes?: boolean, pathDirs: string[], knownBinDirs: string[], npmRoots: string[], npmBinDirs: string[], artifactDirs: string[] } | null}
 */
export function resolveSandboxedDiscoveryRoots(opts = {}) {
  const env = opts?.env || process.env;
  const sandboxRoot = typeof env?.HM_SANDBOX_ROOT === 'string' ? env.HM_SANDBOX_ROOT.trim() : '';
  if (!sandboxRoot) return null;
  if (opts?.discoveryRoots || Array.isArray(opts?.pathDirs)) return null;

  const guard = getSandboxProbeGuard(env);
  if (!guard) {
    return { isolateHost: true, pathDirs: [], knownBinDirs: [], npmRoots: [], npmBinDirs: [], artifactDirs: [] };
  }

  const rawPath = String(env.PATH ?? env.Path ?? '');
  const confinedPathDirs = rawPath
    .split(path.delimiter)
    .map((d) => d.replace(/^"|"$/g, '').trim())
    .filter((d) => Boolean(d) && path.isAbsolute(d) && guard.contains(d));

  /** @type {string[]} */
  const knownBinDirs = [];
  try {
    const offPathRoot = path.join(fs.realpathSync(path.resolve(sandboxRoot)), 'off-path-shims');
    if (fs.existsSync(offPathRoot) && guard.contains(offPathRoot)) {
      const subs = fs
        .readdirSync(offPathRoot, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.isSymbolicLink() && /^slot-\d{2}$/.test(e.name))
        .map((e) => path.join(offPathRoot, e.name))
        .sort();
      if (subs.length > 0) {
        for (const sub of subs) {
          if (guard.contains(sub)) knownBinDirs.push(sub);
        }
      } else {
        knownBinDirs.push(offPathRoot);
      }
    }
  } catch { /* No off-PATH shim dir in this sandbox. */ }

  return {
    isolateHost: true,
    confinedProbes: true,
    pathDirs: confinedPathDirs,
    knownBinDirs,
    npmRoots: [],
    npmBinDirs: [],
    artifactDirs: [],
  };
}
