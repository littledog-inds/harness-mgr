// Shared strictly secret-redacted diagnostic bundle collector & Markdown formatter (#274, #336)

import os from 'node:os';
import { redactSensitiveOutput } from './redaction.js';
import { redactSecretsText } from './diff.js';
import { getAppVersion } from './app-version.js';
import { IS_WSL, WSL_DISTRO, toForwardSlashes } from './platform.js';
import { DEFAULT_CONFIG, loadConfigReadOnly, isValidEnvironmentId } from './config.js';
import { getIconMode, isColorEnabled, isCiEnv } from './ansi.js';
import { getTopActiveModal, getVisibleTabs, getTabId } from './tui/state.js';

export const DIAGNOSTIC_SCHEMA_VERSION = 1;
export * from './diagnostic-scope.js';

const MAX_DIAG_HARNESSES = 30;
const MAX_DIAG_FINDINGS = 15;
const MAX_DIAG_NOTICES = 15;
const MAX_FOCUSED_HARNESSES = 3;
const MAX_FOCUSED_FINDINGS = 5;
const ECOSYSTEM_ROW_KINDS = new Set(['mcp', 'mcp-group', 'skill', 'lsp', 'config', 'rule', 'hook']);

function normalizeMatchPath(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const p = toForwardSlashes(value.trim()).replace(/(.)\/+$/, '$1');
  return /^[A-Za-z]:\//.test(p) ? p.toLowerCase() : p;
}

const harnessRefId = (ref) => (typeof ref === 'string' ? ref : ref?.id) || null;

/**
 * Narrow harnesses and Doctor findings to those that directly concern the selected item
 * (by `key`, `id`, owning harness, MCP/skill/LSP name, or normalized path).
 */
function selectFocusedDiagnostics({ item, contextKind, harnesses, doctorDiagnostics }) {
  const it = item && typeof item === 'object' ? item : null;
  const allHarnesses = Array.isArray(harnesses) ? harnesses.filter(Boolean) : [];
  const findings = Array.isArray(doctorDiagnostics?.items) ? doctorDiagnostics.items.filter(Boolean) : [];
  // WSL rows live inside a distro: host harnesses and host findings with the same id are unrelated.
  const isWsl = String(it?.itemKind || '').startsWith('wsl');
  if (!it || isWsl) {
    return { harnesses: [], findings: it && it.key ? findings.filter((f) => f.key === it.key) : [] };
  }

  const isFinding = contextKind === 'doctor';
  // Installed/Discover rows carry `itemKind`/`discoverKind`; Ecosystem rows carry `kind`.
  const rawKind = it.itemKind || it.discoverKind || (ECOSYSTEM_ROW_KINDS.has(it.kind) ? it.kind : '');
  const kind = it.mcpGroup ? 'mcp-group' : rawKind;
  const isMcp = kind === 'mcp' || kind === 'mcp-group';
  const isSubItem = /^(mcp|skill|lsp|utility|util|app|config|rule|hook)/.test(kind);
  // Config, rule, hook, and MCP ids collide with harness ids, so they never match by id.
  const matchesById = !isFinding && !isMcp && !['config', 'rule', 'hook'].includes(kind);
  const selfIds = new Set(matchesById ? [it.id, it.skill?.id, it.lsp?.id].filter(Boolean) : []);
  const isHarness = !isFinding && !isSubItem && allHarnesses.some((h) => h.id === (it.id || harnessRefId(it.harness)));
  const mcpEntries = (isFinding ? [] : it.mcpGroup ? it.mcpGroup.entries || [] : [it.mcp]).filter(Boolean);
  const ownerIds = new Set(
    [
      harnessRefId(it.harness),
      it.harnessId,
      it.mcp?.harnessId,
      it.skill?.harnessId,
      it.lsp?.harnessId,
      it.config?.harness,
      ...(it.mcpGroup?.harnesses || []),
      ...mcpEntries.map((e) => e.harnessId),
      isHarness ? it.id : null,
    ].filter(Boolean)
  );
  // Only a harness row pulls in all of that harness's findings.
  const harnessMatchIds = isHarness ? ownerIds : new Set();
  const paths = new Set(
    [it.path, it.activePath, it.filePath, it.installPath, it.config?.filePath, it.skill?.path]
      // An MCP server's path is a shared config file; match it by server identity instead.
      .map((p) => (isMcp ? null : normalizeMatchPath(p)))
      .filter(Boolean)
  );
  const subName = ['mcp', 'skill', 'lsp'].includes(kind) ? it.mcp?.name || it.skill?.name || it.lsp?.name || it.name : null;

  const differs = (a, b) => Boolean(a && b && a !== b);
  const isSameServer = (e, f) =>
    e.name === f.mcp.name &&
    !differs(e.harnessId || e.source, f.mcp.harnessId || f.mcp.source || harnessRefId(f.harness)) &&
    !differs(normalizeMatchPath(e.configPath), normalizeMatchPath(f.mcp.configPath)) &&
    (e.projectPath || '') === (f.mcp.projectPath || '');

  const isSelected = (f) => Boolean(it.key && f.key === it.key) || (isFinding && f.title === it.title && f.kind === it.kind && f.path === it.path);
  const matches = (f) => {
    if (isSelected(f)) return true;
    // A single Doctor finding reports itself, never its siblings.
    if (isFinding) return false;
    if (isMcp && mcpEntries.length) return Boolean(f.mcp && mcpEntries.some((e) => isSameServer(e, f)));
    const key = String(f.key || '');
    const idCompatible = !['skill', 'lsp'].includes(kind) || key.startsWith(kind);
    if (idCompatible && (selfIds.has(f.id) || selfIds.has(key.slice(key.indexOf(':') + 1)))) return true;
    if (harnessMatchIds.has(harnessRefId(f.harness) || f.harnessId)) return true;
    const p = normalizeMatchPath(f.path);
    if (p && paths.has(p)) return true;
    return Boolean(subName && f[kind]?.name === subName);
  };
  const matched = findings.filter(matches).sort((a, b) => Number(isSelected(b)) - Number(isSelected(a)));

  return {
    harnesses: allHarnesses.filter((h) => h.installed && ownerIds.has(h.id)).slice(0, MAX_FOCUSED_HARNESSES),
    findings: matched,
  };
}
const SAFE_DISTRO_NAME_RE = /^[A-Za-z0-9._-]{1,40}$/;

