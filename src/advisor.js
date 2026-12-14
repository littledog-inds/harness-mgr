import {
  DEFAULT_CONFIG,
  loadConfig,
  loadConfigReadOnly,
  normalizeConfig,
  normalizeAdvisorDecisions,
  normalizeAdvisorVersion,
  saveConfig,
} from './config.js';
import { getAppVersion } from './app-version.js';
import { IS_WSL } from './platform.js';
import { compareSemver } from './versions.js';
import { requireAdvisorGuidance } from './advisor-guidance.js';

export const ADVISOR_CATEGORIES = Object.freeze(['safety', 'workflow', 'ui', 'privacy']);
export const ADVISOR_DECISIONS = Object.freeze(['accepted', 'kept', 'dismissed']);
const ADVISOR_DECISION_SET = new Set(ADVISOR_DECISIONS);

/**
 * @typedef {'safety' | 'workflow' | 'ui' | 'privacy'} AdvisorCategory
 * @typedef {'accepted' | 'kept' | 'dismissed'} AdvisorDecisionKind
 * @typedef {{
 *   id: string,
 *   introducedIn: string,
 *   category: AdvisorCategory,
 *   configKey: string,
 *   recommendedValue: unknown,
 *   title: string,
 *   why: string,
 *   guidance?: Readonly<import('./guidance-schema.js').GuidanceProvenance>,
 *   applies: (config: import('./types.js').HmConfig, env?: Record<string, any>) => boolean,
 * }} AdvisorRecommendation
 * @typedef {AdvisorRecommendation & {
 *   currentValue: unknown,
 *   previousDecision: import('./types.js').AdvisorDecisionRecord | null,
 * }} PendingAdvisorRecommendation
 */

function isTruthyEnv(val) {
  if (val === true) return true;
  if (typeof val !== 'string') return false;
  const norm = val.trim().toLowerCase();
  return norm === '1' || norm === 'true' || norm === 'yes' || norm === 'on';
}

function resolveEnvPlatform(env) {
  if (env && typeof env.platform === 'string' && env.platform.trim()) {
    return env.platform.trim();
  }
  return process.platform;
}

function resolveIsWsl(env) {
  if (env && typeof env.isWsl === 'boolean') return env.isWsl;
  const plat = resolveEnvPlatform(env);
  if (plat !== 'linux') return false;
  if (env && (env.WSL_DISTRO_NAME || env.WSL_INTEROP)) return true;
  if (env && env !== process.env) return false;
  return IS_WSL;
}

function isHeadlessOrWslEnv(env = {}) {
  const plat = resolveEnvPlatform(env);
  if (plat === 'win32' || plat === 'darwin') return false;
  if (resolveIsWsl(env)) return true;
  const hasDisplay = Boolean(env?.DISPLAY || env?.WAYLAND_DISPLAY);
  const isSsh = Boolean(env?.SSH_CONNECTION || env?.SSH_TTY || env?.SSH_CLIENT);
  return !hasDisplay || isSsh;
}

function isNoColorEnv(env = {}) {
  return Boolean(
    (typeof env?.NO_COLOR === 'string' && env.NO_COLOR.length > 0) ||
      isTruthyEnv(env?.HM_NO_COLOR) ||
      String(env?.TERM || '').toLowerCase() === 'dumb'
  );
}

function supportsOscProgressEnv(env = {}) {
  const term = String(env?.TERM || '').toLowerCase();
  if (term === 'dumb') return false;
  if (isTruthyEnv(env?.CI)) return false;
  const termProg = String(env?.TERM_PROGRAM || '').toLowerCase();
  if (env?.WT_SESSION) return true;
  if (['iterm.app', 'ghostty', 'wezterm', 'vscode', 'hyper', 'rio'].includes(termProg)) return true;
  if (env?.KITTY_WINDOW_ID || env?.GHOSTTY_RESOURCES_DIR || env?.WEZTERM_EXECUTABLE) return true;
  return resolveEnvPlatform(env) === 'darwin' || resolveEnvPlatform(env) === 'win32';
}

