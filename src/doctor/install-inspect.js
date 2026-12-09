// Doctor submodule: install-inspect.js

import path from 'node:path';
import { IS_WIN, getConfigDir, isHomebrewCellarPath } from '../platform.js';
import { isPathInsideDir, lstatSafe, realpathSafe, statSafe } from '../fs-safe.js';
import { readFileBoundedSingleFd } from '../diff.js';
import { parseNpmShimEntry } from '../doctor-fixers.js';
import { CONTROL_CHAR_RE, MAX_HM_SHIM_INSPECT_BYTES, HM_PKG_NAMES } from './constants.js';
import { isWslUncPath, isExecutableFilePure } from './helpers.js';

const MAX_HM_SHIM_JSON_BYTES = 8 * 1024;
const HM_SHIM_OWNERS = new Set(['harness-mgr-shim', 'harness-manager-shim']);
const HM_RELEASE_MARKER_OWNERS = new Set(['harness-mgr-installer', 'harness-manager-installer']);
const HM_LOCAL_PROJECT_MARKERS = Object.freeze([
  'package.json',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lock',
  'bun.lockb',
  '.git',
]);
const HM_POSIX_WRAPPER_MARKERS = Object.freeze([
  '# harness-mgr-shim',
  '# harness-manager-shim',
  '# harness-manager-wrapper',
]);
const HM_CELLAR_KEG_RE = /^(.*?\/Cellar\/harness-mgr\/[^/]+)(?:\/|$)/i;
const HM_CELLAR_BIN_OR_LIBEXEC_RE = /\/Cellar\/harness-mgr\/[^/]+\/(?:bin|libexec)(?:\/|$)/i;
const HM_SEMVER_CLEAN_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,64})?$/;
const PS_SINGLE_QUOTE_RE = /['\u2018\u2019\u201a\u201b]/g;
const TRUSTED_HOMEBREW_PREFIXES = new Set(['/opt/homebrew', '/usr/local', '/home/linuxbrew/.linuxbrew']);

export function normalizePathKey(rawPath, isWin) {
  if (typeof rawPath !== 'string' || !rawPath) return '';
  let resolved;
  try {
    resolved = path.resolve(rawPath);
  } catch {
    resolved = rawPath;
  }
  const trimmed = resolved.length > 3 ? resolved.replace(/[\\/]+$/, '') : resolved;
  return isWin || IS_WIN ? trimmed.toLowerCase() : trimmed;
}

export function quoteShellPathForCleanup(filePath, isWin) {
  if (typeof filePath !== 'string' || !filePath || CONTROL_CHAR_RE.test(filePath)) return null;
  if (isWin) {
    return `'${filePath.replace(PS_SINGLE_QUOTE_RE, '$&$&')}'`;
  }
  return `'${filePath.replace(/'/g, "'\\''")}'`;
}

function normalizeWslUncKey(rawPath) {
  const slash = String(rawPath || '').replace(/\//g, '\\').replace(/\\+$/, '');
  // Normalize UNC host and distro name case-insensitively, but preserve case in the Linux path inside the distro.
  const m = /^(\\\\(?:[?.]\\UNC\\)?wsl(?:\.localhost|\$))\\([^\\]+)(.*)$/i.exec(slash);
  if (m) {
    return `wsl:${m[1].toLowerCase()}\\${m[2].toLowerCase()}${m[3]}`;
  }
  return `wsl:${slash}`;
}

function resolveWindowsShimPath(baseDir, rawTarget) {
  const trimmed = String(rawTarget || '').trim();
  if (!trimmed) return null;
  // Preserve Windows drive/UNC roots as-is; normalize relative backslashes so Windows shims resolve on Linux/macOS too.
  if (/^[A-Za-z]:[\\/]/.test(trimmed) || isWslUncPath(trimmed) || trimmed.startsWith('\\\\')) {
    return path.resolve(trimmed);
  }
  const normalizedRel = trimmed.replace(/\\/g, '/');
  return path.resolve(baseDir, normalizedRel);
}

export function readBoundedTextShimSafe(filePath, { followSymlink = false, maxBytes = MAX_HM_SHIM_INSPECT_BYTES } = {}) {
  const target = followSymlink ? realpathSafe(filePath) || filePath : filePath;
  const res = readFileBoundedSingleFd(target, maxBytes);
  if (!res.ok || typeof res.text !== 'string') return null;
  if (res.text.includes('\0')) return null; // binary executable
  return res.text;
}

function readHmShimJsonSafe(binDir, isWin) {
  const shimJsonPath = path.join(binDir, 'hm-shim.json');
  const raw = readBoundedTextShimSafe(shimJsonPath, { followSymlink: false, maxBytes: MAX_HM_SHIM_JSON_BYTES });
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const managedBy = typeof parsed.managedBy === 'string' ? parsed.managedBy.trim() : '';
    const rawEntry = typeof parsed.entry === 'string' ? parsed.entry.trim() : '';
    if (!rawEntry || CONTROL_CHAR_RE.test(rawEntry)) return null;
    if (isWin && isWslUncPath(rawEntry)) {
      return {
        shimJsonPath,
        managedBy,
        isOwned: HM_SHIM_OWNERS.has(managedBy),
        entry: rawEntry,
        isWslUnc: true,
      };
    }
    return {
      shimJsonPath,
      managedBy,
      isOwned: HM_SHIM_OWNERS.has(managedBy),
      entry: resolveWindowsShimPath(binDir, rawEntry),
      isWslUnc: false,
    };
  } catch {
    return null;
  }
}

export function isOwnedWindowsShimFile(fileName, filePath) {
  const raw = readBoundedTextShimSafe(filePath, { followSymlink: false, maxBytes: MAX_HM_SHIM_INSPECT_BYTES });
  if (!raw) return false;
  const lower = fileName.toLowerCase();
  if (lower === 'hm.cmd') {
    if (/^\s*::\s*harness-(?:mgr|manager)-shim\s*$/im.test(raw)) return true;
    // Strict allowlist matching scripts/install.ps1 Test-OwnedShimFile so customized hm.cmd files are never deleted
    const lines = raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length < 2 || lines.length > 10 || lines[0].toLowerCase() !== '@echo off') {
      return false;
    }
    let hasLegacyInvocation = false;
    for (const line of lines) {
      if (
        /^@echo off$/i.test(line) ||
        /^setlocal(?:\s+DisableDelayedExpansion)?$/i.test(line) ||
        /^if\s+exist\s+"[^"]+"\s+goto\s+:hm_direct$/i.test(line) ||
        /^:hm_direct$/i.test(line) ||
        /^exit\s+\/b\s+%ERRORLEVEL%$/i.test(line)
      ) {
        continue;
      }
      if (
        /^(?:"[^"]+"|node(?:\.exe)?)\s+"%~dp0hm-shim\.mjs"\s+%\*$/i.test(line) ||
        /^"%SystemRoot%\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe"\s+-NoProfile\s+-NonInteractive\s+-ExecutionPolicy\s+Bypass\s+-File\s+"%~dp0(?:hm-shim|hm)\.ps1"\s+%\*$/i.test(line) ||
        /^(?:"[^"]*node(?:\.exe)?"|node(?:\.exe)?)\s+"[^"]*harness-(?:mgr|manager)(?:[\\/]app)?[\\/]bin[\\/]hm\.js"\s+%\*$/i.test(line)
      ) {
        hasLegacyInvocation = true;
        continue;
      }
      return false;
    }
    return hasLegacyInvocation;
  }
  if (lower === 'hm-shim.json') {
    try {
      const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
      return Boolean(
        parsed &&
          typeof parsed === 'object' &&
          !Array.isArray(parsed) &&
          typeof parsed.managedBy === 'string' &&
          HM_SHIM_OWNERS.has(parsed.managedBy.trim())
      );
    } catch {
      return false;
    }
  }
  if (lower === 'hm-shim.mjs') {
    return (
      /^\s*\/\/\s*harness-(?:mgr|manager)-shim\s*$/im.test(raw) ||
      (raw.includes("new URL('./hm-shim.json', import.meta.url)") &&
        raw.includes('hm-shim: missing entry path in hm-shim.json'))
    );
  }
  if (lower === 'hm-shim.ps1') {
    return (
      /^\s*#\s*harness-(?:mgr|manager)-shim\s*$/im.test(raw) ||
      (raw.includes("Join-Path $PSScriptRoot 'hm-shim.json'") &&
        raw.includes('hm-shim: invalid'))
    );
  }
  if (lower === 'hm.ps1') {
    return /^\s*#\s*harness-(?:mgr|manager)-shim\s*$/im.test(raw);
  }
  return false;
}

