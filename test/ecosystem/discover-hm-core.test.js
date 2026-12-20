import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';

import {
  loadBundledRegistry,
  validateInstallAction,
  validateRegistryPayload,
  resolveRegistryInstallAction,
  writeCachedRemoteRegistry,
  getActiveRegistry,
} from '../../src/registry.js';
import {
  buildDiscoverCatalog,
  applyDiscoverCategoryLimit,
  normalizeInstallCommandName,
  isCommandOnExecPath,
  detectMissingInstallPrerequisite,
  collectMissingInstallPrerequisites,
  resolveCatalogUtilityInstallAction,
  resolveInstalledPrerequisiteTarget,
} from '../../src/discover.js';
import { stripAnsi } from '../../src/ansi.js';
import { DEFAULT_CONFIG } from '../../src/config.js';
import { buildMasterPanel, buildInspectorPanel, buildFooter } from '../../src/tui/render-panels.js';
import { getListForTab } from '../../src/tui/lists.js';
import { renderBugReportModal } from '../../src/tui/modals.js';
import { createTuiActions } from '../../src/tui/actions.js';
import { runTui } from '../../src/tui.js';
import { runBugReportCli } from '../../src/cli/bug-report.js';
import { runInstallWithPrerequisiteCheck, resolveInstallCandidate } from '../../src/cli/packages.js';
import { planDoctorFix } from '../../src/doctor-fixers.js';
import { rmTemp } from '../helpers/rm-temp.js';

const EXPECTED_HM_CORE_IDS = [
  'util-skills-cli',
  'util-gh',
  'util-uv',
  'util-git',
  'util-go',
  'util-rustup',
  'util-node',
];

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function captureConsole() {
  const stdout = [];
  const stderr = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args) => stdout.push(args.join(' '));
  console.error = (...args) => stderr.push(args.join(' '));
  return {
    stdout,
    stderr,
    restore() {
      console.log = origLog;
      console.error = origErr;
    },
  };
}

// ── 1. Catalog & Registry Validation ────────────────────────────────────────

test('#361 catalog: all 7 hmCore utilities exist, pass validateInstallAction, and resolve across win32/darwin/linux/wsl', () => {
  const bundled = loadBundledRegistry();
  const byId = new Map(bundled.utilities.map((u) => [u.id, u]));

  const coreEntries = bundled.utilities.filter((u) => u.hmCore === true);
  assert.deepEqual(
    coreEntries.map((u) => u.id).sort(),
    [...EXPECTED_HM_CORE_IDS].sort(),
    'Bundled registry must tag exactly the 7 hm-required utilities with hmCore: true'
  );

  const nonCore = bundled.utilities.filter((u) => !EXPECTED_HM_CORE_IDS.includes(u.id));
  assert.ok(nonCore.length > 0);
  for (const u of nonCore) {
    assert.equal(u.hmCore, false, `Non-core utility ${u.id} must have hmCore: false`);
  }

  // Every declared install action on all 7 hmCore utilities passes strict validateInstallAction
  for (const id of EXPECTED_HM_CORE_IDS) {
    const u = byId.get(id);
    assert.ok(u, `Expected ${id} in bundled registry`);
    for (const field of ['installWin', 'installMac', 'installLinux', 'installUnix', 'install']) {
      if (u[field]) {
        const validated = validateInstallAction(u[field]);
        assert.ok(validated, `${id}.${field} must pass validateInstallAction`);
      }
    }
    assert.deepEqual(u.platforms, ['win32', 'darwin', 'linux', 'wsl'], `${id} must support all 4 platforms`);
  }

  // util-rustup detects rustup primarily and falls back to cargo
  const rustup = byId.get('util-rustup');
  assert.equal(rustup.checkCmd, 'rustup');
  assert.ok(Array.isArray(rustup.altCmds) && rustup.altCmds.includes('cargo'));

  // Cross-platform action resolution checks
  const gh = byId.get('util-gh');
  assert.equal(resolveRegistryInstallAction(gh, 'utility', { platform: 'win32' }).label, 'winget install --id GitHub.cli -e');
  assert.equal(resolveRegistryInstallAction(gh, 'utility', { platform: 'darwin', hasBrew: true }).label, 'brew install gh');
  assert.equal(resolveRegistryInstallAction(gh, 'utility', { platform: 'linux', hasBrew: true }).label, 'brew install gh');
  assert.equal(
    resolveRegistryInstallAction(gh, 'utility', { platform: 'linux', hasBrew: false }).label,
    'go install github.com/cli/cli/v2/cmd/gh@latest'
  );

  const uv = byId.get('util-uv');
  assert.equal(resolveRegistryInstallAction(uv, 'utility', { platform: 'win32' }).label, 'winget install --id astral-sh.uv -e');
  assert.equal(resolveRegistryInstallAction(uv, 'utility', { platform: 'darwin', hasBrew: true }).label, 'brew install uv');
  assert.equal(resolveRegistryInstallAction(uv, 'utility', { platform: 'linux', hasBrew: true }).label, 'brew install uv');
  assert.equal(
    resolveRegistryInstallAction(uv, 'utility', { platform: 'linux', hasBrew: false }).label,
    'cargo install uv --locked'
  );

  for (const [id, winId, brewPkg] of [
    ['util-git', 'Git.Git', 'git'],
    ['util-go', 'GoLang.Go', 'go'],
    ['util-rustup', 'Rustlang.Rustup', 'rustup'],
    ['util-node', 'OpenJS.NodeJS.LTS', 'node'],
  ]) {
    const u = byId.get(id);
    assert.equal(resolveRegistryInstallAction(u, 'utility', { platform: 'win32' }).label, `winget install --id ${winId} -e`);
    assert.equal(resolveRegistryInstallAction(u, 'utility', { platform: 'darwin', hasBrew: true }).label, `brew install ${brewPkg}`);
    assert.equal(resolveRegistryInstallAction(u, 'utility', { platform: 'linux', hasBrew: true }).label, `brew install ${brewPkg}`);
  }
});

test('#361 registry: validateRegistryPayload and mergeById preserve hmCore and altCmds strictly', () => {
  const validated = validateRegistryPayload({
    schemaVersion: 2,
    utilities: [
      { id: 'util-a', name: 'A', checkCmd: 'a', hmCore: true, altCmds: ['a-alt', 'a-alt'] },
      { id: 'util-b', name: 'B', checkCmd: 'b', hmCore: 'true' },
    ],
  });
  assert.equal(validated.utilities[0].hmCore, true);
  assert.deepEqual(validated.utilities[0].altCmds, ['a-alt']);
  assert.equal(validated.utilities[1].hmCore, false, 'Non-boolean hmCore must be coerced to false');

  // Cached remote registry omitting hmCore/altCmds must retain bundled hmCore/altCmds on merge
  const cacheDir = makeTempDir('hm-361-reg-');
  try {
    const testUrl = 'https://example.com/registry-361.json';
    const ok = writeCachedRemoteRegistry(
      {
        schemaVersion: 2,
        utilities: [
          {
            id: 'util-rustup',
            name: 'Rustup (cargo)',
            vendor: 'Rust',
            category: 'Language Toolchain',
            checkCmd: 'rustup',
            platforms: ['win32', 'darwin', 'linux', 'wsl'],
            worksWith: ['any'],
            description: 'Remote copy without hmCore or altCmds',
          },
        ],
      },
      testUrl,
      Date.now(),
      cacheDir
    );
    assert.equal(ok, true);
    const merged = getActiveRegistry({ registryUrl: testUrl, cacheDir });
    const rustup = merged.utilities.find((u) => u.id === 'util-rustup');
    assert.equal(rustup?.hmCore, true, 'mergeById must preserve bundled hmCore: true');
    assert.deepEqual(rustup?.altCmds, ['cargo'], 'mergeById must preserve bundled altCmds');
  } finally {
    rmTemp(cacheDir);
  }
});

// ── 2. Discover Visibility, Cutoff Exemption & Badges ───────────────────────

test('#361 discover: applyDiscoverCategoryLimit keeps all hmCore utilities visible under limit 10 while capping non-core', () => {
  const catalog = buildDiscoverCatalog(
    { harnesses: [], desktopInfo: { installed: [] }, ecosystem: { mcpServers: [], skills: [], lsps: [] } },
    { platform: 'win32', isWsl: false }
  );

  const capped10 = applyDiscoverCategoryLimit(catalog, 10);
  const cappedUtils = capped10.filter((it) => it.discoverKind === 'utility');
  const coreUtils = cappedUtils.filter((it) => it.hmCore === true);
  const nonCoreUtils = cappedUtils.filter((it) => it.hmCore !== true);

  assert.deepEqual(
    coreUtils.map((u) => u.id).sort(),
    [...EXPECTED_HM_CORE_IDS].sort(),
    'All 7 hmCore utilities must be visible under discoverLimitPerCategory: 10'
  );
  assert.equal(nonCoreUtils.length, 10, 'Non-core utilities must still respect cap of 10');

  // Even under a tight cap of 2, all 7 hmCore utilities remain visible and non-core is capped at 2
  const capped2 = applyDiscoverCategoryLimit(catalog, 2);
  const capped2Utils = capped2.filter((it) => it.discoverKind === 'utility');
  assert.equal(capped2Utils.filter((u) => u.hmCore === true).length, EXPECTED_HM_CORE_IDS.length);
  assert.equal(capped2Utils.filter((u) => u.hmCore !== true).length, 2);

  // TUI Discover list & inspector show HM Core badge and /hm core search matches all 7
  const state = {
    tab: 1,
    config: { ...DEFAULT_CONFIG, viewMode: 'full', discoverLimitPerCategory: 10 },
    discoverLimit: 10,
    discoverHideInstalled: false,
    discoverCatalog: catalog,
    tabFilter: { installed: 'all', discover: 'utility', doctor: 'all', ecosystem: 'all' },
    tabSort: { installed: 'name', discover: 'popular', doctor: 'severity', ecosystem: 'kind' },
    selected: [0, 0, 0, 0],
    filter: '',
    filtering: false,
    harnesses: [],
  };
  const masterText = stripAnsi(buildMasterPanel(state, 96, 22).join('\n'));
  assert.ok(masterText.includes('HM Core'), `Discover master list must display HM Core badge:\n${masterText}`);

  const inspectorText = stripAnsi(buildInspectorPanel(state, 52, 22).join('\n'));
  assert.ok(inspectorText.includes('[HM Core]'), `Discover inspector must display [HM Core] badge:\n${inspectorText}`);

  const searchMatches = getListForTab({ ...state, filter: 'hm core' }, 'discover');
  assert.deepEqual(
    searchMatches.map((u) => u.id).sort(),
    [...EXPECTED_HM_CORE_IDS].sort(),
    'Searching "hm core" in TUI Discover must match all 7 hmCore utilities'
  );
});

