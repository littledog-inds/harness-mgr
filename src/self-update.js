import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getCacheDir } from './platform.js';
import { compareSemver } from './versions.js';
import { execCapture } from './scanner.js';
import { runStreamingCommand } from './updater.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const PKG_PATH = path.join(REPO_ROOT, 'package.json');
const CACHE_FILE = path.join(getCacheDir(), 'self-update-cache.json');
const CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes
export const HM_GITHUB_REPO = 'ookla-ariel-ride/harness-manager';
export const HM_RELEASES_URL = `https://github.com/${HM_GITHUB_REPO}/releases/latest`;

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

function sanitizeGithubReleaseUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'github.com') return null;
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
  return {
    latestVersion: sanitizeSemver(raw.latestVersion, null),
    releaseUrl: sanitizeGithubReleaseUrl(raw.releaseUrl),
    publishedAt: sanitizePublishedAt(raw.publishedAt),
    checkedAt,
  };
}

export function getRepoRoot() {
  return REPO_ROOT;
}

export function readAppVersionFresh() {
  try {
    const pkg = JSON.parse(fs.readFileSync(PKG_PATH, 'utf8'));
    return sanitizeSemver(pkg?.version, '0.0.0');
  } catch {}
  return '0.0.0';
}

export function getAppVersion() {
  if (!cachedVersion) cachedVersion = readAppVersionFresh();
  return cachedVersion;
}

