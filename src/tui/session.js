import { createFleetController } from './fleet.js';
import { isRemoteControlEnvOn, deleteRemoteEnv, assertRemoteControlEnabled } from '../remote/policy.js';
import { createMutationGate, guardMutationServices } from '../remote/capability.js';
import { recordTuiActivity } from './actions.js';
import { DEFAULT_TUI_SERVICES, injectsConfigIo } from './default-services.js';
import { loadInventoryCache, saveInventoryCache, invalidateInventoryCache } from '../inventory-cache.js';
import { hydrateHarnessesFromVersionCache } from '../versions.js';
import { isDumbTerminal, DUMB_TERMINAL_FALLBACK_HINT } from '../runtime-lifecycle.js';
import { ensureEnvironmentId, resolveEffectiveUi } from '../config.js';
import { getIconEnvOverride } from '../fonts.js';
import {
  getColorPolicyOverrideReason,
  getOscProgressOverrideReason,
  resolveThemeSelection,
  listThemes,
  resolveStreamColorPolicy,
  setColorPolicy,
  setOscProgressEnabled,
  setIconMode,
  setTheme,
  isCiEnv,
  getTheme,
} from '../ansi.js';
import {
  getNetworkTimeoutOverrideReason,
  getOfflineOverrideReason,
  getGithubAuthOverrideReason,
  setConfigNetworkTimeoutMs,
  setConfigOfflineMode,
  setConfigUseGithubToken,
} from '../net.js';
import { getAppVersion } from '../app-version.js';
import { loadBundledWhatsNew, determineWelcomeMode, createWelcomeModalState } from './welcome.js';
import { createInitialTuiState, getVisibleTabs } from './state.js';
import { loadErrorInbox } from './error-inbox.js';
import { onNewErrorRecorded } from '../error-journal.js';

import { LifecycleController } from './lifecycle-controller.js';
import { ScreenController } from './screen-controller.js';
import { NoticeController } from './notice-controller.js';
import { InventoryController } from './inventory-controller.js';
import { RefreshController } from './refresh-controller.js';
import { BugReportController } from './actions/bug-report.js';
import { RunModalController } from './run-modal-controller.js';
import { HandoffController } from './actions/handoff.js';
import { ConfigController } from './config-controller.js';
import { RemoteController } from './remote-controller.js';
import { InputController } from './input-controller.js';
import { ActionBindings } from './action-bindings.js';

/** @typedef {NonNullable<ReturnType<typeof createSession>>} TuiSession */