function prefersReducedMotionEnv(env = {}) {
  return Boolean(
    isTruthyEnv(env?.REDUCED_MOTION) ||
      isTruthyEnv(env?.CI) ||
      String(env?.TERM || '').toLowerCase() === 'dumb' ||
      env?.SSH_CONNECTION ||
      env?.SSH_TTY
  );
}

/**
 * Pure, declarative catalog of recommended `hm` settings.
 * Each entry has a stable `id`, `introducedIn` semver, category, target config key,
 * recommended value, rationale with trade-offs, and an `applies(config, env)` predicate.
 *
 * @type {readonly AdvisorRecommendation[]}
 */
export const ADVISOR_CATALOG = Object.freeze([
  Object.freeze({
    id: 'auto-backup-enabled',
    introducedIn: '2.16.0',
    category: 'safety',
    configKey: 'autoBackupEnabled',
    recommendedValue: true,
    title: 'Enable automatic background backups',
    why: 'Takes change-detected snapshots of harness configs while the TUI runs so you can roll back accidental edits. Trade-off: uses a small amount of local disk space (bounded by retention).',
    applies: (config) => config.autoBackupEnabled !== true,
  }),
  Object.freeze({
    id: 'auto-backup-interval',
    introducedIn: '2.16.0',
    category: 'safety',
    configKey: 'autoBackupIntervalHours',
    recommendedValue: 12,
    title: 'Take automatic backups every 12 hours',
    why: 'Shortens the backup interval from 24h to 12h so daily MCP, skill, and rule edits are captured sooner. Trade-off: slightly more snapshot entries when configs change frequently.',
    applies: (config) =>
      config.autoBackupEnabled !== false &&
      typeof config.autoBackupIntervalHours === 'number' &&
      config.autoBackupIntervalHours > 12,
  }),
  Object.freeze({
    id: 'keep-latest-old-backup',
    introducedIn: '2.16.0',
    category: 'safety',
    configKey: 'keepLatestOldBackup',
    recommendedValue: true,
    title: 'Retain newest .old backup during cleanups',
    why: 'Keeps the latest .old binary/config backup when running hm clean so you have a fast rollback copy. Trade-off: keeps one extra backup copy on disk.',
    applies: (config) => config.keepLatestOldBackup !== true,
  }),
  Object.freeze({
    id: 'activity-log-enabled',
    introducedIn: '2.16.0',
    category: 'safety',
    configKey: 'activityLogEnabled',
    recommendedValue: true,
    title: 'Keep secret-redacted activity log enabled',
    why: 'Records local install, update, repair, backup, and config mutations in hm log for auditing and troubleshooting. Trade-off: writes redacted metadata locally under your hm config directory.',
    applies: (config) => config.activityLogEnabled !== true,
  }),
  Object.freeze({
    id: 'error-journal-enabled',
    introducedIn: '2.16.0',
    category: 'safety',
    configKey: 'errorJournalEnabled',
    recommendedValue: true,
    title: 'Keep local redacted error journal enabled',
    why: 'Captures deduplicated, secret-redacted error fingerprints locally (hm errors) to make bug reports actionable. Trade-off: stores redacted local error entries until dismissed or cleared.',
    applies: (config) => config.errorJournalEnabled !== true,
  }),
  Object.freeze({
    id: 'auto-sync-skills',
    introducedIn: '2.16.0',
    category: 'workflow',
    configKey: 'autoSyncSkills',
    recommendedValue: true,
    title: 'Auto-sync older skill copies after updates',
    why: 'Automatically relinks strictly-older unlinked harness copies when a shared skill updates, preventing cross-agent skill drift. Trade-off: replaces outdated unlinked copies automatically (newer/diverged copies are never overwritten).',
    applies: (config) => config.autoSyncSkills !== true,
  }),
  Object.freeze({
    id: 'use-github-token',
    introducedIn: '2.16.0',
    category: 'workflow',
    configKey: 'useGithubToken',
    recommendedValue: true,
    title: 'Use shell GitHub token for release checks',
    why: 'Attaches ambient GITHUB_TOKEN/GH_TOKEN to api.github.com version and release-note requests to avoid 60 req/hr rate limits. Trade-off: uses your existing shell token for GitHub API lookups (never sent elsewhere).',
    applies: (config, env = {}) => config.useGithubToken !== true && !isTruthyEnv(env?.HM_NO_GITHUB_AUTH),
  }),
  Object.freeze({
    id: 'detect-desktop-apps-headless',
    introducedIn: '2.16.0',
    category: 'workflow',
    configKey: 'detectDesktopApps',
    recommendedValue: false,
    title: 'Skip desktop app scanning in headless/WSL environments',
    why: 'Disables GUI companion app probes when running over SSH, WSL, or headless Linux for faster startup and cleaner lists. Trade-off: desktop apps will not appear until re-enabled.',
    applies: (config, env = {}) => config.detectDesktopApps !== false && isHeadlessOrWslEnv(env),
  }),
  Object.freeze({
    id: 'detect-desktop-apps-desktop',
    introducedIn: '2.16.0',
    category: 'workflow',
    configKey: 'detectDesktopApps',
    recommendedValue: true,
    title: 'Detect companion AI desktop apps',
    why: 'Surfaces installed desktop AI apps alongside CLI harnesses so you can inspect versions, architectures, and launch them from hm. Trade-off: adds a brief local app-bundle scan on refresh.',
    applies: (config, env = {}) => config.detectDesktopApps !== true && !isHeadlessOrWslEnv(env),
  }),
  Object.freeze({
    id: 'view-mode-full',
    introducedIn: '2.16.0',
    category: 'ui',
    configKey: 'viewMode',
    recommendedValue: 'full',
    title: 'Use Full View in the TUI',
    why: 'Shows Installed, Discover, Doctor, and Ecosystem tabs with a split inspector and header status chips by default. Trade-off: uses more screen chrome than Simple View (press V anytime to toggle).',
    applies: (config) => config.viewMode !== 'full',
  }),
  Object.freeze({
    id: 'density-compact',
    introducedIn: '2.16.0',
    category: 'ui',
    configKey: 'density',
    recommendedValue: 'compact',
    title: 'Use Compact row density',
    why: 'Fits more harnesses, diagnostics, and ecosystem entries on screen without scrolling. Trade-off: tighter vertical spacing between rows than Comfortable mode.',
    applies: (config) => config.density !== 'compact',
  }),
  Object.freeze({
    id: 'theme-system',
    introducedIn: '2.16.0',
    category: 'ui',
    configKey: 'theme',
    recommendedValue: 'system',
    title: 'Match your terminal color palette (system theme)',
    why: 'Uses ANSI system colors so hm adapts automatically to your light/dark terminal theme and custom color scheme. Trade-off: replaces the bundled Copper Slate truecolor palette (press t to preview themes).',
    applies: (config, env = {}) => config.theme !== 'system' && !config.noColor && !isNoColorEnv(env),
  }),
  Object.freeze({
    id: 'icons-auto',
    introducedIn: '2.16.0',
    category: 'ui',
    configKey: 'icons',
    recommendedValue: 'auto',
    title: 'Use automatic terminal icon detection',
    why: 'Automatically chooses Nerd Font, Unicode, or ASCII glyphs based on your terminal capabilities. Trade-off: follows environment detection instead of locking one fixed icon set.',
    applies: (config, env = {}) =>
      config.icons !== 'auto' && !env?.HM_ICONS && String(env?.TERM || '').toLowerCase() !== 'dumb',
  }),
  Object.freeze({
    id: 'osc-progress-enabled',
    introducedIn: '2.16.0',
    category: 'ui',
    configKey: 'oscProgress',
    recommendedValue: true,
    title: 'Show terminal taskbar/tab progress (OSC 9;4)',
    why: 'Displays live progress rings in supported terminals during scans, installs, and updates. Trade-off: emits standard OSC 9;4 escape sequences (ignored by unsupported terminals).',
    applies: (config, env = {}) =>
      config.oscProgress !== true && !env?.HM_OSC_PROGRESS && supportsOscProgressEnv(env),
  }),
  Object.freeze({
    id: 'reduced-motion-env',
    introducedIn: '2.16.0',
    category: 'ui',
    configKey: 'reducedMotion',
    recommendedValue: true,
    title: 'Enable Reduced Motion for this terminal',
    why: 'Replaces animated spinners with static indicators over SSH, CI, dumb terminals, or when REDUCED_MOTION is set, cutting redraw churn. Trade-off: disables spinner animations.',
    applies: (config, env = {}) => config.reducedMotion !== true && prefersReducedMotionEnv(env),
  }),
  Object.freeze({
    id: 'remote-control-hardening',
    introducedIn: '2.16.0',
    category: 'privacy',
    configKey: 'remoteControlEnabled',
    recommendedValue: false,
    title: 'Disable TUI remote-control server by default',
    why: 'Hard-disables local IPC and HTTP(S) remote-control entry points when you do not automate hm remotely, reducing attack surface. Trade-off: hm --remote-control and hm remote will stay blocked until re-enabled.',
    applies: (config, env = {}) => config.remoteControlEnabled !== false && !isTruthyEnv(env?.HM_NO_REMOTE),
  }),
].map((entry) => {
  const withGuidance = requireAdvisorGuidance(entry);
  Object.freeze(withGuidance.guidance);
  return Object.freeze(withGuidance);
}));

