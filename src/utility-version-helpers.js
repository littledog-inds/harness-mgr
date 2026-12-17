// @ts-check
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hasCacheWipeOccurred, readCacheWipeMarker, withCacheWipeLock } from './fs-safe.js';
import { getLocalCacheWipeGeneration, isOfflineMode } from './net.js';
import { captureSubprocess } from './subprocess.js';
import { parseBrewOutdated } from './update-targets.js';
import { getVersionCachePath, readVersionCache, writeVersionCache } from './versions.js';

const TRUSTED_BREW_PREFIXES = new Set(['/opt/homebrew', '/usr/local', '/home/linuxbrew/.linuxbrew']);
const SAFE_BREW_FORMULA_RE = /^[A-Za-z0-9][A-Za-z0-9@._+-]{0,127}$/;
const DEFAULT_BREW_OUTDATED_TIMEOUT_MS = 15_000;
const BREW_CACHE_TTL_MS = 30 * 60 * 1000;
const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;

/**
 * Validate a candidate utility executable name (no path separators, traversal, or control chars).
 * @param {unknown} name
 * @returns {name is string}
 */
export function isSafeCmdName(name) {
  if (typeof name !== 'string') return false;
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 64) return false;
  if (CTRL_CHAR_RE.test(trimmed)) return false;
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) return false;
  return true;
}

/**
 * Collect deduplicated, safe command names from a utility's `checkCmd` and `altCmds`.
 * @param {{ checkCmd?: unknown, altCmds?: unknown }} u
 * @param {boolean} isWin
 * @returns {string[]}
 */
export function collectUtilityCommandNames(u, isWin) {
  const rawCandidates = [u.checkCmd, ...(Array.isArray(u.altCmds) ? u.altCmds : [])];
  /** @type {string[]} */
  const cmdNames = [];
  const seenCmds = new Set();
  for (const raw of rawCandidates) {
    if (!isSafeCmdName(raw)) continue;
    const trimmed = raw.trim();
    const key = isWin ? trimmed.toLowerCase() : trimmed;
    if (!seenCmds.has(key)) {
      seenCmds.add(key);
      cmdNames.push(trimmed);
    }
  }
  return cmdNames;
}

/** @param {string} activePath */
function normalizeBinaryBase(activePath) {
  const slash = String(activePath || '').replace(/\\/g, '/');
  return path.posix.basename(slash).toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/, '');
}

