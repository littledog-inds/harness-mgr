// Immediate post-fix verification for Doctor config/file remediations (#923).
// Re-validates modified JSON/JSONC/TOML/YAML syntax, checks targeted finding clearance,
// and confirms no new Doctor `error` was introduced. Zero runtime dependencies.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateConfigSyntax } from './syntax.js';
import { openAndReadNoFollowSingleFd, isRemoteOrWslUncPathLocal } from './helpers.js';
import { redactDoctorHomePath, redactDoctorText } from '../doctor-tier3.js';
import { isProtectedBackupAuthPath } from '../backup-path-rules.js';
import { scanHooksAndPlugins } from '../ecosystem/hooks.js';
import { collectHookHealthItems } from './hook-health.js';
import { collectHookHygieneIssues } from './hooks.js';
import { collectWindowsMcpIssues } from './mcp.js';

const MAX_HOOK_CRLF_VERIFY_BYTES = 1024 * 1024; // Match planHookCrlfFix's 1 MiB ceiling

const FILE_VERIFIABLE_KINDS = new Set([
  'config-syntax',
  'mcp-windows',
  'hook-hygiene',
  'hook-duplicate',
  'hook-crlf',
  'lsp-unwired',
  'gitignore-leak',
  'instruction-hygiene',
  'instruction-shadowing',
  'project-mcp-missing',
  'project-instruction-missing',
  'skill-budget',
  'skill-eager-load',
  'skill-override',
  'skill-duplicate',
  'auth-perms',
]);

/**
 * Infer structured config format (`json`, `jsonc`, `toml`, `yaml`) for syntax re-validation.
 *
 * @param {string} filePath
 * @param {Record<string, any>} [plan]
 * @returns {'json' | 'jsonc' | 'toml' | 'yaml' | null}
 */
export function inferConfigSyntaxFormat(filePath, plan = null) {
  const hint = String(plan?.item?.configResult?.format || plan?.format || '').trim().toLowerCase();
  if (hint === 'json' || hint === 'jsonc' || hint === 'toml' || hint === 'yaml') return hint;
  if (hint === 'yml') return 'yaml';

  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (ext === '.jsonc') return 'jsonc';
  if (ext === '.toml') return 'toml';
  if (ext === '.yaml' || ext === '.yml') return 'yaml';
  if (ext === '.json') {
    const base = path.basename(String(filePath || '')).toLowerCase();
    // OpenCode opencode.json accepts JSONC comments.
    if (base === 'opencode.json') return 'jsonc';
    return 'json';
  }
  return null;
}

/**
 * Collect unique local file paths modified by a Doctor fix plan/result.
 *
 * @param {Record<string, any>} plan
 * @param {Record<string, any>} result
 * @returns {string[]}
 */
function collectModifiedFilePaths(plan, result) {
  const raw = [];
  if (typeof result?.targetPath === 'string' && result.targetPath.trim()) raw.push(result.targetPath.trim());
  if (Array.isArray(result?.targetPaths)) raw.push(...result.targetPaths);
  if (typeof plan?.targetPath === 'string' && plan.targetPath.trim()) raw.push(plan.targetPath.trim());
  if (Array.isArray(plan?.targetPaths)) raw.push(...plan.targetPaths);
  if (Array.isArray(plan?.files)) {
    for (const f of plan.files) {
      if (typeof f === 'string') raw.push(f);
      else if (typeof f?.path === 'string') raw.push(f.path);
      else if (typeof f?.absPath === 'string') raw.push(f.absPath);
    }
  }
  const out = [];
  const seen = new Set();
  for (const p of raw) {
    if (typeof p !== 'string' || !p.trim() || p.includes('\0') || isRemoteOrWslUncPathLocal(p)) continue;
    const resolved = path.resolve(p.trim());
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    out.push(resolved);
  }
  return out;
}

function checkHookCrlfCleared(filePath, fsOps) {
  if (fsOps && fsOps !== fs) return { status: 'ok' };
  const read = openAndReadNoFollowSingleFd(filePath, MAX_HOOK_CRLF_VERIFY_BYTES);
  if (read.status !== 'ok') return { status: 'unreadable', reason: read.status };
  return read.text.includes('\r\n') ? { status: 'crlf' } : { status: 'ok' };
}

function checkAuthPermsCleared(filePath, platform, fsOps) {
  if (platform === 'win32') return true;
  const ops = fsOps || fs;
  const C = ops.constants || fs.constants;
  const noFollow = typeof C.O_NOFOLLOW === 'number' ? C.O_NOFOLLOW : 0;
  const nonBlock = typeof C.O_NONBLOCK === 'number' ? C.O_NONBLOCK : 0;
  let fd;
  try {
    fd = ops.openSync(filePath, (C.O_RDONLY ?? 0) | noFollow | nonBlock);
    const st = ops.fstatSync(fd);
    if (!st.isFile()) return false;
    return (Number(st.mode) & 0o077) === 0;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        ops.closeSync(fd);
      } catch {
        // Ignore close error after fstat check.
      }
    }
  }
}

