import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { getCacheDir, isHomebrewCellarPath } from './platform.js';
import { stripAnsi } from './text.js';
import {
  createLinkedTimeoutController,
  fetchWithNetPolicy,
  getLocalCacheWipeGeneration,
  isOfflineError,
  isOfflineMode,
  resolveNetworkTimeoutMs,
} from './net.js';
import { beginProtectedSwap, hasActiveProtectedSwap } from './runtime-lifecycle.js';
import { HM_GITHUB_REPO, HM_RELEASES_URL, getAppVersion, getMinimalUserAgent, getRepoRoot, setCachedAppVersion } from './app-version.js';

export { hasActiveProtectedSwap, HM_GITHUB_REPO, HM_RELEASES_URL, getAppVersion, getRepoRoot };
import {
  compareSemver,
  getGithubApiAuthHeaders,
  resolveGithubLatestReleaseRedirect,
} from './versions.js';
import {
  isMissingPathError,
  isPathInsideDir,
  hasCacheWipeOccurred,
  readCacheWipeMarker,
  withCacheWipeLock,
  writeFileAtomic,
} from './fs-safe.js';
import { captureSubprocess as execCapture, normalizeExitOutcome } from './subprocess.js';
import {
  runStreamingCommand,
  resolveWindowsCommand,
  resolveWindowsPowerShellExe,
  resolveWindowsNpmNodeShim,
  resolveWindowsCmdExe,
  buildSafeCmdBatchArgs,
} from './updater.js';

const REPO_ROOT = getRepoRoot();
const CACHE_FILE = path.join(getCacheDir(), 'self-update-cache.json');
const CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes
export const HM_NPM_URL = 'https://www.npmjs.com/package/harness-mgr';
const RELEASE_MARKER_FILES = ['.hm-installer-release.json'];
const RELEASE_MARKER_OWNERS = new Set(['harness-mgr-installer', 'harness-manager-installer']);
const HM_NPM_PACKAGE = 'harness-mgr';
const HM_NPM_REGISTRY_BASE = 'https://registry.npmjs.org';
const HM_PACKAGE_NAMES = new Set(['harness-mgr', 'harness-manager']);
const MAX_MARKER_BYTES = 8192;
const MAX_SHIM_INSPECT_BYTES = 16 * 1024;
const MAX_MANPAGE_INSPECT_BYTES = 128 * 1024;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const PS_TYPOGRAPHIC_QUOTE_RE = /[\u2018\u2019\u201a\u201b]/;
const HM_POSIX_WRAPPER_MARKERS = new Set([
  '# harness-mgr-shim',
  '# harness-manager-shim',
  '# harness-manager-wrapper',
]);
const HM_SAFE_POSIX_PATH_RE = /^[A-Za-z0-9._/@:+-]+$/;
const HM_SAFE_NPM_SPEC_RE = /^[A-Za-z0-9@._/:+-]+$/;
const HM_POSIX_BIN_NAMES = new Set(['hm', 'harness-mgr']);
const HM_WIN_BIN_NAMES = new Set(['hm', 'hm.cmd', 'hm.ps1', 'harness-mgr', 'harness-mgr.cmd', 'harness-mgr.ps1']);
const MAX_EEXIST_CAPTURED_LINES = 200;
const MAX_EEXIST_CAPTURED_BYTES = 32 * 1024;
const MAX_EEXIST_LINE_BYTES = 2048;

const STRICT_SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]{1,64}))?$/;
const STRICT_ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:T[\d:.+-]+Z?)?$/;
const SEMVER_PRERELEASE_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz.-';
const ISO_DATE_ALPHABET = '0123456789-T:.+Z';
const URL_SAFE_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~:/?#[]@!$&'()*+,;=%";

function reconstructAscii(raw, alphabet) {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const idx = alphabet.indexOf(raw[i]);
    if (idx === -1) return null;
    out += alphabet[idx];
  }
  return out;
}

function sanitizeSemver(raw, fallback = null) {
  if (typeof raw !== 'string') return fallback;
  const match = STRICT_SEMVER_RE.exec(raw.trim());
  if (!match) return fallback;
  const major = Number.parseInt(match[1], 10);
  const minor = Number.parseInt(match[2], 10);
  const patch = Number.parseInt(match[3], 10);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return fallback;
  }
  if (!match[4]) {
    return `${major}.${minor}.${patch}`;
  }
  const prerelease = reconstructAscii(match[4], SEMVER_PRERELEASE_ALPHABET);
  if (!prerelease) return fallback;
  return `${major}.${minor}.${patch}-${prerelease}`;
}

function sanitizeReleaseUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return null;
  try {
    const parsed = new URL(trimmed);
    const isAllowedHost =
      parsed.protocol === 'https:' &&
      (parsed.hostname === 'github.com' ||
        (parsed.hostname === 'www.npmjs.com' && parsed.pathname.startsWith('/package/harness-mgr')));
    if (!isAllowedHost) return null;
    if (parsed.username || parsed.password) return null;
    const href = parsed.href;
    if (!href || href.length > 512) return null;
    return reconstructAscii(href, URL_SAFE_ALPHABET);
  } catch {
    return null;
  }
}

function sanitizePublishedAt(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 40 || !STRICT_ISO_DATE_RE.test(trimmed)) return null;
  return reconstructAscii(trimmed, ISO_DATE_ALPHABET);
}

