import readline from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { IS_WIN, getPlatformLabel, copyToClipboard, copyToClipboardAsync, openExternalTarget, normalizeFsPath } from './platform.js';
import {
  BRACKETED_PASTE_ON,
  BRACKETED_PASTE_OFF,
  TERMINAL_OSC_CLEANUP,
  createInputDemuxer,
  installTerminalSafetyHooks,
  isEnterKey,
  isUpKey,
  isDownKey,
  isLeftKey,
  isRightKey,
} from './tui/input.js';
import {
  renderCenteredOverlay,
  buildActionMenuModal,
  buildDedupePickerModal,
  buildConfirmModal,
  buildThemeModal,
  buildProcessesModal,
  renderTextModal,
  renderDiffModal,
  renderLogModal,
  getLogModalViewportHeight,
  scrollLogModal,
  compositeToastPill,
  buildNoticesModal,
} from './tui/modals.js';
import {
  DOCTOR_FILTERS,
  DOCTOR_SORTS,
  getDoctorDisplayItems,
  buildDoctorMasterPanel,
  buildDoctorInspectorPanel,
} from './tui/doctor.js';
import {
  ECOSYSTEM_SECTIONS,
  ECOSYSTEM_SORTS,
  getEcosystemHarnesses,
  getEcosystemItems,
  buildEcosystemSectionRail,
  buildEcosystemMasterPanel,
  buildEcosystemInspectorPanel,
  buildEcosystemActionMenu,
} from './tui/ecosystem.js';
import {
  SETTINGS_CATEGORIES,
  createSettingsModalState,
  getVisibleSettingsRows,
  buildSettingsModal,
  handleSettingsModalKey,
  handleSettingsModalPaste,
  getSettingsModalListLength,
  scrollSettingsModal,
  redactRegistryUrl,
} from './tui/settings.js';
import {
  loadBundledWhatsNew,
  determineWelcomeMode,
  createWelcomeModalState,
  buildWelcomeModal,
  handleWelcomeModalKey,
  scrollWelcomeModal,
} from './tui/welcome.js';
import {
  createCommandPaletteState,
  buildCommandPaletteItems,
  filterPaletteItems,
  buildCommandPaletteModal,
  handleCommandPaletteKey,
  handleCommandPalettePaste,
  scrollCommandPalette,
} from './tui/palette.js';
import {
  redactSensitiveOutput,
  buildTroubleshootingBundle,
  buildShortTroubleshootPrompt,
  getPasteShortcutLabel,
  listTroubleshootingAgents,
  buildSafeHandoffEnv,
} from './tui/troubleshoot.js';
import {
  capturePosixTermios,
  isPosixForegroundTty,
  restorePosixTermios,
  startInteractiveHandoff,
} from './tui/handoff.js';
import {
  compareFilesRedacted,
  renderUnifiedDiff,
  redactSecretsText,
} from './diff.js';
export { createInputDemuxer };
import {
  c,
  theme,
  BOX,
  SPINNER_FRAMES,
  padRight,
  truncateVisible,
  sliceVisible,
  visibleLength,
  stripAnsi,
  paintSelectedRow,
  wrapText,
  renderBox,
  highlightMatchedText,
  joinHorizontal,
  sanitizeText,
  statusBadge,
  icons,
  setIconMode,
  getIconMode,
  setTheme,
  getTheme,
  listThemes,
  shouldEmitTerminalOsc,
  shouldEmitOscProgress,
  formatOscProgress,
  formatOscTitle,
  OSC_PROGRESS_CLEAR,
  OSC_TITLE_SAVE,
  OSC_TITLE_RESTORE,
} from './ansi.js';
import { scanHostHarnesses, scanHostHarnessesFast } from './scanner.js';
import { HARNESS_CATALOG } from './catalog.js';
import {
  buildDiscoverCatalog,
  applyDiscoverCategoryLimit,
  formatWorksWith,
  collectInstalledCompatIds,
  SKILL_CATEGORIES,
  filterDiscoverBySkillCategory,
} from './discover.js';
import { scanInstalledUtilitiesAsync, checkUtilityLatestVersions } from './utilities.js';
import { getAppVersion, checkSelfUpdate, runSelfUpdate, HM_RELEASES_URL } from './self-update.js';
import { refreshRemoteRegistry } from './registry.js';
import { checkLatestVersions, compareSemver, formatStars, fetchReleaseNotes } from './versions.js';
import {
  listWslDistros,
  scanWslDistro,
  loadWslCache,
  formatRelativeAge,
  getWslHarnessStatus,
  terminateWslDistro,
  shutdownWsl,
} from './wsl.js';
import {
  DEFAULT_CONFIG,
  configFileExists,
  getConfigPath,
  loadConfig,
  saveConfig,
  saveConfigSafe,
  replaceConfigSafe,
  resolveEffectiveUi,
} from './config.js';
import { resolveIconMode } from './fonts.js';
import { scanDesktopApps, attachDesktopApps, launchDesktopApp } from './desktop.js';
import { scanRunningProcesses, attachProcessInfo } from './processes.js';
import {
  scanEcosystemAsync,
  previewEcosystemItem as buildEcosystemPreview,
  isProtectedAuthFile,
  resolveSafeDiffReadPath,
} from './ecosystem.js';
import {
  runDoctorDiagnostics,
  buildDoctorReport,
  getBatchNativeDoctorTargets,
  isTrustedStaleLockPath,
} from './doctor.js';
import { attachDiskFootprints, pruneHarnessCache, scanRecentSessions, openSessionInTerminal } from './sessions.js';
import {
  runStreamingCommand,
  enforceBashPipefail,
  updateHostHarness,
  installDiscoverHarness,
  updateWslHarness,
  repairHostHarness,
  runNativeDoctor,
  fixHarnessArch,
  removeInstallAction,
  addDirToUserPath,
  cleanLeftoverArtifacts,
  formatBytes,
} from './updater.js';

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
const TAB_BY_ID = new Map(ALL_TABS.map((t) => [t.id, t]));

function getCanonicalTabIndex(tabId) {
  return CANONICAL_TAB_INDEX.get(tabId) ?? 0;
}

function getEffectiveUi(state) {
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

function clampTabIndex(tabIdx, state = null) {
  const count = state ? getVisibleTabs(state).length : TABS.length;
  if (typeof tabIdx !== 'number' || !Number.isFinite(tabIdx)) return 0;
  return Math.max(0, Math.min(Math.floor(tabIdx), Math.max(0, count - 1)));
}

function getTabId(tabIdx, state = null) {
  if (typeof tabIdx === 'string' && TAB_BY_ID.has(tabIdx)) return tabIdx;
  if (state) {
    const visible = getVisibleTabs(state);
    return visible[clampTabIndex(tabIdx, state)]?.id || 'installed';
  }
  return TABS[clampTabIndex(tabIdx)]?.id || 'installed';
}

function getSelectedSlot(state, tabIdxOrId = state?.tab ?? 0) {
  return getCanonicalTabIndex(getTabId(tabIdxOrId, state));
}

function getSpinnerGlyph(state, effectiveUi) {
  if (effectiveUi?.reducedMotion) {
    return getIconMode() === 'ascii' ? '...' : '…';
  }
  return SPINNER_FRAMES[(state?.spinIdx || 0) % SPINNER_FRAMES.length];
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
      .then((outcome) => {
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
    ecosystem: { configs: [], mcpServers: [], mcpGroups: [], skills: [], lsps: [], rules: [], hooks: [] },
    ecosystemGroupedMcp: true,
    ecosystemHideUnconfigured: false,
    ecosystemHarnessPivot: 'all',
    doctorDiagnostics: null,
    discoverCatalog: [],
    latestRemoteRegistry: null,
    catalogGen: 0,
    discoverLimit: 10,
    discoverHideInstalled: false,
    discoverSkillCategory: 'all',
    tabFilter: { installed: 'all', discover: 'all', doctor: 'all', ecosystem: 'all' },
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
    diffModal: null,
    themeModal: null,
    settingsModal: null,
    paletteModal: null,
    psModal: false,
    appVersion: getAppVersion(),
    selfUpdate: null,
    confirm: null,
    picker: null,
    actionMenu: null,
    showHelp: false,
    ...overrides,
  };
}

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

function normalizeSkillVersionKey(raw) {
  const clean = normalizeSkillVersionScalar(raw);
  if (!clean) return null;
  return clean.replace(/^v(?=\d)/i, '').toLowerCase();
}

export function formatSkillVersionTag(raw) {
  const clean = normalizeSkillVersionScalar(raw);
  if (!clean) return '';
  return /^\d/.test(clean) ? `v${clean}` : clean;
}

export function resolveSkillDuplicateStatus(itemOrSkill) {
  const sk = itemOrSkill?.skill || itemOrSkill || {};
  const explicit = itemOrSkill?.duplicateStatus || sk?.duplicateStatus || null;
  if (
    explicit === 'override' ||
    explicit === 'identical' ||
    explicit === 'unverified' ||
    explicit === 'unique'
  ) {
    return explicit;
  }
  if (sk?.isOverride || itemOrSkill?.isOverride) return 'override';
  if (
    sk?.isIdenticalDuplicate ||
    sk?.isDuplicate ||
    itemOrSkill?.isIdenticalDuplicate ||
    itemOrSkill?.isDuplicate
  ) {
    return 'identical';
  }
  return 'unique';
}

function isSkillDoctorDiagnostic(diag) {
  return Boolean(diag && (diag.kind === 'skill-override' || diag.kind === 'skill-duplicate'));
}

function findMatchingSkillDoctorDiagIndex(diagList, item) {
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
      diagKey === `skill-dup:${skillNameLower}` ||
      diagKey === `skill-duplicate:${skillNameLower}`
    );
  });
}

function hasSkillDoctorDiagnostic(state, item) {
  if (!item || !Array.isArray(state?.doctorDiagnostics?.items)) return false;
  return findMatchingSkillDoctorDiagIndex(state.doctorDiagnostics.items, item) >= 0;
}

function canDiffModalOpenDoctor(state, dm) {
  if (!dm) return false;
  const item = dm.item;
  if (item && (item.kind === 'skill' || item.itemKind === 'skill')) {
    return hasSkillDoctorDiagnostic(state, item);
  }
  return Boolean(dm.showDoctorAction ?? dm.canOpenDoctor);
}

function canTextModalOpenDoctor(state, tm) {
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

function compactDisplayPath(rawPath, maxWidth) {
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
  } catch {}
  const cap = Math.max(6, Math.floor(Number(maxWidth) || 24));
  const totalW = visibleLength(display);
  if (totalW <= cap) return display;
  const ellipsis = getIconMode() === 'ascii' ? '...' : '…';
  const ellW = visibleLength(ellipsis);
  const keepW = Math.max(2, cap - ellW);
  const tail = sliceVisible(display, Math.max(0, totalW - keepW), totalW);
  return truncateVisible(ellipsis + tail, cap);
}

const POSIX_SHARED_TMP_ROOT_RE = /^\/(?:private\/)?(?:tmp|var\/tmp|dev\/shm)$/;

function isTrustedPosixOwner(uid, myUid) {
  return uid === 0 || (myUid !== null && uid === myUid);
}

function isPosixPathSafeForUserPath(targetDir) {
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  const checkAncestorsAndTarget = (dirPath) => {
    let cur = path.normalize(dirPath);
    let isLeaf = true;
    while (true) {
      let lst;
      let st;
      try {
        lst = fs.lstatSync(cur);
        st = lst.isSymbolicLink() ? fs.statSync(cur) : lst;
      } catch {
        return false;
      }
      // For symlinks, check symlink ownership and target directory permissions (not symlink 0777 mode bits).
      if (lst.isSymbolicLink() && !isTrustedPosixOwner(lst.uid, myUid)) return false;
      if (!st.isDirectory()) return false;
      if (!isTrustedPosixOwner(st.uid, myUid)) return false;
      const otherWritable = (st.mode & 0o022) !== 0; // group- or world-writable
      const sticky = (st.mode & 0o1000) !== 0;
      if (isLeaf) {
        if (otherWritable) return false;
      } else if (otherWritable && !sticky) {
        // Non-sticky group/world-writable ancestor lets another user rename/replace our child directory.
        return false;
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
      isLeaf = false;
    }
    return true;
  };

  let realDir;
  try {
    realDir = fs.realpathSync(targetDir);
  } catch {
    return false;
  }
  if (path.parse(realDir).root === realDir || POSIX_SHARED_TMP_ROOT_RE.test(realDir)) return false;
  return checkAncestorsAndTarget(targetDir) && checkAncestorsAndTarget(realDir);
}

function resolveResolvablePathDir(rawPath, isDir = false) {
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

function resolveUtilityUpdateStatus(u) {
  if (!u || typeof u !== 'object') return 'managed';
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
      updateStatus: resolveUtilityUpdateStatus(u),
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
      health: dupStatus === 'identical' ? 'needs-repair' : 'ok',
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

  return [...cliItems, ...appItems, ...utilItems, ...mcpSource, ...skillItems, ...lspItems];
}

export function getDiscoverList(state) {
  let items = Array.isArray(state?.discoverCatalog) ? state.discoverCatalog : [];
  if (state?.discoverHideInstalled) {
    items = items.filter((it) => !it.alreadyInstalled);
  }
  return items;
}

const BUILTIN_HARNESS_BY_ID = new Map(HARNESS_CATALOG.map((h) => [h.id, h]));

export function getDiscoverWslInstallCmd(item) {
  if (!item || typeof item !== 'object' || item.custom === true) return null;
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
  return getDoctorDisplayItems({
    ...state,
    filter: '',
    tabFilter: { ...(state?.tabFilter || {}), doctor: 'all' },
  });
}

export function getWslFlatRows(state) {
  const rows = [];
  const distros = state?.wslInfo?.distros || [];
  const scans = state?.wslScans;
  for (const d of distros) {
    const scan = scans instanceof Map ? scans.get(d.name) : scans?.[d.name];
    rows.push({ key: `distro:${d.name}`, kind: 'distro', itemKind: 'wsl-distro', distro: d, scan });
    if (scan?.scanned) {
      for (const h of scan.harnesses || []) {
        rows.push({ key: `wsl:${d.name}:${h.id}`, kind: 'wsl-harness', itemKind: 'wsl-harness', distro: d, harness: h });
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
  return getEcosystemItems({
    ...state,
    filter: '',
    tabFilter: { ...(state?.tabFilter || {}), ecosystem: 'all' },
  });
}

function itemKey(tabIdxOrId, item, state = null) {
  if (!item) return null;
  const tid = getTabId(tabIdxOrId, state);
  if (tid === 'discover') return item.id || item.key || null;
  return item.key || item.id || null;
}

const MAX_NOTICE_HISTORY = 50;

export function recordNoticeEntry(state, level, text, opts = {}) {
  if (!state || typeof state !== 'object') return null;
  const cleanText = sanitizeText(String(text ?? '')).replace(/\r?\n/g, ' ').trim();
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

function batchKeyForItem(tabId, item) {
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

export function getSelectedBatchItems(state, tabId) {
  if (!(state?.batchSelected instanceof Set) || state.batchSelected.size === 0) return [];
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

export function clearBatchSelection(state) {
  if (state?.batchSelected instanceof Set) {
    state.batchSelected.clear();
  } else if (state && typeof state === 'object') {
    state.batchSelected = new Set();
  }
}

export function getScopedUpdateTargets(state) {
  return getListForTab(state, 'installed').filter((h) =>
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
    const failedNames = failedChecks.map((h) => sanitizeText(h.name || h.id || '')).filter(Boolean);
    const shownNames = failedNames.slice(0, 3);
    const moreCount = failedNames.length - shownNames.length;
    const namesPart =
      shownNames.length > 0
        ? `: ${shownNames.join(', ')}${moreCount > 0 ? ` +${moreCount} more` : ''}`
        : '';
    versionPart = `Version checks incomplete${namesPart} (${details.join(', ')})`;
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

function formatLatestDisplay(item) {
  if (item?.latestVersion) return sanitizeText(item.latestVersion);
  if (item?.itemKind === 'app' || item?.updateStatus === 'managed' || item?.latestSource?.type === 'none') return 'via app';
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
  } else if (tabId === 'discover') {
    hay.push(
      item.discoverKind,
      item.id,
      item.name,
      item.vendor,
      item.category,
      item.skillCategory,
      item.skillCategoryLabel,
      item.description,
      item.defaultInstall?.label
    );
  } else if (tabId === 'doctor') {
    hay.push(item.kind, item.title, item.subtitle, item.detail, item.harness?.id, item.harness?.name);
  } else if (tabId === 'ecosystem') {
    hay.push(item.kind, item.name, item.source, item.subtitle, item.detail, item.path);
  }
  return hay.some((v) => v && String(v).toLowerCase().includes(needle));
}

function applyTabCategoryFilter(tabId, items, filterId) {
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
      list.sort((a, b) => (typeKindRank[a.discoverKind] ?? 9) - (typeKindRank[b.discoverKind] ?? 9) || (a.popularRank ?? 99) - (b.popularRank ?? 99));
    } else if (sortId === 'stars') list.sort((a, b) => (b.stars || 0) - (a.stars || 0) || a.name.localeCompare(b.name));
    else if (sortId === 'name') list.sort((a, b) => a.name.localeCompare(b.name));
    else if (sortId === 'category') list.sort((a, b) => (a.category || '').localeCompare(b.category || '') || a.name.localeCompare(b.name));
    else {
      list.sort((a, b) => (popBucketRank[a.discoverKind] ?? 9) - (popBucketRank[b.discoverKind] ?? 9) || (a.popularRank ?? 99) - (b.popularRank ?? 99));
    }
  }
  return list;
}

function getUnfilteredRawForTab(state, tabId) {
  if (tabId === 'installed') return getInstalledUnifiedList(state);
  if (tabId === 'discover') return getDiscoverList(state);
  if (tabId === 'doctor') return getDoctorItems(state);
  return getEcosystemRows(state);
}

export function getListForTab(state, tabIdx) {
  const tid = getTabId(tabIdx, state);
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
  items = applyTabCategoryFilter(tid, items, catFilter);
  if (tid === 'discover' && catFilter === 'skill' && state?.discoverSkillCategory && state.discoverSkillCategory !== 'all') {
    items = filterDiscoverBySkillCategory(items, state.discoverSkillCategory);
  }
  if (q) {
    items = items.filter((item) => matchesQuery(tid, item, q));
  }
  const sorted = applyTabSort(tid, items, sortId);
  // Apply Discover per-category cap AFTER filtering, search, and sorting so searches & `New` filter never miss items
  if (tid === 'discover') {
    const limit = state?.discoverLimit !== undefined ? state.discoverLimit : 10;
    return applyDiscoverCategoryLimit(sorted, limit);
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

export function dismissActiveModal(state) {
  if (!state) return null;
  if (state.showHelp) {
    state.showHelp = false;
    state.helpScroll = 0;
    return 'help';
  }
  if (state.themeModal) {
    if (state.themeModal.originalThemeId) {
      setTheme(state.themeModal.originalThemeId);
    }
    state.themeModal = null;
    return 'theme';
  }
  if (state.settingsModal) {
    if (state.settingsModal.mode && state.settingsModal.mode !== 'main') {
      state.settingsModal.mode = 'main';
      state.settingsModal.inputBuffer = '';
      state.settingsModal.inputError = null;
      return 'settings-sub';
    }
    state.settingsModal = null;
    return 'settings';
  }
  if (state.welcomeModal) {
    if (state.welcomeModal.mode !== 'whats-new') {
      if (state.welcomeModal.originalTheme) {
        setTheme(state.welcomeModal.originalTheme);
      }
      if (state.welcomeModal.originalIcons) {
        const origIcon = resolveIconMode(
          state.welcomeModal.originalIcons,
          state.sessionUiOverrides?.iconOverride || null
        );
        setIconMode(origIcon.mode);
        state.iconInfo = origIcon;
      }
    }
    state.welcomeModal = null;
    return 'welcome';
  }
  if (state.paletteModal) {
    state.paletteModal = null;
    return 'palette';
  }
  if (state.psModal) {
    state.psModal = false;
    return 'processes';
  }
  if (state.noticesModal) {
    state.noticesModal = null;
    return 'notices';
  }
  if (state.diffModal) {
    state.diffModal = null;
    return 'diff';
  }
  if (state.textModal) {
    state.textModal = null;
    return 'text';
  }
  if (state.actionMenu) {
    state.actionMenu = null;
    return 'actionMenu';
  }
  if (state.picker) {
    state.picker = null;
    return 'picker';
  }
  if (state.confirm) {
    state.confirm = null;
    return 'confirm';
  }
  if (state.detailPopup) {
    state.detailPopup = null;
    return 'detailPopup';
  }
  if (state.modal && !state.modal.running) {
    state.modal = null;
    return 'modal';
  }
  return null;
}

function buildHelpOverlay(totalW, state = null, totalH = 25, meta = null) {
  const safeW = Math.max(40, Math.floor(Number(totalW) || 80));
  const safeH = Math.max(6, Math.floor(Number(totalH) || 25));
  const boxW = Math.min(safeW, Math.max(Math.min(58, safeW), Math.min(78, safeW - 8)));
  const innerW = Math.max(20, boxW - 2);
  const verStr = `v${state?.appVersion || getAppVersion()}`;
  const upHint = state?.selfUpdate?.updateAvailable
    ? ` → v${state.selfUpdate.latestVersion} available! (Ctrl+U to self-update)`
    : '';
  const effective = getEffectiveUi(state);
  const viewLabel = effective.viewMode === 'full' ? 'Full' : 'Simple';
  const rows = [
    '',
    ` ${c.bold(theme.accent(`Harness Manager ${verStr}`))}${upHint ? theme.warn(upHint) : theme.muted(' · github.com/ookla-ariel-ride/harness-manager')}`,
    '',
    ` ${c.bold(theme.accent('Navigation & Views'))}`,
    `   ${theme.keyCap('←→')} ${theme.keyCap('1-4')} ${theme.keyCap('Tab')}  Switch visible tabs (${viewLabel} View)`,
    `   ${theme.keyCap('V')}             Toggle Simple / Full View (tabs, chips & inspector)`,
    `   ${theme.keyCap('Space')} / ${theme.keyCap('I')}     Inspect selected item details popup`,
    `   ${theme.keyCap('P')} / ${theme.keyCap(',')}         Open Preferences (view, tabs, Welcome & What's New)`,
    `   ${theme.keyCap(':')} / ${theme.keyCap('Ctrl+P')}    Command Palette (includes hidden tabs & Welcome)`,
    `   ${theme.keyCap('↑↓')} ${theme.keyCap('PgUp/Dn')} ${theme.keyCap('j k')}  Move selection (${theme.keyCap('Home')} / ${theme.keyCap('End')})`,
    `   ${theme.keyCap('g')} ${theme.keyCap('s')} ${theme.keyCap('/')}       Category filter / Sort / Live search`,
    `   ${theme.keyCap('Enter')} ${theme.keyCap('[ ]')} ${theme.keyCap('v')}  Actions menu / Scroll Inspector / Preview notes`,
    `   ${theme.keyCap('t')} ${theme.keyCap('N')} ${theme.keyCap('M')} ${theme.keyCap('n')} ${theme.keyCap('m')}  Theme / Notices / RAM / Icons / Mouse`,
    `   ${theme.keyCap('Ctrl+U')} ${theme.keyCap('r')} ${theme.keyCap('?')} ${theme.keyCap('q')}  Self-update hm / Refresh / Help / Quit`,
    '',
    ` ${c.bold(theme.accent('Installed · Discover · Doctor · Ecosystem'))}`,
    `   ${theme.keyCap('u')} / ${theme.keyCap('U')} ${theme.keyCap('b')} ${theme.keyCap('B')}   Update / Update ALL / Batch select / Outdated`,
    `   ${theme.keyCap('l')} ${theme.keyCap('a')} ${theme.keyCap('x')} ${theme.keyCap('p')} ${theme.keyCap('d')}  Launch / Toggle apps / Dupes / PATH / Doctor`,
    `   ${theme.keyCap('w')} ${theme.keyCap('S')}         WSL scan / Stop VM (Installed → WSL)`,
    `   ${theme.keyCap('i')} ${theme.keyCap('o')} ${theme.keyCap('b')}/${theme.keyCap('B')} ${theme.keyCap('H')} ${theme.keyCap('L')}  Install / Web / Batch / Hide / Limit (Discover)`,
    `   ${theme.keyCap('f')} ${theme.keyCap('F')} ${theme.keyCap('K')} ${theme.keyCap('c')} ${theme.keyCap('B')} ${theme.keyCap('R')}  Fix / All / Cache prune / Clean / Doctors / Report`,
    `   ${theme.keyCap('G')} ${theme.keyCap('H')} ${theme.keyCap('b')}       Group MCP / Hide uncfg / Tool pivot (Ecosystem)`,
    '',
  ].map((row) => (row ? truncateVisible(row, innerW) : ''));

  const cappedH = Math.min(safeH, Math.min(25, Math.max(12, safeH)));
  const boxH = Math.min(cappedH, rows.length + 2);
  const innerH = Math.max(4, boxH - 2);
  const maxScroll = Math.max(0, rows.length - innerH);
  const scrollOff = Math.max(0, Math.min(Math.floor(Number(state?.helpScroll) || 0), maxScroll));
  if (meta && typeof meta === 'object') {
    meta.maxScroll = maxScroll;
  }
  const visibleRows = rows.slice(scrollOff, scrollOff + innerH);
  const rightTitle =
    maxScroll > 0
      ? theme.muted(`${scrollOff + 1}-${Math.min(rows.length, scrollOff + innerH)}/${rows.length} (↑↓) · Esc`)
      : theme.muted('Esc to close');

  return renderBox({
    title: c.bold(theme.accent('Keyboard Shortcuts')),
    rightTitle,
    width: boxW,
    height: boxH,
    content: visibleRows,
    focused: true,
    scrollbar: maxScroll > 0 ? { offset: scrollOff, visible: innerH, total: rows.length } : null,
  });
}

function isTerminalTooSmall(cols = process.stdout.columns || 110, rows = process.stdout.rows || 30) {
  return cols < 60 || rows < 18;
}

function redactUrlsInNoticeText(text) {
  if (typeof text !== 'string' || !text) return '';
  return text.replace(/https?:\/\/[^\s"<>)]+/gi, (match) => redactRegistryUrl(match.replace(/'+$/, '')));
}

function buildSmallTerminalFrame(physW, physH) {
  const w = Math.max(1, Math.floor(physW));
  const h = Math.max(1, Math.floor(physH));
  if (w >= 28 && h >= 7) {
    const boxW = Math.min(w, 48);
    const boxH = Math.min(h, 7);
    const innerW = Math.max(4, boxW - 2);
    const body = [
      truncateVisible(` ${theme.subtle('Current:')} ${c.bold(theme.warn(`${w}×${h}`))}   ${theme.subtle('Min:')} ${theme.ok('60×18')}`, innerW),
      truncateVisible(` ${theme.muted('Resize terminal to view Harness Manager.')}`, innerW),
      truncateVisible(` ${theme.keyCap('q')} ${theme.subtle('or')} ${theme.keyCap('Ctrl+C')} ${theme.subtle('to quit')}`, innerW),
    ];
    const box = renderBox({
      title: c.bold(theme.warn('Terminal Too Small')),
      width: boxW,
      height: boxH,
      content: body.slice(0, Math.max(1, boxH - 2)),
      focused: true,
    });
    const centered = renderCenteredOverlay(w, h, box);
    return centered
      .slice(0, h)
      .map((line) => truncateVisible(line, w))
      .join('\n');
  }
  const compact = [
    theme.warn(c.bold(`Too small (${w}x${h})`)),
    theme.subtle('Min: 60x18'),
    theme.muted('Resize or [q]/Ctrl+C'),
  ];
  return compact
    .slice(0, h)
    .map((line) => truncateVisible(line, w))
    .join('\n');
}

const VERIFIED_CURRENT_STATUSES = new Set(['up-to-date', 'ahead']);

export function buildTerminalRestoreSequence({ oscTitleEnabled = false, oscProgressEnabled = false } = {}) {
  const oscSuffix =
    (oscProgressEnabled ? OSC_PROGRESS_CLEAR : '') + (oscTitleEnabled ? OSC_TITLE_RESTORE : '');
  return `${BRACKETED_PASTE_OFF}\x1b[?1000l\x1b[?1006l\x1b[?25h\x1b[?1049l${oscSuffix}`;
}

/**
 * Diff consecutive rendered frames when terminal dimensions match and a full redraw wasn't requested.
 * Emits only modified rows using cursor positioning (`\x1b[<row>;1H`), SGR reset (`\x1b[0m`), and
 * line clear (`\x1b[K`) wrapped in synchronized output (`\x1b[?2026h`...`\x1b[?2026l`).
 * Always emits a full-frame write when `fullRedraw` is true, no previous frame exists, or dimensions changed.
 */
export function buildFrameDiffPayload(prevState, nextFrame, cols, rows, { fullRedraw = false } = {}) {
  const frameStr = typeof nextFrame === 'string' ? nextFrame : String(nextFrame ?? '');
  const nextLines = frameStr.split('\n');
  const nextState = { lines: nextLines, cols, rows };
  const dimsMatch =
    Boolean(prevState) &&
    Array.isArray(prevState.lines) &&
    prevState.cols === cols &&
    prevState.rows === rows;

  if (fullRedraw || !dimsMatch) {
    return {
      output: '\x1b[?2026h\x1b[H\x1b[2J' + frameStr + '\x1b[?2026l',
      fullRedraw: true,
      changedRows: nextLines.length,
      nextState,
    };
  }

  const prevLines = prevState.lines;
  const rowCount = Math.max(prevLines.length, nextLines.length);
  const parts = [];
  let changedRows = 0;
  for (let i = 0; i < rowCount; i++) {
    const prevRow = i < prevLines.length ? prevLines[i] : '';
    const nextRow = i < nextLines.length ? nextLines[i] : '';
    if (prevRow !== nextRow) {
      changedRows += 1;
      // Clear full line BEFORE writing replacement so full-width rows (pending autowrap on last cell) never lose their right border to CSI K.
      parts.push(`\x1b[${i + 1};1H\x1b[0m\x1b[K${nextRow}\x1b[0m`);
    }
  }

  if (changedRows === 0) {
    return {
      output: '',
      fullRedraw: false,
      changedRows: 0,
      nextState,
    };
  }

  return {
    output: '\x1b[?2026h' + parts.join('') + '\x1b[?2026l',
    fullRedraw: false,
    changedRows,
    nextState,
  };
}

function scrubRedactedCopyText(text, opts = {}) {
  // Reuse the existing shared output + secret redactors (same stack as diffModal copy),
  // preserving homeDir and truncatedHead fail-closed handling.
  return redactSecretsText(
    redactSensitiveOutput(text, {
      homeDir: opts.homeDir,
      truncatedHead: Boolean(opts.truncatedHead),
    })
  );
}

export function buildRedactedModalText(modal, opts = {}) {
  const rawJoined = Array.isArray(modal?.lines)
    ? modal.lines.map((entry) => String(entry ?? '')).join('\n')
    : typeof modal?.lines === 'string'
      ? modal.lines
      : '';
  if (!rawJoined) return '';
  // Apply truncation-aware redaction first, then standalone JWT/secret scrubbers.
  const flat = scrubRedactedCopyText(rawJoined, {
    homeDir: opts.homeDir,
    truncatedHead: Boolean(modal?.truncatedHead),
  }).split('\n');
  while (flat.length > 0 && flat[flat.length - 1] === '') {
    flat.pop();
  }
  return flat.join('\n');
}

const DETAIL_COPY_STRUCTURAL_KEYS = new Set([
  'id',
  'key',
  'kind',
  'itemKind',
  'discoverKind',
  'updateStatus',
  'health',
  'status',
  'severity',
  'arch',
  'hostArch',
  'archStatus',
  'duplicateStatus',
  'transport',
  'harnessId',
  'scope',
  'scopes',
  'skillCategory',
  'state',
]);

const DETAIL_COPY_WRAPPED_KEYS = new Set(['description', 'healthNote', 'healthDetail', 'detail']);

function redactDetailCopyValue(value, homeDir, stats, seen = new WeakMap(), propKey = null) {
  if (typeof value === 'string') {
    const out =
      propKey && DETAIL_COPY_STRUCTURAL_KEYS.has(propKey)
        ? value
        : scrubRedactedCopyText(value, { homeDir });
    // Size copy width from single-line kvRow fields (paths/URLs/commands), not multi-paragraph wrapped prose,
    // so a 200 KiB description wraps cleanly instead of allocating a 200k-column box.
    if (!propKey || !DETAIL_COPY_WRAPPED_KEYS.has(propKey)) {
      for (const seg of out.split('\n')) {
        const len = visibleLength(seg);
        if (len > stats.maxLen) stats.maxLen = len;
      }
    }
    return out;
  }
  if (!value || typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    const arr = [];
    seen.set(value, arr);
    for (const entry of value) {
      arr.push(redactDetailCopyValue(entry, homeDir, stats, seen, null));
    }
    return arr;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  const out = {};
  seen.set(value, out);
  for (const [k, v] of Object.entries(value)) {
    out[k] = redactDetailCopyValue(v, homeDir, stats, seen, k);
  }
  return out;
}

export function buildDetailPopupPlainText(state, opts = {}) {
  const safeTab = clampTabIndex(state?.tab, state);
  const renderState = safeTab === state?.tab ? state : { ...state, tab: safeTab };
  const activeTabId = getTabId(safeTab, renderState);
  const activeSlot = getCanonicalTabIndex(activeTabId);
  const stats = { maxLen: 0 };

  let rawSelectedItem = null;
  let hasPopupFooter = true;
  if (activeTabId === 'doctor') {
    const docItems = getDoctorDisplayItems(renderState);
    const docSelIdx = Math.max(0, Math.min(renderState.selected?.[activeSlot] || 0, Math.max(0, docItems.length - 1)));
    rawSelectedItem = docItems[docSelIdx] || null;
  } else if (activeTabId === 'ecosystem') {
    const ecoItems = getEcosystemItems(renderState);
    const ecoSelIdx = Math.max(0, Math.min(renderState.selected?.[activeSlot] || 0, Math.max(0, ecoItems.length - 1)));
    rawSelectedItem = ecoItems[ecoSelIdx] || null;
  } else {
    const list = getListForTab(renderState, activeTabId);
    hasPopupFooter = list.length > 0;
    const sel = list.length > 0 ? Math.max(0, Math.min(renderState.selected?.[activeSlot] ?? 0, list.length - 1)) : 0;
    rawSelectedItem = list[sel] || null;
  }

  // Redact every complete logical field BEFORE any line wrapping or column truncation so secrets
  // split across wrap boundaries can never survive unredacted, and size width above the longest field
  // (including Windows extended-length paths) so kvRow never clips values with an ellipsis.
  const safeSelectedItem = rawSelectedItem
    ? redactDetailCopyValue(rawSelectedItem, opts.homeDir, stats)
    : null;
  const copyW = Math.min(32768, Math.max(80, Math.floor(Number(opts.width) || Math.max(240, stats.maxLen + 64))));
  const initialH = Math.max(40, Math.floor(Number(opts.height) || 40));
  const popupState = { ...renderState, inspectorScroll: 0 };

  const renderAtHeight = (targetH) => {
    const popupMeta = { inspectorMaxScroll: 0, maxScroll: 0 };
    let popupLines;
    if (activeTabId === 'doctor') {
      popupLines = buildDoctorInspectorPanel(popupState, safeSelectedItem, copyW, targetH, popupMeta, {
        isPopup: true,
      });
    } else if (activeTabId === 'ecosystem') {
      popupLines = buildEcosystemInspectorPanel(popupState, safeSelectedItem, copyW, targetH, popupMeta, {
        isPopup: true,
      });
    } else {
      popupLines = buildInspectorPanel(popupState, copyW, targetH, {
        isPopup: true,
        meta: popupMeta,
        itemOverride: safeSelectedItem,
        unclipped: true,
      });
    }
    const overflow = Math.max(Number(popupMeta.maxScroll) || 0, Number(popupMeta.inspectorMaxScroll) || 0);
    return { popupLines, overflow };
  };

  let rendered = renderAtHeight(initialH);
  if (rendered.overflow > 0) {
    rendered = renderAtHeight(initialH + rendered.overflow + 10);
  }
  const { popupLines } = rendered;
  if (!Array.isArray(popupLines) || popupLines.length < 3) return '';

  // Drop top/bottom box borders and the 2-line popup shortcut footer (`sep` + key hints) when present
  const bodyEnd = hasPopupFooter ? Math.max(1, popupLines.length - 3) : popupLines.length - 1;
  const rawBody = [];
  for (let i = 1; i < bodyEnd; i++) {
    const plain = stripAnsi(String(popupLines[i] ?? ''));
    const inner = plain.length >= 2 ? plain.slice(1, -1) : plain;
    const trimmedRight = inner.trimEnd();
    const unpadded = trimmedRight.startsWith(' ') ? trimmedRight.slice(1) : trimmedRight;
    const normalized = /^[─-]{10,}$/.test(unpadded) ? '─'.repeat(40) : unpadded;
    rawBody.push(normalized);
  }
  while (rawBody.length > 0 && rawBody[rawBody.length - 1] === '') {
    rawBody.pop();
  }
  if (rawBody.length === 0) return '';
  return scrubRedactedCopyText(rawBody.join('\n'), { homeDir: opts.homeDir });
}

export function buildTerminalTabTitle(state) {
  if (state?.modal?.running) {
    const title = sanitizeText(state.modal.title || '').trim() || 'Running';
    return `hm · ${title}`;
  }
  if (state?.loading || state?.busy) {
    const status = sanitizeText(state.statusMessage || '').trim() || 'Scanning…';
    return `hm · ${status}`;
  }
  const installed = (state?.harnesses || []).filter((h) => h && h.installed && !h.ignored);
  const harnessUpdates = installed.filter((h) => h.updateStatus === 'outdated').length;
  const utilUpdates = (state?.utilities || []).filter(
    (u) => u && u.installed && !u.ignored && resolveUtilityUpdateStatus(u) === 'outdated'
  ).length;
  const updates = harnessUpdates + utilUpdates;
  const repairs = installed.filter((h) => h.updateStatus === 'needs-repair' || h.health === 'needs-repair').length;
  const parts = [];
  if (updates > 0) parts.push(`${updates} update${updates === 1 ? '' : 's'}`);
  if (repairs > 0) parts.push(`${repairs} repair${repairs === 1 ? '' : 's'}`);
  if (parts.length > 0) return `hm · ${parts.join(', ')}`;
  const verifiedCount = installed.filter((h) => VERIFIED_CURRENT_STATUSES.has(h.updateStatus)).length;
  const unknownCount = installed.filter((h) => !h.updateStatus || h.updateStatus === 'unknown').length;
  if (unknownCount === 0 && verifiedCount > 0) return 'hm · up to date';
  return 'hm';
}

export function buildTerminalProgressSequence(state) {
  const reducedMotion = Boolean(getEffectiveUi(state).reducedMotion);
  if (state?.modal?.running) {
    if (Number.isFinite(state.modal.progressPct)) {
      return formatOscProgress('normal', state.modal.progressPct);
    }
    return formatOscProgress('indeterminate', 0, { reducedMotion });
  }
  if (state?.modal?.done && !state.modal.ok && !state.modal.cancelled) {
    return formatOscProgress('error', 100);
  }
  if (state?.loading || state?.busy) {
    return formatOscProgress('indeterminate', 0, { reducedMotion });
  }
  return formatOscProgress('clear');
}

function buildMainBodyLines(renderState, safeTab, W, bodyH, effectiveUi, isAscii, hitMap) {
  const bodyLines = [];
  const activeTabId = getTabId(safeTab, renderState);
  const activeSlot = getCanonicalTabIndex(activeTabId);
  const isPopupInspector = effectiveUi.inspectorMode === 'popup';
  const panelSpinGlyph = effectiveUi.reducedMotion
    ? isAscii
      ? '.'
      : '…'
    : SPINNER_FRAMES[(renderState.spinIdx || 0) % SPINNER_FRAMES.length];

  if (activeTabId === 'discover' && W >= 108) {
    const railW = 19;
    if (isPopupInspector) {
      const listW = W - railW - 1;
      const railBox = buildDiscoverCategoryRail(renderState, railW, bodyH, hitMap);
      const listBox = buildMasterPanel(renderState, listW, bodyH, hitMap, { colOffset: railW + 1, skipFilterPills: true });
      bodyLines.push(...joinHorizontal(railBox, listBox, 1));
    } else {
      const rightW = Math.min(40, Math.max(32, Math.floor(W * 0.32)));
      const midW = W - railW - rightW - 2;
      const railBox = buildDiscoverCategoryRail(renderState, railW, bodyH, hitMap);
      const midBox = buildMasterPanel(renderState, midW, bodyH, hitMap, { colOffset: railW + 1, skipFilterPills: true });
      const inspMeta = { maxScroll: 0 };
      const rightBox = buildInspectorPanel(renderState, rightW, bodyH, { meta: inspMeta });
      if (hitMap) {
        hitMap.inspectorBounds = { startCol: railW + midW + 3, endCol: W, startRow: 3, endRow: 2 + bodyH };
        hitMap.inspectorMaxScroll = Math.max(0, Math.floor(Number(inspMeta.maxScroll) || 0));
      }
      bodyLines.push(...joinHorizontal(joinHorizontal(railBox, midBox, 1), rightBox, 1));
    }
  } else if (activeTabId === 'ecosystem' && W >= 108) {
    const railW = 21;
    const ecoItems = getEcosystemItems(renderState);
    const ecoSelIdx = Math.max(0, Math.min(renderState.selected?.[activeSlot] || 0, Math.max(0, ecoItems.length - 1)));
    const ecoSelected = ecoItems[ecoSelIdx] || null;
    if (isPopupInspector) {
      const listW = W - railW - 1;
      const railBox = buildEcosystemSectionRail(renderState, railW, bodyH, hitMap);
      const listBox = buildEcosystemMasterPanel(renderState, listW, bodyH, hitMap, {
        colOffset: railW + 1,
        skipFilterPills: true,
        items: ecoItems,
        selectedIndex: ecoSelIdx,
        spinGlyph: panelSpinGlyph,
      });
      bodyLines.push(...joinHorizontal(railBox, listBox, 1));
    } else {
      const rightW = Math.min(42, Math.max(32, Math.floor(W * 0.33)));
      const midW = W - railW - rightW - 2;
      const railBox = buildEcosystemSectionRail(renderState, railW, bodyH, hitMap);
      const midBox = buildEcosystemMasterPanel(renderState, midW, bodyH, hitMap, {
        colOffset: railW + 1,
        skipFilterPills: true,
        items: ecoItems,
        selectedIndex: ecoSelIdx,
        spinGlyph: panelSpinGlyph,
      });
      const rightBox = buildEcosystemInspectorPanel(renderState, ecoSelected, rightW, bodyH, hitMap);
      if (hitMap) {
        hitMap.inspectorBounds = { startCol: railW + midW + 3, endCol: W, startRow: 3, endRow: 2 + bodyH };
      }
      bodyLines.push(...joinHorizontal(joinHorizontal(railBox, midBox, 1), rightBox, 1));
    }
  } else if (activeTabId === 'ecosystem') {
    const ecoItems = getEcosystemItems(renderState);
    const ecoSelIdx = Math.max(0, Math.min(renderState.selected?.[activeSlot] || 0, Math.max(0, ecoItems.length - 1)));
    const ecoSelected = ecoItems[ecoSelIdx] || null;
    if (isPopupInspector) {
      const box = buildEcosystemMasterPanel(renderState, W, bodyH, hitMap, {
        skipFilterPills: false,
        items: ecoItems,
        selectedIndex: ecoSelIdx,
        spinGlyph: panelSpinGlyph,
      });
      bodyLines.push(...box);
    } else if (W >= 104) {
      const rightW = Math.min(48, Math.max(36, Math.floor(W * 0.37)));
      const leftW = W - rightW - 1;
      const leftBox = buildEcosystemMasterPanel(renderState, leftW, bodyH, hitMap, {
        skipFilterPills: false,
        items: ecoItems,
        selectedIndex: ecoSelIdx,
        spinGlyph: panelSpinGlyph,
      });
      const rightBox = buildEcosystemInspectorPanel(renderState, ecoSelected, rightW, bodyH, hitMap);
      if (hitMap) {
        hitMap.inspectorBounds = { startCol: leftW + 2, endCol: W, startRow: 3, endRow: 2 + bodyH };
      }
      bodyLines.push(...joinHorizontal(leftBox, rightBox, 1));
    } else {
      const inspH = Math.min(10, Math.max(7, Math.floor(bodyH * 0.36)));
      const masterH = Math.max(6, bodyH - inspH);
      const masterLines = buildEcosystemMasterPanel(renderState, W, masterH, hitMap, {
        skipFilterPills: false,
        items: ecoItems,
        selectedIndex: ecoSelIdx,
        spinGlyph: panelSpinGlyph,
      });
      bodyLines.push(...masterLines);
      bodyLines.push(...buildEcosystemInspectorPanel(renderState, ecoSelected, W, inspH, hitMap));
      if (hitMap) {
        hitMap.inspectorBounds = { startCol: 1, endCol: W, startRow: 3 + masterH, endRow: 2 + bodyH };
      }
    }
  } else if (activeTabId === 'doctor') {
    const docItems = getDoctorDisplayItems(renderState);
    const docSelIdx = Math.max(0, Math.min(renderState.selected?.[activeSlot] || 0, Math.max(0, docItems.length - 1)));
    const docSelected = docItems[docSelIdx] || null;
    const docRenderState = { ...renderState, selected: docSelIdx };
    if (isPopupInspector) {
      bodyLines.push(...buildDoctorMasterPanel(docRenderState, W, bodyH, hitMap, { spinGlyph: panelSpinGlyph }));
    } else if (W >= 104) {
      const rightW = Math.min(48, Math.max(36, Math.floor(W * 0.37)));
      const leftW = W - rightW - 1;
      const leftBox = buildDoctorMasterPanel(docRenderState, leftW, bodyH, hitMap, { spinGlyph: panelSpinGlyph });
      const rightBox = buildDoctorInspectorPanel(renderState, docSelected, rightW, bodyH, hitMap);
      if (hitMap) {
        hitMap.inspectorBounds = { startCol: leftW + 2, endCol: W, startRow: 3, endRow: 2 + bodyH };
      }
      bodyLines.push(...joinHorizontal(leftBox, rightBox, 1));
    } else {
      const inspH = Math.min(10, Math.max(7, Math.floor(bodyH * 0.36)));
      const masterH = Math.max(6, bodyH - inspH);
      bodyLines.push(...buildDoctorMasterPanel(docRenderState, W, masterH, hitMap, { spinGlyph: panelSpinGlyph }));
      bodyLines.push(...buildDoctorInspectorPanel(renderState, docSelected, W, inspH, hitMap));
      if (hitMap) {
        hitMap.inspectorBounds = { startCol: 1, endCol: W, startRow: 3 + masterH, endRow: 2 + bodyH };
      }
    }
  } else if (isPopupInspector) {
    bodyLines.push(...buildMasterPanel(renderState, W, bodyH, hitMap));
  } else if (W >= 104) {
    const rightW = Math.min(48, Math.max(36, Math.floor(W * 0.37)));
    const leftW = W - rightW - 1;
    const leftBox = buildMasterPanel(renderState, leftW, bodyH, hitMap);
    const inspMeta = { maxScroll: 0 };
    const rightBox = buildInspectorPanel(renderState, rightW, bodyH, { meta: inspMeta });
    if (hitMap) {
      hitMap.inspectorBounds = { startCol: leftW + 2, endCol: W, startRow: 3, endRow: 2 + bodyH };
      hitMap.inspectorMaxScroll = Math.max(0, Math.floor(Number(inspMeta.maxScroll) || 0));
    }
    bodyLines.push(...joinHorizontal(leftBox, rightBox, 1));
  } else {
    const inspH = Math.min(10, Math.max(7, Math.floor(bodyH * 0.36)));
    const masterH = Math.max(6, bodyH - inspH);
    const inspMeta = { maxScroll: 0 };
    bodyLines.push(...buildMasterPanel(renderState, W, masterH, hitMap));
    bodyLines.push(...buildInspectorPanel(renderState, W, inspH, { meta: inspMeta }));
    if (hitMap) {
      hitMap.inspectorBounds = { startCol: 1, endCol: W, startRow: 3 + masterH, endRow: 2 + bodyH };
      hitMap.inspectorMaxScroll = Math.max(0, Math.floor(Number(inspMeta.maxScroll) || 0));
    }
  }
  return bodyLines;
}

/**
 * Pure snapshot renderer: computes exact terminal frame for (cols x rows) and optional 1-based mouse hitMap.
 */
export function renderFrame(state, cols, rows, hitMap = null) {
  const hasCols = typeof cols === 'number' && Number.isFinite(cols) && cols > 0;
  const hasRows = typeof rows === 'number' && Number.isFinite(rows) && rows > 0;
  if ((hasCols && cols < 60) || (hasRows && rows < 18)) {
    const physW = Math.max(1, Math.floor(hasCols ? cols : 110));
    const physH = Math.max(1, Math.floor(hasRows ? rows : 30));
    if (hitMap) {
      hitMap.tabs = [];
      hitMap.topChips = [];
      hitMap.selfUpdateBtn = null;
      hitMap.filterPills = [];
      hitMap.sortPill = null;
      hitMap.rows = [];
      hitMap.modalItems = [];
      hitMap.helpBtn = null;
      hitMap.prefsBtn = null;
      hitMap.themeBtn = null;
      hitMap.confirmBtns = null;
      hitMap.confirmMaxScroll = 0;
      hitMap.inspectorBounds = null;
      hitMap.inspectorMaxScroll = 0;
      hitMap.textModalMaxScroll = 0;
      hitMap.diffModalMaxScroll = 0;
      hitMap.diffModalHunkLines = [];
      hitMap.helpMaxScroll = 0;
      hitMap.detailPopupBounds = null;
      hitMap.detailPopupMaxScroll = 0;
      hitMap.noticesMaxScroll = 0;
      hitMap.noticesBounds = null;
      hitMap.settingsCategories = [];
      hitMap.settingsBounds = null;
      hitMap.discoverHideBtn = null;
      hitMap.discoverLimitBtn = null;
      hitMap.skillCategoryPills = [];
      hitMap.ecoGroupBtn = null;
      hitMap.ecoHideBtn = null;
      hitMap.ecoPivotBtn = null;
    }
    return buildSmallTerminalFrame(physW, physH);
  }

  const W = Math.max(60, Math.floor(hasCols ? cols : 110));
  const H = Math.max(18, Math.floor(hasRows ? rows : 30));
  const effectiveUi = getEffectiveUi(state);
  const visibleTabs = getVisibleTabs(state);
  const safeTab = clampTabIndex(state?.tab, state);
  const renderState = safeTab === state?.tab ? state : { ...state, tab: safeTab };
  const isAscii = getIconMode() === 'ascii';

  const installedCli = getInstalledList(renderState);
  const installedAll = getInstalledUnifiedList(renderState);
  const discoverRaw = getDiscoverList(renderState);
  const discoverLimit = renderState?.discoverLimit !== undefined ? renderState.discoverLimit : 10;
  const discover = applyDiscoverCategoryLimit(discoverRaw, discoverLimit);
  const doctor = getDoctorItems(renderState);
  const ecoRows = getEcosystemRows(renderState);
  const countMap = {
    installed: installedAll.length,
    discover: discover.length,
    doctor: doctor.length,
    ecosystem: ecoRows.length,
  };
  const counts = visibleTabs.map((t) => countMap[t.id] ?? 0);

  const outdatedCount = applyTabCategoryFilter('installed', installedAll, 'updates').length;
  const repairCount = installedCli.filter((h) => h.health === 'needs-repair').length;
  const diagErrors = renderState?.doctorDiagnostics?.summary?.errors ?? repairCount;
  const runningWsl = (renderState?.wslInfo?.distros || []).filter((d) => d.state === 'Running').length;

  const lines = [];

  // ── 1. Top Chrome (Wordmark + Version + Self-Update + Clickable Metric Chips) ──
  const spin =
    renderState?.busy || renderState?.loading
      ? ` ${theme.accent(getSpinnerGlyph(renderState, effectiveUi))}`
      : '';
  const appVer = `v${renderState?.appVersion || getAppVersion()}`;
  const selfUpChip = renderState?.selfUpdate?.updateAvailable
    ? ' ' + theme.chip(`${icons.update} v${renderState.selfUpdate.latestVersion}`, theme.accent)
    : '';
  const brandPrefix = ` ${theme.accent(icons.brand)} ${c.bold(theme.text('hm'))} ${theme.muted(appVer)}`;
  const brand = `${brandPrefix}${selfUpChip}${spin}`;

  const hasSecondaryChip = Boolean(
    effectiveUi.showDoctorChip || effectiveUi.showWslChip || effectiveUi.showRamChip
  );
  const showInstalledChip = effectiveUi.viewMode !== 'simple' || hasSecondaryChip;
  const chipSpecs = [];
  if (showInstalledChip) {
    chipSpecs.push({
      id: 'installed',
      str: theme.chip(
        `${installedCli.length} CLI${renderState?.detectDesktopApps ? ` ${isAscii ? '|' : '·'} ${getDesktopList(renderState).length} app` : ''}`,
        theme.subtle
      ),
    });
  }
  chipSpecs.push({
    id: 'updates',
    str:
      outdatedCount > 0
        ? theme.chip(`${outdatedCount} update${outdatedCount > 1 ? 's' : ''}`, theme.warn)
        : theme.chip('up to date', theme.ok),
  });
  if (effectiveUi.showDoctorChip) {
    chipSpecs.push({
      id: 'doctor',
      str:
        diagErrors > 0
          ? theme.chip(`${diagErrors} error${diagErrors > 1 ? 's' : ''}`, theme.err)
          : doctor.length > 0
            ? theme.chip(`${doctor.length} doctor`, theme.warn)
            : theme.chip('clean', theme.ok),
    });
  }
  if (W >= 92) {
    if (IS_WIN && effectiveUi.showWslChip && renderState?.wslInfo?.available) {
      const wslRam = renderState?.processInfo?.wslVm?.running
        ? ` ${formatBytes(renderState.processInfo.wslVm.ramBytes)}`
        : '';
      chipSpecs.push({
        id: 'wsl',
        str:
          runningWsl > 0
            ? theme.chip(`WSL ${runningWsl} on${wslRam}`, theme.ok)
            : theme.chip('WSL idle', theme.muted),
      });
    } else if (!IS_WIN && effectiveUi.viewMode === 'full') {
      chipSpecs.push({ id: 'platform', str: theme.chip(getPlatformLabel(), theme.accent2) });
    }
  }
  if (W >= 106 && effectiveUi.showRamChip && renderState?.processInfo?.totalAiRamBytes > 0) {
    const totalHostGb = Math.max(1, Math.round(os.totalmem() / (1024 ** 3)));
    const aiRamCompact = formatBytes(renderState.processInfo.totalAiRamBytes).replace(' GB', 'G').replace(' MB', 'M');
    chipSpecs.push({ id: 'ram', str: theme.chip(`AI ${aiRamCompact}/${totalHostGb}G`, theme.info) });
  }
  const rightChips = chipSpecs.map((ch) => ch.str).join(' ') + ' ';
  const gap1 = Math.max(1, W - visibleLength(brand) - visibleLength(rightChips));
  lines.push(truncateVisible(brand + ' '.repeat(gap1) + rightChips, W));

  if (hitMap) {
    hitMap.selfUpdateBtn = selfUpChip
      ? {
          row: 1,
          startCol: visibleLength(brandPrefix) + 2,
          endCol: visibleLength(brandPrefix) + visibleLength(selfUpChip),
        }
      : null;
    hitMap.topChips = [];
    let chipCol = visibleLength(brand) + gap1 + 1;
    for (const ch of chipSpecs) {
      const cw = visibleLength(ch.str);
      hitMap.topChips.push({ id: ch.id, row: 1, startCol: chipCol, endCol: Math.min(W, chipCol + cw - 1) });
      chipCol += cw + 1;
    }
  }

  // ── 2. Tab Strip ──
  const showTabIcons = W >= 96 && getIconMode() === 'nerd';
  const tabSegments = visibleTabs.map((t, i) => {
    const ic = showTabIcons && icons[t.iconKey] ? `${icons[t.iconKey]} ` : '';
    const tempMark = t.temp ? (isAscii ? '*' : '·') : '';
    const label = `${t.num} ${ic}${t.label}${tempMark} ${counts[i]}`;
    if (i === safeTab) return theme.tabActive(` ${label} `);
    return ` ${theme.muted(t.num)} ${ic ? theme.accent2(ic) : ''}${theme.subtle(t.label)}${tempMark ? theme.accent(tempMark) : ''} ${theme.muted(String(counts[i]))} `;
  });
  const sepText = ` ${BOX.v} `;
  const leftTabs = ' ' + tabSegments.join(theme.border(sepText));
  const themeShort = (getTheme()?.name || 'theme').split(' ')[0];
  const themeHint = effectiveUi.showThemeHint && W >= 104 ? `${theme.keyCap('t')} ${theme.muted(themeShort)}  ` : '';
  const prefsHint = W >= 78 ? `${theme.keyCap('P')} ${theme.muted('prefs')}  ` : '';
  const helpHint = `${theme.keyCap('?')} ${theme.muted('help')} `;
  const rightHints = themeHint + prefsHint + helpHint;
  const maxLeftW = W - visibleLength(rightHints) - 1;
  const gap2 = Math.max(1, W - visibleLength(leftTabs) - visibleLength(rightHints));
  lines.push(truncateVisible(leftTabs, maxLeftW) + ' '.repeat(gap2) + rightHints);

  if (hitMap) {
    hitMap.tabs = [];
    let curCol = 2; // 1-based after leading space
    for (let i = 0; i < tabSegments.length; i++) {
      const segW = visibleLength(tabSegments[i]);
      if (curCol <= maxLeftW) {
        hitMap.tabs.push({
          tabIdx: i,
          tabId: visibleTabs[i].id,
          row: 2,
          startCol: curCol,
          endCol: Math.min(maxLeftW, curCol + segW - 1),
        });
      }
      curCol += segW + sepText.length;
    }
    const helpW = visibleLength(helpHint);
    const prefsW = visibleLength(prefsHint);
    const themeW = visibleLength(themeHint);
    hitMap.helpBtn = { row: 2, startCol: Math.max(1, W - helpW + 1), endCol: W };
    hitMap.prefsBtn =
      prefsW > 0
        ? { row: 2, startCol: Math.max(1, W - helpW - prefsW + 1), endCol: Math.max(1, W - helpW) }
        : null;
    hitMap.themeBtn =
      themeW > 0
        ? {
            row: 2,
            startCol: Math.max(1, W - helpW - prefsW - themeW + 1),
            endCol: Math.max(1, W - helpW - prefsW),
          }
        : null;
    hitMap.rows = [];
    hitMap.modalItems = [];
    hitMap.confirmBtns = null;
    hitMap.confirmMaxScroll = 0;
    hitMap.inspectorBounds = null;
    hitMap.inspectorMaxScroll = 0;
    hitMap.textModalMaxScroll = 0;
    hitMap.diffModalMaxScroll = 0;
    hitMap.diffModalHunkLines = [];
    hitMap.helpMaxScroll = 0;
    hitMap.detailPopupBounds = null;
    hitMap.detailPopupMaxScroll = 0;
    hitMap.welcomeMaxScroll = 0;
    hitMap.noticesMaxScroll = 0;
    hitMap.noticesBounds = null;
    hitMap.settingsCategories = [];
    hitMap.settingsBounds = null;
    hitMap.filterPills = [];
    hitMap.skillCategoryPills = [];
    hitMap.sortPill = null;
    hitMap.discoverHideBtn = null;
    hitMap.discoverLimitBtn = null;
    hitMap.ecoGroupBtn = null;
    hitMap.ecoHideBtn = null;
    hitMap.ecoPivotBtn = null;
  }

  const bodyH = Math.max(10, H - 3); // 2 header lines + 1 footer line

  // ── 3. Overlay Modals (Help / Theme Selector / Preferences / Welcome / Command Palette / Live RAM / Text Preview / Action Palette / Dedupe Picker / Confirm / Live Output / Centered Detail Popup) ──
  const getBgLines = () => buildMainBodyLines(renderState, safeTab, W, bodyH, effectiveUi, isAscii, null);

  if (renderState.showHelp) {
    const bgLines = getBgLines();
    const helpMeta = { maxScroll: 0 };
    lines.push(...renderCenteredOverlay(W, bodyH, buildHelpOverlay(W, renderState, bodyH, helpMeta), false, bgLines));
    if (hitMap) {
      hitMap.helpMaxScroll = Math.max(0, Math.floor(Number(helpMeta.maxScroll) || 0));
    }
  } else if (renderState.themeModal) {
    const bgLines = getBgLines();
    const built = buildThemeModal(renderState.themeModal, W, bodyH);
    const placement = renderCenteredOverlay(W, bodyH, built.lines, true, bgLines);
    lines.push(...placement.lines);
    if (hitMap) {
      const firstRow = 3 + placement.topPad + 3; // top border + header + rule
      for (let i = 0; i < built.visibleCount; i++) {
        hitMap.modalItems.push({
          idx: built.scrollStart + i,
          rowStart: firstRow + i,
          rowEnd: firstRow + i,
          startCol: placement.leftPad + 2,
          endCol: placement.leftPad + placement.modalW - 1,
        });
      }
    }
  } else if (renderState.settingsModal) {
    const bgLines = getBgLines();
    const sm = renderState.settingsModal;
    const built = buildSettingsModal(sm, W, bodyH, getTheme()?.name);
    const placement = renderCenteredOverlay(W, bodyH, built.lines, true, bgLines);
    lines.push(...placement.lines);
    if (hitMap) {
      hitMap.settingsBounds = {
        startCol: placement.leftPad + 1,
        endCol: placement.leftPad + placement.modalW,
        startRow: 3 + placement.topPad,
        endRow: 3 + placement.topPad + placement.modalH - 1,
      };
      const isMainMode = !sm.mode || sm.mode === 'main';
      const isTwoPane = isMainMode && built.firstItemOffset === 3;
      const innerModalW = Math.max(4, placement.modalW - 2);
      const catW = isTwoPane ? Math.min(24, Math.max(20, Math.floor(innerModalW * 0.27))) : 0;
      const firstRow = 3 + placement.topPad + built.firstItemOffset;
      if (isTwoPane) {
        for (let i = 0; i < SETTINGS_CATEGORIES.length; i++) {
          hitMap.settingsCategories.push({
            idx: i,
            rowStart: firstRow + i,
            rowEnd: firstRow + i,
            startCol: placement.leftPad + 2,
            endCol: placement.leftPad + 1 + catW,
          });
        }
      }
      if (built.visibleCount > 0 && built.firstItemOffset > 0) {
        const itemStartCol = isTwoPane ? placement.leftPad + 3 + catW : placement.leftPad + 2;
        for (let i = 0; i < built.visibleCount; i++) {
          hitMap.modalItems.push({
            idx: built.scrollStart + i,
            rowStart: firstRow + i,
            rowEnd: firstRow + i,
            startCol: itemStartCol,
            endCol: placement.leftPad + placement.modalW - 1,
          });
        }
      }
    }
  } else if (renderState.welcomeModal) {
    const bgLines = getBgLines();
    const welcomeMeta = { maxScroll: 0 };
    const builtLines = buildWelcomeModal(renderState.welcomeModal, W, bodyH, welcomeMeta);
    lines.push(...renderCenteredOverlay(W, bodyH, builtLines, false, bgLines));
    if (hitMap) {
      hitMap.welcomeMaxScroll = Math.max(0, Math.floor(Number(welcomeMeta.maxScroll) || 0));
    }
  } else if (renderState.paletteModal) {
    const bgLines = getBgLines();
    const paletteItems = buildCommandPaletteItems(renderState);
    const built = buildCommandPaletteModal(renderState.paletteModal, paletteItems, W, bodyH);
    const placement = renderCenteredOverlay(W, bodyH, built.lines, true, bgLines);
    lines.push(...placement.lines);
    if (hitMap && built.visibleCount > 0) {
      const firstRow = 3 + placement.topPad + built.listStartOffset;
      for (let i = 0; i < built.visibleCount; i++) {
        hitMap.modalItems.push({
          idx: built.scrollStart + i,
          rowStart: firstRow + i,
          rowEnd: firstRow + i,
          startCol: placement.leftPad + 2,
          endCol: placement.leftPad + placement.modalW - 1,
        });
      }
    }
  } else if (renderState.psModal) {
    const bgLines = getBgLines();
    lines.push(...renderCenteredOverlay(W, bodyH, buildProcessesModal(renderState, W, bodyH), false, bgLines));
  } else if (renderState.noticesModal) {
    const bgLines = getBgLines();
    const noticesMeta = { maxScroll: 0 };
    const modalLines = buildNoticesModal(renderState.noticesModal, renderState.noticeHistory, W, bodyH, noticesMeta);
    const placement = renderCenteredOverlay(W, bodyH, modalLines, true, bgLines);
    lines.push(...placement.lines);
    if (hitMap) {
      hitMap.noticesMaxScroll = Math.max(0, Math.floor(Number(noticesMeta.maxScroll) || 0));
      hitMap.noticesBounds = {
        startCol: placement.leftPad + 1,
        endCol: placement.leftPad + placement.modalW,
        startRow: 3 + placement.topPad,
        endRow: 3 + placement.topPad + placement.modalH - 1,
      };
    }
  } else if (renderState.actionMenu) {
    const bgLines = getBgLines();
    const menuMeta = { visibleStart: 0, visibleCount: 0, rowTop: 2 };
    const modalLines = buildActionMenuModal(renderState.actionMenu, W, bodyH, menuMeta);
    const placement = renderCenteredOverlay(W, bodyH, modalLines, true, bgLines);
    lines.push(...placement.lines);
    if (hitMap) {
      const firstActionRow = 3 + placement.topPad + menuMeta.rowTop;
      for (let i = 0; i < menuMeta.visibleCount; i++) {
        hitMap.modalItems.push({
          idx: menuMeta.visibleStart + i,
          rowStart: firstActionRow + i,
          rowEnd: firstActionRow + i,
          startCol: placement.leftPad + 2,
          endCol: placement.leftPad + placement.modalW - 1,
        });
      }
    }
  } else if (renderState.diffModal) {
    const dmMeta = { maxScroll: 0, hunkLineIndices: [] };
    const dmLiveDoctor = canDiffModalOpenDoctor(renderState, renderState.diffModal);
    const dmView =
      dmLiveDoctor === Boolean(renderState.diffModal.showDoctorAction ?? renderState.diffModal.canOpenDoctor)
        ? renderState.diffModal
        : { ...renderState.diffModal, showDoctorAction: dmLiveDoctor, canOpenDoctor: dmLiveDoctor };
    if (W >= 72 && bodyH >= 14) {
      const bgLines = getBgLines();
      const dmW = Math.min(W - 2, 140);
      const dmH = Math.min(bodyH - 2, 34);
      lines.push(...renderCenteredOverlay(W, bodyH, renderDiffModal(dmView, dmW, dmH, { meta: dmMeta }), false, bgLines));
    } else {
      lines.push(...renderDiffModal(dmView, W, bodyH, { meta: dmMeta }));
    }
    if (hitMap) {
      hitMap.diffModalMaxScroll = Math.max(0, Math.floor(Number(dmMeta.maxScroll) || 0));
      hitMap.diffModalHunkLines = Array.isArray(dmMeta.hunkLineIndices) ? dmMeta.hunkLineIndices : [];
    }
  } else if (renderState.textModal) {
    const tmMeta = { maxScroll: 0 };
    if (W >= 72 && bodyH >= 14) {
      const bgLines = getBgLines();
      const tmW = Math.min(W - 4, 96);
      const tmH = Math.min(bodyH - 2, 26);
      lines.push(...renderCenteredOverlay(W, bodyH, renderTextModal(renderState.textModal, tmW, tmH, { meta: tmMeta }), false, bgLines));
    } else {
      lines.push(...renderTextModal(renderState.textModal, W, bodyH, { meta: tmMeta }));
    }
    if (hitMap) {
      hitMap.textModalMaxScroll = Math.max(0, Math.floor(Number(tmMeta.maxScroll) || 0));
    }
  } else if (renderState.picker) {
    const bgLines = getBgLines();
    const modalLines = buildDedupePickerModal(renderState.picker, W);
    const placement = renderCenteredOverlay(W, bodyH, modalLines, true, bgLines);
    lines.push(...placement.lines);
    if (hitMap) {
      const firstCopyRow = 3 + placement.topPad + 1 + 3;
      for (let i = 0; i < renderState.picker.copies.length; i++) {
        hitMap.modalItems.push({
          idx: i,
          rowStart: firstCopyRow + i * 2,
          rowEnd: firstCopyRow + i * 2 + 1,
          startCol: placement.leftPad + 2,
          endCol: placement.leftPad + placement.modalW - 1,
        });
      }
    }
  } else if (renderState.confirm) {
    const bgLines = getBgLines();
    const confirmMeta = { maxScroll: 0 };
    const modalLines = buildConfirmModal(renderState.confirm, W, bodyH, confirmMeta);
    const placement = renderCenteredOverlay(W, bodyH, modalLines, true, bgLines);
    lines.push(...placement.lines);
    if (hitMap) {
      hitMap.confirmMaxScroll = Math.max(0, Math.floor(Number(confirmMeta.maxScroll) || 0));
      const btnRow = 3 + placement.topPad + modalLines.length - 3;
      if (btnRow >= 3 + placement.topPad && btnRow < 3 + placement.topPad + placement.modalH) {
        const boxLeft = placement.leftPad + 1;
        hitMap.confirmBtns = {
          row: btnRow,
          yesStart: boxLeft + 1,
          yesEnd: boxLeft + 23,
          noStart: boxLeft + 24,
          noEnd: boxLeft + 41,
        };
      }
    }
  } else if (renderState.modal) {
    const modalSpinGlyph = effectiveUi.reducedMotion
      ? isAscii
        ? '.'
        : '…'
      : SPINNER_FRAMES[(renderState.spinIdx || 0) % SPINNER_FRAMES.length];
    const logLines = renderLogModal(renderState.modal, W, bodyH, renderState.spinIdx || 0, {
      spinGlyph: modalSpinGlyph,
    });
    lines.push(...logLines);
  } else if (renderState.detailPopup) {
    const bgLines = getBgLines();
    const activeTabId = getTabId(safeTab, renderState);
    const activeSlot = getCanonicalTabIndex(activeTabId);
    const modalW = Math.min(W, Math.max(Math.min(54, W), Math.min(82, W - 8)));
    const modalH = Math.min(bodyH, Math.max(Math.min(12, bodyH), Math.min(24, bodyH - 2)));
    const popupState = { ...renderState, inspectorScroll: renderState.detailPopup.scroll || 0 };
    const popupMeta = { inspectorMaxScroll: 0, maxScroll: 0 };
    let popupLines;
    let popupMaxScroll = 0;
    if (activeTabId === 'doctor') {
      const docItems = getDoctorDisplayItems(renderState);
      const docSelIdx = Math.max(0, Math.min(renderState.selected?.[activeSlot] || 0, Math.max(0, docItems.length - 1)));
      popupLines = buildDoctorInspectorPanel(popupState, docItems[docSelIdx] || null, modalW, modalH, popupMeta, {
        isPopup: true,
      });
      popupMaxScroll = popupMeta.inspectorMaxScroll || 0;
    } else if (activeTabId === 'ecosystem') {
      const ecoItems = getEcosystemItems(renderState);
      const ecoSelIdx = Math.max(0, Math.min(renderState.selected?.[activeSlot] || 0, Math.max(0, ecoItems.length - 1)));
      popupLines = buildEcosystemInspectorPanel(popupState, ecoItems[ecoSelIdx] || null, modalW, modalH, popupMeta, {
        isPopup: true,
      });
      popupMaxScroll = popupMeta.inspectorMaxScroll || 0;
    } else {
      popupLines = buildInspectorPanel(popupState, modalW, modalH, { isPopup: true, meta: popupMeta });
      popupMaxScroll = popupMeta.maxScroll || 0;
    }
    const placement = renderCenteredOverlay(W, bodyH, popupLines, true, bgLines);
    lines.push(...placement.lines);
    if (hitMap) {
      hitMap.detailPopupBounds = {
        startCol: placement.leftPad + 1,
        endCol: placement.leftPad + placement.modalW,
        startRow: 3 + placement.topPad,
        endRow: 3 + placement.topPad + placement.modalH - 1,
      };
      hitMap.detailPopupMaxScroll = Math.max(0, Math.floor(Number(popupMaxScroll) || 0));
    }
  } else {
    // ── 4. Responsive Main Layout ──
    let bodyLines = buildMainBodyLines(renderState, safeTab, W, bodyH, effectiveUi, isAscii, hitMap);
    if (renderState.toast?.text) {
      bodyLines = compositeToastPill(bodyLines, renderState.toast, W, bodyH);
    }
    lines.push(...bodyLines);
  }

  // ── 5. Keycap Footer Bar ──
  lines.push(buildFooter(renderState, W));

  return lines.slice(0, H).join('\n');
}

function buildDiscoverCategoryRail(state, width, height, hitMap = null) {
  const innerW = Math.max(12, width - 2);
  const innerH = Math.max(6, height - 2);
  const rawAll = getUnfilteredRawForTab(state, 'discover');
  const limit = state.discoverLimit !== undefined ? state.discoverLimit : 10;
  const filterDefs = TAB_FILTERS.discover;
  const activeFilter = state.tabFilter?.discover || 'all';
  const catIcons = {
    all: icons.star,
    hot: icons.ahead,
    new: icons.update,
    cli: icons.cli,
    app: icons.desktop,
    utility: icons.auto,
    mcp: icons.tabEcosystem || icons.cli,
    skill: icons.star,
    lsp: icons.brand,
  };

  if (hitMap) {
    hitMap.filterPills = [];
    hitMap.discoverHideBtn = null;
    hitMap.discoverLimitBtn = null;
  }

  const content = [];
  for (let i = 0; i < filterDefs.length; i++) {
    const f = filterDefs[i];
    if (f.id === 'cli') {
      content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
    }
    const cnt = applyDiscoverCategoryLimit(applyTabCategoryFilter('discover', rawAll, f.id), limit).length;
    const isAct = f.id === activeFilter;
    const prefix = isAct ? theme.accent(`${icons.pointer} `) : '  ';
    const ic = catIcons[f.id] ? `${catIcons[f.id]} ` : '';
    const cntStr = isAct ? c.bold(theme.accent(String(cnt))) : theme.muted(String(cnt));
    const cntW = visibleLength(cntStr);
    const rawLeft = prefix + (isAct ? c.bold(theme.accent(ic + f.label)) : theme.subtle(ic + f.label));
    const rawLeftW = visibleLength(rawLeft);
    // Keep 1 trailing space when label + count comfortably fit; drop trailing space first before truncating label
    const trailingPad = rawLeftW + 1 + cntW + 1 <= innerW ? ' ' : '';
    const maxLeftW = Math.max(4, innerW - cntW - 1 - trailingPad.length);
    const leftTxt = truncateVisible(rawLeft, maxLeftW);
    const gap = Math.max(1, innerW - visibleLength(leftTxt) - cntW - trailingPad.length);
    const line = leftTxt + ' '.repeat(gap) + cntStr + trailingPad;
    const rowIdx = 4 + content.length; // Row 1 chrome, Row 2 tabs, Row 3 top border, Row 4+ content
    if (hitMap) {
      hitMap.filterPills.push({
        tabId: 'discover',
        filterId: f.id,
        row: rowIdx,
        startCol: 2,
        endCol: width - 1,
      });
    }
    content.push(isAct ? paintSelectedRow(line, innerW) : truncateVisible(line, innerW));
  }

  // Bottom quick controls (Hide installed + Per-category limit)
  const footerRows = 3;
  while (content.length < innerH - footerRows) content.push('');
  content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));

  const hideRow = 4 + content.length;
  const hideLbl = state.discoverHideInstalled
    ? ` ${theme.keyCap('H')} ${theme.ok('avail only')}`
    : ` ${theme.keyCap('H')} ${theme.muted('hide inst')}`;
  if (hitMap) hitMap.discoverHideBtn = { row: hideRow, startCol: 2, endCol: width - 1 };
  content.push(truncateVisible(hideLbl, innerW));

  const capVal = state.discoverLimit && state.discoverLimit > 0 ? `top ${state.discoverLimit}` : 'all';
  const limitRow = 4 + content.length;
  const limitLbl = ` ${theme.keyCap('L')} ${theme.accent2(`cap: ${capVal}`)}`;
  if (hitMap) hitMap.discoverLimitBtn = { row: limitRow, startCol: 2, endCol: width - 1 };
  content.push(truncateVisible(limitLbl, innerW));

  return renderBox({ title: theme.subtle('Categories'), width, height, content, focused: false, dimInactive: true });
}

function buildMasterPanel(state, width, height, hitMap = null, opts = {}) {
  const colOffset = opts.colOffset || 0;
  const skipFilterPills = Boolean(opts.skipFilterPills);
  const innerW = Math.max(10, width - 2);
  const innerH = Math.max(3, height - 2);
  const effectiveUi = getEffectiveUi(state);
  const isCompact = effectiveUi.density === 'compact';
  const safeTab = clampTabIndex(state?.tab, state);
  const tabId = getTabId(safeTab, state);
  const slot = getCanonicalTabIndex(tabId);
  const list = getListForTab(state, tabId);
  const rawSel = state?.selected?.[slot] ?? 0;
  const sel = list.length > 0 ? Math.max(0, Math.min(rawSel, list.length - 1)) : 0;

  const tabMeta = TAB_BY_ID.get(tabId) || ALL_TABS[0];
  const filterBadge = state?.filtering
    ? ` ${theme.accent2(`/${sanitizeText(state.filter || '')}▌`)}`
    : state?.filter
      ? ` ${theme.accent2(`/${sanitizeText(state.filter)}`)}`
      : '';
  const activeFilter = state?.tabFilter?.[tabId] || 'all';
  const activeCatLabel =
    tabId === 'discover' && skipFilterPills
      ? ` · ${(TAB_FILTERS.discover.find((f) => f.id === (state?.tabFilter?.discover || 'all')) || { label: 'All' }).label}`
      : tabId === 'installed' && activeFilter === 'wsl'
        ? ' · WSL'
        : '';
  const title = c.bold(theme.accent(tabMeta.label + activeCatLabel)) + filterBadge;
  const isAscii = getIconMode() === 'ascii';
  const searchQuery = String(state?.filter || '').trim();
  const formatMatchedName = (rawName, maxW, baseStyle) => {
    const trimmed = stripAnsi(truncateVisible(sanitizeText(rawName || ''), Math.max(1, maxW)));
    return searchQuery ? highlightMatchedText(trimmed, searchQuery, { baseStyle }) : baseStyle(trimmed);
  };
  const padCol = (str, colW) => padRight(truncateVisible(str, Math.max(1, colW - 1)), colW);
  const tabBatchCount =
    tabId === 'installed' || tabId === 'discover' ? getSelectedBatchItems(state, tabId).length : 0;
  const showBatchCheckboxes =
    ((tabId === 'installed' && activeFilter !== 'wsl') || tabId === 'discover') && tabBatchCount > 0;
  const formatCheckbox = (rowItem) => {
    if (!showBatchCheckboxes) return '';
    if (!isBatchSelectableItem(tabId, rowItem)) return '    ';
    const key = batchKeyForItem(tabId, rowItem);
    const checked = Boolean(key && state.batchSelected.has(key));
    if (checked) {
      const mark = isAscii ? '*' : icons.check;
      return theme.ok(`[${mark}] `);
    }
    return theme.muted('[ ] ');
  };
  const selChip =
    tabBatchCount > 0 ? `${theme.ok(`${tabBatchCount} selected`)}${theme.muted(isAscii ? ' | ' : ' · ')}` : '';
  const rightTitle = selChip + (list.length > 0 ? theme.muted(`${sel + 1}/${list.length}`) : theme.muted('0'));

  const content = [];

  if (state?.loading) {
    content.push('');
    const sp = theme.accent(getSpinnerGlyph(state, effectiveUi));
    content.push(`  ${sp} ${theme.subtle(sanitizeText(state.statusMessage || 'Scanning harnesses…'))}`);
    return renderBox({ title, rightTitle, width, height, content, focused: true });
  }

  // Universal Filter Pills + Sort toolbar (Row 4 on every tab!) + optional contextual Skill Sub-Filter Pill Bar (Row 5) + Table header [+ hairline]
  const showSkillSubBar = tabId === 'discover' && activeFilter === 'skill';
  const headerChromeRows = (isCompact ? 2 : 3) + (showSkillSubBar ? 1 : 0);
  const firstDataRow = (isCompact ? 6 : 7) + (showSkillSubBar ? 1 : 0);
  const rowCap = Math.max(1, innerH - headerChromeRows);
  const scrollStart = Math.max(0, Math.min(sel - Math.floor(rowCap / 2), Math.max(0, list.length - rowCap)));
  const visible = list.slice(scrollStart, scrollStart + rowCap);

  // Build clickable filter pills + sort pill for current tab
  const rawAll = getUnfilteredRawForTab(state, tabId);
  const filterDefs = TAB_FILTERS[tabId] || [];
  const sortDefs = TAB_SORTS[tabId] || [{ id: 'default', label: 'Default' }];
  const activeSortId = state?.tabSort?.[tabId] || sortDefs[0].id;
  const activeSort = sortDefs.find((s) => s.id === activeSortId) || sortDefs[0];

  const sortPillStr = theme.chip(`↕ ${activeSort.label} [s]`, theme.accent2);
  const sortPillW = visibleLength(sortPillStr);

  if (skipFilterPills) {
    // 3-pane Discover: left rail owns category selection, Row 4 shows active view summary + clickable Sort chip
    const capTxt = state?.discoverLimit > 0 ? `top ${state.discoverLimit}/cat` : 'unlimited';
    const hideTxt = state?.discoverHideInstalled ? ' · avail only' : '';
    const leftSummary = ` ${theme.muted(`${list.length} item${list.length === 1 ? '' : 's'} · ${capTxt}${hideTxt}`)}`;
    const toolGap = Math.max(1, innerW - visibleLength(leftSummary) - sortPillW - 1);
    content.push(truncateVisible(leftSummary, Math.max(4, innerW - sortPillW - 2)) + ' '.repeat(toolGap) + sortPillStr + ' ');
    if (hitMap) hitMap.sortPill = null;
  } else {
    const maxPillsW = Math.max(10, innerW - sortPillW - 3);
    const pillParts = [];
    let pillCol = colOffset + 3; // 1-based: col 1 left border, col 2 leading space, col 3 first pill
    if (hitMap) {
      hitMap.filterPills = [];
      hitMap.sortPill = null;
    }
    const discoverLimit = state?.discoverLimit !== undefined ? state.discoverLimit : 10;
    const shortInstalledLabels = {
      all: 'All',
      cli: 'CLI',
      app: 'App',
      utility: 'Util',
      mcp: 'MCP',
      skill: 'Skl',
      lsp: 'LSP',
      updates: 'Upd',
      issues: 'Iss',
      wsl: 'WSL',
    };
    const pillEntries = filterDefs.map((f) => {
      let cnt;
      if (tabId === 'installed' && f.id === 'wsl') {
        cnt = getWslFlatRows(state).length;
      } else {
        const catItems = applyTabCategoryFilter(tabId, rawAll, f.id);
        cnt = tabId === 'discover' ? applyDiscoverCategoryLimit(catItems, discoverLimit).length : catItems.length;
      }
      return { f, cnt };
    });
    const measureTotal = (entries, useShort, omitInactiveCounts = false) => {
      let total = 0;
      for (let idx = 0; idx < entries.length; idx++) {
        const { f, cnt } = entries[idx];
        const baseLbl = useShort ? shortInstalledLabels[f.id] || f.label : f.label;
        const lbl = omitInactiveCounts && f.id !== activeFilter && f.id !== 'all' ? baseLbl : `${baseLbl} ${cnt}`;
        const rendered = f.id === activeFilter ? theme.tabActive(` ${lbl} `) : theme.chip(lbl, theme.subtle);
        total += visibleLength(rendered) + (idx > 0 ? 1 : 0);
      }
      return total;
    };
    let useShortLabels = false;
    let omitInactiveCounts = false;
    let displayEntries = pillEntries;
    if (tabId === 'installed' && measureTotal(pillEntries, false, false) > maxPillsW) {
      useShortLabels = true;
      if (measureTotal(pillEntries, true, false) > maxPillsW) {
        const alwaysKeep = new Set(['all', 'cli', 'app', 'wsl', activeFilter]);
        displayEntries = pillEntries.filter(({ f, cnt }) => cnt > 0 || alwaysKeep.has(f.id));
        if (measureTotal(displayEntries, true, false) > maxPillsW) {
          omitInactiveCounts = true;
        }
      }
    }
    for (const { f, cnt } of displayEntries) {
      const baseLbl = useShortLabels ? shortInstalledLabels[f.id] || f.label : f.label;
      const labelText = omitInactiveCounts && f.id !== activeFilter && f.id !== 'all' ? baseLbl : `${baseLbl} ${cnt}`;
      const rendered = f.id === activeFilter ? theme.tabActive(` ${labelText} `) : theme.chip(labelText, theme.subtle);
      const pw = visibleLength(rendered);
      if (pillCol - (colOffset + 3) + pw > maxPillsW && pillParts.length > 0) break;
      if (hitMap) {
        hitMap.filterPills.push({ tabId, filterId: f.id, row: 4, startCol: pillCol, endCol: pillCol + pw - 1 });
      }
      pillParts.push(rendered);
      pillCol += pw + 1;
    }
    const leftPills = ' ' + pillParts.join(' ');
    const toolGap = Math.max(1, innerW - visibleLength(leftPills) - sortPillW - 1);
    content.push(truncateVisible(leftPills, Math.max(4, innerW - sortPillW - 2)) + ' '.repeat(toolGap) + sortPillStr + ' ');
  }

  // Contextual 1-row Skill Category Sub-Filter Pill Bar (#90) — shown ONLY on Discover -> Skills
  if (showSkillSubBar) {
    const activeSubCat = state?.discoverSkillCategory || 'all';
    const allSkillsRaw = applyTabCategoryFilter('discover', rawAll, 'skill');
    const subCats = [{ slug: 'all', shortLabel: 'All' }, ...SKILL_CATEGORIES];
    const hintStr = theme.muted('[c]');
    const hintW = visibleLength(hintStr);
    const maxSubW = Math.max(8, innerW - hintW - 3);
    const subParts = [];
    let subCol = colOffset + 3;
    if (hitMap) hitMap.skillCategoryPills = [];
    for (const sc of subCats) {
      const scSlug = sc.slug;
      const scCnt = scSlug === 'all' ? allSkillsRaw.length : filterDiscoverBySkillCategory(allSkillsRaw, scSlug).length;
      const lbl = `${sc.shortLabel} ${scCnt}`;
      const rendered = scSlug === activeSubCat ? theme.tabActive(` ${lbl} `) : theme.chip(lbl, theme.subtle);
      const pw = visibleLength(rendered);
      if (subCol - (colOffset + 3) + pw > maxSubW && subParts.length > 0) break;
      if (hitMap) {
        hitMap.skillCategoryPills.push({
          categoryId: scSlug,
          row: 5,
          startCol: subCol,
          endCol: subCol + pw - 1,
        });
      }
      subParts.push(rendered);
      subCol += pw + 1;
    }
    const leftSub = ' ' + subParts.join(' ');
    const subGap = Math.max(1, innerW - visibleLength(leftSub) - hintW - 1);
    content.push(truncateVisible(leftSub, Math.max(4, innerW - hintW - 2)) + ' '.repeat(subGap) + hintStr + ' ');
  } else if (hitMap) {
    hitMap.skillCategoryPills = [];
  }

  if (hitMap) {
    hitMap.sortPill = { tabId, row: 4, startCol: colOffset + Math.max(2, width - sortPillW - 1), endCol: colOffset + width - 1 };
    if (visible.length > 0) {
      // Row 1: chrome, Row 2: tabs, Row 3: top border, Row 4: filter/sort bar, Row 5: col header, [Row 6: rule], Row 6/7+: data rows
      for (let i = 0; i < visible.length; i++) {
        hitMap.rows.push({
          idx: scrollStart + i,
          row: firstDataRow + i,
          startCol: colOffset + 2,
          endCol: colOffset + width - 1,
        });
      }
    }
  }

  if (tabId === 'installed' && activeFilter === 'wsl') {
    const nameW = Math.min(26, Math.max(18, Math.floor(innerW * 0.34)));
    const stW = 12;
    const verW = 11;

    content.push(
      '  ' +
        padRight(theme.muted('DISTRO / TOOL'), nameW) +
        padRight(theme.muted('STATE / VER'), stW) +
        padRight(theme.muted('WSL / STAT'), verW) +
        theme.muted('DETAIL')
    );
    if (!isCompact) {
      content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
    }

    if (!state?.wslInfo?.available) {
      content.push(`  ${theme.muted(`WSL unavailable: ${sanitizeText(state?.wslInfo?.error || 'not installed')}`)}`);
    } else if (list.length === 0) {
      content.push(`  ${theme.muted(state?.filter ? 'No matching WSL items.' : 'No WSL distributions found.')}`);
    } else {
      for (let i = 0; i < visible.length; i++) {
        const idx = scrollStart + i;
        const row = visible[i];
        const isSel = idx === sel;
        const prefix = isSel ? theme.accent(`${icons.pointer} `) : '  ';
        let line = '';
        if (row.kind === 'distro') {
          const st = row.distro.state === 'Running' ? theme.ok(`${icons.run} run`) : theme.muted(`${icons.stop} stop`);
          let note;
          if (row.scan?.scanned) {
            const age = row.scan.scannedAt ? formatRelativeAge(row.scan.scannedAt) : '';
            const hCount = row.scan.harnesses?.length || 0;
            const lCount = (row.scan.lsps || []).filter((l) => l && (l.installed || l.opencodeConfigured)).length;
            const lspSuffix = lCount > 0 ? `, ${lCount} LSP` : '';
            note = row.scan.cached
              ? `${hCount} CLI${lspSuffix} cached${age ? ` · ${age}` : ''} · [w] rescan`
              : `${hCount} CLI${lspSuffix}${row.distro.state === 'Running' ? ' · [S] stop' : ''}`;
          } else {
            note = row.distro.state === 'Stopped'
              ? 'idle (saves RAM) · [w] scan'
              : '[w] scan · [S] stop';
          }
          line =
            prefix +
            padCol(formatMatchedName(row.distro.name, Math.max(4, nameW - 1), (s) => c.bold(theme.text(s))), nameW) +
            padCol(st, stW) +
            padCol(theme.muted(`WSL${row.distro.version}`), verW) +
            theme.subtle(note);
        } else if (row.kind === 'wsl-lsp') {
          const l = row.lsp || {};
          const treeBranch = isAscii ? '  `- ' : '  └─ ';
          const lspSt = l.opencodeDisabled
            ? theme.muted(`${icons.stop} off`)
            : l.workspaceRelative
              ? theme.info('workspace')
              : l.installed === false
                ? theme.err(`${icons.error} miss`)
                : l.onPath
                  ? theme.ok(`${icons.pathOk} PATH`)
                  : theme.warn(`${icons.pathOff} off`);
          const lspBase = isSel ? (s) => c.bold(theme.text(s)) : (s) => theme.text(s);
          const lspName = `${theme.subtle(treeBranch)}${theme.info('LSP ')}${formatMatchedName(l.name || l.binary || 'LSP', Math.max(4, nameW - 10), lspBase)}`;
          line =
            prefix +
            padCol(lspName, nameW) +
            padCol(theme.subtle(sanitizeText(l.language || 'LSP')), stW) +
            padCol(lspSt, verW) +
            theme.muted(sanitizeText(l.path || (l.workspaceRelative ? 'workspace-relative' : l.opencodeConfigured ? 'opencode config' : '—')));
        } else {
          const h = row.harness;
          const hostMatch = (state?.harnesses || []).find((x) => x.id === h.id);
          const wslSt = getWslHarnessStatus(h, hostMatch);
          const hBase = isSel ? (s) => c.bold(theme.text(s)) : (s) => theme.text(s);
          const treeBranch = isAscii ? '  `- ' : '  └─ ';
          line =
            prefix +
            padCol(theme.subtle(treeBranch) + formatMatchedName(h.name, Math.max(4, nameW - 6), hBase), nameW) +
            padCol(theme.subtle(sanitizeText(h.installedVersion || '—')), stW) +
            padCol(statusBadge(wslSt), verW) +
            theme.muted(sanitizeText(h.activePath || '—'));
        }
        content.push(isSel ? paintSelectedRow(line, innerW) : truncateVisible(line, innerW));
      }
    }
  } else if (tabId === 'installed') {
    const cbW = showBatchCheckboxes ? 4 : 0;
    const showSource = innerW >= (showBatchCheckboxes ? 78 : 74);
    const typeW = 7;
    const verW = 10;
    const latW = 10;
    const stW = 10;
    const nameW = Math.min(20, Math.max(10, innerW - 3 - cbW - typeW - verW - latW - stW - (showSource ? 16 : 0)));
    const srcW = Math.max(6, innerW - 3 - cbW - typeW - nameW - verW - latW - stW);

    content.push(
      '   ' +
        (showBatchCheckboxes ? '    ' : '') +
        padRight(theme.muted('TYPE'), typeW) +
        padRight(theme.muted('NAME'), nameW) +
        padRight(theme.muted('LOCAL'), verW) +
        padRight(theme.muted('LATEST'), latW) +
        padRight(theme.muted('STATUS'), stW) +
        (showSource ? theme.muted('SOURCE') : '')
    );
    if (!isCompact) {
      content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
    }

    if (list.length === 0) {
      content.push(`  ${theme.muted(state?.filter || activeFilter !== 'all' ? 'No matching installed items.' : 'No harnesses detected. Press [2] to browse Discover.')}`);
    } else {
      for (let i = 0; i < visible.length; i++) {
        const idx = scrollStart + i;
        const h = visible[i];
        const isSel = idx === sel;
        const prefix = (isSel ? theme.accent(` ${icons.pointer} `) : '   ') + formatCheckbox(h);
        const nameBase = isSel ? (s) => c.bold(theme.text(s)) : (s) => theme.text(s);

        if (h.itemKind === 'app') {
          const typeCol = padCol(theme.ok(`${icons.desktop} APP`), typeW);
          const archTag = h.archMismatch
            ? h.archStatus === 'incompatible'
              ? theme.err(` ${h.arch}!`)
              : theme.warn(` ${h.arch}!`)
            : '';
          const archTagW = visibleLength(archTag);
          const nameCol = padCol(formatMatchedName(h.name, Math.max(2, nameW - 1 - archTagW), nameBase) + archTag, nameW);
          const verCol = padCol(theme.subtle(sanitizeText(h.version || '—')), verW);
          const latCol = padCol(theme.muted(formatLatestDisplay(h)), latW);
          const stCol = padCol(h.runtime?.running ? theme.ok(`${icons.run} run`) : theme.info(`${icons.desktop} app`), stW);
          const linkedNote = h.harnessId ? ` · ${h.harnessId}` : '';
          const srcCol = showSource ? padRight(theme.muted(sanitizeText((h.source || '—') + linkedNote)), srcW) : '';
          const line = prefix + typeCol + nameCol + verCol + latCol + stCol + srcCol;
          content.push(isSel ? paintSelectedRow(line, innerW) : truncateVisible(line, innerW));
        } else if (h.itemKind === 'utility' || h.itemKind === 'mcp' || h.itemKind === 'skill' || h.itemKind === 'lsp') {
          const typeCol = padCol(
            h.itemKind === 'utility'
              ? theme.warn('UTIL')
              : h.itemKind === 'mcp'
                ? theme.accent2('MCP')
                : h.itemKind === 'skill'
                  ? theme.ok('SKL')
                  : theme.info('LSP'),
            typeW
          );
          const nameCol = padCol(formatMatchedName(h.name, Math.max(2, nameW - 1), nameBase), nameW);
          const verCol = padCol(theme.subtle(sanitizeText(h.installedVersion || '—')), verW);
          const latText = h.itemKind === 'utility' ? formatLatestDisplay(h) : '—';
          const latCol = padCol(h.updateStatus === 'outdated' ? theme.warn(latText) : theme.muted(latText), latW);
          const stCol = padCol(
            h.itemKind === 'skill' && h.duplicateStatus === 'override'
              ? theme.accent2('override')
              : h.itemKind === 'skill' && h.duplicateStatus === 'unverified'
                ? theme.warn('unverified')
                : statusBadge(h.updateStatus),
            stW
          );
          const srcCol = showSource ? padRight(theme.muted(sanitizeText(h.source || '—')), srcW) : '';
          const line = prefix + typeCol + nameCol + verCol + latCol + stCol + srcCol;
          content.push(isSel ? paintSelectedRow(line, innerW) : truncateVisible(line, innerW));
        } else {
          const typeCol = padCol(
            h.itemKind === 'tui' ? theme.accent(`${icons.cli} TUI`) : theme.accent2(`${icons.cli} CLI`),
            typeW
          );
          const dupTag = h.duplicates?.length ? theme.warn(` +${h.duplicates.length}`) : '';
          const archTag = h.archMismatch
            ? h.archStatus === 'incompatible'
              ? theme.err(` ${h.arch}!`)
              : theme.warn(` ${h.arch}!`)
            : '';
          const tags = dupTag + archTag;
          const tagsW = visibleLength(tags);
          const nameCol = padCol(formatMatchedName(h.name, Math.max(2, nameW - 1 - tagsW), nameBase) + tags, nameW);
          const verCol = padCol(theme.subtle(sanitizeText(h.installedVersion || '—')), verW);
          const latText = formatLatestDisplay(h);
          const latCol = padCol(
            h.updateStatus === 'outdated' ? theme.warn(latText) : theme.muted(latText),
            latW
          );
          const stCol = padCol(statusBadge(h.updateStatus), stW);
          const srcCol = showSource ? padRight(theme.muted(sanitizeText(h.source || '—')), srcW) : '';
          const line = prefix + typeCol + nameCol + verCol + latCol + stCol + srcCol;
          content.push(isSel ? paintSelectedRow(line, innerW) : truncateVisible(line, innerW));
        }
      }
    }
  } else if (tabId === 'discover') {
    const cbW = showBatchCheckboxes ? 4 : 0;
    const showType = activeFilter === 'all' || activeFilter === 'hot' || activeFilter === 'new';
    const typeW = showType ? 6 : 0;
    const starW = innerW >= 46 + cbW ? 9 : 0;
    const viaW = innerW >= 52 + cbW ? 8 : 0;
    const stW = 8;
    const nameW = Math.max(10, innerW - 3 - cbW - typeW - starW - viaW - stW);

    content.push(
      '   ' +
        (showBatchCheckboxes ? '    ' : '') +
        (showType ? padRight(theme.muted('TYPE'), typeW) : '') +
        padRight(theme.muted('NAME'), nameW) +
        (starW ? padRight(theme.muted('STARS'), starW) : '') +
        (viaW ? padRight(theme.muted('VIA'), viaW) : '') +
        theme.muted('STATE')
    );
    if (!isCompact) {
      content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
    }

    if (list.length === 0) {
      content.push(`  ${theme.muted('No matching Discover items.')}`);
    } else {
      for (let i = 0; i < visible.length; i++) {
        const idx = scrollStart + i;
        const h = visible[i];
        const isSel = idx === sel;
        const prefix = (isSel ? theme.accent(` ${icons.pointer} `) : '   ') + formatCheckbox(h);
        const kindBadge =
          h.discoverKind === 'app'
            ? theme.ok('APP')
            : h.discoverKind === 'tui'
              ? theme.accent('TUI')
              : h.discoverKind === 'utility'
                ? theme.warn('UTIL')
                : h.discoverKind === 'mcp'
                  ? theme.accent2('MCP')
                  : h.discoverKind === 'skill'
                    ? theme.ok('SKL')
                    : h.discoverKind === 'lsp'
                      ? theme.info('LSP')
                      : theme.accent2('CLI');
        const safeVel = !h.archived && h.isTrending ? sanitizeText(h.velocityLabel || '').trim() : '';
        let badgeStyled = '';
        let badgeLen = 0;
        const maxBadgeBudget = Math.max(0, nameW - 1 - 8);
        if (h.archived === true) {
          const archTxt = ' ARCHIVED';
          const archW = visibleLength(archTxt);
          if (archW <= maxBadgeBudget) {
            badgeStyled = theme.warn(archTxt);
            badgeLen = archW;
          }
        } else {
          const newTxt = h.isNew ? ' NEW' : '';
          const newW = newTxt ? visibleLength(newTxt) : 0;
          let hotTxt = '';
          if (h.isTrending) {
            const fullHot = safeVel ? ` HOT ${safeVel}` : ' HOT';
            const shortHot = safeVel ? ` ${safeVel}` : ' HOT';
            const fullW = visibleLength(fullHot);
            const shortW = visibleLength(shortHot);
            if (newW + fullW <= Math.max(0, nameW - 1 - 10)) {
              hotTxt = fullHot;
            } else if (newW + shortW <= maxBadgeBudget) {
              hotTxt = shortHot;
            } else if (newW + 4 <= maxBadgeBudget) {
              hotTxt = ' HOT';
            }
          }
          if (newTxt && newW <= maxBadgeBudget) {
            badgeStyled += theme.accent(newTxt);
            badgeLen += newW;
          }
          if (hotTxt && badgeLen + visibleLength(hotTxt) <= maxBadgeBudget) {
            badgeStyled += theme.ok(hotTxt);
            badgeLen += visibleLength(hotTxt);
          }
        }
        const nameMax = Math.max(8, nameW - 1 - badgeLen);
        const nameBase = isSel
          ? (s) => c.bold(theme.text(s))
          : h.archived === true
            ? (s) => theme.muted(s)
            : (s) => theme.text(s);
        const styledName = formatMatchedName(h.name, nameMax, nameBase);
        const nameCell = styledName + badgeStyled;
        const starText = h.stars ? `${icons.star} ${formatStars(h.stars)}` : '—';
        const viaCol = viaW
          ? padRight(truncateVisible(theme.subtle(sanitizeText(h.via || 'web')), viaW - 1), viaW)
          : '';
        const stCol = h.alreadyInstalled
          ? theme.ok(`${icons.check} inst`)
          : h.partialMatch
            ? theme.warn('◐ part')
            : theme.muted('avail');
        const line =
          prefix +
          (showType ? padRight(kindBadge, typeW) : '') +
          padRight(nameCell, nameW) +
          (starW ? padRight(truncateVisible(theme.accent(starText), starW - 1), starW) : '') +
          viaCol +
          stCol;
        content.push(isSel ? paintSelectedRow(line, innerW) : truncateVisible(line, innerW));
      }
    }
  }

  return renderBox({
    title,
    rightTitle,
    width,
    height,
    content,
    focused: true,
    scrollbar: { offset: scrollStart, visible: rowCap, total: list.length },
  });
}

function kvRow(label, value, innerW) {
  const minLabelW = Math.max(10, visibleLength(label) + 1);
  const lbl = padRight(theme.muted(label), minLabelW);
  return ' ' + lbl + truncateVisible(value, Math.max(4, innerW - minLabelW - 2));
}

function buildInspectorPanel(state, width, height, opts = {}) {
  const isPopup = Boolean(opts?.isPopup);
  const unclipped = Boolean(opts?.unclipped);
  const innerW = Math.max(16, width - 2);
  const effectiveUi = getEffectiveUi(state);
  const isCompact = effectiveUi.density === 'compact';
  const safeTab = clampTabIndex(state?.tab, state);
  const tabId = getTabId(safeTab, state);
  const slot = getCanonicalTabIndex(tabId);
  const list = opts?.itemOverride !== undefined ? [] : getListForTab(state, tabId);
  const sel = list.length > 0 ? Math.max(0, Math.min(state?.selected?.[slot] ?? 0, list.length - 1)) : 0;
  const item = opts?.itemOverride !== undefined ? opts.itemOverride : list[sel];
  const content = [];

  if (!item) {
    content.push(' ' + theme.muted('Select an item to inspect details.'));
    if (opts?.meta) opts.meta.maxScroll = 0;
    return renderBox({
      title: isPopup ? c.bold(theme.accent('Item Details')) : theme.subtle('Inspector'),
      width,
      height,
      content,
      focused: isPopup,
      dimInactive: !isPopup,
    });
  }

  const sep = ' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2)));
  const popupFooterRows = isPopup ? 2 : 0;

  if (tabId === 'installed' && item.kind === 'distro') {
    content.push(` ${c.bold(theme.text(sanitizeText(item.distro.name)))} ${theme.muted(`· WSL${item.distro.version}`)}`);
    content.push(sep);
    content.push(
      kvRow(
        'State',
        item.distro.state === 'Running' ? theme.ok(`${icons.run} Running`) : theme.muted(`${icons.stop} Stopped`),
        innerW
      )
    );
    if (item.scan?.scanned) {
      const age = item.scan.scannedAt ? formatRelativeAge(item.scan.scannedAt) : '';
      const hCount = item.scan.harnesses?.length || 0;
      const lCount = (item.scan.lsps || []).filter((l) => l && (l.installed || l.opencodeConfigured)).length;
      content.push(
        kvRow(
          'Scan',
          theme.subtle(`${hCount} CLI(s), ${lCount} LSP(s)${item.scan.cached ? ` · cached ${age}` : ' · live'}`),
          innerW
        )
      );
    }
    content.push('');
    if (item.distro.state === 'Stopped') {
      for (const l of wrapText('Stopped distros are never auto-woken so WSL2 stays off and RAM stays free. Press [w] to scan live.', innerW - 2)) {
        content.push(' ' + theme.subtle(l));
      }
    } else {
      content.push(' ' + theme.subtle('Distro is running. Press [w] to rescan or [S] to stop & reclaim RAM.'));
    }
    if (!isPopup) {
      content.push('');
      const wslActs = [`${theme.keyCap('w')} ${theme.text('scan')}`];
      if (item.distro.state === 'Running') wslActs.push(`${theme.keyCap('S')} ${theme.warn('stop distro')}`);
      content.push(' ' + wslActs.join('  '));
    }
  } else if (tabId === 'installed' && item.kind === 'wsl-harness') {
    const hostMatch = (state?.harnesses || []).find((x) => x.id === item.harness.id);
    const wslSt = getWslHarnessStatus(item.harness, hostMatch);
    content.push(` ${c.bold(theme.text(sanitizeText(item.harness.name)))} ${theme.muted(`· WSL:${sanitizeText(item.distro.name)}`)}`);
    content.push(sep);
    content.push(kvRow('Status', statusBadge(wslSt), innerW));
    content.push(
      kvRow(
        'Version',
        `${theme.text(sanitizeText(item.harness.installedVersion || '—'))} ${theme.muted('→')} ${theme.accent2(formatLatestDisplay(hostMatch))}`,
        innerW
      )
    );
    content.push(kvRow('Path', theme.muted(sanitizeText(item.harness.activePath || '—')), innerW));
    content.push(kvRow('Update', theme.accent2(sanitizeText(item.harness.updateLabel || 'Manual')), innerW));
    if (!isPopup) {
      content.push('');
      content.push(` ${theme.keyCap('u')} ${theme.text('update in WSL')}  ${theme.keyCap('Enter')} ${theme.subtle('actions')}`);
    }
  } else if (tabId === 'installed' && item.kind === 'wsl-lsp') {
    const l = item.lsp || {};
    content.push(` ${c.bold(theme.info(sanitizeText(l.name || l.binary || 'LSP')))} ${theme.muted(`· WSL:${sanitizeText(item.distro.name)}`)}`);
    content.push(sep);
    content.push(kvRow('Kind', theme.info('WSL Language Server'), innerW));
    content.push(kvRow('Language', theme.text(sanitizeText(l.language || 'LSP')), innerW));
    if (l.binary) content.push(kvRow('Binary', theme.accent2(sanitizeText(l.binary)), innerW));
    const pathStatus = l.opencodeDisabled
      ? theme.muted('disabled in OpenCode')
      : l.workspaceRelative
        ? theme.info('workspace-relative')
        : l.installed === false
          ? theme.err(`${icons.error} missing binary`)
          : l.onPath
            ? theme.ok(`${icons.pathOk} on WSL PATH`)
            : theme.warn(`${icons.pathOff} off WSL PATH`);
    content.push(kvRow('Status', pathStatus, innerW));
    if (l.opencodeConfigured) {
      content.push(kvRow('OpenCode', l.opencodeDisabled ? theme.muted('disabled') : theme.ok('configured'), innerW));
    }
    content.push(kvRow('Path', theme.muted(sanitizeText(l.path || (l.workspaceRelative ? 'workspace-relative' : '—'))), innerW));
    if (!isPopup) {
      content.push('');
      content.push(` ${theme.keyCap('w')} ${theme.text('rescan distro')}  ${theme.keyCap('Enter')} ${theme.subtle('actions')}`);
    }
  } else if (tabId === 'installed' && item.itemKind === 'app') {
    const linked = item.harnessId ? (state?.harnesses || []).find((h) => h.id === item.harnessId) : null;
    content.push(` ${c.bold(theme.text(item.name))} ${theme.muted(`· ${item.vendor}`)}`);
    content.push(sep);
    content.push(kvRow('Kind', theme.ok(`${icons.desktop} Desktop App`), innerW));
    content.push(kvRow('Version', theme.text(sanitizeText(item.version || '—')), innerW));
    if (item.arch) {
      const archVal = item.archMismatch
        ? item.archStatus === 'incompatible'
          ? theme.err(`${icons.error} ${item.archLabel}`)
          : theme.warn(`${icons.warn} ${item.archLabel}`)
        : item.archStatus === 'unknown'
          ? theme.muted(`${item.archLabel} (unknown)`)
          : theme.ok(`${icons.ok} ${item.archLabel}`);
      content.push(kvRow('Arch', archVal, innerW));
    }
    if (item.runtime?.running) {
      content.push(kvRow('Runtime', theme.ok(`${icons.run} running (${formatBytes(item.runtime.ramBytes)})`), innerW));
    }
    content.push(kvRow('Category', theme.subtle(item.category || 'Desktop App'), innerW));
    content.push(kvRow('Source', theme.accent2(sanitizeText(item.source || '—')), innerW));
    if (linked) {
      const cliStatus = linked.installed
        ? theme.ok(`${icons.cli} ${linked.name} v${sanitizeText(linked.installedVersion || '?')}`)
        : theme.muted(`${icons.avail} ${linked.name} (CLI not installed)`);
      content.push(kvRow('CLI', cliStatus, innerW));
    }
    content.push(kvRow('Path', theme.muted(sanitizeText(item.installPath || '—')), innerW));
    if (item.description) {
      content.push('');
      const descLines = wrapText(item.description, innerW - 2);
      for (const l of unclipped ? descLines : descLines.slice(0, 2)) {
        content.push(' ' + theme.subtle(l));
      }
    }
    if (!isPopup) {
      content.push('');
      content.push(sep);
      const acts = [];
      if (item.launchAction) acts.push(`${theme.keyCap('l')} ${theme.text('launch')}`);
      acts.push(`${theme.keyCap('a')} ${theme.subtle('toggle apps')}`);
      content.push(' ' + acts.join('  '));
    }
  } else if (tabId === 'installed' && (item.itemKind === 'utility' || item.itemKind === 'mcp' || item.itemKind === 'skill' || item.itemKind === 'lsp')) {
    const kindLabels = {
      utility: theme.warn('Utility (UTIL)'),
      mcp: theme.accent2('MCP Server (MCP)'),
      skill: theme.ok('Agent Skill (SKL)'),
      lsp: theme.info('Language Server (LSP)'),
    };
    const isSkill = item.itemKind === 'skill';
    const skDupStatus = isSkill ? resolveSkillDuplicateStatus(item) : null;
    const skVerInfo = isSkill ? resolveSkillCopyVersionInfo(item) : null;
    const isMultiCopySkill = isSkill && (skVerInfo?.copies?.length || 0) >= 2;

    content.push(` ${c.bold(theme.text(sanitizeText(item.name)))} ${theme.muted(`· ${sanitizeText(item.vendor || item.category || item.itemKind)}`)}`);
    content.push(sep);
    content.push(kvRow('Kind', kindLabels[item.itemKind], innerW));
    if (isSkill && skDupStatus === 'override') {
      content.push(kvRow('Status', theme.accent2(`${icons.auto} override (modified)`), innerW));
    } else if (isSkill && skDupStatus === 'identical') {
      content.push(kvRow('Status', theme.warn(`${icons.dup} duplicate (identical)`), innerW));
    } else if (isSkill && skDupStatus === 'unverified') {
      content.push(kvRow('Status', theme.warn(`${icons.warn} unverified (large file)`), innerW));
    } else {
      content.push(kvRow('Status', statusBadge(item.updateStatus), innerW));
    }
    if (isSkill && skVerInfo?.versionMismatch) {
      const warnGlyph = getIconMode() === 'ascii' ? '!' : '⚠';
      const mismatchLabel = skVerInfo.versionsSummary
        ? `${warnGlyph} mismatch (${skVerInfo.versionsSummary})`
        : `${warnGlyph} mismatch`;
      content.push(kvRow('Versions', theme.warn(c.bold(mismatchLabel)), innerW));
    } else if (item.installedVersion || item.latestVersion) {
      content.push(
        kvRow(
          'Version',
          `${theme.text(sanitizeText(item.installedVersion || '—'))}${item.latestVersion ? ` ${theme.muted('→')} ${theme.accent2(sanitizeText(item.latestVersion))}` : ''}`,
          innerW
        )
      );
    }
    if (item.worksWithLabel) {
      content.push(kvRow('Works with', theme.accent2(sanitizeText(item.worksWithLabel)), innerW));
    }
    content.push(kvRow('Source', theme.subtle(sanitizeText(item.source || '—')), innerW));
    if (isMultiCopySkill) {
      const copies = skVerInfo.copies;
      content.push(kvRow('Copies', theme.subtle(`${copies.length} locations`), innerW));
      const bullet = getIconMode() === 'ascii' ? '-' : '•';
      const maxCopies = unclipped ? copies.length : Math.min(copies.length, 4);
      for (let i = 0; i < maxCopies; i++) {
        const cp = copies[i];
        const scopeLabel = cp.scope ? sanitizeText(cp.scope) : i === 0 ? 'Primary' : `Copy ${i + 1}`;
        const verTag = cp.version ? ` ${formatSkillVersionTag(cp.version)}` : '';
        const copyPrefixPlain = ` ${bullet} ${scopeLabel}${verTag} `;
        const availPathW = Math.max(8, innerW - visibleLength(copyPrefixPlain) - 1);
        const pathPart = unclipped ? sanitizeText(cp.path || '') : compactDisplayPath(cp.path, availPathW);
        const scopeStyled =
          i === 0 ? theme.text(scopeLabel) : skDupStatus === 'identical' ? theme.warn(scopeLabel) : theme.accent2(scopeLabel);
        const verStyled = verTag
          ? skVerInfo.versionMismatch
            ? theme.warn(c.bold(verTag))
            : theme.accent2(verTag)
          : '';
        const line = ` ${theme.muted(bullet)} ${scopeStyled}${verStyled}${pathPart ? ` ${theme.muted(pathPart)}` : ''}`;
        content.push(truncateVisible(line, innerW));
      }
      if (!unclipped && copies.length > 4) {
        content.push(truncateVisible(`   ${theme.muted(`+${copies.length - 4} more copy(ies)`)}`, innerW));
      }
    } else if (item.activePath) {
      content.push(kvRow('Path', theme.muted(sanitizeText(item.activePath)), innerW));
    }
    if (item.homepage) content.push(kvRow('Home', theme.muted(sanitizeText(item.homepage)), innerW));
    if (item.description) {
      content.push('');
      const descLines = wrapText(item.description, innerW - 2);
      for (const l of unclipped ? descLines : descLines.slice(0, 3)) {
        content.push(' ' + theme.subtle(l));
      }
    }
    if (!isPopup) {
      content.push('');
      content.push(sep);
      const acts = [];
      if (item.itemKind === 'utility' && item.updateAction?.cmd) acts.push(`${theme.keyCap('u')} ${theme.text('update')}`);
      if (!item.inPath && item.addToPathAction) acts.push(`${theme.keyCap('p')} ${theme.warn('add PATH')}`);
      if (isSkill) {
        if (skDupStatus === 'override' || isMultiCopySkill) {
          acts.push(`${theme.keyCap('v')} ${theme.accent2(skDupStatus === 'override' ? 'diff' : 'preview')}`);
        } else if (item.activePath) {
          acts.push(`${theme.keyCap('v')} ${theme.text('preview')}`);
        }
        if (hasSkillDoctorDiagnostic(state, item)) {
          acts.push(`${theme.keyCap('d')} ${theme.warn('doctor')}`);
        }
      }
      if (item.homepage) acts.push(`${theme.keyCap('o')} ${theme.subtle('web')}`);
      acts.push(`${theme.keyCap('Enter')} ${theme.text('actions')}`);
      content.push(truncateVisible(' ' + acts.join('  '), innerW));
    }
  } else if (tabId === 'installed') {
    content.push(` ${c.bold(theme.text(item.name))} ${theme.muted(`· ${item.vendor}`)}`);
    content.push(sep);
    content.push(kvRow('Kind', item.itemKind === 'tui' ? theme.accent(`${icons.cli} Agent TUI`) : theme.accent2(`${icons.cli} CLI Harness`), innerW));
    content.push(kvRow('Status', statusBadge(item.updateStatus), innerW));
    content.push(kvRow('PATH', item.inPath ? theme.ok(`${icons.pathOk} on PATH`) : theme.warn(`${icons.pathOff} missing from PATH`), innerW));
    if (item.arch) {
      const archVal = item.archMismatch
        ? item.archStatus === 'incompatible'
          ? theme.err(`${icons.error} ${item.archLabel}`)
          : theme.warn(`${icons.warn} ${item.archLabel}`)
        : item.archStatus === 'unknown'
          ? theme.muted(`${item.archLabel} (unknown)`)
          : theme.ok(`${icons.ok} ${item.archLabel} (native)`);
      content.push(kvRow('Arch', archVal, innerW));
    }
    content.push(kvRow('Version', `${theme.text(sanitizeText(item.installedVersion || '—'))} ${theme.muted('→')} ${theme.accent2(formatLatestDisplay(item))}`, innerW));
    content.push(kvRow('Source', theme.subtle(sanitizeText(item.source || '—')), innerW));
    if (state?.detectDesktopApps && item.desktopApp) {
      const extra = item.desktopApps?.length > 1 ? ` +${item.desktopApps.length - 1}` : '';
      content.push(
        kvRow('Desktop', theme.ok(`${icons.desktop} ${item.desktopApp.name} v${sanitizeText(item.desktopApp.version || '?')}${extra}`), innerW)
      );
    }
    if (item.runtime?.running) {
      content.push(kvRow('Runtime', theme.ok(`${icons.run} running (${formatBytes(item.runtime.ramBytes)})`), innerW));
    }
    if (item.sizeBytes) content.push(kvRow('Install', theme.subtle(formatBytes(item.sizeBytes)), innerW));
    if (item.dataBytes > 0) {
      const cachePart = item.cacheBytes > 0 ? ` · ${formatBytes(item.cacheBytes)} cache` : '';
      content.push(kvRow('Data', theme.subtle(`${formatBytes(item.dataBytes)}${cachePart}`), innerW));
    }
    if (item.pinnedVersion) {
      content.push(kvRow('Pinned', theme.accent2(`v${item.pinnedVersion} (skipped in update all)`), innerW));
    }
    content.push(kvRow('Path', theme.muted(sanitizeText(item.activePath || '—')), innerW));
    content.push(kvRow('Update', theme.accent2(sanitizeText(item.updateAction?.label || 'Manual')), innerW));

    if (item.healthNote) {
      content.push('');
      for (const l of wrapText(item.healthNote, innerW - 2)) content.push(' ' + theme.err(l));
    }
    if (item.healthDetail) {
      const detailLines = wrapText(`Log: ${item.healthDetail}`, innerW - 2);
      for (const l of unclipped ? detailLines : detailLines.slice(0, 2)) {
        content.push(' ' + theme.warn(l));
      }
    }
    if (item.duplicates?.length) {
      content.push('');
      content.push(` ${theme.warn(`▲ ${item.duplicates.length} duplicate install(s):`)}`);
      for (const d of unclipped ? item.duplicates : item.duplicates.slice(0, 2)) {
        content.push(' ' + truncateVisible(theme.muted(`  • ${d.source} (${d.sizeBytes ? formatBytes(d.sizeBytes) : d.reason})`), innerW - 1));
      }
    }
    if (!isPopup && content.length + 2 < height - 2 - popupFooterRows) {
      const acts = [];
      if (item.health === 'needs-repair') acts.push(`${theme.keyCap('u')} ${theme.text('repair')}`);
      else if (item.updateAction?.cmd) acts.push(`${theme.keyCap('u')} ${theme.text('update')}`);
      if (item.duplicates?.length) acts.push(`${theme.keyCap('x')} ${theme.warn('fix dupes')}`);
      if (!item.inPath && item.addToPathAction) acts.push(`${theme.keyCap('p')} ${theme.warn('add PATH')}`);
      if (item.doctorAction) acts.push(`${theme.keyCap('d')} ${theme.text('doctor')}`);
      if (acts.length) {
        content.push('');
        content.push(sep);
        content.push(' ' + acts.join('  '));
      }
    }
  } else if (tabId === 'discover') {
    const kindLabels = {
      cli: 'CLI Harness',
      tui: 'Agent TUI',
      app: 'Desktop App',
      utility: 'Coding Utility',
      mcp: 'MCP Server',
      skill: 'Agent Skill Pack',
      lsp: 'Language Server (LSP)',
    };
    content.push(` ${c.bold(theme.text(item.name))} ${theme.muted(`· ${item.vendor}`)}`);
    content.push(sep);
    if (item.archived === true) {
      for (const l of wrapText(`${icons.warn} Archived upstream — check homepage for active fork`, innerW - 2)) {
        content.push(' ' + theme.warn(l));
      }
    }
    content.push(kvRow('Kind', theme.accent2(kindLabels[item.discoverKind] || item.category || 'Tool'), innerW));
    content.push(
      kvRow(
        'Status',
        item.alreadyInstalled
          ? theme.ok(`${icons.check} Installed`)
          : item.partialMatch
            ? theme.warn('◐ Partial pack installed')
            : theme.subtle(`${icons.avail} Available`),
        innerW
      )
    );
    const worksWith =
      item?.worksWithInfo && Array.isArray(item.worksWithInfo.matchedInstalled)
        ? item.worksWithInfo
        : formatWorksWith(item, collectInstalledCompatIds(state));
    if (worksWith.label) {
      const matchedList = Array.isArray(worksWith.matchedInstalled) ? worksWith.matchedInstalled : [];
      const safeWwLabel = sanitizeText(worksWith.label);
      const labelStyle = worksWith.isExclusive
        ? matchedList.length > 0
          ? theme.ok
          : theme.warn
        : worksWith.isUniversal
          ? theme.info
          : theme.accent2;
      const matchBadge = worksWith.isExclusive
        ? matchedList.length > 0
          ? theme.muted(`(${icons.check} installed)`)
          : ''
        : !worksWith.isUniversal && matchedList.length > 0
          ? theme.ok(`(${matchedList.length} installed)`)
          : '';
      const valBudget = Math.max(4, innerW - 13);
      const combined = matchBadge ? `${labelStyle(safeWwLabel)} ${matchBadge}` : labelStyle(safeWwLabel);
      if (visibleLength(combined) <= valBudget) {
        content.push(kvRow('Works with', combined, innerW));
      } else {
        const wrappedWw = wrapText(safeWwLabel, valBudget);
        const contIndent = ' '.repeat(12);
        for (let i = 0; i < wrappedWw.length; i++) {
          const isLast = i === wrappedWw.length - 1;
          const styledLine = labelStyle(wrappedWw[i]);
          if (isLast && matchBadge && visibleLength(styledLine) + 1 + visibleLength(matchBadge) <= valBudget) {
            content.push(i === 0 ? kvRow('Works with', `${styledLine} ${matchBadge}`, innerW) : `${contIndent}${styledLine} ${matchBadge}`);
          } else {
            content.push(i === 0 ? kvRow('Works with', styledLine, innerW) : `${contIndent}${truncateVisible(styledLine, valBudget)}`);
            if (isLast && matchBadge) {
              content.push(`${contIndent}${truncateVisible(matchBadge, valBudget)}`);
            }
          }
        }
      }
    }
    if (item.stars) content.push(kvRow('Stars', theme.accent(`${icons.star} ${formatStars(item.stars)}`), innerW));
    const velLabel = sanitizeText(item.velocityLabel || '').trim();
    if (velLabel) {
      content.push(kvRow('Trending', theme.ok(velLabel), innerW));
    }
    if (item.latestVersion) content.push(kvRow('Latest', theme.accent2(sanitizeText(item.latestVersion)), innerW));
    if (item.lastPushedAt) {
      const pushDate = sanitizeText(String(item.lastPushedAt)).slice(0, 10);
      if (pushDate) {
        content.push(kvRow('Last Push', item.isStale ? theme.warn(pushDate) : theme.muted(pushDate), innerW));
      }
    }
    if (item.addedAt) {
      content.push(kvRow('Added', item.isNew ? theme.accent(`${item.addedAt} · NEW`) : theme.muted(item.addedAt), innerW));
    }
    content.push(kvRow('Category', theme.subtle(item.skillCategoryLabel || item.category || '—'), innerW));
    content.push(kvRow('Via', theme.info(item.via || 'web'), innerW));
    if (item.homepage) content.push(kvRow('Home', theme.muted(item.homepage), innerW));
    content.push('');
    const discoverDescLines = wrapText(item.description || '', innerW - 2);
    for (const l of unclipped ? discoverDescLines : discoverDescLines.slice(0, 4)) {
      content.push(' ' + theme.subtle(l));
    }
    content.push('');
    content.push(' ' + theme.muted('Install command:'));
    const discoverCmdLines = wrapText(item.defaultInstall?.label || 'Manual', innerW - 3);
    for (const l of unclipped ? discoverCmdLines : discoverCmdLines.slice(0, 3)) {
      content.push('  ' + theme.accent2(l));
    }
    const wslCmd = IS_WIN && state?.wslInfo?.distros?.length > 0 ? getDiscoverWslInstallCmd(item) : null;
    if (wslCmd) {
      content.push(kvRow('WSL', theme.info(sanitizeText(wslCmd)), innerW));
    }
    if (item.shimOnly) {
      content.push(' ' + theme.warn('○ VS Code shim detected — press [i] to install CLI.'));
    }
    if (!isPopup) {
      content.push('');
      content.push(sep);
      const dActs = [];
      if (item.defaultInstall?.cmd) dActs.push(`${theme.keyCap('i')} ${theme.ok(item.alreadyInstalled ? 'reinstall' : 'install')}`);
      if (item.homepage) dActs.push(`${theme.keyCap('o')} ${theme.subtle('web')}`);
      dActs.push(`${theme.keyCap('Enter')} ${theme.text(wslCmd ? 'actions / WSL' : 'more')}`);
      content.push(' ' + dActs.join(' '));
    }
  }

  // Scrollable Inspector viewport
  const bodyLines = isCompact ? content.filter((line) => line !== '') : content;
  const innerH = Math.max(3, height - 2 - popupFooterRows);
  const maxScroll = Math.max(0, bodyLines.length - innerH);
  const scrollOff = Math.max(0, Math.min(Math.floor(Number(state?.inspectorScroll) || 0), maxScroll));
  const sliced = bodyLines.slice(scrollOff, scrollOff + innerH);
  if (opts?.meta) opts.meta.maxScroll = maxScroll;
  const rightTitle = maxScroll > 0
    ? theme.muted(`${scrollOff + 1}-${Math.min(bodyLines.length, scrollOff + innerH)}/${bodyLines.length}${isPopup ? '' : ' [ ]'}`)
    : '';

  if (isPopup) {
    while (sliced.length < innerH) sliced.push('');
    sliced.push(sep);
    sliced.push(
      truncateVisible(
        ` ${theme.keyCap('↑↓')} ${theme.subtle('scroll')}  ${theme.keyCap('Enter')} ${c.bold(theme.ok('actions'))}  ${theme.keyCap('c')} ${theme.subtle('copy')}  ${theme.keyCap('Esc')}/${theme.keyCap('Space')} ${theme.subtle('close')}`,
        innerW
      )
    );
  }

  return renderBox({
    title: isPopup ? c.bold(theme.accent('Item Details')) : theme.subtle('Inspector'),
    rightTitle,
    width,
    height,
    content: sliced,
    focused: isPopup,
    dimInactive: !isPopup,
    scrollbar: { offset: scrollOff, visible: innerH, total: bodyLines.length },
  });
}

function renderFooterNotice(n, width) {
  const badge =
    n.level === 'error'
      ? theme.err(c.bold(`${icons.error} ERROR:`))
      : n.level === 'warn'
        ? theme.warn(c.bold(`${icons.warn} NOTE:`))
        : n.level === 'ok'
          ? theme.ok(`${icons.check}`)
          : theme.info('·');
  const msgCol = n.level === 'error' ? theme.err : n.level === 'warn' ? theme.warn : theme.text;
  const dismiss = `  ${theme.keyCap('Esc')} ${theme.muted('dismiss')}`;
  const maxMsgW = Math.max(12, width - visibleLength(badge) - visibleLength(dismiss) - 3);
  return ' ' + badge + ' ' + truncateVisible(msgCol(sanitizeText(n.text)), maxMsgW) + dismiss;
}

function buildFooter(state, width) {
  if (state?.filtering) {
    return truncateVisible(
      ` ${theme.accent2('Filter:')} ${c.bold(theme.text('/' + sanitizeText(state.filter || '') + '▌'))}   ${theme.keyCap('Enter')} ${theme.ok('apply')}  ${theme.keyCap('Esc')} ${theme.subtle('clear')}`,
      width
    );
  }
  if (state?.showHelp) {
    return truncateVisible(
      ` ${theme.keyCap('↑↓')} ${theme.subtle('scroll')}  ${theme.keyCap('Esc')} ${theme.subtle('close help')}`,
      width
    );
  }
  if (state?.themeModal) {
    return truncateVisible(
      ` ${theme.keyCap('↑↓')} ${theme.subtle('preview theme')}  ${theme.keyCap('Enter')} ${theme.ok('save')}  ${theme.keyCap('Esc')} ${theme.subtle('revert')}`,
      width
    );
  }
  if (state?.settingsModal) {
    return truncateVisible(
      ` ${theme.keyCap('↑↓')} ${theme.subtle('select')}  ${theme.keyCap('Enter')} ${theme.ok('toggle/edit')}  ${theme.keyCap('/')} ${theme.subtle('search')}  ${theme.keyCap('Esc')} ${theme.subtle('close')}`,
      width
    );
  }
  if (state?.welcomeModal) {
    if (state.welcomeModal.mode === 'whats-new') {
      return truncateVisible(
        ` ${theme.keyCap('↑↓')} ${theme.subtle('scroll')}  ${theme.keyCap('Enter')}/${theme.keyCap('Esc')} ${theme.ok('continue')}  ${theme.keyCap('P')} ${theme.subtle('prefs')}`,
        width
      );
    }
    return truncateVisible(
      ` ${theme.keyCap('↑↓')} ${theme.subtle('select')}  ${theme.keyCap('←→')} ${theme.subtle('change')}  ${theme.keyCap('Enter')} ${theme.ok('continue')}  ${theme.keyCap(',')} ${theme.subtle('prefs')}  ${theme.keyCap('Esc')} ${theme.subtle('skip')}`,
      width
    );
  }
  if (state?.detailPopup) {
    if (state?.notice) {
      return renderFooterNotice(state.notice, width);
    }
    return truncateVisible(
      ` ${theme.keyCap('↑↓')} ${theme.subtle('scroll')}  ${theme.keyCap('Enter')} ${theme.ok('actions')}  ${theme.keyCap('c')} ${theme.subtle('copy')}  ${theme.keyCap('Esc')}/${theme.keyCap('Space')} ${theme.subtle('close')}`,
      width
    );
  }
  if (state?.paletteModal) {
    return truncateVisible(
      ` ${theme.keyCap('↑↓')} ${theme.subtle('move')}  ${theme.keyCap('Enter')} ${theme.ok('run')}  ${theme.keyCap('Ctrl+U')} ${theme.subtle('clear')}  ${theme.keyCap('Esc')} ${theme.subtle('close')}`,
      width
    );
  }
  if (state?.psModal) {
    return truncateVisible(
      ` ${theme.keyCap('r')} ${theme.text('refresh')}  ${theme.keyCap('s')} ${theme.subtle('sort Installed by RAM')}  ${theme.keyCap('Esc')} ${theme.subtle('close')}`,
      width
    );
  }
  if (state?.noticesModal) {
    return truncateVisible(
      ` ${theme.keyCap('↑↓')} ${theme.subtle('scroll')}  ${theme.keyCap('c')} ${theme.subtle('clear log')}  ${theme.keyCap('Esc')}/${theme.keyCap('N')} ${theme.subtle('close')}`,
      width
    );
  }
  if (state?.actionMenu) {
    return truncateVisible(
      ` ${theme.keyCap('↑↓')} ${theme.subtle('select action')}  ${theme.keyCap('Enter')} ${theme.ok('run')}  ${theme.keyCap('Esc')} ${theme.subtle('cancel')}`,
      width
    );
  }
  if (state?.diffModal) {
    const pairHint = Array.isArray(state.diffModal.pairs) && state.diffModal.pairs.length > 1
      ? `${theme.keyCap('[/]')} ${theme.subtle('pair')}  `
      : '';
    const doctorHint = canDiffModalOpenDoctor(state, state.diffModal)
      ? `${theme.keyCap('d')} ${theme.warn('doctor')}  `
      : '';
    return truncateVisible(
      ` ${theme.keyCap('↑↓')} ${theme.subtle('scroll')}  ${theme.keyCap('n/N')} ${theme.subtle('hunk')}  ${theme.keyCap('f')} ${theme.subtle('full/diff')}  ${theme.keyCap('s')} ${theme.subtle('side/uni')}  ${pairHint}${doctorHint}${theme.keyCap('c')} ${theme.subtle('copy')}  ${theme.keyCap('Esc')} ${theme.text('close')}`,
      width
    );
  }
  if (state?.textModal) {
    const doctorHint = canTextModalOpenDoctor(state, state.textModal)
      ? `${theme.keyCap('d')} ${theme.warn('doctor')}  `
      : '';
    return truncateVisible(
      ` ${theme.keyCap('↑↓')} ${theme.subtle('scroll')}  ${doctorHint}${theme.keyCap('c')} ${theme.subtle('copy')}  ${theme.keyCap('a')} ${theme.accent2('ask agent')}  ${state.textModal.url ? `${theme.keyCap('o')} ${theme.accent2('open url')}  ` : ''}${theme.keyCap('Esc')} ${theme.text('close')}`,
      width
    );
  }
  if (state?.picker) {
    return truncateVisible(
      ` ${theme.keyCap('↑↓')} ${theme.subtle('pick kept copy')}  ${theme.keyCap('Enter')} ${theme.ok('continue')}  ${theme.keyCap('Esc')} ${theme.subtle('cancel')}`,
      width
    );
  }
  if (state?.confirm) {
    return truncateVisible(
      ` ${theme.keyCap('←→')} ${theme.subtle('choose')}  ${theme.keyCap('Enter')} ${theme.ok('select')}  ${theme.keyCap('y')} ${theme.ok('confirm')}  ${theme.keyCap('n')} ${theme.subtle('cancel')}`,
      width
    );
  }
  if (state?.modal) {
    if (!state.modal.running && state.modal.done && state.modal.ok && state.modal.allowRestart) {
      return truncateVisible(
        ` ${theme.keyCap('R')} ${c.bold(theme.ok('Restart hm now'))}  ${theme.keyCap('c')} ${theme.subtle('copy')}  ${theme.keyCap('a')} ${theme.accent2('ask agent')}  ${theme.keyCap('Enter')}/${theme.keyCap('Esc')} ${theme.subtle('stay & refresh')}`,
        width
      );
    }
    return truncateVisible(
      state.modal.running
        ? ` ${theme.keyCap('c')} ${theme.subtle('copy')}  ${theme.keyCap('x')} ${theme.err('cancel command')}  ${theme.keyCap('↑↓')} ${theme.subtle('scroll')}  ${theme.keyCap('G')} ${theme.subtle('follow')}`
        : ` ${theme.keyCap('Enter')} ${theme.text('done & refresh')}  ${theme.keyCap('c')} ${theme.subtle('copy')}  ${theme.keyCap('a')} ${theme.accent2('ask agent')}  ${theme.keyCap('↑↓')} ${theme.subtle('scroll')}`,
      width
    );
  }

  // Prioritize persistent error / warning / success notices so they are NEVER truncated behind key hints
  if (state?.notice) {
    return renderFooterNotice(state.notice, width);
  }

  const effectiveUi = getEffectiveUi(state);
  const safeTab = clampTabIndex(state?.tab, state);
  const tabId = getTabId(safeTab, state);
  const slot = getCanonicalTabIndex(tabId);
  const viewToggleLabel = effectiveUi.viewMode === 'full' ? 'simple' : 'full';
  let pairs;
  if (tabId === 'installed' && state?.tabFilter?.installed === 'wsl') {
    const cur = getListForTab(state, tabId)[state?.selected?.[slot] ?? 0];
    pairs = [['←→', 'tabs'], ['g', 'filter'], ['w', 'scan'], ['S', 'stop WSL']];
    if (cur?.kind === 'wsl-harness') pairs.push(['u', 'update']);
    pairs.push(['r', 'refresh'], ['Space', 'details'], ['Enter', 'actions'], ['V', viewToggleLabel], [':', 'cmds'], ['q', 'quit']);
  } else if (tabId === 'installed') {
    const batchCount = getSelectedBatchItems(state, 'installed').length;
    if (batchCount > 0) {
      pairs = [
        ['u', `update selected (${batchCount})`],
        ['b', 'toggle'],
        ['Esc', 'clear'],
        ['r', 'refresh'],
        ['←→', 'tabs'],
        [':', 'cmds'],
        ['q', 'quit'],
      ];
    } else {
      const cur = getListForTab(state, tabId)[state?.selected?.[slot] ?? 0];
      pairs = [['←→', 'tabs'], ['Space', 'details'], ['Enter', 'actions']];
      if (cur?.itemKind === 'app') {
        pairs.push(['l', 'launch'], ['a', 'apps']);
      } else if (cur?.itemKind === 'skill') {
        const skDup = resolveSkillDuplicateStatus(cur);
        const hasMulti =
          (Array.isArray(cur.copyHashes) && cur.copyHashes.length >= 2) ||
          (Array.isArray(cur.paths) && cur.paths.length >= 2);
        if (skDup === 'override' || hasMulti) {
          pairs.push(['v', skDup === 'override' ? 'diff' : 'preview']);
        } else if (cur.activePath) {
          pairs.push(['v', 'preview']);
        }
        if (hasSkillDoctorDiagnostic(state, cur)) {
          pairs.push(['d', 'doctor']);
        }
      } else {
        pairs.push(['u', cur?.health === 'needs-repair' ? 'repair' : 'update']);
        if (cur?.duplicates?.length) pairs.push(['x', 'dupes']);
        if (cur && !cur.inPath && cur.addToPathAction) pairs.push(['p', 'PATH']);
      }
      pairs.push(['r', 'refresh'], ['V', viewToggleLabel], [':', 'cmds'], ['P', 'prefs'], ['q', 'quit']);
    }
  } else if (tabId === 'discover') {
    const batchCount = getSelectedBatchItems(state, 'discover').length;
    if (batchCount > 0) {
      pairs = [
        ['i', `install selected (${batchCount})`],
        ['b', 'toggle'],
        ['Esc', 'clear'],
        ['r', 'refresh'],
        ['←→', 'tabs'],
        [':', 'cmds'],
        ['q', 'quit'],
      ];
    } else {
      pairs = [
        ['←→', 'tabs'],
        ['Space', 'details'],
        ['i', 'install'],
        ...(state?.tabFilter?.discover === 'skill' ? [['c', 'category']] : []),
        ['r', 'refresh'],
        ['g', 'cat'],
        ['s', 'sort'],
        ['V', viewToggleLabel],
        [':', 'cmds'],
        ['q', 'quit'],
      ];
    }
  } else if (tabId === 'doctor') {
    pairs = [['←→', 'tabs'], ['Space', 'details'], ['f', 'fix'], ['r', 'refresh'], ['B', 'doctors'], ['R', 'report'], ['Enter', 'actions'], ['V', viewToggleLabel], ['q', 'quit']];
  } else {
    pairs = [['←→', 'tabs'], ['Space', 'details'], ['g', 'section'], ['r', 'refresh'], ['G', 'matrix'], ['b', 'tool'], ['v', 'preview'], ['o', 'open'], ['V', viewToggleLabel], ['q', 'quit']];
  }

  const hintBar = pairs.map(([k, lbl]) => `${theme.keyCap(k)} ${theme.subtle(lbl)}`).join('  ');
  const status = state?.statusMessage ? `  ${theme.accent('·')} ${theme.subtle(sanitizeText(state.statusMessage))}` : '';
  return truncateVisible(' ' + hintBar + status, width);
}

const DEFAULT_TUI_SERVICES = Object.freeze({
  configFileExists,
  loadConfig,
  saveConfig,
  saveConfigSafe,
  replaceConfigSafe,
  loadWslCache,
  resolveIconMode,
  attachDiskFootprints,
  scanHostHarnessesFast,
  scanHostHarnesses,
  listWslDistros,
  scanWslDistro,
  scanDesktopApps,
  scanRunningProcesses,
  scanInstalledUtilitiesAsync,
  scanEcosystem: scanEcosystemAsync,
  checkLatestVersions,
  checkUtilityLatestVersions,
  checkSelfUpdate,
  refreshRemoteRegistry,
  fetchReleaseNotes,
  copyToClipboardAsync,
  openExternalTarget,
  updateHostHarness,
  installDiscoverHarness,
  updateWslHarness,
  repairHostHarness,
  runNativeDoctor,
  fixHarnessArch,
  removeInstallAction,
  addDirToUserPath,
  cleanLeftoverArtifacts,
  runStreamingCommand,
  runSelfUpdate,
  launchDesktopApp,
  pruneHarnessCache,
  scanRecentSessions,
  openSessionInTerminal,
  terminateWslDistro,
  shutdownWsl,
  shouldEmitTerminalOsc,
  shouldEmitOscProgress,
  capturePosixTermios,
  isPosixForegroundTty,
  restorePosixTermios,
  startInteractiveHandoff,
});

export async function runTui(opts = {}) {
  const stdin = opts.stdin || process.stdin;
  const stdout = opts.stdout || process.stdout;
  const env = opts.env || process.env;
  const signalTarget = opts.signalTarget || process;
  const hasCustomExitFn = typeof opts.exitFn === 'function';
  const exitFn = hasCustomExitFn ? opts.exitFn : (code) => process.exit(code);
  const escapeCodeTimeout =
    Number.isFinite(Number(opts.escapeCodeTimeout)) && Number(opts.escapeCodeTimeout) >= 0
      ? Number(opts.escapeCodeTimeout)
      : 100;
  const rawServices = opts.services && typeof opts.services === 'object' ? opts.services : {};
  const {
    configFileExists,
    loadConfig,
    saveConfig,
    saveConfigSafe,
    replaceConfigSafe,
    loadWslCache,
    resolveIconMode,
    attachDiskFootprints,
    scanHostHarnessesFast,
    scanHostHarnesses,
    listWslDistros,
    scanWslDistro,
    scanDesktopApps,
    scanRunningProcesses,
    scanInstalledUtilitiesAsync,
    scanEcosystem,
    checkLatestVersions,
    checkUtilityLatestVersions,
    checkSelfUpdate,
    refreshRemoteRegistry,
    fetchReleaseNotes,
    copyToClipboardAsync,
    openExternalTarget,
    updateHostHarness,
    installDiscoverHarness,
    updateWslHarness,
    repairHostHarness,
    runNativeDoctor,
    fixHarnessArch,
    removeInstallAction,
    addDirToUserPath,
    cleanLeftoverArtifacts,
    runStreamingCommand,
    runSelfUpdate,
    launchDesktopApp,
    pruneHarnessCache,
    scanRecentSessions,
    openSessionInTerminal,
    terminateWslDistro,
    shutdownWsl,
    shouldEmitTerminalOsc,
    shouldEmitOscProgress,
    capturePosixTermios,
    isPosixForegroundTty,
    restorePosixTermios,
    startInteractiveHandoff,
  } = { ...DEFAULT_TUI_SERVICES, ...rawServices };
  const runEcosystemScan =
    typeof rawServices.scanEcosystem === 'function'
      ? rawServices.scanEcosystem
      : typeof rawServices.scanEcosystemAsync === 'function'
        ? rawServices.scanEcosystemAsync
        : scanEcosystem;

  if (!stdin.isTTY || !stdout.isTTY) {
    if (stdin === process.stdin && stdout === process.stdout) {
      console.error('Interactive TUI requires a TTY terminal. Use `hm status` for non-interactive output.');
      process.exitCode = 1;
    }
    return null;
  }

  const configExisted = configFileExists();
  const cfg = loadConfig();
  const cliViewOverride =
    opts.viewModeOverride === 'simple' || opts.viewModeOverride === 'full' ? opts.viewModeOverride : null;
  const sessionUiOverrides = {
    ...(cliViewOverride ? { viewMode: cliViewOverride } : {}),
    ...(opts.iconOverride ? { iconOverride: opts.iconOverride } : {}),
  };
  const effectiveUi = resolveEffectiveUi(cfg, sessionUiOverrides);
  const iconRes = resolveIconMode(cfg.icons, opts.iconOverride || null);
  setIconMode(iconRes.mode);
  setTheme(opts.themeOverride || env.HM_THEME || cfg.theme);
  const wslScans = new Map();
  const cachedWsl = loadWslCache();
  for (const [name, entry] of Object.entries(cachedWsl)) {
    if (entry?.scanned) wslScans.set(name, { ...entry, cached: true });
  }

  const appVersion = getAppVersion();
  const whatsNew = loadBundledWhatsNew(appVersion);
  const isCi = Boolean(env.CI && env.CI !== '0' && env.CI !== 'false');
  const envNoWelcome = Boolean(
    env.HM_NO_WELCOME && env.HM_NO_WELCOME !== '0' && env.HM_NO_WELCOME !== 'false'
  );
  const welcomeMode = determineWelcomeMode({
    config: cfg,
    configExisted,
    currentVersion: appVersion,
    isInteractive: Boolean(stdin.isTTY && stdout.isTTY),
    isCi,
    envNoWelcome,
    cliViewOverride,
  });
  const initialWelcomeModal = welcomeMode
    ? createWelcomeModalState({
        mode: welcomeMode,
        config: cfg,
        whatsNew,
        sessionOverrides: sessionUiOverrides,
        activeTheme: getTheme()?.id,
        activeIcons: iconRes.setting || cfg.icons,
      })
    : null;

  const state = createInitialTuiState({
    config: cfg,
    sessionUiOverrides,
    effectiveUi,
    whatsNew,
    welcomeModal: initialWelcomeModal,
    loading: true,
    statusMessage: 'Scanning installed harnesses…',
    wslScans,
    detectDesktopApps: Boolean(cfg.detectDesktopApps),
    discoverLimit: typeof cfg.discoverLimitPerCategory === 'number' ? cfg.discoverLimitPerCategory : 10,
    iconInfo: iconRes,
    mouseEnabled: opts.mouseOverride ?? Boolean(cfg.mouse ?? true),
    appVersion,
  });
  if (opts.initialState && typeof opts.initialState === 'object') {
    Object.assign(state, opts.initialState);
  }

  let exited = false;
  let lastSkipTtyMutation = false;
  let exitCalled = false;
  let exitResolved = false;
  let resolveExitPromise = null;
  const exitPromise = new Promise((resolve) => {
    resolveExitPromise = resolve;
  });
  const settleExitPromise = (code = 0) => {
    if (!exitResolved) {
      exitResolved = true;
      resolveExitPromise?.(code);
    }
  };
  let spinTimer = null;
  let toastTimer = null;
  let keyStream = null;
  let uninstallSafetyHooks = null;
  let activeBusyOps = 0;
  let pendingReleaseNotesReqId = 0;
  const oscTitleEnabled =
    typeof opts.oscTitleEnabled === 'boolean'
      ? opts.oscTitleEnabled
      : shouldEmitTerminalOsc({ isTTY: Boolean(stdout.isTTY), env });
  const oscProgressEnabled =
    typeof opts.oscProgressEnabled === 'boolean'
      ? opts.oscProgressEnabled
      : shouldEmitOscProgress({ isTTY: Boolean(stdout.isTTY), env });
  let lastOscProgress = '';
  let lastOscTitle = '';

  const isSmallTerminal = () => isTerminalTooSmall(stdout.columns || 110, stdout.rows || 30);

  const refreshTracker = createAsyncRequestTracker();
  const bgHydrationTracker = createAsyncRequestTracker();
  const releaseNotesTracker = createAsyncRequestTracker();
  const wslScanTracker = createAsyncRequestTracker();
  // Shared monotonic registry-fetch generation tracker between refreshAll() and refreshDiscoverCatalog()
  const catalogTracker = createAsyncRequestTracker();
  const desktopToggleTracker = createAsyncRequestTracker();
  const clipboardRunner = createLatestSerialRunner((text, { signal }) => copyToClipboardAsync(text, { signal }));
  let refreshAbortController = null;
  let bgHydrationController = null;
  let bgHydrationPromise = Promise.resolve();
  let prevFrameState = null;

  const resetFrameBuffer = () => {
    prevFrameState = null;
  };

  const cancelRefreshAbort = () => {
    if (refreshAbortController) {
      try {
        refreshAbortController.abort();
      } catch {}
      refreshAbortController = null;
    }
  };

  const cancelBackgroundHydration = () => {
    bgHydrationTracker.invalidate();
    if (bgHydrationController) {
      try {
        bgHydrationController.abort();
      } catch {}
      bgHydrationController = null;
    }
  };

  const yieldToEventLoop = (signal) =>
    new Promise((resolve) => {
      if (exited || signal?.aborted) {
        resolve();
        return;
      }
      const handle = setImmediate(() => {
        if (signal) {
          try {
            signal.removeEventListener?.('abort', onAbort);
          } catch {}
        }
        resolve();
      });
      const onAbort = () => {
        clearImmediate(handle);
        resolve();
      };
      signal?.addEventListener?.('abort', onAbort, { once: true });
    });

  let lastCols = stdout.columns || 110;
  let lastRows = stdout.rows || 30;
  let lastHitMap = {
    tabs: [],
    topChips: [],
    selfUpdateBtn: null,
    filterPills: [],
    sortPill: null,
    rows: [],
    modalItems: [],
    helpBtn: null,
    prefsBtn: null,
    themeBtn: null,
    confirmBtns: null,
    confirmMaxScroll: 0,
    inspectorBounds: null,
    inspectorMaxScroll: 0,
    textModalMaxScroll: 0,
    diffModalMaxScroll: 0,
    diffModalHunkLines: [],
    helpMaxScroll: 0,
    detailPopupBounds: null,
    detailPopupMaxScroll: 0,
    welcomeMaxScroll: 0,
    noticesMaxScroll: 0,
    noticesBounds: null,
    settingsCategories: [],
    settingsBounds: null,
    discoverHideBtn: null,
    discoverLimitBtn: null,
    skillCategoryPills: [],
    ecoGroupBtn: null,
    ecoHideBtn: null,
    ecoPivotBtn: null,
  };
  let lastClick = { tab: -1, idx: -1, ts: 0 };
  let tuiSuspended = false;
  let activeHandoff = null;
  let savedHandoffTermios = null;

  const applyMouseMode = (enabled) => {
    stdout.write(enabled ? '\x1b[?1000h\x1b[?1006h' : '\x1b[?1000l\x1b[?1006l');
  };

  const enterAltScreen = () => {
    resetFrameBuffer();
    stdout.write(`\x1b[?1049h\x1b[?25l${BRACKETED_PASTE_ON}${oscTitleEnabled ? OSC_TITLE_SAVE : ''}`);
    if (state.mouseEnabled) applyMouseMode(true);
  };

  const clearToastTimer = () => {
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
  };

  const restoreSavedPosixTermios = () => {
    if (IS_WIN || !stdin.isTTY) return;
    if (savedHandoffTermios === null) return;
    const mode = savedHandoffTermios || 'sane';
    savedHandoffTermios = null;
    restorePosixTermios(mode, { isTTY: Boolean(stdin.isTTY) });
  };

  const exitAltScreen = ({ skipTty = false } = {}) => {
    if (exited) return { skipTty: lastSkipTtyMutation };
    const wasTuiSuspended = tuiSuspended;
    exited = true;
    tuiSuspended = false;
    resetFrameBuffer();
    if (state.modal?.running && state.modal.controller) {
      try {
        state.modal.controller.abort();
      } catch {}
    }
    refreshTracker.invalidate();
    cancelRefreshAbort();
    cancelBackgroundHydration();
    releaseNotesTracker.invalidate();
    wslScanTracker.invalidate();
    catalogTracker.invalidate();
    desktopToggleTracker.invalidate();
    pendingReleaseNotesReqId = 0;
    const handoffRelinquishedTty = Boolean(activeHandoff?.isTtyRelinquished?.());
    if (activeHandoff) {
      try {
        activeHandoff.terminate();
      } catch {}
    }
    activeHandoff = null;
    const skipTtyMutation =
      Boolean(skipTty) ||
      (!IS_WIN &&
        wasTuiSuspended &&
        Boolean(stdin.isTTY) &&
        (handoffRelinquishedTty ||
          !isPosixForegroundTty({
            isTTY: Boolean(stdin.isTTY),
            isProcessStdin: stdin === process.stdin,
            failClosed: true,
          })));
    lastSkipTtyMutation = skipTtyMutation;
    if (skipTtyMutation) {
      savedHandoffTermios = null;
    } else {
      restoreSavedPosixTermios();
    }
    clipboardRunner.cancel();
    clearToastTimer();
    if (spinTimer) {
      clearInterval(spinTimer);
      spinTimer = null;
    }
    stdout.off?.('resize', onResize);
    keyStream?.destroyDemuxer?.();
    uninstallSafetyHooks?.();
    if (!skipTtyMutation) {
      try {
        if (stdin.isTTY && typeof stdin.setRawMode === 'function') stdin.setRawMode(false);
      } catch {}
    }
    try {
      stdin.pause?.();
    } catch {}
    if (!skipTtyMutation) {
      stdout.write(buildTerminalRestoreSequence({ oscTitleEnabled, oscProgressEnabled }));
    }
    queueMicrotask(() => settleExitPromise(0));
    return { skipTty: skipTtyMutation };
  };

  const triggerExit = (code = 0, exitOpts = {}) => {
    const restoreMeta = exitAltScreen(exitOpts);
    if (!exitCalled) {
      exitCalled = true;
      settleExitPromise(code);
      if (restoreMeta?.skipTty && !hasCustomExitFn && signalTarget === process && !IS_WIN) {
        uninstallSafetyHooks?.();
        try {
          process.kill(process.pid, 'SIGTERM');
          if (typeof SharedArrayBuffer === 'function') {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
          }
        } catch {}
      }
      exitFn(code);
    }
  };

  function setNotice(level, text) {
    clearToastTimer();
    if (!text) {
      state.notice = null;
      state.toast = null;
      return;
    }
    const entry = recordNoticeEntry(state, level, text);
    if (!entry) {
      state.notice = null;
      state.toast = null;
      return;
    }
    const isSevere = entry.level === 'warn' || entry.level === 'error';
    state.notice = isSevere ? { level: entry.level, text: entry.text } : null;
    const durationMs = isSevere ? 6000 : 4000;
    toastTimer = setTimeout(() => {
      toastTimer = null;
      state.toast = null;
      if (!exited) render();
    }, durationMs);
    toastTimer.unref?.();
  }

  function copyTextToClipboard(text, { onResult, pendingMessage = 'Copying to clipboard…' } = {}) {
    if (exited) return;
    if (pendingMessage) {
      state.statusMessage = pendingMessage;
      render();
    }
    clipboardRunner.enqueue(text, (ok) => {
      if (exited) return;
      if (pendingMessage && state.statusMessage === pendingMessage) {
        state.statusMessage = '';
      }
      onResult?.(Boolean(ok));
      render();
    });
  }

  function copyDetailPopupContent() {
    const text = buildDetailPopupPlainText(state);
    if (!text) {
      setNotice('info', 'Nothing to copy');
      render();
      return;
    }
    copyTextToClipboard(text, {
      onResult: (ok) => {
        setNotice(ok ? 'ok' : 'warn', ok ? 'Copied item details to clipboard (redacted)' : 'Clipboard unavailable');
      },
    });
  }

  function persistConfig(patch) {
    const res = saveConfig(patch);
    if (!res?.ok) {
      const codePart = res?.code ? ` (${res.code})` : '';
      setNotice('error', `Failed to save config${codePart}: ${res?.error || 'write error'}`);
    } else {
      state.config = res.config || loadConfig();
    }
    return res;
  }

  function replacePersistedConfig(nextConfig) {
    const res = replaceConfigSafe(nextConfig);
    if (!res?.ok) {
      const codePart = res?.code ? ` (${res.code})` : '';
      setNotice('error', `Failed to reset config${codePart}: ${res?.error || 'write error'}`);
    } else {
      state.config = res.config || loadConfig();
    }
    return res;
  }

  function rebuildDiscoverCatalog() {
    state.discoverCatalog = buildDiscoverCatalog(state, {
      registry: state.latestRemoteRegistry || undefined,
    });
  }

  function beginBusy(message) {
    activeBusyOps += 1;
    state.busy = activeBusyOps > 0;
    if (message !== undefined) state.statusMessage = message;
  }

  function endBusy(clearMessage = false) {
    activeBusyOps = Math.max(0, activeBusyOps - 1);
    state.busy = activeBusyOps > 0;
    if (clearMessage && activeBusyOps === 0) state.statusMessage = '';
  }

  function syncSelection(tab = state.tab) {
    syncSelectionForState(state, tab);
  }

  function resetTabSelection(tabIdxOrId = state.tab) {
    const slot = getSelectedSlot(state, tabIdxOrId);
    state.selected[slot] = 0;
    state.selectedKey[slot] = null;
  }

  function getActiveSelectionIdx(tabIdxOrId = state.tab) {
    const slot = getSelectedSlot(state, tabIdxOrId);
    return state.selected[slot] ?? 0;
  }

  function getActiveItem(tabIdxOrId = state.tab) {
    const list = getListForTab(state, tabIdxOrId);
    return list[getActiveSelectionIdx(tabIdxOrId)];
  }

  function setSelection(tab, nextIdx) {
    const tid = getTabId(tab, state);
    const slot = getCanonicalTabIndex(tid);
    const list = getListForTab(state, tid);
    if (list.length === 0) {
      state.selected[slot] = 0;
      state.selectedKey[slot] = null;
      return;
    }
    const clamped = Math.max(0, Math.min(nextIdx, list.length - 1));
    if (state.selected[slot] !== clamped) state.inspectorScroll = 0;
    state.selected[slot] = clamped;
    state.selectedKey[slot] = itemKey(tid, list[clamped]);
  }

  function selectVisibleTab(nextIdx) {
    const visible = getVisibleTabs(state);
    if (visible.length === 0) return;
    const clamped = Math.max(0, Math.min(nextIdx, visible.length - 1));
    const target = visible[clamped];
    if (!target) return;
    if (state.tempRevealedTab && target.id !== state.tempRevealedTab) {
      state.tempRevealedTab = null;
      const updated = getVisibleTabs(state);
      const newIdx = updated.findIndex((t) => t.id === target.id);
      state.tab = newIdx >= 0 ? newIdx : 0;
    } else {
      state.tab = clamped;
    }
    state.inspectorScroll = 0;
    state.filtering = false;
  }

  function applyConfigState(nextConfig, { clearSessionViewOverride = false } = {}) {
    const prevTabId = getTabId(state.tab, state);
    if (clearSessionViewOverride && state.sessionUiOverrides?.viewMode) {
      state.sessionUiOverrides = { ...state.sessionUiOverrides, viewMode: null };
    }
    state.config = nextConfig;
    state.effectiveUi = resolveEffectiveUi(state.config, state.sessionUiOverrides);

    if (state.tempRevealedTab && state.effectiveUi.visibleTabIds.includes(state.tempRevealedTab)) {
      state.tempRevealedTab = null;
    }

    const vis = getVisibleTabs(state);
    const nextIdx = vis.findIndex((t) => t.id === prevTabId);
    state.tab = nextIdx >= 0 ? nextIdx : 0;
    if (nextIdx < 0) {
      state.tempRevealedTab = null;
      state.detailPopup = null;
    }
    state.inspectorScroll = 0;

    if (state.settingsModal) {
      state.settingsModal.sessionOverrides = { ...state.sessionUiOverrides };
    }
    updateSpinnerLifecycle();
  }

  function updateSpinnerLifecycle() {
    const reduced = Boolean(getEffectiveUi(state).reducedMotion);
    const needsSpin = !reduced && (state.loading || state.busy || Boolean(state.modal?.running));
    if (needsSpin && !spinTimer) {
      spinTimer = setInterval(() => {
        state.spinIdx = (state.spinIdx + 1) % SPINNER_FRAMES.length;
        render();
      }, 120);
    } else if (!needsSpin && spinTimer) {
      clearInterval(spinTimer);
      spinTimer = null;
    }
  }

  function syncTerminalOsc() {
    if ((!oscTitleEnabled && !oscProgressEnabled) || exited) return;
    let out = '';
    if (oscTitleEnabled) {
      const nextTitle = formatOscTitle(buildTerminalTabTitle(state));
      if (nextTitle !== lastOscTitle) {
        out += nextTitle;
        lastOscTitle = nextTitle;
      }
    }
    if (oscProgressEnabled) {
      const rawProg = buildTerminalProgressSequence(state);
      const nextProg =
        rawProg === ''
          ? lastOscProgress && lastOscProgress !== OSC_PROGRESS_CLEAR
            ? OSC_PROGRESS_CLEAR
            : lastOscProgress
          : rawProg;
      if (nextProg !== lastOscProgress) {
        out += nextProg;
        lastOscProgress = nextProg;
      }
    }
    if (out) {
      stdout.write(out);
    }
  }

  function render(renderOpts = {}) {
    if (exited || tuiSuspended) return;
    for (const t of ALL_TABS) syncSelection(t.id);
    updateSpinnerLifecycle();
    const cols = stdout.columns || 110;
    const rows = stdout.rows || 30;
    lastCols = cols;
    lastRows = rows;
    const nextHitMap = {};
    const frame = renderFrame(state, cols, rows, nextHitMap);
    lastHitMap = nextHitMap;
    const forceFullRedraw = Boolean(renderOpts && typeof renderOpts === 'object' && renderOpts.fullRedraw === true);
    const diffRes = buildFrameDiffPayload(prevFrameState, frame, cols, rows, { fullRedraw: forceFullRedraw });
    prevFrameState = diffRes.nextState;
    // Atomic synchronized output to eliminate flicker in Windows Terminal
    if (diffRes.output) {
      stdout.write(diffRes.output);
    }
    syncTerminalOsc();
  }

  function onResize() {
    resetFrameBuffer();
    render({ fullRedraw: true });
  }

  function recomputeDoctorDiagnostics() {
    state.doctorDiagnostics = runDoctorDiagnostics({
      harnesses: state.harnesses,
      artifacts: state.artifacts,
      ecosystem: state.ecosystem,
      desktopInfo: state.desktopInfo,
      detectDesktopApps: state.detectDesktopApps,
    });
  }

  function scheduleBackgroundHydration(reqId) {
    cancelBackgroundHydration();
    const bgReqId = bgHydrationTracker.next();
    const controller = new AbortController();
    bgHydrationController = controller;
    const { signal } = controller;
    const desktopGen = desktopToggleTracker.next();
    const bgErrors = [];

    const isStillValid = () =>
      !exited && !signal.aborted && bgHydrationTracker.isCurrent(bgReqId) && refreshTracker.isCurrent(reqId);

    const recordBgError = (label, err) => {
      if (!isStillValid()) return;
      bgErrors.push(`${label}: ${err?.message || err}`);
    };

    const promise = (async () => {
      // Yield past Frame 1 so initial render and pending keypresses execute before heavy scans start.
      await yieldToEventLoop(signal);
      if (!isStillValid()) return { errors: bgErrors };

      const desktopTask = state.detectDesktopApps
        ? Promise.resolve()
            .then(() => scanDesktopApps({ signal }))
            .then((desktopInfo) => {
              if (!isStillValid() || !desktopToggleTracker.isCurrent(desktopGen) || !state.detectDesktopApps) return;
              if (desktopInfo) {
                state.desktopInfo = desktopInfo;
                attachDesktopApps(state.harnesses, state.desktopInfo);
                if (state.processInfo) {
                  attachProcessInfo(state.harnesses, state.desktopInfo, state.processInfo);
                }
                recomputeDoctorDiagnostics();
                rebuildDiscoverCatalog();
                render();
              }
            })
            .catch((err) => recordBgError('Desktop scan', err))
        : Promise.resolve().then(() => {
            if (!isStillValid() || !desktopToggleTracker.isCurrent(desktopGen)) return;
            state.desktopInfo = { apps: [], installed: [], appxAvailable: false };
            attachDesktopApps(state.harnesses, null);
          });

      const processTask = Promise.resolve()
        .then(() => scanRunningProcesses({ signal }))
        .then((processInfo) => {
          if (!isStillValid()) return;
          if (processInfo) {
            state.processInfo = processInfo;
            attachProcessInfo(state.harnesses, state.detectDesktopApps ? state.desktopInfo : null, state.processInfo);
            render();
          }
        })
        .catch((err) => recordBgError('Process scan', err));

      // Offload ecosystem scan off the main event loop and wire AbortSignal so exit/superseding refreshes cancel cleanly.
      const ecosystemTask = Promise.resolve()
        .then(() => {
          if (!isStillValid()) return null;
          return runEcosystemScan({ signal });
        })
        .then((eco) => {
          if (!isStillValid() || !eco) return;
          state.ecosystem = eco;
          recomputeDoctorDiagnostics();
          rebuildDiscoverCatalog();
          render();
        })
        .catch((err) => recordBgError('Ecosystem scan', err));

      await Promise.all([desktopTask, processTask, ecosystemTask]);
      if (bgErrors.length > 0 && isStillValid()) {
        setNotice('warn', `Background refresh partial error (${bgErrors.join('; ')})`);
        render();
      }
      return { errors: bgErrors };
    })()
      .catch((err) => {
        recordBgError('Background hydration', err);
        return { errors: bgErrors };
      })
      .finally(() => {
        if (bgHydrationController === controller) {
          bgHydrationController = null;
        }
      });

    bgHydrationPromise = promise;
    return promise;
  }

  async function refreshAll(forceOnline = false, refreshOpts = {}) {
    const deferBackgroundScans = Boolean(refreshOpts && typeof refreshOpts === 'object' && refreshOpts.deferBackgroundScans);
    const reqId = refreshTracker.next();
    const catalogGen = catalogTracker.next();
    cancelRefreshAbort();
    cancelBackgroundHydration();
    const refreshCtrl = new AbortController();
    refreshAbortController = refreshCtrl;
    const { signal } = refreshCtrl;
    state.catalogGen = catalogGen;
    state.loading = state.harnesses.length === 0;
    beginBusy(forceOnline ? 'Refreshing online versions…' : 'Scanning harnesses…');
    render();

    try {
      if (!forceOnline && state.harnesses.length === 0) {
        const fast = await scanHostHarnessesFast().catch(() => null);
        if (exited || signal.aborted || !refreshTracker.isCurrent(reqId)) return;
        if (fast && Array.isArray(fast.harnesses)) {
          state.harnesses = fast.harnesses;
          state.artifacts = Array.isArray(fast.artifacts) ? fast.artifacts : [];
          state.loading = false;
          recomputeDoctorDiagnostics();
          rebuildDiscoverCatalog();
          state.statusMessage = 'Refreshing versions…';
          render();
        }
      }

      // Hydrate desktop apps, running processes, and full ecosystem asynchronously past Frame 1
      // so initial interactivity and keypress handling are never blocked.
      const bgPromise = scheduleBackgroundHydration(reqId);

      const [{ harnesses, artifacts }, wslInfo, utilities] = await Promise.all([
        scanHostHarnesses(),
        listWslDistros(),
        scanInstalledUtilitiesAsync({
          registry: state.latestRemoteRegistry || undefined,
          probeVersions: true,
          signal,
        }),
      ]);
      if (exited || signal.aborted || !refreshTracker.isCurrent(reqId)) return;

      if (state.detectDesktopApps && state.desktopInfo) {
        attachDesktopApps(harnesses, state.desktopInfo);
      } else {
        attachDesktopApps(harnesses, null);
      }
      if (state.processInfo) {
        attachProcessInfo(harnesses, state.detectDesktopApps ? state.desktopInfo : null, state.processInfo);
      }
      attachDiskFootprints(harnesses);
      state.harnesses = harnesses;
      state.artifacts = artifacts;
      state.wslInfo = wslInfo;
      if (!state.detectDesktopApps) {
        state.desktopInfo = { apps: [], installed: [], appxAvailable: false };
      }
      state.utilities = utilities;
      recomputeDoctorDiagnostics();
      // Always rebuild Discover from (latestRemoteRegistry, latest host inventory) when a fresh host scan commits
      rebuildDiscoverCatalog();
      state.loading = false;
      state.statusMessage = 'Checking latest versions…';
      render();

      const activeCfg = loadConfig();
      const shouldRefreshCatalog = catalogTracker.isCurrent(catalogGen);
      let regRes = null;
      let regError = null;
      await Promise.all([
        checkLatestVersions(state.harnesses, { force: forceOnline }),
        checkUtilityLatestVersions(state.utilities, { force: forceOnline }),
        checkSelfUpdate({ force: forceOnline }).then((su) => {
          if (!exited && refreshTracker.isCurrent(reqId)) state.selfUpdate = su;
        }),
        shouldRefreshCatalog
          ? refreshRemoteRegistry({ force: forceOnline, registryUrl: activeCfg.registryUrl || undefined })
              .then((r) => {
                regRes = r;
              })
              .catch((err) => {
                regError = err;
              })
          : Promise.resolve(),
      ]);
      if (exited || signal.aborted || !refreshTracker.isCurrent(reqId)) return;
      if (shouldRefreshCatalog && catalogTracker.isCurrent(catalogGen)) {
        if (regRes?.registry) {
          state.latestRemoteRegistry = regRes.registry;
          if (regRes.ok && !regRes.cached) {
            const refreshedUtils = await scanInstalledUtilitiesAsync({
              registry: regRes.registry,
              installedHarnesses: state.harnesses,
              probeVersions: true,
              signal,
            });
            if (exited || signal.aborted || !refreshTracker.isCurrent(reqId) || !catalogTracker.isCurrent(catalogGen)) return;
            await checkUtilityLatestVersions(refreshedUtils, { force: forceOnline });
            if (exited || signal.aborted || !refreshTracker.isCurrent(reqId) || !catalogTracker.isCurrent(catalogGen)) return;
            state.utilities = refreshedUtils;
          }
        }
        rebuildDiscoverCatalog();
      }

      // Auto-scan only WSL distros that are ALREADY running (never auto-wake stopped distros).
      // When forceOnline is true (e.g. manual [r] or after closing a WSL update modal), rescan running distros too.
      for (const d of state.wslInfo.distros || []) {
        const existing = state.wslScans.get(d.name);
        if (d.state === 'Running' && (forceOnline || !existing || existing.cached)) {
          const res = await scanWslDistro(d.name);
          if (exited || signal.aborted || !refreshTracker.isCurrent(reqId)) return;
          state.wslScans.set(d.name, res);
        }
      }

      let bgRes = null;
      if (!deferBackgroundScans) {
        bgRes = await bgPromise;
        if (exited || signal.aborted || !refreshTracker.isCurrent(reqId)) return;
      }

      if (forceOnline && !exited && refreshTracker.isCurrent(reqId)) {
        const catalogCurrent = catalogTracker.isCurrent(catalogGen);
        const summary = summarizeManualRefreshNotice({
          regRes: catalogCurrent ? regRes : null,
          regError: catalogCurrent ? regError : null,
          catalogSuperseded: !catalogCurrent,
          harnesses: state.harnesses,
        });
        if (bgRes?.errors?.length) {
          setNotice('warn', `${summary.text} (${bgRes.errors.join('; ')})`);
        } else {
          setNotice(summary.level, summary.text);
        }
      }
    } catch (err) {
      if (!exited && refreshTracker.isCurrent(reqId)) {
        state.loading = false;
        setNotice('error', `Refresh failed: ${err?.message || err}`);
      }
    } finally {
      if (refreshAbortController === refreshCtrl) {
        refreshAbortController = null;
      }
      if (refreshTracker.isCurrent(reqId)) {
        state.loading = false;
      }
      endBusy(refreshTracker.isCurrent(reqId));
      render();
    }
  }

  async function refreshDiscoverCatalog(force = true) {
    const catalogGen = catalogTracker.next();
    state.catalogGen = catalogGen;
    beginBusy('Refreshing Discover catalog…');
    render();
    try {
      const activeCfg = loadConfig();
      const regRes = await refreshRemoteRegistry({
        force,
        registryUrl: activeCfg.registryUrl || undefined,
      });
      if (!catalogTracker.isCurrent(catalogGen)) return;
      if (regRes?.registry) {
        state.latestRemoteRegistry = regRes.registry;
      }
      rebuildDiscoverCatalog();
      if (regRes?.source === 'remote' || regRes?.fetched) {
        setNotice('ok', 'Discover catalog refreshed from remote registry');
      } else if (regRes?.error) {
        setNotice('warn', `Discover refresh fell back to local catalog (${redactUrlsInNoticeText(regRes.error)})`);
      } else {
        setNotice('info', 'Discover catalog is up to date');
      }
    } catch (err) {
      if (catalogTracker.isCurrent(catalogGen)) {
        setNotice('error', `Discover catalog refresh failed: ${err?.message || err}`);
      }
    } finally {
      endBusy(catalogTracker.isCurrent(catalogGen));
      render();
    }
  }

  async function runInModal(title, fn, modalOpts = {}) {
    const controller = new AbortController();
    const now = Date.now();
    state.modal = {
      title,
      commandLabel: modalOpts.commandLabel || null,
      lines: [],
      running: true,
      done: false,
      ok: false,
      cancelled: false,
      exitCode: null,
      allowRestart: Boolean(modalOpts.allowRestart),
      startedAt: now,
      lastOutputAt: now,
      finalElapsed: null,
      follow: true,
      scrollOffset: 0,
      controller,
    };
    render();

    const onLine = (line, isErr, meta = {}) => {
      if (!state.modal) return;
      const clean = sanitizeText(line);
      const isWarnStderr = isErr && /^(?:npm\s+warn|warn(?:ing)?[:\s])/i.test(clean.trim());
      const styled = isWarnStderr ? theme.warn(clean) : isErr ? theme.err(clean) : theme.text(clean);
      state.modal.lastOutputAt = Date.now();
      if (meta.replace && state.modal.lines.length > 0) {
        state.modal.lines[state.modal.lines.length - 1] = styled;
      } else {
        state.modal.lines.push(styled);
        if (state.modal.lines.length > 600) {
          state.modal.lines.shift();
          state.modal.truncatedHead = true;
        }
      }
      render();
    };

    try {
      const res = await fn(onLine, controller.signal);
      if (!state.modal) return;
      state.modal.running = false;
      state.modal.done = true;
      state.modal.cancelled = Boolean(res?.cancelled || controller.signal.aborted);
      state.modal.ok = Boolean(res?.ok) && !state.modal.cancelled;
      state.modal.signal = res?.signal || null;
      state.modal.exitCode = Number.isInteger(res?.code)
        ? res.code
        : Number.isInteger(res?.exitCode)
          ? res.exitCode
          : null;
      state.modal.finalElapsed = ((Date.now() - state.modal.startedAt) / 1000).toFixed(1);
    } catch (err) {
      if (state.modal) {
        onLine(`Error: ${err?.message || err}`, true);
        state.modal.running = false;
        state.modal.done = true;
        state.modal.cancelled = Boolean(controller.signal.aborted);
        state.modal.ok = false;
        state.modal.signal = null;
        state.modal.exitCode = null;
        state.modal.finalElapsed = ((Date.now() - state.modal.startedAt) / 1000).toFixed(1);
      }
    }
    render();
  }

  function buildModalBundle(m) {
    return buildTroubleshootingBundle({
      title: m?.title || 'Command Output',
      commandLabel: m?.commandLabel || null,
      ok: m?.running ? undefined : m?.ok,
      cancelled: Boolean(m?.cancelled),
      exitCode: Number.isInteger(m?.exitCode) ? m.exitCode : null,
      signal: m?.signal || null,
      truncatedHead: Boolean(m?.truncatedHead),
      lines: m?.lines || [],
      appVersion: state.appVersion,
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
    });
  }

  function buildTextModalBundle(tm) {
    return buildTroubleshootingBundle({
      title: tm?.title || 'Details',
      commandLabel: tm?.url || null,
      ok: typeof tm?.title === 'string' && tm.title.startsWith('Error') ? false : undefined,
      cancelled: false,
      exitCode: null,
      lines: tm?.lines || [],
      appVersion: state.appVersion,
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
    });
  }

  function formatSafeAgentName(agent) {
    return (
      sanitizeText(agent?.name || agent?.id || 'agent')
        .replace(/[\r\n]+/g, ' ')
        .trim() || 'agent'
    );
  }

  async function launchTroubleshootingAgent(agent, bundle, shortPrompt, { copied = false } = {}) {
    if (exited || tuiSuspended || !agent?.cmd) return;
    tuiSuspended = true;
    clearToastTimer();
    if (spinTimer) {
      clearInterval(spinTimer);
      spinTimer = null;
    }
    stdout.off?.('resize', onResize);
    resetFrameBuffer();
    try {
      if (stdin.isTTY && typeof stdin.setRawMode === 'function') stdin.setRawMode(false);
    } catch {}
    try {
      stdin.pause?.();
    } catch {}
    // Capture cooked POSIX termios before handoff as belt-and-suspenders alongside supervisor tcsetattr
    if (!IS_WIN && stdin.isTTY && stdin === process.stdin) {
      savedHandoffTermios = capturePosixTermios({ isTTY: true, isProcessStdin: true });
    }
    const safeAgentName = formatSafeAgentName(agent);
    const pasteKey = getPasteShortcutLabel(process.platform);
    const pasteAction =
      process.platform === 'darwin' || process.platform === 'win32' ? pasteKey : `${pasteKey} (or Ctrl+Shift+V)`;
    stdout.write(buildTerminalRestoreSequence({ oscTitleEnabled, oscProgressEnabled }));
    stdout.write(
      `\n[hm] Launching ${safeAgentName} for troubleshooting...\n` +
        (copied
          ? `[hm] Redacted diagnostic bundle copied to clipboard — review and press ${pasteAction} inside ${safeAgentName} to paste it.\n` +
            `[hm] Exit ${safeAgentName} to return to hm.\n\n`
          : `[hm] Clipboard unavailable — short prompt passed directly. Exit ${safeAgentName} to return to hm.\n\n`)
    );

    let spawnRes = null;
    try {
      const args = typeof agent.argsBuilder === 'function' ? agent.argsBuilder(shortPrompt) : [];
      const handoff = startInteractiveHandoff(agent, args, {
        isTTY: Boolean(stdin.isTTY),
        isProcessStdin: stdin === process.stdin,
        env: buildSafeHandoffEnv(process.env),
      });
      activeHandoff = handoff;
      spawnRes = await handoff.promise;
    } catch (err) {
      spawnRes = { error: err, status: null, signal: null };
    } finally {
      const handoffRelinquishedTty = Boolean(activeHandoff?.isTtyRelinquished?.());
      if (activeHandoff?.isActive?.()) {
        try {
          activeHandoff.terminate();
        } catch {}
      }
      activeHandoff = null;
      const stillBackgrounded =
        !exited &&
        !IS_WIN &&
        Boolean(stdin.isTTY) &&
        (handoffRelinquishedTty ||
          !isPosixForegroundTty({
            isTTY: Boolean(stdin.isTTY),
            isProcessStdin: stdin === process.stdin,
            failClosed: true,
          }));
      if (stillBackgrounded) {
        savedHandoffTermios = null;
        triggerExit(1, { skipTty: true });
      } else {
        tuiSuspended = false;
        restoreSavedPosixTermios();
        if (!exited) {
          lastOscTitle = '';
          lastOscProgress = '';
          enterAltScreen();
          stdout.on?.('resize', onResize);
          try {
            if (stdin.isTTY && typeof stdin.setRawMode === 'function') stdin.setRawMode(true);
          } catch {}
          try {
            stdin.resume?.();
          } catch {}
          updateSpinnerLifecycle();
        }
      }
    }

    if (!exited) {
      if (spawnRes?.error) {
        setNotice('error', `Failed to launch ${safeAgentName}: ${spawnRes.error.message}`);
      } else if (spawnRes?.signal) {
        setNotice('warn', `${safeAgentName} terminated by signal ${spawnRes.signal}`);
      } else if (typeof spawnRes?.status === 'number' && spawnRes.status !== 0) {
        setNotice('warn', `${safeAgentName} exited with code ${spawnRes.status}`);
      } else {
        setNotice(
          'info',
          copied
            ? `Returned from ${safeAgentName} (redacted output remains on clipboard)`
            : `Returned from ${safeAgentName}`
        );
      }
      render({ fullRedraw: true });
    }
  }

  function openTroubleshootAgentPicker(bundle, promptOpts = {}) {
    const agents = listTroubleshootingAgents(state.harnesses);
    const sourceModal = state.modal;
    const sourceTextModal = state.textModal;
    const openRedactedBundleModal = () => {
      state.textModal = {
        title: 'Redacted Troubleshooting Bundle',
        lines: String(bundle || '').split('\n'),
        scrollOffset: 0,
      };
      render();
    };

    copyTextToClipboard(bundle, {
      pendingMessage: 'Copying redacted bundle…',
      onResult: (copied) => {
        if (exited || tuiSuspended || state.modal !== sourceModal || state.textModal !== sourceTextModal) return;
        const pasteKey = getPasteShortcutLabel(process.platform);
        const isPosixTerminal = process.platform !== 'darwin' && process.platform !== 'win32';
        const pastePickerKeys = isPosixTerminal ? `${pasteKey}/Ctrl+Shift+V` : pasteKey;
        const shortPrompt = buildShortTroubleshootPrompt({
          ...promptOpts,
          clipboardCopied: copied,
          platform: process.platform,
        });
        if (agents.length === 0) {
          if (copied) {
            setNotice('info', `Copied redacted error output — review and press ${pastePickerKeys} to paste into your AI agent`);
          } else {
            openRedactedBundleModal();
            setNotice('warn', 'No installed AI agent found and clipboard is unavailable — showing redacted bundle');
          }
          return;
        }

        if (!copied) {
          const promptAgents = agents.filter((a) => !a.usesClipboardOnly);
          if (promptAgents.length === 0) {
            openRedactedBundleModal();
            setNotice('warn', 'Clipboard unavailable for paste-only agents — showing redacted bundle instead');
            return;
          }
          state.actionMenu = {
            title: 'Troubleshoot with Agent',
            subtitle: 'Clipboard unavailable — choose a prompt-capable agent or view redacted bundle',
            selected: 0,
            actions: [
              ...promptAgents.map((agent) => ({
                label: formatSafeAgentName(agent),
                hint: 'interactive · short prompt (no clipboard)',
                run: () => launchTroubleshootingAgent(agent, bundle, shortPrompt, { copied: false }),
              })),
              {
                label: 'View redacted bundle',
                hint: 'copy manually from modal',
                run: openRedactedBundleModal,
              },
            ],
          };
          render();
          return;
        }

        state.actionMenu = {
          title: 'Troubleshoot with Agent',
          subtitle: isPosixTerminal
            ? `Pick an agent, then review & paste (${pastePickerKeys}) in it`
            : `Pick an agent, then review & press ${pasteKey} inside it to paste`,
          selected: 0,
          actions: agents.map((agent) => ({
            label: formatSafeAgentName(agent),
            hint: agent.usesClipboardOnly
              ? `interactive · ${pastePickerKeys} paste`
              : `prompt + ${pastePickerKeys} paste`,
            run: () => launchTroubleshootingAgent(agent, bundle, shortPrompt, { copied: true }),
          })),
        };
        render();
      },
    });
  }

  function openDedupePicker(harness) {
    if (!harness || !harness.duplicates?.length) {
      state.statusMessage = harness ? `${harness.name} has no duplicate installs` : 'No harness selected';
      render();
      return;
    }
    const copies = [
      {
        role: 'ACTIVE',
        source: harness.source,
        version: harness.installedVersion,
        path: harness.activePath,
        sizeBytes: harness.sizeBytes,
        removeAction: harness.removeAction,
      },
      ...harness.duplicates.map((d) => ({
        role: 'DUPLICATE',
        source: d.source,
        version: d.version || 'unknown',
        path: d.path,
        sizeBytes: d.sizeBytes,
        removeAction: d.removeAction,
      })),
    ];
    state.picker = { harness, copies, selected: 0 };
    render();
  }

  async function openReleaseNotesModal(harness) {
    if (!harness) return;
    const reqId = releaseNotesTracker.next();
    pendingReleaseNotesReqId = reqId;
    beginBusy(`Fetching release notes for ${harness.name}…`);
    render();
    try {
      const notes = await fetchReleaseNotes(harness);
      if (!releaseNotesTracker.isCurrent(reqId) || pendingReleaseNotesReqId !== reqId) return;
      const headerLines = [
        `Source:    ${notes.source}`,
        `Version:   ${notes.version}${notes.publishedAt ? `  (published ${notes.publishedAt})` : ''}`,
        notes.url ? `URL:       ${notes.url}` : '',
        '',
      ].filter((l, i) => l !== '' || i === 3);
      state.textModal = {
        title: `Release Notes · ${harness.name}`,
        subtitle: notes.version || '',
        url: notes.url || null,
        scrollOffset: 0,
        lines: [...headerLines, ...String(notes.body || '').split(/\r?\n/)],
      };
    } catch (err) {
      if (releaseNotesTracker.isCurrent(reqId) && pendingReleaseNotesReqId === reqId) {
        setNotice('error', `Failed to fetch release notes for ${harness.name}: ${err?.message || err}`);
      }
    } finally {
      if (pendingReleaseNotesReqId === reqId) pendingReleaseNotesReqId = 0;
      endBusy(releaseNotesTracker.isCurrent(reqId));
      render();
    }
  }

  function openSessionsMenu(harness) {
    const sessions = scanRecentSessions(9, harness?.id || null);
    if (sessions.length === 0) {
      state.statusMessage = `No recent local sessions found for ${harness?.name || 'harnesses'}`;
      render();
      return;
    }
    state.actionMenu = {
      title: `Recent Sessions · ${harness?.name || 'All'}`,
      subtitle: 'Select a session to resume in a new terminal tab',
      selected: 0,
      actions: sessions.map((s) => ({
        label: s.title,
        hint: `${formatRelativeAge(s.mtimeMs)} · ${s.resumeLabel.slice(0, 26)}`,
        run: () => {
          const res = openSessionInTerminal(s);
          state.statusMessage = res.ok ? `Opened session (${s.resumeLabel})` : `Failed: ${res.error}`;
          render();
        },
      })),
    };
    render();
  }

  function showErrorDetails(title, errors, extraHint = null) {
    const lines = [];
    for (const e of errors || []) {
      lines.push(`File:  ${e.path || 'unknown'}`);
      lines.push(`Error: ${e.error || String(e)}`);
      lines.push('');
    }
    if (extraHint) lines.push(extraHint);
    const firstErr = errors?.[0]?.error || 'Operation failed';
    setNotice('error', `${title}: ${firstErr}`);
    state.textModal = {
      title: `Error · ${title}`,
      subtitle: `${(errors || []).length} error(s)`,
      url: null,
      scrollOffset: 0,
      lines,
    };
  }

  function inspectMultiCopyEntries(item) {
    if (!item || typeof item !== 'object') return { copies: [], rejected: [] };
    // Never diff raw structured config files backing hooks/plugins (must stay behind allowlisted preview)
    if (item.kind === 'hook') return { copies: [], rejected: [] };
    const src = item.skill || item.rule || item;
    if (Array.isArray(src?.copyHashes) && src.copyHashes.length >= 2) {
      const valid = [];
      const rejected = [];
      for (let idx = 0; idx < src.copyHashes.length; idx++) {
        const entry = src.copyHashes[idx];
        const safe = resolveSafeDiffReadPath(entry?.path, entry?.realPath);
        if (safe.ok) {
          valid.push({ entry, readPath: safe.readPath, identity: safe.identity, origIdx: idx });
        } else {
          rejected.push({ path: entry?.path || 'file', error: safe.error || 'path rejected', origIdx: idx });
        }
      }
      const copies =
        valid.length >= 2
          ? valid.map(({ entry, readPath, identity }, idx) => ({
              path: entry.path,
              readPath,
              identity,
              scope: entry.scope || null,
              label: entry.scope
                ? `${entry.scope} (${path.basename(entry.path)})`
                : `${idx === 0 ? 'Primary' : `Copy ${idx + 1}`} (${path.basename(path.dirname(entry.path))}/${path.basename(entry.path)})`,
            }))
          : [];
      return { copies, rejected };
    }
    const rawPaths = Array.isArray(src?.paths) ? src.paths : [];
    if (rawPaths.length < 2) return { copies: [], rejected: [] };
    const scopes = Array.isArray(src?.scopes) ? src.scopes : [];
    const validPaths = [];
    const rejected = [];
    for (let idx = 0; idx < rawPaths.length; idx++) {
      const p = rawPaths[idx];
      const safe = resolveSafeDiffReadPath(p, null);
      if (safe.ok) {
        validPaths.push({ path: p, readPath: safe.readPath, identity: safe.identity, scope: scopes[idx] || null });
      } else {
        rejected.push({ path: p || 'file', error: safe.error || 'path rejected', origIdx: idx });
      }
    }
    const copies =
      validPaths.length >= 2
        ? validPaths.map((entry, idx) => ({
            path: entry.path,
            readPath: entry.readPath,
            identity: entry.identity,
            scope: entry.scope,
            label: entry.scope
              ? `${entry.scope} (${path.basename(entry.path)})`
              : `${idx === 0 ? 'Primary' : `Copy ${idx + 1}`} (${path.basename(path.dirname(entry.path))}/${path.basename(entry.path)})`,
          }))
        : [];
    return { copies, rejected };
  }

  function getMultiCopyEntries(item) {
    return inspectMultiCopyEntries(item).copies;
  }

  function summarizeCompanionDiff(leftFile, rightFile) {
    try {
      const leftDir = path.dirname(leftFile);
      const rightDir = path.dirname(rightFile);
      if (!leftDir || !rightDir || normalizeFsPath(leftDir) === normalizeFsPath(rightDir)) return null;
      const listCompanion = (dir) => {
        const names = new Set();
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        for (const ent of entries) {
          if (ent.name === 'SKILL.md' || ent.name.startsWith('.')) continue;
          names.add(ent.isDirectory() ? `${ent.name}/` : ent.name);
        }
        return names;
      };
      const leftSet = listCompanion(leftDir);
      const rightSet = listCompanion(rightDir);
      const onlyLeft = [...leftSet].filter((n) => !rightSet.has(n));
      const onlyRight = [...rightSet].filter((n) => !leftSet.has(n));
      if (onlyLeft.length === 0 && onlyRight.length === 0) return null;
      const parts = [];
      if (onlyLeft.length > 0) parts.push(`only in left: ${onlyLeft.slice(0, 4).join(', ')}`);
      if (onlyRight.length > 0) parts.push(`only in right: ${onlyRight.slice(0, 4).join(', ')}`);
      return parts.join(' · ');
    } catch {
      return null;
    }
  }

  function buildDiffModalForItem(
    item,
    pairIndex = 0,
    prevMode = 'side-by-side',
    prevChangesOnly = true,
    preInspected = null
  ) {
    const { copies, rejected } = preInspected || inspectMultiCopyEntries(item);
    if (copies.length < 2) return null;
    const rejectedSummary =
      rejected.length > 0 ? rejected.map((r) => `${path.basename(r.path)} (${r.error})`).join(', ') : null;
    const isSkill = item?.kind === 'skill' || item?.itemKind === 'skill';
    const verInfo = isSkill ? resolveSkillCopyVersionInfo(item) : null;
    const versionByPath = new Map();
    if (verInfo) {
      for (const cp of verInfo.copies) {
        if (cp.path && cp.version) {
          versionByPath.set(normalizeFsPath(cp.path), cp.version);
        }
      }
    }
    const formatCopyDiffLabel = (cp, ver) => {
      if (!ver) return cp.label;
      const verTag = formatSkillVersionTag(ver);
      if (cp.scope) {
        return `${sanitizeText(cp.scope)} (${verTag} · ${sanitizeText(path.basename(cp.path))})`;
      }
      return `${cp.label} (${verTag})`;
    };
    const enrichedCopies = copies.map((cp) => {
      const ver = versionByPath.get(normalizeFsPath(cp.path)) || null;
      return {
        ...cp,
        version: ver,
        label: formatCopyDiffLabel(cp, ver),
      };
    });
    const pairs = [];
    for (let i = 1; i < enrichedCopies.length; i++) {
      pairs.push({
        leftPath: enrichedCopies[0].path,
        rightPath: enrichedCopies[i].path,
        leftReadPath: enrichedCopies[0].readPath || enrichedCopies[0].path,
        rightReadPath: enrichedCopies[i].readPath || enrichedCopies[i].path,
        leftIdentity: enrichedCopies[0].identity || null,
        rightIdentity: enrichedCopies[i].identity || null,
        leftLabel: enrichedCopies[0].label,
        rightLabel: enrichedCopies[i].label,
        leftVersion: enrichedCopies[0].version,
        rightVersion: enrichedCopies[i].version,
        leftScope: enrichedCopies[0].scope,
        rightScope: enrichedCopies[i].scope,
      });
    }
    const clampedIdx = Math.max(0, Math.min(pairIndex, pairs.length - 1));
    const activePair = pairs[clampedIdx];
    const diffResult = compareFilesRedacted(activePair.leftReadPath, activePair.rightReadPath, {
      leftDisplayPath: activePair.leftPath,
      rightDisplayPath: activePair.rightPath,
      leftIdentity: activePair.leftIdentity,
      rightIdentity: activePair.rightIdentity,
      redactFn: (text) => redactSensitiveOutput(redactSecretsText(text)),
    });
    const companionSummary = isSkill
      ? summarizeCompanionDiff(activePair.leftPath, activePair.rightPath)
      : null;

    let versionMismatchDetail = null;
    if (verInfo?.versionMismatch) {
      const leftKey = normalizeSkillVersionKey(activePair.leftVersion);
      const rightKey = normalizeSkillVersionKey(activePair.rightVersion);
      if (leftKey && rightKey && leftKey !== rightKey) {
        const leftPart = activePair.leftScope
          ? `${formatSkillVersionTag(activePair.leftVersion)} (${sanitizeText(activePair.leftScope)})`
          : formatSkillVersionTag(activePair.leftVersion);
        const rightPart = activePair.rightScope
          ? `${formatSkillVersionTag(activePair.rightVersion)} (${sanitizeText(activePair.rightScope)})`
          : formatSkillVersionTag(activePair.rightVersion);
        versionMismatchDetail = `Version mismatch: ${leftPart} vs ${rightPart}`;
      } else if (verInfo.scopedSummary) {
        versionMismatchDetail = `Version mismatch: ${verInfo.scopedSummary}`;
      } else {
        versionMismatchDetail = 'Version mismatch across skill copies';
      }
    }
    const warnGlyph = getIconMode() === 'ascii' ? '!' : '⚠';
    const versionMismatchBanner = versionMismatchDetail ? `${warnGlyph} ${versionMismatchDetail}` : null;
    const canOpenDoctor = isSkill && hasSkillDoctorDiagnostic(state, item);

    const totalLocations = enrichedCopies.length + rejected.length;
    const rejectedBannerNote = rejectedSummary ? `Uncompared copy: ${rejectedSummary}` : null;
    const combinedBanner =
      versionMismatchDetail && rejectedBannerNote
        ? `${versionMismatchDetail} · ${rejectedBannerNote}`
        : versionMismatchDetail || rejectedBannerNote || null;

    return {
      title: `Diff · ${sanitizeText(item.name || path.basename(activePair.leftPath))}`,
      subtitle: `${item.kind || 'file'} · ${totalLocations} locations${rejected.length > 0 ? ` (${rejected.length} unreadable)` : ''}${verInfo?.versionMismatch ? ' · version mismatch' : ''}`,
      item,
      copies: enrichedCopies,
      rejected,
      pairs,
      pairIndex: clampedIdx,
      leftLabel: activePair.leftLabel,
      rightLabel: activePair.rightLabel,
      diffResult,
      companionSummary,
      versionMismatch: Boolean(verInfo?.versionMismatch),
      versionMismatchDetail,
      versionMismatchBanner,
      banner: combinedBanner,
      canOpenDoctor,
      showDoctorAction: canOpenDoctor,
      mode: prevMode,
      changesOnly: prevChangesOnly,
      scrollOffset: 0,
    };
  }

  function buildInstalledEcoPreviewItem(item) {
    return {
      kind: item.itemKind === 'mcp' && item.mcpGroup ? 'mcp-group' : item.itemKind,
      name: item.name,
      path:
        item.activePath ||
        item.lsp?.configPath ||
        item.mcp?.configPath ||
        item.mcpGroup?.entries?.[0]?.configPath ||
        null,
      skill: item.skill,
      lsp: item.lsp,
      mcp: item.mcp,
      mcpGroup: item.mcpGroup,
      duplicateStatus: item.duplicateStatus,
      copyHashes: item.copyHashes,
      paths: item.paths,
      scopes: item.scopes,
      versionMismatch: item.versionMismatch,
      copyVersions: item.copyVersions,
    };
  }

  function openSkillInDoctor(item) {
    const skillName = sanitizeText(item?.skill?.name || item?.name || '').trim();
    const baseDoctorState = {
      ...state,
      filter: '',
      filtering: false,
    };
    let targetDoctorFilter = 'ecosystem';
    let list = getListForTab(
      { ...baseDoctorState, tabFilter: { ...state.tabFilter, doctor: 'ecosystem' } },
      'doctor'
    );
    let matchIdx = findMatchingSkillDoctorDiagIndex(list, item);
    if (matchIdx < 0) {
      targetDoctorFilter = 'all';
      list = getListForTab(
        { ...baseDoctorState, tabFilter: { ...state.tabFilter, doctor: 'all' } },
        'doctor'
      );
      matchIdx = findMatchingSkillDoctorDiagIndex(list, item);
    }

    if (matchIdx < 0 || !list[matchIdx]) {
      const msg = skillName
        ? `No Doctor diagnostic for skill "${skillName}"`
        : 'No Doctor diagnostic for this skill';
      state.statusMessage = msg;
      setNotice('info', msg);
      render();
      return;
    }

    state.diffModal = null;
    state.textModal = null;
    state.actionMenu = null;
    state.detailPopup = null;
    state.filter = '';
    state.filtering = false;
    state.inspectorScroll = 0;

    const effective = getEffectiveUi(state);
    if (effective.visibleTabIds.includes('doctor')) {
      if (state.tempRevealedTab && state.tempRevealedTab !== 'doctor') {
        state.tempRevealedTab = null;
      }
    } else {
      state.tempRevealedTab = 'doctor';
    }
    const visible = getVisibleTabs(state);
    const visIdx = visible.findIndex((t) => t.id === 'doctor');
    state.tab = visIdx >= 0 ? visIdx : 0;

    const doctorSlot = getCanonicalTabIndex('doctor');
    state.tabFilter.doctor = targetDoctorFilter;
    state.selected[doctorSlot] = matchIdx;
    state.selectedKey[doctorSlot] = itemKey('doctor', list[matchIdx]);
    state.statusMessage = skillName ? `Doctor: inspecting ${skillName}` : 'Doctor: skill diagnostics';
    render();
  }

  function previewEcosystemItem(item) {
    try {
      const inspection = inspectMultiCopyEntries(item);
      const { copies, rejected } = inspection;
      const rejectedSummary =
        rejected.length > 0
          ? rejected.map((r) => `${path.basename(r.path)} (${r.error})`).join(', ')
          : null;
      if (copies.length > 1) {
        const dm = buildDiffModalForItem(item, 0, 'side-by-side', true, inspection);
        if (dm) {
          // Verify EVERY recorded copy before declaring all locations identical (never hide redacted-only diffs,
          // companion diffs, or copies that failed path validation / became dangling symlinks).
          let allPairsIdentical =
            dm.rejected.length === 0 &&
            Boolean(dm.diffResult?.identical) &&
            !dm.diffResult?.differsOnlyInRedacted &&
            !dm.companionSummary;
          if (allPairsIdentical && dm.pairs.length > 1) {
            for (let i = 1; i < dm.pairs.length; i++) {
              const pair = dm.pairs[i];
              const extraDiff = compareFilesRedacted(
                pair.leftReadPath || pair.leftPath,
                pair.rightReadPath || pair.rightPath,
                {
                  leftDisplayPath: pair.leftPath,
                  rightDisplayPath: pair.rightPath,
                  leftIdentity: pair.leftIdentity,
                  rightIdentity: pair.rightIdentity,
                  redactFn: (text) => redactSensitiveOutput(redactSecretsText(text)),
                }
              );
              const extraCompanion = item.kind === 'skill' ? summarizeCompanionDiff(pair.leftPath, pair.rightPath) : null;
              if (!extraDiff.identical || extraDiff.differsOnlyInRedacted || extraCompanion) {
                allPairsIdentical = false;
                break;
              }
            }
          }
          if (allPairsIdentical) {
            const preview = buildEcosystemPreview(item);
            if (preview?.ok) {
              const bannerHeading =
                item.kind === 'rule'
                  ? `Matching content across ${dm.copies.length} harness locations`
                  : `Matching ${path.basename(dm.copies[0].path)} across ${dm.copies.length} locations (check companion files before deduplicating)`;
              const banner = [
                bannerHeading,
                ...dm.copies.map((cp, idx) => `  ${idx + 1}. ${cp.label}: ${cp.path}`),
                '─'.repeat(60),
                '',
              ];
              state.textModal = {
                title: preview.title,
                subtitle: `identical (${dm.copies.length} copies)`,
                url: null,
                doctorItem:
                  item?.kind === 'skill' || item?.itemKind === 'skill' ? item : null,
                scrollOffset: 0,
                lines: [...banner, ...(preview.lines || [])],
              };
              render();
              return;
            }
          }
          if (rejectedSummary) {
            setNotice('warn', `Uncompared copy: ${rejectedSummary}`);
          }
          state.diffModal = dm;
          render();
          return;
        }
      }

      const primaryRejected = rejected.find((r) => r.origIdx === 0) || null;
      if (primaryRejected) {
        setNotice(
          'warn',
          `Cannot preview or diff ${path.basename(primaryRejected.path)}: ${primaryRejected.error || 'path rejected'}`
        );
        render();
        return;
      }

      const preview = buildEcosystemPreview(item);
      if (!preview?.ok) {
        const lvl = preview?.notice?.level || 'warn';
        const msg = preview?.notice?.text || `Unable to preview ${item?.name || 'item'}`;
        setNotice(lvl, msg);
        render();
        return;
      }
      const rejectedBanner =
        rejected.length > 0
          ? [
              `Warning: ${rejected.length} copy could not be compared:`,
              ...rejected.map((r) => `  • ${r.path}: ${r.error}`),
              '─'.repeat(60),
              '',
            ]
          : [];
      if (rejectedSummary) {
        setNotice('warn', `Skipped unreadable copy: ${rejectedSummary}`);
      }
      state.textModal = {
        title: preview.title,
        subtitle: rejected.length > 0 ? `${preview.subtitle || item?.kind || 'preview'} · unverified copy` : preview.subtitle || item?.kind || 'preview',
        url: null,
        scrollOffset: 0,
        lines: [...rejectedBanner, ...(preview.lines || [])],
      };
      render();
    } catch (err) {
      setNotice('error', `Could not read ${path.basename(item?.path || 'file')}: ${err.message}`);
      render();
    }
  }

  function previewDoctorMetadataModal(item) {
    const targetPath = item?.path || item?.duplicate?.path || item?.artifact?.path || item?.harness?.activePath || null;
    if (!targetPath) {
      setNotice('info', 'No previewable config file for this diagnostic item');
      render();
      return;
    }
    let fileType = 'Not found / inaccessible';
    let sizeStr = Number.isFinite(item?.sizeBytes) ? formatBytes(item.sizeBytes) : '—';
    let modifiedStr = '—';
    try {
      const lst = fs.lstatSync(targetPath);
      if (lst.isSymbolicLink()) {
        fileType = 'Symbolic link';
        try {
          const st = fs.statSync(targetPath);
          sizeStr = st.isFile() ? formatBytes(st.size) : '—';
          if (st.mtime) modifiedStr = st.mtime.toISOString();
        } catch {
          fileType = 'Broken symbolic link';
        }
      } else if (lst.isDirectory()) {
        fileType = 'Directory';
        if (lst.mtime) modifiedStr = lst.mtime.toISOString();
      } else if (lst.isFile()) {
        fileType = 'Regular file';
        sizeStr = formatBytes(lst.size);
        if (lst.mtime) modifiedStr = lst.mtime.toISOString();
      } else {
        fileType = 'Special file';
      }
    } catch (err) {
      fileType = `Unavailable (${err?.code || err?.message || 'stat failed'})`;
    }

    const lines = [
      `Path:     ${sanitizeText(targetPath)}`,
      `Kind:     ${sanitizeText(item?.kind || 'unknown')}`,
      `Type:     ${sanitizeText(fileType)}`,
      `Size:     ${sanitizeText(sizeStr)}`,
      `Modified: ${sanitizeText(modifiedStr)}`,
    ];
    if (item?.detail) {
      lines.push('', `Detail:   ${sanitizeText(item.detail)}`);
    }
    lines.push(
      '',
      'Note: Text preview is restricted to config/MCP/rule files; binary and runtime artifacts display metadata only.'
    );
    state.textModal = {
      title: `Metadata · ${sanitizeText(item?.title || path.basename(targetPath))}`,
      subtitle: `${sanitizeText(item?.kind || 'artifact')} · metadata only`,
      url: null,
      scrollOffset: 0,
      lines,
    };
    render();
  }

  function confirmFixArch(harness) {
    const act = harness?.fixArchAction;
    if (!act?.cmd) {
      state.statusMessage = act?.note || 'No automated architecture fix available';
      render();
      return;
    }
    state.confirm = {
      title: act.available ? `Fix arch · ${harness.name} (${harness.hostArch})` : `Check update · ${harness.name}`,
      lines: [
        `Installed: ${theme.warn(harness.arch)} on ${theme.ok(harness.hostArch)} host`,
        act.note ? `Note:      ${theme.subtle(act.note)}` : '',
        `Command:   ${theme.accent2(act.label)}`,
      ].filter(Boolean),
      onConfirm: async () => {
        await runInModal(`Fixing arch · ${harness.name}`, (onLine, signal) =>
          fixHarnessArch(harness, onLine, { signal })
        );
      },
    };
    render();
  }

  function confirmAddDirToPath(dir, label = 'Tool') {
    const cleanDir = resolveResolvablePathDir(dir, true);
    if (!cleanDir) {
      setNotice('warn', `Cannot add directory to PATH for ${label}: path is missing, relative, shared temp, UNC, or a filesystem root`);
      render();
      return;
    }
    let targetDir = cleanDir;
    if (!IS_WIN) {
      if (!isPosixPathSafeForUserPath(cleanDir)) {
        setNotice('warn', `Refused to add shared or world-writable directory to PATH for ${label}`);
        render();
        return;
      }
      try {
        targetDir = fs.realpathSync(cleanDir);
      } catch {
        setNotice('warn', `Cannot resolve directory to add to PATH for ${label}`);
        render();
        return;
      }
    }
    state.confirm = {
      title: `Add ${label} to User PATH`,
      lines: [
        `Target:    ${c.bold(theme.text(sanitizeText(label)))}`,
        `Directory: ${theme.accent2(sanitizeText(targetDir))}`,
        IS_WIN
          ? 'Note:      Updates Windows User PATH (open a new terminal to apply everywhere).'
          : 'Note:      Appends directory to your shell profile PATH (open a new terminal to apply).',
      ],
      onConfirm: async () => {
        if (!IS_WIN && !isPosixPathSafeForUserPath(targetDir)) {
          setNotice('warn', `Refused to add shared or world-writable directory to PATH for ${label}`);
          render();
          return;
        }
        await runInModal(`Adding ${label} to User PATH`, (onLine, signal) =>
          addDirToUserPath(targetDir, onLine, { signal })
        );
      },
    };
    render();
  }

  function confirmAddToPath(item) {
    if (!item) {
      state.statusMessage = '';
      render();
      return;
    }
    if (item.addToPathAction?.dir) {
      confirmAddDirToPath(item.addToPathAction.dir, item.name);
      return;
    }
    if (item.itemKind === 'lsp') {
      const l = item.lsp || {};
      const isBroken = Boolean(l.broken || l.status === 'broken' || l.status === 'missing');
      const isWsRel = Boolean(l.workspaceRelative || l.status === 'workspace-relative');
      const addDir = !isBroken && !isWsRel && !l.inPath ? resolveResolvablePathDir(l.path, false) : null;
      if (addDir) {
        confirmAddDirToPath(addDir, l.name || item.name);
        return;
      }
      if (isWsRel) {
        state.statusMessage = `${item.name} is workspace-relative (not managed via global PATH)`;
      } else if (isBroken) {
        state.statusMessage = `${item.name} binary is missing or broken (no folder to add to PATH)`;
      } else if (!l.inPath) {
        state.statusMessage = `${item.name} is off PATH, but its binary folder could not be resolved`;
      } else {
        state.statusMessage = `${item.name} is already on PATH`;
      }
      render();
      return;
    }
    if (item.itemKind === 'mcp' || item.itemKind === 'skill') {
      state.statusMessage = `${item.name} (${item.itemKind.toUpperCase()}) is not managed via PATH`;
      render();
      return;
    }
    if (item.inPath === false) {
      state.statusMessage = `${item.name} is off PATH, but no eligible folder is available to add to PATH`;
      render();
      return;
    }
    state.statusMessage = `${item.name} is already on PATH`;
    render();
  }

  function jumpToDiscoverForInstall(kind = 'all', query = '') {
    const validFilter = TAB_FILTERS.discover.some((f) => f.id === kind) ? kind : 'all';
    state.filter = query ? String(query).trim() : '';
    state.filtering = false;
    state.statusMessage = state.filter
      ? `Discover (${validFilter}) filtered for "${state.filter}"`
      : `Switched to Discover (${validFilter})`;
    switchToTab('discover', validFilter);
  }

  function getAllowedSkillRootSpecs() {
    const home = path.resolve(os.homedir());
    const specs = [
      { rootPath: path.join(home, '.agents', 'skills'), anchor: home },
      { rootPath: path.join(home, '.claude', 'skills'), anchor: home },
      { rootPath: path.join(home, '.gemini', 'antigravity', 'skills'), anchor: home },
      { rootPath: path.join(home, '.hermes', 'skills'), anchor: home },
    ];
    if (IS_WIN) {
      const localAppData = path.resolve(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'));
      const relToHome = path.relative(home, localAppData);
      const localUnderHome = Boolean(relToHome && !relToHome.startsWith('..') && !path.isAbsolute(relToHome));
      specs.push({
        rootPath: path.join(localAppData, 'hermes', 'skills'),
        anchor: localUnderHome ? home : localAppData,
      });
    }
    return specs.map((s) => ({
      ...s,
      rootNorm: normalizeFsPath(path.resolve(s.rootPath)),
    }));
  }

  function collectSkillCopyPaths(skillFilePath, item = null) {
    const resolvedTarget = path.resolve(skillFilePath);
    const resolvedTargetNorm = normalizeFsPath(resolvedTarget);
    const byNorm = new Map();
    const addCopy = (p) => {
      if (typeof p !== 'string' || !p.trim()) return;
      const abs = path.resolve(p.trim());
      const norm = normalizeFsPath(abs);
      if (!byNorm.has(norm)) byNorm.set(norm, abs);
    };

    addCopy(resolvedTarget);
    if (Array.isArray(item?.skill?.paths)) {
      for (const p of item.skill.paths) addCopy(p);
    }
    if (typeof item?.path === 'string') addCopy(item.path);

    const targetName = String(item?.skill?.name || item?.name || '').trim().toLowerCase();
    const targetId = String(item?.skill?.id || '').trim().toLowerCase();
    for (const sk of state.ecosystem?.skills || []) {
      if (!sk || typeof sk !== 'object') continue;
      const skPaths = Array.isArray(sk.paths) && sk.paths.length ? sk.paths : sk.path ? [sk.path] : [];
      const matchesPath = skPaths.some(
        (p) => typeof p === 'string' && normalizeFsPath(path.resolve(p)) === resolvedTargetNorm
      );
      const matchesRef = item?.skill && sk === item.skill;
      const matchesName = targetName && typeof sk.name === 'string' && sk.name.trim().toLowerCase() === targetName;
      const matchesId = targetId && typeof sk.id === 'string' && sk.id.trim().toLowerCase() === targetId;
      if (matchesRef || matchesPath || matchesName || matchesId) {
        for (const p of skPaths) addCopy(p);
      }
    }
    return [...byNorm.values()];
  }

  function validateSafeSkillDirRemoval(skillFilePath, item = null) {
    if (typeof skillFilePath !== 'string' || !skillFilePath.trim()) {
      return { ok: false, error: 'Missing skill path' };
    }
    const resolvedFile = path.resolve(skillFilePath);
    if (path.basename(resolvedFile).toLowerCase() !== 'skill.md') {
      return { ok: false, error: 'Target is not a SKILL.md entry' };
    }
    const skillDir = path.dirname(resolvedFile);
    const parentNorm = normalizeFsPath(path.dirname(skillDir));
    const matchedRoot = getAllowedSkillRootSpecs().find((spec) => spec.rootNorm === parentNorm);
    if (!matchedRoot) {
      return { ok: false, error: 'Refusing to remove directory outside known skill roots' };
    }

    // Resolve realpath for EVERY copy of this skill in state.ecosystem.skills before allowing duplicate deletion
    const allCopyPaths = collectSkillCopyPaths(resolvedFile, item);
    const isDuplicateSkill =
      allCopyPaths.length >= 2 || (Array.isArray(item?.skill?.scopes) && item.skill.scopes.length >= 2);
    if (isDuplicateSkill) {
      const distinctRealDirs = new Set();
      const distinctRealFiles = new Set();
      let targetRealDirNorm = null;
      let copiesSharingTargetRealDir = 0;
      const targetFileNorm = normalizeFsPath(resolvedFile);

      for (const copyPath of allCopyPaths) {
        try {
          const copyRealFile = normalizeFsPath(fs.realpathSync(copyPath));
          const copyRealDir = normalizeFsPath(fs.realpathSync(path.dirname(copyPath)));
          distinctRealFiles.add(copyRealFile);
          distinctRealDirs.add(copyRealDir);
          if (normalizeFsPath(copyPath) === targetFileNorm) {
            targetRealDirNorm = copyRealDir;
          }
        } catch {
          // Missing/broken copy does not count as an independent physical copy
        }
      }

      if (targetRealDirNorm) {
        for (const copyPath of allCopyPaths) {
          try {
            if (normalizeFsPath(fs.realpathSync(path.dirname(copyPath))) === targetRealDirNorm) {
              copiesSharingTargetRealDir += 1;
            }
          } catch {}
        }
      }

      if (distinctRealDirs.size < 2 || distinctRealFiles.size < 2 || copiesSharingTargetRealDir > 1) {
        return {
          ok: false,
          error: 'Cannot delete: both paths resolve to the same physical directory',
        };
      }
    }

    // Reject if skill dir, skill root dir, or ANY ancestor between $HOME and skillDir is a symlink/junction
    const ancestorCheck = verifyNoSymlinkedAncestors(matchedRoot.anchor, skillDir, 'skill');
    if (!ancestorCheck.ok) {
      return ancestorCheck;
    }

    let fileStat;
    try {
      fileStat = fs.lstatSync(resolvedFile);
    } catch (err) {
      return { ok: false, error: `Skill copy not found on disk (${err.code || err.message})` };
    }
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      return { ok: false, error: 'Refusing to remove symlinked SKILL.md' };
    }
    try {
      const actualRealFile = normalizeFsPath(fs.realpathSync(resolvedFile));
      const expectedRealFile = normalizeFsPath(path.join(ancestorCheck.realDir, path.basename(resolvedFile)));
      if (actualRealFile !== expectedRealFile) {
        return { ok: false, error: 'Refusing to remove symlinked SKILL.md' };
      }
    } catch (err) {
      return { ok: false, error: `Could not verify SKILL.md realpath (${err.code || err.message})` };
    }

    return { ok: true, skillDir, skillFile: resolvedFile, realDir: ancestorCheck.realDir };
  }

  function confirmRemoveSkillCopy(skillFilePath, item) {
    const check = validateSafeSkillDirRemoval(skillFilePath, item);
    if (!check.ok) {
      setNotice('warn', check.error);
      render();
      return;
    }
    state.confirm = {
      title: `Remove skill copy · ${item?.name || path.basename(check.skillDir)}`,
      selected: 1, // Safe default: Cancel
      lines: [
        `Skill:  ${c.bold(theme.text(sanitizeText(item?.name || path.basename(check.skillDir))))}`,
        `Folder: ${theme.warn(sanitizeText(check.skillDir))}`,
        'Effect: Permanently deletes this non-symlink skill copy folder.',
      ],
      onConfirm: async () => {
        const recheck = validateSafeSkillDirRemoval(skillFilePath, item);
        if (!recheck.ok) {
          setNotice('warn', recheck.error);
          render();
          return;
        }
        try {
          fs.rmSync(recheck.skillDir, { recursive: true, force: false });
          setNotice('ok', `Removed skill copy: ${path.basename(recheck.skillDir)}`);
        } catch (err) {
          showErrorDetails('Remove skill copy', [{ path: recheck.skillDir, error: err?.message || String(err) }]);
        }
        await refreshAll(false);
      },
    };
    render();
  }

  function fallbackIsTrustedStaleLockPath(harness, resolvedLockPath) {
    if (!harness || typeof harness !== 'object') return false;
    const base = path.basename(resolvedLockPath).toLowerCase();
    if (!base.endsWith('.lock') && !base.endsWith('.pid')) return false;

    const home = path.resolve(os.homedir());
    const localAppData = IS_WIN ? path.resolve(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')) : null;
    const allowedDirs = [];
    if (harness.id === 'hermes') {
      allowedDirs.push(path.join(home, '.hermes'));
      if (localAppData) allowedDirs.push(path.join(localAppData, 'hermes'));
    }
    if (Array.isArray(harness.cacheDirs)) {
      for (const d of harness.cacheDirs) {
        if (typeof d === 'string' && d.trim()) allowedDirs.push(d.trim());
      }
    }
    if (typeof harness.activeDir === 'string' && harness.activeDir.trim()) {
      allowedDirs.push(harness.activeDir.trim());
    }
    if (typeof harness.staleLockPath === 'string' && harness.staleLockPath.trim()) {
      if (normalizeFsPath(path.resolve(harness.staleLockPath.trim())) !== normalizeFsPath(resolvedLockPath)) {
        return false;
      }
    }

    const parentNorm = normalizeFsPath(path.dirname(resolvedLockPath));
    const inAllowed = allowedDirs.some((dir) => {
      const dirNorm = normalizeFsPath(path.resolve(dir));
      return parentNorm === dirNorm || parentNorm.startsWith(dirNorm + path.sep);
    });
    if (!inAllowed) return false;

    try {
      const realFile = normalizeFsPath(fs.realpathSync(resolvedLockPath));
      const realParent = normalizeFsPath(fs.realpathSync(path.dirname(resolvedLockPath)));
      if (realFile !== normalizeFsPath(path.join(realParent, path.basename(resolvedLockPath)))) {
        return false;
      }
      const realHome = normalizeFsPath(fs.realpathSync(home));
      const realLocal =
        localAppData && fs.existsSync(localAppData) ? normalizeFsPath(fs.realpathSync(localAppData)) : null;
      const underHome = realFile.startsWith(realHome + path.sep);
      const underLocal = realLocal ? realFile.startsWith(realLocal + path.sep) : false;
      if (!underHome && !underLocal) return false;
    } catch {
      return false;
    }
    return true;
  }

  function validateSafeStaleLockPath(lockPath, harness = null) {
    if (typeof lockPath !== 'string' || !lockPath.trim()) {
      return { ok: false, error: 'Missing lockfile path' };
    }
    const resolved = path.resolve(lockPath.trim());
    const trusted =
      typeof isTrustedStaleLockPath === 'function'
        ? Boolean(isTrustedStaleLockPath(harness, resolved))
        : fallbackIsTrustedStaleLockPath(harness, resolved);
    if (!trusted) {
      return { ok: false, error: 'Refusing to delete untrusted lockfile path' };
    }
    let lst;
    try {
      lst = fs.lstatSync(resolved);
    } catch (err) {
      return { ok: false, error: `Lockfile not found (${err.code || err.message})` };
    }
    if (lst.isSymbolicLink()) {
      return { ok: false, error: 'Refusing to delete symlinked lockfile' };
    }
    if (!lst.isFile()) {
      return { ok: false, error: 'Lock target is not a regular file' };
    }
    return { ok: true, path: resolved, sizeBytes: lst.size };
  }

  function confirmRemoveStaleLock(item) {
    const lockPath = item?.removeLockTarget?.path || item?.path;
    const check = validateSafeStaleLockPath(lockPath, item?.harness);
    if (!check.ok) {
      setNotice('warn', check.error);
      render();
      return;
    }
    state.confirm = {
      title: `Remove stale lockfile · ${item?.harness?.name || path.basename(check.path)}`,
      selected: 1, // Safe default: Cancel
      lines: [
        `File: ${theme.warn(sanitizeText(check.path))}`,
        `Size: ${theme.subtle(formatBytes(check.sizeBytes))}`,
        'Note: Verified trusted non-symlink regular lockfile. Ensure the harness is not currently running.',
      ],
      onConfirm: async () => {
        const recheck = validateSafeStaleLockPath(lockPath, item?.harness);
        if (!recheck.ok) {
          setNotice('warn', recheck.error);
          render();
          return;
        }
        try {
          fs.unlinkSync(recheck.path);
          setNotice('ok', `Removed stale lockfile: ${path.basename(recheck.path)}`);
        } catch (err) {
          showErrorDetails('Remove stale lockfile', [{ path: recheck.path, error: err?.message || String(err) }]);
        }
        await refreshAll(false);
      },
    };
    render();
  }

  function confirmPruneHarnessCache(harness, item = null) {
    const target = harness || item?.pruneTarget?.harness;
    const cacheDirs = item?.cacheDirs || item?.pruneTarget?.cacheDirs || target?.cacheDirs || [];
    if (!target || cacheDirs.length === 0) {
      setNotice('info', 'No prunable cache directories found for selected harness');
      render();
      return;
    }
    const size = item?.sizeBytes || target.cacheBytes || 0;
    state.confirm = {
      title: `Prune cache · ${target.name || target.id}`,
      selected: 1, // Safe default: Cancel
      lines: [
        `Size: ${theme.warn(formatBytes(size))}`,
        ...cacheDirs.slice(0, 4).map((d) => `• ${theme.muted(sanitizeText(d))}`),
      ],
      onConfirm: async () => {
        const homeDir = os.homedir();
        const localAppData = process.env.LOCALAPPDATA ? path.resolve(process.env.LOCALAPPDATA) : null;
        const safeCacheDirs = [];
        for (const dir of cacheDirs) {
          const resolved = path.resolve(dir);
          const anchor =
            localAppData && normalizeFsPath(resolved).startsWith(normalizeFsPath(localAppData) + path.sep)
              ? localAppData
              : homeDir;
          const check = verifyNoSymlinkedAncestors(anchor, resolved, 'cache directory');
          if (!check.ok) {
            setNotice('error', `Refused cache prune: ${check.error || 'unsafe cache path'}`);
            render();
            return;
          }
          safeCacheDirs.push(resolved);
        }
        const r = pruneHarnessCache({ ...target, cacheDirs: safeCacheDirs });
        if (r.errors?.length) {
          showErrorDetails(`Cache cleanup · ${target.name || target.id}`, r.errors, 'Close the running harness and try again if a file is locked.');
        } else {
          setNotice('ok', `Cleared ${r.removedCount} cache item(s), freed ${formatBytes(r.freedBytes)}`);
        }
        await refreshAll(false);
      },
    };
    render();
  }

  async function runBatchNativeDoctors() {
    const targets = getBatchNativeDoctorTargets(state.harnesses);
    if (targets.length === 0) {
      setNotice('info', 'No installed harnesses with native doctor commands found.');
      render();
      return;
    }
    await runInModal(`Running ${targets.length} native doctor(s)`, async (onLine, signal) => {
      let allOk = true;
      let passed = 0;
      for (let i = 0; i < targets.length; i++) {
        if (signal.aborted) return { ok: false, cancelled: true };
        const t = targets[i];
        onLine(`\n=== [${i + 1}/${targets.length}] ${t.doctorAction.label} (${t.name}) ===`, false);
        const r = await runNativeDoctor({ ...t.harness, doctorAction: t.doctorAction }, onLine, { signal });
        if (r.cancelled) return { ok: false, cancelled: true };
        if (r.ok) passed += 1;
        else allOk = false;
      }
      onLine(`\n=== Summary: ${passed}/${targets.length} native doctor(s) passed ===`, !allOk);
      return { ok: allOk };
    });
  }

  function copyRedactedDoctorReport() {
    const diag =
      state.doctorDiagnostics ||
      runDoctorDiagnostics({
        harnesses: state.harnesses,
        artifacts: state.artifacts,
        ecosystem: state.ecosystem,
        desktopInfo: state.desktopInfo,
        detectDesktopApps: state.detectDesktopApps,
      });
    const report = buildDoctorReport({
      appVersion: state.appVersion || getAppVersion(),
      harnesses: state.harnesses,
      diagnostics: diag,
    });
    copyTextToClipboard(report, {
      pendingMessage: 'Copying redacted Doctor report…',
      onResult: (copied) => {
        if (copied) {
          setNotice('ok', `Copied redacted Doctor report to clipboard (${report.split('\n').length} lines)`);
        } else {
          setNotice('warn', 'Clipboard unavailable — displaying redacted Doctor report');
          state.textModal = {
            title: 'Redacted Doctor Report',
            subtitle: 'Markdown (secrets & home redacted)',
            url: null,
            scrollOffset: 0,
            lines: report.split(/\r?\n/),
          };
        }
      },
    });
  }

  function confirmInstallDiscoverInWsl(item, distroName) {
    const wslCmd = getDiscoverWslInstallCmd(item);
    if (!wslCmd || !distroName) {
      setNotice('warn', `No WSL install command available for ${item?.name || 'item'}`);
      render();
      return;
    }
    const { cmd, args } = enforceBashPipefail('wsl.exe', ['-d', distroName, '--', 'bash', '-lc', wslCmd]);
    state.confirm = {
      title: `Install ${item.name} into WSL (${distroName})`,
      lines: [
        `Distro:  ${c.bold(theme.ok(distroName))}`,
        `Item:    ${c.bold(theme.text(item.name))} (${item.vendor || item.category || 'Tool'})`,
        `Command: ${theme.accent2(wslCmd)}`,
      ],
      onConfirm: async () => {
        await runInModal(`Installing ${item.name} in WSL (${distroName})`, (onLine, signal) =>
          runStreamingCommand(cmd, args, { onLine, signal })
        );
      },
    };
    render();
  }

  async function toggleDesktopDetection() {
    const nextVal = !state.detectDesktopApps;
    const res = persistConfig({ detectDesktopApps: nextVal });
    if (!res?.ok) {
      render();
      return;
    }
    const reqId = desktopToggleTracker.next();
    state.detectDesktopApps = nextVal;
    if (state.detectDesktopApps) {
      beginBusy('Scanning companion desktop apps…');
      render();
      try {
        const desktopInfo = await scanDesktopApps();
        if (!desktopToggleTracker.isCurrent(reqId) || !state.detectDesktopApps) {
          return;
        }
        state.desktopInfo = desktopInfo;
        attachDesktopApps(state.harnesses, state.desktopInfo);
        state.statusMessage = `Desktop app detection enabled (${state.desktopInfo.installed.length} found)`;
      } catch (err) {
        if (desktopToggleTracker.isCurrent(reqId) && state.detectDesktopApps) {
          setNotice('error', `Desktop app scan failed: ${err?.message || err}`);
        }
      } finally {
        endBusy(false);
        if (!desktopToggleTracker.isCurrent(reqId) || !state.detectDesktopApps) {
          render();
        }
      }
    } else {
      state.desktopInfo = { apps: [], installed: [], appxAvailable: false };
      attachDesktopApps(state.harnesses, null);
      state.statusMessage = 'Desktop app detection disabled';
    }
    if (!desktopToggleTracker.isCurrent(reqId)) {
      render();
      return;
    }
    recomputeDoctorDiagnostics();
    rebuildDiscoverCatalog();
    render();
  }

  async function scanTargetWslDistro(distroName) {
    if (!distroName) return;
    const reqId = wslScanTracker.next();
    beginBusy(`Scanning WSL ${distroName}…`);
    render();
    try {
      const scanRes = await scanWslDistro(distroName);
      if (!wslScanTracker.isCurrent(reqId)) return;
      state.wslScans.set(distroName, scanRes);
      const nextInfo = await listWslDistros();
      if (!wslScanTracker.isCurrent(reqId)) return;
      state.wslInfo = nextInfo;
      const lspCount = (scanRes.lsps || []).filter((l) => l && (l.installed || l.opencodeConfigured)).length;
      state.statusMessage = scanRes.error
        ? `WSL scan error: ${scanRes.error}`
        : `Scanned ${distroName}: ${scanRes.harnesses.length} CLI(s)${lspCount > 0 ? `, ${lspCount} LSP(s)` : ''}`;
    } catch (err) {
      if (wslScanTracker.isCurrent(reqId)) {
        setNotice('error', `WSL scan error (${distroName}): ${err?.message || err}`);
      }
    } finally {
      endBusy(false);
      render();
    }
  }

  function confirmStopWsl(distro) {
    const runningDistros = (state.wslInfo.distros || []).filter((d) => d.state === 'Running');
    if (runningDistros.length === 0) {
      state.statusMessage = 'All WSL distros are already stopped';
      render();
      return;
    }
    const targetName = distro?.state === 'Running' ? distro.name : null;
    state.confirm = {
      title: targetName ? `Stop WSL distro · ${targetName}` : 'Shut down WSL2 VM',
      lines: targetName
        ? [
            `Command: ${theme.accent2(`wsl.exe --terminate ${targetName}`)}`,
            `Effect:  Stops ${targetName} (cached harness inventory stays visible in hm).`,
          ]
        : [
            `Command: ${theme.accent2('wsl.exe --shutdown')}`,
            `Effect:  Stops ${runningDistros.length} running distro(s) & WSL2 VM to reclaim RAM.`,
          ],
      onConfirm: async () => {
        beginBusy(targetName ? `Stopping ${targetName}…` : 'Shutting down WSL2…');
        render();
        try {
          const res = targetName ? await terminateWslDistro(targetName) : await shutdownWsl();
          state.wslInfo = await listWslDistros();
          // Mark cached scans cleanly if distro stopped
          for (const d of state.wslInfo.distros || []) {
            if (d.state === 'Stopped' && state.wslScans.has(d.name)) {
              state.wslScans.set(d.name, { ...state.wslScans.get(d.name), cached: true });
            }
          }
          state.statusMessage = res.ok
            ? targetName
              ? `Stopped ${targetName}`
              : 'WSL2 shut down — RAM freed'
            : `WSL stop failed: ${res.error}`;
        } catch (err) {
          setNotice('error', `WSL stop failed: ${err?.message || err}`);
        } finally {
          endBusy(false);
          render();
        }
      },
    };
    render();
  }

  function confirmSelfUpdate() {
    const su = state.selfUpdate;
    if (!su?.updateAvailable) {
      setNotice('info', `hm v${state.appVersion} is up to date.`);
      render();
      return;
    }
    if (!su.isGitCheckout) {
      openExternalTarget(su.releaseUrl || HM_RELEASES_URL);
      setNotice('info', `Opened release page: ${su.releaseUrl || HM_RELEASES_URL}`);
      render();
      return;
    }
    state.confirm = {
      title: `Self-update hm (v${su.currentVersion} → v${su.latestVersion})`,
      lines: [
        `Current:  ${theme.subtle(`v${su.currentVersion}`)}`,
        `Latest:   ${theme.ok(`v${su.latestVersion}`)}${su.publishedAt ? theme.muted(` (${su.publishedAt})`) : ''}`,
        `Action:   ${theme.accent2('git fetch --tags origin && git pull --ff-only')}`,
        'Note:     Refuses automatically if uncommitted local edits exist.',
      ],
      onConfirm: async () => {
        await runInModal(
          `Self-updating hm → v${su.latestVersion}`,
          (onLine, signal) => runSelfUpdate(onLine, { signal, expectedVersion: su.latestVersion }),
          { allowRestart: true }
        );
      },
    };
    render();
  }

  function openThemeSelector() {
    const themes = listThemes();
    const curId = getTheme().id;
    const curIdx = Math.max(0, themes.findIndex((t) => t.id === curId));
    state.filtering = false;
    state.themeModal = { themes, selected: curIdx, originalThemeId: curId };
    render();
  }

  function openSettingsModal() {
    state.filtering = false;
    state.detailPopup = null;
    const freshConfig = loadConfig();
    state.config = freshConfig;
    state.effectiveUi = resolveEffectiveUi(freshConfig, state.sessionUiOverrides);
    state.settingsModal = createSettingsModalState(freshConfig, state.harnesses, {
      sessionOverrides: state.sessionUiOverrides,
    });
    render();
  }

  function openWelcomeModal(mode = 'manual') {
    state.filtering = false;
    state.settingsModal = null;
    state.paletteModal = null;
    state.detailPopup = null;
    const curCfg = loadConfig();
    state.config = curCfg;
    const wn = state.whatsNew || loadBundledWhatsNew(state.appVersion);
    state.whatsNew = wn;
    state.welcomeModal = createWelcomeModalState({
      mode,
      config: curCfg,
      whatsNew: wn,
      sessionOverrides: state.sessionUiOverrides,
      activeTheme: getTheme()?.id,
      activeIcons: state.iconInfo?.setting || curCfg.icons,
    });
    render();
  }

  function scrollDetailPopup(delta) {
    if (!state.detailPopup) return;
    const maxScroll = Math.max(0, Math.floor(Number(lastHitMap.detailPopupMaxScroll) || 0));
    const cur = Math.max(0, Math.min(maxScroll, Math.floor(Number(state.detailPopup.scroll) || 0)));
    state.detailPopup.scroll = Math.max(0, Math.min(maxScroll, cur + delta));
  }

  function openDetailPopup() {
    const list = getListForTab(state, state.tab);
    if (list.length === 0) {
      state.statusMessage = 'No item selected to inspect';
      render();
      return;
    }
    state.filtering = false;
    state.detailPopup = { scroll: 0 };
    render();
  }

  function copySelectedItemPrimaryTarget() {
    const tabId = getTabId(state.tab, state);
    const item = getActiveItem();
    if (!item) return;
    let target = null;
    let label = 'detail';
    if (tabId === 'installed') {
      if (item.kind === 'distro') {
        target = item.distro?.name || null;
        label = 'distro name';
      } else if (item.kind === 'wsl-harness') {
        target = item.harness?.activePath || item.harness?.name || null;
        label = 'WSL binary path';
      } else if (item.kind === 'wsl-lsp') {
        target = item.lsp?.path || item.lsp?.name || null;
        label = 'WSL LSP path';
      } else if (item.itemKind === 'app') {
        target = item.installPath || item.name || null;
        label = 'install path';
      } else {
        target = item.activePath || item.updateAction?.label || item.name || null;
        label = 'binary path';
      }
    } else if (tabId === 'discover') {
      target = item.defaultInstall?.label || item.homepage || item.name || null;
      label = item.defaultInstall?.label ? 'install command' : 'URL';
    } else {
      target = item.path || item.duplicate?.path || item.artifact?.path || item.harness?.activePath || item.title || item.name || null;
      label = 'path';
    }
    if (!target) {
      setNotice('info', 'Nothing to copy for selected item');
      render();
      return;
    }
    copyTextToClipboard(String(target), {
      onResult: (ok) => {
        setNotice(ok ? 'ok' : 'warn', ok ? `Copied ${label}: ${target}` : 'Clipboard unavailable');
      },
    });
  }

  function openCommandPalette() {
    state.filtering = false;
    state.detailPopup = null;
    state.paletteModal = createCommandPaletteState();
    render();
  }

  function openNoticesModal() {
    state.filtering = false;
    state.detailPopup = null;
    state.noticesModal = { scrollOffset: 0 };
    render();
  }

  function toggleBatchSelectCurrent() {
    const tid = getTabId(state.tab, state);
    if (tid !== 'installed' && tid !== 'discover') {
      setNotice('info', 'Multi-select is available on Installed and Discover tabs');
      render();
      return;
    }
    if (tid === 'installed' && state.tabFilter?.installed === 'wsl') {
      setNotice('info', 'Multi-select applies to host CLI/TUI harnesses (switch off WSL filter)');
      render();
      return;
    }
    const item = getActiveItem(tid);
    if (!item) {
      setNotice('info', 'No item focused to select');
      render();
      return;
    }
    if (!isBatchSelectableItem(tid, item)) {
      const reason =
        tid === 'installed'
          ? item.itemKind === 'app'
            ? `${item.name} is a desktop app (not batch-updatable)`
            : `${item.name} has no automated update or repair command`
          : `${item.name} has no automated install command`;
      setNotice('info', reason);
      render();
      return;
    }
    const selected = toggleBatchSelectItem(state, tid, item);
    const totalSelected = getSelectedBatchItems(state, tid).length;
    setNotice(
      'info',
      selected
        ? `Selected ${item.name} (${totalSelected} queued)`
        : `Deselected ${item.name} (${totalSelected} queued)`
    );
    render();
  }

  function confirmBatchUpdateInstalled(targets) {
    const items = targets.slice();
    state.confirm = {
      title: `Update Selected (${items.length})`,
      scrollOffset: 0,
      lines: [
        `Queued ${items.length} host harness(es) for sequential update/repair:`,
        '',
        ...items.map((h, i) => {
          const isRepair = h.health === 'needs-repair' && h.repairAction?.cmd;
          const act = isRepair ? h.repairAction : h.updateAction;
          const modeTag = isRepair ? theme.err('repair') : theme.ok('update');
          return `${i + 1}. ${c.bold(theme.text(sanitizeText(h.name)))} [${modeTag}] → ${theme.accent2(sanitizeText(act?.label || 'auto'))}`;
        }),
      ],
      onConfirm: async () => {
        clearBatchSelection(state);
        await runInModal(`Update Selected (${items.length})`, async (onLine, signal) => {
          const total = items.length;
          let succeeded = 0;
          let failed = 0;
          const results = [];
          if (state.modal) {
            state.modal.batch = {
              current: 1,
              total,
              completed: 0,
              succeeded: 0,
              failed: 0,
              currentLabel: items[0]?.name || '',
            };
            state.modal.progressPct = 0;
          }
          render();

          for (let i = 0; i < total; i++) {
            if (signal.aborted) {
              if (state.modal?.batch) {
                state.modal.batch.completed = succeeded + failed;
                state.modal.batch.succeeded = succeeded;
                state.modal.batch.failed = failed;
              }
              onLine(`\n=== Cancelled after ${succeeded + failed}/${total} (${succeeded} ok, ${failed} failed) ===`, true);
              return { ok: false, cancelled: true };
            }
            const h = items[i];
            const isRepair = h.health === 'needs-repair' && h.repairAction?.cmd;
            const verb = isRepair ? 'Repairing' : 'Updating';
            if (state.modal) {
              state.modal.batch = {
                current: i + 1,
                total,
                completed: i,
                succeeded,
                failed,
                currentLabel: `${verb} ${h.name}`,
              };
              state.modal.progressPct = Math.round((i / total) * 100);
            }
            render();
            onLine(`\n=== [${i + 1}/${total}] ${verb} ${h.name} ===`, false);
            const r = isRepair
              ? await repairHostHarness(h, onLine, { runDoctorAfter: true, signal })
              : await updateHostHarness(h, onLine, { signal });
            if (r?.cancelled || signal.aborted) {
              if (state.modal?.batch) {
                state.modal.batch.completed = succeeded + failed;
                state.modal.batch.succeeded = succeeded;
                state.modal.batch.failed = failed;
              }
              onLine(`\n=== Cancelled during ${h.name} (${succeeded} ok, ${failed} failed) ===`, true);
              return { ok: false, cancelled: true };
            }
            if (r?.ok) {
              succeeded += 1;
              results.push({ name: h.name, ok: true });
            } else {
              failed += 1;
              results.push({ name: h.name, ok: false });
            }
            const completed = succeeded + failed;
            if (state.modal) {
              state.modal.batch = {
                current: Math.min(total, i + 1),
                total,
                completed,
                succeeded,
                failed,
                currentLabel: h.name,
              };
              state.modal.progressPct = Math.round((completed / total) * 100);
            }
            render();
          }

          onLine(`\n=== Summary: ${succeeded}/${total} succeeded, ${failed} failed ===`, failed > 0);
          for (const entry of results) {
            onLine(`  ${entry.ok ? icons.check : icons.error} ${entry.name}: ${entry.ok ? 'ok' : 'failed'}`, !entry.ok);
          }
          return { ok: failed === 0 };
        });
      },
    };
    render();
  }

  function confirmBatchInstallDiscover(targets) {
    const items = targets.slice();
    state.confirm = {
      title: `Install Selected (${items.length})`,
      scrollOffset: 0,
      lines: [
        `Queued ${items.length} Discover item(s) for sequential installation:`,
        '',
        ...items.map(
          (it, i) =>
            `${i + 1}. ${c.bold(theme.text(sanitizeText(it.name)))} → ${theme.accent2(sanitizeText(it.defaultInstall?.label || 'install'))}`
        ),
      ],
      onConfirm: async () => {
        clearBatchSelection(state);
        await runInModal(`Install Selected (${items.length})`, async (onLine, signal) => {
          const total = items.length;
          let succeeded = 0;
          let failed = 0;
          const results = [];
          if (state.modal) {
            state.modal.batch = {
              current: 1,
              total,
              completed: 0,
              succeeded: 0,
              failed: 0,
              currentLabel: items[0]?.name || '',
            };
            state.modal.progressPct = 0;
          }
          render();

          for (let i = 0; i < total; i++) {
            if (signal.aborted) {
              if (state.modal?.batch) {
                state.modal.batch.completed = succeeded + failed;
                state.modal.batch.succeeded = succeeded;
                state.modal.batch.failed = failed;
              }
              onLine(`\n=== Cancelled after ${succeeded + failed}/${total} (${succeeded} ok, ${failed} failed) ===`, true);
              return { ok: false, cancelled: true };
            }
            const it = items[i];
            if (state.modal) {
              state.modal.batch = {
                current: i + 1,
                total,
                completed: i,
                succeeded,
                failed,
                currentLabel: `Installing ${it.name}`,
              };
              state.modal.progressPct = Math.round((i / total) * 100);
            }
            render();
            onLine(`\n=== [${i + 1}/${total}] Installing ${it.name} ===`, false);
            const r = await installDiscoverHarness(it, onLine, { signal });
            if (r?.cancelled || signal.aborted) {
              if (state.modal?.batch) {
                state.modal.batch.completed = succeeded + failed;
                state.modal.batch.succeeded = succeeded;
                state.modal.batch.failed = failed;
              }
              onLine(`\n=== Cancelled during ${it.name} (${succeeded} ok, ${failed} failed) ===`, true);
              return { ok: false, cancelled: true };
            }
            if (r?.ok) {
              succeeded += 1;
              results.push({ name: it.name, ok: true });
            } else {
              failed += 1;
              results.push({ name: it.name, ok: false });
            }
            const completed = succeeded + failed;
            if (state.modal) {
              state.modal.batch = {
                current: Math.min(total, i + 1),
                total,
                completed,
                succeeded,
                failed,
                currentLabel: it.name,
              };
              state.modal.progressPct = Math.round((completed / total) * 100);
            }
            render();
          }

          onLine(`\n=== Summary: ${succeeded}/${total} succeeded, ${failed} failed ===`, failed > 0);
          for (const entry of results) {
            onLine(`  ${entry.ok ? icons.check : icons.error} ${entry.name}: ${entry.ok ? 'ok' : 'failed'}`, !entry.ok);
          }
          return { ok: failed === 0 };
        });
      },
    };
    render();
  }

  function previewThemeIndex(tm, nextIdx) {
    const clamped = Math.max(0, Math.min(nextIdx, tm.themes.length - 1));
    tm.selected = clamped;
    setTheme(tm.themes[clamped].id);
    render();
  }

  function saveSelectedTheme(tm) {
    const chosen = tm.themes[tm.selected];
    if (chosen) {
      setTheme(chosen.id);
      const res = persistConfig({ theme: chosen.id });
      if (res?.ok) {
        if (state.settingsModal?.configSnapshot) {
          state.settingsModal.configSnapshot.theme = chosen.id;
        }
        applyConfigState(res.config || loadConfig());
        setNotice('ok', `Theme saved: ${chosen.name} (${chosen.id})`);
      }
    }
    state.themeModal = null;
    render();
  }

  function cancelThemeSelector(tm) {
    setTheme(tm.originalThemeId);
    state.themeModal = null;
    state.statusMessage = 'Theme reverted';
    render();
  }

  function normalizeSectionFilter(tabId, filterId) {
    if (!filterId) return 'all';
    if (tabId === 'ecosystem') {
      if (filterId === 'rules') return 'rule';
      if (filterId === 'configs') return 'config';
      if (filterId === 'skills') return 'skill';
    }
    const defs = TAB_FILTERS[tabId] || [];
    return defs.some((d) => d.id === filterId) ? filterId : 'all';
  }

  function switchToTab(tabId, filterId = null) {
    if (!TAB_BY_ID.has(tabId)) return;
    const effective = getEffectiveUi(state);
    if (effective.visibleTabIds.includes(tabId)) {
      if (state.tempRevealedTab && state.tempRevealedTab !== tabId) {
        state.tempRevealedTab = null;
      }
    } else {
      state.tempRevealedTab = tabId;
    }
    const visible = getVisibleTabs(state);
    const visIdx = visible.findIndex((t) => t.id === tabId);
    state.tab = visIdx >= 0 ? visIdx : 0;
    if (filterId) {
      state.tabFilter[tabId] = normalizeSectionFilter(tabId, filterId);
      resetTabSelection(tabId);
    }
    state.detailPopup = null;
    state.inspectorScroll = 0;
    state.filtering = false;
    render();
  }

  function toggleViewModeAction() {
    const curMode = getEffectiveUi(state).viewMode;
    const nextMode = curMode === 'full' ? 'simple' : 'full';
    const res = persistConfig({ viewMode: nextMode });
    if (!res?.ok) {
      render();
      return;
    }
    if (nextMode === 'simple') {
      state.tempRevealedTab = null;
    }
    applyConfigState(res.config || loadConfig(), { clearSessionViewOverride: true });
    setNotice(
      'ok',
      nextMode === 'full'
        ? 'Switched to Full View (all tabs, chips, and split inspector)'
        : 'Switched to Simple View (press V for Full View, Space for details)'
    );
    render();
  }

  function toggleDensityAction() {
    const curDensity = getEffectiveUi(state).density;
    const nextDensity = curDensity === 'compact' ? 'comfortable' : 'compact';
    const res = persistConfig({ density: nextDensity });
    if (!res?.ok) {
      render();
      return;
    }
    applyConfigState(res.config || loadConfig());
    setNotice('ok', `Row density: ${nextDensity === 'compact' ? 'Compact' : 'Comfortable'}`);
    render();
  }

  function toggleReducedMotionAction() {
    const curReduced = Boolean(getEffectiveUi(state).reducedMotion);
    const nextReduced = !curReduced;
    const res = persistConfig({ reducedMotion: nextReduced });
    if (!res?.ok) {
      render();
      return;
    }
    applyConfigState(res.config || loadConfig());
    setNotice('ok', `Reduced motion: ${nextReduced ? 'ON' : 'OFF'}`);
    render();
  }

  function cycleIconModeAction() {
    const order = ['auto', 'nerd', 'unicode', 'ascii'];
    const curSetting = state.config?.icons || state.iconInfo?.setting || 'auto';
    const idx = order.indexOf(curSetting);
    const nextSetting = order[(idx + 1) % order.length];
    const res = persistConfig({ icons: nextSetting });
    if (!res?.ok) {
      render();
      return;
    }
    const nextIcon = resolveIconMode(nextSetting, opts.iconOverride || null);
    setIconMode(nextIcon.mode);
    state.iconInfo = nextIcon;
    applyConfigState(res.config || loadConfig());
    const fontHint =
      nextIcon.mode === 'nerd' && state.iconInfo?.detection?.terminalFont
        ? ` (${state.iconInfo.detection.terminalFont})`
        : '';
    state.statusMessage = `Icons: ${nextSetting} (${nextIcon.mode})${fontHint}`;
    render();
  }

  function getWelcomeCallbacks() {
    return {
      onPreviewTheme: (themeId) => {
        setTheme(themeId);
      },
      onPreviewIcons: (iconSetting) => {
        const nextIcon = resolveIconMode(iconSetting, opts.iconOverride || null);
        setIconMode(nextIcon.mode);
        state.iconInfo = nextIcon;
      },
      onComplete: (patch = {}) => {
        const isManual = state.welcomeModal?.mode === 'manual';
        const hasChanges = Object.keys(patch).length > 0;
        state.welcomeModal = null;
        if (isManual && !hasChanges) {
          render();
          return;
        }
        const fullPatch = isManual ? { ...patch } : { ...patch, lastSeenVersion: state.appVersion };
        const res = saveConfigSafe(fullPatch);
        if (res?.ok) {
          if (patch.theme) setTheme(patch.theme);
          if (patch.icons) {
            const nextIcon = resolveIconMode(patch.icons, opts.iconOverride || null);
            setIconMode(nextIcon.mode);
            state.iconInfo = nextIcon;
          }
          applyConfigState(res.config || loadConfig(), { clearSessionViewOverride: Boolean(patch.viewMode) });
          if (hasChanges) {
            setNotice('ok', 'Welcome preferences saved');
          }
        } else {
          const codePart = res?.code ? ` (${res.code})` : '';
          setNotice('warn', `Could not save preferences${codePart}: ${res?.error || 'write error'}`);
        }
        render();
      },
      onSkip: () => {
        const isManual = state.welcomeModal?.mode === 'manual';
        state.welcomeModal = null;
        if (!isManual) {
          const res = saveConfigSafe({ lastSeenVersion: state.appVersion });
          if (res?.ok) {
            applyConfigState(res.config || loadConfig());
          } else {
            const codePart = res?.code ? ` (${res.code})` : '';
            setNotice('warn', `Could not save lastSeenVersion${codePart}: ${res?.error || 'write error'}`);
          }
        }
        render();
      },
      onOpenPrefs: () => {
        const wm = state.welcomeModal;
        const isManual = wm?.mode === 'manual';
        if (wm && wm.mode !== 'whats-new') {
          if (wm.draftTheme !== wm.originalTheme) setTheme(wm.originalTheme);
          if (wm.draftIcons !== wm.originalIcons) {
            const origIcon = resolveIconMode(wm.originalIcons, opts.iconOverride || null);
            setIconMode(origIcon.mode);
            state.iconInfo = origIcon;
          }
        }
        state.welcomeModal = null;
        if (!isManual) {
          const res = saveConfigSafe({ lastSeenVersion: state.appVersion });
          if (res?.ok) {
            applyConfigState(res.config || loadConfig());
          } else {
            const codePart = res?.code ? ` (${res.code})` : '';
            setNotice('warn', `Could not save lastSeenVersion${codePart}: ${res?.error || 'write error'}`);
          }
        }
        openSettingsModal();
      },
      onQuit: () => {
        triggerExit(0);
      },
    };
  }

  function toggleMouseAction() {
    const nextMouse = !state.mouseEnabled;
    const res = persistConfig({ mouse: nextMouse });
    if (!res?.ok) {
      render();
      return;
    }
    state.mouseEnabled = nextMouse;
    applyMouseMode(state.mouseEnabled);
    state.statusMessage = state.mouseEnabled
      ? 'Mouse clicks & wheel ON (Shift+drag to copy text)'
      : 'Mouse tracking OFF (native terminal selection active)';
    render();
  }

  function getSettingsCallbacks() {
    let lastSaveFailed = false;
    return {
      onSavePatch: (patch) => {
        lastSaveFailed = false;
        const res = persistConfig(patch);
        if (!res?.ok) {
          lastSaveFailed = true;
          if (state.settingsModal) {
            state.settingsModal.configSnapshot = loadConfig();
            state.settingsModal.sessionOverrides = { ...state.sessionUiOverrides };
          }
          return;
        }
        if ('mouse' in patch) {
          state.mouseEnabled = Boolean(patch.mouse);
          applyMouseMode(state.mouseEnabled);
        }
        if ('icons' in patch) {
          const nextIcon = resolveIconMode(patch.icons, opts.iconOverride || null);
          setIconMode(nextIcon.mode);
          state.iconInfo = nextIcon;
        }
        if ('discoverLimitPerCategory' in patch) {
          state.discoverLimit =
            typeof patch.discoverLimitPerCategory === 'number'
              ? patch.discoverLimitPerCategory
              : DEFAULT_CONFIG.discoverLimitPerCategory;
        }
        if ('theme' in patch && patch.theme) {
          setTheme(patch.theme);
        }
        if ('detectDesktopApps' in patch) {
          const wantDesktop = Boolean(patch.detectDesktopApps);
          if (wantDesktop !== state.detectDesktopApps) {
            const reqId = desktopToggleTracker.next();
            state.detectDesktopApps = wantDesktop;
            if (wantDesktop) {
              beginBusy('Scanning companion desktop apps…');
              scanDesktopApps()
                .then((desktopInfo) => {
                  if (!desktopToggleTracker.isCurrent(reqId) || !state.detectDesktopApps) return;
                  state.desktopInfo = desktopInfo;
                  attachDesktopApps(state.harnesses, desktopInfo);
                  recomputeDoctorDiagnostics();
                  rebuildDiscoverCatalog();
                })
                .catch((err) => {
                  if (desktopToggleTracker.isCurrent(reqId) && state.detectDesktopApps) {
                    setNotice('error', `Desktop app scan failed: ${err?.message || err}`);
                  }
                })
                .finally(() => {
                  endBusy(true);
                  render();
                });
            } else {
              state.desktopInfo = { apps: [], installed: [], appxAvailable: false };
              attachDesktopApps(state.harnesses, null);
              recomputeDoctorDiagnostics();
              rebuildDiscoverCatalog();
            }
          }
        }
        if ('registryUrl' in patch) {
          state.statusMessage = patch.registryUrl
            ? `Registry URL updated: ${redactRegistryUrl(patch.registryUrl)}`
            : 'Registry URL reset to default';
          refreshDiscoverCatalog(true).catch(() => {});
        }
        if ('pinnedVersions' in patch || 'ignoredHarnesses' in patch) {
          const pins = patch.pinnedVersions ?? loadConfig().pinnedVersions ?? {};
          const ignored = new Set(patch.ignoredHarnesses ?? loadConfig().ignoredHarnesses ?? []);
          for (const h of state.harnesses) {
            h.pinnedVersion = pins[h.id] || null;
            h.ignored = ignored.has(h.id);
          }
          refreshAll(false).catch(() => {});
        }
        applyConfigState(res.config || loadConfig(), { clearSessionViewOverride: 'viewMode' in patch });
      },
      onResetAll: () => {
        lastSaveFailed = false;
        const resetConfig = { ...DEFAULT_CONFIG, lastSeenVersion: state.appVersion };
        const res = replacePersistedConfig(resetConfig);
        if (!res?.ok) {
          lastSaveFailed = true;
          if (state.settingsModal) {
            state.settingsModal.configSnapshot = loadConfig();
            state.settingsModal.sessionOverrides = { ...state.sessionUiOverrides };
          }
          return;
        }
        setTheme(DEFAULT_CONFIG.theme);
        const nextIcon = resolveIconMode(DEFAULT_CONFIG.icons, opts.iconOverride || null);
        setIconMode(nextIcon.mode);
        state.iconInfo = nextIcon;
        state.mouseEnabled = Boolean(DEFAULT_CONFIG.mouse);
        applyMouseMode(state.mouseEnabled);
        state.discoverLimit = DEFAULT_CONFIG.discoverLimitPerCategory;
        desktopToggleTracker.invalidate();
        state.detectDesktopApps = Boolean(DEFAULT_CONFIG.detectDesktopApps);
        state.tempRevealedTab = null;
        applyConfigState(res.config || resetConfig, { clearSessionViewOverride: true });
        refreshAll(false).catch(() => {});
      },
      onOpenThemeSelector: () => {
        openThemeSelector();
      },
      onOpenWelcome: () => {
        openWelcomeModal('manual');
      },
      onOpenConfigFile: () => {
        const cfgPath = getConfigPath();
        const exists = fs.existsSync(cfgPath);
        openExternalTarget(exists ? cfgPath : path.dirname(cfgPath), exists);
        setNotice('info', `Opened ${exists ? cfgPath : path.dirname(cfgPath)}`);
      },
      onClose: () => {
        state.settingsModal = null;
      },
      onNotice: (level, text) => {
        if (!lastSaveFailed) setNotice(level, redactUrlsInNoticeText(text));
      },
    };
  }

  function getCommandPaletteActions() {
    return {
      onSelectTabId: (tabId, filterId) => switchToTab(tabId, filterId),
      switchTab: (tabId, filterId) => switchToTab(tabId, filterId),
      jumpToWsl: () => switchToTab('installed', 'wsl'),
      jumpToEcosystem: (sec) => switchToTab('ecosystem', sec),
      toggleViewMode: () => toggleViewModeAction(),
      openSettings: () => openSettingsModal(),
      openDetailPopup: () => openDetailPopup(),
      openWelcome: () => openWelcomeModal('manual'),
      openTheme: () => openThemeSelector(),
      openProcesses: () => {
        state.filtering = false;
        state.psModal = true;
        render();
      },
      openNotices: () => openNoticesModal(),
      openHelp: () => {
        state.showHelp = true;
        state.helpScroll = 0;
        render();
      },
      refreshAll: () => refreshAll(true),
      refreshDiscover: () => refreshDiscoverCatalog(true),
      selfUpdate: () => confirmSelfUpdate(),
      runAllDoctors: () => runBatchNativeDoctors(),
      copyDoctorReport: () => copyRedactedDoctorReport(),
      toggleDesktopApps: () => toggleDesktopDetection(),
      toggleDensity: () => toggleDensityAction(),
      toggleReducedMotion: () => toggleReducedMotionAction(),
      cycleIconMode: () => cycleIconModeAction(),
      toggleMouse: () => toggleMouseAction(),
      stopWsl: () => confirmStopWsl(null),
    };
  }

  function openEcosystemItemTarget(item) {
    if (!item) return;
    if (item.kind === 'config') {
      const cfgFiles = Array.isArray(item.config?.configFiles) ? item.config.configFiles.filter((f) => f.exists) : [];
      const nonAuth = cfgFiles.find((f) => !f.isAuth);
      const target = nonAuth?.path || item.path;
      if (!target) {
        setNotice('warn', `No config file found on disk for ${item.name}`);
        render();
        return;
      }
      openExternalTarget(target, true);
      setNotice('info', `Opened ${path.basename(target)}`);
      render();
      return;
    }
    if (item.kind === 'mcp-group') {
      const firstPath = item.mcpGroup?.entries?.find((e) => e?.configPath)?.configPath || item.path;
      if (firstPath) {
        openExternalTarget(firstPath, true);
        setNotice('info', `Opened ${path.basename(firstPath)}`);
        render();
      }
      return;
    }
    if (item.kind === 'lsp') {
      const target = item.lsp?.configPath || item.lsp?.path || item.path;
      if (target) {
        openExternalTarget(target, true);
        setNotice('info', `Opened ${path.basename(target)}`);
        render();
      }
      return;
    }
    if (item.path) {
      openExternalTarget(item.path, true);
      setNotice('info', `Opened ${path.basename(item.path)}`);
      render();
    }
  }

  function openActionMenu() {
    const tabId = getTabId(state.tab, state);
    const list = getListForTab(state, tabId);
    const item = list[getActiveSelectionIdx(tabId)];
    if (!item) {
      if (tabId === 'installed' && !state.detectDesktopApps && state.tabFilter?.installed === 'app') {
        toggleDesktopDetection();
      } else if (tabId === 'doctor') {
        const docActions = [];
        if (getBatchNativeDoctorTargets(state.harnesses).length > 0) {
          docActions.push({
            label: 'Run all installed native doctors',
            hint: '[B]',
            run: () => runBatchNativeDoctors(),
          });
        }
        docActions.push({
          label: 'Copy redacted Doctor report',
          hint: '[R] Markdown',
          run: () => copyRedactedDoctorReport(),
        });
        state.actionMenu = { title: 'Doctor Actions', subtitle: 'Global diagnostic actions', actions: docActions, selected: 0 };
        render();
      }
      return;
    }

    if (tabId === 'ecosystem') {
      const menu = buildEcosystemActionMenu(item, {
        onPreview: (target) => previewEcosystemItem(target),
        onOpen: (targetPath, openOpts) => {
          openExternalTarget(targetPath, Boolean(openOpts?.reveal ?? true));
          setNotice('info', `Opened ${path.basename(targetPath)}`);
          render();
        },
        onOpenFolder: (targetPath) => {
          openExternalTarget(targetPath, true);
          setNotice('info', `Revealed ${path.basename(targetPath)}`);
          render();
        },
        onCopyPath: (targetPath) => {
          copyTextToClipboard(targetPath, {
            onResult: (ok) => {
              setNotice(ok ? 'ok' : 'warn', ok ? `Copied ${targetPath}` : 'Clipboard unavailable');
            },
          });
        },
        onAddToPath: (dir, it) => confirmAddDirToPath(dir, it?.name || 'LSP'),
        onInstallInDiscover: ({ kind, query }) => jumpToDiscoverForInstall(kind, query),
        onRemoveSkillCopy: (skillFilePath, it) => confirmRemoveSkillCopy(skillFilePath, it),
      });
      if (menu && menu.actions.length > 0) {
        state.actionMenu = menu;
        render();
      }
      return;
    }

    const actions = [];
    let title = '';
    let subtitle = '';

    if (tabId === 'installed' && item.kind === 'distro') {
      title = item.distro.name;
      subtitle = `WSL${item.distro.version} · ${item.distro.state}`;
      actions.push({
        label: item.distro.state === 'Stopped' ? 'Wake & scan distro' : 'Rescan distro',
        hint: '[w] live Linux probe',
        run: () => scanTargetWslDistro(item.distro.name),
      });
      if (item.distro.state === 'Running') {
        actions.push({
          label: `Terminate ${item.distro.name}`,
          hint: '[S] free RAM',
          run: () => confirmStopWsl(item.distro),
        });
        actions.push({
          label: 'Shut down entire WSL2 VM',
          hint: 'wsl --shutdown',
          run: () => confirmStopWsl(null),
        });
      }
    } else if (tabId === 'installed' && item.kind === 'wsl-harness') {
      title = `${item.harness.name} (${item.distro.name})`;
      subtitle = `v${item.harness.installedVersion || '—'} · ${item.harness.activePath || '—'}`;
      actions.push({
        label: 'Update harness in WSL',
        hint: item.harness.updateLabel,
        run: () =>
          runInModal(`Updating ${item.harness.name} in WSL (${item.distro.name})`, (onLine, signal) =>
            updateWslHarness(item.harness, onLine, { signal })
          ),
      });
      actions.push({
        label: 'Rescan WSL distro',
        hint: `[w] ${item.distro.name}`,
        run: () => scanTargetWslDistro(item.distro.name),
      });
      if (item.harness.activePath) {
        actions.push({
          label: 'Copy WSL binary path',
          hint: 'clipboard',
          run: () => {
            copyTextToClipboard(item.harness.activePath, {
              onResult: (ok) => {
                setNotice(ok ? 'ok' : 'warn', ok ? `Copied ${item.harness.activePath}` : 'Clipboard unavailable');
              },
            });
          },
        });
      }
    } else if (tabId === 'installed' && item.kind === 'wsl-lsp') {
      const l = item.lsp || {};
      title = `${l.name || l.binary || 'LSP'} (${item.distro.name})`;
      const statusLabel = l.opencodeDisabled
        ? 'disabled'
        : l.workspaceRelative
          ? 'workspace-relative'
          : l.installed === false
            ? 'missing'
            : 'installed';
      subtitle = `${l.language || 'LSP'} · ${l.path || statusLabel}`;
      actions.push({
        label: `Rescan ${item.distro.name}`,
        hint: '[w] live probe',
        run: () => scanTargetWslDistro(item.distro.name),
      });
      if (l.path) {
        actions.push({
          label: 'Copy WSL LSP binary path',
          hint: 'clipboard',
          run: () => {
            copyTextToClipboard(l.path, {
              onResult: (ok) => {
                setNotice(ok ? 'ok' : 'warn', ok ? `Copied ${l.path}` : 'Clipboard unavailable');
              },
            });
          },
        });
      }
      if (!l.workspaceRelative && l.installed === false) {
        actions.push({
          label: `Find ${l.name || l.binary} in Discover`,
          hint: 'LSP catalog',
          run: () => jumpToDiscoverForInstall('lsp', l.binary || l.name || ''),
        });
      }
    } else if (tabId === 'installed' && item.itemKind === 'app') {
      title = item.name;
      subtitle = `Desktop App · ${item.vendor} · v${item.version || '?'}`;
      if (item.launchAction) {
        actions.push({
          label: `Launch ${item.name}`,
          hint: item.source,
          run: () => {
            const res = launchDesktopApp(item);
            if (res.ok) setNotice('ok', `Launched ${item.name}`);
            else setNotice('error', `Launch failed (${item.name}): ${res.error}`);
            render();
          },
        });
      }
      if (item.installPath) {
        actions.push({
          label: 'Copy install path',
          hint: 'clipboard',
          run: () => {
            copyTextToClipboard(item.installPath, {
              onResult: (ok) => {
                setNotice(ok ? 'ok' : 'warn', ok ? `Copied path for ${item.name}` : 'Clipboard unavailable');
              },
            });
          },
        });
        if (fs.existsSync(item.installPath)) {
          actions.push({
            label: IS_WIN ? 'Open folder in Explorer' : 'Open folder',
            hint: path.dirname(item.installPath),
            run: () => {
              openExternalTarget(item.installPath, true);
              state.statusMessage = `Opened folder for ${item.name}`;
              render();
            },
          });
        }
      }
      actions.push({
        label: 'Hide desktop apps (disable detection)',
        hint: 'toggle [a]',
        run: () => toggleDesktopDetection(),
      });
    } else if (tabId === 'installed' && (item.itemKind === 'utility' || item.itemKind === 'mcp' || item.itemKind === 'skill' || item.itemKind === 'lsp')) {
      title = item.name;
      const itemVerSuffix = item.installedVersion
        ? ` · ${formatSkillVersionTag(item.installedVersion)}`
        : '';
      subtitle = `${item.itemKind.toUpperCase()}${itemVerSuffix}`;
      if (item.itemKind === 'utility' && item.updateAction?.cmd) {
        actions.push({
          label: 'Update utility',
          hint: item.updateAction.label,
          run: () => runInModal(`Updating ${item.name}`, (onLine, signal) => updateHostHarness(item, onLine, { signal }), { commandLabel: item.updateAction.label }),
        });
      }
      if (!item.inPath && item.addToPathAction) {
        actions.push({
          label: IS_WIN ? 'Add to Windows User PATH' : 'Add to PATH',
          hint: item.addToPathAction.dir,
          run: () => confirmAddToPath(item),
        });
      }
      if (item.itemKind === 'skill' || item.itemKind === 'mcp' || item.itemKind === 'lsp') {
        const ecoPreviewItem = buildInstalledEcoPreviewItem(item);
        const skDup = item.itemKind === 'skill' ? resolveSkillDuplicateStatus(item) : null;
        const hasMultiCopies = item.itemKind === 'skill' && getMultiCopyEntries(ecoPreviewItem).length >= 2;
        actions.push({
          label:
            item.itemKind === 'skill' && (skDup === 'override' || hasMultiCopies)
              ? 'View diff / preview'
              : 'Preview config / file',
          hint: '[v] redacted',
          run: () => previewEcosystemItem(ecoPreviewItem),
        });
        if (item.itemKind === 'skill' && hasSkillDoctorDiagnostic(state, item)) {
          actions.push({
            label: 'Inspect in Doctor',
            hint: '[d] diagnostics',
            run: () => openSkillInDoctor(item),
          });
        }
      }
      if (item.activePath) {
        actions.push({
          label: 'Copy path',
          hint: item.activePath,
          run: () => {
            copyTextToClipboard(item.activePath, {
              onResult: (ok) => setNotice(ok ? 'ok' : 'warn', ok ? `Copied path for ${item.name}` : 'Clipboard unavailable'),
            });
          },
        });
      }
      if (item.homepage) {
        actions.push({
          label: 'Open homepage',
          hint: item.homepage,
          run: () => {
            openExternalTarget(item.homepage);
            setNotice('info', `Opened ${item.homepage}`);
            render();
          },
        });
      }
    } else if (tabId === 'installed') {
      title = item.name;
      subtitle = `${item.source || 'installed'} · v${item.installedVersion || '?'}`;
      if (item.health === 'needs-repair') {
        actions.push({
          label: 'Repair & verify',
          hint: item.repairAction?.label || 'repair',
          run: () =>
            runInModal(`Repairing ${item.name}`, (onLine, signal) =>
              repairHostHarness(item, onLine, { runDoctorAfter: true, signal })
            ),
        });
      } else if (item.updateAction?.cmd) {
        actions.push({
          label: 'Update harness',
          hint: item.updateAction.label,
          run: () => runInModal(`Updating ${item.name}`, (onLine, signal) => updateHostHarness(item, onLine, { signal })),
        });
      }
      if (item.duplicates?.length) {
        actions.push({
          label: `Fix duplicates (${item.duplicates.length + 1} copies)`,
          hint: 'pick copy to keep',
          run: () => openDedupePicker(item),
        });
      }
      if (!item.inPath && item.addToPathAction) {
        actions.push({
          label: IS_WIN ? 'Add to Windows User PATH' : 'Add to PATH',
          hint: item.addToPathAction.dir,
          run: () => confirmAddToPath(item),
        });
      }
      if (item.archMismatch && item.fixArchAction?.cmd) {
        actions.push({
          label: item.fixArchAction.available
            ? `Reinstall native ${item.hostArch} build`
            : `Check upstream for native ${item.hostArch}`,
          hint: item.fixArchAction.label,
          run: () => confirmFixArch(item),
        });
      }
      if (item.doctorAction) {
        actions.push({
          label: 'Run native doctor',
          hint: item.doctorAction.label,
          run: () =>
            runInModal(`Running ${item.doctorAction.label}`, (onLine, signal) => runNativeDoctor(item, onLine, { signal })),
        });
      }
      actions.push({
        label: 'Preview release notes / changelog',
        hint: '[v]',
        run: () => openReleaseNotesModal(item),
      });
      actions.push({
        label: 'Browse recent sessions',
        hint: 'resume in new tab',
        run: () => openSessionsMenu(item),
      });
      if (item.cacheBytes > 0) {
        actions.push({
          label: `Clear cache (${formatBytes(item.cacheBytes)})`,
          hint: `${item.cacheDirs.length} cache dir(s)`,
          run: () => confirmPruneHarnessCache(item),
        });
      }
      actions.push({
        label: item.pinnedVersion
          ? `Unpin version (currently v${item.pinnedVersion})`
          : `Pin current version (v${item.installedVersion || '?'})`,
        hint: 'config.json',
        run: async () => {
          const curCfg = loadConfig();
          const pins = { ...(curCfg.pinnedVersions || {}) };
          let msg;
          if (item.pinnedVersion) {
            delete pins[item.id];
            msg = `Unpinned ${item.name}`;
          } else {
            pins[item.id] = item.installedVersion || 'current';
            msg = `Pinned ${item.name} at v${pins[item.id]}`;
          }
          const res = persistConfig({ pinnedVersions: pins });
          if (res?.ok) {
            state.statusMessage = msg;
            await refreshAll(false);
          } else {
            render();
          }
        },
      });
      if (state.detectDesktopApps && item.desktopApp?.launchAction) {
        actions.push({
          label: `Launch ${item.desktopApp.name}`,
          hint: `v${item.desktopApp.version || '?'}`,
          run: () => {
            const res = launchDesktopApp(item.desktopApp);
            state.statusMessage = res.ok ? `Launched ${item.desktopApp.name}` : `Launch failed: ${res.error}`;
            render();
          },
        });
      }
      if (item.activePath) {
        actions.push({
          label: 'Copy binary path',
          hint: 'clipboard',
          run: () => {
            copyTextToClipboard(item.activePath, {
              onResult: (ok) => {
                state.statusMessage = ok ? `Copied path for ${item.name}` : 'Clipboard unavailable';
              },
            });
          },
        });
        actions.push({
          label: IS_WIN ? 'Open folder in Explorer' : 'Open folder',
          hint: path.dirname(item.activePath),
          run: () => {
            openExternalTarget(item.activePath, true);
            state.statusMessage = `Opened folder for ${item.name}`;
            render();
          },
        });
      }
      if (!state.detectDesktopApps) {
        actions.push({
          label: 'Show companion desktop apps',
          hint: 'toggle [a]',
          run: () => toggleDesktopDetection(),
        });
      }
    } else if (tabId === 'discover') {
      title = item.name;
      subtitle = `${item.vendor} · ${item.category}`;
      if (item.defaultInstall?.cmd) {
        actions.push({
          label: 'Install harness',
          hint: item.defaultInstall.label,
          run: () => {
            state.confirm = {
              title: `Install ${item.name}`,
              lines: [
                `Harness: ${c.bold(theme.text(item.name))} (${item.vendor})`,
                `Command: ${theme.accent2(item.defaultInstall.label)}`,
              ],
              onConfirm: () =>
                runInModal(`Installing ${item.name}`, (onLine, signal) => installDiscoverHarness(item, onLine, { signal })),
            };
            render();
          },
        });
      }
      const wslCmd = IS_WIN && state.wslInfo?.distros?.length > 0 ? getDiscoverWslInstallCmd(item) : null;
      if (wslCmd) {
        const distros = state.wslInfo.distros;
        const preferred = distros.find((d) => d.state === 'Running') || distros.find((d) => d.isDefault) || distros[0];
        const ordered = [preferred, ...distros.filter((d) => d !== preferred)].slice(0, 3);
        for (const d of ordered) {
          actions.push({
            label: `Install into WSL (${d.name})`,
            hint: wslCmd,
            run: () => confirmInstallDiscoverInWsl(item, d.name),
          });
        }
      }
      if (item.defaultInstall?.label) {
        actions.push({
          label: 'Copy install command',
          hint: 'clipboard',
          run: () => {
            copyTextToClipboard(item.defaultInstall.label, {
              onResult: (ok) => {
                state.statusMessage = ok ? `Copied install command for ${item.name}` : 'Clipboard unavailable';
              },
            });
          },
        });
      }
      if (item.homepage) {
        actions.push({
          label: 'Open homepage in browser',
          hint: item.homepage,
          run: () => {
            openExternalTarget(item.homepage);
            state.statusMessage = `Opened ${item.homepage}`;
            render();
          },
        });
      }
    } else if (tabId === 'doctor') {
      title = item.title;
      subtitle = item.detail || item.kind;
      if (item.kind === 'config-syntax' && item.path) {
        actions.push({
          label: 'Preview config summary (redacted)',
          hint: '[v]',
          run: () => previewEcosystemItem({ kind: 'config', name: item.title, path: item.path }),
        });
        actions.push({
          label: 'Open config file location',
          hint: `[o] ${path.basename(item.path)}`,
          run: () => {
            openExternalTarget(item.path, true);
            setNotice('info', `Opened ${path.basename(item.path)}`);
            render();
          },
        });
      }
      if (item.kind === 'mcp-broken') {
        if (item.path) {
          actions.push({
            label: 'Preview MCP config (redacted)',
            hint: '[v]',
            run: () => previewEcosystemItem({ kind: 'mcp', name: item.title, path: item.path, mcp: item.mcp }),
          });
          actions.push({
            label: 'Open MCP config location',
            hint: `[o] ${path.basename(item.path)}`,
            run: () => {
              openExternalTarget(item.path, true);
              setNotice('info', `Opened ${path.basename(item.path)}`);
              render();
            },
          });
        }
        actions.push({
          label: 'Find MCP server in Discover',
          hint: '[i]',
          run: () => jumpToDiscoverForInstall('mcp', item.discoverQuery || item.mcp?.name || ''),
        });
      }
      if (item.kind === 'lsp-broken') {
        actions.push({
          label: 'Install missing LSP in Discover',
          hint: '[i]',
          run: () => jumpToDiscoverForInstall('lsp', item.discoverQuery || item.lsp?.command || item.lsp?.name || ''),
        });
        const lspConfigPath = item.lsp?.configPath || item.configPath || null;
        if (lspConfigPath) {
          actions.push({
            label: 'Preview LSP config summary',
            hint: '[v]',
            run: () => previewEcosystemItem({ kind: 'lsp', name: item.title, path: lspConfigPath, lsp: item.lsp }),
          });
        }
        if (item.path) {
          actions.push({
            label: 'Open LSP config location',
            hint: `[o] ${path.basename(item.path)}`,
            run: () => {
              openExternalTarget(item.path, true);
              setNotice('info', `Opened ${path.basename(item.path)}`);
              render();
            },
          });
        }
      }
      if (item.kind === 'lsp-off-path') {
        if (item.addPathDir) {
          actions.push({
            label: 'Add LSP binary directory to User PATH',
            hint: `[p] ${item.addPathDir}`,
            run: () => confirmAddDirToPath(item.addPathDir, item.lsp?.name || item.title),
          });
        }
        actions.push({
          label: 'View in Discover (LSP)',
          hint: '[i]',
          run: () => jumpToDiscoverForInstall('lsp', item.discoverQuery || item.lsp?.command || item.lsp?.name || ''),
        });
      }
      if (item.kind === 'repair' && item.harness) {
        actions.push({
          label: 'Repair & verify',
          hint: item.harness.repairAction?.label || 'repair',
          run: () =>
            runInModal(`Repairing ${item.harness.name}`, (onLine, signal) =>
              repairHostHarness(item.harness, onLine, { runDoctorAfter: true, signal })
            ),
        });
      }
      if ((item.kind === 'path' || item.kind === 'not-in-path') && (item.harness || item.addPathDir)) {
        actions.push({
          label: 'Add directory to User PATH',
          hint: `[p] ${item.addPathDir || item.harness?.activeDir || ''}`,
          run: () =>
            item.harness?.addToPathAction
              ? confirmAddToPath(item.harness)
              : confirmAddDirToPath(item.addPathDir, item.title),
        });
      }
      if ((item.kind === 'arch' || item.kind === 'arch-mismatch') && item.harness?.fixArchAction?.cmd) {
        actions.push({
          label: item.harness.fixArchAction.available
            ? `Reinstall native ${item.harness.hostArch} build`
            : `Check upstream for native ${item.harness.hostArch}`,
          hint: item.harness.fixArchAction.label,
          run: () => confirmFixArch(item.harness),
        });
      }
      if (item.kind === 'cache-bloat' && item.harness && item.pruneTarget?.canPrune) {
        actions.push({
          label: `Prune harness cache (${formatBytes(item.sizeBytes || 0)})`,
          hint: '[K]',
          run: () => confirmPruneHarnessCache(item.harness, item),
        });
      } else if (item.kind === 'cache-bloat' && item.path) {
        actions.push({
          label: IS_WIN ? 'Open data folder in Explorer' : 'Open data folder',
          hint: '[o]',
          run: () => {
            openExternalTarget(item.path, true);
            setNotice('info', `Opened ${path.basename(item.path)}`);
            render();
          },
        });
      }
      if (
        item.kind === 'stale-lock' &&
        (item.removeLockTarget?.path || item.path) &&
        validateSafeStaleLockPath(item.removeLockTarget?.path || item.path, item.harness).ok
      ) {
        actions.push({
          label: 'Remove stale lockfile',
          hint: '[f] confirm',
          run: () => confirmRemoveStaleLock(item),
        });
      }
      if (item.kind === 'duplicate' && item.harness) {
        actions.push({
          label: 'Choose which copy to keep (Dedupe Picker)',
          hint: `${item.harness.duplicates.length + 1} copies`,
          run: () => openDedupePicker(item.harness),
        });
        if (item.duplicate?.removeAction) {
          actions.push({
            label: 'Remove this duplicate copy',
            hint: item.duplicate.removeAction.label,
            run: () => {
              const dup = item.duplicate;
              state.confirm = {
                title: `Remove duplicate ${item.harness.name}`,
                lines: [
                  `Kept:    ${theme.ok(item.harness.source)} (${item.harness.activePath})`,
                  `Remove:  ${theme.warn(dup.source)} (${dup.sizeBytes ? formatBytes(dup.sizeBytes) : dup.path})`,
                  `Action:  ${theme.accent2(dup.removeAction.label)}`,
                ],
                onConfirm: () =>
                  runInModal(`Removing duplicate ${item.harness.name}`, (onLine, signal) =>
                    removeInstallAction(dup.removeAction, onLine, { signal })
                  ),
              };
              render();
            },
          });
        }
      }
      if (item.harness?.doctorAction) {
        actions.push({
          label: 'Run native doctor',
          hint: item.harness.doctorAction.label,
          run: () =>
            runInModal(`Running ${item.harness.doctorAction.label}`, (onLine, signal) =>
              runNativeDoctor(item.harness, onLine, { signal })
            ),
        });
      }
      if (item.kind === 'artifact' && item.artifact) {
        actions.push({
          label: 'Delete this artifact',
          hint: formatBytes(item.artifact.sizeBytes),
          run: () => {
            const art = item.artifact;
            state.confirm = {
              title: `Clean ${art.name}`,
              lines: [`Path: ${theme.muted(art.path)}`, `Size: ${theme.warn(formatBytes(art.sizeBytes))}`],
              onConfirm: async () => {
                const res = cleanLeftoverArtifacts([art], { includeDirs: true });
                if (res.errors?.length) {
                  showErrorDetails(
                    `Delete ${art.name}`,
                    res.errors,
                    'If this is an .old executable (EBUSY/EPERM), close any running process using it and try again.'
                  );
                } else {
                  setNotice('ok', `Removed ${res.removedCount} artifact(s), freed ${formatBytes(res.freedBytes)}`);
                }
                await refreshAll(false);
              },
            };
            render();
          },
        });
      }
      const copyTarget = item.path || item.duplicate?.path || item.artifact?.path || item.harness?.activePath;
      if (copyTarget) {
        actions.push({
          label: 'Copy path',
          hint: 'clipboard',
          run: () => {
            copyTextToClipboard(copyTarget, {
              onResult: (ok) => {
                state.statusMessage = ok ? 'Copied path to clipboard' : 'Clipboard unavailable';
              },
            });
          },
        });
      }
      if (getBatchNativeDoctorTargets(state.harnesses).length > 0) {
        actions.push({
          label: 'Run all installed native doctors',
          hint: '[B]',
          run: () => runBatchNativeDoctors(),
        });
      }
      actions.push({
        label: 'Copy redacted Doctor report',
        hint: '[R] Markdown',
        run: () => copyRedactedDoctorReport(),
      });
    }

    if (actions.length === 0) return;
    state.actionMenu = { title, subtitle, actions, selected: 0 };
    render();
  }

  function confirmDedupeSelection(pk) {
    const keep = pk.copies[pk.selected];
    const toRemove = pk.copies.filter((_, i) => i !== pk.selected);
    const hName = pk.harness.name;
    state.picker = null;
    state.confirm = {
      title: `Deduplicate ${hName}`,
      lines: [
        `KEEP:   ${theme.ok(keep.source)} (${keep.path})`,
        '',
        ...toRemove.map(
          (r) =>
            `REMOVE: ${theme.warn(r.source)} → ${theme.accent2(r.removeAction?.label || 'Manual')}`
        ),
      ],
      onConfirm: async () => {
        await runInModal(`Deduplicating ${hName}`, async (onLine, signal) => {
          let allOk = true;
          for (const r of toRemove) {
            if (signal.aborted) return { ok: false, cancelled: true };
            onLine(`\n=== Removing ${r.source} ===`, false);
            const res = await removeInstallAction(r.removeAction, onLine, { signal });
            if (!res.ok) allOk = false;
            if (res.cancelled) return { ok: false, cancelled: true };
            if (res.ok && r.removeAction?.type === 'local-npm-dir' && r.removeAction.binDir) {
              const targetNorm = r.removeAction.binDir.replace(/\\+$/, '').toLowerCase();
              process.env.PATH = (process.env.PATH || '')
                .split(';')
                .filter((p) => p && p.trim().replace(/\\+$/, '').toLowerCase() !== targetNorm)
                .join(';');
            }
          }
          return { ok: allOk };
        });
      },
    };
    render();
  }

  async function handleMouse(ev) {
    if (exited || !state.mouseEnabled || ev.release || isSmallTerminal()) return;
    const { btn, col, row } = ev;
    const isWheelUp = btn === 64;
    const isWheelDown = btn === 65;
    const isLeftClick = (btn & 3) === 0 && btn < 64;

    // 1. Live output modal scroll / dismiss (unless an overlay like Action Menu or Text preview modal is stacked above it)
    if (state.modal && !state.actionMenu && !state.textModal && !state.diffModal) {
      const m = state.modal;
      const logTotalH = Math.max(10, (lastRows || stdout.rows || 30) - 3);
      if (isWheelUp) {
        scrollLogModal(m, -3, logTotalH);
        render();
      } else if (isWheelDown) {
        scrollLogModal(m, 3, logTotalH);
        render();
      }
      return;
    }

    // 2. Help overlay, Theme Selector, Settings, Command Palette, Live RAM modal, & Text preview modal
    if (state.showHelp) {
      const maxScroll = Math.max(0, Math.floor(Number(lastHitMap.helpMaxScroll) || 0));
      if (maxScroll > 0 && isWheelUp) {
        state.helpScroll = Math.max(0, Math.min(maxScroll, state.helpScroll || 0) - 2);
        render();
        return;
      }
      if (maxScroll > 0 && isWheelDown) {
        state.helpScroll = Math.min(maxScroll, (state.helpScroll || 0) + 2);
        render();
        return;
      }
      if (isLeftClick) {
        state.showHelp = false;
        state.helpScroll = 0;
        render();
      }
      return;
    }
    if (state.themeModal) {
      const tm = state.themeModal;
      if (isWheelUp) {
        previewThemeIndex(tm, tm.selected - 1);
        return;
      }
      if (isWheelDown) {
        previewThemeIndex(tm, tm.selected + 1);
        return;
      }
      if (isLeftClick) {
        const hit = (lastHitMap.modalItems || []).find(
          (it) => row >= it.rowStart && row <= it.rowEnd && col >= it.startCol && col <= it.endCol
        );
        if (hit && tm.themes[hit.idx]) {
          if (tm.selected === hit.idx) {
            saveSelectedTheme(tm);
          } else {
            previewThemeIndex(tm, hit.idx);
          }
        } else {
          cancelThemeSelector(tm);
        }
      }
      return;
    }
    if (state.settingsModal) {
      const sm = state.settingsModal;
      const settingsDims = { totalW: lastCols, totalH: Math.max(10, (lastRows || stdout.rows || 30) - 3) };
      if (isWheelUp) {
        if (scrollSettingsModal(sm, -1, settingsDims)) render();
        return;
      }
      if (isWheelDown) {
        if (scrollSettingsModal(sm, 1, settingsDims)) render();
        return;
      }
      if (isLeftClick) {
        const catHit = (lastHitMap.settingsCategories || []).find(
          (it) => row >= it.rowStart && row <= it.rowEnd && col >= it.startCol && col <= it.endCol
        );
        if (catHit && (!sm.mode || sm.mode === 'main')) {
          sm.categoryIdx = catHit.idx;
          sm.searchQuery = '';
          sm.searchMode = false;
          sm.focusPane = 'items';
          sm.selected = 0;
          sm.scrollStart = 0;
          render();
          return;
        }
        const hit = (lastHitMap.modalItems || []).find(
          (it) => row >= it.rowStart && row <= it.rowEnd && col >= it.startCol && col <= it.endCol
        );
        const listLen =
          !sm.mode || sm.mode === 'main'
            ? getVisibleSettingsRows(sm, getTheme()?.name).length
            : getSettingsModalListLength(sm);
        if (hit && hit.idx >= 0 && hit.idx < listLen) {
          if (!sm.mode || sm.mode === 'main') {
            sm.focusPane = 'items';
            sm.searchMode = false;
            if (sm.selected === hit.idx) {
              handleSettingsModalKey(sm, '\r', { name: 'return' }, getSettingsCallbacks(), { isTwoPane: lastCols >= 76 });
            } else {
              sm.selected = hit.idx;
            }
          } else if (sm.mode === 'pick-pin' || sm.mode === 'pick-ignore') {
            if (sm.subSelected === hit.idx) {
              handleSettingsModalKey(sm, '\r', { name: 'return' }, getSettingsCallbacks(), { isTwoPane: lastCols >= 76 });
            } else {
              sm.subSelected = hit.idx;
            }
          }
          render();
        } else if (!sm.mode || sm.mode === 'main') {
          const sb = lastHitMap.settingsBounds;
          const insideModal =
            sb && col >= sb.startCol && col <= sb.endCol && row >= sb.startRow && row <= sb.endRow;
          if (!insideModal) {
            state.settingsModal = null;
            render();
          }
        }
      }
      return;
    }
    if (state.welcomeModal) {
      const maxScroll = Math.max(0, Math.floor(Number(lastHitMap.welcomeMaxScroll) || 0));
      if (isWheelUp) {
        scrollWelcomeModal(state.welcomeModal, -2, maxScroll);
        render();
      } else if (isWheelDown) {
        scrollWelcomeModal(state.welcomeModal, 2, maxScroll);
        render();
      }
      return;
    }
    if (state.paletteModal) {
      const pm = state.paletteModal;
      const allItems = buildCommandPaletteItems(state, getCommandPaletteActions());
      const filtered = filterPaletteItems(allItems, pm.query);
      const palTotalH = Math.max(10, (lastRows || stdout.rows || 30) - 3);
      if (isWheelUp) {
        scrollCommandPalette(pm, filtered.length, -1, { totalH: palTotalH });
        render();
        return;
      }
      if (isWheelDown) {
        scrollCommandPalette(pm, filtered.length, 1, { totalH: palTotalH });
        render();
        return;
      }
      if (isLeftClick) {
        const hit = (lastHitMap.modalItems || []).find(
          (it) => row >= it.rowStart && row <= it.rowEnd && col >= it.startCol && col <= it.endCol
        );
        if (hit && filtered[hit.idx]) {
          const chosen = filtered[hit.idx];
          state.paletteModal = null;
          await chosen.run?.();
          render();
        } else {
          state.paletteModal = null;
          render();
        }
      }
      return;
    }
    if (state.psModal) {
      if (isLeftClick) {
        state.psModal = false;
        render();
      }
      return;
    }
    if (state.noticesModal) {
      const nm = state.noticesModal;
      const maxScroll = Math.max(0, Math.floor(Number(lastHitMap.noticesMaxScroll) || 0));
      if (isWheelUp) {
        nm.scrollOffset = Math.max(0, (nm.scrollOffset || 0) - 2);
        render();
        return;
      }
      if (isWheelDown) {
        nm.scrollOffset = Math.min(maxScroll, (nm.scrollOffset || 0) + 2);
        render();
        return;
      }
      if (isLeftClick) {
        const nb = lastHitMap.noticesBounds;
        const inside = nb && col >= nb.startCol && col <= nb.endCol && row >= nb.startRow && row <= nb.endRow;
        if (!inside) {
          state.noticesModal = null;
          render();
        }
      }
      return;
    }
    if (state.diffModal && !state.actionMenu) {
      const maxScroll = Math.max(0, Math.floor(Number(lastHitMap.diffModalMaxScroll) || 0));
      if (isWheelUp) {
        state.diffModal.scrollOffset = Math.max(0, Math.min(maxScroll, state.diffModal.scrollOffset || 0) - 3);
        render();
      } else if (isWheelDown) {
        state.diffModal.scrollOffset = Math.min(maxScroll, (state.diffModal.scrollOffset || 0) + 3);
        render();
      }
      return;
    }
    if (state.textModal && !state.actionMenu) {
      const maxScroll = Math.max(0, Math.floor(Number(lastHitMap.textModalMaxScroll) || 0));
      if (isWheelUp) {
        state.textModal.scrollOffset = Math.max(0, Math.min(maxScroll, state.textModal.scrollOffset || 0) - 3);
        render();
      } else if (isWheelDown) {
        state.textModal.scrollOffset = Math.min(maxScroll, (state.textModal.scrollOffset || 0) + 3);
        render();
      }
      return;
    }

    // 3. Confirm modal scroll & click on Yes / No buttons
    if (state.confirm) {
      const cf = state.confirm;
      const maxScroll = Math.max(0, Math.floor(Number(lastHitMap.confirmMaxScroll) || 0));
      if (maxScroll > 0 && isWheelUp) {
        cf.scrollOffset = Math.max(0, Math.min(maxScroll, cf.scrollOffset || 0) - 2);
        render();
        return;
      }
      if (maxScroll > 0 && isWheelDown) {
        cf.scrollOffset = Math.min(maxScroll, (cf.scrollOffset || 0) + 2);
        render();
        return;
      }
      const cb = lastHitMap.confirmBtns;
      if (isLeftClick && cb && row === cb.row) {
        if (col >= cb.yesStart && col <= cb.yesEnd) {
          const fn = state.confirm.onConfirm;
          state.confirm = null;
          await fn();
        } else if (col >= cb.noStart && col <= cb.noEnd) {
          state.confirm = null;
          state.statusMessage = 'Cancelled';
          render();
        }
      }
      return;
    }

    // 4. Action Palette mouse select / click-to-run / wheel
    if (state.actionMenu) {
      const menu = state.actionMenu;
      if (isWheelUp) {
        menu.selected = Math.max(0, menu.selected - 1);
        render();
        return;
      }
      if (isWheelDown) {
        menu.selected = Math.min(menu.actions.length - 1, menu.selected + 1);
        render();
        return;
      }
      if (isLeftClick) {
        const hit = (lastHitMap.modalItems || []).find(
          (it) => row >= it.rowStart && row <= it.rowEnd && col >= it.startCol && col <= it.endCol
        );
        if (hit && menu.actions[hit.idx]) {
          const chosen = menu.actions[hit.idx];
          state.actionMenu = null;
          await chosen.run();
        } else {
          state.actionMenu = null;
          render();
        }
      }
      return;
    }

    // 5. Dedupe Picker mouse select / click-selected to continue / wheel
    if (state.picker) {
      const pk = state.picker;
      if (isWheelUp) {
        pk.selected = Math.max(0, pk.selected - 1);
        render();
        return;
      }
      if (isWheelDown) {
        pk.selected = Math.min(pk.copies.length - 1, pk.selected + 1);
        render();
        return;
      }
      if (isLeftClick) {
        const hit = (lastHitMap.modalItems || []).find(
          (it) => row >= it.rowStart && row <= it.rowEnd && col >= it.startCol && col <= it.endCol
        );
        if (hit && hit.idx < pk.copies.length) {
          if (pk.selected === hit.idx) {
            confirmDedupeSelection(pk);
          } else {
            pk.selected = hit.idx;
            render();
          }
        } else {
          state.picker = null;
          state.statusMessage = 'Cancelled';
          render();
        }
      }
      return;
    }

    // 5b. Centered Detail Popup scroll / click-outside close
    if (state.detailPopup) {
      if (isWheelUp) {
        scrollDetailPopup(-2);
        render();
        return;
      }
      if (isWheelDown) {
        scrollDetailPopup(2);
        render();
        return;
      }
      if (isLeftClick) {
        const dp = lastHitMap.detailPopupBounds;
        const inside = dp && col >= dp.startCol && col <= dp.endCol && row >= dp.startRow && row <= dp.endRow;
        if (!inside) {
          state.detailPopup = null;
          render();
        }
      }
      return;
    }

    // 6. Main view wheel scrolling (scroll Inspector when hovering over it, otherwise scroll Master list)
    const insp = lastHitMap.inspectorBounds;
    const overInspector = insp && col >= insp.startCol && col <= insp.endCol && row >= insp.startRow && row <= insp.endRow;
    if (isWheelUp) {
      if (overInspector) {
        const maxInsp = Math.max(0, Math.floor(Number(lastHitMap.inspectorMaxScroll) || 0));
        state.inspectorScroll = Math.max(0, Math.min(maxInsp, state.inspectorScroll || 0) - 2);
      } else {
        setSelection(state.tab, getActiveSelectionIdx() - 1);
      }
      render();
      return;
    }
    if (isWheelDown) {
      if (overInspector) {
        const maxInsp = Math.max(0, Math.floor(Number(lastHitMap.inspectorMaxScroll) || 0));
        state.inspectorScroll = Math.min(maxInsp, (state.inspectorScroll || 0) + 2);
      } else {
        setSelection(state.tab, getActiveSelectionIdx() + 1);
      }
      render();
      return;
    }

    if (!isLeftClick) return;

    // 7. Top-bar clickable chips (Self-Update, Updates, Doctor, WSL, AI RAM), Tab strip, Theme & Help buttons
    if (
      lastHitMap.selfUpdateBtn &&
      row === lastHitMap.selfUpdateBtn.row &&
      col >= lastHitMap.selfUpdateBtn.startCol &&
      col <= lastHitMap.selfUpdateBtn.endCol
    ) {
      confirmSelfUpdate();
      return;
    }
    const chipHit = (lastHitMap.topChips || []).find((ch) => row === ch.row && col >= ch.startCol && col <= ch.endCol);
    if (chipHit) {
      state.filtering = false;
      if (chipHit.id === 'ram') {
        state.psModal = true;
      } else if (chipHit.id === 'updates') {
        switchToTab('installed', 'updates');
        return;
      } else if (chipHit.id === 'installed') {
        switchToTab('installed', 'all');
        return;
      } else if (chipHit.id === 'doctor') {
        switchToTab('doctor');
        return;
      } else if (chipHit.id === 'wsl') {
        switchToTab('installed', 'wsl');
        return;
      }
      state.inspectorScroll = 0;
      render();
      return;
    }
    if (lastHitMap.themeBtn && row === lastHitMap.themeBtn.row && col >= lastHitMap.themeBtn.startCol && col <= lastHitMap.themeBtn.endCol) {
      openThemeSelector();
      return;
    }
    if (lastHitMap.prefsBtn && row === lastHitMap.prefsBtn.row && col >= lastHitMap.prefsBtn.startCol && col <= lastHitMap.prefsBtn.endCol) {
      openSettingsModal();
      return;
    }
    if (lastHitMap.helpBtn && row === lastHitMap.helpBtn.row && col >= lastHitMap.helpBtn.startCol && col <= lastHitMap.helpBtn.endCol) {
      state.showHelp = true;
      state.helpScroll = 0;
      render();
      return;
    }
    const tabHit = (lastHitMap.tabs || []).find((t) => row === t.row && col >= t.startCol && col <= t.endCol);
    if (tabHit) {
      selectVisibleTab(tabHit.tabIdx);
      render();
      return;
    }

    // 7b. Ecosystem 3-pane rail toggles, Discover sidebar toggles, Universal filter pills, & sort pill click
    if (
      lastHitMap.ecoGroupBtn &&
      row === lastHitMap.ecoGroupBtn.row &&
      col >= lastHitMap.ecoGroupBtn.startCol &&
      col <= lastHitMap.ecoGroupBtn.endCol
    ) {
      state.ecosystemGroupedMcp = !state.ecosystemGroupedMcp;
      resetTabSelection();
      state.inspectorScroll = 0;
      state.statusMessage = state.ecosystemGroupedMcp ? 'MCP view: grouped sync matrix' : 'MCP view: flat list';
      render();
      return;
    }
    if (
      lastHitMap.ecoHideBtn &&
      row === lastHitMap.ecoHideBtn.row &&
      col >= lastHitMap.ecoHideBtn.startCol &&
      col <= lastHitMap.ecoHideBtn.endCol
    ) {
      state.ecosystemHideUnconfigured = !state.ecosystemHideUnconfigured;
      resetTabSelection();
      state.inspectorScroll = 0;
      state.statusMessage = state.ecosystemHideUnconfigured ? 'Configs: hiding unconfigured' : 'Configs: showing all';
      render();
      return;
    }
    if (
      lastHitMap.ecoPivotBtn &&
      row === lastHitMap.ecoPivotBtn.row &&
      col >= lastHitMap.ecoPivotBtn.startCol &&
      col <= lastHitMap.ecoPivotBtn.endCol
    ) {
      const harnesses = getEcosystemHarnesses(state);
      const curIdx = harnesses.indexOf(state.ecosystemHarnessPivot || 'all');
      const nextPivot = harnesses[(curIdx + 1) % harnesses.length] || 'all';
      state.ecosystemHarnessPivot = nextPivot;
      resetTabSelection();
      state.inspectorScroll = 0;
      state.statusMessage = nextPivot === 'all' ? 'Harness filter: All tools' : `Harness filter: ${nextPivot}`;
      render();
      return;
    }
    if (
      lastHitMap.discoverHideBtn &&
      row === lastHitMap.discoverHideBtn.row &&
      col >= lastHitMap.discoverHideBtn.startCol &&
      col <= lastHitMap.discoverHideBtn.endCol
    ) {
      state.discoverHideInstalled = !state.discoverHideInstalled;
      resetTabSelection();
      state.inspectorScroll = 0;
      state.statusMessage = state.discoverHideInstalled ? 'Showing available items only' : 'Showing all Discover items';
      render();
      return;
    }
    if (
      lastHitMap.discoverLimitBtn &&
      row === lastHitMap.discoverLimitBtn.row &&
      col >= lastHitMap.discoverLimitBtn.startCol &&
      col <= lastHitMap.discoverLimitBtn.endCol
    ) {
      const steps = [10, 20, 0];
      const curIdx = steps.indexOf(state.discoverLimit);
      const nextLimit = steps[(curIdx + 1) % steps.length];
      const res = persistConfig({ discoverLimitPerCategory: nextLimit });
      if (res?.ok) {
        state.discoverLimit = nextLimit;
        resetTabSelection();
        applyConfigState(res.config || loadConfig());
        state.statusMessage =
          state.discoverLimit > 0 ? `Discover cap: top ${state.discoverLimit} per category` : 'Discover cap: showing all items';
      }
      render();
      return;
    }
    const skillCatHit = (lastHitMap.skillCategoryPills || []).find(
      (p) => row === p.row && col >= p.startCol && col <= p.endCol
    );
    if (skillCatHit) {
      state.discoverSkillCategory = skillCatHit.categoryId;
      resetTabSelection('discover');
      state.inspectorScroll = 0;
      const lbl =
        skillCatHit.categoryId === 'all'
          ? 'All'
          : SKILL_CATEGORIES.find((sc) => sc.slug === skillCatHit.categoryId)?.label || skillCatHit.categoryId;
      state.statusMessage = `Skill category: ${lbl}`;
      render();
      return;
    }
    const pillHit = (lastHitMap.filterPills || []).find((p) => row === p.row && col >= p.startCol && col <= p.endCol);
    if (pillHit) {
      state.tabFilter[pillHit.tabId] = pillHit.filterId;
      resetTabSelection(pillHit.tabId);
      state.inspectorScroll = 0;
      render();
      return;
    }
    const sortHit = lastHitMap.sortPill;
    if (sortHit && row === sortHit.row && col >= sortHit.startCol && col <= sortHit.endCol) {
      const sortDefs = TAB_SORTS[sortHit.tabId] || [{ id: 'default', label: 'Default' }];
      const curIdx = sortDefs.findIndex((s) => s.id === (state.tabSort[sortHit.tabId] || sortDefs[0].id));
      const nextSort = sortDefs[(curIdx + 1) % sortDefs.length];
      state.tabSort[sortHit.tabId] = nextSort.id;
      state.inspectorScroll = 0;
      state.statusMessage = `Sorted by ${nextSort.label}`;
      render();
      return;
    }

    // 8. Master list row click (single click selects, double click opens Action Palette)
    const rowHit = (lastHitMap.rows || []).find((r) => row === r.row && col >= r.startCol && col <= r.endCol);
    if (rowHit) {
      const now = Date.now();
      const isDoubleClick = lastClick.tab === state.tab && lastClick.idx === rowHit.idx && now - lastClick.ts < 450;
      lastClick = { tab: state.tab, idx: rowHit.idx, ts: now };
      setSelection(state.tab, rowHit.idx);
      state.filtering = false;
      if (isDoubleClick) {
        openActionMenu();
      } else {
        render();
      }
    }
  }

  // Lifecycle guards (ensure clean terminal restoration on exit/signal/error)
  uninstallSafetyHooks = installTerminalSafetyHooks(exitAltScreen, {
    target: signalTarget,
    exitFn: (code, meta = {}) => {
      if (!exitCalled) {
        exitCalled = true;
        settleExitPromise(code);
        if (meta?.skipTty && !hasCustomExitFn && signalTarget === process && !IS_WIN) {
          const sig = meta.signal || 'SIGTERM';
          try {
            process.kill(process.pid, sig);
            if (typeof SharedArrayBuffer === 'function') {
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
            }
          } catch {}
        }
        exitFn(code);
      }
    },
    shouldIgnoreSignal: (signal) =>
      signal === 'SIGINT' && Boolean(stdin.isTTY) && tuiSuspended && Boolean(activeHandoff?.isActive?.()),
    onFatalError: (err, kind) => {
      console.error(`[hm] Fatal ${kind}:`, err);
    },
  });
  enterAltScreen();
  keyStream = createInputDemuxer(
    stdin,
    (ev) => {
      if (exited || tuiSuspended) return;
      handleMouse(ev).catch((err) => {
        setNotice('error', `Mouse error: ${err?.message || err}`);
        render();
      });
    },
    (pastedText) => {
      if (exited || tuiSuspended || isSmallTerminal()) return;
      if (state.settingsModal) {
        if (handleSettingsModalPaste(state.settingsModal, pastedText)) {
          render();
        }
        return;
      }
      if (state.paletteModal) {
        if (handleCommandPalettePaste(state.paletteModal, pastedText)) {
          render();
        }
        return;
      }
      if (!state.filtering) return;
      const clean = sanitizeText(String(pastedText ?? '').replace(/[\r\n\t]+/g, ' '));
      if (!clean) return;
      state.filter += clean;
      syncSelection(state.tab);
      render();
    }
  );
  readline.emitKeypressEvents(keyStream, { escapeCodeTimeout });
  if (typeof stdin.setRawMode === 'function') stdin.setRawMode(true);
  stdin.resume?.();

  stdout.on?.('resize', onResize);

  keyStream.on('keypress', async (str, key) => {
    try {
      await handleKeypress(str, key);
    } catch (err) {
      setNotice('error', err?.message || String(err));
      render();
    }
  });

  async function handleKeypress(str, key) {
    if (exited || tuiSuspended) return;
    if (key?.ctrl && key.name === 'c') {
      // If a command is currently running inside the modal, cancel just that command first
      if (state.modal?.running && state.modal.controller) {
        state.modal.controller.abort();
        render();
        return;
      }
      triggerExit(0);
      return;
    }

    // Small-terminal lock (<60x18): only allow Ctrl+C (above), q (quit), and x (cancel running log modal)
    if (isSmallTerminal()) {
      if (state.modal?.running && (str === 'x' || str === 'X')) {
        state.modal.controller?.abort();
        render();
        return;
      }
      if (str === 'q' && !key?.ctrl && !key?.meta) {
        if (state.modal?.running && state.modal.controller) {
          state.modal.controller.abort();
          render();
          return;
        }
        triggerExit(0);
        return;
      }
      return;
    }

    // Live filter typing mode
    if (state.filtering) {
      if (key?.name === 'escape') {
        state.filter = '';
        state.filtering = false;
        state.statusMessage = 'Filter cleared';
        render();
        return;
      }
      if (isEnterKey(key, str)) {
        state.filtering = false;
        render();
        return;
      }
      if (key?.name === 'backspace') {
        state.filter = state.filter.slice(0, -1);
        render();
        return;
      }
      if (str && str.length === 1 && str >= ' ' && str !== '\x7f' && !key?.ctrl && !key?.meta) {
        state.filter += str;
        render();
      }
      return;
    }

    // Help overlay
    if (state.showHelp) {
      const maxScroll = Math.max(0, Math.floor(Number(lastHitMap.helpMaxScroll) || 0));
      if (str === '?' || key?.name === 'escape' || str === 'q' || isEnterKey(key, str)) {
        state.showHelp = false;
        state.helpScroll = 0;
        render();
        return;
      }
      if (maxScroll > 0 && (isUpKey(key) || str === 'k')) {
        state.helpScroll = Math.max(0, Math.min(maxScroll, state.helpScroll || 0) - 1);
        render();
        return;
      }
      if (maxScroll > 0 && (isDownKey(key) || str === 'j')) {
        state.helpScroll = Math.min(maxScroll, (state.helpScroll || 0) + 1);
        render();
        return;
      }
      if (maxScroll > 0 && key?.name === 'pageup') {
        state.helpScroll = Math.max(0, Math.min(maxScroll, state.helpScroll || 0) - 6);
        render();
        return;
      }
      if (maxScroll > 0 && key?.name === 'pagedown') {
        state.helpScroll = Math.min(maxScroll, (state.helpScroll || 0) + 6);
        render();
        return;
      }
      if (maxScroll > 0 && key?.name === 'home') {
        state.helpScroll = 0;
        render();
        return;
      }
      if (maxScroll > 0 && key?.name === 'end') {
        state.helpScroll = maxScroll;
        render();
        return;
      }
      return;
    }

    // Live-preview Theme Selector overlay (above Settings so Settings -> Theme works seamlessly)
    if (state.themeModal) {
      const tm = state.themeModal;
      if (key?.name === 'escape' || str === 'q' || str === 't') {
        cancelThemeSelector(tm);
        return;
      }
      if (isUpKey(key) || isLeftKey(key) || str === 'k') {
        previewThemeIndex(tm, tm.selected - 1);
        return;
      }
      if (isDownKey(key) || isRightKey(key) || str === 'j') {
        previewThemeIndex(tm, tm.selected + 1);
        return;
      }
      if (key?.name === 'pageup') {
        previewThemeIndex(tm, tm.selected - 6);
        return;
      }
      if (key?.name === 'pagedown') {
        previewThemeIndex(tm, tm.selected + 6);
        return;
      }
      if (key?.name === 'home') {
        previewThemeIndex(tm, 0);
        return;
      }
      if (key?.name === 'end') {
        previewThemeIndex(tm, tm.themes.length - 1);
        return;
      }
      if (isEnterKey(key, str) || key?.name === 'space') {
        saveSelectedTheme(tm);
      }
      return;
    }

    // Unified [P] / [,] Preferences modal
    if (state.settingsModal) {
      handleSettingsModalKey(state.settingsModal, str, key, getSettingsCallbacks(), {
        isTwoPane: lastCols >= 76,
        totalW: lastCols,
        totalH: Math.max(10, (lastRows || stdout.rows || 30) - 3),
      });
      render();
      return;
    }

    // Welcome / What's New card modal
    if (state.welcomeModal) {
      const maxScroll = Math.max(0, Math.floor(Number(lastHitMap.welcomeMaxScroll) || 0));
      handleWelcomeModalKey(state.welcomeModal, str, key, getWelcomeCallbacks(), { maxScroll });
      render();
      return;
    }

    // Global searchable Command Palette (`:` / `Ctrl+P`)
    if (state.paletteModal) {
      const pm = state.paletteModal;
      const allItems = buildCommandPaletteItems(state, getCommandPaletteActions());
      const filtered = filterPaletteItems(allItems, pm.query);
      const res = handleCommandPaletteKey(pm, filtered, str, key, {
        totalH: Math.max(10, (lastRows || stdout.rows || 30) - 3),
        onClose: () => {
          state.paletteModal = null;
        },
        onRender: () => render(),
      });
      if (res.action === 'close') {
        render();
      } else if (res.action === 'execute') {
        await res.result;
        render();
      }
      return;
    }

    // Live Processes & RAM modal
    if (state.psModal) {
      if (key?.name === 'escape' || str === 'q' || str === 'M' || isEnterKey(key, str)) {
        state.psModal = false;
        render();
        return;
      }
      if (str === 'r') {
        state.processInfo = await scanRunningProcesses();
        attachProcessInfo(state.harnesses, state.desktopInfo, state.processInfo);
        render();
        return;
      }
      if (str === 's') {
        state.tabSort.installed = 'ram';
        state.psModal = false;
        switchToTab('installed');
        return;
      }
      if (str === 'S' && IS_WIN) {
        state.psModal = false;
        confirmStopWsl(null);
        return;
      }
      return;
    }

    // Activity & Notices popup modal (`N`)
    if (state.noticesModal) {
      const nm = state.noticesModal;
      const maxScroll = Math.max(0, Math.floor(Number(lastHitMap.noticesMaxScroll) || 0));
      if (key?.name === 'escape' || str === 'N' || str === 'q') {
        state.noticesModal = null;
        render();
        return;
      }
      if (str === 'c' || str === 'C') {
        state.noticeHistory = [];
        nm.scrollOffset = 0;
        render();
        return;
      }
      if (isUpKey(key) || str === 'k') {
        nm.scrollOffset = Math.max(0, (nm.scrollOffset || 0) - 1);
        render();
        return;
      }
      if (isDownKey(key) || str === 'j') {
        nm.scrollOffset = Math.min(maxScroll, (nm.scrollOffset || 0) + 1);
        render();
        return;
      }
      if (key?.name === 'pageup') {
        nm.scrollOffset = Math.max(0, (nm.scrollOffset || 0) - 6);
        render();
        return;
      }
      if (key?.name === 'pagedown') {
        nm.scrollOffset = Math.min(maxScroll, (nm.scrollOffset || 0) + 6);
        render();
        return;
      }
      if (key?.name === 'home') {
        nm.scrollOffset = 0;
        render();
        return;
      }
      if (key?.name === 'end') {
        nm.scrollOffset = maxScroll;
        render();
        return;
      }
      return;
    }

    // Contextual Action Palette overlay (checked before textModal/modal so Troubleshoot picker stacks cleanly on top)
    if (state.actionMenu) {
      const menu = state.actionMenu;
      if (key?.name === 'escape' || str === 'q') {
        state.actionMenu = null;
        render();
        return;
      }
      if (isUpKey(key) || isLeftKey(key) || str === 'k') {
        menu.selected = Math.max(0, menu.selected - 1);
        render();
        return;
      }
      if (isDownKey(key) || isRightKey(key) || str === 'j') {
        menu.selected = Math.min(menu.actions.length - 1, menu.selected + 1);
        render();
        return;
      }
      if (key?.name === 'tab') {
        menu.selected = (menu.selected + (key.shift ? menu.actions.length - 1 : 1)) % menu.actions.length;
        render();
        return;
      }
      if (key?.name === 'home') {
        menu.selected = 0;
        render();
        return;
      }
      if (key?.name === 'end') {
        menu.selected = menu.actions.length - 1;
        render();
        return;
      }
      if (str && /^[1-9]$/.test(str)) {
        const idx = Number(str) - 1;
        if (idx < menu.actions.length) {
          const visibleItems = Array.isArray(lastHitMap?.modalItems) ? lastHitMap.modalItems : [];
          const isVisible = visibleItems.length === 0 || visibleItems.some((m) => m.idx === idx);
          if (isVisible) {
            const chosen = menu.actions[idx];
            state.actionMenu = null;
            await chosen.run();
          } else {
            menu.selected = idx;
            render();
          }
        }
        return;
      }
      if (isEnterKey(key, str) || key?.name === 'space') {
        const chosen = menu.actions[menu.selected];
        state.actionMenu = null;
        if (chosen) await chosen.run();
        return;
      }
      return;
    }

    // Diff Viewer modal overlay (#84)
    if (state.diffModal) {
      const dm = state.diffModal;
      const maxScroll = Math.max(0, Math.floor(Number(lastHitMap.diffModalMaxScroll) || 0));
      const hunkLines = Array.isArray(lastHitMap.diffModalHunkLines) ? lastHitMap.diffModalHunkLines : [];
      if (key?.name === 'escape' || str === 'q') {
        state.diffModal = null;
        render();
        return;
      }
      if (str === 'f') {
        dm.changesOnly = !dm.changesOnly;
        dm.scrollOffset = 0;
        render();
        return;
      }
      if (str === 's') {
        dm.mode = dm.mode === 'unified' ? 'side-by-side' : 'unified';
        dm.scrollOffset = 0;
        render();
        return;
      }
      if ((str === '[' || str === ']') && Array.isArray(dm.pairs) && dm.pairs.length > 1) {
        const delta = str === ']' ? 1 : -1;
        const nextIdx = (dm.pairIndex + delta + dm.pairs.length) % dm.pairs.length;
        const rebuilt = buildDiffModalForItem(dm.item, nextIdx, dm.mode, dm.changesOnly);
        if (rebuilt) state.diffModal = rebuilt;
        render();
        return;
      }
      const reachableHunks = [
        ...new Set(hunkLines.map((idx) => Math.max(0, Math.min(maxScroll, idx)))),
      ].sort((a, b) => a - b);
      if (str === 'n' && reachableHunks.length > 0) {
        const cur = dm.scrollOffset || 0;
        const nextHunk = reachableHunks.find((idx) => idx > cur);
        dm.scrollOffset = nextHunk !== undefined ? nextHunk : reachableHunks[0];
        render();
        return;
      }
      if (str === 'N' && reachableHunks.length > 0) {
        const cur = dm.scrollOffset || 0;
        let prevHunk = reachableHunks[reachableHunks.length - 1];
        for (let i = reachableHunks.length - 1; i >= 0; i--) {
          if (reachableHunks[i] < cur) {
            prevHunk = reachableHunks[i];
            break;
          }
        }
        dm.scrollOffset = prevHunk;
        render();
        return;
      }
      if (str === 'd' && canDiffModalOpenDoctor(state, dm)) {
        openSkillInDoctor(dm.item);
        return;
      }
      if (str === 'c') {
        if (!dm.diffResult?.ok) {
          setNotice('warn', 'Cannot copy diff: one or both files could not be read');
          render();
          return;
        }
        const unified = renderUnifiedDiff(dm.diffResult, {
          leftLabel: dm.leftLabel,
          rightLabel: dm.rightLabel,
          changesOnly: dm.changesOnly,
        })
          .map((l) => stripAnsi(l))
          .join('\n');
        const safePayload = redactSensitiveOutput(redactSecretsText(unified));
        copyTextToClipboard(safePayload, {
          onResult: (ok) => {
            setNotice(ok ? 'ok' : 'warn', ok ? 'Copied redacted unified diff to clipboard' : 'Clipboard unavailable');
          },
        });
        return;
      }
      if (isUpKey(key) || str === 'k') {
        dm.scrollOffset = Math.max(0, Math.min(maxScroll, dm.scrollOffset || 0) - 1);
        render();
        return;
      }
      if (isDownKey(key) || str === 'j') {
        dm.scrollOffset = Math.min(maxScroll, (dm.scrollOffset || 0) + 1);
        render();
        return;
      }
      if (key?.name === 'pageup') {
        dm.scrollOffset = Math.max(0, Math.min(maxScroll, dm.scrollOffset || 0) - 10);
        render();
        return;
      }
      if (key?.name === 'pagedown') {
        dm.scrollOffset = Math.min(maxScroll, (dm.scrollOffset || 0) + 10);
        render();
        return;
      }
      if (key?.name === 'home') {
        dm.scrollOffset = 0;
        render();
        return;
      }
      if (key?.name === 'end') {
        dm.scrollOffset = maxScroll;
        render();
        return;
      }
      return;
    }

    // Text preview modal (release notes / changelog / redacted preview / error details)
    if (state.textModal) {
      const tm = state.textModal;
      const maxScroll = Math.max(0, Math.floor(Number(lastHitMap.textModalMaxScroll) || 0));
      if (key?.name === 'escape' || str === 'q' || isEnterKey(key, str)) {
        state.textModal = null;
        render();
        return;
      }
      if (str === 'c') {
        const text = buildRedactedModalText(tm);
        if (!text) {
          setNotice('info', 'Nothing to copy');
          render();
          return;
        }
        copyTextToClipboard(text, {
          onResult: (ok) => {
            setNotice(ok ? 'ok' : 'warn', ok ? 'Copied modal output to clipboard (redacted)' : 'Clipboard unavailable');
          },
        });
        return;
      }
      if (str === 'a') {
        const bundle = buildTextModalBundle(tm);
        openTroubleshootAgentPicker(bundle, {
          title: tm.title,
          ok: typeof tm.title === 'string' && tm.title.startsWith('Error') ? false : undefined,
          lines: tm.lines || [],
        });
        return;
      }
      if (str === 'd' && canTextModalOpenDoctor(state, tm)) {
        openSkillInDoctor(tm.doctorItem);
        return;
      }
      if (str === 'o' && tm.url) {
        openExternalTarget(tm.url);
        state.statusMessage = `Opened ${tm.url}`;
        render();
        return;
      }
      if (isUpKey(key) || str === 'k') {
        tm.scrollOffset = Math.max(0, Math.min(maxScroll, tm.scrollOffset || 0) - 1);
        render();
        return;
      }
      if (isDownKey(key) || str === 'j') {
        tm.scrollOffset = Math.min(maxScroll, (tm.scrollOffset || 0) + 1);
        render();
        return;
      }
      if (key?.name === 'pageup') {
        tm.scrollOffset = Math.max(0, Math.min(maxScroll, tm.scrollOffset || 0) - 8);
        render();
        return;
      }
      if (key?.name === 'pagedown') {
        tm.scrollOffset = Math.min(maxScroll, (tm.scrollOffset || 0) + 8);
        render();
        return;
      }
      if (key?.name === 'home') {
        tm.scrollOffset = 0;
        render();
        return;
      }
      if (key?.name === 'end') {
        tm.scrollOffset = maxScroll;
        render();
        return;
      }
      return;
    }

    // Dedupe Picker overlay
    if (state.picker) {
      const pk = state.picker;
      if (key?.name === 'escape' || str === 'q') {
        state.picker = null;
        state.statusMessage = 'Cancelled';
        render();
        return;
      }
      if (isUpKey(key) || isLeftKey(key) || str === 'k') {
        pk.selected = Math.max(0, pk.selected - 1);
        render();
        return;
      }
      if (isDownKey(key) || isRightKey(key) || str === 'j') {
        pk.selected = Math.min(pk.copies.length - 1, pk.selected + 1);
        render();
        return;
      }
      if (key?.name === 'tab') {
        pk.selected = (pk.selected + (key.shift ? pk.copies.length - 1 : 1)) % pk.copies.length;
        render();
        return;
      }
      if (key?.name === 'home') {
        pk.selected = 0;
        render();
        return;
      }
      if (key?.name === 'end') {
        pk.selected = pk.copies.length - 1;
        render();
        return;
      }
      if (str && /^[1-9]$/.test(str)) {
        const idx = Number(str) - 1;
        if (idx < pk.copies.length) {
          pk.selected = idx;
          render();
        }
        return;
      }
      if (isEnterKey(key, str) || key?.name === 'space') {
        confirmDedupeSelection(pk);
      }
      return;
    }

    // Confirmation overlay (supports ←→ / Tab for buttons, ↑↓ / PgUp / PgDn for scrolling long target lists, and y / n / Esc)
    if (state.confirm) {
      const cf = state.confirm;
      if (typeof cf.selected !== 'number') cf.selected = 0;
      const maxScroll = Math.max(0, Number(lastHitMap.confirmMaxScroll) || 0);
      if (maxScroll > 0 && (isUpKey(key) || str === 'k')) {
        cf.scrollOffset = Math.max(0, (cf.scrollOffset || 0) - 1);
        render();
        return;
      }
      if (maxScroll > 0 && (isDownKey(key) || str === 'j')) {
        cf.scrollOffset = Math.min(maxScroll, (cf.scrollOffset || 0) + 1);
        render();
        return;
      }
      if (maxScroll > 0 && key?.name === 'pageup') {
        cf.scrollOffset = Math.max(0, (cf.scrollOffset || 0) - 5);
        render();
        return;
      }
      if (maxScroll > 0 && key?.name === 'pagedown') {
        cf.scrollOffset = Math.min(maxScroll, (cf.scrollOffset || 0) + 5);
        render();
        return;
      }
      if (maxScroll > 0 && key?.name === 'home') {
        cf.scrollOffset = 0;
        render();
        return;
      }
      if (maxScroll > 0 && key?.name === 'end') {
        cf.scrollOffset = maxScroll;
        render();
        return;
      }
      if (isLeftKey(key) || (maxScroll === 0 && (isUpKey(key) || str === 'k')) || str === 'h') {
        cf.selected = 0;
        render();
        return;
      }
      if (isRightKey(key) || (maxScroll === 0 && (isDownKey(key) || str === 'j')) || str === 'l') {
        cf.selected = 1;
        render();
        return;
      }
      if (key?.name === 'tab') {
        cf.selected = cf.selected === 0 ? 1 : 0;
        render();
        return;
      }
      if (str === 'y' || str === 'Y' || ((isEnterKey(key, str) || key?.name === 'space') && cf.selected === 0)) {
        const fn = cf.onConfirm;
        state.confirm = null;
        await fn();
        return;
      }
      if (str === 'n' || str === 'N' || key?.name === 'escape' || ((isEnterKey(key, str) || key?.name === 'space') && cf.selected === 1)) {
        state.confirm = null;
        state.statusMessage = 'Cancelled';
        render();
        return;
      }
      return;
    }

    // Live output modal
    if (state.modal) {
      const m = state.modal;
      const logTotalH = Math.max(10, (lastRows || stdout.rows || 30) - 3);
      const viewportH = getLogModalViewportHeight(m, logTotalH);
      const maxOff = Math.max(0, (Array.isArray(m.lines) ? m.lines.length : 0) - viewportH);
      if (str === 'c') {
        const text = buildRedactedModalText(m);
        if (!text) {
          setNotice('info', 'No output to copy yet');
          render();
          return;
        }
        copyTextToClipboard(text, {
          onResult: (ok) => {
            setNotice(ok ? 'ok' : 'warn', ok ? 'Copied command output to clipboard (redacted)' : 'Clipboard unavailable');
          },
        });
        return;
      }
      if (!m.running && str === 'a') {
        const bundle = buildModalBundle(m);
        openTroubleshootAgentPicker(bundle, {
          title: m.title,
          ok: m.ok,
          cancelled: m.cancelled,
          exitCode: Number.isInteger(m.exitCode) ? m.exitCode : null,
          signal: m.signal || null,
          lines: m.lines || [],
        });
        return;
      }
      if (m.running && (str === 'x' || str === 'X')) {
        m.controller?.abort();
        render();
        return;
      }
      if (!m.running && m.done && m.ok && m.allowRestart && (str === 'R' || str === 'r')) {
        exitAltScreen();
        const relaunch = spawnSync(process.execPath, [process.argv[1], ...process.argv.slice(2)], {
          stdio: 'inherit',
          shell: false,
        });
        if (relaunch.error) {
          console.error(`[hm] Failed to restart: ${relaunch.error.message}`);
          triggerExit(1);
          return;
        }
        triggerExit(relaunch.status ?? 0);
        return;
      }
      if (isUpKey(key) || str === 'k') {
        scrollLogModal(m, -1, logTotalH);
        render();
        return;
      }
      if (isDownKey(key) || str === 'j') {
        scrollLogModal(m, 1, logTotalH);
        render();
        return;
      }
      if (key?.name === 'pageup') {
        scrollLogModal(m, -Math.max(4, Math.floor(viewportH / 2)), logTotalH);
        render();
        return;
      }
      if (key?.name === 'pagedown') {
        scrollLogModal(m, Math.max(4, Math.floor(viewportH / 2)), logTotalH);
        render();
        return;
      }
      if (key?.name === 'home') {
        m.follow = false;
        m.scrollOffset = 0;
        render();
        return;
      }
      if (str === 'G' || key?.name === 'end') {
        m.follow = true;
        m.scrollOffset = maxOff;
        render();
        return;
      }
      if (!m.running && (isEnterKey(key, str) || key?.name === 'escape' || key?.name === 'space')) {
        const shouldForceRefresh = !m.cancelled && Boolean(m.done);
        if (!shouldForceRefresh) {
          for (const [name, entry] of state.wslScans.entries()) {
            if (entry) state.wslScans.set(name, { ...entry, cached: true });
          }
        }
        state.modal = null;
        await refreshAll(shouldForceRefresh);
      }
      return;
    }

    // Centered Detail Popup overlay (Space / I)
    if (state.detailPopup) {
      const dp = state.detailPopup;
      if (key?.name === 'escape' || key?.name === 'space' || str === ' ' || str === 'I' || str === 'q') {
        state.detailPopup = null;
        render();
        return;
      }
      if (isEnterKey(key, str)) {
        state.detailPopup = null;
        openActionMenu();
        return;
      }
      if (str === 'c') {
        copyDetailPopupContent();
        return;
      }
      if (isUpKey(key) || str === 'k') {
        scrollDetailPopup(-1);
        render();
        return;
      }
      if (isDownKey(key) || str === 'j') {
        scrollDetailPopup(1);
        render();
        return;
      }
      if (key?.name === 'pageup') {
        scrollDetailPopup(-6);
        render();
        return;
      }
      if (key?.name === 'pagedown') {
        scrollDetailPopup(6);
        render();
        return;
      }
      if (key?.name === 'home') {
        dp.scroll = 0;
        render();
        return;
      }
      if (key?.name === 'end') {
        dp.scroll = Math.max(0, Math.floor(Number(lastHitMap.detailPopupMaxScroll) || 0));
        render();
        return;
      }
      return;
    }

    // Global navigation & shortcuts
    if (str === 'q') {
      triggerExit(0);
      return;
    }
    if (key?.name === 'escape' && pendingReleaseNotesReqId !== 0) {
      releaseNotesTracker.invalidate();
      pendingReleaseNotesReqId = 0;
      state.statusMessage = 'Cancelled release notes fetch';
      render();
      return;
    }
    if (key?.name === 'escape' && (state.notice || state.toast)) {
      clearToastTimer();
      state.notice = null;
      state.toast = null;
      render();
      return;
    }
    if (key?.name === 'escape' && state.filter) {
      state.filter = '';
      state.statusMessage = 'Filter cleared';
      render();
      return;
    }
    if (key?.name === 'escape' && state.batchSelected instanceof Set && state.batchSelected.size > 0) {
      clearBatchSelection(state);
      setNotice('info', 'Selection cleared');
      render();
      return;
    }
    if (str === 'N') {
      openNoticesModal();
      return;
    }
    if (str === ':' || (key?.ctrl && key.name === 'p')) {
      openCommandPalette();
      return;
    }
    if (str === 'P' || str === ',') {
      openSettingsModal();
      return;
    }
    if (str === 'V') {
      toggleViewModeAction();
      return;
    }
    if (key?.name === 'space' || str === ' ' || str === 'I') {
      openDetailPopup();
      return;
    }
    if (key?.ctrl && key.name === 'u') {
      confirmSelfUpdate();
      return;
    }
    if (str === '/') {
      state.filtering = true;
      render();
      return;
    }
    if (str === '?') {
      state.showHelp = true;
      state.helpScroll = 0;
      render();
      return;
    }
    if (isEnterKey(key, str)) {
      openActionMenu();
      return;
    }
    if (str && /^[1-9]$/.test(str)) {
      const visible = getVisibleTabs(state);
      const idx = Number(str) - 1;
      if (idx < visible.length) {
        selectVisibleTab(idx);
        render();
      }
      return;
    }
    if (key?.name === 'tab' || isRightKey(key)) {
      const visible = getVisibleTabs(state);
      if (visible.length > 0) {
        const cur = clampTabIndex(state.tab, state);
        const nextIdx = (cur + (key?.shift ? visible.length - 1 : 1)) % visible.length;
        selectVisibleTab(nextIdx);
        render();
      }
      return;
    }
    if (isLeftKey(key)) {
      const visible = getVisibleTabs(state);
      if (visible.length > 0) {
        const cur = clampTabIndex(state.tab, state);
        const nextIdx = (cur + visible.length - 1) % visible.length;
        selectVisibleTab(nextIdx);
        render();
      }
      return;
    }

    if (isUpKey(key) || str === 'k') {
      setSelection(state.tab, getActiveSelectionIdx() - 1);
      render();
      return;
    }
    if (isDownKey(key) || str === 'j') {
      setSelection(state.tab, getActiveSelectionIdx() + 1);
      render();
      return;
    }
    if (key?.name === 'pageup') {
      setSelection(state.tab, getActiveSelectionIdx() - 8);
      render();
      return;
    }
    if (key?.name === 'pagedown') {
      setSelection(state.tab, getActiveSelectionIdx() + 8);
      render();
      return;
    }
    if (key?.name === 'home') {
      setSelection(state.tab, 0);
      render();
      return;
    }
    if (key?.name === 'end') {
      setSelection(state.tab, getListForTab(state, state.tab).length - 1);
      render();
      return;
    }
    if (str === '[') {
      const maxInsp = Math.max(0, Math.floor(Number(lastHitMap.inspectorMaxScroll) || 0));
      state.inspectorScroll = Math.max(0, Math.min(maxInsp, state.inspectorScroll || 0) - 2);
      render();
      return;
    }
    if (str === ']') {
      const maxInsp = Math.max(0, Math.floor(Number(lastHitMap.inspectorMaxScroll) || 0));
      state.inspectorScroll = Math.min(maxInsp, (state.inspectorScroll || 0) + 2);
      render();
      return;
    }
    if (str === 'v') {
      const tid = getTabId(state.tab, state);
      const cur = getActiveItem(tid);
      if (tid === 'installed' && cur?.itemKind === 'app') {
        state.statusMessage = `${cur.name} is a desktop app (no CLI release notes) — press [l] to launch`;
        render();
      } else if (tid === 'installed' && (cur?.kind === 'distro' || cur?.kind === 'wsl-lsp')) {
        state.statusMessage = 'Press [w] to scan distro or [Enter] for WSL actions';
        render();
      } else if (tid === 'installed' && cur?.kind === 'wsl-harness') {
        await openReleaseNotesModal(cur.harness);
      } else if (tid === 'installed' && (cur?.itemKind === 'skill' || cur?.itemKind === 'mcp' || cur?.itemKind === 'lsp')) {
        previewEcosystemItem(buildInstalledEcoPreviewItem(cur));
      } else if (tid === 'discover' && cur && cur.discoverKind !== 'cli' && cur.discoverKind !== 'tui') {
        state.statusMessage = `Press [o] to open ${cur.name} homepage or [i] to install`;
        render();
      } else if ((tid === 'installed' || tid === 'discover') && cur) {
        await openReleaseNotesModal(cur);
      } else if (tid === 'doctor' && cur) {
        if (cur.kind === 'config-syntax' && cur.path) {
          previewEcosystemItem({ kind: 'config', name: cur.title, path: cur.path });
        } else if (cur.kind === 'mcp-broken' && (cur.mcp?.configPath || cur.path)) {
          previewEcosystemItem({
            kind: 'mcp',
            name: cur.title,
            path: cur.mcp?.configPath || cur.path,
            mcp: cur.mcp,
          });
        } else if (cur.kind === 'lsp-broken' && (cur.lsp?.configPath || cur.configPath)) {
          previewEcosystemItem({
            kind: 'lsp',
            name: cur.title,
            path: cur.lsp?.configPath || cur.configPath,
            lsp: cur.lsp,
          });
        } else {
          previewDoctorMetadataModal(cur);
        }
      } else if (tid === 'ecosystem' && cur) {
        previewEcosystemItem(cur);
      }
      return;
    }
    if (str === 't') {
      openThemeSelector();
      return;
    }
    if (str === 'M') {
      state.filtering = false;
      state.psModal = true;
      render();
      return;
    }
    if (str === 'g' || (str === 'e' && getTabId(state.tab, state) === 'ecosystem')) {
      const tid = getTabId(state.tab, state);
      const filterDefs = TAB_FILTERS[tid] || [];
      if (filterDefs.length > 1) {
        const curIdx = filterDefs.findIndex((f) => f.id === (state.tabFilter[tid] || 'all'));
        const nextFilter = filterDefs[(curIdx + 1) % filterDefs.length];
        state.tabFilter[tid] = nextFilter.id;
        resetTabSelection(tid);
        state.inspectorScroll = 0;
        state.statusMessage = `Filter: ${nextFilter.label}`;
        render();
      }
      return;
    }
    if (str === 's') {
      const tid = getTabId(state.tab, state);
      const sortDefs = TAB_SORTS[tid] || [];
      if (sortDefs.length > 1) {
        const curIdx = sortDefs.findIndex((s) => s.id === (state.tabSort[tid] || sortDefs[0].id));
        const nextSort = sortDefs[(curIdx + 1) % sortDefs.length];
        state.tabSort[tid] = nextSort.id;
        state.inspectorScroll = 0;
        state.statusMessage = `Sort: ${nextSort.label}`;
        render();
      }
      return;
    }
    if (str === 'r') {
      await refreshAll(true);
      return;
    }
    if (str === 'n') {
      cycleIconModeAction();
      return;
    }
    if (str === 'm') {
      toggleMouseAction();
      return;
    }

    const activeTabId = getTabId(state.tab, state);

    // Tab: Installed (unified CLI · TUI · Desktop Apps · WSL pill on Windows)
    if (activeTabId === 'installed') {
      const item = getActiveItem('installed');
      if (state.tabFilter?.installed === 'wsl') {
        if (str === 'w') {
          const targetDistro = item?.distro?.name || state.wslInfo.distros?.[0]?.name;
          if (targetDistro) await scanTargetWslDistro(targetDistro);
          return;
        }
        if (str === 'S') {
          confirmStopWsl(item?.distro || null);
          return;
        }
        if (str === 'u' && item?.kind === 'wsl-harness') {
          await runInModal(`Updating ${item.harness.name} in WSL (${item.distro.name})`, (onLine, signal) =>
            updateWslHarness(item.harness, onLine, { signal })
          );
          return;
        }
        return;
      }

      if (str === 'b' || str === '*') {
        toggleBatchSelectCurrent();
        return;
      }
      if (str === 'B') {
        const { candidates, allSelected, totalCount } = toggleBatchSelectVisibleOutdated(state);
        if (candidates.length === 0) {
          setNotice('info', 'No outdated or needs-repair host harnesses to select');
          render();
          return;
        }
        setNotice(
          'info',
          allSelected
            ? 'Cleared outdated/repair selection'
            : `Selected ${candidates.length} outdated/repair harness(es) (${totalCount} total)`
        );
        render();
        return;
      }
      if (str === 'a' || str === 'A') {
        await toggleDesktopDetection();
        return;
      }
      if (str === 'o' && item?.homepage) {
        openExternalTarget(item.homepage);
        setNotice('info', `Opened ${item.homepage}`);
        render();
        return;
      }
      if (str === 'l' && item) {
        const appTarget = item.itemKind === 'app' ? item : state.detectDesktopApps ? item.desktopApp : null;
        if (appTarget?.launchAction) {
          const res = launchDesktopApp(appTarget);
          if (res.ok) setNotice('ok', `Launched ${appTarget.name}`);
          else setNotice('error', `Launch failed (${appTarget.name}): ${res.error}`);
        } else {
          state.statusMessage = `${item.name} has no launchable desktop app`;
        }
        render();
        return;
      }
      if (str === 'u') {
        const batchTargets = getSelectedBatchItems(state, 'installed');
        if (batchTargets.length > 0) {
          confirmBatchUpdateInstalled(batchTargets);
          return;
        }
        if (!item) return;
        if (item.itemKind === 'app') {
          state.statusMessage = `${item.name} updates via its desktop app or Store — press [l] to launch`;
          render();
          return;
        }
        if (item.itemKind === 'mcp' || item.itemKind === 'skill' || item.itemKind === 'lsp') {
          state.statusMessage = `${item.name} (${item.itemKind.toUpperCase()}) is managed via Ecosystem or Discover — press [Enter] for actions`;
          render();
          return;
        }
        if (item.health === 'needs-repair') {
          await runInModal(
            `Repairing ${item.name}`,
            (onLine, signal) => repairHostHarness(item, onLine, { runDoctorAfter: true, signal }),
            { commandLabel: item.repairAction?.label || null }
          );
        } else {
          await runInModal(
            `Updating ${item.name}`,
            (onLine, signal) => updateHostHarness(item, onLine, { signal }),
            { commandLabel: item.updateAction?.label || null }
          );
        }
        return;
      }
      if (str === 'x' && item) {
        if (item.itemKind === 'app') {
          state.statusMessage = `${item.name} is a desktop app (no CLI duplicates)`;
          render();
          return;
        }
        openDedupePicker(item);
        return;
      }
      if (str === 'p' && item) {
        if (item.itemKind === 'app') {
          state.statusMessage = `${item.name} is a desktop app (not managed via PATH)`;
          render();
          return;
        }
        confirmAddToPath(item);
        return;
      }
      if (str === 'd' && item) {
        if (item.itemKind === 'app') {
          state.statusMessage = `${item.name} is a desktop app (no native CLI doctor)`;
          render();
          return;
        }
        if (item.itemKind === 'skill') {
          openSkillInDoctor(item);
          return;
        }
        if (item.doctorAction) {
          await runInModal(
            `Running ${item.doctorAction.label}`,
            (onLine, signal) => runNativeDoctor(item, onLine, { signal }),
            { commandLabel: item.doctorAction.label }
          );
        } else {
          state.statusMessage = `${item.name} has no native doctor command`;
          render();
        }
        return;
      }
      if (str === 'U') {
        const targets = getScopedUpdateTargets(state);
        if (targets.length === 0) {
          const hasScope = (state.tabFilter?.installed || 'all') !== 'all' || Boolean(String(state.filter || '').trim());
          if (!hasScope && state.selfUpdate?.updateAvailable) {
            confirmSelfUpdate();
            return;
          }
          state.statusMessage = hasScope
            ? 'No visible outdated harnesses match current filter/search'
            : 'All updatable harnesses are up to date';
          render();
          return;
        }
        const cf = buildScopedUpdateAllConfirm(state, targets);
        const cmdSummary = targets.map((t) => t.updateAction?.label).filter(Boolean).join(' && ');
        state.confirm = {
          title: cf.title,
          scrollOffset: 0,
          lines: cf.lines,
          onConfirm: async () => {
            await runInModal(
              cf.title,
              async (onLine, signal) => {
                let allOk = true;
                for (const h of targets) {
                  if (signal.aborted) return { ok: false, cancelled: true };
                  onLine(`\n=== ${h.name} (${h.installedVersion || '—'} → ${h.latestVersion || '—'}) ===`, false);
                  const r = await updateHostHarness(h, onLine, { signal });
                  if (!r.ok) allOk = false;
                  if (r.cancelled) return { ok: false, cancelled: true };
                }
                return { ok: allOk };
              },
              { commandLabel: cmdSummary || null }
            );
          },
        };
        render();
        return;
      }
    }

    // Tab: Discover (CLIs, TUIs, Desktop Apps, Utilities, MCP servers, Skills packs, LSPs)
    if (activeTabId === 'discover') {
      if (str === 'b' || str === '*') {
        toggleBatchSelectCurrent();
        return;
      }
      if (str === 'B') {
        const visibleInstallable = getListForTab(state, 'discover').filter((it) =>
          isBatchSelectableItem('discover', it)
        );
        const capped = visibleInstallable.slice(0, 10);
        if (capped.length === 0) {
          setNotice('info', 'No installable Discover items visible to select');
          render();
          return;
        }
        if (!(state.batchSelected instanceof Set)) state.batchSelected = new Set();
        const allSelected = capped.every((it) => state.batchSelected.has(batchKeyForItem('discover', it)));
        for (const it of capped) {
          const k = batchKeyForItem('discover', it);
          if (allSelected) state.batchSelected.delete(k);
          else state.batchSelected.add(k);
        }
        const totalCount = getSelectedBatchItems(state, 'discover').length;
        setNotice(
          'info',
          allSelected
            ? 'Cleared visible Discover selection'
            : `Selected ${capped.length} installable item(s)${visibleInstallable.length > 10 ? ' (capped at 10)' : ''} (${totalCount} total)`
        );
        render();
        return;
      }
      if ((str === 'c' || str === 'C') && state.tabFilter?.discover === 'skill') {
        const order = ['all', ...SKILL_CATEGORIES.map((sc) => sc.slug)];
        const curIdx = Math.max(0, order.indexOf(state.discoverSkillCategory || 'all'));
        const nextIdx = (curIdx + (str === 'C' ? order.length - 1 : 1)) % order.length;
        state.discoverSkillCategory = order[nextIdx];
        resetTabSelection('discover');
        state.inspectorScroll = 0;
        const lbl =
          state.discoverSkillCategory === 'all'
            ? 'All'
            : SKILL_CATEGORIES.find((sc) => sc.slug === state.discoverSkillCategory)?.label || state.discoverSkillCategory;
        state.statusMessage = `Skill category: ${lbl}`;
        render();
        return;
      }
      if (str === 'H' || str === 'h') {
        state.discoverHideInstalled = !state.discoverHideInstalled;
        resetTabSelection('discover');
        state.inspectorScroll = 0;
        state.statusMessage = state.discoverHideInstalled ? 'Showing available items only' : 'Showing all Discover items';
        render();
        return;
      }
      if (str === 'L') {
        const steps = [10, 20, 0];
        const curIdx = steps.indexOf(state.discoverLimit);
        const nextLimit = steps[(curIdx + 1) % steps.length];
        const res = persistConfig({ discoverLimitPerCategory: nextLimit });
        if (res?.ok) {
          state.discoverLimit = nextLimit;
          resetTabSelection('discover');
          applyConfigState(res.config || loadConfig());
          state.statusMessage =
            state.discoverLimit > 0 ? `Discover cap: top ${state.discoverLimit} per category` : 'Discover cap: showing all items';
        }
        render();
        return;
      }
      const item = getActiveItem('discover');
      if (str === 'o' && item?.homepage) {
        openExternalTarget(item.homepage);
        setNotice('info', `Opened ${item.homepage}`);
        render();
        return;
      }
      if (str === 'i') {
        const batchTargets = getSelectedBatchItems(state, 'discover');
        if (batchTargets.length > 0) {
          confirmBatchInstallDiscover(batchTargets);
          return;
        }
        if (!item) return;
        if (!item.defaultInstall?.cmd) {
          if (item.homepage) {
            openExternalTarget(item.homepage);
            setNotice('info', `Opened download page for ${item.name} (${item.homepage})`);
          } else {
            setNotice('warn', `${item.name} requires manual installation`);
          }
          render();
          return;
        }
        state.confirm = {
          title: `Install ${item.name}`,
          lines: [
            `Item:    ${c.bold(theme.text(item.name))} (${item.vendor} · ${item.category})`,
            `Command: ${theme.accent2(item.defaultInstall.label)}`,
          ],
          onConfirm: async () => {
            await runInModal(
              `Installing ${item.name}`,
              (onLine, signal) => installDiscoverHarness(item, onLine, { signal }),
              { commandLabel: item.defaultInstall?.label || null }
            );
          },
        };
        render();
        return;
      }
    }

    // Tab: Doctor & Cleanup
    if (activeTabId === 'doctor') {
      const item = getActiveItem('doctor');
      if (str === 'B') {
        await runBatchNativeDoctors();
        return;
      }
      if (str === 'R') {
        copyRedactedDoctorReport();
        return;
      }
      if (str === 'K' && item?.kind === 'cache-bloat' && item.harness && item.pruneTarget?.canPrune) {
        confirmPruneHarnessCache(item.harness, item);
        return;
      }
      if (str === 'f' && (item?.kind === 'arch' || item?.kind === 'arch-mismatch') && item.harness) {
        confirmFixArch(item.harness);
        return;
      }
      if (str === 'f' && item?.kind === 'stale-lock') {
        confirmRemoveStaleLock(item);
        return;
      }
      if (str === 'f' && item?.kind === 'repair' && item.harness) {
        const h = item.harness;
        state.confirm = {
          title: `Repair ${h.name}`,
          lines: [
            `Harness:  ${c.bold(theme.text(h.name))}`,
            `Command:  ${theme.accent2(h.repairAction?.label || 'manual')}`,
            h.doctorAction ? `Verify:   Runs ${theme.accent2(h.doctorAction.label)} afterward` : '',
            h.healthDetail ? `Log hint: ${theme.warn(h.healthDetail)}` : '',
          ].filter(Boolean),
          onConfirm: async () => {
            await runInModal(
              `Repairing ${h.name}`,
              (onLine, signal) => repairHostHarness(h, onLine, { runDoctorAfter: true, signal }),
              { commandLabel: h.repairAction?.label || null }
            );
          },
        };
        render();
        return;
      }
      if (str === 'F') {
        const broken = state.harnesses.filter((h) => h.installed && h.health === 'needs-repair' && h.repairAction?.cmd);
        if (broken.length === 0) {
          state.statusMessage = 'No broken harnesses need repair';
          render();
          return;
        }
        state.confirm = {
          title: `Repair ${broken.length} harness(es)`,
          lines: broken.map((h) => `• ${c.bold(theme.text(h.name))} → ${theme.accent2(h.repairAction.label)}`),
          onConfirm: async () => {
            await runInModal(`Repairing ${broken.length} harness(es)`, async (onLine, signal) => {
              let allOk = true;
              for (const h of broken) {
                if (signal.aborted) return { ok: false, cancelled: true };
                const r = await repairHostHarness(h, onLine, { runDoctorAfter: true, signal });
                if (!r.ok) allOk = false;
                if (r.cancelled) return { ok: false, cancelled: true };
              }
              return { ok: allOk };
            });
          },
        };
        render();
        return;
      }
      if (str === 'o') {
        if (
          (item?.kind === 'config-syntax' ||
            item?.kind === 'mcp-broken' ||
            item?.kind === 'lsp-broken' ||
            item?.kind === 'cache-bloat') &&
          item.path
        ) {
          openExternalTarget(item.path, true);
          setNotice('info', `Opened ${path.basename(item.path)}`);
          render();
        } else if (item?.harness?.doctorAction) {
          const h = item.harness;
          await runInModal(`Running ${h.doctorAction.label}`, (onLine, signal) =>
            runNativeDoctor(h, onLine, { signal })
          );
        } else if (item?.path) {
          openExternalTarget(item.path, true);
          setNotice('info', `Opened ${path.basename(item.path)}`);
          render();
        } else {
          state.statusMessage = 'Selected item has no file or native doctor command';
          render();
        }
        return;
      }
      if (str === 'i' && item) {
        if (item.kind === 'mcp-broken') {
          jumpToDiscoverForInstall('mcp', item.discoverQuery || item.mcp?.name || '');
          return;
        }
        if (item.kind === 'lsp-broken' || item.kind === 'lsp-off-path') {
          jumpToDiscoverForInstall('lsp', item.discoverQuery || item.lsp?.command || item.lsp?.name || '');
          return;
        }
      }
      if (str === 'x' && item?.harness?.duplicates?.length) {
        openDedupePicker(item.harness);
        return;
      }
      if (str === 'p' && item) {
        if (item.kind === 'lsp-off-path' && item.addPathDir) {
          confirmAddDirToPath(item.addPathDir, item.lsp?.name || item.title);
          return;
        }
        if (item.harness && !item.harness.inPath) {
          confirmAddToPath(item.harness);
          return;
        }
        if (item.addPathDir) {
          confirmAddDirToPath(item.addPathDir, item.title);
          return;
        }
      }
      if (str === 'd' && item?.kind === 'duplicate' && item.duplicate?.removeAction) {
        const dup = item.duplicate;
        state.confirm = {
          title: `Remove duplicate ${item.harness.name}`,
          lines: [
            `Kept:    ${theme.ok(item.harness.source)} (${item.harness.activePath})`,
            `Remove:  ${theme.warn(dup.source)} (${dup.sizeBytes ? formatBytes(dup.sizeBytes) : dup.path})`,
            `Action:  ${theme.accent2(dup.removeAction.label)}`,
          ],
          onConfirm: async () => {
            await runInModal(`Removing duplicate ${item.harness.name}`, (onLine, signal) =>
              removeInstallAction(dup.removeAction, onLine, { signal })
            );
          },
        };
        render();
        return;
      }
      if (str === 'D' && item?.harness) {
        const target = item.harness;
        const removable = (target.duplicates || []).filter((d) => d.removeAction);
        if (removable.length > 0) {
          state.confirm = {
            title: `Deduplicate ${target.name} (${removable.length} copies)`,
            lines: [
              `Kept: ${theme.ok(target.source)} (${target.activePath})`,
              '',
              ...removable.map((d) => `• ${theme.warn(d.source)} → ${theme.accent2(d.removeAction.label)}`),
            ],
            onConfirm: async () => {
              await runInModal(`Deduplicating ${target.name}`, async (onLine, signal) => {
                let allOk = true;
                for (const d of removable) {
                  if (signal.aborted) return { ok: false, cancelled: true };
                  onLine(`\n=== Removing ${d.source} ===`, false);
                  const r = await removeInstallAction(d.removeAction, onLine, { signal });
                  if (!r.ok) allOk = false;
                  if (r.cancelled) return { ok: false, cancelled: true };
                }
                return { ok: allOk };
              });
            },
          };
          render();
        }
        return;
      }
      if (str === 'c' || str === 'C') {
        const includeDirs = str === 'C';
        const keepLatestOld = !includeDirs && Boolean(loadConfig().keepLatestOldBackup);
        const candidates = state.artifacts.filter((a) => includeDirs || !a.isDirectory);
        if (candidates.length === 0) {
          state.statusMessage = 'No matching artifacts to clean';
          render();
          return;
        }
        const totalSize = candidates.reduce((n, a) => n + (a.sizeBytes || 0), 0);
        state.confirm = {
          title: includeDirs
            ? `Purge all ${candidates.length} artifact(s) (${formatBytes(totalSize)})`
            : `Clean .old backups (${keepLatestOld ? 'keeps 1 newest per binary' : 'all'})`,
          lines: [
            ...candidates.slice(0, 6).map((a) => `• ${theme.accent2(a.name)} (${formatBytes(a.sizeBytes)})`),
            keepLatestOld ? theme.muted('Smart retention ON: keeps newest .old per binary for rollback (use [C] to purge all).') : '',
          ].filter(Boolean),
          onConfirm: async () => {
            const res = cleanLeftoverArtifacts(state.artifacts, { includeDirs, keepLatestOld });
            if (res.errors?.length) {
              showErrorDetails(
                'Clean artifacts',
                res.errors,
                'Locked .old binaries (EBUSY/EPERM) cannot be deleted while an old process still holds them.'
              );
            } else if (res.removedCount === 0 && res.keptCount > 0) {
              setNotice(
                'warn',
                `Kept ${res.keptCount} newest .old backup for rollback — press [C] or Enter→Delete to remove it.`
              );
            } else {
              const keptNote = res.keptCount ? ` (kept ${res.keptCount} latest for rollback)` : '';
              setNotice('ok', `Cleaned ${res.removedCount} artifact(s), freed ${formatBytes(res.freedBytes)}${keptNote}`);
            }
            await refreshAll(false);
          },
        };
        render();
        return;
      }
    }

    // Tab: Ecosystem (3-pane stack explorer)
    if (activeTabId === 'ecosystem') {
      const item = getActiveItem('ecosystem');
      if (str === 'G') {
        state.ecosystemGroupedMcp = !state.ecosystemGroupedMcp;
        resetTabSelection('ecosystem');
        state.inspectorScroll = 0;
        state.statusMessage = state.ecosystemGroupedMcp ? 'MCP view: grouped sync matrix' : 'MCP view: flat list';
        render();
        return;
      }
      if (str === 'H') {
        state.ecosystemHideUnconfigured = !state.ecosystemHideUnconfigured;
        resetTabSelection('ecosystem');
        state.inspectorScroll = 0;
        state.statusMessage = state.ecosystemHideUnconfigured ? 'Configs: hiding unconfigured' : 'Configs: showing all';
        render();
        return;
      }
      if (str === 'b') {
        const harnesses = getEcosystemHarnesses(state);
        const curIdx = harnesses.indexOf(state.ecosystemHarnessPivot || 'all');
        const nextPivot = harnesses[(curIdx + 1) % harnesses.length] || 'all';
        state.ecosystemHarnessPivot = nextPivot;
        resetTabSelection('ecosystem');
        state.inspectorScroll = 0;
        state.statusMessage = nextPivot === 'all' ? 'Harness filter: All tools' : `Harness filter: ${nextPivot}`;
        render();
        return;
      }
      if (str === 'o' && item) {
        openEcosystemItemTarget(item);
        return;
      }
      if (str === 'p' && item?.kind === 'lsp') {
        const l = item.lsp || {};
        const label = l.name || item.name || 'LSP';
        const isBroken = Boolean(l.broken || l.status === 'broken' || l.status === 'missing');
        const isWsRel = Boolean(l.workspaceRelative || l.status === 'workspace-relative');
        const addDir = !isBroken && !isWsRel && !l.inPath ? resolveResolvablePathDir(l.path, false) : null;
        if (addDir) {
          confirmAddDirToPath(addDir, label);
        } else if (isWsRel) {
          state.statusMessage = `${label} is workspace-relative (not managed via global PATH)`;
          render();
        } else if (isBroken) {
          state.statusMessage = `${label} binary is missing or broken (no folder to add to PATH)`;
          render();
        } else if (!l.inPath) {
          state.statusMessage = `${label} is off PATH, but its binary folder could not be resolved`;
          render();
        } else {
          state.statusMessage = `${label} is already on PATH`;
          render();
        }
        return;
      }
      if (str === 'i' && item) {
        if (item.kind === 'lsp') {
          jumpToDiscoverForInstall('lsp', item.lsp?.name || item.lsp?.command || item.name);
        } else if (item.kind === 'mcp' || item.kind === 'mcp-group') {
          jumpToDiscoverForInstall('mcp', item.mcpGroup?.displayName || item.mcp?.name || item.name);
        } else if (item.kind === 'skill') {
          jumpToDiscoverForInstall('skill', item.skill?.name || item.name);
        } else {
          jumpToDiscoverForInstall('cli', item.config?.name || item.name);
        }
        return;
      }
      if (str === 'd' && item?.kind === 'skill') {
        const sk = item.skill || {};
        const allPaths = Array.isArray(sk.paths) && sk.paths.length ? sk.paths : item.path ? [item.path] : [];
        const targetPath = allPaths.length > 1 ? allPaths[1] : allPaths[0];
        if (targetPath) {
          confirmRemoveSkillCopy(targetPath, item);
        }
        return;
      }
    }
  }

  if (opts.initialState && typeof opts.initialState === 'object') {
    if (opts.initialState.harnesses && !opts.initialState.doctorDiagnostics) {
      recomputeDoctorDiagnostics();
    }
    if (
      (opts.initialState.harnesses || opts.initialState.ecosystem || opts.initialState.utilities) &&
      !opts.initialState.discoverCatalog
    ) {
      rebuildDiscoverCatalog();
    }
  }

  if (opts.skipInitialRefresh) {
    state.loading = false;
    render();
  } else {
    await refreshAll(false, { deferBackgroundScans: true });
  }

  return {
    state,
    render,
    exit: triggerExit,
    exitAltScreen,
    getLastHitMap: () => lastHitMap,
    refreshAll,
    waitForBackgroundHydration: () => bgHydrationPromise,
    waitForExit: () => exitPromise,
  };
}
