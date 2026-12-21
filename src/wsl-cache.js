export function parseWslCache(raw, catalog = []) {
  const current = new Map(catalog.map(h => [h.id, h]));
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const normalized = {};
    for (const [distro, entry] of Object.entries(parsed)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const hasLspsArray = Array.isArray(entry.lsps);
      const lspsScanned =
        typeof entry.lspsScanned === 'boolean' ? entry.lspsScanned : hasLspsArray;
      normalized[distro] = {
        ...entry,
        distro: entry.distro || distro,
        // Older caches guessed the installer (#632) or ran npm from PATH (#746).
        harnesses: Array.isArray(entry.harnesses)
          ? entry.harnesses.map((h) => {
              if (!h || typeof h !== 'object') return h;
              const live = current.get(h.id);
              if (h.knownBrokenVersions || h.knowledgeOverride || live?.knowledgeOverride) {
                const stale = !live || JSON.stringify(h.npmPackages) !== JSON.stringify(live.npmPackages) ||
                  h.latestSource?.pkg !== live.latestSource?.pkg;
                h = { ...h, knownBrokenVersions: live?.knownBrokenVersions };
                if (stale) return { ...h, updateLabel: null, updateNote: 'Package changed. Rescan this distro before updating.' };
              }
              if (!h.updateOwner || (h.updateOwner === 'npm' && typeof h.updateLabel === 'string' && h.updateLabel.startsWith('npm '))) {
                return { ...h, updateOwner: h.updateOwner || 'unknown', updateLabel: null, updateNote: 'Rescan this distro to find the update command.' };
              }
              return h;
            })
          : [],
        lsps: hasLspsArray ? entry.lsps : [],
        lspsScanned,
      };
    }
    return normalized;
  } catch {
    return {};
  }
}
