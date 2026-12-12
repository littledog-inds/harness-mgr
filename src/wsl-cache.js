export function parseWslCache(raw) {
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