/**
 * Return the active catalog (default `ADVISOR_CATALOG`, or a validated override for tests).
 * @param {readonly AdvisorRecommendation[] | null | undefined} [customCatalog]
 * @returns {readonly AdvisorRecommendation[]}
 */
export function getAdvisorCatalog(customCatalog = null) {
  if (Array.isArray(customCatalog)) return customCatalog;
  return ADVISOR_CATALOG;
}

/**
 * Format a config value cleanly for CLI and TUI display.
 * @param {string} configKey
 * @param {unknown} value
 * @returns {string}
 */
export function formatAdvisorValue(configKey, value) {
  if (typeof value === 'boolean') return value ? 'on' : 'off';
  if (configKey === 'autoBackupIntervalHours' && typeof value === 'number') return `${value}h`;
  if (value === null || value === undefined) return 'default';
  return String(value);
}

/**
 * Read the current value for a recommendation from a normalized config.
 * @param {import('./types.js').HmConfig} config
 * @param {AdvisorRecommendation} rec
 * @returns {unknown}
 */
export function getRecommendationCurrentValue(config, rec) {
  const cfg = normalizeConfig(config);
  if (rec && typeof rec.configKey === 'string' && Object.hasOwn(cfg, rec.configKey)) {
    return /** @type {Record<string, unknown>} */ (cfg)[rec.configKey];
  }
  return /** @type {Record<string, unknown>} */ (DEFAULT_CONFIG)[rec?.configKey];
}

