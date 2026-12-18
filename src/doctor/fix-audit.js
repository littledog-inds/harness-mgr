// Past-fix ledger audit (`hm doctor --audit-fixes`) and retracted/superseded-fix registry (#923).
// Evaluates recorded Doctor fixes in `activity.jsonl` against current rule versions,
// retracted/superseded fix signatures, on-disk SHA-256 digests, and config syntax.
// Zero runtime dependencies; read-only; single-FD O_NOFOLLOW reads; secret-redacted output.

import fs from 'node:fs';
import { openCodeServers } from '../opencode-mcp.js';
import os from 'node:os';
import path from 'node:path';
import { readActivityLog } from '../activity-log.js';
import { listBackupSnapshots } from '../backup.js';
import { JSON_SCHEMA_VERSION } from '../json-contracts.js';
import { c, cErr, getIconMode } from '../ansi.js';
import { cleanSingleLine, CliError } from '../cli/shared.js';
import { dividerLine, resolveCliColumns, wrapIndentedText } from '../cli/layout.js';
import { isQuietMode } from '../cli/plain.js';
import { redactDoctorHomePath, redactDoctorText } from '../doctor-tier3.js';
import { getDoctorRuleVersion, computeFileSha256Safe, isSafeNonAuthTargetPath } from './fix-ledger.js';
import { buildBackupRestoreCommand, inferConfigSyntaxFormat } from './fix-verify.js';
import { createWinMcpNativeRunnerCheck } from './mcp.js';
import { openAndReadNoFollowSingleFd, isRemoteOrWslUncPathLocal } from './helpers.js';
import { MAX_CONFIG_VALIDATION_BYTES } from './constants.js';
import { validateConfigSyntax } from './syntax.js';
import { stripJsoncComments } from '../ecosystem.js';
import { parseTomlStringArray, parseTomlStringValue } from '../ecosystem/shared.js';

const SEMVER_CORE_RE = /^v?(\d+)\.(\d+)\.(\d+)/;

/**
 * Compare two semver core strings (`major.minor.patch`). Returns -1, 0, 1, or null if unparseable.
 *
 * @param {string | null | undefined} a
 * @param {string | null | undefined} b
 * @returns {-1 | 0 | 1 | null}
 */
export function compareSemverSimple(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return null;
  const ma = SEMVER_CORE_RE.exec(a.trim());
  const mb = SEMVER_CORE_RE.exec(b.trim());
  if (!ma || !mb) return null;
  for (let i = 1; i <= 3; i++) {
    const na = Number(ma[i]);
    const nb = Number(mb[i]);
    if (na !== nb) return na < nb ? -1 : 1;
  }
  return 0;
}

function parseJsonOrJsoncSafe(text, filePath) {
  try {
    const clean = String(text || '').replace(/^\uFEFF/, '');
    if (String(filePath || '').toLowerCase().endsWith('.jsonc') || path.basename(String(filePath || '')).toLowerCase() === 'opencode.json') {
      const stripped = stripJsoncComments(clean);
      if (!stripped.ok) return null;
      return JSON.parse(stripped.text);
    }
    return JSON.parse(clean);
  } catch {
    return null;
  }
}