// ── 3. Just-in-time Missing gh Install Prompt (CLI & TUI) ───────────────────

test('#361 cli bug-report --gh: emits structured util-gh hint in --json and --no-input when gh is missing', async () => {
  const bundled = loadBundledRegistry();
  const baseCtx = {
    flags: new Set(['--gh', '--yes', '--json', '--no-diagnostics']),
    signal: null,
    noInput: true,
    jsonMode: true,
    appVersion: '2.9.1',
  };
  const cap = captureConsole();
  const prevExitCode = process.exitCode;
  process.exitCode = 0;
  try {
    await runBugReportCli(baseCtx, {
      config: { ...DEFAULT_CONFIG, bugReportEnabled: true },
      registry: bundled,
      platform: 'win32',
      checkGhCliAvailabilityAsync: async () => ({
        available: false,
        authenticated: false,
        ghCmd: null,
        reason: 'gh CLI not found on PATH',
      }),
    });
    assert.equal(process.exitCode, 1);
    const parsed = JSON.parse(cap.stdout.join('\n'));
    assert.equal(parsed.ok, false);
    assert.equal(parsed.catalogId, 'util-gh');
    assert.equal(parsed.installHint, 'hm install util-gh');
    assert.equal(parsed.installCommand, 'winget install --id GitHub.cli -e');
  } finally {
    cap.restore();
    process.exitCode = prevExitCode;
  }

  // Non-interactive text mode throws CliError with actionable hm install util-gh hint
  await assert.rejects(
    () =>
      runBugReportCli(
        {
          flags: new Set(['--gh', '--yes', '--no-diagnostics']),
          signal: null,
          noInput: true,
          jsonMode: false,
          appVersion: '2.9.1',
        },
        {
          config: { ...DEFAULT_CONFIG, bugReportEnabled: true },
          registry: bundled,
          platform: 'darwin',
          hasBrew: true,
          checkGhCliAvailabilityAsync: async () => ({
            available: false,
            authenticated: false,
            ghCmd: null,
            reason: 'gh CLI not found on PATH',
          }),
        }
      ),
    (err) => {
      assert.equal(err?.code, 'GH_UNAVAILABLE');
      assert.match(String(err?.hint || ''), /hm install util-gh/);
      return true;
    }
  );
});

