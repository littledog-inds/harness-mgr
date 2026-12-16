// @ts-check
// Always-on redaction, structural path/identity anonymization, and fail-closed secret scanning
// for CycloneDX SBOMs and portable repro bundles (#1070).

import os from 'node:os';
import path from 'node:path';
import { redactSecretsText, redactSensitiveOutput } from '../redaction.js';
import { IS_WIN } from '../platform.js';

const WELL_KNOWN_PACKAGE_SOURCES = Object.freeze(
  new Set([
    'npm',
    'npm-global',
    'pnpm',
    'yarn',
    'bun',
    'winget',
    'msstore',
    'brew',
    'homebrew',
    'homebrew-cask',
    'pypi',
    'pip',
    'pipx',
    'uv',
    'cargo',
    'scoop',
    'choco',
    'chocolatey',
    'apt',
    'dnf',
    'yum',
    'pacman',
    'apk',
    'zypper',
    'snap',
    'flatpak',
    'nix',
    'macports',
    'port',
    'github',
    'github-release',
    'native',
    'standalone',
    'direct',
    'appstore',
    'msix',
    'appx',
    'dmg',
    'pkg',
    'bundled',
    'system',
    'local',
    'unknown',
    'binary',
    'shell',
    'installer',
    'mcp',
    'skill',
    'desktop',
  ])
);

const WSL_FAMILY_PATTERNS = Object.freeze([
  { family: 'ubuntu', re: /ubuntu/i },
  { family: 'debian', re: /debian/i },
  { family: 'fedora', re: /fedora/i },
  { family: 'arch', re: /\barch\b|archlinux/i },
  { family: 'alpine', re: /alpine/i },
  { family: 'opensuse', re: /suse|sles/i },
  { family: 'kali', re: /kali/i },
  { family: 'nix', re: /nixos|\bnix\b/i },
  { family: 'rhel', re: /rhel|centos|rocky|alma|oracle/i },
  { family: 'gentoo', re: /gentoo/i },
  { family: 'void', re: /void/i },
]);

const WIN_DRIVE_RE = /^[A-Za-z]:[\\/]/;