function containsTomlCmdWrapForUvx(text) {
  const lines = String(text || '').split(/\r?\n/);
  let inServer = false;
  let cmd = null;
  let args = null;

  const checkCurrent = () => {
    if (!inServer || !cmd || !Array.isArray(args)) return false;
    const c0 = cmd.trim().toLowerCase();
    const a0 = String(args[0] || '').trim().toLowerCase();
    const a1 = String(args[1] || '').trim().toLowerCase();
    return (c0 === 'cmd' || c0 === 'cmd.exe') && a0 === '/c' && (a1 === 'uvx' || a1 === 'uvx.exe');
  };

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[')) {
      if (checkCurrent()) return true;
      inServer = /^\[mcp_servers\.(?:[^\].\s"]+|"[^"]+")\]\s*(?:#.*)?$/i.test(line);
      cmd = null;
      args = null;
      continue;
    }
    if (!inServer) continue;
    const cmdM = /^command\s*=\s*(.+)$/.exec(line);
    if (cmdM) {
      const val = parseTomlStringValue(cmdM[1]);
      if (val !== null) cmd = val;
      continue;
    }
    const argsM = /^args\s*=\s*\[/.exec(line);
    if (argsM) {
      const openCol = rawLine.indexOf('[');
      if (openCol !== -1) {
        const parsed = parseTomlStringArray(lines, i, openCol + 1);
        if (parsed.ok) args = parsed.items;
        i = parsed.endLineIdx;
      }
    }
  }
  return checkCurrent();
}

function containsCmdWrapForUvx(text, targetPath) {
  if (typeof text !== 'string' || !text) return false;
  const lowerPath = String(targetPath || '').toLowerCase();
  if (lowerPath.endsWith('.toml')) {
    return containsTomlCmdWrapForUvx(text);
  }
  const parsed = parseJsonOrJsoncSafe(text, targetPath);
  if (!parsed || typeof parsed !== 'object') return false;
  const checkServerMap = (obj) => {
    if (!obj || typeof obj !== 'object') return false;
    for (const val of Object.values(obj)) {
      if (!val || typeof val !== 'object') continue;
      if (Array.isArray(val.command)) {
        const c0 = String(val.command[0] || '').trim().toLowerCase();
        const c1 = String(val.command[1] || '').trim().toLowerCase();
        const c2 = String(val.command[2] || '').trim().toLowerCase();
        if ((c0 === 'cmd' || c0 === 'cmd.exe') && c1 === '/c' && (c2 === 'uvx' || c2 === 'uvx.exe')) return true;
      } else if (typeof val.command === 'string' && Array.isArray(val.args)) {
        const c0 = val.command.trim().toLowerCase();
        const a0 = String(val.args[0] || '').trim().toLowerCase();
        const a1 = String(val.args[1] || '').trim().toLowerCase();
        if ((c0 === 'cmd' || c0 === 'cmd.exe') && a0 === '/c' && (a1 === 'uvx' || a1 === 'uvx.exe')) return true;
      }
    }
    return false;
  };
  return checkServerMap(parsed.mcpServers) || checkServerMap(openCodeServers(parsed.mcp));
}

function collectHookTimeoutValues(text, targetPath, eventNameFilter = null) {
  const parsed = parseJsonOrJsoncSafe(text, targetPath);
  if (!parsed || typeof parsed !== 'object') return [];
  const hooksMap = parsed.hooks && typeof parsed.hooks === 'object' ? parsed.hooks : null;
  if (!hooksMap) return [];
  const out = [];
  for (const [eventName, entries] of Object.entries(hooksMap)) {
    if (eventNameFilter && eventName.toLowerCase() !== eventNameFilter.toLowerCase()) continue;
    const list = Array.isArray(entries) ? entries : [entries];
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue;
      if (typeof entry.timeout === 'number') out.push(entry.timeout);
      if (Array.isArray(entry.hooks)) {
        for (const h of entry.hooks) {
          if (h && typeof h === 'object' && typeof h.timeout === 'number') out.push(h.timeout);
        }
      }
    }
  }
  return out;
}

/**
 * Declarative registry of retracted or superseded Doctor fixes (#906, #911-#921).
 * Each entry matches historical ledger records (and optionally confirms the superseded pattern
 * on disk) so `hm doctor --audit-fixes` can flag affected configs and offer 1-step rollback
 * or clean re-remediation.
 */
export const SUPERSEDED_DOCTOR_FIXES = Object.freeze([
  Object.freeze({
    id: 'superseded:mcp-windows-native-uvx-cmd-wrap',
    issueRef: '#906',
    ruleIds: Object.freeze(['mcp-windows']),
    fixActions: Object.freeze(['wrap-cmd-c', 'mcp-windows']),
    affectedRuleVersions: Object.freeze(['1']),
    maxAffectedHmVersion: '2.16.0',
    title: 'Native uvx.exe wrapped in cmd /c by older Doctor mcp-windows fixer',
    reason:
      'Older hm versions wrapped bare "uvx" in "cmd" + ["/c", "uvx", ...] even when uvx resolves to a native uvx.exe executable that harnesses can spawn directly.',
    detectInContent: (text, ctx) => {
      if (!containsCmdWrapForUvx(text, ctx.targetPath)) return false;
      if (typeof ctx.isNativeRunner === 'function') return ctx.isNativeRunner('uvx');
      return true;
    },
    remediationCommand: 'hm doctor --fix mcp-windows --dry-run',
    remediationGuidance:
      'Restore the pre-fix backup snapshot or unwrap `"cmd"` + `["/c", "uvx", ...]` back to `"command": "uvx"` (with the original args), then re-run `hm doctor`.',
  }),
  Object.freeze({
    id: 'superseded:hook-session-end-timeout-1s',
    issueRef: '#921',
    ruleIds: Object.freeze(['hook-hygiene', 'hook-hygiene:missing-timeout-claude', 'hook-hygiene:missing-timeout']),
    fixActions: Object.freeze(['set-hook-timeout', 'hook-hygiene']),
    affectedRuleVersions: Object.freeze(['1']),
    maxAffectedHmVersion: '2.16.0',
    title: 'SessionEnd hook forced to "timeout": 1 by older Doctor hook-hygiene fixer',
    reason:
      'Older hm versions wrote "timeout": 1 on Claude SessionEnd hooks, tightening below Claude Code\'s built-in 1.5s default; current rules use a safe 2s floor.',
    detectInContent: (text, ctx) => collectHookTimeoutValues(text, ctx.targetPath, 'SessionEnd').includes(1),
    remediationCommand: 'hm doctor --fix hook-hygiene --dry-run',
    remediationGuidance:
      'Restore the pre-fix backup snapshot or raise the SessionEnd hook `"timeout"` from `1` to `2` (or remove the explicit timeout), then re-run `hm doctor`.',
  }),
  Object.freeze({
    id: 'superseded:hook-hygiene-30s-clamp',
    issueRef: '#921',
    ruleIds: Object.freeze(['hook-hygiene', 'hook-hygiene:missing-timeout-claude', 'hook-hygiene:missing-timeout']),
    fixActions: Object.freeze(['set-hook-timeout', 'hook-hygiene']),
    affectedRuleVersions: Object.freeze(['1']),
    maxAffectedHmVersion: '2.16.0',
    title: 'Synchronous hook clamped to 30s timeout by older Doctor hook-hygiene fixer',
    reason:
      'Older hm versions clamped normal hooks to 30s (below Claude Code\'s 600s and Gemini CLI\'s 60s defaults); current rules only auto-fix slow/network runner hooks using a 60s bound.',
    detectInContent: (text, ctx) => {
      const vals = collectHookTimeoutValues(text, ctx.targetPath, null);
      return vals.includes(30) || vals.includes(30000);
    },
    remediationCommand: 'hm doctor --fix hook-hygiene --dry-run',
    remediationGuidance:
      'Restore the pre-fix backup snapshot or adjust `"timeout"` to `60` (60000ms for Gemini) or remove the unnecessary explicit timeout.',
  }),
  Object.freeze({
    id: 'superseded:cache-bloat-live-log-prune',
    issueRef: '#913',
    ruleIds: Object.freeze(['cache-bloat']),
    fixActions: Object.freeze(['prune-cache', 'cache-bloat']),
    affectedRuleVersions: Object.freeze(['1']),
    maxAffectedHmVersion: '2.16.0',
    title: 'Unconfirmed Tier 1 prune of live log or retention-managed cache directory',
    reason:
      'Older hm versions pruned log directories or retention-managed state dirs under unconfirmed safe-auto without the 24-hour recency guard.',
    detectInContent: null,
    matchesTargetPath: (targetPath) => {
      const norm = String(targetPath || '').replace(/\\/g, '/').toLowerCase();
      return (
        /(?:^|\/)logs?$/.test(norm) ||
        norm.includes('/.claude/debug') ||
        norm.includes('/.claude/file-history') ||
        norm.includes('/.gemini/tmp')
      );
    },
    remediationCommand: 'hm doctor --fix cache-bloat --dry-run',
    remediationGuidance:
      'If recent logs were needed, restore from backup; current hm requires confirmation for log directories and preserves files modified within 24 hours.',
  }),
]);

function expandRecordedTargetPath(rawPath, homeDir) {
  if (typeof rawPath !== 'string') return { expandedPath: null, anchorDir: null };
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed === '[REDACTED_PATH]' || trimmed === '[PATH_TOO_LONG]' || trimmed.includes('[REDACTED') || trimmed.includes('\0')) {
    return { expandedPath: null, anchorDir: null };
  }
  if (isRemoteOrWslUncPathLocal(trimmed)) return { expandedPath: null, anchorDir: null };
  const home = path.resolve(homeDir || os.homedir());
  if (trimmed === '~') return { expandedPath: home, anchorDir: home };
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return { expandedPath: path.join(home, trimmed.slice(2)), anchorDir: home };
  }
  if (path.isAbsolute(trimmed)) return { expandedPath: path.resolve(trimmed), anchorDir: null };
  return { expandedPath: null, anchorDir: null };
}

