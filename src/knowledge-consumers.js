import { installActionRunsOn, classifyInstallActionPlatform } from './install-action-platform.js';
import { getActiveKnowledge } from './knowledge.js';
import { validateInstallAction } from './registry.js';
import { IS_WSL } from './platform.js';
import { compareSemver } from './versions.js';

let snapshot;

/** Share one read across synchronous consumers (including all skills in one Doctor scan).
 * @returns {Record<string, any>}
 */
export function activeKnowledge(fresh = false) {
  if (fresh || !snapshot) {
    try {
      snapshot = getActiveKnowledge().resolved;
    } catch {
      // A missing or unreadable bundle must not break offline inventory.
      snapshot = {};
    }
    queueMicrotask(() => { snapshot = null; });
  }
  return snapshot;
}

export function hostPlatform(platform = process.platform, isWsl = platform === 'linux' && IS_WSL) {
  return isWsl ? 'wsl' : platform;
}

export function appliesOn(rule, platform) {
  return !rule.platforms || (Array.isArray(rule.platforms) && rule.platforms.includes(platform));
}

/** Inclusive lower and exclusive upper bounds. Also accept exact releases and comparator lists. */
export function matchesVersion(rule, version) {
  if (Array.isArray(rule.versions)) return rule.versions.some(v => compareSemver(version, v) === 0);
  const range = rule.versionRange ?? rule.range ?? rule.version;
  if (typeof range === 'string') {
    if (range === '*') return true;
    return range.trim().split(/\s+/).every(term => {
      const [, op, bound] = /^(>=|<=|>|<|=)?(v?\d[^\s]*)$/.exec(term) || [];
      const cmp = bound && compareSemver(version, bound);
      if (cmp == null) return false;
      if (op === '>=') return cmp >= 0;
      if (op === '<=') return cmp <= 0;
      if (op === '>') return cmp > 0;
      if (op === '<') return cmp < 0;
      return cmp === 0;
    });
  }
  const min = range?.min ?? rule.minVersion;
  const max = range?.max ?? rule.maxVersion;
  if (range != null && !min && !max) return false;
  return (!min || [0, 1].includes(compareSemver(version, min))) &&
    (!max || compareSemver(version, max) === -1);
}

/** Match both the installed release and the proposed update, including WSL guest rows. */
export function brokenWarnings(item, platform = hostPlatform(), state = null) {
  const guest = item?.kind === 'wsl-harness';
  const distro = item?.distro?.name || item?.harness?.distro;
  const scans = state?.wslScans;
  const scan = guest ? (scans instanceof Map ? scans.get(distro) : scans?.[distro]) : null;
  const row = guest ? scan?.harnesses?.find(h => h.id === item.harness?.id) || item.harness : item;
  if (!row || row.installed === false) return [];
  const host = state?.harnesses?.find(h => h.id === row.id);
  const rules = host && !guest ? host.knownBrokenVersions : host?.knownBrokenVersions ?? row.knownBrokenVersions;
  if (!guest && host?.installed === false) return [];
  const installed = guest || !host ? row.installedVersion : host.installedVersion;
  if (!Array.isArray(rules)) return [];
  const target = row.distro || item.kind === 'wsl-harness' ? 'wsl' : platform;
  const warnings = [];
  for (const version of new Set([installed, host ? host.latestVersion : row.latestVersion])) {
    if (compareSemver(version, version) !== 0) continue;
    for (const rule of rules) {
      if (!rule?.reason || !appliesOn(rule, target) || !matchesVersion(rule, version)) continue;
      const fix = rule.fixedIn ? ' Fixed in ' + rule.fixedIn + '.' : '';
      warnings.push(`${row.id} ${version} (${target}) known broken: ${rule.reason}${fix}${rule.docsUrl ? ' ' + rule.docsUrl : ''}`);
    }
  }
  return warnings;
}

export function warningFields(row) {
  const warnings = brokenWarnings(row);
  return warnings.length ? { warnings } : {};
}

