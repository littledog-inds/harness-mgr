import fs from 'node:fs';
import path from 'node:path';
import { getHostArch, readPeArch, readElfArch, readMachOArch, evaluateArchMatch } from '../arch.js';
import { isCliCompanion } from '../desktop-cli-companions.js';
import {
  detectSuperlogicalRexCompanion,
  detectSuperlogicalRexCompanionAsync,
} from '../desktop-rex.js';
import { isUncPathEntry } from '../rex-sandbox.js';
import { DESKTOP_CATALOG } from './catalog.js';
import { HOME, buildDesktopArchNote } from './shared.js';

/**
 * Candidate install paths of a catalog companion binary for one platform.
 * POSIX home-relative paths resolve against `opts.home`, so tests and WSL probes can inject a home.
 */
export function resolveCompanionCandidatePaths(companion, opts = {}) {
  const platform = opts.platform || process.platform;
  const onlyStrings = (list) => (Array.isArray(list) ? list.filter((p) => typeof p === 'string' && p) : []);
  if (platform === 'win32') return onlyStrings(companion?.winPaths);
  const home = typeof opts.home === 'string' && opts.home ? opts.home : HOME;
  return [
    ...onlyStrings(companion?.homeRelPaths).map((rel) => path.join(home, rel)),
    ...onlyStrings(companion?.posixPaths),
  ];
}

/**
 * Lower-cased process names that need a path check before RAM attribution (#273).
 */
export function getPathAnchoredProcessNames(catalog = DESKTOP_CATALOG) {
  const names = new Set();
  for (const entry of Array.isArray(catalog) ? catalog : []) {
    for (const companion of entry?.companionBinaries || []) {
      for (const n of companion?.processNames || []) {
        if (typeof n === 'string' && n.trim()) names.add(n.trim().toLowerCase());
      }
    }
  }
  return names;
}

function findCompanionByProcessName(lowerName, catalog) {
  for (const entry of Array.isArray(catalog) ? catalog : []) {
    for (const companion of entry?.companionBinaries || []) {
      if ((companion?.processNames || []).some((n) => String(n).toLowerCase() === lowerName)) return companion;
    }
  }
  return null;
}

/**
 * Decide if a running process really is a catalog companion binary (for example `rex-server`).
 * The executable path must be absolute, keep the companion's file name, and either equal a known
 * install path (also after symlink resolution) or sit under the vendor directory segments.
 * A name that no companion claims returns true. A missing or relative path returns false.
 */
