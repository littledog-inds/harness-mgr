import { ASK_AGENT_IDS, DEFAULT_CONFIG, normalizeConfig } from '../../config.js';

export const ICON_MODES = ['auto', 'nerd', 'unicode', 'ascii'];
export const DISCOVER_LIMIT_OPTIONS = [5, 10, 15, 20, 30, 0];
export const NETWORK_TIMEOUT_OPTIONS = [null, 5000, 10000, 15000, 30000, 60000, 120000];
export const VIEW_MODES = ['simple', 'full'];
export const DENSITY_MODES = ['comfortable', 'compact'];
export const ASK_AGENT_OPTIONS = ['prompt', ...ASK_AGENT_IDS];
export const INSPECTOR_MODES = [null, 'popup', 'split'];
export const TRI_BOOL_MODES = [null, true, false];

export const SETTINGS_CATEGORIES = [
  {
    id: 'view',
    label: 'View & Chrome',
    shortLabel: 'View',
    hint: 'View preset, inspector layout, row density, and header status chips.',
  },
  {
    id: 'tabs',
    label: 'Tabs',
    shortLabel: 'Tabs',
    hint: 'Choose which tabs appear in the top bar (Installed is always visible).',
  },
  {
    id: 'appearance',
    label: 'Appearance',
    shortLabel: 'Look',
    hint: 'Color theme, No-Color Mode, icon set, reduced motion, mouse support, hover, and taskbar progress (OSC 9;4).',
  },
  {
    id: 'updates',
    label: 'Updates & Harnesses',
    shortLabel: 'Updates',
    hint: 'Desktop app detection, .old backup retention, version pins, and ignored harnesses.',
  },
  {
    id: 'advanced',
    label: 'Catalog & Advanced',
    shortLabel: 'Adv',
    hint: 'Discover limits, custom registry URL, Welcome screen, config.json, and reset.',
  },
  { id: 'shortcuts', label: 'Shortcuts', shortLabel: 'Keys', hint: 'Rebind or reset global and per-tab shortcuts.' },
];

export const CATEGORY_MAP = new Map(SETTINGS_CATEGORIES.map((cat) => [cat.id, cat]));
export const MAX_URL_INPUT_LEN = 512;
export const MAX_SEARCH_QUERY_LEN = 128;

export function formatBooleanOverride(saved, effective, source) {
  const savedLabel = saved ? 'ON' : 'OFF';
  if (!source) return savedLabel;
  const label = effective ? 'ON' : 'OFF';
  return effective === saved ? `${label} (${source})` : `${label} (${source}; saved: ${savedLabel})`;
}

export function formatIconMode(val) {
  if (val === 'nerd' || val === 'unicode' || val === 'ascii') return val;
  return 'auto';
}

export function formatViewMode(val) {
  return val === 'full' ? 'Full' : 'Simple';
}

export function formatDensity(val) {
  return val === 'compact' ? 'Compact' : 'Comfortable';
}

export function normalizeIgnoredList(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const norm = entry.trim().toLowerCase();
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

export function formatDiscoverLimit(val) {
  const n = typeof val === 'number' && Number.isFinite(val) ? val : DEFAULT_CONFIG.discoverLimitPerCategory;
  return n === 0 ? 'All (0)' : String(n);
}

export function formatNetworkTimeout(val) {
  if (typeof val !== 'number' || !Number.isFinite(val) || val <= 0) return 'Auto';
  return val % 1000 === 0 ? `${val / 1000}s` : `${Math.round(val)}ms`;
}

export function formatTriBool(val, inheritedDefault) {
  if (val === true) return 'ON';
  if (val === false) return 'OFF';
  return `Auto (${inheritedDefault ? 'ON' : 'OFF'})`;
}

export function formatTriInspector(val, inheritedDefault) {
  if (val === 'split') return 'Split';
  if (val === 'popup') return 'Popup';
  return `Auto (${inheritedDefault === 'split' ? 'Split' : 'Popup'})`;
}

export function cloneUiSnapshot(rawUi) {
  const src = rawUi && typeof rawUi === 'object' && !Array.isArray(rawUi) ? rawUi : {};
  const tabs = src.tabs && typeof src.tabs === 'object' && !Array.isArray(src.tabs) ? src.tabs : {};
  return {
    showRamChip: src.showRamChip === true || src.showRamChip === false ? src.showRamChip : null,
    showDoctorChip: src.showDoctorChip === true || src.showDoctorChip === false ? src.showDoctorChip : null,
    showWslChip: src.showWslChip === true || src.showWslChip === false ? src.showWslChip : null,
    showThemeHint: src.showThemeHint === true || src.showThemeHint === false ? src.showThemeHint : null,
    inspectorMode: src.inspectorMode === 'split' || src.inspectorMode === 'popup' ? src.inspectorMode : null,
    tabs: {
      discover: tabs.discover === true || tabs.discover === false ? tabs.discover : null,
      doctor: tabs.doctor === true || tabs.doctor === false ? tabs.doctor : null,
      ecosystem: tabs.ecosystem === true || tabs.ecosystem === false ? tabs.ecosystem : null,
    },
  };
}

export function cloneConfigSnapshot(config = {}) {
  const normalized = normalizeConfig(config);
  return {
    ...normalized,
    ui: cloneUiSnapshot(normalized.ui),
    pinnedVersions: { ...normalized.pinnedVersions },
    ignoredHarnesses: [...normalized.ignoredHarnesses],
    pinnedSkillOverrides: { ...normalized.pinnedSkillOverrides },
    updateOverrides: { ...normalized.updateOverrides },
    customHarnesses: [...normalized.customHarnesses],
  };
}

export function ensureUiSnapshot(sm) {
  if (!sm.configSnapshot || typeof sm.configSnapshot !== 'object') {
    sm.configSnapshot = cloneConfigSnapshot(DEFAULT_CONFIG);
  }
  if (!sm.configSnapshot.ui || typeof sm.configSnapshot.ui !== 'object') {
    sm.configSnapshot.ui = cloneUiSnapshot(null);
  }
  if (!sm.configSnapshot.ui.tabs || typeof sm.configSnapshot.ui.tabs !== 'object') {
    sm.configSnapshot.ui.tabs = { discover: null, doctor: null, ecosystem: null };
  }
  return sm.configSnapshot.ui;
}

export function getClampedCategoryIdx(sm) {
  const raw = Number.isFinite(sm?.categoryIdx) ? Math.floor(sm.categoryIdx) : 0;
  return Math.max(0, Math.min(raw, SETTINGS_CATEGORIES.length - 1));
}