function collectOwnedWindowsShimFiles(binDir, launcherExecPath) {
  // Never suggest deleting hm-shim.* helper files if the launcher itself (or any sibling hm.cmd/hm.ps1
  // that is unowned, symlinked, unreadable, or oversized) may depend on them.
  if (launcherExecPath) {
    const launcherBase = path.basename(launcherExecPath);
    if (!isOwnedWindowsShimFile(launcherBase, launcherExecPath)) {
      return [];
    }
  }
  for (const launcherName of ['hm.cmd', 'hm.ps1']) {
    const launcherPath = path.join(binDir, launcherName);
    const lst = lstatSafe(launcherPath);
    if (!lst) continue;
    // Fail closed if an existing sibling launcher is a symlink/reparse point, directory, or unreadable/oversized
    if (lst.isSymbolicLink() || !lst.isFile()) return [];
    const raw = readBoundedTextShimSafe(launcherPath, { followSymlink: false, maxBytes: MAX_HM_SHIM_INSPECT_BYTES });
    if (raw === null) return [];
    if (/hm-shim\.(?:json|mjs|ps1)/i.test(raw) && !isOwnedWindowsShimFile(launcherName, launcherPath)) {
      return [];
    }
  }
  const owned = [];
  for (const name of ['hm.cmd', 'hm-shim.json', 'hm-shim.mjs', 'hm-shim.ps1', 'hm.ps1']) {
    const candidate = path.join(binDir, name);
    if (isOwnedWindowsShimFile(name, candidate)) {
      owned.push(candidate);
    }
  }
  return owned;
}

