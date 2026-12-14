import { filterShortcuts, shortcutRows } from '../settings-shortcuts.js';
import { DEFAULT_CONFIG, resolveEffectiveUi } from '../../config.js';
import { HOVER_MODES } from '../../config-values.js';
import { sanitizeText, getTheme } from '../../ansi.js';
import { fuzzyScore } from '../palette.js';
import {
  ASK_AGENT_OPTIONS,
  DENSITY_MODES,
  ICON_MODES,
  INSPECTOR_MODES,
  SETTINGS_CATEGORIES,
  TRI_BOOL_MODES,
  VIEW_MODES,
  cloneConfigSnapshot,
  formatBooleanOverride,
  formatDensity,
  formatIconMode,
  formatNetworkTimeout,
  formatTriBool,
  formatTriInspector,
  formatViewMode,
  getClampedCategoryIdx,
  normalizeIgnoredList,
} from './schema.js';
import {
  buildAdvancedNetworkRows,
  buildAdvancedPrivacyRows,
  buildAdvancedToolsRows,
} from './rows-advanced.js';

function overrideSource(source, fallback) {
  return typeof source === 'string' && source.trim() ? source.trim() : fallback;
}

function resolveRowContext(sm, currentThemeName) {
  const cfg = sm?.configSnapshot ? cloneConfigSnapshot(sm.configSnapshot) : cloneConfigSnapshot(DEFAULT_CONFIG);
  const overrides = sm?.sessionOverrides;
  const ov = overrides && typeof overrides === 'object' && !Array.isArray(overrides) ? overrides : {};
  const effective = resolveEffectiveUi(cfg, ov);
  const isFullPreset = effective.viewMode === 'full';
  const ui = cfg.ui;
  const themeLabel = sanitizeText(currentThemeName || getTheme()?.name || cfg.theme || DEFAULT_CONFIG.theme);
  const pinnedEntries = Object.entries(cfg.pinnedVersions || {});
  const ignoredList = normalizeIgnoredList(cfg.ignoredHarnesses);
  const customList = Array.isArray(cfg.customHarnesses) ? cfg.customHarnesses : [];
  const overrideEntries = Object.entries(cfg.updateOverrides || {});
  const skillPinCount = Object.keys(cfg.pinnedSkillOverrides || {}).length;
  const limit = cfg.discoverLimitPerCategory;
  const discoverLimit = Number.isFinite(limit) ? limit : DEFAULT_CONFIG.discoverLimitPerCategory;
  const discoverCategoryBreakdown = cfg.discoverCategoryBreakdown !== false;
  const iconVal = formatIconMode(cfg.icons);

  const viewSource = overrideSource(ov.viewModeSource, 'CLI flag');
  const viewDisplay = effective.isCliViewOverride
    ? `${formatViewMode(effective.viewMode)} (${viewSource})`
    : formatViewMode(cfg.viewMode);

  const hasThemeOverride = typeof ov.theme === 'string' && ov.theme.trim().length > 0;
  const themeSource = overrideSource(ov.themeSource, 'session override');
  const effectiveThemeId = hasThemeOverride ? ov.theme.trim() : cfg.theme || DEFAULT_CONFIG.theme;
  const themeDisplay = hasThemeOverride ? `${themeLabel} (${themeSource})` : themeLabel;

  const hasNoColorOverride = typeof ov.noColor === 'boolean';
  const noColorSource = overrideSource(ov.noColorSource, 'session override');
  const noColorLocked = hasNoColorOverride ? ov.noColorLocked !== false : false;
  const savedNoColor = Boolean(cfg.noColor);
  const effectiveNoColor = hasNoColorOverride ? ov.noColor : savedNoColor;
  const noColorDisplay = formatBooleanOverride(savedNoColor, effectiveNoColor, hasNoColorOverride ? noColorSource : null);

  const rawIconOverride = ov.icons || ov.iconOverride || null;
  const hasIconsOverride = typeof rawIconOverride === 'string' && ICON_MODES.includes(rawIconOverride);
  const iconsSource = overrideSource(ov.iconsSource, 'CLI flag');
  const effectiveIcons = hasIconsOverride ? rawIconOverride : iconVal;
  const resolvedActiveIcon =
    typeof sm?.activeIconMode === 'string' && ['nerd', 'unicode', 'ascii'].includes(sm.activeIconMode)
      ? sm.activeIconMode
      : null;
  const iconsDisplay = hasIconsOverride
    ? `${effectiveIcons} (${iconsSource})`
    : iconVal === 'auto' && resolvedActiveIcon
      ? `auto (${resolvedActiveIcon})`
      : iconVal;

  const hasMouseOverride = typeof ov.mouse === 'boolean';
  const mouseSource = overrideSource(ov.mouseSource, 'CLI flag');
  const savedMouse = Boolean(cfg.mouse);
  const effectiveMouse = hasMouseOverride ? ov.mouse : savedMouse;
  const mouseDisplay = (effectiveMouse ? 'ON' : 'OFF') + (hasMouseOverride ? ` (${mouseSource})` : '');

  const hasOscOverride = typeof ov.oscProgress === 'boolean';
  const oscSource = overrideSource(ov.oscProgressSource, 'session override');
  const oscLocked = hasOscOverride ? ov.oscProgressLocked !== false : false;
  const savedOsc = Boolean(cfg.oscProgress);
  const effectiveOsc = hasOscOverride ? ov.oscProgress : savedOsc;
  const oscDisplay = formatBooleanOverride(savedOsc, effectiveOsc, hasOscOverride ? oscSource : null);

  const savedTimeout = typeof cfg.networkTimeout === 'number' ? cfg.networkTimeout : null;
  const hasTimeoutOverride = typeof ov.networkTimeout === 'number' && Number.isFinite(ov.networkTimeout);
  const timeoutSource = overrideSource(ov.networkTimeoutSource, 'session override');
  const timeoutLocked = hasTimeoutOverride ? ov.networkTimeoutLocked !== false : false;
  const effectiveTimeout = hasTimeoutOverride ? ov.networkTimeout : savedTimeout;
  const timeoutDisplay = !hasTimeoutOverride
    ? formatNetworkTimeout(savedTimeout)
    : effectiveTimeout === savedTimeout
      ? `${formatNetworkTimeout(effectiveTimeout)} (${timeoutSource})`
      : `${formatNetworkTimeout(effectiveTimeout)} (${timeoutSource}; saved: ${formatNetworkTimeout(savedTimeout)})`;

  const savedOffline = Boolean(cfg.offlineMode);
  const hasOfflineOverride = typeof ov.offlineMode === 'boolean';
  const offlineSource = overrideSource(ov.offlineModeSource, 'session override');
  const offlineLocked = hasOfflineOverride ? ov.offlineModeLocked !== false : false;
  const effectiveOffline = hasOfflineOverride ? ov.offlineMode : savedOffline;
  const offlineDisplay = formatBooleanOverride(savedOffline, effectiveOffline, hasOfflineOverride ? offlineSource : null);

  const savedGithubToken = cfg.useGithubToken !== false;
  const hasGithubTokenOverride = typeof ov.useGithubToken === 'boolean';
  const githubTokenSource = overrideSource(ov.useGithubTokenSource, 'session override');
  const githubTokenLocked = hasGithubTokenOverride ? ov.useGithubTokenLocked !== false : false;
  const effectiveGithubToken = hasGithubTokenOverride ? ov.useGithubToken : savedGithubToken;
  const githubTokenDisplay = formatBooleanOverride(
    savedGithubToken,
    effectiveGithubToken,
    hasGithubTokenOverride ? githubTokenSource : null
  );

  return {
    cfg, effective, isFullPreset, ui, pinnedEntries, ignoredList, customList, overrideEntries,
    skillPinCount, discoverLimit, discoverCategoryBreakdown, iconVal, viewSource, viewDisplay,
    hasThemeOverride, themeSource, effectiveThemeId, themeDisplay, hasNoColorOverride, noColorSource,
    noColorLocked, savedNoColor, effectiveNoColor, noColorDisplay, hasIconsOverride, iconsSource,
    effectiveIcons, iconsDisplay, hasMouseOverride, mouseSource, savedMouse, effectiveMouse,
    mouseDisplay, hasOscOverride, oscSource, oscLocked, savedOsc, effectiveOsc, oscDisplay,
    savedTimeout, hasTimeoutOverride, timeoutSource, timeoutLocked, effectiveTimeout, timeoutDisplay,
    savedOffline, hasOfflineOverride, offlineSource, offlineLocked, effectiveOffline, offlineDisplay,
    savedGithubToken, hasGithubTokenOverride, githubTokenSource, githubTokenLocked,
    effectiveGithubToken, githubTokenDisplay,
  };
}

