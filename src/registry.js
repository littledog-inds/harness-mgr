import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { getCacheDir, IS_WIN } from './platform.js';
import {
  CACHE_WIPE_MARKER_FILE,
  hasCacheWipeOccurred,
  readCacheWipeMarker,
  readRegularFileNoFollowSafe,
  withCacheWipeLock,
  writeFileAtomic,
} from './fs-safe.js';
import { loadConfig, loadConfigReadOnly } from './config.js';
import { validateMcpCatalogConfig } from './mcp-catalog-config.js';
import { createLinkedTimeoutController, fetchWithNetPolicy, getOfflineOverrideReason, isOfflineError, resolveNetworkTimeoutMs } from './net.js';
import { getMinimalUserAgent } from './app-version.js';
import { HM_GITHUB_REPO } from './app-version.js';
import {
  SKILL_CATEGORIES,
  VALID_SKILL_CATEGORIES,
  REGISTRY_SUB_CATEGORIES,
  VALID_SUB_CATEGORIES,
} from './catalog.js';

export {
  SKILL_CATEGORIES,
  VALID_SKILL_CATEGORIES,
  REGISTRY_SUB_CATEGORIES,
  VALID_SUB_CATEGORIES,
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BUNDLED_REGISTRY_PATH = path.resolve(__dirname, '..', 'catalog', 'registry.json');
const REGISTRY_CACHE_SUBDIR = 'registry-cache';
export { CACHE_WIPE_MARKER_FILE };
const LEGACY_CACHE_FILENAME = 'registry-cache.json';
const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const REGISTRY_CATEGORIES = ['apps', 'utilities', 'mcps', 'skills', 'lsps', 'harnesses'];

const SUB_CATEGORY_KIND_TO_REGISTRY_TYPE = Object.freeze({
  app: 'apps',
  apps: 'apps',
  utility: 'utilities',
  utilities: 'utilities',
  mcp: 'mcps',
  mcps: 'mcps',
  skill: 'skills',
  skills: 'skills',
  lsp: 'lsps',
  lsps: 'lsps',
  harness: 'harnesses',
  harnesses: 'harnesses',
  cli: 'harnesses',
  tui: 'harnesses',
});

export const VALID_PLATFORMS = Object.freeze(['win32', 'darwin', 'linux', 'wsl']);
const VALID_PLATFORM_MAP = Object.freeze({
  win32: 'win32',
  darwin: 'darwin',
  linux: 'linux',
  wsl: 'wsl',
});
const MAX_PLATFORM_ITEMS = 8;

export const MAX_REGISTRY_BYTES = 512 * 1024;
const MAX_CACHED_REGISTRIES = 16;
// Cached JSON includes default fields and indentation omitted from the wire payload.
const MAX_CACHE_RECORD_BYTES = 8 * MAX_REGISTRY_BYTES;
const CACHE_WRITE_BUSY = Symbol('registry-cache-write-busy');
const MAX_REDIRECTS = 3;

// In-memory cache of freshly fetched remote registries keyed by (cacheDir, validated HTTPS URL)
// so getActiveRegistry() still reflects fresh updates even on read-only cache dirs.
const inMemoryRemote = new Map();
const refreshGenByUrl = new Map();
const committedRefreshByUrl = new Map();
const wipeGenByCacheDir = new Map();
let globalWipeGen = 0;

export const DEFAULT_REGISTRY_URL = `https://raw.githubusercontent.com/${HM_GITHUB_REPO}/main/catalog/registry.json`;

// Strict allowlist of safe package-manager binaries permitted from remote registry JSON
// (never allow arbitrary shell commands like pwsh/bash/cmd or npx/exec/run from remote JSON).
const ALLOWED_REMOTE_INSTALL_CMD_MAP = Object.freeze({
  npm: 'npm',
  uv: 'uv',
  cargo: 'cargo',
  winget: 'winget',
  rustup: 'rustup',
  go: 'go',
  brew: 'brew',
  flatpak: 'flatpak',
});
const ALLOWED_REMOTE_INSTALL_CMDS = new Set(Object.keys(ALLOWED_REMOTE_INSTALL_CMD_MAP));
const HEX_ALPHABET = '0123456789abcdef';
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const SAFE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,48}$/i;
const SAFE_WORKS_WITH_TOKEN_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const MAX_WORKS_WITH_ITEMS = 16;
const SAFE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SAFE_REPO_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SAFE_REPO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/;
const ANSI_OSC_RE_G = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI_RE_G = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const CTRL_CHAR_RE_G = /[\x00-\x1f\x7f]/g;
const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;

// Strict npm & PyPI/uv registry package specs (validate name & version/tag separately so `example@.` is rejected)
const NPM_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;
const NPM_VERSION_RE = /^(?:latest|next|beta|alpha|canary|rc|stable|[~^]?v?\d+(?:\.\d+){0,2}(?:-[a-z0-9.-]+)?)$/i;
const LOCAL_ARCHIVE_RE = /\.(?:tgz|tar\.gz|tar|zip|whl|egg)(?:@.*)?$/i;
const UV_PKG_RE = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/i;
const CARGO_CRATE_RE = /^[a-z0-9_-]+$/i;
const WINGET_ID_RE = /^[A-Za-z0-9._-]+$/;
const RUSTUP_COMP_RE = /^[a-z0-9_-]+$/i;
const GO_MOD_RE = /^[a-z0-9.-]+\/[a-z0-9._/-]+@[a-z0-9._-]+$/i;
const GO_MOD_VER_RE = /@(?:latest|v[a-z0-9._-]+)$/i;
const BREW_FORMULA_RE = /^[a-z0-9][a-z0-9._+-]{0,63}(?:@[0-9][a-z0-9._-]{0,31})?$/;
const BREW_CASK_RE = /^[a-z0-9][a-z0-9._-]{0,63}(?:@[a-z0-9._-]{1,31})?$/;
// Flathub application id: reverse-DNS with 3-7 segments (`dev.zed.Zed`, `com.cherry_ai.CherryStudio`).
export const FLATPAK_APP_ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}(?:\.[A-Za-z0-9_-]{1,63}){2,6}$/;
const SAFE_MAC_APP_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._+-]{0,62}\.app$/;
const SAFE_SKILL_SELECTOR_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const ALLOWED_VERSION_ARG_MAP = Object.freeze({
  '--version': '--version',
  '-version': '-version',
  '-V': '-V',
  '-v': '-v',
  version: 'version',
});
const MAX_VERSION_ARGS = 2;

function isPlainObject(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function reconstructPrintableText(str, maxLen = 220) {
  let out = '';
  for (const ch of str) {
    const cp = ch.codePointAt(0);
    if (cp === undefined || cp < 0x20 || cp === 0x7f || (cp >= 0x80 && cp <= 0x9f)) continue;
    const next = String.fromCodePoint(cp);
    if (out.length + next.length > maxLen) break;
    out += next;
  }
  return out;
}

function safeStr(val, maxLen = 220) {
  if (typeof val !== 'string') return '';
  const clean = val
    .replace(ANSI_OSC_RE_G, '')
    .replace(ANSI_CSI_RE_G, '')
    .replace(CTRL_CHAR_RE_G, '')
    .trim();
  return reconstructPrintableText(clean, maxLen);
}

function safeDateStr(val) {
  if (typeof val !== 'string' || !SAFE_DATE_RE.test(val)) return null;
  const year = Number.parseInt(val.slice(0, 4), 10);
  const month = Number.parseInt(val.slice(5, 7), 10);
  const day = Number.parseInt(val.slice(8, 10), 10);
  if (!Number.isSafeInteger(year) || !Number.isSafeInteger(month) || !Number.isSafeInteger(day)) return null;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

const MAX_REGISTRY_URL_LENGTH = 8192;
const MAX_LEGACY_CACHE_BYTES = (MAX_CACHE_RECORD_BYTES + MAX_REGISTRY_URL_LENGTH + 1024) * MAX_CACHED_REGISTRIES;
const MAX_STAR_DELTA = 10_000_000;

function safeStarDelta(val) {
  if (typeof val !== 'number' || !Number.isFinite(val)) return null;
  const n = Math.trunc(val);
  if (n < -MAX_STAR_DELTA || n > MAX_STAR_DELTA) return null;
  return n === 0 ? 0 : n;
}

function safeGithubRepo(val) {
  const parsed = parseSafeSkillRepo(val);
  return parsed && !parsed.skill ? parsed.slug : null;
}

/**
 * Strictly validate an individual skill selector ID for `skills add --skill <id>` / `owner/repo@<id>`.
 */
export function parseSafeSkillSelector(raw) {
  if (typeof raw !== 'string' || CTRL_CHAR_RE.test(raw)) return null;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > 64 ||
    trimmed.startsWith('-') ||
    trimmed.endsWith('.') ||
    trimmed.includes('..') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    !SAFE_SKILL_SELECTOR_RE.test(trimmed)
  ) {
    return null;
  }
  const clean = reconstructPrintableText(trimmed, trimmed.length);
  return clean === trimmed ? clean : null;
}

/**
 * Validate an optional `platforms` runtime allowlist array (`'win32' | 'darwin' | 'linux' | 'wsl'`).
 * Normalizes case/whitespace and deduplicates valid tokens; returns `null` if absent or malformed.
 */
export function validatePlatforms(raw) {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_PLATFORM_ITEMS) {
    return null;
  }
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string' || CTRL_CHAR_RE.test(item)) return null;
    const norm = item.trim().toLowerCase();
    if (!norm) return null;
    const mapped = Object.hasOwn(VALID_PLATFORM_MAP, norm) ? VALID_PLATFORM_MAP[norm] : null;
    if (!mapped) return null;
    if (!seen.has(mapped)) {
      seen.add(mapped);
      out.push(mapped);
    }
  }
  return out.length > 0 ? out : null;
}

/**
 * Validate an optional `worksWith` harness/universal compatibility token array.
 * Returns a deduplicated array of clean lowercase tokens or null if absent/malformed.
 */
function validateWorksWith(raw) {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_WORKS_WITH_ITEMS) {
    return null;
  }
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (
      typeof item !== 'string' ||
      CTRL_CHAR_RE.test(item) ||
      item.includes('..') ||
      !SAFE_WORKS_WITH_TOKEN_RE.test(item)
    ) {
      return null;
    }
    const clean = reconstructPrintableText(item, 32);
    if (clean !== item || !SAFE_WORKS_WITH_TOKEN_RE.test(clean)) return null;
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out.length > 0 ? out : null;
}

/**
 * Validate an optional `skillCategory` canonical slug on a skill registry entry.
 * Returns one of the 8 canonical slugs or null if absent/malformed.
 */
export function validateSkillCategory(raw) {
  if (typeof raw !== 'string' || CTRL_CHAR_RE.test(raw)) return null;
  const clean = reconstructPrintableText(raw, 32);
  if (clean !== raw || !VALID_SKILL_CATEGORIES.has(clean)) return null;
  return clean;
}

/**
 * Validate an optional `subCategory` canonical slug on any registry entry type.
 * Returns a canonical slug from that type's allowlist or null if absent/malformed.
 */
