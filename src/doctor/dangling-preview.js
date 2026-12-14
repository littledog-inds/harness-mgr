// Doctor: structured preview, harness attribution, and remediation guidance for dangling symlinks (#728).

import fs from 'node:fs';
import path from 'node:path';
import {
  isRemoteOrWslUncPath,
  lstatSafe,
} from '../ecosystem/shared.js';
import { isProtectedBackupAuthPath } from '../backup-path-rules.js';
import { sanitizeText } from '../text.js';
import { stripExtendedLocalDrivePrefix } from './dangling-links.js';

const SKILL_SCOPE_HARNESS_PREFIXES = Object.freeze([
  ['hermes', 'hermes'],
  ['claude', 'claude'],
  ['workspace (.claude)', 'claude'],
  ['codex', 'codex'],
  ['antigravity', 'antigravity'],
  ['gemini', 'gemini'],
  ['cursor', 'cursor'],
  ['opencode', 'opencode'],
]);

/** @type {readonly [RegExp, string][]} */
const HARNESS_PATH_PATTERNS = Object.freeze([
  [/(?:^|\/)(?:\.hermes|appdata\/local\/hermes)\/skills(?:\/|$)/, 'hermes'],
  [/(?:^|\/)\.gemini\/antigravity\/skills(?:\/|$)/, 'antigravity'],
  [/(?:^|\/)\.gemini\/skills(?:\/|$)/, 'gemini'],
  [/(?:^|\/)\.claude\/(?:skills|rules)(?:\/|$)/, 'claude'],
  [/(?:^|\/)\.codex\/skills(?:\/|$)/, 'codex'],
  [/(?:^|\/)\.cursor\/skills(?:\/|$)/, 'cursor'],
  [/(?:^|\/)(?:\.config\/)?opencode\/skills(?:\/|$)/, 'opencode'],
]);

/**
 * Return true when a Doctor diagnostic item represents a dangling symlink or symlink loop.
 *
 * @param {any} item
 * @returns {boolean}
 */
export function isDanglingSymlinkFinding(item) {
  if (!item || typeof item !== 'object') return false;
  if (typeof item.key === 'string' && item.key.startsWith('instruction-hygiene:dangling-symlink:')) return true;
  if (item.danglingInstructionLink === true) return true;
  if (item.subtitle === 'broken symlink' || item.subtitle === 'symlink loop') return true;
  return typeof item.title === 'string' && /^dangling (?:skill|rule|instruction) symlink:/i.test(item.title);
}

/**
 * Infer a canonical harness id from a skill scope label or filesystem path.
 *
 * @param {string | null | undefined} scope
 * @param {string | null | undefined} rawPath
 * @returns {string | null}
 */
export function inferSkillHarnessFromScopeOrPath(scope, rawPath) {
  if (typeof scope === 'string' && scope.trim()) {
    const lower = scope.trim().toLowerCase();
    for (const [prefix, harnessId] of SKILL_SCOPE_HARNESS_PREFIXES) {
      if (lower === prefix || lower.startsWith(`${prefix} (`)) return harnessId;
    }
  }
  if (typeof rawPath === 'string' && rawPath.trim()) {
    const normalized = rawPath.trim().replace(/\\/g, '/').toLowerCase();
    for (const [re, harnessId] of HARNESS_PATH_PATTERNS) {
      if (re.test(normalized)) return harnessId;
    }
  }
  return null;
}

/**
 * Fallback harness/scope label for skill/rule findings whose `item.harness` is null.
 *
 * @param {any} item
 * @param {string | null | undefined} rawPath
 * @returns {string}
 */
export function resolveSkillScopeFallbackLabel(item, rawPath) {
  const scope = typeof item?.skillScope === 'string' ? item.skillScope.trim() : '';
  const inferred = inferSkillHarnessFromScopeOrPath(scope, rawPath);
  if (inferred) return inferred;
  if (scope) return scope;
  if (typeof rawPath === 'string' && /(?:^|\/)\.agents\/skills(?:\/|$)/i.test(rawPath.replace(/\\/g, '/'))) {
    return 'Universal (~/.agents)';
  }
  return '';
}

export function isDanglingLoopFinding(item, reason = '') {
  return (
    reason === 'loop' ||
    item?.subtitle === 'symlink loop' ||
    /symlink loop|circular symlink/i.test(String(item?.detail || ''))
  );
}

function describeSymlinkNoun(item, pathLabel) {
  const title = String(item?.title || '');
  if (/skill symlink/i.test(title) || item?.skill || /(?:^|\/)skills\//i.test(String(pathLabel || ''))) {
    return 'skill symlink';
  }
  if (/rule symlink/i.test(title) || /(?:^|\/)\.claude\/rules\//i.test(String(pathLabel || ''))) {
    return 'rule symlink';
  }
  if (/instruction symlink/i.test(title)) {
    return 'instruction symlink';
  }
  return 'symlink';
}

/**
 * Resolve a strictly redacted display string for a dangling symlink's target.
 *
 * @param {any} item
 * @param {string} rawPath
 * @param {{ redactPath: (p: string) => string, redactText: (t: string) => string }} helpers
 * @returns {string}
 */