function buildViewRows(ctx) {
  const { cfg, effective, isFullPreset, ui, viewSource, viewDisplay } = ctx;
  return [
    {
      key: 'viewMode',
      categoryId: 'view',
      section: 'View & Chrome',
      kind: 'enum',
      options: VIEW_MODES,
      label: 'View Mode',
      value: cfg.viewMode,
      effectiveValue: effective.viewMode,
      displayValue: viewDisplay,
      defaultValue: DEFAULT_CONFIG.viewMode,
      resetPatch: { viewMode: DEFAULT_CONFIG.viewMode },
      modified: cfg.viewMode !== DEFAULT_CONFIG.viewMode,
      isCliOverride: effective.isCliViewOverride,
      isSessionOverride: effective.isCliViewOverride,
      overrideSource: effective.isCliViewOverride ? viewSource : null,
      overrideLocked: false,
      keywords: ['view', 'mode', 'simple', 'full', 'preset', 'layout', 'cli', 'chrome'],
      hint: effective.isCliViewOverride
        ? 'Overridden for this session by --simple/--full CLI flag. Changing updates saved default.'
        : 'Simple keeps Installed + Discover + popup inspector; Full enables all tabs, chips, and split pane.',
    },
    {
      key: 'ui.inspectorMode',
      categoryId: 'view',
      section: 'View & Chrome',
      kind: 'tri-inspector',
      options: INSPECTOR_MODES,
      inheritedDefault: isFullPreset ? 'split' : 'popup',
      label: 'Inspector Layout',
      value: ui.inspectorMode,
      displayValue: formatTriInspector(ui.inspectorMode, isFullPreset ? 'split' : 'popup'),
      defaultValue: null,
      resetPatch: { ui: { inspectorMode: null } },
      modified: ui.inspectorMode !== null,
      keywords: ['inspector', 'popup', 'split', 'pane', 'detail', 'drawer', 'layout'],
      hint: 'Auto inherits from View Mode (Popup in Simple, Split in Full). Backspace resets to Auto.',
    },
    {
      key: 'density',
      categoryId: 'view',
      section: 'View & Chrome',
      kind: 'enum',
      options: DENSITY_MODES,
      label: 'Row Density',
      value: cfg.density,
      displayValue: formatDensity(cfg.density),
      defaultValue: DEFAULT_CONFIG.density,
      resetPatch: { density: DEFAULT_CONFIG.density },
      modified: cfg.density !== DEFAULT_CONFIG.density,
      keywords: ['density', 'comfortable', 'compact', 'rows', 'spacing'],
      hint: 'Comfortable uses relaxed spacing; Compact maximizes visible rows per screen.',
    },
    {
      key: 'ui.showRamChip',
      categoryId: 'view',
      section: 'View & Chrome',
      kind: 'tri-bool',
      uiField: 'showRamChip',
      options: TRI_BOOL_MODES,
      inheritedDefault: isFullPreset,
      label: 'Header: RAM Chip',
      value: ui.showRamChip,
      displayValue: formatTriBool(ui.showRamChip, isFullPreset),
      defaultValue: null,
      resetPatch: { ui: { showRamChip: null } },
      modified: ui.showRamChip !== null,
      keywords: ['ram', 'memory', 'chip', 'header', 'processes', 'status'],
      hint: 'Show live harness RAM usage chip in header. Auto follows View Mode; Backspace resets.',
    },
    {
      key: 'ui.showDoctorChip',
      categoryId: 'view',
      section: 'View & Chrome',
      kind: 'tri-bool',
      uiField: 'showDoctorChip',
      options: TRI_BOOL_MODES,
      inheritedDefault: isFullPreset,
      label: 'Header: Doctor Chip',
      value: ui.showDoctorChip,
      displayValue: formatTriBool(ui.showDoctorChip, isFullPreset),
      defaultValue: null,
      resetPatch: { ui: { showDoctorChip: null } },
      modified: ui.showDoctorChip !== null,
      keywords: ['doctor', 'health', 'chip', 'header', 'diagnostics', 'status'],
      hint: 'Show Doctor health status chip in header. Auto follows View Mode; Backspace resets.',
    },
    {
      key: 'ui.showWslChip',
      categoryId: 'view',
      section: 'View & Chrome',
      kind: 'tri-bool',
      uiField: 'showWslChip',
      options: TRI_BOOL_MODES,
      inheritedDefault: isFullPreset,
      label: 'Header: WSL Chip',
      value: ui.showWslChip,
      displayValue: formatTriBool(ui.showWslChip, isFullPreset),
      defaultValue: null,
      resetPatch: { ui: { showWslChip: null } },
      modified: ui.showWslChip !== null,
      keywords: ['wsl', 'linux', 'chip', 'header', 'windows', 'status'],
      hint: 'Show WSL2 distro chip in header on Windows. Auto follows View Mode; Backspace resets.',
    },
    {
      key: 'ui.showThemeHint',
      categoryId: 'view',
      section: 'View & Chrome',
      kind: 'tri-bool',
      uiField: 'showThemeHint',
      options: TRI_BOOL_MODES,
      inheritedDefault: isFullPreset,
      label: 'Header: Theme Hint',
      value: ui.showThemeHint,
      displayValue: formatTriBool(ui.showThemeHint, isFullPreset),
      defaultValue: null,
      resetPatch: { ui: { showThemeHint: null } },
      modified: ui.showThemeHint !== null,
      keywords: ['theme', 'hint', 'chip', 'header', 'chrome'],
      hint: 'Show current theme name pill in header. Auto follows View Mode; Backspace resets.',
    },
  ];
}