function entryMatchesSupersededMetadata(entry, rule) {
  const ruleId = String(entry.ruleId || '').trim();
  const baseKind = ruleId.split(':')[0];
  const ruleMatch = rule.ruleIds.includes(ruleId) || (baseKind && rule.ruleIds.includes(baseKind));
  if (!ruleMatch) return false;

  if (Array.isArray(rule.fixActions) && rule.fixActions.length > 0 && entry.fixAction) {
    if (!rule.fixActions.includes(entry.fixAction)) return false;
  }
  if (typeof rule.matchesTargetPath === 'function') {
    if (!rule.matchesTargetPath(entry.targetPath || '')) return false;
  }

  // Recorded `ruleVersion` takes precedence over `hmVersion` so a v2 fix applied by a pre-release build is never flagged as retracted v1.
  if (entry.ruleVersion) {
    return Array.isArray(rule.affectedRuleVersions) && rule.affectedRuleVersions.includes(String(entry.ruleVersion));
  }
  if (entry.hmVersion && rule.maxAffectedHmVersion) {
    return compareSemverSimple(entry.hmVersion, rule.maxAffectedHmVersion) === -1;
  }
  return typeof rule.detectInContent === 'function';
}

function buildAuditFinding(base, patch) {
  return {
    ...base,
    supersededBy: null,
    issueRef: null,
    restoreCommand: null,
    remediationCommand: null,
    remediationGuidance: null,
    ...patch,
  };
}