export function isOwnedPosixWrapperContent(rawText) {
  if (typeof rawText !== 'string' || !rawText) return false;
  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 3 || lines.length > 6) return false;
  if (lines[0] !== '#!/usr/bin/env sh' && lines[0] !== '#!/bin/sh') return false;
  let hasMarker = false;
  let execCount = 0;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (HM_POSIX_WRAPPER_MARKERS.includes(line)) {
      hasMarker = true;
      continue;
    }
    if (line === 'set -eu' || line === 'set -e') continue;
    if (/^exec\s+node\s+.+\s+"\$@"$/.test(line)) {
      execCount++;
      continue;
    }
    return false;
  }
  return hasMarker && execCount === 1;
}

function parseFirstShellToken(text, startIdx) {
  let i = startIdx;
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i++;
  if (i >= text.length) return null;
  let out = '';
  let inSingle = false;
  let inDouble = false;
  while (i < text.length) {
    const ch = text[i];
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        out += ch;
      }
      i++;
      continue;
    }
    if (inDouble) {
      if (ch === '\\' && i + 1 < text.length) {
        out += text[i + 1];
        i += 2;
        continue;
      }
      if (ch === '"') {
        inDouble = false;
      } else {
        out += ch;
      }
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
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      break;
    }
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

function parsePosixWrapperEntry(rawText) {
  const lines = rawText.split(/\r?\n/);
  const hasOwnedMarker = lines.some((l) => HM_POSIX_WRAPPER_MARKERS.includes(l.trim()));
  let entryPath = null;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const execMatch = /^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*exec\s+/i.exec(line);
    if (!execMatch) continue;
    const first = parseFirstShellToken(line, execMatch[0].length);
    if (!first) continue;
    const firstBase = path.basename(first.value).toLowerCase();
    if (firstBase === 'node' || firstBase === 'node.exe') {
      const second = parseFirstShellToken(line, first.nextIdx);
      if (second && second.value && !CONTROL_CHAR_RE.test(second.value)) {
        entryPath = second.value;
        break;
      }
    } else if (
      /\/Cellar\/harness-mgr\//i.test(first.value) ||
      /\/opt\/harness-mgr\//i.test(first.value) ||
      /bin[\\/]hm(?:\.m?js)?$/i.test(first.value)
    ) {
      if (!CONTROL_CHAR_RE.test(first.value)) {
        entryPath = first.value;
        break;
      }
    }
  }
  return { hasOwnedMarker, entryPath };
}

