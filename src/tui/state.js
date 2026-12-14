import fs from 'node:fs';
import path from 'node:path';
import { IS_WIN, normalizeFsPath } from '../platform.js';
import { DOCTOR_FILTERS, DOCTOR_SORTS } from './doctor.js';
import { ECOSYSTEM_SECTIONS, ECOSYSTEM_SORTS } from './ecosystem.js';
import { redactRegistryUrl } from './settings.js';
import { redactSensitiveOutput } from './troubleshoot.js';
import {
  c,
  theme,
  getSpinnerFrame,
  sanitizeText,
  setIconMode,
  getIconMode,
  setTheme,
} from '../ansi.js';
import { getAppVersion } from '../app-version.js';
import { DEFAULT_CONFIG, resolveEffectiveUi } from '../config.js';
import { getSubCategoriesForKind, normalizeSubCategory } from '../discover.js';
import { resolveIconMode } from '../fonts.js';
import { computeUpdateStatus } from '../versions.js';
import { diffInventoryByStableId } from '../inventory-cache.js';

export const ALL_TABS = [
  { id: 'installed', label: 'Installed', iconKey: 'tabInstalled' },
  { id: 'discover', label: 'Discover', iconKey: 'tabDiscover' },
  { id: 'doctor', label: 'Doctor', iconKey: 'tabDoctor' },
  { id: 'ecosystem', label: 'Ecosystem', iconKey: 'tabEcosystem' },
];
export const TABS = ALL_TABS.map((t, i) => ({ ...t, num: String(i + 1) }));

export const TAB_FILTERS = {
  installed: [
    { id: 'all', label: 'All' },
    { id: 'cli', label: 'CLIs' },
    { id: 'app', label: 'Apps' },
    { id: 'utility', label: 'Utils' },
    { id: 'mcp', label: 'MCP' },
    { id: 'skill', label: 'Skills' },
    { id: 'lsp', label: 'LSP' },
    { id: 'updates', label: 'Updates' },
    { id: 'issues', label: 'Issues' },
    ...(IS_WIN ? [{ id: 'wsl', label: 'WSL' }] : []),
  ],
  discover: [
    { id: 'all', label: 'All' },
    { id: 'hot', label: 'New & Hot' },
    { id: 'new', label: 'New' },
    { id: 'cli', label: 'CLIs' },
    { id: 'app', label: 'Apps' },
    { id: 'utility', label: 'Utils' },
    { id: 'mcp', label: 'MCP' },
    { id: 'skill', label: 'Skills' },
    { id: 'lsp', label: 'LSP' },
  ],
  doctor: DOCTOR_FILTERS,
  ecosystem: ECOSYSTEM_SECTIONS,
};

export const TAB_SORTS = {
  installed: [
    { id: 'default', label: 'Default' },
    { id: 'name', label: 'Name' },
    { id: 'type', label: 'Type' },
    { id: 'status', label: 'Status' },
    { id: 'size', label: 'Size ↓' },
    { id: 'ram', label: 'RAM ↓' },
  ],
  discover: [
    { id: 'popular', label: 'Popular' },
    { id: 'trending', label: 'Trending' },
    { id: 'newest', label: 'Newest' },
    { id: 'type', label: 'Type' },
    { id: 'stars', label: 'Stars ↓' },
    { id: 'name', label: 'Name' },
    { id: 'category', label: 'Category' },
  ],
  doctor: DOCTOR_SORTS,
  ecosystem: ECOSYSTEM_SORTS,
};

const CANONICAL_TAB_INDEX = new Map(ALL_TABS.map((t, i) => [t.id, i]));
export const TAB_BY_ID = new Map(ALL_TABS.map((t) => [t.id, t]));

/**
 * Return the display/cycle order of filter pills for a tab.
 * On Windows when WSL is available, prioritize the WSL pill right after Apps
 * so it stays immediately discoverable at 80x24 and 120x34 even in Simple View.
 */
export function getOrderedTabFilters(tabId, state = null) {
  const isWin = state?.renderWin ?? IS_WIN;
  const raw = TAB_FILTERS[tabId] || [];
  const defs = tabId === 'installed' ? raw.filter((f) => f.id !== 'wsl' || isWin) : raw;
  if (tabId !== 'installed' || !isWin || !state?.wslInfo?.available) return defs;
  const withWsl = defs.some((f) => f.id === 'wsl') ? defs : [...defs, { id: 'wsl', label: 'WSL' }];
  const wslIdx = withWsl.findIndex((f) => f.id === 'wsl');
  if (wslIdx <= 3) return withWsl;
  const rest = withWsl.filter((_, idx) => idx !== wslIdx);
  const appIdx = rest.findIndex((f) => f.id === 'app');
  rest.splice(appIdx >= 0 ? appIdx + 1 : Math.min(3, rest.length), 0, withWsl[wslIdx]);
  return rest;
}

export function getCanonicalTabIndex(tabId) {
  return CANONICAL_TAB_INDEX.get(tabId) ?? 0;
}

export function getEffectiveUi(state) {
  if (state?.effectiveUi && typeof state.effectiveUi === 'object') {
    return state.effectiveUi;
  }
  return resolveEffectiveUi(state?.config || DEFAULT_CONFIG, state?.sessionUiOverrides || {});
}