function inspectAuditTargetFile(expandedPath, anchorDir = null) {
  if (!expandedPath) {
    return { currentText: null, currentSha256: null, fileReadable: false, fileMissing: false, unsafePath: false };
  }
  if (!isSafeNonAuthTargetPath(expandedPath, { anchorDir })) {
    const readCheck = openAndReadNoFollowSingleFd(expandedPath, 1);
    const missing = readCheck.status === 'skip';
    return { currentText: null, currentSha256: null, fileReadable: false, fileMissing: missing, unsafePath: !missing };
  }
  const currentSha256 = computeFileSha256Safe(expandedPath, { anchorDir });
  const readRes = openAndReadNoFollowSingleFd(expandedPath, MAX_CONFIG_VALIDATION_BYTES);
  if (readRes.status === 'ok') {
    return { currentText: readRes.text, currentSha256, fileReadable: true, fileMissing: false, unsafePath: false };
  }
  return { currentText: null, currentSha256, fileReadable: false, fileMissing: readRes.status === 'skip', unsafePath: false };
}

function inspectAuthPermsMetadataOnly(expandedPath, anchorDir, platform) {
  if (!expandedPath) return { status: 'redacted' };
  if (platform === 'win32') return { status: 'not-applicable' };
  if (anchorDir && !isSafeNonAuthTargetPath(expandedPath, { anchorDir }) && !expandedPath.endsWith('auth.json')) {
    // Allow checking mode bits on non-escaped paths; refuse escaping anchorDir
    const rel = path.relative(path.resolve(anchorDir), path.resolve(expandedPath));
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return { status: 'unsafe' };
  }
  const C = fs.constants;
  const noFollow = typeof C.O_NOFOLLOW === 'number' ? C.O_NOFOLLOW : 0;
  const nonBlock = typeof C.O_NONBLOCK === 'number' ? C.O_NONBLOCK : 0;
  let fd;
  try {
    fd = fs.openSync(expandedPath, (C.O_RDONLY ?? 0) | noFollow | nonBlock);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { status: 'unsafe' };
    const modeBits = Number(st.mode) & 0o777;
    return { status: (modeBits & 0o077) === 0 ? 'ok' : 'wide', modeOctal: modeBits.toString(8).padStart(3, '0') };
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return { status: 'missing' };
    return { status: 'unreadable' };
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore close error */ }
    }
  }
}

function matchSupersededRule(entry, expandedPath, fileInfo, ctx) {
  let matchedSuperseded = null;
  let revertedSuperseded = false;
  for (const rule of ctx.registry) {
    if (!entryMatchesSupersededMetadata(entry, rule)) continue;
    if (typeof rule.detectInContent === 'function') {
      if (fileInfo.fileReadable && fileInfo.currentText !== null) {
        const stillAffected = rule.detectInContent(fileInfo.currentText, {
          targetPath: expandedPath || entry.targetPath || '',
          platform: ctx.platform,
          isNativeRunner: ctx.isNativeRunner,
        });
        if (stillAffected) {
          matchedSuperseded = rule;
          break;
        }
        if (entry.beforeSha256 && fileInfo.currentSha256 && fileInfo.currentSha256 === entry.beforeSha256) {
          revertedSuperseded = true;
        }
      }
      // Do NOT mark content-dependent rules superseded when the target file is missing/unreadable; let drift reporting handle it.
      continue;
    }
    matchedSuperseded = rule;
    break;
  }
  return { matchedSuperseded, revertedSuperseded };
}