function sanitizeCacheRecord(raw, { requireCheckedAt = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rawCheckedAt = Number(raw.checkedAt);
  const hasValidCheckedAt = Number.isFinite(rawCheckedAt) && rawCheckedAt > 0;
  if (requireCheckedAt && !hasValidCheckedAt) return null;
  const checkedAt = hasValidCheckedAt ? Math.trunc(rawCheckedAt) : Math.trunc(Date.now());
  const source = raw.source === 'npm' ? 'npm' : 'github';
  return {
    latestVersion: sanitizeSemver(raw.latestVersion, null),
    releaseUrl: sanitizeReleaseUrl(raw.releaseUrl),
    publishedAt: sanitizePublishedAt(raw.publishedAt),
    checkedAt,
    source,
  };
}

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

const GITHUB_TARBALL_PROVENANCE_RES = [
  /^https:\/\/(?:codeload\.)?github\.com\/(?:littledog-inds|ookla-ariel-ride)\/harness-(?:mgr|manager)(?:\/|\.git|$)/i,
  /^github:(?:littledog-inds|ookla-ariel-ride)\/harness-(?:mgr|manager)(?:[#/?]|$)/i,
  /^git\+https:\/\/github\.com\/(?:littledog-inds|ookla-ariel-ride)\/harness-(?:mgr|manager)(?:\.git)?(?:#|$)/i,
  /^git\+ssh:\/\/git@github\.com[:/](?:littledog-inds|ookla-ariel-ride)\/harness-(?:mgr|manager)(?:\.git)?(?:#|$)/i,
];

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

const HARNESS_MGR_CELLAR_LIBEXEC_RE = /\/Cellar\/harness-mgr\/[^/]+\/libexec(?:\/|$)/i;

function isHarnessMgrHomebrewKeg(rawPath, isWin) {
  if (!isHomebrewCellarPath(rawPath, isWin)) return false;
  return HARNESS_MGR_CELLAR_LIBEXEC_RE.test(String(rawPath).replace(/\\/g, '/'));
}

/**
 * Detect how `hm` was installed at `installDir`:
 * - `'git'`: local Git checkout / worktree (`.git` present)
 * - `'homebrew'`: Homebrew / Linuxbrew Cellar keg (`.../Cellar/harness-mgr/<ver>/libexec/...`)
 * - `'release'`: installer-managed GitHub Release archive (verified `.hm-installer-release.json`)
 * - `'npm'`: global npm install (`.../node_modules/harness-mgr`, excluding `_npx` caches)
 * - `'manual'`: unmanaged directory
 *
 * @feature self-update
 * @boundary Classifies the active hm installation (git, homebrew, release, global npm, or manual) using checkout, Cellar, and release ownership markers.
 */
export function detectInstallMode(installDir = REPO_ROOT, opts = {}) {
  const dir = path.resolve(installDir);
  const isWin = typeof opts?.isWin === 'boolean' ? opts.isWin : process.platform === 'win32';
  if (isGitCheckout(dir)) {
    return { mode: 'git', installDir: dir, canSelfUpdate: true };
  }

  let realDir = dir;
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

function readCache(cacheFile = CACHE_FILE) {
  try {
    if (!fs.existsSync(cacheFile)) return null;
    const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    return sanitizeCacheRecord(parsed, { requireCheckedAt: true });
  } catch {
    return null;
  }
}

function writeCache(data, cacheFile = CACHE_FILE, expectedWipeGen = null, expectedWipeMarker = undefined) {
  const cacheDir = path.dirname(cacheFile);
  return withCacheWipeLock(cacheDir, () => {
    if (expectedWipeGen !== null && getLocalCacheWipeGeneration() !== expectedWipeGen) return false;
    if (expectedWipeMarker !== undefined && hasCacheWipeOccurred(cacheDir, expectedWipeMarker)) return false;
    const cleanRecord = sanitizeCacheRecord(data);
    if (!cleanRecord) return false;
    try {
      writeFileAtomic(cacheFile, JSON.stringify(cleanRecord, null, 2), {
        mode: 0o600,
        tmpPrefix: '.self-update-cache',
      });
      return true;
    } catch {
      return false;
    }
  }, { busyValue: false });
}

function resolveNpmRegistryLatestUrl(npmRegistryBaseUrl = null, env = process.env) {
  let baseHref = HM_NPM_REGISTRY_BASE;
  if (typeof npmRegistryBaseUrl === 'string' && npmRegistryBaseUrl.trim()) {
    try {
      const parsed = new URL(npmRegistryBaseUrl.trim());
      if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) {
        return null;
      }
      baseHref = parsed.href.replace(/\/+$/, '');
    } catch {
      return null;
    }
  } else if (typeof env?.npm_config_registry === 'string' && env.npm_config_registry.trim()) {
    try {
      const parsed = new URL(env.npm_config_registry.trim());
      if (parsed.protocol === 'https:' && !parsed.username && !parsed.password) {
        baseHref = parsed.href.replace(/\/+$/, '');
      }
    } catch (err) {
      // An invalid npm_config_registry URL keeps the default registry.
      if (err?.code !== 'ERR_INVALID_URL') throw err;
    }
  }
  return `${baseHref}/${HM_NPM_PACKAGE}/latest`;
}

async function fetchNpmLatestVersion({
  currentVersion,
  signal,
  npmRegistryBaseUrl = null,
  env = process.env,
  timeoutMs = undefined,
  fetchFn = null,
}) {
  const url = resolveNpmRegistryLatestUrl(npmRegistryBaseUrl, env);
  if (!url) {
    return { ok: false, version: null, error: 'Invalid npm registry URL' };
  }
  const defaultNpmLatestUrl = `${HM_NPM_REGISTRY_BASE}/${HM_NPM_PACKAGE}/latest`;
  const res = await fetchWithNetPolicy(
    url,
    {
      signal,
      headers: {
        'User-Agent': getMinimalUserAgent(currentVersion),
        Accept: 'application/json',
      },
    },
    {
      env,
      timeoutMs,
      defaultTimeoutMs: 4500,
      fetchFn,
      tracePath: url === defaultNpmLatestUrl,
      purpose: 'self-update check (npm)',
    }
  );
  if (!res.ok) {
    await res?.body?.cancel?.().catch(() => {});
    return { ok: false, version: null, error: `npm registry returned ${res.status}` };
  }
  const data = await res.json();
  const latestVersion = sanitizeSemver(typeof data?.version === 'string' ? data.version.trim() : '', null);
  if (!latestVersion) {
    return { ok: false, version: null, error: 'Invalid version metadata from npm registry' };
  }
  return { ok: true, version: latestVersion, error: null };
}

/**
 * Result of `checkSelfUpdate`. `error` is set when the latest release could not be read.
 *
 * @typedef {object} SelfUpdateCheck
 * @property {string} currentVersion
 * @property {string | null} latestVersion
 * @property {boolean} updateAvailable
 * @property {string} releaseUrl
 * @property {string | null} publishedAt
 * @property {number} checkedAt
 * @property {boolean} [isGitCheckout]
 * @property {string} [installMode]
 * @property {string} [npmSource]
 * @property {boolean} [canSelfUpdate]
 * @property {boolean} [cached]
 * @property {boolean} [persisted]
 * @property {string} [resolvedVia]
 * @property {boolean} [offline]
 * @property {boolean} [aborted]
 * @property {string | null} [error]
 */

/**
 * Check for a newer version of `hm` (10-minute local cache unless force=true).
 * Uses the npm registry for registry-installed global npm packages, and GitHub Releases
 * (with 401 anonymous retry and 403/429 `releases/latest` redirect fallback) for git,
 * release-installer, GitHub-tarball npm, and manual installs.
 *
 * @feature self-update
 * @feature network
 * @boundary Queries npm registry or GitHub Releases (with anonymous fallback and redirect probe) for newer hm versions and caches results locally.
 * @returns {Promise<SelfUpdateCheck>}
 */
export async function checkSelfUpdate({
  force = false,
  cacheFile = CACHE_FILE,
  installDir = REPO_ROOT,
  githubWebBaseUrl = null,
  npmRegistryBaseUrl = null,
  env = process.env,
  signal = null,
  timeoutMs = undefined,
  fetchFn = null,
} = {}) {
  const startWipeGen = getLocalCacheWipeGeneration();
  const startWipeMarker = readCacheWipeMarker(path.dirname(cacheFile));
  const isDefaultRoot = sameResolvedPath(installDir, REPO_ROOT);
  const currentVersion = sanitizeSemver(isDefaultRoot ? getAppVersion() : readAppVersionFresh(installDir), '0.0.0');
  const installInfo = detectInstallMode(installDir);
  const gitCheckout = installInfo.mode === 'git';
  const usesNpmRegistry = installInfo.mode === 'npm' && installInfo.npmSource !== 'github-tarball';
  const expectedSource = usesNpmRegistry ? 'npm' : 'github';
  const defaultReleaseUrl = usesNpmRegistry ? HM_NPM_URL : HM_RELEASES_URL;
  const installMeta = {
    isGitCheckout: gitCheckout,
    installMode: installInfo.mode,
    ...(installInfo.npmSource ? { npmSource: installInfo.npmSource } : {}),
    canSelfUpdate: installInfo.canSelfUpdate,
  };

  if (!force) {
    const cached = readCache(cacheFile);
    if (
      cached &&
      cached.checkedAt &&
      cached.source === expectedSource &&
      Date.now() - cached.checkedAt < CACHE_TTL_MS
    ) {
      const cmp = cached.latestVersion ? compareSemver(currentVersion, cached.latestVersion) : null;
      return {
        currentVersion,
        latestVersion: cached.latestVersion || null,
        updateAvailable: cmp !== null && cmp < 0,
        releaseUrl: cached.releaseUrl || defaultReleaseUrl,
        publishedAt: cached.publishedAt || null,
        checkedAt: cached.checkedAt,
        ...installMeta,
        cached: true,
      };
    }
  }

  if (signal?.aborted) {
    return {
      currentVersion,
      latestVersion: null,
      updateAvailable: false,
      releaseUrl: defaultReleaseUrl,
      publishedAt: null,
      checkedAt: Date.now(),
      ...installMeta,
      aborted: true,
      error: 'Aborted',
    };
  }

  const effectiveTimeoutMs = resolveNetworkTimeoutMs({ timeoutMs, defaultMs: 4500, env });
  const linked = createLinkedTimeoutController(effectiveTimeoutMs, signal);
  try {
    if (usesNpmRegistry) {
      const npmRes = await fetchNpmLatestVersion({
        currentVersion,
        signal: linked.signal,
        npmRegistryBaseUrl,
        env,
        timeoutMs: effectiveTimeoutMs,
        fetchFn,
      });
      if (signal?.aborted) {
        return {
          currentVersion,
          latestVersion: null,
          updateAvailable: false,
          releaseUrl: HM_NPM_URL,
          publishedAt: null,
          checkedAt: Date.now(),
          ...installMeta,
          aborted: true,
          error: 'Aborted',
        };
      }
      if (!npmRes.ok) {
        return {
          currentVersion,
          latestVersion: null,
          updateAvailable: false,
          releaseUrl: HM_NPM_URL,
          publishedAt: null,
          checkedAt: Date.now(),
          ...installMeta,
          error: npmRes.error,
        };
      }
      const latestVersion = npmRes.version;
      const now = Math.trunc(Date.now());
      const persisted = writeCache(
        { latestVersion, releaseUrl: HM_NPM_URL, publishedAt: null, checkedAt: now, source: 'npm' },
        cacheFile,
        startWipeGen,
        startWipeMarker
      );
      const cmp = latestVersion ? compareSemver(currentVersion, latestVersion) : null;
      return {
        currentVersion,
        latestVersion,
        updateAvailable: cmp !== null && cmp < 0,
        releaseUrl: HM_NPM_URL,
        publishedAt: null,
        checkedAt: now,
        ...installMeta,
        cached: false,
        persisted,
        resolvedVia: 'npm',
      };
    }

    const apiUrl = `https://api.github.com/repos/${HM_GITHUB_REPO}/releases/latest`;
    const authHeaders = getGithubApiAuthHeaders(apiUrl, env);
    const hasAuth = Boolean(authHeaders.Authorization);
    const minimalUa = getMinimalUserAgent(currentVersion);
    const baseHeaders = {
      'User-Agent': minimalUa,
      Accept: 'application/vnd.github+json',
    };
    let res = await fetchWithNetPolicy(
      apiUrl,
      {
        signal: linked.signal,
        headers: hasAuth ? { ...baseHeaders, ...authHeaders } : baseHeaders,
      },
      { env, timeoutMs: effectiveTimeoutMs, fetchFn, tracePath: true, purpose: 'self-update check (GitHub)' }
    );
    if (res && res.status === 401 && hasAuth) {
      await res?.body?.cancel?.().catch(() => {});
      res = await fetchWithNetPolicy(
        apiUrl,
        {
          signal: linked.signal,
          headers: baseHeaders,
        },
        { env, timeoutMs: effectiveTimeoutMs, fetchFn, tracePath: true, purpose: 'self-update check (GitHub anonymous retry)' }
      );
    }
    if (!res.ok) {
      await res?.body?.cancel?.().catch(() => {});
      if (res.status === 403 || res.status === 429) {
        const redirectRes = await resolveGithubLatestReleaseRedirect(HM_GITHUB_REPO, {
          signal: linked.signal,
          userAgent: minimalUa,
          githubWebBaseUrl,
          timeoutMs: effectiveTimeoutMs,
          env,
          fetchFn,
          purpose: 'self-update check (GitHub redirect)',
        });
        if (redirectRes?.version && !signal?.aborted) {
          const latestVersion = sanitizeSemver(redirectRes.version, null);
          const releaseUrl = sanitizeReleaseUrl(redirectRes.releaseUrl) || HM_RELEASES_URL;
          const now = Math.trunc(Date.now());
          const persisted = writeCache(
            { latestVersion, releaseUrl, publishedAt: null, checkedAt: now, source: 'github' },
            cacheFile,
            startWipeGen,
            startWipeMarker
          );
          const cmp = latestVersion ? compareSemver(currentVersion, latestVersion) : null;
          return {
            currentVersion,
            latestVersion,
            updateAvailable: cmp !== null && cmp < 0,
            releaseUrl,
            publishedAt: null,
            checkedAt: now,
            ...installMeta,
            cached: false,
            persisted,
            resolvedVia: 'redirect',
          };
        }
      }
      return {
        currentVersion,
        latestVersion: null,
        updateAvailable: false,
        releaseUrl: HM_RELEASES_URL,
        publishedAt: null,
        checkedAt: Date.now(),
        ...installMeta,
        error: `GitHub API returned ${res.status}`,
      };
    }
    const data = await res.json();
    if (signal?.aborted) {
      return {
        currentVersion,
        latestVersion: null,
        updateAvailable: false,
        releaseUrl: HM_RELEASES_URL,
        publishedAt: null,
        checkedAt: Date.now(),
        ...installMeta,
        aborted: true,
        error: 'Aborted',
      };
    }
    const rawTag = typeof data?.tag_name === 'string' ? data.tag_name.trim() : '';
    const latestVersion = sanitizeSemver(rawTag.replace(/^v/i, ''), null);
    const releaseUrl = sanitizeReleaseUrl(data?.html_url) || HM_RELEASES_URL;
    const rawPublished = typeof data?.published_at === 'string' ? data.published_at.trim().slice(0, 10) : '';
    const publishedAt = sanitizePublishedAt(rawPublished);
    const now = Math.trunc(Date.now());
    const persisted = writeCache(
      { latestVersion, releaseUrl, publishedAt, checkedAt: now, source: 'github' },
      cacheFile,
      startWipeGen,
      startWipeMarker
    );

    const cmp = latestVersion ? compareSemver(currentVersion, latestVersion) : null;
    return {
      currentVersion,
      latestVersion,
      updateAvailable: cmp !== null && cmp < 0,
      releaseUrl,
      publishedAt,
      checkedAt: now,
      ...installMeta,
      cached: false,
      persisted,
    };
  } catch (err) {
    const offline = isOfflineError(err);
    return {
      currentVersion,
      latestVersion: null,
      updateAvailable: false,
      releaseUrl: defaultReleaseUrl,
      publishedAt: null,
      checkedAt: Date.now(),
      ...installMeta,
      ...(offline ? { offline: true } : {}),
      ...(signal?.aborted ? { aborted: true } : {}),
      error: signal?.aborted ? 'Aborted' : offline ? 'Offline mode enabled' : err?.message || 'Offline',
    };
  } finally {
    linked.cleanup();
  }
}

const STRIPPED_GIT_ENV_KEYS = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
]);

function buildCleanGitEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (STRIPPED_GIT_ENV_KEYS.has(k.toUpperCase())) continue;
    env[k] = v;
  }
  return env;
}

function sameResolvedPath(a, b) {
  try {
    const ra = fs.realpathSync(a);
    const rb = fs.realpathSync(b);
    return process.platform === 'win32'
      ? ra.toLowerCase() === rb.toLowerCase()
      : ra === rb;
  } catch {
    const pa = path.resolve(a);
    const pb = path.resolve(b);
    return process.platform === 'win32'
      ? pa.toLowerCase() === pb.toLowerCase()
      : pa === pb;
  }
}

function strictSameRealPath(a, b, fsOps = fs) {
  try {
    const ra = fsOps.realpathSync(a);
    const rb = fsOps.realpathSync(b);
    return process.platform === 'win32'
      ? ra.toLowerCase() === rb.toLowerCase()
      : ra === rb;
  } catch {
    return false;
  }
}

function resolveSelfUpdatePowerShell(opts = {}) {
  if (typeof opts.powershellBin === 'string' && opts.powershellBin.trim()) {
    return opts.powershellBin.trim();
  }
  const resolveCmd = typeof opts.resolveWindowsCommand === 'function' ? opts.resolveWindowsCommand : resolveWindowsCommand;
  const resolvedPwsh = resolveCmd('pwsh');
  if (
    resolvedPwsh &&
    !resolvedPwsh.blockedCwdShadow &&
    !resolvedPwsh.isBatch &&
    typeof resolvedPwsh.path === 'string' &&
    path.isAbsolute(resolvedPwsh.path)
  ) {
    return resolvedPwsh.path;
  }
  const resolvePs =
    typeof opts.resolveWindowsPowerShellExe === 'function'
      ? opts.resolveWindowsPowerShellExe
      : resolveWindowsPowerShellExe;
  return resolvePs() || null;
}

function tryRealPath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

function isNodeModulesBinPath(targetPath) {
  const segments = path.resolve(targetPath).split(/[\\/]+/).filter(Boolean);
  for (let i = 0; i < segments.length - 1; i++) {
    const cur = process.platform === 'win32' ? segments[i].toLowerCase() : segments[i];
    const next = process.platform === 'win32' ? segments[i + 1].toLowerCase() : segments[i + 1];
    if (cur === 'node_modules' && next === '.bin') return true;
  }
  return false;
}

function isSameDirNormalized(a, b, platform) {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const na = pathMod.resolve(a).replace(/[\\/]+$/, '');
  const nb = pathMod.resolve(b).replace(/[\\/]+$/, '');
  return platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function buildExclusionContext({ installDir, processCwd, platform }) {
  const installSubtrees = [];
  if (installDir && typeof installDir === 'string') {
    const abs = path.resolve(installDir);
    installSubtrees.push(abs);
    const real = tryRealPath(abs);
    if (real && real !== abs) installSubtrees.push(real);
  }
  const exactCwdDirs = [];
  if (processCwd && typeof processCwd === 'string') {
    const abs = path.resolve(processCwd);
    exactCwdDirs.push(abs);
    const real = tryRealPath(abs);
    if (real && real !== abs) exactCwdDirs.push(real);
  }
  return { installSubtrees, exactCwdDirs, platform };
}

function isExcludedSubprocessPath(candidatePath, ctx, { allowInsideCwd = false } = {}) {
  if (!candidatePath || typeof candidatePath !== 'string') return true;
  const checks = [path.resolve(candidatePath)];
  const real = tryRealPath(candidatePath);
  if (real && real !== checks[0]) checks.push(real);
  for (const p of checks) {
    if (isNodeModulesBinPath(p)) return true;
    for (const dir of ctx.installSubtrees) {
      if (isPathInsideDir(p, dir)) return true;
    }
    if (!allowInsideCwd) {
      const pDir = path.dirname(p);
      for (const cwdDir of ctx.exactCwdDirs) {
        if (isSameDirNormalized(p, cwdDir, ctx.platform) || isSameDirNormalized(pDir, cwdDir, ctx.platform)) {
          return true;
        }
      }
    }
  }
  return false;
}

function buildSanitizedSubprocessEnv({ env = process.env, platform, installDir, processCwd, nodeExecPath }) {
  const ctx = buildExclusionContext({ installDir, processCwd, platform });
  const sep = platform === 'win32' ? ';' : ':';
  const isAbs = platform === 'win32' ? (d) => path.win32.isAbsolute(d) : (d) => path.posix.isAbsolute(d);

  let trustedNodeDir = null;
  if (typeof nodeExecPath === 'string' && nodeExecPath.trim()) {
    const candidateNodeDir =
      platform === 'win32' ? path.win32.dirname(nodeExecPath.trim()) : path.posix.dirname(nodeExecPath.trim());
    if (isAbs(candidateNodeDir) && !isExcludedSubprocessPath(candidateNodeDir, ctx, { allowInsideCwd: true })) {
      trustedNodeDir = candidateNodeDir;
    }
  }

  const out = {};
  let sawPathKey = false;
  for (const [k, v] of Object.entries(env || {})) {
    const isPathKey = platform === 'win32' ? k.toUpperCase() === 'PATH' : k === 'PATH';
    if (isPathKey && typeof v === 'string') {
      sawPathKey = true;
      const kept = [];
      const seen = new Set();
      const pushDir = (dir) => {
        const key = platform === 'win32' ? dir.toLowerCase() : dir;
        if (!seen.has(key)) {
          seen.add(key);
          kept.push(dir);
        }
      };
      if (trustedNodeDir) pushDir(trustedNodeDir);
      for (const rawEntry of v.split(sep)) {
        const dir = rawEntry.trim();
        if (!dir || !isAbs(dir)) continue;
        if (isExcludedSubprocessPath(dir, ctx)) continue;
        pushDir(dir);
      }
      out[k] = kept.join(sep);
    } else {
      out[k] = v;
    }
  }
  if (!sawPathKey && trustedNodeDir) {
    out.PATH = trustedNodeDir;
  }
  return out;
}

/** @param {Record<string, any>} ctx */
function resolveSelfUpdateBash({ platform, env, opts = {}, useCustomRunCmd = false }) {
  if (typeof opts.bashBin === 'string' && opts.bashBin.trim()) {
    return opts.bashBin.trim();
  }
  const candidates = ['/bin/bash', '/usr/bin/bash'];
  const rawPath = typeof env?.PATH === 'string' ? env.PATH : '';
  for (const entry of rawPath.split(':')) {
    const dir = entry.trim();
    if (!dir || !path.posix.isAbsolute(dir)) continue;
    candidates.push(path.posix.join(dir, 'bash'));
  }
  if (process.platform !== 'win32') {
    for (const candidate of candidates) {
      try {
        const st = fs.statSync(candidate);
        if (st.isFile() && (st.mode & 0o111) !== 0) {
          return candidate;
        }
      } catch {
        continue;
      }
    }
  }
  return useCustomRunCmd || platform !== 'win32' ? '/bin/bash' : null;
}

/** @param {Record<string, any>} ctx */
function resolveSelfUpdateNpm({ platform, installDir, cwd, env = process.env, opts = {} }) {
  if (typeof opts.npmBin === 'string' && opts.npmBin.trim()) {
    return opts.npmBin.trim();
  }
  const processCwd = typeof opts.processCwd === 'string' && opts.processCwd.trim() ? opts.processCwd.trim() : process.cwd();
  const ctx = buildExclusionContext({ installDir, processCwd, platform });
  const nodeExecPath =
    typeof opts.nodeExecPath === 'string' && opts.nodeExecPath.trim() ? opts.nodeExecPath.trim() : process.execPath;

  // 1. Prefer npm colocated beside the active Node executable.
  // Never exclude a verified active Node bin directory (e.g. $HOME/.nvm/...) just because cwd is $HOME.
  if (nodeExecPath) {
    const nodeDir = platform === 'win32' ? path.win32.dirname(nodeExecPath) : path.dirname(nodeExecPath);
    if (platform === 'win32' && path.win32.isAbsolute(nodeDir)) {
      for (const name of ['npm.cmd', 'npm.exe']) {
        const candidate = path.win32.join(nodeDir, name);
        try {
          if (fs.statSync(candidate).isFile() && !isExcludedSubprocessPath(candidate, ctx, { allowInsideCwd: true })) {
            return candidate;
          }
        } catch {
          continue;
        }
      }
    } else if (platform !== 'win32' && path.posix.isAbsolute(nodeDir)) {
      const candidate = path.posix.join(nodeDir, 'npm');
      try {
        const st = fs.statSync(candidate);
        if (
          st.isFile() &&
          (st.mode & 0o111) !== 0 &&
          !isExcludedSubprocessPath(candidate, ctx, { allowInsideCwd: true })
        ) {
          return candidate;
        }
      } catch {
        // A missing or unusable npm next to node falls back to the PATH lookup below; nothing is written here.
      }
    }
  }

  // 2. Fallback to absolute non-project PATH entries (excluding CWD itself, installDir, and node_modules/.bin)
  const sanitizedEnv = buildSanitizedSubprocessEnv({ env, platform, installDir, processCwd, nodeExecPath: null });
  if (platform === 'win32') {
    const resolveCmd =
      typeof opts.resolveWindowsCommand === 'function' ? opts.resolveWindowsCommand : resolveWindowsCommand;
    const resolved = resolveCmd('npm', { cwd, env: sanitizedEnv });
    if (
      !resolved ||
      resolved.blockedCwdShadow ||
      typeof resolved.path !== 'string' ||
      !path.win32.isAbsolute(resolved.path)
    ) {
      return null;
    }
    if (isExcludedSubprocessPath(resolved.path, ctx)) return null;
    return resolved.path;
  }

  const rawPath = typeof sanitizedEnv?.PATH === 'string' ? sanitizedEnv.PATH : '';
  for (const entry of rawPath.split(':')) {
    const dir = entry.trim();
    if (!dir || !path.posix.isAbsolute(dir)) continue;
    if (isExcludedSubprocessPath(dir, ctx)) continue;
    const candidate = path.join(dir, 'npm');
    try {
      const st = fs.statSync(candidate);
      if (st.isFile() && (st.mode & 0o111) !== 0 && !isExcludedSubprocessPath(candidate, ctx)) {
        return candidate;
      }
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * @param {string} cmd
 * @param {string[]} [args]
 * @param {Record<string, any>} [opts]
 */
function runDetachedPosixStreamingCommand(cmd, args = [], { cwd, env, onLine = () => {} } = {}) {
  return new Promise((resolve) => {
    onLine(`$ ${cmd} ${args.join(' ')}`, false, { replace: false });
    let child;
    try {
      child = spawn(cmd, args, {
        cwd,
        env: env || process.env,
        shell: false,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      const errMsg = err?.message || 'Failed to spawn command';
      onLine(`Error starting command: ${errMsg}`, true, { replace: false });
      resolve({ ok: false, cancelled: false, code: -1, error: errMsg });
      return;
    }

    let settled = false;
    let outBuf = '';
    let errBuf = '';
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const flushBuffer = (buf, isErr) => {
      const parts = buf.split(/\r?\n/);
      const rest = parts.pop() || '';
      for (const line of parts) {
        if (line.length > 0) onLine(line, isErr, { replace: false });
      }
      return rest;
    };

    child.stdout?.on('data', (chunk) => {
      outBuf = flushBuffer(outBuf + chunk.toString('utf8'), false);
    });
    child.stderr?.on('data', (chunk) => {
      errBuf = flushBuffer(errBuf + chunk.toString('utf8'), true);
    });
    child.on('error', (err) => {
      const errMsg = err?.message || 'Command failed';
      onLine(`Error running command: ${errMsg}`, true, { replace: false });
      finish({ ok: false, cancelled: false, code: -1, error: errMsg });
    });
    child.on('close', (code, signal) => {
      if (outBuf.trim()) onLine(outBuf, false, { replace: false });
      if (errBuf.trim()) onLine(errBuf, true, { replace: false });
      const outcome = normalizeExitOutcome(code, signal);
      finish({
        ok: outcome.ok,
        cancelled: false,
        code: outcome.code,
        ...(outcome.signal ? { signal: outcome.signal, error: `terminated by signal ${outcome.signal}` } : {}),
      });
    });
  });
}

async function runNonInterruptibleSwap({ cmd, args, cwd, env, onLine, platform, runCmd, useCustomRunCmd, swapLabel }) {
  let sigintDeferred = false;
  const onSigint = () => {
    sigintDeferred = true;
    onLine(`SIGINT deferred until ${swapLabel} completes…`, true);
  };
  const endProtectedSwap = beginProtectedSwap();
  process.on('SIGINT', onSigint);
  try {
    const detached = platform !== 'win32';
    const cmdRes = useCustomRunCmd
      ? await runCmd(cmd, args, { cwd, ...(env ? { env } : {}), onLine, detached, nonInterruptible: true })
      : detached
        ? await runDetachedPosixStreamingCommand(cmd, args, { cwd, env, onLine })
        : await runCmd(cmd, args, { cwd, ...(env ? { env } : {}), onLine, nonInterruptible: true });
    return { cmdRes, sigintDeferred };
  } finally {
    process.off('SIGINT', onSigint);
    endProtectedSwap();
  }
}

async function execNpmCapture(
  npmExe,
  args,
  { platform, cwd, env, execCap, useCustomExec, timeoutMs = 5000, signal = null }
) {
  if (signal?.aborted) {
    return { code: -1, stdout: '', stderr: '', aborted: true, error: 'aborted' };
  }
  const signalOpt = signal ? { signal } : {};
  if (!useCustomExec && platform === 'win32' && /\.(?:cmd|bat)$/i.test(npmExe)) {
    const nodeShimScript = resolveWindowsNpmNodeShim(npmExe);
    if (nodeShimScript) {
      return execCap(process.execPath, [nodeShimScript, ...args], { cwd, env, timeoutMs, ...signalOpt });
    }
    const cmdExePath = resolveWindowsCmdExe({ cwd, env });
    if (!cmdExePath) {
      return { code: -1, stdout: '', stderr: 'Could not locate a trusted Windows cmd.exe interpreter', error: 'cmd.exe unavailable' };
    }
    try {
      const batchArgs = buildSafeCmdBatchArgs(npmExe, args);
      return execCap(cmdExePath, batchArgs, { cwd, env, timeoutMs, windowsVerbatimArguments: true, ...signalOpt });
    } catch (err) {
      return { code: -1, stdout: '', stderr: err?.message || 'Batch invocation rejected', error: err?.message };
    }
  }
  return execCap(npmExe, args, { cwd, env, timeoutMs, ...signalOpt });
}

function isVersionBelowExpected(actualVersion, expectedVersion) {
  if (!expectedVersion) return false;
  const cmp = compareSemver(actualVersion, expectedVersion);
  return cmp !== null ? cmp < 0 : actualVersion !== expectedVersion;
}

function isDowngradeTarget(beforeVer, targetVer) {
  if (!targetVer) return false;
  const cmp = compareSemver(beforeVer, targetVer);
  return cmp !== null && cmp > 0;
}

function stripOptionalMatchingQuotes(raw) {
  const s = String(raw ?? '').trim();
  if (s.length >= 2 && ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"')))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

/**
 * Parse npm stdout/stderr output for an `EEXIST` file-collision error and extract the colliding path.
 * Works across npm v7-v11+ (`npm ERR!` and `npm error`) on macOS, Linux, and Windows.
 *
 * @param {string | string[]} output
 * @returns {{ code: 'EEXIST', path: string | null } | null}
 */
export function parseNpmEexistCollision(output) {
  const rawLines = Array.isArray(output)
    ? output.flatMap((entry) => String(entry ?? '').split(/\r?\n/))
    : String(output ?? '').split(/\r?\n/);
  const lines = rawLines.map((line) => stripAnsi(line).trim()).filter(Boolean);
  if (lines.length === 0) return null;

  let sawEexist = false;
  let fileExistsPath = null;
  let bareFileExistsPath = null;
  let npmPathField = null;
  let npmDestField = null;
  let syscallPath = null;

  for (const line of lines) {
    if (
      /^npm\s+(?:error|err!)\s+code\s+EEXIST\b/i.test(line) ||
      /\bEEXIST\s*:\s*file already exists\b/i.test(line) ||
      /^npm\s+(?:error|err!)\s+EEXIST\b/i.test(line)
    ) {
      sawEexist = true;
    }

    // Only a line that npm prefixed is npm's record. A bare `File exists:` can come from a lifecycle
    // script, so it is the last resort, used when npm named no path at all.
    const mFile = /^(npm\s+(?:error|err!)\s+)?File exists:\s+(.+)$/i.exec(line);
    if (mFile) {
      const cand = stripOptionalMatchingQuotes(mFile[2]);
      if (cand && !CONTROL_CHAR_RE.test(cand)) {
        if (mFile[1]) fileExistsPath = fileExistsPath || cand;
        else bareFileExistsPath = bareFileExistsPath || cand;
      }
    }

    if (!npmPathField) {
      const mPath = /^npm\s+(?:error|err!)\s+path\s+(.+)$/i.exec(line);
      if (mPath) {
        const cand = stripOptionalMatchingQuotes(mPath[1]);
        if (cand && !CONTROL_CHAR_RE.test(cand)) npmPathField = cand;
      }
    }

    if (!npmDestField) {
      const mDest = /^npm\s+(?:error|err!)\s+dest\s+(.+)$/i.exec(line);
      if (mDest) {
        const cand = stripOptionalMatchingQuotes(mDest[1]);
        if (cand && !CONTROL_CHAR_RE.test(cand)) npmDestField = cand;
      }
    }

    if (!syscallPath) {
      const mSymlink =
        /\bEEXIST\s*:\s*file already exists,\s*(?:symlink|link|rename|copyfile)\s+(?:'[^']*'|"[^"]*"|\S+)\s*->\s*(?:'([^']+)'|"([^"]+)"|(\S+))/i.exec(
          line
        );
      if (mSymlink) {
        const cand = stripOptionalMatchingQuotes(mSymlink[1] || mSymlink[2] || mSymlink[3] || '');
        if (cand && !CONTROL_CHAR_RE.test(cand)) syscallPath = cand;
      } else {
        const mOp =
          /\bEEXIST\s*:\s*file already exists,\s*(?:open|link|mkdir|rename)\s+(?:'([^']+)'|"([^"]+)"|(\S+))/i.exec(line);
        if (mOp) {
          const cand = stripOptionalMatchingQuotes(mOp[1] || mOp[2] || mOp[3] || '');
          if (cand && !CONTROL_CHAR_RE.test(cand)) syscallPath = cand;
        }
      }
    }
  }

  if (!sawEexist) return null;

  return {
    code: 'EEXIST',
    path: fileExistsPath || npmDestField || syscallPath || npmPathField || bareFileExistsPath || null,
  };
}

function readBoundedRegularTextNoFollow(filePath, maxBytes, fsOps = fs) {
  let fd = null;
  try {
    if (
      typeof fsOps.openSync === 'function' &&
      typeof fsOps.fstatSync === 'function' &&
      typeof fsOps.readSync === 'function' &&
      typeof fsOps.closeSync === 'function'
    ) {
      const noFollow = typeof fs.constants?.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
      const nonBlock = typeof fs.constants?.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0;
      const openFlags = (fs.constants?.O_RDONLY ?? 0) | noFollow | nonBlock;
      fd = fsOps.openSync(filePath, openFlags);
      const st = fsOps.fstatSync(fd);
      if (!st.isFile() || st.size === 0 || st.size > maxBytes) return null;
      if (!noFollow && typeof fsOps.lstatSync === 'function') {
        const lst = fsOps.lstatSync(filePath);
        if (lst.isSymbolicLink() || !lst.isFile()) return null;
      }
      const buf = Buffer.alloc(maxBytes + 1);
      const bytesRead = fsOps.readSync(fd, buf, 0, buf.length, 0);
      if (bytesRead <= 0 || bytesRead > maxBytes) return null;
      const slice = buf.subarray(0, bytesRead);
      if (slice.includes(0)) return null;
      return slice.toString('utf8');
    }
    const raw = fsOps.readFileSync(filePath, 'utf8');
    if (typeof raw !== 'string' || !raw || Buffer.byteLength(raw, 'utf8') > maxBytes || raw.includes('\0')) {
      return null;
    }
    return raw;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fsOps.closeSync(fd);
      } catch {
        // Best-effort close of a read-only descriptor; the read result is already decided.
      }
    }
  }
}

/**
 * Check that `entryPath` physically resolves to `<pkgRoot>/bin/hm.js` of a package whose `package.json`
 * declares `name: "harness-mgr"` and `bin.hm` -> `bin/hm.js`. Path substrings are never trusted.
 */
function isHmPackageEntry(entryPath, fsOps = fs, homePath = null) {
  if (typeof entryPath !== 'string' || !entryPath || CONTROL_CHAR_RE.test(entryPath)) return false;
  // A path read from a launcher file is untrusted: never look up one that leads to a foreign UNC share.
  if (looksLikeWindowsPath(entryPath) && windowsPathReachesForeignUnc(entryPath, homePath, fsOps)) return false;
  if (!path.isAbsolute(entryPath)) return false;
  let real = null;
  try {
    real = fsOps.realpathSync(entryPath);
    if (!fsOps.statSync(real).isFile()) return false;
  } catch {
    return false;
  }
  if (!/(?:^|\/)bin\/hm\.js$/.test(String(real).replace(/\\/g, '/'))) return false;
  const pkgRoot = path.resolve(path.dirname(real), '..');
  const raw = readBoundedRegularTextNoFollow(path.join(pkgRoot, 'package.json'), 65536, fsOps);
  if (!raw) return false;
  try {
    const parsed = JSON.parse(raw);
    if (parsed?.name !== HM_NPM_PACKAGE) return false;
    const binHm = parsed?.bin && typeof parsed.bin === 'object' ? parsed.bin.hm : null;
    return typeof binHm === 'string' && binHm.replace(/^\.\//, '') === 'bin/hm.js';
  } catch {
    return false;
  }
}

function isVerifiedPosixHmWrapper(rawText, fsOps = fs) {
  if (typeof rawText !== 'string' || !rawText) return false;
  const allLines = rawText.replace(/^\uFEFF/, '').split(/\r?\n/);
  if (allLines.length > 16) return false;
  const lines = allLines.map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2 || lines.length > 8) return false;
  if (!/^#!\s*(?:\/usr\/bin\/env\s+(?:sh|bash)|\/bin\/(?:sh|bash))$/.test(lines[0])) {
    return false;
  }

  let hasMarker = false;
  let execCount = 0;
  let execPath = null;
  const singleQuotedExecRe = /^exec\s+node\s+'((?:[^']|'\\'')+\/bin\/hm\.js)'\s+"\$@"$/;
  const doubleOrBareExecRe =
    /^exec\s+node\s+(?:"([^";|&`$]+\/bin\/hm\.js)"|([^\s"'`;|&$]+\/bin\/hm\.js))\s+"\$@"$/;

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (HM_POSIX_WRAPPER_MARKERS.has(line)) {
      hasMarker = true;
      continue;
    }
    if (line.startsWith('#')) {
      continue;
    }
    if (/^set\s+-[euo]+(?:\s+pipefail)?$/.test(line)) {
      continue;
    }
    const mSingle = execCount === 0 ? singleQuotedExecRe.exec(line) : null;
    if (mSingle) {
      execCount++;
      execPath = mSingle[1].replace(/'\\''/g, "'");
      continue;
    }
    if (execCount === 0) {
      const m = doubleOrBareExecRe.exec(line);
      if (m) {
        const argPath = m[1] || m[2] || '';
        if (!/[;|&`$]|\$\(/.test(argPath)) {
          execCount++;
          execPath = argPath;
          continue;
        }
      }
    }
    return false;
  }

  if (execCount !== 1) return false;
  // Unmarked wrappers are trusted only when the exec target is a real harness-mgr package entry on disk.
  return hasMarker || isHmPackageEntry(execPath, fsOps);
}

// Body of the installer-generated `hm-shim.mjs` (`$mjsShimContent` in scripts/install.ps1), trimmed, without the marker.
const STANDALONE_MJS_HM_SHIM_BODY = Object.freeze([
  "import { readFileSync } from 'node:fs';",
  "import { pathToFileURL } from 'node:url';",
  "const configPath = new URL('./hm-shim.json', import.meta.url);",
  "const config = JSON.parse(readFileSync(configPath, 'utf8'));",
  "if (!config || typeof config.entry !== 'string' || !config.entry) {",
  "console.error('hm-shim: missing entry path in hm-shim.json');",
  'process.exit(1);',
  '}',
  'await import(pathToFileURL(config.entry).href);',
]);

/** True when `filePath` is a regular file holding exactly the installer's `hm-shim.mjs` (marker line optional). */
function isOwnedHmShimMjsFile(filePath, fsOps = fs) {
  const raw = readBoundedRegularTextNoFollow(filePath, MAX_SHIM_INSPECT_BYTES, fsOps);
  if (!raw) return false;
  const lines = raw
    .replace(/^﻿/, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (/^\/\/\s*harness-(?:mgr|manager)-shim$/.test(lines[0] || '')) lines.shift();
  return (
    lines.length === STANDALONE_MJS_HM_SHIM_BODY.length && lines.every((l, i) => l === STANDALONE_MJS_HM_SHIM_BODY[i])
  );
}

/** True when `filePath` is a regular file holding exactly the installer's PowerShell shim. */
function isOwnedHmShimPs1File(filePath, fsOps = fs) {
  const raw = readBoundedRegularTextNoFollow(filePath, MAX_SHIM_INSPECT_BYTES, fsOps);
  return Boolean(raw) && isVerifiedWindowsPs1HmShim(raw);
}

/**
 * Strict allowlist match of the standalone installer's `hm.cmd`. A file that carries the installer marker and
 * only known template lines is accepted. An unmarked file is accepted only when every target it invokes is
 * itself verified on disk: the sibling `hm-shim.mjs` / `hm-shim.ps1` in `shimDir`, or a real harness-mgr
 * package entry. A sibling's file name alone never proves ownership.
 *
 * @param {string} rawText
 * @param {{ shimDir?: string | null, fsOps?: typeof fs }} [opts]
 */
function isVerifiedWindowsCmdHmShim(rawText, { shimDir = null, fsOps = fs } = {}) {
  if (typeof rawText !== 'string' || !rawText) return false;
  const clean = rawText.replace(/^\uFEFF/, '');
  const hasMarker = /^\s*::\s*harness-(?:mgr|manager)-shim\s*$/im.test(clean);
  const lines = clean
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2 || lines.length > 14) return false;
  if (lines[0].toLowerCase() !== '@echo off') return false;

  let hasInvocation = false;
  /** @type {Array<() => boolean>} */
  const ownershipChecks = [];
  const siblingCheck = (name, check) => () => typeof shimDir === 'string' && Boolean(shimDir) && check(path.join(shimDir, name), fsOps);
  for (const line of lines) {
    if (
      /^@echo off$/i.test(line) ||
      /^::\s*harness-(?:mgr|manager)-shim$/i.test(line) ||
      line.startsWith('::') ||
      /^setlocal(?:\s+DisableDelayedExpansion)?$/i.test(line) ||
      /^if\s+exist\s+"[^"]+"\s+goto\s+:hm_direct$/i.test(line) ||
      /^:hm_direct$/i.test(line) ||
      /^exit\s+\/b\s+%ERRORLEVEL%$/i.test(line)
    ) {
      continue;
    }
    if (/^(?:"(?:[^"]*[\\/])?node(?:\.exe)?"|node(?:\.exe)?)\s+"%~dp0hm-shim\.mjs"\s+%\*$/i.test(line)) {
      hasInvocation = true;
      ownershipChecks.push(siblingCheck('hm-shim.mjs', isOwnedHmShimMjsFile));
      continue;
    }
    const ps1Match =
      /^"%SystemRoot%\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe"\s+-NoProfile\s+-NonInteractive\s+-ExecutionPolicy\s+Bypass\s+-File\s+"%~dp0((?:hm-shim|hm)\.ps1)"\s+%\*$/i.exec(
        line
      );
    if (ps1Match) {
      hasInvocation = true;
      ownershipChecks.push(siblingCheck(ps1Match[1].toLowerCase(), isOwnedHmShimPs1File));
      continue;
    }
    const entryMatch =
      /^(?:"(?:[^"]*[\\/])?node(?:\.exe)?"|node(?:\.exe)?)\s+"([^"]*harness-(?:mgr|manager)(?:[\\/]app)?[\\/]bin[\\/]hm\.js)"\s+%\*$/i.exec(
        line
      );
    if (entryMatch) {
      hasInvocation = true;
      ownershipChecks.push(() => isHmPackageEntry(entryMatch[1], fsOps, shimDir));
      continue;
    }
    return false;
  }
  if (!hasInvocation) return false;
  // Unmarked shims are trusted only when every invoked target is verified on disk, never by file name alone.
  return hasMarker || ownershipChecks.every((check) => check());
}

// Ordered body of the installer-generated PowerShell shim (`$ps1ShimContent` in scripts/install.ps1): every
// non-empty line after the marker, trimmed. `<N>` stands for the minimum Node.js major version the installer
// interpolates. The body is identical in every release that shipped install.ps1 (v2.4.0 onwards).
const STANDALONE_PS1_HM_SHIM_BODY = Object.freeze([
  '$ErrorActionPreference = \'Stop\'',
  '$cfgPath = Join-Path $PSScriptRoot \'hm-shim.json\'',
  '$cfg = Get-Content -LiteralPath $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json',
  '$recordedNode = [string]$cfg.node',
  '$entryPath = [string]$cfg.entry',
  'if ([string]::IsNullOrWhiteSpace($entryPath) -or -not (Test-Path -LiteralPath $entryPath -PathType Leaf)) {',
  '[Console]::Error.WriteLine(\'hm-shim: invalid or missing entry path in hm-shim.json.\')',
  'exit 1',
  '}',
  'function Test-HmNodeCandidate {',
  'param([string]$CandidatePath)',
  'if ([string]::IsNullOrWhiteSpace($CandidatePath) -or -not (Test-Path -LiteralPath $CandidatePath -PathType Leaf)) {',
  'return $false',
  '}',
  '$prevEap = $ErrorActionPreference',
  'try {',
  '$ErrorActionPreference = \'Continue\'',
  '$global:LASTEXITCODE = 0',
  '$verOut = (& $CandidatePath --version 2>$null | Select-Object -First 1)',
  '$code = if (Test-Path Variable:LASTEXITCODE) { [int]$LASTEXITCODE } else { 0 }',
  'if ($code -ne 0 -or [string]::IsNullOrWhiteSpace([string]$verOut)) {',
  'return $false',
  '}',
  'if ([string]$verOut -match \'^v?(\\d+)\\.\') {',
  'return ([int]$Matches[1] -ge <N>)',
  '}',
  'return $false',
  '} catch {',
  'return $false',
  '} finally {',
  '$ErrorActionPreference = $prevEap',
  '}',
  '}',
  '$nodeExe = $null',
  'if (-not [string]::IsNullOrWhiteSpace($recordedNode) -and (Test-Path -LiteralPath $recordedNode -PathType Leaf)) {',
  '$nodeExe = $recordedNode',
  '} else {',
  '$cwdSet = New-Object \'System.Collections.Generic.HashSet[string]\' ([System.StringComparer]::OrdinalIgnoreCase)',
  'foreach ($cwdCandidate in @([Environment]::CurrentDirectory, (Get-Location).ProviderPath)) {',
  'if ([string]::IsNullOrWhiteSpace($cwdCandidate)) { continue }',
  'try {',
  '$cwdNorm = [System.IO.Path]::GetFullPath($cwdCandidate)',
  'if ($cwdNorm.Length -gt 3) { $cwdNorm = $cwdNorm.TrimEnd(\'\\\') }',
  '[void]$cwdSet.Add($cwdNorm)',
  '} catch { }',
  '}',
  '$searchDirs = New-Object \'System.Collections.Generic.List[string]\'',
  'if (-not [string]::IsNullOrWhiteSpace($env:Path)) {',
  'foreach ($seg in ($env:Path -split \';\')) {',
  'if (-not [string]::IsNullOrWhiteSpace($seg)) {',
  '$searchDirs.Add($seg.Trim().Trim(\'"\'))',
  '}',
  '}',
  '}',
  'foreach ($std in @(',
  '$(if ($env:ProgramFiles) { Join-Path $env:ProgramFiles \'nodejs\' }),',
  '$(if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA \'Programs\\nodejs\' })',
  ')) {',
  'if (-not [string]::IsNullOrWhiteSpace($std)) {',
  '$searchDirs.Add($std)',
  '}',
  '}',
  '$seen = New-Object \'System.Collections.Generic.HashSet[string]\' ([System.StringComparer]::OrdinalIgnoreCase)',
  'foreach ($rawDir in $searchDirs) {',
  'if ([string]::IsNullOrWhiteSpace($rawDir)) { continue }',
  '$expanded = [Environment]::ExpandEnvironmentVariables($rawDir).Trim()',
  'if ([string]::IsNullOrWhiteSpace($expanded)) { continue }',
  'if (-not [System.IO.Path]::IsPathRooted($expanded)) { continue }',
  'try {',
  '$fullDir = [System.IO.Path]::GetFullPath($expanded)',
  'if ($fullDir.Length -gt 3) { $fullDir = $fullDir.TrimEnd(\'\\\') }',
  '} catch {',
  'continue',
  '}',
  'if ($cwdSet.Contains($fullDir)) { continue }',
  'if (-not $seen.Add($fullDir)) { continue }',
  '$candidate = Join-Path $fullDir \'node.exe\'',
  'if (Test-HmNodeCandidate -CandidatePath $candidate) {',
  '$nodeExe = $candidate',
  'break',
  '}',
  '}',
  '}',
  'if ([string]::IsNullOrWhiteSpace($nodeExe)) {',
  '[Console]::Error.WriteLine(\'hm-shim: Node.js (>= <N>) was not found. Re-run the Harness Manager installer or install Node.js LTS.\')',
  'exit 1',
  '}',
  '$ErrorActionPreference = \'Continue\'',
  '& $nodeExe $entryPath @args',
  'exit $(if (Test-Path Variable:LASTEXITCODE) { [int]$LASTEXITCODE } else { 0 })',
]);
const STANDALONE_PS1_HM_SHIM_MARKER_RE = /^# harness-(?:mgr|manager)-shim$/;

/**
 * Exact ordered match of the standalone installer's PowerShell shim. The non-empty lines after the marker
 * must equal the shipped template line for line, in order, so a marked file with any added, removed,
 * repeated or reordered line (for example an extra `exit 1`) is refused.
 */
function isVerifiedWindowsPs1HmShim(rawText) {
  if (typeof rawText !== 'string' || !rawText) return false;
  const lines = rawText
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length !== STANDALONE_PS1_HM_SHIM_BODY.length + 1) return false;
  if (!STANDALONE_PS1_HM_SHIM_MARKER_RE.test(lines[0])) return false;
  for (let i = 0; i < STANDALONE_PS1_HM_SHIM_BODY.length; i++) {
    const line = lines[i + 1];
    const expected = STANDALONE_PS1_HM_SHIM_BODY[i];
    if (line === expected) continue;
    if (expected.includes('<N>') && line.replace(/(-ge |>= )\d{1,3}\)/, '$1<N>)') === expected) continue;
    return false;
  }
  return true;
}

const NPM_POSIX_HM_SHIM_ENTRY_SRC =
  '"(?:\\$basedir|\\$\\{basedir\\})\\/((?:\\.\\.\\/lib\\/)?node_modules\\/harness-(?:mgr|manager)\\/bin\\/hm\\.js)"\\s+"\\$@"$';
const NPM_POSIX_HM_SHIM_LOCAL_NODE_RE = new RegExp(
  `^(exec\\s+)?"(?:\\$basedir|\\$\\{basedir\\})\\/node"\\s+${NPM_POSIX_HM_SHIM_ENTRY_SRC}`
);
const NPM_POSIX_HM_SHIM_PATH_NODE_RE = new RegExp(`^(exec\\s+)?node\\s+${NPM_POSIX_HM_SHIM_ENTRY_SRC}`);
const NPM_POSIX_HM_SHIM_CYGPATH_GUARD_RE = /^if\s+command\s+-v\s+cygpath\s*>\s*\/dev\/null\s+2>&1;\s*then$/;

/**
 * Strict match of npm's generated POSIX shim (cmd-shim `sh` template), line by line in template order.
 * Returns the package entry path relative to the shim's directory (e.g. `../lib/node_modules/harness-mgr/bin/hm.js`),
 * or `null` when not an npm hm shim. A known line in the wrong place (for example `exit $ret` before the
 * invocation) is a mismatch: counting allowlisted lines would accept a shim that never starts hm.
 */
function matchNpmPosixHmShim(rawText) {
  if (typeof rawText !== 'string' || !rawText) return null;
  const allLines = rawText.replace(/^﻿/, '').split(/\r?\n/);
  if (allLines.length > 32) return null;
  const lines = allLines.map((l) => l.trim()).filter(Boolean);
  if (lines.length < 3 || lines.length > 24) return null;
  if (lines[0] !== '#!/bin/sh' && lines[0] !== '#!/usr/bin/env sh') return null;

  let i = 1;
  const take = (...accepted) => {
    if (i < lines.length && accepted.includes(lines[i])) {
      i++;
      return true;
    }
    return false;
  };

  if (!take('basedir=$(dirname "$(echo "$0" | sed -e \'s,\\\\,/,g\')")', 'basedir=`dirname "$0"`')) return null;

  // Optional cygpath block: the one-line legacy arm, or the multi-line arm with an optional `command -v` guard.
  if (take('case `uname` in', 'case "$(uname)" in')) {
    if (
      !take(
        '*CYGWIN*) basedir=`cygpath -w "$basedir"`;;',
        '*CYGWIN*|*MINGW*|*MSYS*) basedir=`cygpath -w "$basedir"`;;'
      )
    ) {
      if (!take('*CYGWIN*|*MINGW*|*MSYS*)', '*CYGWIN*)')) return null;
      const guarded = i < lines.length && NPM_POSIX_HM_SHIM_CYGPATH_GUARD_RE.test(lines[i]);
      if (guarded) i++;
      if (!take('basedir=`cygpath -w "$basedir"`', 'basedir="$(cygpath -w "$basedir")"')) return null;
      if (guarded && !take('fi')) return null;
      if (!take(';;')) return null;
    }
    if (!take('esac')) return null;
  }

  if (!take('if [ -x "$basedir/node" ]; then')) return null;
  const localNode = NPM_POSIX_HM_SHIM_LOCAL_NODE_RE.exec(lines[i] ?? '');
  if (!localNode) return null;
  i++;
  // Modern template: `exec` on both arms. Legacy template: no `exec`, `ret=$?` after each arm, final `exit $ret`.
  const usesExec = Boolean(localNode[1]);
  if (!usesExec && !take('ret=$?')) return null;
  if (!take('else')) return null;
  const pathNode = NPM_POSIX_HM_SHIM_PATH_NODE_RE.exec(lines[i] ?? '');
  if (!pathNode || Boolean(pathNode[1]) !== usesExec || pathNode[2] !== localNode[2]) return null;
  i++;
  if (!usesExec && !take('ret=$?')) return null;
  if (!take('fi')) return null;
  if (!usesExec && !take('exit $ret')) return null;
  return i === lines.length ? localNode[2] : null;
}

const NPM_PS1_HM_SHIM_ENTRY_SRC =
  '"\\$basedir\\/(node_modules\\/harness-(?:mgr|manager)\\/bin\\/hm\\.js)" \\$args$';
const NPM_PS1_HM_SHIM_LOCAL_NODE_RE = new RegExp(`^(\\$input \\| )?& "\\$basedir\\/node\\$exe"\\s+${NPM_PS1_HM_SHIM_ENTRY_SRC}`);
const NPM_PS1_HM_SHIM_PATH_NODE_RE = new RegExp(`^(\\$input \\| )?& "node\\$exe"\\s+${NPM_PS1_HM_SHIM_ENTRY_SRC}`);
const NPM_PS1_HM_SHIM_COMMENTS = new Set([
  '# Fix case when both the Windows and Linux builds of Node',
  '# are installed in the same directory',
  '# Support pipeline input',
]);

/**
 * Strict match of npm's generated PowerShell shim (cmd-shim `.ps1` template), line by line in template order.
 * Returns the package entry path relative to the shim's directory, or `null` when the text is not an
 * unmodified npm hm shim. A template line in the wrong place (for example `exit $ret` before the
 * invocations) is a mismatch.
 */
function matchNpmPs1HmShim(rawText) {
  if (typeof rawText !== 'string' || !rawText) return null;
  const allLines = rawText.replace(/^﻿/, '').split(/\r?\n/);
  if (allLines.length > 40) return null;
  const trimmed = allLines.map((l) => l.trim()).filter(Boolean);
  if (trimmed.length < 6 || trimmed.length > 30) return null;
  if (trimmed[0] !== '#!/usr/bin/env pwsh') return null;
  const lines = trimmed.filter((l) => !NPM_PS1_HM_SHIM_COMMENTS.has(l));

  let i = 1;
  let relTarget = null;
  const take = (expected) => {
    if (lines[i] === expected) {
      i++;
      return true;
    }
    return false;
  };
  const takeInvoke = (re, piped) => {
    const m = re.exec(lines[i] ?? '');
    if (!m || Boolean(m[1]) !== piped) return false;
    if (relTarget !== null && relTarget !== m[2]) return false;
    relTarget = m[2];
    i++;
    return true;
  };
  // One arm: the pipeline-aware block (current template) or the bare invocation (older template).
  const takeArm = (re) => {
    if (take('if ($MyInvocation.ExpectingInput) {')) {
      if (!takeInvoke(re, true) || !take('} else {') || !takeInvoke(re, false) || !take('}')) return false;
    } else if (!takeInvoke(re, false)) {
      return false;
    }
    return take('$ret=$LASTEXITCODE');
  };

  const ok =
    take('$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent') &&
    take('$exe=""') &&
    take('if ($PSVersionTable.PSVersion -lt "6.0" -or $IsWindows) {') &&
    take('$exe=".exe"') &&
    take('}') &&
    take('$ret=0') &&
    take('if (Test-Path "$basedir/node$exe") {') &&
    takeArm(NPM_PS1_HM_SHIM_LOCAL_NODE_RE) &&
    take('} else {') &&
    takeArm(NPM_PS1_HM_SHIM_PATH_NODE_RE) &&
    take('}') &&
    take('exit $ret');
  return ok && i === lines.length ? relTarget : null;
}

const HM_MANPAGE_TITLE_RE = /^\.TH HM 1 "harness-(?:mgr|manager) [0-9A-Za-z.+-]{1,64}" "harness-(?:mgr|manager)" "User Commands"$/;
const HM_MANPAGE_GENERATED_LINE = '.\\" Generated deterministically by scripts/generate-man.mjs — do not edit manually.';

// Accepts only the shipped generated header (scripts/generate-man.mjs): the exact `.TH` title on line 1 and
// the generated-by comment on line 2. A mention of harness-mgr elsewhere (e.g. SEE ALSO) proves nothing.
function isVerifiedHmManPage(baseName, rawText) {
  if (baseName.toLowerCase() !== 'hm.1') return false;
  if (typeof rawText !== 'string' || !rawText) return false;
  const [titleLine, generatedLine] = rawText.replace(/^\uFEFF/, '').slice(0, 1024).split(/\r?\n/);
  return HM_MANPAGE_TITLE_RE.test(titleLine || '') && generatedLine === HM_MANPAGE_GENERATED_LINE;
}

function verifyPackageRootIsHm(pkgRoot, fsOps = fs, homePath = pkgRoot) {
  const pkgPath = path.join(pkgRoot, 'package.json');
  if (looksLikeWindowsPath(pkgRoot) && windowsPathReachesForeignUnc(pkgPath, homePath, fsOps)) return false;
  const raw = readBoundedRegularTextNoFollow(pkgPath, 65536, fsOps);
  if (!raw) return false;
  try {
    const parsed = JSON.parse(raw);
    const name = typeof parsed?.name === 'string' ? parsed.name.trim() : '';
    return HM_PACKAGE_NAMES.has(name);
  } catch {
    return false;
  }
}

/** Root of a Windows UNC or device path (`\\\\server\\share\\`), lower-cased; `null` for a drive or relative path. */
function windowsUncRootKey(p) {
  if (typeof p !== 'string' || !/^[\\/]{2}/.test(p)) return null;
  return path.win32.parse(path.win32.resolve(p)).root.replace(/[\\/]+$/, '').toLowerCase();
}

/** True for a path that Windows path rules apply to: any path on Windows, a drive path, or a backslash UNC path. */
function looksLikeWindowsPath(p) {
  return typeof p === 'string' && (process.platform === 'win32' || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\'));
}

/**
 * Reports whether resolving `startPath` would leave for a UNC share other than the one `homePath` is on.
 * `realpath`, `stat` or `open` of such a path makes Windows start an SMB connection and send the user's
 * credentials to the named host, so every filesystem lookup on a path taken from npm output, a launcher
 * file or a link target runs this check first.
 *
 * The path is walked one component at a time from its root with `lstat` and `readlink` only. A component is
 * looked up only after all of its parents were found to be real directories (or were replaced by their link
 * target), so a symlink or junction in a parent directory is seen before anything follows it. At most 40
 * links are followed; a longer chain or an unreadable link counts as foreign.
 */
function windowsPathReachesForeignUnc(startPath, homePath, fsOps = fs) {
  if (typeof startPath !== 'string' || !startPath) return true;
  const homeRoot = windowsUncRootKey(homePath);
  const isForeign = (p) => {
    const root = windowsUncRootKey(p);
    return root !== null && root !== homeRoot;
  };
  const split = (p) => {
    const abs = path.win32.resolve(p);
    const root = path.win32.parse(abs).root;
    return { root, parts: abs.slice(root.length).split(/[\\/]+/).filter(Boolean) };
  };
  if (isForeign(startPath)) return true;
  let { root: cur, parts } = split(startPath);
  if (isForeign(cur)) return true;
  let hops = 0;
  while (parts.length > 0) {
    cur = path.win32.join(cur, /** @type {string} */ (parts.shift()));
    let st = null;
    try {
      st = fsOps.lstatSync(cur);
    } catch {
      return false; // missing or unreadable local component: nothing beyond it can be followed
    }
    if (!st.isSymbolicLink()) continue;
    if (++hops > 40) return true;
    let target = null;
    try {
      target = fsOps.readlinkSync(cur);
    } catch {
      return true;
    }
    if (typeof target !== 'string' || !target || isForeign(target)) return true;
    const next = split(path.win32.resolve(path.win32.dirname(cur), target));
    if (isForeign(next.root)) return true;
    cur = next.root;
    parts = [...next.parts, ...parts];
  }
  return false;
}

const UNC_GUARDED_FS = Symbol('hm.uncGuardedFs');
// [method, indexes of the arguments that name a path the call looks up]
/** @type {Array<[string, number[]]>} */
const UNC_GUARDED_FS_METHODS = [
  ['lstatSync', [0]],
  ['statSync', [0]],
  ['realpathSync', [0]],
  ['readlinkSync', [0]],
  ['openSync', [0]],
  ['readFileSync', [0]],
  ['writeFileSync', [0]],
  ['accessSync', [0]],
  ['existsSync', [0]],
  ['readdirSync', [0]],
  ['chmodSync', [0]],
  ['unlinkSync', [0]],
  ['rmdirSync', [0]],
  ['rmSync', [0]],
  ['mkdirSync', [0]],
  ['mkdtempSync', [0]],
  ['renameSync', [0, 1]],
  ['linkSync', [0, 1]],
  ['copyFileSync', [0, 1]],
  ['symlinkSync', [1]],
];

// Calls that act on the final directory entry and do not follow it when it is a link.
const UNC_GUARDED_FS_NOFOLLOW = new Set([
  'lstatSync',
  'readlinkSync',
  'unlinkSync',
  'rmdirSync',
  'rmSync',
  'renameSync',
  'linkSync',
  'symlinkSync',
  'mkdirSync',
  'mkdtempSync',
]);

/**
 * Wraps `fsOps` so that no lookup can leave for a UNC share other than the one `homePath` is on. Each
 * path-taking call first runs `windowsPathReachesForeignUnc` (which reads link targets without following
 * them) and fails with `EACCES` when the path leads to a foreign share; `existsSync` answers `false`.
 * The collision code works on paths from npm output, launcher files and link targets, and it resolves them
 * in many places: the guard sits under all of them, so a new call site cannot reintroduce the SMB lookup.
 * Paths that Windows rules do not apply to pass straight through.
 */
function guardFsAgainstForeignUnc(fsOps, homePath) {
  if (!fsOps || fsOps[UNC_GUARDED_FS]) return fsOps;
  const guarded = { ...fsOps, [UNC_GUARDED_FS]: true };
  for (const [name, pathArgs] of UNC_GUARDED_FS_METHODS) {
    const original = fsOps[name];
    if (typeof original !== 'function') continue;
    guarded[name] = (...args) => {
      for (const idx of pathArgs) {
        const arg = args[idx];
        if (typeof arg !== 'string' || !looksLikeWindowsPath(arg)) continue;
        // A call that acts on the directory entry itself is checked up to the parent: the entry may be a
        // link to a foreign share, and reading or removing that link does not contact the share.
        const lookedUp = UNC_GUARDED_FS_NOFOLLOW.has(name) ? path.win32.dirname(path.win32.resolve(arg)) : arg;
        if (windowsPathReachesForeignUnc(lookedUp, homePath, fsOps)) {
          if (name === 'existsSync') return false;
          throw Object.assign(new Error(`EACCES: refusing to access a path that leads to a foreign network share: ${arg}`), {
            code: 'EACCES',
          });
        }
      }
      return original.apply(fsOps, args);
    };
  }
  return guarded;
}

/**
 * Inspect a colliding file path reported by npm `EEXIST` and verify whether it is a genuine
 * Harness Manager standalone launcher, shim, symlink, or man page.
 * Fails closed: any unverified file, unknown symlink, directory, binary, or custom script returns `verified: false`.
 *
 * @param {string} filePath
 * @param {{ platform?: string, fsOps?: typeof fs, originalDir?: string | null, symlinkOriginDir?: string | null }} [opts]
 */
export function inspectCollidingHmLauncher(filePath, opts = {}) {
  if (typeof filePath !== 'string' || !filePath.trim() || CONTROL_CHAR_RE.test(filePath)) {
    return {
      exists: false,
      verified: false,
      kind: 'invalid',
      path: null,
      reason: 'Invalid or missing colliding file path.',
    };
  }

  const fsOps = guardFsAgainstForeignUnc(opts.fsOps || fs, filePath);
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const pathMod = platform === 'win32' || /^[A-Za-z]:[\\/]/.test(filePath) ? path.win32 : path.posix;
  const baseName = pathMod.basename(filePath);
  const lowerBase = baseName.toLowerCase();
  const originalDir =
    typeof opts.originalDir === 'string' && opts.originalDir.trim()
      ? opts.originalDir.trim()
      : typeof opts.symlinkOriginDir === 'string' && opts.symlinkOriginDir.trim()
        ? opts.symlinkOriginDir.trim()
        : null;

  let lst;
  try {
    lst = fsOps.lstatSync(filePath);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return {
        exists: false,
        verified: false,
        kind: 'missing',
        path: filePath,
        reason: 'Colliding path does not exist.',
      };
    }
    return {
      exists: false,
      verified: false,
      kind: 'unreadable',
      path: filePath,
      reason: `Could not inspect colliding path (${err?.code || err?.message || 'error'}).`,
    };
  }

  if (lst.isDirectory()) {
    return {
      exists: true,
      verified: false,
      kind: 'directory',
      path: filePath,
      reason: 'Colliding path is a directory, not a standalone hm launcher.',
    };
  }

  if (lst.isSymbolicLink()) {
    let rawTarget = null;
    try {
      rawTarget = fsOps.readlinkSync(filePath);
    } catch {
      // An unreadable link target stays null: the UNC guard below treats null as unverified, and
      // ownership checks use the realpath, not this value.
    }
    const linkBaseDir = originalDir || pathMod.dirname(filePath);
    if (
      pathMod === path.win32 &&
      (typeof rawTarget !== 'string' ||
        !rawTarget ||
        windowsPathReachesForeignUnc(path.win32.resolve(linkBaseDir, rawTarget), filePath, fsOps))
    ) {
      return {
        exists: true,
        verified: false,
        kind: 'unverified-symlink',
        path: filePath,
        target: rawTarget,
        reason: 'Symlink leads to a network (UNC) path on another share; it was not followed.',
      };
    }
    let resolvedTarget = null;
    try {
      if (originalDir && typeof rawTarget === 'string' && rawTarget.trim() && !pathMod.isAbsolute(rawTarget)) {
        const targetFromOrigin = pathMod.resolve(originalDir, rawTarget);
        resolvedTarget = fsOps.realpathSync(targetFromOrigin);
      } else {
        resolvedTarget = fsOps.realpathSync(filePath);
      }
    } catch {
      return {
        exists: true,
        verified: false,
        kind: 'dangling-symlink',
        path: filePath,
        target: rawTarget,
        reason: 'Symlink target does not exist; cannot verify Harness Manager ownership.',
      };
    }
    const normResolved = String(resolvedTarget).replace(/\\/g, '/');
    let targetIsFile = false;
    try {
      targetIsFile = fsOps.statSync(resolvedTarget).isFile();
    } catch {
      // Fail closed: a target that cannot be stat'ed is never verified as a Harness Manager entry.
    }
    if (targetIsFile && /(?:^|\/)bin\/hm\.js$/i.test(normResolved)) {
      const pkgRoot = path.resolve(path.dirname(resolvedTarget), '..');
      if (verifyPackageRootIsHm(pkgRoot, fsOps)) {
        return {
          exists: true,
          verified: true,
          kind: 'hm-symlink',
          path: filePath,
          target: rawTarget,
          resolvedTarget,
          reason: 'Verified symlink pointing to a Harness Manager package entry.',
        };
      }
    }
    if (targetIsFile && /(?:^|\/)man\/hm\.1$/i.test(normResolved)) {
      const pkgRoot = path.resolve(path.dirname(resolvedTarget), '..');
      if (verifyPackageRootIsHm(pkgRoot, fsOps)) {
        return {
          exists: true,
          verified: true,
          kind: 'hm-manpage-symlink',
          path: filePath,
          target: rawTarget,
          resolvedTarget,
          reason: 'Verified symlink pointing to a Harness Manager man page.',
        };
      }
    }
    return {
      exists: true,
      verified: false,
      kind: 'unverified-symlink',
      path: filePath,
      target: rawTarget,
      resolvedTarget,
      reason: 'Symlink does not point to a verified Harness Manager package.',
    };
  }

  if (!lst.isFile()) {
    return {
      exists: true,
      verified: false,
      kind: 'special-file',
      path: filePath,
      reason: 'Colliding path is not a regular file.',
    };
  }

  const maxInspectBytes = lowerBase === 'hm.1' ? MAX_MANPAGE_INSPECT_BYTES : MAX_SHIM_INSPECT_BYTES;
  const rawText = readBoundedRegularTextNoFollow(filePath, maxInspectBytes, fsOps);
  if (rawText === null) {
    return {
      exists: true,
      verified: false,
      kind: 'unverified-file',
      path: filePath,
      reason: 'Existing file is binary, empty, oversized, or unreadable; not a recognized hm launcher.',
    };
  }

  if (lowerBase !== 'hm.1' && isVerifiedPosixHmWrapper(rawText, fsOps)) {
    return {
      exists: true,
      verified: true,
      kind: 'standalone-posix-wrapper',
      path: filePath,
      reason: 'Verified Harness Manager standalone POSIX launcher.',
    };
  }

  if (
    (lowerBase === 'hm.cmd' || lowerBase === 'harness-mgr.cmd') &&
    isVerifiedWindowsCmdHmShim(rawText, { shimDir: originalDir || path.dirname(filePath), fsOps })
  ) {
    return {
      exists: true,
      verified: true,
      kind: 'standalone-win-cmd-shim',
      path: filePath,
      reason: 'Verified Harness Manager standalone Windows cmd shim.',
    };
  }

  if ((lowerBase === 'hm.ps1' || lowerBase === 'harness-mgr.ps1') && isVerifiedWindowsPs1HmShim(rawText)) {
    return {
      exists: true,
      verified: true,
      kind: 'standalone-win-ps1-shim',
      path: filePath,
      reason: 'Verified Harness Manager standalone Windows PowerShell shim.',
    };
  }

  if (lowerBase.endsWith('.cmd') || lowerBase.endsWith('.bat')) {
    const resolvedScript = resolveWindowsNpmNodeShim(filePath, fsOps, originalDir ? { baseDir: originalDir } : undefined);
    if (resolvedScript) {
      const normScript = resolvedScript.replace(/\\/g, '/');
      if (/(?:^|\/)node_modules\/harness-(?:mgr|manager)\/bin\/hm\.js$/i.test(normScript)) {
        return {
          exists: true,
          verified: true,
          kind: 'npm-hm-shim',
          path: filePath,
          resolvedTarget: resolvedScript,
          reason: 'Verified npm-generated Windows shim for Harness Manager.',
        };
      }
    }
  }

  if (lowerBase === 'hm.ps1' || lowerBase === 'harness-mgr.ps1') {
    const ps1Rel = matchNpmPs1HmShim(rawText);
    if (ps1Rel) {
      return {
        exists: true,
        verified: true,
        kind: 'npm-hm-shim',
        path: filePath,
        resolvedTarget: path.resolve(originalDir || path.dirname(filePath), ps1Rel),
        reason: 'Verified npm-generated PowerShell shim for Harness Manager.',
      };
    }
  }

  // `hm.cmd` / `hm.ps1` holding a shell script cannot run on Windows: only an extensionless name is a POSIX launcher.
  const posixShimRel = pathMod.extname(lowerBase) === '' ? matchNpmPosixHmShim(rawText) : null;
  if (posixShimRel) {
    return {
      exists: true,
      verified: true,
      kind: 'npm-hm-shim',
      path: filePath,
      resolvedTarget: path.resolve(originalDir || path.dirname(filePath), posixShimRel),
      reason: 'Verified npm-generated POSIX shim for Harness Manager.',
    };
  }

  if (isVerifiedHmManPage(baseName, rawText)) {
    return {
      exists: true,
      verified: true,
      kind: 'hm-manpage',
      path: filePath,
      reason: 'Verified Harness Manager man page.',
    };
  }

  return {
    exists: true,
    verified: false,
    kind: 'unverified-file',
    path: filePath,
    reason: 'Existing file is not a recognized Harness Manager standalone launcher or shim.',
  };
}

function sameFileIdentity(a, b, fsOps = fs) {
  try {
    const sa = fsOps.statSync(a, { bigint: true });
    const sb = fsOps.statSync(b, { bigint: true });
    return sa.dev === sb.dev && sa.ino === sb.ino && BigInt(sa.ino) !== 0n;
  } catch {
    return false;
  }
}

function sameDirStrict(a, b, pathMod, isWinCompare, fsOps = fs) {
  const trimSep = (p) => (isWinCompare ? p.replace(/[\\/]+$/, '') : p.replace(/\/+$/, ''));
  const na = trimSep(pathMod.resolve(a));
  const nb = trimSep(pathMod.resolve(b));
  const eq = (x, y) => (isWinCompare ? x.toLowerCase() === y.toLowerCase() : x === y);
  let ra = null;
  let rb = null;
  // An unresolvable side fails closed below: one resolved side means "not the same"; neither gives a
  // lexical match with no physical directory, and callers then refuse cleanup.
  try {
    ra = fsOps.realpathSync(a);
  } catch {
    // Handled by the ra/rb checks below.
  }
  try {
    rb = fsOps.realpathSync(b);
  } catch {
    // Handled by the ra/rb checks below.
  }
  if (ra && rb) {
    const ta = trimSep(ra);
    const tb = trimSep(rb);
    if (ta === tb) return { same: true, physicalDir: ra };
    // `realpath` keeps the caller's spelling on case-insensitive volumes (macOS APFS, Windows), and Windows
    // directories can also be case-sensitive (`Tools` and `tools` as siblings). Spelling cannot settle either
    // case: two different strings are the same directory only when they resolve to one filesystem object.
    if (sameFileIdentity(ra, rb, fsOps)) {
      return { same: true, physicalDir: ra };
    }
    return { same: false, physicalDir: null };
  }
  if (ra || rb) {
    return { same: false, physicalDir: null };
  }
  // Neither directory resolves on disk: lexical match only, with no physical parent to act on.
  return { same: eq(na, nb), physicalDir: null };
}

/**
 * True when `candidatePath` is a Windows UNC or device path (`\\server\share\...`, `\\?\...`) that does not
 * lie lexically inside the active npm prefix. Callers must not touch such a path on disk: a `realpath` or
 * `lstat` of an attacker-named share starts an SMB connection and sends the user's credentials to that host.
 */
function isForeignWindowsUncPath(candidatePath, npmGlobalRoot, platform) {
  if (typeof candidatePath !== 'string' || !/^[\\/]{2}/.test(candidatePath)) return false;
  const rootIsString = typeof npmGlobalRoot === 'string' && npmGlobalRoot.trim().length > 0;
  const usesWinPaths = platform === 'win32' || (rootIsString && /^[A-Za-z]:[\\/]/.test(npmGlobalRoot));
  if (!usesWinPaths) return false;
  if (!rootIsString) return true;
  const fold = (p) => path.win32.resolve(p).replace(/[\\/]+$/, '').toLowerCase();
  // On Windows `npm root -g` is `<prefix>\node_modules`, so the prefix is its parent.
  const prefixKey = fold(path.win32.dirname(path.win32.resolve(npmGlobalRoot)));
  return !fold(candidatePath).startsWith(`${prefixKey}\\`);
}

function hasDotOrParentSegment(rawPath, usesWinPaths) {
  const parts = String(rawPath).split(usesWinPaths ? /[\\/]+/ : /\/+/);
  return parts.some((seg) => seg === '..' || seg === '.');
}

function resolveVerifiedNpmDestination(candidatePath, npmGlobalRoot, opts = {}) {
  if (
    typeof candidatePath !== 'string' ||
    !candidatePath.trim() ||
    CONTROL_CHAR_RE.test(candidatePath) ||
    typeof npmGlobalRoot !== 'string' ||
    !npmGlobalRoot.trim() ||
    CONTROL_CHAR_RE.test(npmGlobalRoot)
  ) {
    return { ok: false, physicalPath: null };
  }

  const fsOps = guardFsAgainstForeignUnc(opts.fsOps || fs, npmGlobalRoot);
  const hasExplicitPlatform = typeof opts.platform === 'string' && opts.platform.trim().length > 0;
  const platform = hasExplicitPlatform ? opts.platform.trim() : process.platform;
  const isWinPlatform = platform === 'win32';
  const usesWinPaths =
    isWinPlatform || /^[A-Za-z]:[\\/]/.test(candidatePath) || /^[A-Za-z]:[\\/]/.test(npmGlobalRoot);
  const pathMod = usesWinPaths ? path.win32 : path.posix;

  // Before any filesystem call below (`sameDirStrict` runs `realpathSync`).
  if (isForeignWindowsUncPath(candidatePath, npmGlobalRoot, platform)) {
    return { ok: false, physicalPath: null, foreignUnc: true };
  }
  if (!pathMod.isAbsolute(candidatePath) || !pathMod.isAbsolute(npmGlobalRoot)) {
    return { ok: false, physicalPath: null };
  }
  if (hasDotOrParentSegment(candidatePath, usesWinPaths)) {
    return { ok: false, physicalPath: null };
  }
  if (usesWinPaths ? /[\\/]$/.test(candidatePath) : candidatePath.endsWith('/')) {
    return { ok: false, physicalPath: null };
  }

  const resolvedRoot = pathMod.resolve(npmGlobalRoot);
  const rootBase = pathMod.basename(resolvedRoot);
  if ((usesWinPaths ? rootBase.toLowerCase() : rootBase) !== 'node_modules') {
    return { ok: false, physicalPath: null };
  }

  const rootParent = pathMod.dirname(resolvedRoot);
  const rootParentBase = pathMod.basename(rootParent);
  let prefixDir;
  if (isWinPlatform) {
    // On Windows, `npm root -g` is always `<prefix>\node_modules` (never strip a trailing `lib` folder).
    prefixDir = rootParent;
  } else {
    // On POSIX, `npm root -g` is `<prefix>/lib/node_modules`.
    if (rootParentBase !== 'lib') return { ok: false, physicalPath: null };
    prefixDir = pathMod.dirname(rootParent);
  }
  if (!prefixDir) return { ok: false, physicalPath: null };

  // Inspect the unmodified candidate's parent directory and filename (never normalize away symlink+`..`).
  const rawCandDir = pathMod.dirname(candidatePath);
  const candName = pathMod.basename(candidatePath);
  const candNameKey = isWinPlatform ? candName.toLowerCase() : candName;

  const allowedBinDirs = isWinPlatform ? [prefixDir] : [pathMod.join(prefixDir, 'bin')];
  const allowedBinNames = isWinPlatform ? HM_WIN_BIN_NAMES : HM_POSIX_BIN_NAMES;

  // Reuse the exact physical parent that the ownership comparison resolved (never re-resolve: TOCTOU).
  // `physicalPath` stays null when the physical lookup failed, and callers must then refuse cleanup.
  const buildResult = (physicalParent) => ({
    ok: true,
    physicalPath: physicalParent ? pathMod.join(physicalParent, candName) : null,
    physicalParent: physicalParent || null,
    candName,
  });

  if (allowedBinNames.has(candNameKey)) {
    for (const binDir of allowedBinDirs) {
      const cmp = sameDirStrict(rawCandDir, binDir, pathMod, usesWinPaths, fsOps);
      if (cmp.same) return buildResult(cmp.physicalDir);
    }
  }

  // npm installs man pages only on POSIX (`<prefix>/share/man/man1/hm.1`), never on Windows.
  if (!isWinPlatform && candName === 'hm.1') {
    const man1Dir = pathMod.join(prefixDir, 'share', 'man', 'man1');
    const cmp = sameDirStrict(rawCandDir, man1Dir, pathMod, usesWinPaths, fsOps);
    if (cmp.same) return buildResult(cmp.physicalDir);
  }

  return { ok: false, physicalPath: null };
}

/**
 * Check whether `candidatePath` is an absolute expected `bin` or `man` destination for `harness-mgr`
 * owned by the active global npm prefix derived from `npmGlobalRoot` (`npm root -g`).
 * Rejects relative paths, `..` / `.` segments, and symlink-escaped parent directories.
 *
 * @param {string} candidatePath
 * @param {string} npmGlobalRoot
 * @param {{ platform?: string, fsOps?: typeof fs }} [opts]
 * @returns {boolean}
 */
export function isExpectedNpmPrefixDestination(candidatePath, npmGlobalRoot, opts = {}) {
  return resolveVerifiedNpmDestination(candidatePath, npmGlobalRoot, opts).ok;
}

function formatPosixShellPath(filePath, homeDir = null) {
  if (typeof filePath !== 'string' || !filePath || CONTROL_CHAR_RE.test(filePath)) {
    return null;
  }
  if (typeof homeDir === 'string' && homeDir.trim() && !CONTROL_CHAR_RE.test(homeDir)) {
    const trimmedHome = homeDir.trim().replace(/\/+$/, '');
    if (trimmedHome && filePath.startsWith(`${trimmedHome}/`)) {
      const rel = filePath.slice(trimmedHome.length + 1);
      if (rel && HM_SAFE_POSIX_PATH_RE.test(rel)) {
        return `~/${rel}`;
      }
    }
  }
  if (HM_SAFE_POSIX_PATH_RE.test(filePath)) {
    return filePath;
  }
  return `'${filePath.replace(/'/g, "'\\''")}'`;
}

/**
 * Format a PowerShell single-quoted literal string, safely escaping both ASCII single quotes (`''`)
 * and Unicode typographic single quotes (`\u2018`, `\u2019`, `\u201a`, `\u201b`) which PowerShell
 * parses as string delimiters. Returns `null` if the string contains control characters.
 */
function formatPowerShellStringLiteral(str) {
  if (typeof str !== 'string' || !str || CONTROL_CHAR_RE.test(str)) {
    return null;
  }
  if (!PS_TYPOGRAPHIC_QUOTE_RE.test(str)) {
    return `'${str.replace(/'/g, "''")}'`;
  }
  const parts = [];
  let buf = '';
  for (const ch of str) {
    const code = ch.charCodeAt(0);
    if (code === 0x2018 || code === 0x2019 || code === 0x201a || code === 0x201b) {
      if (buf) {
        parts.push(`'${buf.replace(/'/g, "''")}'`);
        buf = '';
      }
      parts.push(`[char]0x${code.toString(16)}`);
    } else {
      buf += ch;
    }
  }
  if (buf) {
    parts.push(`'${buf.replace(/'/g, "''")}'`);
  }
  return `(${parts.join(' + ')})`;
}

/**
 * Build a structured, safe remediation payload for an npm `EEXIST` collision.
 * Emits a direct remove-and-install one-liner ONLY when `inspection.verified === true`
 * and `opts.ownedByActivePrefix !== false`; otherwise emits safe inspect-first guidance
 * and sets `remediationCommand: null`.
 *
 * @param {{ code: 'EEXIST', path: string | null } | null} collision
 * @param {{ exists?: boolean, verified?: boolean, kind?: string, reason?: string, path?: string | null } | null} inspection
 * @param {{ packageSpec?: string, platform?: string, homeDir?: string, ownedByActivePrefix?: boolean, physicalPathResolved?: boolean }} [opts]
 */
const REGULAR_FILE_INSPECTION_KINDS = new Set([
  'unverified-file',
  'standalone-posix-wrapper',
  'standalone-win-cmd-shim',
  'standalone-win-ps1-shim',
  'npm-hm-shim',
  'hm-manpage',
]);

export function buildNpmEexistRemediation(collision, inspection, opts = {}) {
  const collidingPath = collision?.path || inspection?.path || null;
  const hasExplicitPlatform = typeof opts.platform === 'string' && opts.platform.trim().length > 0;
  const platform = hasExplicitPlatform ? opts.platform.trim() : process.platform;
  const isWin = hasExplicitPlatform
    ? platform === 'win32'
    : platform === 'win32' || (typeof collidingPath === 'string' && /^[A-Za-z]:[\\/]/.test(collidingPath));
  const homeDir = typeof opts.homeDir === 'string' ? opts.homeDir : os.homedir();
  const rawSpec = typeof opts.packageSpec === 'string' && opts.packageSpec.trim() ? opts.packageSpec.trim() : HM_NPM_PACKAGE;
  const safeSpec = HM_SAFE_NPM_SPEC_RE.test(rawSpec) ? rawSpec : HM_NPM_PACKAGE;
  const ownedByActivePrefix = opts.ownedByActivePrefix !== false;
  const verified = Boolean(inspection?.verified && collidingPath);
  // Without a resolved physical path the inspected object may not be the one npm collided with:
  // neither auto-removal nor a printed removal command is safe.
  const physicalPathResolved = opts.physicalPathResolved !== false;

  if (opts.foreignUnc === true && collidingPath) {
    // No inspect or remove command here: any command that touches this path contacts the named server.
    const reason = 'Colliding path is a network (UNC) path outside the active global npm prefix; it was not inspected.';
    return {
      code: 'EEXIST',
      path: collidingPath,
      verifiedLauncher: false,
      ownedByActivePrefix: false,
      canAutoRemove: false,
      kind: 'foreign-unc-path',
      reason,
      remediationCommand: null,
      message: `npm install failed with EEXIST at ${collidingPath}, a network (UNC) path outside the active global npm prefix.`,
      guidance: [
        `Refusing to inspect or remove a network path outside the active global npm prefix: ${collidingPath}`,
        'Do not open this path unless you trust that server: Windows sends your credentials to any share it opens.',
        'Check the prefix with `npm config get prefix`, correct it if it is wrong, then re-run `npm install -g harness-mgr`.',
      ],
    };
  }

  if (verified && ownedByActivePrefix && physicalPathResolved && collidingPath) {
    let remediationCommand = null;
    // The command removes the object that was inspected. `collidingPath` can be an alias through a prefix
    // symlink that a version manager retargets later, so it is kept for the messages only.
    const removalPath = typeof opts.physicalPath === 'string' && opts.physicalPath ? opts.physicalPath : collidingPath;
    if (isWin) {
      const psLit = formatPowerShellStringLiteral(removalPath);
      if (psLit) {
        remediationCommand = `Remove-Item -LiteralPath ${psLit} -Force; if ($?) { npm install -g ${safeSpec} }`;
      }
    } else {
      const posixPath = formatPosixShellPath(removalPath, homeDir);
      if (posixPath) {
        remediationCommand = `rm -f ${posixPath} && npm install -g ${safeSpec}`;
      }
    }
    const message = `npm install failed with EEXIST because a standalone Harness Manager launcher already exists at ${collidingPath}.`;
    const guidance = [
      `Detected EEXIST collision with verified Harness Manager launcher (${inspection.kind}): ${collidingPath}`,
      'This happens when your global npm prefix (e.g. ~/.local) shares a bin directory with the standalone installer.',
      remediationCommand
        ? `Remove the standalone launcher and re-run npm install: ${remediationCommand}`
        : `Remove the standalone launcher at ${collidingPath} manually and re-run: npm install -g ${safeSpec}`,
    ];
    return {
      code: 'EEXIST',
      path: collidingPath,
      verifiedLauncher: true,
      ownedByActivePrefix: true,
      canAutoRemove: true,
      kind: inspection.kind || 'standalone-posix-wrapper',
      reason: inspection.reason || 'Verified Harness Manager launcher.',
      remediationCommand,
      message,
      guidance,
    };
  }

  const unresolvedPhysical = verified && ownedByActivePrefix && !physicalPathResolved;
  const reason =
    verified && !ownedByActivePrefix
      ? 'Colliding path is outside the active global npm prefix (`npm root -g`).'
      : unresolvedPhysical
        ? 'Could not resolve the physical location of the colliding path.'
        : inspection?.reason || 'Could not verify colliding file as a Harness Manager launcher.';
  if (collidingPath) {
    // Reading content is suggested only for paths inspected as regular files. FIFOs, devices, sockets,
    // symlinks, directories and uninspected paths get metadata-only commands (`head` can block or read a device).
    const contentReadable = Boolean(inspection?.exists) && REGULAR_FILE_INSPECTION_KINDS.has(inspection?.kind);
    let inspectCmd = null;
    if (isWin) {
      const psLit = formatPowerShellStringLiteral(collidingPath);
      if (psLit) {
        inspectCmd = contentReadable
          ? `Get-Item -LiteralPath ${psLit}; Get-Content -LiteralPath ${psLit} -TotalCount 20`
          : `Get-Item -LiteralPath ${psLit} -Force | Format-List`;
      }
    } else {
      const posixPath = formatPosixShellPath(collidingPath, homeDir);
      if (posixPath) {
        inspectCmd = contentReadable
          ? `ls -la ${posixPath} && head -n 20 ${posixPath}`
          : `ls -lad ${posixPath}; stat ${posixPath}`;
      }
    }
    const message =
      verified && !ownedByActivePrefix
        ? `npm install failed with EEXIST at ${collidingPath}, which is outside the active global npm prefix.`
        : unresolvedPhysical
          ? `npm install failed with EEXIST at ${collidingPath}, whose physical location could not be resolved.`
          : `npm install failed with EEXIST at ${collidingPath}, which could not be verified as a Harness Manager launcher (${reason}).`;
    const guidance = [
      verified && !ownedByActivePrefix
        ? `Refusing to remove a path outside the active global npm prefix automatically: ${collidingPath}`
        : unresolvedPhysical
          ? `Refusing to remove a path whose physical location could not be resolved: ${collidingPath}`
          : `Refusing to remove unverified path automatically: ${collidingPath}`,
      inspectCmd
        ? `Inspect the existing file first before moving or removing it manually: ${inspectCmd}`
        : `Inspect the existing file at ${collidingPath} before moving or removing it manually.`,
      'Alternatively, configure a separate global npm prefix (e.g. `npm config set prefix ~/.npm-global`) and re-run `npm install -g harness-mgr`.',
    ];
    return {
      code: 'EEXIST',
      path: collidingPath,
      verifiedLauncher: verified && !unresolvedPhysical,
      ownedByActivePrefix,
      canAutoRemove: false,
      kind: inspection?.kind || 'unverified-file',
      reason,
      remediationCommand: null,
      message,
      guidance,
    };
  }

  return {
    code: 'EEXIST',
    path: null,
    verifiedLauncher: false,
    ownedByActivePrefix: false,
    canAutoRemove: false,
    kind: inspection?.kind || 'unknown',
    reason,
    remediationCommand: null,
    message: 'npm install failed with EEXIST because a target bin path already exists.',
    guidance: [
      'Inspect the colliding path printed by npm above before moving or removing it manually.',
      'Alternatively, configure a separate global npm prefix (e.g. `npm config set prefix ~/.npm-global`) and re-run `npm install -g harness-mgr`.',
    ],
  };
}

function restoreStagedEntry(stagedPath, originalPath, fsOps = fs, stageDir = null) {
  // With `stageDir`, a successful restore also removes the staging directory; whatever stays on disk
  // (EBUSY/EPERM, for example a Windows file lock) comes back as `retainedBackupPath`, never silently.
  const describeCleanupErr = (err) => (err?.code ? `${err.code}: ${err.message}` : err?.message || 'cleanup failed');
  // After a restore, the staged copy is removed. A missing copy is fine; any other failure is reported
  // as a retained backup instead of being swallowed (#557).
  const dropStaged = () => {
    try {
      fsOps.unlinkSync(stagedPath);
      return null;
    } catch (err) {
      return isMissingPathError(err) ? null : err;
    }
  };
  const restoredResult = (unlinkErr = null) => {
    if (!stageDir) {
      return unlinkErr
        ? { restored: true, skippedExisting: false, retainedBackupPath: stagedPath, cleanupError: describeCleanupErr(unlinkErr) }
        : { restored: true, skippedExisting: false };
    }
    // With a stage dir, cleanupStageDir retries the unlink and reports what stays on disk.
    const cleanup = cleanupStageDir(stageDir, stagedPath, fsOps, { unlinkStaged: true });
    return cleanup.ok
      ? { restored: true, skippedExisting: false }
      : { restored: true, skippedExisting: false, retainedBackupPath: cleanup.retainedPath, cleanupError: cleanup.error };
  };
  // Open first, classify afterwards: the descriptor is the only handle the copy fallback reads, and no
  // path check precedes the open (CodeQL js/file-system-race). O_NOFOLLOW makes a symlink fail the open
  // (ELOOP); O_NONBLOCK keeps a swapped-in FIFO from blocking it.
  const noFollow = typeof fs.constants?.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
  const nonBlock = typeof fs.constants?.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0;
  let srcFd = null;
  let srcStat = null;
  let openErr = null;
  const closeSrc = () => {
    if (srcFd === null) return;
    try {
      fsOps.closeSync(srcFd);
    } catch {
      // Best-effort close of the read-only source descriptor; the restore outcome does not depend on it.
    }
    srcFd = null;
  };
  try {
    srcFd = fsOps.openSync(stagedPath, (fs.constants?.O_RDONLY ?? 0) | noFollow | nonBlock);
    srcStat = fsOps.fstatSync(srcFd);
  } catch (err) {
    openErr = err;
    closeSrc();
  }

  // The descriptor alone proves a regular file only when the open could not follow a symlink. Otherwise
  // (open failed, a non-file, or a platform without O_NOFOLLOW) classify the path after the open.
  let stagedStat = srcStat;
  if (!(noFollow && srcStat?.isFile())) {
    try {
      stagedStat = fsOps.lstatSync(stagedPath);
    } catch (err) {
      closeSrc();
      return {
        restored: false,
        skippedExisting: false,
        backupPath: stagedPath,
        error: err?.message || 'Staged entry disappeared',
      };
    }
    if (
      srcStat &&
      stagedStat.isFile() &&
      (!srcStat.isFile() || srcStat.dev !== stagedStat.dev || srcStat.ino !== stagedStat.ino)
    ) {
      closeSrc();
      openErr = new Error('Staged entry changed during restore');
    }
    if (!stagedStat.isFile()) closeSrc();
  }

  // Symlinks: restore via kernel-atomic symlinkSync (fails with EEXIST if target appeared concurrently — never clobbers).
  if (stagedStat.isSymbolicLink()) {
    let linkTarget;
    try {
      linkTarget = fsOps.readlinkSync(stagedPath);
    } catch (err) {
      return {
        restored: false,
        skippedExisting: false,
        backupPath: stagedPath,
        error: err?.message || 'Could not read staged symlink target',
      };
    }
    try {
      fsOps.symlinkSync(linkTarget, originalPath);
      return restoredResult(dropStaged());
    } catch (err) {
      return {
        restored: false,
        skippedExisting: err?.code === 'EEXIST',
        backupPath: stagedPath,
        error: err?.code === 'EEXIST' ? 'Destination already exists' : err?.message || 'Failed to restore staged symlink',
      };
    }
  }

  // Regular files: prefer kernel-atomic linkSync (fails with EEXIST on collision), with atomic O_CREAT|O_EXCL copy fallback.
  if (stagedStat.isFile()) {
    if (typeof fsOps.linkSync === 'function' && typeof fsOps.unlinkSync === 'function') {
      try {
        fsOps.linkSync(stagedPath, originalPath);
        closeSrc();
        return restoredResult(dropStaged());
      } catch (err) {
        if (err?.code === 'EEXIST') {
          closeSrc();
          return {
            restored: false,
            skippedExisting: true,
            backupPath: stagedPath,
            error: 'Destination already exists',
          };
        }
        // Fall through to O_CREAT | O_EXCL exclusive-create copy fallback on filesystems without hardlink support.
      }
    }

    let dstFd = null;
    let createdDst = false;
    try {
      if (srcFd === null) throw openErr || new Error('Could not open staged file');
      const data = fsOps.readFileSync(srcFd);
      closeSrc();
      const createExclFlags =
        (fs.constants?.O_CREAT ?? 0) | (fs.constants?.O_EXCL ?? 0) | (fs.constants?.O_WRONLY ?? 0);
      const mode = typeof stagedStat.mode === 'number' ? stagedStat.mode & 0o777 : 0o755;
      dstFd = fsOps.openSync(originalPath, createExclFlags, mode);
      createdDst = true;
      let offset = 0;
      while (offset < data.length) {
        const written = fsOps.writeSync(dstFd, data, offset, data.length - offset);
        if (written <= 0) throw new Error('Short write while restoring staged file');
        offset += written;
      }
      fsOps.closeSync(dstFd);
      dstFd = null;
      return restoredResult(dropStaged());
    } catch (err) {
      closeSrc();
      if (dstFd !== null) {
        try {
          fsOps.closeSync(dstFd);
        } catch {
          // Best-effort close on the error path; the failure below is what gets reported.
        }
      }
      // Never unlink originalPath on error (avoid racing with or removing a concurrent replacement);
      // preserve the staged backup intact and report the incomplete restore.
      const baseErr =
        err?.code === 'EEXIST' ? 'Destination already exists' : err?.message || 'Failed to restore staged file';
      return {
        restored: false,
        skippedExisting: err?.code === 'EEXIST',
        incompleteRestore: createdDst,
        backupPath: stagedPath,
        error: createdDst ? `Incomplete restore (${baseErr})` : baseErr,
      };
    }
  }

  return {
    restored: false,
    skippedExisting: false,
    backupPath: stagedPath,
    error: 'Unsupported staged entry type; preserved backup without overwriting destination',
  };
}

/**
 * Remove a `.hm-eexist-stage-*` directory (and, with `unlinkStaged`, the staged backup inside it).
 * Returns `{ ok: true }` only when nothing is left on disk; otherwise `retainedPath` names what stayed
 * behind (the staged backup when its unlink failed, else the stage directory) and `error` says why.
 *
 * @returns {{ ok: boolean, retainedPath?: string, error?: string }}
 */
function cleanupStageDir(stageDir, stagedPath, fsOps = fs, { unlinkStaged = false } = {}) {
  const describe = (err) => (err?.code ? `${err.code}: ${err.message}` : err?.message || 'cleanup failed');
  if (unlinkStaged && stagedPath) {
    try {
      fsOps.unlinkSync(stagedPath);
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        return { ok: false, retainedPath: stagedPath, error: describe(err) };
      }
    }
  }
  if (stageDir) {
    try {
      if (typeof fsOps.rmdirSync === 'function') {
        fsOps.rmdirSync(stageDir);
      } else {
        fsOps.rmSync(stageDir, { recursive: true, force: true });
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        return { ok: false, retainedPath: stageDir, error: describe(err) };
      }
    }
  }
  return { ok: true };
}

/**
 * Atomically move `filePath` into a private same-filesystem staging directory and verify the EXACT staged object.
 * If the staged object is not a verified Harness Manager launcher/shim/man page, immediately restores it
 * without overwriting any concurrent replacement and refuses cleanup.
 *
 * @param {string} filePath
 * @param {{ platform?: string, fsOps?: typeof fs }} [opts]
 * @returns {any}
 */
function stageVerifiedCollidingLauncher(filePath, opts = {}) {
  const fsOps = guardFsAgainstForeignUnc(opts.fsOps || fs, filePath);
  if (typeof filePath !== 'string' || !filePath.trim() || CONTROL_CHAR_RE.test(filePath)) {
    return {
      ok: false,
      staged: false,
      refused: true,
      restored: false,
      path: null,
      inspection: { exists: false, verified: false, kind: 'invalid', path: null, reason: 'Invalid colliding file path.' },
      error: 'Refusing to stage invalid colliding path.',
    };
  }

  // Fast pre-check so directories and missing files are never moved even briefly.
  let preStat = null;
  try {
    preStat = fsOps.lstatSync(filePath);
  } catch (err) {
    const missing = err?.code === 'ENOENT';
    const inspection = {
      exists: false,
      verified: false,
      kind: missing ? 'missing' : 'unreadable',
      path: filePath,
      reason: missing ? 'Colliding path does not exist.' : `Could not inspect path (${err?.code || err?.message || 'error'}).`,
    };
    return {
      ok: false,
      staged: false,
      refused: true,
      restored: false,
      path: filePath,
      inspection,
      error: `Refusing to remove unverified file at ${filePath}: ${inspection.reason}`,
    };
  }
  if (!preStat.isFile() && !preStat.isSymbolicLink()) {
    const kind = preStat.isDirectory() ? 'directory' : 'special-file';
    const reason = preStat.isDirectory()
      ? 'Colliding path is a directory, not a standalone hm launcher.'
      : 'Colliding path is a special file (such as a FIFO or socket), not a standalone hm launcher.';
    const inspection = {
      exists: true,
      verified: false,
      kind,
      path: filePath,
      reason,
    };
    return {
      ok: false,
      staged: false,
      refused: true,
      restored: false,
      path: filePath,
      inspection,
      error: `Refusing to remove unverified file at ${filePath}: ${inspection.reason}`,
    };
  }

  const parentDir = path.dirname(filePath);
  const mkdtempFn = typeof fsOps.mkdtempSync === 'function' ? fsOps.mkdtempSync : fs.mkdtempSync;
  let stageDir = null;
  try {
    stageDir = mkdtempFn(path.join(parentDir, '.hm-eexist-stage-'));
    if (process.platform !== 'win32' && typeof fsOps.chmodSync === 'function') {
      try {
        fsOps.chmodSync(stageDir, 0o700);
      } catch {
        // mkdtemp already creates the directory with mode 0o700 (umask can only remove bits); this chmod
        // is a second guard, so its failure leaves the directory private.
      }
    }
  } catch (err) {
    return {
      ok: false,
      staged: false,
      refused: false,
      restored: false,
      path: filePath,
      inspection: null,
      error: err?.message || `Failed to create private staging directory in ${parentDir}`,
    };
  }

  const stagedPath = path.join(stageDir, path.basename(filePath));
  try {
    fsOps.renameSync(filePath, stagedPath);
  } catch (err) {
    cleanupStageDir(stageDir, null, fsOps);
    return {
      ok: false,
      staged: false,
      refused: false,
      restored: false,
      path: filePath,
      inspection: null,
      error: err?.message || `Failed to stage ${filePath}`,
    };
  }

  const stagedInspection = inspectCollidingHmLauncher(stagedPath, {
    ...opts,
    originalDir: parentDir,
    symlinkOriginDir: parentDir,
  });
  if (!stagedInspection.verified) {
    const restoreRes = restoreStagedEntry(stagedPath, filePath, fsOps, stageDir);
    const backupNote = !restoreRes.restored
      ? ` (restore failed: ${restoreRes.error}; preserved backup at ${stagedPath})`
      : restoreRes.retainedBackupPath
        ? ` (restored, but the staging copy could not be removed: ${restoreRes.cleanupError}; it remains at ${restoreRes.retainedBackupPath})`
        : '';
    return {
      ok: false,
      staged: false,
      refused: true,
      restored: restoreRes.restored,
      ...(!restoreRes.restored ? { backupPath: stagedPath, restoreError: restoreRes.error } : {}),
      ...(restoreRes.retainedBackupPath
        ? { retainedPath: restoreRes.retainedBackupPath, cleanupError: restoreRes.cleanupError }
        : {}),
      path: filePath,
      inspection: { ...stagedInspection, path: filePath },
      error: `Refusing to remove unverified file at ${filePath}: ${stagedInspection.reason}${backupNote}`,
    };
  }

  return {
    ok: true,
    staged: true,
    refused: false,
    restored: false,
    path: filePath,
    stageDir,
    stagedPath,
    inspection: { ...stagedInspection, path: filePath },
  };
}

/**
 * Safely remove a colliding launcher file by atomically staging it on the same filesystem,
 * verifying the exact staged object, and unlinking only if verified (otherwise restoring it).
 *
 * @param {string} filePath
 * @param {{ platform?: string, fsOps?: typeof fs }} [opts]
 */
export function removeVerifiedCollidingLauncher(filePath, opts = {}) {
  const fsOps = guardFsAgainstForeignUnc(opts.fsOps || fs, filePath);
  const staged = stageVerifiedCollidingLauncher(filePath, opts);
  if (!staged.ok) {
    return {
      ok: false,
      removed: false,
      refused: staged.refused,
      restored: staged.restored,
      path: staged.path,
      inspection: staged.inspection,
      error: staged.error,
    };
  }

  try {
    fsOps.unlinkSync(staged.stagedPath);
    const cleanup = cleanupStageDir(staged.stageDir, null, fsOps);
    return {
      ok: true,
      removed: true,
      refused: false,
      path: filePath,
      inspection: staged.inspection,
      ...(cleanup.ok ? {} : { retainedPath: cleanup.retainedPath, cleanupError: cleanup.error }),
    };
  } catch (err) {
    // Put the launcher back and report what stays on disk; the restore result is never dropped (#557).
    const restoreRes = restoreStagedEntry(staged.stagedPath, filePath, fsOps, staged.stageDir);
    return {
      ok: false,
      removed: false,
      refused: false,
      restored: restoreRes.restored,
      ...(!restoreRes.restored ? { backupPath: staged.stagedPath, restoreError: restoreRes.error } : {}),
      ...(restoreRes.retainedBackupPath
        ? { retainedPath: restoreRes.retainedBackupPath, cleanupError: restoreRes.cleanupError }
        : {}),
      path: filePath,
      inspection: staged.inspection,
      error: err?.message || `Failed to remove ${filePath}`,
    };
  }
}

const NPM_LAUNCHER_REPLACEMENT_KINDS = new Set(['hm-symlink', 'npm-hm-shim']);
const NPM_MANPAGE_REPLACEMENT_KINDS = new Set(['hm-manpage-symlink', 'hm-manpage']);

function verifyRecreatedNpmDestination(destPath, { expectedPackageRoot, platform, fsOps = fs }) {
  fsOps = guardFsAgainstForeignUnc(fsOps, destPath);
  const inspection = inspectCollidingHmLauncher(destPath, { platform, fsOps });
  if (!inspection.exists) {
    return { ok: false, exists: false, reason: 'Destination was not recreated by npm.' };
  }
  // The destination decides the accepted kinds: a man-page kind at `bin/hm` (or a launcher at `man1/hm.1`) is invalid.
  const destPathMod = platform === 'win32' || /^[A-Za-z]:[\\/]/.test(destPath) ? path.win32 : path.posix;
  const destIsManPage = destPathMod.basename(destPath).toLowerCase() === 'hm.1';
  const acceptedKinds = destIsManPage ? NPM_MANPAGE_REPLACEMENT_KINDS : NPM_LAUNCHER_REPLACEMENT_KINDS;
  // Command Prompt and PowerShell read `hm.cmd` / `hm.ps1` as script text: a symlink to `bin/hm.js` cannot run there.
  const destNeedsScriptShim = !destIsManPage && /\.(?:cmd|ps1)$/i.test(destPathMod.basename(destPath));
  if (!inspection.verified || !acceptedKinds.has(inspection.kind) || (destNeedsScriptShim && inspection.kind !== 'npm-hm-shim')) {
    return {
      ok: false,
      exists: true,
      reason: `Recreated destination at ${destPath} is not a verified npm Harness Manager ${destIsManPage ? 'man page' : 'launcher'} (${inspection.kind}: ${inspection.reason}).`,
    };
  }
  // A copied man page (`hm-manpage`) has no package target; every launcher kind must resolve into the package.
  const isLauncher = !destIsManPage;
  if (isLauncher && !inspection.resolvedTarget) {
    return {
      ok: false,
      exists: true,
      reason: `Recreated destination at ${destPath} has no resolvable Harness Manager package entry.`,
    };
  }
  if (inspection.resolvedTarget && expectedPackageRoot) {
    const targetPkgRoot = path.resolve(path.dirname(inspection.resolvedTarget), '..');
    let targetIsFile = false;
    let targetStatErr = null;
    try {
      targetIsFile = fsOps.statSync(inspection.resolvedTarget).isFile();
    } catch (err) {
      targetStatErr = err; // Fails closed below; the error code is reported.
    }
    if (!targetIsFile || !strictSameRealPath(targetPkgRoot, expectedPackageRoot, typeof fsOps.realpathSync === 'function' ? fsOps : fs)) {
      const statNote = targetStatErr ? ` (package entry stat failed: ${targetStatErr.code || targetStatErr.message})` : '';
      return {
        ok: false,
        exists: true,
        reason: `Recreated destination at ${destPath} points to ${targetPkgRoot}, not the updated npm package at ${expectedPackageRoot}${statNote}.`,
      };
    }
    // The lexical parent above says nothing about `bin` or `bin/hm.js` being symlinks: resolve the whole entry.
    const realFs = typeof fsOps.realpathSync === 'function' ? fsOps : fs;
    let realEntry = null;
    let realRoot = null;
    let realpathErr = null;
    try {
      realEntry = realFs.realpathSync(inspection.resolvedTarget);
      realRoot = realFs.realpathSync(expectedPackageRoot);
    } catch (err) {
      realpathErr = err; // Fails closed below; the error code is reported.
    }
    const rootWithSep = realRoot ? (realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`) : null;
    let entryInsideRoot = Boolean(realEntry && rootWithSep && realEntry.startsWith(rootWithSep));
    if (
      !entryInsideRoot &&
      process.platform === 'win32' &&
      realEntry &&
      rootWithSep &&
      realRoot &&
      realEntry.toLowerCase().startsWith(rootWithSep.toLowerCase())
    ) {
      // Windows directories can be case-sensitive: a sibling package whose name differs only by case is another package.
      entryInsideRoot = sameFileIdentity(realEntry.slice(0, rootWithSep.length - 1), realRoot, realFs);
    }
    if (!entryInsideRoot) {
      return {
        ok: false,
        exists: true,
        reason: `Recreated destination at ${destPath} has a package entry that resolves to ${realEntry || 'an unresolvable path'}, outside the updated npm package at ${expectedPackageRoot}${realpathErr ? ` (realpath failed: ${realpathErr.code || realpathErr.message})` : ''}.`,
      };
    }
  }
  const effectivePlatform = typeof platform === 'string' && platform ? platform : process.platform;
  if (isLauncher && effectivePlatform !== 'win32' && process.platform !== 'win32') {
    // POSIX bin destinations must be runnable (follows a symlink to the package entry's own mode).
    let mode = 0;
    let modeErr = null;
    try {
      mode = fsOps.statSync(destPath).mode;
    } catch (err) {
      modeErr = err; // Mode 0 fails closed below; the error code is reported.
    }
    let canExecute = (mode & 0o111) !== 0;
    if (canExecute) {
      // Mode 0641 has an execute bit that its owner cannot use: ask the kernel about this process.
      try {
        (typeof fsOps.accessSync === 'function' ? fsOps : fs).accessSync(destPath, fs.constants.X_OK);
      } catch {
        canExecute = false;
      }
    }
    if (!canExecute) {
      return {
        ok: false,
        exists: true,
        reason: `Recreated destination at ${destPath} is not executable${modeErr ? ` (stat failed: ${modeErr.code || modeErr.message})` : ''}.`,
      };
    }
  }
  return { ok: true, exists: true, inspection };
}

async function runReleaseSelfUpdate({
  installDir,
  beforeVer,
  expectedVersion,
  onLine,
  opts,
  platform,
  runCmd,
  useCustomRunCmd,
}) {
  if (opts.signal?.aborted) {
    onLine('Self-update cancelled before start.', true);
    return { ok: false, mode: 'release', cancelled: true, beforeVer, afterVer: beforeVer };
  }

  let targetVersion = expectedVersion;
  if (!targetVersion) {
    const redirectRes = await resolveGithubLatestReleaseRedirect(HM_GITHUB_REPO, {
      signal: opts.signal,
      userAgent: getMinimalUserAgent(beforeVer),
      githubWebBaseUrl: opts.githubWebBaseUrl,
      timeoutMs: opts.timeoutMs,
      env: opts.env || process.env,
      fetchFn: opts.fetchFn,
      purpose: 'self-update release version lookup',
    });
    targetVersion = redirectRes?.version ? sanitizeSemver(redirectRes.version, null) : null;
    if (!targetVersion) {
      if (opts.signal?.aborted) {
        onLine('Self-update cancelled before start.', true);
        return { ok: false, mode: 'release', cancelled: true, beforeVer, afterVer: beforeVer };
      }
      const errMsg = 'Could not resolve a verified target release version — refusing to run an unpinned release installer.';
      onLine(errMsg, true);
      return {
        ok: false,
        mode: 'release',
        beforeVer,
        afterVer: beforeVer,
        releaseUrl: HM_RELEASES_URL,
        error: errMsg,
      };
    }
  }

  if (isDowngradeTarget(beforeVer, targetVersion)) {
    const errMsg = `Refusing to downgrade hm from v${beforeVer} to older release v${targetVersion}.`;
    onLine(errMsg, true);
    return {
      ok: false,
      mode: 'release',
      downgradeRefused: true,
      beforeVer,
      afterVer: beforeVer,
      expectedVersion: targetVersion,
      error: errMsg,
    };
  }

  if (!opts.force) {
    const cmp = compareSemver(beforeVer, targetVersion);
    if (cmp !== null && cmp === 0) {
      onLine(`\n✓ hm is already up to date at v${beforeVer}.`, false);
      return { ok: true, mode: 'release', updated: false, beforeVer, afterVer: beforeVer };
    }
  }
  const stopRelease = await beforeSelfUpdateChange(opts, onLine, 'release', beforeVer);
  if (stopRelease) return stopRelease;

  const scriptName = platform === 'win32' ? 'install.ps1' : 'install.sh';
  const sourceScript = path.join(installDir, 'scripts', scriptName);
  let scriptStat;
  try {
    scriptStat = fs.lstatSync(sourceScript);
  } catch {
    scriptStat = null;
  }
  if (!scriptStat || scriptStat.isSymbolicLink() || !scriptStat.isFile()) {
    onLine(
      `Release installer script not found or unsafe (${sourceScript}) — download the latest release at: ${HM_RELEASES_URL}`,
      true
    );
    return {
      ok: false,
      mode: 'release',
      manual: true,
      beforeVer,
      afterVer: beforeVer,
      releaseUrl: HM_RELEASES_URL,
    };
  }

  const targetTag = `v${targetVersion}`;
  let psBin = null;
  if (platform === 'win32') {
    psBin = resolveSelfUpdatePowerShell(opts);
    if (!psBin) {
      onLine(`Could not locate a trusted PowerShell executable — download the latest release at: ${HM_RELEASES_URL}`, true);
      return { ok: false, mode: 'release', manual: true, beforeVer, afterVer: beforeVer, releaseUrl: HM_RELEASES_URL };
    }
  }

  const mkdtempFn = typeof opts.fsOps?.mkdtempSync === 'function' ? opts.fsOps.mkdtempSync : fs.mkdtempSync;
  const copyFileFn = typeof opts.fsOps?.copyFileSync === 'function' ? opts.fsOps.copyFileSync : fs.copyFileSync;
  let tempDir = null;
  let cmdRes = null;
  let sigintDeferred = false;

  try {
    let tempScript;
    try {
      tempDir = mkdtempFn(path.join(os.tmpdir(), 'hm-self-update-'));
      tempScript = path.join(tempDir, scriptName);
      copyFileFn(sourceScript, tempScript);
      if (platform !== 'win32') {
        // A chmod failure on our own fresh copy is a real fault: it fails staging below (#557).
        fs.chmodSync(tempScript, 0o700);
      }
    } catch (err) {
      const errMsg = err?.message || 'Failed to stage release installer';
      onLine(`Failed to stage release installer: ${errMsg}`, true);
      return {
        ok: false,
        mode: 'release',
        beforeVer,
        afterVer: beforeVer,
        error: errMsg,
      };
    }

    if (opts.signal?.aborted) {
      onLine('Self-update cancelled before launch.', true);
      return { ok: false, mode: 'release', cancelled: true, beforeVer, afterVer: beforeVer };
    }

    onLine(`\n=== Updating installer-managed release (${targetTag}) ===`, false);
    if (opts.signal) {
      onLine(
        'Note: cancellation is deferred once the atomic release swap begins to prevent leaving hm partially replaced.',
        false
      );
    }

    const processCwd =
      typeof opts.processCwd === 'string' && opts.processCwd.trim() ? opts.processCwd.trim() : process.cwd();
    const nodeExecPath =
      typeof opts.nodeExecPath === 'string' && opts.nodeExecPath.trim() ? opts.nodeExecPath.trim() : process.execPath;
    const sanitizedEnv = buildSanitizedSubprocessEnv({
      env: opts.env || process.env,
      platform,
      installDir,
      processCwd,
      nodeExecPath,
    });
    const bashBin = platform === 'win32' ? null : resolveSelfUpdateBash({ platform, env: sanitizedEnv, opts, useCustomRunCmd });
    const cmd = platform === 'win32' ? psBin : bashBin;
    const args =
      platform === 'win32'
        ? [
            '-NoProfile',
            '-ExecutionPolicy',
            'Bypass',
            '-File',
            tempScript,
            '-InstallDir',
            installDir,
            '-Yes',
            '-Version',
            targetTag,
          ]
        : [tempScript, '--dir', installDir, '--yes', '--version', targetTag];

    try {
      const swap = await runNonInterruptibleSwap({
        cmd,
        args,
        cwd: tempDir,
        env: sanitizedEnv,
        onLine,
        platform,
        runCmd,
        useCustomRunCmd,
        swapLabel: 'release swap',
      });
      cmdRes = swap.cmdRes;
      sigintDeferred = swap.sigintDeferred;
    } catch (err) {
      cmdRes = { ok: false, cancelled: false, error: err?.message || 'Release installer failed' };
    }
  } finally {
    if (tempDir) {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch (err) {
        // `force` already ignores a missing dir; anything else leaves files behind, so say where.
        onLine(`! Could not remove temporary directory ${tempDir} (${err?.code || err?.message}); delete it manually.`, true);
      }
    }
  }

  const afterVer = readAppVersionFresh(installDir);
  if (sameResolvedPath(installDir, REPO_ROOT)) setCachedAppVersion(afterVer);
  const deferredCancel = Boolean(opts.signal?.aborted || sigintDeferred);

  if (!cmdRes?.ok) {
    return {
      ok: false,
      mode: 'release',
      cancelled: Boolean(cmdRes?.cancelled),
      ...(deferredCancel ? { deferredCancel: true } : {}),
      updated: afterVer !== beforeVer,
      beforeVer,
      afterVer,
      ...(cmdRes?.error ? { error: cmdRes.error } : {}),
    };
  }

  if (isVersionBelowExpected(afterVer, targetVersion)) {
    onLine(
      `\n! Release installer finished, but hm is still at v${afterVer} (expected v${targetVersion}). Download manually from ${HM_RELEASES_URL}.`,
      true
    );
    return {
      ok: false,
      mode: 'release',
      ...(deferredCancel ? { deferredCancel: true } : {}),
      updated: afterVer !== beforeVer,
      beforeVer,
      afterVer,
      expectedVersion: targetVersion,
      releaseUrl: HM_RELEASES_URL,
    };
  }

  if (afterVer !== beforeVer) {
    onLine(`\n✓ Updated hm: v${beforeVer} → v${afterVer}. Restart \`hm\` to load the updated code.`, false);
  } else {
    onLine(`\n✓ hm is already up to date at v${afterVer}.`, false);
  }
  return {
    ok: true,
    mode: 'release',
    ...(deferredCancel ? { deferredCancel: true } : {}),
    updated: afterVer !== beforeVer,
    beforeVer,
    afterVer,
  };
}

async function runNpmSelfUpdate({
  installDir,
  beforeVer,
  expectedVersion,
  npmSource = 'registry',
  onLine,
  opts,
  platform,
  runCmd,
  useCustomRunCmd,
  execCap,
  useCustomExec,
}) {
  if (opts.signal?.aborted) {
    onLine('Self-update cancelled before start.', true);
    return { ok: false, mode: 'npm', cancelled: true, beforeVer, afterVer: beforeVer };
  }

  const processCwd =
    typeof opts.processCwd === 'string' && opts.processCwd.trim() ? opts.processCwd.trim() : process.cwd();
  const nodeExecPath =
    typeof opts.nodeExecPath === 'string' && opts.nodeExecPath.trim() ? opts.nodeExecPath.trim() : process.execPath;
  const sanitizedNpmEnv = buildSanitizedSubprocessEnv({
    env: opts.env || process.env,
    platform,
    installDir,
    processCwd,
    nodeExecPath,
  });

  const isGithubTarball = npmSource === 'github-tarball';
  let targetVersion = expectedVersion;
  if (!targetVersion) {
    if (isGithubTarball) {
      const redirectRes = await resolveGithubLatestReleaseRedirect(HM_GITHUB_REPO, {
        signal: opts.signal,
        userAgent: getMinimalUserAgent(beforeVer),
        githubWebBaseUrl: opts.githubWebBaseUrl,
        timeoutMs: opts.timeoutMs,
        env: opts.env || process.env,
        fetchFn: opts.fetchFn,
        purpose: 'self-update GitHub-tarball version lookup',
      });
      targetVersion = redirectRes?.version ? sanitizeSemver(redirectRes.version, null) : null;
      if (!targetVersion) {
        if (opts.signal?.aborted) {
          onLine('Self-update cancelled before start.', true);
          return { ok: false, mode: 'npm', cancelled: true, beforeVer, afterVer: beforeVer };
        }
        const errMsg = 'Could not resolve a verified GitHub release version for GitHub-tarball npm install.';
        onLine(errMsg, true);
        return {
          ok: false,
          mode: 'npm',
          beforeVer,
          afterVer: beforeVer,
          releaseUrl: HM_RELEASES_URL,
          error: errMsg,
        };
      }
    } else {
      const npmMetaTimeoutMs = resolveNetworkTimeoutMs({
        timeoutMs: opts.timeoutMs,
        defaultMs: 4500,
        env: sanitizedNpmEnv,
      });
      const linked = createLinkedTimeoutController(npmMetaTimeoutMs, opts.signal || null);
      try {
        const npmRes = await fetchNpmLatestVersion({
          currentVersion: beforeVer,
          signal: linked.signal,
          npmRegistryBaseUrl: opts.npmRegistryBaseUrl,
          env: sanitizedNpmEnv,
          timeoutMs: npmMetaTimeoutMs,
          fetchFn: opts.fetchFn,
        });
        if (!npmRes.ok || !npmRes.version) {
          if (opts.signal?.aborted) {
            onLine('Self-update cancelled before start.', true);
            return { ok: false, mode: 'npm', cancelled: true, beforeVer, afterVer: beforeVer };
          }
          const errMsg = npmRes.error || 'Could not resolve latest version from npm registry';
          onLine(`Could not resolve latest ${HM_NPM_PACKAGE} version from npm registry: ${errMsg}`, true);
          return {
            ok: false,
            mode: 'npm',
            beforeVer,
            afterVer: beforeVer,
            error: errMsg,
          };
        }
        targetVersion = npmRes.version;
      } catch (err) {
        if (opts.signal?.aborted) {
          onLine('Self-update cancelled before start.', true);
          return { ok: false, mode: 'npm', cancelled: true, beforeVer, afterVer: beforeVer };
        }
        const errMsg = err?.message || 'Could not reach npm registry';
        onLine(`Could not resolve latest ${HM_NPM_PACKAGE} version from npm registry: ${errMsg}`, true);
        return {
          ok: false,
          mode: 'npm',
          beforeVer,
          afterVer: beforeVer,
          error: errMsg,
        };
      } finally {
        linked.cleanup();
      }
    }
  }

  if (isDowngradeTarget(beforeVer, targetVersion)) {
    const errMsg = `Refusing to downgrade hm from v${beforeVer} to older npm version v${targetVersion}.`;
    onLine(errMsg, true);
    return {
      ok: false,
      mode: 'npm',
      downgradeRefused: true,
      beforeVer,
      afterVer: beforeVer,
      expectedVersion: targetVersion,
      error: errMsg,
    };
  }

  if (targetVersion && !opts.force) {
    const cmp = compareSemver(beforeVer, targetVersion);
    if (cmp !== null && cmp === 0) {
      onLine(`\n✓ hm is already up to date at v${beforeVer}.`, false);
      return { ok: true, mode: 'npm', updated: false, beforeVer, afterVer: beforeVer };
    }
  }
  const stopNpm = await beforeSelfUpdateChange(opts, onLine, 'npm', beforeVer);
  if (stopNpm) return stopNpm;

  if (opts.signal?.aborted) {
    onLine('Self-update cancelled before start.', true);
    return { ok: false, mode: 'npm', cancelled: true, beforeVer, afterVer: beforeVer };
  }

  const mkdtempFn = typeof opts.fsOps?.mkdtempSync === 'function' ? opts.fsOps.mkdtempSync : fs.mkdtempSync;
  let tempDir = null;
  let cmdRes = null;
  let sigintDeferred = false;
  let eexistRemediation = null;
  const cleanedCollisions = [];
  /** @type {Array<{ originalPath: string, backupPath: string | undefined, error: string | undefined }>} */
  const retainedBackups = [];
  const restoredCollisions = [];
  const rollbackFailures = [];
  let promptCancelled = false;
  let lastCollisionTarget = null;
  const stagedBackups = [];
  // Staged originals stay on disk until the recreated destinations AND the installed version both verify.
  let backupsAwaitVersionCheck = false;
  const fsOps = guardFsAgainstForeignUnc(opts.fsOps || fs, installDir);
  const rollbackStagedBackups = () => {
    for (let i = stagedBackups.length - 1; i >= 0; i--) {
      const backup = stagedBackups[i];
      const restoreRes = restoreStagedEntry(backup.stagedPath, backup.originalPath, fsOps, backup.stageDir);
      if (restoreRes.restored) {
        restoredCollisions.push(backup.originalPath);
        onLine(`Restored original standalone hm launcher at ${backup.originalPath}.`, false);
        if (restoreRes.retainedBackupPath) {
          retainedBackups.push({
            originalPath: backup.originalPath,
            backupPath: restoreRes.retainedBackupPath,
            error: restoreRes.cleanupError,
          });
          onLine(
            `! Could not remove the staging directory after restoring ${backup.originalPath}: ${restoreRes.cleanupError}. It remains at ${restoreRes.retainedBackupPath}; delete it manually.`,
            true
          );
        }
      } else {
        // Preserve the staging directory and backup intact; never delete an un-restored backup!
        const failure = {
          originalPath: backup.originalPath,
          backupPath: backup.stagedPath,
          skippedExisting: Boolean(restoreRes.skippedExisting),
          error: restoreRes.error || 'Failed to restore staged backup',
        };
        rollbackFailures.push(failure);
        onLine(
          `! Could not restore ${backup.originalPath} (${failure.error}); preserved backup at: ${backup.stagedPath}`,
          true
        );
      }
    }
  };
  const packageSpec = isGithubTarball
    ? `https://github.com/${HM_GITHUB_REPO}/archive/refs/tags/v${targetVersion}.tar.gz`
    : `${HM_NPM_PACKAGE}@${targetVersion}`;

  try {
    try {
      tempDir = mkdtempFn(path.join(os.tmpdir(), 'hm-npm-update-'));
    } catch (err) {
      const errMsg = err?.message || 'Failed to create temporary working directory for npm update';
      onLine(`Failed to prepare npm self-update: ${errMsg}`, true);
      return { ok: false, mode: 'npm', beforeVer, afterVer: beforeVer, error: errMsg };
    }

    const npmExe = resolveSelfUpdateNpm({
      platform,
      installDir,
      cwd: tempDir,
      env: sanitizedNpmEnv,
      opts,
    });
    if (!npmExe) {
      const errMsg = 'Could not locate a safe absolute npm executable on PATH';
      onLine(`${errMsg} — update manually or download from: ${HM_RELEASES_URL}`, true);
      return {
        ok: false,
        mode: 'npm',
        manual: true,
        beforeVer,
        afterVer: beforeVer,
        releaseUrl: HM_RELEASES_URL,
        error: errMsg,
      };
    }

    const rootRes = await execNpmCapture(npmExe, ['root', '-g'], {
      platform,
      cwd: tempDir,
      env: sanitizedNpmEnv,
      execCap,
      useCustomExec,
      timeoutMs: 5000,
      signal: opts.signal,
    });
    if (opts.signal?.aborted || rootRes?.aborted) {
      onLine('Self-update cancelled before npm install.', true);
      return { ok: false, mode: 'npm', cancelled: true, beforeVer, afterVer: beforeVer };
    }
    const npmGlobalRoot = (rootRes?.stdout || '').trim();
    const expectedGlobalDir = npmGlobalRoot ? path.join(npmGlobalRoot, HM_NPM_PACKAGE) : '';
    if (rootRes?.code !== 0 || rootRes?.signal || !expectedGlobalDir || !strictSameRealPath(installDir, expectedGlobalDir)) {
      const errMsg =
        'Install directory does not match the active global npm root (`npm root -g`) — refusing to mutate a non-global or different-prefix installation.';
      onLine(errMsg, true);
      return {
        ok: false,
        mode: 'npm',
        manual: true,
        beforeVer,
        afterVer: beforeVer,
        releaseUrl: HM_RELEASES_URL,
        error: errMsg,
      };
    }

    if (opts.signal?.aborted) {
      onLine('Self-update cancelled before npm install.', true);
      return { ok: false, mode: 'npm', cancelled: true, beforeVer, afterVer: beforeVer };
    }

    onLine(`\n=== Updating global npm package (${packageSpec}) ===`, false);
    if (opts.signal) {
      onLine(
        'Note: cancellation is deferred once global npm package replacement begins to prevent leaving hm partially installed.',
        false
      );
    }

    const seenCollisionPaths = new Set();
    const maxAttempts = 3; // initial attempt + up to 2 verified collision cleanups (e.g. hm + hm.1)
    try {
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const capturedTail = [];
        let capturedBytes = 0;
        const lastLiveByStream = { stdout: null, stderr: null };
        const pushTailLine = (text, streamKey, isReplace) => {
          const bytes = Buffer.byteLength(text, 'utf8');
          // Discard oversized lines rather than truncating paths mid-string.
          if (bytes > MAX_EEXIST_LINE_BYTES) {
            lastLiveByStream[streamKey] = null;
            return;
          }
          if (isReplace && lastLiveByStream[streamKey]) {
            const entry = lastLiveByStream[streamKey];
            const idx = capturedTail.indexOf(entry);
            if (idx !== -1) {
              capturedBytes = capturedBytes - entry.bytes + bytes;
              entry.text = text;
              entry.bytes = bytes;
            } else {
              const nextEntry = { text, bytes };
              capturedTail.push(nextEntry);
              capturedBytes += bytes;
              lastLiveByStream[streamKey] = nextEntry;
            }
          } else {
            const nextEntry = { text, bytes };
            capturedTail.push(nextEntry);
            capturedBytes += bytes;
            lastLiveByStream[streamKey] = nextEntry;
          }
          while (capturedTail.length > MAX_EEXIST_CAPTURED_LINES || capturedBytes > MAX_EEXIST_CAPTURED_BYTES) {
            const oldest = capturedTail.shift();
            if (!oldest) break;
            capturedBytes -= oldest.bytes;
            if (lastLiveByStream.stdout === oldest) lastLiveByStream.stdout = null;
            if (lastLiveByStream.stderr === oldest) lastLiveByStream.stderr = null;
          }
        };
        const captureOnLine = (line, isErr, meta) => {
          // Ignore incomplete mid-line chunk previews (`meta.final === false`) so partial paths are never parsed.
          if (!meta || meta.final !== false) {
            const streamKey = meta?.stream === 'stderr' || (meta?.stream !== 'stdout' && isErr) ? 'stderr' : 'stdout';
            pushTailLine(String(line ?? ''), streamKey, Boolean(meta?.replace));
            if (meta?.final === true) {
              lastLiveByStream[streamKey] = null;
            }
          }
          onLine(line, isErr, meta);
        };

        try {
          const swap = await runNonInterruptibleSwap({
            cmd: npmExe,
            args: ['install', '-g', packageSpec],
            cwd: tempDir,
            env: sanitizedNpmEnv,
            onLine: captureOnLine,
            platform,
            runCmd,
            useCustomRunCmd,
            swapLabel: 'global npm package update',
          });
          cmdRes = swap.cmdRes;
          sigintDeferred = sigintDeferred || swap.sigintDeferred;
        } catch (err) {
          cmdRes = { ok: false, cancelled: false, error: err?.message || 'npm self-update failed' };
        }

        if (cmdRes?.ok || cmdRes?.cancelled) {
          eexistRemediation = null;
          break;
        }

        const capturedLines = capturedTail.map((entry) => entry.text);
        const collision = parseNpmEexistCollision([...capturedLines, cmdRes?.error || '']);
        if (!collision) {
          eexistRemediation = null;
          break;
        }

        const destCheck = collision.path
          ? resolveVerifiedNpmDestination(collision.path, npmGlobalRoot, { platform, fsOps })
          : { ok: false, physicalPath: null };
        const ownedByActivePrefix = destCheck.ok;
        const physicalPathResolved = Boolean(destCheck.physicalPath);
        const targetPath = destCheck.ok && destCheck.physicalPath ? destCheck.physicalPath : collision.path;
        lastCollisionTarget = targetPath || null;
        const foreignUnc =
          Boolean(destCheck.foreignUnc) ||
          isForeignWindowsUncPath(targetPath, npmGlobalRoot, platform) ||
          (Boolean(targetPath) && looksLikeWindowsPath(targetPath) && windowsPathReachesForeignUnc(targetPath, npmGlobalRoot, opts.fsOps || fs));
        const inspection = foreignUnc
          ? {
              exists: false,
              verified: false,
              kind: 'unknown',
              path: targetPath,
              reason: 'Colliding path is a network (UNC) path outside the active global npm prefix; it was not inspected.',
            }
          : targetPath
          ? inspectCollidingHmLauncher(targetPath, { platform, fsOps })
          : {
              exists: false,
              verified: false,
              kind: 'unknown',
              path: null,
              reason: 'Could not extract colliding path from npm output.',
            };
        eexistRemediation = buildNpmEexistRemediation(collision, inspection, {
          packageSpec,
          platform,
          homeDir: opts.homeDir,
          ownedByActivePrefix,
          physicalPathResolved,
          physicalPath: destCheck.physicalPath || null,
          foreignUnc,
        });

        const normPathKey = targetPath
          ? platform === 'win32'
            ? targetPath.toLowerCase()
            : targetPath
          : '';
        const canRetryCleanup =
          attempt < maxAttempts - 1 &&
          ownedByActivePrefix &&
          !foreignUnc &&
          physicalPathResolved &&
          inspection.verified &&
          Boolean(targetPath) &&
          !seenCollisionPaths.has(normPathKey) &&
          typeof opts.confirmCleanup === 'function' &&
          !opts.signal?.aborted &&
          !sigintDeferred;

        if (!canRetryCleanup) {
          break;
        }

        seenCollisionPaths.add(normPathKey);
        let approved = false;
        try {
          approved = Boolean(
            await opts.confirmCleanup({
              path: targetPath,
              inspection,
              remediation: eexistRemediation,
            })
          );
        } catch (err) {
          if (err?.code === 'ABORT_ERR' || err?.name === 'AbortError' || opts.signal?.aborted) {
            promptCancelled = true;
          }
          break;
        }
        if (!approved) {
          break;
        }

        const staged = stageVerifiedCollidingLauncher(targetPath, { platform, fsOps });
        if (!staged.ok) {
          if (staged.retainedPath) {
            retainedBackups.push({ originalPath: targetPath, backupPath: staged.retainedPath, error: staged.cleanupError });
          }
          if (staged.backupPath) {
            // The file could not be put back: the staging directory now holds the only copy.
            rollbackFailures.push({
              originalPath: targetPath,
              backupPath: staged.backupPath,
              skippedExisting: false,
              error: staged.restoreError || 'Failed to restore staged backup',
            });
          }
          eexistRemediation = buildNpmEexistRemediation(collision, staged.inspection || inspection, {
            packageSpec,
            platform,
            homeDir: opts.homeDir,
            ownedByActivePrefix,
            physicalPathResolved,
            physicalPath: destCheck.physicalPath || null,
          });
          onLine(`\n! ${staged.error}`, true);
          break;
        }

        stagedBackups.push({
          originalPath: targetPath,
          stageDir: staged.stageDir,
          stagedPath: staged.stagedPath,
        });
        onLine(`\nTemporarily staged verified standalone hm launcher from ${targetPath}. Retrying npm update…`, false);
      }

      if (cmdRes?.ok && !promptCancelled) {
        const invalidReplacements = [];
        for (const backup of stagedBackups) {
          const checkRes = verifyRecreatedNpmDestination(backup.originalPath, {
            expectedPackageRoot: expectedGlobalDir,
            platform,
            fsOps,
          });
          if (!checkRes.ok) {
            invalidReplacements.push(`${backup.originalPath} (${checkRes.reason})`);
          }
        }
        if (invalidReplacements.length > 0) {
          rollbackStagedBackups();
          const invalidErr = `npm install exited 0 without recreating a verified Harness Manager destination: ${invalidReplacements.join('; ')} (for example, npm bin-links may be disabled or destination is invalid).`;
          onLine(`\n! ${invalidErr}`, true);
          cmdRes = { ok: false, cancelled: false, error: invalidErr };
        } else {
          backupsAwaitVersionCheck = stagedBackups.length > 0;
        }
      } else if (stagedBackups.length > 0) {
        rollbackStagedBackups();
      }
    } catch (err) {
      for (let i = stagedBackups.length - 1; i >= 0; i--) {
        const backup = stagedBackups[i];
        restoreStagedEntry(backup.stagedPath, backup.originalPath, fsOps, backup.stageDir);
      }
      throw err;
    }
  } finally {
    if (tempDir) {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch (err) {
        // `force` already ignores a missing dir; anything else leaves files behind, so say where.
        onLine(`! Could not remove temporary directory ${tempDir} (${err?.code || err?.message}); delete it manually.`, true);
      }
    }
  }

  const afterVer = readAppVersionFresh(installDir);
  if (sameResolvedPath(installDir, REPO_ROOT)) setCachedAppVersion(afterVer);
  const deferredCancel = Boolean(opts.signal?.aborted || sigintDeferred);
  const versionShortfall = Boolean(cmdRes?.ok) && !promptCancelled && isVersionBelowExpected(afterVer, targetVersion);
  if (backupsAwaitVersionCheck) {
    if (versionShortfall) {
      // npm recreated the destinations, so a restore normally cannot replace them: the preserved backup path is reported.
      rollbackStagedBackups();
    } else {
      for (const backup of stagedBackups) {
        const cleanup = cleanupStageDir(backup.stageDir, backup.stagedPath, fsOps, { unlinkStaged: true });
        if (cleanup.ok) {
          cleanedCollisions.push(backup.originalPath);
        } else {
          // EBUSY/EPERM (for example a Windows file lock) leaves the backup on disk: report it, never call it clean.
          retainedBackups.push({
            originalPath: backup.originalPath,
            backupPath: cleanup.retainedPath,
            error: cleanup.error,
          });
          onLine(
            `\n! Could not remove the staged backup of ${backup.originalPath}: ${cleanup.error}. It remains at ${cleanup.retainedPath}; delete it manually.`,
            true
          );
        }
      }
    }
  }
  const rollbackSummary =
    rollbackFailures.length > 0
      ? ` Rollback failed for: ${rollbackFailures.map((f) => `${f.originalPath} (${f.error}; backup preserved at ${f.backupPath})`).join('; ')}.`
      : '';
  const rollbackMeta = {
    ...(restoredCollisions.length > 0 ? { restoredCollisions } : {}),
    ...(rollbackFailures.length > 0 ? { rollbackFailures } : {}),
    ...(retainedBackups.length > 0 ? { retainedBackups } : {}),
  };

  if (promptCancelled) {
    onLine('Self-update cancelled during collision cleanup prompt.', true);
    return {
      ok: false,
      mode: 'npm',
      cancelled: true,
      updated: afterVer !== beforeVer,
      beforeVer,
      afterVer,
      packageSpec,
      ...rollbackMeta,
    };
  }

  if (!cmdRes?.ok) {
    if (eexistRemediation) {
      // Rollback put the earlier cleaned launchers back, so each of them blocks npm again. A command that
      // removes only the last collision would fail on the next one: name every path and give no such command.
      const pathKey = (p) => (platform === 'win32' ? String(p).toLowerCase() : String(p));
      const lastKeys = new Set([lastCollisionTarget, eexistRemediation.path].filter(Boolean).map(pathKey));
      const restoredOthers = restoredCollisions.filter((p) => !lastKeys.has(pathKey(p)));
      if (restoredOthers.length > 0) {
        const blockingPaths = [...restoredOthers, ...(eexistRemediation.path ? [eexistRemediation.path] : [])];
        const singleFileCommand = eexistRemediation.remediationCommand;
        eexistRemediation = {
          ...eexistRemediation,
          remediationCommand: null,
          blockingPaths,
          message: `npm install failed with EEXIST and ${blockingPaths.length} existing paths block the update: ${blockingPaths.join(', ')}.`,
          guidance: [
            `The update was rolled back and ${restoredOthers.length === 1 ? 'the launcher cleaned earlier was' : 'the launchers cleaned earlier were'} restored, so all of these paths block npm: ${blockingPaths.join(', ')}`,
            ...eexistRemediation.guidance.filter((line) => !singleFileCommand || !line.includes(singleFileCommand)),
            'Resolve every path listed above before you retry; removing only one of them fails again with EEXIST.',
          ],
        };
      }
      onLine(`\n! ${eexistRemediation.message}`, true);
      for (const line of eexistRemediation.guidance) {
        onLine(`  ${line}`, true);
      }
      return {
        ok: false,
        mode: 'npm',
        code: 'EEXIST',
        cancelled: Boolean(cmdRes?.cancelled),
        ...(deferredCancel ? { deferredCancel: true } : {}),
        updated: afterVer !== beforeVer,
        beforeVer,
        afterVer,
        packageSpec,
        ...(cleanedCollisions.length > 0 ? { cleanedCollisions } : {}),
        ...(retainedBackups.length > 0 ? { retainedBackups } : {}),
        ...rollbackMeta,
        collision: {
          path: eexistRemediation.path,
          verifiedLauncher: eexistRemediation.verifiedLauncher,
          ownedByActivePrefix: eexistRemediation.ownedByActivePrefix,
          kind: eexistRemediation.kind,
          reason: eexistRemediation.reason,
          canAutoRemove: eexistRemediation.canAutoRemove,
          remediationCommand: eexistRemediation.remediationCommand,
          ...(eexistRemediation.blockingPaths ? { blockingPaths: eexistRemediation.blockingPaths } : {}),
          guidance: eexistRemediation.guidance,
        },
        error: `${eexistRemediation.message}${rollbackSummary}`,
        hint: eexistRemediation.remediationCommand || eexistRemediation.guidance[0] || null,
      };
    }
    const baseErr = cmdRes?.error || 'npm self-update failed';
    return {
      ok: false,
      mode: 'npm',
      cancelled: Boolean(cmdRes?.cancelled),
      ...(deferredCancel ? { deferredCancel: true } : {}),
      updated: afterVer !== beforeVer,
      beforeVer,
      afterVer,
      packageSpec,
      ...rollbackMeta,
      ...(cmdRes?.error || rollbackSummary ? { error: `${baseErr}${rollbackSummary}` } : {}),
    };
  }

  if (versionShortfall) {
    const versionErr = `npm install finished, but hm is still at v${afterVer} (expected v${targetVersion}).`;
    onLine(`\n! ${versionErr} Download manually from ${HM_RELEASES_URL}.`, true);
    return {
      ok: false,
      mode: 'npm',
      ...(deferredCancel ? { deferredCancel: true } : {}),
      updated: afterVer !== beforeVer,
      beforeVer,
      afterVer,
      expectedVersion: targetVersion,
      packageSpec,
      ...(cleanedCollisions.length > 0 ? { cleanedCollisions } : {}),
      ...(retainedBackups.length > 0 ? { retainedBackups } : {}),
      ...rollbackMeta,
      ...(rollbackSummary ? { error: `${versionErr}${rollbackSummary}` } : {}),
      releaseUrl: HM_RELEASES_URL,
    };
  }

  if (afterVer !== beforeVer) {
    onLine(`\n✓ Updated hm: v${beforeVer} → v${afterVer}. Restart \`hm\` to load the updated code.`, false);
  } else {
    onLine(`\n✓ hm is already up to date at v${afterVer}.`, false);
  }
  return {
    ok: true,
    mode: 'npm',
    ...(deferredCancel ? { deferredCancel: true } : {}),
    updated: afterVer !== beforeVer,
    beforeVer,
    afterVer,
    packageSpec,
    ...(cleanedCollisions.length > 0 ? { cleanedCollisions } : {}),
    ...(retainedBackups.length > 0 ? { retainedBackups } : {}),
  };
}

/**
 * Result of `runSelfUpdate`. `deferredCancel` marks a cancel that arrived after an atomic swap had started.
 *
 * @typedef {object} SelfUpdateResult
 * @property {boolean} ok
 * @property {string} [mode]
 * @property {string | null} [beforeVer]
 * @property {string | null} [afterVer]
 * @property {boolean} [updated]
 * @property {boolean} [cancelled]
 * @property {boolean} [deferredCancel]
 * @property {string} [error]
 * @property {string} [releaseUrl]
 * @property {boolean} [downgradeRefused]
 * @property {string} [expectedVersion]
 * @property {boolean} [manual]
 * @property {boolean} [offline]
 * @property {boolean} [dirty]
 * @property {boolean} [wrongBranch]
 * @property {string} [branch]
 */

/**
 * Calls `opts.beforeChange` (a pre-change backup) once the update is known to modify the install.
 * Returns a cancelled result when the hook returns false or the run was aborted, else null.
 */
async function beforeSelfUpdateChange(opts, onLine, mode, beforeVer) {
  if (typeof opts.beforeChange !== 'function') return null;
  // Already cancelled: no backup, nothing changes.
  if (!opts.signal?.aborted && (await opts.beforeChange({ mode })) !== false && !opts.signal?.aborted) return null;
  onLine('Self-update cancelled before start.', true);
  return { ok: false, mode, cancelled: true, beforeVer, afterVer: beforeVer };
}

/**
 * Safely update `hm` in place for Git checkouts, installer-managed releases, and global npm installs.
 * Refuses to modify a dirty Git tree, unmanaged directories, non-global npm installs, or downgrades.
 *
 * @feature self-update
 * @feature subprocess
 * @boundary Updates hm in place for verified git checkouts, release-installer archives, or global npm installs while refusing dirty trees, downgrades, and unmanaged directories.
 * @param {(...args: any[]) => any} [onLine]
 * @param {Record<string, any>} [opts]
 * @returns {Promise<SelfUpdateResult>}
 */
export async function runSelfUpdate(onLine = () => {}, opts = {}) {
  const installDir = opts.installDir ? path.resolve(opts.installDir) : REPO_ROOT;
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const useCustomRunCmd = typeof opts.runCommand === 'function';
  const runCmd = useCustomRunCmd ? opts.runCommand : runStreamingCommand;
  const useCustomExec = typeof opts.execCapture === 'function';
  const execCap = useCustomExec ? opts.execCapture : execCapture;

  const beforeVer = readAppVersionFresh(installDir);
  const installInfo = detectInstallMode(installDir, { isWin: platform === 'win32' });

  if (isOfflineMode({ env: opts.env || process.env, offline: opts.offline })) {
    const msg = 'Offline mode is active (--offline / HM_OFFLINE=1 / offlineMode); self-update is disabled.';
    onLine(msg, true);
    return {
      ok: false,
      offline: true,
      mode: installInfo.mode,
      beforeVer,
      afterVer: beforeVer,
      error: 'Offline mode enabled',
    };
  }

  let expectedVersion = null;
  if (typeof opts.expectedVersion === 'string' && opts.expectedVersion.trim()) {
    const cleaned = sanitizeSemver(opts.expectedVersion.trim().replace(/^v/i, ''), null);
    if (!cleaned) {
      onLine('Invalid target release version — refusing to self-update.', true);
      return {
        ok: false,
        mode: installInfo.mode,
        beforeVer,
        afterVer: beforeVer,
        error: 'Invalid target release version',
      };
    }
    expectedVersion = cleaned;
  }

  onLine(`Current hm version: v${beforeVer}`, false);
  onLine(`Install directory:  ${installDir}`, false);
  onLine(`Install mode:       ${installInfo.mode}`, false);

  if (installInfo.mode === 'release') {
    return runReleaseSelfUpdate({
      installDir,
      beforeVer,
      expectedVersion,
      onLine,
      opts,
      platform,
      runCmd,
      useCustomRunCmd,
    });
  }

  if (installInfo.mode === 'npm') {
    return runNpmSelfUpdate({
      installDir,
      beforeVer,
      expectedVersion,
      npmSource: installInfo.npmSource,
      onLine,
      opts,
      platform,
      runCmd,
      useCustomRunCmd,
      execCap,
      useCustomExec,
    });
  }

  if (installInfo.mode === 'homebrew') {
    onLine('Managed by Homebrew — upgrade with: brew upgrade harness-mgr', true);
    return { ok: false, mode: 'homebrew', manual: true, beforeVer, afterVer: beforeVer, releaseUrl: HM_RELEASES_URL };
  }

  if (installInfo.mode !== 'git') {
    onLine(
      `Not a git checkout, installer-managed release, or global npm install — download the latest release at: ${HM_RELEASES_URL}`,
      true
    );
    return { ok: false, mode: 'manual', manual: true, beforeVer, afterVer: beforeVer, releaseUrl: HM_RELEASES_URL };
  }

  if (opts.signal?.aborted) {
    onLine('Self-update cancelled before start.', true);
    return { ok: false, mode: 'git', cancelled: true, beforeVer, afterVer: beforeVer };
  }

  const gitEnv = buildCleanGitEnv();
  const gitSignalOpt = opts.signal ? { signal: opts.signal } : {};

  // 0. Verify git top-level resolves to installDir before modifying anything
  const topRes = await execCap('git', ['rev-parse', '--show-toplevel'], {
    cwd: installDir,
    env: gitEnv,
    timeoutMs: 5000,
    ...gitSignalOpt,
  });
  if (opts.signal?.aborted || topRes?.aborted) {
    onLine('Self-update cancelled before start.', true);
    return { ok: false, mode: 'git', cancelled: true, beforeVer, afterVer: beforeVer };
  }
  const topLevel = (topRes.stdout || '').trim();
  if (topRes.code !== 0 || topRes.signal || !topLevel || !sameResolvedPath(topLevel, installDir)) {
    onLine(
      `Git repository root mismatch (expected ${installDir}, got ${topLevel || 'none'}) — refusing to self-update.`,
      true
    );
    return { ok: false, mode: 'git', beforeVer, afterVer: beforeVer };
  }

  // 1. Refuse to update if there are uncommitted changes
  const statusRes = await execCap('git', ['status', '--porcelain'], {
    cwd: installDir,
    env: gitEnv,
    timeoutMs: 5000,
    ...gitSignalOpt,
  });
  if (opts.signal?.aborted || statusRes?.aborted) {
    onLine('Self-update cancelled before start.', true);
    return { ok: false, mode: 'git', cancelled: true, beforeVer, afterVer: beforeVer };
  }
  if (statusRes.code !== 0 || statusRes.signal) {
    onLine(
      `Git check failed: ${statusRes.stderr || statusRes.error || (statusRes.signal ? `terminated by signal ${statusRes.signal}` : 'git unavailable')}`,
      true
    );
    return { ok: false, mode: 'git', beforeVer, afterVer: beforeVer };
  }
  if (statusRes.stdout.trim().length > 0) {
    onLine('Uncommitted local changes detected in the harness-mgr repo.', true);
    onLine('Commit or stash your changes before running `hm update` so nothing is overwritten.', true);
    return { ok: false, mode: 'git', dirty: true, beforeVer, afterVer: beforeVer };
  }

  // 2. Identify active branch
  const branchRes = await execCap('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
    cwd: installDir,
    env: gitEnv,
    timeoutMs: 5000,
    ...gitSignalOpt,
  });
  if (opts.signal?.aborted || branchRes?.aborted) {
    onLine('Self-update cancelled before start.', true);
    return { ok: false, mode: 'git', cancelled: true, beforeVer, afterVer: beforeVer };
  }
  if (branchRes.code !== 0 || branchRes.signal) {
    onLine(
      `Git branch check failed: ${branchRes.stderr || branchRes.error || (branchRes.signal ? `terminated by signal ${branchRes.signal}` : 'git unavailable')}`,
      true
    );
    return { ok: false, mode: 'git', beforeVer, afterVer: beforeVer };
  }
  const branch = (branchRes.stdout || '').trim();
  if (!branch || branch === 'HEAD') {
    onLine('Repository is on a detached HEAD — switch to `main` (`git checkout main`) before self-updating.', true);
    return { ok: false, mode: 'git', beforeVer, afterVer: beforeVer };
  }

  // 3. Fetch tags + fast-forward pull
  onLine(`\n=== Fetching latest updates from origin (${branch}) ===`, false);
  const fetchRes = await runCmd('git', ['fetch', '--tags', 'origin'], {
    cwd: installDir,
    env: gitEnv,
    onLine,
    signal: opts.signal,
  });
  if (!fetchRes.ok) return { ok: false, mode: 'git', cancelled: fetchRes.cancelled, beforeVer, afterVer: beforeVer };

  // Nothing to pull means nothing changes; any doubt counts as a change.
  if (typeof opts.beforeChange === 'function') {
    const behind = await Promise.resolve(
      execCap('git', ['rev-list', '--count', `HEAD..origin/${branch}`], {
        cwd: installDir,
        env: gitEnv,
        timeoutMs: 5000,
        signal: opts.signal,
      })
    ).catch(() => null);
    if (!(behind?.code === 0 && String(behind.stdout ?? '').trim() === '0')) {
      const stopGit = await beforeSelfUpdateChange(opts, onLine, 'git', beforeVer);
      if (stopGit) return stopGit;
    }
  }

  onLine(`\n=== Pulling origin/${branch} (fast-forward only) ===`, false);
  const pullRes = await runCmd('git', ['pull', '--ff-only', 'origin', branch], {
    cwd: installDir,
    env: gitEnv,
    onLine,
    signal: opts.signal,
  });
  if (!pullRes.ok) return { ok: false, mode: 'git', cancelled: pullRes.cancelled, beforeVer, afterVer: beforeVer };

  const afterVer = readAppVersionFresh(installDir);
  if (sameResolvedPath(installDir, REPO_ROOT)) setCachedAppVersion(afterVer);

  if (isVersionBelowExpected(afterVer, expectedVersion)) {
    if (branch !== 'main') {
      onLine(
        `\n! Still at v${afterVer} on branch \`${branch}\` (expected v${expectedVersion}). Switch to \`main\` (\`git checkout main\`) and re-run \`hm update\`.`,
        true
      );
      return {
        ok: false,
        mode: 'git',
        wrongBranch: true,
        branch,
        updated: afterVer !== beforeVer,
        beforeVer,
        afterVer,
        expectedVersion,
      };
    }
    onLine(
      `\n! Pulled origin/${branch}, but hm is still at v${afterVer} (expected v${expectedVersion}). Check your origin remote or download from ${HM_RELEASES_URL}.`,
      true
    );
    return {
      ok: false,
      mode: 'git',
      branch,
      updated: afterVer !== beforeVer,
      beforeVer,
      afterVer,
      expectedVersion,
      releaseUrl: HM_RELEASES_URL,
    };
  }

  if (afterVer !== beforeVer) {
    onLine(`\n✓ Updated hm: v${beforeVer} → v${afterVer}. Restart \`hm\` to load the updated code.`, false);
  } else if (branch !== 'main') {
    onLine(`\n✓ Branch \`${branch}\` is already up to date with origin/${branch} at v${afterVer}.`, false);
  } else {
    onLine(`\n✓ hm is already up to date at v${afterVer}.`, false);
  }
  return { ok: true, mode: 'git', updated: afterVer !== beforeVer, beforeVer, afterVer, branch };
}
