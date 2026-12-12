/**
 * Duplicate-hook annotation for `scanHooksAndPlugins` (#635).
 *
 * Cross-file: items that share harness/kind/event/name across config files get `paths`,
 * `copyHashes`, and `duplicateStatus` (`identical` | `override` | `unverified`).
 * Same-file: identical entries inside one config file get `sameFileDuplicates` (copy count),
 * `sameFileSignature` (definition hash), and `duplicateStatus: 'identical'`.
 */
import { normalizeFsPath } from '../platform.js';
import {
  classifyDuplicateStatus,
  deduplicatePhysicalCopies,
  hasConfirmedPrefixDifference,
  hashTextNormalized,
  isProtectedAuthFile,
  readFileHashInfoSingleFd,
  resolveSymlinkTargetSafe,
} from './shared.js';

/**
 * @param {any[]} items
 * @param {{ rawSigByItem: WeakMap<object, string>, fileBackedItems: WeakSet<object> }} meta
 */
export function annotateHookDuplicates(items, { rawSigByItem, fileBackedItems }) {
  // Compute duplicate-hook peer metadata across Global vs Workspace scopes for identical/override hooks
  const hookGroups = new Map();
  for (const item of items) {
    const groupKey = `${item.harness}|${item.kind}|${item.event || ''}|${String(item.name || '').toLowerCase()}`;
    if (!hookGroups.has(groupKey)) hookGroups.set(groupKey, []);
    hookGroups.get(groupKey).push(item);
  }
  const dedupeCopyRecords = (list) => {
    const recs = [];
    const seen = new Set();
    for (const eh of list) {
      if (!eh.path || seen.has(eh.norm)) continue;
      seen.add(eh.norm);
      recs.push({
        path: eh.path,
        scope: eh.entry.scope || 'Global',
        hash: eh.hash,
        ...(eh.truncated ? { truncated: true } : {}),
      });
    }
    return recs;
  };
  for (const group of hookGroups.values()) {
    const entriesWithHash = group.map((entry) => {
      const p = entry.path || '';
      const norm = normalizeFsPath(p);
      const isStructuredCfg = /\.(?:json|jsonc|toml|ya?ml)$/i.test(p);
      let hash = rawSigByItem.get(entry) || null;
      let truncated = false;
      if (!hash) {
        if (fileBackedItems.has(entry)) {
          if (p) {
            const realTarget = resolveSymlinkTargetSafe(p);
            if (realTarget && !isProtectedAuthFile(p) && !isProtectedAuthFile(realTarget)) {
              const info = readFileHashInfoSingleFd(realTarget);
              hash = info.hash;
              truncated = info.truncated;
            }
          }
        } else if (entry.command) {
          hash = hashTextNormalized(`${entry.enabled !== false}:${entry.command}`);
        } else if (isStructuredCfg) {
          hash = hashTextNormalized(`${entry.kind}:${entry.name}:${entry.enabled !== false}`);
        } else if (p) {
          const realTarget = resolveSymlinkTargetSafe(p);
          if (realTarget && !isProtectedAuthFile(p) && !isProtectedAuthFile(realTarget)) {
            const info = readFileHashInfoSingleFd(realTarget);
            hash = info.hash;
            truncated = info.truncated;
          }
        }
      }
      return { entry, path: p, norm, hash, truncated };
    });
    const allCopyHashes = dedupeCopyRecords(entriesWithHash);
    if (allCopyHashes.length <= 1) continue;
    const allPaths = allCopyHashes.map((c) => c.path);

    const byHash = new Map();
    for (const eh of entriesWithHash) {
      if (!eh.hash) continue;
      if (!byHash.has(eh.hash)) byHash.set(eh.hash, []);
      byHash.get(eh.hash).push(eh);
    }
    const markedIdentical = new Set();
    for (const hashGroup of byHash.values()) {
      const copyHashes = dedupeCopyRecords(hashGroup);
      if (copyHashes.length > 1) {
        const hashPaths = copyHashes.map((c) => c.path);
        for (const eh of hashGroup) {
          eh.entry.paths = hashPaths;
          eh.entry.copyHashes = copyHashes;
          eh.entry.duplicateStatus = 'identical';
          markedIdentical.add(eh.entry);
        }
      }
    }
    const remaining = entriesWithHash.filter((eh) => !markedIdentical.has(eh.entry));
    if (remaining.length > 0 && (markedIdentical.size > 0 || remaining.length > 1)) {
      const groupStatus = classifyDuplicateStatus(allCopyHashes);
      for (const eh of remaining) {
        const entryStatus =
          markedIdentical.size > 0
            ? eh.hash
              ? 'override'
              : hasConfirmedPrefixDifference(deduplicatePhysicalCopies(allCopyHashes))
                ? 'override'
                : 'unverified'
            : groupStatus;
        eh.entry.paths = allPaths;
        eh.entry.copyHashes = allCopyHashes;
        eh.entry.duplicateStatus = entryStatus;
        if (eh.truncated || allCopyHashes.some((c) => c.truncated)) {
          eh.entry.truncated = true;
        }
      }
    }
  }

  annotateSameFileDuplicates(items, rawSigByItem, fileBackedItems);
}

function annotateSameFileDuplicates(items, rawSigByItem, fileBackedItems) {
  const groups = new Map();
  for (const item of items) {
    if (item.kind !== 'hook' || !item.path || fileBackedItems.has(item)) continue;
    const sig = rawSigByItem.get(item);
    if (!sig) continue;
    const key = `${item.harness}\0${normalizeFsPath(item.path)}\0${sig}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    for (const item of group) {
      item.sameFileDuplicates = group.length;
      // Content hash of the hook definition (never the definition itself), so Doctor keeps distinct groups apart.
      item.sameFileSignature = rawSigByItem.get(item);
      if (!item.duplicateStatus) item.duplicateStatus = 'identical';
      if (!Array.isArray(item.paths) || item.paths.length === 0) item.paths = [item.path];
    }
  }
}
