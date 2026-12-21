import { deprecationNotices } from '../knowledge-consumers.js';
import { resolveStatusBadgeKey } from '../status-vocab.js';
export { resolveStatusBadgeKey };
import os from 'node:os';
import { asciiPathEllipsis } from '../text.js';
import { memoDerived, deriveFilterVariant } from './derived.js';
import { IS_WIN, normalizeFsPath } from '../platform.js';
import { getDoctorDisplayItems } from './doctor.js';
import { getSelectedDoctorBatchItems } from './doctor-batch.js';
import {
  formatSkillVersionTag,
  resolveSkillDuplicateStatus,
  getEcosystemItems,
} from './ecosystem.js';
import {
  truncateVisible,
  sliceVisible,
  visibleLength,
  sanitizeText,
  getIconMode,
} from '../ansi.js';
import { HARNESS_CATALOG } from '../catalog.js';
import {
  applyDiscoverCategoryLimit,
  applyDiscoverLens,
  filterDiscoverBySubCategory,
  getSubCategoriesForKind,
  isEntrySupportedInEnvironment,
} from '../discover.js';
import { filterDiscoverByFeed } from '../discover-subscriptions.js';
import { compareSemver } from '../versions.js';
import { isNonActionableUtility } from '../utilities.js';
import {
  ALL_TABS,
  TAB_SORTS,
  getCanonicalTabIndex,
  getEffectiveUi,
  getVisibleTabs,
  getTabId,
  isDiscoverBreakdownEnabled,
  getActiveDiscoverSubCategory,
  itemKey,
  batchKeyForItem,
  isBatchSelectableItem,
  resolveResolvablePathDir,
} from './state.js';

export { formatSkillVersionTag, resolveSkillDuplicateStatus };

export function getInstalledList(state) {
  return (state?.harnesses || []).filter((h) => h && h.installed);
}

/**
 * Unified Installed inventory (#86): aligns all 6 Discover item types —
 * CLI/TUI Harnesses, Desktop Apps, Utilities, MCP Servers, Agent Skills, and LSPs.
 */
function normalizeSkillVersionScalar(raw) {
  if (typeof raw !== 'string') return null;
  const clean = sanitizeText(raw).trim().slice(0, 64);
  return clean || null;
}

export function normalizeSkillVersionKey(raw) {
  const clean = normalizeSkillVersionScalar(raw);
  if (!clean) return null;
  return clean.replace(/^v(?=\d)/i, '').replace(/^git:/i, '@').toLowerCase();
}


function isSkillDoctorDiagnostic(diag) {
  return Boolean(diag && (diag.kind === 'skill-override' || diag.kind === 'skill-duplicate' || diag.largeSkill));
}

export function findMatchingSkillDoctorDiagIndex(diagList, item) {
  if (!Array.isArray(diagList) || diagList.length === 0) return -1;
  const rawName = String(item?.skill?.name ?? item?.name ?? '').trim();
  const skillNameLower = rawName.toLowerCase();
  if (!skillNameLower) return -1;
  return diagList.findIndex((diag) => {
    if (!isSkillDoctorDiagnostic(diag)) return false;
    const diagSkillName = String(diag.skill?.name ?? '').trim().toLowerCase();
    if (diagSkillName && diagSkillName === skillNameLower) return true;
    const diagKey = String(diag.key ?? '').trim().toLowerCase();
    return (
      diagKey === `skill-override:${skillNameLower}` ||
      diagKey === `skill-dup:${skillNameLower}`
    );
  });
}

export function hasSkillDoctorDiagnostic(state, item) {
  if (!item || !Array.isArray(state?.doctorDiagnostics?.items)) return false;
  return findMatchingSkillDoctorDiagIndex(state.doctorDiagnostics.items, item) >= 0;
}

export function canDiffModalOpenDoctor(state, dm) {
  if (!dm) return false;
  const item = dm.item;
  if (item && (item.kind === 'skill' || item.itemKind === 'skill')) {
    return hasSkillDoctorDiagnostic(state, item);
  }
  return Boolean(dm.showDoctorAction);
}

export function canTextModalOpenDoctor(state, tm) {
  return Boolean(tm?.doctorItem && hasSkillDoctorDiagnostic(state, tm.doctorItem));
}

/**
 * Purely resolve per-copy metadata and version mismatch state from pre-populated snapshot fields
 * (`copyHashes[i].version`, `versionMismatch`, `copyVersions`, `installedVersion`, `version`).
 * Zero filesystem I/O so render paths remain strictly pure.
 */
