// The process under test for scripts/fuzz-remote.mjs (#444): a headless TUI fed fixture inventory.
// Every service that would probe the host, reach the network, or run an installer is faked, and
// child processes and outbound requests are blocked once the session is up, so random input is safe.

import childProcess from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { runHeadlessRemoteTui } from '../../src/remote/headless.js';
import { groupMcpServers } from '../../src/ecosystem.js';
import { DEFAULT_CONFIG } from '../../src/config.js';
import { redactSecretsText } from '../../src/redaction.js';
import { checkPaint, redactSnapshot } from './fuzz-remote-core.mjs';

const [cols, rows, root] = [Number(process.argv[2]), Number(process.argv[3]), process.argv[4]];
const canary = process.env.HM_FUZZ_CANARY || '';
// Relative to the sandbox workspace (the cwd), so no temp or profile prefix reaches the screen.
const file = (...parts) => path.join('fixtures', ...parts);

function write(target, content) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, { mode: 0o600 });
  return target;
}

const npm = (pkg) => ({ label: `npm i -g ${pkg}@latest`, cmd: 'npm', args: ['i', '-g', `${pkg}@latest`] });

function harness(id, name, extra = {}) {
  return {
    id,
    name,
    vendor: 'Fixture',
    category: 'cli',
    binary: id,
    installed: true,
    installedVersion: '1.0.0',
    latestVersion: '1.0.0',
    status: 'ok',
    activePath: file('bin', id),
    activeSource: 'npm',
    source: 'npm',
    sizeBytes: 4096,
    allSources: ['npm'],
    homepage: `https://example.com/${id}`,
    updateAction: npm(id),
    repairAction: npm(id),
    doctorAction: { label: `${id} doctor`, cmd: id, args: ['doctor'] },
    installs: [{ source: 'npm', path: file('bin', id), version: '1.0.0', active: true }],
    hasDuplicates: false,
    brokenInstall: false,
    ...extra,
  };
}

function buildFixtures() {
  const config = write(file('claude.json'), JSON.stringify({ mcpServers: { ctx: { command: 'npx', env: { API_KEY: canary } } } }, null, 2));
  const skills = ['a', 'b'].map((n) => write(file(`skills-${n}`, 'review', 'SKILL.md'), `# Review Skill\ncopy ${n}\n`));
  const duplicate = { source: 'volta', path: file('volta', 'claude'), version: '0.9.0', sizeBytes: 2048, removeAction: npm('claude') };
  const harnesses = [
    harness('claude-code', 'Claude Code', {
      latestVersion: '1.2.0',
      updateAvailable: true,
      updateStatus: 'outdated',
      status: 'outdated',
      hasDuplicates: true,
      duplicates: [duplicate],
      archMismatch: true,
      archNote: 'x64 build on an arm64 host',
      archLabel: 'x64',
      archStatus: 'emulated',
      arch: 'x64',
      hostArch: 'arm64',
      fixArchAction: { available: true, ...npm('claude') },
      notInPath: true,
      addToPathAction: { dir: file('bin'), label: 'Add bin to User PATH' },
    }),
    harness('codex', 'Codex CLI'),
    harness('gemini-cli', 'Gemini CLI with a deliberately very long display name 日本語テキスト'),
    harness('opencode', 'OpenCode', { brokenInstall: true, status: 'broken' }),
  ];
  const app = { id: 'cursor-app', name: 'Cursor', vendor: 'Fixture', installed: true, version: '0.45.0', source: 'installer', installPath: file(), launchAction: { cmd: 'cursor', args: [] } };
  const mcpServers = ['context7', 'filesystem'].map((id) => ({
    id,
    name: id,
    source: 'Claude Code',
    harness: 'Claude Code',
    harnessId: 'claude-code',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', `${id}-mcp`],
    env: { API_KEY: canary },
    file: config,
    configPath: config,
    path: config,
    status: 'ok',
    enabled: true,
  }));
  const owned = { harness: 'Claude Code', harnessId: 'claude-code' };
  return {
    harnesses,
    utilities: [harness('ripgrep', 'ripgrep', { category: 'utility', updateAvailable: true, updateStatus: 'outdated', status: 'outdated' })],
    desktopInfo: { available: true, appxAvailable: true, apps: [app], installed: [app] },
    artifacts: [{ name: 'claude-stale.old', path: file('claude-stale.old'), sizeBytes: 512, isDir: false }],
    wslInfo: { available: true, distros: [{ name: 'Ubuntu', state: 'Running', version: '2', isDefault: true }] },
    processInfo: {
      totalAiRamBytes: 128 * 1024 * 1024,
      byHarness: new Map([['claude-code', { running: true, pidCount: 1, ramBytes: 128 * 1024 * 1024, pids: [1234] }]]),
      byDesktop: new Map(),
      activeProcesses: [{ name: 'claude', pidCount: 1, ramBytes: 128 * 1024 * 1024, pids: [1234] }],
    },
    ecosystem: {
      mcpServers,
      mcpGroups: groupMcpServers(mcpServers, harnesses),
      skills: [{ id: 'review', name: 'review', ...owned, scope: 'user', path: skills[0], paths: skills, duplicateStatus: 'diverged', version: '1.0.0', copies: skills.map((p, i) => ({ path: p, ...owned, scope: 'user', hash: `hash${i}` })) }],
      lsps: [{ id: 'ts-ls', name: 'typescript-language-server', command: 'typescript-language-server', language: 'TypeScript', installed: true, inPath: false, broken: false, path: file('bin', 'tsls'), version: '4.3.3' }],
      configs: [{ id: 'claude-settings', name: 'Claude Settings', ...owned, path: config, exists: true, sizeBytes: 64 }],
      hooks: [{ ...owned, kind: 'hook', event: 'PreToolUse', name: 'lint-check', command: 'node lint.mjs', path: config, broken: false }],
    },
  };
}

