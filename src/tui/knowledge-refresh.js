import { HARNESS_CATALOG } from '../catalog.js';
import { activeKnowledge, applyHarnessKnowledge } from '../knowledge-consumers.js';
import { resolveInstallAction } from '../scanner/update-actions.js';

const packageFields = ['npmPackages', 'brewCask', 'brewFormula', 'wingetId'];
const fields = [...packageFields, 'githubRepo', 'homepage', 'knownBrokenVersions', 'latestSource',
  'defaultInstall', 'knowledgeInstallUnix', 'installWin', 'installMac', 'installLinux', 'knowledgeOverride'];

function changed(a, b) {
  return JSON.stringify(a) !== JSON.stringify(b);
}

// A scan establishes package ownership. Never reuse that decision for a different package or installer.
export function refreshKnowledgeRows(state, patches) {
  let updated = false;
  const byId = new Map(patches.map(h => [h.id, h]));
  function update(row, guest) {
    const patch = byId.get(row.id);
    if (!patch && !row.knowledgeOverride && !row.knownBrokenVersions) return;
    const base = HARNESS_CATALOG.find(h => h.id === row.id);
    if (!base || (row.custom && !row.knowledgeCustomFields)) return;
    const next = applyHarnessKnowledge(row, patch, base);
    if (!patch && !row.knowledgeOverride) {
      if (!row.knowledgeCustomFields?.includes('knownBrokenVersions')) {
        delete row.knownBrokenVersions;
        updated = true;
      }
      return;
    }
    if (row.installed && row.npmPackage && row.latestSource?.pkg === row.npmPackage) next.latestSource = row.latestSource;
    if (!row.installed && next.npmPackages) row.npmPackage = next.npmPackages[0] || null;
    if (changed(row.latestSource, next.latestSource)) {
      row.latestVersion = null;
      row.latestCheckedAt = null;
      row.updateStatus = 'unknown';
      row.outdated = false;
    }
    if (!guest) next.defaultInstall = resolveInstallAction(next);
    const installerChanged = changed(row.defaultInstall, next.defaultInstall);
    const packageChanged = packageFields.some(key => changed(row[key], next[key]));
    if (row.installed && (installerChanged || packageChanged)) {
      if (!guest) row.fixArchAction = null;
      const note = 'Package or installer changed. Refresh local inventory before updating.';
      if (guest) {
        row.updateLabel = null;
        row.updateNote = note;
      } else if (row.reinstallUpdates || packageChanged || !row.updateAction?.cmd) {
        row.updateAction = { cmd: null, args: [], label: 'Refresh required', note, requiresRescan: true };
      }
    }
    for (const key of fields) {
      if (changed(row[key], next[key])) updated = true;
      if (Object.hasOwn(next, key)) row[key] = next[key];
      else delete row[key];
    }
  }
  for (const h of state.harnesses || []) update(h, false);
  for (const scan of state.wslScans instanceof Map ? state.wslScans.values() : Object.values(state.wslScans || {})) {
    for (const h of scan?.harnesses || []) update(h, true);
  }
  return updated;
}

export function resetKnowledgeRows(state, resetDoctor) {
  state.knowledgeGeneration = (state.knowledgeGeneration || 0) + 1;
  refreshKnowledgeRows(state, activeKnowledge(true).harnesses || []);
  resetDoctor?.();
}