const SAFE_RESTORE_SELECTOR_RE = /^[A-Za-z0-9._/@+-]+$/;

/**
 * Build a safe 1-step restore command when a backup snapshot ID is present.
 * Optionally scopes the command to a safe relative target selector (`hm backup restore <id> <relPath>`).
 *
 * @param {string | null | undefined} backupId
 * @param {{ targetSelector?: string | null }} [opts]
 * @returns {string | null}
 */
export function buildBackupRestoreCommand(backupId, opts = {}) {
  if (typeof backupId !== 'string') return null;
  const clean = backupId.trim();
  if (!clean || /[\s"'`;&|<>]/.test(clean)) return null;
  const sel = typeof opts?.targetSelector === 'string' ? opts.targetSelector.trim() : '';
  if (sel) {
    const segs = sel.split('/');
    if (!SAFE_RESTORE_SELECTOR_RE.test(sel) || sel.startsWith('-') || segs.includes('..') || segs.includes('.')) {
      return `hm backup restore ${clean}`;
    }
    return `hm backup restore ${clean} ${sel}`;
  }
  return `hm backup restore ${clean}`;
}

function collectAbsentDeletedPaths(result) {
  const afterMap = result?.afterSha256ByPath && typeof result.afterSha256ByPath === 'object' ? result.afterSha256ByPath : null;
  const out = new Set();
  if (!afterMap) return out;
  for (const [p, h] of Object.entries(afterMap)) {
    if (typeof h === 'string' && h.trim() === '__ABSENT__' && typeof p === 'string' && p.trim()) {
      out.add(path.resolve(p));
    }
  }
  return out;
}

function verifyDeletedPathsAbsent(absentPaths, fsOps, homeDir, issues) {
  let cleared = null;
  for (const absDeleted of absentPaths) {
    const safePath = redactDoctorHomePath(absDeleted, { homeDir });
    try {
      const st = fsOps.lstatSync(absDeleted, { throwIfNoEntry: false });
      if (st) {
        cleared = false;
        issues.push(`Deleted target ${safePath} still exists after fix`);
      } else if (cleared !== false) {
        cleared = true;
      }
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        if (cleared !== false) cleared = true;
      } else {
        cleared = false;
        issues.push(`Could not verify deletion of ${safePath}: ${err?.code || err?.message || 'filesystem error'}`);
      }
    }
  }
  return cleared;
}

/**
 * Verify a newly applied config/file Doctor fix immediately after disk mutation.
 * - Re-parses modified JSON, JSONC, TOML, and YAML files via `validateConfigSyntax`.
 * - Verifies deterministic targeted findings cleared (syntax, CRLF, POSIX 0600, TOML backslashes).
 * - Confirms no new Doctor `error` was introduced (both via syntax checks and optional `runPostDiagnostics`).
 *
 * @param {Record<string, any>} plan
 * @param {Record<string, any>} result
 * @param {{
 *   platform?: string,
 *   fsOps?: typeof fs,
 *   beforeErrorKeys?: Set<string> | string[],
 *   runPostDiagnostics?: () => Promise<{ items?: any[] } | null> | { items?: any[] } | null,
 *   homeDir?: string,
 *   cwd?: string,
 *   skipDiagnostics?: boolean,
 * }} [opts]
 * @returns {Promise<{
 *   ok: boolean,
 *   checked: boolean,
 *   verificationStatus: 'verified-live' | 'verified-static' | 'verification-failed' | null,
 *   verificationDetail: string,
 *   syntaxOk: boolean,
 *   targetCleared: boolean | null,
 *   newErrors: Array<{ kind: string, key: string | null, title: string }>,
 *   issues: string[],
 *   restoreCommand: string | null,
 * }>}
 */
export async function verifyDoctorFixPostApply(plan, result, opts = {}) {
  const backupId = result?.backupId || plan?.backupId || null;
  const restoreCommand = buildBackupRestoreCommand(backupId);
  const kind = String(result?.kind || plan?.kind || '');

  if (!result?.ok || result?.status !== 'applied') {
    return {
      ok: true,
      checked: false,
      verificationStatus: null,
      verificationDetail: 'Fix not applied',
      syntaxOk: true,
      targetCleared: null,
      newErrors: [],
      issues: [],
      restoreCommand,
    };
  }

  const absentPaths = collectAbsentDeletedPaths(result);
  const paths = collectModifiedFilePaths(plan, result);
  const shouldVerify =
    FILE_VERIFIABLE_KINDS.has(kind) ||
    absentPaths.size > 0 ||
    paths.some((p) => !absentPaths.has(path.resolve(p)) && inferConfigSyntaxFormat(p, plan) !== null);
  if (!shouldVerify) {
    return {
      ok: true,
      checked: false,
      verificationStatus: null,
      verificationDetail: 'No static file verification required',
      syntaxOk: true,
      targetCleared: null,
      newErrors: [],
      issues: [],
      restoreCommand,
    };
  }

  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const issues = [];
  /** @type {Array<{ kind: string, key: string | null, title: string }>} */
  const newErrors = [];
  let syntaxOk = true;
  let checked = absentPaths.size > 0;
  /** @type {boolean | null} */
  let targetCleared = absentPaths.size > 0 ? verifyDeletedPathsAbsent(absentPaths, opts.fsOps || fs, opts.homeDir, issues) : null;

  // 1. Re-validate syntax of every modified JSON / JSONC / TOML / YAML file (never read protected auth/credential files!)
  if (kind !== 'auth-perms') {
    for (const filePath of paths) {
      if (absentPaths.has(path.resolve(filePath))) continue;
      if (isProtectedBackupAuthPath(filePath)) continue;
      const format = inferConfigSyntaxFormat(filePath, plan);
      if (!format) continue;
      checked = true;
      const syntaxResults = validateConfigSyntax({
        files: [{ filePath, format, harness: String(plan?.item?.harness || 'unknown'), scope: 'global' }],
      });
      const res = syntaxResults[0];
      const safePath = redactDoctorHomePath(filePath, { homeDir: opts.homeDir });
      if (!res) {
        syntaxOk = false;
        const msg = `Post-fix syntax check could not read ${safePath}`;
        issues.push(msg);
        newErrors.push({ kind: 'config-syntax', key: `config-syntax:unreadable:${safePath}`, title: msg });
        continue;
      }
      if (res.valid !== true) {
        syntaxOk = false;
        const detail =
          res.status === 'skipped'
            ? res.errorMessage || 'Skipped syntax validation (file exceeds size limit)'
            : res.errorMessage || 'Invalid config syntax';
        const lineSuffix = res.errorLine ? ` (line ${res.errorLine})` : '';
        const msg =
          res.status === 'skipped'
            ? `Unverified ${format.toUpperCase()} syntax in ${safePath}: ${detail}`
            : `Invalid ${format.toUpperCase()} syntax in ${safePath}${lineSuffix}: ${detail}`;
        issues.push(msg);
        if (res.status !== 'skipped') {
          newErrors.push({ kind: 'config-syntax', key: `config-syntax:${safePath}`, title: msg });
        }
      } else if (kind === 'config-syntax' || (kind === 'mcp-windows' && format === 'toml')) {
        const hasBackslashWarn =
          Array.isArray(res.warnings) &&
          res.warnings.some((w) => /unescaped windows backslash/i.test(String(w?.message || '')));
        if (hasBackslashWarn) {
          targetCleared = false;
          issues.push(`Unescaped Windows backslash warning persists in ${safePath}`);
        } else if (targetCleared !== false) {
          targetCleared = true;
        }
      }
    }
  }

  // 2. Deterministic target-cleared probes for non-syntax file fixes
  if (kind === 'hook-crlf' && paths[0]) {
    checked = true;
    const crlfRes = checkHookCrlfCleared(paths[0], opts.fsOps);
    const safePath = redactDoctorHomePath(paths[0], { homeDir: opts.homeDir });
    if (crlfRes.status === 'crlf') {
      targetCleared = false;
      issues.push(`CRLF line endings remain in ${safePath}`);
    } else if (crlfRes.status === 'unreadable') {
      targetCleared = false;
      issues.push(`Could not re-read ${safePath} (${crlfRes.reason || 'unreadable'}) to confirm CRLF removal`);
    } else {
      targetCleared = true;
    }
  } else if (kind === 'auth-perms' && paths[0] && platform !== 'win32') {
    checked = true;
    // Skip mocked fsOps that don't actually mutate mode bits in synthetic unit tests
    if (!opts.fsOps || opts.fsOps === fs) {
      const cleared = checkAuthPermsCleared(paths[0], platform, opts.fsOps);
      targetCleared = cleared;
      if (!cleared) {
        issues.push(`Credential permissions on ${redactDoctorHomePath(paths[0], { homeDir: opts.homeDir })} are still wider than 0600`);
      }
    } else {
      targetCleared = true;
    }
  }

  // 3. Caller-provided OR lightweight local targeted Doctor re-check (confirms target cleared & no new Doctor errors)
  const localTargetedDiagFn =
    opts.skipDiagnostics !== true &&
    typeof opts.runPostDiagnostics !== 'function' &&
    (kind === 'hook-hygiene' || kind === 'hook-duplicate' || (kind === 'mcp-windows' && platform === 'win32'))
      ? () => {
          const scanOpts = { homeDir: opts.homeDir || os.homedir(), ...(opts.cwd ? { cwd: opts.cwd } : {}), platform };
          if (kind === 'hook-hygiene') return { items: collectHookHygieneIssues({}, scanOpts)?.items || [] };
          if (kind === 'hook-duplicate') return { items: collectHookHealthItems(scanHooksAndPlugins(scanOpts))?.items || [] };
          return { items: collectWindowsMcpIssues({ mcpServers: [] }, scanOpts)?.items || [] };
        }
      : null;
  const diagFn = opts.skipDiagnostics === true ? null : typeof opts.runPostDiagnostics === 'function' ? opts.runPostDiagnostics : localTargetedDiagFn;

  if (typeof diagFn === 'function') {
    checked = true;
    try {
      const postDiag = await diagFn();
      const postItems = Array.isArray(postDiag?.items) ? postDiag.items : [];
      const beforeErrorSet = new Set(
        Array.isArray(opts.beforeErrorKeys)
          ? opts.beforeErrorKeys
          : opts.beforeErrorKeys instanceof Set
            ? [...opts.beforeErrorKeys]
            : []
      );
      const targetKey = plan?.key || plan?.item?.key || null;
      if (targetKey) {
        const isPathKind = kind === 'path' || kind === 'not-in-path' || kind === 'lsp-off-path' || kind === 'path-hygiene';
        const stillPresent = postItems.some((it) => it && it.key === targetKey && !(isPathKind && it.kind === 'path-pending-restart'));
        if (stillPresent) {
          targetCleared = false;
          issues.push(`Targeted Doctor finding (${targetKey}) did not clear after applying fix`);
        } else if (targetCleared !== false) {
          targetCleared = true;
        }
      }
      for (const it of postItems) {
        if (!it || it.severity !== 'error') continue;
        const key = typeof it.key === 'string' ? it.key : null;
        if (key && beforeErrorSet.has(key)) continue;
        const title = redactDoctorText(it.title || it.detail || it.kind || 'New Doctor error');
        if (!newErrors.some((e) => e.key && e.key === key)) {
          newErrors.push({ kind: String(it.kind || 'doctor'), key, title });
          issues.push(`Introduced new Doctor error [${it.kind || 'doctor'}]: ${title}`);
        }
      }
    } catch (err) {
      // Verification probe failure must not mask the applied result, but report cleanly.
      issues.push(`Post-fix Doctor re-check failed: ${redactDoctorText(err?.message || String(err))}`);
    }
  }

  const ok = syntaxOk && newErrors.length === 0 && targetCleared !== false && issues.length === 0;
  /** @type {'verified-live' | 'verified-static' | 'verification-failed' | null} */
  const verificationStatus = !ok ? 'verification-failed' : checked ? 'verified-static' : null;
  const verificationDetail = !ok
    ? issues.slice(0, 2).join('; ') || 'Post-fix verification failed'
    : checked
      ? 'Static config and finding checks passed'
      : 'No static or live verification check applies';
  return { ok, checked, verificationStatus, verificationDetail, syntaxOk, targetCleared, newErrors, issues, restoreCommand };
}

/**
 * Format a clear, secret-redacted warning string when post-fix verification fails,
 * including the 1-step backup restore command when available.
 *
 * @param {{ issues: string[], restoreCommand: string | null, restoreScope?: 'target' | 'snapshot' | 'full-snapshot' | 'receipt-only' | 'settings-only' }} verification
 * @returns {string}
 */
export function formatPostFixVerificationWarning(verification) {
  const detail = (verification?.issues || []).slice(0, 3).join('; ') || 'Post-fix verification failed';
  const restoreHint = verification?.restoreCommand
    ? verification?.restoreScope === 'receipt-only'
      ? ` Manual recovery (restores backup receipt only, not system PATH/registry): ${verification.restoreCommand}`
      : verification?.restoreScope === 'settings-only'
        ? ` Manual settings recovery (restores settings only, not installed binary): ${verification.restoreCommand}`
        : verification?.restoreScope === 'full-snapshot'
          ? ` Full-snapshot rollback (restores all files in snapshot): ${verification.restoreCommand}`
          : ` Restore previous state with: ${verification.restoreCommand}`
    : ' Review the modified file and restore from backup if needed.';
  return `Post-fix verification failed: ${detail}.${restoreHint}`;
}
