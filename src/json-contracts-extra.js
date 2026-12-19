/**
 * Auxiliary CLI `--json` contract validators extracted from `src/json-contracts.js`
 * to keep the primary contracts module within the repository file-size cap.
 *
 * Zero runtime dependencies, zero I/O or stdout/stderr side effects on import.
 */

import { validateSetupExportPayload } from './clone/json-contract.js';

/** @param {unknown} v @returns {v is Record<string, any>} */
function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/** @param {unknown} v @returns {v is string} */
function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

/**
 * @typedef {Object} ExtraValidatorDeps
 * @property {(payload: unknown, errors: string[], command: string) => Record<string, any> | null} checkVersionedObject
 * @property {(value: unknown, errors: string[], label: string, context: string) => void} checkGuidanceArray
 */

/**
 * Build validators for `shell`, `statusline`, `errors`, and `setup` CLI `--json` contracts.
 *
 * @param {ExtraValidatorDeps} deps
 */
export function createExtraCliValidators({ checkVersionedObject, checkGuidanceArray }) {
  /** @param {unknown} payload @param {string[]} errors */
  function validateShellPayload(payload, errors) {
    const obj = checkVersionedObject(payload, errors, 'shell');
    if (!obj) return;
    if ('profiles' in obj) {
      if (!Array.isArray(obj.profiles)) errors.push('shell: "profiles" must be an array');
    } else if ('diffs' in obj) {
      if (!Array.isArray(obj.diffs)) errors.push('shell: "diffs" must be an array');
    } else {
      if (!isPlainObject(obj.profile)) errors.push('shell(show): "profile" must be an object');
      if (obj.redacted !== true) errors.push('shell(show): "redacted" must be true');
      if (typeof obj.truncated !== 'boolean') errors.push('shell(show): "truncated" must be a boolean');
      if (typeof obj.content !== 'string') errors.push('shell(show): "content" must be a string');
    }
  }

  /** @param {unknown} payload @param {string[]} errors */
  function validateStatuslinePayload(payload, errors) {
    const obj = checkVersionedObject(payload, errors, 'statusline');
    if (!obj) return;
    if (!Array.isArray(obj.statuslines)) errors.push('statusline: "statuslines" must be an array');
    if (!isPlainObject(obj.canonical)) errors.push('statusline: "canonical" must be an object');
    if (!isPlainObject(obj.presets)) errors.push('statusline: "presets" must be an object');
    if (!Array.isArray(obj.segments)) errors.push('statusline: "segments" must be an array');
  }

  /** @param {unknown} payload @param {string[]} errors */
  function validateErrorsPayload(payload, errors) {
    const obj = checkVersionedObject(payload, errors, 'errors');
    if (!obj) return;
    if (!isNonEmptyString(obj.path)) errors.push('errors: "path" must be a non-empty string');
    if (typeof obj.enabled !== 'boolean') errors.push('errors: "enabled" must be a boolean');
    for (const key of ['total', 'shown', 'unfiled']) {
      if (!Number.isInteger(obj[key]) || obj[key] < 0) errors.push(`errors: "${key}" must be a non-negative integer`);
    }
    if (!isPlainObject(obj.refresh)) errors.push('errors: "refresh" must be an object');
    if (!Array.isArray(obj.entries)) errors.push('errors: "entries" must be an array');
  }

  /** @param {unknown} payload @param {string[]} errors */
  function validateSetupPayload(payload, errors) {
    const obj = checkVersionedObject(payload, errors, 'setup');
    if (!obj) return;
    if (obj.command !== 'setup') errors.push('setup: "command" must be "setup"');
    if (!isNonEmptyString(obj.mode)) errors.push('setup: "mode" must be a non-empty string');
    if (typeof obj.dryRun !== 'boolean') errors.push('setup: "dryRun" must be a boolean');
    if (typeof obj.ok !== 'boolean') errors.push('setup: "ok" must be a boolean');
    if (obj.mode === 'apply-recommended') {
      if (!Array.isArray(obj.applied)) errors.push('setup(apply-recommended): "applied" must be an array');
      if (!Array.isArray(obj.changes)) errors.push('setup(apply-recommended): "changes" must be an array');
      if (obj.harnessChanges !== undefined && !Array.isArray(obj.harnessChanges)) errors.push('setup(apply-recommended): "harnessChanges" must be an array');
      if (obj.deferredExternal !== undefined && !Array.isArray(obj.deferredExternal)) errors.push('setup(apply-recommended): "deferredExternal" must be an array');
    } else if (obj.mode === 'reset') {
      if (!Number.isInteger(obj.clearedCount) || obj.clearedCount < 0) errors.push('setup(reset): "clearedCount" must be a non-negative integer');
    } else if (obj.mode === 'export') {
      validateSetupExportPayload(obj, errors);
    } else {
      if (!isPlainObject(obj.summary)) errors.push('setup: "summary" must be an object');
      checkGuidanceArray(obj.recommendations, errors, 'setup: "recommendations"', 'setup.recommendations');
      if (!isPlainObject(obj.decisions)) errors.push('setup: "decisions" must be an object');
      if (obj.detectedHarnesses !== undefined && !Array.isArray(obj.detectedHarnesses)) errors.push('setup: "detectedHarnesses" must be an array');
    }
  }

  return { validateShellPayload, validateStatuslinePayload, validateErrorsPayload, validateSetupPayload };
}
