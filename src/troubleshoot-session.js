// Isolated troubleshooting sandbox workspaces, atomic outbox IPC, and capped field-fix log (#1026).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { getCacheDir, getConfigDir, IS_WIN } from './platform.js';
import {
  isMissingPathError,
  isPathInsideDir,
  lstatSafe,
  readRegularFileNoFollowSafe,
  realpathSafe,
  writeFileAtomic,
} from './fs-safe.js';
import { acquireWriterLock } from './file-lock.js';
import { isRemoteOrWslUncPath } from './ecosystem/shared.js';
import {
  TROUBLESHOOT_CONTEXT_MAX_BYTES, TROUBLESHOOT_CONTEXT_SCHEMA, TROUBLESHOOT_MAX_MODAL_LINES,
  TROUBLESHOOT_REPORT_INPUT_SCHEMAS, buildOriginWorkspaceMaskers, buildSessionContextArtifacts,
  buildTroubleshootWorkspaceInstructions, collectSiblingDoctorFindings, extractDoctorItemHarnessId,
  extractDoctorItemRuleId, formatFieldFixPreview, formatTroubleshootBugDraftPreview,
  inferDoctorTriggerScope, sanitizeSessionText, validateTroubleshootReportInput,
} from './troubleshoot-context.js';

export {
  TROUBLESHOOT_CONTEXT_MAX_BYTES, TROUBLESHOOT_CONTEXT_SCHEMA, TROUBLESHOOT_MAX_MODAL_LINES,
  TROUBLESHOOT_REPORT_INPUT_SCHEMAS, buildTroubleshootWorkspaceInstructions, collectSiblingDoctorFindings,
  extractDoctorItemHarnessId, extractDoctorItemRuleId, formatFieldFixPreview,
  formatTroubleshootBugDraftPreview, inferDoctorTriggerScope, sanitizeSessionText,
  validateTroubleshootReportInput,
};

export const TROUBLESHOOT_META_SCHEMA = 'hm-troubleshoot-session-meta-v1';
export const TROUBLESHOOT_OUTBOX_SCHEMA = 'hm-troubleshoot-outbox-v1';
export const TROUBLESHOOT_MCP_SERVER_NAME = 'hm_troubleshoot';
export const TROUBLESHOOT_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
export const TROUBLESHOOT_OUTBOX_MAX_BYTES = 64 * 1024;
export const TROUBLESHOOT_OUTBOX_MAX_PENDING = 50;
export const FIELD_FIX_LOG_FILENAME = 'field-fixes.jsonl';
export const FIELD_FIX_LOG_MAX_ENTRIES = 200;
export const FIELD_FIX_LOG_MAX_BYTES = 256 * 1024;
export const HM_TROUBLESHOOT_SESSION_ACTIVE_ENV = 'HM_TROUBLESHOOT_SESSION_ACTIVE';
export const HM_TROUBLESHOOT_SESSION_DIR_ENV = 'HM_TROUBLESHOOT_SESSION_DIR';
export const HM_TROUBLESHOOT_SESSION_TOKEN_ENV = 'HM_TROUBLESHOOT_SESSION_TOKEN';

const SESSION_ID_RE = /^[0-9a-f]{24}$/;
const SESSION_TOKEN_RE = /^[0-9a-f]{48}$/;
const PATH_TRAVERSAL_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
const VALID_OUTBOX_TYPES = new Set(['recheck', 'bug-draft', 'fix-report']);
const VALID_VERIFIED_STATUSES = new Set(['resolved', 'still-detected', 'unverified']);
const DISALLOWED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const HM_BIN_PATH = fileURLToPath(new URL('../bin/hm.js', import.meta.url));

/**
 * Validate a candidate session directory path string (rejects null bytes, newlines, UNC, and `..` segments).
 *
 * @param {unknown} rawPath
 * @returns {boolean}
 */
export function isSafeSessionPathString(rawPath) {
  if (typeof rawPath !== 'string') return false;
  const trimmed = rawPath.trim();
  if (!trimmed || /[\0\r\n]/.test(trimmed)) return false;
  if (isRemoteOrWslUncPath(trimmed)) return false;
  if (PATH_TRAVERSAL_RE.test(trimmed)) return false;
  return true;
}

function timingSafeTokenEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Open and read a regular non-symlink file safely across POSIX (`O_NOFOLLOW`) and Windows
 * (reusing `readRegularFileNoFollowSafe`'s leaf `lstat` + canonical `realpathSync.native` checks).
 *
 * @param {string} filePath
 * @param {{ maxBytes?: number, expectUid?: boolean, rejectGroupWorldWritable?: boolean, noFollow?: number }} [opts]
 * @returns {{ ok: boolean, text?: string, stat?: any, code?: string, reason?: string }}
 */
export function readRegularFileFdSafe(
  filePath,
  { maxBytes = 256 * 1024, expectUid = true, rejectGroupWorldWritable = false, noFollow } = {}
) {
  const res = readRegularFileNoFollowSafe(filePath, {
    maxBytes,
    skipTruncated: true,
    ...(noFollow !== undefined ? { noFollow } : {}),
  });
  if (res.status === 'missing') return { ok: false, code: 'ENOENT', reason: 'File does not exist.' };
  if (res.status === 'invalid') return { ok: false, code: 'SYMLINK_REJECTED', reason: 'Symlink or non-regular file refused.' };
  if (res.status !== 'ok') return { ok: false, code: 'READ_ERROR', reason: 'Unable to read file.' };
  if (res.truncated) return { ok: false, code: 'FILE_TOO_LARGE', reason: `File exceeds ${maxBytes} byte cap.` };
  const st = /** @type {any} */ (res.st);
  if (!IS_WIN && expectUid && typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    return { ok: false, code: 'UID_MISMATCH', reason: 'File is not owned by the current user.' };
  }
  if (!IS_WIN && rejectGroupWorldWritable && (st.mode & 0o022) !== 0) {
    return { ok: false, code: 'UNSAFE_PERMISSIONS', reason: 'File has group/world write permissions.' };
  }
  return { ok: true, text: res.raw, stat: st };
}

function verifyOwnedNonSymlinkDir(dirPath, { expectUid = true } = {}) {
  if (!isSafeSessionPathString(dirPath)) {
    return { ok: false, code: 'UNSAFE_PATH', reason: 'Directory path is invalid or contains traversal.' };
  }
  const resolved = path.resolve(dirPath.trim());
  const st = lstatSafe(resolved);
  if (!st) return { ok: false, code: 'ENOENT', reason: 'Directory does not exist.' };
  if (st.isSymbolicLink()) return { ok: false, code: 'SYMLINK_REJECTED', reason: 'Symlink directories are refused.' };
  if (!st.isDirectory()) return { ok: false, code: 'NOT_A_DIRECTORY', reason: 'Path is not a directory.' };
  if (!IS_WIN && expectUid && typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    return { ok: false, code: 'UID_MISMATCH', reason: 'Directory is not owned by the current user.' };
  }
  const realPath = realpathSafe(resolved);
  if (!realPath || isRemoteOrWslUncPath(realPath)) {
    return { ok: false, code: 'REALPATH_FAILED', reason: 'Unable to resolve canonical directory path.' };
  }
  return { ok: true, realPath, stat: st };
}

function ensurePrivateDir(dirPath) {
  const existing = lstatSafe(dirPath);
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) throw new Error(`Refusing non-directory or symlink path: ${dirPath}`);
  } else {
    fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  }
  if (!IS_WIN) {
    try { fs.chmodSync(dirPath, 0o700); } catch { /* Checked immediately via lstat mode bits below. */ }
  }
  const verified = verifyOwnedNonSymlinkDir(dirPath);
  if (!verified.ok) throw new Error(verified.reason);
  if (!IS_WIN && (verified.stat.mode & 0o077) !== 0) {
    throw new Error(`Refusing non-private directory permissions (${(verified.stat.mode & 0o777).toString(8)}) on ${dirPath}`);
  }
  return verified.realPath;
}

