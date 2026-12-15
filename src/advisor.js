import {
  DEFAULT_CONFIG,
  loadConfig,
  loadConfigReadOnly,
  normalizeConfig,
  normalizeAdvisorDecisions,
  normalizeAdvisorSeenHarnesses,
  normalizeAdvisorVersion,
  saveConfig,
} from './config.js';
import { getAppVersion } from './app-version.js';
import { IS_WSL } from './platform.js';
import { compareSemver } from './versions.js';
import { requireAdvisorGuidance } from './advisor-guidance.js';
import {
  extractDetectedHarnessIds,
  getHarnessAdvisorCatalog,
  getPendingHarnessRecommendations,
} from './advisor-harnesses.js';

export {
  HARNESS_ADVISOR_CATALOG,
  applyHarnessRecommendations,
  evaluateHarnessRecommendation,
  extractDetectedHarnessIds,
  getAdvisorHarnessIds,
  getHarnessAdvisorCatalog,
  getPendingHarnessRecommendations,
} from './advisor-harnesses.js';
export {
  buildRedactedConfigDiffPreview,
  patchJsonConfig,
  patchTomlScalarConfig,
  readHarnessConfigSafe,
  scrubAdvisorSecretText,
} from './advisor-patchers.js';

export const ADVISOR_CATEGORIES = Object.freeze(['safety', 'workflow', 'ui', 'privacy']);
export const ADVISOR_DECISIONS = Object.freeze(['accepted', 'kept', 'dismissed']);
export const ADVISOR_SCOPES = Object.freeze(['hm', 'harnesses', 'all']);
const ADVISOR_DECISION_SET = new Set(ADVISOR_DECISIONS);
const ADVISOR_SCOPE_SET = new Set(ADVISOR_SCOPES);

/**
 * Normalize advisor scope filter (`hm` | `harnesses` | `all`).
 * @param {unknown} raw
 * @param {'hm' | 'harnesses' | 'all'} [fallback='all']
 * @returns {'hm' | 'harnesses' | 'all'}
 */
export function normalizeAdvisorScope(raw, fallback = 'all') {
  if (typeof raw === 'string') {
    const norm = raw.trim().toLowerCase();
    if (ADVISOR_SCOPE_SET.has(norm)) return /** @type {'hm' | 'harnesses' | 'all'} */ (norm);
  }
  return fallback;
}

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
 *   scope?: 'hm' | 'harnesses' | 'all',
 *   detectedHarnesses?: unknown,
 *   homeDir?: string,
 *   harnessCatalog?: readonly import('./advisor-harnesses.js').HarnessAdvisorRecommendation[] | null,
 * }} [options]
 */
export function getAdvisorStatus(config, env = process.env, options = {}) {
  const cfg = normalizeConfig(config);
  const catalog = getAdvisorCatalog(options.catalog);
  const harnessCatalog = getHarnessAdvisorCatalog(options.harnessCatalog);
  const scope = normalizeAdvisorScope(options.scope, 'all');
  const detectedHarnesses = extractDetectedHarnessIds(options.detectedHarnesses);
  const currentVersion = normalizeAdvisorVersion(options.currentVersion) || getAppVersion();
  const decisions = normalizeAdvisorDecisions(cfg.advisorDecisions);
  const applicableAll = scope === 'harnesses' ? [] : getPendingRecommendations(cfg, env, { includeDecided: true, catalog });
  const pendingAll = scope === 'harnesses' ? [] : getPendingRecommendations(cfg, env, { includeDecided: false, catalog });
  const pendingNew =
    scope === 'harnesses'
      ? []
      : getPendingRecommendations(cfg, env, {
          onlyNewSinceLastReview: true,
          includeDecided: false,
          catalog,
        });
  const hmPending =
    scope === 'harnesses'
      ? []
      : getPendingRecommendations(cfg, env, {
          onlyNewSinceLastReview: Boolean(options.onlyNewSinceLastReview),
          includeDecided: Boolean(options.includeDecided),
          catalog,
        });
  const harnessEvalOpts = {
    homeDir: options.homeDir,
    harnessCatalog: options.harnessCatalog,
  };
  const evaluatedHarnesses =
    scope !== 'hm' && detectedHarnesses.length > 0
      ? getPendingHarnessRecommendations(cfg, detectedHarnesses, env, {
          ...harnessEvalOpts,
          includeDecided: true,
        })
      : [];
  const harnessSinceVersion = normalizeAdvisorVersion(cfg.advisorLastReviewedVersion || cfg.lastSeenVersion);
  const seenHarnessSet = new Set(Array.isArray(cfg.advisorSeenHarnesses) ? cfg.advisorSeenHarnesses : []);
  const isNewHarnessItem = (item) => {
    if (!harnessSinceVersion && seenHarnessSet.size === 0) return true;
    const cmp = harnessSinceVersion ? compareSemver(item.introducedIn, harnessSinceVersion) : null;
    return (cmp !== null && cmp > 0) || Boolean(item.newlyDetectedHarness);
  };
  const harnessPendingAll = evaluatedHarnesses.filter((item) => !item.previousDecision);
  const harnessPendingNew = harnessPendingAll.filter(isNewHarnessItem);
  const harnessPending =
    scope === 'hm' || detectedHarnesses.length === 0
      ? []
      : evaluatedHarnesses.filter((item) => {
          if (!options.includeDecided && item.previousDecision) return false;
          if (options.onlyNewSinceLastReview && !isNewHarnessItem(item)) return false;
          return true;
        });
  const combinedPending = [
    ...hmPending.map((rec) => ({ ...rec, kind: /** @type {'hm'} */ ('hm') })),
    ...harnessPending,
  ];
  return {
    scope,
    currentVersion,
    lastReviewedVersion: cfg.advisorLastReviewedVersion,
    noticeDismissedVersion: cfg.advisorNoticeDismissedVersion,
    seenHarnesses: cfg.advisorSeenHarnesses,
    detectedHarnesses,
    totalCatalog:
      scope === 'hm' ? catalog.length : scope === 'harnesses' ? harnessCatalog.length : catalog.length + harnessCatalog.length,
    hmCatalogCount: catalog.length,
    harnessCatalogCount: harnessCatalog.length,
    applicableCount: applicableAll.length + evaluatedHarnesses.length,
    pendingCount: pendingAll.length + harnessPendingAll.length,
    newSinceLastReviewCount: pendingNew.length + harnessPendingNew.length,
    hmPendingCount: pendingAll.length,
    harnessPendingCount: harnessPendingAll.length,
    harnessNewSinceLastReviewCount: harnessPendingNew.length,
    decidedCount: Object.keys(decisions).length,
    decisions,
    pending: hmPending,
    hmPending,
    harnessPending,
    combinedPending,
  };
}

