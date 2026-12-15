// Doctor fixers: hm-shadowed helpers: semver, path variants, protected data dirs, identity drift, shim parsing.
// Split from src/doctor-fixers.js (#485). Zero runtime dependencies; shell: false everywhere.

import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { IS_WIN, normalizeFsPath } from '../../platform.js';
import { isMissingPathError, isPathInsideDir, lstatSafe, realpathSafe } from '../../fs-safe.js';
import { isRemoteOrWslUncPathLocal, isWslUncPathLocal, readFileSingleFd } from './shared.js';

// ═════════════════════════════════════════════════════════════════════════════
// Tier 2 Fixer 6: hm-shadowed (shadowed hm installs on PATH — #362)
// ═════════════════════════════════════════════════════════════════════════════

export const HM_SHADOWED_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const HM_SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const HM_INSTALL_TYPE_KEEP_RANK = Object.freeze({
  npm: 3,
  homebrew: 3,
  git: 2,
  manual: 1,
  release: 0,
});

export function extractRawHmShadowedInstalls(item) {
  if (!item || typeof item !== 'object') return [];
  const rawList = [];
  if (item.activeInstall && typeof item.activeInstall === 'object') {
    rawList.push(item.activeInstall);
  }
  if (Array.isArray(item.shadowedInstalls)) {
    for (const sh of item.shadowedInstalls) {
      if (sh && typeof sh === 'object') rawList.push(sh);
    }
  }
  if (rawList.length === 0) {
    const fallback = Array.isArray(item.allInstalls)
      ? item.allInstalls
      : Array.isArray(item.installs)
        ? item.installs
        : [];
    for (const inst of fallback) {
      if (inst && typeof inst === 'object') rawList.push(inst);
    }
  }
  const seen = new Set();
  const deduped = [];
  for (const inst of rawList) {
    const key = [
      inst.execPath ? normalizeFsPath(path.resolve(inst.execPath)) : '',
      inst.installDir ? normalizeFsPath(path.resolve(inst.installDir)) : '',
      String(inst.installType || ''),
    ].join('|');
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    deduped.push(inst);
  }
  return deduped;
}

function parseHmSemver(raw) {
  if (typeof raw !== 'string') return null;
  const m = HM_SEMVER_RE.exec(raw.trim());
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.') : null,
  };
}

function compareHmSemver(aRaw, bRaw) {
  const a = parseHmSemver(aRaw);
  const b = parseHmSemver(bRaw);
  if (a && !b) return 1;
  if (!a && b) return -1;
  if (!a && !b) return 0;
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (!a.prerelease && b.prerelease) return 1;
  if (a.prerelease && !b.prerelease) return -1;
  if (!a.prerelease && !b.prerelease) return 0;
  const maxLen = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < maxLen; i++) {
    const sa = a.prerelease[i];
    const sb = b.prerelease[i];
    if (sa === undefined) return -1;
    if (sb === undefined) return 1;
    const na = /^\d+$/.test(sa) ? Number(sa) : null;
    const nb = /^\d+$/.test(sb) ? Number(sb) : null;
    if (na !== null && nb !== null) {
      if (na !== nb) return na - nb;
    } else if (na !== null && nb === null) {
      return -1;
    } else if (na === null && nb !== null) {
      return 1;
    } else if (sa !== sb) {
      return sa < sb ? -1 : 1;
    }
  }
  return 0;
}

function getHmInstallTypeKeepRank(installType) {
  const key = String(installType || 'manual').toLowerCase();
  if (Object.prototype.hasOwnProperty.call(HM_INSTALL_TYPE_KEEP_RANK, key)) {
    return HM_INSTALL_TYPE_KEEP_RANK[key];
  }
  return 1;
}