/** @param {{ env?: Record<string, string | undefined>, allowedRoots?: string[] }} [opts] */
function getTrustedSessionRoots({ env = process.env, allowedRoots } = {}) {
  const uidSuffix = !IS_WIN && typeof process.getuid === 'function' ? `-${process.getuid()}` : '';
  const candidates = [
    path.join(getCacheDir({ env }), 'troubleshoot-sessions'),
    path.join(os.tmpdir(), `hm-troubleshoot${uidSuffix}`),
    ...(Array.isArray(allowedRoots) ? allowedRoots.filter((r) => typeof r === 'string' && r.trim()) : []),
  ];
  const trusted = new Set();
  for (const cand of candidates) {
    const v = verifyOwnedNonSymlinkDir(cand);
    if (v.ok && (IS_WIN || (v.stat.mode & 0o077) === 0)) trusted.add(v.realPath);
  }
  return trusted;
}

/**
 * Resolve the sessions root directory (`<cacheDir>/troubleshoot-sessions`, falling back to `<tmpdir>/hm-troubleshoot`).
 *
 * @param {{ baseDir?: string, cacheDir?: string, tmpDir?: string, env?: Record<string, string | undefined> }} [opts]
 * @returns {string}
 */
export function resolveTroubleshootSessionsRoot(opts = {}) {
  if (typeof opts.baseDir === 'string' && opts.baseDir.trim()) {
    return ensurePrivateDir(path.resolve(opts.baseDir.trim()));
  }
  const primary = path.join(opts.cacheDir ? path.resolve(opts.cacheDir) : getCacheDir(opts.env ? { env: opts.env } : undefined), 'troubleshoot-sessions');
  try {
    return ensurePrivateDir(primary);
  } catch {
    // Fall back to a per-user directory inside os.tmpdir() if the cache directory is unavailable.
    const uidSuffix = !IS_WIN && typeof process.getuid === 'function' ? `-${process.getuid()}` : '';
    const fallback = path.join(opts.tmpDir ? path.resolve(opts.tmpDir) : os.tmpdir(), `hm-troubleshoot${uidSuffix}`);
    return ensurePrivateDir(fallback);
  }
}

/**
 * Remove expired troubleshooting session directories (older than TTL). Never follows symlinks.
 *
 * @param {{ baseDir?: string, cacheDir?: string, tmpDir?: string, env?: Record<string, string | undefined>, now?: number, ttlMs?: number }} [opts]
 * @returns {{ pruned: number, skipped: number }}
 * @feature config-writes
 * @boundary Prunes expired 24-hex troubleshooting sandbox directories inside the sessions root without following symlinks.
 */
export function pruneExpiredTroubleshootSessions(opts = {}) {
  const now = Number.isFinite(opts.now) ? Number(opts.now) : Date.now();
  const ttlMs = Number.isFinite(opts.ttlMs) && Number(opts.ttlMs) > 0 ? Number(opts.ttlMs) : TROUBLESHOOT_SESSION_TTL_MS;
  const rootDir = typeof opts.baseDir === 'string' && opts.baseDir.trim()
    ? path.resolve(opts.baseDir.trim())
    : path.join(opts.cacheDir ? path.resolve(opts.cacheDir) : getCacheDir(opts.env ? { env: opts.env } : undefined), 'troubleshoot-sessions');
  const verifiedRoot = verifyOwnedNonSymlinkDir(rootDir);
  if (!verifiedRoot.ok) return { pruned: 0, skipped: 0 };

  let entries;
  try {
    entries = fs.readdirSync(verifiedRoot.realPath);
  } catch {
    return { pruned: 0, skipped: 0 };
  }

  let pruned = 0;
  let skipped = 0;
  for (const name of entries) {
    if (!SESSION_ID_RE.test(name)) { skipped++; continue; }
    const candidate = path.join(verifiedRoot.realPath, name);
    const st = lstatSafe(candidate);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) { skipped++; continue; }
    const realCand = realpathSafe(candidate);
    if (!realCand || !isPathInsideDir(realCand, verifiedRoot.realPath)) { skipped++; continue; }
    const metaRead = readRegularFileFdSafe(path.join(realCand, 'session.meta.json'), { maxBytes: 32 * 1024 });
    let expired = now - st.mtimeMs > ttlMs;
    if (metaRead.ok) {
      try {
        const meta = JSON.parse(metaRead.text);
        if (Number.isFinite(meta?.expiresAt)) expired = now > Number(meta.expiresAt);
      } catch {
        // Malformed meta falls back to directory mtime TTL check.
      }
    }
    if (expired) {
      try {
        fs.rmSync(realCand, { recursive: true, force: true });
        pruned++;
      } catch {
        skipped++;
      }
    }
  }
  return { pruned, skipped };
}

