// JSON schema contract validators for `hm backup` and `hm undo` CLI outputs (#645).

/**
 * @param {unknown} v
 * @returns {v is Record<string, any>}
 */
function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}
const isNonEmptyString = (v) => typeof v === 'string' && v.trim().length > 0;
const isFiniteNumber = (v) => typeof v === 'number' && Number.isFinite(v);

function checkSchema(obj, errors, label, schemaVersion) {
  if (obj.schemaVersion === undefined) {
    errors.push(`${label}: missing required "schemaVersion" (expected ${schemaVersion})`);
  } else if (obj.schemaVersion !== schemaVersion) {
    errors.push(`${label}: "schemaVersion" must be ${schemaVersion}, got ${JSON.stringify(obj.schemaVersion)}`);
  }
}

/**
 * Validate `hm backup <subcommand> --json` payloads.
 *
 * @param {unknown} payload
 * @param {string[]} errors
 * @param {number} schemaVersion
 */
export function validateBackupPayload(payload, errors, schemaVersion) {
  if (!isPlainObject(payload)) {
    errors.push('backup: payload must be a JSON object');
    return;
  }
  checkSchema(payload, errors, 'backup', schemaVersion);
  if (typeof payload.ok !== 'boolean') {
    errors.push('backup: "ok" must be a boolean');
    return;
  }
  if (Array.isArray(payload.snapshots)) {
    if (typeof payload.storeDir !== 'string') errors.push('backup(list): "storeDir" must be a string');
    if (!isFiniteNumber(payload.totalBlobBytes)) errors.push('backup(list): "totalBlobBytes" must be a number');
    if (!isFiniteNumber(payload.blobCount)) errors.push('backup(list): "blobCount" must be a number');
    if (!Array.isArray(payload.scanErrors)) errors.push('backup(list): "scanErrors" must be an array');
    return;
  }
  if (isPlainObject(payload.snapshot)) {
    if (!isNonEmptyString(payload.snapshot.id)) errors.push('backup(snapshot): "snapshot.id" must be a non-empty string');
    if (!Array.isArray(payload.snapshot.entries)) errors.push('backup(snapshot): "snapshot.entries" must be an array');
    return;
  }
  if (Array.isArray(payload.files)) {
    if (typeof payload.snapshotId !== 'string') errors.push('backup(diff): "snapshotId" must be a string');
    if (typeof payload.hasErrors !== 'boolean') errors.push('backup(diff): "hasErrors" must be a boolean');
    return;
  }
  if (Array.isArray(payload.restored)) {
    if (typeof payload.dryRun !== 'boolean') errors.push('backup(restore): "dryRun" must be a boolean');
    if (typeof payload.snapshotId !== 'string') errors.push('backup(restore): "snapshotId" must be a string');
    if (!Array.isArray(payload.skipped)) errors.push('backup(restore): "skipped" must be an array');
    return;
  }
  if (Array.isArray(payload.prunedSnapshots)) {
    if (!isFiniteNumber(payload.removedBlobs)) errors.push('backup(prune): "removedBlobs" must be a number');
    if (!isFiniteNumber(payload.freedBytes)) errors.push('backup(prune): "freedBytes" must be a number');
    return;
  }
  if (Array.isArray(payload.imported)) {
    if (typeof payload.snapshotId !== 'string') errors.push('backup(import): "snapshotId" must be a string');
    if (!Array.isArray(payload.skipped)) errors.push('backup(import): "skipped" must be an array');
    return;
  }
  if (Array.isArray(payload.exported)) {
    if (typeof payload.snapshotId !== 'string') errors.push('backup(export): "snapshotId" must be a string');
    if (typeof payload.destDir !== 'string') errors.push('backup(export): "destDir" must be a string');
    if (typeof payload.redacted !== 'boolean') errors.push('backup(export): "redacted" must be a boolean');
    return;
  }
  if (Array.isArray(payload.corruptManifests)) {
    if (typeof payload.healthy !== 'boolean') errors.push('backup(verify): "healthy" must be a boolean');
    if (!isFiniteNumber(payload.checkedSnapshots)) errors.push('backup(verify): "checkedSnapshots" must be a number');
    if (!isFiniteNumber(payload.checkedBlobs)) errors.push('backup(verify): "checkedBlobs" must be a number');
    if (!Array.isArray(payload.quarantined)) errors.push('backup(verify): "quarantined" must be an array');
    return;
  }
  if (typeof payload.id === 'string' && isFiniteNumber(payload.removedBlobs)) {
    if (!isFiniteNumber(payload.freedBytes)) errors.push('backup(delete): "freedBytes" must be a number');
    return;
  }
  if (typeof payload.id === 'string' && typeof payload.pinned === 'boolean') return;
  if (typeof payload.status === 'string' && ['created', 'unchanged', 'cooldown', 'disabled', 'locked', 'aborted'].includes(payload.status)) {
    if (payload.status === 'created' && !isNonEmptyString(payload.snapshotId)) {
      errors.push('backup(auto): "snapshotId" must be a non-empty string when status is "created"');
    }
    return;
  }
  if (Array.isArray(payload.remotes) || isPlainObject(payload.remote) || isPlainObject(payload.removed)) return;
  if (typeof payload.name === 'string' && typeof payload.type === 'string') return;
  if (typeof payload.name === 'string' && typeof payload.branch === 'string') return;
  if (typeof payload.remote === 'string' && isPlainObject(payload.meta)) return;
  if (typeof payload.remote === 'string' && isFiniteNumber(payload.uploadedSnapshots)) return;
  if (typeof payload.remote === 'string' && isFiniteNumber(payload.pulledSnapshots)) return;
  errors.push('backup: payload does not match any known backup subcommand contract');
}

/**
 * Validate `hm undo --json` rollback payloads only (never accepts unrelated backup variants).
 *
 * @param {unknown} payload
 * @param {string[]} errors
 * @param {number} schemaVersion
 */
export function validateUndoPayload(payload, errors, schemaVersion) {
  if (!isPlainObject(payload)) {
    errors.push('undo: payload must be a JSON object');
    return;
  }
  checkSchema(payload, errors, 'undo', schemaVersion);
  if (typeof payload.ok !== 'boolean') errors.push('undo: "ok" must be a boolean');
  if (typeof payload.dryRun !== 'boolean') errors.push('undo: "dryRun" must be a boolean');
  if (!isNonEmptyString(payload.snapshotId)) errors.push('undo: "snapshotId" must be a non-empty string');
  if (!Array.isArray(payload.restored)) errors.push('undo: "restored" must be an array');
  if (!Array.isArray(payload.skipped)) errors.push('undo: "skipped" must be an array');
  if (!Array.isArray(payload.changedFiles)) errors.push('undo: "changedFiles" must be an array');
  if (!Number.isInteger(payload.unchangedCount) || payload.unchangedCount < 0) {
    errors.push('undo: "unchangedCount" must be a non-negative integer');
  }
  if (!Array.isArray(payload.detachLinks)) errors.push('undo: "detachLinks" must be an array');
  if (payload.preRestoreSnapshotId !== null && typeof payload.preRestoreSnapshotId !== 'string') {
    errors.push('undo: "preRestoreSnapshotId" must be a string or null');
  }
}
