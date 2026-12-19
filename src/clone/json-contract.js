// @ts-check
// Versioned JSON contract validators for `hm setup export` and `hm clone` (#664).

/**
 * @param {unknown} v
 * @returns {v is Record<string, any>}
 */
function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Validate `hm setup export --json` payload.
 *
 * @param {unknown} obj
 * @param {string[]} errors
 */
export function validateSetupExportPayload(obj, errors) {
  if (!isPlainObject(obj)) {
    errors.push('setup export: payload must be a plain object');
    return;
  }
  if (typeof obj.ok !== 'boolean') errors.push('setup export: "ok" must be a boolean');
  if (typeof obj.dryRun !== 'boolean') errors.push('setup export: "dryRun" must be a boolean');
  if (obj.transport !== 'file' && obj.transport !== 'git-remote') {
    errors.push('setup export: "transport" must be "file" or "git-remote"');
  }
  if (typeof obj.profile !== 'string' || !obj.profile) errors.push('setup export: "profile" must be a string');
  const effectiveMode = obj.mode === 'export' ? obj.bundleMode : obj.mode;
  if (effectiveMode !== 'encrypted' && effectiveMode !== 'redacted') {
    errors.push('setup export: "mode" (or "bundleMode") must be "encrypted" or "redacted"');
  }
  if (!isPlainObject(obj.summary)) errors.push('setup export: "summary" must be an object');
}

/**
 * Validate `hm clone --json` payload.
 *
 * @param {unknown} payload
 * @param {string[]} errors
 */
export function validateClonePayload(payload, errors) {
  if (!isPlainObject(payload)) {
    errors.push('clone: payload must be a plain object');
    return;
  }
  if (payload.schemaVersion !== 1) errors.push('clone: "schemaVersion" must equal 1');
  if (payload.command !== 'clone') errors.push('clone: "command" must equal "clone"');
  if (typeof payload.ok !== 'boolean') errors.push('clone: "ok" must be a boolean');
  if (typeof payload.dryRun !== 'boolean') errors.push('clone: "dryRun" must be a boolean');
  if (typeof payload.profile !== 'string' || !payload.profile) errors.push('clone: "profile" must be a string');
  if (!isPlainObject(payload.summary)) errors.push('clone: "summary" must be an object');
  if (payload.dryRun) {
    if (!isPlainObject(payload.plan)) errors.push('clone: "plan" must be an object in --dry-run mode');
  } else {
    if (!isPlainObject(payload.result)) errors.push('clone: "result" must be an object');
    if (!isPlainObject(payload.checklist)) errors.push('clone: "checklist" must be an object');
  }
}