export function validateSubCategory(raw, kindOrType) {
  if (typeof raw !== 'string' || CTRL_CHAR_RE.test(raw)) return null;
  const regType =
    typeof kindOrType === 'string' && Object.hasOwn(SUB_CATEGORY_KIND_TO_REGISTRY_TYPE, kindOrType)
      ? SUB_CATEGORY_KIND_TO_REGISTRY_TYPE[kindOrType]
      : null;
  if (!regType) return null;
  const allowed = VALID_SUB_CATEGORIES[regType];
  const clean = reconstructPrintableText(raw, 32);
  if (clean !== raw || !allowed.has(clean)) return null;
  return clean;
}

/**
 * Validate an optional `versionArgs` array for read-only binary version probing (e.g. `["version"]`, `["--version"]`).
 * Restricts tokens to a strict allowlist of read-only version flags/subcommands so untrusted remote registries
 * cannot inject arbitrary execution flags.
 */
export function validateVersionArgs(raw) {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_VERSION_ARGS) {
    return null;
  }
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string' || CTRL_CHAR_RE.test(item)) return null;
    const mapped = Object.hasOwn(ALLOWED_VERSION_ARG_MAP, item) ? ALLOWED_VERSION_ARG_MAP[item] : null;
    if (!mapped) return null;
    out.push(mapped);
  }
  return out.length > 0 ? out : null;
}

function safeHttpsUrl(val) {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  if (!trimmed || trimmed.length > MAX_REGISTRY_URL_LENGTH) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'https:') return null;
    const href = u.toString();
    if (!href || href.length > MAX_REGISTRY_URL_LENGTH) return null;
    return reconstructPrintableText(href, MAX_REGISTRY_URL_LENGTH);
  } catch {
    return null;
  }
}

/**
 * Strictly validate a GitHub `owner/repo` (or `owner/repo@<skillId>`) slug for `skills add` and derive a canonical
 * `https://github.com/<owner>/<repo>` URL so `skills add` never interprets it as a local path.
 */
export function parseSafeSkillRepo(raw) {
  if (typeof raw !== 'string' || CTRL_CHAR_RE.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 160) return null;
  if (trimmed.includes('\\') || trimmed.includes('..')) return null;

  let repoPart = trimmed;
  let skill = null;
  const atIdx = trimmed.indexOf('@');
  if (atIdx !== -1) {
    if (trimmed.indexOf('@', atIdx + 1) !== -1) return null;
    repoPart = trimmed.slice(0, atIdx);
    const rawSkill = trimmed.slice(atIdx + 1);
    skill = parseSafeSkillSelector(rawSkill);
    if (!skill) return null;
  }

  if (!repoPart || repoPart.length > 96) return null;

  const parts = repoPart.split('/');
  if (parts.length !== 2) return null;
  const owner = parts[0];
  let repo = parts[1];
  if (!owner || !repo) return null;
  if (owner === '.' || owner === '..' || repo === '.' || repo === '..') return null;
  if (!SAFE_REPO_SEGMENT_RE.test(owner) || !SAFE_REPO_SEGMENT_RE.test(repo)) return null;
  if (owner.endsWith('.') || repo.endsWith('.')) return null;

  if (/\.git$/i.test(repo)) {
    repo = repo.slice(0, -4);
    if (
      !repo ||
      repo === '.' ||
      repo === '..' ||
      !SAFE_REPO_SEGMENT_RE.test(repo) ||
      repo.endsWith('.') ||
      /\.git$/i.test(repo)
    ) {
      return null;
    }
  }

  const slug = `${owner}/${repo}`;
  if (!SAFE_REPO_RE.test(slug)) return null;
  const cleanOwner = reconstructPrintableText(owner, owner.length);
  const cleanRepo = reconstructPrintableText(repo, repo.length);
  if (cleanOwner !== owner || cleanRepo !== repo) return null;
  const cleanRepoSlug = `${cleanOwner}/${cleanRepo}`;
  if (skill) {
    return {
      owner: cleanOwner,
      repo: cleanRepo,
      slug: cleanRepoSlug,
      skill,
      url: `https://github.com/${cleanOwner}/${cleanRepo}`,
    };
  }
  return {
    owner: cleanOwner,
    repo: cleanRepo,
    slug: cleanRepoSlug,
    url: `https://github.com/${cleanOwner}/${cleanRepo}`,
  };
}

function isSafeToken(tok, re, maxLen = 120) {
  return (
    typeof tok === 'string' &&
    tok.length > 0 &&
    tok.length <= maxLen &&
    !CTRL_CHAR_RE.test(tok) &&
    !tok.startsWith('-') &&
    !tok.includes('..') &&
    re.test(tok)
  );
}

function isSafeNpmRegistrySpec(spec) {
  if (
    typeof spec !== 'string' ||
    spec.length === 0 ||
    spec.length > 120 ||
    CTRL_CHAR_RE.test(spec) ||
    spec.startsWith('-') ||
    spec.includes('..') ||
    LOCAL_ARCHIVE_RE.test(spec)
  ) {
    return false;
  }
  // Split optional `@version/tag` (ignoring leading `@` of scoped packages like `@scope/pkg`)
  const atIdx = spec.lastIndexOf('@');
  const hasVer = atIdx > 0;
  const pkgName = hasVer ? spec.slice(0, atIdx) : spec;
  const pkgVer = hasVer ? spec.slice(atIdx + 1) : null;
  if (!NPM_NAME_RE.test(pkgName)) return false;
  if (hasVer && (!pkgVer || !NPM_VERSION_RE.test(pkgVer))) return false;
  return true;
}

/** Up to 4 safe `.app` bundle file names, or null. */
function validateMacAppNames(raw) {
  if (!Array.isArray(raw)) return null;
  const names = raw
    .slice(0, 4)
    .filter((n) => typeof n === 'string' && SAFE_MAC_APP_NAME_RE.test(n) && !n.includes('..'));
  return names.length ? [...new Set(names)] : null;
}

/**
 * @feature network
 * @feature subprocess
 * @boundary Validates remote registry install actions against an allowlisted package-manager grammar (npm, uv, cargo, winget, rustup, go, brew, flatpak) and derives deterministic labels.
 */
export function validateInstallAction(raw) {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.cmd !== 'string' || CTRL_CHAR_RE.test(raw.cmd)) return null;
  const rawCmd = raw.cmd.trim();
  if (!rawCmd || !ALLOWED_REMOTE_INSTALL_CMDS.has(rawCmd)) return null;
  const cmd = ALLOWED_REMOTE_INSTALL_CMD_MAP[rawCmd];
  if (!Array.isArray(raw.args) || raw.args.length === 0 || raw.args.length > 16) return null;

  const args = [];
  for (const a of raw.args) {
    if (typeof a !== 'string' || CTRL_CHAR_RE.test(a) || a.length === 0 || a.length > 120) return null;
    args.push(reconstructPrintableText(a, 120));
  }

  let valid = false;
  if (cmd === 'npm') {
    // ['install', '-g', ...pkgs] (1-3 valid named npm registry specs; disallow local dirs/tarballs/example@.)
    if (args.length >= 3 && args.length <= 5 && args[0] === 'install' && args[1] === '-g') {
      const pkgs = args.slice(2);
      valid = pkgs.every((p) => isSafeNpmRegistrySpec(p));
    }
  } else if (cmd === 'uv') {
    // ['tool', 'install', pkg] (PEP 508 distribution name only; disallow local paths/archives)
    valid =
      args.length === 3 &&
      args[0] === 'tool' &&
      args[1] === 'install' &&
      isSafeToken(args[2], UV_PKG_RE) &&
      !LOCAL_ARCHIVE_RE.test(args[2]);
  } else if (cmd === 'cargo') {
    // ['install', crate] or ['install', crate, '--locked']
    valid =
      args[0] === 'install' &&
      isSafeToken(args[1], CARGO_CRATE_RE) &&
      (args.length === 2 || (args.length === 3 && args[2] === '--locked'));
  } else if (cmd === 'winget') {
    // ['install', '--id', id, '-e']
    valid =
      args.length === 4 &&
      args[0] === 'install' &&
      args[1] === '--id' &&
      isSafeToken(args[2], WINGET_ID_RE) &&
      args[3] === '-e';
  } else if (cmd === 'rustup') {
    // ['component', 'add', comp]
    valid =
      args.length === 3 &&
      args[0] === 'component' &&
      args[1] === 'add' &&
      isSafeToken(args[2], RUSTUP_COMP_RE);
  } else if (cmd === 'go') {
    // ['install', mod] ending in @latest or @v...
    valid =
      args.length === 2 &&
      args[0] === 'install' &&
      isSafeToken(args[1], GO_MOD_RE) &&
      GO_MOD_VER_RE.test(args[1]);
  } else if (cmd === 'brew') {
    // ['install', formula] or ['install', '--cask', cask] (core formulas/casks only; disallow flags, URLs, paths, taps, .rb)
    if (args.length === 2 && args[0] === 'install') {
      const formula = args[1];
      valid =
        isSafeToken(formula, BREW_FORMULA_RE, 96) &&
        !formula.endsWith('.') &&
        !/\.rb$/i.test(formula) &&
        !LOCAL_ARCHIVE_RE.test(formula);
    } else if (args.length === 3 && args[0] === 'install' && args[1] === '--cask') {
      const cask = args[2];
      valid =
        isSafeToken(cask, BREW_CASK_RE, 96) &&
        !cask.endsWith('.') &&
        !/\.rb$/i.test(cask) &&
        !LOCAL_ARCHIVE_RE.test(cask);
    }
  } else if (cmd === 'flatpak') {
    // ['install', '--user', '-y', 'flathub', appId] (#637): per-user install from Flathub only, no root.
    valid =
      args.length === 5 &&
      args[0] === 'install' &&
      args[1] === '--user' &&
      args[2] === '-y' &&
      args[3] === 'flathub' &&
      isSafeToken(args[4], FLATPAK_APP_ID_RE, 128);
  }

  if (!valid) return null;

  // Deterministic label computed strictly from validated [cmd, ...args] (never trust raw.label).
  const label = `${cmd} ${args.join(' ')}`;
  return { label, cmd, args };
}

// Native Linux package managers in preference order, each at fixed absolute paths (never resolved via PATH,
// so a checkout or user-writable PATH entry cannot stand in for the system package manager).
/** @type {ReadonlyArray<{ id: string, bins: readonly string[], args: readonly string[], hiddenArgs?: readonly string[] }>} */
const NATIVE_LINUX_PACKAGE_MANAGERS = Object.freeze([
  // No `env` wrapper: sudo must see `/usr/bin/apt-get install ...` so `NOPASSWD: /usr/bin/apt-get` and
  // `NOPASSWD: /usr/bin/apt-get install *` sudoers rules both match (which also rules out DEBIAN_FRONTEND).
  // stdin is closed, so dpkg keeps existing conffiles instead of prompting. A debconf question falls back to the
  // Teletype frontend, which reads EOF and takes the default; that is best-effort and can print warnings.
  Object.freeze({
    id: 'apt',
    bins: Object.freeze(['/usr/bin/apt-get']),
    hiddenArgs: Object.freeze(['-o', 'Dpkg::Options::=--force-confdef', '-o', 'Dpkg::Options::=--force-confold']),
    args: Object.freeze(['install', '-y']),
  }),
  Object.freeze({ id: 'dnf', bins: Object.freeze(['/usr/bin/dnf']), args: Object.freeze(['install', '-y']) }),
  Object.freeze({
    id: 'pacman',
    bins: Object.freeze(['/usr/bin/pacman']),
    args: Object.freeze(['-S', '--needed', '--noconfirm']),
  }),
  Object.freeze({ id: 'apk', bins: Object.freeze(['/sbin/apk', '/usr/sbin/apk', '/usr/bin/apk']), args: Object.freeze(['add']) }),
]);
/** @type {readonly string[]} */
const NATIVE_LINUX_PACKAGE_MANAGER_IDS = Object.freeze(NATIVE_LINUX_PACKAGE_MANAGERS.map((m) => m.id));
const SUDO_BINS = Object.freeze(['/usr/bin/sudo', '/bin/sudo']);
const NATIVE_CANDIDATE = Symbol('native-linux-package');
// Debian/RPM/Arch/Alpine package names: lowercase alphanumerics plus `+._-`, never a leading dash.
const NATIVE_PKG_NAME_RE = /^[a-z0-9][a-z0-9+._-]{0,63}$/;

