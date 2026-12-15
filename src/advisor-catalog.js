// Pure declarative catalog of recommended `hm` settings (#894).

import { IS_WSL } from './platform.js';
import { requireAdvisorGuidance } from './advisor-guidance.js';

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
 * @type {readonly import('./advisor.js').AdvisorRecommendation[]}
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