export function resolveSkillCopyVersionInfo(itemOrSkill) {
  const sk = itemOrSkill?.skill || itemOrSkill || {};
  const rawCopyHashes =
    Array.isArray(sk?.copyHashes) && sk.copyHashes.length > 0
      ? sk.copyHashes
      : Array.isArray(itemOrSkill?.copyHashes) && itemOrSkill.copyHashes.length > 0
        ? itemOrSkill.copyHashes
        : [];
  const rawPaths =
    Array.isArray(sk?.paths) && sk.paths.length > 0
      ? sk.paths
      : Array.isArray(itemOrSkill?.paths) && itemOrSkill.paths.length > 0
        ? itemOrSkill.paths
        : sk?.path
          ? [sk.path]
          : itemOrSkill?.activePath
            ? [itemOrSkill.activePath]
            : [];
  const rawScopes =
    Array.isArray(sk?.scopes) && sk.scopes.length > 0
      ? sk.scopes
      : Array.isArray(itemOrSkill?.scopes)
        ? itemOrSkill.scopes
        : [];
  const rawCopyVersions = Array.isArray(itemOrSkill?.copyVersions)
    ? itemOrSkill.copyVersions
    : Array.isArray(sk?.copyVersions)
      ? sk.copyVersions
      : [];

  const copyVersionObjByPath = new Map();
  const copyVersionObjByScope = new Map();
  for (const cv of rawCopyVersions) {
    if (cv && typeof cv === 'object') {
      const v = normalizeSkillVersionScalar(cv.version);
      if (v) {
        if (typeof cv.path === 'string' && cv.path.trim()) {
          copyVersionObjByPath.set(normalizeFsPath(cv.path), v);
        }
        if (typeof cv.scope === 'string' && cv.scope.trim()) {
          copyVersionObjByScope.set(cv.scope.trim().toLowerCase(), v);
        }
      }
    }
  }

  const baseEntries =
    rawCopyHashes.length > 0
      ? rawCopyHashes
          .filter((c) => c && typeof c.path === 'string' && c.path.trim())
          .map((c, idx) => ({
            path: c.path,
            scope: c.scope || rawScopes[idx] || null,
            hash: c.hash || null,
            hasExplicitVersion: Object.prototype.hasOwnProperty.call(c, 'version'),
            explicitVersion: c.version,
          }))
      : rawPaths
          .filter((p) => typeof p === 'string' && p.trim())
          .map((p, idx) => ({
            path: p,
            scope: rawScopes[idx] || null,
            hash: null,
            hasExplicitVersion: false,
            explicitVersion: undefined,
          }));

  const singleCopyFallbackVersion =
    baseEntries.length === 1
      ? normalizeSkillVersionScalar(
          sk?.version || sk?.installedVersion || itemOrSkill?.installedVersion || itemOrSkill?.version
        )
      : null;

  const copies = baseEntries.map((entry) => {
    let version = null;
    if (entry.hasExplicitVersion) {
      version = normalizeSkillVersionScalar(entry.explicitVersion);
    } else {
      const normP = normalizeFsPath(entry.path);
      const fromCvPath = normP ? copyVersionObjByPath.get(normP) : null;
      const fromCvScope =
        !fromCvPath && entry.scope ? copyVersionObjByScope.get(String(entry.scope).trim().toLowerCase()) : null;
      if (fromCvPath || fromCvScope) {
        version = fromCvPath || fromCvScope;
      } else if (singleCopyFallbackVersion) {
        version = singleCopyFallbackVersion;
      }
    }
    return {
      path: entry.path,
      scope: entry.scope || null,
      hash: entry.hash || null,
      version,
    };
  });

  const distinctByKey = new Map();
  for (const cp of copies) {
    const key = normalizeSkillVersionKey(cp.version);
    if (key && !distinctByKey.has(key)) {
      distinctByKey.set(key, cp.version);
    }
  }
  for (const cv of rawCopyVersions) {
    const rawStr = typeof cv === 'string' ? cv : cv && typeof cv === 'object' ? cv.version : null;
    const clean = normalizeSkillVersionScalar(rawStr);
    const key = normalizeSkillVersionKey(clean);
    if (key && !distinctByKey.has(key)) {
      distinctByKey.set(key, clean);
    }
  }

  const distinctVersions = [...distinctByKey.values()];
  const explicitMismatch =
    typeof itemOrSkill?.versionMismatch === 'boolean'
      ? itemOrSkill.versionMismatch
      : typeof sk?.versionMismatch === 'boolean'
        ? sk.versionMismatch
        : null;
  const versionMismatch = explicitMismatch !== null ? explicitMismatch : distinctVersions.length >= 2;
  const copyVersions = versionMismatch ? distinctVersions : [];
  const versionsSummary =
    versionMismatch && distinctVersions.length >= 2
      ? distinctVersions.map(formatSkillVersionTag).join(' vs ')
      : '';

  const scopedParts = [];
  const seenScopedKeys = new Set();
  if (versionMismatch) {
    for (const cp of copies) {
      const key = normalizeSkillVersionKey(cp.version);
      if (!key || seenScopedKeys.has(key)) continue;
      seenScopedKeys.add(key);
      const verTag = formatSkillVersionTag(cp.version);
      const sc = cp.scope ? sanitizeText(cp.scope).trim() : '';
      scopedParts.push(sc ? `${verTag} (${sc})` : verTag);
      if (scopedParts.length >= 3) break;
    }
  }
  const scopedSummary =
    versionMismatch ? (scopedParts.length >= 2 ? scopedParts.join(' vs ') : versionsSummary) : '';

  return {
    copies,
    distinctVersions,
    copyVersions,
    versionMismatch,
    versionsSummary,
    scopedSummary,
  };
}

export function compactDisplayPath(rawPath, maxWidth) {
  const safe = sanitizeText(rawPath || '').trim();
  if (!safe) return '';
  let display = safe;
  try {
    const home = os.homedir();
    if (home && display.toLowerCase().startsWith(home.toLowerCase())) {
      const rest = display.slice(home.length);
      if (!rest || rest.startsWith('/') || rest.startsWith('\\')) {
        display = `~${rest}`;
      }
    }
  } catch {
    // Keep raw path when os.homedir() is unavailable.
  }
  const cap = Math.max(6, Math.floor(Number(maxWidth) || 24));
  const totalW = visibleLength(display);
  if (totalW <= cap) return display;
  const ellipsis = getIconMode() === 'ascii' ? asciiPathEllipsis() : '…';
  const ellW = visibleLength(ellipsis);
  const keepW = Math.max(2, cap - ellW);
  const tail = sliceVisible(display, Math.max(0, totalW - keepW), totalW);
  return truncateVisible(ellipsis + tail, cap);
}

