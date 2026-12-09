// Unified Doctor fixability tiers + Tier 1 (safe-auto) & Tier 2 (confirm-with-diff) fixers (#278, #279)
// Zero runtime dependencies; shell: false everywhere; CodeQL single-FD & atomic 0600 writes.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { IS_WIN, normalizeFsPath } from './platform.js';
import { writeFileAtomic, lstatSafe, realpathSafe, isPathInsideDir } from './fs-safe.js';
import { computeLineDiff, renderUnifiedDiff } from './diff.js';
import { stripAnsi } from './ansi.js';
import { redactSecretsText } from './redaction.js';
import { HARNESS_CATALOG } from './catalog.js';
import {
  TIER3_STANDARDIZED_KINDS,
  TIER3_FILE_BACKED_PREVIEW_KINDS,
  redactDoctorHomePath,
  redactDoctorText,
  buildTier3RemediationSteps,
  getTier3RemediationContract,
  buildRedactedDoctorPreview,
  buildRedactedDoctorHandoffPrompt,
} from './doctor-tier3.js';

export {
  TIER3_STANDARDIZED_KINDS,
  TIER3_FILE_BACKED_PREVIEW_KINDS,
  redactDoctorHomePath,
  redactDoctorText,
  buildTier3RemediationSteps,
  getTier3RemediationContract,
  buildRedactedDoctorPreview,
  buildRedactedDoctorHandoffPrompt,
};

const BACKUP_MOD_URL = new URL('./backup.js', import.meta.url);
const DOCTOR_MOD_URL = new URL('./doctor.js', import.meta.url);
const UPDATER_MOD_URL = new URL('./updater.js', import.meta.url);
const SESSIONS_MOD_URL = new URL('./sessions.js', import.meta.url);
const REGISTRY_MOD_URL = new URL('./registry.js', import.meta.url);
const UTILITIES_MOD_URL = new URL('./utilities.js', import.meta.url);
const CLI_DOCTOR_MOD_URL = new URL('./cli/doctor.js', import.meta.url);

/** @type {Record<string, any>} */
const lazyModCache = {};

async function loadLazyMod(key, url) {
  if (!lazyModCache[key]) {
    lazyModCache[key] = await import(url.href);
  }
  return lazyModCache[key];
}

function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

function isBinaryBufferLocal(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return false;
  const sampleLen = Math.min(buf.length, 8192);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function isRemoteOrWslUncPathLocal(p) {
  if (typeof p !== 'string') return false;
  const t = p.trim();
  return t.startsWith('\\\\') || t.startsWith('//');
}

function quotePosixSingle(str) {
  return `'${String(str ?? '').replace(/'/g, `'\\''`)}'`;
}

const MAX_BACKUP_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB
const DEFAULT_CACHE_BLOAT_BYTES = 250 * 1024 * 1024; // 250 MB (matches doctor.js)
const DEFAULT_STATE_BLOAT_WARN_BYTES = 500 * 1024 * 1024; // 500 MB (matches doctor.js)
const MAX_CACHE_MEASURE_DEPTH = 6;
const MAX_CACHE_MEASURE_ENTRIES = 10000;
const MAX_FIX_TEXT_BYTES = 1024 * 1024; // 1 MiB
const MAX_LOCK_BYTES = 2 * 1024 * 1024;
const MAX_STATE_PRUNE_ENTRIES = 10000;
const MAX_STATE_PRUNE_DEPTH = 6;
const MAX_SKILL_TREE_FILES = 2000;
const MAX_SKILL_TREE_BYTES = 25 * 1024 * 1024;
const DEFAULT_STATE_RETENTION_DAYS = 30;
const DEFAULT_DEBUG_RETENTION_DAYS = 14;
const DEFAULT_STATE_MIN_KEEP = 5;
const GIT_UPDATE_REF_BATCH_SIZE = 200;

const WSL_UNC_RE = /^(?:\\\\|\/\/)(?:wsl\$|wsl\.localhost)(?:[\\/]|$)/i;
const LOCKFILE_NAME_RE = /\.(?:lock|pid)$/i;
const SAFE_CODEX_TURN_DIFF_REF_RE = /^refs\/codex\/turn-diffs\/[A-Za-z0-9._/-]+$/;
const DIRECT_GIT_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
const WIN_CMD_META_RE = /[&|<>^%!\r\n"]/;
const POSIX_SHARED_TMP_ROOT_RE = /^\/(?:private\/)?(?:tmp|var\/tmp|dev\/shm)(?:\/|$)/;
const SECRET_FIELD_KEY_RE =
  /(?:api[_-]?key|app[_-]?key|token|secret|password|passwd|credential|authorization|cookie|bearer|private[_-]?key)/i;
const PRUNABLE_STATE_BLOAT_IDS = new Set(['file-history', 'debug', 'tmp', 'turn-diffs']);
const BUILTIN_HARNESS_IDS = new Set(HARNESS_CATALOG.map((h) => h.id));

const GIT_ENV_OVERRIDES_UPPER = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_PREFIX',
]);

const SENSITIVE_CONTAINER_KEYS_RE = /^(?:env|environment|headers|httpHeaders|http_headers|secrets)$/i;
const BENIGN_MANIFEST_ONLY_REASONS = new Set(['binary', 'exceeds-size-cap', 'ephemeral-cache', 'excluded-dir', 'store-cap']);
const RETENTION_MANAGED_SEGMENT_PAIRS = Object.freeze([
  ['.claude', 'debug'],
  ['.claude', 'file-history'],
  ['.gemini', 'tmp'],
]);

const PROTECTED_AUTH_BASENAMES = new Set([
  '.credentials.json',
  'oauth_creds.json',
  'auth.json',
  'credentials.json',
]);

/**
 * Canonical 3-tier Doctor fixability classification.
 * @typedef {'safe-auto' | 'confirm-with-diff' | 'manual-guided'} FixTier
 */

export const FIX_TIERS = Object.freeze({
  SAFE_AUTO: /** @type {'safe-auto'} */ ('safe-auto'),
  CONFIRM_WITH_DIFF: /** @type {'confirm-with-diff'} */ ('confirm-with-diff'),
  MANUAL_GUIDED: /** @type {'manual-guided'} */ ('manual-guided'),
});

/**
 * Canonical fixability tier map covering EVERY Doctor diagnostic kind in `KIND_RANK`
 * plus TUI kind aliases (`not-in-path`, `arch-mismatch`).
 * @type {Readonly<Record<string, FixTier>>}
 */
export const FIX_TIER_BY_KIND = Object.freeze({
  // Tier 1: deterministic safe auto-fixes
  'auth-perms': 'safe-auto',
  'hook-crlf': 'safe-auto',
  'path-hygiene': 'safe-auto',
  'stale-lock': 'safe-auto',
  artifact: 'safe-auto',
  path: 'safe-auto',
  'not-in-path': 'safe-auto',
  'lsp-off-path': 'safe-auto',
  'cache-bloat': 'safe-auto',
  repair: 'safe-auto',

  // Tier 2: config / skill / state / install mutations requiring preview + confirmation
  'mcp-windows': 'confirm-with-diff',
  'skill-duplicate': 'confirm-with-diff',
  'state-bloat': 'confirm-with-diff',
  'lsp-broken': 'confirm-with-diff',
  toolchain: 'confirm-with-diff',
  duplicate: 'confirm-with-diff',

  // Tier 3: manual-guided diagnostics (never blindly mutated)
  'config-syntax': 'manual-guided',
  'config-secret': 'manual-guided',
  'mcp-broken': 'manual-guided',
  'mcp-live-error': 'manual-guided',
  'mcp-live-timeout': 'manual-guided',
  'mcp-context-cost': 'manual-guided',
  'mcp-live-skipped': 'manual-guided',
  'hook-broken': 'manual-guided',
  'hook-hygiene': 'manual-guided',
  'hook-duplicate': 'manual-guided',
  'instruction-hygiene': 'manual-guided',
  'instruction-shadowing': 'manual-guided',
  'instruction-size': 'manual-guided',
  'project-manifest-invalid': 'manual-guided',
  'project-harness-missing': 'manual-guided',
  'project-harness-version': 'manual-guided',
  'project-mcp-missing': 'manual-guided',
  'project-instruction-missing': 'manual-guided',
  'host-check-skipped': 'manual-guided',
  'gitignore-leak': 'manual-guided',
  'workspace-approval': 'manual-guided',
  'live-auth-expired': 'manual-guided',
  'live-auth-conflict': 'manual-guided',
  'live-auth-status': 'manual-guided',
  arch: 'manual-guided',
  'arch-mismatch': 'manual-guided',
  'hm-shadowed': 'manual-guided',
  'hm-cloud-git': 'manual-guided',
  'skill-override': 'manual-guided',
  'auth-conflict': 'manual-guided',
  'auth-override': 'manual-guided',
  auth: 'manual-guided',
  shim: 'manual-guided',
  'path-pending-restart': 'manual-guided',
});

export const KNOWN_DOCTOR_KINDS = Object.freeze(new Set(Object.keys(FIX_TIER_BY_KIND)));

export const FIXABLE_DOCTOR_KINDS = Object.freeze(
  Object.entries(FIX_TIER_BY_KIND)
    .filter(([, tier]) => tier === 'safe-auto' || tier === 'confirm-with-diff')
    .map(([kind]) => kind)
);

/**
 * Resolve the canonical fixability tier for a Doctor diagnostic kind.
 * @param {string | null | undefined} kind
 * @returns {FixTier}
 */
export function getFixTierForKind(kind) {
  if (typeof kind === 'string' && Object.prototype.hasOwnProperty.call(FIX_TIER_BY_KIND, kind)) {
    return FIX_TIER_BY_KIND[kind];
  }
  return 'manual-guided';
}

/**
 * Returns true if a diagnostic item is a Codex TOML unescaped-Windows-backslash config finding.
 * @param {any} item
 * @returns {boolean}
 */
export function isFixableWinTomlBackslashItem(item) {
  if (!item || typeof item !== 'object') return false;
  if (item.winTomlBackslash === true) return true;
  if (item.kind !== 'config-syntax') return false;
  const cfg = item.configResult;
  if (!cfg || cfg.format !== 'toml') return false;
  const msg = String(cfg.errorMessage || cfg.warnings?.[0]?.message || item.detail || '');
  return /unescaped windows backslash/i.test(msg);
}

/**
 * Item-aware fixability tier resolver used uniformly by diagnostics, summaries, planning, CLI, and TUI.
 * @param {any} item
 * @returns {FixTier}
 */
export function getItemFixTier(item) {
  if (!item || typeof item !== 'object') return FIX_TIERS.MANUAL_GUIDED;
  if (isFixableWinTomlBackslashItem(item)) return FIX_TIERS.CONFIRM_WITH_DIFF;
  if (item.kind === 'path-hygiene' && item.hygieneKind === 'skipped-wsl') {
    return FIX_TIERS.MANUAL_GUIDED;
  }
  if (item.kind === 'cache-bloat') {
    if (item.pruneTarget && item.pruneTarget.canPrune === false) {
      return FIX_TIERS.MANUAL_GUIDED;
    }
    const thresholdBytes =
      Number(item.thresholdBytes || item.pruneTarget?.thresholdBytes || 0) || DEFAULT_CACHE_BLOAT_BYTES;
    const rawCacheBytes =
      item.pruneTarget?.cacheBytes !== undefined
        ? item.pruneTarget.cacheBytes
        : item.harness?.cacheBytes !== undefined
          ? item.harness.cacheBytes
          : item.cacheBytes !== undefined
            ? item.cacheBytes
            : item.sizeBytes;
    const measuredCacheBytes = rawCacheBytes === null || rawCacheBytes === undefined ? 0 : Number(rawCacheBytes);
    const isUnmeasuredOrBelowCacheThreshold = Boolean(
      item.footprintUnscanned ||
      item.pruneTarget?.footprintUnscanned ||
      !(Number.isFinite(measuredCacheBytes) && measuredCacheBytes > thresholdBytes)
    );
    if (isUnmeasuredOrBelowCacheThreshold) {
      return FIX_TIERS.MANUAL_GUIDED;
    }
    const cacheDirs = item.cacheDirs || item.pruneTarget?.cacheDirs || item.harness?.cacheDirs || [];
    if (cacheDirs.length > 0) {
      const analysis = analyzeCacheBloatItem(item);
      if (!analysis.canClearWarning) {
        return FIX_TIERS.MANUAL_GUIDED;
      }
    }
  }
  if (item.kind === 'state-bloat') {
    const sb = item.stateBloat || {};
    if (!PRUNABLE_STATE_BLOAT_IDS.has(String(sb.id || ''))) {
      return FIX_TIERS.MANUAL_GUIDED;
    }
    if (sb.id === 'turn-diffs' && sb.looseRefCount === 0) {
      return FIX_TIERS.MANUAL_GUIDED;
    }
  }
  return getFixTierForKind(item.kind);
}

/**
 * ASCII-safe concise tier badge for TUI & CLI rendering.
 * @param {string | null | undefined} tier
 * @returns {'[auto]' | '[diff]' | '[manual]'}
 */
export function getFixTierBadge(tier) {
  if (tier === 'safe-auto') return '[auto]';
  if (tier === 'confirm-with-diff') return '[diff]';
  return '[manual]';
}

/**
 * Human-readable label for a fixability tier.
 * @param {string | null | undefined} tier
 * @returns {string}
 */
export function getFixTierLabel(tier) {
  if (tier === 'safe-auto') return 'Safe auto-fix';
  if (tier === 'confirm-with-diff') return 'Confirm with diff';
  return 'Manual guided';
}

/**
 * Returns true if `kind` is a known Doctor diagnostic kind.
 * @param {string | null | undefined} kind
 * @returns {boolean}
 */
export function isValidDoctorKind(kind) {
  return typeof kind === 'string' && KNOWN_DOCTOR_KINDS.has(kind);
}

/**
 * Count Doctor items by fixability tier.
 * @param {Array<any>} items
 * @returns {{ 'safe-auto': number, 'confirm-with-diff': number, 'manual-guided': number }}
 */
export function summarizeFixTiers(items) {
  const byTier = {
    'safe-auto': 0,
    'confirm-with-diff': 0,
    'manual-guided': 0,
  };
  for (const it of items || []) {
    if (!it || typeof it !== 'object') continue;
    const tier =
      it.fixTier === 'safe-auto' || it.fixTier === 'confirm-with-diff' || it.fixTier === 'manual-guided'
        ? it.fixTier
        : getItemFixTier(it);
    byTier[tier]++;
  }
  return byTier;
}

/**
 * Returns true if a specific Doctor item has an automated Tier 1 or Tier 2 fixer available.
 * @param {any} item
 * @returns {boolean}
 */
export function isItemAutoFixable(item) {
  if (!item || typeof item !== 'object') return false;
  if (isFixableWinTomlBackslashItem(item)) return true;
  if (getItemFixTier(item) === FIX_TIERS.MANUAL_GUIDED) return false;
  switch (item.kind) {
    case 'auth-perms':
      return Boolean(item.path);
    case 'hook-crlf':
      return Boolean(item.path);
    case 'path-hygiene':
      return item.hygieneKind === 'dead' || item.hygieneKind === 'duplicates';
    case 'stale-lock':
      return Boolean(item.removeLockTarget?.path || item.path);
    case 'artifact':
      return Boolean(item.artifact || item.path);
    case 'path':
    case 'not-in-path':
      return Boolean(item.addPathDir || item.harness?.addToPathAction?.dir || item.harness?.activeDir);
    case 'lsp-off-path':
      return Boolean(item.addPathDir);
    case 'cache-bloat':
      return Boolean(item.pruneTarget?.canPrune && (item.cacheDirs?.length || item.pruneTarget?.cacheDirs?.length));
    case 'repair':
      return Boolean(item.harness?.repairAction?.cmd);
    case 'mcp-windows':
      return Boolean(item.path);
    case 'skill-duplicate':
      return Boolean(item.skill?.paths?.length >= 2);
    case 'state-bloat':
      return PRUNABLE_STATE_BLOAT_IDS.has(String(item.stateBloat?.id || ''));
    case 'lsp-broken':
    case 'toolchain':
      return true;
    case 'duplicate':
      return Boolean(item.duplicate?.removeAction);
    default:
      return false;
  }
}

function isWslUncPathLocal(p) {
  return typeof p === 'string' && WSL_UNC_RE.test(p.trim());
}

/**
 * Single-FD bounded read (CodeQL-safe: never lstat + readFileSync).
 * Refuses symlinks via O_NOFOLLOW on POSIX AND lstat+opened-FD identity check when O_NOFOLLOW is unavailable (Windows).
 *
 * @param {string} targetPath
 * @param {number} [maxBytes]
 * @param {any} [fsOps]
 */
function readFileSingleFd(targetPath, maxBytes = MAX_FIX_TEXT_BYTES, fsOps = fs) {
  if (typeof targetPath !== 'string' || !targetPath.trim() || targetPath.includes('\0')) {
    return { ok: false, error: 'Invalid file path' };
  }
  if (isRemoteOrWslUncPathLocal(targetPath) || isWslUncPathLocal(targetPath)) {
    return { ok: false, error: 'Refusing to modify remote/UNC/WSL path' };
  }
  const resolved = path.resolve(targetPath.trim());
  const noFollow = typeof fsOps.constants?.O_NOFOLLOW === 'number' ? fsOps.constants.O_NOFOLLOW : 0;
  const nonBlock = typeof fsOps.constants?.O_NONBLOCK === 'number' ? fsOps.constants.O_NONBLOCK : 0;
  const flags = (fsOps.constants?.O_RDONLY ?? 0) | noFollow | nonBlock;

  // On platforms without O_NOFOLLOW (Windows), pre-check leaf symlink via lstatSync and verify identity against fstatSync
  let preLstat = null;
  if (noFollow === 0 && typeof fsOps.lstatSync === 'function') {
    try {
      preLstat = fsOps.lstatSync(resolved);
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
    if (preLstat.isSymbolicLink()) {
      return { ok: false, error: 'Refusing to modify symlink target' };
    }
    if (!preLstat.isFile()) {
      return { ok: false, error: 'Target is not a regular file' };
    }
  }

  let fd;
  try {
    fd = fsOps.openSync(resolved, flags);
    const st = fsOps.fstatSync(fd);
    if (typeof st.isSymbolicLink === 'function' && st.isSymbolicLink()) {
      return { ok: false, error: 'Refusing to modify symlink target' };
    }
    if (!st.isFile()) {
      return { ok: false, error: 'Target is not a regular file' };
    }
    if (preLstat) {
      const sameIdentity =
        (preLstat.ino === 0 || (st.ino === preLstat.ino && st.dev === preLstat.dev)) &&
        st.size === preLstat.size;
      if (!sameIdentity) {
        return { ok: false, error: 'Target changed concurrently while opening file' };
      }
    }
    if (st.size > maxBytes) {
      return { ok: false, error: `File exceeds ${formatBytes(maxBytes)} safety limit` };
    }
    const chunks = [];
    let total = 0;
    const chunkBuf = Buffer.allocUnsafe(16384);
    while (true) {
      const n = fsOps.readSync(fd, chunkBuf, 0, chunkBuf.length, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) {
        return { ok: false, error: `File exceeds ${formatBytes(maxBytes)} safety limit` };
      }
      chunks.push(Buffer.from(chunkBuf.subarray(0, n)));
    }
    const buf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
    return {
      ok: true,
      path: resolved,
      buf,
      mode: st.mode,
      stat: st,
      sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    };
  } catch (err) {
    if (err?.code === 'ELOOP') {
      return { ok: false, error: 'Refusing to modify symlink target' };
    }
    return { ok: false, error: err?.message || String(err) };
  } finally {
    if (fd !== undefined) {
      try {
        fsOps.closeSync(fd);
      } catch {}
    }
  }
}

/**
 * Verify that neither `targetPath` nor any ancestor between `anchorDir` and `targetPath` is a symlink/junction,
 * and that the canonical realpath stays inside `anchorDir`.
 *
 * @param {string} anchorDir
 * @param {string} targetPath
 * @param {string} [label]
 * @param {string} [platform]
 * @feature config-writes
 * @boundary Verifies that a mutation target and all ancestors inside a trusted root contain no symlinks or junctions and stay within the root realpath.
 */
export function verifyNoSymlinkedAncestors(anchorDir, targetPath, label = 'target', platform = process.platform) {
  if (!anchorDir || !targetPath) {
    return { ok: false, error: `Invalid ${label} path` };
  }
  const absAnchor = path.resolve(anchorDir);
  const absTarget = path.resolve(targetPath);
  if (!isPathInsideDir(absTarget, absAnchor, platform)) {
    return { ok: false, error: `Refusing ${label} outside trusted root (${absAnchor})` };
  }
  const rel = path.relative(absAnchor, absTarget);
  const segs = rel ? rel.split(path.sep).filter(Boolean) : [];
  let cur = absAnchor;
  for (const seg of segs) {
    cur = path.join(cur, seg);
    const lst = lstatSafe(cur);
    if (!lst) {
      return { ok: false, error: `${label} path not found on disk (${cur})` };
    }
    if (lst.isSymbolicLink()) {
      return { ok: false, error: `Refusing symlinked ${label} or ancestor (${cur})` };
    }
  }
  const realAnchor = realpathSafe(absAnchor);
  const realTarget = realpathSafe(absTarget);
  if (!realAnchor || !realTarget || !isPathInsideDir(realTarget, realAnchor, platform)) {
    return { ok: false, error: `${label} realpath escapes trusted root` };
  }
  return { ok: true, realDir: realTarget, resolvedPath: absTarget };
}

/**
 * Structurally mask `env`, `headers`, and secret-like key values inside JSON/JSONC or TOML text
 * BEFORE computing unified diffs so unknown secret keys (e.g. `env.DD_APP_KEY`) never leak into previews.
 *
 * @param {string} rawText
 * @param {{ isToml?: boolean }} [opts]
 * @returns {string}
 * @feature secret-redaction
 * @boundary Structurally masks env, headers, and secret-like keys in JSON/JSONC/TOML configs before rendering unified diff previews.
 */
export function redactStructuredConfigForDiff(rawText, opts = {}) {
  const src = String(rawText ?? '');
  if (!src) return '';

  if (opts.isToml) {
    const lines = src.split(/\r?\n/);
    let inSensitiveSection = false;
    let inSensitiveInlineTable = false;
    let inlineBraceDepth = 0;
    const out = lines.map((line) => {
      const trimmed = line.trim();
      if (inSensitiveInlineTable) {
        for (const ch of line) {
          if (ch === '{') inlineBraceDepth++;
          else if (ch === '}') inlineBraceDepth--;
        }
        if (inlineBraceDepth <= 0) {
          inSensitiveInlineTable = false;
          inlineBraceDepth = 0;
          return '  # [REDACTED] }';
        }
        return '  # [REDACTED]';
      }
      const secMatch = trimmed.match(/^\[([^\]]+)\]/);
      if (secMatch) {
        const sec = secMatch[1].toLowerCase();
        inSensitiveSection = /(?:^|\.)(?:env|environment|headers|http_headers|httpheaders|auth|secrets?)(?:\.|$)/.test(sec);
        return line;
      }
      if (!trimmed || trimmed.startsWith('#')) return line;
      const kvMatch = line.match(
        /^(\s*((?:"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)(?:\s*\.\s*(?:"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+))*)\s*=\s*)(.+)$/
      );
      if (!kvMatch) return line;
      const [, prefix, rawKeyPath, rhs] = kvMatch;
      const keySegments = (rawKeyPath.match(/"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+/g) || []).map((seg) => {
        if ((seg.startsWith('"') && seg.endsWith('"')) || (seg.startsWith("'") && seg.endsWith("'"))) {
          return seg.slice(1, -1);
        }
        return seg;
      });
      const isSensitiveKey =
        inSensitiveSection ||
        keySegments.some((seg) => SENSITIVE_CONTAINER_KEYS_RE.test(seg) || SECRET_FIELD_KEY_RE.test(seg));
      if (isSensitiveKey) {
        const trimmedRhs = rhs.trim();
        if (trimmedRhs.startsWith('{')) {
          let depth = 0;
          for (const ch of trimmedRhs) {
            if (ch === '{') depth++;
            else if (ch === '}') depth--;
          }
          if (depth > 0) {
            inSensitiveInlineTable = true;
            inlineBraceDepth = depth;
            return `${prefix}{ # [REDACTED]`;
          }
          return `${prefix}{ "[REDACTED]" = "[REDACTED]" }`;
        }
        return `${prefix}"[REDACTED]"`;
      }
      return line;
    });
    return redactSecretsText(out.join('\n'));
  }

  // Primary JSON/JSONC structural redaction using parsed AST spans (handles comments between key & colon, e.g. "env" /* note */ : { ... }, and `environment` alias!)
  try {
    const ast = parseJsoncWithSpans(src);
    /** @type {Array<{ start: number, end: number, text: string }>} */
    const maskEdits = [];
    const walk = (node, maskAll) => {
      if (!node) return;
      if (node.type === 'object') {
        for (const p of node.props) {
          const isSensContainer = SENSITIVE_CONTAINER_KEYS_RE.test(p.key);
          const isSensKey = SECRET_FIELD_KEY_RE.test(p.key);
          if (maskAll || isSensContainer || isSensKey) {
            if (p.valNode.type === 'object') {
              walk(p.valNode, true);
            } else if (p.valNode.type === 'array') {
              walk(p.valNode, true);
            } else if (p.valNode.type === 'string') {
              maskEdits.push({ start: p.valNode.start, end: p.valNode.end, text: '"[REDACTED]"' });
            }
          } else {
            walk(p.valNode, false);
          }
        }
      } else if (node.type === 'array') {
        for (const item of node.items) {
          if (maskAll && item.type === 'string') {
            maskEdits.push({ start: item.start, end: item.end, text: '"[REDACTED]"' });
          } else {
            walk(item, maskAll);
          }
        }
      }
    };
    walk(ast, false);
    if (maskEdits.length > 0) {
      maskEdits.sort((a, b) => b.start - a.start);
      let masked = src;
      for (const ed of maskEdits) {
        masked = masked.slice(0, ed.start) + ed.text + masked.slice(ed.end);
      }
      return redactSecretsText(masked);
    }
    return redactSecretsText(src);
  } catch {
    // Fallback to secret text redaction if JSONC cannot be parsed
    return redactSecretsText(src);
  }
}

/**
 * Build a redacted unified diff preview between `beforeText` and `afterText`.
 * Structurally masks sensitive config values AND redacts secrets BEFORE computing line diffs.
 *
 * @param {string} beforeText
 * @param {string} afterText
 * @param {{ filePath?: string, maxLines?: number, isToml?: boolean }} [opts]
 */