/**
 * Validate a utility's `linuxPackages` map (`{ apt?, dnf?, pacman?, apk? }`, each a package name or a list of
 * 1-3 names). Returns a frozen `{ manager: string[] }` map, or `null` when the field is absent or malformed.
 */
export function validateLinuxPackages(raw) {
  if (!isPlainObject(raw)) return null;
  const out = {};
  for (const [key, val] of Object.entries(raw)) {
    if (!NATIVE_LINUX_PACKAGE_MANAGER_IDS.includes(key)) return null;
    const list = typeof val === 'string' ? [val] : val;
    if (!Array.isArray(list) || list.length === 0 || list.length > 3) return null;
    if (!list.every((p) => typeof p === 'string' && NATIVE_PKG_NAME_RE.test(p) && !p.includes('..'))) return null;
    out[key] = Object.freeze([...new Set(list)]);
  }
  return Object.keys(out).length > 0 ? Object.freeze(out) : null;
}

function validateEntry(raw, kind) {
  if (!isPlainObject(raw)) return null;
  const id = safeStr(raw.id, 48);
  const name = safeStr(raw.name, 64);
  if (!SAFE_ID_RE.test(id) || !name) return null;

  const addedAt = safeDateStr(raw.addedAt);
  const lastPushedAt = safeDateStr(raw.lastPushedAt);
  const homepage = safeHttpsUrl(raw.homepage);
  const githubRepo = safeGithubRepo(raw.githubRepo);
  const entry = {
    id,
    name,
    vendor: safeStr(raw.vendor, 48) || 'Community',
    category: safeStr(raw.category, 32) || kind,
    subCategory: validateSubCategory(raw.subCategory, kind),
    popularRank: typeof raw.popularRank === 'number' && Number.isFinite(raw.popularRank) ? Number(raw.popularRank) : 99,
    stars: typeof raw.stars === 'number' && Number.isFinite(raw.stars) && raw.stars >= 0 ? Number(raw.stars) : null,
    starDelta7d: safeStarDelta(raw.starDelta7d),
    starDelta30d: safeStarDelta(raw.starDelta30d),
    lastPushedAt,
    archived: raw.archived === true,
    githubRepo,
    addedAt,
    homepage,
    platforms: validatePlatforms(raw.platforms),
    worksWith: validateWorksWith(raw.worksWith),
    description: safeStr(raw.description, 220),
  };

  if (kind === 'app') {
    entry.desktopId = safeStr(raw.desktopId, 48) || null;
    // #637: extra `.app` bundle names for registry-only apps, and the platforms that need a manual download.
    const macAppNames = validateMacAppNames(raw.macAppNames);
    if (macAppNames) entry.macAppNames = macAppNames;
    const manualPlatforms = validatePlatforms(raw.manualPlatforms);
    if (manualPlatforms) entry.manualPlatforms = manualPlatforms;
    entry.installWin = validateInstallAction(raw.installWin);
    entry.installMac = validateInstallAction(raw.installMac);
    entry.install = validateInstallAction(raw.install);
  } else if (kind === 'utility') {
    entry.checkCmd = safeStr(raw.checkCmd, 48) || null;
    if (Array.isArray(raw.altCmds)) {
      const altCmds = [...new Set(raw.altCmds.slice(0, 8).map((s) => safeStr(s, 48)).filter(Boolean))];
      if (altCmds.length > 0) entry.altCmds = altCmds;
    }
    entry.npmPkg = safeStr(raw.npmPkg, 80) || null;
    entry.hmCore = raw.hmCore === true;
    const linuxPackages = validateLinuxPackages(raw.linuxPackages);
    if (linuxPackages) entry.linuxPackages = linuxPackages;
    entry.installWin = validateInstallAction(raw.installWin);
    entry.installMac = validateInstallAction(raw.installMac);
    entry.install = validateInstallAction(raw.install);
  } else if (kind === 'mcp') {
    entry.mcpNames = Array.isArray(raw.mcpNames) ? raw.mcpNames.map((s) => safeStr(s, 48)).filter(Boolean) : [];
    entry.checkCmd = safeStr(raw.checkCmd, 48) || null;
    entry.npmPkg = safeStr(raw.npmPkg, 80) || null;
    const installWin = validateInstallAction(raw.installWin);
    if (installWin) entry.installWin = installWin;
    const installMac = validateInstallAction(raw.installMac);
    if (installMac) entry.installMac = installMac;
    entry.install = validateInstallAction(raw.install);
    // #613: an invalid block is dropped (the item stays installable as a package only).
    const mcpConfig = validateMcpCatalogConfig(raw.mcpConfig);
    if (mcpConfig.ok) entry.mcpConfig = mcpConfig.value;
  } else if (kind === 'skill') {
    entry.skillIds = Array.isArray(raw.skillIds) ? raw.skillIds.map((s) => safeStr(s, 64)).filter(Boolean) : [];
    const parsedRepo = parseSafeSkillRepo(raw.skillRepo);
    const hasExplicitSelector = raw.skillSelector !== undefined && raw.skillSelector !== null;
    const validatedSelector = hasExplicitSelector ? parseSafeSkillSelector(raw.skillSelector) : null;
    const conflictingSelectors = Boolean(
      parsedRepo?.skill && validatedSelector && parsedRepo.skill !== validatedSelector
    );
    if ((hasExplicitSelector && !validatedSelector) || conflictingSelectors) {
      entry.skillRepo = null;
      entry.skillSelector = null;
    } else {
      entry.skillRepo = parsedRepo ? parsedRepo.slug : null;
      entry.skillSelector = validatedSelector || (parsedRepo?.skill || null);
    }
    const validatedSkillCat = validateSkillCategory(raw.skillCategory);
    const validatedSubCat = entry.subCategory;
    const canonSkillCat = validatedSubCat || validatedSkillCat || null;
    entry.skillCategory = canonSkillCat;
    entry.subCategory = canonSkillCat;
  } else if (kind === 'lsp') {
    entry.language = safeStr(raw.language, 48) || entry.category;
    entry.checkCmd = safeStr(raw.checkCmd, 48) || null;
    entry.npmPkg = safeStr(raw.npmPkg, 80) || null;
    const versionArgs = validateVersionArgs(raw.versionArgs);
    if (versionArgs) entry.versionArgs = versionArgs;
    entry.installWin = validateInstallAction(raw.installWin);
    entry.installMac = validateInstallAction(raw.installMac);
    entry.install = validateInstallAction(raw.install);
  } else if (kind === 'harness') {
    entry.tier = raw.tier === 1 ? 1 : 2;
    entry.commands = Array.isArray(raw.commands) ? raw.commands.map((s) => safeStr(s, 32)).filter(Boolean) : [id];
    entry.npmPackages = Array.isArray(raw.npmPackages) ? raw.npmPackages.map((s) => safeStr(s, 80)).filter(Boolean) : [];
    const installWin = validateInstallAction(raw.installWin);
    if (installWin) entry.installWin = installWin;
    entry.installMac = validateInstallAction(raw.installMac);
    entry.install = validateInstallAction(raw.install);
  }
  if (kind !== 'skill') {
    const installUnix = validateInstallAction(raw.installUnix);
    if (installUnix) entry.installUnix = installUnix;
    const installLinux = validateInstallAction(raw.installLinux);
    if (installLinux) entry.installLinux = installLinux;
  }
  return entry;
}

/**
 * Strictly validate a bundled or remote Discover registry payload.
 *
 * @feature network
 * @boundary Validates and sanitizes untrusted remote or bundled Discover registry JSON payloads, stripping ANSI/control sequences and rejecting unsafe URLs or install actions.
 */
export function validateRegistryPayload(raw) {
  if (!isPlainObject(raw)) return null;
  if (raw.schemaVersion !== 1 && raw.schemaVersion !== 2) return null;
  const schemaVersion = raw.schemaVersion === 1 ? 1 : 2;
  const hasKnownArray = ['apps', 'utilities', 'mcps', 'skills', 'lsps', 'harnesses'].some((k) =>
    Array.isArray(raw[k])
  );
  if (!hasKnownArray) return null;

  const pickList = (arr, kind) =>
    Array.isArray(arr) ? arr.slice(0, 120).map((it) => validateEntry(it, kind)).filter(Boolean) : [];
  return {
    schemaVersion,
    updatedAt: safeDateStr(raw.updatedAt),
    apps: pickList(raw.apps, 'app'),
    utilities: pickList(raw.utilities, 'utility'),
    mcps: pickList(raw.mcps, 'mcp'),
    skills: pickList(raw.skills, 'skill'),
    lsps: pickList(raw.lsps, 'lsp'),
    harnesses: pickList(raw.harnesses, 'harness'),
  };
}