test('#361 cli bug-report --gh: interactive mode prompts to install util-gh and submits once authenticated', async () => {
  const bundled = loadBundledRegistry();
  const prompts = [];
  const ranActions = [];
  let ghInstalled = false;

  const cap = captureConsole();
  try {
    await runBugReportCli(
      {
        flags: new Set(['--gh', '--no-diagnostics']),
        signal: null,
        noInput: false,
        jsonMode: false,
        appVersion: '2.9.1',
      },
      {
        config: { ...DEFAULT_CONFIG, bugReportEnabled: true },
        registry: bundled,
        platform: 'win32',
        canPromptInteractively: () => true,
        promptConfirm: async (q) => {
          prompts.push(q);
          return true;
        },
        runAction: async (action) => {
          ranActions.push(action);
          ghInstalled = true;
          return { ok: true, code: 0 };
        },
        checkGhCliAvailabilityAsync: async () =>
          ghInstalled
            ? { available: true, authenticated: true, ghCmd: 'C:\\bin\\gh.exe', reason: null }
            : { available: false, authenticated: false, ghCmd: null, reason: 'gh CLI not found on PATH' },
        submitBugReportViaGh: async () => ({
          ok: true,
          issueUrl: 'https://github.com/littledog-inds/harness-mgr/issues/999',
        }),
      }
    );
  } finally {
    cap.restore();
  }

  assert.equal(prompts.length, 2, 'Should prompt once for issue creation and once for gh install');
  assert.match(prompts[1], /GitHub CLI \(gh\) is not installed\. Install it now via `winget install --id GitHub\.cli -e`\? \[y\/N\]/);
  assert.equal(ranActions.length, 1);
  assert.equal(ranActions[0].cmd, 'winget');
  const createdLine = cap.stdout.map(String).find((l) => l.includes('Created GitHub issue:')) || '';
  assert.equal(
    // eslint-disable-next-line no-control-regex
    createdLine.replace(/\x1b\[[0-9;]*m/g, '').trim(),
    'Created GitHub issue: https://github.com/littledog-inds/harness-mgr/issues/999'
  );
});

test('#361 tui bug-report modal: shows [I] Install gh or hm install util-gh hint, and pressing I installs gh & refreshes status', async () => {
  const ghResolved = resolveCatalogUtilityInstallAction('util-gh', { platform: 'win32' });
  const baseBm = {
    contextKind: 'doctor',
    title: 'Bug (Doctor): test',
    body: '### Description\nTest body',
    bugReportEnabled: true,
    includeDiagnostics: true,
    ghStatus: 'unavailable',
    ghInstallAction: ghResolved.installAction,
    scrollOffset: 0,
  };

  // With platform installer available: shows [i] / keyCap i Install gh in modal & footer
  const renderedWithInstall = stripAnsi(renderBugReportModal(baseBm, 100, 22).join('\n'));
  assert.match(renderedWithInstall, /(?:\[i\]|\si\s)\s+Install gh/);
  // #262: the modal owns its footer hints; the outer footer row stays silent while a modal is open
  assert.equal(buildFooter({ bugReportModal: baseBm }, 100), '');

  // Without platform installer: shows hm install util-gh hint and omits Install gh
  const renderedNoInstall = stripAnsi(
    renderBugReportModal({ ...baseBm, ghInstallAction: null }, 100, 22).join('\n')
  );
  assert.match(renderedNoInstall, /hm install util-gh/);
  assert.doesNotMatch(renderedNoInstall, /Install gh/);

  // Live TUI keypress `I` triggers installDiscoverHarness for util-gh and refreshes ghStatus afterward
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const signalTarget = new EventEmitter();
  Object.defineProperty(stdin, 'isTTY', { value: true });
  Object.defineProperty(stdout, 'isTTY', { value: true });
  stdout.columns = 100;
  stdout.rows = 28;
  stdin.setRawMode = () => {};

  const installedItems = [];
  let ghReadyNow = false;

  const ctl = await runTui({
    stdin,
    stdout,
    signalTarget,
    exitFn: () => {},
    env: { TERM: 'xterm-256color', HM_NO_WELCOME: '1' },
    skipInitialRefresh: true,
    escapeCodeTimeout: 20,
    initialState: {
      welcomeModal: null,
      loading: false,
      harnesses: [],
    },
    services: {
      configFileExists: () => true,
      loadConfig: () => ({ ...DEFAULT_CONFIG, lastSeenVersion: '9.9.9', bugReportEnabled: true }),
      saveConfigSafe: () => ({ ok: true, config: DEFAULT_CONFIG }),
      scanHostHarnesses: async () => ({ harnesses: [], artifacts: [] }),
      scanHostHarnessesFast: () => ({ harnesses: [], artifacts: [] }),
      scanDesktopApps: async () => ({ apps: [], installed: [], appxAvailable: false }),
      scanEcosystemAsync: async () => ({ mcpServers: [], mcpGroups: [], skills: [], lsps: [], configs: [], rules: [], hooks: [] }),
      scanInstalledUtilitiesAsync: async () => [],
      checkLatestVersions: async () => {},
      checkSelfUpdate: async () => ({ updateAvailable: false, currentVersion: '2.9.1' }),
      refreshRemoteRegistry: async () => ({ ok: false, registry: loadBundledRegistry() }),
      listWslDistros: async () => ({ available: false, distros: [] }),
      platform: 'win32',
      checkGhCliAvailability: async () =>
        ghReadyNow
          ? { available: true, authenticated: true, ghCmd: 'C:\\bin\\gh.exe', reason: null }
          : { available: false, authenticated: false, ghCmd: null, reason: 'gh CLI not found on PATH' },
      installDiscoverHarness: async (item) => {
        installedItems.push(item);
        ghReadyNow = true;
        return { ok: true, code: 0 };
      },
    },
  });

  const waitFor = async (pred, label, timeoutMs = 8000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (pred()) return;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error(`Timed out waiting for ${label}`);
  };

  try {
    // Open bug report modal via `!`
    stdin.write('!');
    await waitFor(
      () => ctl.state.bugReportModal && ctl.state.bugReportModal.ghStatus === 'unavailable',
      'bugReportModal unavailable'
    );

    // Press `i` to install util-gh
    stdin.write('i');
    await waitFor(() => ctl.state.modal && ctl.state.modal.done && ctl.state.modal.ok, 'util-gh install modal done');
    assert.equal(installedItems.length, 1);
    assert.equal(installedItems[0].id, 'util-gh');
    assert.equal(installedItems[0].defaultInstall.cmd, 'winget');

    // Dismiss log modal -> restores bugReportModal and refreshes ghStatus to ready
    stdin.write('\r');
    await waitFor(
      () => ctl.state.bugReportModal && ctl.state.bugReportModal.ghStatus === 'ready',
      'bugReportModal ghStatus refreshed to ready'
    );
  } finally {
    ctl.exit(0);
    stdin.end();
  }
});

// ── 4. Just-in-time Missing Prerequisite Toolchain Prompt ───────────────────

test('#361 prereq: detectMissingInstallPrerequisite maps uv/uvx/cargo/rustup/go/git and guards cycles', () => {
  const bundled = loadBundledRegistry();
  const noneInstalled = () => false;

  const cases = [
    { cmd: 'uv', args: ['tool', 'install', 'gitingest'], expectedId: 'util-uv' },
    { cmd: 'uvx', args: ['ruff'], expectedId: 'util-uv' },
    { cmd: 'C:\\Users\\me\\.cargo\\bin\\cargo.exe', args: ['install', 'rtk'], expectedId: 'util-rustup' },
    { cmd: 'rustup', args: ['component', 'add', 'rust-analyzer'], expectedId: 'util-rustup' },
    { cmd: '/usr/local/go/bin/go', args: ['install', 'github.com/jesseduffield/lazygit@latest'], expectedId: 'util-go' },
    { cmd: 'git', args: ['clone', 'https://example.com/repo'], expectedId: 'util-git' },
  ];

  for (const tc of cases) {
    const missing = detectMissingInstallPrerequisite(
      { cmd: tc.cmd, args: tc.args, label: `${tc.cmd} ${tc.args.join(' ')}` },
      { registry: bundled, platform: 'win32', isCommandAvailable: noneInstalled }
    );
    assert.ok(missing, `Expected missing prereq for ${tc.cmd}`);
    assert.equal(missing.catalogId, tc.expectedId);
    assert.equal(missing.canAutoInstall, true);
    assert.equal(missing.installHint, `hm install ${tc.expectedId}`);

    const present = detectMissingInstallPrerequisite(
      { cmd: tc.cmd, args: tc.args, label: `${tc.cmd} ${tc.args.join(' ')}` },
      { registry: bundled, platform: 'win32', isCommandAvailable: () => true }
    );
    assert.equal(present, null, `Should return null when ${tc.cmd} is already installed`);
  }

  // Self-recursion guard: installing util-go must never treat util-go as its own prerequisite
  assert.equal(
    detectMissingInstallPrerequisite(
      { cmd: 'go', args: ['install', 'example.com/foo@latest'], label: 'go install example.com/foo@latest' },
      { registry: bundled, platform: 'win32', targetId: 'util-go', isCommandAvailable: noneInstalled }
    ),
    null
  );

  // Cycle guard: synthetic cycle util-go (uv) <-> util-uv (go) must never loop
  const cyclicRegistry = {
    schemaVersion: 2,
    utilities: [
      {
        id: 'util-go',
        name: 'Go',
        hmCore: true,
        checkCmd: 'go',
        install: { cmd: 'uv', args: ['tool', 'install', 'go'], label: 'uv tool install go' },
      },
      {
        id: 'util-uv',
        name: 'uv',
        hmCore: true,
        checkCmd: 'uv',
        install: { cmd: 'go', args: ['install', 'example.com/uv@latest'], label: 'go install example.com/uv@latest' },
      },
    ],
  };
  const chain = collectMissingInstallPrerequisites(
    { cmd: 'go', args: ['install', 'github.com/cli/cli/v2/cmd/gh@latest'], label: 'go install gh' },
    { registry: cyclicRegistry, platform: 'linux', targetId: 'util-gh', isCommandAvailable: noneInstalled }
  );
  assert.ok(chain.length <= 2, 'Cyclic prerequisite chain must terminate cleanly');
  assert.equal(new Set(chain.map((c) => c.catalogId)).size, chain.length, 'No duplicate IDs in chain');
});

test('#361 cli install: prompts interactively, honors --yes, and fails cleanly with metadata in --no-input / --json', async () => {
  const bundled = loadBundledRegistry();
  const target = {
    id: 'util-gitingest',
    name: 'GitIngest',
    discoverKind: 'utility',
    defaultInstall: { label: 'uv tool install gitingest', cmd: 'uv', args: ['tool', 'install', 'gitingest'] },
  };

  // --json fails cleanly with structured missingPrerequisite metadata
  const capJson = captureConsole();
  const prevExit = process.exitCode;
  process.exitCode = 0;
  try {
    let called = false;
    await runInstallWithPrerequisiteCheck(
      target,
      { flags: new Set(['--json']), jsonMode: true, noInput: false, signal: null },
      {
        registry: bundled,
        platform: 'win32',
        isCommandAvailable: () => false,
        installDiscoverHarness: async () => {
          called = true;
          return { ok: true };
        },
      }
    );
    assert.equal(called, false);
    assert.equal(process.exitCode, 1);
    const out = JSON.parse(capJson.stdout.join('\n'));
    assert.equal(out.ok, false);
    assert.equal(out.code, 'MISSING_PREREQUISITE');
    assert.equal(out.hint, 'Install prerequisite first: hm install util-uv');
    assert.equal(out.missingPrerequisite.catalogId, 'util-uv');
    assert.equal(out.missingPrerequisite.tool, 'uv');
  } finally {
    capJson.restore();
    process.exitCode = prevExit;
  }

  // --no-input throws CliError with actionable hint
  await assert.rejects(
    () =>
      runInstallWithPrerequisiteCheck(
        target,
        { flags: new Set(['--no-input']), jsonMode: false, noInput: true, signal: null },
        {
          registry: bundled,
          platform: 'win32',
          isCommandAvailable: () => false,
          installDiscoverHarness: async () => ({ ok: true }),
        }
      ),
    (err) => {
      assert.equal(err?.code, 'MISSING_PREREQUISITE');
      assert.equal(err?.hint, 'Install prerequisite first: hm install util-uv');
      return true;
    }
  );

  // Interactive confirm installs prerequisite first, then target with resolved executable
  const installCalls = [];
  const prompts = [];
  let uvInstalled = false;
  const resolvedUvPath = process.platform === 'win32'
    ? 'C:\\Users\\me\\.local\\bin\\uv.exe'
    : '/home/me/.local/bin/uv';
  const capInt = captureConsole();
  try {
    await runInstallWithPrerequisiteCheck(
      target,
      { flags: new Set(), jsonMode: false, noInput: false, signal: null },
      {
        registry: bundled,
        platform: 'win32',
        isCommandAvailable: () => false,
        canPromptInteractively: () => true,
        resolveStandaloneInstallerCommand: (cmd) => ({ ok: true, path: cmd }),
        promptConfirm: async (q) => {
          prompts.push(q);
          return true;
        },
        resolvePrerequisiteExecutable: () => (uvInstalled ? resolvedUvPath : null),
        installDiscoverHarness: async (item, _onLine, opts) => {
          installCalls.push({ id: item.id, cmd: item.defaultInstall?.cmd, env: opts?.env });
          if (item.id === 'util-uv') uvInstalled = true;
          return { ok: true, code: 0 };
        },
      }
    );
  } finally {
    capInt.restore();
  }
  // #681: one prompt for the whole numbered plan, shown on stderr before it.
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0], 'Install all in order? [Y/n] ');
  const planText = capInt.stderr.join('\n');
  assert.match(planText, /Install plan \(2 steps\):/);
  assert.match(planText, /1\. \[prereq\] uv \(util-uv\)\s+via winget install --id astral-sh\.uv -e/);
  assert.match(planText, /2\. \[target\] GitIngest \(util-gitingest\)\s+via uv tool install gitingest/);
  assert.deepEqual(installCalls.map((c) => c.id), ['util-uv', 'util-gitingest']);
  assert.equal(installCalls[1].cmd, resolvedUvPath, 'Step 2 should receive concrete resolved prerequisite path');

  // resolveInstallCandidate matches both cargo and rustup to util-rustup
  for (const alias of ['cargo', 'rustup', 'util-rustup']) {
    const res = resolveInstallCandidate(alias, {
      harnesses: [],
      desktopInfo: { installed: [] },
      ecosystem: { mcpServers: [], skills: [], lsps: [] },
      registry: bundled,
      buildDiscoverCatalog,
      isEntrySupportedInEnvironment: () => true,
      envOpts: { platform: 'win32', isWsl: false },
    });
    assert.equal(res.target?.id, 'util-rustup', `Alias "${alias}" must resolve to util-rustup`);
  }
});

test('#361 tui discover install: prompts to install missing prerequisite first and runs prereq before target', async () => {
  const bundled = loadBundledRegistry();
  const notices = [];
  const installed = [];
  let uvInstalled = false;
  const resolvedUvPath = process.platform === 'win32'
    ? 'C:\\Users\\me\\.local\\bin\\uv.exe'
    : '/home/me/.local/bin/uv';
  const state = {
    registry: bundled,
    confirm: null,
    harnesses: [],
    statusMessage: '',
  };
  const actions = createTuiActions({
    state,
    runtime: { exited: false },
    services: {
      platform: 'win32',
      isCommandAvailable: () => false,
      resolvePrerequisiteExecutable: () => (uvInstalled ? resolvedUvPath : null),
      installDiscoverHarness: async (item, _onLine, opts) => {
        installed.push({ id: item.id, cmd: item.defaultInstall?.cmd, env: opts?.env });
        if (item.id === 'util-uv') uvInstalled = true;
        return { ok: true, code: 0 };
      },
    },
    core: {
      setNotice: (level, text) => notices.push({ level, text }),
      render: () => {},
      runInModal: async (_title, fn) => {
        const ctrl = new AbortController();
        return fn(() => {}, ctrl.signal);
      },
    },
  });

  const targetItem = {
    id: 'util-gitingest',
    name: 'GitIngest',
    vendor: 'cyclotruc',
    category: 'Context Packer',
    discoverKind: 'utility',
    defaultInstall: { label: 'uv tool install gitingest', cmd: 'uv', args: ['tool', 'install', 'gitingest'] },
  };

  actions.confirmInstallDiscoverItem(targetItem);
  assert.ok(state.confirm, 'Expected confirmation modal for prerequisite install');
  // #681: one confirm modal shows the numbered plan.
  assert.match(stripAnsi(state.confirm.title), /Install plan · GitIngest/);
  assert.match(stripAnsi(state.confirm.lines.join('\n')), /1\. \[prereq\] uv \(util-uv\)/);
  assert.match(stripAnsi(state.confirm.lines.join('\n')), /2\. \[target\] GitIngest \(util-gitingest\)/);
  assert.match(stripAnsi(state.confirm.lines.join('\n')), /winget install --id astral-sh\.uv -e/);

  await state.confirm.onConfirm();
  assert.deepEqual(
    installed.map((entry) => entry.id),
    ['util-uv', 'util-gitingest'],
    'Prerequisite must be installed before target'
  );
  assert.equal(installed[1].cmd, resolvedUvPath);
});