export function compareHmKeepPreference(a, b, { includeActiveTiebreak = true } = {}) {
  const staleDiff = Number(Boolean(a.stale)) - Number(Boolean(b.stale));
  if (staleDiff !== 0) return staleDiff;
  const verDiff = compareHmSemver(b.version, a.version);
  if (verDiff !== 0) return verDiff;
  const typeDiff = getHmInstallTypeKeepRank(b.installType) - getHmInstallTypeKeepRank(a.installType);
  if (typeDiff !== 0) return typeDiff;
  if (includeActiveTiebreak) {
    const activeDiff = Number(Boolean(b.isActive)) - Number(Boolean(a.isActive));
    if (activeDiff !== 0) return activeDiff;
  }
  return 0;
}

export function statSafeLocal(target) {
  try {
    return fs.statSync(target);
  } catch {
    return null;
  }
}

function resolveNearestExistingRealpathLocal(absPath) {
  let cur = path.resolve(absPath);
  const tail = [];
  for (let i = 0; i < 64; i++) {
    const real = realpathSafe(cur);
    if (real) {
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    }
    const parent = path.dirname(cur);
    if (!parent || parent === cur) break;
    tail.push(path.basename(cur));
    cur = parent;
  }
  return null;
}

export function normalizeHmComparePath(rawPath, isWin) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  const abs = path.resolve(rawPath.trim());
  const real = realpathSafe(abs) || abs;
  const norm = real.replace(/[\\/]+$/, '');
  return isWin || IS_WIN ? norm.toLowerCase() : norm;
}

export function normalizeHmLinkPath(rawPath, isWin) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  const abs = path.resolve(rawPath.trim());
  const parent = path.dirname(abs);
  const realParent = realpathSafe(parent) || parent;
  const joined = path.join(realParent, path.basename(abs)).replace(/[\\/]+$/, '');
  return isWin || IS_WIN ? joined.toLowerCase() : joined;
}

function collectHmPathVariants(rawPath, isWin) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return [];
  const abs = path.resolve(rawPath.trim());
  const out = [];
  const seen = new Set();
  const push = (p) => {
    if (!p) return;
    const trimmed = p.length > 3 ? p.replace(/[\\/]+$/, '') : p;
    const key = isWin || IS_WIN ? trimmed.toLowerCase() : trimmed;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ raw: trimmed, key });
  };
  push(abs);
  const real = realpathSafe(abs) || resolveNearestExistingRealpathLocal(abs);
  if (real) push(real);
  return out;
}

export function doesResolvedTargetMatchPlanned(actualTargetPath, plannedTarget, isWin) {
  if (
    typeof actualTargetPath !== 'string' ||
    !actualTargetPath.trim() ||
    isRemoteOrWslUncPathLocal(actualTargetPath) ||
    isWslUncPathLocal(actualTargetPath)
  ) {
    return false;
  }
  if (!plannedTarget || (!plannedTarget.entryPath && !plannedTarget.installDir)) {
    return false;
  }
  const actualVariants = collectHmPathVariants(actualTargetPath, isWin);
  if (actualVariants.length === 0) return false;

  if (
    typeof plannedTarget.entryPath === 'string' &&
    plannedTarget.entryPath.trim() &&
    !isRemoteOrWslUncPathLocal(plannedTarget.entryPath) &&
    !isWslUncPathLocal(plannedTarget.entryPath)
  ) {
    const expectedEntryVariants = collectHmPathVariants(plannedTarget.entryPath, isWin);
    for (const av of actualVariants) {
      for (const ev of expectedEntryVariants) {
        if (av.key === ev.key) return true;
      }
    }
    return false;
  }

  if (
    typeof plannedTarget.installDir === 'string' &&
    plannedTarget.installDir.trim() &&
    !isRemoteOrWslUncPathLocal(plannedTarget.installDir) &&
    !isWslUncPathLocal(plannedTarget.installDir)
  ) {
    const expectedDirVariants = collectHmPathVariants(plannedTarget.installDir, isWin);
    for (const av of actualVariants) {
      for (const dv of expectedDirVariants) {
        if (isPathInsideDir(av.raw, dv.raw, process.platform)) return true;
      }
    }
  }

  return false;
}