function buildTabRows(ctx) {
  const { isFullPreset, ui } = ctx;
  return [
    {
      key: 'ui.tabs.installed',
      categoryId: 'tabs',
      section: 'Tabs',
      kind: 'locked',
      label: 'Installed Tab',
      value: true,
      displayValue: 'ON (Always)',
      defaultValue: true,
      resetPatch: null,
      modified: false,
      keywords: ['installed', 'tab', 'primary', 'always', 'locked'],
      hint: 'Installed is the primary workspace tab and is always visible.',
    },
    {
      key: 'ui.tabs.discover',
      categoryId: 'tabs',
      section: 'Tabs',
      kind: 'tri-bool',
      uiTab: 'discover',
      options: TRI_BOOL_MODES,
      inheritedDefault: true,
      label: 'Discover Tab',
      value: ui.tabs.discover,
      displayValue: formatTriBool(ui.tabs.discover, true),
      defaultValue: null,
      resetPatch: { ui: { tabs: { discover: null } } },
      modified: ui.tabs.discover !== null,
      keywords: ['discover', 'catalog', 'tab', 'browse', 'install'],
      hint: 'Show Discover catalog tab in the top bar (Auto is ON in both Simple and Full).',
    },
    {
      key: 'ui.tabs.doctor',
      categoryId: 'tabs',
      section: 'Tabs',
      kind: 'tri-bool',
      uiTab: 'doctor',
      options: TRI_BOOL_MODES,
      inheritedDefault: isFullPreset,
      label: 'Doctor Tab',
      value: ui.tabs.doctor,
      displayValue: formatTriBool(ui.tabs.doctor, isFullPreset),
      defaultValue: null,
      resetPatch: { ui: { tabs: { doctor: null } } },
      modified: ui.tabs.doctor !== null,
      keywords: ['doctor', 'health', 'diagnostics', 'repair', 'tab'],
      hint: 'Show Doctor diagnostics tab in the top bar (always reachable via Command Palette).',
    },
    {
      key: 'ui.tabs.ecosystem',
      categoryId: 'tabs',
      section: 'Tabs',
      kind: 'tri-bool',
      uiTab: 'ecosystem',
      options: TRI_BOOL_MODES,
      inheritedDefault: isFullPreset,
      label: 'Ecosystem Tab',
      value: ui.tabs.ecosystem,
      displayValue: formatTriBool(ui.tabs.ecosystem, isFullPreset),
      defaultValue: null,
      resetPatch: { ui: { tabs: { ecosystem: null } } },
      modified: ui.tabs.ecosystem !== null,
      keywords: ['ecosystem', 'mcp', 'skills', 'lsp', 'configs', 'rules', 'tab'],
      hint: 'Show Ecosystem (MCP/Skills/LSP/Configs) tab in the top bar (always in Command Palette).',
    },
  ];
}