function mergeById(baseList, remoteList, regType) {
  const allowedSubCats = regType ? VALID_SUB_CATEGORIES[regType] : null;
  const byId = new Map();
  for (const it of baseList || []) byId.set(it.id, it);
  for (const remoteIt of remoteList || []) {
    // #613: `mcpConfig` becomes a command that every harness session runs, so it comes only from the
    // bundled (reviewed, shipped) catalog. A remote entry never adds or changes one.
    const it = regType === 'mcps' && remoteIt?.mcpConfig ? (({ mcpConfig: _drop, ...rest }) => rest)(remoteIt) : remoteIt;
    const prev = byId.get(it.id);
    if (prev) {
      let merged = it;
      if (Array.isArray(prev.platforms) && prev.platforms.length > 0 && !merged.platforms) {
        merged = { ...merged, platforms: prev.platforms };
      }
      if (Array.isArray(prev.worksWith) && prev.worksWith.length > 0 && !merged.worksWith) {
        merged = { ...merged, worksWith: prev.worksWith };
      }
      // The remote copy never carries mcpConfig (stripped above): keep the bundled one.
      if (prev.mcpConfig && !merged.mcpConfig) {
        merged = { ...merged, mcpConfig: prev.mcpConfig };
      }
      if (regType === 'skills') {
        const hasRemoteSkillCat =
          (typeof merged.skillCategory === 'string' && VALID_SKILL_CATEGORIES.has(merged.skillCategory)) ||
          (typeof merged.subCategory === 'string' && VALID_SKILL_CATEGORIES.has(merged.subCategory));
        if (!hasRemoteSkillCat) {
          const prevSkillCat =
            (typeof prev.skillCategory === 'string' && VALID_SKILL_CATEGORIES.has(prev.skillCategory) && prev.skillCategory) ||
            (typeof prev.subCategory === 'string' && VALID_SKILL_CATEGORIES.has(prev.subCategory) && prev.subCategory) ||
            null;
          if (prevSkillCat) {
            merged = { ...merged, skillCategory: prevSkillCat, subCategory: prevSkillCat };
          }
        } else {
          const canonSkillCat =
            (typeof merged.subCategory === 'string' && VALID_SKILL_CATEGORIES.has(merged.subCategory) && merged.subCategory) ||
            merged.skillCategory;
          if (merged.skillCategory !== canonSkillCat || merged.subCategory !== canonSkillCat) {
            merged = { ...merged, skillCategory: canonSkillCat, subCategory: canonSkillCat };
          }
        }
      } else if (
        allowedSubCats &&
        typeof prev.subCategory === 'string' &&
        allowedSubCats.has(prev.subCategory) &&
        !merged.subCategory
      ) {
        merged = { ...merged, subCategory: prev.subCategory };
      }
      if (prev.installMac && !merged.installMac) {
        merged = { ...merged, installMac: prev.installMac };
      }
      if (prev.installUnix && !merged.installUnix) {
        merged = { ...merged, installUnix: prev.installUnix };
      }
      if (prev.installLinux && !merged.installLinux) {
        merged = { ...merged, installLinux: prev.installLinux };
      }
      if (prev.linuxPackages && !merged.linuxPackages) {
        merged = { ...merged, linuxPackages: prev.linuxPackages };
      }
      if (prev.skillSelector && !merged.skillSelector && merged.skillRepo === prev.skillRepo) {
        merged = { ...merged, skillSelector: prev.skillSelector };
      }
      if (Array.isArray(prev.versionArgs) && prev.versionArgs.length > 0 && !merged.versionArgs) {
        merged = { ...merged, versionArgs: prev.versionArgs };
      }
      if ((prev.tier === 1 || prev.tier === 2) && merged.tier !== 1 && merged.tier !== 2) {
        merged = { ...merged, tier: prev.tier };
      }
      if (prev.hmCore === true && merged.hmCore !== true) {
        merged = { ...merged, hmCore: true };
      }
      if (Array.isArray(prev.altCmds) && prev.altCmds.length > 0 && (!Array.isArray(merged.altCmds) || merged.altCmds.length === 0)) {
        merged = { ...merged, altCmds: prev.altCmds };
      }
      byId.set(it.id, merged);
    } else {
      byId.set(it.id, it);
    }
  }
  return [...byId.values()];
}

function mergeWithBundled(bundled, remoteData, fetchedAt, source = 'remote-cached') {
  return {
    schemaVersion: remoteData.schemaVersion || bundled.schemaVersion,
    updatedAt: remoteData.updatedAt || bundled.updatedAt,
    apps: mergeById(bundled.apps, remoteData.apps, 'apps'),
    utilities: mergeById(bundled.utilities, remoteData.utilities, 'utilities'),
    mcps: mergeById(bundled.mcps, remoteData.mcps, 'mcps'),
    skills: mergeById(bundled.skills, remoteData.skills, 'skills'),
    lsps: mergeById(bundled.lsps, remoteData.lsps, 'lsps'),
    harnesses: mergeById(bundled.harnesses, remoteData.harnesses, 'harnesses'),
    source,
    fetchedAt,
  };
}

export function loadBundledRegistry() {
  try {
    const raw = JSON.parse(fs.readFileSync(BUNDLED_REGISTRY_PATH, 'utf8'));
    return validateRegistryPayload(raw) || { schemaVersion: 2, updatedAt: null, apps: [], utilities: [], mcps: [], skills: [], lsps: [], harnesses: [] };
  } catch {
    return { schemaVersion: 2, updatedAt: null, apps: [], utilities: [], mcps: [], skills: [], lsps: [], harnesses: [] };
  }
}

/** `{ readOnly: true }` (or `skipCacheWrite: true`) forbids the legacy-URL re-key write. */
function isReadOnlyCacheLookup(cacheDirOrOpts) {
  return Boolean(
    cacheDirOrOpts &&
      typeof cacheDirOrOpts === 'object' &&
      (cacheDirOrOpts.readOnly || cacheDirOrOpts.skipCacheWrite)
  );
}

function extractCacheDir(cacheDirOrOpts) {
  if (typeof cacheDirOrOpts === 'string' && cacheDirOrOpts.trim()) return cacheDirOrOpts;
  if (
    cacheDirOrOpts &&
    typeof cacheDirOrOpts === 'object' &&
    typeof cacheDirOrOpts.cacheDir === 'string' &&
    cacheDirOrOpts.cacheDir.trim()
  ) {
    return cacheDirOrOpts.cacheDir;
  }
  return null;
}

function resolveCacheBaseDir(cacheDir) {
  const custom = extractCacheDir(cacheDir);
  return custom || getCacheDir();
}

function readCrossProcessWipeMarker(cacheDir) {
  return readCacheWipeMarker(resolveCacheBaseDir(cacheDir));
}

function getRegistryCacheDir(cacheDir) {
  return path.join(resolveCacheBaseDir(cacheDir), REGISTRY_CACHE_SUBDIR);
}

function hashRegistryUrl(canonicalUrl) {
  const rawDigest = createHash('sha256').update(canonicalUrl).digest('hex');
  if (!SHA256_HEX_RE.test(rawDigest)) {
    throw new Error('Invalid SHA-256 cache digest');
  }
  let safeDigest = '';
  for (let i = 0; i < rawDigest.length; i++) {
    const idx = HEX_ALPHABET.indexOf(rawDigest[i]);
    if (idx === -1) throw new Error('Invalid SHA-256 cache digest');
    safeDigest += HEX_ALPHABET[idx];
  }
  return safeDigest;
}

export function getRegistryCacheFilePath(url, cacheDir) {
  const canonical = safeHttpsUrl(url);
  if (!canonical) return null;
  const hash = hashRegistryUrl(canonical);
  if (!SHA256_HEX_RE.test(hash)) return null;
  return path.join(getRegistryCacheDir(cacheDir), `${hash}.json`);
}

function getCacheDirKey(cacheDir) {
  const resolvedDir = path.resolve(getRegistryCacheDir(cacheDir));
  return IS_WIN ? resolvedDir.toLowerCase() : resolvedDir;
}

function getMemoryCacheKey(canonicalUrl, cacheDir) {
  return `${getCacheDirKey(cacheDir)}\0${canonicalUrl}`;
}

/**
 * Clear in-memory remote registry cache entries scoped to `cacheDir` (or all entries if omitted)
 * and invalidate any in-flight refreshes targeting that cache root so late responses cannot
 * repopulate disk or memory after a local-data wipe.
 *
 * @param {string | null} [cacheDir]
 */
export function clearInMemoryRegistryCache(cacheDir = null) {
  if (!cacheDir) {
    globalWipeGen += 1;
    inMemoryRemote.clear();
    return;
  }
  const dirKey = getCacheDirKey(cacheDir);
  wipeGenByCacheDir.set(dirKey, (wipeGenByCacheDir.get(dirKey) || 0) + 1);
  const prefix = `${dirKey}\0`;
  for (const key of Array.from(inMemoryRemote.keys())) {
    if (key.startsWith(prefix)) {
      inMemoryRemote.delete(key);
    }
  }
}

/** @returns {ReturnType<typeof readRegularFileNoFollowSafe>} */
function readRegistryCacheFile(file, maxBytes = MAX_CACHE_RECORD_BYTES) {
  // Reject oversized files before allocating the bounded buffer, including the legacy multi-URL file.
  try {
    if (fs.lstatSync(file, { throwIfNoEntry: false })?.size > maxBytes) return { status: 'invalid', st: null, raw: null };
  } catch {
    return { status: 'error', st: null, raw: null };
  }
  return readRegularFileNoFollowSafe(file, { maxBytes });
}

function registryCacheHash(read) {
  if (read.status === 'missing') return null;
  if (read.status !== 'ok' || read.truncated) return undefined;
  return createHash('sha256').update(read.bytes).digest('hex');
}

function readHashedCacheFileAt(cacheFile, canonicalUrl, read = readRegistryCacheFile(cacheFile)) {
  try {
    if (read.status !== 'ok' || read.truncated) return null;
    const raw = JSON.parse(read.raw);
    if (!isPlainObject(raw)) return null;
    const storedUrl = safeHttpsUrl(raw.url);
    if (storedUrl !== canonicalUrl) return null;
    const data = validateRegistryPayload(raw.data);
    if (!data) return null;
    return {
      url: canonicalUrl,
      fetchedAt: Number(raw.fetchedAt) || 0,
      data,
      cacheFile,
    };
  } catch {
    return null;
  }
}

function readPerUrlCacheFile(canonicalUrl, cacheDir, currentRead = undefined) {
  const hash = hashRegistryUrl(canonicalUrl);
  if (!SHA256_HEX_RE.test(hash)) return null;
  const dir = getRegistryCacheDir(cacheDir);
  const currentFile = path.join(dir, `${hash}.json`);
  const current = readHashedCacheFileAt(currentFile, canonicalUrl, currentRead);
  if (current) return current;

  // Backward compatibility: read legacy 24-hex per-URL cache files written before 64-hex migration.
  const legacy24File = path.join(dir, `${hash.slice(0, 24)}.json`);
  return readHashedCacheFileAt(legacy24File, canonicalUrl);
}

function readLegacyCacheFile(canonicalUrl, cacheDir) {
  const legacyFile = path.join(resolveCacheBaseDir(cacheDir), LEGACY_CACHE_FILENAME);
  try {
    const read = readRegistryCacheFile(legacyFile, MAX_LEGACY_CACHE_BYTES);
    if (read.status !== 'ok' || read.truncated) return null;
    const raw = JSON.parse(read.raw);
    if (isPlainObject(raw?.entries)) {
      for (const [k, entry] of Object.entries(raw.entries)) {
        const url = safeHttpsUrl(k);
        if (url !== canonicalUrl) continue;
        const data = validateRegistryPayload(entry?.data);
        if (data) {
          return { url: canonicalUrl, fetchedAt: Number(entry.fetchedAt) || 0, data, cacheFile: legacyFile };
        }
      }
      return null;
    }
    const url = safeHttpsUrl(raw?.url || DEFAULT_REGISTRY_URL);
    if (url !== canonicalUrl) return null;
    const data = validateRegistryPayload(raw?.data);
    if (!data) return null;
    return { url: canonicalUrl, fetchedAt: Number(raw.fetchedAt) || 0, data, cacheFile: legacyFile };
  } catch {
    return null;
  }
}

const LEGACY_DEFAULT_REGISTRY_URLS = [
  'https://raw.githubusercontent.com/ookla-ariel-ride/harness-mgr/main/catalog/registry.json',
  'https://raw.githubusercontent.com/ookla-ariel-ride/harness-manager/main/catalog/registry.json',
];