function inferInstallDirFromEntry(entryPath) {
  if (!entryPath || typeof entryPath !== 'string') return null;
  const resolved = path.resolve(entryPath);
  const base = path.basename(resolved).toLowerCase();
  const parent = path.dirname(resolved);
  const parentBase = path.basename(parent).toLowerCase();
  if ((base === 'hm.js' || base === 'hm.mjs' || base === 'hm.cjs' || base === 'hm' || base === 'harness-mgr') && parentBase === 'bin') {
    return path.dirname(parent);
  }
  return null;
}

function readHmPackageInfoSafe(installDir) {
  if (!installDir) return null;
  const raw = readBoundedTextShimSafe(path.join(installDir, 'package.json'), {
    followSymlink: false,
    maxBytes: 65536,
  });
  if (!raw) return null;
  try {
    const pkg = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) return null;
    const name = typeof pkg.name === 'string' ? pkg.name.trim() : '';
    if (!HM_PKG_NAMES.has(name)) return null;
    const rawVer = typeof pkg.version === 'string' ? pkg.version.trim() : '';
    const version = HM_SEMVER_CLEAN_RE.test(rawVer) ? rawVer : null;
    return { name, version };
  } catch {
    return null;
  }
}

export function hasVerifiedReleaseMarkerNonblocking(installDir) {
  if (!installDir) return false;
  const raw = readBoundedTextShimSafe(path.join(installDir, '.hm-installer-release.json'), {
    followSymlink: false,
    maxBytes: MAX_HM_SHIM_JSON_BYTES,
  });
  if (!raw) return false;
  try {
    const data = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
    if (typeof data.managedBy !== 'string' || !HM_RELEASE_MARKER_OWNERS.has(data.managedBy.trim())) {
      return false;
    }
    const modeVal = typeof data.mode === 'string' ? data.mode.trim() : '';
    if (modeVal && modeVal !== 'release') return false;
    return true;
  } catch {
    return false;
  }
}

function isGlobalNpmInstallDirNonblocking(installDir, isWin) {
  const resolved = path.resolve(installDir);
  const pkgBase = path.basename(resolved);
  const nodeModulesDir = path.dirname(resolved);
  const parentBase = path.basename(nodeModulesDir);
  const eq = (a, b) => (isWin || IS_WIN ? a.toLowerCase() === b.toLowerCase() : a === b);
  if (!eq(pkgBase, 'harness-mgr') || !eq(parentBase, 'node_modules')) {
    return false;
  }
  const segments = resolved.split(/[\\/]+/).filter(Boolean);
  for (const seg of segments) {
    const lower = seg.toLowerCase();
    if (lower === '_npx' || lower === '.npx') return false;
  }
  const nodeModulesParent = path.dirname(nodeModulesDir);
  for (const marker of HM_LOCAL_PROJECT_MARKERS) {
    if (lstatSafe(path.join(nodeModulesParent, marker))) {
      return false;
    }
  }
  return true;
}

/**
 * Nonblocking, O_NOFOLLOW + O_NONBLOCK install-mode classification safe for untrusted PATH targets
 * (never blocks on a FIFO `package.json` or `.hm-installer-release.json`).
 */
export function detectInstallModeNonblocking(installDir, isWin) {
  const dir = path.resolve(installDir);
  if (lstatSafe(path.join(dir, '.git'))) {
    return { mode: 'git', installDir: dir, hasVerifiedReleaseMarker: false, pkgInfo: readHmPackageInfoSafe(dir) };
  }
  const realDir = realpathSafe(dir) || dir;
  if (isHarnessMgrCellarPath(dir, isWin) || isHarnessMgrCellarPath(realDir, isWin)) {
    return { mode: 'homebrew', installDir: dir, hasVerifiedReleaseMarker: false, pkgInfo: readHmPackageInfoSafe(dir) };
  }
  const pkgInfo = readHmPackageInfoSafe(dir);
  if (pkgInfo) {
    if (hasVerifiedReleaseMarkerNonblocking(dir)) {
      return { mode: 'release', installDir: dir, hasVerifiedReleaseMarker: true, pkgInfo };
    }
    if (isGlobalNpmInstallDirNonblocking(dir, isWin)) {
      return { mode: 'npm', installDir: dir, hasVerifiedReleaseMarker: false, pkgInfo };
    }
  }
  return { mode: 'manual', installDir: dir, hasVerifiedReleaseMarker: false, pkgInfo };
}