export function buildRedactedUnifiedDiff(beforeText, afterText, opts = {}) {
  const isToml = Boolean(opts.isToml || (opts.filePath && /\.toml$/i.test(opts.filePath)));
  const safeBefore = redactStructuredConfigForDiff(String(beforeText ?? ''), { isToml });
  const safeAfter = redactStructuredConfigForDiff(String(afterText ?? ''), { isToml });
  const diff = computeLineDiff(safeBefore, safeAfter);
  const maxLines = Number.isFinite(opts.maxLines) && opts.maxLines > 0 ? opts.maxLines : 80;
  const rendered = renderUnifiedDiff(diff, {
    changesOnly: true,
    contextLines: 2,
    leftLabel: opts.filePath ? `a/${path.basename(opts.filePath)}` : 'before',
    rightLabel: opts.filePath ? `b/${path.basename(opts.filePath)}` : 'after',
  });
  const plainLines = (Array.isArray(rendered) ? rendered : []).map((l) => stripAnsi(String(l)));
  const truncated = plainLines.length > maxLines || Boolean(diff?.truncated);
  const diffLines = plainLines.slice(0, maxLines);
  if (plainLines.length > maxLines) {
    diffLines.push(`... (${plainLines.length - maxLines} more diff line(s) truncated)`);
  }
  return {
    diffLines,
    diffText: diffLines.join('\n'),
    truncated,
    stats: diff?.stats || { added: 0, removed: 0, unchanged: 0 },
  };
}

function isWorkspaceScopedItem(item) {
  if (!item || typeof item !== 'object') return false;
  const scopes = [item.scope, item.hook?.scope, item.configResult?.scope];
  return scopes.some((s) => typeof s === 'string' && /^(?:workspace|project)$/i.test(s.trim()));
}

function mergeExtraAllowedRoots(existing, ...anchors) {
  const out = [];
  const seen = new Set();
  for (const r of [...(Array.isArray(existing) ? existing : []), ...anchors]) {
    if (typeof r !== 'string' || !r.trim()) continue;
    const abs = path.resolve(r.trim());
    const key = normalizeFsPath(abs);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(abs);
    }
  }
  return out;
}

/**
 * Execute pre-mutation backup and strictly verify completeness before destructive changes.
 * Aborts if backup fails, lacks a snapshot ID, skips any unexpected target asset, or omits requested files.
 *
 * @param {string} actionName
 * @param {string[]} targetPaths
 * @param {any} [opts]
 */