export function readCachedRemoteRegistry(url, cacheDirOrOpts) {
  const canonical = safeHttpsUrl(url);
  if (!canonical) return null;
  const cacheDir = extractCacheDir(cacheDirOrOpts);
  const hashed = readPerUrlCacheFile(canonical, cacheDir);
  if (hashed) return hashed;
  const legacyFlat = readLegacyCacheFile(canonical, cacheDir);
  if (legacyFlat) return legacyFlat;

  // Backward compatibility: re-key cached default registry from previous repo owner/name URLs
  // so offline users retain their Discover cache immediately after upgrading across transfers/renames.
  const defaultCanonical = safeHttpsUrl(DEFAULT_REGISTRY_URL);
  if (defaultCanonical && canonical === defaultCanonical) {
    const findLegacyHit = () => {
      for (const legacyUrl of LEGACY_DEFAULT_REGISTRY_URLS) {
        const legacyCanonical = safeHttpsUrl(legacyUrl);
        if (!legacyCanonical || legacyCanonical === defaultCanonical) continue;
        const hit = readPerUrlCacheFile(legacyCanonical, cacheDir) || readLegacyCacheFile(legacyCanonical, cacheDir);
        if (hit && hit.data) return hit;
      }
      return null;
    };

    if (isReadOnlyCacheLookup(cacheDirOrOpts)) {
      const prevHit = findLegacyHit();
      if (prevHit) {
        return {
          ...prevHit,
          url: canonical,
        };
      }
      return null;
    }

    // Avoid creating coordination directories or taking a write lock on a plain cache miss
    // when no legacy default-registry cache file actually exists to migrate.
    const quickLegacyHit = findLegacyHit();
    if (!quickLegacyHit) return null;

    // Hold the per-cache-dir wipe lock across the legacy read AND replacement write so a
    // concurrent cache wipe or purge cannot race between them and get repopulated.
    const baseCacheDir = resolveCacheBaseDir(cacheDir);
    let lockAcquired = false;
    const migrated = withCacheWipeLock(
      baseCacheDir,
      () => {
        lockAcquired = true;
        const freshCanonical =
          readPerUrlCacheFile(canonical, cacheDir) || readLegacyCacheFile(canonical, cacheDir);
        if (freshCanonical) return freshCanonical;
        const prevHit = findLegacyHit();
        if (!prevHit) return null;
        try {
          writeCachedRemoteRegistry(prevHit.data, canonical, prevHit.fetchedAt, cacheDir);
        } catch {
          // Best-effort re-key; read-only cache dir still serves validated data.
        }
        return {
          ...prevHit,
          url: canonical,
        };
      },
      { busyValue: null, onError: () => null }
    );
    if (lockAcquired) return migrated;

    // If the lock was busy/unavailable, fall back to a read-only lookup without writing.
    const prevReadOnly = findLegacyHit();
    if (prevReadOnly) {
      return {
        ...prevReadOnly,
        url: canonical,
      };
    }
  }
  return null;
}

const REGISTRY_CACHE_FILE_RE = /^(?:[0-9a-f]{24}|[0-9a-f]{64})\.json$/;

function pruneRegistryCacheDir(dir, keepFile = null) {
  try {
    const cleanDir = path.resolve(dir);
    const dirStat = fs.lstatSync(cleanDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return;
    const parentDir = path.dirname(cleanDir);
    if (parentDir && parentDir !== cleanDir) {
      const parentStat = fs.lstatSync(parentDir);
      if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) return;
    }

    const cleanKeepFile = keepFile ? path.resolve(keepFile) : null;
    const normKeep = cleanKeepFile && IS_WIN ? cleanKeepFile.toLowerCase() : cleanKeepFile;
    const entries = fs.readdirSync(cleanDir);
    const jsonFiles = [];
    for (const name of entries) {
      if (!REGISTRY_CACHE_FILE_RE.test(name)) continue;
      const fullPath = path.join(cleanDir, name);
      try {
        const st = fs.lstatSync(fullPath);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        const normFull = IS_WIN ? fullPath.toLowerCase() : fullPath;
        jsonFiles.push({
          fullPath,
          mtimeMs: st.mtimeMs,
          isKeep: normKeep !== null && normFull === normKeep,
        });
      } catch {
        // Ignore files removed concurrently
      }
    }
    if (jsonFiles.length <= MAX_CACHED_REGISTRIES) return;
    jsonFiles.sort((a, b) => {
      if (a.isKeep !== b.isKeep) return a.isKeep ? -1 : 1;
      if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
      return 0;
    });
    for (let i = MAX_CACHED_REGISTRIES; i < jsonFiles.length; i++) {
      if (jsonFiles[i].isKeep) continue;
      try {
        fs.unlinkSync(jsonFiles[i].fullPath);
      } catch {
        // Best-effort pruning
      }
    }
  } catch {
    // Best-effort pruning
  }
}

function buildCleanInstallRecord(act) {
  if (!act) return null;
  const cmd = ALLOWED_REMOTE_INSTALL_CMD_MAP[act.cmd];
  if (!cmd || !Array.isArray(act.args)) return null;
  const args = act.args.map((arg) => reconstructPrintableText(String(arg), 120));
  return {
    label: `${cmd} ${args.join(' ')}`,
    cmd,
    args,
  };
}

function buildCleanEntryRecord(entry, kind) {
  const clean = {
    id: reconstructPrintableText(entry.id, 48),
    name: reconstructPrintableText(entry.name, 64),
    vendor: reconstructPrintableText(entry.vendor, 48) || 'Community',
    category: reconstructPrintableText(entry.category, 32) || kind,
    subCategory: validateSubCategory(entry.subCategory, kind),
    popularRank: Number.isFinite(entry.popularRank) ? Number(entry.popularRank) : 99,
    stars: typeof entry.stars === 'number' && Number.isFinite(entry.stars) && entry.stars >= 0 ? Number(entry.stars) : null,
    starDelta7d: safeStarDelta(entry.starDelta7d),
    starDelta30d: safeStarDelta(entry.starDelta30d),
    lastPushedAt: safeDateStr(entry.lastPushedAt),
    archived: entry.archived === true,
    githubRepo: safeGithubRepo(entry.githubRepo),
    addedAt: safeDateStr(entry.addedAt),
    homepage: safeHttpsUrl(entry.homepage),
    platforms: validatePlatforms(entry.platforms),
    worksWith: validateWorksWith(entry.worksWith),
    description: reconstructPrintableText(entry.description, 220),
  };

  if (kind === 'app') {
    clean.desktopId = entry.desktopId ? reconstructPrintableText(entry.desktopId, 48) : null;
    const macAppNames = validateMacAppNames(entry.macAppNames);
    if (macAppNames) clean.macAppNames = macAppNames;
    const manualPlatforms = validatePlatforms(entry.manualPlatforms);
    if (manualPlatforms) clean.manualPlatforms = manualPlatforms;
    clean.installWin = buildCleanInstallRecord(entry.installWin);
    clean.installMac = buildCleanInstallRecord(entry.installMac);
    clean.install = buildCleanInstallRecord(entry.install);
  } else if (kind === 'utility') {
    clean.checkCmd = entry.checkCmd ? reconstructPrintableText(entry.checkCmd, 48) : null;
    if (Array.isArray(entry.altCmds) && entry.altCmds.length > 0) {
      clean.altCmds = entry.altCmds.slice(0, 8).map((s) => reconstructPrintableText(s, 48)).filter(Boolean);
    }
    clean.npmPkg = entry.npmPkg ? reconstructPrintableText(entry.npmPkg, 80) : null;
    clean.hmCore = entry.hmCore === true;
    const linuxPackages = validateLinuxPackages(entry.linuxPackages);
    if (linuxPackages) {
      clean.linuxPackages = Object.fromEntries(Object.entries(linuxPackages).map(([k, v]) => [k, [...v]]));
    }
    clean.installWin = buildCleanInstallRecord(entry.installWin);
    clean.installMac = buildCleanInstallRecord(entry.installMac);
    clean.install = buildCleanInstallRecord(entry.install);
  } else if (kind === 'mcp') {
    clean.mcpNames = Array.isArray(entry.mcpNames)
      ? entry.mcpNames.map((s) => reconstructPrintableText(s, 48)).filter(Boolean)
      : [];
    clean.checkCmd = entry.checkCmd ? reconstructPrintableText(entry.checkCmd, 48) : null;
    clean.npmPkg = entry.npmPkg ? reconstructPrintableText(entry.npmPkg, 80) : null;
    const installWin = buildCleanInstallRecord(entry.installWin);
    if (installWin) clean.installWin = installWin;
    const installMac = buildCleanInstallRecord(entry.installMac);
    if (installMac) clean.installMac = installMac;
    clean.install = buildCleanInstallRecord(entry.install);
    const mcpConfig = validateMcpCatalogConfig(entry.mcpConfig);
    if (mcpConfig.ok) clean.mcpConfig = mcpConfig.value;
  } else if (kind === 'skill') {
    clean.skillIds = Array.isArray(entry.skillIds)
      ? entry.skillIds.map((s) => reconstructPrintableText(s, 64)).filter(Boolean)
      : [];
    const parsedRepo = parseSafeSkillRepo(entry.skillRepo);
    clean.skillRepo = parsedRepo ? parsedRepo.slug : null;
    clean.skillSelector = entry.skillSelector ? parseSafeSkillSelector(entry.skillSelector) : (parsedRepo?.skill || null);
    clean.skillCategory = validateSkillCategory(entry.skillCategory);
  } else if (kind === 'lsp') {
    clean.language = reconstructPrintableText(entry.language, 48) || clean.category;
    clean.checkCmd = entry.checkCmd ? reconstructPrintableText(entry.checkCmd, 48) : null;
    clean.npmPkg = entry.npmPkg ? reconstructPrintableText(entry.npmPkg, 80) : null;
    const versionArgs = validateVersionArgs(entry.versionArgs);
    if (versionArgs) clean.versionArgs = versionArgs;
    clean.installWin = buildCleanInstallRecord(entry.installWin);
    clean.installMac = buildCleanInstallRecord(entry.installMac);
    clean.install = buildCleanInstallRecord(entry.install);
  } else if (kind === 'harness') {
    clean.tier = entry.tier === 1 ? 1 : 2;
    clean.commands = Array.isArray(entry.commands)
      ? entry.commands.map((s) => reconstructPrintableText(s, 32)).filter(Boolean)
      : [clean.id];
    clean.npmPackages = Array.isArray(entry.npmPackages)
      ? entry.npmPackages.map((s) => reconstructPrintableText(s, 80)).filter(Boolean)
      : [];
    const installWin = buildCleanInstallRecord(entry.installWin);
    if (installWin) clean.installWin = installWin;
    clean.installMac = buildCleanInstallRecord(entry.installMac);
    clean.install = buildCleanInstallRecord(entry.install);
  }
  if (kind !== 'skill') {
    const installUnix = buildCleanInstallRecord(entry.installUnix);
    if (installUnix) clean.installUnix = installUnix;
    const installLinux = buildCleanInstallRecord(entry.installLinux);
    if (installLinux) clean.installLinux = installLinux;
  }
  return clean;
}

