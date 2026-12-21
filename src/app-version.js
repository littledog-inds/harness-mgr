import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

export const MIN_NODE_MAJOR = 26;
const MIN_NODE_MINOR = 0;
export const MIN_NODE_VERSION = `${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0`;

/** @param {string} version Node's process.versions.node or a detected installation version. */
export function supportsNode(version) {
  const match = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})$/.exec(version);
  if (!match) return false;
  const major = Number(match[1]);
  return major > MIN_NODE_MAJOR || (major === MIN_NODE_MAJOR && Number(match[2]) >= MIN_NODE_MINOR);
}
export const HM_GITHUB_REPO = 'littledog-inds/harness-mgr';
export const HM_RELEASES_URL = `https://github.com/${HM_GITHUB_REPO}/releases/latest`;

export const HM_WINGET_ID = 'LittleDogInds.HarnessManager';
export const HM_WINGET_UPGRADE_COMMANDS = Object.freeze([
  'winget source update',
  `winget upgrade --id ${HM_WINGET_ID} --exact`,
]);
export const HM_WINGET_UPGRADE_HINT = 'Run `' + HM_WINGET_UPGRADE_COMMANDS.join('` then `') + '`.';

const STRICT_SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,64})?$/;

/** @type {string | null} */
let cachedAppVersion = null;

/**
 * Return the resolved harness-mgr package/repository root directory.
 *
 * @returns {string}
 */
export function getRepoRoot() {
  return REPO_ROOT;
}

/**
 * Return the cached semver version string from the local `package.json`, falling back to `'0.0.0'`.
 *
 * @returns {string}
 */
export function getAppVersion() {
  if (cachedAppVersion) return cachedAppVersion;
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    const raw = typeof pkg?.version === 'string' ? pkg.version.trim() : '';
    if (STRICT_SEMVER_RE.test(raw)) {
      cachedAppVersion = raw;
      return cachedAppVersion;
    }
  } catch {
    // Fall back to default version when package.json is unreadable or malformed.
  }
  cachedAppVersion = '0.0.0';
  return cachedAppVersion;
}

/**
 * Update the cached app version after an in-place self-update.
 *
 * @param {string | null | undefined} version
 */
export function setCachedAppVersion(version) {
  const raw = typeof version === 'string' ? version.trim() : '';
  if (STRICT_SEMVER_RE.test(raw)) {
    cachedAppVersion = raw;
  } else {
    cachedAppVersion = null;
  }
}

/**
 * Return the minimal standardized outbound User-Agent (`harness-mgr/<version>`)
 * with zero OS, architecture, or Node.js fingerprinting.
 *
 * @param {string | null | undefined} [version]
 * @returns {string}
 */
export function getMinimalUserAgent(version = null) {
  const raw = typeof version === 'string' ? version.trim().replace(/^v/i, '') : '';
  const clean = STRICT_SEMVER_RE.test(raw) ? raw : getAppVersion();
  return `harness-mgr/${clean}`;
}
