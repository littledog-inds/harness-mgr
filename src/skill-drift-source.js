// Resolve an explicit skill sync source before applying the minimum-copy rule (#1191).
import path from 'node:path';
import { realpathSafe } from './fs-safe.js';
import { normalizeFsPath } from './platform.js';

function matchesSource(copy, source) {
  const raw = String(source || '').trim();
  if (!raw) return false;
  const lower = raw.toLowerCase();
  if (copy.scopeId === lower) return true;
  if (copy.scope && copy.scope.toLowerCase() === lower) return true;
  if (/[\\/]/.test(raw) || raw.startsWith('~') || raw.startsWith('.')) {
    let abs = raw.startsWith('~') ? path.join(copy.homeDir, raw.slice(1)) : path.resolve(raw);
    if (path.basename(abs).toLowerCase() === 'skill.md') abs = path.dirname(abs);
    const norm = normalizeFsPath(abs);
    if (norm === normalizeFsPath(copy.dir)) return true;
    const real = realpathSafe(abs);
    return Boolean(real && normalizeFsPath(real) === copy.normReal);
  }
  return false;
}

export function resolveExplicitSource(source, name, trusted, copies) {
  const match = trusted.find((copy) => matchesSource(copy, source));
  if (match) return { match };

  const rejected = copies.find((copy) => matchesSource(copy, source));
  if (rejected?.inTrustedRoot) {
    return { code: 'SOURCE_READ_ERROR', error: `--source ${source} cannot be read (${rejected.reason})` };
  }
  if (rejected) {
    return {
      code: 'SOURCE_NOT_FOUND',
      error: `--source ${source} names a copy outside the trusted skill roots (${rejected.reason})`,
    };
  }
  const scopes = (trusted.length ? trusted : copies).map((copy) => copy.scopeId).join(', ') || 'none';
  return { code: 'SOURCE_NOT_FOUND', error: `--source ${source} matches no copy of ${name} (scopes: ${scopes})` };
}

export function insufficientCopiesReason(copies, untrusted) {
  if (copies.length < 2) return 'Fewer than 2 physical copies; nothing to resolve';
  if (untrusted.some((copy) => copy.readOnlyPluginCache)) {
    return 'The conflicting copy lives in the read-only Claude plugin cache and cannot be synced; keep one copy, remove the local copy, or disable the duplicate plugin';
  }
  const failed = untrusted.filter((copy) => copy.inTrustedRoot);
  if (!failed.length) return 'Fewer than 2 copies sit in a trusted global skill root; resolve the others by hand';
  const count = failed.length === 1 ? 'a copy' : `${failed.length} copies`;
  const reasons = failed.map((copy) => `${copy.scopeId}: ${copy.reason}`).join('; ');
  return `Could not read ${count} in a trusted global skill root (${reasons}); resolve by hand`;
}