async function invokeBackupStrict(actionName, targetPaths, opts = {}) {
  const usingCustomMock = typeof opts.createBackup === 'function';
  let fn = opts.createBackup;
  if (!usingCustomMock) {
    const backupMod = await loadLazyMod('backup', BACKUP_MOD_URL);
    fn = backupMod.createPreMutationBackup;
  }
  const stopAtStoreCap = opts.stopAtStoreCap === true;
  const extraAllowedRoots = mergeExtraAllowedRoots(opts.extraAllowedRoots);
  const backupCallOpts = {
    note: opts.note || `Before ${actionName}`,
    ...(opts.configDir ? { configDir: opts.configDir } : {}),
    ...(opts.backupDir ? { backupDir: opts.backupDir } : {}),
    ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
    ...(extraAllowedRoots.length > 0 ? { extraAllowedRoots } : {}),
    ...(Number.isFinite(Number(opts.maxStoreBytes)) && Number(opts.maxStoreBytes) > 0
      ? { maxStoreBytes: Math.floor(Number(opts.maxStoreBytes)) }
      : {}),
    ...(Number.isFinite(Number(opts.maxSnapshotCompressedBytes)) && Number(opts.maxSnapshotCompressedBytes) > 0
      ? { maxSnapshotCompressedBytes: Math.floor(Number(opts.maxSnapshotCompressedBytes)) }
      : {}),
    ...(stopAtStoreCap ? { stopAtStoreCap: true } : {}),
  };
  try {
    const res = await Promise.resolve(fn(actionName, targetPaths, backupCallOpts));
    if (!res?.ok) {
      return {
        ok: false,
        backupId: null,
        snapshot: null,
        storeCapExhausted: false,
        storeCapSkipped: [],
        error: res?.error || 'Pre-mutation backup failed to create a snapshot',
      };
    }

    if (stopAtStoreCap && !res.snapshot && res.storeCapExhausted) {
      const skippedAll = Array.isArray(res.skipped) ? res.skipped : [];
      const unexpectedSkipped = skippedAll.filter((s) => s?.reason !== 'store-cap');
      if (unexpectedSkipped.length > 0) {
        return {
          ok: false,
          backupId: null,
          snapshot: null,
          storeCapExhausted: true,
          storeCapSkipped: [],
          error: `Pre-mutation backup skipped ${unexpectedSkipped.length} asset(s) (incomplete backup)`,
        };
      }
      return {
        ok: true,
        backupId: null,
        snapshot: null,
        storeCapExhausted: true,
        storeCapSkipped: skippedAll,
        error: null,
      };
    }

    const backupId = res.snapshot?.id ? String(res.snapshot.id) : null;
    if (!backupId) {
      return {
        ok: false,
        backupId: null,
        snapshot: null,
        storeCapExhausted: false,
        storeCapSkipped: [],
        error: res?.error || 'Pre-mutation backup failed to create a snapshot',
      };
    }
    const skipped = Array.isArray(res.snapshot?.skipped) ? res.snapshot.skipped : [];
    const storeCapSkipped = stopAtStoreCap ? skipped.filter((s) => s?.reason === 'store-cap') : [];
    const unexpectedSkipped = stopAtStoreCap ? skipped.filter((s) => s?.reason !== 'store-cap') : skipped;
    if (unexpectedSkipped.length > 0) {
      return {
        ok: false,
        backupId,
        snapshot: res.snapshot || null,
        storeCapExhausted: Boolean(res.storeCapExhausted),
        storeCapSkipped,
        error: `Pre-mutation backup skipped ${unexpectedSkipped.length} asset(s) (incomplete backup)`,
      };
    }
    // For real backup store runs, verify every requested file/dir target is actually represented in entries (or store-cap skipped when stopAtStoreCap)
    if (!usingCustomMock && Array.isArray(res.snapshot?.entries)) {
      const capturedPaths = new Set(
        res.snapshot.entries
          .filter((e) => typeof e?.path === 'string')
          .map((e) => normalizeFsPath(path.resolve(e.path)))
      );
      const storeCapKeys = new Set(
        storeCapSkipped
          .filter((s) => typeof s?.path === 'string')
          .map((s) => normalizeFsPath(path.resolve(s.path)))
      );
      for (const tp of targetPaths) {
        const abs = path.resolve(tp);
        const norm = normalizeFsPath(abs);
        if (storeCapKeys.has(norm)) continue;
        const lst = lstatSafe(abs);
        if (lst?.isDirectory()) {
          const hasAnyUnder = [...capturedPaths].some((cp) => cp === norm || cp.startsWith(norm + path.sep));
          if (!hasAnyUnder) {
            return { ok: false, backupId, error: `Backup snapshot did not capture directory ${abs}` };
          }
        } else if (!capturedPaths.has(norm)) {
          return { ok: false, backupId, error: `Backup snapshot did not capture file ${abs}` };
        }
      }
    }
    return {
      ok: true,
      backupId,
      snapshot: res.snapshot || null,
      storeCapExhausted: Boolean(res.storeCapExhausted || storeCapSkipped.length > 0),
      storeCapSkipped,
      error: null,
    };
  } catch (err) {
    return {
      ok: false,
      backupId: null,
      snapshot: null,
      storeCapExhausted: false,
      storeCapSkipped: [],
      error: err?.message || String(err),
    };
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// Tier 1 Fixer 1: auth-perms (POSIX symlink-safe single-FD fchmod 0600)
// ═════════════════════════════════════════════════════════════════════════════

function planAuthPermsFix(item, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const fsOps = opts.fsOps || fs;
  const targetPath = typeof item?.path === 'string' ? item.path.trim() : '';
  const base = {
    kind: 'auth-perms',
    key: item?.key || `auth-perms:${targetPath}`,
    title: item?.title || 'Restrict credential permissions',
    fixTier: FIX_TIERS.SAFE_AUTO,
    targetPath,
    item,
  };

  if (!targetPath || targetPath.includes('\0')) {
    return { ...base, ok: false, status: 'failed', error: 'Missing credential file path' };
  }
  if (isRemoteOrWslUncPathLocal(targetPath) || isWslUncPathLocal(targetPath)) {
    return { ...base, ok: false, status: 'failed', error: 'Refusing remote/UNC/WSL path' };
  }
  if (platform === 'win32') {
    return {
      ...base,
      ok: true,
      status: 'skipped',
      reason: 'POSIX chmod 0600 is not applicable on Windows',
    };
  }

  const resolved = path.resolve(targetPath);
  const noFollow = typeof fsOps.constants?.O_NOFOLLOW === 'number' ? fsOps.constants.O_NOFOLLOW : 0;
  const nonBlock = typeof fsOps.constants?.O_NONBLOCK === 'number' ? fsOps.constants.O_NONBLOCK : 0;
  const flags = (fsOps.constants?.O_RDONLY ?? 0) | noFollow | nonBlock;
  let fd;
  try {
    fd = fsOps.openSync(resolved, flags);
    const st = fsOps.fstatSync(fd);
    if (typeof st.isSymbolicLink === 'function' && st.isSymbolicLink()) {
      return { ...base, ok: false, status: 'failed', error: 'Refusing to chmod symlinked credential file' };
    }
    if (!st.isFile()) {
      return { ...base, ok: false, status: 'failed', error: 'Refusing to chmod non-regular file or directory' };
    }
    const modeBits = Number(st.mode) & 0o777;
    const fromMode = modeBits.toString(8).padStart(3, '0');
    if ((modeBits & 0o077) === 0) {
      return {
        ...base,
        ok: true,
        status: 'noop',
        fromMode,
        toMode: '600',
        reason: `Permissions already owner-only (${fromMode})`,
      };
    }
    return {
      ...base,
      ok: true,
      status: 'planned',
      targetPath: resolved,
      fromMode,
      toMode: '600',
      summary: `chmod 0600 ${resolved} (currently ${fromMode})`,
      previewLines: [`File: ${resolved}`, `Mode: ${fromMode} -> 600 (owner read/write only)`],
    };
  } catch (err) {
    if (err?.code === 'ELOOP') {
      return { ...base, ok: false, status: 'failed', error: 'Refusing to chmod symlinked credential file (ELOOP)' };
    }
    return { ...base, ok: false, status: 'failed', error: err?.message || String(err) };
  } finally {
    if (fd !== undefined) {
      try {
        fsOps.closeSync(fd);
      } catch {}
    }
  }
}

function applyAuthPermsFix(plan, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const fsOps = opts.fsOps || fs;
  if (platform === 'win32') {
    return {
      ...plan,
      ok: true,
      status: 'skipped',
      message: 'POSIX chmod 0600 is not applicable on Windows',
    };
  }
  const resolved = path.resolve(plan.targetPath);
  const noFollow = typeof fsOps.constants?.O_NOFOLLOW === 'number' ? fsOps.constants.O_NOFOLLOW : 0;
  const nonBlock = typeof fsOps.constants?.O_NONBLOCK === 'number' ? fsOps.constants.O_NONBLOCK : 0;
  const flags = (fsOps.constants?.O_RDONLY ?? 0) | noFollow | nonBlock;
  let fd;
  try {
    fd = fsOps.openSync(resolved, flags);
    const st = fsOps.fstatSync(fd);
    if (typeof st.isSymbolicLink === 'function' && st.isSymbolicLink()) {
      return { ...plan, ok: false, status: 'failed', error: 'Refusing to chmod symlinked credential file' };
    }
    if (!st.isFile()) {
      return { ...plan, ok: false, status: 'failed', error: 'Refusing to chmod non-regular file or directory' };
    }
    const modeBits = Number(st.mode) & 0o777;
    if ((modeBits & 0o077) === 0) {
      return { ...plan, ok: true, status: 'noop', message: 'Permissions already owner-only' };
    }
    if (typeof fsOps.fchmodSync !== 'function') {
      return { ...plan, ok: false, status: 'failed', error: 'fchmodSync unavailable on this runtime' };
    }
    fsOps.fchmodSync(fd, 0o600);
    return {
      ...plan,
      ok: true,
      status: 'applied',
      message: `Restricted ${path.basename(resolved)} permissions from ${modeBits.toString(8).padStart(3, '0')} to 600`,
    };
  } catch (err) {
    if (err?.code === 'ELOOP') {
      return { ...plan, ok: false, status: 'failed', error: 'Refusing to chmod symlinked credential file (ELOOP)' };
    }
    return { ...plan, ok: false, status: 'failed', error: err?.message || String(err) };
  } finally {
    if (fd !== undefined) {
      try {
        fsOps.closeSync(fd);
      } catch {}
    }
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// Tier 1 Fixer 2: hook-crlf (lossless byte-level CRLF -> LF, preserving mode)
// ═════════════════════════════════════════════════════════════════════════════

/**
 * Replace `\r\n` (`0x0d 0x0a`) byte pairs with `\n` (`0x0a`) directly on a Buffer
 * without UTF-8 transcoding (preserves arbitrary non-UTF-8 bytes losslessly).
 *
 * @param {Buffer} buf
 * @returns {{ outBuf: Buffer, crlfCount: number }}
 */
export function stripCrlfBuffer(buf) {
  let crlfCount = 0;
  for (let i = 0; i < buf.length - 1; i++) {
    if (buf[i] === 0x0d && buf[i + 1] === 0x0a) crlfCount++;
  }
  if (crlfCount === 0) return { outBuf: buf, crlfCount: 0 };
  const outBuf = Buffer.allocUnsafe(buf.length - crlfCount);
  let dst = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0d && i + 1 < buf.length && buf[i + 1] === 0x0a) {
      continue;
    }
    outBuf[dst++] = buf[i];
  }
  return { outBuf, crlfCount };
}

function planHookCrlfFix(item, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const targetPath = typeof item?.path === 'string' ? item.path.trim() : '';
  const base = {
    kind: 'hook-crlf',
    key: item?.key || `hook-crlf:${targetPath}`,
    title: item?.title || 'Normalize hook CRLF line endings',
    fixTier: FIX_TIERS.SAFE_AUTO,
    targetPath,
    item,
  };
  const isWorkspaceScoped = isWorkspaceScopedItem(item);
  let workspaceAnchor = null;
  if (isWorkspaceScoped) {
    workspaceAnchor = path.resolve(opts.cwd || process.cwd());
    const anc = verifyNoSymlinkedAncestors(workspaceAnchor, targetPath, 'workspace hook script', platform);
    if (!anc.ok) {
      return { ...base, ok: false, status: 'failed', error: anc.error };
    }
  } else if (opts.cwd && targetPath) {
    const candidateAnchor = path.resolve(opts.cwd);
    if (isPathInsideDir(path.resolve(targetPath), candidateAnchor, platform)) {
      const anc = verifyNoSymlinkedAncestors(candidateAnchor, targetPath, 'workspace hook script', platform);
      if (anc.ok) {
        workspaceAnchor = candidateAnchor;
      }
    }
  }

  const read = readFileSingleFd(targetPath, MAX_FIX_TEXT_BYTES, opts.fsOps || fs);
  if (!read.ok) {
    return { ...base, ok: false, status: 'failed', error: read.error };
  }
  if (isBinaryBufferLocal(read.buf)) {
    return { ...base, ok: false, status: 'failed', error: 'Refusing to modify binary file' };
  }
  const { crlfCount } = stripCrlfBuffer(read.buf);
  if (crlfCount === 0) {
    return { ...base, ok: true, status: 'noop', crlfCount: 0, reason: 'Hook script already uses LF line endings' };
  }
  const modeBits = (Number(read.mode) & 0o777) || 0o755;
  return {
    ...base,
    ok: true,
    status: 'planned',
    targetPath: read.path,
    ...(workspaceAnchor ? { workspaceAnchor } : {}),
    beforeSha256: read.sha256,
    crlfCount,
    preserveMode: modeBits,
    summary: `Convert ${crlfCount} CRLF line ending(s) to LF in ${read.path} (preserving mode ${modeBits.toString(8).padStart(3, '0')})`,
    previewLines: [
      `Script: ${read.path}`,
      `Change: Normalize ${crlfCount} CRLF (\\r\\n) line ending(s) to LF (\\n)`,
      `Mode:   Preserve ${modeBits.toString(8).padStart(3, '0')} + pre-mutation backup`,
    ],
  };
}

async function applyHookCrlfFix(plan, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const workspaceAnchor =
    plan.workspaceAnchor ||
    (isWorkspaceScopedItem(plan.item)
      ? path.resolve(opts.cwd || process.cwd())
      : opts.cwd && isPathInsideDir(path.resolve(plan.targetPath), path.resolve(opts.cwd), platform)
        ? path.resolve(opts.cwd)
        : null);
  if (workspaceAnchor) {
    const anc = verifyNoSymlinkedAncestors(workspaceAnchor, plan.targetPath, 'workspace hook script', platform);
    if (!anc.ok) {
      return { ...plan, ok: false, status: 'failed', error: `Aborted: ${anc.error}` };
    }
  }
  const read = readFileSingleFd(plan.targetPath, MAX_FIX_TEXT_BYTES, opts.fsOps || fs);
  if (!read.ok) {
    return { ...plan, ok: false, status: 'failed', error: read.error };
  }
  if (isBinaryBufferLocal(read.buf)) {
    return { ...plan, ok: false, status: 'failed', error: 'Refusing to modify binary file' };
  }
  if (plan.beforeSha256 && read.sha256 !== plan.beforeSha256) {
    return { ...plan, ok: false, status: 'failed', error: 'Aborted: hook script changed on disk since planning' };
  }
  const { outBuf, crlfCount } = stripCrlfBuffer(read.buf);
  if (crlfCount === 0) {
    return { ...plan, ok: true, status: 'noop', message: 'Hook script already uses LF line endings' };
  }
  const preserveMode = (Number(read.mode) & 0o777) || 0o755;

  const backup = await invokeBackupStrict('doctor-fix-hook-crlf', [read.path], {
    ...opts,
    ...(workspaceAnchor ? { extraAllowedRoots: mergeExtraAllowedRoots(opts.extraAllowedRoots, workspaceAnchor) } : {}),
    note: `Before normalizing CRLF line endings in ${path.basename(read.path)}`,
  });
  if (!backup.ok) {
    return { ...plan, ok: false, status: 'failed', error: `Aborted: ${backup.error}` };
  }

  // Re-verify workspace boundary and identity immediately before atomic write after backup completes
  if (workspaceAnchor) {
    const postAnc = verifyNoSymlinkedAncestors(workspaceAnchor, plan.targetPath, 'workspace hook script', platform);
    if (!postAnc.ok) {
      return { ...plan, ok: false, status: 'failed', error: `Aborted after backup: ${postAnc.error}` };
    }
  }
  const postRead = readFileSingleFd(plan.targetPath, MAX_FIX_TEXT_BYTES, opts.fsOps || fs);
  if (!postRead.ok || postRead.sha256 !== read.sha256) {
    return { ...plan, ok: false, status: 'failed', error: 'Aborted: hook script changed while backup ran' };
  }

  try {
    writeFileAtomic(read.path, outBuf, {
      mode: preserveMode,
      platform,
      tmpPrefix: '.hm-hook-lf',
    });
    return {
      ...plan,
      ok: true,
      status: 'applied',
      crlfCount,
      backupId: backup.backupId,
      message: `Normalized ${crlfCount} CRLF line ending(s) to LF in ${path.basename(read.path)} (backup: ${backup.backupId})`,
    };
  } catch (err) {
    return { ...plan, ok: false, status: 'failed', error: err?.message || String(err) };
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// Tier 1 Fixer 3: path-hygiene (dedupe + prune dead User PATH preserving REG_EXPAND_SZ)
// ═════════════════════════════════════════════════════════════════════════════

const WIN_READ_USER_PATH_PS = [
  `$ErrorActionPreference = 'Stop'`,
  `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)`,
  `$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $false)`,
  `$machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')`,
  `try {`,
  `  $val = if ($k) { $k.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) }`,
  `  $kind = if ($null -eq $val) { 'ExpandString' } else { $k.GetValueKind('Path').ToString() }`,
  `  @{ value = [string]$val; kind = $kind; machine = [string]$machine } | ConvertTo-Json -Compress`,
  `} finally { if ($k) { $k.Close() } }`,
].join('\n');

const WIN_WRITE_USER_PATH_PS = [
  `$ErrorActionPreference = 'Stop'`,
  `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)`,
  `$newVal = $env:HM_NEW_USER_PATH`,
  `if ($null -eq $newVal) { Write-Error 'Missing HM_NEW_USER_PATH'; exit 1 }`,
  `if ($newVal -match '[\\x00-\\x1f\\x7f]') { Write-Error 'Invalid control character in HM_NEW_USER_PATH'; exit 1 }`,
  `$kindName = if ($env:HM_NEW_USER_PATH_KIND -eq 'String') { 'String' } else { 'ExpandString' }`,
  `$kind = [Microsoft.Win32.RegistryValueKind]::$kindName`,
  `$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)`,
  `if (-not $k) { Write-Error 'Unable to open HKCU\\Environment'; exit 1 }`,
  `try {`,
  `  $k.SetValue('Path', $newVal, $kind)`,
  `  $verifyVal = [string]$k.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)`,
  `  $verifyKind = $k.GetValueKind('Path').ToString()`,
  `  if ($verifyVal -ne $newVal -or $verifyKind -ne $kindName) { throw 'Registry write verification mismatch' }`,
  `} catch {`,
  `  Write-Error $_.Exception.Message`,
  `  exit 1`,
  `} finally { $k.Close() }`,
  `Write-Output 'OK'`,
].join('\n');

/**
 * Quote-aware PATH splitter that preserves quoted Windows entries containing semicolons
 * (e.g. `"C:\dir;with;semi"`).
 *
 * @param {string} rawPath
 * @param {string} delimiter
 * @returns {Array<{ raw: string, unquoted: string }>}
 */
function splitPathQuoteAware(rawPath, delimiter) {
  const s = String(rawPath || '');
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
      cur += ch;
      continue;
    }
    if (ch === delimiter && !inQuotes) {
      const trimmed = cur.trim();
      if (trimmed) {
        const unquoted = trimmed.replace(/^"|"$/g, '').trim();
        if (unquoted) out.push({ raw: trimmed, unquoted });
      }
      cur = '';
      continue;
    }
    cur += ch;
  }
  const tail = cur.trim();
  if (tail) {
    const unquoted = tail.replace(/^"|"$/g, '').trim();
    if (unquoted) out.push({ raw: tail, unquoted });
  }
  return out;
}

function expandWindowsEnvVars(entry, envObj) {
  const upperMap = new Map();
  for (const [k, v] of Object.entries(envObj || {})) {
    if (typeof v === 'string') upperMap.set(k.toUpperCase(), v);
  }
  let hasUnresolved = false;
  const expanded = String(entry).replace(/%([^%]+)%/g, (match, varName) => {
    const val = upperMap.get(String(varName).toUpperCase());
    if (val === undefined) {
      hasUnresolved = true;
      return match;
    }
    return val;
  });
  return { expanded, hasUnresolved };
}

/**
 * Pure deterministic cleaner for Windows User PATH strings.
 * Preserves unexpanded `%VAR%` tokens, WSL/remote UNC entries, relative paths,
 * unresolved `%VAR%` entries, offline/unmounted drive entries (where the drive root cannot be stat'd),
 * and inaccessible/indeterminate directories (only prunes provably missing ENOENT/ENOTDIR local absolute dirs on online drives).
 *
 * @param {string} rawUserPath
 * @param {{ platform?: string, env?: Record<string, string | undefined>, statFn?: (p: string) => any, fsOps?: { statSync?: (p: string) => any }, fs?: { statSync?: (p: string) => any } }} [opts]
 */
export function computeCleanedUserPath(rawUserPath, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const isWin = platform === 'win32';
  const delimiter = isWin ? ';' : ':';
  const envObj = opts.env || process.env;
  const customStatFn = typeof opts.statFn === 'function' ? opts.statFn : null;
  const fsObj = opts.fsOps || opts.fs || fs;
  const statSyncFn = typeof fsObj?.statSync === 'function' ? fsObj.statSync.bind(fsObj) : fs.statSync;

  const entries = splitPathQuoteAware(rawUserPath, delimiter);

  const seen = new Set();
  const keptEntries = [];
  const keptIndeterminate = [];
  const removedDead = [];
  const removedDuplicates = [];
  const driveRootCache = new Map();

  const isWinDriveRootAccessible = (expandedPath) => {
    if (!isWin) return true;
    const driveRoot = path.win32.parse(expandedPath).root;
    if (!driveRoot) return false;
    const cacheKey = driveRoot.replace(/\//g, '\\').toLowerCase();
    if (driveRootCache.has(cacheKey)) return driveRootCache.get(cacheKey);
    let accessible = false;
    try {
      const rootStat = customStatFn ? customStatFn(driveRoot) : statSyncFn(driveRoot);
      accessible = Boolean(rootStat && (typeof rootStat.isDirectory !== 'function' || rootStat.isDirectory()));
    } catch {
      accessible = false;
    }
    driveRootCache.set(cacheKey, accessible);
    return accessible;
  };

  for (const { raw: rawEntry, unquoted: entry } of entries) {
    // Preserve remote/UNC/WSL paths untouched (dedupe exact normalized duplicates, never stat!)
    if (isWin && (isWslUncPathLocal(entry) || isRemoteOrWslUncPathLocal(entry))) {
      const normUnc = entry.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
      if (seen.has(normUnc)) {
        removedDuplicates.push(rawEntry);
        continue;
      }
      seen.add(normUnc);
      keptEntries.push(rawEntry);
      continue;
    }

    const { expanded, hasUnresolved } = isWin
      ? expandWindowsEnvVars(entry, envObj)
      : { expanded: entry, hasUnresolved: false };

    // Preserve relative paths untouched
    const isAbsolute = isWin ? /^[A-Za-z]:[\\/]/.test(expanded) : expanded.startsWith('/');
    if (!hasUnresolved && !isAbsolute) {
      const normRel = isWin ? entry.toLowerCase() : entry;
      if (seen.has(normRel)) {
        removedDuplicates.push(rawEntry);
        continue;
      }
      seen.add(normRel);
      keptEntries.push(rawEntry);
      continue;
    }

    const hasDynamicEnvVar = isWin && /%[^%]+%/.test(entry);
    let normKey;
    if (hasUnresolved || hasDynamicEnvVar) {
      // Preserve dynamic %VAR% entries as distinct from literal expanded paths (e.g. %JAVA_HOME%\bin vs C:\Java\bin)
      normKey = entry.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
    } else {
      try {
        normKey = isWin ? path.win32.resolve(expanded) : path.posix.resolve(expanded);
      } catch {
        normKey = expanded;
      }
      normKey = normKey.length > 1 ? normKey.replace(/[\\/]+$/, '') : normKey;
      if (isWin) normKey = normKey.toLowerCase();
    }

    if (seen.has(normKey)) {
      removedDuplicates.push(rawEntry);
      continue;
    }
    seen.add(normKey);

    if (hasUnresolved) {
      keptEntries.push(rawEntry);
      continue;
    }

    if (customStatFn) {
      try {
        const st = customStatFn(expanded);
        if (st && typeof st.isDirectory === 'function' && st.isDirectory()) {
          keptEntries.push(rawEntry);
        } else if (st && typeof st.isDirectory === 'function' && !st.isDirectory()) {
          removedDead.push(rawEntry);
        } else if (!isWin || isWinDriveRootAccessible(expanded)) {
          removedDead.push(rawEntry);
        } else {
          keptEntries.push(rawEntry);
          keptIndeterminate.push(rawEntry);
        }
      } catch (err) {
        if ((err?.code === 'ENOENT' || err?.code === 'ENOTDIR') && (!isWin || isWinDriveRootAccessible(expanded))) {
          removedDead.push(rawEntry);
        } else {
          keptEntries.push(rawEntry);
          keptIndeterminate.push(rawEntry);
        }
      }
      continue;
    }

    // Only prune provably absent local directories (ENOENT / ENOTDIR on an online drive whose root stats);
    // preserve inaccessible/indeterminate dirs (EACCES/EPERM/EBUSY) and entries on offline/unmounted drives (#340)
    try {
      const st = statSyncFn(expanded);
      if (st.isDirectory()) {
        keptEntries.push(rawEntry);
      } else {
        removedDead.push(rawEntry);
      }
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        if (!isWin || isWinDriveRootAccessible(expanded)) {
          removedDead.push(rawEntry);
        } else {
          keptEntries.push(rawEntry);
          keptIndeterminate.push(rawEntry);
        }
      } else {
        keptEntries.push(rawEntry);
        keptIndeterminate.push(rawEntry);
      }
    }
  }

  const cleanedPath = keptEntries.join(delimiter);
  const changed = removedDead.length > 0 || removedDuplicates.length > 0;
  return {
    changed,
    cleanedPath,
    keptEntries,
    keptIndeterminate,
    removedDead,
    removedDuplicates,
  };
}

export function readWindowsUserPath(psExe) {
  const raw = execFileSync(psExe, ['-NoProfile', '-NonInteractive', '-Command', WIN_READ_USER_PATH_PS], {
    encoding: 'utf8',
    timeout: 10000,
    windowsHide: true,
    shell: false,
  });
  const parsed = JSON.parse(raw);
  if (typeof parsed.value !== 'string') throw new Error('Unable to read Windows User PATH');
  return { value: parsed.value, machine: parsed.machine, kind: parsed.kind === 'String' ? 'String' : 'ExpandString' };
}

export function windowsUserPathEntries(record, env) {
  // REG_EXPAND_SZ expands before Windows splits, so a variable can hold several entries.
  const value = record.kind === 'String' ? record.value : expandWindowsEnvVars(record.value, env).expanded;
  return splitPathQuoteAware(value, ';').map(({ unquoted }) => unquoted);
}

function createDefaultWinUserPathAdapter() {
  return {
    async readUserPath() {
      const { resolveWindowsPowerShellExe } = await loadLazyMod('updater', UPDATER_MOD_URL);
      return readWindowsUserPath(resolveWindowsPowerShellExe());
    },
    async writeUserPath(newValue, kind = 'ExpandString') {
      const { resolveWindowsPowerShellExe } = await loadLazyMod('updater', UPDATER_MOD_URL);
      const psExe = resolveWindowsPowerShellExe();
      execFileSync(psExe, ['-NoProfile', '-NonInteractive', '-Command', WIN_WRITE_USER_PATH_PS], {
        encoding: 'utf8',
        timeout: 10000,
        windowsHide: true,
        shell: false,
        env: {
          ...process.env,
          HM_NEW_USER_PATH: String(newValue),
          HM_NEW_USER_PATH_KIND: kind === 'String' ? 'String' : 'ExpandString',
        },
      });
      return { ok: true };
    },
  };
}

async function planPathHygieneFix(item, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const base = {
    kind: 'path-hygiene',
    key: item?.key || 'path-hygiene',
    title: item?.title || 'Clean User PATH hygiene',
    fixTier: FIX_TIERS.SAFE_AUTO,
    targetPath: null,
    item,
  };

  if (item?.hygieneKind === 'skipped-wsl') {
    return {
      ...base,
      fixTier: FIX_TIERS.MANUAL_GUIDED,
      ok: true,
      status: 'skipped',
      reason: 'Unprobed WSL UNC PATH entries are intentionally preserved so stopped distros are not woken',
    };
  }

  if (platform !== 'win32') {
    const dirs = Array.isArray(item?.dirs) ? item.dirs : [];
    const sample = dirs.slice(0, 3).join(', ');
    return {
      ...base,
      ok: true,
      status: 'skipped',
      manualGuidance:
        dirs.length > 0
          ? `POSIX PATH entries are sourced from shell profiles (~/.zshrc, ~/.bashrc, ~/.profile, /etc/paths). Inspect references with: grep -nF -- ${quotePosixSingle(dirs[0])} ~/.bashrc ~/.zshrc ~/.profile`
          : 'Inspect your shell profile (~/.zshrc, ~/.bashrc, ~/.profile) to prune dead or duplicate PATH entries.',
      reason: `POSIX shell profiles are not auto-rewritten (inspect ${sample || 'shell rc files'})`,
    };
  }

  const adapter = opts.winUserPathAdapter || createDefaultWinUserPathAdapter();
  try {
    const cur = await adapter.readUserPath();
    const cleaned = computeCleanedUserPath(cur.value, {
      platform: 'win32',
      env: opts.env || process.env,
      statFn: opts.statFn,
      fsOps: opts.fsOps || opts.fs,
    });
    if (!cleaned.changed) {
      return {
        ...base,
        ok: true,
        status: 'noop',
        reason: 'Windows User PATH is already clean (remaining dead/duplicate entries may be in System PATH)',
      };
    }
    const previewLines = [
      `Registry: HKCU\\Environment\\Path (${cur.kind})`,
      ...(cleaned.removedDead.length > 0
        ? [`Remove ${cleaned.removedDead.length} dead dir(s): ${cleaned.removedDead.slice(0, 4).join(', ')}`]
        : []),
      ...(cleaned.removedDuplicates.length > 0
        ? [`Remove ${cleaned.removedDuplicates.length} duplicate(s): ${cleaned.removedDuplicates.slice(0, 4).join(', ')}`]
        : []),
      `Keep:     ${cleaned.keptEntries.length} valid/preserved entries`,
    ];
    return {
      ...base,
      ok: true,
      status: 'planned',
      beforePath: cur.value,
      afterPath: cleaned.cleanedPath,
      valueKind: cur.kind,
      removedDead: cleaned.removedDead,
      removedDuplicates: cleaned.removedDuplicates,
      keptEntries: cleaned.keptEntries,
      summary: `Prune ${cleaned.removedDead.length} dead and ${cleaned.removedDuplicates.length} duplicate User PATH entries (preserving ${cur.kind})`,
      previewLines,
    };
  } catch (err) {
    return { ...base, ok: false, status: 'failed', error: err?.message || String(err) };
  }
}

async function resolveValidatedBackupStoreDir(opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const { getBackupStoreDir } = await loadLazyMod('backup', BACKUP_MOD_URL);
  const backupDir = getBackupStoreDir(opts);
  if (isRemoteOrWslUncPathLocal(backupDir) || isWslUncPathLocal(backupDir)) {
    return { ok: false, error: `Refusing remote/UNC backup store directory (${backupDir})` };
  }
  const existingStat = lstatSafe(backupDir);
  if (existingStat) {
    if (existingStat.isSymbolicLink() || !existingStat.isDirectory()) {
      return { ok: false, error: `Refusing symlinked or non-directory backup store (${backupDir})` };
    }
  } else {
    const parentStat = lstatSafe(path.dirname(backupDir));
    if (parentStat && parentStat.isSymbolicLink()) {
      return { ok: false, error: `Refusing symlinked backup store parent (${path.dirname(backupDir)})` };
    }
  }
  const anchor = path.dirname(backupDir);
  if (lstatSafe(backupDir)) {
    const anc = verifyNoSymlinkedAncestors(anchor, backupDir, 'backup store', platform);
    if (!anc.ok) return anc;
  }
  return { ok: true, backupDir };
}

async function applyPathHygieneFix(plan, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  if (platform !== 'win32') {
    return {
      ...plan,
      ok: true,
      status: 'skipped',
      message: plan.reason || 'POSIX PATH profiles are not auto-rewritten',
    };
  }
  const adapter = opts.winUserPathAdapter || createDefaultWinUserPathAdapter();
  try {
    const cur = await adapter.readUserPath();
    const cleaned = computeCleanedUserPath(cur.value, {
      platform: 'win32',
      env: opts.env || process.env,
      statFn: opts.statFn,
      fsOps: opts.fsOps || opts.fs,
    });
    if (!cleaned.changed) {
      return { ...plan, ok: true, status: 'noop', message: 'Windows User PATH is already clean' };
    }

    const storeRes = await resolveValidatedBackupStoreDir(opts);
    if (!storeRes.ok) {
      return { ...plan, ok: false, status: 'failed', error: `Aborted: ${storeRes.error}` };
    }
    const backupDir = storeRes.backupDir;
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const tok = crypto.randomBytes(4).toString('hex');
    const backupPath = path.join(backupDir, `path-hygiene-${ts}-${tok}.json`);
    const backupPayload = JSON.stringify(
      {
        action: 'doctor-fix-path-hygiene',
        timestamp: new Date().toISOString(),
        registryKey: 'HKCU\\Environment\\Path',
        valueKind: cur.kind,
        previousValue: cur.value,
        nextValue: cleaned.cleanedPath,
        removedDead: cleaned.removedDead,
        removedDuplicates: cleaned.removedDuplicates,
      },
      null,
      2
    ) + '\n';
    writeFileAtomic(backupPath, backupPayload, { mode: 0o600, platform, tmpPrefix: '.hm-path-bak' });

    const writeRes = await adapter.writeUserPath(cleaned.cleanedPath, cur.kind);
    if (writeRes && writeRes.ok === false) {
      return { ...plan, ok: false, status: 'failed', error: writeRes.error || 'Failed to write User PATH' };
    }
    return {
      ...plan,
      ok: true,
      status: 'applied',
      backupPath,
      valueKind: cur.kind,
      removedDead: cleaned.removedDead,
      removedDuplicates: cleaned.removedDuplicates,
      message: `Cleaned User PATH: removed ${cleaned.removedDead.length} dead, ${cleaned.removedDuplicates.length} duplicate entry(ies) (preserved ${cur.kind}; backup: ${path.basename(backupPath)})`,
    };
  } catch (err) {
    return { ...plan, ok: false, status: 'failed', error: err?.message || String(err) };
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// Tier 1 Existing Fixers (stale-lock, artifact, path/lsp-off-path, cache-bloat, repair)
// ═════════════════════════════════════════════════════════════════════════════

function fallbackIsTrustedStaleLockPath(harness, lockPath, opts = {}) {
  if (!harness || typeof harness !== 'object' || harness.custom) return false;
  const harnessId = typeof harness.id === 'string' ? harness.id.trim() : '';
  if (!harnessId || !BUILTIN_HARNESS_IDS.has(harnessId)) return false;
  if (typeof lockPath !== 'string' || !lockPath.trim() || lockPath.includes('\0')) return false;
  const resolved = path.resolve(lockPath.trim());
  const baseName = path.basename(resolved);
  if (!LOCKFILE_NAME_RE.test(baseName)) return false;
  if (PROTECTED_AUTH_BASENAMES.has(baseName.toLowerCase())) return false;
  const home = path.resolve(opts.homeDir || os.homedir());
  const localAppData = IS_WIN
    ? path.resolve(opts.localAppDataDir || process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'))
    : null;
  const lst = lstatSafe(resolved);
  if (!lst || lst.isSymbolicLink() || !lst.isFile()) return false;
  const realFile = realpathSafe(resolved);
  const realParent = realpathSafe(path.dirname(resolved));
  if (!realFile || !realParent) return false;
  if (normalizeFsPath(realFile) !== normalizeFsPath(path.join(realParent, baseName))) return false;
  const realHome = realpathSafe(home);
  const realLocal = localAppData ? realpathSafe(localAppData) : null;
  const underHome = Boolean(realHome && isPathInsideDir(realFile, realHome));
  const underLocal = Boolean(realLocal && isPathInsideDir(realFile, realLocal));
  return underHome || underLocal;
}

function extractPidFromLockBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0 || buf.length > 4096) return null;
  const text = buf.toString('utf8').trim();
  if (/^\d{1,7}$/.test(text)) {
    const pid = Number(text);
    return Number.isInteger(pid) && pid > 1 ? pid : null;
  }
  const m = text.match(/"pid"\s*:\s*(\d{1,7})\b/i);
  if (m) {
    const pid = Number(m[1]);
    return Number.isInteger(pid) && pid > 1 ? pid : null;
  }
  return null;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means process exists but owned by another user; ESRCH means dead
    return err?.code === 'EPERM';
  }
}

function readLockIdentitySingleFd(targetPath) {
  const read = readFileSingleFd(targetPath, MAX_LOCK_BYTES);
  if (!read.ok) return null;
  return {
    dev: read.stat.dev,
    ino: read.stat.ino,
    size: read.buf.length,
    mtimeMs: read.stat.mtimeMs,
    sha256: read.sha256,
    pid: extractPidFromLockBuffer(read.buf),
  };
}

function isSameLockIdentity(a, b) {
  return Boolean(
    a &&
      b &&
      a.sha256 === b.sha256 &&
      a.size === b.size &&
      a.mtimeMs === b.mtimeMs &&
      (a.ino === 0 || (b.ino === a.ino && b.dev === a.dev))
  );
}

function planStaleLockFix(item, opts = {}) {
  const lockPath = item?.removeLockTarget?.path || item?.path || '';
  const base = {
    kind: 'stale-lock',
    key: item?.key || `stale-lock:${lockPath}`,
    title: item?.title || 'Remove stale lockfile',
    fixTier: FIX_TIERS.SAFE_AUTO,
    targetPath: lockPath ? path.resolve(lockPath) : '',
    item,
  };
  if (!lockPath || typeof lockPath !== 'string') {
    return { ...base, ok: false, status: 'failed', error: 'Missing lockfile path' };
  }
  const resolved = path.resolve(lockPath.trim());
  const trustedFn =
    typeof opts.isTrustedStaleLockPath === 'function' ? opts.isTrustedStaleLockPath : fallbackIsTrustedStaleLockPath;
  if (!trustedFn(item?.harness, resolved, opts)) {
    return { ...base, ok: false, status: 'failed', error: 'Refusing to remove untrusted lockfile path' };
  }
  const id = readLockIdentitySingleFd(resolved);
  if (!id) {
    return { ...base, ok: false, status: 'failed', error: 'Lockfile is missing, symlinked, or unreadable' };
  }
  if (!id.pid && opts.allowPidlessLock !== true) {
    return {
      ...base,
      ok: true,
      status: 'skipped',
      reason: 'Lockfile has no readable owner PID; verify the harness is not running before removing manually',
    };
  }
  if (id.pid && (typeof opts.isPidAlive === 'function' ? opts.isPidAlive(id.pid) : isPidAlive(id.pid))) {
    return {
      ...base,
      ok: true,
      status: 'skipped',
      reason: `Lockfile owner process (PID ${id.pid}) appears to still be running; refusing automatic removal`,
    };
  }
  return {
    ...base,
    ok: true,
    status: 'planned',
    targetPath: resolved,
    lockIdentity: id,
    estimatedBytes: id.size,
    summary: `Remove verified stale lockfile ${resolved} (${formatBytes(id.size)})`,
    previewLines: [`Lockfile: ${resolved}`, `Size:     ${formatBytes(id.size)}`, 'Backup:   Pre-mutation snapshot before unlink'],
  };
}

async function applyStaleLockFix(plan, opts = {}) {
  const lockPath = plan.targetPath;
  const trustedFn =
    typeof opts.isTrustedStaleLockPath === 'function' ? opts.isTrustedStaleLockPath : fallbackIsTrustedStaleLockPath;
  if (!trustedFn(plan.item?.harness, lockPath, opts)) {
    return { ...plan, ok: false, status: 'failed', error: 'Refusing to remove untrusted lockfile path' };
  }
  const preId = readLockIdentitySingleFd(lockPath);
  if (!preId) {
    return { ...plan, ok: false, status: 'failed', error: 'Aborted: lockfile is unreadable or disappeared' };
  }
  if (plan.lockIdentity && !isSameLockIdentity(plan.lockIdentity, preId)) {
    return { ...plan, ok: false, status: 'failed', error: 'Aborted: lockfile changed on disk since planning' };
  }
  if (preId.pid && (typeof opts.isPidAlive === 'function' ? opts.isPidAlive(preId.pid) : isPidAlive(preId.pid))) {
    return { ...plan, ok: false, status: 'failed', error: `Aborted: lockfile owner PID ${preId.pid} is active` };
  }

  const backup = await invokeBackupStrict('remove-stale-lock', [lockPath], {
    ...opts,
    note: `Before removing stale lockfile ${path.basename(lockPath)}`,
  });
  if (!backup.ok) {
    return { ...plan, ok: false, status: 'failed', error: `Aborted: ${backup.error}` };
  }

  if (!trustedFn(plan.item?.harness, lockPath, opts)) {
    return { ...plan, ok: false, status: 'failed', error: 'Aborted: lockfile became untrusted during backup' };
  }
  const curId = readLockIdentitySingleFd(lockPath);
  if (!isSameLockIdentity(plan.lockIdentity || preId, curId)) {
    return { ...plan, ok: false, status: 'failed', error: 'Aborted: lockfile was modified or replaced while backup ran' };
  }
  try {
    fs.unlinkSync(lockPath);
    return {
      ...plan,
      ok: true,
      status: 'applied',
      freedBytes: preId.size,
      backupId: backup.backupId,
      message: `Removed stale lockfile ${path.basename(lockPath)} (backup: ${backup.backupId})`,
    };
  } catch (err) {
    return { ...plan, ok: false, status: 'failed', error: err?.message || String(err) };
  }
}

function normalizeArtifactRecord(item) {
  const rawArt =
    item?.artifact ||
    (item?.path ? { path: item.path, name: item.title, sizeBytes: item.sizeBytes || 0, type: 'old-binary' } : null);
  if (!rawArt || !rawArt.path) return null;
  return {
    ...rawArt,
    isDirectory: typeof rawArt.isDirectory === 'boolean' ? rawArt.isDirectory : rawArt.type === 'broken-dir',
  };
}

async function planArtifactFix(item, opts = {}) {
  const art = normalizeArtifactRecord(item);
  const base = {
    kind: 'artifact',
    key: item?.key || `art:${art?.path || ''}`,
    title: item?.title || 'Clean leftover artifact',
    fixTier: FIX_TIERS.SAFE_AUTO,
    targetPath: art?.path || null,
    artifacts: art ? [art] : [],
    item,
  };
  if (!art) {
    return { ...base, ok: false, status: 'failed', error: 'Missing artifact path' };
  }
  if (art.isDirectory && !opts.includeDirs) {
    return {
      ...base,
      ok: true,
      status: 'skipped',
      reason: 'Broken directory artifacts require explicit `hm clean --all` (never auto-purged under safe-auto)',
    };
  }
  const { planBackupCleanup } = await loadLazyMod('updater', UPDATER_MOD_URL);
  const allArts = Array.isArray(opts.allArtifacts) && opts.allArtifacts.length > 0
    ? opts.allArtifacts.map((a) => normalizeArtifactRecord({ artifact: a })).filter(Boolean)
    : [art];
  const cleanPlan = planBackupCleanup(allArts, {
    includeDirs: Boolean(opts.includeDirs),
    keepLatestOld: opts.purge === true ? false : opts.keepLatestOld !== false,
  });
  const targetNorm = normalizeFsPath(path.resolve(art.path));
  const targetRemovable = (cleanPlan.toRemove || []).filter(
    (r) => normalizeFsPath(path.resolve(r.path)) === targetNorm
  );
  if (targetRemovable.length === 0) {
    return { ...base, ok: true, status: 'noop', reason: 'Newest .old rollback binary retained (run `hm clean --purge` to remove)' };
  }
  return {
    ...base,
    ok: true,
    status: 'planned',
    artifacts: targetRemovable,
    includeDirs: Boolean(opts.includeDirs),
    estimatedBytes: Number(art.sizeBytes || 0),
    summary: `Delete leftover artifact ${art.path} (${formatBytes(art.sizeBytes || 0)})`,
    previewLines: [`Artifact: ${art.path}`, `Size:     ${formatBytes(art.sizeBytes || 0)}`],
  };
}

async function applyArtifactFix(plan, opts) {
  const { cleanLeftoverArtifacts } = await loadLazyMod('updater', UPDATER_MOD_URL);
  const list = Array.isArray(plan.artifacts) ? plan.artifacts : plan.artifact ? [plan.artifact] : [];
  const res = cleanLeftoverArtifacts(list, {
    includeDirs: Boolean(plan.includeDirs),
    keepLatestOld: false,
  });
  if (res.errors?.length) {
    return {
      ...plan,
      ok: false,
      status: 'failed',
      removedCount: res.removedCount,
      freedBytes: res.freedBytes,
      error: res.errors.map((e) => {
        const locked = e.code === 'EPERM' || e.code === 'EBUSY';
        if ((opts.platform || process.platform) === 'win32' && locked && e.type === 'old-binary') {
          const cause = e.error && !String(e.error).includes(e.code) ? `${e.code}: ${e.error}` : e.error || e.code;
          return `${e.path}: ${cause}. A running process may hold the file open; close the running harness and re-run hm doctor --fix`;
        }
        return e.error || e.path;
      }).join('; '),
    };
  }
  return {
    ...plan,
    ok: true,
    status: 'applied',
    freedBytes: Number(res.freedBytes || 0),
    message: `Removed ${res.removedCount} leftover artifact(s), freed ${formatBytes(res.freedBytes || 0)}`,
  };
}

function validateSafeUserPathDirTrust(dir, platform = process.platform, opts = {}) {
  const isWin = platform === 'win32';
  if (typeof dir !== 'string' || !dir.trim() || dir.includes('\0')) {
    return { ok: false, error: 'Missing directory path' };
  }
  const candidate = isWin ? dir.trim() : dir;
  if (isRemoteOrWslUncPathLocal(candidate) || isWslUncPathLocal(candidate)) {
    return { ok: false, error: 'Refusing remote/UNC/WSL directory for User PATH' };
  }
  const pathMod = isWin ? path.win32 : path.posix;
  if (!pathMod.isAbsolute(candidate)) {
    return { ok: false, error: 'Refusing relative directory for User PATH' };
  }
  const resolved = pathMod.resolve(candidate);
  if (resolved === pathMod.parse(resolved).root) {
    return { ok: false, error: 'Refusing filesystem root directory for User PATH' };
  }
  const customFs = opts.fsOps || opts.fs || null;
  const lstatDir = (p) => {
    if (customFs && typeof customFs.lstatSync === 'function') {
      try {
        return customFs.lstatSync(p);
      } catch {
        return null;
      }
    }
    return lstatSafe(p);
  };
  const realpathDir = (p) => {
    if (customFs && typeof customFs.realpathSync === 'function') {
      try {
        return customFs.realpathSync(p);
      } catch {
        return null;
      }
    }
    return realpathSafe(p);
  };

  const lst = lstatDir(resolved);
  if (!lst) {
    return { ok: false, error: `Directory does not exist on disk (${resolved})` };
  }
  if (lst.isSymbolicLink()) {
    return { ok: false, error: `Refusing symlinked directory for User PATH (${resolved})` };
  }
  if (!lst.isDirectory()) {
    return { ok: false, error: `Target is not a directory (${resolved})` };
  }
  const realDir = realpathDir(resolved);
  if (!realDir) {
    return { ok: false, error: `Unable to resolve canonical path (${resolved})` };
  }
  if (!isWin) {
    if (POSIX_SHARED_TMP_ROOT_RE.test(resolved) || POSIX_SHARED_TMP_ROOT_RE.test(realDir)) {
      return { ok: false, error: `Refusing shared temporary directory for User PATH (${realDir})` };
    }
    const currentUid =
      Number.isInteger(opts.currentUid)
        ? opts.currentUid
        : typeof process.getuid === 'function'
          ? process.getuid()
          : null;
    const checkPosixDirTrust = (dirPath, isLeaf) => {
      const st = lstatDir(dirPath);
      if (!st) return { ok: false, error: `Directory ancestor missing (${dirPath})` };
      if (currentUid !== null && st.uid !== currentUid && st.uid !== 0) {
        return { ok: false, error: `Refusing directory/ancestor owned by another user for User PATH (${dirPath})` };
      }
      if (!st.isSymbolicLink()) {
        const groupOrWorldWritable = (st.mode & 0o022) !== 0;
        const allowedStickyRootDir = !isLeaf && st.uid === 0 && (st.mode & 0o1000) !== 0;
        if (groupOrWorldWritable && !allowedStickyRootDir) {
          return { ok: false, error: `Refusing group/world-writable directory or ancestor for User PATH (${dirPath})` };
        }
      }
      return { ok: true };
    };
    const walkPosixChain = (targetPath) => {
      const parts = targetPath.split('/').filter(Boolean);
      let cur = '/';
      for (let i = 0; i < parts.length; i++) {
        cur = i === 0 ? `/${parts[0]}` : `${cur}/${parts[i]}`;
        const isLeaf = i === parts.length - 1;
        const chk = checkPosixDirTrust(cur, isLeaf);
        if (!chk.ok) return chk;
      }
      return { ok: true };
    };
    const lexCheck = walkPosixChain(resolved);
    if (!lexCheck.ok) return lexCheck;
    if (realDir !== resolved) {
      const realCheck = walkPosixChain(realDir);
      if (!realCheck.ok) return realCheck;
    }
  }
  // Return the diagnosed lexical directory (after validating both lexical & canonical chains)
  // so stable paths like /opt/homebrew/opt/llvm/bin are written instead of versioned Cellar realpaths (#342)
  return { ok: true, dir: resolved, realDir };
}

async function planAddToPathFix(item, opts = {}) {
  const dir = item?.addPathDir || item?.harness?.addToPathAction?.dir || item?.harness?.activeDir || '';
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const base = {
    kind: item?.kind || 'path',
    key: item?.key || `path:${dir}`,
    title: item?.title || 'Add directory to User PATH',
    fixTier: FIX_TIERS.SAFE_AUTO,
    targetPath: dir,
    addPathDir: dir,
    item,
  };
  const { validateUserPathDir } = await loadLazyMod('updater', UPDATER_MOD_URL);
  const checked = validateUserPathDir(dir, platform === 'win32' ? ';' : ':');
  if (!checked.ok) {
    return { ...base, ok: false, status: 'failed', error: checked.error };
  }
  const trust = validateSafeUserPathDirTrust(checked.dir, platform, opts);
  if (!trust.ok) {
    return { ...base, ok: false, status: 'failed', error: trust.error };
  }
  return {
    ...base,
    ok: true,
    status: 'planned',
    addPathDir: trust.dir,
    targetPath: trust.dir,
    summary: `Add ${trust.dir} to User PATH`,
    previewLines: [`Directory: ${trust.dir}`, platform === 'win32' ? 'Target:    Windows User PATH (HKCU)' : 'Target:    User shell profile'],
  };
}

async function applyAddToPathFix(plan, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const trust = validateSafeUserPathDirTrust(plan.addPathDir, platform, opts);
  if (!trust.ok) {
    return { ...plan, ok: false, status: 'failed', error: `Aborted: ${trust.error}` };
  }
  let fn = opts.addDirToUserPath;
  if (typeof fn !== 'function') {
    const updaterMod = await loadLazyMod('updater', UPDATER_MOD_URL);
    fn = updaterMod.addDirToUserPath;
  }
  const lines = [];
  const res = await fn(
    trust.dir,
    (line) => {
      lines.push(line);
      if (typeof opts.onLine === 'function') opts.onLine(line, false);
    },
    { signal: opts.signal }
  );
  if (!res?.ok) {
    return { ...plan, ok: false, status: 'failed', error: res?.error || lines.join(' ') || 'Failed to add directory to PATH' };
  }
  return {
    ...plan,
    ok: true,
    status: 'applied',
    message: lines[lines.length - 1] || `Added ${trust.dir} to User PATH`,
  };
}

function getRetentionManagedStateDirs(homeDir) {
  const home = path.resolve(homeDir || os.homedir());
  return [
    path.join(home, '.claude', 'debug'),
    path.join(home, '.claude', 'file-history'),
    path.join(home, '.gemini', 'tmp'),
  ];
}

function isRetentionManagedStateDir(dirPath, homeDir = null, platform = process.platform) {
  if (typeof dirPath !== 'string' || !dirPath.trim()) return false;
  const resolved = path.resolve(dirPath.trim());
  const retentionDirs = getRetentionManagedStateDirs(homeDir || os.homedir());
  if (retentionDirs.some((rmd) => isPathInsideDir(resolved, rmd, platform))) {
    return true;
  }
  const segs = resolved
    .split(/[\\/]+/)
    .filter(Boolean)
    .map((s) => s.toLowerCase());
  for (let i = 0; i < segs.length - 1; i++) {
    for (const [parentSeg, childSeg] of RETENTION_MANAGED_SEGMENT_PAIRS) {
      if (segs[i] === parentSeg && segs[i + 1] === childSeg) {
        return true;
      }
    }
  }
  return false;
}

function measureDirBytesBounded(rootDir) {
  const lstRoot = lstatSafe(rootDir);
  if (!lstRoot || lstRoot.isSymbolicLink() || !lstRoot.isDirectory()) {
    return { exists: false, bytes: 0 };
  }
  let bytes = 0;
  let visited = 0;
  const stack = [{ dir: rootDir, depth: 0 }];
  while (stack.length > 0 && visited < MAX_CACHE_MEASURE_ENTRIES) {
    const { dir, depth } = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (visited >= MAX_CACHE_MEASURE_ENTRIES) break;
      visited++;
      const full = path.join(dir, ent.name);
      const lst = lstatSafe(full);
      if (!lst || lst.isSymbolicLink()) continue;
      if (lst.isDirectory()) {
        if (depth < MAX_CACHE_MEASURE_DEPTH) stack.push({ dir: full, depth: depth + 1 });
      } else if (lst.isFile()) {
        bytes += lst.size;
      }
    }
  }
  return { exists: true, bytes };
}

function analyzeCacheBloatItem(item, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const target = item?.harness || item?.pruneTarget?.harness || null;
  const cacheDirs = item?.cacheDirs || item?.pruneTarget?.cacheDirs || target?.cacheDirs || [];
  const hasExplicitFalse = item?.pruneTarget && item.pruneTarget.canPrune === false;
  const canPrune = !hasExplicitFalse && cacheDirs.length > 0;
  const homeDir = opts.homeDir ? path.resolve(opts.homeDir) : null;
  const thresholdBytes =
    Number.isFinite(Number(item?.thresholdBytes)) && Number(item.thresholdBytes) > 0
      ? Number(item.thresholdBytes)
      : Number.isFinite(Number(item?.pruneTarget?.thresholdBytes)) && Number(item.pruneTarget.thresholdBytes) > 0
        ? Number(item.pruneTarget.thresholdBytes)
        : Number.isFinite(Number(opts.cacheThresholdBytes)) && Number(opts.cacheThresholdBytes) > 0
          ? Number(opts.cacheThresholdBytes)
          : DEFAULT_CACHE_BLOAT_BYTES;
  const diagnosedTotalBytes = Number(item?.sizeBytes || target?.cacheBytes || 0);

  if (!canPrune) {
    return {
      prunableDirs: [],
      excludedRetentionDirs: [],
      prunableBytes: 0,
      excludedBytes: diagnosedTotalBytes,
      remainingBytes: diagnosedTotalBytes,
      thresholdBytes,
      canClearWarning: false,
    };
  }

  const prunableDirs = [];
  const excludedRetentionDirs = [];
  for (const dir of cacheDirs) {
    if (typeof dir !== 'string' || !dir.trim()) continue;
    const resolved = path.resolve(dir.trim());
    if (isRetentionManagedStateDir(resolved, homeDir, platform)) {
      excludedRetentionDirs.push(resolved);
    } else {
      prunableDirs.push(resolved);
    }
  }

  if (prunableDirs.length === 0) {
    let excludedBytes = 0;
    for (const d of excludedRetentionDirs) {
      excludedBytes += measureDirBytesBounded(d).bytes;
    }
    const remainingBytes = Math.max(excludedBytes, diagnosedTotalBytes);
    return {
      prunableDirs,
      excludedRetentionDirs,
      prunableBytes: 0,
      excludedBytes,
      remainingBytes,
      thresholdBytes,
      canClearWarning: false,
    };
  }

  if (excludedRetentionDirs.length === 0) {
    let prunableBytes = 0;
    if (opts.measureOnDisk) {
      for (const d of prunableDirs) {
        prunableBytes += measureDirBytesBounded(d).bytes;
      }
    } else {
      prunableBytes = diagnosedTotalBytes;
    }
    return {
      prunableDirs,
      excludedRetentionDirs,
      prunableBytes,
      excludedBytes: 0,
      remainingBytes: 0,
      thresholdBytes,
      canClearWarning: true,
    };
  }

  let prunableBytes = 0;
  for (const d of prunableDirs) {
    prunableBytes += measureDirBytesBounded(d).bytes;
  }
  let excludedBytes = 0;
  for (const d of excludedRetentionDirs) {
    excludedBytes += measureDirBytesBounded(d).bytes;
  }
  const remainingBytes = Math.max(excludedBytes, Math.max(0, diagnosedTotalBytes - prunableBytes));
  const canClearWarning = prunableBytes > 0 && remainingBytes <= thresholdBytes;
  return {
    prunableDirs,
    excludedRetentionDirs,
    prunableBytes,
    excludedBytes,
    remainingBytes,
    thresholdBytes,
    canClearWarning,
  };
}

function buildRetentionManagedCacheSkipReason(prunableCount, prunableBytes, remainingBytes, thresholdBytes) {
  const stateBloatHint =
    remainingBytes >= DEFAULT_STATE_BLOAT_WARN_BYTES
      ? 'use `hm doctor --fix state-bloat` for retention-safe pruning'
      : `below the ${formatBytes(DEFAULT_STATE_BLOAT_WARN_BYTES)} state-bloat threshold — inspect and prune retention-managed files manually`;
  if (prunableCount === 0) {
    return `Cache directory is retention-managed (${stateBloatHint})`;
  }
  return `Pruning ${prunableCount} non-retention cache director${prunableCount === 1 ? 'y' : 'ies'} (${formatBytes(prunableBytes)}) would leave ${formatBytes(remainingBytes)} in retention-managed directory(ies) above the ${formatBytes(thresholdBytes)} warning threshold (${stateBloatHint})`;
}

function planCacheBloatFix(item, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const target = item?.harness || item?.pruneTarget?.harness || null;
  const cacheDirs = item?.cacheDirs || item?.pruneTarget?.cacheDirs || target?.cacheDirs || [];
  const canPrune = Boolean(item?.pruneTarget?.canPrune && cacheDirs.length > 0);
  const base = {
    kind: 'cache-bloat',
    key: item?.key || `cache-bloat:${target?.id || 'unknown'}`,
    title: item?.title || 'Prune harness cache',
    fixTier: canPrune ? FIX_TIERS.SAFE_AUTO : FIX_TIERS.MANUAL_GUIDED,
    targetPath: cacheDirs[0] || item?.path || null,
    cacheDirs,
    item,
  };
  if (!canPrune || !target) {
    return {
      ...base,
      fixTier: FIX_TIERS.MANUAL_GUIDED,
      ok: true,
      status: 'skipped',
      estimatedBytes: 0,
      reason: 'Large data footprint is not auto-prunable; inspect manually before removing session/config data',
    };
  }
  const thresholdBytes =
    Number.isFinite(Number(item?.thresholdBytes)) && Number(item.thresholdBytes) > 0
      ? Number(item.thresholdBytes)
      : Number.isFinite(Number(item?.pruneTarget?.thresholdBytes)) && Number(item.pruneTarget.thresholdBytes) > 0
        ? Number(item.pruneTarget.thresholdBytes)
        : Number.isFinite(Number(opts.cacheThresholdBytes)) && Number(opts.cacheThresholdBytes) > 0
          ? Number(opts.cacheThresholdBytes)
          : DEFAULT_CACHE_BLOAT_BYTES;
  const rawCacheBytes =
    item?.pruneTarget?.cacheBytes !== undefined
      ? item.pruneTarget.cacheBytes
      : target?.cacheBytes !== undefined
        ? target.cacheBytes
        : item?.cacheBytes !== undefined
          ? item.cacheBytes
          : item?.sizeBytes;
  const measuredCacheBytes = rawCacheBytes === null || rawCacheBytes === undefined ? 0 : Number(rawCacheBytes);
  const isUnmeasuredOrBelowCacheThreshold = Boolean(
    item?.footprintUnscanned ||
    item?.pruneTarget?.footprintUnscanned ||
    !(Number.isFinite(measuredCacheBytes) && measuredCacheBytes > thresholdBytes)
  );
  const homeDir = path.resolve(opts.homeDir || os.homedir());
  const localAppData = process.env.LOCALAPPDATA ? path.resolve(process.env.LOCALAPPDATA) : null;
  const safeCacheDirs = [];
  const cacheDirChecks = [];
  const excludedRetentionDirs = [];

  for (const dir of cacheDirs) {
    const resolved = path.resolve(dir);
    // Exclude retention-managed state dirs (~/.claude/debug, ~/.claude/file-history, ~/.gemini/tmp)
    // so Tier 1 safe-auto never wipes recent logs/history that Tier 2 state-bloat retention promises to keep
    if (isRetentionManagedStateDir(resolved, homeDir, platform)) {
      excludedRetentionDirs.push(resolved);
      continue;
    }
    const anchor = localAppData && isPathInsideDir(resolved, localAppData, platform) ? localAppData : homeDir;
    const check = verifyNoSymlinkedAncestors(anchor, resolved, 'cache directory', platform);
    if (!check.ok) {
      return { ...base, ok: false, status: 'failed', error: check.error };
    }
    const lst = lstatSafe(resolved);
    if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) {
      return { ...base, ok: false, status: 'failed', error: `Cache directory is not a regular directory (${resolved})` };
    }
    safeCacheDirs.push(resolved);
    cacheDirChecks.push({ dir: resolved, anchor, realDir: check.realDir, dev: lst.dev, ino: lst.ino });
  }

  const analysis = analyzeCacheBloatItem(item, {
    ...opts,
    platform,
    homeDir,
    measureOnDisk: true,
  });
  const prunableBytes = safeCacheDirs.reduce((sum, d) => sum + measureDirBytesBounded(d).bytes, 0);
  const diagnosedTotalBytes = Number(item?.sizeBytes || target.cacheBytes || 0);
  const excludedBytes = excludedRetentionDirs.reduce((sum, d) => sum + measureDirBytesBounded(d).bytes, 0);
  const remainingBytes =
    excludedRetentionDirs.length > 0
      ? Math.max(excludedBytes, Math.max(0, diagnosedTotalBytes - prunableBytes))
      : 0;

  if (safeCacheDirs.length === 0) {
    return {
      ...base,
      fixTier: FIX_TIERS.MANUAL_GUIDED,
      ok: true,
      status: 'skipped',
      cacheDirs: [],
      estimatedBytes: 0,
      excludedBytes: remainingBytes,
      reason:
        excludedRetentionDirs.length > 0
          ? buildRetentionManagedCacheSkipReason(0, 0, remainingBytes, analysis.thresholdBytes)
          : 'No eligible cache directories to prune',
    };
  }

  if (isUnmeasuredOrBelowCacheThreshold) {
    return {
      ...base,
      fixTier: FIX_TIERS.MANUAL_GUIDED,
      ok: true,
      status: 'skipped',
      cacheDirs: safeCacheDirs,
      estimatedBytes: 0,
      reason: 'Measured cache size does not exceed the bloat threshold (data size or capped footprint requires manual review); use the manual Clear Cache action if needed',
    };
  }

  if (excludedRetentionDirs.length > 0 && (prunableBytes === 0 || remainingBytes > analysis.thresholdBytes)) {
    return {
      ...base,
      fixTier: FIX_TIERS.MANUAL_GUIDED,
      ok: true,
      status: 'skipped',
      cacheDirs: safeCacheDirs,
      estimatedBytes: prunableBytes,
      excludedBytes: remainingBytes,
      reason: buildRetentionManagedCacheSkipReason(
        safeCacheDirs.length,
        prunableBytes,
        remainingBytes,
        analysis.thresholdBytes
      ),
    };
  }

  return {
    ...base,
    fixTier: FIX_TIERS.SAFE_AUTO,
    ok: true,
    status: 'planned',
    cacheDirs: safeCacheDirs,
    cacheDirChecks,
    estimatedBytes: prunableBytes,
    summary: `Prune ${safeCacheDirs.length} cache director${safeCacheDirs.length === 1 ? 'y' : 'ies'} (${formatBytes(prunableBytes)})`,
    previewLines: [
      `Harness: ${target.name || target.id}`,
      `Size:    ${formatBytes(prunableBytes)}`,
      ...safeCacheDirs.slice(0, 4).map((d) => `Dir:     ${d}`),
      ...(excludedRetentionDirs.length > 0
        ? [`Note:    Excluded ${excludedRetentionDirs.length} retention-managed dir(s) (${formatBytes(excludedBytes)} untouched)`]
        : []),
    ],
  };
}