export function deprecationNotices(item, rules = activeKnowledge().deprecations, platform = hostPlatform()) {
  const row = item?.kind === 'wsl-harness' ? item.harness : item;
  if (!row?.id || !Array.isArray(rules)) return [];
  return rules.filter(rule => {
    const id = rule.targetId ?? rule.harnessId ?? rule.id;
    const kind = rule.targetKind;
    const rowKind = row.itemKind || row.discoverKind || row.kind;
    return (id === row.id || id === row.desktopId) && (!kind || kind === rowKind ||
      (kind === 'harness' && (!rowKind || ['cli', 'tui', 'harness'].includes(rowKind)))) &&
      appliesOn(rule, row.distro ? 'wsl' : platform);
  }).map(rule => {
    const sunset = rule.sunsetAt ?? rule.sunsetDate ?? rule.sunset;
    const replacement = rule.replacementId ?? rule.replacement;
    return ['Deprecated:', rule.message, sunset && 'Sunset: ' + sunset, replacement && 'Use ' + replacement, rule.docsUrl]
      .filter(Boolean).join(' ');
  });
}

export function hasKnowledgeInstaller(patch, platform, brewCmd) {
  if (!patch) return false;
  const key = platform === 'win32' ? 'installWin' : platform === 'darwin' ? 'installMac' : 'installLinux';
  return [patch[key], platform !== 'win32' && patch.installUnix, patch.defaultInstall || patch.install].some(raw => {
    const action = validateInstallAction(raw);
    return installActionRunsOn(action, platform) && (action.cmd !== 'brew' || Boolean(brewCmd));
  });
}

// Scans replace defaultInstall with the selected platform command. Keep the configured
// default through row spreads without adding it to JSON output or cache records.
const configuredDefault = Symbol('configuredDefault');
const metadata = ['npmPackages', 'brewCask', 'brewFormula', 'wingetId', 'githubRepo', 'homepage', 'knownBrokenVersions'];
const overriddenFields = [...metadata, 'knowledgeInstallUnix', 'latestSource', 'installWin', 'installMac', 'installLinux', 'defaultInstall'];

/** Rebuild from the original catalog when a previous pack supplied any fields.
 * Keep scanned state and user-configured installers intact.
 */
export function applyHarnessKnowledge(entry, patch, original = null) {
  if (entry.custom && (!entry.knowledgeCustomFields || !original)) return entry;
  if (entry.custom) {
    const inherited = applyHarnessKnowledge(original, patch);
    const next = { ...entry };
    if (entry.knowledgeCustomFields.includes('defaultInstall')) next.defaultInstall = entry[configuredDefault] ?? null;
    for (const key of overriddenFields) {
      if (entry.knowledgeCustomFields.includes(key)) continue;
      if (Object.hasOwn(inherited, key)) next[key] = inherited[key];
      else delete next[key];
    }
    if (patch) next.knowledgeOverride = true;
    else delete next.knowledgeOverride;
    return next;
  }
  if (entry.knowledgeOverride && original) {
    entry = { ...entry };
    delete entry.knowledgeOverride;
    for (const key of overriddenFields) {
      if (Object.hasOwn(original, key)) entry[key] = original[key];
      else delete entry[key];
    }
  }
  if (!patch) return entry;
  const next = { ...entry, knowledgeOverride: true };
  for (const key of metadata) {
    if (patch[key] != null) next[key] = patch[key];
  }
  if (patch.npmPackages?.length && entry.latestSource?.type === 'npm') {
    next.latestSource = { ...entry.latestSource, pkg: patch.npmPackages[0] };
  }
  if (patch.githubRepo && entry.latestSource?.repo === entry.githubRepo) {
    next.latestSource = { ...entry.latestSource, repo: patch.githubRepo };
  }
  const unix = validateInstallAction(patch.installUnix);
  if (unix) next.knowledgeInstallUnix = unix;
  const fallback = validateInstallAction(patch.defaultInstall || patch.install);
  if (fallback && classifyInstallActionPlatform(fallback) === 'generic') next.defaultInstall = fallback;
  for (const [key, os] of [['installWin', 'win32'], ['installMac', 'darwin'], ['installLinux', 'linux']]) {
    const candidates = [patch[key], os !== 'win32' && patch.installUnix, patch.defaultInstall || patch.install];
    for (const raw of candidates) {
      const action = validateInstallAction(raw);
      if (!action || !installActionRunsOn(action, os)) continue;
      next[key] = action;
      break;
    }
  }
  return next;
}

/** Track user precedence separately from the resolved platform installer. */
export function customKnowledgeFields(raw) {
  const explicit = overriddenFields.filter(key => Object.hasOwn(raw, key));
  for (const [key, os] of [['installWin', 'win32'], ['installMac', 'darwin'], ['installLinux', 'linux']]) {
    if (raw.defaultInstall?.cmd && installActionRunsOn(raw.defaultInstall, os)) explicit.push(key);
  }
  return { knowledgeCustomFields: explicit, [configuredDefault]: raw.defaultInstall };
}