function isHarnessMgrCellarPath(rawPath, isWin) {
  if (isWin || typeof rawPath !== 'string' || !rawPath) return false;
  const slash = rawPath.replace(/\\/g, '/');
  if (isHomebrewCellarPath(rawPath, false) && HM_CELLAR_BIN_OR_LIBEXEC_RE.test(slash)) {
    return true;
  }
  return /\/Cellar\/harness-mgr\/[^/]+\/bin(?:\/|$)/i.test(slash);
}

function extractCellarKegRoot(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath) return null;
  const m = HM_CELLAR_KEG_RE.exec(rawPath.replace(/\\/g, '/'));
  return m ? m[1] : null;
}

export function deriveNpmGlobalPackageAndPrefix(installDir, isWin, pkgInfo) {
  if (!installDir || typeof installDir !== 'string') return null;
  if (!pkgInfo || !HM_PKG_NAMES.has(pkgInfo.name)) return null;
  const resolved = path.resolve(installDir);
  const pkgBase = path.basename(resolved);
  const nodeModulesDir = path.dirname(resolved);
  const parentBase = path.basename(nodeModulesDir);
  const eq = (a, b) => (isWin || IS_WIN ? a.toLowerCase() === b.toLowerCase() : a === b);
  if (!eq(parentBase, 'node_modules') || !eq(pkgBase, pkgInfo.name)) {
    return null;
  }
  if (!isGlobalNpmInstallDirNonblocking(resolved, isWin)) {
    return null;
  }
  const nmParent = path.dirname(nodeModulesDir);
  if (!nmParent || nmParent === nodeModulesDir) return null;
  if (!isWin) {
    // On POSIX, `npm uninstall -g --prefix P` exclusively targets `P/lib/node_modules/<pkg>`.
    if (path.basename(nmParent) !== 'lib') return null;
    const prefix = path.dirname(nmParent);
    if (!prefix || prefix === nmParent) return null;
    return { prefix, packageName: pkgInfo.name };
  }
  return { prefix: nmParent, packageName: pkgInfo.name };
}

export function deriveVerifiedBrewBinary(entry, isWin) {
  if (isWin) return null;
  const kegRoot =
    extractCellarKegRoot(entry.installDir || '') ||
    extractCellarKegRoot(entry.entryPath || '') ||
    extractCellarKegRoot(entry.execPath || '');
  if (!kegRoot) return null;
  const cellarIdx = kegRoot.toLowerCase().lastIndexOf('/cellar/harness-mgr/');
  if (cellarIdx <= 0) return null;
  const brewPrefix = kegRoot.slice(0, cellarIdx).replace(/\/+$/, '');
  // Only emit an executable brew path for standard trusted Homebrew prefixes (never arbitrary user-writable dirs).
  if (!TRUSTED_HOMEBREW_PREFIXES.has(brewPrefix)) return null;
  const brewBin = path.posix.join(brewPrefix, 'bin', 'brew');
  if (isExecutableFilePure(brewBin, false)) {
    return brewBin;
  }
  return null;
}