function evaluateOneFixEntry(entry, ctx) {
  const ruleId = String(entry.ruleId || entry.targets?.[0] || 'doctor').trim();
  const currentRuleVersion = getDoctorRuleVersion(ruleId);
  const recordedRuleVersion = entry.ruleVersion ? String(entry.ruleVersion) : null;
  const fixAction = entry.fixAction ? String(entry.fixAction) : null;
  const backupId = entry.backupId ? String(entry.backupId) : null;
  const backupAvailable = Boolean(backupId && ctx.availableBackups.has(backupId));
  const restoreCommand = backupId ? buildBackupRestoreCommand(backupId) : null;
  const { expandedPath, anchorDir } = expandRecordedTargetPath(entry.targetPath, ctx.homeDir);
  const safeDisplayPath = entry.targetPath
    ? redactDoctorHomePath(expandedPath || entry.targetPath, { homeDir: ctx.homeDir })
    : null;

  // Special metadata-only path for `auth-perms`: NEVER read or hash credential/config bytes.
  if (ruleId === 'auth-perms') {
    const authBase = {
      timestamp: entry.timestamp, source: entry.source || 'cli', ruleId,
      ruleVersion: recordedRuleVersion, currentRuleVersion, fixAction,
      targetPath: safeDisplayPath, hmVersion: entry.hmVersion || null,
      backupId, backupAvailable, beforeSha256: null, afterSha256: null, currentSha256: null,
    };
    const perm = inspectAuthPermsMetadataOnly(expandedPath, anchorDir, ctx.platform);
    if (perm.status === 'wide') {
      return buildAuditFinding(authBase, {
        status: /** @type {'drifted'} */ ('drifted'),
        reason: `Permissions widened to ${perm.modeOctal} (expected owner-only 0600)`,
        remediationCommand: 'hm doctor --fix auth-perms',
        remediationGuidance: 'Re-run `hm doctor --fix auth-perms` to tighten permissions back to 0600.',
      });
    }
    if (perm.status === 'missing' || perm.status === 'unsafe' || perm.status === 'unreadable') {
      return buildAuditFinding(authBase, {
        status: /** @type {'drifted'} */ ('drifted'),
        reason: `Cannot verify permissions on target (${perm.status})`,
        remediationCommand: 'hm doctor',
        remediationGuidance: 'Re-run `hm doctor` to inspect current permission status.',
      });
    }
    return buildAuditFinding(authBase, {
      status: /** @type {'ok'} */ ('ok'),
      reason:
        perm.status === 'redacted'
          ? 'Protected credential path is redacted; run `hm doctor` to re-verify live permissions.'
          : 'Permissions remain owner-only (0600).',
    });
  }

  const fileInfo = inspectAuditTargetFile(expandedPath, anchorDir);
  const base = {
    timestamp: entry.timestamp,
    source: entry.source || 'cli',
    ruleId,
    ruleVersion: recordedRuleVersion,
    currentRuleVersion,
    fixAction,
    targetPath: safeDisplayPath,
    hmVersion: entry.hmVersion || null,
    backupId,
    backupAvailable,
    beforeSha256: entry.beforeSha256 || null,
    afterSha256: entry.afterSha256 || null,
    currentSha256: fileInfo.currentSha256,
  };

  // 0. Exact rollback check BEFORE file-wide superseded signatures
  if (
    entry.beforeSha256 &&
    entry.afterSha256 &&
    entry.beforeSha256 !== entry.afterSha256 &&
    fileInfo.currentSha256 &&
    fileInfo.currentSha256 === entry.beforeSha256
  ) {
    return buildAuditFinding(base, {
      status: /** @type {'ok'} */ ('ok'),
      reason: 'Target matches recorded pre-fix digest (fix has already been rolled back).',
    });
  }

  // 1. Check declarative retracted / superseded-fix registry
  const { matchedSuperseded, revertedSuperseded } = matchSupersededRule(entry, expandedPath, fileInfo, ctx);
  if (matchedSuperseded) {
    return buildAuditFinding(base, {
      status: /** @type {'superseded'} */ ('superseded'),
      supersededBy: matchedSuperseded.id,
      issueRef: matchedSuperseded.issueRef || null,
      reason: redactDoctorText(matchedSuperseded.reason),
      restoreCommand: backupAvailable ? restoreCommand : null,
      remediationCommand: matchedSuperseded.remediationCommand || `hm doctor --fix ${ruleId.split(':')[0]} --dry-run`,
      remediationGuidance: redactDoctorText(
        backupAvailable && restoreCommand
          ? `Run \`${restoreCommand}\` for 1-step rollback, or: ${matchedSuperseded.remediationGuidance}`
          : matchedSuperseded.remediationGuidance
      ),
    });
  }

  // 2. Check structured syntax validity on disk (broken syntax after fix -> drifted)
  if (expandedPath && fileInfo.fileReadable) {
    const fmt = inferConfigSyntaxFormat(expandedPath);
    if (fmt) {
      const syn = validateConfigSyntax({
        files: [{ filePath: expandedPath, format: fmt, harness: 'unknown', scope: 'global' }],
      })[0];
      if (syn && syn.valid === false) {
        return buildAuditFinding(base, {
          status: /** @type {'drifted'} */ ('drifted'),
          reason: `Target file currently fails ${fmt.toUpperCase()} syntax validation: ${syn.errorMessage || 'invalid syntax'}`,
          restoreCommand: backupAvailable ? restoreCommand : null,
          remediationCommand: 'hm doctor',
          remediationGuidance:
            backupAvailable && restoreCommand
              ? `Restore the pre-fix snapshot with \`${restoreCommand}\` or fix the syntax error and re-run \`hm doctor\`.`
              : 'Fix the syntax error in the target file and re-run `hm doctor`.',
        });
      }
    }
  }

  // 3. Check on-disk digest drift or rule-version drift
  const driftReasons = [];
  if (entry.afterSha256) {
    if (!expandedPath) {
      driftReasons.push('Target path is unavailable or redacted; cannot verify recorded afterSha256 on disk');
    } else if (fileInfo.unsafePath) {
      driftReasons.push('Target path traverses a symlinked ancestor or points to a protected file; cannot verify afterSha256');
    } else if (fileInfo.fileMissing) {
      driftReasons.push('Target file recorded by the fix no longer exists on disk');
    } else if (!fileInfo.currentSha256) {
      driftReasons.push('Target file could not be hashed to verify afterSha256 (oversized, symlinked, or unreadable)');
    } else if (fileInfo.currentSha256 !== entry.afterSha256) {
      if (revertedSuperseded) {
        return buildAuditFinding(base, {
          status: /** @type {'ok'} */ ('ok'),
          reason: 'Previously superseded fix has already been reverted to its pre-fix content.',
        });
      }
      driftReasons.push('Target file content changed since Doctor applied the fix (SHA-256 differs from afterSha256)');
    }
  }
  if (recordedRuleVersion && recordedRuleVersion !== currentRuleVersion) {
    driftReasons.push(`Applied under rule v${recordedRuleVersion}; current rule is v${currentRuleVersion}`);
  }
  if (driftReasons.length > 0) {
    return buildAuditFinding(base, {
      status: /** @type {'drifted'} */ ('drifted'),
      reason: driftReasons.join('; '),
      restoreCommand: backupAvailable ? restoreCommand : null,
      remediationCommand: `hm doctor --fix ${ruleId.split(':')[0]} --dry-run`,
      remediationGuidance:
        backupAvailable && restoreCommand
          ? `Re-run \`hm doctor\` to confirm current status, or restore the pre-fix snapshot with \`${restoreCommand}\`.`
          : 'Re-run `hm doctor` to verify the current state of this target against the updated rule.',
    });
  }

  return buildAuditFinding(base, {
    status: /** @type {'ok'} */ ('ok'),
    reason: 'Matches current rule definition and recorded post-fix state.',
    restoreCommand: backupAvailable ? restoreCommand : null,
  });
}