export function extractCellarKegRootLocal(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  const slash = rawPath.trim().replace(/\\/g, '/');
  const m = /^(.*?\/Cellar\/harness-mgr\/[^/]+)(?:\/|$)/i.exec(slash);
  return m ? m[1] : null;
}

export function extractBrewPrefixFromBin(brewBin) {
  if (typeof brewBin !== 'string' || !brewBin.trim()) return null;
  const slash = brewBin.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  const m = /^(\/.+)\/bin\/brew$/.exec(slash);
  return m ? m[1] : null;
}

export function extractBrewPrefixFromKegPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  const slash = rawPath.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  const kegMatch = /^(\/.+?)\/(?:Cellar|opt)\/harness-mgr(?:\/|$)/i.exec(slash);
  if (kegMatch) return kegMatch[1];
  const binMatch = /^(\/.+?)\/bin\/(?:hm|harness-mgr)$/i.exec(slash);
  return binMatch ? binMatch[1] : null;
}

function getProtectedHmDataDirs(safetyCtx = {}, backupRoots = []) {
  const dirs = [];
  const seen = new Set();
  const isWin = (safetyCtx.platform || process.platform) === 'win32';
  const pushDir = (d, includeBackups = true) => {
    if (typeof d !== 'string' || !d.trim() || isRemoteOrWslUncPathLocal(d) || isWslUncPathLocal(d)) return;
    const abs = path.resolve(d.trim());
    const addOne = (candidate) => {
      if (!candidate) return;
      const key = IS_WIN ? candidate.toLowerCase() : candidate;
      if (seen.has(key)) return;
      seen.add(key);
      dirs.push(candidate);
    };
    addOne(abs);
    const real = realpathSafe(abs) || resolveNearestExistingRealpathLocal(abs);
    if (real) addOne(real);
    // config.json may itself be a symlink: protect the file it physically resolves to, so a removal root
    // that holds the real config data is refused even when the config directory lives elsewhere.
    for (const base of real && real !== abs ? [abs, real] : [abs]) {
      const cfgPath = path.join(base, 'config.json');
      if (!lstatSafe(cfgPath)) continue;
      const cfgReal = realpathSafe(cfgPath) || resolveNearestExistingRealpathLocal(cfgPath);
      if (cfgReal) addOne(cfgReal);
    }
    if (includeBackups) {
      const backupsAbs = path.join(abs, 'backups');
      addOne(backupsAbs);
      backupRoots.push(backupsAbs);
      const backupsReal = realpathSafe(backupsAbs) || resolveNearestExistingRealpathLocal(backupsAbs);
      if (backupsReal) {
        addOne(backupsReal);
        if (backupsReal !== backupsAbs) backupRoots.push(backupsReal);
      }
    }
  };

  const env = safetyCtx.env || {};
  if (typeof env.HM_CONFIG_DIR === 'string' && env.HM_CONFIG_DIR.trim()) {
    pushDir(env.HM_CONFIG_DIR);
  }
  if (typeof process.env.HM_CONFIG_DIR === 'string' && process.env.HM_CONFIG_DIR.trim()) {
    pushDir(process.env.HM_CONFIG_DIR);
  }

  if (isWin) {
    const base =
      (typeof safetyCtx.localAppDataDir === 'string' && safetyCtx.localAppDataDir.trim()) ||
      (typeof env.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim()) ||
      (safetyCtx.homeDir ? path.join(safetyCtx.homeDir, 'AppData', 'Local') : null);
    if (base) {
      pushDir(path.join(base, 'harness-mgr'));
      pushDir(path.join(base, 'harness-manager'));
    }
  } else {
    const base =
      (typeof safetyCtx.xdgConfigHome === 'string' && safetyCtx.xdgConfigHome.trim()) ||
      (typeof env.XDG_CONFIG_HOME === 'string' && env.XDG_CONFIG_HOME.trim()) ||
      (safetyCtx.homeDir ? path.join(safetyCtx.homeDir, '.config') : null);
    if (base) {
      pushDir(path.join(base, 'harness-mgr'));
      pushDir(path.join(base, 'harness-manager'));
    }
  }

  const hostBase = IS_WIN
    ? process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
    : process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  if (hostBase) {
    pushDir(path.join(hostBase, 'harness-mgr'));
    pushDir(path.join(hostBase, 'harness-manager'));
  }

  return dirs;
}