async function applyCacheBloatFix(plan, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const target = plan.item?.harness || plan.item?.pruneTarget?.harness;
  const checks = Array.isArray(plan.cacheDirChecks) ? plan.cacheDirChecks : [];
  for (const rec of checks) {
    const anc = verifyNoSymlinkedAncestors(rec.anchor, rec.dir, 'cache directory', platform);
    if (!anc.ok) {
      return { ...plan, ok: false, status: 'failed', error: `Aborted: ${anc.error}` };
    }
    if (normalizeFsPath(anc.realDir) !== normalizeFsPath(rec.realDir)) {
      return { ...plan, ok: false, status: 'failed', error: `Aborted: cache directory realpath changed since planning (${rec.dir})` };
    }
    const lst = lstatSafe(rec.dir);
    if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) {
      return { ...plan, ok: false, status: 'failed', error: `Aborted: cache directory replaced or removed (${rec.dir})` };
    }
    if (rec.ino !== 0 && (lst.ino !== rec.ino || lst.dev !== rec.dev)) {
      return { ...plan, ok: false, status: 'failed', error: `Aborted: cache directory identity changed since planning (${rec.dir})` };
    }
  }
  let pruneFn = opts.pruneHarnessCache;
  if (typeof pruneFn !== 'function') {
    const sessionsMod = await loadLazyMod('sessions', SESSIONS_MOD_URL);
    pruneFn = sessionsMod.pruneHarnessCache;
  }
  const res = pruneFn({ ...target, cacheDirs: plan.cacheDirs });
  if (res?.errors?.length) {
    return { ...plan, ok: false, status: 'failed', error: res.errors.map((e) => e.error || e.path).join('; ') };
  }
  return {
    ...plan,
    ok: true,
    status: 'applied',
    freedBytes: Number(res?.freedBytes || 0),
    message: `Cleared ${res?.removedCount || 0} cache item(s), freed ${formatBytes(res?.freedBytes || 0)}`,
  };
}

function planRepairFix(item) {
  const h = item?.harness;
  const base = {
    kind: 'repair',
    key: item?.key || `repair:${h?.id || 'unknown'}`,
    title: item?.title || 'Repair harness',
    fixTier: FIX_TIERS.SAFE_AUTO,
    targetPath: h?.activePath || item?.path || null,
    item,
  };
  if (!h?.repairAction?.cmd) {
    return { ...base, ok: true, status: 'skipped', reason: 'Harness has no automated repair command configured' };
  }
  return {
    ...base,
    ok: true,
    status: 'planned',
    commandLabel: h.repairAction.label || h.repairAction.cmd,
    summary: `Run ${h.repairAction.label || h.repairAction.cmd} for ${h.name || h.id}`,
    previewLines: [
      `Harness: ${h.name || h.id}`,
      `Command: ${h.repairAction.label || h.repairAction.cmd}`,
      ...(h.doctorAction ? [`Verify:  ${h.doctorAction.label}`] : []),
    ],
  };
}

async function applyRepairFix(plan, opts = {}) {
  let repairFn = opts.repairHostHarness;
  if (typeof repairFn !== 'function') {
    const updaterMod = await loadLazyMod('updater', UPDATER_MOD_URL);
    repairFn = updaterMod.repairHostHarness;
  }
  const res = await repairFn(plan.item.harness, opts.onLine || (() => {}), {
    runDoctorAfter: true,
    signal: opts.signal,
  });
  if (!res?.ok) {
    return { ...plan, ok: false, status: 'failed', error: res?.error || `Repair exited with code ${res?.code ?? 1}` };
  }
  return {
    ...plan,
    ok: true,
    status: 'applied',
    message: `Repaired ${plan.item.harness.name || plan.item.harness.id}`,
  };
}

// ═════════════════════════════════════════════════════════════════════════════
// Tier 2 Fixer 1: mcp-windows (JSON/JSONC bare npx + Codex TOML backslashes)
// ═════════════════════════════════════════════════════════════════════════════

const TOML_WIN_PATH_PREFIX_RE = /(?:[A-Za-z]:\\|%[A-Za-z0-9_]+%\\)/;

function isTomlStringTerminatorAt(src, quoteEndIdx) {
  let k = quoteEndIdx + 1;
  while (k < src.length && (src[k] === ' ' || src[k] === '\t')) k++;
  if (k >= src.length) return true;
  const nxt = src[k];
  return nxt === '\n' || nxt === '\r' || nxt === '#' || nxt === ',' || nxt === ']' || nxt === '}';
}

function hasUnescapedNonQuoteBackslash(content) {
  let k = 0;
  while (k < content.length) {
    if (content[k] !== '\\') {
      k++;
      continue;
    }
    if (k + 1 < content.length && (content[k + 1] === '\\' || content[k + 1] === '"')) {
      k += 2;
      continue;
    }
    return true;
  }
  return false;
}

/**
 * Escape unescaped Windows backslashes inside double-quoted TOML basic strings (`"..."` / `"""..."""`)
 * that actually contain a Windows drive/env path with at least one unescaped backslash (including paths
 * with an already-escaped prefix like `"C:\\Users\bad\path"`), without touching single-quoted literal strings,
 * comments, normal escape sequences in non-path strings, or already-escaped `\\`.
 *
 * @param {string} rawText
 * @returns {{ changed: boolean, text: string, replacements: number }}
 */
export function escapeUnescapedWindowsBackslashesInToml(rawText) {
  const src = String(rawText || '');
  let out = '';
  let i = 0;
  let replacements = 0;

  const escapePathBasicContent = (content) => {
    // Only touch strings that contain a Windows drive/env path AND an unescaped backslash
    if (!TOML_WIN_PATH_PREFIX_RE.test(content) || !hasUnescapedNonQuoteBackslash(content)) return content;
    let res = '';
    let k = 0;
    while (k < content.length) {
      if (content[k] !== '\\') {
        res += content[k++];
        continue;
      }
      if (k + 1 < content.length && content[k + 1] === '\\') {
        res += '\\\\';
        k += 2;
        continue;
      }
      if (k + 1 < content.length && content[k + 1] === '"') {
        res += '\\"';
        k += 2;
        continue;
      }
      res += '\\\\';
      replacements++;
      k++;
    }
    return res;
  };

  while (i < src.length) {
    const ch = src[i];

    if (ch === '#') {
      const nl = src.indexOf('\n', i);
      if (nl === -1) {
        out += src.slice(i);
        break;
      }
      out += src.slice(i, nl + 1);
      i = nl + 1;
      continue;
    }

    if (ch === "'") {
      if (src.startsWith("'''", i)) {
        const end = src.indexOf("'''", i + 3);
        if (end === -1) {
          out += src.slice(i);
          break;
        }
        out += src.slice(i, end + 3);
        i = end + 3;
      } else {
        const end = src.indexOf("'", i + 1);
        if (end === -1) {
          out += src.slice(i);
          break;
        }
        out += src.slice(i, end + 1);
        i = end + 1;
      }
      continue;
    }

    if (ch === '"') {
      if (src.startsWith('"""', i)) {
        let j = i + 3;
        while (j < src.length) {
          if (src[j] === '\\' && j + 1 < src.length) {
            if (
              src.startsWith('"""', j + 1) &&
              TOML_WIN_PATH_PREFIX_RE.test(src.slice(i + 3, j + 1)) &&
              isTomlStringTerminatorAt(src, j + 3)
            ) {
              j += 1;
              break;
            }
            j += 2;
            continue;
          }
          if (src.startsWith('"""', j)) break;
          j++;
        }
        if (j >= src.length) {
          out += src.slice(i);
          break;
        }
        const content = src.slice(i + 3, j);
        out += '"""' + escapePathBasicContent(content) + '"""';
        i = j + 3;
        continue;
      }

      let j = i + 1;
      while (j < src.length && src[j] !== '\n' && src[j] !== '\r') {
        if (src[j] === '\\' && j + 1 < src.length && src[j + 1] !== '\n' && src[j + 1] !== '\r') {
          if (src[j + 1] === '\\') {
            j += 2;
            continue;
          }
          if (src[j + 1] === '"') {
            // A trailing Windows path backslash before the closing quote (e.g. "C:\work\", "--flag")
            // terminates the string rather than escaping the quote when followed by TOML delimiters/EOL (#342).
            if (
              TOML_WIN_PATH_PREFIX_RE.test(src.slice(i + 1, j + 1)) &&
              isTomlStringTerminatorAt(src, j + 1)
            ) {
              j += 1;
              break;
            }
            j += 2;
            continue;
          }
        }
        if (src[j] === '"') break;
        j++;
      }
      if (j >= src.length || src[j] !== '"') {
        out += src.slice(i, j);
        i = j;
        continue;
      }
      const content = src.slice(i + 1, j);
      out += '"' + escapePathBasicContent(content) + '"';
      i = j + 1;
      continue;
    }

    out += ch;
    i++;
  }

  return { changed: replacements > 0 && out !== src, text: out, replacements };
}

function hasUnsafeWinCmdArgs(args) {
  if (!Array.isArray(args)) return false;
  for (const a of args) {
    if (typeof a !== 'string') return true;
    if (WIN_CMD_META_RE.test(a)) return true;
  }
  return false;
}

/**
 * Minimal token-aware JSON/JSONC AST parser recording exact source spans `{ start, end }`.
 * Handles `//` and `/* *\/` comments and trailing commas WITHOUT ever mutating quoted strings!
 *
 * @param {string} src
 */
function parseJsoncWithSpans(src) {
  const len = src.length;
  let i = len > 0 && src.charCodeAt(0) === 0xfeff ? 1 : 0;

  const skipWsAndComments = () => {
    while (i < len) {
      const ch = src[i];
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
        i++;
        continue;
      }
      if (ch === '/' && src[i + 1] === '/') {
        i += 2;
        while (i < len && src[i] !== '\n') i++;
        continue;
      }
      if (ch === '/' && src[i + 1] === '*') {
        i += 2;
        while (i < len && !(src[i] === '*' && src[i + 1] === '/')) i++;
        if (i >= len) throw new Error('Unterminated block comment');
        i += 2;
        continue;
      }
      break;
    }
  };

  const parseString = () => {
    const start = i;
    i++; // opening "
    while (i < len) {
      const ch = src[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '"') {
        const end = i + 1;
        i = end;
        return { type: 'string', value: JSON.parse(src.slice(start, end)), start, end };
      }
      i++;
    }
    throw new Error('Unterminated string literal');
  };

  const parseValue = () => {
    skipWsAndComments();
    if (i >= len) throw new Error('Unexpected end of JSON/JSONC');
    const ch = src[i];
    if (ch === '{') return parseObject();
    if (ch === '[') return parseArray();
    if (ch === '"') return parseString();
    const start = i;
    if (src.startsWith('true', i)) {
      i += 4;
      return { type: 'boolean', value: true, start, end: i };
    }
    if (src.startsWith('false', i)) {
      i += 5;
      return { type: 'boolean', value: false, start, end: i };
    }
    if (src.startsWith('null', i)) {
      i += 4;
      return { type: 'null', value: null, start, end: i };
    }
    const numMatch = src.slice(i).match(/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/);
    if (numMatch) {
      i += numMatch[0].length;
      return { type: 'number', value: Number(numMatch[0]), start, end: i };
    }
    throw new Error(`Unexpected token "${ch}" at offset ${i}`);
  };

  const parseArray = () => {
    const start = i;
    i++; // [
    const items = [];
    skipWsAndComments();
    while (i < len && src[i] !== ']') {
      items.push(parseValue());
      skipWsAndComments();
      if (src[i] === ',') {
        i++;
        skipWsAndComments();
      } else {
        break;
      }
    }
    if (src[i] !== ']') throw new Error(`Expected ']' at offset ${i}`);
    const end = i + 1;
    i = end;
    return { type: 'array', items, start, end };
  };

  const parseObject = () => {
    const start = i;
    i++; // {
    const props = [];
    skipWsAndComments();
    while (i < len && src[i] !== '}') {
      if (src[i] !== '"') throw new Error(`Expected string key at offset ${i}`);
      const keyNode = parseString();
      skipWsAndComments();
      if (src[i] !== ':') throw new Error(`Expected ':' at offset ${i}`);
      i++;
      const valNode = parseValue();
      props.push({ key: keyNode.value, keyNode, valNode });
      skipWsAndComments();
      if (src[i] === ',') {
        i++;
        skipWsAndComments();
      } else {
        break;
      }
    }
    if (src[i] !== '}') throw new Error(`Expected '}' at offset ${i}`);
    const end = i + 1;
    i = end;
    return { type: 'object', props, start, end };
  };

  const root = parseValue();
  skipWsAndComments();
  if (i < len) throw new Error(`Trailing token at offset ${i}`);
  return root;
}