/**
 * Audit all recorded Doctor fixes in `activity.jsonl` against current rule definitions
 * and the declarative retracted/superseded-fix registry.
 *
 * @param {{
 *   configDir?: string,
 *   homeDir?: string,
 *   backupDir?: string,
 *   platform?: string,
 *   entries?: any[],
 *   availableBackupIds?: Iterable<string>,
 *   registry?: ReadonlyArray<any>,
 *   isNativeRunner?: (runnerName: string) => boolean,
 *   env?: Record<string, string | undefined>,
 * }} [opts]
 */
export function auditPastDoctorFixes(opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const homeDir = path.resolve(opts.homeDir || os.homedir());
  const registry = Array.isArray(opts.registry) ? opts.registry : SUPERSEDED_DOCTOR_FIXES;

  let rawEntries = [];
  /** @type {string | null} */
  let readError = null;
  if (Array.isArray(opts.entries)) {
    rawEntries = opts.entries;
  } else {
    const readRes = readActivityLog(opts.configDir ? { configDir: opts.configDir } : {});
    if (!readRes.ok) {
      readError = `Unable to read activity.jsonl (${readRes.reason || readRes.code || 'read-failed'})`;
    } else {
      rawEntries = Array.isArray(readRes.entries) ? readRes.entries : [];
    }
  }

  if (readError) {
    return {
      schemaVersion: JSON_SCHEMA_VERSION,
      mode: /** @type {'audit-fixes'} */ ('audit-fixes'),
      ok: false,
      error: redactDoctorText(readError),
      summary: { total: 0, ok: 0, drifted: 0, superseded: 0, restorable: 0 },
      findings: [],
      retractedRegistryCount: registry.length,
    };
  }

  const fixEntries = rawEntries.filter((e) => e && typeof e === 'object' && (e.ruleId || e.fixAction)).reverse();

  /** @type {Set<string>} */
  const availableBackups = new Set();
  if (opts.availableBackupIds) {
    for (const id of opts.availableBackupIds) {
      if (typeof id === 'string' && id.trim()) availableBackups.add(id.trim());
    }
  } else {
    try {
      const snapsRes = listBackupSnapshots(
        opts.backupDir || opts.configDir
          ? { ...(opts.backupDir ? { backupDir: opts.backupDir } : {}), ...(opts.configDir ? { configDir: opts.configDir } : {}) }
          : {}
      );
      const snapList = Array.isArray(snapsRes)
        ? snapsRes
        : snapsRes?.ok && Array.isArray(snapsRes.snapshots)
          ? snapsRes.snapshots
          : [];
      for (const s of snapList) {
        if (typeof s?.id === 'string' && s.id.trim()) availableBackups.add(s.id.trim());
      }
    } catch {
      // Missing or unreadable backup store simply means no snapshots are marked restorable.
    }
  }

  const isNativeRunner =
    typeof opts.isNativeRunner === 'function'
      ? opts.isNativeRunner
      : platform === 'win32'
        ? createWinMcpNativeRunnerCheck({ env: opts.env }, { implicitHostLookup: true })
        : () => true;

  const ctx = { homeDir, platform, availableBackups, registry, isNativeRunner };
  const findings = fixEntries.map((entry) => evaluateOneFixEntry(entry, ctx));

  let okCount = 0;
  let driftedCount = 0;
  let supersededCount = 0;
  let restorableCount = 0;
  for (const f of findings) {
    if (f.status === 'ok') okCount++;
    else if (f.status === 'drifted') driftedCount++;
    else if (f.status === 'superseded') supersededCount++;
    if (f.status !== 'ok' && f.backupAvailable && f.restoreCommand) restorableCount++;
  }

  return {
    schemaVersion: JSON_SCHEMA_VERSION,
    mode: /** @type {'audit-fixes'} */ ('audit-fixes'),
    ok: supersededCount === 0,
    summary: {
      total: findings.length,
      ok: okCount,
      drifted: driftedCount,
      superseded: supersededCount,
      restorable: restorableCount,
    },
    findings,
    retractedRegistryCount: registry.length,
  };
}