export function getVisibleTabs(state) {
  const effective = getEffectiveUi(state);
  const ids =
    Array.isArray(effective?.visibleTabIds) && effective.visibleTabIds.length > 0
      ? effective.visibleTabIds.filter((id) => TAB_BY_ID.has(id))
      : ['installed', 'discover'];
  const result = ids.map((id, i) => ({ ...TAB_BY_ID.get(id), num: String(i + 1) }));
  const tempId = typeof state?.tempRevealedTab === 'string' ? state.tempRevealedTab : null;
  if (tempId && TAB_BY_ID.has(tempId) && !ids.includes(tempId)) {
    result.push({ ...TAB_BY_ID.get(tempId), num: String(result.length + 1), temp: true });
  }
  return result;
}

export function clampTabIndex(tabIdx, state = null) {
  const count = state ? getVisibleTabs(state).length : TABS.length;
  if (typeof tabIdx !== 'number' || !Number.isFinite(tabIdx)) return 0;
  return Math.max(0, Math.min(Math.floor(tabIdx), Math.max(0, count - 1)));
}

export function getTabId(tabIdx, state = null) {
  if (typeof tabIdx === 'string' && TAB_BY_ID.has(tabIdx)) return tabIdx;
  if (state) {
    const visible = getVisibleTabs(state);
    return visible[clampTabIndex(tabIdx, state)]?.id || 'installed';
  }
  return TABS[clampTabIndex(tabIdx)]?.id || 'installed';
}

export function getSelectedSlot(state, tabIdxOrId = state?.tab ?? 0) {
  return getCanonicalTabIndex(getTabId(tabIdxOrId, state));
}

export function isDiscoverBreakdownEnabled(state) {
  if (typeof state?.discoverCategoryBreakdown === 'boolean') {
    return state.discoverCategoryBreakdown;
  }
  return state?.config?.discoverCategoryBreakdown !== false;
}

export function getActiveDiscoverSubCategory(state, filterId = state?.tabFilter?.discover || 'all') {
  if (!isDiscoverBreakdownEnabled(state)) return 'all';
  if (getSubCategoriesForKind(filterId).length === 0) return 'all';
  if (filterId === 'skill') {
    const rawSkill = state?.discoverSkillCategory;
    if (typeof rawSkill === 'string' && rawSkill.trim()) {
      return normalizeSubCategory(rawSkill, 'skill') || 'all';
    }
    return normalizeSubCategory(state?.discoverSubCategory, 'skill') || 'all';
  }
  return normalizeSubCategory(state?.discoverSubCategory, filterId) || 'all';
}

export function setActiveDiscoverSubCategory(state, slug, filterId = state?.tabFilter?.discover || 'all') {
  if (!state || typeof state !== 'object') return 'all';
  const normalized = normalizeSubCategory(slug, filterId) || 'all';
  state.discoverSubCategory = normalized;
  if (filterId === 'skill') {
    state.discoverSkillCategory = normalized;
  }
  state.subCategoryScroll = null;
  state.skillCategoryScroll = null;
  return normalized;
}

export function resetDiscoverSubCategory(state) {
  if (!state || typeof state !== 'object') return;
  state.discoverSubCategory = 'all';
  state.discoverSkillCategory = 'all';
  state.subCategoryScroll = null;
  state.skillCategoryScroll = null;
}

export function getSpinnerGlyph(state, effectiveUi) {
  if (effectiveUi?.reducedMotion) {
    return getIconMode() === 'ascii' ? '...' : '…';
  }
  return getSpinnerFrame(state?.spinIdx);
}

export function createAsyncRequestTracker() {
  let latestId = 0;
  return {
    next() {
      latestId += 1;
      return latestId;
    },
    isCurrent(id) {
      return id === latestId && id > 0;
    },
    invalidate() {
      latestId += 1;
      return latestId;
    },
    current() {
      return latestId;
    },
  };
}

/**
 * Serialize async jobs with pending-latest coalescing: at most one job executes at a time,
 * newer arrivals replace any queued intermediate job, and superseded/cancelled completions are ignored.
 */
export function createLatestSerialRunner(runJob) {
  let inFlight = false;
  let pending = null;
  let cancelled = false;
  let latestSeq = 0;
  let activeController = null;

  const drain = () => {
    if (cancelled || inFlight || !pending) return;
    const entry = pending;
    pending = null;
    inFlight = true;
    const controller = new AbortController();
    activeController = controller;

    Promise.resolve()
      .then(() => {
        if (cancelled || controller.signal.aborted) return false;
        return runJob(entry.payload, { signal: controller.signal });
      })
      .then(
        (res) => ({ ok: true, res }),
        (err) => ({ ok: false, err })
      )
      .then(/** @param {any} outcome */ (outcome) => {
        if (activeController === controller) {
          activeController = null;
        }
        inFlight = false;
        if (cancelled) {
          pending = null;
          return;
        }
        if (pending) {
          drain();
          return;
        }
        if (entry.seq !== latestSeq) return;
        entry.onDone?.(outcome.ok ? outcome.res : false, outcome.ok ? null : outcome.err);
      });
  };

  return {
    enqueue(payload, onDone) {
      if (cancelled) return 0;
      latestSeq += 1;
      const seq = latestSeq;
      pending = { payload, onDone, seq };
      drain();
      return seq;
    },
    cancel() {
      cancelled = true;
      pending = null;
      latestSeq += 1;
      if (activeController) {
        const controller = activeController;
        activeController = null;
        try {
          controller.abort();
        } catch {}
      }
    },
    isBusy() {
      return inFlight || pending !== null;
    },
  };
}

