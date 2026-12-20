import { isPlainObject } from './json-equal.js';

export const KNOWLEDGE_SECTIONS = Object.freeze([
  'harnesses', 'desktopApps', 'doctor.advisories', 'doctor.authEnvVars', 'doctor.providerOverrideEnvVars',
  'doctor.limits', 'doctor.deprecatedConfigKeys', 'deprecations', 'runtimeRequirements',
]);

export function validateDataPayload(value, errors) {
  if (!isPlainObject(value)) return errors.push('data: expected an object');
  const { source, schemaVersion, dataVersion, etag, lastSyncedAt, sha256 } = value;
  if (schemaVersion !== 1 || typeof dataVersion !== 'string' || !/^\d{4}\.\d{2}\.\d{2}(?:\.\d+)?$/.test(dataVersion))
    errors.push('data: invalid pack version');
  if (!['sync', 'status'].includes(value.action) || typeof value.ok !== 'boolean' || typeof value.offline !== 'boolean'
      || (value.ok ? value.error !== null : typeof value.error !== 'string')) errors.push('data: invalid sync result');
  if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) errors.push('data: invalid SHA-256');
  if (source === 'bundled') {
    if (etag !== null || lastSyncedAt !== null) errors.push('data: bundled pack has remote metadata');
  } else if (source !== 'remote-cache' || typeof lastSyncedAt !== 'string' || !Number.isFinite(Date.parse(lastSyncedAt))
    || (etag !== null && typeof etag !== 'string')) errors.push('data: invalid cache metadata');
  for (const key of KNOWLEDGE_SECTIONS) {
    const counts = value.sections?.[key];
    if (!isPlainObject(counts) || ['active', 'skippedByVersion', 'skippedByCapability']
      .some(k => !Number.isSafeInteger(counts[k]) || counts[k] < 0)) errors.push(`data: invalid counts for ${key}`);
  }
}