export function resolveUtilityUpdateStatus(u) {
  if (!u || typeof u !== 'object') return 'managed';
  if (isNonActionableUtility(u)) return u.inPath === false ? 'not-in-path' : 'managed';
  if (u.updateStatus) return u.updateStatus;
  if (u.inPath === false) return 'not-in-path';
  if (u.outdated) return 'outdated';
  if (u.latestVersion && u.version) {
    const cmp = compareSemver(u.version, u.latestVersion);
    return cmp === null ? 'unknown' : cmp < 0 ? 'outdated' : cmp > 0 ? 'ahead' : 'up-to-date';
  }
  if (u.latestVersion && !u.version) return 'unknown';
  return 'managed';
}

export function getInstalledUnifiedList(state) {
  return memoDerived('installedUnified', state, [], () => buildInstalledUnifiedList(state));
}

function buildInstalledUnifiedList(state) {
  const cliItems = getInstalledList(state).map((h) => ({
    ...h,
    itemKind: h.category === 'Agent TUI' ? 'tui' : 'cli',
    key: `cli:${h.id}`,
  }));
  const appItems = state?.detectDesktopApps
    ? (state.desktopInfo?.installed || []).map((app) => ({
        ...app,
        itemKind: 'app',
        installedVersion: app.version,
        latestVersion: null,
        updateStatus: 'managed',
        hasIssue: Boolean(app.hasIssue || app.archMismatch || (Array.isArray(app.companions) && app.companions.some((c) => c?.installed && c?.archMismatch))),
        key: `app:${app.id}`,
      }))
    : [];
  const utilItems = (state?.utilities || [])
    .filter((u) => u && u.installed)
    .map((u) => ({
      ...u,
      itemKind: 'utility',
      installedVersion: u.version || null,
      latestVersion: u.latestVersion || null,
      outdated: isNonActionableUtility(u) ? false : Boolean(u.outdated),
      updateStatus: resolveUtilityUpdateStatus(u),
      hasIssue: Boolean(u.hasIssue || u.archMismatch || u.inPath === false),
      key: `util:${u.id}`,
    }));

  const eco = state?.ecosystem || {};
  const mcpSource =
    Array.isArray(eco.mcpGroups) && eco.mcpGroups.length > 0
      ? eco.mcpGroups.map((g, idx) => {
          const isMismatch = Boolean(g.transportMismatch || g.status === 'mismatch' || (!g.brokenCount && g.hasIssues));
          const hasIssue = Boolean(g.brokenCount > 0 || g.hasIssues || isMismatch);
          return {
            id: g.canonicalName || g.displayName || `mcp-${idx}`,
            name: g.displayName || g.canonicalName || 'MCP Server',
            vendor: (g.harnesses || []).join(', ') || 'MCP',
            category: 'MCP Server',
            itemKind: 'mcp',
            installed: true,
            installedVersion: null,
            latestVersion: null,
            updateStatus: g.brokenCount > 0 ? 'needs-repair' : 'managed',
            health: g.brokenCount > 0 ? 'needs-repair' : isMismatch ? 'mismatch' : 'ok',
            hasIssue,
            inPath: true,
            source: `${g.transport || 'stdio'}${g.harnesses?.length ? ` · ${g.harnesses.length} tool(s)` : ''}`,
            activePath: g.entries?.[0]?.configPath || null,
            mcpGroup: g,
            key: `mcp:${g.canonicalName || g.displayName || idx}`,
          };
        })
      : (eco.mcpServers || []).map((s, idx) => ({
          id: s.name || `mcp-${idx}`,
          name: s.name || 'MCP Server',
          vendor: s.source || 'MCP',
          category: 'MCP Server',
          itemKind: 'mcp',
          installed: true,
          installedVersion: null,
          latestVersion: null,
          updateStatus: s.broken ? 'needs-repair' : 'managed',
          health: s.broken ? 'needs-repair' : 'ok',
          inPath: true,
          source: `${s.transport || 'stdio'}${s.source ? ` · ${s.source}` : ''}`,
          activePath: s.configPath || null,
          mcp: s,
          key: `mcp:${s.source || 'cfg'}:${s.name || idx}`,
        }));

  const skillItems = (eco.skills || []).map((sk, idx) => {
    const dupStatus = resolveSkillDuplicateStatus(sk);
    const copyHashes = Array.isArray(sk.copyHashes) ? sk.copyHashes : [];
    const paths = Array.isArray(sk.paths) && sk.paths.length ? sk.paths : sk.path ? [sk.path] : [];
    const scopes = Array.isArray(sk.scopes) ? sk.scopes : [];
    const verInfo = resolveSkillCopyVersionInfo(sk);
    return {
      id: sk.id || sk.name || `skill-${idx}`,
      name: sk.name || sk.id || 'Skill',
      vendor: sk.author || sk.source || 'Agent Skill',
      category: 'Agent Skill',
      itemKind: 'skill',
      installed: true,
      installedVersion: sk.version || sk.installedVersion || null,
      latestVersion: sk.latestVersion || null,
      updateStatus: dupStatus === 'identical' ? 'needs-repair' : 'managed',
      health: (sk.footprint?.bloated && !sk.keptLarge) || sk.largeCopies?.some((copy) => !copy.keptLarge) || dupStatus === 'identical' ? 'needs-repair' : 'ok',
      duplicateStatus: sk.duplicateStatus || (dupStatus !== 'unique' ? dupStatus : null),
      copyHashes,
      paths,
      scopes,
      versionMismatch: verInfo.versionMismatch,
      copyVersions: verInfo.copyVersions,
      inPath: true,
      source: scopes.length ? scopes.join(', ') : 'Universal',
      activePath: sk.path || paths[0] || null,
      description: sk.description || '',
      skill: sk,
      key: `skill:${sk.id || sk.name || idx}`,
    };
  });

  const lspItems = (eco.lsps || []).map((l, idx) => {
    const isBroken = Boolean(l.broken || l.status === 'broken' || l.status === 'missing');
    const isWsRel = Boolean(l.workspaceRelative || l.status === 'workspace-relative');
    const isOffPath = !isBroken && !isWsRel && !l.inPath;
    const rawBinPath = typeof l.path === 'string' && l.path.trim() ? (IS_WIN ? l.path.trim() : l.path) : null;
    const addDir = isOffPath ? resolveResolvablePathDir(rawBinPath, false) : null;
    return {
      id: l.id || l.name || `lsp-${idx}`,
      name: l.name || l.command || 'LSP',
      vendor: l.language || 'LSP',
      category: 'Language Server',
      itemKind: 'lsp',
      installed: !isBroken,
      installedVersion: l.version || null,
      latestVersion: null,
      updateStatus: isBroken ? 'needs-repair' : isOffPath ? 'not-in-path' : 'managed',
      health: isBroken ? 'needs-repair' : isOffPath ? 'not-in-path' : 'ok',
      inPath: Boolean(l.inPath || isWsRel),
      source: l.language ? `${l.language}${l.source ? ` · ${l.source}` : ''}` : l.source || 'LSP',
      activePath: rawBinPath || l.configPath || null,
      addToPathAction: addDir ? { dir: addDir, label: `Add ${addDir} to User PATH` } : null,
      lsp: l,
      key: `lsp:${l.id || l.name || idx}`,
    };
  });

  const rows = [...cliItems, ...appItems, ...utilItems, ...mcpSource, ...skillItems, ...lspItems];
  if (!state?.knowledgeDeprecations?.length) return rows;
  for (const row of rows) {
    const notices = deprecationNotices(row, state.knowledgeDeprecations);
    if (notices.length) row.deprecations = notices;
  }
  return rows;
}