function astToPlain(node) {
  if (!node) return undefined;
  if (node.type === 'array') return node.items.map(astToPlain);
  if (node.type === 'object') {
    const o = {};
    for (const p of node.props) o[p.key] = astToPlain(p.valNode);
    return o;
  }
  return node.value;
}

function findProp(objNode, keyName) {
  if (!objNode || objNode.type !== 'object') return null;
  return objNode.props.find((p) => p.key === keyName) || null;
}

function getLineIndentAt(src, offset) {
  const nl = src.lastIndexOf('\n', Math.max(0, offset - 1));
  const lineStart = nl === -1 ? 0 : nl + 1;
  const m = src.slice(lineStart, offset).match(/^([ \t]*)/);
  return m ? m[1] : '';
}

/**
 * Rewrite bare Windows `npx` (or `uvx`) MCP commands in JSON / JSONC config text using
 * token-aware span patches that preserve ALL comments, untouched string literals, and sibling formatting.
 * Scopes strictly to the diagnosed container & server, skips disabled entries, and refuses args with cmd metacharacters.
 *
 * @param {string} rawText
 * @param {{ serverName?: string, projectPath?: string, runner?: string }} [opts]
 * @returns {{ changed: boolean, text: string, updatedServers: string[], skippedUnsafeArgs?: string[], error?: string }}
 */
export function rewriteBareWinMcpInJsonText(rawText, opts = {}) {
  const src = String(rawText || '');
  const targetName = typeof opts.serverName === 'string' && opts.serverName.trim() ? opts.serverName.trim() : null;
  const targetProject = typeof opts.projectPath === 'string' && opts.projectPath.trim() ? opts.projectPath.trim() : null;
  const runnerFilter =
    typeof opts.runner === 'string' && /^(?:npx|uvx)$/i.test(opts.runner.trim()) ? opts.runner.trim().toLowerCase() : null;
  const runnerRe = runnerFilter ? new RegExp(`^${runnerFilter}$`, 'i') : /^(?:npx|uvx)$/i;

  let root;
  try {
    root = parseJsoncWithSpans(src);
  } catch (err) {
    return { changed: false, text: src, updatedServers: [], error: `Unable to parse JSON/JSONC: ${err?.message || err}` };
  }
  if (!root || root.type !== 'object') {
    return { changed: false, text: src, updatedServers: [] };
  }

  /** @type {Array<{ start: number, end: number, text: string }>} */
  const edits = [];
  const updatedServers = [];
  const skippedUnsafeArgs = [];
  const duplicateKeyServers = [];
  const eol = src.includes('\r\n') ? '\r\n' : '\n';

  const processServerProp = (srvProp) => {
    const srvNode = srvProp.valNode;
    if (!srvNode || srvNode.type !== 'object') return;
    const disabledProp = findProp(srvNode, 'disabled');
    if (disabledProp?.valNode?.value === true) return;
    const enabledProp = findProp(srvNode, 'enabled');
    if (enabledProp?.valNode?.value === false) return;

    const cmdProps = srvNode.props.filter((p) => p.key === 'command');
    const argsProps = srvNode.props.filter((p) => p.key === 'args');
    if (cmdProps.length > 1 || argsProps.length > 1) {
      duplicateKeyServers.push(srvProp.key);
      return;
    }

    const cmdProp = cmdProps[0] || null;
    if (!cmdProp) return;

    // OpenCode array command: ["npx", "-y", "..."] — patch ONLY element[0] span so internal comments & trailing commas survive!
    if (cmdProp.valNode.type === 'array' && cmdProp.valNode.items.length > 0) {
      const first = cmdProp.valNode.items[0];
      if (first.type !== 'string' || !runnerRe.test(first.value.trim())) return;
      const runner = first.value.trim().toLowerCase();
      const rest = cmdProp.valNode.items.slice(1).map(astToPlain);
      if (hasUnsafeWinCmdArgs(rest)) {
        skippedUnsafeArgs.push(srvProp.key);
        return;
      }
      edits.push({
        start: first.start,
        end: first.end,
        text: `"cmd", "/c", ${JSON.stringify(runner)}`,
      });
      updatedServers.push(srvProp.key);
      return;
    }

    // Standard string command + optional args array — insert prefix at `[` offset so internal comments survive!
    if (cmdProp.valNode.type === 'string' && runnerRe.test(cmdProp.valNode.value.trim())) {
      const runner = cmdProp.valNode.value.trim().toLowerCase();
      const argsProp = findProp(srvNode, 'args');
      const prevArgs = argsProp?.valNode?.type === 'array' ? astToPlain(argsProp.valNode) : [];
      if (argsProp && argsProp.valNode.type !== 'array') return;
      if (hasUnsafeWinCmdArgs(prevArgs)) {
        skippedUnsafeArgs.push(srvProp.key);
        return;
      }

      edits.push({
        start: cmdProp.valNode.start,
        end: cmdProp.valNode.end,
        text: '"cmd"',
      });

      if (argsProp) {
        const arrNode = argsProp.valNode;
        const hasItems = arrNode.items.length > 0;
        const insertOffset = arrNode.start + 1;
        const prefixText = hasItems
          ? `"/c", ${JSON.stringify(runner)}, `
          : `"/c", ${JSON.stringify(runner)}`;
        edits.push({
          start: insertOffset,
          end: insertOffset,
          text: prefixText,
        });
      } else {
        const propIndent = getLineIndentAt(src, cmdProp.keyNode.start);
        edits.push({
          start: cmdProp.valNode.end,
          end: cmdProp.valNode.end,
          text: `,${eol}${propIndent}"args": ["/c", ${JSON.stringify(runner)}]`,
        });
      }
      updatedServers.push(srvProp.key);
    }
  };

  const visitContainerNode = (containerNode) => {
    if (!containerNode || containerNode.type !== 'object') return false;
    for (const srvProp of containerNode.props) {
      if (targetName && srvProp.key !== targetName) continue;
      processServerProp(srvProp);
    }
    return true;
  };

  // Match `extractMcpRecordsFromJsonObj` precedence: mcpServers -> mcp_servers -> mcp (first present container ONLY!)
  const pickFirstContainer = (parentObj) =>
    findProp(parentObj, 'mcpServers')?.valNode ||
    findProp(parentObj, 'mcp_servers')?.valNode ||
    findProp(parentObj, 'mcp')?.valNode ||
    null;

  if (targetProject) {
    const projectsProp = findProp(root, 'projects');
    if (projectsProp?.valNode?.type === 'object') {
      const normTargetProj = normalizeFsPath(targetProject);
      const matchedProj = projectsProp.valNode.props.find(
        (p) => p.key === targetProject || normalizeFsPath(p.key) === normTargetProj
      );
      if (matchedProj?.valNode?.type === 'object') {
        visitContainerNode(pickFirstContainer(matchedProj.valNode));
      }
    }
  } else {
    visitContainerNode(pickFirstContainer(root));
  }

  if (duplicateKeyServers.length > 0) {
    return {
      changed: false,
      text: src,
      updatedServers: [],
      error: `Duplicate command/args key detected in MCP server(s): ${duplicateKeyServers.join(', ')}`,
    };
  }

  if (edits.length === 0) {
    return {
      changed: false,
      text: src,
      updatedServers: [],
      ...(skippedUnsafeArgs.length > 0 ? { skippedUnsafeArgs } : {}),
    };
  }

  // Apply non-overlapping span edits from back to front so offsets stay exact
  edits.sort((a, b) => b.start - a.start);
  let nextText = src;
  for (const ed of edits) {
    nextText = nextText.slice(0, ed.start) + ed.text + nextText.slice(ed.end);
  }

  // Validate result parses cleanly as JSON/JSONC before returning
  try {
    parseJsoncWithSpans(nextText);
  } catch (err) {
    return { changed: false, text: src, updatedServers: [], error: `Rewritten JSON/JSONC failed validation: ${err?.message || err}` };
  }

  return {
    changed: nextText !== src,
    text: nextText,
    updatedServers,
    ...(skippedUnsafeArgs.length > 0 ? { skippedUnsafeArgs } : {}),
  };
}

/**
 * Rewrite bare `command = "npx"` inside `[mcp_servers.<name>]` in Codex TOML.
 * Handles `args` appearing BEFORE or AFTER `command` AND multiline `args = [...]` arrays,
 * never inserting duplicate `args` keys and refusing args containing Windows cmd metacharacters.
 *
 * @param {string} rawText
 * @param {{ serverName?: string, runner?: string }} [opts]
 * @returns {{ changed: boolean, text: string, skippedUnsafeArgs?: string[], error?: string }}
 */
/**
 * Decode a single TOML basic string (`"..."`) with full TOML escape semantics (`\uXXXX`, `\UXXXXXXXX`, `\b`, `\t`, `\n`, `\f`, `\r`, `\"`, `\\`).
 * Returns `null` on invalid escape sequence.
 */
function decodeTomlBasicString(inner) {
  let out = '';
  let i = 0;
  while (i < inner.length) {
    if (inner[i] !== '\\') {
      out += inner[i++];
      continue;
    }
    if (i + 1 >= inner.length) return null;
    const nxt = inner[i + 1];
    if (nxt === 'b') { out += '\b'; i += 2; continue; }
    if (nxt === 't') { out += '\t'; i += 2; continue; }
    if (nxt === 'n') { out += '\n'; i += 2; continue; }
    if (nxt === 'f') { out += '\f'; i += 2; continue; }
    if (nxt === 'r') { out += '\r'; i += 2; continue; }
    if (nxt === '"') { out += '"'; i += 2; continue; }
    if (nxt === '\\') { out += '\\'; i += 2; continue; }
    if (nxt === 'u') {
      const hex = inner.slice(i + 2, i + 6);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
      out += String.fromCodePoint(parseInt(hex, 16));
      i += 6;
      continue;
    }
    if (nxt === 'U') {
      const hex = inner.slice(i + 2, i + 10);
      if (!/^[0-9a-fA-F]{8}$/.test(hex)) return null;
      const cp = parseInt(hex, 16);
      if (cp > 0x10ffff) return null;
      out += String.fromCodePoint(cp);
      i += 10;
      continue;
    }
    return null;
  }
  return out;
}

/**
 * Decode a TOML array of string literals (`"..."`, `'...'`), respecting comments and trailing commas.
 * Returns `{ ok: true, values: string[] }` or `{ ok: false }` if any element is non-string or invalid.
 */
function decodeTomlStringArray(innerRaw) {
  const values = [];
  let i = 0;
  const len = innerRaw.length;
  const skipWs = () => {
    while (i < len) {
      const ch = innerRaw[i];
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') { i++; continue; }
      if (ch === '#') {
        while (i < len && innerRaw[i] !== '\n') i++;
        continue;
      }
      break;
    }
  };
  skipWs();
  while (i < len) {
    const ch = innerRaw[i];
    if (ch === '"') {
      if (innerRaw.startsWith('"""', i)) return { ok: false };
      let j = i + 1;
      while (j < len) {
        if (innerRaw[j] === '\\') { j += 2; continue; }
        if (innerRaw[j] === '"') break;
        j++;
      }
      if (j >= len || innerRaw[j] !== '"') return { ok: false };
      const decoded = decodeTomlBasicString(innerRaw.slice(i + 1, j));
      if (decoded === null) return { ok: false };
      values.push(decoded);
      i = j + 1;
    } else if (ch === "'") {
      if (innerRaw.startsWith("'''", i)) return { ok: false };
      const j = innerRaw.indexOf("'", i + 1);
      if (j === -1) return { ok: false };
      values.push(innerRaw.slice(i + 1, j));
      i = j + 1;
    } else {
      return { ok: false };
    }
    skipWs();
    if (i < len) {
      if (innerRaw[i] === ',') {
        i++;
        skipWs();
      } else {
        return { ok: false };
      }
    }
  }
  return { ok: true, values };
}

function parseTomlHeaderMcpServer(headerStr) {
  const trimmed = headerStr.trim();
  if (!trimmed.startsWith('mcp_servers.')) return null;
  const rest = trimmed.slice('mcp_servers.'.length).trim();
  if (!rest) return null;
  // Quoted server name (may contain dots, e.g. [mcp_servers."my.srv"])
  if (rest.startsWith('"') && rest.endsWith('"') && rest.length >= 2) {
    const inner = rest.slice(1, -1);
    const decoded = decodeTomlBasicString(inner);
    return decoded && !inner.includes('"') ? decoded : null;
  }
  if (rest.startsWith("'") && rest.endsWith("'") && rest.length >= 2) {
    const inner = rest.slice(1, -1);
    return inner && !inner.includes("'") ? inner : null;
  }
  // Bare single segment (exclude sub-tables like mcp_servers.demo.env)
  if (/^[A-Za-z0-9_-]+$/.test(rest)) return rest;
  return null;
}

function decodeTomlKeyToken(rawKey) {
  const t = rawKey.trim();
  if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) {
    return decodeTomlBasicString(t.slice(1, -1));
  }
  if (t.startsWith("'") && t.endsWith("'") && t.length >= 2) {
    return t.slice(1, -1);
  }
  return t;
}

function advanceTomlMultilineState(ln, curDelim) {
  let delim = curDelim;
  let c = 0;
  let inSingleLineStr = null;
  while (c < ln.length) {
    if (delim) {
      if (delim === '"""' && ln[c] === '\\') { c += 2; continue; }
      if (ln.startsWith(delim, c)) {
        delim = null;
        c += 3;
        continue;
      }
      c++;
      continue;
    }
    if (inSingleLineStr) {
      if (inSingleLineStr === '"' && ln[c] === '\\') { c += 2; continue; }
      if (ln[c] === inSingleLineStr) inSingleLineStr = null;
      c++;
      continue;
    }
    if (ln[c] === '#') break;
    if (ln.startsWith('"""', c)) { delim = '"""'; c += 3; continue; }
    if (ln.startsWith("'''", c)) { delim = "'''"; c += 3; continue; }
    if (ln[c] === '"' || ln[c] === "'") { inSingleLineStr = ln[c]; c++; continue; }
    c++;
  }
  return delim;
}

/**
 * Rewrite bare `command = "npx"` inside `[mcp_servers.<name>]` in Codex TOML.
 * - Tracks multiline string state (`"""`/`'''`) so headers inside strings are NEVER mistaken for tables
 * - Supports quoted server names containing dots (`[mcp_servers."my.srv"]`) and quoted keys (`"args"`, `'command'`)
 * - Decodes TOML string escapes before validating Windows cmd metacharacters
 * - Inserts `"/c", "<runner>"` immediately after `[` (correct order even for `args = ["-y",\n "pkg"]`)
 *
 * @param {string} rawText
 * @param {{ serverName?: string, runner?: string }} [opts]
 * @returns {{ changed: boolean, text: string, skippedUnsafeArgs?: string[], error?: string }}
 */
