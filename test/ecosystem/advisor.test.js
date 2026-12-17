import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rmTemp } from '../helpers/rm-temp.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');

const [
  { DEFAULT_CONFIG, loadConfigReadOnly, normalizeConfig, normalizeAdvisorDecisions, normalizeAdvisorVersion, saveConfigSafe },
  {
    ADVISOR_CATALOG,
    ADVISOR_CATEGORIES,
    applyHmRecommendations,
    dismissAdvisorUpgradeNotice,
    formatAdvisorValue,
    getAdvisorStatus,
    getAdvisorUpgradeNotice,
    getPendingRecommendations,
    planHmRecommendations,
    resetAdvisorDecisions,
  },
  { cmdSetup, parseSetupPromptChoice },
  { validateCliJsonPayload },
  { generateBashCompletion, generateFishCompletion, generatePwshCompletion, generateZshCompletion },
  { createAdvisorModalState, buildAdvisorModal, handleAdvisorModalKey, maybeAttachAdvisorUpgradeNotice },
  { createWelcomeModalState, buildWelcomeModal, handleWelcomeModalKey },
  { createSettingsModalState, getSettingsRows, handleSettingsModalKey },
  { buildCommandPaletteItems },
  { createInitialTuiState, getTopActiveModal },
  { renderFrame },
  { createTuiActions },
  { createKeypressHandler },
  { setIconMode, setColorEnabled, stripAnsi, visibleLength, c },
] = await Promise.all([
  import('../../src/config.js'),
  import('../../src/advisor.js'),
  import('../../src/cli/setup.js'),
  import('../../src/json-contracts.js'),
  import('../../src/cli/completion.js'),
  import('../../src/tui/advisor.js'),
  import('../../src/tui/welcome.js'),
  import('../../src/tui/settings.js'),
  import('../../src/tui/palette.js'),
  import('../../src/tui/state.js'),
  import('../../src/tui/render.js'),
  import('../../src/tui/actions.js'),
  import('../../src/tui/keypress.js'),
  import('../../src/ansi.js'),
]);

function createSandbox(prefix = 'hm-894-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const home = path.join(root, 'home');
  const configDir = path.join(root, 'config');
  const cacheDir = path.join(root, 'cache');
  for (const d of [home, configDir, cacheDir]) fs.mkdirSync(d, { recursive: true });
  return {
    root,
    home,
    configDir,
    cacheDir,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: root,
      XDG_CACHE_HOME: cacheDir,
      APPDATA: root,
      LOCALAPPDATA: root,
      HM_CONFIG_DIR: configDir,
      HM_CACHE_DIR: cacheDir,
      HM_NO_PATH_CHECK: '1',
      HM_NO_DEPRECATION: '1',
      HM_DISABLE_HOST_DISCOVERY: '1',
      NO_COLOR: '1',
    },
    cleanup() {
      rmTemp(root);
    },
  };
}

function runHm(args, sb, extraEnv = {}) {
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    cwd: sb.root,
    env: { ...sb.env, ...extraEnv },
    encoding: 'utf8',
  });
}

// ── 1. Catalog & Cross-Platform Predicates ───────────────────────────────────

test('#894 advisor catalog covers required settings with valid metadata and predicates', () => {
  const seenIds = new Set();
  const coveredKeys = new Set();
  for (const rec of ADVISOR_CATALOG) {
    assert.match(rec.id, /^[a-z0-9][a-z0-9-]{0,63}$/);
    assert.ok(!seenIds.has(rec.id), `duplicate catalog id: ${rec.id}`);
    seenIds.add(rec.id);
    assert.match(rec.introducedIn, /^\d+\.\d+\.\d+$/);
    assert.ok(ADVISOR_CATEGORIES.includes(rec.category), `invalid category: ${rec.category}`);
    assert.ok(Object.hasOwn(DEFAULT_CONFIG, rec.configKey), `unknown configKey: ${rec.configKey}`);
    assert.ok(typeof rec.title === 'string' && rec.title.length >= 6);
    assert.ok(typeof rec.why === 'string' && rec.why.includes('Trade-off:'));
    assert.equal(typeof rec.applies, 'function');
    coveredKeys.add(rec.configKey);
  }

  for (const requiredKey of [
    'autoBackupEnabled',
    'autoBackupIntervalHours',
    'autoSyncSkills',
    'useGithubToken',
    'activityLogEnabled',
    'errorJournalEnabled',
    'viewMode',
    'density',
    'theme',
    'icons',
    'remoteControlEnabled',
    'detectDesktopApps',
    'oscProgress',
    'reducedMotion',
  ]) {
    assert.ok(coveredKeys.has(requiredKey), `catalog missing required key: ${requiredKey}`);
  }
});