export function createInitialTuiState(overrides = {}) {
  const initialConfig = overrides.config || DEFAULT_CONFIG;
  const initialSessionOverrides = overrides.sessionUiOverrides || {};
  const initialEffectiveUi = overrides.effectiveUi || resolveEffectiveUi(initialConfig, initialSessionOverrides);
  return {
    tab: 0,
    selected: ALL_TABS.map(() => 0),
    selectedKey: ALL_TABS.map(() => null),
    config: initialConfig,
    sessionUiOverrides: initialSessionOverrides,
    effectiveUi: initialEffectiveUi,
    tempRevealedTab: null,
    detailPopup: null,
    welcomeModal: null,
    aboutModal: null,
    pathShadowModal: null,
    skillDriftModal: null,
    whatsNew: null,
    loading: false,
    busy: false,
    spinIdx: 0,
    statusMessage: '',
    harnesses: [],
    utilities: [],
    artifacts: [],
    wslInfo: { available: false, distros: [] },
    wslScans: new Map(),
    detectDesktopApps: true,
    desktopInfo: { apps: [], installed: [], appxAvailable: false },
    processInfo: null,
    muxPanes: [],
    ecosystem: { configs: [], mcpServers: [], mcpGroups: [], skills: [], lsps: [], rules: [], hooks: [], statuslines: [] },
    shellProfiles: [],
    ecosystemGroupedMcp: true,
    ecosystemHideUnconfigured: false,
    ecosystemHarnessPivot: 'all',
    doctorDiagnostics: null,
    discoverCatalog: [],
    latestRemoteRegistry: null,
    catalogGen: 0,
    discoverLimit: typeof initialConfig.discoverLimitPerCategory === 'number' ? initialConfig.discoverLimitPerCategory : 10,
    discoverCategoryBreakdown: initialConfig.discoverCategoryBreakdown !== false,
    discoverHideInstalled: false,
    discoverSubCategory:
      typeof overrides.discoverSubCategory === 'string'
        ? overrides.discoverSubCategory
        : typeof overrides.discoverSkillCategory === 'string' && overrides.tabFilter?.discover === 'skill'
          ? overrides.discoverSkillCategory
          : 'all',
    discoverSkillCategory:
      typeof overrides.discoverSkillCategory === 'string'
        ? overrides.discoverSkillCategory
        : typeof overrides.discoverSubCategory === 'string' && overrides.tabFilter?.discover === 'skill'
          ? overrides.discoverSubCategory
          : 'all',
    subCategoryScroll: null,
    skillCategoryScroll: null,
    tabFilter: { installed: 'all', discover: 'all', doctor: 'all', ecosystem: 'all' },
    tabFilterScroll: {},
    tabSort: { installed: 'default', discover: 'popular', doctor: 'severity', ecosystem: 'type' },
    inspectorScroll: 0,
    notice: null,
    toast: null,
    noticeHistory: [],
    noticesModal: null,
    batchSelected: new Set(),
    iconInfo: { mode: 'unicode', setting: 'auto' },
    mouseEnabled: true,
    filter: '',
    filtering: false,
    modal: null,
    textModal: null,
    bugReportModal: null,
    errorInboxUnfiled: 0,
    diffModal: null,
    themeModal: null,
    settingsModal: null,
    paletteModal: null,
    backupModal: null,
    psModal: false,
    psModalGen: 0,
    muxRefreshGen: 0,
    psScroll: 0,
    psSelectedPane: 0,
    appVersion: getAppVersion(),
    selfUpdate: null,
    confirm: null,
    picker: null,
    actionMenu: null,
    showHelp: false,
    helpScroll: 0,
    remoteControl: null,
    inventoryRefreshing: false,
    inventoryStale: false,
    inventoryCacheInfo: null,
    inventoryStream: {},
    // Per-bucket freshness (#266): epoch ms of the last live refresh of each layer, 0 = not yet refreshed.
    freshness: { local: 0, versions: 0, wsl: 0 },
    ...overrides,
  };
}

export const POSIX_SHARED_TMP_ROOT_RE = /^\/(?:private\/)?(?:tmp|var\/tmp|dev\/shm)$/;

