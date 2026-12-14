import { asciiVerbatim, c, cErr, getIconMode, sanitizeText } from '../../ansi.js';
import { resolveCliColumns, dividerLine, wrapIndentedText } from '../layout.js';
import { cleanSingleLine } from '../shared.js';
import {
  FIX_TIERS,
  getFixTierBadge,
  getItemFixTier,
  buildTier3RemediationSteps,
  redactDoctorText,
} from '../../doctor-fixers.js';
import { printDryRunOtherSkipped } from '../../doctor/cli-fix-skipped.js';
import { projectDoctorFixOutcomeRecord } from '../../doctor/fix-ledger.js';
import { planTextVerbatim, recordTextVerbatim } from './verbatim.js';

export function projectPlanRecord(p, dryRun) {
  return {
    key: p.key ?? null,
    kind: p.kind ?? null,
    fixTier: p.fixTier ?? getItemFixTier(p),
    fixTierBadge:
      p.kind === 'path-pending-restart' ? '[info]' : getFixTierBadge(p.fixTier ?? getItemFixTier(p)),
    title: p.title ?? null,
    status: p.status ?? null,
    targetPath: p.targetPath ?? null,
    summary: p.summary ?? null,
    ...(p.diffText ? { diff: p.diffText } : {}),
    ...(Array.isArray(p.previewLines) && p.previewLines.length > 0
      ? { previewLines: p.previewLines.map((l) => redactDoctorText(l)) }
      : {}),
    ...(Number.isFinite(p.estimatedBytes) && p.estimatedBytes > 0 ? { estimatedBytes: p.estimatedBytes } : {}),
    ...(p.backupCoverage ? { backupCoverage: p.backupCoverage } : {}),
    ...(Array.isArray(p.warnings) && p.warnings.length > 0 ? { warnings: p.warnings } : {}),
    ...(Array.isArray(p.remediationSteps) && p.remediationSteps.length > 0
      ? { remediationSteps: p.remediationSteps }
      : {}),
    ...(p.reason ? { reason: p.reason } : {}),
    ...(p.error ? { error: p.error } : {}),
    ...(p.kind === 'hm-shadowed'
      ? {
          kept: p.kept ?? null,
          removed: Array.isArray(p.removed) ? p.removed : [],
          skipped: Array.isArray(p.skipped) ? p.skipped : [],
          dryRun: Boolean(dryRun),
          configPreserved: true,
          ...(Array.isArray(p.installs) ? { installs: p.installs } : {}),
          ...(p.recommendedKeepIndex != null ? { recommendedKeepIndex: p.recommendedKeepIndex } : {}),
          ...(typeof p.unambiguousAutoSafe === 'boolean' ? { unambiguousAutoSafe: p.unambiguousAutoSafe } : {}),
          ...(p.autoYesUnsafeReason ? { autoYesUnsafeReason: p.autoYesUnsafeReason } : {}),
          ...(p.manualGuidance ? { manualGuidance: p.manualGuidance } : {}),
        }
      : {}),
  };
}

export function projectNonExecutedPlanRecord(p, dryRun, extra = {}) {
  const rec = projectPlanRecord(p, dryRun);
  if (rec.kind === 'hm-shadowed') {
    const plannedRemovals = Array.isArray(p?.removed) ? p.removed : [];
    return {
      ...rec,
      removed: [],
      ...(plannedRemovals.length > 0 ? { plannedRemovals } : {}),
      dryRun: false,
      ...extra,
    };
  }
  return { ...rec, ...extra };
}

export function projectOutcomeRecord(r) {
  return projectDoctorFixOutcomeRecord(r, getItemFixTier);
}

export function buildHmShadowedTopLevelFields(kindFilter, records) {
  if (kindFilter !== 'hm-shadowed') return {};
  const hmRec = (records || []).find((rec) => rec && rec.kind === 'hm-shadowed');
  if (!hmRec) return {};
  return {
    kept: hmRec.kept ?? null,
    removed: Array.isArray(hmRec.removed) ? hmRec.removed : [],
    configPreserved: true,
  };
}

