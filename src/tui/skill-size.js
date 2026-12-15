import { sanitizeText } from '../ansi.js';
import { footprintLabel, largeInstallations } from '../skill-overlap.js';

export function skillSizeActions(skill, deps) {
  return largeInstallations(skill).flatMap((copy) => actionsFor(copy, deps));
}

function actionsFor(sk, { state, render, runInModal, refreshAll, setNotice, authorizeMutation }) {
  if (!sk?.footprint?.bloated) return [];
  const option = (action, label, choice = null) => ({
    label: sk.selector && sk.scope ? `${label} · ${sk.scope}` : label, hint: 'preview',
    run: async () => {
      const { actOnLargeSkill } = await import('../skill-size-actions.js');
      const { describeSkillAction } = await import('../cli/skill-size.js');
      try {
        const plan = await actOnLargeSkill(action, sk.selector || sk.id, choice, { dryRun: true });
        const destructive = action === 'remove' || action === 'replace';
        state.confirm = {
          title: sanitizeText(label),
          ...(destructive ? { destructive: true, selected: 1 } : {}),
          lines: describeSkillAction(plan).map(sanitizeText),
          onConfirm: () => {
            if (authorizeMutation?.('change an installed skill') === false) return;
            return runInModal(label, async (onLine, signal) => {
              const result = await actOnLargeSkill(action, sk.selector || sk.id, choice, { expected: plan, signal });
              describeSkillAction(result).forEach((line) => onLine(sanitizeText(line)));
              await refreshAll(false);
              return { ok: result.ok, code: result.ok ? 0 : 1 };
            }, { invalidates: { buckets: ['ecosystem'] } });
          },
        };
      } catch (err) {
        setNotice('warn', sanitizeText(err.message));
      }
      render();
    },
  });
  return [
    ...sk.keptLarge ? [] : [option('keep', 'Keep large skill and suppress warning')],
    ...(sk.alternatives || []).map((a) => option('replace', `Replace with ${a.name} (${a.kind}, ${a.lines} lines)`, a.id)),
    option('remove', 'Remove large skill with backup'),
  ];
}

export const largeSkillLabel = (sk) => largeInstallations(sk).map((copy) => `Large skill · ${footprintLabel(copy.footprint)}`).join(' / ');

export const hasLargeSkillIssue = (sk) => Boolean(
  (sk?.footprint?.bloated && !sk?.keptLarge) || sk?.largeCopies?.some((copy) => !copy.keptLarge)
);

export function skillIssueStatus(sk, danglingCount, hasDangling, dupStatus) {
  const isIdenticalDup = dupStatus === 'identical';
  const large = hasLargeSkillIssue(sk);
  const hasIssue = isIdenticalDup || hasDangling || large;
  const issueReason = hasDangling
    ? `broken symlink (${danglingCount})`
    : isIdenticalDup
      ? 'dup (identical)'
      : large ? 'large skill' : null;
  return { hasIssue, issueReason, isLargeSkill: large, statusRank: hasDangling ? 0 : isIdenticalDup || large ? 1 : dupStatus === 'override' ? 2 : 3 };
}