export function createSession(opts) {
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
  // Read the remote settings once, then drop them so agents, installers, and nested `hm` runs never
  // inherit the bearer token.
  const passedRemoteOpts = opts.remoteControl && typeof opts.remoteControl === 'object' ? opts.remoteControl : null;
  const envRemoteEnabled = isRemoteControlEnvOn(env);
  const envRemoteToken = env.HM_REMOTE_TOKEN;
  const remoteEnvSnapshot = { HM_NO_REMOTE: env.HM_NO_REMOTE };
  const fleetCredentials = Object.fromEntries(Object.entries(env).filter(([key]) => /^HM_REMOTE_/i.test(key)));
  deleteRemoteEnv(env);
  deleteRemoteEnv(process.env);
  const remoteRequested = Boolean(passedRemoteOpts?.enabled || envRemoteEnabled);
  if (remoteRequested) {
    assertRemoteControlEnabled({ env: remoteEnvSnapshot, config: rawServices.loadConfig?.() });
  }
  // One gate for every host-mutating action, checked when it executes (#496).
  const mutationGate = createMutationGate({
    allowMutations: passedRemoteOpts?.allowMutations === true,
    onDenied: (denial) => {
      const displayText = denial.userMessage || denial.error;
      session.notices.setNotice('error', denial.error, { displayText, code: denial.code });
      // Callers often announce success unconditionally, so the refusal is restated after they return.
      queueMicrotask(() => {
        if (session.lifecycle.exited) return;
        if (session.state.notice?.text !== displayText) {
          session.notices.setNotice('error', denial.error, { displayText, code: denial.code });
        }
        session.screen.render();
      });
    },
    onAllowed: (operation) =>
      recordTuiActivity(
        { action: 'remote', targets: [operation], outcome: 'ok', summary: `Remote input allowed to ${operation}` },
        { config: session.state.config }
      ),
  });
  const mockFeedIsolation =
    injectsConfigIo(rawServices) ||
    typeof rawServices.refreshRemoteRegistry === 'function' ||
    typeof rawServices.scanHostHarnesses === 'function' ||
    typeof rawServices.scanHostHarnessesFast === 'function';
  const services = guardMutationServices(
    {
      ...DEFAULT_TUI_SERVICES,
      // Injected config I/O must never snapshot (or prune) the process user's real store.
      // Nothing to preload then, so keys must not wait for the import.
      ...(injectsConfigIo(rawServices) ? { snapshotSettingsSession: () => null, preloadAutoBackup: () => null } : {}),
      ...(injectsConfigIo(rawServices) && typeof rawServices.recordTelemetryEvent !== 'function'
        ? { recordTelemetryEvent: () => ({ recorded: false, reason: 'mocked-services', path: null }) }
        : {}),
      ...(injectsConfigIo(rawServices) && typeof rawServices.recordTelemetryDeltasAsync !== 'function'
        ? { recordTelemetryDeltasAsync: async () => ({ recorded: false, reason: 'mocked-services', path: null }) }
        : {}),
      ...(mockFeedIsolation && typeof rawServices.loadCachedSubscribedFeedSnapshots !== 'function'
        ? { loadCachedSubscribedFeedSnapshots: () => ({}) }
        : {}),
      ...(mockFeedIsolation ? { refreshRemoteKnowledge: undefined } : {}),
      ...(mockFeedIsolation && typeof rawServices.refreshSubscribedFeeds !== 'function'
        ? { refreshSubscribedFeeds: async () => ({ ok: true, offline: true, results: [], snapshots: {} }) }
        : {}),
      ...rawServices,
    },
    mutationGate
  );
  // Most callers announce success unconditionally, so a refusal replaces that notice once they return.
  const openExternalTarget = (...args) => {
    const before = session.state.notice;
    const denials = mutationGate.getDenialCount();
    const opened = services.openExternalTarget(...args);
    if (opened === false && mutationGate.getDenialCount() === denials) {
      queueMicrotask(() => {
        // A caller that checks the result has just raised its own, more specific notice.
        if (session.state.notice !== before && session.state.notice?.text.startsWith('Could not')) return;
        session.notices.setNotice('warn', `Could not open ${args[0]}`);
        session.screen.render();
      });
    }
    return opened;
  };
  const stderr = opts.stderr || process.stderr;
  if (isDumbTerminal(env, stdout)) {
    if (opts.stderr || (stdin === process.stdin && stdout === process.stdout)) {
      stderr.write(`${DUMB_TERMINAL_FALLBACK_HINT}\n`);
    }
    return null;
  }
  if (!stdin.isTTY || !stdout.isTTY) {
    if (stdin === process.stdin && stdout === process.stdout) {
      console.error('Interactive TUI requires a TTY terminal. Use `hm status` for non-interactive output.');
      process.exitCode = 1;
    }
    return null;
  }
  const scans = createScanServices(opts, rawServices, services);
  const ui = createSessionUi(opts, { stdin, stdout, stderr, env, rawServices, services });
  const initialTabId = getVisibleTabs(ui.state)[ui.state.tab]?.id || 'installed';
  const session = {
    opts,
    flags: opts.flags || null,
    stdin,
    stdout,
    stderr,
    env,
    signalTarget,
    exitFn,
    hasCustomExitFn,
    escapeCodeTimeout,
    rawServices,
    services,
    mutationGate,
    remoteRequested,
    passedRemoteOpts,
    remoteEnvSnapshot,
    envRemoteToken,
    fleet: createFleetController(ui.state, () => screen.render(), fleetCredentials),
    openExternalTarget,
    ...scans,
    ...ui,
    get lifecycle() {
      return lifecycle;
    },
    get screen() {
      return screen;
    },
    get notices() {
      return notices;
    },
    get inventory() {
      return inventory;
    },
    get refresh() {
      return refresh;
    },
    get reports() {
      return reports;
    },
    get modal() {
      return modal;
    },
    get handoff() {
      return handoff;
    },
    get settings() {
      return settings;
    },
    get remote() {
      return remote;
    },
    get input() {
      return input;
    },
    get bindings() {
      return bindings;
    },
  };
  const lifecycle = new LifecycleController(session);
  const screen = new ScreenController(session);
  const notices = new NoticeController(session);
  const inventory = new InventoryController(session);
  const refresh = new RefreshController(session);
  const reports = new BugReportController(session);
  const modal = new RunModalController(session);
  const handoff = new HandoffController(session);
  const settings = new ConfigController(session);
  const remote = new RemoteController(session);
  const input = new InputController(session);
  const bindings = new ActionBindings(session);
  screen.recordTabVisit(initialTabId, null);
  return session;
}