function scrubText(value, opts = {}) {
  if (value === null || value === undefined) return '';
  const redacted = redactSensitiveOutput(String(value), {
    homeDir: opts.homeDir,
    truncatedHead: Boolean(opts.truncatedHead),
  });
  return redactSecretsText(redacted);
}

function scrubLine(value, opts = {}) {
  const maxLen = Number.isFinite(opts.maxLen) && opts.maxLen > 0 ? Math.floor(opts.maxLen) : 0;
  const clean = scrubText(value, opts).replace(/\s+/g, ' ').trim();
  if (!maxLen || clean.length <= maxLen) return clean;
  return clean.slice(0, Math.max(1, maxLen - 3)).trimEnd() + '...';
}

export function getOsFamilyLabel(platform = process.platform) {
  if (platform === 'darwin') return 'macOS';
  if (platform === 'win32') return 'Windows';
  if (platform === 'linux') return 'Linux';
  if (platform === 'freebsd') return 'FreeBSD';
  return scrubLine(platform || 'unknown', { maxLen: 32 }) || 'unknown';
}

function summarizeWsl(wslInfo, platform, opts = {}) {
  const env = opts.env || process.env;
  const runningInWsl =
    typeof opts.isWsl === 'boolean'
      ? opts.isWsl
      : platform === 'linux' &&
        (IS_WSL || Boolean(env?.WSL_DISTRO_NAME || env?.WSL_INTEROP));

  if (runningInWsl) {
    const rawDistro =
      typeof opts.wslDistro === 'string'
        ? opts.wslDistro.trim()
        : typeof env?.WSL_DISTRO_NAME === 'string'
          ? env.WSL_DISTRO_NAME.trim()
          : platform === 'linux'
            ? String(WSL_DISTRO || '').trim()
            : '';
    if (rawDistro && rawDistro !== 'WSL' && SAFE_DISTRO_NAME_RE.test(rawDistro)) {
      return `Running inside WSL (${rawDistro})`;
    }
    return 'Running inside WSL';
  }

  const distros = Array.isArray(wslInfo?.distros) ? wslInfo.distros : [];
  const available = Boolean(wslInfo?.available) || distros.length > 0;
  if (platform !== 'win32') {
    return available ? `available (${distros.length} distro${distros.length === 1 ? '' : 's'})` : 'N/A';
  }
  if (!available) return 'unavailable';
  const running = distros.filter((d) => d?.state === 'Running').length;
  return `available (${distros.length} distro${distros.length === 1 ? '' : 's'}, ${running} running)`;
}

