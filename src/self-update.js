import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getCacheDir, isHomebrewCellarPath } from './platform.js';
import { createLinkedTimeoutController, fetchWithNetPolicy, resolveNetworkTimeoutMs } from './net.js';
import { beginProtectedSwap, hasActiveProtectedSwap } from './cli/shared.js';

export { hasActiveProtectedSwap };
import {
  compareSemver,
  getGithubApiAuthHeaders,
  resolveGithubLatestReleaseRedirect,
} from './versions.js';
import { isPathInsideDir, writeFileAtomic } from './fs-safe.js';
import { captureSubprocess as execCapture, normalizeExitOutcome } from './subprocess.js';
import {
  runStreamingCommand,
  resolveWindowsCommand,
  resolveWindowsPowerShellExe,
  resolveWindowsNpmNodeShim,
  resolveWindowsCmdExe,
  buildSafeCmdBatchArgs,
} from './updater.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const CACHE_FILE = path.join(getCacheDir(), 'self-update-cache.json');
const CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes
export const HM_GITHUB_REPO = 'ookla-ariel-ride/harness-mgr';
export const HM_RELEASES_URL = `https://github.com/${HM_GITHUB_REPO}/releases/latest`;
export const HM_NPM_URL = 'https://www.npmjs.com/package/harness-mgr';
const RELEASE_MARKER_FILES = ['.hm-installer-release.json'];
const RELEASE_MARKER_OWNERS = new Set(['harness-mgr-installer', 'harness-manager-installer']);
const HM_NPM_PACKAGE = 'harness-mgr';
const HM_NPM_REGISTRY_BASE = 'https://registry.npmjs.org';
const HM_PACKAGE_NAMES = new Set(['harness-mgr', 'harness-manager']);
const MAX_MARKER_BYTES = 8192;

const STRICT_SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]{1,64}))?$/;
const STRICT_ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:T[\d:.+-]+Z?)?$/;
const SEMVER_PRERELEASE_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz.-';
const ISO_DATE_ALPHABET = '0123456789-T:.+Z';
const URL_SAFE_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~:/?#[]@!$&'()*+,;=%";

let cachedVersion = null;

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

export function getRepoRoot() {
  return REPO_ROOT;
}

