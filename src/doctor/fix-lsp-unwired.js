// Doctor Tier 2 planner helper for `lsp-unwired` (#631, #911).
// Computes concrete `targetPath`, redacted unified before/after diffs (`diffText`/`diffLines`),
// and `previewLines`, and downgrades unsupported Windows script shims to `manual-guided`.

import os from 'node:os';
import path from 'node:path';
import { buildWindowsShimRemediationSteps, isLspUnwiredManualOnly } from './lsp-unwired.js';

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Redact `home` in config text (raw, forward-slash, and JSON-escaped backslash forms) before diffing
 * so diffs of files like `~/.claude/settings.json` never leak a personal username.
 *
 * @param {string} text
 * @param {string} home
 * @returns {string}
 */
function redactHomeInConfigText(text, home) {
  let out = String(text ?? '');
  if (!home) return out;
  const variants = [...new Set([
    home.replace(/\\/g, '\\\\'),
    home,
    home.replace(/\\/g, '/'),
  ])].filter(Boolean).sort((a, b) => b.length - a.length);
  for (const v of variants) {
    out = out.replace(new RegExp(`${escapeRe(v)}(?=$|[\\\\/"'])`, 'g'), '~');
  }
  return out;
}

/**
 * Build a combined redacted unified diff across all files in an `lsp-unwired` plan.
 *
 * @param {Array<{ absPath: string, beforeContent?: string, content: string }>} files
 * @param {string} home
 * @param {{ buildRedactedUnifiedDiff: Function, tildePath: (p: string, h: string) => string }} deps
 */
function buildLspUnwiredDiff(files, home, { buildRedactedUnifiedDiff, tildePath }) {
  const maxTotalLines = 80;
  const perFileMax = files.length > 1 ? Math.max(20, Math.floor(maxTotalLines / files.length)) : maxTotalLines;
  /** @type {string[]} */
  const combined = [];
  let truncatedLines = 0;
  let omittedFiles = 0;
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (combined.length >= maxTotalLines) {
      omittedFiles = files.length - i;
      break;
    }
    const rel = tildePath(f.absPath, home);
    const beforeSafe = redactHomeInConfigText(f.beforeContent || '', home);
    const afterSafe = redactHomeInConfigText(f.content || '', home);
    const res = buildRedactedUnifiedDiff(beforeSafe, afterSafe, { filePath: f.absPath, maxLines: perFileMax });
    const lines = Array.isArray(res?.diffLines) ? res.diffLines : [];
    if (lines.length === 0) continue;
    if (files.length > 1) combined.push(`=== ${rel} ===`);
    for (let j = 0; j < lines.length; j++) {
      if (combined.length >= maxTotalLines) {
        truncatedLines += lines.length - j;
        break;
      }
      combined.push(lines[j]);
    }
  }
  if (truncatedLines > 0 || omittedFiles > 0) {
    const parts = [];
    if (truncatedLines > 0) parts.push(`${truncatedLines} more diff line(s)`);
    if (omittedFiles > 0) parts.push(`${omittedFiles} more file(s)`);
    combined.push(`... (diff truncated: ${parts.join(', ')})`);
  }
  return {
    diffLines: combined,
    diffText: combined.join('\n'),
  };
}

/**
 * Plan wiring an `lsp-unwired` Doctor diagnostic item without mutating disk.
 *
 * @param {any} item
 * @param {any} opts
 * @param {{ lspInstall: any, buildRedactedUnifiedDiff: Function, FIX_TIERS: Record<string, string>, harnessIds: string[] }} deps
 */
export function planLspUnwiredFixImpl(item, opts, deps) {
  const { lspInstall, buildRedactedUnifiedDiff, FIX_TIERS, harnessIds } = deps;
  const lsp = item?.lsp || {};
  const platform = opts.platform || process.platform;
  const home = path.resolve(opts.homeDir || os.homedir());
  const base = {
    kind: 'lsp-unwired',
    key: item?.key || `lsp-unwired:${lsp.id}`,
    title: item?.title || 'Wire LSP into harnesses',
    fixTier: FIX_TIERS.CONFIRM_WITH_DIFF,
    targetPath: null,
    item,
  };

  if (isLspUnwiredManualOnly(item, platform)) {
    return {
      ...base,
      fixTier: FIX_TIERS.MANUAL_GUIDED,
      targetPath: item?.path || lsp.path || null,
      ok: true,
      status: 'skipped',
      reason: item?.detail || 'Windows script shim requires manual LSP configuration',
      remediationSteps:
        Array.isArray(item?.remediationSteps) && item.remediationSteps.length > 0
          ? item.remediationSteps
          : buildWindowsShimRemediationSteps(lsp, harnessIds),
    };
  }

  if (harnessIds.length === 0) {
    return { ...base, ok: true, status: 'skipped', reason: 'No LSP-capable harness to wire' };
  }

  const plan = lspInstall.planLspInstall(
    { id: lsp.id, name: lsp.name },
    { harnessIds, homeDir: opts.homeDir, env: opts.env, platform: opts.platform, cwd: opts.cwd }
  );
  if (!plan.ok) {
    if (plan.code === 'LSP_UNSUPPORTED') {
      return {
        ...base,
        fixTier: FIX_TIERS.MANUAL_GUIDED,
        targetPath: item?.path || lsp.path || null,
        ok: true,
        status: 'skipped',
        reason: plan.error,
        remediationSteps: buildWindowsShimRemediationSteps(lsp, harnessIds),
      };
    }
    return { ...base, ok: true, status: 'skipped', reason: plan.error };
  }

  const writes = plan.targets.filter((t) => t.status === 'add' || t.status === 'replace');
  const lines = plan.targets.map((t) => `${t.label}: ${t.status} ${t.path} (${t.reason})`);
  if (writes.length === 0) {
    return { ...base, ok: true, status: 'skipped', reason: lines.join('; ') };
  }

  const plannedFiles = writes.flatMap((t) => (Array.isArray(t.files) ? t.files : []));
  const targetPaths = plannedFiles.map((f) => f.absPath).filter(Boolean);
  const targetPath = targetPaths[0] || null;
  const { diffLines, diffText } = buildLspUnwiredDiff(plannedFiles, home, {
    buildRedactedUnifiedDiff,
    tildePath: lspInstall.tildePath,
  });

  return {
    ...base,
    ok: true,
    status: 'planned',
    targetPath,
    targetPaths,
    summary: `Wire ${lsp.name || plan.serverName} into ${writes.map((t) => t.label).join(', ')}`,
    ...(diffText ? { diffLines, diffText } : {}),
    previewLines: [`Command: ${plan.command}`, ...lines, 'Note:    A backup of each changed file runs first'],
  };
}