test('#894 predicates respect OS/WSL/headless/terminal/env overrides and skip matching values', () => {
  const macDesktopEnv = { platform: 'darwin', isWsl: false, TERM_PROGRAM: 'iTerm.app', TERM: 'xterm-256color' };
  const winTermEnv = { platform: 'win32', isWsl: false, WT_SESSION: '1', TERM: 'xterm-256color' };
  const linuxHeadlessEnv = { platform: 'linux', isWsl: false, TERM: 'xterm-256color' };
  const wslEnv = { platform: 'linux', isWsl: true, WSL_DISTRO_NAME: 'Ubuntu', TERM: 'xterm-256color' };
  const sshNoColorEnv = { platform: 'linux', isWsl: false, SSH_CONNECTION: '1 2 3 4', NO_COLOR: '1', TERM: 'dumb' };

  const macPendingIds = new Set(getPendingRecommendations(DEFAULT_CONFIG, macDesktopEnv).map((r) => r.id));
  assert.ok(macPendingIds.has('auto-sync-skills'));
  assert.ok(macPendingIds.has('auto-backup-interval'));
  assert.ok(macPendingIds.has('view-mode-full'));
  assert.ok(macPendingIds.has('density-compact'));
  assert.ok(macPendingIds.has('theme-system'));
  assert.ok(macPendingIds.has('remote-control-hardening'));
  assert.ok(!macPendingIds.has('detect-desktop-apps-headless'));
  assert.ok(!macPendingIds.has('auto-backup-enabled'), 'already true on default config');
  assert.ok(!macPendingIds.has('reduced-motion-env'), 'not reduced motion on local macOS desktop');

  const winPendingIds = new Set(
    getPendingRecommendations({ ...DEFAULT_CONFIG, oscProgress: false, detectDesktopApps: false }, winTermEnv).map((r) => r.id)
  );
  assert.ok(winPendingIds.has('osc-progress-enabled'));
  assert.ok(winPendingIds.has('detect-desktop-apps-desktop'));
  assert.ok(!winPendingIds.has('detect-desktop-apps-headless'));

  const headlessIds = new Set(getPendingRecommendations(DEFAULT_CONFIG, linuxHeadlessEnv).map((r) => r.id));
  assert.ok(headlessIds.has('detect-desktop-apps-headless'));
  assert.ok(!headlessIds.has('detect-desktop-apps-desktop'));

  const wslIds = new Set(getPendingRecommendations(DEFAULT_CONFIG, wslEnv).map((r) => r.id));
  assert.ok(wslIds.has('detect-desktop-apps-headless'));

  const sshIds = new Set(
    getPendingRecommendations(
      { ...DEFAULT_CONFIG, useGithubToken: false, icons: 'nerd', oscProgress: false },
      { ...sshNoColorEnv, HM_NO_GITHUB_AUTH: '1', HM_NO_REMOTE: '1' }
    ).map((r) => r.id)
  );
  assert.ok(sshIds.has('reduced-motion-env'));
  assert.ok(!sshIds.has('theme-system'), 'NO_COLOR skips theme recommendation');
  assert.ok(!sshIds.has('icons-auto'), 'TERM=dumb skips auto icons');
  assert.ok(!sshIds.has('osc-progress-enabled'), 'TERM=dumb skips OSC progress');
  assert.ok(!sshIds.has('use-github-token'), 'HM_NO_GITHUB_AUTH=1 skips github token recommendation');
  assert.ok(!sshIds.has('remote-control-hardening'), 'HM_NO_REMOTE=1 skips remote control recommendation');

  assert.equal(formatAdvisorValue('autoBackupEnabled', true), 'on');
  assert.equal(formatAdvisorValue('autoBackupIntervalHours', 12), '12h');
});

// ── 2. Config Schema Validation & Versioned Incremental Rounds ───────────────