function buildAppearanceRows(ctx) {
  const {
    cfg, iconVal, hasThemeOverride, themeSource, effectiveThemeId, themeDisplay,
    hasNoColorOverride, noColorSource, noColorLocked, savedNoColor, effectiveNoColor, noColorDisplay,
    hasIconsOverride, iconsSource, effectiveIcons, iconsDisplay,
    hasMouseOverride, mouseSource, savedMouse, effectiveMouse, mouseDisplay,
    hasOscOverride, oscSource, oscLocked, savedOsc, effectiveOsc, oscDisplay,
  } = ctx;
  return [
    {
      key: 'theme',
      categoryId: 'appearance',
      section: 'Appearance',
      kind: 'theme',
      label: 'Color Theme',
      value: cfg.theme || DEFAULT_CONFIG.theme,
      effectiveValue: effectiveThemeId,
      displayValue: themeDisplay,
      defaultValue: DEFAULT_CONFIG.theme,
      resetPatch: { theme: DEFAULT_CONFIG.theme },
      modified: (cfg.theme || DEFAULT_CONFIG.theme) !== DEFAULT_CONFIG.theme,
      isSessionOverride: hasThemeOverride,
      overrideSource: hasThemeOverride ? themeSource : null,
      overrideLocked: false,
      keywords: ['theme', 'color', 'palette', 'skin', 'dark', 'light', 'appearance'],
      hint: hasThemeOverride
        ? `Overridden for this session by ${themeSource}. Open [t] Theme Selector or Backspace to save a new default.`
        : 'Open the live-preview [t] Theme Selector to preview and save a color theme.',
    },
    {
      key: 'noColor',
      categoryId: 'appearance',
      section: 'Appearance',
      kind: 'boolean',
      label: 'No-Color Mode',
      value: savedNoColor,
      effectiveValue: effectiveNoColor,
      displayValue: noColorDisplay,
      defaultValue: DEFAULT_CONFIG.noColor,
      resetPatch: { noColor: DEFAULT_CONFIG.noColor },
      modified: savedNoColor !== Boolean(DEFAULT_CONFIG.noColor),
      isSessionOverride: hasNoColorOverride,
      overrideSource: hasNoColorOverride ? noColorSource : null,
      overrideLocked: noColorLocked,
      keywords: ['no-color', 'color', 'monochrome', 'ansi', 'accessibility', 'plain'],
      hint: hasNoColorOverride
        ? `Overridden for this session by ${noColorSource} (saved default: ${savedNoColor ? 'ON' : 'OFF'}). Toggling updates saved config.`
        : 'Disable ANSI colors in CLI & TUI (overridden by --color, --no-color, NO_COLOR, HM_NO_COLOR, or FORCE_COLOR).',
    },
    {
      key: 'icons',
      categoryId: 'appearance',
      section: 'Appearance',
      kind: 'enum',
      options: ICON_MODES,
      label: 'Icon Set',
      value: iconVal,
      effectiveValue: effectiveIcons,
      displayValue: iconsDisplay,
      defaultValue: DEFAULT_CONFIG.icons,
      resetPatch: { icons: DEFAULT_CONFIG.icons },
      modified: iconVal !== DEFAULT_CONFIG.icons,
      isCliOverride: hasIconsOverride,
      isSessionOverride: hasIconsOverride,
      overrideSource: hasIconsOverride ? iconsSource : null,
      overrideLocked: false,
      keywords: ['icons', 'glyphs', 'nerd', 'unicode', 'ascii', 'font', 'borders'],
      hint: hasIconsOverride
        ? `Overridden for this session by ${iconsSource}. Changing applies live and updates saved default.`
        : 'Icon & border glyphs: auto (detect Nerd Font), nerd, unicode, or ascii (7-bit safe).',
    },
    {
      key: 'reducedMotion',
      categoryId: 'appearance',
      section: 'Appearance',
      kind: 'boolean',
      label: 'Reduced Motion',
      value: Boolean(cfg.reducedMotion),
      displayValue: cfg.reducedMotion ? 'ON' : 'OFF',
      defaultValue: DEFAULT_CONFIG.reducedMotion,
      resetPatch: { reducedMotion: DEFAULT_CONFIG.reducedMotion },
      modified: Boolean(cfg.reducedMotion) !== Boolean(DEFAULT_CONFIG.reducedMotion),
      keywords: ['motion', 'reduced', 'animation', 'spinner', 'accessibility', 'a11y'],
      hint: 'Replace animated spinners with calm static status indicators.',
    },
    {
      key: 'mouse',
      categoryId: 'appearance',
      section: 'Appearance',
      kind: 'boolean',
      label: 'Mouse Support',
      value: savedMouse,
      effectiveValue: effectiveMouse,
      displayValue: mouseDisplay,
      defaultValue: DEFAULT_CONFIG.mouse,
      resetPatch: { mouse: DEFAULT_CONFIG.mouse },
      modified: savedMouse !== Boolean(DEFAULT_CONFIG.mouse),
      isCliOverride: hasMouseOverride,
      isSessionOverride: hasMouseOverride,
      overrideSource: hasMouseOverride ? mouseSource : null,
      overrideLocked: false,
      keywords: ['mouse', 'click', 'scroll', 'wheel', 'selection'],
      hint: hasMouseOverride
        ? `Overridden for this session by ${mouseSource}. Toggling applies live and updates saved default.`
        : 'Enable mouse clicks and wheel scrolling in the TUI (disable for native text selection).',
    },
    {
      key: 'oscProgress',
      categoryId: 'appearance',
      section: 'Appearance',
      kind: 'boolean',
      label: 'Taskbar Progress (OSC 9;4)',
      value: savedOsc,
      effectiveValue: effectiveOsc,
      displayValue: oscDisplay,
      defaultValue: DEFAULT_CONFIG.oscProgress,
      resetPatch: { oscProgress: DEFAULT_CONFIG.oscProgress },
      modified: savedOsc !== Boolean(DEFAULT_CONFIG.oscProgress),
      isSessionOverride: hasOscOverride,
      overrideSource: hasOscOverride ? oscSource : null,
      overrideLocked: oscLocked,
      keywords: ['osc', 'taskbar', 'progress', 'terminal'],
      hint: hasOscOverride
        ? `Overridden for this session by ${oscSource} (saved default: ${savedOsc ? 'ON' : 'OFF'}). Toggling updates saved config.`
        : 'Emit OSC 9;4 terminal taskbar/tab progress during scans & updates (overridden by HM_OSC_PROGRESS=0|1).',
    },
    {
      key: 'hover', categoryId: 'appearance', section: 'Appearance',
      kind: 'enum', options: HOVER_MODES, label: 'Mouse hover',
      value: cfg.hover, displayValue: cfg.hover, defaultValue: DEFAULT_CONFIG.hover,
      resetPatch: { hover: DEFAULT_CONFIG.hover }, modified: cfg.hover !== DEFAULT_CONFIG.hover,
      keywords: ['hover', 'pointer', 'footer', 'description'],
      hint: 'Show cell details in the footer. Auto skips SSH and reduced motion. F6 works without a mouse.',
    },
  ];
}