function collectSystemDetails(opts = {}) {
  const platform = opts.platform || process.platform;
  const arch = opts.arch || process.arch;
  const env = opts.env || process.env;
  const homeDir = typeof opts.homeDir === 'string' ? opts.homeDir : undefined;

  let osType = null;
  let osRelease = null;
  let osVersion = null;
  let cpuCount = null;
  let totalMemMB = null;
  let locale = null;

  try {
    osType = typeof opts.osType === 'string' ? opts.osType : os.type();
  } catch { /* OS metadata unavailable in restricted env */ }
  try {
    osRelease = typeof opts.osRelease === 'string' ? opts.osRelease : os.release();
  } catch { /* OS metadata unavailable in restricted env */ }
  try {
    osVersion = typeof opts.osVersion === 'string' ? opts.osVersion : typeof os.version === 'function' ? os.version() : null;
  } catch { /* OS metadata unavailable in restricted env */ }
  try {
    cpuCount = Number.isFinite(opts.cpuCount)
      ? Math.floor(opts.cpuCount)
      : typeof os.availableParallelism === 'function'
        ? os.availableParallelism()
        : os.cpus().length;
  } catch { /* CPU count unavailable in restricted env */ }
  try {
    totalMemMB = Number.isFinite(opts.totalMemMB)
      ? Math.floor(opts.totalMemMB)
      : Math.round(os.totalmem() / (1024 * 1024));
  } catch { /* memory info unavailable in restricted env */ }
  try {
    locale =
      typeof opts.locale === 'string'
        ? opts.locale
        : Intl.DateTimeFormat().resolvedOptions().locale || env?.LANG || null;
  } catch { /* locale probe unavailable */ }

  const shellName = (() => {
    const rawShell = platform === 'win32' ? env?.ComSpec || env?.PSModulePath ? 'pwsh/cmd' : '' : env?.SHELL || '';
    if (!rawShell) return null;
    if (rawShell === 'pwsh/cmd') return rawShell;
    const base = String(rawShell).split(/[\\/]/).filter(Boolean).pop() || '';
    return scrubLine(base, { homeDir, maxLen: 32 }) || null;
  })();

  return {
    osFamily: getOsFamilyLabel(platform),
    osType: osType ? scrubLine(osType, { homeDir, maxLen: 48 }) : null,
    osRelease: osRelease ? scrubLine(osRelease, { homeDir, maxLen: 64 }) : null,
    osVersion: osVersion ? scrubLine(osVersion, { homeDir, maxLen: 96 }) : null,
    arch: scrubLine(arch, { maxLen: 32 }),
    v8Version: scrubLine(opts.v8Version || process.versions?.v8 || '', { maxLen: 32 }) || null,
    cpuCount: Number.isFinite(cpuCount) && cpuCount > 0 ? cpuCount : null,
    totalMemMB: Number.isFinite(totalMemMB) && totalMemMB > 0 ? totalMemMB : null,
    locale: locale ? scrubLine(locale, { homeDir, maxLen: 32 }) : null,
    shell: shellName,
  };
}

function sanitizeConfigSummary(rawConfig) {
  const cfg = rawConfig && typeof rawConfig === 'object' ? { ...DEFAULT_CONFIG, ...rawConfig } : { ...DEFAULT_CONFIG };
  return {
    viewMode: cfg.viewMode === 'full' ? 'full' : 'simple',
    density: cfg.density === 'compact' ? 'compact' : 'comfortable',
    theme: scrubLine(cfg.theme || DEFAULT_CONFIG.theme, { maxLen: 48 }) || DEFAULT_CONFIG.theme,
    icons: scrubLine(cfg.icons || DEFAULT_CONFIG.icons, { maxLen: 24 }) || DEFAULT_CONFIG.icons,
    mouse: Boolean(cfg.mouse),
    noColor: Boolean(cfg.noColor),
    oscProgress: cfg.oscProgress !== false,
    reducedMotion: Boolean(cfg.reducedMotion),
    detectDesktopApps: Boolean(cfg.detectDesktopApps),
    bugReportEnabled: cfg.bugReportEnabled !== false,
    remoteControlEnabled: cfg.remoteControlEnabled !== false,
    activityLogEnabled: cfg.activityLogEnabled !== false,
    errorJournalEnabled: cfg.errorJournalEnabled !== false,
    shareEnvironmentId: cfg.shareEnvironmentId !== false,
    shareSystemInfo: cfg.shareSystemInfo !== false,
    keepLatestOldBackup: Boolean(cfg.keepLatestOldBackup),
    discoverLimitPerCategory:
      typeof cfg.discoverLimitPerCategory === 'number' ? cfg.discoverLimitPerCategory : DEFAULT_CONFIG.discoverLimitPerCategory,
    discoverCategoryBreakdown: cfg.discoverCategoryBreakdown !== false,
    networkTimeout: typeof cfg.networkTimeout === 'number' ? cfg.networkTimeout : null,
    customRegistryConfigured: Boolean(typeof cfg.registryUrl === 'string' && cfg.registryUrl.trim()),
    pinnedCount: cfg.pinnedVersions && typeof cfg.pinnedVersions === 'object' ? Object.keys(cfg.pinnedVersions).length : 0,
    ignoredCount: Array.isArray(cfg.ignoredHarnesses) ? cfg.ignoredHarnesses.length : 0,
  };
}

