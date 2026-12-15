// Pure normalization, path-containment, fingerprinting, and decision-partitioning helpers
// for detected AI harness settings advisor evaluation and apply (#895).

import path from 'node:path';
import { getCodexHome, normalizeFsPath } from './platform.js';
import { isRemoteOrWslUncPath } from './ecosystem/shared.js';
import { scrubAdvisorSecretText, sha256Text } from './advisor-patchers.js';
import { resolveAdvisorXdgConfigHome } from './advisor-harness-catalog.js';

/**
 * Normalize flexible detected-harness input (`HarnessItem[]`, `string[]`, or `Set<string>`)
 * into a sorted list of lowercase detected catalog harness IDs.
 *
 * @param {unknown} detectedHarnesses
 * @returns {string[]}
 */
export function extractDetectedHarnessIds(detectedHarnesses) {
  if (!detectedHarnesses) return [];
  const rawList =
    detectedHarnesses instanceof Set
      ? [...detectedHarnesses]
      : Array.isArray(detectedHarnesses)
        ? detectedHarnesses
        : [];
  const out = new Set();
  for (const entry of rawList) {
    if (typeof entry === 'string') {
      const id = entry.trim().toLowerCase();
      if (id) out.add(id);
    } else if (entry && typeof entry === 'object') {
      const obj = /** @type {Record<string, any>} */ (entry);
      if (obj.installed === false || obj.ignored === true) continue;
      if (obj.installed === true || obj.detected === true) {
        const id = typeof obj.id === 'string' ? obj.id.trim().toLowerCase() : '';
        if (id) out.add(id);
      }
    }
  }
  return [...out].sort();
}

export function resolveRecommendationConfigPath(rec, pathCtx) {
  const raw = typeof rec.configPath === 'function' ? rec.configPath(pathCtx) : String(rec.configPath || '');
  if (isRemoteOrWslUncPath(raw)) return raw;
  return path.resolve(raw);
}

export function sanitizeDetectedValue(value) {
  if (value === undefined || value === null) return value;
  if (typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') return scrubAdvisorSecretText(value);
  return '[redacted-object]';
}

function stableSerializeValue(value, seen = new Set(), depth = 0) {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'object') {
    if (depth >= 32) return '"[max-depth]"';
    if (seen.has(value)) return '"[circular]"';
    seen.add(value);
    const out = Array.isArray(value)
      ? `[${value.map((item) => stableSerializeValue(item, seen, depth + 1)).join(',')}]`
      : `{${Object.keys(value)
          .sort()
          .map((k) => `${JSON.stringify(k)}:${stableSerializeValue(/** @type {Record<string, unknown>} */ (value)[k], seen, depth + 1)}`)
          .join(',')}}`;
    seen.delete(value);
    return out;
  }
  return JSON.stringify(String(value));
}

export function fingerprintDetectedValue(value) {
  return sha256Text(stableSerializeValue(value));
}

function isPathWithinRootNative(targetPath, rootDir) {
  const absTarget = path.resolve(targetPath);
  const absRoot = path.resolve(rootDir);
  const rel = path.relative(normalizeFsPath(absRoot), normalizeFsPath(absTarget));
  if (rel === '') return true;
  if (path.isAbsolute(rel)) return false;
  return rel !== '..' && !rel.startsWith(`..${path.sep}`);
}

export function findContainingStandardBackupRoot(targetPath, { homeDir, env, platform }) {
  if (!targetPath || isRemoteOrWslUncPath(targetPath)) return null;
  const isRootDir = (p) => {
    const abs = path.resolve(p);
    return normalizeFsPath(abs) === normalizeFsPath(path.parse(abs).root);
  };
  const candidates = [homeDir, getCodexHome(homeDir, env), resolveAdvisorXdgConfigHome(homeDir, env, platform)];
  if (platform === 'win32') {
    if (typeof env?.APPDATA === 'string' && env.APPDATA.trim()) candidates.push(env.APPDATA.trim());
    if (typeof env?.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim()) candidates.push(env.LOCALAPPDATA.trim());
  }
  for (const root of candidates) {
    if (!root || isRemoteOrWslUncPath(root) || isRootDir(root)) continue;
    if (isPathWithinRootNative(targetPath, root)) return path.resolve(root);
  }
  return null;
}