function buildCleanRegistryCacheRecord(canonicalUrl, fetchedAt, validated) {
  return {
    url: reconstructPrintableText(canonicalUrl, MAX_REGISTRY_URL_LENGTH),
    fetchedAt: Math.max(0, Math.trunc(Number(fetchedAt))),
    data: {
      schemaVersion: validated.schemaVersion === 1 ? 1 : 2,
      updatedAt: safeDateStr(validated.updatedAt),
      apps: validated.apps.map((it) => buildCleanEntryRecord(it, 'app')),
      utilities: validated.utilities.map((it) => buildCleanEntryRecord(it, 'utility')),
      mcps: validated.mcps.map((it) => buildCleanEntryRecord(it, 'mcp')),
      skills: validated.skills.map((it) => buildCleanEntryRecord(it, 'skill')),
      lsps: validated.lsps.map((it) => buildCleanEntryRecord(it, 'lsp')),
      harnesses: validated.harnesses.map((it) => buildCleanEntryRecord(it, 'harness')),
    },
  };
}

/**
 * @feature config-writes
 * @boundary Atomically writes schema-validated remote registry snapshots to per-URL SHA-256 cache files with mode 0600 and bounded cache pruning.
 * @param {any} data
 * @param {any} url
 * @param {any} [fetchedAtOrOpts]
 * @param {any} [cacheDirArg]
 */
export function writeCachedRemoteRegistry(data, url, fetchedAtOrOpts = Date.now(), cacheDirArg) {
  return typeof persistCachedRemoteRegistry(data, url, fetchedAtOrOpts, cacheDirArg) === 'string';
}

// A hash identifies a successful write. A busy lock can leave the observed cache intact.
// Null means a competing record superseded this one; false means persistence was unavailable.
function persistCachedRemoteRegistry(data, url, fetchedAtOrOpts, cacheDirArg, refreshHash = undefined) {
  const canonical = safeHttpsUrl(url);
  if (!canonical) return false;
  const validated = validateRegistryPayload(data);
  if (!validated) return false;

  let fetchedAt = Date.now();
  let cacheDir = extractCacheDir(cacheDirArg);
  if (typeof fetchedAtOrOpts === 'number' && Number.isFinite(fetchedAtOrOpts)) {
    fetchedAt = fetchedAtOrOpts;
  } else if (isPlainObject(fetchedAtOrOpts)) {
    if (typeof fetchedAtOrOpts.fetchedAt === 'number' && Number.isFinite(fetchedAtOrOpts.fetchedAt)) {
      fetchedAt = fetchedAtOrOpts.fetchedAt;
    }
    const optDir = extractCacheDir(fetchedAtOrOpts);
    if (optDir) cacheDir = optDir;
  } else if (typeof fetchedAtOrOpts === 'string' && !cacheDir) {
    cacheDir = extractCacheDir(fetchedAtOrOpts);
  }
  fetchedAt = Math.max(0, Math.trunc(fetchedAt));

  const dir = getRegistryCacheDir(cacheDir);
  const hash = hashRegistryUrl(canonical);
  if (!SHA256_HEX_RE.test(hash)) return false;
  const destFile = path.join(dir, `${hash}.json`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    const read = readRegistryCacheFile(destFile);
    const expectedHash = registryCacheHash(read);
    if (expectedHash === undefined) return read.status === 'error' || refreshHash === undefined ? false : null;
    if (refreshHash !== undefined && refreshHash !== expectedHash) return null;
    const prev = readPerUrlCacheFile(canonical, cacheDir, read);
    if (prev && prev.fetchedAt > fetchedAt) return null;

    const cleanRecord = buildCleanRegistryCacheRecord(canonical, fetchedAt, validated);
    const payload = JSON.stringify(cleanRecord, null, 2);
    if (Buffer.byteLength(payload) > MAX_CACHE_RECORD_BYTES) return false;
    writeFileAtomic(destFile, payload, {
      expectedHash,
      mode: 0o600,
      mkdir: false,
      tmpPrefix: `.${hash.slice(0, 12)}`,
    });
    pruneRegistryCacheDir(dir, destFile);
    return createHash('sha256').update(payload).digest('hex');
  } catch (err) {
    if (err?.code !== 'ECONFLICT' || refreshHash === undefined) return false;
    // Check this entry against the fetch's baseline even when the writer only reported a busy lock.
    const current = readRegistryCacheFile(destFile);
    if (current.status !== 'error' && registryCacheHash(current) !== refreshHash) return null;
    return err.reason === 'lock-busy' ? CACHE_WRITE_BUSY : false;
  }
}

function getScopedRemoteCache(effectiveUrl, cacheDir, { readOnly = false } = {}) {
  if (!effectiveUrl) return null;
  const memKey = getMemoryCacheKey(effectiveUrl, cacheDir);
  let mem = inMemoryRemote.get(memKey) || null;
  if (mem && hasCacheWipeOccurred(resolveCacheBaseDir(cacheDir), mem.wipeMarker)) {
    inMemoryRemote.delete(memKey);
    mem = null;
  }
  const scopedDisk = readCachedRemoteRegistry(
    effectiveUrl,
    readOnly ? { cacheDir, readOnly: true } : cacheDir
  );
  if (mem && scopedDisk) {
    return mem.fetchedAt >= scopedDisk.fetchedAt ? mem : scopedDisk;
  }
  return mem || scopedDisk;
}

function computeRegistryCounts(reg) {
  const apps = Array.isArray(reg?.apps) ? reg.apps.length : 0;
  const utilities = Array.isArray(reg?.utilities) ? reg.utilities.length : 0;
  const mcps = Array.isArray(reg?.mcps) ? reg.mcps.length : 0;
  const skills = Array.isArray(reg?.skills) ? reg.skills.length : 0;
  const lsps = Array.isArray(reg?.lsps) ? reg.lsps.length : 0;
  const harnesses = Array.isArray(reg?.harnesses) ? reg.harnesses.length : 0;
  return {
    apps,
    utilities,
    mcps,
    skills,
    lsps,
    harnesses,
    total: apps + utilities + mcps + skills + lsps + harnesses,
  };
}

function stableSerialize(val) {
  if (val === null || typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return `[${val.map(stableSerialize).join(',')}]`;
  const keys = Object.keys(val).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableSerialize(val[k])}`).join(',')}}`;
}

/**
 * Compute added, updated, and removed entry diffs per category between two registry snapshots.
 */
export function diffRegistries(beforeReg, afterReg) {
  const byCategory = {};
  let addedTotal = 0;
  let updatedTotal = 0;
  let removedTotal = 0;

  for (const cat of REGISTRY_CATEGORIES) {
    const beforeMap = new Map((beforeReg?.[cat] || []).map((it) => [it.id, it]));
    const afterMap = new Map((afterReg?.[cat] || []).map((it) => [it.id, it]));
    const added = [];
    const updated = [];
    const removed = [];

    for (const [id, item] of afterMap.entries()) {
      if (!beforeMap.has(id)) {
        added.push(id);
      } else if (stableSerialize(beforeMap.get(id)) !== stableSerialize(item)) {
        updated.push(id);
      }
    }
    for (const id of beforeMap.keys()) {
      if (!afterMap.has(id)) {
        removed.push(id);
      }
    }

    byCategory[cat] = {
      added,
      updated,
      removed,
      addedCount: added.length,
      updatedCount: updated.length,
      removedCount: removed.length,
    };
    addedTotal += added.length;
    updatedTotal += updated.length;
    removedTotal += removed.length;
  }

  return {
    added: addedTotal,
    updated: updatedTotal,
    removed: removedTotal,
    changed: addedTotal > 0 || updatedTotal > 0 || removedTotal > 0,
    byCategory,
    beforeCounts: computeRegistryCounts(beforeReg),
    afterCounts: computeRegistryCounts(afterReg),
  };
}

/**
 * Synchronous read of the active merged Discover registry (bundled offline baseline + cached remote updates).
 */
export function getActiveRegistry(opts = {}) {
  const bundled = loadBundledRegistry();
  const rawUrl = opts.registryUrl !== undefined && opts.registryUrl !== null
    ? opts.registryUrl
    : ((opts.readOnly ? loadConfigReadOnly() : loadConfig()).registryUrl || DEFAULT_REGISTRY_URL);
  const effectiveUrl = safeHttpsUrl(rawUrl);
  const cached = getScopedRemoteCache(effectiveUrl, opts.cacheDir, { readOnly: Boolean(opts.readOnly) });
  if (!cached?.data) {
    return { ...bundled, source: 'bundled', fetchedAt: null };
  }
  return mergeWithBundled(bundled, cached.data, cached.fetchedAt, 'remote-cached');
}

/**
 * Inspect the active registry metadata, cache location/age, and per-category item counts.
 */
export function getRegistryStatus({ registryUrl = null, cacheDir = null } = {}) {
  const rawUrl = registryUrl !== undefined && registryUrl !== null
    ? registryUrl
    : (loadConfig().registryUrl || DEFAULT_REGISTRY_URL);
  const effectiveUrl = safeHttpsUrl(rawUrl);
  const bundled = loadBundledRegistry();
  const cached = getScopedRemoteCache(effectiveUrl, cacheDir);
  const active = cached?.data
    ? mergeWithBundled(bundled, cached.data, cached.fetchedAt, 'remote-cached')
    : { ...bundled, source: 'bundled', fetchedAt: null };
  const targetCacheFile = effectiveUrl ? getRegistryCacheFilePath(effectiveUrl, cacheDir) : null;
  let cacheFile = null;
  if (active.source === 'remote-cached' && cached?.cacheFile) {
    if (cached.fromMemory) {
      try {
        cacheFile = fs.existsSync(cached.cacheFile) ? cached.cacheFile : null;
      } catch {
        cacheFile = null;
      }
    } else {
      cacheFile = cached.cacheFile;
    }
  }
  const fetchedAt =
    typeof active.fetchedAt === 'number' && Number.isFinite(active.fetchedAt) && active.fetchedAt > 0
      ? active.fetchedAt
      : null;
  const cacheAgeMs = active.source === 'remote-cached' && fetchedAt !== null
    ? Math.max(0, Date.now() - fetchedAt)
    : null;

  return {
    registryUrl: effectiveUrl,
    source: active.source,
    updatedAt: active.updatedAt || null,
    fetchedAt,
    cacheAgeMs,
    cacheFile,
    targetCacheFile,
    counts: computeRegistryCounts(active),
    version: active.schemaVersion ?? null,
  };
}

async function readResponseTextLimited(res, maxBytes = MAX_REGISTRY_BYTES) {
  const lenHdr = res.headers?.get?.('content-length');
  if (lenHdr !== null && lenHdr !== undefined) {
    const declared = Number(lenHdr);
    if (Number.isFinite(declared) && declared > maxBytes) {
      try { await res.body?.cancel?.(); } catch {}
      return { ok: false, error: 'Registry response exceeded 512 KB limit' };
    }
  }

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = value instanceof Uint8Array ? value : Buffer.from(value);
        totalBytes += buf.byteLength;
        if (totalBytes > maxBytes) {
          try { await reader.cancel(); } catch {}
          return { ok: false, error: 'Registry response exceeded 512 KB limit' };
        }
        chunks.push(buf);
      }
    } finally {
      try { reader.releaseLock(); } catch {}
    }
    const merged = Buffer.concat(chunks, totalBytes);
    return { ok: true, text: new TextDecoder('utf-8').decode(merged) };
  }

  if (typeof res.arrayBuffer === 'function') {
    const ab = await res.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      return { ok: false, error: 'Registry response exceeded 512 KB limit' };
    }
    return { ok: true, text: new TextDecoder('utf-8').decode(new Uint8Array(ab)) };
  }

  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    return { ok: false, error: 'Registry response exceeded 512 KB limit' };
  }
  return { ok: true, text };
}