export function findProtectedDataInsideRemovalRoots(removalRoots, safetyCtx = {}) {
  /** @type {string[]} */
  const backupRoots = [];
  const protectedDirs = getProtectedHmDataDirs(safetyCtx, backupRoots);
  const hostPlatform = process.platform;
  for (const rawRoot of removalRoots || []) {
    if (typeof rawRoot !== 'string' || !rawRoot.trim()) continue;
    if (isRemoteOrWslUncPathLocal(rawRoot) || isWslUncPathLocal(rawRoot)) continue;
    const absRoot = path.resolve(rawRoot.trim());
    const rootVariants = [absRoot];
    const realRoot = realpathSafe(absRoot) || resolveNearestExistingRealpathLocal(absRoot);
    if (realRoot && realRoot !== absRoot) rootVariants.push(realRoot);

    for (const rv of rootVariants) {
      if (lstatSafe(path.join(rv, 'config.json'))) {
        return `Refusing automatic uninstall: config.json exists inside removal root (${rawRoot}).`;
      }
      if (lstatSafe(path.join(rv, 'backups'))) {
        return `Refusing automatic uninstall: backups directory exists inside removal root (${rawRoot}).`;
      }
      for (const pDir of protectedDirs) {
        if (isPathInsideDir(pDir, rv, hostPlatform)) {
          return `Refusing automatic uninstall: hm config/backups directory (${pDir}) resolves inside removal root (${rawRoot}).`;
        }
      }
      // Containment in the other direction: a removal root that lives INSIDE the backups root would delete
      // backup data. Only the backups root is checked this way, so a sibling `app/` next to `backups/`
      // inside the config directory stays removable.
      for (const backupRoot of backupRoots) {
        if (isPathInsideDir(rv, backupRoot, hostPlatform)) {
          return `Refusing automatic uninstall: removal root (${rawRoot}) resolves inside the hm backups directory (${backupRoot}).`;
        }
      }
    }
  }
  return null;
}

/**
 * Return the hm backups root that contains `filePath` (lexically or through a symlinked parent), or `null`.
 * `hm-shadowed` cleanup never unlinks anything inside `HM_CONFIG_DIR/backups`.
 */
export function findHmBackupsRootContainingPath(filePath, safetyCtx = {}) {
  if (typeof filePath !== 'string' || !filePath.trim()) return null;
  /** @type {string[]} */
  const backupRoots = [];
  getProtectedHmDataDirs(safetyCtx, backupRoots);
  const abs = path.resolve(filePath);
  const variants = [abs];
  const parent = path.dirname(abs);
  const realParent = realpathSafe(parent) || resolveNearestExistingRealpathLocal(parent);
  if (realParent && realParent !== parent) variants.push(path.join(realParent, path.basename(abs)));
  for (const variant of variants) {
    for (const backupRoot of backupRoots) {
      if (isPathInsideDir(variant, backupRoot, process.platform)) return backupRoot;
    }
  }
  return null;
}

/**
 * Re-verify, immediately before removing a shadowed release, that the live directory is still the release
 * that was previewed (same install mode and version). Returns a refusal message, or `null` when unchanged.
 */