function buildUpdatesRows(ctx) {
  const { cfg, pinnedEntries, ignoredList } = ctx;
  return [
    {
      key: 'detectDesktopApps',
      categoryId: 'updates',
      section: 'Updates & Harnesses',
      kind: 'boolean',
      label: 'Detect Desktop Apps',
      value: Boolean(cfg.detectDesktopApps),
      displayValue: cfg.detectDesktopApps ? 'ON' : 'OFF',
      defaultValue: DEFAULT_CONFIG.detectDesktopApps,
      resetPatch: { detectDesktopApps: DEFAULT_CONFIG.detectDesktopApps },
      modified: Boolean(cfg.detectDesktopApps) !== Boolean(DEFAULT_CONFIG.detectDesktopApps),
      keywords: ['desktop', 'apps', 'companion', 'gui', 'scan', 'detect'],
      hint: 'Scan companion desktop AI apps alongside CLI harnesses (Enter/Space to toggle).',
    },
    {
      key: 'keepLatestOldBackup',
      categoryId: 'updates',
      section: 'Updates & Harnesses',
      kind: 'boolean',
      label: 'Keep Latest .old Backup',
      value: Boolean(cfg.keepLatestOldBackup),
      displayValue: cfg.keepLatestOldBackup ? 'ON' : 'OFF',
      defaultValue: DEFAULT_CONFIG.keepLatestOldBackup,
      resetPatch: { keepLatestOldBackup: DEFAULT_CONFIG.keepLatestOldBackup },
      modified: Boolean(cfg.keepLatestOldBackup) !== Boolean(DEFAULT_CONFIG.keepLatestOldBackup),
      keywords: ['backup', 'old', 'rollback', 'cleanup', 'doctor', 'retention'],
      hint: 'Retain 1 newest .old binary per harness during Doctor cleanup for quick rollback.',
    },
    {
      key: 'pinnedVersions',
      categoryId: 'updates',
      section: 'Updates & Harnesses',
      kind: 'pin-picker',
      label: 'Pinned Versions',
      value: cfg.pinnedVersions || {},
      displayValue: pinnedEntries.length > 0 ? `${pinnedEntries.length} pinned` : 'None',
      defaultValue: {},
      resetPatch: { pinnedVersions: {} },
      modified: pinnedEntries.length > 0,
      keywords: ['pin', 'pinned', 'version', 'lock', 'skip', 'updates'],
      hint: 'Enter to pin installed harness versions (skips updates) or unpin existing pins.',
    },
    {
      key: 'ignoredHarnesses',
      categoryId: 'updates',
      section: 'Updates & Harnesses',
      kind: 'ignore-picker',
      label: 'Ignored Harnesses',
      value: ignoredList,
      displayValue: ignoredList.length > 0 ? `${ignoredList.length} ignored` : 'None',
      defaultValue: [],
      resetPatch: { ignoredHarnesses: [] },
      modified: ignoredList.length > 0,
      keywords: ['ignore', 'ignored', 'skip', 'bulk', 'updates', 'harnesses', 'mute'],
      hint: 'Enter to ignore or unignore specific harnesses during bulk updates.',
    },
    {
      key: 'askAgent',
      categoryId: 'updates',
      section: 'Updates & Harnesses',
      kind: 'enum',
      options: ASK_AGENT_OPTIONS,
      label: 'Ask Agent Default',
      value: cfg.askAgent && cfg.askAgent !== 'prompt' ? cfg.askAgent : 'prompt',
      displayValue: cfg.askAgent && cfg.askAgent !== 'prompt' ? cfg.askAgent : 'prompt',
      defaultValue: 'prompt',
      resetPatch: { askAgent: null },
      modified: Boolean(cfg.askAgent && cfg.askAgent !== 'prompt'),
      keywords: ['ask', 'agent', 'default', 'handoff', 'doctor', 'troubleshoot', 'claude', 'codex', 'picker'],
      hint: `Doctor [${cfg.keybindings['doctor.askAgent'] ?? 'a'}] hands off straight to this agent; prompt shows the picker. Falls back to the picker if it is not installed.`,
    },
    {
      key: 'troubleshootAllowWrite',
      categoryId: 'updates',
      section: 'Updates & Harnesses',
      kind: 'boolean',
      label: 'Troubleshoot MCP Write',
      value: cfg.troubleshootAllowWrite !== false,
      displayValue: cfg.troubleshootAllowWrite !== false ? 'ON' : 'OFF',
      defaultValue: DEFAULT_CONFIG.troubleshootAllowWrite,
      resetPatch: { troubleshootAllowWrite: DEFAULT_CONFIG.troubleshootAllowWrite },
      modified: Boolean(cfg.troubleshootAllowWrite !== false) !== Boolean(DEFAULT_CONFIG.troubleshootAllowWrite),
      keywords: ['troubleshoot', 'mcp', 'write', 'allow', 'sandbox', 'agent', 'doctor', 'fix'],
      hint: 'Pass --allow-write to one-shot troubleshooting MCP servers (always forced OFF in read-only remote mode).',
    },
  ];
}

