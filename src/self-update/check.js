import fs from 'node:fs';
import path from 'node:path';
import {
  createLinkedTimeoutController,
  fetchWithNetPolicy,
  getLocalCacheWipeGeneration,
  isOfflineError,
  resolveNetworkTimeoutMs,
} from '../net.js';
import { HM_GITHUB_REPO, HM_RELEASES_URL, getAppVersion, getMinimalUserAgent } from '../app-version.js';
import {
  compareSemver,
  getGithubApiAuthHeaders,
  resolveGithubLatestReleaseRedirect,
} from '../versions.js';
import {
  hasCacheWipeOccurred,
  readCacheWipeMarkerState,
  withCacheWipeLockAsync,
  writeFileAtomic,
} from '../fs-safe.js';
import { prepareCoordParentAsync } from '../coord-parents.js';
import {
  CACHE_FILE,
  CACHE_TTL_MS,
  HM_NPM_PACKAGE,
  HM_NPM_REGISTRY_BASE,
  HM_NPM_URL,
  REPO_ROOT,
  sameResolvedPath,
  sanitizeCacheRecord,
  sanitizePublishedAt,
  sanitizeReleaseUrl,
  sanitizeSemver,
} from './constants.js';
import { detectInstallMode, readAppVersionFresh } from './detect.js';

function readCache(cacheFile = CACHE_FILE) {
  try {
    if (!fs.existsSync(cacheFile)) return null;
    const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    return sanitizeCacheRecord(parsed, { requireCheckedAt: true });
  } catch {
    return null;
  }
}

async function readSelfUpdateMarkerState(cacheDir, signal) {
  let state = readCacheWipeMarkerState(cacheDir);
  if (state.status === 'unavailable') {
    await prepareCoordParentAsync(false, { signal: signal ?? null }).catch(() => null);
    state = readCacheWipeMarkerState(cacheDir);
  }
  return state;
}

async function writeCache(data, cacheFile = CACHE_FILE, expectedWipeGen = null, expectedMarkerState = undefined, signal = null) {
  if (expectedMarkerState && expectedMarkerState.status !== 'ok') return false;
  const cacheDir = path.dirname(cacheFile);
  return withCacheWipeLockAsync(cacheDir, () => {
    if (expectedWipeGen !== null && getLocalCacheWipeGeneration() !== expectedWipeGen) return false;
    if (expectedMarkerState !== undefined && hasCacheWipeOccurred(cacheDir, expectedMarkerState.marker)) return false;
    const cleanRecord = sanitizeCacheRecord(data);
    if (!cleanRecord) return false;
    try {
      writeFileAtomic(cacheFile, JSON.stringify(cleanRecord, null, 2), { mode: 0o600, tmpPrefix: '.self-update-cache' });
      return true;
    } catch {
      return false;
    }
  }, { busyValue: false, signal });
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

export async function fetchNpmLatestVersion({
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

async function checkNpmRegistrySelfUpdate({
  currentVersion,
  installMeta,
  signal,
  linkedSignal,
  npmRegistryBaseUrl,
  env,
  effectiveTimeoutMs,
  fetchFn,
  cacheFile,
  startWipeGen,
  startMarkerState,
}) {
  const npmRes = await fetchNpmLatestVersion({
    currentVersion,
    signal: linkedSignal,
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
  const persisted = await writeCache(
    { latestVersion, releaseUrl: HM_NPM_URL, publishedAt: null, checkedAt: now, source: 'npm' },
    cacheFile,
    startWipeGen,
    startMarkerState,
    signal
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

async function checkGithubReleaseSelfUpdate({
  currentVersion,
  installMeta,
  signal,
  linkedSignal,
  githubWebBaseUrl,
  env,
  effectiveTimeoutMs,
  fetchFn,
  cacheFile,
  startWipeGen,
  startMarkerState,
}) {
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
      signal: linkedSignal,
      headers: hasAuth ? { ...baseHeaders, ...authHeaders } : baseHeaders,
    },
    { env, timeoutMs: effectiveTimeoutMs, fetchFn, tracePath: true, purpose: 'self-update check (GitHub)' }
  );
  if (res && res.status === 401 && hasAuth) {
    await res?.body?.cancel?.().catch(() => {});
    res = await fetchWithNetPolicy(
      apiUrl,
      {
        signal: linkedSignal,
        headers: baseHeaders,
      },
      { env, timeoutMs: effectiveTimeoutMs, fetchFn, tracePath: true, purpose: 'self-update check (GitHub anonymous retry)' }
    );
  }
  if (!res.ok) {
    await res?.body?.cancel?.().catch(() => {});
    if (res.status === 403 || res.status === 429) {
      const redirectRes = await resolveGithubLatestReleaseRedirect(HM_GITHUB_REPO, {
        signal: linkedSignal,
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
        const persisted = await writeCache(
          { latestVersion, releaseUrl, publishedAt: null, checkedAt: now, source: 'github' },
          cacheFile,
          startWipeGen,
          startMarkerState,
          signal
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
  const persisted = await writeCache(
    { latestVersion, releaseUrl, publishedAt, checkedAt: now, source: 'github' },
    cacheFile,
    startWipeGen,
    startMarkerState,
    signal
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
  let startMarkerState = readCacheWipeMarkerState(path.dirname(cacheFile));
  if (startMarkerState.status === 'unavailable') startMarkerState = await readSelfUpdateMarkerState(path.dirname(cacheFile), signal);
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
    const cacheAgeMs = cached && typeof cached.checkedAt === 'number' ? Date.now() - cached.checkedAt : -1;
    if (cached && cached.checkedAt && cached.source === expectedSource && cacheAgeMs >= 0 && cacheAgeMs < CACHE_TTL_MS) {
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
      return await checkNpmRegistrySelfUpdate({
        currentVersion,
        installMeta,
        signal,
        linkedSignal: linked.signal,
        npmRegistryBaseUrl,
        env,
        effectiveTimeoutMs,
        fetchFn,
        cacheFile,
        startWipeGen,
        startMarkerState,
      });
    }
    return await checkGithubReleaseSelfUpdate({
      currentVersion,
      installMeta,
      signal,
      linkedSignal: linked.signal,
      githubWebBaseUrl,
      env,
      effectiveTimeoutMs,
      fetchFn,
      cacheFile,
      startWipeGen,
      startMarkerState,
    });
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