export function rewriteBareWinMcpInTomlText(rawText, opts = {}) {
  const src = String(rawText || '');
  const eol = src.includes('\r\n') ? '\r\n' : '\n';
  const lines = src.split(/\r?\n/);
  const targetName = typeof opts.serverName === 'string' && opts.serverName.trim() ? opts.serverName.trim() : null;
  const runnerFilter =
    typeof opts.runner === 'string' && /^(?:npx|uvx)$/i.test(opts.runner.trim()) ? opts.runner.trim().toLowerCase() : null;
  const runnerRe = runnerFilter ? new RegExp(`^${runnerFilter}$`, 'i') : /^(?:npx|uvx)$/i;

  // Partition into table sections while respecting multiline TOML string boundaries (""" / ''')
  const sections = [];
  let curStart = 0;
  let curServer = null;
  let multilineDelim = null;

  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    if (!multilineDelim) {
      const trimmed = ln.trim();
      // Array-of-tables headers [[...]] end any open [mcp_servers.<name>] section
      if (/^\[\[[^\]]+\]\]\s*(?:#.*)?$/.test(trimmed)) {
        if (curServer !== null) sections.push({ server: curServer, start: curStart, end: i });
        curServer = null;
        curStart = i + 1;
        continue;
      }
      const secMatch = trimmed.match(/^\[([^\]]+)\]\s*(?:#.*)?$/);
      if (secMatch) {
        if (curServer !== null) sections.push({ server: curServer, start: curStart, end: i });
        curServer = parseTomlHeaderMcpServer(secMatch[1]);
        curStart = i + 1;
        continue;
      }
    }
    multilineDelim = advanceTomlMultilineState(ln, multilineDelim);
  }
  if (curServer !== null) sections.push({ server: curServer, start: curStart, end: lines.length });

  let changed = false;
  const skippedUnsafeArgs = [];

  for (let s = sections.length - 1; s >= 0; s--) {
    const sec = sections[s];
    if (targetName && sec.server !== targetName) continue;

    let cmdLineIdx = -1;
    let cmdCount = 0;
    let cmdPrefix = '';
    let cmdSuffix = '';
    let foundRunner = null;
    let argsStartIdx = -1;
    let argsEndIdx = -1;
    let argsCount = 0;
    let argsOpenCol = -1;
    let secMultilineDelim = null;

    for (let idx = sec.start; idx < sec.end; idx++) {
      const line = lines[idx];
      if (secMultilineDelim) {
        secMultilineDelim = advanceTomlMultilineState(line, secMultilineDelim);
        continue;
      }
      const kv = line.match(/^(\s*(?:"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)\s*=\s*)(.*)$/);
      if (!kv) {
        secMultilineDelim = advanceTomlMultilineState(line, secMultilineDelim);
        continue;
      }
      const rawKeyMatch = kv[1].match(/^\s*("(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)/);
      if (!rawKeyMatch) {
        secMultilineDelim = advanceTomlMultilineState(line, secMultilineDelim);
        continue;
      }
      const keyName = decodeTomlKeyToken(rawKeyMatch[1]);

      if (keyName === 'command') {
        cmdCount++;
        const valMatch = kv[2].match(/^("(?:[^"\\]|\\.)*"|'[^']*')(\s*(?:#.*)?)$/);
        if (valMatch && cmdLineIdx === -1) {
          const decodedCmd = decodeTomlKeyToken(valMatch[1]);
          if (decodedCmd && runnerRe.test(decodedCmd.trim())) {
            cmdLineIdx = idx;
            cmdPrefix = kv[1];
            cmdSuffix = valMatch[2];
            foundRunner = decodedCmd.trim().toLowerCase();
          }
        }
        secMultilineDelim = advanceTomlMultilineState(line, secMultilineDelim);
      } else if (keyName === 'args') {
        argsCount++;
        if (argsStartIdx === -1) {
          const rhsTrim = kv[2].trimStart();
          if (!rhsTrim.startsWith('[')) {
            return { changed: false, text: src, error: 'Unsupported non-array args value in TOML' };
          }
          const openCol = kv[1].length + (kv[2].length - rhsTrim.length);
          argsStartIdx = idx;
          argsOpenCol = openCol;
          let depth = 0;
          let inStr = null;
          let closeIdx = -1;
          for (let j = idx; j < sec.end; j++) {
            const ln = lines[j];
            for (let c = j === idx ? openCol : 0; c < ln.length; c++) {
              const ch = ln[c];
              if (inStr) {
                if (inStr === '"' && ch === '\\') { c++; continue; }
                if (ch === inStr) inStr = null;
                continue;
              }
              if (ch === '#') break;
              if (ch === '"' || ch === "'") { inStr = ch; continue; }
              if (ch === '[') depth++;
              else if (ch === ']') {
                depth--;
                if (depth === 0) {
                  closeIdx = j;
                  break;
                }
              }
            }
            if (closeIdx !== -1) break;
          }
          if (closeIdx !== -1) {
            argsEndIdx = closeIdx;
            idx = closeIdx; // Skip over multiline args body
          } else {
            return { changed: false, text: src, error: 'Malformed multiline args array in TOML' };
          }
        }
      } else {
        secMultilineDelim = advanceTomlMultilineState(line, secMultilineDelim);
      }
    }

    if (cmdCount > 1 || argsCount > 1) {
      return { changed: false, text: src, error: `Duplicate command/args key detected in [mcp_servers.${sec.server}]` };
    }
    if (cmdLineIdx === -1 || !foundRunner) continue;

    if (argsStartIdx !== -1) {
      const rawArrBlock = lines.slice(argsStartIdx, argsEndIdx + 1).join('\n');
      const arrStart = rawArrBlock.indexOf('[');
      const arrEnd = rawArrBlock.lastIndexOf(']');
      const innerRaw = rawArrBlock.slice(arrStart + 1, arrEnd);
      const decoded = decodeTomlStringArray(innerRaw);
      if (!decoded.ok || hasUnsafeWinCmdArgs(decoded.values)) {
        skippedUnsafeArgs.push(sec.server);
        continue;
      }

      lines[cmdLineIdx] = `${cmdPrefix}"cmd"${cmdSuffix}`;
      // Insert right after the opening `[` column so both `args = ["-y",\n "pkg"]` and `args = [\n "-y"\n]` preserve exact element order!
      const openLine = lines[argsStartIdx];
      const afterBracket = openLine.slice(argsOpenCol + 1);
      const hasElements = decoded.values.length > 0;
      const prefixInsert = hasElements ? `"/c", "${foundRunner}", ` : `"/c", "${foundRunner}"`;
      lines[argsStartIdx] = openLine.slice(0, argsOpenCol + 1) + prefixInsert + afterBracket;
      changed = true;
    } else {
      lines[cmdLineIdx] = `${cmdPrefix}"cmd"${cmdSuffix}`;
      lines.splice(cmdLineIdx + 1, 0, `args = ["/c", "${foundRunner}"]`);
      changed = true;
    }
  }

  return {
    changed,
    text: lines.join(eol),
    ...(skippedUnsafeArgs.length > 0 ? { skippedUnsafeArgs } : {}),
  };
}

/**
 * Plan a single or combined `mcp-windows` / Codex TOML backslash fix for one canonical config file.
 * @param {any | any[]} itemOrItems
 * @param {any} [opts]
 */
async function planMcpWindowsFix(itemOrItems, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const items = Array.isArray(itemOrItems) ? itemOrItems : [itemOrItems];
  const primary = items[0] || {};
  const targetPath = typeof primary?.path === 'string' ? primary.path.trim() : '';
  const base = {
    kind: 'mcp-windows',
    sourceKind: primary?.kind || 'mcp-windows',
    key: items.length > 1 ? `mcp-windows:file:${normalizeFsPath(targetPath)}` : primary?.key || `mcp-windows:${targetPath}`,
    title: items.length > 1 ? `Fix ${items.length} Windows MCP/TOML issue(s) in ${path.basename(targetPath)}` : primary?.title || 'Fix Windows MCP / TOML config',
    fixTier: FIX_TIERS.CONFIRM_WITH_DIFF,
    targetPath,
    item: primary,
    items,
  };

  // Gate automatic rewrites by supported config format (YAML configs like Hermes config.yaml are manual-guided)
  if (/\.(?:ya?ml)$/i.test(targetPath)) {
    return {
      ...base,
      fixTier: FIX_TIERS.MANUAL_GUIDED,
      ok: true,
      status: 'skipped',
      reason: `YAML MCP config (${path.basename(targetPath)}) is not auto-rewritten; update command/args manually`,
    };
  }

  const isWorkspaceScoped = items.some(
    (it) => isWorkspaceScopedItem(it) || /\b(?:project|workspace)\b/i.test(String(it?.mcp?.source || ''))
  );
  let workspaceAnchor = null;
  if (isWorkspaceScoped) {
    workspaceAnchor = path.resolve(opts.cwd || process.cwd());
    const anc = verifyNoSymlinkedAncestors(workspaceAnchor, targetPath, 'workspace MCP config', platform);
    if (!anc.ok) {
      return { ...base, ok: false, status: 'failed', error: anc.error };
    }
  } else if (opts.cwd && targetPath) {
    const candidateAnchor = path.resolve(opts.cwd);
    if (isPathInsideDir(path.resolve(targetPath), candidateAnchor, platform)) {
      const anc = verifyNoSymlinkedAncestors(candidateAnchor, targetPath, 'workspace MCP config', platform);
      if (anc.ok) {
        workspaceAnchor = candidateAnchor;
      }
    }
  }

  const read = readFileSingleFd(targetPath, MAX_FIX_TEXT_BYTES, opts.fsOps || fs);
  if (!read.ok) {
    return { ...base, ok: false, status: 'failed', error: read.error };
  }
  if (isBinaryBufferLocal(read.buf)) {
    return { ...base, ok: false, status: 'failed', error: 'Refusing to modify binary file' };
  }

  const beforeText = read.buf.toString('utf8');
  const isToml = /\.toml$/i.test(read.path) || items.some((it) => it?.configResult?.format === 'toml');
  let afterText = beforeText;
  const summaries = [];
  const unsafeArgServers = [];

  for (const it of items) {
    if (isToml) {
      // ONLY run TOML backslash escaper for diagnosed backslash findings (never blindly on bare-runner-only fixes)
      if (isFixableWinTomlBackslashItem(it)) {
        const escaped = escapeUnescapedWindowsBackslashesInToml(afterText);
        if (escaped.changed) {
          afterText = escaped.text;
          summaries.push(`Escape ${escaped.replacements} unescaped Windows backslash(es) in ${path.basename(read.path)}`);
        }
      }
      if (it?.winMcpIssue === 'bare-runner' || it?.kind === 'mcp-windows') {
        const mcpToml = rewriteBareWinMcpInTomlText(afterText, {
          serverName: it?.mcp?.name,
          runner: it?.runner,
        });
        if (mcpToml.error) {
          return { ...base, ok: false, status: 'failed', error: mcpToml.error };
        }
        if (mcpToml.skippedUnsafeArgs?.length) {
          unsafeArgServers.push(...mcpToml.skippedUnsafeArgs);
        }
        if (mcpToml.changed) {
          afterText = mcpToml.text;
          summaries.push(`Wrap bare ${it?.runner || 'npx'} with cmd /c for ${it?.mcp?.name || 'server'} in ${path.basename(read.path)}`);
        }
      }
    } else {
      const rewritten = rewriteBareWinMcpInJsonText(afterText, {
        serverName: it?.mcp?.name,
        projectPath: it?.mcp?.projectPath,
        runner: it?.runner || 'npx',
      });
      if (rewritten.error) {
        return { ...base, ok: false, status: 'failed', error: rewritten.error };
      }
      if (rewritten.skippedUnsafeArgs?.length) {
        unsafeArgServers.push(...rewritten.skippedUnsafeArgs);
      }
      if (rewritten.changed) {
        afterText = rewritten.text;
        summaries.push(`Wrap bare ${it?.runner || 'npx'} -> cmd /c for ${rewritten.updatedServers.join(', ')} in ${path.basename(read.path)}`);
      }
    }
  }

  if (afterText === beforeText) {
    if (unsafeArgServers.length > 0) {
      return {
        ...base,
        ok: true,
        status: 'skipped',
        reason: `Skipped ${unsafeArgServers.join(', ')}: args contain Windows cmd metacharacters (&, |, %, etc.) that cannot safely wrap with cmd /c — configure a direct executable path manually`,
      };
    }
    return { ...base, ok: true, status: 'noop', reason: 'Config file already fixed or no matching entry found' };
  }

  // Re-validate rewritten TOML before planning so unparseable/unresolved rewrites are refused (#342)
  if (isToml) {
    const { validateTomlSyntax } = await loadLazyMod('doctor', DOCTOR_MOD_URL);
    const tomlCheck = validateTomlSyntax(afterText);
    if (!tomlCheck?.valid) {
      return {
        ...base,
        ok: false,
        status: 'failed',
        error: `Rewritten TOML failed validation${tomlCheck?.errorLine ? ` (line ${tomlCheck.errorLine})` : ''}: ${tomlCheck?.errorMessage || 'invalid TOML syntax'}`,
      };
    }
    const hadBackslashItem = items.some((it) => isFixableWinTomlBackslashItem(it));
    const unresolvedBackslashWarn =
      hadBackslashItem &&
      Array.isArray(tomlCheck.warnings) &&
      tomlCheck.warnings.find((w) => /unescaped windows backslash/i.test(String(w?.message || '')));
    if (unresolvedBackslashWarn) {
      return {
        ...base,
        ok: false,
        status: 'failed',
        error: `Rewritten TOML still contains unescaped Windows backslash${unresolvedBackslashWarn.line ? ` (line ${unresolvedBackslashWarn.line})` : ''}`,
      };
    }
  }

  const summary = summaries.join('; ');
  const diff = buildRedactedUnifiedDiff(beforeText, afterText, { filePath: read.path, isToml });
  return {
    ...base,
    ok: true,
    status: 'planned',
    targetPath: read.path,
    ...(workspaceAnchor ? { workspaceAnchor } : {}),
    beforeSha256: read.sha256,
    beforeIno: read.stat.ino,
    beforeDev: read.stat.dev,
    afterText,
    diffLines: diff.diffLines,
    diffText: diff.diffText,
    summary,
    ...(unsafeArgServers.length > 0
      ? { warnings: [`Skipped unsafe cmd-metacharacter server(s): ${unsafeArgServers.join(', ')}`] }
      : {}),
    previewLines: [`File: ${read.path}`, `Fix:  ${summary}`, '', ...diff.diffLines.slice(0, 30)],
  };
}

async function applyMcpWindowsFix(plan, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const planItems = Array.isArray(plan.items) ? plan.items : plan.item ? [plan.item] : [];
  const isWorkspaceScoped = planItems.some(
    (it) => isWorkspaceScopedItem(it) || /\b(?:project|workspace)\b/i.test(String(it?.mcp?.source || ''))
  );
  const workspaceAnchor =
    plan.workspaceAnchor ||
    (isWorkspaceScoped
      ? path.resolve(opts.cwd || process.cwd())
      : opts.cwd && isPathInsideDir(path.resolve(plan.targetPath), path.resolve(opts.cwd), platform)
        ? path.resolve(opts.cwd)
        : null);
  if (workspaceAnchor) {
    const anc = verifyNoSymlinkedAncestors(workspaceAnchor, plan.targetPath, 'workspace MCP config', platform);
    if (!anc.ok) {
      return { ...plan, ok: false, status: 'failed', error: `Aborted: ${anc.error}` };
    }
  }

  const checkIdentity = () => {
    const read = readFileSingleFd(plan.targetPath, MAX_FIX_TEXT_BYTES, opts.fsOps || fs);
    if (!read.ok) return { ok: false, error: read.error };
    if (plan.beforeSha256 && read.sha256 !== plan.beforeSha256) {
      return { ok: false, error: 'Aborted: config file changed on disk since diff preview was generated' };
    }
    if (plan.beforeIno && (read.stat.ino !== plan.beforeIno || read.stat.dev !== plan.beforeDev)) {
      return { ok: false, error: 'Aborted: config file was replaced on disk since diff preview was generated' };
    }
    return { ok: true, read };
  };

  const pre = checkIdentity();
  if (!pre.ok) {
    return { ...plan, ok: false, status: 'failed', error: pre.error };
  }

  const backup = await invokeBackupStrict('doctor-fix-mcp-windows', [pre.read.path], {
    ...opts,
    ...(workspaceAnchor ? { extraAllowedRoots: mergeExtraAllowedRoots(opts.extraAllowedRoots, workspaceAnchor) } : {}),
    note: `Before Windows MCP/TOML fix on ${path.basename(pre.read.path)}`,
  });
  if (!backup.ok) {
    return { ...plan, ok: false, status: 'failed', error: `Aborted: ${backup.error}` };
  }

  // Revalidate workspace boundary & config identity AFTER backup finishes, immediately before atomic replacement
  if (workspaceAnchor) {
    const postAnc = verifyNoSymlinkedAncestors(workspaceAnchor, plan.targetPath, 'workspace MCP config', platform);
    if (!postAnc.ok) {
      return { ...plan, ok: false, status: 'failed', error: `Aborted after backup: ${postAnc.error}` };
    }
  }
  const post = checkIdentity();
  if (!post.ok) {
    return { ...plan, ok: false, status: 'failed', error: `${post.error} (re-run preview)` };
  }

  try {
    writeFileAtomic(post.read.path, plan.afterText, {
      mode: 0o600,
      platform,
      tmpPrefix: '.hm-mcp-fix',
    });
    return {
      ...plan,
      ok: true,
      status: 'applied',
      backupId: backup.backupId,
      message: `${plan.summary} (backup: ${backup.backupId})`,
    };
  } catch (err) {
    return { ...plan, ok: false, status: 'failed', error: err?.message || String(err) };
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// Tier 2 Fixer 2: skill-duplicate (symlink/junction conversion or safe removal)
// ═════════════════════════════════════════════════════════════════════════════

function getAllowedSkillRootSpecs(opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const isWin = platform === 'win32';
  const home = path.resolve(opts.homeDir || os.homedir());
  const specs = [
    { rootPath: path.join(home, '.agents', 'skills'), anchor: home },
    { rootPath: path.join(home, '.claude', 'skills'), anchor: home },
    { rootPath: path.join(home, '.codex', 'skills'), anchor: home },
    { rootPath: path.join(home, '.cursor', 'skills'), anchor: home },
    { rootPath: path.join(home, '.gemini', 'antigravity', 'skills'), anchor: home },
    { rootPath: path.join(home, '.hermes', 'skills'), anchor: home },
    { rootPath: path.join(home, '.config', 'opencode', 'skills'), anchor: home },
  ];
  if (isWin) {
    const localAppData = path.resolve(opts.localAppDataDir || process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'));
    const anchor = isPathInsideDir(localAppData, home, platform) ? home : localAppData;
    specs.push({ rootPath: path.join(localAppData, 'hermes', 'skills'), anchor });
  }
  if (Array.isArray(opts.allowedSkillRoots)) {
    for (const r of opts.allowedSkillRoots) {
      if (typeof r === 'string' && r.trim()) {
        const abs = path.resolve(r.trim());
        specs.push({ rootPath: abs, anchor: path.dirname(abs) });
      }
    }
  }
  return specs;
}

/**
 * Compute a deterministic content fingerprint across the ENTIRE skill directory tree
 * (every relative file path + SHA-256 of contents). Refuses internal symlinks and excessive trees.
 *
 * @param {string} dirPath
 */
function fingerprintSkillTree(dirPath) {
  const relEntries = [];
  let totalBytes = 0;
  let totalFiles = 0;
  const stack = [dirPath];

  while (stack.length > 0) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch (err) {
      return { ok: false, error: `Unable to read skill directory ${cur}: ${err?.message || err}` };
    }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      const lst = lstatSafe(full);
      if (!lst) return { ok: false, error: `Unable to stat ${full}` };
      if (lst.isSymbolicLink()) {
        return { ok: false, error: `Skill directory contains internal symlink (${full}); skipping automatic deduplication` };
      }
      const rel = path.relative(dirPath, full).replace(/\\/g, '/');
      if (lst.isDirectory()) {
        relEntries.push(`D:${rel}`);
        stack.push(full);
      } else if (lst.isFile()) {
        totalFiles++;
        totalBytes += lst.size;
        if (totalFiles > MAX_SKILL_TREE_FILES || totalBytes > MAX_SKILL_TREE_BYTES) {
          return { ok: false, error: 'Skill directory exceeds safety cap for tree comparison' };
        }
        const read = readFileSingleFd(full, MAX_BACKUP_FILE_BYTES);
        if (!read.ok) {
          return { ok: false, error: `Cannot compare companion file ${rel}: ${read.error}` };
        }
        const execBit = process.platform === 'win32' ? '0' : (lst.mode & 0o111) !== 0 ? '1' : '0';
        relEntries.push(`F:${rel}:${execBit}:${read.sha256}`);
      } else {
        return { ok: false, error: `Unsupported file type in skill directory (${rel})` };
      }
    }
  }

  relEntries.sort();
  const treeHash = crypto.createHash('sha256').update(relEntries.join('\n')).digest('hex');
  return { ok: true, treeHash, bytes: totalBytes, files: totalFiles };
}

function validateSkillDirInsideAllowedRoots(skillDir, rootSpecs, platform) {
  const absDir = path.resolve(skillDir);
  let matched = null;
  for (const spec of rootSpecs) {
    const rootAbs = path.resolve(spec.rootPath);
    if (isPathInsideDir(absDir, rootAbs, platform) && normalizeFsPath(absDir) !== normalizeFsPath(rootAbs)) {
      matched = spec;
      break;
    }
  }
  if (!matched) {
    return { ok: false, error: `Refusing skill directory outside known skill roots (${absDir})` };
  }
  const anc = verifyNoSymlinkedAncestors(matched.anchor, absDir, 'skill directory', platform);
  if (!anc.ok) return anc;
  const skillMd = path.join(absDir, 'SKILL.md');
  const mdStat = lstatSafe(skillMd);
  if (!mdStat || mdStat.isSymbolicLink() || !mdStat.isFile()) {
    return { ok: false, error: `Missing regular SKILL.md inside ${absDir}` };
  }
  return { ok: true, dir: absDir, realDir: anc.realDir, skillMd };
}

function collectSymlinkReferencedSkillRealDirs(sk) {
  const protectedRealDirs = new Set();
  const addProtectedDir = (p) => {
    if (typeof p !== 'string' || !p.trim()) return;
    const abs = path.resolve(p.trim());
    const dir = path.basename(abs).toLowerCase() === 'skill.md' ? path.dirname(abs) : abs;
    const real = realpathSafe(dir) || dir;
    protectedRealDirs.add(normalizeFsPath(real));
  };
  for (const rec of Array.isArray(sk?.copyHashes) ? sk.copyHashes : []) {
    if (!rec || typeof rec !== 'object') continue;
    if (rec.referencedBySymlink) {
      addProtectedDir(rec.realPath || rec.path);
    }
    if (rec.isSymlink && !rec.isDanglingSymlink && rec.realPath) {
      addProtectedDir(rec.realPath);
    }
  }
  for (const loc of Array.isArray(sk?.locations) ? sk.locations : []) {
    if (!loc || typeof loc !== 'object') continue;
    if (loc.referencedBySymlink) {
      addProtectedDir(loc.realPath || loc.path);
    }
    if (loc.isSymlink && !loc.isDanglingSymlink && loc.realPath) {
      addProtectedDir(loc.realPath);
    }
  }
  return protectedRealDirs;
}

function planSkillDuplicateFix(item, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const isWin = platform === 'win32';
  const mode = opts.skillMode === 'remove' || opts.mode === 'remove' ? 'remove' : 'symlink';
  const sk = item?.skill || {};
  const rawPaths = Array.isArray(sk.paths) ? sk.paths : item?.path ? [item.path] : [];
  const base = {
    kind: 'skill-duplicate',
    key: item?.key || `skill-dup:${sk.name || 'skill'}`,
    title: item?.title || `Deduplicate skill ${sk.name || ''}`.trim(),
    fixTier: FIX_TIERS.CONFIRM_WITH_DIFF,
    mode,
    targetPath: rawPaths[0] || null,
    item,
  };

  if (rawPaths.length < 2) {
    return { ...base, ok: true, status: 'noop', reason: 'Fewer than 2 skill locations found' };
  }

  const rootSpecs = getAllowedSkillRootSpecs(opts);
  const home = path.resolve(opts.homeDir || os.homedir());
  const sharedAgentsRoot = normalizeFsPath(path.join(home, '.agents', 'skills'));
  const symlinkReferencedRealDirs = collectSymlinkReferencedSkillRealDirs(sk);

  // Collect distinct physical non-symlink skill directories (also detect on-disk symlinks referencing any copy)
  const physicalByReal = new Map();
  for (const rawFile of rawPaths) {
    if (typeof rawFile !== 'string' || !rawFile.trim()) continue;
    const absFile = path.resolve(rawFile.trim());
    const skillDir = path.basename(absFile).toLowerCase() === 'skill.md' ? path.dirname(absFile) : absFile;
    const lst = lstatSafe(skillDir);
    if (!lst) continue;
    if (lst.isSymbolicLink()) {
      const targetReal = realpathSafe(skillDir);
      if (targetReal) symlinkReferencedRealDirs.add(normalizeFsPath(targetReal));
      continue;
    }
    if (!lst.isDirectory()) continue;
    const realDir = realpathSafe(skillDir);
    if (!realDir) continue;
    const normReal = normalizeFsPath(realDir);
    if (!physicalByReal.has(normReal)) {
      physicalByReal.set(normReal, { dir: skillDir, realDir, normReal, skillFile: absFile });
    }
  }

  const physicalList = [...physicalByReal.values()];
  if (physicalList.length < 2) {
    return {
      ...base,
      ok: true,
      status: 'noop',
      reason: 'Skill locations already share a single physical directory (symlinked)',
    };
  }

  // Pick canonical directory strictly from TRUSTED global skill roots (never link a global skill into a repo checkout!)
  const trustedPhysical = physicalList.filter((p) => validateSkillDirInsideAllowedRoots(p.dir, rootSpecs, platform).ok);
  if (trustedPhysical.length === 0) {
    return {
      ...base,
      ok: true,
      status: 'skipped',
      reason: 'No skill copy resides in a trusted global skill root; skipping automatic deduplication',
    };
  }

  let canonical = null;
  if (typeof opts.canonicalDir === 'string' && opts.canonicalDir.trim()) {
    const normCanon = normalizeFsPath(path.resolve(opts.canonicalDir.trim()));
    canonical = trustedPhysical.find((p) => normalizeFsPath(p.dir) === normCanon) || null;
  }
  if (!canonical) {
    canonical =
      trustedPhysical.find((p) => symlinkReferencedRealDirs.has(p.normReal)) ||
      trustedPhysical.find((p) => normalizeFsPath(p.dir).startsWith(sharedAgentsRoot + path.sep)) ||
      trustedPhysical[0];
  }

  const canonRootCheck = validateSkillDirInsideAllowedRoots(canonical.dir, rootSpecs, platform);
  if (!canonRootCheck.ok) {
    return { ...base, ok: false, status: 'failed', error: canonRootCheck.error };
  }

  // Fingerprint complete canonical tree (SKILL.md + all companion files!)
  const canonFp = fingerprintSkillTree(canonical.dir);
  if (!canonFp.ok) {
    return { ...base, ok: true, status: 'skipped', reason: canonFp.error };
  }

  const duplicateDirs = [];
  const skippedReasons = [];
  let totalBytes = 0;

  for (const cand of physicalList) {
    if (cand.normReal === canonical.normReal) continue;
    // NEVER remove or replace a physical copy that another symlink points to!
    if (symlinkReferencedRealDirs.has(cand.normReal)) {
      skippedReasons.push(`Preserved ${cand.dir} (referenced by existing symlink)`);
      continue;
    }
    const check = validateSkillDirInsideAllowedRoots(cand.dir, rootSpecs, platform);
    if (!check.ok) {
      skippedReasons.push(check.error);
      continue;
    }
    const dupFp = fingerprintSkillTree(check.dir);
    if (!dupFp.ok) {
      skippedReasons.push(`${check.dir}: ${dupFp.error}`);
      continue;
    }
    if (dupFp.treeHash !== canonFp.treeHash) {
      skippedReasons.push(`Companion files differ between ${canonical.dir} and ${check.dir}; review manually`);
      continue;
    }
    totalBytes += dupFp.bytes;
    duplicateDirs.push(check.dir);
  }

  if (duplicateDirs.length === 0) {
    return {
      ...base,
      ok: true,
      status: 'skipped',
      ...(skippedReasons.length > 0 ? { skippedReasons } : {}),
      reason: skippedReasons[0] || 'No identical removable physical duplicate skill directories found',
    };
  }

  const linkKind = isWin ? 'junction' : 'symlink';
  const summary =
    mode === 'symlink'
      ? `Convert ${duplicateDirs.length} identical duplicate copy(ies) of "${sk.name || path.basename(canonical.dir)}" to ${linkKind} -> ${canonical.dir}`
      : `Remove ${duplicateDirs.length} identical duplicate copy(ies) of "${sk.name || path.basename(canonical.dir)}" (${formatBytes(totalBytes)})`;

  return {
    ...base,
    ok: true,
    status: 'planned',
    skillName: sk.name || path.basename(canonical.dir),
    canonicalDir: canonical.dir,
    canonicalTreeHash: canonFp.treeHash,
    duplicateDirs,
    estimatedBytes: totalBytes,
    summary,
    ...(skippedReasons.length > 0 ? { warnings: skippedReasons, skippedReasons } : {}),
    previewLines: [
      `Skill:     ${sk.name || path.basename(canonical.dir)}`,
      `Canonical: ${canonical.dir} (${canonFp.files} file(s) verified identical)`,
      ...duplicateDirs.map((d) =>
        mode === 'symlink' ? `Replace:   ${d} -> ${linkKind} to canonical` : `Remove:    ${d}`
      ),
      `Reclaim:   ~${formatBytes(totalBytes)} (verified pre-mutation backup required)`,
    ],
  };
}

async function applySkillDuplicateFix(plan, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const isWin = platform === 'win32';
  const rootSpecs = getAllowedSkillRootSpecs(opts);

  const canonLst = lstatSafe(plan.canonicalDir);
  if (!canonLst || canonLst.isSymbolicLink() || !canonLst.isDirectory()) {
    return { ...plan, ok: false, status: 'failed', error: `Canonical skill directory disappeared or is invalid (${plan.canonicalDir})` };
  }
  const canonReal = realpathSafe(plan.canonicalDir);
  if (!canonReal) {
    return { ...plan, ok: false, status: 'failed', error: 'Unable to resolve canonical skill directory realpath' };
  }
  const canonFp = fingerprintSkillTree(plan.canonicalDir);
  if (!canonFp.ok || (plan.canonicalTreeHash && canonFp.treeHash !== plan.canonicalTreeHash)) {
    return { ...plan, ok: false, status: 'failed', error: 'Aborted: canonical skill directory changed since preview' };
  }

  for (const dupDir of plan.duplicateDirs) {
    const check = validateSkillDirInsideAllowedRoots(dupDir, rootSpecs, platform);
    if (!check.ok) {
      return { ...plan, ok: false, status: 'failed', error: check.error };
    }
    if (normalizeFsPath(check.realDir) === normalizeFsPath(canonReal)) {
      return { ...plan, ok: false, status: 'failed', error: 'Duplicate path resolves to canonical physical directory' };
    }
    const dupFp = fingerprintSkillTree(dupDir);
    if (!dupFp.ok || dupFp.treeHash !== canonFp.treeHash) {
      return { ...plan, ok: false, status: 'failed', error: `Aborted: duplicate copy ${dupDir} diverged from canonical tree` };
    }
  }

  const { classifyBackupTargetEligibility } = await loadLazyMod('backup', BACKUP_MOD_URL);
  const eligibleFiles = [];
  const ineligibleFiles = [];
  const collectSkillFiles = (rootDir) => {
    const stack = [rootDir];
    while (stack.length > 0) {
      const cur = stack.pop();
      let entries;
      try {
        entries = fs.readdirSync(cur, { withFileTypes: true });
      } catch (err) {
        return { ok: false, error: `Unable to read skill directory ${cur}: ${err?.message || err}` };
      }
      for (const ent of entries) {
        const full = path.join(cur, ent.name);
        const lst = lstatSafe(full);
        if (!lst) return { ok: false, error: `Unable to stat ${full}` };
        if (lst.isSymbolicLink()) {
          return { ok: false, error: `Skill directory contains internal symlink (${full})` };
        }
        if (lst.isDirectory()) {
          stack.push(full);
        } else if (lst.isFile()) {
          const cls = classifyBackupTargetEligibility(full, {
            configDir: opts.configDir,
            backupDir: opts.backupDir,
            checkContent: true,
          });
          if (cls.eligible) {
            eligibleFiles.push(full);
          } else if (BENIGN_MANIFEST_ONLY_REASONS.has(cls.reason)) {
            ineligibleFiles.push({
              path: full,
              relPath: path.relative(rootDir, full).replace(/\\/g, '/'),
              sizeBytes: lst.size,
              mtimeMs: lst.mtimeMs,
              reason: cls.reason,
            });
          } else {
            return { ok: false, error: `Refusing skill companion file (${full}): backup ineligible (${cls.reason})` };
          }
        }
      }
    }
    return { ok: true };
  };

  for (const dupDir of plan.duplicateDirs) {
    const collected = collectSkillFiles(dupDir);
    if (!collected.ok) {
      return { ...plan, ok: false, status: 'failed', error: `Aborted: ${collected.error}` };
    }
  }

  const actionName = plan.mode === 'remove' ? 'doctor-fix-skill-remove' : 'doctor-fix-skill-symlink';
  const skillExtraRoots = mergeExtraAllowedRoots(
    opts.extraAllowedRoots,
    ...(Array.isArray(opts.allowedSkillRoots) ? opts.allowedSkillRoots : [])
  );
  let backupId = null;
  if (eligibleFiles.length > 0) {
    const backup = await invokeBackupStrict(actionName, eligibleFiles, {
      ...opts,
      ...(skillExtraRoots.length > 0 ? { extraAllowedRoots: skillExtraRoots } : {}),
      note: `Before ${plan.mode === 'remove' ? 'removing' : 'symlinking'} duplicate skill ${plan.skillName}`,
    });
    if (!backup.ok) {
      return { ...plan, ok: false, status: 'failed', error: `Aborted: ${backup.error}` };
    }
    backupId = backup.backupId;
  }

  const warnings = [];
  let manifestPath = null;
  if (ineligibleFiles.length > 0) {
    const storeRes = await resolveValidatedBackupStoreDir(opts);
    if (!storeRes.ok) {
      return { ...plan, ok: false, status: 'failed', backupId, error: `Aborted: ${storeRes.error}` };
    }
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const tok = crypto.randomBytes(4).toString('hex');
    manifestPath = path.join(storeRes.backupDir, `skill-dedupe-manifest-${ts}-${tok}.json`);
    try {
      writeFileAtomic(
        manifestPath,
        JSON.stringify(
          {
            action: actionName,
            timestamp: new Date().toISOString(),
            skillName: plan.skillName,
            canonicalDir: plan.canonicalDir,
            duplicateDirs: plan.duplicateDirs,
            backupId,
            backedUpFileCount: eligibleFiles.length,
            manifestOnlyFiles: ineligibleFiles,
          },
          null,
          2
        ) + '\n',
        { mode: 0o600, platform, tmpPrefix: '.hm-skill-bak' }
      );
    } catch (err) {
      return {
        ...plan,
        ok: false,
        status: 'failed',
        backupId,
        error: `Failed to write skill dedupe manifest (no files modified): ${err?.message || String(err)}`,
      };
    }
    warnings.push(
      `${ineligibleFiles.length} binary/ineligible skill companion file(s) recorded manifest-only (${path.basename(manifestPath)})`
    );
  }

  let freedBytes = 0;
  for (const dupDir of plan.duplicateDirs) {
    // Recheck canonical skill directory identity & fingerprint AFTER backup before EVERY destructive op!
    const postCanonCheck = validateSkillDirInsideAllowedRoots(plan.canonicalDir, rootSpecs, platform);
    if (!postCanonCheck.ok || normalizeFsPath(postCanonCheck.realDir) !== normalizeFsPath(canonReal)) {
      return { ...plan, ok: false, status: 'failed', error: 'Aborted after backup: canonical skill directory changed or moved' };
    }
    const postCanonFp = fingerprintSkillTree(plan.canonicalDir);
    if (!postCanonFp.ok || postCanonFp.treeHash !== canonFp.treeHash) {
      return { ...plan, ok: false, status: 'failed', error: 'Aborted after backup: canonical skill tree was modified while backup ran' };
    }
    const recheck = validateSkillDirInsideAllowedRoots(dupDir, rootSpecs, platform);
    if (!recheck.ok) {
      return { ...plan, ok: false, status: 'failed', error: `Aborted after backup: ${recheck.error}` };
    }
    const postFp = fingerprintSkillTree(dupDir);
    if (!postFp.ok || postFp.treeHash !== canonFp.treeHash) {
      return { ...plan, ok: false, status: 'failed', error: `Aborted after backup: ${dupDir} changed while backup ran` };
    }

    if (plan.mode === 'remove') {
      try {
        fs.rmSync(dupDir, { recursive: true, force: false });
        freedBytes += postFp.bytes;
      } catch (err) {
        return { ...plan, ok: false, status: 'failed', error: err?.message || String(err) };
      }
      continue;
    }

    // Safe swap: link creation + realpath verification is the COMMIT POINT.
    const token = crypto.randomBytes(5).toString('hex');
    const stagingDir = path.join(path.dirname(dupDir), `.${path.basename(dupDir)}.hm-swap-${process.pid}-${token}`);
    let renamedToStaging = false;
    let linkCreated = false;
    try {
      fs.renameSync(dupDir, stagingDir);
      renamedToStaging = true;

      fs.symlinkSync(plan.canonicalDir, dupDir, isWin ? 'junction' : 'dir');
      linkCreated = true;

      const linkedReal = realpathSafe(dupDir);
      if (!linkedReal || normalizeFsPath(linkedReal) !== normalizeFsPath(canonReal)) {
        throw new Error('Created link does not resolve to canonical skill directory');
      }
    } catch (err) {
      let rollbackOk = true;
      if (linkCreated) {
        try {
          fs.unlinkSync(dupDir);
        } catch {
          rollbackOk = false;
        }
      }
      if (renamedToStaging && fs.existsSync(stagingDir) && !lstatSafe(dupDir)) {
        try {
          fs.renameSync(stagingDir, dupDir);
        } catch {
          rollbackOk = false;
        }
      }
      return {
        ...plan,
        ok: false,
        status: 'failed',
        error: rollbackOk
          ? `Failed to convert ${dupDir} to link (restored original directory): ${err?.message || String(err)}`
          : `Failed to convert ${dupDir} to link and rollback was incomplete (staging retained at ${stagingDir}): ${err?.message || String(err)}`,
      };
    }

    // Post-commit staging cleanup: NEVER delete the verified working link if staging cleanup hits a locked file!
    try {
      fs.rmSync(stagingDir, { recursive: true, force: false });
      freedBytes += postFp.bytes;
    } catch (cleanErr) {
      warnings.push(
        `Link created and verified at ${dupDir}, but leftover staging dir could not be removed (${stagingDir}): ${cleanErr?.message || cleanErr}`
      );
    }
  }

  return {
    ...plan,
    ok: true,
    status: 'applied',
    freedBytes,
    backupId,
    ...(manifestPath ? { manifestPath } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
    message: `${plan.summary}${backupId ? ` (backup: ${backupId})` : ''}${manifestPath ? ` (manifest: ${path.basename(manifestPath)})` : ''}`,
  };
}

// ═════════════════════════════════════════════════════════════════════════════
// Tier 2 Fixer 3: state-bloat (retention-based safe pruning keeping newest entries)
// ═════════════════════════════════════════════════════════════════════════════

function resolveExpectedStateBloatSpec(item, opts = {}) {
  const sb = item?.stateBloat || {};
  const id = String(sb.id || '');
  const harnessId = String(sb.harnessId || item?.harness || '');
  const homeDir = path.resolve(opts.homeDir || os.homedir());
  const cwd = opts.cwd ? path.resolve(opts.cwd) : process.cwd();

  if (harnessId === 'claude' && id === 'file-history') {
    return {
      id,
      harnessId,
      anchor: homeDir,
      expectedDir: path.join(homeDir, '.claude', 'file-history'),
      defaultRetentionDays: DEFAULT_STATE_RETENTION_DAYS,
      isCodexTurnDiffs: false,
    };
  }
  if (harnessId === 'claude' && id === 'debug') {
    return {
      id,
      harnessId,
      anchor: homeDir,
      expectedDir: path.join(homeDir, '.claude', 'debug'),
      defaultRetentionDays: DEFAULT_DEBUG_RETENTION_DAYS,
      isCodexTurnDiffs: false,
    };
  }
  if (harnessId === 'gemini' && id === 'tmp') {
    return {
      id,
      harnessId,
      anchor: homeDir,
      expectedDir: path.join(homeDir, '.gemini', 'tmp'),
      defaultRetentionDays: DEFAULT_STATE_RETENTION_DAYS,
      isCodexTurnDiffs: false,
      // Never prune resumable Gemini CLI conversation transcripts, checkpoints, logs, or shell history in ~/.gemini/tmp (#339)!
      excludeDirNames: new Set(['chats', 'checkpoints']),
      excludeFilePredicate: (fileName) => {
        const lower = String(fileName || '').toLowerCase();
        if (lower === 'logs.json' || lower === 'shell_history') return true;
        if (lower.startsWith('checkpoint-') && lower.endsWith('.json')) return true;
        return false;
      },
    };
  }
  if (harnessId === 'codex' && id === 'turn-diffs') {
    return {
      id,
      harnessId,
      anchor: cwd,
      expectedDir: path.join(cwd, '.git', 'refs', 'codex', 'turn-diffs'),
      defaultRetentionDays: DEFAULT_STATE_RETENTION_DAYS,
      isCodexTurnDiffs: true,
    };
  }
  return null;
}

function collectRegularFilesBounded(
  rootDir,
  {
    maxDepth = MAX_STATE_PRUNE_DEPTH,
    maxEntries = MAX_STATE_PRUNE_ENTRIES,
    excludeDirNames = null,
    excludeFilePredicate = null,
  } = {}
) {
  const files = [];
  let skippedSymlinks = 0;
  let visited = 0;
  const stack = [{ dir: rootDir, depth: 0 }];

  while (stack.length > 0 && visited < maxEntries) {
    const { dir, depth } = stack.pop();
    let dirEntries;
    try {
      dirEntries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of dirEntries) {
      if (visited >= maxEntries) break;
      visited++;
      const full = path.join(dir, ent.name);
      const lst = lstatSafe(full);
      if (!lst) continue;
      if (lst.isSymbolicLink()) {
        skippedSymlinks++;
        continue;
      }
      if (lst.isDirectory()) {
        if (excludeDirNames && excludeDirNames.has(ent.name.toLowerCase())) {
          continue;
        }
        if (depth < maxDepth) stack.push({ dir: full, depth: depth + 1 });
      } else if (lst.isFile()) {
        if (typeof excludeFilePredicate === 'function' && excludeFilePredicate(ent.name, full)) {
          continue;
        }
        files.push({
          path: full,
          relPath: path.relative(rootDir, full),
          sizeBytes: lst.size,
          mtimeMs: lst.mtimeMs,
          dev: lst.dev,
          ino: lst.ino,
        });
      }
    }
  }
  return { files, skippedSymlinks };
}

function resolveStateBloatBackupBudgetBytes(maxStoreBytesDefault, opts = {}) {
  const storeCap =
    Number.isFinite(Number(opts.maxStoreBytes)) && Number(opts.maxStoreBytes) > 0
      ? Math.floor(Number(opts.maxStoreBytes))
      : maxStoreBytesDefault;
  if (Number.isFinite(Number(opts.backupBudgetBytes)) && Number(opts.backupBudgetBytes) > 0) {
    return Math.min(storeCap, Math.floor(Number(opts.backupBudgetBytes)));
  }
  if (Number.isFinite(Number(opts.maxStoreBytes)) && Number(opts.maxStoreBytes) > 0) {
    return storeCap;
  }
  // Default: cap each state-bloat content backup at 50% of MAX_STORE_BYTES (25 MiB) so
  // large state directories (>500 MB) never abort with ESTORECAP or evict all user snapshots (#341)
  return Math.max(1024, Math.floor(storeCap * 0.5));
}

async function planStateBloatFix(item, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const sb = item?.stateBloat || {};
  const base = {
    kind: 'state-bloat',
    key: item?.key || `state-bloat:${sb.harnessId || 'harness'}:${sb.id || 'state'}`,
    title: item?.title || 'Prune bloated harness state',
    fixTier: FIX_TIERS.CONFIRM_WITH_DIFF,
    targetPath: item?.path || sb.path || null,
    item,
  };

  const spec = resolveExpectedStateBloatSpec(item, opts);
  if (!spec) {
    return {
      ...base,
      fixTier: FIX_TIERS.MANUAL_GUIDED,
      ok: true,
      status: 'skipped',
      reason: `State bloat target (${sb.id || 'unknown'}) requires manual review or sqlite VACUUM; never auto-pruned`,
    };
  }

  // Packed-only Codex turn-diff refs (no loose directory on disk) -> skip cleanly instead of failing!
  if (spec.isCodexTurnDiffs && (sb.looseRefCount === 0 || !lstatSafe(spec.expectedDir))) {
    return {
      ...base,
      fixTier: FIX_TIERS.MANUAL_GUIDED,
      ok: true,
      status: 'skipped',
      reason: 'Codex turn-diff refs are stored only in .git/packed-refs (no loose ref mtime available); inspect with `git for-each-ref refs/codex/turn-diffs` and delete reviewed refs manually',
    };
  }

  const check = verifyNoSymlinkedAncestors(spec.anchor, spec.expectedDir, 'harness state directory', platform);
  if (!check.ok) {
    return { ...base, ok: false, status: 'failed', error: check.error };
  }

  const retentionDays =
    Number.isFinite(opts.retentionDays) && opts.retentionDays > 0
      ? Number(opts.retentionDays)
      : spec.defaultRetentionDays;
  const minKeep =
    Number.isFinite(opts.minKeep) && opts.minKeep >= 0
      ? Math.floor(Number(opts.minKeep))
      : DEFAULT_STATE_MIN_KEEP;
  const nowMs = Number.isFinite(opts.nowMs) ? Number(opts.nowMs) : Date.now();
  const cutoffMs = nowMs - retentionDays * 86400 * 1000;

  const { files, skippedSymlinks } = collectRegularFilesBounded(check.realDir, {
    excludeDirNames: spec.excludeDirNames || null,
    excludeFilePredicate: spec.excludeFilePredicate || null,
  });
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const kept = [];
  const toPrune = [];
  let skippedSymbolicRefs = 0;

  const backupMod = !spec.isCodexTurnDiffs ? await loadLazyMod('backup', BACKUP_MOD_URL) : null;
  const classifyFn = backupMod?.classifyBackupTargetEligibility || null;

  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (i < minKeep || f.mtimeMs >= cutoffMs) {
      kept.push(f);
      continue;
    }
    if (spec.isCodexTurnDiffs) {
      const refName = `refs/codex/turn-diffs/${f.relPath.replace(/\\/g, '/')}`;
      if (!SAFE_CODEX_TURN_DIFF_REF_RE.test(refName) || refName.includes('..')) {
        skippedSymbolicRefs++;
        continue;
      }
      const refRead = readFileSingleFd(f.path, 256);
      const oid = refRead.ok ? refRead.buf.toString('utf8').trim() : '';
      // Reject symbolic refs (`ref: ...`) and malformed ref files!
      if (!DIRECT_GIT_OID_RE.test(oid)) {
        skippedSymbolicRefs++;
        continue;
      }
      toPrune.push({ ...f, refName, expectedOid: oid });
    } else {
      if (backupMod?.isProtectedBackupAuthPath?.(f.path)) {
        kept.push(f);
        continue;
      }
      let cls;
      if (f.sizeBytes > MAX_BACKUP_FILE_BYTES) {
        // Still run path-only classification first so protected auth files are kept, never pruned
        const pathCls = classifyFn
          ? classifyFn(f.path, {
              configDir: opts.configDir,
              backupDir: opts.backupDir,
              checkContent: false,
            })
          : { eligible: true, reason: null };
        cls =
          !pathCls.eligible && pathCls.reason === 'protected-auth'
            ? pathCls
            : { eligible: false, reason: 'exceeds-size-cap' };
      } else {
        cls = classifyFn
          ? classifyFn(f.path, {
              configDir: opts.configDir,
              backupDir: opts.backupDir,
              checkContent: true,
            })
          : { eligible: true, reason: null };
      }
      if (!cls.eligible && cls.reason === 'protected-auth') {
        kept.push(f);
        continue;
      }
      toPrune.push({
        ...f,
        backupEligible: Boolean(cls.eligible),
        backupSkipReason: cls.eligible ? null : cls.reason || 'ineligible',
      });
    }
  }

  const reclaimableBytes = toPrune.reduce((sum, f) => sum + f.sizeBytes, 0);
  if (toPrune.length === 0) {
    return {
      ...base,
      ok: true,
      status: 'noop',
      pruneCount: 0,
      keptCount: kept.length,
      reclaimableBytes: 0,
      retentionDays,
      reason: `No eligible files older than ${retentionDays} days (keeping newest ${Math.min(minKeep, kept.length)} entries)`,
    };
  }

  const backedUpCount = spec.isCodexTurnDiffs ? 0 : toPrune.filter((f) => f.backupEligible).length;
  const unbackedCount = spec.isCodexTurnDiffs ? toPrune.length : toPrune.length - backedUpCount;
  const eligibleBytes = spec.isCodexTurnDiffs
    ? 0
    : toPrune.filter((f) => f.backupEligible).reduce((sum, f) => sum + f.sizeBytes, 0);
  const maxSnapshotEntries = 2000;
  const estimatedBackupBudgetBytes =
    Number.isFinite(opts.backupBudgetBytes) && opts.backupBudgetBytes > 0
      ? Math.floor(opts.backupBudgetBytes)
      : 25 * 1024 * 1024;
  const mayOverflowBackupBudget =
    !spec.isCodexTurnDiffs && (backedUpCount > maxSnapshotEntries || eligibleBytes > estimatedBackupBudgetBytes);
  const planWarnings = [];
  if (spec.isCodexTurnDiffs) {
    planWarnings.push(
      `Codex turn-diff refs (${toPrune.length}) are recorded in the prune manifest with ref names and commit OIDs (manifest-only; no separate file content backup)`
    );
  } else {
    if (unbackedCount > 0) {
      planWarnings.push(
        `${unbackedCount} file(s) are excluded from content snapshot (> ${formatBytes(MAX_BACKUP_FILE_BYTES)}, binary, or .log/ephemeral) and will be recorded in the prune manifest only`
      );
    }
    if (mayOverflowBackupBudget) {
      planWarnings.push(
        `Eligible files (${backedUpCount} file(s), ${formatBytes(eligibleBytes)}) may exceed snapshot entry/store caps (${maxSnapshotEntries} files / ${formatBytes(estimatedBackupBudgetBytes)} budget); overflow files will be deleted with prune-manifest metadata only`
      );
    }
  }
  const summary = `Prune ${toPrune.length} aged entry(ies) (>${retentionDays}d old, keeping ${kept.length} newest) from ${spec.expectedDir} — reclaim ${formatBytes(reclaimableBytes)}`;
  const previewLines = [
    `Target:    ${spec.expectedDir}`,
    `Retention: >${retentionDays} days old (always keeps newest ${minKeep})`,
    `Prune:     ${toPrune.length} file(s) · reclaim ${formatBytes(reclaimableBytes)}`,
    `Keep:      ${kept.length} file(s)`,
    ...(spec.isCodexTurnDiffs
      ? ['Backup:    Manifest-only (records deleted ref names + commit OIDs; no file content snapshot)']
      : unbackedCount > 0
        ? [`Warning:   ${unbackedCount} file(s) are manifest-only (no content snapshot); ${backedUpCount} file(s) eligible for budgeted snapshot`]
        : ['Backup:    Budgeted content snapshot + prune manifest created before deletion']),
    ...(skippedSymlinks > 0 ? [`Skipped:   ${skippedSymlinks} symlink(s) (never deleted)`] : []),
    ...(skippedSymbolicRefs > 0 ? [`Skipped:   ${skippedSymbolicRefs} symbolic/non-direct ref(s)`] : []),
    ...toPrune.slice(0, 5).map((f) => `  - ${f.relPath} (${formatBytes(f.sizeBytes)})`),
    ...(toPrune.length > 5 ? [`  ... and ${toPrune.length - 5} more`] : []),
  ];

  return {
    ...base,
    ok: true,
    status: 'planned',
    targetPath: check.realDir,
    anchorDir: spec.anchor,
    isCodexTurnDiffs: spec.isCodexTurnDiffs,
    retentionDays,
    cutoffMs,
    minKeep,
    pruneCount: toPrune.length,
    keptCount: kept.length,
    reclaimableBytes,
    backupCoverage: { backedUpCount, manifestOnlyCount: unbackedCount },
    largeUnbackedCount: unbackedCount,
    ...(planWarnings.length > 0 ? { warnings: planWarnings } : {}),
    skippedSymlinks,
    toPrune,
    estimatedBytes: reclaimableBytes,
    summary,
    previewLines,
  };
}

/**
 * Remove ONLY parent directories that were actually emptied by deleted files during this prune
 * (never touching pre-existing empty directories elsewhere in the state tree).
 */
function removeEmptiedParentDirs(rootDir, deletedFilePaths, platform = process.platform) {
  const realRoot = realpathSafe(rootDir) || path.resolve(rootDir);
  const normRoot = normalizeFsPath(realRoot);
  const candidateDirs = new Set();

  for (const fp of deletedFilePaths) {
    let cur = path.dirname(path.resolve(fp));
    let hops = 0;
    while (hops++ < MAX_STATE_PRUNE_DEPTH) {
      const normCur = normalizeFsPath(cur);
      if (normCur === normRoot || !isPathInsideDir(cur, realRoot, platform)) break;
      candidateDirs.add(cur);
      const next = path.dirname(cur);
      if (next === cur) break;
      cur = next;
    }
  }

  // Deepest directories first so newly emptied children allow emptying their parent
  const sorted = [...candidateDirs].sort((a, b) => b.length - a.length);
  for (const d of sorted) {
    const lst = lstatSafe(d);
    if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) continue;
    try {
      const rem = fs.readdirSync(d);
      if (rem.length === 0) fs.rmdirSync(d);
    } catch {}
  }
}

/**
 * Submit batched `delete <ref> <oldOid>` transactions to `git --git-dir <dir> -c core.hooksPath=/dev/null update-ref --no-deref --stdin`
 * using a case-insensitively scrubbed Git environment, stdin EPIPE handler, and AbortSignal support.
 */
async function runGitUpdateRefBatchDelete(gitExePath, gitRoot, gitDir, refEntries, opts = {}) {
  const scrubbedEnv = {};
  for (const [k, v] of Object.entries(opts.env || process.env)) {
    if (GIT_ENV_OVERRIDES_UPPER.has(k.toUpperCase())) continue;
    scrubbedEnv[k] = v;
  }
  const stdinPayload = refEntries.map((r) => `delete ${r.refName} ${r.expectedOid}\n`).join('');

  return new Promise((resolve) => {
    let settled = false;
    let stderr = '';
    let timer = null;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      resolve(res);
    };

    const child = spawn(
      gitExePath,
      ['--git-dir', gitDir, '-c', 'core.hooksPath=/dev/null', 'update-ref', '--no-deref', '--stdin'],
      {
        cwd: gitRoot,
        env: scrubbedEnv,
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'ignore', 'pipe'],
      }
    );

    const onAbort = () => {
      try {
        child.kill();
      } catch {}
      finish({ ok: false, aborted: true, error: 'Aborted by signal' });
    };
    if (opts.signal) {
      if (opts.signal.aborted) {
        onAbort();
        return;
      }
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }

    timer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
      finish({ ok: false, error: 'git update-ref timed out' });
    }, 30000);

    // Attach stdin error handler BEFORE writing so asynchronous EPIPE never crashes the process
    child.stdin?.on('error', (err) => {
      finish({ ok: false, error: err?.message || 'git update-ref stdin write failed' });
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 4096) stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      finish({ ok: false, error: err?.message || String(err) });
    });
    child.on('close', (code) => {
      if (code === 0) finish({ ok: true });
      else finish({ ok: false, error: stderr.trim() || `git update-ref exited with code ${code}` });
    });

    try {
      child.stdin?.end(stdinPayload, 'utf8');
    } catch (err) {
      finish({ ok: false, error: err?.message || String(err) });
    }
  });
}