function summarizeHarnesses(harnesses, homeDir) {
  const list = Array.isArray(harnesses) ? harnesses.filter((h) => h && typeof h === 'object') : [];
  const installed = list.filter((h) => Boolean(h.installed));
  const outdated = installed.filter((h) => h.updateStatus === 'outdated').length;
  const upToDate = installed.filter((h) => h.updateStatus === 'up-to-date').length;
  const unknownUpdate = installed.filter((h) => !h.updateStatus || h.updateStatus === 'unknown').length;
  const needsRepair = installed.filter((h) => h.health === 'needs-repair').length;
  const duplicates = installed.filter((h) => Array.isArray(h.duplicates) && h.duplicates.length > 0).length;

  const items = installed.slice(0, MAX_DIAG_HARNESSES).map((h) => ({
    id: scrubLine(h.id || '', { homeDir, maxLen: 60 }) || null,
    name: scrubLine(h.name || h.id || 'unknown', { homeDir, maxLen: 80 }) || 'unknown',
    version: scrubLine(h.installedVersion || h.version || '', { homeDir, maxLen: 48 }) || null,
    latestVersion: scrubLine(h.latestVersion || '', { homeDir, maxLen: 48 }) || null,
    updateStatus: scrubLine(h.updateStatus || '', { homeDir, maxLen: 32 }) || null,
    source: scrubLine(h.source || '', { homeDir, maxLen: 80 }) || null,
    health: scrubLine(h.health || 'ok', { homeDir, maxLen: 32 }) || 'ok',
    arch: scrubLine(h.archLabel || h.arch || '', { homeDir, maxLen: 48 }) || null,
    inPath: typeof h.inPath === 'boolean' ? h.inPath : null,
    duplicateCount: Array.isArray(h.duplicates) ? h.duplicates.length : 0,
  }));

  return {
    totalCatalog: list.length,
    installed: installed.length,
    outdated,
    upToDate,
    unknownUpdate,
    needsRepair,
    duplicates,
    truncated: installed.length > items.length,
    items,
  };
}

function summarizeEcosystem(ecosystem) {
  const eco = ecosystem && typeof ecosystem === 'object' ? ecosystem : {};
  return {
    configs: Array.isArray(eco.configs) ? eco.configs.length : 0,
    mcpServers: Array.isArray(eco.mcpServers) ? eco.mcpServers.length : 0,
    skills: Array.isArray(eco.skills) ? eco.skills.length : 0,
    lsps: Array.isArray(eco.lsps) ? eco.lsps.length : 0,
    rules: Array.isArray(eco.rules) ? eco.rules.length : 0,
    hooks: Array.isArray(eco.hooks) ? eco.hooks.length : 0,
  };
}

function summarizeDoctor(doctorDiagnostics, homeDir) {
  if (!doctorDiagnostics || typeof doctorDiagnostics !== 'object') {
    return {
      scanned: false,
      summary: { total: 0, errors: 0, warnings: 0, info: 0 },
      topFindings: [],
    };
  }
  const items = Array.isArray(doctorDiagnostics.items) ? doctorDiagnostics.items : [];
  const rawSummary = doctorDiagnostics.summary && typeof doctorDiagnostics.summary === 'object'
    ? doctorDiagnostics.summary
    : null;
  const errors = Number(rawSummary?.errors ?? items.filter((i) => i?.severity === 'error').length) || 0;
  const warnings = Number(rawSummary?.warnings ?? items.filter((i) => i?.severity === 'warn' || i?.severity === 'warning').length) || 0;
  const info = Number(rawSummary?.info ?? items.filter((i) => i?.severity === 'info').length) || 0;
  const total = Number(rawSummary?.total ?? items.length) || items.length;

  const sevRank = (sev) => (sev === 'error' ? 0 : sev === 'warn' || sev === 'warning' ? 1 : 2);
  const ordered = [...items].sort((a, b) => sevRank(a?.severity) - sevRank(b?.severity));

  const topFindings = ordered.slice(0, MAX_DIAG_FINDINGS).map((it) => ({
    kind: scrubLine(it?.kind || 'finding', { homeDir, maxLen: 48 }) || 'finding',
    severity: scrubLine(it?.severity || 'info', { homeDir, maxLen: 16 }) || 'info',
    fixTier: scrubLine(it?.fixTier || '', { homeDir, maxLen: 24 }) || null,
    title: scrubLine(it?.title || it?.name || 'Doctor finding', { homeDir, maxLen: 120 }) || 'Doctor finding',
    detail: scrubLine(it?.detail || it?.subtitle || '', { homeDir, maxLen: 180 }) || null,
  }));

  return {
    scanned: true,
    pendingFsScan: Boolean(doctorDiagnostics.pendingFsScan),
    summary: { total, errors, warnings, info },
    truncated: items.length > topFindings.length,
    topFindings,
  };
}