test('#894 config schema strictly validates advisorDecisions and review versions', () => {
  assert.deepEqual(DEFAULT_CONFIG.advisorDecisions, {});
  assert.equal(DEFAULT_CONFIG.advisorLastReviewedVersion, null);
  assert.equal(DEFAULT_CONFIG.advisorNoticeDismissedVersion, null);

  assert.equal(normalizeAdvisorVersion('2.16.0'), '2.16.0');
  assert.equal(normalizeAdvisorVersion('2.16.0-rc.1'), '2.16.0-rc.1');
  assert.equal(normalizeAdvisorVersion('not-a-semver'), null);
  assert.equal(normalizeAdvisorVersion(123), null);

  const raw = JSON.parse(
    JSON.stringify({
      'auto-sync-skills': { decision: 'accepted', decidedAt: '2026-12-01T00:00:00.000Z', version: '2.16.0' },
      'View-Mode-Full': { decision: 'kept', decidedAt: '2026-12-01T00:00:00.000Z', version: '2.16.0' },
      'bad-decision': { decision: 'invalid', decidedAt: '2026-12-01T00:00:00.000Z', version: '2.16.0' },
      'bad-version': { decision: 'dismissed', decidedAt: '2026-12-01T00:00:00.000Z', version: 'v2.16' },
      'bad-date': { decision: 'dismissed', decidedAt: 'nope', version: '2.16.0' },
      '../escape': { decision: 'accepted', decidedAt: '2026-12-01T00:00:00.000Z', version: '2.16.0' },
      __proto__: { decision: 'accepted', decidedAt: '2026-12-01T00:00:00.000Z', version: '2.16.0' },
      constructor: { decision: 'accepted', decidedAt: '2026-12-01T00:00:00.000Z', version: '2.16.0' },
    })
  );
  const normalized = normalizeAdvisorDecisions(raw);
  assert.deepEqual(Object.keys(normalized).sort(), ['auto-sync-skills', 'view-mode-full']);
  assert.equal(normalized['auto-sync-skills'].decision, 'accepted');
  assert.equal(normalized['view-mode-full'].decision, 'kept');
  assert.equal(Object.hasOwn(normalized, 'constructor'), false);

  const cfg = normalizeConfig({
    advisorDecisions: raw,
    advisorLastReviewedVersion: '2.16.0',
    advisorNoticeDismissedVersion: 'invalid',
  });
  assert.equal(cfg.advisorLastReviewedVersion, '2.16.0');
  assert.equal(cfg.advisorNoticeDismissedVersion, null);
});