export function isGitCheckout() {
  try {
    return fs.existsSync(path.join(REPO_ROOT, '.git'));
  } catch {
    return false;
  }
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
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    fs.writeFileSync(cacheFile, JSON.stringify(cleanRecord, null, 2), { encoding: 'utf8', mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Check GitHub Releases for a newer version of `hm` (10-minute local cache unless force=true).
 */
export async function checkSelfUpdate({ force = false, cacheFile = CACHE_FILE } = {}) {
  const currentVersion = sanitizeSemver(getAppVersion(), '0.0.0');
  const gitCheckout = isGitCheckout();

  if (!force) {
    const cached = readCache(cacheFile);
    if (cached && cached.checkedAt && Date.now() - cached.checkedAt < CACHE_TTL_MS) {
      const cmp = cached.latestVersion ? compareSemver(currentVersion, cached.latestVersion) : null;
      return {
        currentVersion,
        latestVersion: cached.latestVersion || null,
        updateAvailable: cmp !== null && cmp < 0,
        releaseUrl: cached.releaseUrl || HM_RELEASES_URL,
        publishedAt: cached.publishedAt || null,
        checkedAt: cached.checkedAt,
        isGitCheckout: gitCheckout,
        cached: true,
      };
    }
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4500);
  try {
    const res = await fetch(`https://api.github.com/repos/${HM_GITHUB_REPO}/releases/latest`, {
      signal: ctrl.signal,
      headers: {
        'User-Agent': `harness-manager/${currentVersion}`,
        Accept: 'application/vnd.github+json',
      },
    });
    if (!res.ok) {
      return {
        currentVersion,
        latestVersion: null,
        updateAvailable: false,
        releaseUrl: HM_RELEASES_URL,
        publishedAt: null,
        checkedAt: Date.now(),
        isGitCheckout: gitCheckout,
        error: `GitHub API returned ${res.status}`,
      };
    }
    const data = await res.json();
    const rawTag = typeof data?.tag_name === 'string' ? data.tag_name.trim() : '';
    const latestVersion = sanitizeSemver(rawTag.replace(/^v/i, ''), null);
    const releaseUrl = sanitizeGithubReleaseUrl(data?.html_url) || HM_RELEASES_URL;
    const rawPublished = typeof data?.published_at === 'string' ? data.published_at.trim().slice(0, 10) : '';
    const publishedAt = sanitizePublishedAt(rawPublished);
    const now = Math.trunc(Date.now());
    const persisted = writeCache({ latestVersion, releaseUrl, publishedAt, checkedAt: now }, cacheFile);

    const cmp = latestVersion ? compareSemver(currentVersion, latestVersion) : null;
    return {
      currentVersion,
      latestVersion,
      updateAvailable: cmp !== null && cmp < 0,
      releaseUrl,
      publishedAt,
      checkedAt: now,
      isGitCheckout: gitCheckout,
      cached: false,
      persisted,
    };
  } catch (err) {
    return {
      currentVersion,
      latestVersion: null,
      updateAvailable: false,
      releaseUrl: HM_RELEASES_URL,
      publishedAt: null,
      checkedAt: Date.now(),
      isGitCheckout: gitCheckout,
      error: err?.message || 'Offline',
    };
  } finally {
    clearTimeout(timer);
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

/**
 * Safely fast-forward update `hm` when running from a clean Git checkout.
 * Refuses to modify a dirty working tree so local uncommitted changes are never lost.
 */
export async function runSelfUpdate(onLine = () => {}, opts = {}) {
  const beforeVer = readAppVersionFresh();
  const expectedVersion =
    typeof opts.expectedVersion === 'string' && opts.expectedVersion.trim()
      ? opts.expectedVersion.trim().replace(/^v/i, '')
      : null;

  onLine(`Current hm version: v${beforeVer}`, false);
  onLine(`Install directory:  ${REPO_ROOT}`, false);

  if (!isGitCheckout()) {
    onLine(`Not a git checkout — download the latest release at: ${HM_RELEASES_URL}`, true);
    return { ok: false, manual: true, beforeVer, afterVer: beforeVer, releaseUrl: HM_RELEASES_URL };
  }

  const gitEnv = buildCleanGitEnv();

  // 0. Verify git top-level resolves to REPO_ROOT before modifying anything
  const topRes = await execCapture('git', ['rev-parse', '--show-toplevel'], {
    cwd: REPO_ROOT,
    env: gitEnv,
    timeoutMs: 5000,
  });
  const topLevel = (topRes.stdout || '').trim();
  if (topRes.code !== 0 || !topLevel || !sameResolvedPath(topLevel, REPO_ROOT)) {
    onLine(
      `Git repository root mismatch (expected ${REPO_ROOT}, got ${topLevel || 'none'}) — refusing to self-update.`,
      true
    );
    return { ok: false, beforeVer, afterVer: beforeVer };
  }

  // 1. Refuse to update if there are uncommitted changes
  const statusRes = await execCapture('git', ['status', '--porcelain'], {
    cwd: REPO_ROOT,
    env: gitEnv,
    timeoutMs: 5000,
  });
  if (statusRes.code !== 0) {
    onLine(`Git check failed: ${statusRes.stderr || statusRes.error || 'git unavailable'}`, true);
    return { ok: false, beforeVer, afterVer: beforeVer };
  }
  if (statusRes.stdout.trim().length > 0) {
    onLine('Uncommitted local changes detected in the harness-manager repo.', true);
    onLine('Commit or stash your changes before running `hm self-update` so nothing is overwritten.', true);
    return { ok: false, dirty: true, beforeVer, afterVer: beforeVer };
  }

  // 2. Identify active branch
  const branchRes = await execCapture('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
    cwd: REPO_ROOT,
    env: gitEnv,
    timeoutMs: 5000,
  });
  const branch = (branchRes.stdout || '').trim();
  if (!branch || branch === 'HEAD') {
    onLine('Repository is on a detached HEAD — switch to `main` (`git checkout main`) before self-updating.', true);
    return { ok: false, beforeVer, afterVer: beforeVer };
  }

  // 3. Fetch tags + fast-forward pull
  onLine(`\n=== Fetching latest updates from origin (${branch}) ===`, false);
  const fetchRes = await runStreamingCommand('git', ['fetch', '--tags', 'origin'], {
    cwd: REPO_ROOT,
    env: gitEnv,
    onLine,
    signal: opts.signal,
  });
  if (!fetchRes.ok) return { ok: false, cancelled: fetchRes.cancelled, beforeVer, afterVer: beforeVer };

  onLine(`\n=== Pulling origin/${branch} (fast-forward only) ===`, false);
  const pullRes = await runStreamingCommand('git', ['pull', '--ff-only', 'origin', branch], {
    cwd: REPO_ROOT,
    env: gitEnv,
    onLine,
    signal: opts.signal,
  });
  if (!pullRes.ok) return { ok: false, cancelled: pullRes.cancelled, beforeVer, afterVer: beforeVer };

  const afterVer = readAppVersionFresh();
  cachedVersion = afterVer;

  if (expectedVersion) {
    const cmp = compareSemver(afterVer, expectedVersion);
    const belowExpected = cmp !== null ? cmp < 0 : afterVer !== expectedVersion;
    if (belowExpected) {
      if (branch !== 'main') {
        onLine(
          `\n! Still at v${afterVer} on branch \`${branch}\` (expected v${expectedVersion}). Switch to \`main\` (\`git checkout main\`) and re-run \`hm self-update\`.`,
          true
        );
        return {
          ok: false,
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
        branch,
        updated: afterVer !== beforeVer,
        beforeVer,
        afterVer,
        expectedVersion,
        releaseUrl: HM_RELEASES_URL,
      };
    }
  }

  if (afterVer !== beforeVer) {
    onLine(`\n✓ Updated hm: v${beforeVer} → v${afterVer}. Restart \`hm\` to load the updated code.`, false);
  } else if (branch !== 'main') {
    onLine(`\n✓ Branch \`${branch}\` is already up to date with origin/${branch} at v${afterVer}.`, false);
  } else {
    onLine(`\n✓ hm is already up to date at v${afterVer}.`, false);
  }
  return { ok: true, updated: afterVer !== beforeVer, beforeVer, afterVer, branch };
}