/**
 * Build the ordered list of Preferences rows across all categories.
 */
export function getSettingsRows(sm, currentThemeName) {
  const ctx = resolveRowContext(sm, currentThemeName);
  return [
    ...buildViewRows(ctx),
    ...buildTabRows(ctx),
    ...buildAppearanceRows(ctx),
    ...buildUpdatesRows(ctx),
    ...buildAdvancedNetworkRows(ctx),
    ...buildAdvancedPrivacyRows(ctx),
    ...buildAdvancedToolsRows(ctx),
    ...shortcutRows(ctx.cfg.keybindings),
    {
      key: 'keybindings', categoryId: 'shortcuts', section: 'Shortcuts', kind: 'shortcut-reset',
      label: 'Reset all shortcuts', displayValue: 'Restore defaults', modified: false,
      hint: 'Press Enter to confirm resetting only keyboard shortcuts.',
    },
  ];
}

function scoreSettingsRow(row, query) {
  const labelScore = row.label ? fuzzyScore(query, row.label) : null;
  const secondary = [
    { text: row.key, weight: 0.9 },
    { text: row.section, weight: 0.72 },
    { text: row.displayValue, weight: 0.65 },
    { text: row.hint, weight: 0.6 },
  ];
  for (const kw of row.keywords || []) {
    secondary.push({ text: kw, weight: 0.8 });
  }

  let bestSecondary = null;
  for (const field of secondary) {
    if (!field.text) continue;
    const s = fuzzyScore(query, field.text);
    if (s !== null) {
      const weighted = s * field.weight;
      if (bestSecondary === null || weighted > bestSecondary) bestSecondary = weighted;
    }
  }

  let best = null;
  if (labelScore !== null) {
    best = labelScore * 1.15 + 160 + (bestSecondary !== null ? bestSecondary * 0.05 : 0);
  } else if (bestSecondary !== null) {
    best = bestSecondary;
  }

  const tokens = query.split(/\s+/).filter(Boolean);
  if (tokens.length > 1) {
    const allFields = [
      { text: row.label, weight: 1.15, bonus: 100 },
      ...secondary.map((f) => ({ text: f.text, weight: f.weight, bonus: 0 })),
    ];
    let sum = 0;
    let allOk = true;
    for (const tok of tokens) {
      let tokBest = null;
      for (const f of allFields) {
        if (!f.text) continue;
        const s = fuzzyScore(tok, f.text);
        if (s !== null) {
          const w = s * f.weight + f.bonus;
          if (tokBest === null || w > tokBest) tokBest = w;
        }
      }
      if (tokBest === null) {
        allOk = false;
        break;
      }
      sum += tokBest;
    }
    if (allOk) {
      const multiScore = (sum / tokens.length) * 0.92;
      if (best === null || multiScore > best) best = multiScore;
    }
  }

  return best;
}