async function applyStateBloatFix(plan, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const check = verifyNoSymlinkedAncestors(plan.anchorDir, plan.targetPath, 'harness state directory', platform);
  if (!check.ok) {
    return { ...plan, ok: false, status: 'failed', error: check.error };
  }

  // Revalidate EVERY candidate file's ancestor chain, identity, and retention eligibility before backup & deletion!
  const verifiedEntries = [];
  const skippedChanged = [];
  for (const entry of plan.toPrune) {
    const abs = path.resolve(entry.path);
    const anc = verifyNoSymlinkedAncestors(check.realDir, abs, 'state file', platform);
    if (!anc.ok) {
      skippedChanged.push(`${entry.relPath}: ${anc.error}`);
      continue;
    }
    const lst = lstatSafe(abs);
    if (!lst || lst.isSymbolicLink() || !lst.isFile()) {
      skippedChanged.push(`${entry.relPath}: no longer a regular file`);
      continue;
    }
    const unchanged =
      lst.mtimeMs === entry.mtimeMs &&
      lst.size === entry.sizeBytes &&
      (entry.ino === 0 || (lst.ino === entry.ino && lst.dev === entry.dev)) &&
      (plan.cutoffMs === undefined || lst.mtimeMs < plan.cutoffMs);
    if (!unchanged) {
      skippedChanged.push(`${entry.relPath}: modified since preview`);
      continue;
    }
    verifiedEntries.push({ ...entry, abs });
  }

  if (verifiedEntries.length === 0) {
    return {
      ...plan,
      ok: true,
      status: 'noop',
      warnings: skippedChanged,
      message: 'No eligible unchanged state files remained to prune',
    };
  }

  const warnings = [...skippedChanged];
  let backupId = null;
  const manifestReasonByPath = new Map();
  let backedUpCount = 0;
  let manifestOnlyCount = 0;

  // For non-git state files (file-history, debug, tmp), pre-classify with backup.js's own rules
  // and size content backup within the store budget, recording binary/oversized/overflow files manifest-only (#341)
  if (!plan.isCodexTurnDiffs) {
    const backupMod = await loadLazyMod('backup', BACKUP_MOD_URL);
    const classifyFn = backupMod.classifyBackupTargetEligibility;
    const backupable = [];
    const safeVerified = [];
    let preIneligibleCount = 0;

    for (const f of verifiedEntries) {
      if (backupMod.isProtectedBackupAuthPath?.(f.abs)) {
        warnings.push(`Skipped ${f.relPath}: protected auth file`);
        continue;
      }
      const cls = classifyFn(f.abs, {
        configDir: opts.configDir,
        backupDir: opts.backupDir,
        checkContent: true,
      });
      if (!cls.eligible && cls.reason === 'protected-auth') {
        warnings.push(`Skipped ${f.relPath}: protected auth file`);
        continue;
      }
      safeVerified.push(f);
      if (cls.eligible) {
        backupable.push(f);
      } else if (BENIGN_MANIFEST_ONLY_REASONS.has(cls.reason)) {
        preIneligibleCount++;
        manifestReasonByPath.set(normalizeFsPath(f.abs), cls.reason);
      } else {
        return {
          ...plan,
          ok: false,
          status: 'failed',
          error: `Aborted: state file ${f.relPath} is not backup-eligible (${cls.reason})`,
        };
      }
    }

    verifiedEntries.length = 0;
    verifiedEntries.push(...safeVerified);
    if (verifiedEntries.length === 0) {
      return {
        ...plan,
        ok: true,
        status: 'noop',
        warnings,
        message: 'No eligible unchanged state files remained to prune',
      };
    }

    if (preIneligibleCount > 0) {
      warnings.push(
        `Skipped full content backup for ${preIneligibleCount} manifest-only file(s) (binary, > ${formatBytes(MAX_BACKUP_FILE_BYTES)}, or .log/ephemeral); prune manifest recorded`
      );
    }

    if (backupable.length > 0 && opts.skipContentBackup !== true) {
      const contentBackupBudgetBytes = resolveStateBloatBackupBudgetBytes(backupMod.MAX_STORE_BYTES, opts);
      const backup = await invokeBackupStrict(
        'doctor-fix-state-bloat',
        backupable.map((f) => f.abs),
        {
          ...opts,
          maxSnapshotCompressedBytes: contentBackupBudgetBytes,
          stopAtStoreCap: true,
          note: `Before pruning ${backupable.length} aged state file(s) in ${path.basename(check.realDir)}`,
        }
      );
      if (!backup.ok) {
        return { ...plan, ok: false, status: 'failed', error: `Aborted: ${backup.error}` };
      }
      backupId = backup.backupId;
      const storeCapSkipped = Array.isArray(backup.storeCapSkipped) ? backup.storeCapSkipped : [];
      for (const sk of storeCapSkipped) {
        if (typeof sk?.path === 'string') {
          manifestReasonByPath.set(normalizeFsPath(path.resolve(sk.path)), 'store-cap');
        }
      }
      if (storeCapSkipped.length > 0) {
        warnings.push(
          `Content backup reached store budget (${formatBytes(contentBackupBudgetBytes)}); ${storeCapSkipped.length} additional aged file(s) recorded manifest-only`
        );
      }
      backedUpCount = Math.max(0, backupable.length - storeCapSkipped.length);
      manifestOnlyCount = verifiedEntries.length - backedUpCount;
    } else {
      for (const f of backupable) {
        manifestReasonByPath.set(normalizeFsPath(f.abs), 'skip-content-backup');
      }
      backedUpCount = 0;
      manifestOnlyCount = verifiedEntries.length;
    }
  } else {
    backedUpCount = 0;
    manifestOnlyCount = verifiedEntries.length;
  }

  // Validate backup store (honoring HM_BACKUP_DIR and rejecting symlinked backup dirs) and catch manifest write errors cleanly
  const storeRes = await resolveValidatedBackupStoreDir(opts);
  if (!storeRes.ok) {
    return { ...plan, ok: false, status: 'failed', backupId, error: `Aborted: ${storeRes.error}` };
  }
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const tok = crypto.randomBytes(4).toString('hex');
  const manifestPath = path.join(storeRes.backupDir, `state-bloat-prune-${ts}-${tok}.json`);

  try {
    writeFileAtomic(
      manifestPath,
      JSON.stringify(
        {
          action: 'doctor-fix-state-bloat',
          timestamp: new Date().toISOString(),
          targetDir: check.realDir,
          retentionDays: plan.retentionDays,
          keptCount: plan.keptCount,
          backupId,
          backupCoverage: { backedUpCount, manifestOnlyCount },
          plannedPruneCount: verifiedEntries.length,
          entries: verifiedEntries.map((f) => {
            const skipReason = plan.isCodexTurnDiffs ? 'git-ref' : manifestReasonByPath.get(normalizeFsPath(f.abs)) || null;
            return {
              relPath: f.relPath,
              sizeBytes: f.sizeBytes,
              mtimeMs: f.mtimeMs,
              backupCoverage: skipReason ? 'manifest-only' : 'snapshot',
              ...(skipReason ? { skipReason } : {}),
              ...(f.refName ? { refName: f.refName, expectedOid: f.expectedOid } : {}),
            };
          }),
        },
        null,
        2
      ) + '\n',
      { mode: 0o600, platform, tmpPrefix: '.hm-prune-bak' }
    );
  } catch (err) {
    return {
      ...plan,
      ok: false,
      status: 'failed',
      backupId,
      error: `Failed to write prune manifest (no files deleted): ${err?.message || String(err)}`,
    };
  }

  let prunedCount = 0;
  let freedBytes = 0;
  const errors = [];
  const deletedFiles = [];

  if (plan.isCodexTurnDiffs && opts.useGit !== false) {
    // NEVER fall back to raw unlinkSync for Codex turn-diff refs in real Git mode!
    const gitRoot = plan.anchorDir;
    const gitDirCheck = verifyNoSymlinkedAncestors(gitRoot, path.join(gitRoot, '.git'), 'git directory', platform);
    const gitHeadStat = gitDirCheck.ok ? lstatSafe(path.join(gitDirCheck.realDir, 'HEAD')) : null;
    if (!gitDirCheck.ok || !gitHeadStat || gitHeadStat.isSymbolicLink() || !gitHeadStat.isFile()) {
      return {
        ...plan,
        ok: false,
        status: 'failed',
        manifestPath,
        error: 'Aborted: verified .git repository directory/HEAD not found (refusing raw ref unlink)',
      };
    }

    const { resolveStandaloneInstallerCommand } = await loadLazyMod('utilities', UTILITIES_MOD_URL);
    const gitResolved = resolveStandaloneInstallerCommand('git', {
      platform,
      env: opts.env,
      homeDir: opts.homeDir,
      cwd: gitRoot,
      processCwd: process.cwd(),
    });
    if (!gitResolved.ok || !gitResolved.path) {
      return {
        ...plan,
        ok: false,
        status: 'failed',
        manifestPath,
        error: gitResolved.error || 'Trusted git executable not found to safely prune turn-diff refs',
      };
    }

    for (let offset = 0; offset < verifiedEntries.length; offset += GIT_UPDATE_REF_BATCH_SIZE) {
      const batch = verifiedEntries.slice(offset, offset + GIT_UPDATE_REF_BATCH_SIZE);
      const batchRes = await runGitUpdateRefBatchDelete(gitResolved.path, gitRoot, gitDirCheck.realDir, batch, {
        env: gitResolved.env,
        signal: opts.signal,
      });
      if (batchRes.ok) {
        prunedCount += batch.length;
        freedBytes += batch.reduce((s, e) => s + e.sizeBytes, 0);
      } else {
        errors.push(batchRes.error || 'git update-ref batch failed');
        if (batchRes.aborted) break;
      }
    }
  } else {
    for (const entry of verifiedEntries) {
      const anc = verifyNoSymlinkedAncestors(check.realDir, entry.abs, 'state file', platform);
      if (!anc.ok) {
        warnings.push(`Skipped ${entry.relPath}: ${anc.error}`);
        continue;
      }
      const lst = lstatSafe(entry.abs);
      if (
        !lst ||
        lst.isSymbolicLink() ||
        !lst.isFile() ||
        lst.mtimeMs !== entry.mtimeMs ||
        lst.size !== entry.sizeBytes ||
        (entry.ino !== 0 && (lst.ino !== entry.ino || lst.dev !== entry.dev))
      ) {
        warnings.push(`Skipped ${entry.relPath}: file changed before deletion`);
        continue;
      }
      try {
        fs.unlinkSync(entry.abs);
        prunedCount++;
        freedBytes += lst.size;
        deletedFiles.push(entry.abs);
      } catch (err) {
        errors.push(`${entry.relPath}: ${err?.message || String(err)}`);
      }
    }
    if (deletedFiles.length > 0) {
      removeEmptiedParentDirs(check.realDir, deletedFiles, platform);
    }
  }

  if (errors.length > 0 && prunedCount === 0) {
    return {
      ...plan,
      ok: false,
      status: 'failed',
      prunedCount: 0,
      freedBytes: 0,
      backupId,
      manifestPath,
      warnings: [...warnings, ...errors],
      error: `Failed to prune state entries: ${errors.slice(0, 3).join('; ')}`,
    };
  }

  const allWarnings = [...warnings, ...errors];
  return {
    ...plan,
    ok: errors.length === 0,
    status: errors.length === 0 ? 'applied' : 'failed',
    prunedCount,
    freedBytes,
    backupId,
    manifestPath,
    backupCoverage: { backedUpCount, manifestOnlyCount },
    ...(allWarnings.length > 0 ? { warnings: allWarnings } : {}),
    ...(errors.length > 0 ? { error: `Pruned ${prunedCount}, failed ${errors.length}: ${errors[0]}` } : {}),
    message: `Pruned ${prunedCount} aged entry(ies), freed ${formatBytes(freedBytes)}${backupId ? ` (backup: ${backupId})` : ''} (manifest: ${path.basename(manifestPath)})`,
  };
}

