// Doctor fixers: skill-drift resolution entry points.
// Split from src/doctor-fixers.js (#485). Zero runtime dependencies; shell: false everywhere.

import { applySkillDriftPlans, placeSkillLink, planSkillDrift } from '../../skill-drift.js';
import {
  MAX_SKILL_TREE_BYTES,
  MAX_SKILL_TREE_FILES,
  getAllowedSkillRootSpecs,
  validateSkillDirInsideAllowedRoots,
} from '../skill-tree.js';
import { resolveValidatedBackupStoreDir } from './path-hygiene.js';
import {
  BACKUP_MOD_URL,
  BENIGN_MANIFEST_ONLY_REASONS,
  FIX_TIERS,
  MAX_BACKUP_FILE_BYTES,
  buildRedactedUnifiedDiff,
  invokeBackupStrict,
  loadLazyMod,
  mergeExtraAllowedRoots,
  readFileSingleFd,
  verifyNoSymlinkedAncestors,
} from './shared.js';

const SKILL_DRIFT_IO = {
  fixTier: FIX_TIERS.CONFIRM_WITH_DIFF,
  readFileSingleFd,
  getAllowedSkillRootSpecs,
  validateSkillDirInsideAllowedRoots,
  verifyNoSymlinkedAncestors,
  buildRedactedUnifiedDiff,
  invokeBackupStrict,
  mergeExtraAllowedRoots,
  resolveValidatedBackupStoreDir,
  loadBackupMod: () => loadLazyMod('backup', BACKUP_MOD_URL),
  benignManifestReasons: BENIGN_MANIFEST_ONLY_REASONS,
  maxFileBytes: MAX_BACKUP_FILE_BYTES,
  maxTreeFiles: MAX_SKILL_TREE_FILES,
  maxTreeBytes: MAX_SKILL_TREE_BYTES,
};

/**
 * Plan a skill-drift resolution (#583) for a `skill-override` item or `{ skill }`.
 * Options: `strategy`/`skillStrategy` (`link`|`copy`), `source`, `confirmAmbiguous`, `homeDir`.
 *
 * @param {any} item
 * @param {any} [opts]
 */
export function planSkillDriftResolution(item, opts = {}) {
  const strategy = opts.strategy || opts.skillStrategy;
  return planSkillDrift(item, { ...opts, ...(strategy ? { strategy } : {}) }, SKILL_DRIFT_IO);
}

/**
 * Apply planned skill-drift resolutions behind one pre-mutation snapshot (#583, #259).
 *
 * @param {any[]} plans
 * @param {any} [opts]
 * @feature config-writes
 * @boundary Replaces stale skill copies with a link to, or a copy of, the canonical skill after a verified backup.
 */
export function applySkillDriftResolutions(plans, opts = {}) {
  return applySkillDriftPlans(Array.isArray(plans) ? plans : [], opts, SKILL_DRIFT_IO);
}

/**
 * Create a link to (or a copy of) a canonical skill in a harness skill root where none exists (#617).
 *
 * @param {string} canonicalDir
 * @param {string} targetDir
 * @param {{ strategy?: 'link'|'copy', platform?: string, homeDir?: string }} [opts]
 * @feature config-writes
 * @boundary Creates a skill link or copy in a trusted harness skill root; never overwrites an existing entry.
 */
export function createSkillHarnessLink(canonicalDir, targetDir, opts = {}) {
  return placeSkillLink(canonicalDir, targetDir, opts, SKILL_DRIFT_IO);
}