/**
 * Return the rows currently visible in the Preferences controls pane:
 * - Shortcuts filters its own keys. Elsewhere, keep settings ahead of matching shortcut rows.
 * - Otherwise returns the rows belonging to `SETTINGS_CATEGORIES[sm.categoryIdx]`.
 */
export function getVisibleSettingsRows(sm, currentThemeName, prebuiltRows = null) {
  const allRows = Array.isArray(prebuiltRows) ? prebuiltRows : getSettingsRows(sm, currentThemeName);
  const query = typeof sm?.searchQuery === 'string' ? sm.searchQuery.trim() : '';
  if (query) {
    if (SETTINGS_CATEGORIES[getClampedCategoryIdx(sm)].id === 'shortcuts') return filterShortcuts(allRows, query);
    const scored = [];
    for (let i = 0; i < allRows.length; i++) {
      const s = scoreSettingsRow(allRows[i], query);
      if (s !== null) scored.push({ row: allRows[i], score: s, idx: i });
    }
    scored.sort((a, b) => Number(a.row.categoryId === 'shortcuts') - Number(b.row.categoryId === 'shortcuts')
      || b.score - a.score || a.idx - b.idx);
    return scored.map((entry) => entry.row);
  }
  const activeCat = SETTINGS_CATEGORIES[getClampedCategoryIdx(sm)] || SETTINGS_CATEGORIES[0];
  return allRows.filter((row) => row.categoryId === activeCat.id);
}

