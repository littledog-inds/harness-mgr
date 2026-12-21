import fs from 'node:fs';
import path from 'node:path';
import { HM_WINGET_ID } from '../app-version.js';
import { isHomebrewCellarPath } from '../platform.js';
import {
  HM_NPM_PACKAGE,
  HM_PACKAGE_NAMES,
  MAX_MARKER_BYTES,
  RELEASE_MARKER_FILES,
  RELEASE_MARKER_OWNERS,
  REPO_ROOT,
  sanitizeSemver,
} from './constants.js';

const GITHUB_TARBALL_PROVENANCE_RES = [
  /^https:\/\/(?:codeload\.)?github\.com\/(?:littledog-inds|ookla-ariel-ride)\/harness-(?:mgr|manager)(?:\/|\.git|$)/i,
  /^github:(?:littledog-inds|ookla-ariel-ride)\/harness-(?:mgr|manager)(?:[#/?]|$)/i,
  /^git\+https:\/\/github\.com\/(?:littledog-inds|ookla-ariel-ride)\/harness-(?:mgr|manager)(?:\.git)?(?:#|$)/i,
  /^git\+ssh:\/\/git@github\.com[:/](?:littledog-inds|ookla-ariel-ride)\/harness-(?:mgr|manager)(?:\.git)?(?:#|$)/i,
];

const LOCAL_PROJECT_MARKERS = [
  'package.json',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lock',
  'bun.lockb',
  '.git',
];

const HARNESS_MGR_CELLAR_LIBEXEC_RE = /\/Cellar\/harness-mgr\/[^/]+\/libexec(?:\/|$)/i;

export function readAppVersionFresh(installDir = REPO_ROOT) {
  try {
    const pkgPath = path.join(installDir, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    return sanitizeSemver(pkg?.version, '0.0.0');
  } catch {
    // A missing, unreadable or invalid package.json reads as the unknown version 0.0.0. This value only
    // labels versions in update checks and reports; no file write depends on it.
  }
  return '0.0.0';
}

export function isGitCheckout(installDir = REPO_ROOT) {
  try {
    return fs.existsSync(path.join(installDir, '.git'));
  } catch {
    return false;
  }
}

function readRegularJsonNoFollow(filePath, maxBytes) {
  const noFollow = typeof fs.constants?.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
  const openFlags = (fs.constants?.O_RDONLY ?? 0) | noFollow;
  let fd = null;
  try {
    fd = fs.openSync(filePath, openFlags);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return null;
    if (!noFollow) {
      const lst = fs.lstatSync(filePath);
      if (lst.isSymbolicLink() || !lst.isFile()) return null;
    }
    const raw = fs.readFileSync(fd, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Best-effort close of a read-only descriptor; the parse result is already decided.
      }
    }
  }
}

function readPackageMetadata(installDir) {
  const pkg = readRegularJsonNoFollow(path.join(installDir, 'package.json'), 65536);
  if (!pkg) return null;
  return {
    name: typeof pkg.name === 'string' ? pkg.name.trim() : null,
    from: typeof pkg._from === 'string' ? pkg._from.trim() : null,
    resolved: typeof pkg._resolved === 'string' ? pkg._resolved.trim() : null,
  };
}

function isGithubTarballProvenance(pkgMeta) {
  if (!pkgMeta) return false;
  for (const field of [pkgMeta.resolved, pkgMeta.from]) {
    if (typeof field !== 'string' || !field) continue;
    if (GITHUB_TARBALL_PROVENANCE_RES.some((re) => re.test(field))) {
      return true;
    }
  }
  return false;
}

function readReleaseOwnershipMarker(installDir) {
  for (const fileName of RELEASE_MARKER_FILES) {
    const data = readRegularJsonNoFollow(path.join(installDir, fileName), MAX_MARKER_BYTES);
    if (!data) continue;
    if (typeof data.managedBy !== 'string' || !RELEASE_MARKER_OWNERS.has(data.managedBy)) continue;
    const modeVal = typeof data.mode === 'string' ? data.mode.trim() : '';
    if (modeVal && modeVal !== 'release') continue;
    const rawVer = typeof data.version === 'string' ? data.version.trim().replace(/^v/i, '') : '';
    return {
      markerFile: fileName,
      markerVersion: sanitizeSemver(rawVer, null),
    };
  }
  return null;
}

function isGlobalNpmInstallDir(installDir) {
  const resolved = path.resolve(installDir);
  const pkgBase = path.basename(resolved);
  const nodeModulesDir = path.dirname(resolved);
  const parentBase = path.basename(nodeModulesDir);
  const eq = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
  if (!eq(pkgBase, HM_NPM_PACKAGE) || !eq(parentBase, 'node_modules')) {
    return false;
  }
  const segments = resolved.split(/[\\/]+/).filter(Boolean);
  for (const seg of segments) {
    const lower = seg.toLowerCase();
    if (lower === '_npx' || lower === '.npx') return false;
  }
  const nodeModulesParent = path.dirname(nodeModulesDir);
  for (const marker of LOCAL_PROJECT_MARKERS) {
    try {
      if (fs.existsSync(path.join(nodeModulesParent, marker))) {
        return false;
      }
    } catch {
      continue;
    }
  }
  return true;
}

function isHarnessMgrHomebrewKeg(rawPath, isWin) {
  if (!isHomebrewCellarPath(rawPath, isWin)) return false;
  return HARNESS_MGR_CELLAR_LIBEXEC_RE.test(String(rawPath).replace(/\\/g, '/'));
}

/** @param {string} dir */
function isWingetPackageDir(dir) {
  const parent = path.dirname(dir);
  const prefix = `${HM_WINGET_ID.toLowerCase()}_`;
  const name = path.basename(dir).toLowerCase();
  return path.basename(path.dirname(parent)).toLowerCase() === 'winget' &&
    path.basename(parent).toLowerCase() === 'packages' &&
    name.startsWith(prefix) && name.length > prefix.length;
}

/**
 * Detect how `hm` was installed at `installDir`:
 * - `'git'`: local Git checkout / worktree (`.git` present)
 * - `'homebrew'`: Homebrew / Linuxbrew Cellar keg (`.../Cellar/harness-mgr/<ver>/libexec/...`)
 * - `'release'`: installer-managed GitHub Release archive (verified `.hm-installer-release.json`)
 * - `'npm'`: global npm install (`.../node_modules/harness-mgr`, excluding `_npx` caches)
 * - `'winget'`: Windows portable package under WinGet/Packages (manual upgrade only)
 * - `'manual'`: unmanaged directory
 *
 * @feature self-update
 * @boundary Classifies the active hm installation using Git, Homebrew, WinGet, release installer, and global npm markers. WinGet paths select manual upgrade guidance only.
 */
export function detectInstallMode(installDir = REPO_ROOT, opts = {}) {
  const dir = path.resolve(installDir);
  const isWin = typeof opts?.isWin === 'boolean' ? opts.isWin : process.platform === 'win32';
  if (isGitCheckout(dir)) {
    return { mode: 'git', installDir: dir, canSelfUpdate: true };
  }

  let realDir;
  try {
    realDir = fs.realpathSync.native(dir);
  } catch {
    realDir = dir;
  }
  if (
    isHarnessMgrHomebrewKeg(installDir, isWin) ||
    isHarnessMgrHomebrewKeg(dir, isWin) ||
    isHarnessMgrHomebrewKeg(realDir, isWin)
  ) {
    return { mode: 'homebrew', installDir: dir, canSelfUpdate: false };
  }

  const pkgMeta = readPackageMetadata(dir);
  const isHmPkg = pkgMeta !== null && pkgMeta.name !== null && HM_PACKAGE_NAMES.has(pkgMeta.name);

  if (isHmPkg) {
    // WinGet extracts the portable ZIP into a package ID plus a source suffix.
    if (isWin && isWingetPackageDir(realDir)) {
      return { mode: 'winget', installDir: dir, canSelfUpdate: false };
    }
    const marker = readReleaseOwnershipMarker(dir);
    if (marker) {
      return {
        mode: 'release',
        installDir: dir,
        markerFile: marker.markerFile,
        markerVersion: marker.markerVersion,
        canSelfUpdate: true,
      };
    }
    if (isGlobalNpmInstallDir(dir)) {
      const npmSource = isGithubTarballProvenance(pkgMeta) ? 'github-tarball' : 'registry';
      return {
        mode: 'npm',
        npmSource,
        installDir: dir,
        packageName: HM_NPM_PACKAGE,
        canSelfUpdate: true,
      };
    }
  }

  return { mode: 'manual', installDir: dir, canSelfUpdate: false };
}