test('#894 versioned incremental rounds surface only newly introduced items after upgrade', () => {
  const sb = createSandbox('hm-894-rounds-');
  try {
    const env = { platform: 'darwin', isWsl: false, TERM: 'xterm-256color' };
    const v216Catalog = [
      ADVISOR_CATALOG.find((r) => r.id === 'auto-sync-skills'),
      ADVISOR_CATALOG.find((r) => r.id === 'view-mode-full'),
      ADVISOR_CATALOG.find((r) => r.id === 'density-compact'),
    ];
    const v217NewItem = Object.freeze({
      id: 'future-safety-check',
      introducedIn: '2.17.0',
      category: 'safety',
      configKey: 'keepLatestOldBackup',
      recommendedValue: false,
      title: 'Future v2.17.0 recommendation',
      why: 'Test incremental round item. Trade-off: test only.',
      applies: (cfg) => cfg.keepLatestOldBackup !== false,
    });
    const v217Catalog = [...v216Catalog, v217NewItem];

    // Round 1 on v2.16.0: accept one, keep one, dismiss one.
    const applyRes = applyHmRecommendations(
      [
        { id: 'auto-sync-skills', decision: 'accepted' },
        { id: 'view-mode-full', decision: 'kept' },
        { id: 'density-compact', decision: 'dismissed' },
      ],
      { configDir: sb.configDir, version: '2.16.0', catalog: v216Catalog }
    );
    assert.equal(applyRes.ok, true);
    assert.equal(applyRes.wrote, true);
    assert.equal(applyRes.config.autoSyncSkills, true);
    assert.equal(applyRes.config.viewMode, 'simple');
    assert.equal(applyRes.config.density, 'comfortable');
    assert.equal(applyRes.config.advisorLastReviewedVersion, '2.16.0');

    // Verify 0600 permissions on POSIX.
    if (process.platform !== 'win32') {
      const mode = fs.statSync(path.join(sb.configDir, 'config.json')).mode & 0o777;
      assert.equal(mode, 0o600);
    }

    // Re-checking on v2.16.0 yields 0 pending and no upgrade notice.
    const savedV216 = loadConfigReadOnly({ configDir: sb.configDir });
    assert.equal(getPendingRecommendations(savedV216, env, { catalog: v216Catalog }).length, 0);
    assert.equal(getAdvisorUpgradeNotice(savedV216, env, { currentVersion: '2.16.0', catalog: v216Catalog }), null);

    // Upgrade to v2.17.0: ONLY the v2.17.0 recommendation appears in --new and in the upgrade notice.
    const newOnly = getPendingRecommendations(savedV216, env, {
      onlyNewSinceLastReview: true,
      catalog: v217Catalog,
    });
    assert.deepEqual(
      newOnly.map((r) => r.id),
      ['future-safety-check']
    );

    const upgradeNotice = getAdvisorUpgradeNotice(savedV216, env, {
      currentVersion: '2.17.0',
      catalog: v217Catalog,
    });
    assert.ok(upgradeNotice);
    assert.equal(upgradeNotice.count, 1);
    assert.equal(upgradeNotice.version, '2.17.0');
    assert.match(upgradeNotice.text, /1 new recommended setting in v2\.17\.0/);

    // Dismissing the upgrade notice hides it for v2.17.0 without wiping pending items.
    const dismissRes = dismissAdvisorUpgradeNotice('2.17.0', { configDir: sb.configDir });
    assert.equal(dismissRes.ok, true);
    const afterDismiss = loadConfigReadOnly({ configDir: sb.configDir });
    assert.equal(getAdvisorUpgradeNotice(afterDismiss, env, { currentVersion: '2.17.0', catalog: v217Catalog }), null);
    assert.deepEqual(
      getPendingRecommendations(afterDismiss, env, { onlyNewSinceLastReview: true, catalog: v217Catalog }).map((r) => r.id),
      ['future-safety-check']
    );

    // Pre-advisor user upgrading (lastSeenVersion: 2.15.0, advisorLastReviewedVersion: null) sees notice on v2.16.0,
    // while first-run (configExisted: false) does not.
    const preAdvisorCfg = { ...DEFAULT_CONFIG, lastSeenVersion: '2.15.0' };
    assert.ok(getAdvisorUpgradeNotice(preAdvisorCfg, env, { currentVersion: '2.16.0', configExisted: true, catalog: v216Catalog }));
    assert.equal(getAdvisorUpgradeNotice(preAdvisorCfg, env, { currentVersion: '2.16.0', configExisted: false, catalog: v216Catalog }), null);

    // Reset clears decisions and re-surfaces items.
    const resetRes = resetAdvisorDecisions({ configDir: sb.configDir });
    assert.equal(resetRes.ok, true);
    const afterReset = loadConfigReadOnly({ configDir: sb.configDir });
    assert.deepEqual(afterReset.advisorDecisions, {});
    assert.equal(afterReset.advisorLastReviewedVersion, null);
    assert.ok(getPendingRecommendations(afterReset, env, { catalog: v216Catalog }).length >= 2);
  } finally {
    sb.cleanup();
  }
});

// ── 3. CLI `hm setup` Flags, Dry-Run, JSON, Apply, Reset, Interactive ────────