function createScanServices(opts, rawServices, services) {
  const {
    scanEcosystem,
    createPreMutationBackupAsync: defaultCreatePreMutationBackupAsync,
    createPreMutationBackup,
  } = services;
  const runEcosystemScan =
    typeof rawServices.scanEcosystem === 'function'
      ? rawServices.scanEcosystem
      : typeof rawServices.scanEcosystemAsync === 'function'
        ? rawServices.scanEcosystemAsync
        : scanEcosystem;
  // Shell profiles (#668): injected ecosystem scanners (tests, fixtures) never read the real home directory.
  const loadShellProfiles =
    typeof rawServices.scanShellProfiles === 'function'
      ? rawServices.scanShellProfiles
      : typeof rawServices.scanEcosystem === 'function' || typeof rawServices.scanEcosystemAsync === 'function'
        ? () => []
        : async () => (await import('../shell-profiles/index.js')).loadShellProfilesSafe();
  const hasCustomDoctorService = typeof rawServices.runDoctorDiagnostics === 'function';
  // Inventory cache (#260). When a caller injects mock scanners, the real cache services are OFF unless
  // that caller also injects them, so fixture inventory can never land in a real config directory.
  const inventoryScansInjected = [
    'scanHostHarnesses',
    'scanHostHarnessesFast',
    'scanInstalledUtilitiesAsync',
    'scanDesktopApps',
    'scanEcosystem',
    'scanEcosystemAsync',
  ].some((name) => typeof rawServices[name] === 'function');
  const inventoryService = (name, real) =>
    typeof rawServices[name] === 'function' ? rawServices[name] : inventoryScansInjected ? null : real;
  const loadInventoryCacheSvc = inventoryService('loadInventoryCache', loadInventoryCache);
  const saveInventoryCacheSvc = inventoryService('saveInventoryCache', saveInventoryCache);
  const invalidateInventoryCacheSvc = inventoryService('invalidateInventoryCache', invalidateInventoryCache);
  // #595: Node.js runtime findings read the host Node.js and may fetch the release index. A caller
  // that injects any host scanner or Doctor mock gets no runtime report unless it injects this too.
  const hostScanMocked =
    inventoryScansInjected ||
    ['scanRunningProcesses', 'listWslDistros', 'scanWslDistro', 'runDoctorDiagnostics'].some(
      (name) => typeof rawServices[name] === 'function'
    );
  const resolveNodeRuntimeSvc =
    typeof rawServices.resolveNodeRuntime === 'function'
      ? rawServices.resolveNodeRuntime
      : hostScanMocked
        ? async () => null
        : (/** @type {any} */ o) => import('../node-runtime.js').then((m) => m.resolveNodeRuntime(o));
  // Local-only refresh (#266) reads upstream versions from version-cache.json. A caller that injects a mock
  // version checker gets a no-op unless it injects this too, so fixtures never read the real cache.
  const hydrateFromVersionCache =
    typeof rawServices.hydrateHarnessesFromVersionCache === 'function'
      ? rawServices.hydrateHarnessesFromVersionCache
      : typeof rawServices.checkLatestVersions === 'function'
        ? () => {}
        : hydrateHarnessesFromVersionCache;
  const freshLaunch = Boolean(
    opts.fresh || (opts.flags && typeof opts.flags.has === 'function' && opts.flags.has('--fresh'))
  );
  const needsLazyHandoff =
    typeof rawServices.capturePosixTermios !== 'function' ||
    typeof rawServices.isPosixForegroundTty !== 'function' ||
    typeof rawServices.restorePosixTermios !== 'function' ||
    typeof rawServices.startInteractiveHandoff !== 'function';
  const effectiveCreatePreMutationBackupAsync =
    typeof rawServices.createPreMutationBackupAsync === 'function'
      ? defaultCreatePreMutationBackupAsync
      : typeof rawServices.createPreMutationBackup === 'function'
        ? createPreMutationBackup
        : defaultCreatePreMutationBackupAsync;
  return {
    runEcosystemScan,
    loadShellProfiles,
    hasCustomDoctorService,
    loadInventoryCacheSvc,
    saveInventoryCacheSvc,
    invalidateInventoryCacheSvc,
    resolveNodeRuntimeSvc,
    hydrateFromVersionCache,
    freshLaunch,
    needsLazyHandoff,
    effectiveCreatePreMutationBackupAsync,
  };
}