/** Fixed findings: the real scan runs in a worker thread, which the host-access block cannot reach. */
function buildDiagnostics(fx) {
  const [first, , , broken] = fx.harnesses;
  const item = (kind, severity, harness, actions) => ({
    key: `${kind}:${harness.id}`,
    kind,
    severity,
    fixTier: 'manual',
    title: `${harness.name} ${kind}`,
    subtitle: kind,
    detail: `Fixture ${kind} finding`,
    harness,
    path: harness.activePath,
    sizeBytes: 0,
    actions,
    ...(kind === 'duplicate' ? { duplicate: harness.duplicates[0] } : {}),
  });
  const items = [item('repair', 'error', broken, ['repair']), item('path', 'warn', first, ['add-path']), item('duplicate', 'warn', first, ['remove'])];
  const zero = ['configsChecked', 'configsInvalid', 'configsSkipped', 'toolchainsReady', 'toolchainsTotal', 'deadPathDirs', 'duplicatePathDirs', 'unprobedPathDirs', 'shadowedHmInstalls', 'nativeDoctorTargets'];
  return {
    items,
    summary: { total: items.length, errors: 1, warnings: 2, info: 0, ...Object.fromEntries(zero.map((k) => [k, 0])), cloudSyncedHmGit: false, byKind: {}, byTier: {} },
    configSyntax: [],
    pathHygiene: { deadDirs: [], duplicates: [], unprobedDirs: [] },
    toolchains: [],
    authPresence: [],
    nativeDoctorTargets: [],
  };
}