// ═════════════════════════════════════════════════════════════════════════════
// Tier 2 Fixer 4: lsp-broken & toolchain (catalog install command preview + exec)
// ═════════════════════════════════════════════════════════════════════════════

const CORE_TOOLCHAIN_INSTALL_FALLBACKS = Object.freeze({
  node: {
    win32: { label: 'winget install --id OpenJS.NodeJS.LTS -e', cmd: 'winget', args: ['install', '--id', 'OpenJS.NodeJS.LTS', '-e'] },
    darwin: { label: 'brew install node', cmd: 'brew', args: ['install', 'node'] },
  },
  npm: {
    win32: { label: 'winget install --id OpenJS.NodeJS.LTS -e', cmd: 'winget', args: ['install', '--id', 'OpenJS.NodeJS.LTS', '-e'] },
    darwin: { label: 'brew install node', cmd: 'brew', args: ['install', 'node'] },
  },
  npx: {
    win32: { label: 'winget install --id OpenJS.NodeJS.LTS -e', cmd: 'winget', args: ['install', '--id', 'OpenJS.NodeJS.LTS', '-e'] },
    darwin: { label: 'brew install node', cmd: 'brew', args: ['install', 'node'] },
  },
  git: {
    win32: { label: 'winget install --id Git.Git -e', cmd: 'winget', args: ['install', '--id', 'Git.Git', '-e'] },
    darwin: { label: 'brew install git', cmd: 'brew', args: ['install', 'git'] },
  },
  go: {
    win32: { label: 'winget install --id GoLang.Go -e', cmd: 'winget', args: ['install', '--id', 'GoLang.Go', '-e'] },
    darwin: { label: 'brew install go', cmd: 'brew', args: ['install', 'go'] },
  },
  cargo: {
    win32: { label: 'winget install --id Rustlang.Rustup -e', cmd: 'winget', args: ['install', '--id', 'Rustlang.Rustup', '-e'] },
    darwin: { label: 'brew install rustup', cmd: 'brew', args: ['install', 'rustup'] },
  },
  uv: {
    win32: { label: 'winget install --id astral-sh.uv -e', cmd: 'winget', args: ['install', '--id', 'astral-sh.uv', '-e'] },
    darwin: { label: 'brew install uv', cmd: 'brew', args: ['install', 'uv'] },
  },
  uvx: {
    win32: { label: 'winget install --id astral-sh.uv -e', cmd: 'winget', args: ['install', '--id', 'astral-sh.uv', '-e'] },
    darwin: { label: 'brew install uv', cmd: 'brew', args: ['install', 'uv'] },
  },
});

function matchLspCatalogEntryExact(entries, lsp, discoverQuery) {
  const exactIds = [lsp.id, lsp.command, discoverQuery]
    .filter((x) => typeof x === 'string' && x.trim())
    .map((x) => x.trim().toLowerCase());
  const exactNames = [lsp.name]
    .filter((x) => typeof x === 'string' && x.trim())
    .map((x) => x.trim().toLowerCase());

  // Pass 1: exact match on id, checkCmd, or npmPkg across the whole catalog
  const pass1 = entries.filter((e) => {
    const keys = [e.id, e.checkCmd, e.npmPkg].filter((x) => typeof x === 'string').map((x) => x.trim().toLowerCase());
    return exactIds.some((n) => keys.includes(n));
  });
  if (pass1.length === 1) return pass1[0];
  if (pass1.length > 1) return null; // Ambiguous

  // Pass 2: exact match on command base name (e.g. `pyright-langserver` -> `pyright` when `checkCmd` starts with `pyright-langserver` or equals it)
  const strippedCmds = exactIds.map((c) => c.replace(/-langserver$|-language-server$|-lsp$/, ''));
  const pass2 = entries.filter((e) => {
    const keys = [e.id?.replace(/^lsp-/, ''), e.checkCmd, e.npmPkg]
      .filter((x) => typeof x === 'string')
      .map((x) => x.trim().toLowerCase());
    return strippedCmds.some((s) => s && keys.includes(s));
  });
  if (pass2.length === 1) return pass2[0];
  if (pass2.length > 1) return null;

  // Pass 3: exact normalized name match
  const pass3 = entries.filter((e) => typeof e.name === 'string' && exactNames.includes(e.name.trim().toLowerCase()));
  return pass3.length === 1 ? pass3[0] : null;
}

async function resolveCatalogInstallForItem(item, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  let registry = opts.registry;
  if (!registry) {
    const regMod = await loadLazyMod('registry', REGISTRY_MOD_URL);
    registry = regMod.getActiveRegistry();
  }
  const { resolveStandaloneUtilityInstallAction } = await loadLazyMod('utilities', UTILITIES_MOD_URL);

  if (item?.kind === 'lsp-broken') {
    const lsp = item.lsp || {};
    const entries = Array.isArray(registry?.lsps) ? registry.lsps : [];
    const matched = matchLspCatalogEntryExact(entries, lsp, item.discoverQuery);
    if (matched) {
      const act = resolveStandaloneUtilityInstallAction(matched, { platform });
      return {
        entry: matched,
        installAction: act,
        discoverFilter: 'lsp',
        discoverQuery: matched.checkCmd || matched.name || item.discoverQuery || '',
      };
    }
    return {
      entry: null,
      installAction: null,
      discoverFilter: 'lsp',
      discoverQuery: item.discoverQuery || lsp.command || lsp.name || '',
    };
  }

  if (item?.kind === 'toolchain') {
    const toolName = String(item?.toolchain?.name || '').trim().toLowerCase();
    const queryName = toolName === 'uvx' ? 'uv' : toolName;
    const utilities = Array.isArray(registry?.utilities) ? registry.utilities : [];
    const matched = utilities.find((u) => {
      const hay = [u.id, u.checkCmd, u.name].filter((x) => typeof x === 'string').map((x) => x.trim().toLowerCase());
      return hay.includes(queryName) || hay.includes(`util-${queryName}`);
    });
    if (matched) {
      const act = resolveStandaloneUtilityInstallAction(matched, { platform });
      if (act) {
        return {
          entry: matched,
          installAction: act,
          discoverFilter: 'utility',
          discoverQuery: matched.checkCmd || queryName,
        };
      }
    }
    const fallback = CORE_TOOLCHAIN_INSTALL_FALLBACKS[toolName]?.[platform] || null;
    return {
      entry: matched || null,
      installAction: fallback ? { ...fallback, args: [...fallback.args] } : null,
      discoverFilter: 'utility',
      discoverQuery: queryName,
    };
  }

  return { entry: null, installAction: null, discoverFilter: 'all', discoverQuery: '' };
}

async function planInstallFix(item, opts = {}) {
  const resolved = await resolveCatalogInstallForItem(item, opts);
  const base = {
    kind: item?.kind || 'toolchain',
    key: item?.key || `${item?.kind}:${resolved.discoverQuery}`,
    title: item?.title || 'Install missing component',
    fixTier: FIX_TIERS.CONFIRM_WITH_DIFF,
    targetPath: null,
    discoverFilter: resolved.discoverFilter,
    discoverQuery: resolved.discoverQuery,
    installAction: resolved.installAction,
    item,
  };

  if (!resolved.installAction?.cmd) {
    return {
      ...base,
      ok: true,
      status: 'skipped',
      reason: `No unambiguous automated installer available for ${resolved.discoverQuery || item?.title} on this platform (open Discover or install manually)`,
    };
  }

  const label = resolved.installAction.label || [resolved.installAction.cmd, ...(resolved.installAction.args || [])].join(' ');
  return {
    ...base,
    ok: true,
    status: 'planned',
    summary: `Install via \`${label}\``,
    previewLines: [
      `Target:  ${item?.title || resolved.discoverQuery}`,
      `Command: ${label}`,
      'Note:    Executes directly with shell: false after confirmation',
    ],
  };
}

async function applyInstallFix(plan, opts = {}) {
  const act = plan.installAction;
  if (!act?.cmd) {
    return { ...plan, ok: true, status: 'skipped', message: plan.reason || 'No automated installer available' };
  }
  const args = Array.isArray(act.args) ? act.args : [];
  if (typeof opts.runCommand === 'function') {
    const res = await opts.runCommand(act.cmd, args, { signal: opts.signal, onLine: opts.onLine });
    if (!res?.ok) {
      return { ...plan, ok: false, status: 'failed', error: res?.error || `Installer exited with code ${res?.code ?? 1}` };
    }
    return { ...plan, ok: true, status: 'applied', message: `Installed via \`${act.label || act.cmd}\`` };
  }

  const { resolveStandaloneInstallerCommand } = await loadLazyMod('utilities', UTILITIES_MOD_URL);
  const { runStreamingCommand } = await loadLazyMod('updater', UPDATER_MOD_URL);
  const resolvedCmd = resolveStandaloneInstallerCommand(act.cmd, {
    platform: opts.platform,
    env: opts.env,
    homeDir: opts.homeDir,
    cwd: opts.cwd,
    processCwd: process.cwd(),
  });
  if (!resolvedCmd.ok || !resolvedCmd.path) {
    return { ...plan, ok: false, status: 'failed', error: resolvedCmd.error || `Installer "${act.cmd}" not found on PATH` };
  }
  const res = await runStreamingCommand(resolvedCmd.path, args, {
    onLine: opts.onLine || (() => {}),
    signal: opts.signal,
    cwd: resolvedCmd.cwd || undefined,
    env: resolvedCmd.env || undefined,
  });
  if (!res?.ok) {
    return { ...plan, ok: false, status: 'failed', error: res?.error || `Installer exited with code ${res?.code ?? 1}` };
  }
  return { ...plan, ok: true, status: 'applied', message: `Installed via \`${act.label || act.cmd}\`` };
}

// ═════════════════════════════════════════════════════════════════════════════
// Tier 2 Fixer 5: duplicate (duplicate harness installation — reuses unattended dedupe safety checks)
// ═════════════════════════════════════════════════════════════════════════════

async function checkDuplicateActiveCopySafety(harness, dup) {
  const { getDedupeActiveCopyUnsafeReason } = await loadLazyMod('cliDoctor', CLI_DOCTOR_MOD_URL);
  const activeCopy = {
    role: 'ACTIVE',
    source: harness?.source || '',
    path: harness?.activePath || '',
    version: harness?.installedVersion || '',
  };
  return getDedupeActiveCopyUnsafeReason(harness, activeCopy, [dup]);
}

async function planDuplicateHarnessFix(item) {
  const h = item?.harness;
  const dup = item?.duplicate;
  const base = {
    kind: 'duplicate',
    key: item?.key || `dup:${h?.id || 'harness'}:${dup?.path || ''}`,
    title: item?.title || 'Remove duplicate harness installation',
    fixTier: FIX_TIERS.CONFIRM_WITH_DIFF,
    targetPath: dup?.path || item?.path || null,
    item,
  };
  if (!h || !dup?.removeAction) {
    return { ...base, ok: true, status: 'skipped', reason: 'Duplicate install has no automated removal action' };
  }
  const unsafeReason = await checkDuplicateActiveCopySafety(h, dup);
  if (unsafeReason) {
    return {
      ...base,
      ok: true,
      status: 'skipped',
      reason: `Refusing automatic duplicate removal for ${h.name || h.id}: ${unsafeReason}`,
    };
  }
  return {
    ...base,
    ok: true,
    status: 'planned',
    estimatedBytes: Number(dup.sizeBytes || 0),
    summary: `Remove duplicate ${h.name || h.id} (${dup.source}) via ${dup.removeAction.label}`,
    previewLines: [
      `Kept:   ${h.source || 'active'} (${h.activePath || ''})`,
      `Remove: ${dup.source || 'duplicate'} (${dup.path || ''})`,
      `Action: ${dup.removeAction.label}`,
    ],
  };
}

async function applyDuplicateHarnessFix(plan, opts = {}) {
  const h = plan.item?.harness;
  const dup = plan.item?.duplicate;
  const unsafeReason = await checkDuplicateActiveCopySafety(h, dup);
  if (unsafeReason) {
    return { ...plan, ok: false, status: 'failed', error: `Aborted duplicate removal: ${unsafeReason}` };
  }
  const { runDedupeRemovalPlan, removeInstallAction } = await loadLazyMod('updater', UPDATER_MOD_URL);
  const res = await runDedupeRemovalPlan([dup], {
    onLine: opts.onLine || (() => {}),
    signal: opts.signal,
    showHeaders: false,
    removeAction: opts.removeInstallAction || removeInstallAction,
  });
  if (!res?.ok) {
    return { ...plan, ok: false, status: 'failed', error: res?.error || 'Duplicate removal failed' };
  }
  return {
    ...plan,
    ok: true,
    status: 'applied',
    freedBytes: Number(dup?.sizeBytes || 0),
    message: `Removed duplicate ${h?.name || ''} (${dup?.source || ''})`,
  };
}

// ═════════════════════════════════════════════════════════════════════════════
// Unified Plan & Apply Entrypoints
// ═════════════════════════════════════════════════════════════════════════════

/**
 * Compute a safe dry-run plan (including redacted diff or byte-reclaim previews for Tier 2)
 * for a single Doctor diagnostic item without mutating disk.
 *
 * @param {any} item
 * @param {any} [opts]
 */
export async function planDoctorFix(item, opts = {}) {
  if (!item || typeof item !== 'object') {
    return { ok: false, status: 'failed', fixTier: FIX_TIERS.MANUAL_GUIDED, error: 'Invalid diagnostic item' };
  }
  if (isFixableWinTomlBackslashItem(item)) {
    return planMcpWindowsFix(item, opts);
  }
  switch (item.kind) {
    case 'auth-perms':
      return planAuthPermsFix(item, opts);
    case 'hook-crlf':
      return planHookCrlfFix(item, opts);
    case 'path-hygiene':
      return planPathHygieneFix(item, opts);
    case 'stale-lock':
      return planStaleLockFix(item, opts);
    case 'artifact':
      return planArtifactFix(item, opts);
    case 'path':
    case 'not-in-path':
    case 'lsp-off-path':
      return planAddToPathFix(item, opts);
    case 'cache-bloat':
      return planCacheBloatFix(item, opts);
    case 'repair':
      return planRepairFix(item);
    case 'mcp-windows':
      return planMcpWindowsFix(item, opts);
    case 'skill-duplicate':
      return planSkillDuplicateFix(item, opts);
    case 'state-bloat':
      return planStateBloatFix(item, opts);
    case 'lsp-broken':
    case 'toolchain':
      return planInstallFix(item, opts);
    case 'duplicate':
      return planDuplicateHarnessFix(item);
    default:
      return {
        ok: true,
        status: 'skipped',
        kind: item.kind,
        key: item.key,
        title: item.title,
        fixTier: getItemFixTier(item),
        reason: 'Manual-guided diagnostic (no automated fixer)',
        remediationSteps: buildTier3RemediationSteps(item, opts),
      };
  }
}

/**
 * Execute a previously planned Doctor fix.
 *
 * @param {any} plan
 * @param {any} [opts]
 * @feature config-writes
 * @boundary Executes planned Doctor remediations (config rewrites, chmod 0600 auth fixes, CRLF stripping, PATH cleanup, and lock removal) with pre-mutation backups.
 */
export async function applyDoctorFix(plan, opts = {}) {
  if (!plan || typeof plan !== 'object') {
    return { ok: false, status: 'failed', error: 'Invalid fix plan' };
  }
  if (plan.status !== 'planned') {
    return {
      ...plan,
      ok: plan.status === 'skipped' || plan.status === 'noop',
      message: plan.reason || plan.error || 'Nothing to apply',
    };
  }
  switch (plan.kind) {
    case 'auth-perms':
      return applyAuthPermsFix(plan, opts);
    case 'hook-crlf':
      return applyHookCrlfFix(plan, opts);
    case 'path-hygiene':
      return applyPathHygieneFix(plan, opts);
    case 'stale-lock':
      return applyStaleLockFix(plan, opts);
    case 'artifact':
      return applyArtifactFix(plan, opts);
    case 'path':
    case 'not-in-path':
    case 'lsp-off-path':
      return applyAddToPathFix(plan, opts);
    case 'cache-bloat':
      return applyCacheBloatFix(plan, opts);
    case 'repair':
      return applyRepairFix(plan, opts);
    case 'mcp-windows':
      return applyMcpWindowsFix(plan, opts);
    case 'skill-duplicate':
      return applySkillDuplicateFix(plan, opts);
    case 'state-bloat':
      return applyStateBloatFix(plan, opts);
    case 'lsp-broken':
    case 'toolchain':
      return applyInstallFix(plan, opts);
    case 'duplicate':
      return applyDuplicateHarnessFix(plan, opts);
    default:
      return { ...plan, ok: true, status: 'skipped', message: 'No automated fixer registered' };
  }
}

/**
 * Plan all fixable items from a `runDoctorDiagnostics()` payload.
 * - Consolidates `path-hygiene` (dead + duplicates clean HKCU User PATH once)
 * - Groups `mcp-windows` / Codex TOML backslash items per canonical file into ONE combined diff/backup
 * - Evaluates `artifact` items together with `keepLatestOld: true, includeDirs: false` (preserving rollback copy!)
 *
 * @param {{ items?: any[] } | null} diagnostics
 * @param {any} [opts]
 */
export async function planDoctorFixes(diagnostics, opts = {}) {
  const items = Array.isArray(diagnostics?.items) ? diagnostics.items : [];
  const kindFilter = typeof opts.kindFilter === 'string' && opts.kindFilter.trim() ? opts.kindFilter.trim().toLowerCase() : null;
  const safeOnly = Boolean(opts.safeOnly);

  const tier1 = [];
  const tier2 = [];
  const skipped = [];
  const failed = [];
  let plannedPathHygieneOnce = false;
  const seenHookCrlfPaths = new Set();
  /** @type {Map<string, any>} */
  const plannedInstallByCmdKey = new Map();
  const artifactItems = [];
  /** @type {Map<string, any[]>} */
  const mcpByFile = new Map();

  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const isWinToml = isFixableWinTomlBackslashItem(item);
    const effectiveKind = isWinToml ? 'mcp-windows' : item.kind;
    const effectiveTier = getItemFixTier(item);

    if (kindFilter) {
      const matchesKind =
        effectiveKind === kindFilter ||
        item.kind === kindFilter ||
        (kindFilter === 'path' && item.kind === 'not-in-path');
      if (!matchesKind) continue;
    }

    if (effectiveTier === FIX_TIERS.MANUAL_GUIDED) {
      skipped.push({
        ok: true,
        status: 'skipped',
        kind: item.kind,
        key: item.key,
        title: item.title,
        fixTier: effectiveTier,
        reason: item.kind === 'path-pending-restart' ? item.detail : 'Manual-guided diagnostic',
        remediationSteps: buildTier3RemediationSteps(item, opts),
      });
      continue;
    }

    if (safeOnly && effectiveTier !== FIX_TIERS.SAFE_AUTO) {
      skipped.push({
        ok: true,
        status: 'skipped',
        kind: effectiveKind,
        key: item.key,
        title: item.title,
        fixTier: effectiveTier,
        reason: 'Skipped Tier 2 fix because --safe-only is active',
      });
      continue;
    }

    if (item.kind === 'artifact') {
      artifactItems.push(item);
      continue;
    }

    if (effectiveKind === 'mcp-windows' && typeof item.path === 'string' && item.path.trim()) {
      const normFile = normalizeFsPath(path.resolve(item.path.trim()));
      const bucket = mcpByFile.get(normFile) || [];
      bucket.push(item);
      mcpByFile.set(normFile, bucket);
      continue;
    }

    if (item.kind === 'hook-crlf' && typeof item.path === 'string' && item.path.trim()) {
      const normHookPath = normalizeFsPath(path.resolve(item.path.trim()));
      if (seenHookCrlfPaths.has(normHookPath)) continue;
      seenHookCrlfPaths.add(normHookPath);
    }

    if (item.kind === 'path-hygiene' && (item.hygieneKind === 'dead' || item.hygieneKind === 'duplicates')) {
      if (plannedPathHygieneOnce) continue;
      plannedPathHygieneOnce = true;
    }

    /** @type {any} */
    const plan = await planDoctorFix(item, opts);
    if (plan.status === 'planned') {
      if (
        (plan.kind === 'toolchain' || plan.kind === 'lsp-broken') &&
        plan.installAction?.cmd
      ) {
        const installCmdKey = JSON.stringify([
          String(plan.installAction.cmd).toLowerCase(),
          ...(Array.isArray(plan.installAction.args) ? plan.installAction.args : []),
        ]);
        const existingInstall = plannedInstallByCmdKey.get(installCmdKey);
        if (existingInstall) {
          const extraTitle = item.title || plan.discoverQuery || '';
          if (extraTitle && !existingInstall.title.includes(extraTitle)) {
            existingInstall.title = `${existingInstall.title}, ${extraTitle}`;
            existingInstall.previewLines = [
              ...(existingInstall.previewLines || []),
              `Also fixes: ${extraTitle}`,
            ];
          }
          continue;
        }
        plannedInstallByCmdKey.set(installCmdKey, plan);
      }
      if (plan.fixTier === FIX_TIERS.SAFE_AUTO) tier1.push(plan);
      else tier2.push(plan);
    } else if (plan.status === 'skipped' || plan.status === 'noop') {
      skipped.push(plan);
    } else {
      failed.push(plan);
    }
  }

  // Batch artifact retention planning together (retains newest .old rollback copy, never purges .broken-* dirs!)
  if (artifactItems.length > 0) {
    const normalizedArts = artifactItems.map(normalizeArtifactRecord).filter(Boolean);
    const { planBackupCleanup } = await loadLazyMod('updater', UPDATER_MOD_URL);
    const batchClean = planBackupCleanup(normalizedArts, { includeDirs: false, keepLatestOld: true });
    if (batchClean.toRemove.length > 0) {
      tier1.push({
        ok: true,
        status: 'planned',
        kind: 'artifact',
        key: `artifact:batch:${batchClean.toRemove.length}`,
        title: `Clean ${batchClean.toRemove.length} older .old artifact(s)`,
        fixTier: FIX_TIERS.SAFE_AUTO,
        targetPath: batchClean.toRemove[0].path,
        artifacts: batchClean.toRemove,
        includeDirs: false,
        estimatedBytes: Number(batchClean.bytesToFree || 0),
        summary: `Delete ${batchClean.toRemove.length} older .old artifact(s) (${formatBytes(batchClean.bytesToFree || 0)}; keeping ${batchClean.kept.length} newest rollback copy(ies))`,
        previewLines: batchClean.toRemove.slice(0, 6).map((a) => `Delete: ${a.path} (${formatBytes(a.sizeBytes || 0)})`),
      });
    }
    for (const k of batchClean.kept) {
      skipped.push({
        ok: true,
        status: 'skipped',
        kind: 'artifact',
        key: `art:${k.path}`,
        title: k.name || path.basename(k.path),
        fixTier: FIX_TIERS.SAFE_AUTO,
        reason: 'Retained newest .old rollback binary (use `hm clean --purge` to remove)',
      });
    }
    for (const d of batchClean.skippedDirs) {
      skipped.push({
        ok: true,
        status: 'skipped',
        kind: 'artifact',
        key: `art:${d.path}`,
        title: d.name || path.basename(d.path),
        fixTier: FIX_TIERS.SAFE_AUTO,
        reason: 'Broken directory artifact skipped under safe-auto (use `hm clean --all`)',
      });
    }
  }

  // Combined MCP/TOML plans per canonical config file
  for (const groupedItems of mcpByFile.values()) {
    const plan = await planMcpWindowsFix(groupedItems, opts);
    if (plan.status === 'planned') tier2.push(plan);
    else if (plan.status === 'skipped' || plan.status === 'noop') skipped.push(plan);
    else failed.push(plan);
  }

  return {
    tier1,
    tier2,
    planned: [...tier1, ...tier2],
    skipped,
    failed,
  };
}