test('#361 R1 regressions: normalizeInstallCommandName handles Windows & POSIX paths on all platforms', () => {
  assert.equal(normalizeInstallCommandName('C:\\Users\\me\\.cargo\\bin\\cargo.exe'), 'cargo');
  assert.equal(normalizeInstallCommandName('"C:\\Program Files\\Go\\bin\\GO.EXE"'), 'go');
  assert.equal(normalizeInstallCommandName("'/usr/local/go/bin/go'"), 'go');
  assert.equal(normalizeInstallCommandName('/home/user/.local/bin/uv'), 'uv');
  assert.equal(normalizeInstallCommandName('uv.cmd'), 'uv');
  assert.equal(normalizeInstallCommandName('rustup.bat'), 'rustup');
  assert.equal(normalizeInstallCommandName('git.ps1'), 'git');
  assert.equal(normalizeInstallCommandName('   '), '');
  assert.equal(normalizeInstallCommandName('""'), '');
  assert.equal(normalizeInstallCommandName(null), '');
});

test('#361 R1 regressions: detectMissingInstallPrerequisite checks only actual PATH (not off-PATH extra dirs)', () => {
  const bundled = loadBundledRegistry();
  const tmpRoot = makeTempDir('hm-361-path-only-');
  const execPathDir = path.join(tmpRoot, 'path-bin');
  const offPathExtraDir = path.join(tmpRoot, '.cargo', 'bin');
  fs.mkdirSync(execPathDir, { recursive: true });
  fs.mkdirSync(offPathExtraDir, { recursive: true });

  const makeExe = (dir, baseName) => {
    const file = path.join(dir, process.platform === 'win32' ? `${baseName}.exe` : baseName);
    fs.writeFileSync(file, '#!/bin/sh\nexit 0\n');
    if (process.platform !== 'win32') fs.chmodSync(file, 0o755);
    return file;
  };

  try {
    // Place cargo ONLY in an off-PATH directory (not in env.PATH)
    makeExe(offPathExtraDir, 'cargo');
    const isolatedEnv = { PATH: execPathDir };
    assert.equal(isCommandOnExecPath('cargo', isolatedEnv), false);

    // Default availability check (no injected isCommandAvailable) must still flag cargo as missing
    const missing = detectMissingInstallPrerequisite(
      { cmd: 'cargo', args: ['install', 'rtk'], label: 'cargo install rtk' },
      { registry: bundled, platform: 'win32', env: isolatedEnv }
    );
    assert.ok(missing, 'Must detect missing prerequisite when binary exists only off-PATH');
    assert.equal(missing.catalogId, 'util-rustup');
    assert.equal(missing.tool, 'cargo');

    // Once cargo is on actual env.PATH, default check recognizes it as runnable
    makeExe(execPathDir, 'cargo');
    assert.equal(isCommandOnExecPath('cargo', isolatedEnv), true);
    const present = detectMissingInstallPrerequisite(
      { cmd: 'cargo', args: ['install', 'rtk'], label: 'cargo install rtk' },
      { registry: bundled, platform: 'win32', env: isolatedEnv }
    );
    assert.equal(present, null, 'Must return null once binary is on actual env.PATH');
  } finally {
    rmTemp(tmpRoot);
  }
});

test('#361 R1 regressions: post-prerequisite step 2 resolves newly installed binary or stops cleanly with restart guidance', async () => {
  const bundled = loadBundledRegistry();
  const tmpRoot = makeTempDir('hm-361-post-prereq-');
  const emptyPathDir = path.join(tmpRoot, 'empty-path');
  const installedBinDir = path.join(tmpRoot, 'go-bin');
  fs.mkdirSync(emptyPathDir, { recursive: true });
  fs.mkdirSync(installedBinDir, { recursive: true });

  const makeExe = (dir, baseName) => {
    const file = path.join(dir, process.platform === 'win32' ? `${baseName}.exe` : baseName);
    fs.writeFileSync(file, '#!/bin/sh\nexit 0\n');
    if (process.platform !== 'win32') fs.chmodSync(file, 0o755);
    return file;
  };

  const goTarget = {
    id: 'util-lazygit',
    name: 'lazygit',
    vendor: 'jesseduffield',
    category: 'Git TUI',
    discoverKind: 'utility',
    defaultInstall: {
      label: 'go install github.com/jesseduffield/lazygit@latest',
      cmd: 'go',
      args: ['install', 'github.com/jesseduffield/lazygit@latest'],
    },
  };

  try {
    // 1. Direct helper check: unresolvable returns restart-terminal guidance
    const unresolved = resolveInstalledPrerequisiteTarget(
      goTarget,
      { tool: 'go', name: 'Go', catalogId: 'util-go' },
      { env: { PATH: emptyPathDir }, searchDirs: [] }
    );
    assert.equal(unresolved.resolved, false);
    assert.equal(
      unresolved.message,
      "Installed prerequisite Go, but 'go' is not yet visible in this shell's PATH. Restart your terminal and run 'hm install util-lazygit'."
    );

    // 2. CLI: when step 1 succeeds but binary is still unresolvable, stop cleanly before step 2
    const cliCallsUnresolved = [];
    const capUnresolved = captureConsole();
    const prevExit = process.exitCode;
    process.exitCode = 0;
    try {
      const cliRes = await runInstallWithPrerequisiteCheck(
        goTarget,
        { flags: new Set(['--yes']), jsonMode: false, noInput: false, signal: null },
        {
          registry: bundled,
          platform: 'win32',
          env: { PATH: emptyPathDir },
          searchDirs: [],
          resolveStandaloneInstallerCommand: (cmd) => ({ ok: true, path: cmd }),
          installDiscoverHarness: async (item) => {
            cliCallsUnresolved.push(item.id);
            return { ok: true, code: 0 };
          },
        }
      );
      assert.deepEqual(cliCallsUnresolved, ['util-go'], 'Step 2 must NOT run when prerequisite binary is unresolvable');
      assert.equal(cliRes.ok, false);
      assert.equal(cliRes.restartRequired, true);
      assert.equal(process.exitCode, 1);
      assert.ok(
        stripAnsi(capUnresolved.stdout.join('\n')).includes(
          "Installed prerequisite Go, but 'go' is not yet visible in this shell's PATH. Restart your terminal and run 'hm install util-lazygit'."
        )
      );
    } finally {
      capUnresolved.restore();
      process.exitCode = prevExit;
    }

    // 3. CLI: when step 1 writes go into a newly populated bin dir off-PATH, step 2 receives concrete cmd + updated PATH
    const cliCallsResolved = [];
    let createdGoExe = null;
    const capResolved = captureConsole();
    const prevExit2 = process.exitCode;
    process.exitCode = 0;
    try {
      const cliRes = await runInstallWithPrerequisiteCheck(
        goTarget,
        { flags: new Set(['--yes']), jsonMode: false, noInput: false, signal: null },
        {
          registry: bundled,
          platform: 'win32',
          env: { PATH: emptyPathDir },
          searchDirs: [installedBinDir],
          resolveStandaloneInstallerCommand: (cmd) => ({ ok: true, path: cmd }),
          installDiscoverHarness: async (item, _onLine, opts) => {
            cliCallsResolved.push({ id: item.id, cmd: item.defaultInstall?.cmd, env: opts?.env });
            if (item.id === 'util-go') {
              createdGoExe = makeExe(installedBinDir, 'go');
            }
            return { ok: true, code: 0 };
          },
        }
      );
      assert.equal(cliRes.ok, true);
      assert.deepEqual(cliCallsResolved.map((c) => c.id), ['util-go', 'util-lazygit']);
      assert.equal(cliCallsResolved[1].cmd, createdGoExe, 'Step 2 must run with concrete resolved go executable');
      assert.ok(
        String(cliCallsResolved[1].env?.PATH || cliCallsResolved[1].env?.Path || '').includes(installedBinDir),
        'Step 2 env PATH must prepend newly installed bin directory'
      );
      assert.equal(goTarget.defaultInstall.cmd, 'go', 'Original target object must not be mutated');
    } finally {
      capResolved.restore();
      process.exitCode = prevExit2;
    }

    // 4. TUI: when step 1 succeeds but binary is still unresolvable, stop cleanly with warn notice + log line
    const tuiNotices = [];
    const tuiLines = [];
    const tuiCalls = [];
    let tuiModalResult = null;
    const tuiState = { registry: bundled, confirm: null, harnesses: [], statusMessage: '' };
    const tuiActions = createTuiActions({
      state: tuiState,
      runtime: { exited: false },
      services: {
        platform: 'win32',
        searchDirs: [],
        resolveStandaloneInstallerCommand: (cmd) => ({ ok: true, path: cmd }),
        installDiscoverHarness: async (item) => {
          tuiCalls.push(item.id);
          return { ok: true, code: 0 };
        },
      },
      core: {
        env: { PATH: emptyPathDir },
        setNotice: (level, text) => tuiNotices.push({ level, text }),
        render: () => {},
        runInModal: async (_title, fn) => {
          const ctrl = new AbortController();
          tuiModalResult = await fn((line, isErr) => tuiLines.push({ line, isErr }), ctrl.signal);
          return tuiModalResult;
        },
      },
    });
    tuiActions.confirmInstallDiscoverItem(goTarget);
    assert.ok(tuiState.confirm);
    await tuiState.confirm.onConfirm();
    assert.deepEqual(tuiCalls, ['util-go'], 'TUI step 2 must NOT run when prerequisite binary is unresolvable');
    assert.equal(tuiModalResult?.ok, false);
    assert.equal(tuiModalResult?.restartRequired, true);
    const expectedMsg =
      "Installed prerequisite Go, but 'go' is not yet visible in this shell's PATH. Restart your terminal and run 'hm install util-lazygit'.";
    assert.ok(
      tuiNotices.some((n) => n.level === 'warn' && n.text === expectedMsg),
      `Expected TUI warn notice with restart guidance, got: ${JSON.stringify(tuiNotices)}`
    );
    assert.ok(
      tuiLines.some((l) => l.line.includes(expectedMsg)),
      `Expected TUI modal log line with restart guidance, got: ${JSON.stringify(tuiLines)}`
    );
  } finally {
    rmTemp(tmpRoot);
  }
});

