// Doctor submodule: installed catalog LSPs that a detected harness does not use (#631).

import { getCatalogLspWiring } from '../ecosystem/lsp-wiring.js';
import { detectLspInstallHarnesses, LSP_HARNESS_LABELS } from '../lsp-install.js';

/**
 * One `lsp-unwired` item per healthy catalog LSP that is missing from a detected LSP-capable harness
 * (OpenCode `lsp`, Claude Code `lspServers`). The Tier 2 fix wires it in after a backup.
 *
 * @param {any[]} lsps Scanned LSP records.
 * @param {{ homeDir?: string, installedHarnessIds?: string[] }} [opts]
 */
export function collectLspUnwiredItems(lsps, opts = {}) {
  const detected = detectLspInstallHarnesses(opts).filter((h) => h.detected);
  if (detected.length === 0) return [];
  const items = [];
  for (const l of lsps || []) {
    if (!l || typeof l !== 'object' || l.broken || l.workspaceRelative || !l.path || !getCatalogLspWiring(l.id)) continue;
    const wired = new Set(Array.isArray(l.configuredIn) ? l.configuredIn : []);
    const missing = detected.filter((h) => !wired.has(LSP_HARNESS_LABELS[h.id]));
    if (missing.length === 0) continue;
    const labels = missing.map((h) => h.label).join(' and ');
    items.push({
      key: `lsp-unwired:${l.id}`,
      kind: 'lsp-unwired',
      severity: 'warn',
      title: `LSP ${l.name} not wired`,
      subtitle: 'not wired',
      detail: `${l.name} is installed, but ${labels} ${missing.length > 1 ? 'do' : 'does'} not use it. The Doctor fix adds it to their LSP config after a backup.`,
      harness: missing[0].label,
      path: l.path,
      sizeBytes: 0,
      lsp: l,
      missingHarnesses: missing.map((h) => h.id),
      discoverQuery: l.command || l.name,
      actions: ['preview', 'discover'],
    });
  }
  return items;
}