export function readAppVersionFresh(installDir = REPO_ROOT) {
  try {
    const pkgPath = path.join(installDir, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    return sanitizeSemver(pkg?.version, '0.0.0');
  } catch {}
  return '0.0.0';
}

export function getAppVersion() {
  if (!cachedVersion) cachedVersion = readAppVersionFresh();
  return cachedVersion;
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
      } catch {}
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
  /^https:\/\/(?:codeload\.)?github\.com\/ookla-ariel-ride\/harness-(?:mgr|manager)(?:\/|\.git|$)/i,
  /^github:ookla-ariel-ride\/harness-(?:mgr|manager)(?:[#/?]|$)/i,
  /^git\+https:\/\/github\.com\/ookla-ariel-ride\/harness-(?:mgr|manager)(?:\.git)?(?:#|$)/i,
  /^git\+ssh:\/\/git@github\.com[:/]ookla-ariel-ride\/harness-(?:mgr|manager)(?:\.git)?(?:#|$)/i,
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

function writeCache(data, cacheFile = CACHE_FILE) {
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
    } catch {}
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
  const res = await fetchWithNetPolicy(
    url,
    {
      signal,
      headers: {
        'User-Agent': `harness-mgr/${currentVersion}`,
        Accept: 'application/json',
      },
    },
    { env, timeoutMs, defaultTimeoutMs: 4500, fetchFn }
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
 * Check for a newer version of `hm` (10-minute local cache unless force=true).
 * Uses the npm registry for registry-installed global npm packages, and GitHub Releases
 * (with 401 anonymous retry and 403/429 `releases/latest` redirect fallback) for git,
 * release-installer, GitHub-tarball npm, and manual installs.
 *
 * @feature self-update
 * @feature network
 * @boundary Queries npm registry or GitHub Releases (with anonymous fallback and redirect probe) for newer hm versions and caches results locally.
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
        cacheFile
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
    const baseHeaders = {
      'User-Agent': `harness-mgr/${currentVersion}`,
      Accept: 'application/vnd.github+json',
    };
    let res = await fetchWithNetPolicy(
      apiUrl,
      {
        signal: linked.signal,
        headers: hasAuth ? { ...baseHeaders, ...authHeaders } : baseHeaders,
      },
      { env, timeoutMs: effectiveTimeoutMs, fetchFn }
    );
    if (res && res.status === 401 && hasAuth) {
      await res?.body?.cancel?.().catch(() => {});
      res = await fetchWithNetPolicy(
        apiUrl,
        {
          signal: linked.signal,
          headers: baseHeaders,
        },
        { env, timeoutMs: effectiveTimeoutMs, fetchFn }
      );
    }
    if (!res.ok) {
      await res?.body?.cancel?.().catch(() => {});
      if (res.status === 403 || res.status === 429) {
        const redirectRes = await resolveGithubLatestReleaseRedirect(HM_GITHUB_REPO, {
          signal: linked.signal,
          userAgent: `harness-mgr/${currentVersion}`,
          githubWebBaseUrl,
          timeoutMs: effectiveTimeoutMs,
          env,
          fetchFn,
        });
        if (redirectRes?.version && !signal?.aborted) {
          const latestVersion = sanitizeSemver(redirectRes.version, null);
          const releaseUrl = sanitizeReleaseUrl(redirectRes.releaseUrl) || HM_RELEASES_URL;
          const now = Math.trunc(Date.now());
          const persisted = writeCache(
            { latestVersion, releaseUrl, publishedAt: null, checkedAt: now, source: 'github' },
            cacheFile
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
      cacheFile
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
    return {
      currentVersion,
      latestVersion: null,
      updateAvailable: false,
      releaseUrl: defaultReleaseUrl,
      publishedAt: null,
      checkedAt: Date.now(),
      ...installMeta,
      ...(signal?.aborted ? { aborted: true } : {}),
      error: signal?.aborted ? 'Aborted' : err?.message || 'Offline',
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

function strictSameRealPath(a, b) {
  try {
    const ra = fs.realpathSync(a);
    const rb = fs.realpathSync(b);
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
      } catch {}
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
      userAgent: `harness-mgr/${beforeVer}`,
      githubWebBaseUrl: opts.githubWebBaseUrl,
      timeoutMs: opts.timeoutMs,
      env: opts.env || process.env,
      fetchFn: opts.fetchFn,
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
        try {
          fs.chmodSync(tempScript, 0o700);
        } catch {}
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
      } catch {}
    }
  }

  const afterVer = readAppVersionFresh(installDir);
  if (sameResolvedPath(installDir, REPO_ROOT)) cachedVersion = afterVer;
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
        userAgent: `harness-mgr/${beforeVer}`,
        githubWebBaseUrl: opts.githubWebBaseUrl,
        timeoutMs: opts.timeoutMs,
        env: opts.env || process.env,
        fetchFn: opts.fetchFn,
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

  if (opts.signal?.aborted) {
    onLine('Self-update cancelled before start.', true);
    return { ok: false, mode: 'npm', cancelled: true, beforeVer, afterVer: beforeVer };
  }

  const mkdtempFn = typeof opts.fsOps?.mkdtempSync === 'function' ? opts.fsOps.mkdtempSync : fs.mkdtempSync;
  let tempDir = null;
  let cmdRes = null;
  let sigintDeferred = false;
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

    try {
      const swap = await runNonInterruptibleSwap({
        cmd: npmExe,
        args: ['install', '-g', packageSpec],
        cwd: tempDir,
        env: sanitizedNpmEnv,
        onLine,
        platform,
        runCmd,
        useCustomRunCmd,
        swapLabel: 'global npm package update',
      });
      cmdRes = swap.cmdRes;
      sigintDeferred = swap.sigintDeferred;
    } catch (err) {
      cmdRes = { ok: false, cancelled: false, error: err?.message || 'npm self-update failed' };
    }
  } finally {
    if (tempDir) {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {}
    }
  }

  const afterVer = readAppVersionFresh(installDir);
  if (sameResolvedPath(installDir, REPO_ROOT)) cachedVersion = afterVer;
  const deferredCancel = Boolean(opts.signal?.aborted || sigintDeferred);

  if (!cmdRes?.ok) {
    return {
      ok: false,
      mode: 'npm',
      cancelled: Boolean(cmdRes?.cancelled),
      ...(deferredCancel ? { deferredCancel: true } : {}),
      updated: afterVer !== beforeVer,
      beforeVer,
      afterVer,
      packageSpec,
      ...(cmdRes?.error ? { error: cmdRes.error } : {}),
    };
  }

  if (isVersionBelowExpected(afterVer, targetVersion)) {
    onLine(
      `\n! npm install finished, but hm is still at v${afterVer} (expected v${targetVersion}). Download manually from ${HM_RELEASES_URL}.`,
      true
    );
    return {
      ok: false,
      mode: 'npm',
      ...(deferredCancel ? { deferredCancel: true } : {}),
      updated: afterVer !== beforeVer,
      beforeVer,
      afterVer,
      expectedVersion: targetVersion,
      packageSpec,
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
  };
}

/**
 * Safely update `hm` in place for Git checkouts, installer-managed releases, and global npm installs.
 * Refuses to modify a dirty Git tree, unmanaged directories, non-global npm installs, or downgrades.
 *
 * @feature self-update
 * @feature subprocess
 * @boundary Updates hm in place for verified git checkouts, release-installer archives, or global npm installs while refusing dirty trees, downgrades, and unmanaged directories.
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
    onLine('Commit or stash your changes before running `hm self-update` so nothing is overwritten.', true);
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

  onLine(`\n=== Pulling origin/${branch} (fast-forward only) ===`, false);
  const pullRes = await runCmd('git', ['pull', '--ff-only', 'origin', branch], {
    cwd: installDir,
    env: gitEnv,
    onLine,
    signal: opts.signal,
  });
  if (!pullRes.ok) return { ok: false, mode: 'git', cancelled: pullRes.cancelled, beforeVer, afterVer: beforeVer };

  const afterVer = readAppVersionFresh(installDir);
  if (sameResolvedPath(installDir, REPO_ROOT)) cachedVersion = afterVer;

  if (isVersionBelowExpected(afterVer, expectedVersion)) {
    if (branch !== 'main') {
      onLine(
        `\n! Still at v${afterVer} on branch \`${branch}\` (expected v${expectedVersion}). Switch to \`main\` (\`git checkout main\`) and re-run \`hm self-update\`.`,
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