export function resolveResolvablePathDir(rawPath, isDir = false) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  // Preserve leading/trailing spaces on POSIX where they are valid path characters; trim on Windows.
  const candidate = IS_WIN ? rawPath.trim() : rawPath;
  if (IS_WIN) {
    const trimmedStart = candidate.trimStart();
    if (/^[\\/]{2}/.test(trimmedStart) && !/^[\\/]{2}\?[\\/][A-Za-z]:[\\/]/.test(trimmedStart)) return null;
    // Require a drive-qualified local path on Windows (reject drive-relative `\tools\bin`).
    if (!/^(?:[\\/]{2}\?[\\/])?[A-Za-z]:[\\/]/.test(candidate)) return null;
  } else if (!path.isAbsolute(candidate)) {
    return null;
  }
  const rawDir = isDir ? candidate : path.dirname(candidate);
  if (!rawDir || rawDir === '.') return null;
  // Check PATH delimiter and control characters on the actual directory to be persisted (not the executable filename).
  if (rawDir.includes(path.delimiter) || /[\0\r\n\t\x01-\x1f\x7f]/.test(rawDir)) return null;
  // Decline ambiguous `..` segments using native separators only.
  const sepRe = IS_WIN ? /[\\/]+/ : /\/+/;
  if (rawDir.split(sepRe).includes('..')) return null;
  const normalizedDir = path.normalize(rawDir);
  if (!normalizedDir || normalizedDir === '.' || path.parse(normalizedDir).root === normalizedDir) return null;
  // Decline POSIX shared world-writable temporary root directories (`/tmp`, `/var/tmp`, `/dev/shm`).
  if (!IS_WIN && POSIX_SHARED_TMP_ROOT_RE.test(normalizedDir)) return null;
  return normalizedDir;
}

export function itemKey(tabIdxOrId, item, state = null) {
  if (!item) return null;
  const tid = getTabId(tabIdxOrId, state);
  if (tid === 'discover') return item.id || item.key || null;
  return item.key || item.id || null;
}

const MAX_NOTICE_HISTORY = 50;

/** A failed update check (no `latestVersion`) never erases a version that is already known. */
export function mergeSelfUpdate(prev, next) {
  return next?.latestVersion || !prev?.latestVersion ? next : prev;
}

export function recordNoticeEntry(state, level, text, opts = {}) {
  if (!state || typeof state !== 'object') return null;
  const rawStr = String(text ?? '');
  if (!rawStr.trim()) return null;
  // Redact multiline secrets BEFORE flattening line breaks so line-anchored YAML secret blocks (e.g. `tokens:`) are scrubbed.
  const cleanText = sanitizeText(redactSensitiveOutput(rawStr)).replace(/\r?\n/g, ' ').trim();
  if (!cleanText) return null;
  const normLevel = level || 'info';
  const ts = opts?.ts ?? Date.now();
  const entry = { ts, level: normLevel, text: cleanText };
  if (!Array.isArray(state.noticeHistory)) {
    state.noticeHistory = [];
  }
  state.noticeHistory.unshift(entry);
  if (state.noticeHistory.length > MAX_NOTICE_HISTORY) {
    state.noticeHistory.length = MAX_NOTICE_HISTORY;
  }
  state.toast = { level: normLevel, text: cleanText, ts };
  return entry;
}

export function batchKeyForItem(tabId, item) {
  if (!item || typeof item !== 'object') return null;
  if (tabId === 'installed') {
    if (item.key) return item.key;
    if (item.id && item.itemKind !== 'app' && !item.kind) return `cli:${item.id}`;
  }
  return itemKey(tabId, item);
}

export function isBatchSelectableItem(tabId, item) {
  if (!item || typeof item !== 'object') return false;
  if (tabId === 'installed') {
    return Boolean(
      (item.itemKind === 'cli' || item.itemKind === 'tui' || item.itemKind === 'utility' || !item.itemKind) &&
        item.kind !== 'distro' &&
        item.kind !== 'wsl-harness' &&
        item.kind !== 'wsl-lsp' &&
        item.installed &&
        (item.updateAction?.cmd || item.repairAction?.cmd)
    );
  }
  if (tabId === 'discover') {
    return Boolean(item.defaultInstall?.cmd);
  }
  return false;
}

export function toggleBatchSelectItem(state, tabId, item) {
  if (!state || !isBatchSelectableItem(tabId, item)) return false;
  const key = batchKeyForItem(tabId, item);
  if (!key) return false;
  if (!(state.batchSelected instanceof Set)) {
    state.batchSelected = new Set();
  }
  if (state.batchSelected.has(key)) {
    state.batchSelected.delete(key);
    return false;
  }
  state.batchSelected.add(key);
  return true;
}

export function clearBatchSelection(state) {
  if (state?.batchSelected instanceof Set) {
    state.batchSelected.clear();
  } else if (state && typeof state === 'object') {
    state.batchSelected = new Set();
  }
}

export function buildScopedUpdateAllConfirm(state, targets = []) {
  const items = Array.isArray(targets) ? targets : [];
  const activeFilter = state?.tabFilter?.installed || 'all';
  const activeQuery = String(state?.filter || '').trim();
  const isScoped = activeFilter !== 'all' || activeQuery.length > 0;
  const filterLabel = (TAB_FILTERS.installed || []).find((f) => f.id === activeFilter)?.label || activeFilter;
  const scopeParts = [];
  if (activeFilter !== 'all') scopeParts.push(`filter: ${filterLabel}`);
  if (activeQuery) scopeParts.push(`search: "${sanitizeText(activeQuery)}"`);

  const title = isScoped
    ? `Update ${items.length} visible outdated harness(es)`
    : `Update all ${items.length} outdated harnesses`;
  const lines = [];
  if (isScoped) {
    lines.push(`Scope: ${theme.accent2(scopeParts.join(' · '))}`);
    lines.push('');
  }
  for (const h of items) {
    lines.push(
      `• ${c.bold(theme.text(sanitizeText(h.name)))} (${sanitizeText(h.installedVersion || '—')} → ${theme.accent2(sanitizeText(h.latestVersion || '—'))}) · ${theme.muted(sanitizeText(h.updateAction?.label || 'auto'))}`
    );
  }
  return { title, lines, isScoped };
}