export function detectReleaseIdentityDrift(target, absReleaseDir, doctorMod, isWin) {
  const describe = (mode, version) => `${mode || 'unknown'}${version ? ` v${version}` : ''}`;
  const previewed = describe('release', target?.version || null);
  // An absent directory has nothing left to protect: each shim is still verified against the planned target
  if (!lstatSafe(absReleaseDir)) return null;
  const live = doctorMod.detectInstallModeNonblocking(absReleaseDir, isWin);
  if (lstatSafe(path.join(absReleaseDir, '.git')) || live?.mode === 'git') {
    return `release directory ${absReleaseDir} is now a git checkout (previewed as ${previewed}).`;
  }
  const liveVersion = live?.pkgInfo?.version || null;
  if (live?.mode !== 'release' || (target?.version || null) !== liveVersion) {
    return `release directory ${absReleaseDir} changed since preview (was ${previewed}, now ${describe(live?.mode, liveVersion)}).`;
  }
  return null;
}

/**
 * Re-verify, immediately before `brew uninstall`, that the live Homebrew keg is still the previewed
 * installation (same keg path and version, and not a git checkout). Returns a refusal message, or `null` when unchanged.
 */
export function detectBrewUninstallIdentityDrift(target, doctorMod, isWin, brewBin) {
  const describe = (mode, version) => `${mode || 'unknown'}${version ? ` v${version}` : ''}`;
  const previewed = describe('homebrew', target?.version || null);
  const rawDir = typeof target?.installDir === 'string' ? target.installDir.trim() : '';
  if (!rawDir || !lstatSafe(rawDir)) {
    return `Refusing brew uninstall: previewed keg ${rawDir || '(unknown)'} no longer exists (previewed as ${previewed}). Re-run \`hm doctor\` to refresh.`;
  }
  const live = doctorMod.detectInstallModeNonblocking(rawDir, isWin);
  const liveVersion = live?.pkgInfo?.version || null;
  if (live?.mode === 'git' || lstatSafe(path.join(rawDir, '.git')) || (target?.version || null) !== liveVersion) {
    return `Refusing brew uninstall: ${rawDir} changed since preview (was ${previewed}, now ${describe(live?.mode, liveVersion)}). Re-run \`hm doctor\` to refresh.`;
  }
  // `brew uninstall harness-mgr` removes the keg Homebrew currently selects, not a path: refuse when another
  // keg exists beside the previewed one, or when `opt/harness-mgr` links to a different keg.
  const kegRoot =
    extractCellarKegRootLocal(rawDir) ||
    extractCellarKegRootLocal(target?.entryPath || '') ||
    extractCellarKegRootLocal(target?.execPath || '');
  if (kegRoot) {
    const kegName = path.basename(kegRoot);
    let siblings = [];
    try {
      siblings = fs.readdirSync(path.dirname(kegRoot)).filter((name) => !name.startsWith('.') && name !== kegName);
    } catch (err) {
      // #557: an unlistable Cellar (EACCES, EIO) cannot prove there is no other keg, so refuse.
      if (!isMissingPathError(err)) {
        return `Refusing brew uninstall: cannot list ${path.dirname(kegRoot)} to check for other harness-mgr kegs (${err?.code || err?.message || err}). Re-run \`hm doctor\` to refresh.`;
      }
    }
    if (siblings.length > 0) {
      return `Refusing brew uninstall: Homebrew now has other harness-mgr keg(s) (${siblings.join(', ')}) beside the previewed ${kegName}. Re-run \`hm doctor\` to refresh.`;
    }
    const brewPrefix = extractBrewPrefixFromBin(brewBin || '') || extractBrewPrefixFromKegPath(kegRoot);
    const optLink = brewPrefix ? path.join(brewPrefix, 'opt', 'harness-mgr') : null;
    if (optLink && lstatSafe(optLink)) {
      const optReal = realpathSafe(optLink);
      const kegReal = realpathSafe(kegRoot);
      if (!optReal || !kegReal || optReal !== kegReal) {
        return `Refusing brew uninstall: ${optLink} no longer links to the previewed keg ${kegRoot}. Re-run \`hm doctor\` to refresh.`;
      }
    }
  }
  return null;
}