/**
 * Format `auditPastDoctorFixes()` output for human-readable CLI printing.
 *
 * @param {ReturnType<typeof auditPastDoctorFixes>} audit
 * @param {{ cols?: number }} [opts]
 * @returns {string}
 */
export function formatDoctorFixAuditText(audit, opts = {}) {
  const cols = opts.cols || resolveCliColumns();
  const dash = getIconMode() === 'ascii' ? '--' : '—';
  const lines = [];
  lines.push('');
  lines.push(c.bold(c.cyan(`Harness Doctor ${dash} Past-Fix Audit`)));
  lines.push(c.gray(dividerLine(cols)));
  lines.push('');

  if (audit.error) {
    lines.push(...wrapIndentedText(cleanSingleLine(audit.error), cols, { indent: 2, continuationIndent: 4, prefix: `${c.bold(c.red('[ERROR]'))} ` }));
    lines.push('');
    return lines.join('\n');
  }

  const s = audit.summary;
  if (s.total === 0) {
    lines.push(c.gray('  No structured Doctor fixes recorded in activity.jsonl yet.'));
    lines.push(c.gray(`  Checked against ${audit.retractedRegistryCount} retracted/superseded-fix registry rule(s).`));
    lines.push('');
    return lines.join('\n');
  }

  for (const f of audit.findings) {
    const badge =
      f.status === 'superseded'
        ? c.bold(c.red('[SUPERSEDED]'))
        : f.status === 'drifted'
          ? c.bold(c.yellow('[DRIFTED]   '))
          : c.bold(c.green('[OK]        '));
    const verText = f.ruleVersion ? `v${f.ruleVersion} -> v${f.currentRuleVersion}` : `v${f.currentRuleVersion}`;
    const header = `${cleanSingleLine(f.ruleId)} (${verText})${f.fixAction ? ` · ${cleanSingleLine(f.fixAction)}` : ''}`;
    lines.push(...wrapIndentedText(header, cols, { indent: 2, continuationIndent: 16, prefix: `${badge} ` }));
    if (f.targetPath) {
      lines.push(...wrapIndentedText(cleanSingleLine(f.targetPath), cols, { indent: 16, continuationIndent: 18, prefix: 'Target:  ', style: c.gray }));
    }
    lines.push(...wrapIndentedText(cleanSingleLine(f.reason), cols, { indent: 16, continuationIndent: 18, prefix: 'Status:  ' }));
    if (f.restoreCommand) {
      lines.push(
        ...wrapIndentedText(cleanSingleLine(f.restoreCommand), cols, {
          indent: 16,
          continuationIndent: 18,
          prefix: 'Restore: ',
          style: c.cyan,
        })
      );
    }
    if (f.remediationGuidance) {
      lines.push(
        ...wrapIndentedText(cleanSingleLine(f.remediationGuidance), cols, {
          indent: 16,
          continuationIndent: 18,
          prefix: 'Action:  ',
          style: c.gray,
        })
      );
    }
    lines.push('');
  }

  const summaryText = `${s.total} recorded fix(es): ${s.ok} ok, ${s.drifted} drifted, ${s.superseded} superseded${s.restorable > 0 ? ` (${s.restorable} restorable via backup)` : ''}`;
  lines.push(...wrapIndentedText(summaryText, cols, { indent: 2, continuationIndent: 4, prefix: `${c.bold('Summary:')} ` }));
  lines.push('');
  return lines.join('\n');
}