/**
 * Compute pending recommendations for a config and runtime environment.
 *
 * @param {Record<string, unknown> | null | undefined} config
 * @param {Record<string, any>} [env]
 * @param {{
 *   onlyNewSinceLastReview?: boolean,
 *   includeDecided?: boolean,
 *   sinceVersion?: string | null,
 *   requireBaselineVersion?: boolean,
 *   catalog?: readonly AdvisorRecommendation[] | null,
 * }} [options]
 * @returns {PendingAdvisorRecommendation[]}
 */
export function getPendingRecommendations(config, env = process.env, options = {}) {
  const cfg = normalizeConfig(config);
  const catalog = getAdvisorCatalog(options.catalog);
  const decisions = normalizeAdvisorDecisions(cfg.advisorDecisions);
  const includeDecided = Boolean(options.includeDecided);
  const onlyNew = Boolean(options.onlyNewSinceLastReview);
  const sinceVersion = normalizeAdvisorVersion(
    options.sinceVersion !== undefined ? options.sinceVersion : cfg.advisorLastReviewedVersion
  );

  if (onlyNew && options.requireBaselineVersion && !sinceVersion) {
    return [];
  }

  /** @type {PendingAdvisorRecommendation[]} */
  const pending = [];
  for (const rec of catalog) {
    if (!rec || typeof rec.id !== 'string' || typeof rec.applies !== 'function') continue;
    const prevDecision = Object.hasOwn(decisions, rec.id) ? decisions[rec.id] : null;
    if (!includeDecided && prevDecision) continue;
    if (onlyNew && sinceVersion) {
      const cmp = compareSemver(rec.introducedIn, sinceVersion);
      if (cmp === null || cmp <= 0) continue;
    }
    let applicable = false;
    try {
      applicable = Boolean(rec.applies(cfg, env || {}));
    } catch {
      applicable = false;
    }
    if (!applicable) continue;
    pending.push({
      ...rec,
      currentValue: getRecommendationCurrentValue(cfg, rec),
      previousDecision: prevDecision,
    });
  }
  return pending;
}