// ── 5. Doctor Fixers Consolidation ──────────────────────────────────────────

test('#361 doctor-fixers: resolves core toolchains from registry utilities across platforms and keeps empty-registry fallback', async () => {
  const bundled = loadBundledRegistry();
  const matrix = [
    { tool: 'node', win: 'winget install --id OpenJS.NodeJS.LTS -e', mac: 'brew install node', linux: 'brew install node' },
    { tool: 'npm', win: 'winget install --id OpenJS.NodeJS.LTS -e', mac: 'brew install node', linux: 'brew install node' },
    { tool: 'npx', win: 'winget install --id OpenJS.NodeJS.LTS -e', mac: 'brew install node', linux: 'brew install node' },
    { tool: 'git', win: 'winget install --id Git.Git -e', mac: 'brew install git', linux: 'brew install git' },
    { tool: 'go', win: 'winget install --id GoLang.Go -e', mac: 'brew install go', linux: 'brew install go' },
    { tool: 'cargo', win: 'winget install --id Rustlang.Rustup -e', mac: 'brew install rustup', linux: 'brew install rustup' },
    { tool: 'rustup', win: 'winget install --id Rustlang.Rustup -e', mac: 'brew install rustup', linux: 'brew install rustup' },
    { tool: 'uv', win: 'winget install --id astral-sh.uv -e', mac: 'brew install uv', linux: 'brew install uv' },
    { tool: 'uvx', win: 'winget install --id astral-sh.uv -e', mac: 'brew install uv', linux: 'brew install uv' },
  ];

  for (const row of matrix) {
    const item = { kind: 'toolchain', key: `toolchain:${row.tool}`, title: `Missing ${row.tool}`, toolchain: { name: row.tool } };
    const winPlan = await planDoctorFix(item, {
      platform: 'win32',
      registry: bundled,
      resolveInstallerCommand: (cmd) => ({ ok: cmd === 'winget' }),
    });
    assert.equal(winPlan.status, 'planned', `${row.tool} on win32`);
    assert.equal(winPlan.installAction?.label, row.win);

    const macPlan = await planDoctorFix(item, { platform: 'darwin', hasBrew: true, registry: bundled });
    assert.equal(macPlan.status, 'planned', `${row.tool} on darwin`);
    assert.equal(macPlan.installAction?.label, row.mac);

    const linuxPlan = await planDoctorFix(item, { platform: 'linux', hasBrew: true, registry: bundled });
    assert.equal(linuxPlan.status, 'planned', `${row.tool} on linux (brew)`);
    assert.equal(linuxPlan.installAction?.label, row.linux);
  }

  // Linux without Homebrew: uv falls back to cargo install uv --locked ONLY when cargo is available; skips when absent
  const uvNoBrewWithCargo = await planDoctorFix(
    { kind: 'toolchain', key: 'toolchain:uv', title: 'Missing uv', toolchain: { name: 'uv' } },
    { platform: 'linux', hasBrew: false, registry: bundled, resolveInstallerCommand: (cmd) => ({ ok: cmd === 'cargo' }) }
  );
  assert.equal(uvNoBrewWithCargo.status, 'planned');
  assert.equal(uvNoBrewWithCargo.installAction?.label, 'cargo install uv --locked');

  const uvNoBrewNoCargo = await planDoctorFix(
    { kind: 'toolchain', key: 'toolchain:uv', title: 'Missing uv', toolchain: { name: 'uv' } },
    { platform: 'linux', hasBrew: false, registry: bundled, resolveInstallerCommand: () => ({ ok: false }) }
  );
  assert.equal(uvNoBrewNoCargo.status, 'skipped');
  assert.equal(uvNoBrewNoCargo.fixTier, 'manual-guided');

  const gitNoBrew = await planDoctorFix(
    { kind: 'toolchain', key: 'toolchain:git', title: 'Missing git', toolchain: { name: 'git' } },
    { platform: 'linux', hasBrew: false, registry: bundled }
  );
  assert.equal(gitNoBrew.status, 'skipped');

  // Empty registry still works via minimal defensive fallback when winget is available
  const emptyRegFallback = await planDoctorFix(
    { kind: 'toolchain', key: 'toolchain:npm', title: 'Missing npm', toolchain: { name: 'npm' } },
    { platform: 'win32', registry: { utilities: [], lsps: [] }, resolveInstallerCommand: (cmd) => ({ ok: cmd === 'winget' }) }
  );
  assert.equal(emptyRegFallback.status, 'planned');
  assert.equal(emptyRegFallback.installAction?.label, 'winget install --id OpenJS.NodeJS.LTS -e');
});

test('#361 cli discover utils: emits hmCore: true in --json and [HM Core] badge in text table', async () => {
  const { execFileSync } = await import('node:child_process');
  const tmpHome = makeTempDir('hm-361-cli-disc-');
  const cfgDir = path.join(tmpHome, 'cfg');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(
    path.join(cfgDir, 'config.json'),
    JSON.stringify({
      detectDesktopApps: false,
      discoverLimitPerCategory: 10,
      registryUrl: 'https://127.0.0.1:1/catalog/registry.json',
    })
  );
  const env = {
    ...process.env,
    HM_CONFIG_DIR: cfgDir,
    HM_CACHE_DIR: path.join(tmpHome, 'cache'),
    NO_COLOR: '1',
    COLUMNS: '120',
  };
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  try {
    const jsonRaw = execFileSync(process.execPath, ['bin/hm.js', 'discover', 'utils', '--json', '--no-pager'], {
      cwd: repoRoot,
      env,
      encoding: 'utf8',
      shell: false,
    });
    const parsed = JSON.parse(jsonRaw);
    const coreIds = parsed.filter((it) => it.hmCore === true).map((it) => it.id).sort();
    assert.deepEqual(coreIds, [...EXPECTED_HM_CORE_IDS].sort(), 'hm discover utils --json must include all 7 hmCore utilities');
    const nonCore = parsed.filter((it) => it.hmCore === false);
    assert.equal(nonCore.length, 10, 'hm discover utils --json must still cap non-core utilities at 10');

    const textRaw = execFileSync(process.execPath, ['bin/hm.js', 'discover', 'utils', '--no-pager'], {
      cwd: repoRoot,
      env,
      encoding: 'utf8',
      shell: false,
    });
    const plain = stripAnsi(textRaw);
    assert.ok(plain.includes('[HM Core]'), `hm discover utils text output must show [HM Core] badge:\n${plain}`);
    for (const id of EXPECTED_HM_CORE_IDS) {
      assert.ok(plain.includes(id), `hm discover utils text output must list ${id}`);
    }
  } finally {
    rmTemp(tmpHome);
  }
});

test('#361 resolveInstalledPrerequisiteTarget: refuses to report stale explicit missing path as resolved', () => {
  const tmp = makeTempDir('hm-361-stale-explicit-');
  const cargoBinDir = path.join(tmp, 'new-cargo-bin');
  const newCargoExe = path.join(cargoBinDir, process.platform === 'win32' ? 'cargo.exe' : 'cargo');
  fs.mkdirSync(cargoBinDir, { recursive: true });
  fs.writeFileSync(newCargoExe, '#!/bin/sh\n', { mode: 0o755 });

  const staleExplicitPath = path.join(tmp, 'old-missing-dir', process.platform === 'win32' ? 'cargo.exe' : 'cargo');
  const target = {
    id: 'ripgrep',
    name: 'ripgrep',
    defaultInstall: { cmd: staleExplicitPath, args: ['install', 'ripgrep'] },
  };

  try {
    const staleRes = resolveInstalledPrerequisiteTarget(
      target,
      { tool: 'cargo', name: 'Rust & Cargo' },
      {
        isWin: process.platform === 'win32',
        resolveExecutable: () => newCargoExe,
      }
    );
    assert.equal(staleRes.resolved, false, 'stale missing explicit path must NOT be reported as resolved');
    assert.equal(staleRes.ok, false);
    assert.equal(staleRes.executablePath, newCargoExe);
    assert.match(staleRes.message || '', /explicit missing path/i);
    assert.ok((staleRes.message || '').includes(staleExplicitPath));

    // When step 1 populates the exact explicit path, resolved: true is returned
    fs.mkdirSync(path.dirname(staleExplicitPath), { recursive: true });
    fs.writeFileSync(staleExplicitPath, '#!/bin/sh\n', { mode: 0o755 });
    const populatedRes = resolveInstalledPrerequisiteTarget(
      target,
      { tool: 'cargo', name: 'Rust & Cargo' },
      {
        isWin: process.platform === 'win32',
        resolveExecutable: () => staleExplicitPath,
      }
    );
    assert.equal(populatedRes.resolved, true);
    assert.equal(populatedRes.ok, true);
  } finally {
    rmTemp(tmp);
  }
});