export function isCompanionProcessPathAnchored(processName, rawPath, opts = {}) {
  const lowerName = String(processName || '').trim().toLowerCase();
  const catalog = Array.isArray(opts.catalog) ? opts.catalog : DESKTOP_CATALOG;
  const companion = findCompanionByProcessName(lowerName, catalog);
  const verifiedPaths = Array.isArray(opts.verifiedPaths)
    ? opts.verifiedPaths.filter((p) => typeof p === 'string' && p.trim())
    : [];
  if (!companion && verifiedPaths.length === 0) return true;
  if (typeof rawPath !== 'string') return false;
  const norm = rawPath.replace(/ \(deleted\)$/, '').trim().replace(/\\/g, '/');
  if (!norm.startsWith('/') && !/^[a-z]:\//i.test(norm)) return false;
  const segments = norm.split('/');
  if (segments.includes('..') || segments.includes('.')) return false;
  const base = segments[segments.length - 1].toLowerCase();
  const matchesName =
    Boolean(companion?.processNames?.some((n) => String(n).toLowerCase() === base)) ||
    (verifiedPaths.length > 0 && base === lowerName);
  if (!matchesName) return false;

  const platform = opts.platform || process.platform;
  const foldCase = platform === 'win32' || platform === 'darwin';
  const fold = (p) => (foldCase ? p.toLowerCase() : p);
  const wanted = fold(norm);
  const fsOps = opts.fs || fs;
  const candidates = [
    ...verifiedPaths,
    ...(companion ? resolveCompanionCandidatePaths(companion, { platform, home: opts.home }) : []),
  ];
  for (const candidate of candidates) {
    if (fold(candidate.replace(/\\/g, '/')) === wanted) return true;
    if (typeof fsOps.realpathSync !== 'function') continue;
    try {
      if (fold(String(fsOps.realpathSync(candidate)).replace(/\\/g, '/')) === wanted) return true;
    } catch { /* ignore unresolvable candidate symlink */ }
  }
  if (!companion) return false;

  // Vendor anchor: consecutive directory segments (for example `Superlogical/Rex`) above the binary.
  const anchor = Array.isArray(companion.anchorDirSegments)
    ? companion.anchorDirSegments.map((seg) => String(seg).toLowerCase())
    : [];
  if (anchor.length === 0) return false;
  const dirs = segments.slice(0, -1).map((seg) => seg.toLowerCase());
  for (let i = 0; i + anchor.length <= dirs.length; i++) {
    if (anchor.every((seg, j) => dirs[i + j] === seg)) return true;
  }
  return false;
}

/**
 * Find the companion binaries of one catalog entry on disk (presence, path, architecture).
 * Read-only: an existence check and a `stat` per candidate, then one header read. It never runs the binary, so `version`
 * stays null here; the Windows scan fills it from the PE ProductVersion probe.
 */
export function detectCompanionBinaries(entry, opts = {}) {
  // CLI companions (`code`, `zed`...) are PATH commands, not daemons: `detectCliCompanions` checks them.
  const companions = Array.isArray(entry?.companionBinaries) ? entry.companionBinaries.filter((comp) => !isCliCompanion(comp)) : [];
  if (companions.length === 0) return [];
  const platform = opts.platform || process.platform;
  const fsOps = opts.fs || fs;
  const hostArch = opts.hostArch || getHostArch();
  const readArchFn =
    platform === 'win32'
      ? typeof opts.readPeArch === 'function' ? opts.readPeArch : readPeArch
      : platform === 'darwin'
        ? typeof opts.readMachOArch === 'function' ? opts.readMachOArch : readMachOArch
        : typeof opts.readElfArch === 'function' ? opts.readElfArch : readElfArch;
  const archOpts = { platform };
  if (typeof opts.linuxX64EmulationSupported === 'boolean') {
    archOpts.linuxX64EmulationSupported = opts.linuxX64EmulationSupported;
  }

  const out = [];
  for (const companion of companions) {
    if (entry?.id === 'superlogical-rex' && companion?.id === 'rex-server') {
      out.push(detectSuperlogicalRexCompanion(companion, entry, opts));
      continue;
    }
    let found = null;
    for (const candidate of resolveCompanionCandidatePaths(companion, { platform, home: opts.home })) {
      if (opts.signal?.aborted) return out;
      if (isUncPathEntry(candidate)) continue;
      try {
        // Same presence gate as the other scanners: `existsSync`, then `statSync().isFile()`.
        if (!fsOps.existsSync(candidate)) continue;
        const st = fsOps.statSync(candidate);
        if (!st.isFile()) continue;
        if (platform !== 'win32' && typeof st.mode === 'number' && (st.mode & 0o111) === 0) continue;
        found = candidate;
        break;
      } catch { /* skip inaccessible or non-existent companion candidate */ }
    }
    let rawArch = null;
    if (found) {
      try { rawArch = readArchFn(found) || null; } catch { /* ignore unreadable binary header */ }
    }
    const archEval = evaluateArchMatch(rawArch, hostArch, archOpts);
    out.push({
      id: companion.id,
      name: companion.name || companion.id,
      installed: Boolean(found),
      path: found,
      version: null,
      arch: archEval.arch,
      hostArch: archEval.hostArch,
      archStatus: archEval.status,
      archMismatch: archEval.mismatch,
      archLabel: archEval.label,
    });
  }
  return out;
}

/**
 * Attach detected companions to a scanned app. When only the companion is on disk (a headless
 * server install on Linux/WSL, or a server-only Windows install), report the app as installed
 * with `headless: true` and no launch action.
 */
export function applyCompanionBinaries(app, companions, platform) {
  if (!Array.isArray(companions) || companions.length === 0) return app;
  const withCompanions = { ...app, companions };
  const primary = companions.find((comp) => comp.installed);
  if (app.installed || !primary) return withCompanions;
  const archNote =
    primary.archNote ||
    buildDesktopArchNote(
      app,
      {
        arch: primary.arch,
        hostArch: primary.hostArch,
        status: primary.archStatus,
        mismatch: primary.archMismatch,
        label: primary.archLabel,
      },
      { platform }
    );
  return {
    ...withCompanions,
    installed: true,
    headless: true,
    version: primary.version || 'installed',
    source: 'Headless server',
    installPath: primary.path,
    arch: primary.arch,
    hostArch: primary.hostArch,
    archStatus: primary.archStatus,
    archMismatch: primary.archMismatch,
    archLabel: primary.archLabel,
    archNote,
    arm64Note: archNote,
    launchAction: null,
  };
}

export function withCompanionBinaries(apps, detectOpts) {
  return apps.map((app) =>
    applyCompanionBinaries(app, detectCompanionBinaries(app, detectOpts), detectOpts.platform)
  );
}

export async function withCompanionBinariesAsync(apps, detectOpts) {
  const out = [];
  for (const app of apps) {
    if (detectOpts.signal?.aborted) return out;
    const rawComps = Array.isArray(app?.companionBinaries)
      ? app.companionBinaries.filter((c) => !isCliCompanion(c))
      : [];
    const hasRex = app?.id === 'superlogical-rex' && rawComps.some((c) => c?.id === 'rex-server');
    const companions = hasRex
      ? await Promise.all(
          rawComps.map((c) =>
            c?.id === 'rex-server'
              ? detectSuperlogicalRexCompanionAsync(c, app, detectOpts)
              : detectCompanionBinaries({ ...app, companionBinaries: [c] }, detectOpts)[0]
          )
        )
      : detectCompanionBinaries(app, detectOpts);
    out.push(applyCompanionBinaries(app, companions, detectOpts.platform));
  }
  return out;
}
