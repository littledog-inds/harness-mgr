import { attachSkillDisclosure, collectWorkspaceSkills } from '../ecosystem/skill-tiers.js';
import {
  computeSkillContextBudget,
  lintSkillDisclosure,
  resolveSkillLimits,
  skillCopiesFromScan,
} from '../ecosystem/skill-budget.js';
import { normalizeFsPath } from '../platform.js';
import { STARTUP_BUDGET_HINT } from './instruction-size.js';

/**
 * @param {ReturnType<typeof import('../ecosystem/rules.js').auditRulesBudget>} rulesBudget
 * @param {ReturnType<typeof computeSkillContextBudget>} skillBudget
 * @param {((bytes: number) => string) | null} [formatHostBytes]
 */
export function* startupBudgetFindings(rulesBudget, skillBudget, formatHostBytes = null) {
  const rulesByHarness = new Map(rulesBudget.harnesses.map((h) => [h.harnessId, h]));
  for (const h of skillBudget.harnesses) {
    if (h.status === 'ok') continue;
    const rules = rulesByHarness.get(h.harnessId) || { totalFiles: 0, totalLines: 0, totalBytes: 0, files: [] };
    const { totalTokens, rulesTokens, skillDescriptionTokens, skillCount } = h.alwaysLoaded;
    const skillNote = skillDescriptionTokens > 0 ? `, plus ${skillCount} auto-invocable skill description(s) (~${skillDescriptionTokens} tokens)` : '';
    const size = formatHostBytes ? formatHostBytes(rules.totalBytes) : `${rules.totalBytes} bytes`;
    const threshold = h.status === 'error' ? skillBudget.thresholds.errorTokens : skillBudget.thresholds.warnTokens;
    const thresholdNote = formatHostBytes ? '' : `, exceeding the ${threshold} token budget threshold`;
    yield {
      key: `instruction-size:startup-budget:${h.harnessId}`,
      kind: 'instruction-size',
      severity: h.status,
      title: `Startup instruction budget high for ${h.harness} (~${totalTokens} tokens)`,
      subtitle: `${rules.totalFiles} file(s)${skillDescriptionTokens > 0 ? ` + ${skillCount} skill(s)` : ''} · ~${totalTokens} tok`,
      detail: `${h.harness} loads ${rules.totalFiles} startup instruction file(s) totaling ${rules.totalLines} lines (${size}, ~${rulesTokens} tokens)${skillNote}${thresholdNote}. ${STARTUP_BUDGET_HINT}`,
      harness: h.harnessId,
      path: rules.files[0]?.path || null,
      sizeBytes: rules.totalBytes,
    };
  }
}

export function* hostSkillBudgetFindings({ rulesBudget, ecosystem, cwd, homeDir, manifest, formatHostBytes }) {
  // #742: per-harness startup budget = rules chain + auto-invocable skill descriptions.
  // Measure clones so the shared ecosystem skill records stay unchanged.
  const scannedSkills = (Array.isArray(ecosystem?.skills) ? ecosystem.skills : []).map((sk) => ({
    ...sk,
    copyHashes: (Array.isArray(sk?.copyHashes) ? sk.copyHashes : []).map((cp) => ({ ...cp })),
  }));
  attachSkillDisclosure(scannedSkills);
  let skillCopies = skillCopiesFromScan(scannedSkills);
  /** @type {number | null} */
  let scanTruncatedAt = null;
  if (cwd && (!homeDir || normalizeFsPath(cwd) !== normalizeFsPath(homeDir))) {
    const ws = collectWorkspaceSkills({ cwd, containmentRoots: [cwd] });
    skillCopies = skillCopies.concat(ws.skills);
    if (ws.truncated) scanTruncatedAt = ws.limit;
  }
  const skillBudget = computeSkillContextBudget({ rulesBudget, skills: skillCopies });
  yield* startupBudgetFindings(rulesBudget, skillBudget, formatHostBytes);
  const limits = resolveSkillLimits(manifest?.valid ? manifest.manifest?.skills : null);
  for (const finding of lintSkillDisclosure({ skills: skillCopies, rulesBudget, budget: skillBudget, limits, scanTruncatedAt })) {
    yield { ...finding, sizeBytes: 0 };
  }
}

export function formatProjectSkillBudget(audit, redact, relativePath) {
  const { thresholds, totals, harnesses } = audit.skillBudget;
  const redactPath = (p) => redact(relativePath(p));
  const redactOffender = (o) => ({ ...o, name: redact(o.name), path: o.path ? redactPath(o.path) : null });
  return {
    thresholds,
    totals,
    limits: audit.skillLimits || null,
    harnesses: harnesses.map((h) => ({
      ...h,
      alwaysLoaded: {
        ...h.alwaysLoaded,
        skillImports: h.alwaysLoaded.skillImports.map((f) => ({ ...f, path: redactPath(f.path), fileName: redact(f.fileName) })),
      },
      topOffenders: {
        alwaysLoaded: h.topOffenders.alwaysLoaded.map(redactOffender),
        onDemand: h.topOffenders.onDemand.map(redactOffender),
      },
    })),
  };
}

export function* projectSkillLintFindings(workspaceSkills, rulesBudget, budget, limits, displayPath) {
  const scanTruncatedAt = workspaceSkills.truncated ? workspaceSkills.limit : null;
  for (const item of lintSkillDisclosure({ skills: workspaceSkills.skills, rulesBudget, budget, limits, displayPath, scanTruncatedAt })) {
    yield { ...item, relPath: item.path ? displayPath(item.path) : null, sizeBytes: 0 };
  }
}