/**
 * Compute structured advisor status for CLI `--json`, Preferences summary, and tests.
 *
 * @param {Record<string, unknown> | null | undefined} config
 * @param {Record<string, any>} [env]
 * @param {{
 *   onlyNewSinceLastReview?: boolean,
 *   includeDecided?: boolean,
 *   currentVersion?: string,
 *   catalog?: readonly AdvisorRecommendation[] | null,
 * }} [options]
 */
export function getAdvisorStatus(config, env = process.env, options = {}) {
  const cfg = normalizeConfig(config);
  const catalog = getAdvisorCatalog(options.catalog);
  const currentVersion = normalizeAdvisorVersion(options.currentVersion) || getAppVersion();
  const decisions = normalizeAdvisorDecisions(cfg.advisorDecisions);
  const applicableAll = getPendingRecommendations(cfg, env, { includeDecided: true, catalog });
  const pendingAll = getPendingRecommendations(cfg, env, { includeDecided: false, catalog });
  const pendingNew = getPendingRecommendations(cfg, env, {
    onlyNewSinceLastReview: true,
    includeDecided: false,
    catalog,
  });
  const pending = getPendingRecommendations(cfg, env, {
    onlyNewSinceLastReview: Boolean(options.onlyNewSinceLastReview),
    includeDecided: Boolean(options.includeDecided),
    catalog,
  });
  return {
    currentVersion,
    lastReviewedVersion: cfg.advisorLastReviewedVersion,
    noticeDismissedVersion: cfg.advisorNoticeDismissedVersion,
    totalCatalog: catalog.length,
    applicableCount: applicableAll.length,
    pendingCount: pendingAll.length,
    newSinceLastReviewCount: pendingNew.length,
    decidedCount: Object.keys(decisions).length,
    decisions,
    pending,
  };
}

/**
 * Determine whether the TUI should display a dismissible new-release advisor notice.
 * Only triggers when a newer release introduces unseen applicable recommendations
 * beyond `advisorLastReviewedVersion` (or `lastSeenVersion` for pre-advisor upgrades).
 *
 * @param {Record<string, unknown> | null | undefined} config
 * @param {Record<string, any>} [env]
 * @param {{
 *   currentVersion?: string,
 *   configExisted?: boolean,
 *   sinceVersion?: string | null,
 *   catalog?: readonly AdvisorRecommendation[] | null,
 * }} [options]
 */
