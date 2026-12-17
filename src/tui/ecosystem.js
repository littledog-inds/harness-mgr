// Modular 3-pane Ecosystem stack explorer (Issue #1, #1098).
// 100% pure rendering & data transforms — zero filesystem or network I/O.

export {
  ECOSYSTEM_SECTIONS,
  ECOSYSTEM_SORTS,
  formatCompactScopes,
  formatSkillVersionTag,
  getEcosystemHarnesses,
  resolveSkillDuplicateStatus,
} from './ecosystem/meta.js';

export { getEcosystemItems } from './ecosystem/rows.js';

export { buildEcosystemMasterPanel, buildEcosystemSectionRail } from './ecosystem/master.js';

export {
  buildEcosystemInspectorPanel,
  formatHookDuplicateNote,
  pushSkillProvenanceFields,
} from './ecosystem/inspector.js';

export { buildEcosystemActionMenu } from './ecosystem/actions.js';