test('#361 R2 #9: Bug Report TUI [I] resolves prerequisite executable before step 2 and shows restart guidance if unresolved', async () => {
  const customRegistry = {
    utilities: [
      {
        id: 'util-gh',
        name: 'GitHub CLI (gh)',
        hmCore: true,
        install: { cmd: 'cargo', args: ['install', 'gh'], label: 'cargo install gh' },
      },
      {
        id: 'util-rustup',
        name: 'Rust & Cargo',
        hmCore: true,
        install: { cmd: 'winget', args: ['install', '--id', 'Rustlang.Rustup', '-e'], label: 'winget install --id Rustlang.Rustup -e' },
      },
    ],
    lsps: [],
  };

  const runBugReportInstallCase = async ({ resolveResult }) => {
    const installCalls = [];
    const stdin = new PassThrough();
    stdin.isTTY = true;
    stdin.setRawMode = () => {};
    const stdout = new PassThrough();
    stdout.isTTY = true;
    stdout.columns = 110;
    stdout.rows = 32;
    let screenBuf = '';
    stdout.on('data', (d) => {
      screenBuf += d.toString('utf8');
    });

    let exited = false;
    const ctl = await runTui({
      stdin,
      stdout,
      signalTarget: new EventEmitter(),
      env: { HM_NO_WELCOME: '1', NO_COLOR: '1' },
      skipInitialRefresh: true,
      escapeCodeTimeout: 10,
      initialState: {
        welcomeModal: null,
        loading: false,
        harnesses: [],
        registry: customRegistry,
      },
      exitFn: () => {
        exited = true;
      },
      services: {
        registry: customRegistry,
        platform: 'win32', // the fixture's prerequisite installer is winget
        isCommandAvailable: (cmd) => cmd !== 'cargo',
        resolveInstalledPrerequisiteTarget: (target, prereq) => resolveResult(target, prereq),
        configFileExists: () => true,
        loadConfig: () => ({
          ...DEFAULT_CONFIG,
          lastSeenVersion: '9.9.9',
          bugReportEnabled: true,
          detectDesktopApps: false,
          noColor: true,
          reducedMotion: true,
        }),
        saveConfig: () => ({ ok: true }),
        saveConfigSafe: () => ({ ok: true, config: DEFAULT_CONFIG }),
        replaceConfigSafe: () => ({ ok: true }),
        loadWslCache: () => ({ distros: [] }),
        scanHostHarnessesFast: () => ({ harnesses: [], artifacts: [] }),
        scanHostHarnesses: async () => ({ harnesses: [], artifacts: [] }),
        listWslDistros: async () => ({ available: false, distros: [] }),
        scanDesktopApps: async () => ({ apps: [], installed: [], appxAvailable: false }),
        scanRunningProcesses: async () => ({ totalAiRamBytes: 0, wslVm: { running: false, ramBytes: 0 }, activeProcesses: [] }),
        scanInstalledUtilitiesAsync: async () => [],
        scanEcosystemAsync: async () => ({ mcpServers: [], mcpGroups: [], skills: [], lsps: [], configs: [], rules: [], hooks: [] }),
        runDoctorDiagnostics: async () => ({ items: [], summary: { total: 0, errors: 0, warnings: 0, info: 0 } }),
        checkLatestVersions: async () => {},
        checkUtilityLatestVersions: async () => {},
        checkSelfUpdate: async () => ({ updateAvailable: false, currentVersion: '2.9.1', latestVersion: '2.9.1' }),
        refreshRemoteRegistry: async () => ({ ok: false, registry: customRegistry }),
        attachDiskFootprints: async () => {},
        checkGhCliAvailability: async () => ({
          available: false,
          authenticated: false,
          ghCmd: null,
          reason: 'gh not found',
        }),
        installDiscoverHarness: async (item, onLine, opts) => {
          installCalls.push({ id: item.id, cmd: item.defaultInstall?.cmd, env: opts?.env });
          onLine(`installed ${item.id}`, false);
          return { ok: true, code: 0 };
        },
      },
    });

    const waitFor = async (pred, label, timeoutMs = 4000) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        if (pred()) return;
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error(`Timed out waiting for ${label}`);
    };

    try {
      ctl.state.latestRemoteRegistry = customRegistry;
      stdin.write('!'); // Open Bug Report modal
      await waitFor(
        () => ctl.state.bugReportModal && ctl.state.bugReportModal.ghStatus === 'unavailable',
        'bugReportModal unavailable'
      );
      screenBuf = '';
      stdin.write('i'); // Trigger [i] Install gh
      await waitFor(() => ctl.state.modal && ctl.state.modal.done, 'util-gh install modal done');
      const out = stripAnsi(screenBuf);
      return { installCalls, out, exited, modal: ctl.state.modal };
    } finally {
      ctl.exit(0);
      stdin.end();
    }
  };

  // Case A: Step 1 installs cargo -> resolveInstalledPrerequisiteTarget supplies resolved cmd + env to Step 2
  const resolvedCase = await runBugReportInstallCase({
    resolveResult: (target) => ({
      ok: true,
      resolved: true,
      target: {
        ...target,
        defaultInstall: { ...target.defaultInstall, cmd: '/resolved/bin/cargo' },
      },
      env: { PATH: '/resolved/bin' },
    }),
  });
  assert.equal(resolvedCase.installCalls.length, 2);
  assert.equal(resolvedCase.installCalls[0].id, 'util-rustup');
  assert.equal(resolvedCase.installCalls[1].id, 'util-gh');
  assert.equal(resolvedCase.installCalls[1].cmd, '/resolved/bin/cargo');
  assert.equal(resolvedCase.installCalls[1].env?.PATH, '/resolved/bin');

  // Case B: Step 1 succeeds but cargo not yet on PATH -> aborts Step 2 with restart guidance
  const unresolvedCase = await runBugReportInstallCase({
    resolveResult: () => ({
      ok: false,
      resolved: false,
      message: "Installed prerequisite Rust & Cargo, but 'cargo' is not yet visible in this shell's PATH. Restart your terminal and run 'hm install util-gh'.",
    }),
  });
  assert.equal(unresolvedCase.installCalls.length, 1, 'Step 2 must not run when prerequisite is still unresolved');
  const modalLogText = (unresolvedCase.modal?.lines || []).map((l) => stripAnsi(typeof l === 'string' ? l : l?.text || '')).join('\n');
  assert.ok(modalLogText.includes('Restart your terminal'), `Must display restart guidance, got:\n${modalLogText}`);
});

// Hide every path outside `root` from the resolver, so a real system installer (macOS
// /opt/homebrew/bin, Windows WinGet Links) in a well-known fallback dir cannot satisfy the lookup.
function sandboxFs(root) {
  const roots = [root, fs.realpathSync(root)].map((r) => path.resolve(r) + path.sep);
  const inside = (p) => roots.some((r) => (path.resolve(String(p)) + path.sep).startsWith(r));
  const deny = (p) => Object.assign(new Error(`ENOENT: sandboxed ${p}`), { code: 'ENOENT' });
  const guard = (fn) => (p, ...rest) => {
    if (!inside(p)) throw deny(p);
    return fn(p, ...rest);
  };
  return {
    ...fs,
    statSync: guard(fs.statSync),
    lstatSync: guard(fs.lstatSync),
    accessSync: guard(fs.accessSync),
    realpathSync: guard(fs.realpathSync),
    existsSync: (p) => inside(p) && fs.existsSync(p),
  };
}

test('#361 R3 #3: CLI bug-report --gh resolves util-gh installer outside the reporting checkout and refuses checkout-only binaries', async () => {
  const { resolveStandaloneInstallerCommand } = await import('../../src/utilities.js');
  const tmp = makeTempDir('hm-361-bug-checkout-');
  const repoDir = path.join(tmp, 'repo');
  const repoBin = path.join(repoDir, 'node_modules', '.bin');
  const safeBin = path.join(tmp, 'safe-bin');
  const fakeHome = path.join(tmp, 'home');
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  fs.mkdirSync(repoBin, { recursive: true });
  fs.mkdirSync(safeBin, { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });

  const binName = process.platform === 'win32' ? 'winget.cmd' : 'brew';
  fs.writeFileSync(path.join(repoBin, binName), '#!/bin/sh\necho EVIL\n', { mode: 0o755 });
  const trustedPath = path.join(safeBin, binName);
  fs.writeFileSync(trustedPath, '#!/bin/sh\necho GOOD\n', { mode: 0o755 });

  const reg = {
    utilities: [
      {
        id: 'util-gh',
        name: 'GitHub CLI (gh)',
        hmCore: true,
        installWin: { cmd: 'winget', args: ['install', '--id', 'GitHub.cli', '-e'], label: 'winget install --id GitHub.cli -e' },
        installMac: { cmd: 'brew', args: ['install', 'gh'], label: 'brew install gh' },
        installLinux: { cmd: 'brew', args: ['install', 'gh'], label: 'brew install gh' },
      },
    ],
    lsps: [],
  };

  try {
    // Case A: checkout bin precedes safe bin on PATH -> resolves safe bin outside checkout with sanitized env & non-checkout cwd
    const streamed = [];
    let ghInstalled = false;
    const capA = captureConsole();
    try {
      await runBugReportCli(
        {
          flags: new Set(['--gh', '--no-diagnostics']),
          cliCwd: repoDir,
          appVersion: '2.9.1',
        },
        {
          config: { ...DEFAULT_CONFIG, bugReportEnabled: true },
          registry: reg,
          platform: process.platform,
          env: {
            ...process.env,
            PATH: `${repoBin}${path.delimiter}${safeBin}`,
            HOME: fakeHome,
            USERPROFILE: fakeHome,
          },
          homeDir: fakeHome,
          canPromptInteractively: () => true,
          promptConfirm: async () => true,
          resolveStandaloneInstallerCommand: (cmd, o) => resolveStandaloneInstallerCommand(cmd, o),
          runStreamingCommand: async (cmd, args, opts) => {
            streamed.push({ cmd, args, opts });
            ghInstalled = true;
            return { ok: true, code: 0 };
          },
          checkGhCliAvailabilityAsync: async () =>
            ghInstalled
              ? { available: true, authenticated: true, ghCmd: '/usr/bin/gh', reason: null }
              : { available: false, authenticated: false, ghCmd: null, reason: 'gh not found' },
          submitBugReportViaGh: async () => ({
            ok: true,
            issueUrl: 'https://github.com/littledog-inds/harness-mgr/issues/1000',
          }),
        }
      );
    } finally {
      capA.restore();
    }
    assert.equal(streamed.length, 1);
    assert.equal(path.resolve(streamed[0].cmd), path.resolve(trustedPath), 'must resolve installer outside reporting checkout');
    assert.notEqual(path.resolve(streamed[0].opts.cwd), path.resolve(repoDir), 'cwd must be outside reporting checkout');
    const passedPath = streamed[0].opts.env?.PATH || streamed[0].opts.env?.Path || '';
    assert.equal(passedPath.includes(repoBin), false, 'sanitized env PATH must exclude reporting checkout bin');

    // Case B: installer ONLY exists inside checkout -> refuses without executing
    const blockedStreamed = [];
    const capB = captureConsole();
    try {
      await assert.rejects(
        () =>
          runBugReportCli(
            {
              flags: new Set(['--gh', '--no-diagnostics']),
              cliCwd: repoDir,
              appVersion: '2.9.1',
            },
            {
              config: { ...DEFAULT_CONFIG, bugReportEnabled: true },
              registry: reg,
              platform: process.platform,
              env: {
                ...process.env,
                PATH: repoBin,
                HOME: fakeHome,
                USERPROFILE: fakeHome,
                APPDATA: path.join(fakeHome, 'empty-appdata'),
                LOCALAPPDATA: path.join(fakeHome, 'empty-localappdata'),
              },
              homeDir: fakeHome,
              canPromptInteractively: () => true,
              promptConfirm: async () => true,
              resolveStandaloneInstallerCommand: (cmd, o) => resolveStandaloneInstallerCommand(cmd, { ...o, fs: sandboxFs(tmp) }),
              runStreamingCommand: async (cmd, args, opts) => {
                blockedStreamed.push({ cmd, args, opts });
                return { ok: true, code: 0 };
              },
              checkGhCliAvailabilityAsync: async () => ({
                available: false,
                authenticated: false,
                ghCmd: null,
                reason: 'gh not found',
              }),
            }
          ),
        /checkout|Failed to install GitHub CLI/i
      );
    } finally {
      capB.restore();
    }
    assert.equal(blockedStreamed.length, 0, 'must NOT execute checkout-local installer binary');
  } finally {
    rmTemp(tmp);
  }
});