/**
 * Create an isolated `0700`/`0600` troubleshooting session workspace with `AGENTS.md`, `CLAUDE.md`,
 * redacted `context.json`/`context.md`, `mcp-config.json`, `session.meta.json`, and `outbox/`.
 *
 * @param {Record<string, any>} [opts]
 * @feature config-writes
 * @boundary Creates 0700/0600 isolated troubleshooting scratch directories with atomic file writes and auto-prunes expired sessions.
 */
export function createTroubleshootSession(opts = {}) {
  const now = Number.isFinite(opts.now) ? Number(opts.now) : Date.now();
  const ttlMs = Number.isFinite(opts.ttlMs) && Number(opts.ttlMs) > 0 ? Number(opts.ttlMs) : TROUBLESHOOT_SESSION_TTL_MS;
  const sessionsRoot = resolveTroubleshootSessionsRoot(opts);
  try {
    pruneExpiredTroubleshootSessions({ baseDir: sessionsRoot, now, ttlMs });
  } catch {
    // Pruning expired sessions is best-effort and must never block launching a new session.
  }

  const sessionId = crypto.randomBytes(12).toString('hex');
  const token = crypto.randomBytes(24).toString('hex');
  const sessionDir = ensurePrivateDir(path.join(sessionsRoot, sessionId));
  const outboxDir = ensurePrivateDir(path.join(sessionDir, 'outbox'));

  const trigger = opts.trigger === 'run-modal' || opts.trigger === 'text-modal' ? opts.trigger : 'doctor-item';
  const rawOriginCwd = typeof opts.originCwd === 'string' && opts.originCwd.trim().length > 0 ? opts.originCwd : null;
  const rawRedactCwd =
    typeof opts.redactCwd === 'string' && opts.redactCwd.trim().length > 0 ? opts.redactCwd : rawOriginCwd;
  const triggerScope =
    opts.triggerScope === 'workspace' || opts.triggerScope === 'host'
      ? opts.triggerScope
      : trigger === 'doctor-item'
        ? inferDoctorTriggerScope(opts.item, rawOriginCwd, { homeDir: opts.homeDir })
        : 'host';
  const safeRedactCwd =
    rawRedactCwd && isSafeSessionPathString(rawRedactCwd) ? path.resolve(rawRedactCwd) : null;
  const safeOriginCwd =
    triggerScope === 'workspace' && rawOriginCwd && isSafeSessionPathString(rawOriginCwd)
      ? path.resolve(rawOriginCwd)
      : null;
  const allowWrite = opts.allowWrite === true;
  const createdAtIso = new Date(now).toISOString();

  const { contextJson, contextMd, primaryMeta } = buildSessionContextArtifacts({
    ...opts,
    originCwd: safeOriginCwd,
    redactCwd: safeRedactCwd,
    sessionId,
    createdAtIso,
    trigger,
    triggerScope,
    allowWrite,
  });

  const instructions = buildTroubleshootWorkspaceInstructions({ allowWrite, trigger, triggerScope });
  const nodeExec = typeof opts.nodeExecPath === 'string' && opts.nodeExecPath.trim() ? opts.nodeExecPath.trim() : process.execPath;
  const hmBin = typeof opts.hmBinPath === 'string' && opts.hmBinPath.trim() ? opts.hmBinPath.trim() : HM_BIN_PATH;
  const mcpArgs = [hmBin, 'mcp-server', '--session', sessionDir];
  if (allowWrite) mcpArgs.push('--allow-write');
  const mcpConfig = { mcpServers: { [TROUBLESHOOT_MCP_SERVER_NAME]: { command: nodeExec, args: mcpArgs } } };

  const expiresAt = now + ttlMs;
  const meta = {
    schema: TROUBLESHOOT_META_SCHEMA,
    sessionId,
    token,
    createdAt: now,
    expiresAt,
    pid: process.pid,
    trigger,
    triggerScope,
    originCwd: safeOriginCwd,
    redactCwd: safeRedactCwd,
    allowWrite,
    ...primaryMeta,
  };

  const contextPath = path.join(sessionDir, 'context.json');
  const contextMdPath = path.join(sessionDir, 'context.md');
  const mcpConfigPath = path.join(sessionDir, 'mcp-config.json');
  const metaPath = path.join(sessionDir, 'session.meta.json');

  writeFileAtomic(path.join(sessionDir, 'AGENTS.md'), instructions, { mode: 0o600, expectedHash: null });
  writeFileAtomic(path.join(sessionDir, 'CLAUDE.md'), instructions, { mode: 0o600, expectedHash: null });
  writeFileAtomic(contextPath, contextJson, { mode: 0o600, expectedHash: null });
  writeFileAtomic(contextMdPath, `${contextMd}\n`, { mode: 0o600, expectedHash: null });
  writeFileAtomic(mcpConfigPath, `${JSON.stringify(mcpConfig, null, 2)}\n`, { mode: 0o600, expectedHash: null });
  writeFileAtomic(metaPath, `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600, expectedHash: null });

  return {
    sessionId, sessionDir, token, mcpConfigPath, outboxDir, metaPath,
    contextPath, contextMdPath, allowWrite, trigger, triggerScope,
    originCwd: safeOriginCwd, redactCwd: safeRedactCwd,
    primaryKey: primaryMeta.primaryKey ?? null, createdAt: now, expiresAt,
  };
}

/**
 * Verify a troubleshooting session directory (rejects symlinks, traversal, wrong UID, expired TTL, bad token).
 *
 * @param {string} rawSessionDir
 * @param {{ now?: number, token?: string | null, expectUid?: boolean }} [opts]
 * @returns {{ ok: boolean, sessionDir?: string, outboxDir?: string, meta?: Record<string, any>, code?: string, reason?: string }}
 */
export function verifyTroubleshootSession(rawSessionDir, opts = {}) {
  const now = Number.isFinite(opts.now) ? Number(opts.now) : Date.now();
  const expectUid = opts.expectUid !== false;
  const dirCheck = verifyOwnedNonSymlinkDir(rawSessionDir, { expectUid });
  if (!dirCheck.ok) return dirCheck;

  const baseName = path.basename(dirCheck.realPath);
  if (!SESSION_ID_RE.test(baseName)) {
    return { ok: false, code: 'INVALID_SESSION_ID', reason: 'Session directory name must be a 24-hex session id.' };
  }

  const metaRead = readRegularFileFdSafe(path.join(dirCheck.realPath, 'session.meta.json'), {
    maxBytes: 64 * 1024,
    expectUid,
    rejectGroupWorldWritable: true,
  });
  if (!metaRead.ok) {
    return { ok: false, code: metaRead.code, reason: `session.meta.json rejected: ${metaRead.reason}` };
  }

  let meta;
  try {
    meta = JSON.parse(metaRead.text);
  } catch {
    return { ok: false, code: 'MALFORMED_META', reason: 'session.meta.json is not valid JSON.' };
  }

  if (
    !meta ||
    typeof meta !== 'object' ||
    Array.isArray(meta) ||
    meta.schema !== TROUBLESHOOT_META_SCHEMA ||
    meta.sessionId !== baseName ||
    typeof meta.token !== 'string' ||
    !SESSION_TOKEN_RE.test(meta.token) ||
    !Number.isFinite(meta.expiresAt) ||
    !Number.isFinite(meta.createdAt)
  ) {
    return { ok: false, code: 'INVALID_META', reason: 'session.meta.json failed schema verification.' };
  }

  if (now > Number(meta.expiresAt)) {
    return { ok: false, code: 'SESSION_EXPIRED', reason: 'Troubleshooting session has expired (24h TTL).' };
  }
  if (typeof opts.token === 'string' && opts.token.trim() && !timingSafeTokenEqual(opts.token.trim(), meta.token)) {
    return { ok: false, code: 'TOKEN_MISMATCH', reason: 'Session token verification failed.' };
  }

  const outboxCheck = verifyOwnedNonSymlinkDir(path.join(dirCheck.realPath, 'outbox'), { expectUid });
  if (!outboxCheck.ok || !isPathInsideDir(outboxCheck.realPath, dirCheck.realPath)) {
    return { ok: false, code: 'INVALID_OUTBOX', reason: 'Session outbox directory is missing or unsafe.' };
  }

  return { ok: true, sessionDir: dirCheck.realPath, outboxDir: outboxCheck.realPath, meta };
}

/**
 * Discover and verify an active troubleshooting session from explicit `--session`, env, or `cwd`.
 * Implicit `cwd` and `env` discovery only trusts directories directly inside hm-managed session roots.
 *
 * @param {{ sessionDir?: string | null, cwd?: string | null, env?: Record<string, string | undefined>, allowedRoots?: string[], now?: number, expectUid?: boolean }} [opts]
 * @returns {{ active: boolean, source?: 'arg' | 'env' | 'cwd', sessionDir?: string, outboxDir?: string, meta?: Record<string, any>, code?: string, reason?: string }}
 */
export function discoverTroubleshootSession(opts = {}) {
  const env = opts.env || process.env;
  const envToken = typeof env?.[HM_TROUBLESHOOT_SESSION_TOKEN_ENV] === 'string' ? env[HM_TROUBLESHOOT_SESSION_TOKEN_ENV].trim() : null;
  const verifyOpts = { now: opts.now, token: envToken || null, expectUid: opts.expectUid };

  if (typeof opts.sessionDir === 'string' && opts.sessionDir.trim()) {
    const res = verifyTroubleshootSession(opts.sessionDir.trim(), verifyOpts);
    return res.ok
      ? { active: true, source: 'arg', sessionDir: res.sessionDir, outboxDir: res.outboxDir, meta: res.meta }
      : { active: false, code: res.code, reason: res.reason };
  }

  const trustedRoots = getTrustedSessionRoots({ env, allowedRoots: opts.allowedRoots });
  const isInTrustedRoot = (dir) => typeof dir === 'string' && trustedRoots.has(path.dirname(dir));

  const envDir = typeof env?.[HM_TROUBLESHOOT_SESSION_DIR_ENV] === 'string' ? env[HM_TROUBLESHOOT_SESSION_DIR_ENV].trim() : '';
  if (envDir) {
    const res = verifyTroubleshootSession(envDir, verifyOpts);
    if (res.ok && !isInTrustedRoot(res.sessionDir)) {
      return { active: false, code: 'UNTRUSTED_SESSION_ROOT', reason: 'Session directory is outside hm-managed troubleshooting roots.' };
    }
    return res.ok
      ? { active: true, source: 'env', sessionDir: res.sessionDir, outboxDir: res.outboxDir, meta: res.meta }
      : { active: false, code: res.code, reason: res.reason };
  }

  const cwd = typeof opts.cwd === 'string' && opts.cwd.trim() ? opts.cwd.trim() : process.cwd();
  if (isSafeSessionPathString(cwd)) {
    const visited = new Set();
    let cur = path.resolve(cwd);
    let depth = 0;
    while (cur && !visited.has(cur)) {
      visited.add(cur);
      const st = lstatSafe(cur);
      if (!st || st.isSymbolicLink() || !st.isDirectory()) break;
      if (SESSION_ID_RE.test(path.basename(cur))) {
        const res = verifyTroubleshootSession(cur, verifyOpts);
        if (res.ok && isInTrustedRoot(res.sessionDir)) {
          return { active: true, source: 'cwd', sessionDir: res.sessionDir, outboxDir: res.outboxDir, meta: res.meta };
        }
        if (res.ok) return { active: false, code: 'UNTRUSTED_SESSION_ROOT', reason: 'Session directory is outside hm-managed troubleshooting roots.' };
        if (depth === 0) return { active: false, code: res.code, reason: res.reason };
      }
      const parent = path.dirname(cur);
      if (!parent || parent === cur) break;
      cur = parent;
      depth++;
    }
  }

  return { active: false, code: 'NO_SESSION', reason: 'No active troubleshooting session detected.' };
}

/**
 * Fail-closed guard for direct bug-report submission (`--gh` / `--open`): returns `blocked: true`
 * whenever troubleshooting session env vars are present (even if stale/invalid/token-mismatched)
 * OR `cwd` (or any non-symlink ancestor up to the filesystem root) sits inside a troubleshooting
 * sandbox directory (even if `session.meta.json` is expired, malformed, or removed).
 *
 * @param {{ cwd?: string | null, env?: Record<string, string | undefined> }} [opts]
 * @returns {{ blocked: boolean, reason: string | null, sessionId: string | null }}
 */
export function detectTroubleshootSessionGuard(opts = {}) {
  const env = opts.env || process.env;
  const envActive = typeof env?.[HM_TROUBLESHOOT_SESSION_ACTIVE_ENV] === 'string'
    ? env[HM_TROUBLESHOOT_SESSION_ACTIVE_ENV].trim()
    : '';
  const envDir = typeof env?.[HM_TROUBLESHOOT_SESSION_DIR_ENV] === 'string'
    ? env[HM_TROUBLESHOOT_SESSION_DIR_ENV].trim()
    : '';
  const envToken = typeof env?.[HM_TROUBLESHOOT_SESSION_TOKEN_ENV] === 'string'
    ? env[HM_TROUBLESHOOT_SESSION_TOKEN_ENV].trim()
    : '';
  if (envActive || envDir || envToken) {
    const dirBase = envDir ? path.basename(envDir.replace(/[\\/]+$/, '')) : '';
    const sessionId = SESSION_ID_RE.test(dirBase) ? dirBase : null;
    return { blocked: true, reason: 'env', sessionId };
  }

  const cwd = typeof opts.cwd === 'string' && opts.cwd.trim() ? opts.cwd.trim() : process.cwd();
  if (isSafeSessionPathString(cwd)) {
    const visited = new Set();
    let cur = path.resolve(cwd);
    while (cur && !visited.has(cur)) {
      visited.add(cur);
      const st = lstatSafe(cur);
      if (!st || st.isSymbolicLink() || !st.isDirectory()) break;
      const base = path.basename(cur);
      if (SESSION_ID_RE.test(base)) {
        const parentName = path.basename(path.dirname(cur));
        const hasMeta = Boolean(lstatSafe(path.join(cur, 'session.meta.json')));
        const isSandboxParent =
          parentName === 'troubleshoot-sessions' ||
          parentName === 'hm-troubleshoot' ||
          parentName.startsWith('hm-troubleshoot-');
        if (hasMeta || isSandboxParent) {
          return { blocked: true, reason: hasMeta ? 'cwd-meta' : 'cwd-sandbox-dir', sessionId: base };
        }
      }
      const parent = path.dirname(cur);
      if (!parent || parent === cur) break;
      cur = parent;
    }
  }

  return { blocked: false, reason: null, sessionId: null };
}

/**
 * Read the redacted `context.json` from a verified session directory.
 *
 * @param {string} sessionDir
 * @param {{ now?: number, token?: string | null, expectUid?: boolean }} [opts]
 * @returns {{ ok: boolean, context?: Record<string, any>, meta?: Record<string, any>, code?: string, reason?: string }}
 */
export function readTroubleshootSessionContext(sessionDir, opts = {}) {
  const verified = verifyTroubleshootSession(sessionDir, opts);
  if (!verified.ok) return verified;
  const readRes = readRegularFileFdSafe(path.join(verified.sessionDir, 'context.json'), {
    maxBytes: TROUBLESHOOT_CONTEXT_MAX_BYTES,
    expectUid: opts.expectUid !== false,
  });
  if (!readRes.ok) return readRes;
  try {
    const parsed = JSON.parse(readRes.text);
    if (!parsed || typeof parsed !== 'object' || parsed.schema !== TROUBLESHOOT_CONTEXT_SCHEMA) {
      return { ok: false, code: 'INVALID_CONTEXT', reason: 'context.json schema mismatch.' };
    }
    return { ok: true, context: parsed, meta: verified.meta };
  } catch {
    return { ok: false, code: 'MALFORMED_CONTEXT', reason: 'context.json is not valid JSON.' };
  }
}

/** @param {unknown} raw @param {{ homeDir?: string, maxItems?: number, maxItemLen?: number, originMaskers?: RegExp[] }} [opts] */
function sanitizeStringList(raw, { homeDir, maxItems = 20, maxItemLen = 400, originMaskers } = {}) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const clean = sanitizeSessionText(entry, { homeDir, maxLen: maxItemLen, singleLine: true, originMaskers });
    if (clean) out.push(clean);
    if (out.length >= maxItems) break;
  }
  return out;
}

/**
 * Validate and redact an outbox event payload (`recheck`, `bug-draft`, `fix-report`).
 *
 * @param {string} type
 * @param {unknown} rawPayload
 * @param {{ homeDir?: string, originCwd?: string | null, sessionId?: string | null, eventId?: string, createdAt?: string }} [opts]
 * @returns {{ ok: boolean, event?: Record<string, any>, error?: string }}
 */
export function validateAndRedactOutboxPayload(type, rawPayload, opts = {}) {
  if (!VALID_OUTBOX_TYPES.has(type)) {
    return { ok: false, error: `Unsupported outbox event type "${String(type)}".` };
  }
  const src = /** @type {Record<string, any>} */ (
    rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload) ? rawPayload : {}
  );
  for (const key of Object.keys(src)) {
    if (DISALLOWED_KEYS.has(key)) return { ok: false, error: `Disallowed payload property "${key}".` };
  }
  const homeDir = opts.homeDir;
  const originMaskers = buildOriginWorkspaceMaskers(opts.originCwd, homeDir);
  const sOpts = (maxLen, singleLine = false) => ({ homeDir, maxLen, singleLine, originMaskers });
  const base = {
    schema: TROUBLESHOOT_OUTBOX_SCHEMA,
    eventId: opts.eventId || crypto.randomBytes(8).toString('hex'),
    sessionId: typeof opts.sessionId === 'string' ? opts.sessionId : null,
    type,
    createdAt: opts.createdAt || new Date().toISOString(),
  };

  if (type === 'recheck') {
    return {
      ok: true,
      event: {
        ...base,
        kind: sanitizeSessionText(src.kind, sOpts(120, true)) || null,
        harness: sanitizeSessionText(src.harness, sOpts(120, true)) || null,
        resolved: typeof src.resolved === 'boolean' ? src.resolved : null,
        remainingCount: Number.isInteger(src.remainingCount) && src.remainingCount >= 0 ? src.remainingCount : null,
        summary: sanitizeSessionText(src.summary, sOpts(500, true)) || null,
        ...(src.explicitCwdUsed === true ? { explicitCwdUsed: true } : {}),
      },
    };
  }

  if (type === 'bug-draft') {
    const title = sanitizeSessionText(src.title, sOpts(160, true));
    const summary = sanitizeSessionText(src.summary, sOpts(4000));
    if (title.length < 3) return { ok: false, error: 'Bug draft requires a "title" of at least 3 characters.' };
    if (summary.length < 3) return { ok: false, error: 'Bug draft requires a "summary" of at least 3 characters.' };
    return {
      ok: true,
      event: {
        ...base,
        title,
        summary,
        reproSteps: sanitizeStringList(src.reproSteps, { homeDir, originMaskers }),
        rootCause: sanitizeSessionText(src.rootCause, sOpts(2000)) || null,
        expectedBehavior: sanitizeSessionText(src.expectedBehavior, sOpts(1000)) || null,
        actualBehavior: sanitizeSessionText(src.actualBehavior, sOpts(1000)) || null,
        ruleId: sanitizeSessionText(src.ruleId, sOpts(120, true)) || null,
        harness: sanitizeSessionText(src.harness, sOpts(120, true)) || null,
      },
    };
  }

  const summary = sanitizeSessionText(src.summary, sOpts(2000));
  if (summary.length < 3) return { ok: false, error: 'Fix report requires a "summary" of at least 3 characters.' };
  return {
    ok: true,
    event: {
      ...base,
      summary,
      rootCause: sanitizeSessionText(src.rootCause, sOpts(2000)) || null,
      stepsTaken: sanitizeStringList(src.stepsTaken, { homeDir, originMaskers }),
      ruleImprovement: sanitizeSessionText(src.ruleImprovement, sOpts(2000)) || null,
      ruleId: sanitizeSessionText(src.ruleId, sOpts(120, true)) || null,
      harness: sanitizeSessionText(src.harness, sOpts(120, true)) || null,
      verifiedStatus: VALID_VERIFIED_STATUSES.has(src.verifiedStatus) ? src.verifiedStatus : 'unverified',
      remainingCount: Number.isInteger(src.remainingCount) && src.remainingCount >= 0 ? src.remainingCount : null,
      ...(src.explicitCwdUsed === true ? { explicitCwdUsed: true } : {}),
    },
  };
}

/**
 * Atomically enqueue a validated, redacted outbox event into a verified session's `outbox/`.
 *
 * @param {string} sessionDir
 * @param {'recheck' | 'bug-draft' | 'fix-report'} type
 * @param {Record<string, any>} rawPayload
 * @param {{ now?: number, token?: string | null, homeDir?: string, expectUid?: boolean }} [opts]
 * @returns {{ ok: boolean, eventId?: string, path?: string, event?: Record<string, any>, code?: string, error?: string }}
 * @feature config-writes
 * @boundary Atomically enqueues secret-redacted 0600 JSON events into a verified session's outbox with pending-count and byte caps.
 */
export function enqueueTroubleshootOutboxEvent(sessionDir, type, rawPayload, opts = {}) {
  const verified = verifyTroubleshootSession(sessionDir, opts);
  if (!verified.ok) return { ok: false, code: verified.code, error: verified.reason };
  const validated = validateAndRedactOutboxPayload(type, rawPayload, {
    homeDir: opts.homeDir,
    originCwd: verified.meta.redactCwd || verified.meta.originCwd || null,
    sessionId: verified.meta.sessionId,
  });
  if (!validated.ok) return { ok: false, code: 'INVALID_PAYLOAD', error: validated.error };

  const serialized = `${JSON.stringify(validated.event, null, 2)}\n`;
  if (Buffer.byteLength(serialized, 'utf8') > TROUBLESHOOT_OUTBOX_MAX_BYTES) {
    return { ok: false, code: 'PAYLOAD_TOO_LARGE', error: `Outbox event exceeds ${TROUBLESHOOT_OUTBOX_MAX_BYTES} bytes.` };
  }

  let releaseLock = null;
  try {
    releaseLock = acquireWriterLock(path.join(verified.outboxDir, '.outbox.lock'), { waitMs: 2000, isWin: IS_WIN });
    if (!releaseLock) {
      return { ok: false, code: 'OUTBOX_BUSY', error: 'Session outbox is busy; retry shortly.' };
    }
    let existingFiles;
    try {
      existingFiles = fs.readdirSync(verified.outboxDir).filter((n) => !n.startsWith('.') && n.endsWith('.json'));
    } catch {
      return { ok: false, code: 'OUTBOX_UNREADABLE', error: 'Unable to inspect session outbox directory.' };
    }
    if (existingFiles.length >= TROUBLESHOOT_OUTBOX_MAX_PENDING) {
      return { ok: false, code: 'OUTBOX_FULL', error: `Session outbox reached pending limit (${TROUBLESHOOT_OUTBOX_MAX_PENDING}).` };
    }

    const ts = String(Number.isFinite(opts.now) ? Number(opts.now) : Date.now()).padStart(15, '0');
    const tsPrefix = `${ts}-`;
    let maxSeq = -1;
    for (const f of existingFiles) {
      if (!f.startsWith(tsPrefix)) continue;
      const m = f.slice(tsPrefix.length).match(/^(\d{4})-/);
      if (m) maxSeq = Math.max(maxSeq, Number(m[1]));
    }
    const seq = String(maxSeq + 1).padStart(4, '0');
    const destPath = path.join(verified.outboxDir, `${ts}-${seq}-${validated.event.eventId}.json`);
    writeFileAtomic(destPath, serialized, { mode: 0o600, expectedHash: null });
    return { ok: true, eventId: validated.event.eventId, path: destPath, event: validated.event };
  } finally {
    if (typeof releaseLock === 'function') {
      try {
        releaseLock();
      } catch {
        // Best-effort lock release after atomic outbox enqueue.
      }
    }
  }
}

/**
 * Acknowledge and remove a single processed outbox file safely (ignores ENOENT).
 * When `opts.sessionDir` and `opts.fileName` are supplied, re-verifies the session/outbox
 * directories (non-symlink, owned, contained) and binds removal to the exact file identity
 * (`dev`/`ino`/`size`, plus `eventId` when `ino === 0`) that was originally read.
 *
 * @param {string} filePath
 * @param {{
 *   sessionDir?: string,
 *   fileName?: string,
 *   expectedStat?: { dev?: number, ino?: number, size?: number, mtimeMs?: number } | null,
 *   expectedEventId?: string | null,
 *   expectUid?: boolean,
 * }} [opts]
 * @returns {boolean}
 */
export function ackTroubleshootOutboxFile(filePath, opts = null) {
  if (opts && typeof opts === 'object' && opts.sessionDir && opts.fileName) {
    const fileName = String(opts.fileName);
    if (!fileName || PATH_TRAVERSAL_RE.test(fileName) || fileName.includes('/') || fileName.includes('\\')) {
      return false;
    }
    const expectUid = opts.expectUid !== false;
    const dirCheck = verifyOwnedNonSymlinkDir(opts.sessionDir, { expectUid });
    if (!dirCheck.ok) return false;
    const outboxCheck = verifyOwnedNonSymlinkDir(path.join(dirCheck.realPath, 'outbox'), { expectUid });
    if (!outboxCheck.ok || !isPathInsideDir(outboxCheck.realPath, dirCheck.realPath)) return false;

    const targetPath = path.join(outboxCheck.realPath, fileName);
    const st = lstatSafe(targetPath);
    if (!st) return true;
    if (st.isSymbolicLink() || !st.isFile()) return false;
    if (!IS_WIN && expectUid && typeof process.getuid === 'function' && st.uid !== process.getuid()) return false;

    const realTarget = realpathSafe(targetPath);
    if (!realTarget || !isPathInsideDir(realTarget, outboxCheck.realPath)) return false;

    const exp = opts.expectedStat;
    if (exp && typeof exp === 'object') {
      if (Number.isFinite(exp.ino) && exp.ino !== 0) {
        if (st.dev !== exp.dev || st.ino !== exp.ino) return false;
      }
      if (Number.isFinite(exp.size) && st.size !== exp.size) return false;
      if ((!Number.isFinite(exp.ino) || exp.ino === 0) && opts.expectedEventId) {
        const checkRead = readRegularFileFdSafe(realTarget, { maxBytes: TROUBLESHOOT_OUTBOX_MAX_BYTES, expectUid });
        if (!checkRead.ok) return false;
        try {
          const parsed = JSON.parse(checkRead.text);
          if (parsed?.eventId !== opts.expectedEventId) return false;
        } catch {
          return false;
        }
      }
    }

    try {
      fs.unlinkSync(realTarget);
      return true;
    } catch (err) {
      if (isMissingPathError(err)) return true;
      return false;
    }
  }

  if (typeof filePath !== 'string' || !filePath.trim()) return false;
  try {
    fs.unlinkSync(filePath);
    return true;
  } catch (err) {
    if (isMissingPathError(err)) return true;
    return false;
  }
}

/**
 * Atomically drain pending events from a verified session's `outbox/`, rejecting symlinks and malformed JSON safely.
 * Pass `autoAck: false` to defer unlinking each valid entry until the caller calls `ackTroubleshootOutboxFile(filePath, entry)`.
 *
 * @param {string} sessionDir
 * @param {{ now?: number, token?: string | null, homeDir?: string, expectUid?: boolean, autoAck?: boolean }} [opts]
 * @returns {{ ok: boolean, events?: Record<string, any>[], entries?: Array<{ filePath: string, fileName: string, sessionDir: string, outboxDir: string, stat: { dev: number, ino: number, size: number, mtimeMs: number }, eventId: string, event: Record<string, any> }>, rejected?: Array<{ file: string, reason: string }>, code?: string, reason?: string }}
 */
export function drainTroubleshootOutbox(sessionDir, opts = {}) {
  const verified = verifyTroubleshootSession(sessionDir, opts);
  if (!verified.ok) return verified;

  let names;
  try {
    names = fs.readdirSync(verified.outboxDir).filter((n) => !n.startsWith('.') && n.endsWith('.json')).sort();
  } catch (err) {
    return { ok: false, code: err?.code || 'READ_ERROR', reason: 'Unable to read session outbox.' };
  }

  const autoAck = opts.autoAck !== false;
  const events = [];
  const entries = [];
  const rejected = [];
  for (const name of names) {
    if (PATH_TRAVERSAL_RE.test(name) || name.includes('/') || name.includes('\\')) continue;
    const filePath = path.join(verified.outboxDir, name);
    const readRes = readRegularFileFdSafe(filePath, {
      maxBytes: TROUBLESHOOT_OUTBOX_MAX_BYTES,
      expectUid: opts.expectUid !== false,
    });
    if (!readRes.ok) {
      rejected.push({ file: name, reason: readRes.reason });
      // Only remove files definitively established as oversized; preserve transient READ_ERRORs, symlinks, and UID mismatches.
      if (readRes.code === 'FILE_TOO_LARGE') {
        ackTroubleshootOutboxFile(filePath, { sessionDir: verified.sessionDir, fileName: name, expectUid: opts.expectUid });
      }
      continue;
    }

    const entryStat = {
      dev: Number(readRes.stat?.dev ?? 0),
      ino: Number(readRes.stat?.ino ?? 0),
      size: Number(readRes.stat?.size ?? 0),
      mtimeMs: Number(readRes.stat?.mtimeMs ?? 0),
    };
    let parsed;
    try {
      parsed = JSON.parse(readRes.text);
    } catch {
      ackTroubleshootOutboxFile(filePath, { sessionDir: verified.sessionDir, fileName: name, expectedStat: entryStat, expectUid: opts.expectUid });
      rejected.push({ file: name, reason: 'Malformed JSON in outbox entry.' });
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || parsed.schema !== TROUBLESHOOT_OUTBOX_SCHEMA) {
      ackTroubleshootOutboxFile(filePath, { sessionDir: verified.sessionDir, fileName: name, expectedStat: entryStat, expectUid: opts.expectUid });
      rejected.push({ file: name, reason: 'Invalid outbox event schema.' });
      continue;
    }
    if (parsed.sessionId !== undefined && parsed.sessionId !== null && parsed.sessionId !== verified.meta.sessionId) {
      ackTroubleshootOutboxFile(filePath, { sessionDir: verified.sessionDir, fileName: name, expectedStat: entryStat, expectUid: opts.expectUid });
      rejected.push({ file: name, reason: 'Outbox event sessionId does not match verified session.' });
      continue;
    }
    const revalidated = validateAndRedactOutboxPayload(parsed.type, parsed, {
      homeDir: opts.homeDir, originCwd: verified.meta.redactCwd || verified.meta.originCwd || null, sessionId: verified.meta.sessionId,
      eventId: typeof parsed.eventId === 'string' && parsed.eventId ? parsed.eventId : undefined,
      createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : undefined,
    });
    if (!revalidated.ok) {
      ackTroubleshootOutboxFile(filePath, { sessionDir: verified.sessionDir, fileName: name, expectedStat: entryStat, expectUid: opts.expectUid });
      rejected.push({ file: name, reason: revalidated.error });
      continue;
    }
    if (autoAck) {
      if (
        !ackTroubleshootOutboxFile(filePath, {
          sessionDir: verified.sessionDir,
          fileName: name,
          expectedStat: entryStat,
          expectedEventId: revalidated.event.eventId,
          expectUid: opts.expectUid,
        })
      ) {
        continue;
      }
    }
    events.push(revalidated.event);
    entries.push({
      filePath,
      fileName: name,
      sessionDir: verified.sessionDir,
      outboxDir: verified.outboxDir,
      stat: entryStat,
      eventId: revalidated.event.eventId,
      event: revalidated.event,
    });
  }
  return { ok: true, events, entries, rejected };
}

/**
 * Resolve the path to the capped redacted field-fixes JSONL log (`<configDir>/field-fixes.jsonl`).
 *
 * @param {string} [configDir]
 * @returns {string}
 */
export function getFieldFixLogPath(configDir) {
  const dir = typeof configDir === 'string' && configDir.trim() ? path.resolve(configDir.trim()) : getConfigDir();
  return path.join(dir, FIELD_FIX_LOG_FILENAME);
}

/**
 * Append a strictly redacted field-fix record to the capped `field-fixes.jsonl` log (0600 atomic write).
 *
 * @param {Record<string, any>} rawRecord
 * @param {{ configDir?: string, homeDir?: string, originCwd?: string | null, maxEntries?: number, maxBytes?: number, lockWaitMs?: number }} [opts]
 * @feature config-writes
 * @boundary Appends strictly redacted field-fix records to a capped 0600 JSONL log using writer locking and atomic writes while rejecting symlinks.
 */
export function appendFieldFixRecord(rawRecord, opts = {}) {
  const maxEntries = Number.isInteger(opts.maxEntries) && opts.maxEntries > 0 ? opts.maxEntries : FIELD_FIX_LOG_MAX_ENTRIES;
  const maxBytes = Number.isInteger(opts.maxBytes) && opts.maxBytes > 0 ? opts.maxBytes : FIELD_FIX_LOG_MAX_BYTES;
  const logPath = getFieldFixLogPath(opts.configDir);
  const parentDir = path.dirname(logPath);
  const homeDir = opts.homeDir;
  const safeSessionId = typeof rawRecord?.sessionId === 'string' && SESSION_ID_RE.test(rawRecord.sessionId) ? rawRecord.sessionId : null;
  const safeEventId =
    typeof rawRecord?.eventId === 'string' && /^[0-9a-f]{8,64}$/i.test(rawRecord.eventId.trim())
      ? rawRecord.eventId.trim().toLowerCase()
      : null;
  const validated = validateAndRedactOutboxPayload('fix-report', rawRecord, {
    homeDir, originCwd: opts.originCwd ?? null, sessionId: safeSessionId,
    ...(safeEventId ? { eventId: safeEventId } : {}),
  });
  if (!validated.ok) return { ok: false, error: validated.error };

  let releaseLock = null;
  try {
    const parentSt = lstatSafe(parentDir);
    if (parentSt?.isSymbolicLink()) return { ok: false, error: 'Refusing to write field-fixes.jsonl inside a symlinked directory.' };
    if (!parentSt) fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
    if (lstatSafe(logPath)?.isSymbolicLink()) return { ok: false, error: 'Refusing to write to symlinked field-fixes.jsonl.' };

    releaseLock = acquireWriterLock(`${logPath}.lock`, {
      waitMs: Number.isFinite(opts.lockWaitMs) ? Number(opts.lockWaitMs) : 2000,
      isWin: IS_WIN,
    });
    if (!releaseLock) {
      return { ok: false, code: 'EBUSY', error: 'Another hm process is writing field-fixes.jsonl; try again.' };
    }

    const record = {
      schema: 'hm-field-fix-v1', timestamp: new Date().toISOString(),
      ...(safeEventId ? { eventId: safeEventId } : {}),
      sessionId: validated.event.sessionId, ruleId: validated.event.ruleId, harness: validated.event.harness,
      summary: validated.event.summary, rootCause: validated.event.rootCause, stepsTaken: validated.event.stepsTaken,
      ruleImprovement: validated.event.ruleImprovement, verifiedStatus: validated.event.verifiedStatus,
      remainingCount: validated.event.remainingCount,
      appVersion: sanitizeSessionText(String(rawRecord?.appVersion || 'unknown'), { homeDir, maxLen: 48, singleLine: true }),
      platform: String(rawRecord?.platform || process.platform), arch: String(rawRecord?.arch || process.arch),
    };

    let lines = [];
    const readRes = readRegularFileFdSafe(logPath, { maxBytes: maxBytes * 2 });
    if (!readRes.ok && readRes.code !== 'ENOENT') {
      return { ok: false, code: readRes.code || 'READ_ERROR', error: `Preserving existing field-fixes.jsonl (${readRes.reason}).` };
    }
    if (readRes.ok && readRes.text) {
      lines = readRes.text.split(/\r?\n/).filter((l) => l.trim().length > 0);
      if (safeEventId) {
        const dup = lines.reduce((found, line) => {
          if (found) return found;
          try {
            const ex = JSON.parse(line);
            return ex && typeof ex === 'object' && ex.eventId === safeEventId && (safeSessionId === null || ex.sessionId === safeSessionId) ? ex : null;
          } catch { return null; }
        }, null);
        if (dup) return { ok: true, path: logPath, record: dup, deduplicated: true };
      }
    }
    lines.push(JSON.stringify(record));
    while (lines.length > maxEntries) lines.shift();
    let payload = `${lines.join('\n')}\n`;
    while (lines.length > 1 && Buffer.byteLength(payload, 'utf8') > maxBytes) {
      lines.shift();
      payload = `${lines.join('\n')}\n`;
    }
    writeFileAtomic(logPath, payload, { mode: 0o600 });
    return { ok: true, path: logPath, record };
  } catch (err) {
    return { ok: false, code: err?.code || 'WRITE_ERROR', error: err?.message || 'Unable to write field-fixes.jsonl.' };
  } finally {
    if (typeof releaseLock === 'function') {
      try {
        releaseLock();
      } catch {
        // Best-effort lock release after atomic commit or error.
      }
    }
  }
}

/**
 * Read redacted field-fix records from `field-fixes.jsonl` (never follows symlinks).
 *
 * @param {{ configDir?: string, limit?: number }} [opts]
 * @returns {Record<string, any>[]}
 */
export function readFieldFixRecords(opts = {}) {
  const readRes = readRegularFileFdSafe(getFieldFixLogPath(opts.configDir), { maxBytes: FIELD_FIX_LOG_MAX_BYTES * 2 });
  if (!readRes.ok || !readRes.text) return [];
  const records = [];
  for (const line of readRes.text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) records.push(parsed);
    } catch {
      // Skip corrupted lines without breaking log reading.
    }
  }
  const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : records.length;
  return records.slice(-limit);
}