export function getDiscoverList(state) {
  let items = Array.isArray(state?.discoverCatalog) ? state.discoverCatalog : [];
  items = filterDiscoverByFeed(items, state?.discoverFeedFilter || 'all');
  if (state?.discoverHideInstalled) {
    items = items.filter((it) => !it.alreadyInstalled);
  }
  return items;
}

const BUILTIN_HARNESS_BY_ID = new Map(HARNESS_CATALOG.map((h) => [h.id, h]));

export function getDiscoverWslInstallCmd(item) {
  if (!item || typeof item !== 'object' || item.custom === true) return null;
  if (!isEntrySupportedInEnvironment(item, item.discoverKind || 'cli', { platform: 'linux', isWsl: true })) {
    return null;
  }
  const builtin = typeof item.id === 'string' ? BUILTIN_HARNESS_BY_ID.get(item.id) : null;
  if (!builtin) return null;
  if (typeof builtin.wslInstall === 'string' && builtin.wslInstall.trim()) return builtin.wslInstall.trim();
  if (typeof builtin.wslUpdateCmd === 'string' && builtin.wslUpdateCmd.trim()) return builtin.wslUpdateCmd.trim();
  return null;
}

export function getDoctorItems(state) {
  if (Array.isArray(state?.doctorDiagnostics?.items)) {
    return state.doctorDiagnostics.items;
  }
  return getDoctorDisplayItems(deriveFilterVariant(state, { doctor: 'all' }));
}

export function getActionableDoctorSummary(state, precomputedItems = null) {
  const diag = state?.doctorDiagnostics;
  let errors = 0;
  let warnings = 0;
  if (Array.isArray(diag?.items)) {
    let hasExplicitSeverity = false;
    for (const it of diag.items) {
      if (it && typeof it.severity === 'string' && it.severity.trim()) {
        hasExplicitSeverity = true;
        const sev = it.severity.trim().toLowerCase();
        if (sev === 'error') errors += 1;
        else if (sev === 'warn' || sev === 'warning') warnings += 1;
      }
    }
    if (!hasExplicitSeverity && diag.items.length > 0 && diag.summary && typeof diag.summary === 'object') {
      errors = Math.max(0, Math.floor(Number(diag.summary.errors) || 0));
      warnings = Math.max(0, Math.floor(Number(diag.summary.warnings) || 0));
    }
  } else if (diag?.summary && typeof diag.summary === 'object') {
    errors = Math.max(0, Math.floor(Number(diag.summary.errors) || 0));
    warnings = Math.max(0, Math.floor(Number(diag.summary.warnings) || 0));
  } else {
    const fallbackItems = Array.isArray(precomputedItems)
      ? precomputedItems
      : getDoctorDisplayItems(deriveFilterVariant(state, { doctor: 'all' }));
    for (const it of fallbackItems) {
      const sev = String(it?.severity || 'info').toLowerCase();
      if (sev === 'error') errors += 1;
      else if (sev === 'warn' || sev === 'warning') warnings += 1;
    }
  }
  return { errors, warnings, actionable: errors + warnings };
}