/** @param {unknown} name */
function isSafeBrewFormula(name) {
  if (typeof name !== 'string') return false;
  const trimmed = name.trim();
  if (!trimmed || trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\')) return false;
  return SAFE_BREW_FORMULA_RE.test(trimmed);
}

/**
 * Normalize candidate command order for a utility.
 * `util-rustup` always prefers `rustup` before `cargo`, even if an older cached remote registry
 * still lists `checkCmd: "cargo"` and `altCmds: ["rustup"]`.
 * @param {{ id?: string }} u
 * @param {string[]} cmdNames
 * @returns {string[]}
 */
export function orderUtilityCandidateCommands(u, cmdNames) {
  if (u?.id !== 'util-rustup' || !Array.isArray(cmdNames) || cmdNames.length <= 1) return cmdNames;
  /** @type {string[]} */
  const rustups = [];
  /** @type {string[]} */
  const cargos = [];
  /** @type {string[]} */
  const others = [];
  for (const cmd of cmdNames) {
    const lower = cmd.toLowerCase();
    if (lower === 'rustup') rustups.push(cmd);
    else if (lower === 'cargo') cargos.push(cmd);
    else others.push(cmd);
  }
  return [...rustups, ...cargos, ...others];
}

/**
 * Resolve the active binary for a catalog utility.
 * For `util-rustup`, search for `rustup` across PATH and well-known user bin dirs before falling
 * back to `cargo`, so version probing consistently queries `rustup --version` across OSes even when
 * `cargo` appears earlier on PATH than `rustup`.
 *
 * @param {{ id?: string }} u
 * @param {string[]} cmdNames
 * @param {string[]} pathDirs
 * @param {string[]} wellKnownDirs
 * @param {string[] | null} winExts
 * @param {(cmds: string[], dirs: string[], exts: string[] | null) => { command: string, path: string, dir: string, ext: string } | null} findCommandInDirs
 * @returns {{ hit: { command: string, path: string, dir: string, ext: string } | null, inPath: boolean }}
 */
export function resolveUtilityCommandHit(u, cmdNames, pathDirs, wellKnownDirs, winExts, findCommandInDirs) {
  const ordered = orderUtilityCandidateCommands(u, cmdNames);
  if (ordered.length === 0) return { hit: null, inPath: false };

  if (u?.id === 'util-rustup') {
    const rustupCmds = ordered.filter((c) => c.toLowerCase() === 'rustup');
    const fallbackCmds = ordered.filter((c) => c.toLowerCase() !== 'rustup');
    // Prefer on-PATH binaries first, and prefer `rustup` over `cargo` within each tier.
    if (rustupCmds.length > 0) {
      const rustupPathHit = findCommandInDirs(rustupCmds, pathDirs, winExts);
      if (rustupPathHit) return { hit: rustupPathHit, inPath: true };
    }
    if (fallbackCmds.length > 0) {
      const fallbackPathHit = findCommandInDirs(fallbackCmds, pathDirs, winExts);
      if (fallbackPathHit) return { hit: fallbackPathHit, inPath: true };
    }
    if (rustupCmds.length > 0) {
      const rustupOffPathHit = findCommandInDirs(rustupCmds, wellKnownDirs, winExts);
      if (rustupOffPathHit) return { hit: rustupOffPathHit, inPath: false };
    }
    if (fallbackCmds.length > 0) {
      const fallbackOffPathHit = findCommandInDirs(fallbackCmds, wellKnownDirs, winExts);
      if (fallbackOffPathHit) return { hit: fallbackOffPathHit, inPath: false };
    }
    return { hit: null, inPath: false };
  }

  const pathHit = findCommandInDirs(ordered, pathDirs, winExts);
  if (pathHit) return { hit: pathHit, inPath: true };
  const offPathHit = findCommandInDirs(ordered, wellKnownDirs, winExts);
  if (offPathHit) return { hit: offPathHit, inPath: false };
  return { hit: null, inPath: false };
}

/**
 * Derive display name and version-tool label for a scanned utility.
 * When `util-rustup` falls back to `cargo` because `rustup` is absent, label it clearly so
 * users and JSON consumers know the reported version belongs to `cargo`, not `rustup`.
 *
 * @param {{ id?: string, name?: string }} u
 * @param {{ command?: string, path?: string } | null} hit
 * @returns {{ name: string, versionTool: string | null }}
 */
export function resolveUtilityDisplayMeta(u, hit) {
  const defaultName = u?.name || u?.id || 'Utility';
  if (u?.id !== 'util-rustup' || !hit) {
    return { name: defaultName, versionTool: null };
  }
  const matched = normalizeBinaryBase(hit.command || hit.path || '');
  if (matched === 'cargo') {
    return { name: 'Cargo (rustup absent)', versionTool: 'cargo' };
  }
  return { name: defaultName, versionTool: matched || 'rustup' };
}

/**
 * Extract tool-specific semver from `--version` / `version` output.
 * - `go`: parses `go1.24.2`
 * - `rustup`: prefers `rustup <semver>` so stderr `info: ... rustc <semver>` lines never shadow rustup's version
 * - `cargo`: prefers `cargo <semver>`
 *
 * @param {string} text
 * @param {string} activePath
 * @param {(input: string) => string | null} extractSemverFn
 * @returns {string | null}
 */
export function extractToolSpecificVersion(text, activePath, extractSemverFn) {
  const raw = String(text || '');
  const base = normalizeBinaryBase(activePath);
  if (base === 'go') {
    const goMatch = raw.match(/\bgo(\d+\.\d+(?:\.\d+)?)\b/i);
    if (goMatch) return goMatch[1];
  }
  if (base === 'rustup') {
    const rustupMatch = raw.match(/\brustup\s+v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/i);
    if (rustupMatch) return rustupMatch[1];
    // Never misreport the active rustc compiler version from rustup's info lines as rustup's own version.
    const nonInfo = raw
      .split(/\r?\n/)
      .filter((line) => !/^\s*info:/i.test(line) && !/\brustc\s+\d/i.test(line))
      .join('\n')
      .trim();
    return nonInfo ? extractSemverFn(nonInfo) : null;
  }
  if (base === 'cargo') {
    const cargoMatch = raw.match(/\bcargo\s+v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/i);
    if (cargoMatch) return cargoMatch[1];
  }
  return extractSemverFn(raw);
}

/**
 * Split a Homebrew formula version into its base version and numeric bottle revision (`_N`).
 * @param {string} ver
 * @returns {{ base: string, rev: number }}
 */
function splitBrewRevision(ver) {
  const trimmed = String(ver || '').trim();
  const idx = trimmed.lastIndexOf('_');
  if (idx > 0) {
    const suffix = trimmed.slice(idx + 1);
    if (/^\d+$/.test(suffix)) {
      return { base: trimmed.slice(0, idx), rev: Number(suffix) };
    }
  }
  return { base: trimmed, rev: 0 };
}

/**
 * Compare an installed version against a Homebrew latest version (supporting `_N` bottle revisions).
 * @param {string | null | undefined} installedVersion
 * @param {string | null | undefined} latestVersion
 * @param {(a: string, b: string) => number | null} compareSemverFn
 * @returns {boolean}
 */
export function isBrewVersionOutdated(installedVersion, latestVersion, compareSemverFn) {
  if (!installedVersion || !latestVersion) return false;
  const inst = splitBrewRevision(installedVersion);
  const lat = splitBrewRevision(latestVersion);
  const cmp = compareSemverFn(inst.base, lat.base);
  if (cmp === null) return false;
  if (cmp < 0) return true;
  if (cmp > 0) return false;
  return inst.rev < lat.rev;
}

/**
 * Resolve the trusted `brew` binary and formula name for a Homebrew-managed utility row.
 * Never returns an untrusted `brew` path outside `TRUSTED_BREW_PREFIXES`.
 *
 * @param {Record<string, any>} u
 * @param {{ resolveBrewKeg?: (activePath: string) => { formula: string, prefix: string } | null }} [deps]
 * @returns {{ brewCmd: string, formula: string } | null}
 */
export function resolveBrewUtilityTarget(u, deps = {}) {
  if (!u || !u.installed || u.source !== 'brew' || u.bundledByHarnessId || u.bundledByHarnessName) return null;
  // `util-node` intentionally compares against Node.js Active LTS via `nodeRuntime` (#595).
  if (u.id === 'util-node' && u.nodeRuntime) return null;

  let formula =
    u.osPackageManager === 'brew' && isSafeBrewFormula(u.osPackageName)
      ? u.osPackageName.trim()
      : null;
  if (!formula && u.updateAction?.args?.[0] === 'upgrade' && isSafeBrewFormula(u.updateAction?.args?.[1])) {
    formula = u.updateAction.args[1].trim();
  }

  let brewCmd = null;
  if (typeof u.updateAction?.cmd === 'string' && u.updateAction.cmd.trim()) {
    const candidate = u.updateAction.cmd.trim().replace(/\\/g, '/');
    const dir = path.posix.dirname(candidate);
    const base = path.posix.basename(candidate);
    const prefix = path.posix.dirname(dir);
    if (base === 'brew' && path.posix.basename(dir) === 'bin' && TRUSTED_BREW_PREFIXES.has(prefix)) {
      brewCmd = candidate;
    }
  }

  if ((!formula || !brewCmd) && typeof u.activePath === 'string' && u.activePath && typeof deps.resolveBrewKeg === 'function') {
    const keg = deps.resolveBrewKeg(u.activePath);
    if (keg && TRUSTED_BREW_PREFIXES.has(keg.prefix)) {
      if (!formula && isSafeBrewFormula(keg.formula)) formula = keg.formula;
      if (!brewCmd) brewCmd = path.posix.join(keg.prefix, 'bin', 'brew');
    }
  }

  if (!formula || !brewCmd) return null;
  return { brewCmd, formula };
}

/**
 * Hydrate Homebrew-managed utilities from cached `brew:<formula>` entries in `version-cache.json`
 * without spawning `brew` (for `cacheOnly` and offline paths).
 *
 * @param {Array<Record<string, any>>} utilities
 * @param {Record<string, any> | null} cachedVersionData
 * @param {{
 *   resolveBrewKeg?: (activePath: string) => { formula: string, prefix: string } | null,
 *   buildUtilityLatestSource: (u: Record<string, any>) => { type: string },
 *   compareSemver: (a: string, b: string) => number | null,
 *   computeUtilityUpdateStatus: (version: string | null, latest: string | null, inPath?: boolean) => string,
 * }} deps
 */
export function applyCachedBrewUtilityLatestVersions(utilities, cachedVersionData, deps) {
  if (!Array.isArray(utilities) || !cachedVersionData || typeof cachedVersionData !== 'object') return;
  for (const u of utilities) {
    if (!u || !u.installed) continue;
    const latestSource = deps.buildUtilityLatestSource(u);
    if (latestSource.type !== 'none' && u.latestVersion) continue;
    const target = resolveBrewUtilityTarget(u, { resolveBrewKeg: deps.resolveBrewKeg });
    if (!target) continue;
    const cacheKey = `brew:${target.formula}`;
    const entry = Object.hasOwn(cachedVersionData, cacheKey) ? cachedVersionData[cacheKey] : null;
    const cachedVer = typeof entry?.version === 'string' && entry.version.trim() ? entry.version.trim() : null;
    if (!cachedVer) continue;
    u.latestVersion = cachedVer;
    u.outdated = isBrewVersionOutdated(u.version, cachedVer, deps.compareSemver);
    u.updateStatus =
      u.inPath === false
        ? 'not-in-path'
        : u.outdated
          ? 'outdated'
          : deps.computeUtilityUpdateStatus(u.version, cachedVer, u.inPath);
  }
}

/**
 * Query `brew outdated --formula --json=v2` once per trusted Homebrew prefix for installed
 * Homebrew-managed utilities (`HOMEBREW_NO_AUTO_UPDATE=1`, `shell: false`, bounded timeout).
 *
 * @param {Array<Record<string, any>>} utilities
 * @param {Record<string, any>} opts
 * @param {{
 *   resolveBrewKeg?: (activePath: string) => { formula: string, prefix: string } | null,
 *   captureSubprocess?: typeof captureSubprocess,
 * }} [deps]
 * @returns {Promise<{ entries: Array<{ u: Record<string, any>, brewCmd: string, formula: string }>, mapsByBrew: Map<string, Map<string, string | null> | null>, cachedByFormula: Map<string, string>, skippedOffline: boolean, startWipeGen: number, startWipeMarker: string | null }>}
 */
export async function fetchBrewOutdatedForUtilities(utilities, opts = {}, deps = {}) {
  const entries = [];
  const mapsByBrew = new Map();
  const cachedByFormula = new Map();
  const cacheOpts = opts?.cacheDir ? { cacheDir: opts.cacheDir } : {};
  const versionCacheDir = path.dirname(getVersionCachePath(cacheOpts));
  const startWipeGen = getLocalCacheWipeGeneration();
  const startWipeMarker = readCacheWipeMarker(versionCacheDir);
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  if (platform === 'win32' || opts.cacheOnly === true || opts.signal?.aborted) {
    return { entries, mapsByBrew, cachedByFormula, skippedOffline: false, startWipeGen, startWipeMarker };
  }

  let existingCache = null;
  if (!opts.force) {
    try {
      existingCache = readVersionCache(cacheOpts);
    } catch {
      existingCache = null;
    }
  }
  const now = Math.trunc(Date.now());

  /** @type {Map<string, Array<{ u: Record<string, any>, brewCmd: string, formula: string }>>} */
  const byBrew = new Map();
  for (const u of Array.isArray(utilities) ? utilities : []) {
    const target = resolveBrewUtilityTarget(u, { resolveBrewKeg: deps.resolveBrewKeg });
    if (!target) continue;
    const rec = { u, brewCmd: target.brewCmd, formula: target.formula };
    entries.push(rec);
    const cacheKey = `brew:${target.formula}`;
    const cachedEntry = existingCache && Object.hasOwn(existingCache, cacheKey) ? existingCache[cacheKey] : null;
    if (
      !opts.force &&
      typeof cachedEntry?.version === 'string' &&
      typeof cachedEntry?.ts === 'number' &&
      now >= cachedEntry.ts && now - cachedEntry.ts < BREW_CACHE_TTL_MS
    ) {
      cachedByFormula.set(target.formula, cachedEntry.version);
      continue;
    }
    if (!byBrew.has(target.brewCmd)) byBrew.set(target.brewCmd, []);
    byBrew.get(target.brewCmd)?.push(rec);
  }
  if (entries.length === 0 || byBrew.size === 0) {
    return { entries, mapsByBrew, cachedByFormula, skippedOffline: false, startWipeGen, startWipeMarker };
  }

  if (isOfflineMode({ env: opts.env || process.env, offline: opts.offline, configOffline: opts.configOffline })) {
    return { entries, mapsByBrew, cachedByFormula, skippedOffline: true, startWipeGen, startWipeMarker };
  }

  const captureFn =
    typeof opts.captureSubprocess === 'function'
      ? opts.captureSubprocess
      : typeof deps.captureSubprocess === 'function'
        ? deps.captureSubprocess
        : captureSubprocess;
  const timeoutMs =
    Number.isFinite(opts.brewTimeoutMs) && opts.brewTimeoutMs > 0
      ? Math.min(Math.trunc(opts.brewTimeoutMs), 30_000)
      : DEFAULT_BREW_OUTDATED_TIMEOUT_MS;
  const baseEnv = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const brewEnv = { ...baseEnv, HOMEBREW_NO_AUTO_UPDATE: '1', HOMEBREW_NO_ENV_HINTS: '1' };

  await Promise.all(
    [...byBrew.keys()].map(async (brewCmd) => {
      try {
        const res = await captureFn(brewCmd, ['outdated', '--formula', '--json=v2'], {
          timeoutMs,
          cwd: os.tmpdir(),
          signal: opts.signal || null,
          env: brewEnv,
        });
        const usable = Boolean(res?.ok || (res?.code === 1 && !res?.timedOut && !res?.aborted));
        mapsByBrew.set(brewCmd, usable ? parseBrewOutdated(res.stdout, 'formula') : null);
      } catch {
        mapsByBrew.set(brewCmd, null);
      }
    })
  );

  return { entries, mapsByBrew, cachedByFormula, skippedOffline: false, startWipeGen, startWipeMarker };
}

/**
 * Apply fetched Homebrew outdated results to utility rows and persist fresh `brew:<formula>`
 * versions to `version-cache.json` (atomic 0600 write under `withCacheWipeLock`).
 *
 * @param {{ entries: Array<{ u: Record<string, any>, brewCmd: string, formula: string }>, mapsByBrew: Map<string, Map<string, string | null> | null>, cachedByFormula?: Map<string, string>, skippedOffline: boolean, startWipeGen?: number, startWipeMarker?: string | null }} brewState
 * @param {Record<string, any>} opts
 * @param {{
 *   buildUtilityLatestSource: (u: Record<string, any>) => { type: string },
 *   compareSemver: (a: string, b: string) => number | null,
 *   computeUtilityUpdateStatus: (version: string | null, latest: string | null, inPath?: boolean) => string,
 * }} deps
 */
export function applyBrewUtilityLatestResults(brewState, opts, deps) {
  if (!brewState || !Array.isArray(brewState.entries) || brewState.entries.length === 0 || opts?.signal?.aborted) return;

  const cacheOpts = opts?.cacheDir ? { cacheDir: opts.cacheDir } : {};
  let cachedVersionData = null;
  const getCached = () => {
    if (cachedVersionData !== null) return cachedVersionData;
    try {
      cachedVersionData = readVersionCache(cacheOpts);
    } catch {
      cachedVersionData = {};
    }
    return cachedVersionData;
  };

  /** @type {Array<{ key: string, version: string }>} */
  const cacheUpdates = [];
  const now = Math.trunc(Date.now());

  for (const { u, brewCmd, formula } of brewState.entries) {
    const latestSource = deps.buildUtilityLatestSource(u);
    const cacheKey = `brew:${formula}`;

    const freshCached = brewState.cachedByFormula?.get(formula) || null;
    if (freshCached && !brewState.mapsByBrew.has(brewCmd)) {
      if (latestSource.type === 'none' || !u.latestVersion || u.latestCheckFailed) {
        u.latestVersion = freshCached;
        u.outdated = isBrewVersionOutdated(u.version, freshCached, deps.compareSemver);
        u.updateStatus =
          u.inPath === false
            ? 'not-in-path'
            : u.outdated
              ? 'outdated'
              : deps.computeUtilityUpdateStatus(u.version, freshCached, u.inPath);
        u.latestCheckStatus = 'cached';
        u.latestCheckFailed = false;
      }
      continue;
    }

    if (brewState.skippedOffline) {
      if (latestSource.type === 'none') {
        const cached = getCached();
        const entry = Object.hasOwn(cached, cacheKey) ? cached[cacheKey] : null;
        const cachedVer = typeof entry?.version === 'string' ? entry.version : null;
        if (cachedVer) {
          u.latestVersion = cachedVer;
          u.outdated = isBrewVersionOutdated(u.version, cachedVer, deps.compareSemver);
          u.updateStatus =
            u.inPath === false
              ? 'not-in-path'
              : u.outdated
                ? 'outdated'
                : deps.computeUtilityUpdateStatus(u.version, cachedVer, u.inPath);
        }
        u.latestCheckStatus = 'offline';
        u.latestCheckFailed = false;
      }
      continue;
    }

    const outdatedMap = brewState.mapsByBrew.get(brewCmd) ?? null;
    if (!outdatedMap) {
      if (latestSource.type === 'none') {
        const cached = getCached();
        const entry = Object.hasOwn(cached, cacheKey) ? cached[cacheKey] : null;
        const cachedVer =
          typeof entry?.version === 'string' && typeof entry?.ts === 'number' && now >= entry.ts && now - entry.ts < BREW_CACHE_TTL_MS * 48
            ? entry.version
            : null;
        if (cachedVer) {
          u.latestVersion = cachedVer;
          u.outdated = isBrewVersionOutdated(u.version, cachedVer, deps.compareSemver);
          u.updateStatus =
            u.inPath === false
              ? 'not-in-path'
              : u.outdated
                ? 'outdated'
                : deps.computeUtilityUpdateStatus(u.version, cachedVer, u.inPath);
          u.latestCheckStatus = 'cached';
        } else {
          u.updateStatus = u.inPath === false ? 'not-in-path' : 'unknown';
          u.latestCheckStatus = 'failed';
        }
        u.latestCheckFailed = true;
      }
      continue;
    }

    if (outdatedMap.has(formula)) {
      const brewLatest = outdatedMap.get(formula) || null;
      if (latestSource.type === 'none' || !u.latestVersion || u.latestCheckFailed) {
        u.latestVersion = brewLatest;
        u.outdated = Boolean(brewLatest);
        u.updateStatus = u.inPath === false ? 'not-in-path' : brewLatest ? 'outdated' : 'unknown';
        u.latestCheckStatus = 'live';
        u.latestCheckFailed = false;
      }
      if (brewLatest) cacheUpdates.push({ key: cacheKey, version: brewLatest });
    } else if (latestSource.type === 'none') {
      u.latestVersion = u.version || null;
      u.outdated = false;
      u.updateStatus = u.inPath === false ? 'not-in-path' : u.version ? 'up-to-date' : 'unknown';
      u.latestCheckStatus = 'live';
      u.latestCheckFailed = false;
      if (u.version) cacheUpdates.push({ key: cacheKey, version: u.version });
    }
  }

  if (cacheUpdates.length > 0 && !opts?.skipCacheWrite && !opts?.signal?.aborted) {
    const startWipeGen = typeof brewState.startWipeGen === 'number' ? brewState.startWipeGen : getLocalCacheWipeGeneration();
    const versionCacheDir = path.dirname(getVersionCachePath(cacheOpts));
    const startWipeMarker = brewState.startWipeMarker !== undefined ? brewState.startWipeMarker : readCacheWipeMarker(versionCacheDir);
    try {
      withCacheWipeLock(versionCacheDir, () => {
        if (getLocalCacheWipeGeneration() !== startWipeGen || hasCacheWipeOccurred(versionCacheDir, startWipeMarker)) {
          return;
        }
        const merged = readVersionCache(cacheOpts);
        for (const item of cacheUpdates) {
          merged[item.key] = { version: item.version, ts: now };
        }
        writeVersionCache(merged, cacheOpts);
      });
    } catch {
      // Cache persistence is best-effort; never fail utility checks on a read-only cache dir.
    }
  }
}

/** @param {string} rawPath @param {boolean} isWin */
function isRustupExecutableBasename(rawPath, isWin) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return false;
  if (isWin) {
    const base = path.win32.basename(rawPath).toLowerCase();
    return base === 'rustup' || base === 'rustup.exe';
  }
  return path.posix.basename(rawPath) === 'rustup';
}