function buildServices(fx) {
  let stored = { ...DEFAULT_CONFIG, viewMode: 'full', detectDesktopApps: true, mouse: true, reducedMotion: true, welcomeCompleted: true };
  const save = (patch) => {
    stored = { ...stored, ...patch };
    return { ok: true, config: { ...stored } };
  };
  const done = async (_item, onLine) => {
    onLine?.('Done (fuzz fake)\n');
    return { ok: true, code: 0 };
  };
  const ok = async () => ({ ok: true });
  const scanned = async () => ({ harnesses: fx.harnesses, artifacts: fx.artifacts });
  return {
    configFileExists: () => true,
    runDoctorDiagnostics: () => buildDiagnostics(fx),
    loadConfig: () => ({ ...stored }),
    saveConfig: save,
    saveConfigSafe: save,
    replaceConfigSafe: (next) => save({ ...DEFAULT_CONFIG, ...next }),
    loadWslCache: () => ({}),
    resolveIconMode: () => ({ mode: 'unicode', setting: 'unicode', detected: 'unicode' }),
    attachDiskFootprints: () => {},
    scanHostHarnessesFast: scanned,
    scanHostHarnesses: scanned,
    listWslDistros: async () => fx.wslInfo,
    scanWslDistro: async (name) => ({ scanned: true, distro: name, harnesses: [], mcps: [], skills: [], lsps: [] }),
    scanDesktopApps: async () => fx.desktopInfo,
    scanRunningProcesses: async () => fx.processInfo,
    scanInstalledUtilitiesAsync: async () => fx.utilities,
    scanEcosystem: () => fx.ecosystem,
    checkLatestVersions: async () => {},
    checkUtilityLatestVersions: async () => {},
    checkSelfUpdate: async () => ({ currentVersion: '1.0.0', latestVersion: '1.0.0', updateAvailable: false }),
    refreshRemoteRegistry: async () => ({ ok: true, cached: true, registry: null }),
    fetchReleaseNotes: async () => ({ ok: true, source: 'GitHub Releases', version: '1.2.0', tag: 'v1.2.0', url: 'https://example.com/releases', body: '## Highlights\n- Fixes\n' }),
    copyToClipboardAsync: async () => true,
    openExternalTarget: () => ({ ok: true }),
    checkGhCliAvailability: async () => ({ available: false, authenticated: false }),
    submitBugReportViaGh: async () => ({ ok: false, error: 'disabled in fuzz mode' }),
    updateHostHarness: done,
    installDiscoverHarness: done,
    updateWslHarness: done,
    repairHostHarness: done,
    runNativeDoctor: done,
    fixHarnessArch: done,
    removeInstallAction: done,
    addDirToUserPath: done,
    approveAndRebuildNpmScripts: done,
    runStreamingCommand: async (_cmd, _args, { onLine } = {}) => done(null, onLine),
    runSelfUpdate: async (onLine) => done(null, onLine),
    cleanLeftoverArtifacts: (list) => ({ removed: list.length, failed: 0, freedBytes: 512, errors: [] }),
    launchDesktopApp: () => ({ ok: true }),
    pruneHarnessCache: () => ({ ok: true, freedBytes: 1024, removed: 1, errors: [] }),
    scanRecentSessions: () => [{ id: 'sess-1', harnessId: 'claude-code', title: 'Fix tests', cwd: file(), mtimeMs: Date.now() - 60_000, resumeLabel: 'claude --resume sess-1' }],
    openSessionInTerminal: () => ({ ok: true }),
    terminateWslDistro: ok,
    shutdownWsl: ok,
    shouldEmitTerminalOsc: () => false,
    shouldEmitOscProgress: () => false,
    capturePosixTermios: () => null,
    isPosixForegroundTty: () => false,
    restorePosixTermios: () => {},
    startInteractiveHandoff: () => ({ promise: Promise.resolve({ status: 0, signal: null }) }),
    detectActiveMux: () => null,
    openSplitHandoff: ok,
    launchInMux: ok,
    listLiveMuxPanes: async () => [],
    focusMuxPane: ok,
    peekMuxPane: ok,
  };
}

/** Anything a service fake missed fails here instead of touching the host. */
function blockHostAccess() {
  const refuse = (kind) => () => {
    throw Object.assign(new Error(`${kind} is blocked in fuzz mode`), { code: 'ENOENT' });
  };
  for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
    childProcess[name] = refuse('Running a command');
  }
  for (const mod of [http, https]) {
    mod.request = refuse('Network access');
    mod.get = refuse('Network access');
  }
  globalThis.fetch = async () => refuse('Network access')();
  syncBuiltinESMExports();
}

const fixtures = buildFixtures();
// The first bad paint is kept until the fuzzer asks, however many good ones follow it.
let badPaint = null;
const onFrame = (frame, width, height) => {
  const secrets = { canary, realHome: process.env.HM_FUZZ_REAL_HOME, sandboxRoot: root };
  if (badPaint) return;
  const [violation] = checkPaint(frame, { cols: width, rows: height, ...secrets });
  if (!violation) return;
  const ansi = redactSecretsText(redactSnapshot(frame, [canary, secrets.realHome]));
  badPaint = { violation, frame: { cols: width, rows: height, ansi } };
};
await runHeadlessRemoteTui({
  onFrame,
  cols,
  rows,
  skipInitialRefresh: true,
  services: buildServices(fixtures),
  initialState: structuredClone(fixtures),
  sessionDir: path.join(root, 'cache', 'remote'),
  exitFn: (code) => process.exit(code),
});
blockHostAccess();
// The fuzzer died: never outlive it.
process.on('disconnect', () => process.exit(0));
process.on('message', ({ id }) => process.send({ id, paint: badPaint }));
process.send?.({ ready: true });