/** @param {Record<string, any>} [opts] */
export function summarizeManualRefreshNotice({
  regRes = null,
  regError = null,
  harnesses = [],
  catalogSuperseded = false,
} = {}) {
  const checkedOnline = Array.isArray(harnesses)
    ? harnesses.filter((h) => h && h.latestSource && h.latestSource.type !== 'none')
    : [];
  const failedChecks = checkedOnline.filter((h) => h.latestCheckStatus === 'failed' || h.latestCheckFailed);
  const offlineChecks = checkedOnline.filter((h) => h.latestCheckStatus === 'offline');
  const cachedFallbacks = failedChecks.filter((h) => h.latestCheckStatus === 'cached').length;
  const hardFailures = failedChecks.length - cachedFallbacks;

  const versionPersistFailed = harnesses?.versionCachePersisted === false;
  const regPersistFailed = regRes?.ok === true && regRes?.cached === false && regRes?.persisted === false;

  let versionPart = 'Refreshed versions';
  let hasVersionWarn = false;
  if (failedChecks.length > 0) {
    hasVersionWarn = true;
    const details = [];
    if (hardFailures > 0) details.push(`${hardFailures} failed`);
    if (cachedFallbacks > 0) details.push(`${cachedFallbacks} cached fallback`);
    if (offlineChecks.length > 0) details.push(`${offlineChecks.length} offline`);
    const failedNames = failedChecks.map((h) => sanitizeText(h.name || h.id || '')).filter(Boolean);
    const shownNames = failedNames.slice(0, 3);
    const moreCount = failedNames.length - shownNames.length;
    const namesPart =
      shownNames.length > 0
        ? `: ${shownNames.join(', ')}${moreCount > 0 ? ` +${moreCount} more` : ''}`
        : '';
    versionPart = `Version checks incomplete${namesPart} (${details.join(', ')})`;
  } else if (offlineChecks.length > 0) {
    hasVersionWarn = true;
    const cachedOffline = offlineChecks.filter((h) => Boolean(h.latestVersion)).length;
    const cacheNote = cachedOffline > 0 ? `${cachedOffline} cached` : 'no cached versions';
    versionPart = `Offline mode — skipped ${offlineChecks.length} version check(s) (${cacheNote})`;
  } else if (versionPersistFailed) {
    hasVersionWarn = true;
    versionPart = 'Refreshed versions in memory (cache write failed)';
  }

  if (catalogSuperseded) {
    return { level: hasVersionWarn ? 'warn' : 'ok', text: versionPart };
  }

  if (regError) {
    const safeErr = redactSensitiveOutput(String(regError?.message || regError))
      .replace(/\n+/g, ' ')
      .trim();
    return {
      level: 'warn',
      text: `${versionPart}; catalog fallback: ${safeErr || 'remote error'}`,
    };
  }
  if (regRes?.source === 'remote' || regRes?.fetched || (regRes?.ok === true && regRes?.cached === false)) {
    if (regPersistFailed) {
      return { level: 'warn', text: `${versionPart}; catalog refreshed in memory (cache write failed)` };
    }
    return hasVersionWarn
      ? { level: 'warn', text: `${versionPart}; catalog refreshed (remote)` }
      : { level: 'ok', text: 'Refreshed versions & catalog (remote)' };
  }
  if (regRes?.error) {
    const safeErr = redactSensitiveOutput(String(regRes.error))
      .replace(/\n+/g, ' ')
      .trim();
    return {
      level: 'warn',
      text: `${versionPart}; catalog fallback: ${safeErr || 'remote error'}`,
    };
  }
  return hasVersionWarn
    ? { level: 'warn', text: `${versionPart}; catalog cached` }
    : { level: 'info', text: 'Refreshed versions (catalog cached)' };
}

export function verifyNoSymlinkedAncestors(anchorDir, targetDir, label = 'target') {
  const lbl = String(label || 'target');
  const cap = lbl.charAt(0).toUpperCase() + lbl.slice(1);
  const anchorNorm = normalizeFsPath(path.resolve(anchorDir));
  let cur = path.resolve(targetDir);
  while (normalizeFsPath(cur) !== anchorNorm) {
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      return { ok: false, error: `${cap} path not found on disk (${err.code || err.message})` };
    }
    if (st.isSymbolicLink()) {
      return { ok: false, error: `Refusing to remove ${lbl} under symlinked/junctioned directory` };
    }
    if (!st.isDirectory()) {
      return { ok: false, error: `${cap} path ancestor is not a directory` };
    }
    const parent = path.dirname(cur);
    if (parent === cur) {
      return { ok: false, error: `${cap} directory is not inside expected root` };
    }
    cur = parent;
  }

  try {
    const realAnchor = fs.realpathSync(anchorDir);
    const actualRealDir = fs.realpathSync(targetDir);
    const expectedRealDir = path.join(realAnchor, path.relative(anchorDir, targetDir));
    if (normalizeFsPath(actualRealDir) !== normalizeFsPath(expectedRealDir)) {
      return { ok: false, error: `Refusing to remove ${lbl} under symlinked/junctioned directory` };
    }
    return { ok: true, realDir: actualRealDir };
  } catch (err) {
    return { ok: false, error: `Could not verify ${lbl} realpath (${err.code || err.message})` };
  }
}