function createFixPrinters(cols) {
  const printWrapped = (text, opts = {}) => {
    for (const line of wrapIndentedText(text, cols, opts)) {
      console.log(line);
    }
  };
  const printWrappedErr = (text, opts = {}) => {
    for (const line of wrapIndentedText(text, cols, opts)) {
      console.error(line);
    }
  };
  return { printWrapped, printWrappedErr };
}

function renderManualGroup(manualSkipped, dash, printWrapped) {
  if (manualSkipped.length === 0) return;
  // Manual findings carry user-controlled names (e.g. a broken MCP server name holding a credential):
  // always run the strict Doctor redactor before the single-line cleaner.
  const cleanRedacted = (v) => cleanSingleLine(redactDoctorText(v));
  printWrapped(`Tier 3 ${dash} Manual Guided (${manualSkipped.length}):`, {
    indent: 2,
    continuationIndent: 2,
    style: c.bold,
  });
  for (const m of manualSkipped) {
    const badge = getFixTierBadge(m.fixTier);
    printWrapped(`${cleanRedacted(m.kind)} ${dash} ${cleanRedacted(m.title || m.reason || 'Manual remediation')}`, {
      indent: 4,
      continuationIndent: 6,
      prefix: `${c.gray(badge)} `,
    });
    const steps =
      Array.isArray(m.remediationSteps) && m.remediationSteps.length > 0
        ? m.remediationSteps
        : buildTier3RemediationSteps(m);
    for (const step of steps.slice(0, 2)) {
      printWrapped(cleanRedacted(step), { indent: 6, continuationIndent: 8, style: c.gray });
    }
  }
  printWrapped('Tip: Open hm TUI Doctor and press [a] on any finding to hand off a redacted prompt to your AI agent.', {
    indent: 4,
    continuationIndent: 6,
    style: c.gray,
  });
  console.log('');
}

function renderOtherSkipped(otherSkipped, safeOnly, dash, printWrapped) {
  printDryRunOtherSkipped(otherSkipped, {
    safeOnly,
    dash,
    printWrapped,
    cleanRedacted: (v) => cleanSingleLine(redactDoctorText(v)),
    c,
    buildTier3RemediationSteps,
  });
}

function renderPlanGroup(heading, list, dash, printWrapped) {
  if (list.length === 0) return;
  const cleanRedacted = (v) => cleanSingleLine(redactDoctorText(v));
  printWrapped(`${heading} (${list.length}):`, { indent: 2, continuationIndent: 2, style: c.bold });
  for (const p of list) {
    const badge = getFixTierBadge(p.fixTier);
    const badgeStyled = p.fixTier === FIX_TIERS.SAFE_AUTO ? c.green(badge) : c.cyan(badge);
    printWrapped(`${cleanSingleLine(p.kind)} ${dash} ${planTextVerbatim(p.summary || p.title, p)}`, {
      indent: 4,
      continuationIndent: 6,
      prefix: `${badgeStyled} `,
    });
    if (p.fixTier === FIX_TIERS.CONFIRM_WITH_DIFF) {
      if (p.diffText) {
        for (const dl of String(p.diffText).split('\n').slice(0, 24)) {
          const safeDl = asciiVerbatim(sanitizeText(dl));
          const style = safeDl.startsWith('+') ? c.green : safeDl.startsWith('-') ? c.red : c.gray;
          printWrapped(safeDl, { indent: 6, continuationIndent: 8, style, preserveWhitespace: true });
        }
      } else if (Array.isArray(p.previewLines) && p.previewLines.length > 0) {
        for (const pl of p.previewLines.slice(0, 14)) {
          printWrapped(planTextVerbatim(pl, p), { indent: 6, continuationIndent: 8, style: c.gray });
        }
      }
      for (const w of Array.isArray(p.warnings) ? p.warnings.slice(0, 6) : []) {
        printWrapped(`Warning: ${cleanRedacted(w)}`, { indent: 6, continuationIndent: 8, style: c.yellow });
      }
    }
  }
  console.log('');
}