function summarizeNotices(noticeHistory, homeDir) {
  const list = Array.isArray(noticeHistory) ? noticeHistory : [];
  return list.slice(0, MAX_DIAG_NOTICES).map((entry) => ({
    level: scrubLine(entry?.level || 'info', { homeDir, maxLen: 16 }) || 'info',
    text: scrubLine(entry?.text || '', { homeDir, maxLen: 220 }) || '(empty)',
  }));
}

function summarizeTui(state, opts = {}) {
  if (!state || typeof state !== 'object') return null;
  const visibleTabs = getVisibleTabs(state).map((t) => t.id);
  const activeTab = getTabId(state.tab ?? 0, state);
  const activeModal = getTopActiveModal(state);
  return {
    activeTab,
    visibleTabs,
    activeModal,
    loading: Boolean(state.loading),
    busy: Boolean(state.busy),
    filterActive: Boolean(state.filter && String(state.filter).trim()),
    tabFilter: state.tabFilter?.[activeTab] || 'all',
    tabSort: state.tabSort?.[activeTab] || 'default',
    cols: Number.isFinite(opts.cols) ? Math.floor(opts.cols) : null,
    rows: Number.isFinite(opts.rows) ? Math.floor(opts.rows) : null,
    remoteControlMode: state.remoteControl?.mode || null,
  };
}

/**
 * Resolve the transparent, opt-outable environment identity + OS/runtime telemetry payload
 * shared across diagnostics bundles, bug reports, and remote control `info`.
 */
export function buildTransparentEnvironmentMetadata(opts = {}) {
  const rawCfg = opts.config && typeof opts.config === 'object' ? opts.config : {};
  const shareEnvironmentId =
    typeof opts.shareEnvironmentId === 'boolean'
      ? opts.shareEnvironmentId
      : rawCfg.shareEnvironmentId !== false;
  const shareSystemInfo =
    typeof opts.shareSystemInfo === 'boolean'
      ? opts.shareSystemInfo
      : rawCfg.shareSystemInfo !== false;

  const rawEnvId =
    typeof opts.environmentId === 'string' && isValidEnvironmentId(opts.environmentId)
      ? opts.environmentId.trim().toLowerCase()
      : typeof rawCfg.environmentId === 'string' && isValidEnvironmentId(rawCfg.environmentId)
        ? rawCfg.environmentId.trim().toLowerCase()
        : null;

  const env = opts.env || process.env;
  const homeDir = typeof opts.homeDir === 'string' ? opts.homeDir : undefined;
  const platform = opts.platform || process.platform;
  const arch = opts.arch || process.arch;
  const nodeVersion = opts.nodeVersion || process.version;
  const appVersion = scrubLine(opts.appVersion || getAppVersion() || 'unknown', {
    homeDir,
    maxLen: 40,
  }).replace(/^v/i, '');

  const isWsl =
    typeof opts.isWsl === 'boolean'
      ? opts.isWsl
      : platform === 'linux' && (IS_WSL || Boolean(env?.WSL_DISTRO_NAME || env?.WSL_INTEROP));

  const wslSummary = summarizeWsl(opts.wslInfo, platform, {
    isWsl,
    wslDistro: opts.wslDistro,
    env,
  });

  const sys = shareSystemInfo ? collectSystemDetails({ ...opts, platform, arch, env, homeDir }) : null;
  const termInfo = shareSystemInfo
    ? {
        term: scrubLine(env?.TERM || '', { homeDir, maxLen: 48 }) || null,
        colorTerm: scrubLine(env?.COLORTERM || '', { homeDir, maxLen: 32 }) || null,
        isTTY: Boolean(opts.isTTY ?? (process.stdout?.isTTY && process.stdin?.isTTY)),
        colorEnabled: typeof opts.colorEnabled === 'boolean' ? opts.colorEnabled : isColorEnabled(),
        iconMode: scrubLine(opts.iconMode || getIconMode(), { maxLen: 16 }) || 'unicode',
        cols: Number.isFinite(opts.cols)
          ? Math.floor(opts.cols)
          : Number.isFinite(process.stdout?.columns)
            ? process.stdout.columns
            : null,
        rows: Number.isFinite(opts.rows)
          ? Math.floor(opts.rows)
          : Number.isFinite(process.stdout?.rows)
            ? process.stdout.rows
            : null,
        ci: isCiEnv(env),
      }
    : null;

  return {
    environmentId: shareEnvironmentId ? rawEnvId : null,
    environmentIdOptedOut: !shareEnvironmentId,
    systemInfoOptedOut: !shareSystemInfo,
    appVersion,
    osFamily: getOsFamilyLabel(platform),
    platform: scrubLine(platform, { maxLen: 32 }),
    arch: shareSystemInfo ? scrubLine(arch, { maxLen: 32 }) : null,
    nodeVersion: shareSystemInfo ? scrubLine(nodeVersion, { maxLen: 32 }) : null,
    isWsl: shareSystemInfo ? isWsl : null,
    wslSummary: shareSystemInfo ? wslSummary : null,
    ...(sys
      ? {
          osType: sys.osType,
          osRelease: sys.osRelease,
          osVersion: sys.osVersion,
          v8Version: sys.v8Version,
          cpuCount: sys.cpuCount,
          totalMemMB: sys.totalMemMB,
          locale: sys.locale,
          shell: sys.shell,
        }
      : {}),
    terminal: termInfo,
  };
}

