/**
 * Doctor items for broken and duplicate hooks (#635), shared by the doctor worker and
 * the in-process ecosystem health pass so both report the same findings.
 */
import { normalizeFsPath } from '../platform.js';

function brokenSubtitle(issueText) {
  if (/not executable/i.test(issueText)) return 'not executable';
  if (/not found on PATH/i.test(issueText)) return 'command not found';
  if (/unset variable/i.test(issueText)) return 'unset variable';
  if (/invalid|parse|json|toml/i.test(issueText)) return 'invalid config';
  return 'broken hook';
}

function sameFileCount(h) {
  return Number.isInteger(h.sameFileDuplicates) && h.sameFileDuplicates > 1 ? h.sameFileDuplicates : 1;
}

function formatDuplicateDetail(locations) {
  if (locations.length === 1) {
    const [{ rawPath, count }] = locations;
    return `Identical hook defined ${count} times in ${rawPath}.`;
  }
  const parts = locations.map(({ rawPath, count }) => (count > 1 ? `${rawPath} ×${count}` : rawPath));
  return `Identical hook defined in ${locations.length} locations (${parts.join(', ')}).`;
}

/**
 * @param {any[] | null | undefined} hooks `ecosystem.hooks` from `scanHooksAndPlugins`
 * @returns {{ items: any[], brokenHooks: any[] }}
 */
export function collectHookHealthItems(hooks) {
  const items = [];
  const brokenHooks = [];
  const duplicateHookGroups = new Map();

  for (const h of hooks || []) {
    if (!h || typeof h !== 'object') continue;
    if (h.kind === 'statusline') continue; // Reported separately by collectStatuslineDoctorItems.
    if (h.enabled === false || h.disabled === true || h.status === 'disabled') continue;
    const harnessLabel = h.harness || h.harnessId || 'unknown';
    if (h.broken || h.status === 'broken') {
      brokenHooks.push(h);
      const issueText = h.issue || 'Hook script is missing, invalid, or not executable.';
      items.push({
        key: `hook-broken:${h.id || `${harnessLabel}:${h.name}`}`,
        kind: 'hook-broken',
        severity: 'error',
        title: `Hook ${h.name || h.event || 'unnamed'} (${harnessLabel})`,
        subtitle: brokenSubtitle(issueText),
        detail: `${issueText}${h.command ? ` — ${h.command}` : ''}`,
        harness: harnessLabel,
        path: h.path || null,
        sizeBytes: 0,
        hook: h,
        actions: h.path ? ['open-config', 'preview'] : [],
      });
      continue;
    }

    const count = sameFileCount(h);
    const crossFile = h.duplicateStatus === 'identical' && Array.isArray(h.paths) && h.paths.length > 1;
    if (!crossFile && count <= 1) continue;

    /** @type {Map<string, string>} */
    const locMap = new Map();
    // A same-file-only duplicate names its own file only: `h.paths` may list override peers that differ.
    const candidatePaths = crossFile ? [...h.paths, ...(h.path ? [h.path] : [])] : h.path ? [h.path] : [];
    for (const rawP of candidatePaths) {
      if (typeof rawP !== 'string' || !rawP) continue;
      const norm = normalizeFsPath(rawP);
      if (!norm || locMap.has(norm)) continue;
      locMap.set(norm, rawP);
    }
    if (locMap.size === 0 || (locMap.size === 1 && count <= 1)) continue;

    const hashes = Array.isArray(h.copyHashes)
      ? [...new Set(h.copyHashes.map((c) => c?.hash).filter((x) => typeof x === 'string' && x.length > 0))].sort()
      : [];
    const contentSig =
      !crossFile && typeof h.sameFileSignature === 'string' && h.sameFileSignature
        ? `sig:${h.sameFileSignature}`
        : hashes.length > 0 ? `hash:${hashes.join(',')}` : typeof h.command === 'string' && h.command ? `cmd:${h.command}` : '';
    const sortedNormPaths = [...locMap.keys()].sort().join('\0');
    const groupKey = `${harnessLabel}\0${h.kind || 'hook'}\0${h.event || ''}\0${String(h.name || '').toLowerCase()}\0${contentSig}\0${sortedNormPaths}`;

    let group = duplicateHookGroups.get(groupKey);
    if (!group) {
      group = { representative: h, harnessLabel, locations: new Map(), editRefs: [] };
      duplicateHookGroups.set(groupKey, group);
    }
    if (h.editRef) group.editRefs.push(h.editRef);
    const ownNorm = h.path ? normalizeFsPath(h.path) : null;
    for (const [norm, rawPath] of locMap.entries()) {
      const prev = group.locations.get(norm);
      const locCount = norm === ownNorm ? count : 1;
      group.locations.set(norm, { rawPath, count: Math.max(prev?.count || 1, locCount) });
    }
  }

  const usedHookDupKeys = new Set();
  for (const group of duplicateHookGroups.values()) {
    const h = group.representative;
    const locations = [...group.locations.values()];
    if (locations.length === 1 && locations[0].count <= 1) continue;
    const paths = locations.map((l) => l.rawPath);
    const primaryPath = h.path || paths[0] || null;
    const baseKey = `hook-dup:${h.id || `${group.harnessLabel}:${h.name}`}`;
    let key = baseKey;
    let suffix = 2;
    while (usedHookDupKeys.has(key)) {
      key = `${baseKey}:${suffix++}`;
    }
    usedHookDupKeys.add(key);
    const sameFile = locations.length === 1;
    items.push({
      key,
      kind: 'hook-duplicate',
      severity: 'warn',
      title: `Hook ${h.name || h.event || 'unnamed'} (identical duplicate)`,
      subtitle: sameFile ? 'identical, same file' : 'identical',
      detail: formatDuplicateDetail(locations),
      harness: group.harnessLabel,
      path: primaryPath,
      paths,
      sizeBytes: 0,
      hook: { ...h, paths },
      ...(sameFile && group.editRefs.length === locations[0].count &&
        group.editRefs.every((ref) => ref.signature === group.editRefs[0].signature)
        ? { duplicateRefs: group.editRefs } : {}),
      actions: primaryPath ? ['open-config', 'preview'] : [],
    });
  }

  return { items, brokenHooks };
}