export function scrubAdviseInstructions(raw, format) {
  const snippet = scrubAdvisorSecretText(raw?.snippet || '', { format });
  const command = raw?.command ? scrubAdvisorSecretText(String(raw.command), {}) : null;
  const docsUrl = typeof raw?.docsUrl === 'string' && raw.docsUrl.trim() ? raw.docsUrl.trim() : null;
  return { snippet, command, docsUrl };
}

export function normalizeDecisionEntries(decisionsOrItems) {
  /** @type {Array<{ id: string, decision: 'accepted' | 'kept' | 'dismissed' | 'skipped' }>} */
  const out = [];
  if (Array.isArray(decisionsOrItems)) {
    for (const entry of decisionsOrItems) {
      if (typeof entry === 'string') {
        out.push({ id: entry.trim().toLowerCase(), decision: 'accepted' });
      } else if (entry && typeof entry === 'object') {
        const rec = /** @type {Record<string, any>} */ (entry);
        const id = typeof rec.id === 'string' ? rec.id.trim().toLowerCase() : '';
        if (!id) continue;
        const d = typeof rec.decision === 'string' ? rec.decision.trim().toLowerCase() : 'accepted';
        if (d === 'accepted' || d === 'kept' || d === 'dismissed' || d === 'skipped') {
          out.push({ id, decision: d });
        }
      }
    }
    return out;
  }
  if (decisionsOrItems && typeof decisionsOrItems === 'object') {
    for (const [k, v] of Object.entries(decisionsOrItems)) {
      const id = k.trim().toLowerCase();
      const d = typeof v === 'string' ? v.trim().toLowerCase() : '';
      if (id && (d === 'accepted' || d === 'kept' || d === 'dismissed' || d === 'skipped')) {
        out.push({ id, decision: d });
      }
    }
  }
  return out;
}

export function snapshotContainsTarget(snapshot, targetPath) {
  const entries = Array.isArray(snapshot?.entries) ? snapshot.entries : [];
  const want = normalizeFsPath(path.resolve(targetPath));
  return entries.some((e) => typeof e?.path === 'string' && normalizeFsPath(path.resolve(e.path)) === want);
}

/**
 * Partition normalized decisions into auto-apply queue vs advise-only/kept/dismissed/skipped buckets.
 * @param {Array<{ id: string, decision: 'accepted' | 'kept' | 'dismissed' | 'skipped' }>} entries
 * @param {Map<string, import('./advisor-harnesses.js').PendingHarnessRecommendation>} evalById
 */
export function partitionHarnessDecisions(entries, evalById) {
  /** @type {import('./advisor-harnesses.js').PendingHarnessRecommendation[]} */
  const autoApplyQueue = [];
  /** @type {Array<{ id: string, decision: 'accepted' | 'kept' | 'dismissed' }>} */
  const decisionRecords = [];
  /** @type {string[]} */
  const adviseOnlyAccepted = [];
  /** @type {string[]} */
  const kept = [];
  /** @type {string[]} */
  const dismissed = [];
  /** @type {string[]} */
  const skipped = [];

  for (const entry of entries) {
    const ev = evalById.get(entry.id);
    if (!ev) continue;
    if (entry.decision === 'skipped') {
      skipped.push(ev.id);
    } else if (entry.decision === 'kept') {
      kept.push(ev.id);
      decisionRecords.push({ id: ev.id, decision: 'kept' });
    } else if (entry.decision === 'dismissed') {
      dismissed.push(ev.id);
      decisionRecords.push({ id: ev.id, decision: 'dismissed' });
    } else if (ev.applyMode === 'auto-apply') {
      autoApplyQueue.push(ev);
    } else {
      adviseOnlyAccepted.push(ev.id);
      decisionRecords.push({ id: ev.id, decision: 'accepted' });
    }
  }
  return { autoApplyQueue, decisionRecords, adviseOnlyAccepted, kept, dismissed, skipped };
}
