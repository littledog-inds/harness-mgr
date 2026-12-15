// Pure TUI modal builder and action opener for Doctor past-fix audit (`hm doctor --audit-fixes`, #923).
// Zero I/O during draw; uses NO_COLOR/ASCII-safe theme helpers from `src/ansi.js`.

import { c, theme, sanitizeText, getIconMode } from '../ansi.js';

/**
 * Build a pure TUI `textModal` payload displaying the results of `auditPastDoctorFixes()`.
 *
 * @param {any} audit
 * @returns {{ title: string, subtitle: string, url: null, scrollOffset: number, lines: string[] }}
 */
export function buildDoctorFixAuditModal(audit) {
  const s = audit?.summary || { total: 0, ok: 0, drifted: 0, superseded: 0, restorable: 0 };
  const dash = getIconMode() === 'ascii' ? '--' : '—';
  const lines = [];

  if (audit?.error) {
    lines.push(`${c.bold(theme.err('[ERROR]'))} ${theme.err(sanitizeText(audit.error))}`);
    lines.push('');
    return {
      title: 'Doctor Past-Fix Audit',
      subtitle: 'Audit failed · CLI: hm doctor --audit-fixes',
      url: null,
      scrollOffset: 0,
      lines,
    };
  }

  lines.push(
    `Summary: ${s.total} fix(es) ${dash} ${theme.ok(`${s.ok} ok`)}, ${s.drifted > 0 ? theme.warn(`${s.drifted} drifted`) : theme.muted('0 drifted')}, ${s.superseded > 0 ? theme.err(`${s.superseded} superseded`) : theme.muted('0 superseded')}`
  );
  if (s.restorable > 0) {
    lines.push(theme.accent2(`Restorable via 1-step backup: ${s.restorable} finding(s)`));
  }
  lines.push('');

  if (!Array.isArray(audit?.findings) || audit.findings.length === 0) {
    lines.push(theme.muted('No structured Doctor fixes recorded in activity.jsonl yet.'));
    lines.push(
      theme.muted(`Checked against ${audit?.retractedRegistryCount || 0} retracted/superseded-fix registry rule(s).`)
    );
  } else {
    for (const f of audit.findings) {
      const badge =
        f.status === 'superseded'
          ? c.bold(theme.err('[SUPERSEDED]'))
          : f.status === 'drifted'
            ? c.bold(theme.warn('[DRIFTED]'))
            : c.bold(theme.ok('[OK]'));
      const ver = f.ruleVersion ? `v${f.ruleVersion}->v${f.currentRuleVersion}` : `v${f.currentRuleVersion}`;
      const actionPart = f.fixAction ? ` · ${sanitizeText(f.fixAction)}` : '';
      lines.push(`${badge} ${c.bold(theme.text(sanitizeText(f.ruleId)))} (${ver})${actionPart}`);
      if (f.targetPath) lines.push(`  Target:  ${theme.muted(sanitizeText(f.targetPath))}`);
      lines.push(`  Status:  ${theme.subtle(sanitizeText(f.reason))}`);
      if (f.restoreCommand) lines.push(`  Restore: ${theme.accent2(sanitizeText(f.restoreCommand))}`);
      if (f.remediationGuidance) lines.push(`  Action:  ${theme.subtle(sanitizeText(f.remediationGuidance))}`);
      lines.push('');
    }
  }

  return {
    title: 'Doctor Past-Fix Audit',
    subtitle: `${s.total} recorded · ${s.superseded} superseded · ${s.drifted} drifted · CLI: hm doctor --audit-fixes`,
    url: null,
    scrollOffset: 0,
    lines,
  };
}

/**
 * Open the Doctor Past-Fix Audit modal in the TUI (lazy-loads `doctor/fix-audit.js` so TUI startup stays fast).
 *
 * @param {{ state: any, core: { render: Function, setNotice?: Function } }} ctx
 * @param {Record<string, any>} [opts]
 */
export async function openDoctorFixAuditModalImpl(ctx, opts = {}) {
  const { state, core } = ctx;
  const { auditPastDoctorFixes } = await import('../doctor/fix-audit.js');
  const audit = auditPastDoctorFixes(opts);
  state.textModal = buildDoctorFixAuditModal(audit);
  if (audit.error) {
    core.setNotice?.('warn', `Past-fix audit failed: ${audit.error}`);
  } else if (audit.summary.superseded > 0) {
    core.setNotice?.('warn', `Past-fix audit found ${audit.summary.superseded} superseded Doctor fix(es)`);
  } else if (audit.summary.drifted > 0) {
    core.setNotice?.('info', `Past-fix audit found ${audit.summary.drifted} drifted Doctor fix(es)`);
  }
  core.render();
  return audit;
}