export function getAdvisorUpgradeNotice(config, env = process.env, options = {}) {
  if (options.configExisted === false) return null;
  const cfg = normalizeConfig(config);
  const currentVersion = normalizeAdvisorVersion(options.currentVersion) || getAppVersion();
  const dismissedCmp = cfg.advisorNoticeDismissedVersion
    ? compareSemver(cfg.advisorNoticeDismissedVersion, currentVersion)
    : null;
  if (dismissedCmp !== null && dismissedCmp >= 0) {
    return null;
  }
  const baselineVersion =
    normalizeAdvisorVersion(options.sinceVersion) || cfg.advisorLastReviewedVersion || cfg.lastSeenVersion;
  if (!baselineVersion) return null;
  const items = getPendingRecommendations(cfg, env, {
    onlyNewSinceLastReview: true,
    sinceVersion: baselineVersion,
    requireBaselineVersion: true,
    catalog: options.catalog,
  });
  if (items.length === 0) return null;
  const noun = items.length === 1 ? 'setting' : 'settings';
  return {
    count: items.length,
    version: currentVersion,
    baselineVersion,
    items,
    text: `${items.length} new recommended ${noun} in v${currentVersion} — press W or run hm setup --new`,
  };
}

/**
 * Build a normalized next `advisorDecisions` map by merging updates into existing decisions.
 *
 * @param {Record<string, import('./types.js').AdvisorDecisionRecord>} existingDecisions
 * @param {Array<{ id: string, decision: AdvisorDecisionKind }>} updates
 * @param {string} version
 * @param {string} decidedAt
 */