/**
 * Synchronously build a strictly secret-redacted diagnostic bundle from already-loaded state
 * (used by TUI modals, `hm remote diagnostics`, and tests with zero blocking I/O).
 */
export function buildDiagnosticBundleFromState(opts = {}) {
  const state = opts.state && typeof opts.state === 'object' ? opts.state : {};
  const homeDir = typeof opts.homeDir === 'string' ? opts.homeDir : undefined;
  const rawCfg = opts.config ?? state.config ?? DEFAULT_CONFIG;
  const config = sanitizeConfigSummary(rawCfg);
  const environment = buildTransparentEnvironmentMetadata({
    ...opts,
    config: rawCfg,
    appVersion: opts.appVersion || state.appVersion,
    wslInfo: opts.wslInfo ?? state.wslInfo,
    iconMode: opts.iconMode || state.iconInfo?.mode,
  });

  const focused = opts.diagnosticScope === 'focused';
  let rawHarnesses = opts.harnesses ?? state.harnesses;
  let rawDoctor = opts.doctorDiagnostics ?? state.doctorDiagnostics;
  if (focused) {
    const match = selectFocusedDiagnostics({
      item: opts.item,
      contextKind: opts.contextKind,
      harnesses: rawHarnesses,
      doctorDiagnostics: rawDoctor,
    });
    rawHarnesses = match.harnesses;
    if (rawDoctor) {
      const shown = match.findings.slice(0, MAX_FOCUSED_FINDINGS);
      rawDoctor = {
        pendingFsScan: rawDoctor.pendingFsScan,
        items: shown,
        omitted: match.findings.length - shown.length,
      };
    }
  }
  const harnesses = summarizeHarnesses(rawHarnesses, homeDir);
  const ecosystem = focused ? null : summarizeEcosystem(opts.ecosystem ?? state.ecosystem);
  const doctor = summarizeDoctor(rawDoctor, homeDir);
  if (focused && rawDoctor?.omitted > 0) doctor.truncated = true;
  const recentNotices = focused ? [] : summarizeNotices(opts.noticeHistory ?? state.noticeHistory, homeDir);
  const tui =
    opts.includeTuiState === false
      ? null
      : summarizeTui(opts.tuiState ?? (Object.keys(state).length > 0 ? state : null), {
          cols: environment.terminal?.cols ?? opts.cols,
          rows: environment.terminal?.rows ?? opts.rows,
        });

  return {
    schemaVersion: DIAGNOSTIC_SCHEMA_VERSION,
    scope: focused ? 'focused' : 'full',
    generatedAt: typeof opts.generatedAt === 'string' ? opts.generatedAt : new Date().toISOString(),
    transparency: {
      optOutCommands: ['hm config share-env-id off', 'hm config system-info off', 'hm config bug-report off'],
      shareEnvironmentId: config.shareEnvironmentId,
      shareSystemInfo: config.shareSystemInfo,
    },
    environment,
    config,
    harnesses,
    ecosystem,
    doctor,
    recentNotices,
    ...(tui ? { tui } : {}),
  };
}

/**
 * Collect a full strictly redacted diagnostic bundle by running read-only host/ecosystem/doctor/WSL scans.
 * RAM-safe WSL2: `listWslDistros()` never wakes stopped distros.
 */