test('#894 CLI hm setup supports --help, --json, --dry-run, --apply-recommended, --new, --all, --reset, and conflict errors', () => {
  const sb = createSandbox('hm-894-cli-');
  try {
    const helpRes = runHm(['setup', '--help'], sb);
    assert.equal(helpRes.status, 0);
    assert.match(helpRes.stdout, /--apply-recommended/);
    assert.match(helpRes.stdout, /--new/);
    assert.match(helpRes.stdout, /--all/);
    assert.match(helpRes.stdout, /--dry-run/);
    assert.match(helpRes.stdout, /--json/);

    // Conflict & stray positional checks exit 2.
    const conflictNewAll = runHm(['setup', '--new', '--all'], sb);
    assert.equal(conflictNewAll.status, 2);
    assert.match(conflictNewAll.stderr, /CONFLICTING_OPTIONS/);

    const conflictResetAll = runHm(['setup', '--reset', '--all'], sb);
    assert.equal(conflictResetAll.status, 2);
    assert.match(conflictResetAll.stderr, /CONFLICTING_OPTIONS/);

    const strayPos = runHm(['setup', 'extra'], sb);
    assert.equal(strayPos.status, 2);
    assert.match(strayPos.stderr, /UNEXPECTED_ARG/);

    // Read-only --json does NOT write config.json.
    const jsonRes = runHm(['setup', '--json'], sb);
    assert.equal(jsonRes.status, 0, jsonRes.stderr);
    const statusPayload = JSON.parse(jsonRes.stdout);
    const validStatus = validateCliJsonPayload('setup', statusPayload);
    assert.equal(validStatus.ok, true, validStatus.errors.join('; '));
    assert.equal(statusPayload.mode, 'pending');
    assert.ok(statusPayload.recommendations.length > 0);
    assert.equal(fs.existsSync(path.join(sb.configDir, 'config.json')), false, '--json must stay read-only');

    // --apply-recommended --dry-run previews diff without writing config.json.
    const dryApplyRes = runHm(['setup', '--apply-recommended', '--dry-run', '--json'], sb);
    assert.equal(dryApplyRes.status, 0, dryApplyRes.stderr);
    const dryPayload = JSON.parse(dryApplyRes.stdout);
    assert.equal(validateCliJsonPayload('setup', dryPayload).ok, true);
    assert.equal(dryPayload.dryRun, true);
    assert.equal(dryPayload.wrote, false);
    assert.ok(dryPayload.changes.length > 0);
    assert.equal(fs.existsSync(path.join(sb.configDir, 'config.json')), false);

    // --apply-recommended writes config.json and prints exact diff.
    const applyRes = runHm(['setup', '--apply-recommended'], sb);
    assert.equal(applyRes.status, 0, applyRes.stderr);
    assert.match(applyRes.stdout, /autoSyncSkills/);
    assert.match(applyRes.stdout, /Saved:/);
    const persisted = loadConfigReadOnly({ configDir: sb.configDir });
    assert.equal(persisted.autoSyncSkills, true);
    assert.ok(persisted.advisorLastReviewedVersion);
    assert.ok(Object.keys(persisted.advisorDecisions).length > 0);

    // Subsequent --json and --new --json report 0 pending.
    const afterJson = JSON.parse(runHm(['setup', '--json'], sb).stdout);
    assert.equal(afterJson.recommendations.length, 0);
    const afterNewJson = JSON.parse(runHm(['setup', '--new', '--json'], sb).stdout);
    assert.equal(afterNewJson.recommendations.length, 0);

    // --reset clears saved decisions.
    const resetJson = JSON.parse(runHm(['setup', '--reset', '--json'], sb).stdout);
    assert.equal(validateCliJsonPayload('setup', resetJson).ok, true);
    assert.equal(resetJson.mode, 'reset');
    assert.ok(resetJson.clearedCount > 0);
    assert.deepEqual(loadConfigReadOnly({ configDir: sb.configDir }).advisorDecisions, {});
  } finally {
    sb.cleanup();
  }
});

test('#894 CLI interactive walkthrough supports apply, keep, skip, dismiss, invalid reprompt, and quit', async () => {
  assert.equal(parseSetupPromptChoice('a'), 'accepted');
  assert.equal(parseSetupPromptChoice('keep'), 'kept');
  assert.equal(parseSetupPromptChoice('s'), 'skipped');
  assert.equal(parseSetupPromptChoice('d'), 'dismissed');
  assert.equal(parseSetupPromptChoice('q'), 'quit');
  assert.equal(parseSetupPromptChoice('wat'), null);

  const sb = createSandbox('hm-894-interactive-');
  const origLog = console.log;
  const logged = [];
  console.log = (...args) => logged.push(args.join(' '));
  try {
    const miniCatalog = [
      ADVISOR_CATALOG.find((r) => r.id === 'auto-sync-skills'),
      ADVISOR_CATALOG.find((r) => r.id === 'view-mode-full'),
      ADVISOR_CATALOG.find((r) => r.id === 'density-compact'),
      ADVISOR_CATALOG.find((r) => r.id === 'remote-control-hardening'),
    ];
    const answers = ['bad-input', 'a', 'k', 'd', 'q'];
    let idx = 0;
    const ctx = /** @type {any} */ ({
      flags: new Set(),
      jsonMode: false,
      appVersion: '2.16.0',
      c,
    });
    await cmdSetup(ctx, {
      configDir: sb.configDir,
      env: { platform: 'darwin', isWsl: false, TERM: 'xterm-256color' },
      catalog: miniCatalog,
      promptFn: async () => answers[idx++] ?? 'q',
    });

    const cfg = loadConfigReadOnly({ configDir: sb.configDir });
    assert.equal(cfg.autoSyncSkills, true);
    assert.equal(cfg.viewMode, 'simple');
    assert.equal(cfg.density, 'comfortable');
    assert.equal(cfg.advisorDecisions['auto-sync-skills']?.decision, 'accepted');
    assert.equal(cfg.advisorDecisions['view-mode-full']?.decision, 'kept');
    assert.equal(cfg.advisorDecisions['density-compact']?.decision, 'dismissed');
    assert.equal(cfg.advisorDecisions['remote-control-hardening'], undefined);
    // Quit early does not stamp advisorLastReviewedVersion as fully reviewed.
    assert.equal(cfg.advisorLastReviewedVersion, null);
    assert.ok(logged.some((l) => l.includes('Enter a (apply), k (keep)')));
    assert.ok(logged.some((l) => l.includes('autoSyncSkills')));
  } finally {
    console.log = origLog;
    sb.cleanup();
  }
});

