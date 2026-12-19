import fs from 'node:fs';
import path from 'node:path';
import { getCacheDir } from '../platform.js';
import { getRepoRoot } from '../app-version.js';
import { compareSemver } from '../versions.js';

export const REPO_ROOT = getRepoRoot();
export const CACHE_FILE = path.join(getCacheDir(), 'self-update-cache.json');
export const CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes
export const HM_NPM_URL = 'https://www.npmjs.com/package/harness-mgr';
export const RELEASE_MARKER_FILES = ['.hm-installer-release.json'];
export const RELEASE_MARKER_OWNERS = new Set(['harness-mgr-installer', 'harness-manager-installer']);
export const HM_NPM_PACKAGE = 'harness-mgr';
export const HM_NPM_REGISTRY_BASE = 'https://registry.npmjs.org';
export const HM_PACKAGE_NAMES = new Set(['harness-mgr', 'harness-manager']);
export const MAX_MARKER_BYTES = 8192;
export const MAX_SHIM_INSPECT_BYTES = 16 * 1024;
export const MAX_MANPAGE_INSPECT_BYTES = 128 * 1024;
export const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
export const PS_TYPOGRAPHIC_QUOTE_RE = /[\u2018\u2019\u201a\u201b]/;
export const HM_POSIX_WRAPPER_MARKERS = new Set([
  '# harness-mgr-shim',
  '# harness-manager-shim',
  '# harness-manager-wrapper',
]);
export const HM_SAFE_POSIX_PATH_RE = /^[A-Za-z0-9._/@:+-]+$/;
export const HM_SAFE_NPM_SPEC_RE = /^[A-Za-z0-9@._/:+-]+$/;
export const HM_POSIX_BIN_NAMES = new Set(['hm', 'harness-mgr']);
export const HM_WIN_BIN_NAMES = new Set(['hm', 'hm.cmd', 'hm.ps1', 'harness-mgr', 'harness-mgr.cmd', 'harness-mgr.ps1']);
export const MAX_EEXIST_CAPTURED_LINES = 200;
export const MAX_EEXIST_CAPTURED_BYTES = 32 * 1024;
export const MAX_EEXIST_LINE_BYTES = 2048;

const STRICT_SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]{1,64}))?$/;
const STRICT_ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:T[\d:.+-]+Z?)?$/;
const SEMVER_PRERELEASE_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz.-';
const ISO_DATE_ALPHABET = '0123456789-T:.+Z';
const URL_SAFE_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~:/?#[]@!$&'()*+,;=%";

export function reconstructAscii(raw, alphabet) {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const idx = alphabet.indexOf(raw[i]);
    if (idx === -1) return null;
    out += alphabet[idx];
  }
  return out;
}

export function sanitizeSemver(raw, fallback = null) {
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

export function sanitizeReleaseUrl(raw) {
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

export function sanitizePublishedAt(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 40 || !STRICT_ISO_DATE_RE.test(trimmed)) return null;
  return reconstructAscii(trimmed, ISO_DATE_ALPHABET);
}

export function sanitizeCacheRecord(raw, { requireCheckedAt = false } = {}) {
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

export function sameResolvedPath(a, b) {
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

export function strictSameRealPath(a, b, fsOps = fs) {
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

export function isVersionBelowExpected(actualVersion, expectedVersion) {
  if (!expectedVersion) return false;
  const cmp = compareSemver(actualVersion, expectedVersion);
  return cmp !== null ? cmp < 0 : actualVersion !== expectedVersion;
}

export function isDowngradeTarget(beforeVer, targetVer) {
  if (!targetVer) return false;
  const cmp = compareSemver(beforeVer, targetVer);
  return cmp !== null && cmp > 0;
}

export function stripOptionalMatchingQuotes(raw) {
  const s = String(raw ?? '').trim();
  if (s.length >= 2 && ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"')))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

export function readBoundedRegularTextNoFollow(filePath, maxBytes, fsOps = fs) {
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