function resolveNearestExistingRealpath(absPath) {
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

function getEffectiveConfigDirsForSafety({ env, platform, homeDir, localAppDataDir, xdgConfigHome }) {
  const dirs = [];
  const isWin = platform === 'win32';
  const pushDir = (d) => {
    if (typeof d !== 'string' || !d.trim()) return;
    const abs = path.resolve(d.trim());
    dirs.push(abs);
    const real = realpathSafe(abs) || resolveNearestExistingRealpath(abs);
    if (real && real !== abs) dirs.push(real);
  };
  if (env && typeof env.HM_CONFIG_DIR === 'string' && env.HM_CONFIG_DIR.trim()) {
    pushDir(env.HM_CONFIG_DIR);
  }
  if (typeof process.env.HM_CONFIG_DIR === 'string' && process.env.HM_CONFIG_DIR.trim()) {
    pushDir(process.env.HM_CONFIG_DIR);
  }
  if (isWin) {
    const base =
      (typeof localAppDataDir === 'string' && localAppDataDir.trim()) ||
      (env && typeof env.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim()) ||
      (homeDir ? path.join(homeDir, 'AppData', 'Local') : null);
    if (base) {
      pushDir(path.join(base, 'harness-mgr'));
      pushDir(path.join(base, 'harness-manager'));
    }
  } else {
    const base =
      (typeof xdgConfigHome === 'string' && xdgConfigHome.trim()) ||
      (env && typeof env.XDG_CONFIG_HOME === 'string' && env.XDG_CONFIG_HOME.trim()) ||
      (homeDir ? path.join(homeDir, '.config') : null);
    if (base) {
      pushDir(path.join(base, 'harness-mgr'));
      pushDir(path.join(base, 'harness-manager'));
    }
  }
  pushDir(getConfigDir());
  return dirs;
}

export function isReleaseDirSafeForRecursiveCleanup(installDir, safetyCtx) {
  if (!installDir || typeof installDir !== 'string') return false;
  // Paths here come from host `path.resolve` / `realpathSafe`, so match using host path semantics.
  const hostPlatform = process.platform;
  const checkPaths = [path.resolve(installDir)];
  const realDir = realpathSafe(installDir);
  if (realDir && realDir !== checkPaths[0]) checkPaths.push(realDir);

  // Refuse recursive deletion if config.json lives directly inside the app directory
  for (const p of checkPaths) {
    if (lstatSafe(path.join(p, 'config.json'))) return false;
  }

  // Refuse recursive deletion if any effective config directory overlaps installDir
  // (e.g., HM_CONFIG_DIR points inside or equals installDir, or installDir contains configDir)
  const cfgDirs = getEffectiveConfigDirsForSafety(safetyCtx);
  for (const cfgDir of cfgDirs) {
    for (const p of checkPaths) {
      if (isPathInsideDir(cfgDir, p, hostPlatform)) {
        return false;
      }
    }
  }

  // Refuse recursive deletion if any other detected hm install (target, entry, binDir, or shim) lives inside installDir
  const otherInstalls = Array.isArray(safetyCtx.otherInstalls) ? safetyCtx.otherInstalls : [];
  for (const other of otherInstalls) {
    if (!other) continue;
    const protectedPaths = [
      other.execPath,
      other.binDir,
      other.entryPath,
      other.installDir,
      ...(Array.isArray(other.shims) ? other.shims : []),
    ].filter((x) => typeof x === 'string' && x);
    for (const rawOther of protectedPaths) {
      if (isWslUncPath(rawOther)) continue;
      const variants = [path.resolve(rawOther)];
      const realOther = realpathSafe(rawOther);
      if (realOther && realOther !== variants[0]) variants.push(realOther);
      for (const otherP of variants) {
        for (const p of checkPaths) {
          if (isPathInsideDir(otherP, p, hostPlatform)) {
            return false;
          }
        }
      }
    }
  }
  return true;
}

export function inspectHmExecutableOnPath(execPath, binDir, cmdName, isWin) {
  const lst = lstatSafe(execPath);
  const isSymlink = Boolean(lst?.isSymbolicLink?.());
  const realExec = realpathSafe(execPath);
  const resolvedExec = realExec || path.resolve(execPath);
  const ext = path.extname(execPath).toLowerCase();
  const baseLower = path.basename(execPath).toLowerCase();
  const rawText = readBoundedTextShimSafe(execPath, { followSymlink: true });

  let shimKind = isSymlink ? 'symlink' : 'unknown';
  let entryPath = null;
  let installDir = null;
  let ownedShimFiles = [];
  let entryIsWslUnc = false;

  // 1. Windows install.ps1 shim (`hm.cmd` or owned legacy `hm.ps1` backed by `hm-shim.json`)
  const mentionsHmShim =
    typeof rawText === 'string' &&
    (/(?:^|\n)\s*(?:::|#)\s*harness-(?:mgr|manager)-shim\s*(?:\r?$|\n)/i.test(rawText) ||
      /%~dp0hm-shim\.(?:mjs|ps1)/i.test(rawText) ||
      /Join-Path\s+\$PSScriptRoot\s+'hm-shim\.json'/i.test(rawText));
  if (mentionsHmShim && (baseLower === 'hm.cmd' || baseLower === 'hm.ps1')) {
    const shimMeta = readHmShimJsonSafe(binDir, isWin);
    if (shimMeta && (shimMeta.isOwned || /%~dp0hm-shim\.(?:mjs|ps1)/i.test(rawText))) {
      shimKind = 'hm-installer-shim';
      entryPath = shimMeta.entry;
      entryIsWslUnc = Boolean(shimMeta.isWslUnc);
      if (!entryIsWslUnc) {
        installDir = inferInstallDirFromEntry(entryPath);
      }
      ownedShimFiles = collectOwnedWindowsShimFiles(binDir, execPath);
    }
  }

  // 2. npm / pnpm / yarn generated shims (.cmd, .ps1, or extensionless sh)
  if (!entryPath && typeof rawText === 'string') {
    const npmEntry = parseNpmShimEntry(rawText, binDir);
    if (npmEntry) {
      shimKind = 'npm';
      entryPath = npmEntry;
      installDir = inferInstallDirFromEntry(npmEntry);
    }
  }

  // 3. POSIX install.sh wrapper or Homebrew exec wrapper script (preserve literal backslashes in POSIX paths)
  if (!entryPath && typeof rawText === 'string' && (ext === '' || ext === '.sh')) {
    const parsed = parsePosixWrapperEntry(rawText);
    if (parsed.hasOwnedMarker) {
      shimKind = 'hm-installer-wrapper';
      if (parsed.entryPath) {
        if (isWin && isWslUncPath(parsed.entryPath)) {
          entryPath = parsed.entryPath;
          entryIsWslUnc = true;
        } else if (path.isAbsolute(parsed.entryPath) || /^[A-Za-z]:[\\/]/.test(parsed.entryPath)) {
          entryPath = path.resolve(parsed.entryPath);
          installDir = inferInstallDirFromEntry(entryPath);
        }
      }
      // Require exact whole-wrapper ownership signature before suggesting `rm -f`
      if (!isSymlink && isOwnedPosixWrapperContent(rawText)) {
        ownedShimFiles = [execPath];
      }
    } else if (parsed.entryPath) {
      if (isWin && isWslUncPath(parsed.entryPath)) {
        entryPath = parsed.entryPath;
        entryIsWslUnc = true;
      } else if (path.isAbsolute(parsed.entryPath) || /^[A-Za-z]:[\\/]/.test(parsed.entryPath)) {
        // Only infer targets from absolute paths in unowned wrappers (relative paths depend on caller cwd)
        entryPath = path.resolve(parsed.entryPath);
        const realEntry = realpathSafe(entryPath) || entryPath;
        installDir = inferInstallDirFromEntry(realEntry);
        if (isHarnessMgrCellarPath(realEntry, isWin) || isHarnessMgrCellarPath(resolvedExec, isWin)) {
          shimKind = 'homebrew';
        } else {
          shimKind = 'wrapper';
        }
      }
    }
  }

  // 4. Direct symlink or direct script in `<repo>/bin/hm.js` or Homebrew Cellar
  if (!entryPath) {
    const inferredFromReal = inferInstallDirFromEntry(resolvedExec);
    if (inferredFromReal) {
      const pkg = readHmPackageInfoSafe(inferredFromReal);
      if (pkg || isHarnessMgrCellarPath(resolvedExec, isWin)) {
        entryPath = resolvedExec;
        installDir = inferredFromReal;
        if (isHarnessMgrCellarPath(resolvedExec, isWin)) {
          shimKind = 'homebrew';
        } else if (!isSymlink) {
          shimKind = 'direct';
        }
      }
    }
  }

  // Never probe WSL UNC paths resolved from shim metadata (avoids waking stopped WSL2 distros)
  if (entryIsWslUnc || (isWin && entryPath && isWslUncPath(entryPath))) {
    return {
      execPath,
      binDir,
      cmdName,
      ext,
      isSymlink,
      entryPath,
      installDir: null,
      installType: shimKind === 'hm-installer-shim' ? 'release' : 'manual',
      shimKind,
      pkgInfo: null,
      version: null,
      stale: false,
      hasVerifiedReleaseMarker: false,
      ownedShimFiles,
      targetKey: normalizeWslUncKey(entryPath),
    };
  }

  // Canonicalize entry & installDir through symlinks (handles npm link -> git checkout, Homebrew opt -> Cellar)
  let canonicalEntry = entryPath ? realpathSafe(entryPath) || path.resolve(entryPath) : null;
  let canonicalInstallDir = installDir ? realpathSafe(installDir) || path.resolve(installDir) : null;
  if (canonicalEntry && !canonicalInstallDir) {
    canonicalInstallDir = inferInstallDirFromEntry(canonicalEntry);
  } else if (canonicalEntry && canonicalInstallDir) {
    const inferredReal = inferInstallDirFromEntry(canonicalEntry);
    if (inferredReal) canonicalInstallDir = realpathSafe(inferredReal) || inferredReal;
  }

  const stale = Boolean(entryPath && !statSafe(entryPath));

  // Classify install type via nonblocking regular-file probes: 'release' | 'npm' | 'homebrew' | 'git' | 'manual'
  let installType = 'manual';
  let hasVerifiedReleaseMarker = false;
  let pkgInfo = null;
  if (canonicalInstallDir) {
    const modeInfo = detectInstallModeNonblocking(canonicalInstallDir, isWin);
    installType = modeInfo.mode;
    hasVerifiedReleaseMarker = modeInfo.hasVerifiedReleaseMarker;
    pkgInfo = modeInfo.pkgInfo;
    if (modeInfo.mode === 'manual') {
      if (
        isHarnessMgrCellarPath(canonicalInstallDir, isWin) ||
        isHarnessMgrCellarPath(canonicalEntry || '', isWin) ||
        isHarnessMgrCellarPath(resolvedExec, isWin)
      ) {
        installType = 'homebrew';
      } else if (stale && (shimKind === 'hm-installer-shim' || shimKind === 'hm-installer-wrapper')) {
        installType = 'release';
      } else if (stale && shimKind === 'npm') {
        installType = 'npm';
      }
    }
  } else if (isHarnessMgrCellarPath(resolvedExec, isWin)) {
    installType = 'homebrew';
    canonicalInstallDir = extractCellarKegRoot(resolvedExec) || path.dirname(resolvedExec);
  }

  // Build canonical deduplication target key:
  // - Homebrew Cellar kegs deduplicate by Cellar/harness-mgr/<ver> keg root
  // - Known hm installs deduplicate by canonical installDir
  // - Unknown binaries/scripts deduplicate by canonical executable path
  let targetKey;
  if (installType === 'homebrew') {
    const kegRoot =
      extractCellarKegRoot(canonicalInstallDir || '') ||
      extractCellarKegRoot(canonicalEntry || '') ||
      extractCellarKegRoot(resolvedExec);
    targetKey = kegRoot ? `homebrew:${normalizePathKey(kegRoot, isWin)}` : `dir:${normalizePathKey(canonicalInstallDir || resolvedExec, isWin)}`;
  } else if (canonicalInstallDir) {
    targetKey = `dir:${normalizePathKey(canonicalInstallDir, isWin)}`;
  } else {
    targetKey = `bin:${normalizePathKey(resolvedExec, isWin)}`;
  }

  return {
    execPath,
    binDir,
    cmdName,
    ext,
    isSymlink,
    entryPath: canonicalEntry || entryPath,
    installDir: canonicalInstallDir,
    installType,
    shimKind,
    pkgInfo,
    version: pkgInfo?.version || null,
    stale,
    hasVerifiedReleaseMarker,
    ownedShimFiles,
    targetKey,
  };
}