export function buildAdvisorDecisionMap(existingDecisions, updates, version, decidedAt) {
  const base = normalizeAdvisorDecisions(existingDecisions);
  const next = { ...base };
  const safeVersion = normalizeAdvisorVersion(version) || getAppVersion();
  const safeAt = typeof decidedAt === 'string' && Number.isFinite(Date.parse(decidedAt))
    ? decidedAt
    : new Date().toISOString();
  for (const item of updates || []) {
    if (!item || typeof item.id !== 'string') continue;
    if (!ADVISOR_DECISION_SET.has(item.decision)) continue;
    Object.defineProperty(next, item.id, {
      value: { decision: item.decision, decidedAt: safeAt, version: safeVersion },
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return normalizeAdvisorDecisions(next);
}

/**
 * Normalize flexible input (`PendingAdvisorRecommendation[]`, `Array<{ id, decision }>`,
 * or `Record<string, AdvisorDecisionKind>`) into canonical decision entries.
 *
 * @param {unknown} decisionsOrItems
 * @returns {Array<{ id: string, decision: AdvisorDecisionKind | 'skipped' }>}
 */
function normalizeDecisionInput(decisionsOrItems) {
  /** @type {Array<{ id: string, decision: AdvisorDecisionKind | 'skipped' }>} */
  const out = [];
  if (Array.isArray(decisionsOrItems)) {
    for (const entry of decisionsOrItems) {
      if (typeof entry === 'string') {
        out.push({ id: entry.trim().toLowerCase(), decision: 'accepted' });
      } else if (entry && typeof entry === 'object') {
        const rec = /** @type {Record<string, any>} */ (entry);
        const id = typeof rec.id === 'string' ? rec.id.trim().toLowerCase() : '';
        if (!id) continue;
        const decision = typeof rec.decision === 'string' ? rec.decision.trim().toLowerCase() : 'accepted';
        if (decision === 'skipped' || ADVISOR_DECISION_SET.has(decision)) {
          out.push({ id, decision: /** @type {AdvisorDecisionKind | 'skipped'} */ (decision) });
        }
      }
    }
    return out;
  }
  if (decisionsOrItems && typeof decisionsOrItems === 'object') {
    for (const [rawId, rawDecision] of Object.entries(decisionsOrItems)) {
      const id = rawId.trim().toLowerCase();
      const decision = typeof rawDecision === 'string' ? rawDecision.trim().toLowerCase() : '';
      if (!id) continue;
      if (decision === 'skipped' || ADVISOR_DECISION_SET.has(decision)) {
        out.push({ id, decision: /** @type {AdvisorDecisionKind | 'skipped'} */ (decision) });
      }
    }
  }
  return out;
}

/**
 * Pure planner computing config patch, diff records, and next advisor decision state
 * without performing any filesystem I/O.
 *
 * @param {Record<string, unknown>} config
 * @param {unknown} decisionsOrItems
 * @param {{
 *   version?: string,
 *   now?: Date | string,
 *   markReviewed?: boolean,
 *   catalog?: readonly AdvisorRecommendation[] | null,
 * }} [options]
 */
export function planHmRecommendations(config, decisionsOrItems, options = {}) {
  const cfg = normalizeConfig(config);
  const catalog = getAdvisorCatalog(options.catalog);
  const byId = new Map(catalog.map((rec) => [rec.id, rec]));
  const version = normalizeAdvisorVersion(options.version) || getAppVersion();
  const decidedAt =
    options.now instanceof Date
      ? options.now.toISOString()
      : typeof options.now === 'string' && Number.isFinite(Date.parse(options.now))
        ? options.now
        : new Date().toISOString();

  const entries = normalizeDecisionInput(decisionsOrItems);
  /** @type {Record<string, unknown>} */
  const settingChanges = {};
  /** @type {Array<{ id: string, title: string, configKey: string, before: unknown, after: unknown }>} */
  const changes = [];
  /** @type {string[]} */
  const applied = [];
  /** @type {string[]} */
  const kept = [];
  /** @type {string[]} */
  const dismissed = [];
  /** @type {string[]} */
  const skipped = [];
  /** @type {Array<{ id: string, decision: AdvisorDecisionKind }>} */
  const persistedDecisions = [];

  for (const entry of entries) {
    const rec = byId.get(entry.id);
    if (!rec) continue;
    if (entry.decision === 'skipped') {
      skipped.push(rec.id);
      continue;
    }
    persistedDecisions.push({ id: rec.id, decision: entry.decision });
    if (entry.decision === 'accepted') {
      applied.push(rec.id);
      const before = getRecommendationCurrentValue(cfg, rec);
      if (before !== rec.recommendedValue) {
        settingChanges[rec.configKey] = rec.recommendedValue;
        changes.push({
          id: rec.id,
          title: rec.title,
          configKey: rec.configKey,
          before,
          after: rec.recommendedValue,
        });
      }
    } else if (entry.decision === 'kept') {
      kept.push(rec.id);
    } else if (entry.decision === 'dismissed') {
      dismissed.push(rec.id);
    }
  }

  const nextDecisions = buildAdvisorDecisionMap(cfg.advisorDecisions, persistedDecisions, version, decidedAt);
  const shouldMarkReviewed = options.markReviewed === true || (options.markReviewed !== false && skipped.length === 0 && persistedDecisions.length > 0);
  const nextLastReviewedVersion = shouldMarkReviewed ? version : cfg.advisorLastReviewedVersion;

  /** @type {Record<string, unknown>} */
  const configPatch = { ...settingChanges };
  if (persistedDecisions.length > 0) {
    configPatch.advisorDecisions = nextDecisions;
  }
  if (shouldMarkReviewed) {
    configPatch.advisorLastReviewedVersion = nextLastReviewedVersion;
    configPatch.advisorNoticeDismissedVersion = version;
  }
  const nextConfig = normalizeConfig({ ...cfg, ...configPatch });
  return {
    configPatch,
    changes,
    applied,
    kept,
    dismissed,
    skipped,
    nextDecisions,
    nextLastReviewedVersion,
    nextConfig,
    hasWrite: Object.keys(configPatch).length > 0,
  };
}

/**
 * Apply recommendation decisions and persist them atomically to `config.json`.
 *
 * @param {unknown} decisionsOrItems
 * @param {{
 *   configDir?: string,
 *   config?: Record<string, unknown>,
 *   dryRun?: boolean,
 *   version?: string,
 *   now?: Date | string,
 *   markReviewed?: boolean,
 *   catalog?: readonly AdvisorRecommendation[] | null,
 *   saveConfigFn?: typeof saveConfig,
 * }} [opts]
 * @feature config-writes
 * @boundary Applies guided settings advisor recommendations and persists versioned decision metadata atomically via saveConfig().
 */
export function applyHmRecommendations(decisionsOrItems, opts = {}) {
  const dryRun = Boolean(opts.dryRun);
  const baseCfg = opts.config
    ? normalizeConfig(opts.config)
    : dryRun
      ? loadConfigReadOnly({ configDir: opts.configDir })
      : loadConfig({ configDir: opts.configDir });

  const plan = planHmRecommendations(baseCfg, decisionsOrItems, {
    version: opts.version,
    now: opts.now,
    markReviewed: opts.markReviewed,
    catalog: opts.catalog,
  });

  if (dryRun || !plan.hasWrite) {
    return {
      ok: true,
      dryRun,
      wrote: false,
      applied: plan.applied,
      kept: plan.kept,
      dismissed: plan.dismissed,
      skipped: plan.skipped,
      changes: plan.changes,
      configPatch: plan.configPatch,
      config: plan.nextConfig,
    };
  }

  const writer = typeof opts.saveConfigFn === 'function' ? opts.saveConfigFn : saveConfig;
  const saveRes = writer(plan.configPatch, { configDir: opts.configDir });
  if (!saveRes || !saveRes.ok) {
    const failed = /** @type {{ error?: string, code?: string | null }} */ (saveRes || {});
    return {
      ok: false,
      dryRun: false,
      wrote: false,
      applied: plan.applied,
      kept: plan.kept,
      dismissed: plan.dismissed,
      skipped: plan.skipped,
      changes: plan.changes,
      configPatch: plan.configPatch,
      config: baseCfg,
      error: failed.error || 'Failed to save config',
      code: failed.code || null,
    };
  }

  return {
    ok: true,
    dryRun: false,
    wrote: true,
    applied: plan.applied,
    kept: plan.kept,
    dismissed: plan.dismissed,
    skipped: plan.skipped,
    changes: plan.changes,
    configPatch: plan.configPatch,
    config: saveRes.config || plan.nextConfig,
    configPath: saveRes.path || null,
  };
}

/**
 * Reset all persisted advisor decisions and review version markers via atomic `saveConfig()`.
 *
 * @param {{ configDir?: string, saveConfigFn?: typeof saveConfig }} [opts]
 * @feature config-writes
 * @boundary Clears persisted advisor decision state atomically via saveConfig().
 */
export function resetAdvisorDecisions(opts = {}) {
  const writer = typeof opts.saveConfigFn === 'function' ? opts.saveConfigFn : saveConfig;
  return writer(
    {
      advisorDecisions: {},
      advisorLastReviewedVersion: null,
      advisorNoticeDismissedVersion: null,
    },
    { configDir: opts.configDir }
  );
}

/**
 * Persist dismissal of the new-release advisor notice for `version` without discarding pending items.
 *
 * @param {string} version
 * @param {{ configDir?: string, saveConfigFn?: typeof saveConfig }} [opts]
 * @feature config-writes
 * @boundary Persists versioned dismissal of the settings advisor upgrade notice atomically via saveConfig().
 */
export function dismissAdvisorUpgradeNotice(version, opts = {}) {
  const safeVersion = normalizeAdvisorVersion(version) || getAppVersion();
  const writer = typeof opts.saveConfigFn === 'function' ? opts.saveConfigFn : saveConfig;
  return writer({ advisorNoticeDismissedVersion: safeVersion }, { configDir: opts.configDir });
}