function parsePosixShellTokenLocal(text, startIdx) {
  let i = startIdx;
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i++;
  if (i >= text.length) return null;
  let out = '';
  let inSingle = false;
  let inDouble = false;
  while (i < text.length) {
    const ch = text[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else out += ch;
      i++;
      continue;
    }
    if (inDouble) {
      if (ch === '\\' && i + 1 < text.length) {
        out += text[i + 1];
        i += 2;
        continue;
      }
      if (ch === '"') inDouble = false;
      else out += ch;
      i++;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      i++;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      i++;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') break;
    if (ch === '\\' && i + 1 < text.length) {
      out += text[i + 1];
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  if (inSingle || inDouble || !out) return null;
  return { value: out, nextIdx: i };
}

function parsePosixWrapperEntryLocal(rawText) {
  if (typeof rawText !== 'string' || rawText.length === 0) return null;
  const lines = rawText.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const execMatch = /^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*exec\s+/i.exec(line);
    if (!execMatch) continue;
    const first = parsePosixShellTokenLocal(line, execMatch[0].length);
    if (!first) continue;
    const firstBase = path.basename(first.value).toLowerCase();
    if (firstBase === 'node' || firstBase === 'node.exe') {
      const second = parsePosixShellTokenLocal(line, first.nextIdx);
      if (second && second.value && !HM_SHADOWED_CONTROL_CHAR_RE.test(second.value)) {
        return second.value;
      }
    } else if (
      /\/Cellar\/harness-mgr\//i.test(first.value) ||
      /\/opt\/harness-mgr\//i.test(first.value) ||
      /bin[\\/]hm(?:\.m?js)?$/i.test(first.value)
    ) {
      if (!HM_SHADOWED_CONTROL_CHAR_RE.test(first.value)) {
        return first.value;
      }
    }
  }
  return null;
}

function resolveWinShimTargetPathLocal(binDir, rawEntry) {
  const trimmed = String(rawEntry || '').trim();
  if (!trimmed || HM_SHADOWED_CONTROL_CHAR_RE.test(trimmed)) return null;
  if (isRemoteOrWslUncPathLocal(trimmed) || isWslUncPathLocal(trimmed)) return null;
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) {
    return path.resolve(trimmed);
  }
  return path.resolve(binDir, trimmed.replace(/\\/g, '/'));
}

function readOwnedHmShimJsonEntryLocal(binDir) {
  const shimJsonPath = path.join(binDir, 'hm-shim.json');
  const raw = readSmallTextFileSafe(shimJsonPath, 16384);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const owner = typeof parsed.managedBy === 'string' ? parsed.managedBy.trim() : '';
    if (owner !== 'harness-mgr-shim' && owner !== 'harness-manager-shim') return null;
    if (typeof parsed.entry !== 'string' || !parsed.entry.trim()) return null;
    return resolveWinShimTargetPathLocal(binDir, parsed.entry);
  } catch {
    return null;
  }
}

/**
 * Parse an npm/pnpm/yarn generated launcher shim (`.cmd`, `.ps1`, or POSIX sh)
 * and resolve its embedded entry script path relative to `binDir`.
 * Shared between `doctor.js` install hygiene scanning and `doctor-fixers.js` pre-removal verification.
 */
export function parseNpmShimEntry(rawText, binDir) {
  if (typeof rawText !== 'string' || !rawText || typeof binDir !== 'string' || !binDir) return null;
  const patterns = [
    /"%(?:~dp0|dp0%)([\\/][^"\r\n%<>|&^]+?\.(?:m?js|cjs))"/i,
    /"(?:\$basedir|\$PSScriptRoot)([\\/][^"\r\n]+?\.(?:m?js|cjs))"/i,
    /"\$\{basedir\}([\\/][^"\r\n]+?\.(?:m?js|cjs))"/i,
  ];
  for (const re of patterns) {
    const match = re.exec(rawText);
    if (match && match[1]) {
      const rel = match[1].replace(/^[\\/]+/, '').replace(/\\/g, '/');
      if (!rel || HM_SHADOWED_CONTROL_CHAR_RE.test(rel)) continue;
      return path.resolve(binDir, rel);
    }
  }
  return null;
}