export function shouldShowSimpleDoctorAlert(state, summary = null) {
  const effective = getEffectiveUi(state);
  if (effective.viewMode !== 'simple') return false;
  if (effective.showDoctorChip) return false;
  if (state?.config?.ui?.showDoctorChip === false) return false;
  const docSummary = summary || getActionableDoctorSummary(state);
  return docSummary.actionable > 0;
}

export function canQuickJumpSimpleDoctor(state, summary = null) {
  const effective = getEffectiveUi(state);
  if (effective.viewMode !== 'simple') return false;
  if (state?.config?.ui?.tabs?.doctor === false) return false;
  if (state?.config?.ui?.showDoctorChip === false && !effective.showDoctorChip) return false;
  const visible = getVisibleTabs(state);
  if (visible.some((t) => t.id === 'doctor')) return false;
  const docSummary = summary || getActionableDoctorSummary(state);
  return docSummary.actionable > 0;
}

export function getWslFlatRows(state) {
  return memoDerived('wslFlatRows', state, [], () => buildWslFlatRows(state));
}

function buildWslFlatRows(state) {
  const rows = [];
  const distros = state?.wslInfo?.distros || [];
  const scans = state?.wslScans;
  for (const d of distros) {
    const scan = scans instanceof Map ? scans.get(d.name) : scans?.[d.name];
    rows.push({ key: `distro:${d.name}`, kind: 'distro', itemKind: 'wsl-distro', distro: d, scan });
    if (scan?.scanned) {
      for (const h of scan.harnesses || []) {
        const notices = deprecationNotices(h, state.knowledgeDeprecations || [], 'wsl');
        rows.push({ key: `wsl:${d.name}:${h.id}`, kind: 'wsl-harness', itemKind: 'wsl-harness', distro: d, harness: h,
          ...(notices.length ? { deprecations: notices } : {}) });
      }
      for (const l of scan.lsps || []) {
        if (l && (l.installed || l.opencodeConfigured)) {
          rows.push({
            key: `wsl-lsp:${d.name}:${l.id || l.name}`,
            kind: 'wsl-lsp',
            itemKind: 'wsl-lsp',
            distro: d,
            lsp: l,
          });
        }
      }
    }
  }
  return rows;
}

export function getDesktopList(state) {
  if (!state?.detectDesktopApps) return [];
  return state.desktopInfo?.installed || [];
}

export function getEcosystemRows(state) {
  return getEcosystemItems(deriveFilterVariant(state, { ecosystem: 'all' }));
}

export function getSelectedBatchItems(state, tabId) {
  if (!(state?.batchSelected instanceof Set) || state.batchSelected.size === 0) return [];
  if (tabId === 'doctor') return getSelectedDoctorBatchItems(state);
  if (tabId !== 'installed' && tabId !== 'discover') return [];
  const fullList =
    tabId === 'installed'
      ? getInstalledUnifiedList(state)
      : Array.isArray(state?.discoverCatalog)
        ? state.discoverCatalog
        : [];
  return fullList.filter((item) => {
    if (!isBatchSelectableItem(tabId, item)) return false;
    const key = batchKeyForItem(tabId, item);
    return Boolean(key && state.batchSelected.has(key));
  });
}

export function getScopedUpdateTargets(state, installedList = null) {
  const list = Array.isArray(installedList) ? installedList : getListForTab(state, 'installed');
  return list.filter((h) =>
    Boolean(
      h &&
        (h.itemKind === 'cli' || h.itemKind === 'tui' || h.itemKind === 'utility') &&
        !h.ignored &&
        !h.pinnedVersion &&
        h.updateStatus === 'outdated' &&
        h.updateAction?.cmd
    )
  );
}

export function toggleBatchSelectVisibleOutdated(state) {
  const candidates = getListForTab(state, 'installed').filter(
    (h) =>
      isBatchSelectableItem('installed', h) &&
      !h.ignored &&
      !h.pinnedVersion &&
      (h.updateStatus === 'outdated' || h.health === 'needs-repair')
  );
  if (candidates.length === 0) {
    return { candidates, allSelected: false, totalCount: getSelectedBatchItems(state, 'installed').length };
  }
  if (!(state.batchSelected instanceof Set)) state.batchSelected = new Set();
  const allSelected = candidates.every((h) => state.batchSelected.has(batchKeyForItem('installed', h)));
  for (const h of candidates) {
    const k = batchKeyForItem('installed', h);
    if (allSelected) state.batchSelected.delete(k);
    else state.batchSelected.add(k);
  }
  const totalCount = getSelectedBatchItems(state, 'installed').length;
  return { candidates, allSelected, totalCount };
}

export function formatLatestDisplay(item) {
  if (item?.latestVersion) return sanitizeText(item.latestVersion);
  // `via app` is reserved for desktop-app-managed items; a CLI utility (e.g. jq) is never one.
  if (item?.itemKind === 'utility') return '—';
  if (item?.itemKind === 'app' || resolveStatusBadgeKey(item) === 'app-managed') return 'via app';
  return '—';
}

