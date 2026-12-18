import { DOCTOR_RULE_GUIDANCE, DOCTOR_SUBRULE_GUIDANCE } from './doctor-guidance.js';
import { buildTier3RemediationSteps, getFixTierForKind } from './doctor-fixers.js';

// A rule can emit more than one severity. Never infer a concrete finding from a kind alone.
const fixedSeverity = new Map([
  ['mcp-broken:win-mangled', 'error'], ['config-secret', 'error'], ['hook-broken', 'error'],
  ['hook-crlf', 'warn'], ['auth-perms', 'warn'], ['hook-duplicate', 'warn'],
  ['config-syntax:unreadable', 'warn'], ['arch:x64-only', 'info'],
]);

/** @param {string} kind @param {string} [subrule] */
export function explainDoctorRule(kind, subrule) {
  if (!Object.hasOwn(DOCTOR_RULE_GUIDANCE, kind)) throw new Error('Unknown Doctor kind.');
  const id = !subrule ? kind : subrule.includes(':') ? subrule : kind + ':' + subrule;
  if (subrule && (!id.startsWith(kind + ':') || !Object.hasOwn(DOCTOR_SUBRULE_GUIDANCE, id))) {
    throw new Error('Unknown subrule for this Doctor kind.');
  }
  const fixTier = getFixTierForKind(id === 'config-syntax:toml-win-backslash' ? 'mcp-windows' : kind);
  const suffix = id.slice(kind.length + 1);
  const configResult = {
    status: ['skipped', 'unreadable'].includes(suffix) ? suffix : null,
    format: suffix.startsWith('toml') ? 'toml' : ['json', 'jsonc', 'yaml'].includes(suffix) ? suffix : null,
  };
  const remediationSteps = id === 'config-syntax:escape'
    ? ['Do not open the external target. Replace the link with a trusted file inside the project.']
    : buildTier3RemediationSteps({ kind, guidanceRuleId: id, configResult });
  return {
    kind, subrule: subrule ? id : null,
    guidance: subrule ? DOCTOR_SUBRULE_GUIDANCE[id] : DOCTOR_RULE_GUIDANCE[kind],
    severity: fixedSeverity.get(id) || fixedSeverity.get(kind) || 'varies',
    fixTier,
    remediationSteps,
    verificationSteps: ['Repeat hm_doctor with the original scope and kind. Check that the finding cleared.'],
  };
}