export function extractEmbeddedHmShimTarget(filePath, binDir, isWin) {
  if (typeof filePath !== 'string' || !filePath.trim()) return null;
  const absFile = path.resolve(filePath);
  const absBin = binDir ? path.resolve(binDir) : path.dirname(absFile);
  const lst = lstatSafe(absFile);
  if (!lst) return null;

  if (lst.isSymbolicLink()) {
    const realTarget = realpathSafe(absFile);
    if (realTarget) return realTarget;
    try {
      const linkVal = fs.readlinkSync(absFile);
      return path.resolve(path.dirname(absFile), linkVal);
    } catch {
      return null;
    }
  }

  if (!lst.isFile()) return null;
  const raw = readSmallTextFileSafe(absFile, 16384);
  if (!raw) return null;

  const lower = path.basename(absFile).toLowerCase();
  if (isWin) {
    if (lower === 'hm-shim.json') {
      try {
        const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
        const owner = typeof parsed.managedBy === 'string' ? parsed.managedBy.trim() : '';
        if (owner !== 'harness-mgr-shim' && owner !== 'harness-manager-shim') return null;
        return resolveWinShimTargetPathLocal(absBin, parsed.entry);
      } catch {
        return null;
      }
    }
    if (lower === 'hm.cmd' || lower === 'harness-mgr.cmd') {
      const directMatch =
        /^(?:"[^"]*node(?:\.exe)?"|node(?:\.exe)?)\s+"([^"]*harness-(?:mgr|manager)(?:[\\/]app)?[\\/]bin[\\/]hm\.js)"\s+%\*$/im.exec(
          raw
        );
      if (directMatch && directMatch[1]) {
        return resolveWinShimTargetPathLocal(absBin, directMatch[1]);
      }
      const npmEntry = parseNpmShimEntry(raw, absBin);
      if (npmEntry) return npmEntry;
      if (lower === 'hm.cmd') {
        const helperMatch = /%~dp0(hm-shim\.(?:mjs|ps1)|hm\.ps1)/i.exec(raw);
        if (helperMatch && helperMatch[1]) {
          const helperPath = path.join(absBin, helperMatch[1]);
          const helperStat = statSafeLocal(helperPath);
          if (!helperStat || !helperStat.isFile()) {
            return null;
          }
          return readOwnedHmShimJsonEntryLocal(absBin);
        }
        if (/^\s*::\s*harness-(?:mgr|manager)-shim\s*$/im.test(raw)) {
          return readOwnedHmShimJsonEntryLocal(absBin);
        }
      }
      return null;
    }
    if (lower === 'hm.ps1' || lower === 'harness-mgr.ps1') {
      const npmEntry = parseNpmShimEntry(raw, absBin);
      if (npmEntry) return npmEntry;
      if (lower === 'hm.ps1') {
        return readOwnedHmShimJsonEntryLocal(absBin);
      }
      return null;
    }
    if (lower === 'hm' || lower === 'harness-mgr') {
      return parseNpmShimEntry(raw, absBin);
    }
    if (lower === 'hm-shim.mjs' || lower === 'hm-shim.ps1') {
      return readOwnedHmShimJsonEntryLocal(absBin);
    }
    return null;
  }

  const npmPosixEntry = parseNpmShimEntry(raw, absBin);
  if (npmPosixEntry) return npmPosixEntry;
  const wrapperEntry = parsePosixWrapperEntryLocal(raw);
  if (wrapperEntry && (path.isAbsolute(wrapperEntry) || /^[A-Za-z]:[\\/]/.test(wrapperEntry))) {
    return path.resolve(wrapperEntry);
  }
  return null;
}

export function readSmallTextFileSafe(targetPath, maxBytes = 16384) {
  const res = readFileSingleFd(targetPath, maxBytes);
  return res.ok && res.buf ? res.buf.toString('utf8') : null;
}