function matchesWslQuery(row, q) {
  if (!q) return true;
  const needle = q.toLowerCase();
  const hay = [];
  if (row.kind === 'distro') {
    hay.push(row.distro?.name, row.distro?.state, `wsl${row.distro?.version || ''}`);
  } else if (row.kind === 'wsl-harness') {
    hay.push(row.distro?.name, row.harness?.id, row.harness?.name, row.harness?.activePath, row.harness?.installedVersion);
  } else if (row.kind === 'wsl-lsp') {
    hay.push('lsp', row.distro?.name, row.lsp?.id, row.lsp?.name, row.lsp?.language, row.lsp?.binary, row.lsp?.path);
  }
  return hay.some((v) => v && String(v).toLowerCase().includes(needle));
}

function sortWslFlatRows(rows, sortId) {
  if (sortId !== 'name' && sortId !== 'status') return rows;
  const groups = [];
  let curGroup = null;
  for (const r of rows) {
    if (r.kind === 'distro') {
      curGroup = { distroRow: r, children: [] };
      groups.push(curGroup);
    } else if (curGroup) {
      curGroup.children.push(r);
    } else {
      groups.push({ distroRow: null, children: [r] });
    }
  }
  if (sortId === 'status') {
    groups.sort(
      (a, b) =>
        (b.distroRow?.distro?.state === 'Running' ? 1 : 0) - (a.distroRow?.distro?.state === 'Running' ? 1 : 0) ||
        String(a.distroRow?.distro?.name || '').localeCompare(String(b.distroRow?.distro?.name || ''))
    );
  } else if (sortId === 'name') {
    groups.sort((a, b) =>
      String(a.distroRow?.distro?.name || '').localeCompare(String(b.distroRow?.distro?.name || ''))
    );
    for (const g of groups) {
      g.children.sort((a, b) =>
        String(a.harness?.name || a.lsp?.name || '').localeCompare(String(b.harness?.name || b.lsp?.name || ''))
      );
    }
  }
  const out = [];
  for (const g of groups) {
    if (g.distroRow) out.push(g.distroRow);
    out.push(...g.children);
  }
  return out;
}

function matchesQuery(tabId, item, q) {
  if (!q) return true;
  const needle = q.toLowerCase();
  const hay = [];
  if (tabId === 'installed') {
    hay.push(
      item.itemKind,
      item.id,
      item.name,
      item.vendor,
      item.category,
      item.source,
      item.activePath,
      item.installPath,
      item.harnessId,
      item.arch,
      item.description
    );
  } else if (tabId === 'doctor') {
    hay.push(item.kind, item.title, item.subtitle, item.detail, item.harness?.id, item.harness?.name);
  } else if (tabId === 'ecosystem') {
    hay.push(item.kind, item.name, item.source, item.subtitle, item.detail, item.path);
  }
  return hay.some((v) => v && String(v).toLowerCase().includes(needle));
}

function matchesWordStart(text, query) {
  if (!text.includes(query)) return false;
  if (text.startsWith(query)) return true;
  for (const separator of text.matchAll(/[^\p{L}\p{N}\p{M}_]/gu)) {
    if (text.startsWith(query, separator.index + separator[0].length)) return true;
  }
  return false;
}

function rankDiscoverMatches(sorted, query) {
  const q = query.toLowerCase();
  const tiers = [[], [], [], []];
  for (const item of sorted) {
    const ids = [item.id, item.cmd, item.checkCmd].concat(item.commands || [], item.aliases || [], item.altCmds || [])
      .filter(value => typeof value === 'string')
      .map(value => value.toLowerCase());
    const name = String(item.name || '').toLowerCase();
    const description = String(item.description || '').toLowerCase();
    if (ids.includes(q)) tiers[0].push(item);
    else if (name.startsWith(q) || ids.some(id => id.startsWith(q))) tiers[1].push(item);
    else if (matchesWordStart(name, q) || matchesWordStart(description, q)) tiers[2].push(item);
    else {
      const fields = [...ids, name, description, item.discoverKind, item.vendor, item.category,
        item.hmCore ? 'hm core' : '', item.tier, item.whyBadge, ...(item.whyShown || []), ...(item.repoSignals || []),
        item.pairsWithLabel, ...(Array.isArray(item.pairsWith) ? item.pairsWith : []),
        item.subCategory, item.subCategoryLabel, item.skillCategory, item.skillCategoryLabel, item.defaultInstall?.label,
        item.sourceFeedId, ...(Array.isArray(item.signalBadges) ? item.signalBadges : [])];
      if (fields.some(v => v && String(v).toLowerCase().includes(q))) tiers[3].push(item);
    }
  }
  return tiers.flat();
}