/**
 * Determine whether the TUI should display a dismissible new-release or newly-installed-harness
 * advisor notice. Triggers when a newer release introduces unseen applicable recommendations
 * beyond `advisorLastReviewedVersion` (or `lastSeenVersion`), OR when a newly detected harness
 * unlocks unseen recommendations.
 *
 * @param {Record<string, unknown> | null | undefined} config
 * @param {Record<string, any>} [env]
 * @param {{
 *   currentVersion?: string,
 *   configExisted?: boolean,
 *   sinceVersion?: string | null,
 *   catalog?: readonly AdvisorRecommendation[] | null,
 *   detectedHarnesses?: unknown,
 *   homeDir?: string,
 *   harnessCatalog?: readonly import('./advisor-harnesses.js').HarnessAdvisorRecommendation[] | null,
 * }} [options]
 */
export function getAdvisorUpgradeNotice(config, env = process.env, options = {}) {
  if (options.configExisted === false) return null;
  const cfg = normalizeConfig(config);
  const currentVersion = normalizeAdvisorVersion(options.currentVersion) || getAppVersion();
  const dismissedCmp = cfg.advisorNoticeDismissedVersion
    ? compareSemver(cfg.advisorNoticeDismissedVersion, currentVersion)
    : null;
  const versionDismissed = dismissedCmp !== null && dismissedCmp >= 0;
  const baselineVersion =
    normalizeAdvisorVersion(options.sinceVersion) || cfg.advisorLastReviewedVersion || cfg.lastSeenVersion;
  const hasSeenBaseline = Boolean(baselineVersion) || (Array.isArray(cfg.advisorSeenHarnesses) && cfg.advisorSeenHarnesses.length > 0);
  if (!hasSeenBaseline) return null;

  const hmItems =
    !versionDismissed && baselineVersion
      ? getPendingRecommendations(cfg, env, {
          onlyNewSinceLastReview: true,
          sinceVersion: baselineVersion,
          requireBaselineVersion: true,
          catalog: options.catalog,
        })
      : [];

  const detectedIds = extractDetectedHarnessIds(options.detectedHarnesses);
  const rawHarnessItems =
    detectedIds.length > 0
      ? getPendingHarnessRecommendations(cfg, detectedIds, env, {
          onlyNewSinceLastReview: true,
          sinceVersion: baselineVersion,
          requireBaselineVersion: true,
          homeDir: options.homeDir,
          harnessCatalog: options.harnessCatalog,
        })
      : [];
  // After dismissing a release notice, only newly installed harnesses (not in advisorSeenHarnesses) re-trigger.
  const harnessItems = versionDismissed
    ? rawHarnessItems.filter((item) => item.newlyDetectedHarness)
    : rawHarnessItems;

  const totalCount = hmItems.length + harnessItems.length;
  if (totalCount === 0) return null;

  const newlyDetectedNames = [
    ...new Set(harnessItems.filter((item) => item.newlyDetectedHarness).map((item) => item.harnessName)),
  ];
  const noun = totalCount === 1 ? 'setting' : 'settings';
  const text =
    hmItems.length === 0 && newlyDetectedNames.length > 0
      ? `${totalCount} new recommended ${noun} for ${newlyDetectedNames.join(', ')} — press W or run hm setup --new`
      : `${totalCount} new recommended ${noun} in v${currentVersion} — press W or run hm setup --new`;

  return {
    count: totalCount,
    version: currentVersion,
    baselineVersion,
    items: hmItems,
    harnessItems,
    newlyDetectedHarnesses: [...new Set(harnessItems.filter((i) => i.newlyDetectedHarness).map((i) => i.harnessId))],
    detectedHarnesses: detectedIds,
    text,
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
 *   extraDecisions?: Array<{ id: string, decision: AdvisorDecisionKind }>,
 *   seenHarnesses?: readonly string[],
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

  for (const extra of Array.isArray(options.extraDecisions) ? options.extraDecisions : []) {
    if (extra && typeof extra.id === 'string' && ADVISOR_DECISION_SET.has(extra.decision)) {
      persistedDecisions.push({ id: extra.id.trim().toLowerCase(), decision: extra.decision });
    }
  }

  const nextDecisions = buildAdvisorDecisionMap(cfg.advisorDecisions, persistedDecisions, version, decidedAt);
  const shouldMarkReviewed = options.markReviewed === true || (options.markReviewed !== false && skipped.length === 0 && persistedDecisions.length > 0);
  const nextLastReviewedVersion = shouldMarkReviewed ? version : cfg.advisorLastReviewedVersion;
  const incomingSeen = Array.isArray(options.seenHarnesses) ? options.seenHarnesses : [];
  const nextSeenHarnesses =
    incomingSeen.length > 0
      ? normalizeAdvisorSeenHarnesses([...(cfg.advisorSeenHarnesses || []), ...incomingSeen])
      : cfg.advisorSeenHarnesses;
  const seenHarnessesChanged = JSON.stringify(nextSeenHarnesses) !== JSON.stringify(cfg.advisorSeenHarnesses || []);

  /** @type {Record<string, unknown>} */
  const configPatch = { ...settingChanges };
  if (persistedDecisions.length > 0) {
    configPatch.advisorDecisions = nextDecisions;
  }
  if (shouldMarkReviewed) {
    configPatch.advisorLastReviewedVersion = nextLastReviewedVersion;
    configPatch.advisorNoticeDismissedVersion = version;
  }
  if (seenHarnessesChanged) {
    configPatch.advisorSeenHarnesses = nextSeenHarnesses;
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
    nextSeenHarnesses,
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
 *   extraDecisions?: Array<{ id: string, decision: AdvisorDecisionKind }>,
 *   seenHarnesses?: readonly string[],
 *   loadLatestConfigFn?: () => Record<string, unknown>,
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
    extraDecisions: opts.extraDecisions,
    seenHarnesses: opts.seenHarnesses,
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
  const readLatest =
    typeof opts.loadLatestConfigFn === 'function'
      ? opts.loadLatestConfigFn
      : !opts.saveConfigFn
        ? () => loadConfigReadOnly({ configDir: opts.configDir })
        : null;
  const hasMergeableMetadata = Boolean(
    Array.isArray(plan.configPatch.advisorSeenHarnesses) ||
      plan.configPatch.advisorDecisions ||
      plan.configPatch.advisorLastReviewedVersion ||
      plan.configPatch.advisorNoticeDismissedVersion
  );
  let saveRes = null;
  if (readLatest && hasMergeableMetadata) {
    const decisionDelta = {};
    if (plan.configPatch.advisorDecisions && typeof plan.configPatch.advisorDecisions === 'object') {
      for (const [k, v] of Object.entries(plan.configPatch.advisorDecisions)) {
        if (!Object.hasOwn(baseCfg.advisorDecisions || {}, k) || JSON.stringify(baseCfg.advisorDecisions[k]) !== JSON.stringify(v)) {
          Object.defineProperty(decisionDelta, k, { value: v, enumerable: true, writable: true, configurable: true });
        }
      }
    }
    const incomingSeen = Array.isArray(opts.seenHarnesses)
      ? normalizeAdvisorSeenHarnesses(opts.seenHarnesses)
      : Array.isArray(plan.configPatch.advisorSeenHarnesses)
        ? plan.configPatch.advisorSeenHarnesses
        : [];
    for (let attempt = 0; attempt < 4; attempt++) {
      const latest = normalizeConfig(readLatest());
      /** @type {Record<string, unknown>} */
      const patchToWrite = { ...plan.configPatch };
      /** @type {Record<string, unknown>} */
      const expectedFields = {};
      if (Array.isArray(plan.configPatch.advisorSeenHarnesses)) {
        expectedFields.advisorSeenHarnesses = latest.advisorSeenHarnesses;
        patchToWrite.advisorSeenHarnesses = normalizeAdvisorSeenHarnesses([
          ...(latest.advisorSeenHarnesses || []),
          ...incomingSeen,
        ]);
      }
      if (plan.configPatch.advisorDecisions && typeof plan.configPatch.advisorDecisions === 'object') {
        expectedFields.advisorDecisions = latest.advisorDecisions;
        const mergedDecisions = { ...normalizeAdvisorDecisions(latest.advisorDecisions) };
        for (const [k, v] of Object.entries(decisionDelta)) {
          Object.defineProperty(mergedDecisions, k, { value: v, enumerable: true, writable: true, configurable: true });
        }
        patchToWrite.advisorDecisions = normalizeAdvisorDecisions(mergedDecisions);
      }
      for (const verKey of ['advisorLastReviewedVersion', 'advisorNoticeDismissedVersion']) {
        if (verKey in patchToWrite) {
          expectedFields[verKey] = latest[verKey] ?? null;
          if (typeof patchToWrite[verKey] === 'string' && typeof latest[verKey] === 'string') {
            const cmp = compareSemver(latest[verKey], /** @type {string} */ (patchToWrite[verKey]));
            if (cmp !== null && cmp > 0) patchToWrite[verKey] = latest[verKey];
          }
        }
      }
      saveRes = writer(patchToWrite, { configDir: opts.configDir, expectedFields });
      if (saveRes?.ok || saveRes?.code !== 'ECONFLICT') break;
    }
  } else {
    saveRes = writer(plan.configPatch, { configDir: opts.configDir });
  }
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
      advisorSeenHarnesses: [],
    },
    { configDir: opts.configDir }
  );
}