/** @param {string} rawPath @param {boolean} isWin */
function isAbsoluteCleanPath(rawPath, isWin) {
  if (typeof rawPath !== 'string' || !rawPath || CTRL_CHAR_RE.test(rawPath)) return false;
  if (/^(?:\\\\|\/\/)/.test(rawPath)) return false;
  return isWin ? /^[a-zA-Z]:[\\/]/.test(rawPath) : rawPath.startsWith('/');
}

/** @param {string} rawPath @param {boolean} isWin */
function isMacPortsPath(rawPath, isWin) {
  if (isWin || typeof rawPath !== 'string') return false;
  return /^\/opt\/local\/s?bin\//i.test(rawPath.replace(/\\/g, '/'));
}

/** @param {string} normLower */
function hasExcludedToolDir(normLower) {
  return (
    normLower.includes('/scoop/apps/') ||
    normLower.includes('/go/bin/') ||
    normLower.includes('/.bun/bin/') ||
    normLower.includes('/node_modules/') ||
    normLower.includes('/.local/share/uv/tools/') ||
    normLower.includes('/.local/pipx/venvs/')
  );
}

/**
 * Build a `rustup self update` action for a standalone `util-rustup` install (`cargo`, `user-bin`, or `PATH`).
 * Withholds automatic updates for non-rustup binaries (cargo fallback, wrappers), managed paths, symlinks to managed targets, or tampered catalog entries.
 *
 * @param {{ id?: string, checkCmd?: unknown, altCmds?: unknown } | null | undefined} u
 * @param {string | null | undefined} source
 * @param {{ platform?: string, activePath?: unknown, existsSync?: ((p: string) => boolean) | null, realpathSync?: ((p: string) => string) | null }} [opts]
 * @param {{
 *   detectBundled: (p: string, opts: Record<string, any>) => any,
 *   classifyExternal: (p: string, isWin: boolean) => any,
 *   hasPyvenvCfg: (p: string, opts: { isWin: boolean, existsSyncFn: ((p: string) => boolean) | null }) => boolean,
 *   normalizePath: (p: string, isWin: boolean) => string,
 * }} [deps]
 * @returns {{ cmd: string, args: string[], label: string } | null}
 */