export function getPinPickerItems(sm) {
  const pinnedMap = sm?.configSnapshot?.pinnedVersions || {};
  const byId = new Map();

  for (const h of sm?.harnesses || []) {
    if (!h || !h.id) continue;
    const isPinned = Boolean(pinnedMap[h.id]);
    const isInstalled = h.installed !== undefined ? Boolean(h.installed) : Boolean(h.installedVersion);
    if (!isInstalled && !isPinned) continue;
    byId.set(h.id, {
      id: h.id,
      name: sanitizeText(h.name || h.id),
      installed: isInstalled,
      installedVersion: h.installedVersion ? sanitizeText(h.installedVersion) : null,
      pinnedVersion: pinnedMap[h.id] ? sanitizeText(pinnedMap[h.id]) : null,
    });
  }

  for (const [id, ver] of Object.entries(pinnedMap)) {
    if (!byId.has(id)) {
      byId.set(id, {
        id,
        name: sanitizeText(id),
        installed: false,
        installedVersion: null,
        pinnedVersion: sanitizeText(ver),
      });
    }
  }

  return Array.from(byId.values()).sort((a, b) => {
    if (a.installed !== b.installed) return a.installed ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

export function getIgnorePickerItems(sm) {
  const ignoredSet = new Set(normalizeIgnoredList(sm?.configSnapshot?.ignoredHarnesses));
  const byId = new Map();

  for (const h of sm?.harnesses || []) {
    if (!h || !h.id) continue;
    const normId = String(h.id).trim().toLowerCase();
    if (!normId || byId.has(normId)) continue;
    byId.set(normId, {
      id: h.id,
      name: sanitizeText(h.name || h.id),
      installed: h.installed !== undefined ? Boolean(h.installed) : Boolean(h.installedVersion),
      installedVersion: h.installedVersion ? sanitizeText(h.installedVersion) : null,
      ignored: ignoredSet.has(normId),
    });
  }

  for (const normId of ignoredSet) {
    if (!byId.has(normId)) {
      byId.set(normId, {
        id: normId,
        name: sanitizeText(normId),
        installed: false,
        installedVersion: null,
        ignored: true,
      });
    }
  }

  return Array.from(byId.values()).sort((a, b) => {
    if (a.installed !== b.installed) return a.installed ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}