export function resolveDanglingSymlinkTargetDisplay(item, rawPath, { redactPath, redactText }) {
  const fromItem = typeof item?.symlinkTarget === 'string' ? item.symlinkTarget.trim() : '';
  if (fromItem) {
    const cleaned = stripExtendedLocalDrivePrefix(fromItem);
    if (isRemoteOrWslUncPath(cleaned)) return '[remote path withheld]';
    if (isProtectedBackupAuthPath(cleaned)) return '[protected path]';
    return sanitizeText(redactText(redactPath(cleaned) || cleaned)).replace(/\s+/g, ' ').trim();
  }
  if (!rawPath) return '';
  const st = lstatSafe(rawPath);
  if (!st || !st.isSymbolicLink()) return '';
  let rawTarget = '';
  try {
    rawTarget = fs.readlinkSync(rawPath);
  } catch {
    return '';
  }
  if (typeof rawTarget !== 'string' || !rawTarget.trim()) return '';
  const cleaned = stripExtendedLocalDrivePrefix(rawTarget.trim());
  if (isRemoteOrWslUncPath(cleaned)) return '[remote path withheld]';
  if (isProtectedBackupAuthPath(cleaned)) return '[protected path]';
  let display = cleaned;
  if (!path.isAbsolute(cleaned) && !/^[A-Za-z]:[\\/]/.test(cleaned)) {
    const resolved = path.resolve(path.dirname(rawPath), cleaned);
    if (isRemoteOrWslUncPath(resolved)) return '[remote path withheld]';
    if (isProtectedBackupAuthPath(resolved)) return '[protected path]';
    display = resolved;
  }
  if (display.length > 1 && !/^[A-Za-z]:[\\/]$/.test(display)) {
    display = display.replace(/[\\/]+$/, '');
  }
  return sanitizeText(redactText(redactPath(display) || display)).replace(/\s+/g, ' ').trim();
}

/**
 * Build accurate, link-specific remediation steps for dangling symlink findings.
 *
 * @param {any} item
 * @param {{ pathLabel: string, safeTarget: string, fixTier: string }} ctx
 * @returns {string[]}
 */
export function buildDanglingSymlinkRemediationSteps(item, { pathLabel, safeTarget, fixTier }) {
  const noun = describeSymlinkNoun(item, pathLabel);
  const loop = isDanglingLoopFinding(item);
  const isAuto = !loop && (fixTier === 'safe-auto' || item?.danglingInstructionLink === true);

  if (loop) {
    return [
      `Inspect the circular ${noun} at ${pathLabel}${safeTarget ? ` (cycles via ${safeTarget})` : ''} — because the link loops, it cannot be opened directly.`,
      `Break the cycle by removing the circular symlink at ${pathLabel} (using \`rm\` on macOS/Linux or \`Remove-Item\` in PowerShell) or relinking it to a valid target.`,
      'Re-run `hm doctor` to confirm the symlink loop is resolved.',
    ];
  }

  if (isAuto) {
    return [
      `Review the dangling ${noun} at ${pathLabel}${safeTarget ? ` (points to missing target ${safeTarget})` : ''} — the target no longer exists, so the link cannot be opened.`,
      'Press `[f]` in Doctor (or run `hm doctor --fix instruction-hygiene`) to back up and remove the broken symlink, or recreate/relink the missing target if you still need it.',
      'Re-run `hm doctor` to confirm the dangling symlink finding is cleared.',
    ];
  }

  return [
    `Review the dangling ${noun} at ${pathLabel}${safeTarget ? ` (points to missing target ${safeTarget})` : ''} — the target no longer exists, so the link cannot be opened.`,
    `Remove the broken symlink at ${pathLabel} (using \`rm\` on macOS/Linux or \`Remove-Item\` in PowerShell), or recreate/relink the missing target.`,
    'Re-run `hm doctor` to confirm the dangling symlink finding is cleared.',
  ];
}

/**
 * Build structured, redacted preview body lines for a dangling symlink or symlink loop.
 *
 * @param {any} item
 * @param {{
 *   rawPath: string,
 *   reason: string,
 *   safeDetailLine: string,
 *   redactPath: (p: string) => string,
 *   redactText: (t: string) => string,
 * }} ctx
 * @returns {{ bodyLines: string[], subtitle: string }}
 */
export function buildDanglingSymlinkPreviewBody(item, { rawPath, reason, safeDetailLine, redactPath, redactText }) {
  const loop = isDanglingLoopFinding(item, reason);
  const linkStat = rawPath ? lstatSafe(rawPath) : null;
  const safeTarget = resolveDanglingSymlinkTargetDisplay(item, rawPath, { redactPath, redactText });

  if (reason === 'not-found' && !linkStat) {
    const bodyLines = [
      'Type:     Symbolic link (dangling)',
      ...(safeTarget ? [`Target:   ${safeTarget} (missing)`] : []),
      'Status:   Missing — symlink no longer exists on disk',
      'Note:     This dangling symlink may already have been removed. Re-run `hm doctor` to refresh.',
    ];
    return { bodyLines, subtitle: 'dangling symlink · missing' };
  }

  const targetLine = safeTarget
    ? `${safeTarget} (${loop ? 'cycles' : 'missing'})`
    : loop
      ? '(circular reference)'
      : '(target does not exist)';
  const bodyLines = [
    `Type:     Symbolic link (${loop ? 'circular loop' : 'dangling'})`,
    `Target:   ${targetLine}`,
    `Status:   ${loop ? 'Circular symlink loop — cannot resolve target' : 'Broken symlink — target does not exist'}`,
    'Note:     Broken symlinks cannot be opened until removed or relinked to an existing target.',
    ...(safeDetailLine ? [`Detail:   ${safeDetailLine}`] : []),
  ];
  return {
    bodyLines,
    subtitle: `${loop ? 'symlink loop' : 'dangling symlink'} · metadata (redacted)`,
  };
}