export function buildStandaloneRustupUpdateAction(u, source, opts = {}, deps) {
  if (u?.id !== 'util-rustup' || !deps) return null;
  const cmds = [u.checkCmd, ...(Array.isArray(u.altCmds) ? u.altCmds : [])];
  if (!cmds.some((c) => typeof c === 'string' && c.trim().toLowerCase() === 'rustup')) return null;
  if (source !== 'cargo' && source !== 'user-bin' && source !== 'PATH') return null;

  const isWin = typeof opts.platform === 'string' ? opts.platform === 'win32' : process.platform === 'win32';
  const rawActivePath = typeof opts.activePath === 'string' ? opts.activePath : '';
  if (CTRL_CHAR_RE.test(rawActivePath)) return null;
  const activePath = rawActivePath.trim();
  if (!isAbsoluteCleanPath(activePath, isWin) || !isRustupExecutableBasename(activePath, isWin)) return null;

  const existsSyncFn =
    typeof opts.existsSync === 'function'
      ? opts.existsSync
      : typeof opts.platform !== 'string' || opts.platform === process.platform
        ? fs.existsSync
        : null;

  const isDisallowedTarget = (targetPath) =>
    Boolean(deps.detectBundled(targetPath, opts)) ||
    Boolean(deps.classifyExternal(targetPath, isWin)) ||
    isMacPortsPath(targetPath, isWin) ||
    deps.hasPyvenvCfg(targetPath, { isWin, existsSyncFn }) ||
    hasExcludedToolDir(deps.normalizePath(targetPath, isWin).toLowerCase());

  if (isDisallowedTarget(activePath)) return null;

  const realpathFn =
    typeof opts.realpathSync === 'function'
      ? opts.realpathSync
      : typeof opts.platform !== 'string' || opts.platform === process.platform
        ? fs.realpathSync
        : null;
  if (realpathFn) {
    let resolved = null;
    try {
      const cand = realpathFn(activePath);
      if (typeof cand === 'string' && cand) resolved = cand;
    } catch {
      /* realpath unavailable for virtual or dangling path; fall back to lexical activePath checks */
    }
    if (resolved) {
      if (!isAbsoluteCleanPath(resolved, isWin) || !isRustupExecutableBasename(resolved, isWin)) return null;
      if (resolved !== activePath && isDisallowedTarget(resolved)) return null;
    }
  }

  return { cmd: activePath, args: ['self', 'update'], label: 'rustup self update' };
}