function createSessionUi(opts, { stdin, stdout, stderr, env, rawServices, services }) {
  const { configFileExists, loadConfig, resolveIconMode, loadWslCache } = services;
  const configExisted = configFileExists();
  const rawCfg = loadConfig();
  const envIdEnsured = ensureEnvironmentId({
    config: rawCfg,
    persist: !rawServices.loadConfig && !rawServices.saveConfigSafe && configExisted,
  });
  const cfg =
    envIdEnsured.environmentId && !rawCfg.environmentId
      ? { ...rawCfg, environmentId: envIdEnsured.environmentId }
      : rawCfg;
  const cliViewOverride =
    opts.viewModeOverride === 'simple' || opts.viewModeOverride === 'full' ? opts.viewModeOverride : null;
  const viewModeSource = cliViewOverride
    ? opts.flags?.has?.('--simple')
      ? '--simple'
      : opts.flags?.has?.('--full')
        ? '--full'
        : 'CLI flag'
    : null;
  const envIconOverride = !opts.iconOverride ? getIconEnvOverride(env) : null;
  const initialIconOverride = opts.iconOverride || envIconOverride || null;
  const initialIconsSource = opts.iconOverride
    ? opts.flags?.has?.('--ascii')
      ? '--ascii'
      : opts.flags?.has?.('--nerd')
        ? '--nerd'
        : opts.flags?.has?.('--no-nerd')
          ? '--no-nerd'
          : opts.flags?.has?.('--unicode')
            ? '--unicode'
            : `--${opts.iconOverride}`
    : envIconOverride
      ? 'HM_ICONS'
      : null;
  const hasMouseOverride = typeof opts.mouseOverride === 'boolean';
  const initialMouseSource = hasMouseOverride ? (opts.mouseOverride ? '--mouse' : '--no-mouse') : null;
  const colorPolicyFlags = opts.flags ?? {
    noColor: Boolean(opts.noColorFlag),
    color: Boolean(opts.colorFlag),
  };
  const initialColorOverride = getColorPolicyOverrideReason({ flags: colorPolicyFlags, env });
  const initialOscOverride = getOscProgressOverrideReason({ env });
  const initialTimeoutOverride = getNetworkTimeoutOverrideReason({ env });
  const initialOfflineOverride = getOfflineOverrideReason({ env });
  const initialGithubTokenOverride = getGithubAuthOverrideReason({ env });
  const themeSelection = resolveThemeSelection({
    cliTheme: opts.themeOverride || null,
    envTheme: env.HM_THEME || null,
    configTheme: cfg.theme,
    themes: listThemes(),
  });
  const sessionUiOverrides = {
    ...(cliViewOverride ? { viewMode: cliViewOverride, viewModeSource } : {}),
    ...(initialIconOverride
      ? { icons: initialIconOverride, iconOverride: initialIconOverride, iconsSource: initialIconsSource }
      : {}),
    ...(hasMouseOverride ? { mouse: opts.mouseOverride, mouseSource: initialMouseSource } : {}),
    ...(themeSelection.source ? { theme: themeSelection.theme.id, themeSource: themeSelection.source } : {}),
    ...(initialColorOverride.locked
      ? {
          noColor: !initialColorOverride.enabled,
          noColorSource: initialColorOverride.source,
          noColorLocked: true,
        }
      : {}),
    ...(initialOscOverride.locked
      ? {
          oscProgress: initialOscOverride.enabled,
          oscProgressSource: initialOscOverride.source,
          oscProgressLocked: true,
        }
      : {}),
    ...(initialTimeoutOverride.locked
      ? {
          networkTimeout: initialTimeoutOverride.ms,
          networkTimeoutSource: initialTimeoutOverride.source,
          networkTimeoutLocked: true,
        }
      : {}),
    ...(initialOfflineOverride.locked
      ? {
          offlineMode: initialOfflineOverride.enabled,
          offlineModeSource: initialOfflineOverride.source,
          offlineModeLocked: true,
        }
      : {}),
    ...(initialGithubTokenOverride.locked
      ? {
          useGithubToken: initialGithubTokenOverride.enabled,
          useGithubTokenSource: initialGithubTokenOverride.source,
          useGithubTokenLocked: true,
        }
      : {}),
  };
  const effectiveUi = resolveEffectiveUi(cfg, sessionUiOverrides);
  function applyNoColorMode(configNoColor) {
    const policy = resolveStreamColorPolicy({
      flags: colorPolicyFlags,
      env,
      stdout,
      stderr,
      configNoColor: configNoColor === true,
    });
    setColorPolicy(policy);
    const override = getColorPolicyOverrideReason({ flags: colorPolicyFlags, env });
    return { policy, override };
  }
  function applyNetworkTimeoutConfig(configTimeoutMs) {
    setConfigNetworkTimeoutMs(configTimeoutMs ?? null);
    return getNetworkTimeoutOverrideReason({ env });
  }
  function applyOfflineModeConfig(configOffline) {
    setConfigOfflineMode(configOffline === true);
    return getOfflineOverrideReason({ env });
  }
  function applyUseGithubTokenConfig(configUseGh) {
    setConfigUseGithubToken(configUseGh !== false);
    return getGithubAuthOverrideReason({ env });
  }
  applyNoColorMode(cfg.noColor === true);
  setOscProgressEnabled(cfg.oscProgress !== false);
  applyNetworkTimeoutConfig(cfg.networkTimeout ?? null);
  applyOfflineModeConfig(cfg.offlineMode === true);
  applyUseGithubTokenConfig(cfg.useGithubToken !== false);
  const iconRes = resolveIconMode(cfg.icons, opts.iconOverride || null, { env, stdout });
  setIconMode(iconRes.mode);
  setTheme(themeSelection.theme.id);
  const wslScans = new Map();
  const cachedWsl = loadWslCache();
  for (const [name, entry] of Object.entries(cachedWsl)) {
    if (entry?.scanned) wslScans.set(name, { ...entry, cached: true });
  }
  const appVersion = getAppVersion();
  const whatsNew = loadBundledWhatsNew(appVersion);
  const isCi = isCiEnv(env);
  const envNoWelcomeRaw = String(env.HM_NO_WELCOME ?? '')
    .trim()
    .toLowerCase();
  const envNoWelcome = Boolean(envNoWelcomeRaw && envNoWelcomeRaw !== '0' && envNoWelcomeRaw !== 'false');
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
    discoverCategoryBreakdown: cfg.discoverCategoryBreakdown !== false,
    iconInfo: iconRes,
    mouseEnabled: opts.mouseOverride ?? Boolean(cfg.mouse ?? true),
    appVersion,
  });
  // Footer badge for recorded errors that are not uploaded yet (#675); every new fingerprint this process records bumps it.
  state.errorInboxUnfiled = loadErrorInbox().unfiled;
  const stopErrorBadge = onNewErrorRecorded(() => {
    state.errorInboxUnfiled = (Number(state.errorInboxUnfiled) || 0) + 1;
  });
  if (opts.initialState && typeof opts.initialState === 'object') {
    Object.assign(state, opts.initialState);
  }
  return {
    state,
    cfg,
    configExisted,
    initialWelcomeModal,
    appVersion,
    whatsNew,
    themeSelection,
    isCi,
    stopErrorBadge,
    applyNoColorMode,
    applyNetworkTimeoutConfig,
    applyOfflineModeConfig,
    applyUseGithubTokenConfig,
  };
}