test('#894 shell completions include setup subcommand and --apply-recommended flag', () => {
  for (const script of [generatePwshCompletion(), generateBashCompletion(), generateZshCompletion()]) {
    assert.match(script, /\bsetup\b/);
    assert.match(script, /--apply-recommended/);
  }
  const fish = generateFishCompletion();
  assert.match(fish, /\bsetup\b/);
  assert.match(fish, /-l apply-recommended/);
});

// ── 4. TUI Advisor Modal, Welcome, Preferences, Palette, & Upgrade Notice ───

test('#894 TUI advisor modal renders cleanly across ASCII/NO_COLOR/narrow terminals and handles keys safely', () => {
  const env = { platform: 'darwin', isWsl: false, TERM: 'xterm-256color' };
  const miniCatalog = [
    ADVISOR_CATALOG.find((r) => r.id === 'auto-sync-skills'),
    ADVISOR_CATALOG.find((r) => r.id === 'view-mode-full'),
  ];
  const am = createAdvisorModalState({
    config: DEFAULT_CONFIG,
    env,
    version: '2.16.0',
    catalog: miniCatalog,
  });
  assert.equal(am.phase, 'review');
  assert.equal(am.items.length, 2);

  // Render in ASCII + NO_COLOR at narrow 60x18 viewport.
  const prevIcon = 'unicode';
  setIconMode('ascii');
  setColorEnabled(false);
  try {
    const asciiLines = buildAdvisorModal(am, 60, 18);
    assert.ok(asciiLines.length <= 18);
    for (const line of asciiLines) {
      assert.ok(visibleLength(line) <= 60, `line overflowed 60 cols: ${visibleLength(line)}`);
      assert.equal(/[^\x20-\x7e]/.test(line), false, `non-ASCII char in ASCII mode: ${line}`);
    }
    const text = asciiLines.join('\n');
    assert.match(text, /Settings Advisor/);
    assert.match(text, /autoSyncSkills/);
    assert.match(text, /->/);
  } finally {
    setIconMode(prevIcon);
  }

  // Step through: apply first -> back -> keep first -> apply second -> summary -> save.
  let saved = null;
  let cancelled = false;
  const cbs = {
    onSave: (decisions, meta) => {
      saved = { decisions, meta };
    },
    onCancel: () => {
      cancelled = true;
    },
  };
  handleAdvisorModalKey(am, 'a', { name: 'a' }, cbs);
  assert.equal(am.index, 1);
  assert.equal(am.decisions['auto-sync-skills'], 'accepted');
  handleAdvisorModalKey(am, 'b', { name: 'b' }, cbs);
  assert.equal(am.index, 0);
  handleAdvisorModalKey(am, 'k', { name: 'k' }, cbs);
  assert.equal(am.decisions['auto-sync-skills'], 'kept');
  handleAdvisorModalKey(am, 'a', { name: 'a' }, cbs);
  assert.equal(am.phase, 'summary');

  const summaryText = stripAnsi(buildAdvisorModal(am, 90, 24).join('\n'));
  assert.match(summaryText, /Review complete/);
  assert.match(summaryText, /viewMode/);

  handleAdvisorModalKey(am, '\r', { name: 'return' }, cbs);
  assert.ok(saved);
  assert.equal(saved.meta.markReviewed, true);
  assert.deepEqual(saved.decisions, [
    { id: 'auto-sync-skills', decision: 'kept' },
    { id: 'view-mode-full', decision: 'accepted' },
  ]);

  // Esc exits cleanly via onCancel without invoking onSave.
  const am2 = createAdvisorModalState({ config: DEFAULT_CONFIG, env, version: '2.16.0', catalog: miniCatalog });
  handleAdvisorModalKey(am2, 'a', { name: 'a' }, cbs);
  saved = null;
  handleAdvisorModalKey(am2, '\x1b', { name: 'escape' }, cbs);
  assert.equal(cancelled, true);
  assert.equal(saved, null);

  // Empty modal offers [r] Re-review all.
  const emptyAm = createAdvisorModalState({
    config: { ...DEFAULT_CONFIG, autoSyncSkills: true, viewMode: 'full' },
    env,
    version: '2.16.0',
    catalog: miniCatalog,
  });
  assert.equal(emptyAm.phase, 'empty');
  let reviewedAll = false;
  handleAdvisorModalKey(emptyAm, 'r', { name: 'r' }, { onReviewAll: () => { reviewedAll = true; } });
  assert.equal(reviewedAll, true);
});