export async function collectDiagnosticBundle(opts = {}) {
  const signal = opts.signal || null;
  const includeScan = opts.scan !== false;
  const config = opts.config || loadConfigReadOnly();

  if (!includeScan) {
    return buildDiagnosticBundleFromState({
      ...opts,
      config,
      includeTuiState: Boolean(opts.tuiState),
    });
  }

  let harnesses = Array.isArray(opts.harnesses) ? opts.harnesses : null;
  let artifacts = Array.isArray(opts.artifacts) ? opts.artifacts : [];
  let ecosystem = opts.ecosystem || null;
  let doctorDiagnostics = opts.doctorDiagnostics || null;
  let wslInfo = opts.wslInfo || null;
  let hostArch = opts.arch || process.arch;

  const [scannerMod, ecoMod, doctorMod, wslMod, archMod, versionsMod] = await Promise.all([
    import('./scanner.js'),
    import('./ecosystem.js'),
    import('./doctor.js'),
    import('./wsl.js'),
    import('./arch.js'),
    import('./versions.js'),
  ]);

  if (!opts.arch && typeof archMod.getHostArch === 'function') {
    try {
      hostArch = archMod.getHostArch();
    } catch {
      hostArch = process.arch;
    }
  }

  if (!harnesses) {
    const scanRes = await scannerMod.scanHostHarnesses({
      signal,
      skipCacheWrite: true,
      config,
    });
    harnesses = Array.isArray(scanRes?.harnesses) ? scanRes.harnesses : [];
    artifacts = Array.isArray(scanRes?.artifacts) ? scanRes.artifacts : [];
    if (typeof versionsMod.hydrateHarnessesFromVersionCache === 'function') {
      try {
        versionsMod.hydrateHarnessesFromVersionCache(harnesses);
      } catch { /* best-effort version-cache hydration for diagnostics */ }
    }
  }

  if (!wslInfo) {
    try {
      wslInfo = await wslMod.listWslDistros({ signal });
    } catch {
      wslInfo = { available: false, distros: [] };
    }
  }

  if (!ecosystem) {
    try {
      ecosystem = ecoMod.scanEcosystem({
        installedHarnesses: harnesses,
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
      });
    } catch {
      ecosystem = { configs: [], mcpServers: [], skills: [], lsps: [], rules: [], hooks: [], statuslines: [] };
    }
  }

  if (!doctorDiagnostics) {
    try {
      const targetCwd = opts.cwd || process.cwd();
      doctorDiagnostics = doctorMod.runDoctorDiagnostics({
        harnesses,
        artifacts,
        ecosystem,
        desktopInfo: null,
        detectDesktopApps: false,
        keepLatestOldBackup: config?.keepLatestOldBackup !== false,
        cwd: targetCwd,
      });
    } catch {
      doctorDiagnostics = null;
    }
  }

  return buildDiagnosticBundleFromState({
    ...opts,
    arch: hostArch,
    config,
    harnesses,
    ecosystem,
    doctorDiagnostics,
    wslInfo,
    includeTuiState: Boolean(opts.tuiState),
  });
}

function formatHarnessLine(h) {
  const ver = h.version ? `v${h.version.replace(/^v/i, '')}` : 'unknown';
  const meta = [h.source, h.arch, h.health && h.health !== 'ok' ? `health:${h.health}` : null, h.duplicateCount > 0 ? `${h.duplicateCount + 1} copies` : null]
    .filter(Boolean)
    .join(', ');
  return `- \`${h.id || h.name}\`: ${ver}${meta ? ` (${meta})` : ''}`;
}

function formatFindingLine(f) {
  const tierTag = f.fixTier ? ` [${f.fixTier}]` : '';
  const detailPart = f.detail ? ` - ${f.detail}` : '';
  return `- [${f.severity.toUpperCase()}] \`${f.kind}\`${tierTag}: ${f.title}${detailPart}`;
}

/**
 * Format a redacted diagnostic bundle into concise, readable Markdown suitable for GitHub issues
 * and support attachments. Double-scrubs output through `redactSensitiveOutput` + `redactSecretsText`.
 * `opts.omitHostIdentity` drops the GUID, OS, and Node lines for callers that already print them.
 */