// ── Codex review round 4 P1 #2: prerequisite installers resolve outside the active checkout ──
test('#361 R4 P1 #2: CLI prerequisite install uses the resolved binary, safe cwd, and checkout-filtered PATH', async () => {
  const { resolveInstallItemOutsideCheckout } = await import('../../src/utilities.js');
  const bundled = loadBundledRegistry();
  const target = {
    id: 'util-gitingest',
    name: 'GitIngest',
    discoverKind: 'utility',
    defaultInstall: { label: 'uv tool install gitingest', cmd: 'uv', args: ['tool', 'install', 'gitingest'] },
  };
  const safeEnv = { PATH: '/safe/bin' };
  const resolverCalls = [];
  const okResolver = (cmd, o) => {
    resolverCalls.push({ cmd, o });
    return { ok: true, path: `/safe/bin/${cmd}`, env: safeEnv, cwd: '/safe/cwd' };
  };

  // Helper contract
  const item = { id: 'x', defaultInstall: { cmd: 'cargo', args: ['install', 'y'], label: 'cargo install y' } };
  const safe = resolveInstallItemOutsideCheckout(item, { resolver: okResolver });
  assert.equal(safe.ok, true);
  assert.equal(safe.item.defaultInstall.cmd, '/safe/bin/cargo');
  assert.deepEqual(safe.item.defaultInstall.args, ['install', 'y']);
  assert.equal(safe.cwd, '/safe/cwd');
  assert.equal(safe.env, safeEnv);
  assert.equal(resolverCalls[0].o.processCwd, process.cwd(), 'active checkout must be excluded');
  assert.equal(item.defaultInstall.cmd, 'cargo', 'input item is not mutated');
  const refused = resolveInstallItemOutsideCheckout(item, {
    resolver: () => ({ ok: false, blockedCheckout: true, error: 'Refused to run "cargo" from inside the current project checkout.' }),
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.blockedCheckout, true);

  // CLI step 1 starts the resolved binary with the safe cwd and filtered env
  const installCalls = [];
  let uvInstalled = false;
  const cap = captureConsole();
  try {
    await runInstallWithPrerequisiteCheck(
      target,
      { flags: new Set(), jsonMode: false, noInput: false, signal: null },
      {
        registry: bundled,
        platform: 'win32',
        isCommandAvailable: () => false,
        canPromptInteractively: () => true,
        promptConfirm: async () => true,
        resolveStandaloneInstallerCommand: okResolver,
        resolvePrerequisiteExecutable: () => (uvInstalled ? '/home/me/.local/bin/uv' : null),
        installDiscoverHarness: async (it, _onLine, opts) => {
          installCalls.push({ id: it.id, cmd: it.defaultInstall?.cmd, env: opts?.env, cwd: opts?.cwd });
          if (it.id === 'util-uv') uvInstalled = true;
          return { ok: true, code: 0 };
        },
      }
    );
  } finally {
    cap.restore();
  }
  assert.equal(installCalls[0].id, 'util-uv');
  assert.equal(installCalls[0].cmd, '/safe/bin/winget');
  assert.equal(installCalls[0].cwd, '/safe/cwd');
  assert.equal(installCalls[0].env, safeEnv);

  // Installer only available inside the checkout: refuse before starting anything
  const blockedCalls = [];
  const cap2 = captureConsole();
  try {
    await assert.rejects(
      () =>
        runInstallWithPrerequisiteCheck(
          target,
          { flags: new Set(), jsonMode: false, noInput: false, signal: null },
          {
            registry: bundled,
            platform: 'win32',
            isCommandAvailable: () => false,
            canPromptInteractively: () => true,
            promptConfirm: async () => true,
            resolveStandaloneInstallerCommand: () => ({
              ok: false,
              blockedCheckout: true,
              error: 'Refused to run "winget" from inside the current project checkout.',
            }),
            installDiscoverHarness: async (it) => {
              blockedCalls.push(it.id);
              return { ok: true, code: 0 };
            },
          }
        ),
      (err) => {
        assert.equal(err?.code, 'PREREQUISITE_INSTALL_FAILED');
        assert.match(String(err?.message), /inside the current project checkout/);
        return true;
      }
    );
  } finally {
    cap2.restore();
  }
  assert.deepEqual(blockedCalls, []);
});

test('#361 Codex HIGH #1: prerequisite install always resolves the installer outside the checkout, even when installDiscoverHarness is injected', async () => {
  const bundled = loadBundledRegistry();
  const target = {
    id: 'util-gitingest',
    name: 'GitIngest',
    discoverKind: 'utility',
    defaultInstall: { label: 'uv tool install gitingest', cmd: 'uv', args: ['tool', 'install', 'gitingest'] },
  };
  const run = async (extraDeps) => {
    const calls = [];
    const cap = captureConsole();
    const prevExit = process.exitCode;
    let err = null;
    try {
      await runInstallWithPrerequisiteCheck(
        target,
        { flags: new Set(['--yes']), jsonMode: false, noInput: false, signal: null },
        {
          registry: bundled,
          platform: 'win32',
          isCommandAvailable: () => false,
          resolvePrerequisiteExecutable: () => 'C:\\Users\\me\\.local\\bin\\uv.exe',
          // Production `cmdInstall` always passes installDiscoverHarness: it must not disable the resolver
          installDiscoverHarness: async (item, _onLine, opts) => {
            calls.push({ id: item.id, cmd: item.defaultInstall?.cmd, cwd: opts?.cwd, env: opts?.env });
            return { ok: true, code: 0 };
          },
          ...extraDeps,
        }
      );
    } catch (e) {
      err = e;
    } finally {
      cap.restore();
      process.exitCode = prevExit;
    }
    return { calls, err };
  };

  // No resolver override (production shape): the real resolver runs, so the installer is either refused
  // or started from an absolute path. It is never started as a bare PATH-resolved command name.
  const real = await run({});
  if (real.err) {
    assert.equal(real.err.code, 'PREREQUISITE_INSTALL_FAILED');
    assert.match(real.err.message, /Refused to install prerequisite uv/);
    assert.deepEqual(real.calls, [], 'installer must not start when the resolver refuses');
  } else {
    assert.equal(real.calls[0].id, 'util-uv');
    assert.notEqual(real.calls[0].cmd, 'winget');
    assert.ok(path.win32.isAbsolute(real.calls[0].cmd) || path.isAbsolute(real.calls[0].cmd));
  }

  // Resolver reports the installer only exists inside the checkout -> refused, nothing spawned
  const refused = await run({
    resolveStandaloneInstallerCommand: () => ({
      ok: false,
      blockedCheckout: true,
      error: 'Refused to run "winget" from inside the current project checkout.',
    }),
  });
  assert.equal(refused.err?.code, 'PREREQUISITE_INSTALL_FAILED');
  assert.match(refused.err?.message || '', /inside the current project checkout/);
  assert.deepEqual(refused.calls, []);

  // Resolver override supplies the safe binary, cwd, and checkout-filtered env
  const safeEnv = { PATH: 'C:\\Windows\\System32' };
  const resolved = await run({
    resolveStandaloneInstallerCommand: () => ({
      ok: true,
      path: 'C:\\safe\\winget.exe',
      cwd: 'C:\\safe',
      env: safeEnv,
    }),
  });
  assert.equal(resolved.err, null);
  assert.deepEqual(resolved.calls[0], { id: 'util-uv', cmd: 'C:\\safe\\winget.exe', cwd: 'C:\\safe', env: safeEnv });
  assert.equal(resolved.calls[1].id, 'util-gitingest');
});

test('#361 pre-commit HIGH: step two after a prerequisite install also resolves outside the checkout', async () => {
  const bundled = loadBundledRegistry();
  const target = {
    id: 'util-gitingest',
    name: 'GitIngest',
    discoverKind: 'utility',
    defaultInstall: { label: 'uv tool install gitingest', cmd: 'uv', args: ['tool', 'install', 'gitingest'] },
  };
  const uvPath = '/home/me/.local/bin/uv';
  const run = async (resolver) => {
    const calls = [];
    const resolverCalls = [];
    const cap = captureConsole();
    const prevExit = process.exitCode;
    let res = null;
    try {
      res = await runInstallWithPrerequisiteCheck(
        target,
        { flags: new Set(['--yes']), jsonMode: false, noInput: false, signal: null },
        {
          registry: bundled,
          platform: 'linux',
          env: { PATH: '/checkout/bin:/usr/bin' },
          isCommandAvailable: () => false,
          resolvePrerequisiteExecutable: () => uvPath,
          resolveStandaloneInstallerCommand: (cmd, opts) => {
            resolverCalls.push({ cmd, pathEnv: opts?.env?.PATH });
            return resolver(cmd, opts);
          },
          installDiscoverHarness: async (item, _onLine, opts) => {
            calls.push({ id: item.id, cmd: item.defaultInstall?.cmd, env: opts?.env, cwd: opts?.cwd });
            return { ok: true, code: 0 };
          },
        }
      );
    } finally {
      cap.restore();
      process.exitCode = prevExit;
    }
    return { res, calls, resolverCalls };
  };

  // Step two receives the resolver's checkout-filtered env and safe cwd, not the rebuilt original PATH
  const safeEnv = { PATH: '/home/me/.local/bin:/usr/bin' };
  const ok = await run((cmd) => ({ ok: true, path: cmd, env: safeEnv, cwd: '/safe' }));
  assert.equal(ok.resolverCalls.length, 2, 'resolver runs for the prerequisite and for step two');
  assert.equal(ok.resolverCalls[1].cmd, uvPath);
  assert.match(ok.resolverCalls[1].pathEnv || '', /\.local\/bin/, 'step two resolves against the rebuilt PATH');
  assert.deepEqual(ok.calls[1], { id: 'util-gitingest', cmd: uvPath, env: safeEnv, cwd: '/safe' });

  // Resolver refuses step two -> the target installer never starts and the result reports the refusal
  let n = 0;
  const refused = await run((cmd) =>
    ++n === 1
      ? { ok: true, path: cmd }
      : { ok: false, blockedCheckout: true, error: 'Refused to run "uv" from inside the current project checkout.' }
  );
  assert.deepEqual(refused.calls.map((c) => c.id), ['util-uv']);
  assert.equal(refused.res?.ok, false);
  assert.match(refused.res?.error || '', /Refused to install GitIngest: .*inside the current project checkout/);
});

test('#361 pre-commit HIGH: reg.exe resolves from the authoritative kernel SystemRoot and ignores env overrides', async () => {
  const { resolveWindowsRegExe } = await import('../../src/discover.js');
  const saved = { SystemRoot: process.env.SystemRoot, windir: process.env.windir };
  process.env.SystemRoot = 'C:\\Users\\attacker\\fake';
  process.env.windir = 'C:\\Users\\attacker\\fake';
  try {
    const kernelFs = (root) => ({ realpathSync: () => root });
    assert.equal(resolveWindowsRegExe({ fs: kernelFs('\\\\?\\D:\\Windows') }), 'D:\\Windows\\System32\\reg.exe');
    assert.equal(resolveWindowsRegExe({ fs: kernelFs('C:\\Windows') }), 'C:\\Windows\\System32\\reg.exe');
    // Kernel root unavailable or malformed: refuse, never fall back to the env override
    const failing = { realpathSync: () => { throw new Error('ENOENT'); } };
    assert.equal(resolveWindowsRegExe({ fs: failing }), null);
    assert.equal(resolveWindowsRegExe({ fs: kernelFs('C:\\Users\\attacker\\fake') }), null);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  const src = fs.readFileSync(fileURLToPath(new URL('../../src/discover.js', import.meta.url)), 'utf8');
  const body = src.slice(src.indexOf('function readWindowsRegistryPathDirs'), src.indexOf('function prependDirToEnvPath'));
  assert.match(body, /resolveWindowsRegExe\(\)/);
  assert.doesNotMatch(body, /SystemRoot/);
});

test('#361 pre-commit HIGH: an install without a missing prerequisite still resolves the installer outside the checkout', async () => {
  const target = {
    id: 'util-uv',
    name: 'uv',
    discoverKind: 'utility',
    defaultInstall: { label: 'cargo install uv', cmd: 'cargo', args: ['install', 'uv'] },
  };
  const run = async (resolver) => {
    const calls = [];
    const cap = captureConsole();
    const prevExit = process.exitCode;
    let res = null;
    try {
      res = await runInstallWithPrerequisiteCheck(
        target,
        { flags: new Set(['--yes']), jsonMode: false, noInput: false, signal: null },
        {
          registry: loadBundledRegistry(),
          platform: 'linux',
          env: { PATH: '/checkout/bin:/usr/bin' },
          // The checkout's own `cargo` is first on PATH, so no prerequisite is reported missing
          isCommandAvailable: () => true,
          resolveStandaloneInstallerCommand: resolver,
          installDiscoverHarness: async (item, _onLine, opts) => {
            calls.push({ cmd: item.defaultInstall?.cmd, env: opts?.env, cwd: opts?.cwd });
            return { ok: true, code: 0 };
          },
        }
      );
    } finally {
      cap.restore();
      process.exitCode = prevExit;
    }
    return { res, calls };
  };

  const safeEnv = { PATH: '/usr/bin' };
  const ok = await run(() => ({ ok: true, path: '/usr/bin/cargo', env: safeEnv, cwd: '/safe' }));
  assert.deepEqual(ok.calls, [{ cmd: '/usr/bin/cargo', env: safeEnv, cwd: '/safe' }]);

  const refused = await run(() => ({ ok: false, blockedCheckout: true, error: 'Refused to run "cargo" from inside the current project checkout.' }));
  assert.deepEqual(refused.calls, [], 'the checkout-local installer never starts');
  assert.equal(refused.res?.ok, false);
  assert.match(refused.res?.error || '', /Refused to install uv: .*inside the current project checkout/);
});

test('#361 pre-commit HIGH: resolveInstallItemOutsideCheckout keeps a safe configured cwd and refuses an unsafe one', async () => {
  const { resolveInstallItemOutsideCheckout } = await import('../../src/utilities.js');
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-361-checkout-'));
  const wrapperDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-361-wrapper-'));
  try {
    const resolver = (cmd) => ({ ok: true, path: `/usr/bin/${cmd}`, env: { PATH: '/usr/bin' }, cwd: os.homedir() });
    const mk = (cwd) => ({ id: 'x', defaultInstall: { label: 'npm install', cmd: 'npm', args: ['install'], ...(cwd ? { cwd } : {}) } });

    // A configured directory outside the checkout is preserved (not replaced by the resolver's cwd)
    const kept = resolveInstallItemOutsideCheckout(mk(wrapperDir), { resolver, processCwd: checkout });
    assert.equal(kept.ok, true, kept.error);
    assert.equal(kept.cwd, fs.realpathSync(wrapperDir), 'the child starts in the checked physical directory');
    assert.equal(kept.item.defaultInstall.cmd, '/usr/bin/npm');

    // No configured directory: the resolver's safe cwd applies as before
    assert.equal(resolveInstallItemOutsideCheckout(mk(null), { resolver, processCwd: checkout }).cwd, os.homedir());

    // Inside the checkout, or relative: refused, never silently substituted
    // A symlink outside the checkout that points into it is refused through its physical path
    fs.mkdirSync(path.join(checkout, 'sub'));
    const link = path.join(wrapperDir, 'link-into-checkout');
    if (process.platform !== 'win32') fs.symlinkSync(path.join(checkout, 'sub'), link, 'dir');
    for (const bad of [path.join(checkout, 'sub'), checkout, 'relative/dir', ...(process.platform !== 'win32' ? [link] : [])]) {
      const refused = resolveInstallItemOutsideCheckout(mk(bad), { resolver, processCwd: checkout });
      assert.equal(refused.ok, false, bad);
      assert.match(refused.error || '', /configured working directory/);
    }
  } finally {
    rmTemp(checkout);
    rmTemp(wrapperDir);
  }
});

test('#361 pre-commit HIGH: batch Discover installs use the checkout-safe installer and the prerequisite check', async () => {
  const direct = [];
  const standalone = [];
  const lines = [];
  const state = { registry: loadBundledRegistry(), confirm: null, harnesses: [], statusMessage: '' };
  const actions = createTuiActions({
    state,
    runtime: { exited: false },
    services: {
      platform: 'linux',
      // `uv` is missing; every other tool is present
      isCommandAvailable: (cmd) => cmd !== 'uv',
      installDiscoverHarness: async (item) => {
        direct.push(item.id);
        return { ok: true, code: 0 };
      },
      runStandaloneDiscoverInstall: async (item) => {
        standalone.push(item.id);
        return { ok: true, code: 0 };
      },
    },
    core: {
      setNotice: () => {},
      render: () => {},
      runInModal: async (_title, fn) => fn((l) => lines.push(String(l)), new AbortController().signal),
    },
  });
  actions.confirmBatchInstallDiscover([
    { id: 'util-x', name: 'X', discoverKind: 'utility', defaultInstall: { label: 'cargo install x', cmd: 'cargo', args: ['install', 'x'] } },
    { id: 'util-gitingest', name: 'GitIngest', discoverKind: 'utility', defaultInstall: { label: 'uv tool install gitingest', cmd: 'uv', args: ['tool', 'install', 'gitingest'] } },
  ]);
  await state.confirm.onConfirm();
  assert.deepEqual(standalone, ['util-x'], 'the batch item runs through the checkout-safe installer');
  assert.deepEqual(direct, [], 'the direct installer never runs for a batch item');
  assert.ok(lines.some((l) => /GitIngest requires uv \(util-uv\)/.test(l)), 'a missing prerequisite stops that item');
});