test('#894 TUI entry points: Welcome, Preferences, Command Palette, and dismissible upgrade notice', async () => {
  const sb = createSandbox('hm-894-tui-');
  try {
    // 1. Welcome modal [W] triggers onOpenAdvisor with modified draft fields.
    const wm = createWelcomeModalState({ mode: 'first-run', config: DEFAULT_CONFIG });
    const welcomeText = stripAnsi(buildWelcomeModal(wm, 100, 28).join('\n'));
    assert.match(welcomeText, /Guided Setup|Advisor/);
    let welcomeAdvisorPatch = null;
    handleWelcomeModalKey(wm, ' ', { name: 'space' }, {}); // toggle viewMode
    handleWelcomeModalKey(wm, 'W', { name: 'w', shift: true }, {
      onOpenAdvisor: (patch) => {
        welcomeAdvisorPatch = patch;
      },
    });
    assert.deepEqual(welcomeAdvisorPatch, { viewMode: 'full' });

    // 2. Preferences modal includes openAdvisor row and invokes onOpenAdvisor on Enter.
    const rows = getSettingsRows(DEFAULT_CONFIG, []);
    const advisorRow = rows.find((r) => r.key === 'openAdvisor');
    assert.ok(advisorRow, 'Preferences missing openAdvisor row');
    assert.equal(advisorRow.categoryId, 'advanced');
    const sm = createSettingsModalState(DEFAULT_CONFIG, []);
    sm.categoryIdx = 4; // Catalog & Advanced
    const advRows = rows.filter((r) => r.categoryId === 'advanced');
    sm.selected = advRows.findIndex((r) => r.key === 'openAdvisor');
    sm.focusPane = 'items';
    let openedFromPrefs = false;
    handleSettingsModalKey(sm, '\r', { name: 'return' }, {
      onOpenAdvisor: () => {
        openedFromPrefs = true;
      },
    });
    assert.equal(openedFromPrefs, true);

    // 3. Command palette includes view:advisor.
    const paletteItems = buildCommandPaletteItems(createInitialTuiState(), {});
    assert.ok(paletteItems.some((it) => it.id === 'view:advisor'));

    // 4. Upgrade notice -> Esc persists dismissal, W opens advisor modal, Enter saves atomically.
    const upgradedCfg = normalizeConfig({
      ...DEFAULT_CONFIG,
      lastSeenVersion: '2.15.0',
    });
    saveConfigSafe(upgradedCfg, { configDir: sb.configDir });

    const state = createInitialTuiState({ config: upgradedCfg, appVersion: '2.16.0' });
    const notice = maybeAttachAdvisorUpgradeNotice(
      state,
      upgradedCfg,
      '2.16.0',
      { platform: 'darwin', isWsl: false, TERM: 'xterm-256color' },
      true
    );
    assert.ok(notice);
    assert.equal(state.notice?.kind, 'advisor-upgrade');

    const frameWithNotice = stripAnsi(renderFrame(state, 110, 28));
    assert.match(frameWithNotice, /new recommended setting/);

    const actions = createTuiActions({
      state,
      runtime: { exited: false, tuiSuspended: false, pendingReleaseNotesReqId: 0, lastHitMap: {}, lastCols: 110, lastRows: 28 },
      services: {
        loadConfig: () => loadConfigReadOnly({ configDir: sb.configDir }),
        saveConfigSafe: (patch) => saveConfigSafe(patch, { configDir: sb.configDir }),
        resolveIconMode: () => ({ mode: 'unicode', setting: 'auto', detection: { reason: 'test' } }),
      },
      core: {
        stdout: { rows: 28, columns: 110 },
        env: { platform: 'darwin', isWsl: false, TERM: 'xterm-256color' },
        isSmallTerminal: () => false,
        clearToastTimer: () => {},
        triggerExit: () => {},
        setNotice: (level, text) => {
          state.notice = { level, text };
        },
        persistConfig: (patch) => saveConfigSafe(patch, { configDir: sb.configDir }),
        applyConfigState: (nextCfg) => {
          state.config = nextCfg;
        },
        render: () => {},
        releaseNotesTracker: { invalidate: () => {} },
      },
    });
    const onKey = createKeypressHandler({
      state,
      runtime: { exited: false, tuiSuspended: false, pendingReleaseNotesReqId: 0, lastHitMap: {}, lastCols: 110, lastRows: 28 },
      services: {},
      core: {
        isSmallTerminal: () => false,
        clearToastTimer: () => {},
        triggerExit: () => {},
        setNotice: (level, text) => {
          state.notice = { level, text };
        },
        render: () => {},
        releaseNotesTracker: { invalidate: () => {} },
      },
      actions,
      actionMenu: { openActionMenu: () => {} },
    });

    // Pressing Esc dismisses the notice and persists advisorNoticeDismissedVersion.
    await onKey('\x1b', { name: 'escape' });
    assert.equal(state.notice, null);
    assert.equal(loadConfigReadOnly({ configDir: sb.configDir }).advisorNoticeDismissedVersion, '2.16.0');

    // Pressing W opens the advisor modal and renders it as top modal.
    await onKey('W', { name: 'w', shift: true });
    assert.equal(getTopActiveModal(state), 'advisor');
    const modalFrame = stripAnsi(renderFrame(state, 110, 28));
    assert.match(modalFrame, /Settings Advisor/);

    // Pressing Esc closes the advisor modal cleanly without writing any decisions.
    await onKey('\x1b', { name: 'escape' });
    assert.equal(getTopActiveModal(state), null);
    assert.deepEqual(loadConfigReadOnly({ configDir: sb.configDir }).advisorDecisions, {});

    // 5. Closing What's New preserves the pre-upgrade baseline so the advisor notice still attaches.
    const upgradeSb = createSandbox('hm-894-whatsnew-');
    try {
      const preCfg = normalizeConfig({ ...DEFAULT_CONFIG, lastSeenVersion: '2.15.0' });
      saveConfigSafe(preCfg, { configDir: upgradeSb.configDir });
      const wnState = createInitialTuiState({
        config: preCfg,
        appVersion: '2.16.0',
        welcomeModal: createWelcomeModalState({ mode: 'whats-new', config: preCfg }),
      });
      const wnActions = createTuiActions({
        state: wnState,
        runtime: { exited: false, tuiSuspended: false, pendingReleaseNotesReqId: 0, lastHitMap: {}, lastCols: 110, lastRows: 28 },
        services: {
          loadConfig: () => loadConfigReadOnly({ configDir: upgradeSb.configDir }),
          saveConfigSafe: (patch) => saveConfigSafe(patch, { configDir: upgradeSb.configDir }),
          resolveIconMode: () => ({ mode: 'unicode', setting: 'auto', detection: { reason: 'test' } }),
        },
        core: {
          stdout: { rows: 28, columns: 110 },
          env: { platform: 'darwin', isWsl: false, TERM: 'xterm-256color' },
          setNotice: (level, text) => { wnState.notice = { level, text }; },
          persistConfig: (patch) => saveConfigSafe(patch, { configDir: upgradeSb.configDir }),
          applyConfigState: (nextCfg) => { wnState.config = nextCfg; },
          render: () => {},
        },
      });
      wnActions.getWelcomeCallbacks().onSkip();
      assert.equal(wnState.welcomeModal, null);
      assert.equal(wnState.config.lastSeenVersion, '2.16.0');
      assert.equal(wnState.notice?.kind, 'advisor-upgrade');
    } finally {
      upgradeSb.cleanup();
    }
  } finally {
    sb.cleanup();
  }
});

test('#894 planHmRecommendations handles skipped-only session cleanly without writing disk', () => {
  const plan = planHmRecommendations(DEFAULT_CONFIG, [{ id: 'auto-sync-skills', decision: 'skipped' }], {
    version: '2.16.0',
  });
  assert.equal(plan.hasWrite, false);
  assert.deepEqual(plan.skipped, ['auto-sync-skills']);
  assert.equal(plan.nextLastReviewedVersion, null);

  const status = getAdvisorStatus(DEFAULT_CONFIG, { platform: 'darwin', isWsl: false }, { scope: 'hm' });
  assert.ok(status.totalCatalog === ADVISOR_CATALOG.length);
  assert.ok(status.pendingCount > 0);
});