export function formatDiagnosticBundleMarkdown(bundle, opts = {}) {
  const b = bundle && typeof bundle === 'object' ? bundle : buildDiagnosticBundleFromState();
  const homeDir = typeof opts.homeDir === 'string' ? opts.homeDir : undefined;
  const env = b.environment || {};
  const term = env.terminal || null;
  const cfg = b.config || {};
  const har = b.harnesses || { installed: 0, outdated: 0, needsRepair: 0, duplicates: 0, items: [] };
  const eco = b.ecosystem || {};
  const doc = b.doctor || { scanned: false, summary: { total: 0, errors: 0, warnings: 0, info: 0 }, topFindings: [] };

  const lines = [
    '### Diagnostic Snapshot (Redacted & Transparent)',
    `- **Schema:** v${b.schemaVersion || DIAGNOSTIC_SCHEMA_VERSION}`,
  ];

  const identity = !opts.omitHostIdentity;
  if (identity && env.environmentIdOptedOut) {
    lines.push('- **Environment GUID:** _(opted out via `shareEnvironmentId: false`)_');
  } else if (identity && env.environmentId) {
    lines.push(`- **Environment GUID:** \`${env.environmentId}\``);
  }

  if (env.systemInfoOptedOut) {
    if (identity) lines.push('- **Extended System Info:** _(opted out via `shareSystemInfo: false`)_');
  } else {
    const osParts = [
      env.osFamily || env.platform || 'unknown',
      env.osRelease ? `release ${env.osRelease}` : null,
      env.osVersion ? env.osVersion : null,
      env.arch ? `(${env.arch})` : null,
    ].filter(Boolean);
    if (identity) lines.push(`- **System / OS:** ${osParts.join(' - ')}`);
    const rtParts = [
      identity && env.nodeVersion ? `Node ${env.nodeVersion}` : null,
      identity && env.v8Version ? `V8 ${env.v8Version}` : null,
      env.shell ? `shell=${env.shell}` : null,
      env.locale ? `locale=${env.locale}` : null,
      env.cpuCount ? `${env.cpuCount} CPUs` : null,
      env.totalMemMB ? `${Math.round((env.totalMemMB / 1024) * 10) / 10} GiB RAM` : null,
    ].filter(Boolean);
    if (rtParts.length > 0) {
      lines.push(`- **Runtime & Host:** ${rtParts.join(', ')}`);
    }
    if (term) {
      lines.push(
        `- **Terminal:** TTY=${term.isTTY ? 'yes' : 'no'}, color=${term.colorEnabled ? 'on' : 'off'}, icons=${term.iconMode || 'unicode'}${term.cols && term.rows ? `, size=${term.cols}x${term.rows}` : ''}${term.term ? `, TERM=${term.term}` : ''}${term.ci ? ', CI=true' : ''}`
      );
    }
  }

  lines.push(
    `- **Config:** view=${cfg.viewMode || 'simple'}, density=${cfg.density || 'comfortable'}, theme=${cfg.theme || 'default'}, desktopApps=${cfg.detectDesktopApps ? 'on' : 'off'}, customRegistry=${cfg.customRegistryConfigured ? 'yes' : 'no'}`
  );

  if (b.tui) {
    const t = b.tui;
    lines.push(
      `- **TUI State:** tab=${t.activeTab}, modal=${t.activeModal || 'none'}, filter=${t.tabFilter}${t.filterActive ? ' (+search)' : ''}, sort=${t.tabSort}${t.loading ? ', loading' : ''}${t.busy ? ', busy' : ''}${t.remoteControlMode ? `, remote=${t.remoteControlMode}` : ''}`
    );
  }

  if (b.scope === 'focused') {
    lines.push('- **Diagnostic Scope:** focused (selected item only)');
    if (har.items?.length > 0) {
      lines.push('', '#### Matching Harness', ...har.items.map(formatHarnessLine));
    }
    if (doc.topFindings?.length > 0) {
      lines.push('', '#### Matching Doctor Findings', ...doc.topFindings.map(formatFindingLine));
      if (doc.truncated) lines.push('- _(additional matching findings omitted)_');
    }
    return scrubText(lines.join('\n'), { homeDir });
  }

  const unknownPart = har.unknownUpdate > 0 ? `, ${har.unknownUpdate} update-status-unknown` : '';
  lines.push(
    `- **Installed Harnesses:** ${har.installed} installed (${har.outdated} outdated${unknownPart}, ${har.needsRepair} needs-repair, ${har.duplicates} with duplicates)`,
    `- **Ecosystem Counts:** ${eco.configs || 0} configs, ${eco.mcpServers || 0} MCPs, ${eco.skills || 0} skills, ${eco.lsps || 0} LSPs, ${eco.rules || 0} rules, ${eco.hooks || 0} hooks`
  );

  if (Array.isArray(har.items) && har.items.length > 0) {
    lines.push('', '#### Installed Harnesses');
    lines.push(...har.items.map(formatHarnessLine));
    if (har.truncated) {
      lines.push('- _(additional harnesses omitted)_');
    }
  }

  if (doc.scanned) {
    const s = doc.summary || { total: 0, errors: 0, warnings: 0, info: 0 };
    const incompleteTag = doc.pendingFsScan ? ' — incomplete (filesystem scan still running)' : '';
    lines.push('', `#### Doctor Summary (${s.total} total: ${s.errors} errors, ${s.warnings} warnings, ${s.info} info${incompleteTag})`);
    if (Array.isArray(doc.topFindings) && doc.topFindings.length > 0) {
      lines.push(...doc.topFindings.map(formatFindingLine));
      if (doc.truncated) {
        lines.push('- _(additional findings omitted)_');
      }
    } else if (doc.pendingFsScan) {
      lines.push('- Filesystem checks were still in progress when this snapshot was captured.');
    } else {
      lines.push('- No issues detected.');
    }
  }

  return scrubText(lines.join('\n'), { homeDir });
}