// Direct fail-closed token/credential detectors complementing redactSecretsText diff checks.
const DIRECT_SECRET_PATTERNS = Object.freeze([
  { kind: 'api-token', re: /\b(?:sk-(?:ant-|proj-|svcacct-|or-v1-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|AIza[A-Za-z0-9_-]{20,}|xai-[A-Za-z0-9_-]{12,}|npm_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{12,}|AKIA[0-9A-Z]{16})\b/ },
  { kind: 'pem-private-key', re: /-----BEGIN [A-Z0-9 ]{0,48}PRIVATE KEY(?: BLOCK)?-----/ },
  { kind: 'auth-bearer', re: /\bBearer[ \t]+(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{8,}/i },
  { kind: 'auth-basic', re: /\bBasic[ \t]+(?!\[REDACTED\])[A-Za-z0-9+/=]{8,}/i },
  { kind: 'url-credentials', re: /[a-z][a-z0-9+.-]{1,23}:\/\/(?!\[REDACTED\]@)[^\s/"'<>:@]+:[^\s/"'<>@]+@/i },
  { kind: 'jwt', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{2,}\.[A-Za-z0-9_-]{8,}\b/ },
]);

/**
 * @param {string} s
 * @returns {string}
 */
function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * @param {Record<string, string | undefined>} env
 * @param {string} name
 * @returns {string}
 */
function readEnvCI(env, name) {
  if (!env || typeof env !== 'object') return '';
  if (typeof env[name] === 'string' && env[name].trim()) return env[name].trim();
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === target && typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

/**
 * @param {string} raw
 * @returns {string}
 */
function trimTrailingSep(raw) {
  return raw.replace(/[\\/]+$/, '');
}

/**
 * @typedef {{
 *   pathReplacements: Array<{ raw: string, token: string, caseInsensitive: boolean }>,
 *   usernameLiterals: string[],
 *   hostnameLiterals: string[],
 *   forbiddenLiterals: Array<{ kind: string, value: string, caseInsensitive: boolean }>,
 *   customSources: Map<string, string>,
 *   homeDir: string,
 *   isWinLike: boolean,
 * }} ReproAnonymizerContext
 */

/**
 * Build an anonymizer context capturing environment roots, username, and hostname
 * so every emitted SBOM or repro artifact replaces host identity with structural tokens:
 * `<HOME>`, `<LOCALAPPDATA>`, `<APPDATA>`, `<PROGRAMFILES>`, `<HOMEBREW_PREFIX>`, `<USER>`, `<HOST>`.
 *
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   homeDir?: string,
 *   username?: string,
 *   hostname?: string,
 *   platform?: string,
 * }} [opts]
 * @returns {ReproAnonymizerContext}
 * @feature secret-redaction
 * @boundary Builds structural path and identity anonymization rules for SBOMs and repro bundles without exposing raw host usernames, hostnames, or user profile paths.
 */
export function createReproAnonymizer(opts = {}) {
  const env = opts.env || process.env;
  const platform = opts.platform || process.platform;
  const isWinLike = platform === 'win32' || IS_WIN;

  let detectedUser = '';
  try {
    detectedUser = os.userInfo().username || '';
  } catch {
    detectedUser = '';
  }
  let detectedHost = '';
  try {
    detectedHost = os.hostname() || '';
  } catch {
    detectedHost = '';
  }

  const envHomeRaw = readEnvCI(env, 'HOME');
  const userProfileRaw = readEnvCI(env, 'USERPROFILE');
  const homeDriveRaw = readEnvCI(env, 'HOMEDRIVE');
  const homePathRaw = readEnvCI(env, 'HOMEPATH');
  const driveProfileRaw =
    /^[A-Za-z]:$/.test(homeDriveRaw) && /^[\\/]/.test(homePathRaw) && !/^[\\/]+$/.test(homePathRaw)
      ? `${homeDriveRaw}${homePathRaw}`
      : '';
  const homeRaw = opts.homeDir || envHomeRaw || userProfileRaw || driveProfileRaw || os.homedir() || '';
  const localAppDataRaw = readEnvCI(env, 'LOCALAPPDATA');
  const appDataRaw = readEnvCI(env, 'APPDATA');
  const programFilesRaw = readEnvCI(env, 'PROGRAMFILES');
  const programFilesX86Raw = readEnvCI(env, 'PROGRAMFILES(X86)');
  const homebrewPrefixRaw = readEnvCI(env, 'HOMEBREW_PREFIX');

  /** @type {Array<{ raw: string, token: string, caseInsensitive: boolean }>} */
  const pathPairs = [];
  /** @type {Set<string>} */
  const seenPathSpellings = new Set();

  /**
   * @param {string} raw
   * @param {string} token
   */
  const addPathRoot = (raw, token) => {
    const clean = trimTrailingSep(String(raw || '').trim());
    if (!clean || clean.length < 2 || /^[A-Za-z]:$/.test(clean)) return;
    const caseInsensitive = isWinLike || WIN_DRIVE_RE.test(clean);
    const bs = clean.replace(/\//g, '\\');
    const spellings = new Set([clean, clean.replace(/\\/g, '/'), bs, bs.replace(/\\/g, '\\\\')]);
    for (const sp of spellings) {
      if (sp.length < 2) continue;
      const key = `${caseInsensitive ? sp.toLowerCase() : sp}=>${token}`;
      if (seenPathSpellings.has(key)) continue;
      seenPathSpellings.add(key);
      pathPairs.push({ raw: sp, token, caseInsensitive });
    }
  };

  // Add more specific directories first (sorting by length descending below also guarantees longest-first).
  addPathRoot(localAppDataRaw, '<LOCALAPPDATA>');
  addPathRoot(appDataRaw, '<APPDATA>');
  addPathRoot(programFilesX86Raw, '<PROGRAMFILES>');
  addPathRoot(programFilesRaw, '<PROGRAMFILES>');
  addPathRoot(homebrewPrefixRaw, '<HOMEBREW_PREFIX>');
  addPathRoot(userProfileRaw, '<HOME>');
  addPathRoot(driveProfileRaw, '<HOME>');
  addPathRoot(envHomeRaw, '<HOME>');
  addPathRoot(homeRaw, '<HOME>');

  pathPairs.sort((a, b) => b.raw.length - a.raw.length);

  /** @type {Set<string>} */
  const userSet = new Set();
  for (const cand of [opts.username, readEnvCI(env, 'USER'), readEnvCI(env, 'USERNAME'), detectedUser]) {
    const u = String(cand || '').trim();
    if (u.length >= 3) userSet.add(u);
  }
  for (const homeCandidate of [homeRaw, envHomeRaw, userProfileRaw, driveProfileRaw]) {
    if (!homeCandidate) continue;
    const base = path.basename(trimTrailingSep(homeCandidate).replace(/\\/g, '/'));
    if (base.length >= 3 && !/^(?:home|users|root|tmp|var)$/i.test(base)) {
      userSet.add(base);
    }
  }
  const usernameLiterals = [...userSet].sort((a, b) => b.length - a.length);

  /** @type {Set<string>} */
  const hostSet = new Set();
  for (const cand of [opts.hostname, readEnvCI(env, 'COMPUTERNAME'), readEnvCI(env, 'HOSTNAME'), detectedHost]) {
    const h = String(cand || '').trim();
    if (h.length >= 3 && !/^localhost$/i.test(h)) {
      hostSet.add(h);
      const shortHost = h.split('.')[0];
      if (shortHost.length >= 3 && !/^localhost$/i.test(shortHost)) hostSet.add(shortHost);
    }
  }
  const hostnameLiterals = [...hostSet].sort((a, b) => b.length - a.length);

  /** @type {Array<{ kind: string, value: string, caseInsensitive: boolean }>} */
  const forbiddenLiterals = [];
  for (const p of pathPairs) {
    if (p.token === '<HOME>' || p.token === '<LOCALAPPDATA>' || p.token === '<APPDATA>') {
      forbiddenLiterals.push({ kind: 'identity-path', value: p.raw, caseInsensitive: p.caseInsensitive });
    }
  }
  for (const h of hostnameLiterals) {
    forbiddenLiterals.push({ kind: 'hostname', value: h, caseInsensitive: true });
  }

  return {
    pathReplacements: pathPairs,
    usernameLiterals,
    hostnameLiterals,
    forbiddenLiterals,
    customSources: new Map(),
    homeDir: trimTrailingSep(homeRaw),
    isWinLike,
  };
}

/**
 * Replace host-specific paths, usernames, hostnames, and secrets in a string.
 *
 * @param {unknown} input
 * @param {ReproAnonymizerContext} ctx
 * @returns {string}
 * @feature secret-redaction
 * @boundary Applies structural path/identity anonymization followed by the full src/redaction.js secret redaction pipeline.
 */
export function anonymizeReproText(input, ctx) {
  if (input === null || input === undefined) return '';
  let out = String(input);
  if (!out) return '';

  // 1. Structural path root replacements (longest first so <LOCALAPPDATA> beats <HOME>).
  for (const { raw, token, caseInsensitive } of ctx.pathReplacements) {
    const flags = caseInsensitive ? 'gi' : 'g';
    const re = new RegExp(escapeRegExp(raw) + '(?=[\\\\/\\s"\'`)|,;:\\u2026]|$)', flags);
    out = out.replace(re, token);
  }

  // 2. Hostname replacement (word/delimiter bounded, case-insensitive).
  for (const host of ctx.hostnameLiterals) {
    const re = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(host)}(?![A-Za-z0-9_-])`, 'gi');
    out = out.replace(re, '<HOST>');
  }

  // 3. Username replacement inside paths (/Users/<name>, C:\Users\<name>, C:\\Users\\<name>, /home/<name>) and bounded tokens.
  const userFlags = ctx.isWinLike ? 'gi' : 'g';
  for (const user of ctx.usernameLiterals) {
    const escaped = escapeRegExp(user);
    const pathUserRe = new RegExp(`((?:^|[\\\\/]{1,2})(?:Users|home)[\\\\/]{1,2})${escaped}(?=[\\\\/\\s"'\\x60)|,;:]|$)`, 'gi');
    out = out.replace(pathUserRe, '$1<USER>');
    const boundedUserRe = new RegExp(`(?<![A-Za-z0-9._-])${escaped}(?![A-Za-z0-9._-])`, userFlags);
    out = out.replace(boundedUserRe, '<USER>');
  }

  // 4. Full single-pass secret redaction from src/redaction.js (no raw homeDir since already tokenized).
  out = redactSensitiveOutput(out, { homeDir: '' });
  return out;
}

/**
 * Anonymize a single filesystem path into normalized structural tokens.
 *
 * @param {unknown} rawPath
 * @param {ReproAnonymizerContext} ctx
 * @returns {string}
 */
export function anonymizeReproPath(rawPath, ctx) {
  if (typeof rawPath !== 'string' || !rawPath) return '';
  return anonymizeReproText(rawPath, ctx);
}

/**
 * Recursively anonymize arbitrary JSON-compatible values (objects, arrays, strings).
 *
 * @param {any} value
 * @param {ReproAnonymizerContext} ctx
 * @param {number} [depth]
 * @returns {any}
 */
export function anonymizeReproValue(value, ctx, depth = 0) {
  if (depth > 16 || value === null || value === undefined) return value;
  if (typeof value === 'string') return anonymizeReproText(value, ctx);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.map((item) => anonymizeReproValue(item, ctx, depth + 1));
  if (typeof value === 'object') {
    /** @type {Record<string, any>} */
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined || typeof v === 'function') continue;
      out[k] = anonymizeReproValue(v, ctx, depth + 1);
    }
    return out;
  }
  return String(value);
}

/**
 * Infer a generic Linux distribution family from a WSL distro name without leaking custom/corporate names.
 *
 * @param {unknown} name
 * @returns {string}
 */
export function classifyWslDistroFamily(name) {
  const raw = String(name || '').trim();
  if (!raw) return 'other';
  for (const { family, re } of WSL_FAMILY_PATTERNS) {
    if (re.test(raw)) return family;
  }
  return 'other';
}

const VALID_WSL_FAMILIES = Object.freeze(new Set([...WSL_FAMILY_PATTERNS.map((p) => p.family), 'other']));

/**
 * Sanitize WSL distros to `{ index, family, ...safeMeta }` — never emitting raw distro names.
 * Preserves already-sanitized `family` values (e.g. from `HM_REPRO_OVERLAY`) when `name` is absent.
 *
 * @param {unknown} distros
 * @returns {Array<{ index: number, family: string, state?: string, version?: number, isDefault?: boolean }>}
 */
export function sanitizeWslDistros(distros) {
  if (!Array.isArray(distros)) return [];
  return distros.map((d, index) => {
    const rawFamily = d && typeof d === 'object' && typeof d.family === 'string' ? d.family.trim().toLowerCase() : '';
    const family =
      typeof d === 'string'
        ? classifyWslDistroFamily(d)
        : typeof d?.name === 'string' && d.name.trim()
          ? classifyWslDistroFamily(d.name)
          : VALID_WSL_FAMILIES.has(rawFamily)
            ? rawFamily
            : 'other';
    /** @type {{ index: number, family: string, state?: string, version?: number, isDefault?: boolean }} */
    const entry = { index, family };
    if (d && typeof d === 'object') {
      if (typeof d.state === 'string' && d.state.trim()) entry.state = d.state.trim();
      const ver = Number(d.version);
      if (Number.isInteger(ver) && ver > 0) entry.version = ver;
      if (typeof d.isDefault === 'boolean') entry.isDefault = d.isDefault;
    }
    return entry;
  });
}

/**
 * Keep well-known package manager/source identifiers; deterministically anonymize custom/corporate
 * source names (e.g. private Artifactory/winget feeds) to `custom:0`, `custom:1`, ...
 *
 * @param {unknown} rawSource
 * @param {ReproAnonymizerContext} ctx
 * @returns {string}
 */
export function anonymizePackageSource(rawSource, ctx) {
  const s = String(rawSource || '').trim();
  if (!s) return 'unknown';
  const lower = s.toLowerCase();
  if (WELL_KNOWN_PACKAGE_SOURCES.has(lower)) return lower;
  if (/^custom:\d+$/.test(lower)) return lower;
  const existing = ctx.customSources.get(lower);
  if (existing) return existing;
  const assigned = `custom:${ctx.customSources.size}`;
  ctx.customSources.set(lower, assigned);
  return assigned;
}

/**
 * Fail-closed secret scan reusing all `src/redaction.js` rules plus direct token/identity checks.
 * Never returns raw matched secret values in findings.
 *
 * @param {string} text
 * @param {{ ctx?: ReproAnonymizerContext | null, label?: string }} [opts]
 * @returns {{ ok: boolean, findings: Array<{ kind: string, label: string }> }}
 * @feature secret-redaction
 * @boundary Fail-closed verification pass that blocks writing any SBOM or repro bundle if any src/redaction.js rule or identity check detects surviving sensitive data.
 */
export function scanForSurvivingSecrets(text, opts = {}) {
  const label = opts.label || 'output';
  if (typeof text !== 'string' || !text) return { ok: true, findings: [] };

  /** @type {Array<{ kind: string, label: string }>} */
  const findings = [];
  /** @type {Set<string>} */
  const seenKinds = new Set();
  const record = (/** @type {string} */ kind) => {
    if (seenKinds.has(kind)) return;
    seenKinds.add(kind);
    findings.push({ kind, label });
  };

  // 1. Direct pattern checks (never echoed).
  for (const { kind, re } of DIRECT_SECRET_PATTERNS) {
    if (re.test(text)) record(kind);
  }

  // 2. Full src/redaction.js idempotency check using overlapping line-aligned windows so assignments,
  //    PEM blocks, and JSON secret fields spanning chunk boundaries never escape detection.
  //    Fails closed if any single line exceeds 240 KiB (cannot be scanned intact by redactSecretsText).
  const normalized = text.replace(/\r\n?/g, '\n');
  const MAX_SINGLE_LINE = 240 * 1024;
  const WINDOW_SIZE = 180 * 1024;
  const OVERLAP_BYTES = 16 * 1024;
  if (normalized.length <= WINDOW_SIZE) {
    if (redactSecretsText(normalized, { homeDir: '' }) !== normalized) {
      record('redaction-rule-match');
    }
  } else {
    let start = 0;
    while (start < normalized.length) {
      let end = Math.min(normalized.length, start + WINDOW_SIZE);
      if (end < normalized.length) {
        const nl = normalized.lastIndexOf('\n', end);
        if (nl > start) {
          end = nl + 1;
        } else {
          // Single line longer than WINDOW_SIZE: check if it exceeds the scannable single-line cap.
          const nextNl = normalized.indexOf('\n', start);
          const lineLen = (nextNl === -1 ? normalized.length : nextNl) - start;
          if (lineLen > MAX_SINGLE_LINE) {
            record('oversized-unscannable-line');
            break;
          }
          end = nextNl === -1 ? normalized.length : nextNl + 1;
        }
      }
      const slice = normalized.slice(start, end);
      if (redactSecretsText(slice, { homeDir: '' }) !== slice) {
        record('redaction-rule-match');
        break;
      }
      if (end >= normalized.length) break;
      const back = Math.max(start + 1, end - OVERLAP_BYTES);
      const overlapNl = normalized.indexOf('\n', back);
      start = overlapNl !== -1 && overlapNl + 1 < end ? overlapNl + 1 : end;
    }
  }

  // 3. Identity path / hostname leak checks when an anonymizer context is supplied.
  const ctx = opts.ctx || null;
  if (ctx) {
    for (const lit of ctx.forbiddenLiterals) {
      if (!lit.value || lit.value.length < 3) continue;
      if (lit.kind === 'hostname') {
        const re = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(lit.value)}(?![A-Za-z0-9_-])`, 'i');
        if (re.test(text)) record('hostname-leak');
      } else {
        const hay = lit.caseInsensitive ? text.toLowerCase() : text;
        const needle = lit.caseInsensitive ? lit.value.toLowerCase() : lit.value;
        if (hay.includes(needle)) record('identity-path-leak');
      }
    }
  }

  return { ok: findings.length === 0, findings };
}

/**
 * Throw a fail-closed error (`code: 'SECRET_LEAK_BLOCKED'`) if any secret pattern survives in `artifacts`.
 * Callers MUST run this before creating directories or writing any file to disk.
 *
 * @param {Array<{ label: string, text: string }>} artifacts
 * @param {{ ctx?: ReproAnonymizerContext | null }} [opts]
 */
export function assertNoSurvivingSecrets(artifacts, opts = {}) {
  /** @type {Array<{ kind: string, label: string }>} */
  const allFindings = [];
  for (const item of artifacts) {
    const res = scanForSurvivingSecrets(item.text, { ctx: opts.ctx, label: item.label });
    if (!res.ok) allFindings.push(...res.findings);
  }
  if (allFindings.length > 0) {
    const summary = allFindings.map((f) => `${f.label}:${f.kind}`).join(', ');
    const err = new Error(`Fail-closed secret scan blocked write (${summary}). Zero files were written.`);
    /** @type {any} */ (err).code = 'SECRET_LEAK_BLOCKED';
    /** @type {any} */ (err).findings = allFindings;
    throw err;
  }
}
