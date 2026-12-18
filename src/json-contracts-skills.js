/**
 * Runtime JSON contract validators for `hm skills` subcommand payloads
 * (`remove`, `replace`, `keep`, `lint`, `--budget`, `sync`).
 * Zero runtime dependencies, zero I/O or stdout/stderr side effects on import.
 */

/**
 * @param {unknown} v
 * @returns {v is Record<string, any>}
 */
function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/**
 * @param {unknown} v
 * @returns {v is number}
 */
function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

/**
 * @param {unknown} v
 * @returns {v is string}
 */
function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

/**
 * Validate `hm skills remove|replace|keep ... --json` payloads.
 * Returns `true` if `payload` was handled as a skill size action payload.
 *
 * @param {Record<string, any>} payload
 * @param {string[]} errors
 * @param {(obj: Record<string, any>, errors: string[], label: string, opts?: { required?: boolean }) => void} checkSchemaVersionField
 * @returns {boolean}
 */
export function validateSkillSizeActionPayload(payload, errors, checkSchemaVersionField) {
  if (payload.action !== 'remove' && payload.action !== 'replace' && payload.action !== 'keep') {
    return false;
  }
  const label = `skills(${payload.action})`;
  checkSchemaVersionField(payload, errors, label, { required: true });
  if (typeof payload.ok !== 'boolean') errors.push(`${label}: "ok" must be a boolean`);
  if (typeof payload.dryRun !== 'boolean') errors.push(`${label}: "dryRun" must be a boolean`);
  if (!isNonEmptyString(payload.skill)) errors.push(`${label}: "skill" must be a non-empty string`);
  if (!isNonEmptyString(payload.planId)) errors.push(`${label}: "planId" must be a non-empty string`);
  if (payload.backupId !== null && !isNonEmptyString(payload.backupId)) {
    errors.push(`${label}: "backupId" must be null or a non-empty string`);
  }
  const fp = payload.footprint;
  if (
    !isPlainObject(fp) ||
    !isFiniteNumber(fp.lines) ||
    !isFiniteNumber(fp.bytes) ||
    !isFiniteNumber(fp.tokens) ||
    typeof fp.capped !== 'boolean' ||
    typeof fp.bloated !== 'boolean' ||
    typeof fp.provenance !== 'string'
  ) {
    errors.push(`${label}: "footprint" must be a valid footprint object`);
  }
  if (payload.action !== 'keep') {
    if (payload.canonical !== null && typeof payload.canonical !== 'string') {
      errors.push(`${label}: "canonical" must be null or a string`);
    }
    if (payload.action === 'remove') {
      if (payload.replacement !== null) errors.push(`${label}: "replacement" must be null`);
    } else {
      const rep = payload.replacement;
      if (
        !isPlainObject(rep) ||
        (rep.kind !== 'installed' && rep.kind !== 'catalog') ||
        !isNonEmptyString(rep.id) ||
        !isNonEmptyString(rep.name) ||
        !isFiniteNumber(rep.lines) ||
        !isFiniteNumber(rep.bytes)
      ) {
        errors.push(`${label}: "replacement" must be a valid replacement object`);
      }
    }
    for (const key of ['removeLinks', 'linkTo', 'lockFiles']) {
      if (!Array.isArray(payload[key]) || payload[key].some((v) => typeof v !== 'string')) {
        errors.push(`${label}: "${key}" must be an array of strings`);
      }
    }
  }
  if (payload.error !== undefined && typeof payload.error !== 'string') {
    errors.push(`${label}: "error" must be a string`);
  }
  return true;
}

/**
 * Validate `hm skills lint|--budget|sync ... --json` object payloads.
 * Returns `true` if `payload` was handled as one of those variants.
 *
 * @param {Record<string, any>} payload
 * @param {string[]} errors
 * @param {(obj: Record<string, any>, errors: string[], label: string, opts?: { required?: boolean }) => void} checkSchemaVersionField
 * @returns {boolean}
 */
export function validateSkillSubcommandPayload(payload, errors, checkSchemaVersionField) {
  if (payload.mode === 'skills-lint') {
    checkSchemaVersionField(payload, errors, 'skills(lint)', { required: true });
    if (typeof payload.strict !== 'boolean') errors.push('skills(lint): "strict" must be a boolean');
    if (typeof payload.cwd !== 'string') errors.push('skills(lint): "cwd" must be a string');
    if (!isPlainObject(payload.limits) || !isPlainObject(payload.summary)) {
      errors.push('skills(lint): "limits" and "summary" must be objects');
    }
    if (!Array.isArray(payload.items)) errors.push('skills(lint): "items" must be an array');
    if (!Number.isInteger(payload.skillCount) || payload.skillCount < 0) {
      errors.push('skills(lint): "skillCount" must be a non-negative integer');
    }
    return true;
  }
  if (isPlainObject(payload.thresholds) && isPlainObject(payload.totals)) {
    checkSchemaVersionField(payload, errors, 'skills(budget)', { required: true });
    if (typeof payload.truncated !== 'boolean') errors.push('skills(budget): "truncated" must be a boolean');
    if (!Array.isArray(payload.harnesses) || !Array.isArray(payload.skills)) {
      errors.push('skills(budget): "harnesses" and "skills" must be arrays');
    }
    return true;
  }
  if (typeof payload.strategy === 'string' && Array.isArray(payload.skills)) {
    checkSchemaVersionField(payload, errors, 'skills(sync)', { required: true });
    if (payload.strategy !== 'link' && payload.strategy !== 'copy') {
      errors.push('skills(sync): "strategy" must be "link" or "copy"');
    }
    if (typeof payload.ok !== 'boolean' || typeof payload.dryRun !== 'boolean') {
      errors.push('skills(sync): "ok" and "dryRun" must be booleans');
    }
    if (payload.backupId !== null && typeof payload.backupId !== 'string') {
      errors.push('skills(sync): "backupId" must be a string or null');
    }
    return true;
  }
  return false;
}