export const MODAL_PRECEDENCE = Object.freeze([
  ['showHelp', 'help'],
  ['aboutModal', 'about'],
  ['themeModal', 'theme'],
  ['settingsModal', 'settings'],
  ['welcomeModal', 'welcome'],
  ['paletteModal', 'palette'],
  ['psModal', 'processes'],
  ['noticesModal', 'notices'],
  ['actionMenu', 'actionMenu'],
  ['diffModal', 'diff'],
  ['bugReportModal', 'bugReport'],
  ['textModal', 'text'],
  ['picker', 'picker'],
  ['confirm', 'confirm'],
  ['backupModal', 'backup'],
  ['modal', 'modal'],
  // Opened by the user from Doctor/Ecosystem; its confirm, diff and text dialogs stack above it (#583).
  ['skillDriftModal', 'skillDrift'],
  // Opens by itself, so it waits under anything the user opened (#519).
  ['pathShadowModal', 'pathShadow'],
  ['detailPopup', 'detailPopup'],
]);

export function getTopActiveModal(state) {
  if (!state || typeof state !== 'object') return null;
  for (const [prop, id] of MODAL_PRECEDENCE) {
    if (state[prop]) return id;
  }
  return null;
}

export function dismissActiveModal(state) {
  const topModal = getTopActiveModal(state);
  if (!topModal) return null;
  switch (topModal) {
    case 'help':
      state.showHelp = false;
      state.helpScroll = 0;
      return 'help';
    case 'about':
      state.aboutModal = null;
      return 'about';
    case 'pathShadow':
      state.pathShadowModal = null;
      return 'pathShadow';
    case 'skillDrift':
      state.skillDriftModal = null;
      return 'skillDrift';
    case 'theme':
      if (state.themeModal.originalThemeId) {
        setTheme(state.themeModal.originalThemeId);
      }
      state.themeModal = null;
      return 'theme';
    case 'settings':
      if (state.settingsModal.mode && state.settingsModal.mode !== 'main') {
        state.settingsModal.mode = 'main';
        state.settingsModal.inputBuffer = '';
        state.settingsModal.inputError = null;
        return 'settings-sub';
      }
      if (
        state.settingsModal.searchMode ||
        (typeof state.settingsModal.searchQuery === 'string' && state.settingsModal.searchQuery.trim())
      ) {
        state.settingsModal.searchMode = false;
        state.settingsModal.searchQuery = '';
        state.settingsModal.selected = 0;
        state.settingsModal.scrollStart = 0;
        return 'settings-search';
      }
      state.settingsModal.searchMode = false;
      state.settingsModal.searchQuery = '';
      state.settingsModal = null;
      return 'settings';
    case 'welcome':
      if (state.welcomeModal.mode !== 'whats-new') {
        if (state.welcomeModal.originalTheme) {
          setTheme(state.welcomeModal.originalTheme);
        }
        if (state.welcomeModal.originalIcons) {
          const origIcon = resolveIconMode(
            state.welcomeModal.originalIcons,
            state.sessionUiOverrides?.icons || state.sessionUiOverrides?.iconOverride || null,
            { ignoreEnv: Boolean(state.sessionUiOverrides?.iconsCleared) }
          );
          setIconMode(origIcon.mode);
          state.iconInfo = origIcon;
        }
      }
      state.welcomeModal = null;
      return 'welcome';
    case 'palette':
      state.paletteModal = null;
      return 'palette';
    case 'processes':
      state.psModal = false;
      state.psScroll = 0;
      return 'processes';
    case 'notices':
      state.noticesModal = null;
      return 'notices';
    case 'actionMenu':
      state.actionMenu = null;
      return 'actionMenu';
    case 'diff':
      state.diffModal = null;
      return 'diff';
    case 'bugReport':
      if (state.bugReportModal.editingDescription) {
        state.bugReportModal.editingDescription = false;
        state.bugReportModal.editBuffer = '';
        return 'bugReport-edit';
      }
      state.bugReportModal = null;
      return 'bugReport';
    case 'text': {
      const restorePs = Boolean(state.textModal?.restorePsModal);
      state.textModal = null;
      if (restorePs) {
        state.psModal = true;
      }
      return 'text';
    }
    case 'picker':
      state.picker = null;
      return 'picker';
    case 'confirm':
      state.confirm = null;
      return 'confirm';
    case 'backup':
      state.backupModal = null;
      return 'backup';
    case 'modal':
      if (!state.modal.running) {
        state.modal = null;
        return 'modal';
      }
      return null;
    case 'detailPopup':
      state.detailPopup = null;
      return 'detailPopup';
    default:
      return null;
  }
}

export function isTerminalTooSmall(cols = process.stdout.columns || 110, rows = process.stdout.rows || 30) {
  return cols < 60 || rows < 18;
}