/**
 * Fetch the latest curated Discover registry from GitHub (HTTPS-only, schema-validated, 6-hour cache).
 *
 * @feature network
 * @boundary Fetches remote Discover registry JSON over HTTPS-only with manual redirect checks, 512 KiB streaming byte cap, schema validation, and per-URL atomic caching.
 */
export async function refreshRemoteRegistry({
  force = false,
  registryUrl = null,
  cacheDir = null,
  signal = null,
  timeoutMs = undefined,
  env = process.env,
  offline = undefined,
  fetchFn = null,
} = {}) {
  const cfg = loadConfig();
  const effectiveOffline =
    typeof offline === 'boolean'
      ? offline
      : !getOfflineOverrideReason({ env }).locked && cfg?.offlineMode === true
        ? true
        : undefined;
  const targetUrl = safeHttpsUrl(registryUrl || cfg.registryUrl || DEFAULT_REGISTRY_URL);
  if (!targetUrl) {
    return { ok: false, error: 'Registry URL must be a valid https:// URL', registry: getActiveRegistry({ cacheDir }) };
  }

  const beforeRegistry = getActiveRegistry({ registryUrl: targetUrl, cacheDir });
  if (signal?.aborted) {
    return { ok: false, aborted: true, error: 'Aborted', registry: beforeRegistry };
  }

  if (!force) {
    const cached = getScopedRemoteCache(targetUrl, cacheDir);
    if (cached && cached.url === targetUrl && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
      return {
        ok: true,
        cached: true,
        registry: beforeRegistry,
        diff: diffRegistries(beforeRegistry, beforeRegistry),
        status: getRegistryStatus({ registryUrl: targetUrl, cacheDir }),
      };
    }
  }

  const dirKey = getCacheDirKey(cacheDir);
  const startGlobalWipeGen = globalWipeGen;
  const startDirWipeGen = wipeGenByCacheDir.get(dirKey) || 0;
  const startWipeMarker = readCrossProcessWipeMarker(cacheDir);
  const memKey = getMemoryCacheKey(targetUrl, cacheDir);
  const reqGen = (refreshGenByUrl.get(memKey) || 0) + 1;
  refreshGenByUrl.set(memKey, reqGen);
  const committedAtStart = committedRefreshByUrl.get(memKey)?.generation || 0;
  const refreshHash = registryCacheHash(readRegistryCacheFile(getRegistryCacheFilePath(targetUrl, cacheDir)));

  const effectiveTimeoutMs = resolveNetworkTimeoutMs({ timeoutMs, defaultMs: 4500, env });
  const linked = createLinkedTimeoutController(effectiveTimeoutMs, signal);
  try {
    let curUrl = targetUrl;
    let res = null;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      res = await fetchWithNetPolicy(
        curUrl,
        {
          redirect: 'manual',
          signal: linked.signal,
          headers: { 'User-Agent': getMinimalUserAgent(), Accept: 'application/json' },
        },
        {
          env,
          timeoutMs: effectiveTimeoutMs,
          maxBytes: MAX_REGISTRY_BYTES,
          fetchFn,
          ...(typeof effectiveOffline === 'boolean' ? { offline: effectiveOffline } : {}),
          tracePath: hop === 0 && curUrl === DEFAULT_REGISTRY_URL,
          purpose: 'Discover catalog registry refresh',
        }
      );

      if (res.status >= 300 && res.status < 400) {
        try { await res.body?.cancel?.(); } catch {}
        if (hop >= MAX_REDIRECTS) {
          return {
            ok: false,
            error: 'Too many redirects',
            registry: getActiveRegistry({ registryUrl: targetUrl, cacheDir }),
          };
        }
        const location = res.headers?.get?.('location');
        if (!location) {
          return {
            ok: false,
            error: `HTTP ${res.status}`,
            registry: getActiveRegistry({ registryUrl: targetUrl, cacheDir }),
          };
        }
        let nextUrl = null;
        try {
          const resolved = new URL(location, curUrl);
          nextUrl = resolved.protocol === 'https:' ? resolved.toString() : null;
        } catch {
          nextUrl = null;
        }
        if (!nextUrl) {
          return {
            ok: false,
            error: 'Refused non-HTTPS redirect',
            registry: getActiveRegistry({ registryUrl: targetUrl, cacheDir }),
          };
        }
        curUrl = nextUrl;
        continue;
      }
      break;
    }

    if (!res || !res.ok) {
      try { await res?.body?.cancel?.(); } catch {}
      return {
        ok: false,
        error: `HTTP ${res ? res.status : 'error'}`,
        registry: getActiveRegistry({ registryUrl: targetUrl, cacheDir }),
      };
    }

    const bodyRes = await readResponseTextLimited(res, MAX_REGISTRY_BYTES);
    if (!bodyRes.ok) {
      return {
        ok: false,
        error: bodyRes.error,
        registry: getActiveRegistry({ registryUrl: targetUrl, cacheDir }),
      };
    }

    const parsed = validateRegistryPayload(JSON.parse(bodyRes.text));
    if (!parsed) {
      return {
        ok: false,
        error: 'Invalid registry schema',
        registry: getActiveRegistry({ registryUrl: targetUrl, cacheDir }),
      };
    }

    if (signal?.aborted) {
      return {
        ok: false,
        aborted: true,
        error: 'Aborted',
        registry: getActiveRegistry({ registryUrl: targetUrl, cacheDir }),
      };
    }
    const fetchedAt = Date.now();
    // Serialize the final wipe-epoch check + commit under the per-cache-dir lock so neither
    // an in-process wipe nor a concurrent wipe in another hm process can race this commit.
    const commitRes = withCacheWipeLock(resolveCacheBaseDir(cacheDir), () => {
      if (
        globalWipeGen !== startGlobalWipeGen ||
        (wipeGenByCacheDir.get(dirKey) || 0) !== startDirWipeGen ||
        hasCacheWipeOccurred(resolveCacheBaseDir(cacheDir), startWipeMarker)
      ) {
        return { wiped: true };
      }
      const previous = committedRefreshByUrl.get(memKey);
      if (previous && reqGen < previous.generation) {
        return { superseded: true };
      }
      // An older refresh may have committed while this request fetched. Only accept the bytes it published.
      const expectedHash = previous?.diskWrite?.generation > committedAtStart ? previous.diskWrite.hash : refreshHash;
      const writtenHash = expectedHash === undefined ? false : persistCachedRemoteRegistry(parsed, targetUrl, fetchedAt, cacheDir, expectedHash);
      if (writtenHash === null) {
        committedRefreshByUrl.set(memKey, { generation: reqGen });
        inMemoryRemote.delete(memKey);
        return { superseded: true };
      }
      const written = typeof writtenHash === 'string';
      const diskWrite = written ? { generation: reqGen, hash: writtenHash } : previous?.diskWrite;
      committedRefreshByUrl.set(memKey, { generation: reqGen, diskWrite });
      inMemoryRemote.set(memKey, {
        data: parsed,
        fetchedAt,
        url: targetUrl,
        cacheFile: written ? getRegistryCacheFilePath(targetUrl, cacheDir) : null,
        wipeMarker: readCrossProcessWipeMarker(cacheDir),
        fromMemory: true,
      });
      return { written, cacheBusy: writtenHash === CACHE_WRITE_BUSY };
    }, {
      busyValue: { locked: true },
      onBusy: (reason) => ({ locked: true, error: reason }),
      onError: (reason, code) =>
        code === 'STORAGE_UNAVAILABLE'
          ? { storageUnavailable: true, error: reason }
          : { locked: true, error: reason },
    });
    if (commitRes.storageUnavailable) {
      return {
        ok: true,
        cached: false,
        persisted: false,
        registry: parsed,
        diff: diffRegistries(beforeRegistry, parsed),
        status: getRegistryStatus({ registryUrl: targetUrl, cacheDir }),
      };
    }
    if (commitRes.locked) {
      const currentReg = getActiveRegistry({ registryUrl: targetUrl, cacheDir });
      return {
        ok: false,
        cached: false,
        stale: true,
        persisted: false,
        error: commitRes.error || 'Registry cache is locked by another hm process; retry refresh',
        registry: currentReg,
        diff: diffRegistries(beforeRegistry, currentReg),
        status: getRegistryStatus({ registryUrl: targetUrl, cacheDir }),
      };
    }
    if (commitRes.wiped) {
      const currentReg = getActiveRegistry({ registryUrl: targetUrl, cacheDir });
      return {
        ok: true,
        cached: false,
        stale: true,
        persisted: false,
        registry: currentReg,
        diff: diffRegistries(beforeRegistry, currentReg),
        status: getRegistryStatus({ registryUrl: targetUrl, cacheDir }),
      };
    }
    if (commitRes.superseded) {
      const currentReg = getActiveRegistry({ registryUrl: targetUrl, cacheDir });
      return {
        ok: true,
        cached: currentReg.source === 'remote-cached',
        stale: true,
        persisted: false,
        registry: currentReg,
        diff: diffRegistries(beforeRegistry, currentReg),
        status: getRegistryStatus({ registryUrl: targetUrl, cacheDir }),
      };
    }
    const merged = mergeWithBundled(loadBundledRegistry(), parsed, fetchedAt, 'remote-cached');
    return {
      ok: true,
      cached: false,
      persisted: Boolean(commitRes.written),
      ...(commitRes.cacheBusy ? { cacheBusy: true } : {}),
      registry: merged,
      diff: diffRegistries(beforeRegistry, merged),
      status: getRegistryStatus({ registryUrl: targetUrl, cacheDir }),
    };
  } catch (err) {
    const offline = isOfflineError(err);
    const errorMsg = signal?.aborted
      ? 'Aborted'
      : offline
        ? 'Offline mode enabled'
        : err?.code === 'ERR_RESPONSE_TOO_LARGE'
          ? 'Registry response exceeded 512 KB limit'
          : err?.message || 'Offline';
    return {
      ok: false,
      ...(offline ? { offline: true } : {}),
      ...(signal?.aborted ? { aborted: true } : {}),
      error: errorMsg,
      registry: getActiveRegistry({ registryUrl: targetUrl, cacheDir }),
    };
  } finally {
    linked.cleanup();
  }
}

/**
 * True when an item's `addedAt` ISO date is within `windowDays` (default 30 days) of now.
 */
export function isRecentlyAdded(addedAt, windowDays = 30, nowMs = Date.now()) {
  if (!addedAt || typeof addedAt !== 'string' || !SAFE_DATE_RE.test(addedAt)) return false;
  const ts = Date.parse(`${addedAt}T00:00:00Z`);
  if (!Number.isFinite(ts)) return false;
  const ageMs = nowMs - ts;
  return ageMs >= -86400000 && ageMs <= windowDays * 86400000;
}

/**
 * True when a non-archived registry entry shows strong recent star momentum.
 */
export function isTrendingEntry(entry) {
  if (!entry || entry.archived) return false;
  return (
    (typeof entry.starDelta7d === 'number' && Number.isFinite(entry.starDelta7d) && entry.starDelta7d >= 100) ||
    (typeof entry.starDelta30d === 'number' && Number.isFinite(entry.starDelta30d) && entry.starDelta30d >= 300)
  );
}

/**
 * True when a registry entry is archived or its `lastPushedAt` date is older than `staleDays`.
 */