/**
 * Persist dismissal of the new-release advisor notice for `version` without discarding pending items.
 *
 * @param {string} version
 * @param {{
 *   configDir?: string,
 *   seenHarnesses?: readonly string[],
 *   existingSeenHarnesses?: readonly string[],
 *   loadLatestConfigFn?: () => Record<string, unknown>,
 *   saveConfigFn?: typeof saveConfig,
 * }} [opts]
 * @feature config-writes
 * @boundary Persists versioned dismissal of the settings advisor upgrade notice atomically via saveConfig().
 */
export function dismissAdvisorUpgradeNotice(version, opts = {}) {
  const safeVersion = normalizeAdvisorVersion(version) || getAppVersion();
  const writer = typeof opts.saveConfigFn === 'function' ? opts.saveConfigFn : saveConfig;
  const incomingSeen = Array.isArray(opts.seenHarnesses) ? normalizeAdvisorSeenHarnesses(opts.seenHarnesses) : [];
  const readLatest =
    typeof opts.loadLatestConfigFn === 'function'
      ? opts.loadLatestConfigFn
      : !opts.saveConfigFn
        ? () => loadConfigReadOnly({ configDir: opts.configDir })
        : null;

  if (readLatest) {
    let saveRes = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      const latest = normalizeConfig(readLatest());
      /** @type {Record<string, unknown>} */
      const patch = { advisorNoticeDismissedVersion: safeVersion };
      /** @type {Record<string, unknown>} */
      const expectedFields = { advisorNoticeDismissedVersion: latest.advisorNoticeDismissedVersion ?? null };
      if (typeof latest.advisorNoticeDismissedVersion === 'string') {
        const cmp = compareSemver(latest.advisorNoticeDismissedVersion, safeVersion);
        if (cmp !== null && cmp > 0) patch.advisorNoticeDismissedVersion = latest.advisorNoticeDismissedVersion;
      }
      if (incomingSeen.length > 0) {
        expectedFields.advisorSeenHarnesses = latest.advisorSeenHarnesses;
        patch.advisorSeenHarnesses = normalizeAdvisorSeenHarnesses([
          ...(latest.advisorSeenHarnesses || []),
          ...incomingSeen,
        ]);
      }
      saveRes = writer(patch, { configDir: opts.configDir, expectedFields });
      if (saveRes?.ok || saveRes?.code !== 'ECONFLICT') break;
    }
    return saveRes;
  }

  /** @type {Record<string, unknown>} */
  const patch = { advisorNoticeDismissedVersion: safeVersion };
  if (incomingSeen.length > 0) {
    const existing = Array.isArray(opts.existingSeenHarnesses) ? opts.existingSeenHarnesses : [];
    patch.advisorSeenHarnesses = normalizeAdvisorSeenHarnesses([...existing, ...incomingSeen]);
  }
  return writer(patch, { configDir: opts.configDir });
}