export function redactUrlsInNoticeText(text) {
  if (typeof text !== 'string' || !text) return '';
  return text.replace(/https?:\/\/[^\s"<>)]+/gi, (match) => redactRegistryUrl(match.replace(/'+$/, '')));
}

/**
 * Reconcile in-memory harness `pinnedVersion`, `ignored`, and `updateStatus` fields against
 * the latest applied config so external edits or in-flight scans cannot leave stale status.
 */
export function applyConfigPinsAndIgnores(harnesses, cfg) {
  if (!Array.isArray(harnesses) || harnesses.length === 0) return harnesses;
  const pins = cfg && typeof cfg.pinnedVersions === 'object' && cfg.pinnedVersions ? cfg.pinnedVersions : {};
  const ignoredSet = new Set(
    (Array.isArray(cfg?.ignoredHarnesses) ? cfg.ignoredHarnesses : [])
      .filter((id) => typeof id === 'string')
      .map((id) => id.trim().toLowerCase())
      .filter(Boolean)
  );
  for (const h of harnesses) {
    if (!h || typeof h !== 'object') continue;
    const prevPinned = h.pinnedVersion || null;
    const nextPinned = typeof h.id === 'string' && Object.hasOwn(pins, h.id) ? pins[h.id] || null : null;
    h.pinnedVersion = nextPinned;
    h.ignored = typeof h.id === 'string' && ignoredSet.has(h.id.trim().toLowerCase());
    if (prevPinned !== nextPinned) {
      h.updateStatus = computeUpdateStatus(h);
    }
  }
  return harnesses;
}

const CACHED_HARNESS_DEFAULTS = Object.freeze({
  installed: false,
  ignored: false,
  pinnedVersion: null,
  inPath: false,
  installedVersion: null,
  healthNote: null,
  healthDetail: null,
  archNote: null,
  removeAction: null,
  addToPathAction: null,
  repairAction: null,
  updateAction: null,
  fixArchAction: null,
});

/**
 * Frame-1 hydration (#260): fill empty inventory state from the persisted cache so the first frame
 * shows the last known rows while the live scan runs.
 *
 * A cached harness only decorates an entry of the trusted catalog: static fields and catalog actions
 * come from `catalog`, the cache supplies display metadata, and rows with unknown IDs are dropped.
 * Scan-derived actions (`updateAction`, `removeAction`, ...) stay null until the live scan lands.
 *
 * @returns {{ hydrated: boolean, buckets: string[] }}
 */
export function hydrateStateFromInventoryCache(state, cache, { catalog = [] } = {}) {
  const buckets = [];
  const cached = cache?.buckets && typeof cache.buckets === 'object' ? cache.buckets : null;
  if (!state || !cached) return { hydrated: false, buckets };

  const cachedHarnesses = Array.isArray(cached.harnesses?.items) ? cached.harnesses.items : [];
  if (cachedHarnesses.length > 0 && state.harnesses.length === 0 && Array.isArray(catalog)) {
    const byId = new Map(cachedHarnesses.map((h) => [h.id, h]));
    const rows = catalog
      .filter((entry) => entry && byId.has(entry.id))
      .map((entry) => ({
        ...CACHED_HARNESS_DEFAULTS,
        ...byId.get(entry.id),
        ...entry,
        duplicates: [],
        npmInstalls: [],
        fromInventoryCache: true,
      }));
    if (rows.length > 0) {
      state.harnesses = rows;
      buckets.push('harnesses');
    }
  }

  const cachedUtilities = Array.isArray(cached.utilities?.items) ? cached.utilities.items : [];
  if (cachedUtilities.length > 0 && state.utilities.length === 0) {
    state.utilities = cachedUtilities.map((u) => ({
      install: null,
      installWin: null,
      installMac: null,
      updateAction: null,
      updateWithheldReason: null,
      worksWith: [],
      ...u,
      fromInventoryCache: true,
    }));
    buckets.push('utilities');
  }

  const cachedApps = Array.isArray(cached.desktopApps?.items) ? cached.desktopApps.items : [];
  if (cachedApps.length > 0 && state.detectDesktopApps && (state.desktopInfo?.apps || []).length === 0) {
    const apps = cachedApps.map((a) => ({
      appxNames: [],
      macAppNames: [],
      exePaths: [],
      launchAction: null,
      archNote: null,
      arm64Note: null,
      ...a,
      fromInventoryCache: true,
    }));
    state.desktopInfo = {
      apps,
      installed: apps.filter((a) => a.installed),
      appxAvailable: Boolean(cached.desktopApps.appxAvailable),
    };
    buckets.push('desktopApps');
  }

  const counts = cached.ecosystem?.counts;
  if (counts && typeof counts === 'object') buckets.push('ecosystem');

  if (buckets.length === 0) return { hydrated: false, buckets };
  state.inventoryCacheInfo = {
    hydrated: true,
    savedAt: Number(cache.savedAt) || 0,
    buckets,
    ecosystemCounts: counts && typeof counts === 'object' ? { ...counts } : null,
  };
  return { hydrated: true, buckets };
}

/**
 * Selectively patch one streamed discovery bucket into a list (#260). Rows are matched by stable ID;
 * by default a row whose full content is unchanged keeps its existing object and every other row takes
 * the live object (`diffOpts` can supply a cheaper signature and turn the reuse off). A cache-hydrated row always differs from a live row, so the live scan always replaces it.
 * Selection, scroll, filter, and modals are not touched: the cursor follows `state.selectedKey`.
 *
 * @returns {{ items: any[], added: string[], removed: string[], changed: string[], unchanged: string[], hasChanges: boolean }}
 */
export function patchInventoryBucket(state, bucket, prevItems, nextItems, diffOpts = {}) {
  const diff = diffInventoryByStableId(prevItems, nextItems, diffOpts);
  if (state && typeof state === 'object') {
    if (!state.inventoryStream || typeof state.inventoryStream !== 'object') state.inventoryStream = {};
    state.inventoryStream[bucket] = {
      added: diff.added.length,
      removed: diff.removed.length,
      changed: diff.changed.length,
      unchanged: diff.unchanged.length,
      at: Date.now(),
    };
  }
  return diff;
}

/** Cheap scan-identity signature of a harness row, for stream statistics (never for object reuse). */
export function harnessRowSignature(h) {
  return [
    h?.installed, h?.installedVersion, h?.activePath, h?.source, h?.arch, h?.health, h?.inPath,
    Boolean(h?.fromInventoryCache),
  ].join('\u0001');
}

/** Record when a refresh bucket (`local`, `versions`, `wsl`) last came from a live source (#266). */
export function markBucketFresh(state, bucket, at = Date.now()) {
  if (!state || typeof state !== 'object') return;
  const ts = Number(at);
  if (!Number.isFinite(ts) || ts <= 0) return;
  state.freshness = { local: 0, versions: 0, wsl: 0, ...state.freshness, [bucket]: ts };
}

/** Oldest upstream check among installed rows: the Versions bucket is only as fresh as its stalest answer. */
export function oldestLatestCheckedAt(harnesses, fallback = Date.now()) {
  let oldest = Infinity;
  for (const h of Array.isArray(harnesses) ? harnesses : []) {
    if (!h?.installed) continue;
    const ts = Number(h.latestCheckedAt);
    if (Number.isFinite(ts) && ts > 0 && ts < oldest) oldest = ts;
  }
  return Number.isFinite(oldest) ? Math.min(oldest, fallback) : fallback;
}

/** Compact age label: `now`, `12s ago`, `6m ago`, `2h ago`, `3d ago`. */
function formatFreshnessAge(at, now = Date.now()) {
  const ts = Number(at);
  if (!Number.isFinite(ts) || ts <= 0) return null;
  const sec = Math.max(0, Math.floor((now - ts) / 1000));
  if (sec < 2) return 'now';
  if (sec < 60) return `${sec}s ago`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h ago`;
  return `${Math.floor(sec / 86400)}d ago`;
}

/** `Local: 12s ago · Versions: 6m ago · WSL: 2h ago` for the buckets that were refreshed at least once. */
export function formatFreshnessLine(freshness, { now = Date.now(), ascii = false } = {}) {
  const parts = [];
  for (const [bucket, label] of [['local', 'Local'], ['versions', 'Versions'], ['wsl', 'WSL']]) {
    const age = formatFreshnessAge(freshness?.[bucket], now);
    if (age) parts.push(`${label}: ${age}`);
  }
  return parts.join(ascii ? ' | ' : ' · ');
}

/**
 * Map the selected row to the narrowest refresh that covers it (#266):
 * one harness, one utility, one WSL distro, one bucket, or the local host when nothing narrower exists.
 *
 * @returns {{ kind: 'harness' | 'utility', id: string, name: string }
 *   | { kind: 'wsl', distro: string, running: boolean, name: string }
 *   | { kind: 'bucket', bucket: 'desktopApps' | 'ecosystem', name: string }
 *   | { kind: 'local', name: string }}
 */
export function resolveRefreshTarget(item, tabId = 'installed') {
  const local = { kind: /** @type {'local'} */ ('local'), name: 'local host' };
  if (!item || typeof item !== 'object') return local;
  const name = String(item.name || item.title || item.id || '').trim();
  if (item.distro && (item.kind === 'distro' || item.kind === 'wsl-harness' || item.kind === 'wsl-lsp')) {
    return {
      kind: 'wsl',
      distro: item.distro.name,
      running: item.distro.state === 'Running',
      name: `WSL ${item.distro.name}`,
    };
  }
  if (tabId === 'ecosystem') return { kind: 'bucket', bucket: 'ecosystem', name: 'ecosystem' };
  if (tabId === 'doctor') {
    const h = item.harness;
    return h?.id ? { kind: 'harness', id: h.id, name: h.name || h.id } : local;
  }
  const kind = tabId === 'discover' ? item.discoverKind || 'cli' : item.itemKind || 'cli';
  if ((kind === 'cli' || kind === 'tui') && item.id) return { kind: 'harness', id: item.id, name: name || item.id };
  if (kind === 'utility' && item.id) return { kind: 'utility', id: item.id, name: name || item.id };
  if (kind === 'app') return { kind: 'bucket', bucket: 'desktopApps', name: 'desktop apps' };
  if (kind === 'mcp' || kind === 'skill' || kind === 'lsp') return { kind: 'bucket', bucket: 'ecosystem', name: 'ecosystem' };
  return local;
}

/** Record that a streamed bucket without stable rows (`processes`, `versions`, `wsl`, `ecosystem`) landed. */
export function markInventoryBucketStreamed(state, bucket) {
  if (!state || typeof state !== 'object') return;
  if (!state.inventoryStream || typeof state.inventoryStream !== 'object') state.inventoryStream = {};
  state.inventoryStream[bucket] = { at: Date.now() };
}