export function isStaleEntry(entry, staleDays = 365, nowMs = Date.now()) {
  if (!entry) return false;
  if (entry.archived === true) return true;
  if (typeof entry.lastPushedAt !== 'string' || !SAFE_DATE_RE.test(entry.lastPushedAt)) return false;
  const ts = Date.parse(`${entry.lastPushedAt}T00:00:00Z`);
  if (!Number.isFinite(ts) || !Number.isFinite(nowMs) || !Number.isFinite(staleDays)) return false;
  return nowMs - ts > staleDays * 86400000;
}

function formatCompactStarDelta(n) {
  const count = Math.trunc(n);
  if (count >= 1000) return `${(count / 1000).toFixed(1)}k`;
  return String(count);
}

/**
 * Format a compact ASCII-safe star velocity badge (e.g. "+1.2k/wk", "+350/wk", "+1.5k/mo").
 */
export function formatStarVelocity(entry) {
  if (!entry || entry.archived) return '';
  if (typeof entry.starDelta7d === 'number' && Number.isFinite(entry.starDelta7d) && entry.starDelta7d >= 50) {
    return `+${formatCompactStarDelta(entry.starDelta7d)}/wk`;
  }
  if (typeof entry.starDelta30d === 'number' && Number.isFinite(entry.starDelta30d) && entry.starDelta30d >= 150) {
    return `+${formatCompactStarDelta(entry.starDelta30d)}/mo`;
  }
  return '';
}

/**
 * Locate an executable Homebrew binary (`brew`) on PATH or standard macOS/Linuxbrew prefixes.
 * Returns `'brew'` when found directly on PATH, the verified absolute path when found in a
 * standard Homebrew prefix outside PATH, or `null` when unavailable.
 */
export function resolveHomebrewExecutable(opts = {}) {
  const fsOps = opts.fs || fs;
  const env = opts.env || process.env;
  // A sandbox session (#443) must not find the host's Homebrew through its absolute paths.
  if (env?.HM_SANDBOX_ROOT) return null;
  const isExec = (cand) => {
    try {
      if (!fsOps.statSync(cand).isFile()) return false;
      if (typeof fsOps.accessSync === 'function') {
        fsOps.accessSync(cand, fs.constants.X_OK);
      }
      return true;
    } catch {
      return false;
    }
  };

  const pathDirs = String(env?.PATH || '')
    .split(':')
    .map((d) => d.trim().replace(/\/+$/, ''))
    .filter((d) => d.startsWith('/'));
  const seen = new Set();
  for (const dir of pathDirs) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    if (isExec(`${dir}/brew`)) return 'brew';
  }

  for (const dir of ['/opt/homebrew/bin', '/usr/local/bin']) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    const cand = `${dir}/brew`;
    if (isExec(cand)) return cand;
  }

  return null;
}

function isExecutableFileSync(fsOps, cand) {
  try {
    if (!fsOps.statSync(cand).isFile()) return false;
    if (typeof fsOps.accessSync === 'function') fsOps.accessSync(cand, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Detect the host's native Linux package manager (`apt`, `dnf`, `pacman`, `apk`) and how to elevate it.
 * Returns `{ manager, path, sudoPath, isRoot }` or `null` (not Linux, sandbox session, no manager, or no
 * root and no `sudo`). Only fixed system paths are probed; PATH is never consulted.
 */
export function resolveNativeLinuxPackageManager(opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  if (platform !== 'linux') return null;
  const env = opts.env || process.env;
  // A sandbox session (#443) must never reach the host's system package manager.
  if (env?.HM_SANDBOX_ROOT) return null;
  const fsOps = opts.fs || fs;
  const isRoot =
    typeof opts.isRoot === 'boolean' ? opts.isRoot : typeof process.geteuid === 'function' && process.geteuid() === 0;
  for (const mgr of NATIVE_LINUX_PACKAGE_MANAGERS) {
    const bin = mgr.bins.find((cand) => isExecutableFileSync(fsOps, cand));
    if (!bin) continue;
    const sudoPath = isRoot ? null : SUDO_BINS.find((cand) => isExecutableFileSync(fsOps, cand)) || null;
    if (!isRoot && !sudoPath) return null;
    return { manager: mgr.id, path: bin, sudoPath, isRoot };
  }
  return null;
}

/**
 * Build a `shell: false` install action for `pkgs` with a detected native package manager. Without root it runs
 * `sudo -n` (non-interactive: hm streams output with stdin closed, so sudo must not wait on a password prompt);
 * `manualHint` carries the interactive command to show when sudo needs a password.
 *
 * @feature subprocess
 * @boundary Builds the elevated (`sudo -n`) native package-manager install argv from fixed system paths and validated package names only.
 */
export function buildNativeLinuxPackageInstallAction(native, pkgs) {
  const mgr = NATIVE_LINUX_PACKAGE_MANAGERS.find((m) => m.id === native?.manager);
  if (!mgr || typeof native.path !== 'string' || !Array.isArray(pkgs) || pkgs.length === 0) return null;
  const hiddenArgs = mgr.hiddenArgs || [];
  const argv = [native.path, ...mgr.args, ...hiddenArgs, ...pkgs];
  const shown = [path.posix.basename(native.path), ...mgr.args, ...hiddenArgs, ...pkgs].join(' ');
  // The interactive command a user runs by hand has a TTY, so it needs none of the stdin-closed overrides.
  const shownCmd = [path.posix.basename(native.path), ...mgr.args, ...pkgs].join(' ');
  if (native.isRoot) {
    return { label: shown, cmd: argv[0], args: argv.slice(1), nativePackageManager: mgr.id, manualHint: shownCmd };
  }
  if (typeof native.sudoPath !== 'string') return null;
  return {
    label: `sudo -n ${shown}`,
    cmd: native.sudoPath,
    args: ['-n', ...argv],
    nativePackageManager: mgr.id,
    manualHint: `sudo ${shownCmd}`,
  };
}

/**
 * Convert a validated registry entry's install specification into an executable action object.
 *
 * On Linux, a utility's `linuxPackages` map adds a native package-manager candidate after the Homebrew
 * (`installLinux`/`installUnix`) actions and ahead of source builds (`go install`, `cargo install`).
 * Host detection runs only when `opts.platform` is unset; callers that simulate a platform pass
 * `opts.nativePackageManager` (a `resolveNativeLinuxPackageManager` result, or `null`).
 */
export function resolveRegistryInstallAction(entry, kind, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const isWin = platform === 'win32';
  const isMac = platform === 'darwin';
  const isLinux = platform === 'linux';

  if (kind === 'skill' && entry?.skillRepo) {
    const parsedRepo = parseSafeSkillRepo(entry.skillRepo);
    if (parsedRepo) {
      const hasExplicitSelector = entry.skillSelector !== undefined && entry.skillSelector !== null;
      const explicitSelector = hasExplicitSelector ? parseSafeSkillSelector(entry.skillSelector) : null;
      const conflictingSelectors = Boolean(
        parsedRepo.skill && explicitSelector && parsedRepo.skill !== explicitSelector
      );
      if ((hasExplicitSelector && !explicitSelector) || conflictingSelectors) {
        return {
          label: entry.homepage ? `See ${entry.homepage}` : 'Manual install',
          cmd: null,
          args: [],
        };
      }
      const selector = parsedRepo.skill || explicitSelector || null;
      const scopeArgs = selector ? ['--skill', selector] : ['--all'];
      const args = ['--yes', '--package=skills', 'skills', 'add', parsedRepo.url, ...scopeArgs, '-g', '-y'];
      return {
        label: `npx ${args.join(' ')}`,
        cmd: 'npx',
        args,
        cwd: os.homedir(),
      };
    }
  }

  // Lazy per-call Homebrew resolution (or pre-resolved opts.brewCmd / opts.hasBrew from caller)
  let brewResolved = false;
  let brewCmd = null;
  const getBrewCmd = () => {
    if (brewResolved) return brewCmd;
    brewResolved = true;
    if (isWin) {
      brewCmd = null;
      return brewCmd;
    }
    if (opts.hasBrew === false) {
      brewCmd = null;
      return brewCmd;
    }
    if (typeof opts.brewCmd === 'string' && opts.brewCmd.trim()) {
      brewCmd = opts.brewCmd.trim();
      return brewCmd;
    }
    if (opts.brewCmd === null) {
      brewCmd = null;
      return brewCmd;
    }
    if (opts.hasBrew === true || typeof opts.platform === 'string') {
      brewCmd = 'brew';
      return brewCmd;
    }
    brewCmd = resolveHomebrewExecutable(opts);
    return brewCmd;
  };

  // Enforce platform and Homebrew availability uniformly regardless of which field supplied the action.
  const selectEligible = (candidates) => {
    for (const act of candidates) {
      if (act === NATIVE_CANDIDATE) {
        const nativeAct = resolveNativeCandidate();
        if (nativeAct) return nativeAct;
        continue;
      }
      if (!act || typeof act !== 'object' || !act.cmd) continue;
      if (act.cmd === 'winget' && !isWin) continue;
      if (act.cmd === 'flatpak' && !isLinux) continue;
      if (act.cmd === 'brew') {
        if (isWin) continue;
        if (!isMac && Array.isArray(act.args) && act.args.includes('--cask')) continue;
        const resolvedBrew = getBrewCmd();
        if (!resolvedBrew) continue;
        return resolvedBrew === act.cmd ? act : { ...act, cmd: resolvedBrew };
      }
      return act;
    }
    return null;
  };

  // Native package-manager candidate (resolved lazily in selectEligible, so detection only runs when reached).
  const linuxPackages = isLinux && kind === 'utility' ? validateLinuxPackages(entry?.linuxPackages) : null;
  const nativeCandidate = linuxPackages ? NATIVE_CANDIDATE : null;
  const resolveNativeCandidate = () => {
    const native =
      opts.nativePackageManager !== undefined
        ? opts.nativePackageManager
        : typeof opts.platform === 'string'
          ? null
          : resolveNativeLinuxPackageManager(opts);
    const pkgs = native ? linuxPackages[native.manager] : null;
    return pkgs ? buildNativeLinuxPackageInstallAction(native, pkgs) : null;
  };
  const linuxCandidates = [entry.installLinux, entry.installUnix];
  if (nativeCandidate) {
    // Insert after Homebrew actions, ahead of the first source build.
    const firstSourceBuild = linuxCandidates.findIndex((act) => act && act.cmd && act.cmd !== 'brew');
    linuxCandidates.splice(firstSourceBuild === -1 ? linuxCandidates.length : firstSourceBuild, 0, nativeCandidate);
  }
  const orderedCandidates = [
    ...(isWin ? [entry.installWin] : []),
    ...(isMac ? [entry.installMac, entry.installUnix] : []),
    ...(isLinux ? linuxCandidates : []),
    entry.install,
  ];

  if (kind === 'app') {
    const chosen = selectEligible(orderedCandidates);
    if (chosen) return chosen;
    return {
      label: entry.homepage ? `Download from ${entry.homepage}` : 'Manual download',
      cmd: null,
      args: [],
    };
  }
  const chosen = selectEligible(orderedCandidates);
  if (chosen) return chosen;
  return {
    label: entry.homepage ? `See ${entry.homepage}` : 'Manual install',
    cmd: null,
    args: [],
  };
}