export function applyTabCategoryFilter(tabId, items, filterId, state = null) {
  if (!filterId || filterId === 'all') return items;
  if (tabId === 'installed') {
    if (filterId === 'cli') return items.filter((it) => it.itemKind === 'cli' || it.itemKind === 'tui');
    if (filterId === 'app') return items.filter((it) => it.itemKind === 'app');
    if (filterId === 'utility') return items.filter((it) => it.itemKind === 'utility');
    if (filterId === 'mcp') return items.filter((it) => it.itemKind === 'mcp');
    if (filterId === 'skill') return items.filter((it) => it.itemKind === 'skill');
    if (filterId === 'lsp') return items.filter((it) => it.itemKind === 'lsp');
    if (filterId === 'updates') return items.filter((it) => it.updateStatus === 'outdated' && !it.ignored);
    if (filterId === 'issues') {
      return items.filter(
        (it) =>
          it.health === 'needs-repair' ||
          it.hasIssue ||
          (!it.inPath && (it.itemKind === 'cli' || it.itemKind === 'tui' || it.itemKind === 'utility' || it.itemKind === 'lsp')) ||
          it.archMismatch ||
          it.duplicates?.length > 0 ||
          it.duplicateStatus === 'identical'
      );
    }
  } else if (tabId === 'discover') {
    if (filterId === 'essential' || filterId === 'for-you') {
      return applyDiscoverLens(items, filterId, {
        harnesses: state?.harnesses,
        desktopInfo: state?.desktopInfo,
        allItems: Array.isArray(state?.discoverCatalog) ? state.discoverCatalog : items,
        repoSnapshot: state?.repoSignals || null,
      });
    }
    if (filterId === 'hot') return items.filter((it) => (it.isNew || it.isTrending) && !it.archived);
    if (filterId === 'new') return items.filter((it) => it.isNew);
    if (filterId === 'cli') return items.filter((it) => it.discoverKind === 'cli' || it.discoverKind === 'tui');
    return items.filter((it) => it.discoverKind === filterId);
  }
  return items;
}

function applyTabSort(tabId, items, sortId) {
  const list = [...items];
  if (tabId === 'installed') {
    const statusRank = { 'needs-repair': 0, outdated: 1, 'not-in-path': 2, pinned: 3, 'up-to-date': 4, ahead: 5, managed: 6 };
    const typeRank = { cli: 0, tui: 1, app: 2, utility: 3, mcp: 4, skill: 5, lsp: 6 };
    if (sortId === 'name') list.sort((a, b) => a.name.localeCompare(b.name));
    else if (sortId === 'type') list.sort((a, b) => (typeRank[a.itemKind] ?? 9) - (typeRank[b.itemKind] ?? 9) || a.name.localeCompare(b.name));
    else if (sortId === 'status') {
      list.sort((a, b) => {
        const ra = a.archMismatch ? 1.5 : (statusRank[a.updateStatus] ?? 7);
        const rb = b.archMismatch ? 1.5 : (statusRank[b.updateStatus] ?? 7);
        return ra - rb || a.name.localeCompare(b.name);
      });
    } else if (sortId === 'size') {
      list.sort((a, b) => ((b.sizeBytes || 0) + (b.dataBytes || 0)) - ((a.sizeBytes || 0) + (a.dataBytes || 0)));
    } else if (sortId === 'ram') {
      list.sort((a, b) => (b.runtime?.ramBytes || 0) - (a.runtime?.ramBytes || 0) || a.name.localeCompare(b.name));
    }
  } else if (tabId === 'discover') {
    const typeKindRank = { cli: 0, tui: 1, app: 2, utility: 3, mcp: 4, skill: 5, lsp: 6 };
    // Popular sort groups cli & tui in the same bucket as applyDiscoverCategoryLimit so TUIs compete fairly by popularRank
    const popBucketRank = { cli: 0, tui: 0, app: 1, utility: 2, mcp: 3, skill: 4, lsp: 5 };
    if (sortId === 'trending') {
      const momentum = (it) => (Number(it?.starDelta7d) || 0) * 4 + (Number(it?.starDelta30d) || 0);
      list.sort(
        (a, b) =>
          (a.archived ? 1 : 0) - (b.archived ? 1 : 0) ||
          momentum(b) - momentum(a) ||
          (b.isNew ? 1 : 0) - (a.isNew ? 1 : 0) ||
          (b.stars || 0) - (a.stars || 0) ||
          (a.popularRank ?? 99) - (b.popularRank ?? 99) ||
          String(a.name || '').localeCompare(String(b.name || ''))
      );
    } else if (sortId === 'newest') {
      list.sort((a, b) => (b.addedAt || '0000-00-00').localeCompare(a.addedAt || '0000-00-00') || (a.popularRank ?? 99) - (b.popularRank ?? 99));
    } else if (sortId === 'type') {
      // #681: hm core toolchains lead the utility group in Type sort as they do in Popular sort.
      list.sort(
        (a, b) =>
          (typeKindRank[a.discoverKind] ?? 9) - (typeKindRank[b.discoverKind] ?? 9) ||
          (a.discoverKind === 'utility' && b.discoverKind === 'utility' ? (b.hmCore ? 1 : 0) - (a.hmCore ? 1 : 0) : 0) ||
          (a.popularRank ?? 99) - (b.popularRank ?? 99)
      );
    } else if (sortId === 'stars') list.sort((a, b) => (b.stars || 0) - (a.stars || 0) || a.name.localeCompare(b.name));
    else if (sortId === 'name') list.sort((a, b) => a.name.localeCompare(b.name));
    else if (sortId === 'category') list.sort((a, b) => (a.category || '').localeCompare(b.category || '') || a.name.localeCompare(b.name));
    else {
      list.sort(
        (a, b) =>
          (popBucketRank[a.discoverKind] ?? 9) - (popBucketRank[b.discoverKind] ?? 9) ||
          (a.discoverKind === 'utility' && b.discoverKind === 'utility'
            ? (b.hmCore ? 1 : 0) - (a.hmCore ? 1 : 0)
            : 0) ||
          (a.popularRank ?? 99) - (b.popularRank ?? 99)
      );
    }
  }
  return list;
}

export function getUnfilteredRawForTab(state, tabId) {
  if (tabId === 'installed') return getInstalledUnifiedList(state);
  if (tabId === 'discover') return getDiscoverList(state);
  if (tabId === 'doctor') return getDoctorItems(state);
  return getEcosystemRows(state);
}