/**
 * CLI handler for `hm doctor --audit-fixes [--json|--format text|json] [--ci] [--strict]`.
 *
 * @param {any} ctx
 * @param {{ effectiveFormat: string, isCiMode: boolean, isStrictMode: boolean, configDir?: string, homeDir?: string, backupDir?: string }} opts
 */
export function runDoctorAuditFixesCli(ctx, { effectiveFormat, isCiMode, isStrictMode, configDir, homeDir, backupDir }) {
  const flags = ctx?.flags || new Set();
  const positional = Array.isArray(ctx?.positional) ? ctx.positional : [];
  const conflicts = ['--fix', '--project', '--report', '--bug-report', '--live', '--allow-workspace-mcp'].filter((f) => flags.has(f));
  if (conflicts.length > 0 || positional.length > 0 || effectiveFormat === 'github') {
    throw new CliError(
      '`hm doctor --audit-fixes` cannot be combined with `--fix`, `--project`, `--report`, `--bug-report`, `--live`, `--format github`, or a positional argument.',
      { exitCode: 2, code: 'CONFLICTING_OPTIONS', hint: 'Run `hm doctor --audit-fixes [--json] [--ci] [--strict]`.' }
    );
  }
  const quiet = isQuietMode(ctx);
  const audit = auditPastDoctorFixes({
    ...(configDir ? { configDir } : {}),
    ...(homeDir ? { homeDir } : {}),
    ...(backupDir ? { backupDir } : {}),
  });

  if (effectiveFormat === 'json') {
    console.log(JSON.stringify(audit, null, 2));
  } else if (audit.error) {
    console.error(cErr.red(`[ERROR] ${cleanSingleLine(audit.error)}`));
  } else if (quiet) {
    const failing = audit.findings.filter((f) =>
      isStrictMode ? f.status === 'superseded' || f.status === 'drifted' : f.status === 'superseded'
    );
    for (const f of failing) {
      console.error(cErr.red(`[${f.status.toUpperCase()}] ${cleanSingleLine(f.ruleId)}: ${cleanSingleLine(f.reason)}`));
    }
  } else {
    console.log(formatDoctorFixAuditText(audit));
  }

  if (audit.error) {
    process.exitCode = 1;
  } else if (isCiMode || isStrictMode) {
    const hasFailure = isStrictMode
      ? audit.summary.superseded > 0 || audit.summary.drifted > 0
      : audit.summary.superseded > 0;
    process.exitCode = hasFailure ? 1 : 0;
  }
  return audit;
}