export function renderFixDryRunOutput({ planBundle, payload, isJson, quiet, safeOnly }) {
  if (isJson) {
    console.log(JSON.stringify(payload, null, 2));
    process.exitCode = payload.ok ? 0 : 1;
    return;
  }
  if (quiet) {
    for (const f of planBundle.failed) {
      console.error(cErr.red(`[${cleanSingleLine(f.kind)}] ${cleanSingleLine(f.error || f.title || 'Planning failed')}`));
    }
    process.exitCode = payload.ok ? 0 : 1;
    return;
  }

  const cols = resolveCliColumns();
  const errGlyph = getIconMode() === 'ascii' ? 'x' : '✗';
  const dash = getIconMode() === 'ascii' ? '--' : '—';
  const { printWrapped, printWrappedErr } = createFixPrinters(cols);

  console.log(`\n${c.bold(c.cyan('Harness Doctor — Fix Plan (Dry Run)'))}`);
  console.log(`${c.gray(dividerLine(cols))}\n`);

  const manualSkipped = planBundle.skipped.filter(
    (s) => s.fixTier === FIX_TIERS.MANUAL_GUIDED && s.kind !== 'path-pending-restart'
  );
  for (const finding of planBundle.skipped.filter((s) => s.kind === 'path-pending-restart')) {
    printWrapped(cleanSingleLine(redactDoctorText(finding.reason)), { prefix: '[info] ' });
  }
  const otherSkipped = planBundle.skipped.filter((s) => s.fixTier !== FIX_TIERS.MANUAL_GUIDED);

  if (planBundle.planned.length === 0 && planBundle.failed.length === 0) {
    const hmSkipped = planBundle.skipped.find((s) => s.kind === 'hm-shadowed');
    if (hmSkipped) {
      printWrapped(cleanSingleLine(hmSkipped.reason || 'No shadowed hm installs can be automatically removed.'), {
        indent: 2,
        continuationIndent: 2,
        style: c.yellow,
      });
      if (hmSkipped.manualGuidance) {
        for (const line of String(hmSkipped.manualGuidance).split('\n')) {
          printWrapped(cleanSingleLine(line), { indent: 4, continuationIndent: 6, style: c.gray });
        }
      }
    } else {
      printWrapped('No fixable issues matched.', { indent: 2, continuationIndent: 2, style: c.green });
    }
    if (manualSkipped.length > 0) {
      console.log('');
      renderManualGroup(manualSkipped, dash, printWrapped);
    }
    renderOtherSkipped(otherSkipped, safeOnly, dash, printWrapped);
    console.log('');
    process.exitCode = payload.ok ? 0 : 1;
    return;
  }

  renderPlanGroup(`Tier 1 ${dash} Safe Auto-Fix`, planBundle.tier1, dash, printWrapped);
  renderPlanGroup(`Tier 2 ${dash} Confirm With Diff / Preview`, planBundle.tier2, dash, printWrapped);
  renderManualGroup(manualSkipped, dash, printWrapped);
  if (otherSkipped.length > 0) {
    renderOtherSkipped(otherSkipped, safeOnly, dash, printWrapped);
    console.log('');
  }
  if (planBundle.failed.length > 0) {
    printWrappedErr(`Planning Errors (${planBundle.failed.length}):`, {
      indent: 2,
      continuationIndent: 2,
      style: (s) => cErr.bold(cErr.red(s)),
    });
    for (const f of planBundle.failed) {
      printWrappedErr(`[${cleanSingleLine(f.kind)}] ${recordTextVerbatim(f.error || f.title || 'Planning failed', f)}`, {
        indent: 4,
        continuationIndent: 6,
        prefix: `${cErr.red(errGlyph)} `,
      });
    }
    console.error('');
  }
  printWrapped('Dry run — no files were modified. Re-run without --dry-run to apply.', {
    indent: 2,
    continuationIndent: 2,
    style: c.gray,
  });
  console.log('');
  process.exitCode = payload.ok ? 0 : 1;
}