const GROUPABLE_DISCOVER_SORTS = new Set(['popular', 'category', 'type']);

export function shouldGroupDiscoverBySubCategory(state) {
  if (!isDiscoverBreakdownEnabled(state)) return false;
  const catFilter = state?.tabFilter?.discover || 'all';
  if (getSubCategoriesForKind(catFilter).length === 0) return false;
  if (getActiveDiscoverSubCategory(state, catFilter) !== 'all') return false;
  if ((state?.filter || '').trim()) return false;
  const sortId = state?.tabSort?.discover || TAB_SORTS.discover?.[0]?.id || 'popular';
  return GROUPABLE_DISCOVER_SORTS.has(sortId);
}

function groupDiscoverItemsBySubCategory(items, filterId) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const subCats = getSubCategoriesForKind(filterId);
  if (subCats.length === 0) return items;
  const buckets = new Map(subCats.map((sc) => /** @type {[string, any[]]} */ ([sc.slug, []])));
  const uncategorized = [];
  for (const it of items) {
    const slug = it?.subCategory || (it?.discoverKind === 'skill' ? it?.skillCategory : null);
    if (slug && buckets.has(slug)) {
      buckets.get(slug).push(it);
    } else {
      uncategorized.push(it);
    }
  }
  const out = [];
  for (const list of buckets.values()) {
    for (const it of list) out.push(it);
  }
  for (const it of uncategorized) out.push(it);
  return out;
}

export function getListForTab(state, tabIdx) {
  const tid = getTabId(tabIdx, state);
  if (tid === 'fleet') return [];
  return memoDerived(
    'listForTab',
    state,
    [tid, state?.filter || '', state?.tabFilter?.[tid] || '', state?.tabSort?.[tid] || '', tid === 'discover' ? state?.discoverFeedFilter || 'all' : ''],
    () => buildListForTab(state, tid)
  );
}

function buildListForTab(state, tid) {
  if (tid === 'doctor') {
    return getDoctorDisplayItems(state);
  }
  if (tid === 'ecosystem') {
    return getEcosystemItems(state);
  }

  const catFilter = state?.tabFilter?.[tid] || 'all';
  const q = (state?.filter || '').trim();
  const sortId = state?.tabSort?.[tid] || TAB_SORTS[tid]?.[0]?.id || 'default';

  if (tid === 'installed' && catFilter === 'wsl') {
    let items = getWslFlatRows(state);
    if (q) {
      const matchedDistros = new Set();
      for (const r of items) {
        if (matchesWslQuery(r, q)) matchedDistros.add(r.distro?.name);
      }
      items = items.filter((r) => (r.kind === 'distro' ? matchedDistros.has(r.distro?.name) : matchesWslQuery(r, q)));
    }
    return sortWslFlatRows(items, sortId);
  }

  let items = getUnfilteredRawForTab(state, tid);
  items = applyTabCategoryFilter(tid, items, catFilter, state);
  if (tid === 'discover') {
    const activeSubCat = getActiveDiscoverSubCategory(state, catFilter);
    if (activeSubCat && activeSubCat !== 'all') {
      items = filterDiscoverBySubCategory(items, activeSubCat, catFilter);
    }
  }
  if (q && tid !== 'discover') {
    items = items.filter((item) => matchesQuery(tid, item, q));
  }
  const keepFeedOrder = tid === 'discover' && (catFilter === 'essential' || catFilter === 'for-you') && sortId === 'popular';
  const sorted = keepFeedOrder ? items : applyTabSort(tid, items, sortId);
  // Apply Discover per-category cap AFTER filtering, search, and sorting so searches & `New` filter never miss items
  if (tid === 'discover') {
    const limit = state?.discoverLimit !== undefined ? state.discoverLimit : 10;
    const capped = applyDiscoverCategoryLimit(q ? rankDiscoverMatches(sorted, q) : sorted, limit);
    return shouldGroupDiscoverBySubCategory(state) ? groupDiscoverItemsBySubCategory(capped, catFilter) : capped;
  }
  return sorted;
}

export function syncSelectionForState(state, tab = state?.tab ?? 0) {
  const tid = getTabId(tab, state);
  const slot = getCanonicalTabIndex(tid);
  if (!Array.isArray(state.selected) || state.selected.length < ALL_TABS.length) {
    const prev = Array.isArray(state.selected) ? state.selected : [];
    state.selected = ALL_TABS.map((_, i) => prev[i] ?? 0);
  }
  if (!Array.isArray(state.selectedKey) || state.selectedKey.length < ALL_TABS.length) {
    const prev = Array.isArray(state.selectedKey) ? state.selectedKey : [];
    state.selectedKey = ALL_TABS.map((_, i) => prev[i] ?? null);
  }
  const list = getListForTab(state, tid);
  if (list.length === 0) {
    state.selected[slot] = 0;
    state.selectedKey[slot] = null;
    return 0;
  }
  const wantKey = state.selectedKey[slot];
  if (wantKey) {
    const found = list.findIndex((it) => itemKey(tid, it) === wantKey);
    if (found >= 0) {
      state.selected[slot] = found;
      return found;
    }
  }
  const clamped = Math.max(0, Math.min(state.selected[slot] || 0, list.length - 1));
  state.selected[slot] = clamped;
  state.selectedKey[slot] = itemKey(tid, list[clamped]);
  return clamped;
}
