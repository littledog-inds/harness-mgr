// #1074: Deterministic Windows WinGet vs official-installer Node.js classification and
// parity between `hm doctor --json` and `hm doctor --report`.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rmTemp } from '../helpers/rm-temp.js';
import {
  buildNodeUpgradePlan,
  probeWingetNodePackage,
  probeWingetNodePackageDetailed,
  resolveNodeRuntime,
} from '../../src/node-runtime.js';
import { probeWingetNodeOwnerAsync, refineWingetUtilityOwnershipAsync } from '../../src/winget-owner.js';
import { captureSubprocess, terminateChildProcess } from '../../src/subprocess.js';
import { buildDoctorReport, runDoctorDiagnostics } from '../../src/doctor.js';
import { buildDoctorJsonPayload } from '../../src/cli/doctor-json.js';

const BIN = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));
const NOW = Date.parse('2026-12-15T12:00:00Z');
const LTS = {
  status: 'cached',
  fetchedAt: '2026-12-15T00:00:00.000Z',
  activeLts: { version: '26.15.0', major: 26, codename: 'Lithium', date: '2026-12-07' },
  latestByMajor: { 22: '22.21.0', 24: '24.12.0', 26: '26.15.0' },
};
const WIN_PF_NODE = 'C:\\Program Files\\nodejs\\node.exe';
const WIN_ENV = {
  ProgramFiles: 'C:\\Program Files',
  USERPROFILE: 'C:\\Users\\dev',
  LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local',
};
const NODE_SPEC = {
  id: 'util-node',
  name: 'Node.js',
  checkCmd: 'node',
  installWin: {
    cmd: 'winget',
    args: ['install', '--id', 'OpenJS.NodeJS.LTS', '-e'],
    label: 'winget install --id OpenJS.NodeJS.LTS -e',
  },
};

const WINGET_NODE_CURRENT_STDOUT = [
  'Name    Id            Version Available Source',
  '----------------------------------------------',
  'Node.js OpenJS.NodeJS 26.12.1 26.15.0   winget',
  '',
].join('\r\n');

const WINGET_NODE_LTS_STDOUT = [
  'Name            Id                Version Available Source',
  '----------------------------------------------------------',
  'Node.js (LTS)   OpenJS.NodeJS.LTS 26.12.1 26.15.0   winget',
  '',
].join('\r\n');

const WINGET_NOT_FOUND_STDOUT = 'No installed package found matching input criteria.\r\n';
const WINGET_MSSTORE_AGREEMENT_STDERR =
  "The `msstore` source requires that you view the following agreements before using.\r\nFailed when searching source: msstore\r\n";

function tmpDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-1074-')));
  t.after(() => rmTemp(dir));
  return dir;
}

function runDoctorPair(nodeRuntime) {
  const diag = runDoctorDiagnostics({
    harnesses: [],
    configFiles: [],
    pathEnv: '',
    pathExt: '',
    env: WIN_ENV,
    platform: 'win32',
    homeDir: 'C:\\Users\\dev',
    cwd: null,
    nodeRuntime,
    pinnedSkillOverrides: [],
  });
  const jsonPayload = buildDoctorJsonPayload(diag);
  const reportMd = buildDoctorReport({
    appVersion: '2.16.0',
    platform: 'win32',
    arch: 'arm64',
    nodeVersion: `v${nodeRuntime.version}`,
    homeDir: 'C:\\Users\\dev',
    harnesses: [],
    diagnostics: diag,
  });
  const jsonNodeItem = jsonPayload.items.find((it) => it.kind === 'node-outdated' || it.kind === 'node-eol');
  return { diag, jsonPayload, jsonNodeItem, reportMd };
}

test('#1074: Windows WinGet OpenJS.NodeJS vs OpenJS.NodeJS.LTS vs official parity between doctor --json and --report', async (t) => {
  const cacheDir = tmpDir(t);
  const baseOpts = {
    nodeVersion: '26.12.1',
    execPath: WIN_PF_NODE,
    platform: 'win32',
    env: WIN_ENV,
    homedir: 'C:\\Users\\dev',
    localAppDataDir: 'C:\\Users\\dev\\AppData\\Local',
    realpathSync: null,
    existsSync: () => false,
    readdirSync: () => [],
    cacheDir,
    ltsInfo: Promise.resolve(LTS),
    offline: false,
    now: NOW,
  };

  // 1. WinGet Current channel (OpenJS.NodeJS)
  const currentRt = await resolveNodeRuntime({
    ...baseOpts,
    runCapture: async (_cmd, args) =>
      args[2] === 'OpenJS.NodeJS'
        ? { ok: true, code: 0, stdout: WINGET_NODE_CURRENT_STDOUT, stderr: '' }
        : { ok: false, code: -1978335212, stdout: WINGET_NOT_FOUND_STDOUT, stderr: '' },
  });
  const currentPair = runDoctorPair(currentRt);
  assert.equal(currentPair.jsonPayload.nodeRuntime.manager.id, 'winget');
  assert.equal(currentPair.jsonPayload.nodeRuntime.manager.packageName, 'OpenJS.NodeJS');
  assert.equal(currentPair.jsonNodeItem.subtitle, 'WinGet');
  assert.equal(currentPair.jsonNodeItem.nodeUpgrade.managerId, 'winget');
  assert.equal(currentPair.jsonNodeItem.nodeUpgrade.auto, false);
  assert.deepEqual(currentPair.jsonNodeItem.nodeUpgrade.commands, [
    'winget uninstall --id OpenJS.NodeJS -e',
    'winget install --id OpenJS.NodeJS.LTS -e',
  ]);
  assert.ok(
    currentPair.jsonNodeItem.detail.includes(
      'Upgrade with WinGet: `winget uninstall --id OpenJS.NodeJS -e && winget install --id OpenJS.NodeJS.LTS -e`'
    )
  );
  assert.ok(
    currentPair.reportMd.includes(
      'Upgrade with WinGet: `winget uninstall --id OpenJS.NodeJS -e && winget install --id OpenJS.NodeJS.LTS -e`'
    )
  );

  // 2. WinGet LTS channel (OpenJS.NodeJS.LTS)
  const ltsRt = await resolveNodeRuntime({
    ...baseOpts,
    runCapture: async (_cmd, args) =>
      args[2] === 'OpenJS.NodeJS.LTS'
        ? { ok: true, code: 0, stdout: WINGET_NODE_LTS_STDOUT, stderr: '' }
        : { ok: false, code: -1978335212, stdout: WINGET_NOT_FOUND_STDOUT, stderr: '' },
  });
  const ltsPair = runDoctorPair(ltsRt);
  assert.equal(ltsPair.jsonPayload.nodeRuntime.manager.id, 'winget');
  assert.equal(ltsPair.jsonPayload.nodeRuntime.manager.packageName, 'OpenJS.NodeJS.LTS');
  assert.equal(ltsPair.jsonNodeItem.subtitle, 'WinGet');
  assert.equal(ltsPair.jsonNodeItem.nodeUpgrade.managerId, 'winget');
  assert.equal(ltsPair.jsonNodeItem.nodeUpgrade.auto, true);
  assert.deepEqual(ltsPair.jsonNodeItem.nodeUpgrade.commands, ['winget upgrade --id OpenJS.NodeJS.LTS -e']);
  assert.ok(ltsPair.jsonNodeItem.detail.includes('Upgrade with WinGet: `winget upgrade --id OpenJS.NodeJS.LTS -e`'));
  assert.ok(ltsPair.reportMd.includes('Upgrade with WinGet: `winget upgrade --id OpenJS.NodeJS.LTS -e`'));

  // 3. Official installer (WinGet confirms neither package is installed)
  const officialRt = await resolveNodeRuntime({
    ...baseOpts,
    runCapture: async () => ({ ok: false, code: -1978335212, stdout: WINGET_NOT_FOUND_STDOUT, stderr: '' }),
  });
  const officialPair = runDoctorPair(officialRt);
  assert.equal(officialPair.jsonPayload.nodeRuntime.manager.id, 'official');
  assert.equal(officialPair.jsonPayload.nodeRuntime.manager.packageName, null);
  assert.equal(officialPair.jsonPayload.nodeRuntime.manager.wingetProbe, undefined);
  assert.equal(officialPair.jsonNodeItem.subtitle, 'official installer');
  assert.equal(officialPair.jsonNodeItem.nodeUpgrade.managerId, 'official');
  assert.equal(officialPair.jsonNodeItem.nodeUpgrade.auto, false);
  assert.deepEqual(officialPair.jsonNodeItem.nodeUpgrade.commands, []);
  assert.doesNotMatch(officialPair.jsonNodeItem.detail, /Upgrade with official installer:/);
  assert.doesNotMatch(officialPair.jsonNodeItem.detail, /winget upgrade --id OpenJS\.NodeJS\.LTS -e/);
  assert.doesNotMatch(officialPair.reportMd, /Upgrade with official installer:/);
  assert.doesNotMatch(officialPair.reportMd, /winget upgrade --id OpenJS\.NodeJS\.LTS -e/);
  assert.match(officialPair.jsonNodeItem.detail, /Download the LTS installer from https:\/\/nodejs\.org\/en\/download/);
  assert.match(officialPair.reportMd, /Download the LTS installer from https:\/\/nodejs\.org\/en\/download/);
});

test('#1074: inconclusive/ambiguous/offline WinGet fallback signals explicitly and never recommends no-op winget LTS upgrade', async (t) => {
  const cacheDir = tmpDir(t);
  const baseOpts = {
    nodeVersion: '26.12.1',
    execPath: WIN_PF_NODE,
    platform: 'win32',
    env: WIN_ENV,
    homedir: 'C:\\Users\\dev',
    localAppDataDir: 'C:\\Users\\dev\\AppData\\Local',
    realpathSync: null,
    existsSync: () => false,
    readdirSync: () => [],
    cacheDir,
    ltsInfo: Promise.resolve(LTS),
    now: NOW,
  };

  // Inconclusive probe (both initial and --source winget retry time out)
  const inconclusiveRt = await resolveNodeRuntime({
    ...baseOpts,
    offline: false,
    runCapture: async () => ({ ok: false, timedOut: true, stdout: '', stderr: '' }),
  });
  const inconclusivePair = runDoctorPair(inconclusiveRt);
  assert.equal(inconclusiveRt.manager.id, 'official');
  assert.equal(inconclusiveRt.manager.wingetProbe, 'inconclusive');
  assert.deepEqual(inconclusivePair.jsonNodeItem.nodeUpgrade.commands, []);
  assert.doesNotMatch(inconclusivePair.jsonNodeItem.detail, /Upgrade with official installer:/);
  assert.doesNotMatch(inconclusivePair.jsonNodeItem.detail, /winget upgrade --id OpenJS\.NodeJS\.LTS -e/);
  assert.match(inconclusivePair.jsonNodeItem.detail, /WinGet ownership could not be verified automatically/);
  assert.match(inconclusivePair.jsonNodeItem.detail, /winget list --id OpenJS\.NodeJS/);
  assert.match(inconclusivePair.reportMd, /WinGet ownership could not be verified automatically/);
  assert.doesNotMatch(inconclusivePair.reportMd, /winget upgrade --id OpenJS\.NodeJS\.LTS -e/);

  // Ambiguous coexistence (both OpenJS.NodeJS.LTS and OpenJS.NodeJS installed)
  const ambiguousRt = await resolveNodeRuntime({
    ...baseOpts,
    offline: false,
    runCapture: async (_cmd, args) => ({
      ok: true,
      code: 0,
      stdout: args[2] === 'OpenJS.NodeJS.LTS' ? WINGET_NODE_LTS_STDOUT : WINGET_NODE_CURRENT_STDOUT,
      stderr: '',
    }),
  });
  const ambiguousPair = runDoctorPair(ambiguousRt);
  assert.equal(ambiguousRt.manager.id, 'official');
  assert.equal(ambiguousRt.manager.wingetProbe, 'ambiguous');
  assert.deepEqual(ambiguousPair.jsonNodeItem.nodeUpgrade.commands, []);
  assert.match(ambiguousPair.jsonNodeItem.detail, /Multiple Windows Node\.js installs or WinGet channels/);
  assert.match(ambiguousPair.reportMd, /Multiple Windows Node\.js installs or WinGet channels/);
  assert.doesNotMatch(ambiguousPair.reportMd, /winget upgrade --id OpenJS\.NodeJS\.LTS -e/);

  // Offline mode skips WinGet probe and coexistence FS checks and signals offline fallback
  let fsCheckedOffline = 0;
  const offlineRt = await resolveNodeRuntime({
    ...baseOpts,
    offline: true,
    existsSync: () => {
      fsCheckedOffline++;
      return false;
    },
    readdirSync: () => {
      fsCheckedOffline++;
      return [];
    },
    runCapture: async () => {
      throw new Error('must not run winget offline');
    },
  });
  assert.equal(offlineRt.manager.id, 'official');
  assert.equal(offlineRt.manager.wingetProbe, 'offline');
  assert.deepEqual(offlineRt.upgrade.commands, []);
  assert.ok(offlineRt.upgrade.notes.some((n) => /WinGet ownership could not be verified automatically/.test(n)));
  // Only Chocolatey check runs during classifyNodeManager; coexistence WinGet dir walk must not run offline.
  assert.equal(fsCheckedOffline, 2);

  // Disabled host discovery skips coexistence checks and reports skipped (not ambiguous)
  let readdirCalledSkipped = 0;
  const skippedRt = await resolveNodeRuntime({
    ...baseOpts,
    env: { ...WIN_ENV, HM_DISABLE_HOST_DISCOVERY: '1' },
    offline: false,
    readdirSync: () => {
      readdirCalledSkipped++;
      return ['OpenJS.NodeJS_1'];
    },
  });
  assert.equal(skippedRt.manager.id, 'official');
  assert.equal(skippedRt.manager.wingetProbe, 'skipped');
  assert.equal(readdirCalledSkipped, 0);
});

test('#1074: probeWingetNodePackage handles partial msstore failure, --source winget retry on source error or timeout, and adequate default timeout', async () => {
  // 1. Partial source failure (non-zero exit with valid table row for OpenJS.NodeJS)
  const partialRes = await probeWingetNodePackageDetailed({
    runCapture: async (_cmd, args) =>
      args[2] === 'OpenJS.NodeJS'
        ? {
            ok: false,
            code: -1978335189,
            stdout: `${WINGET_MSSTORE_AGREEMENT_STDERR}${WINGET_NODE_CURRENT_STDOUT}`,
            stderr: '',
          }
        : { ok: false, code: -1978335212, stdout: WINGET_NOT_FOUND_STDOUT, stderr: '' },
  });
  assert.deepEqual(partialRes, { packageId: 'OpenJS.NodeJS', status: 'owned' });

  // 2. msstore agreement failure retries with --source winget (never passes --accept-*)
  const retryCalls = [];
  const retryId = await probeWingetNodePackage({
    runCapture: async (_cmd, args) => {
      retryCalls.push(args);
      if (!args.includes('--source')) {
        return { ok: false, code: -1978335167, stdout: '', stderr: WINGET_MSSTORE_AGREEMENT_STDERR };
      }
      return args[2] === 'OpenJS.NodeJS'
        ? { ok: true, code: 0, stdout: WINGET_NODE_CURRENT_STDOUT, stderr: '' }
        : { ok: false, code: -1978335212, stdout: WINGET_NOT_FOUND_STDOUT, stderr: '' };
    },
  });
  assert.equal(retryId, 'OpenJS.NodeJS');
  assert.ok(retryCalls.every((a) => !a.some((tok) => /accept/i.test(tok))), 'never accepts WinGet agreements');
  assert.ok(retryCalls.some((a) => a.includes('--source') && a.includes('winget')));

  // 3. Default all-sources timeout retries with --source winget within default 12s per-probe / 15s scan budget
  //    (6s first + 6s retry), and once --source winget succeeds, subsequent IDs go straight to --source winget.
  let clock = 1000;
  const timeoutBudgets = [];
  const timeoutRetry = await probeWingetNodeOwnerAsync({
    now: () => clock,
    runCapture: async (_cmd, args, opts) => {
      timeoutBudgets.push({ id: args[2], hasSource: args.includes('--source'), timeoutMs: opts.timeoutMs });
      if (!args.includes('--source')) {
        clock += 4000;
        return { ok: false, timedOut: true, stdout: '', stderr: '' };
      }
      clock += 1000;
      return args[2] === 'OpenJS.NodeJS'
        ? { ok: true, code: 0, stdout: WINGET_NODE_CURRENT_STDOUT, stderr: '' }
        : { ok: false, code: -1978335212, stdout: WINGET_NOT_FOUND_STDOUT, stderr: '' };
    },
  });
  assert.deepEqual(timeoutRetry, { packageId: 'OpenJS.NodeJS', status: 'owned' });
  assert.deepEqual(timeoutBudgets, [
    { id: 'OpenJS.NodeJS.LTS', hasSource: false, timeoutMs: 4000 },
    { id: 'OpenJS.NodeJS.LTS', hasSource: true, timeoutMs: 4000 },
    { id: 'OpenJS.NodeJS', hasSource: true, timeoutMs: 5000 },
  ]);
});

test('#1074: unresponsive WinGet circuit breaker and scan budget cap slow multi-utility scans cleanly', async () => {
  const mkRow = (id, exeName) => ({
    id,
    installed: true,
    version: '1.0.0',
    activePath: `C:\\Program Files\\${id}\\${exeName}`,
    activeDir: `C:\\Program Files\\${id}`,
    source: 'PATH',
  });
  const mkSpec = (id, wingetId) => ({
    id,
    name: id,
    checkCmd: id,
    installWin: {
      cmd: 'winget',
      args: ['install', '--id', wingetId, '-e'],
      label: `winget install --id ${wingetId} -e`,
    },
  });

  // 1. When both default and --source winget time out, the per-scan circuit breaker trips and
  //    prevents later utility groups and shared Node probes from spawning doomed winget processes.
  const sharedCache = new Map();
  let hungClock = 1000;
  const hungCalls = [];
  const rows = [
    mkRow('util-a', 'a.exe'),
    mkRow('util-b', 'b.exe'),
    mkRow('util-c', 'c.exe'),
    mkRow('util-d', 'd.exe'),
  ];
  const specs = [
    mkSpec('util-a', 'Vendor.ToolA'),
    mkSpec('util-b', 'Vendor.ToolB'),
    mkSpec('util-c', 'Vendor.ToolC'),
    mkSpec('util-d', 'Vendor.ToolD'),
  ];
  await refineWingetUtilityOwnershipAsync(rows, specs, {
    platform: 'win32',
    env: WIN_ENV,
    homeDir: 'C:\\Users\\dev',
    localAppDataDir: 'C:\\Users\\dev\\AppData\\Local',
    realpathSync: null,
    offline: false,
    budgetMs: 60000,
    wingetProbeCache: sharedCache,
    now: () => hungClock,
    runCapture: async (_cmd, args) => {
      hungCalls.push({ id: args[2], hasSource: args.includes('--source') });
      hungClock += 6000;
      return { ok: false, timedOut: true, stdout: '', stderr: '' };
    },
  });
  // Only the initial concurrent wave (at most 2 groups) can spawn before unresponsive short-circuits the rest
  // even though ample budgetMs (60s) remains.
  assert.ok(hungCalls.some((c) => c.hasSource), 'expected a --source winget retry before tripping circuit breaker');
  const probedIds = new Set(hungCalls.map((c) => c.id));
  assert.ok(probedIds.size <= 2, `expected circuit breaker to skip remaining utility groups, probed: ${[...probedIds]}`);
  // A subsequent Node probe sharing the same scan cache must also short-circuit with zero spawns.
  const callsBeforeNode = hungCalls.length;
  const nodeAfterHung = await probeWingetNodeOwnerAsync({
    budgetMs: 60000,
    wingetProbeCache: sharedCache,
    now: () => hungClock,
    runCapture: async () => {
      hungCalls.push({ id: 'unexpected', hasSource: false });
      return { ok: false, timedOut: true, stdout: '', stderr: '' };
    },
  });
  assert.deepEqual(nodeAfterHung, { packageId: null, status: 'inconclusive' });
  assert.equal(hungCalls.length, callsBeforeNode, 'shared unresponsive scan state must not spawn more winget probes');

  // 2. Explicit scan budgetMs stops probing once exhausted without poisoning later scans.
  let budgetClock = 1000;
  const budgetCalls = [];
  const budgetRows = [mkRow('util-a', 'a.exe'), mkRow('util-b', 'b.exe'), mkRow('util-c', 'c.exe')];
  await refineWingetUtilityOwnershipAsync(budgetRows, specs.slice(0, 3), {
    platform: 'win32',
    env: WIN_ENV,
    homeDir: 'C:\\Users\\dev',
    localAppDataDir: 'C:\\Users\\dev\\AppData\\Local',
    realpathSync: null,
    offline: false,
    budgetMs: 5000,
    now: () => budgetClock,
    runCapture: async (_cmd, args) => {
      budgetCalls.push(args[2]);
      budgetClock += 5000;
      return { ok: false, code: -1978335212, stdout: WINGET_NOT_FOUND_STDOUT, stderr: '' };
    },
  });
  assert.ok(budgetCalls.length <= 2, `expected budgetMs to halt remaining probes, got ${budgetCalls.length}`);
});

test('#1074: shared wingetProbeCache deduplicates concurrent resolveNodeRuntime and refineWingetUtilityOwnershipAsync probes', async (t) => {
  const cacheDir = tmpDir(t);
  const wingetProbeCache = new Map();
  const spawnedIds = [];
  const runCapture = async (_cmd, args) => {
    spawnedIds.push(args[2]);
    // Yield so both concurrent callers overlap in-flight.
    await new Promise((resolve) => setTimeout(resolve, 15));
    return args[2] === 'OpenJS.NodeJS'
      ? { ok: true, code: 0, stdout: WINGET_NODE_CURRENT_STDOUT, stderr: '' }
      : { ok: false, code: -1978335212, stdout: WINGET_NOT_FOUND_STDOUT, stderr: '' };
  };
  const utilRow = {
    id: 'util-node',
    installed: true,
    version: '26.12.1',
    activePath: WIN_PF_NODE,
    activeDir: 'C:\\Program Files\\nodejs',
    source: 'official installer',
    nodeRuntime: { managerId: 'official', managerLabel: 'official installer' },
  };
  const [rt] = await Promise.all([
    resolveNodeRuntime({
      nodeVersion: '26.12.1',
      execPath: WIN_PF_NODE,
      platform: 'win32',
      env: WIN_ENV,
      homedir: 'C:\\Users\\dev',
      localAppDataDir: 'C:\\Users\\dev\\AppData\\Local',
      realpathSync: null,
      existsSync: () => false,
      readdirSync: () => [],
      cacheDir,
      ltsInfo: Promise.resolve(LTS),
      offline: false,
      wingetProbeCache,
      runCapture,
      now: NOW,
    }),
    refineWingetUtilityOwnershipAsync([utilRow], [NODE_SPEC], {
      platform: 'win32',
      env: WIN_ENV,
      homeDir: 'C:\\Users\\dev',
      localAppDataDir: 'C:\\Users\\dev\\AppData\\Local',
      realpathSync: null,
      existsSync: () => false,
      readdirSync: () => [],
      offline: false,
      wingetProbeCache,
      runCapture,
    }),
  ]);
  assert.deepEqual(spawnedIds, ['OpenJS.NodeJS.LTS', 'OpenJS.NodeJS'], 'each WinGet Node ID must be probed only once per scan');
  assert.equal(rt.manager.id, 'winget');
  assert.equal(rt.manager.packageName, 'OpenJS.NodeJS');
  assert.equal(utilRow.source, 'winget');
  assert.equal(utilRow.wingetPackageId, 'OpenJS.NodeJS');
});

test('#1074: non-Windows platforms remain unaffected and live CLI doctor --json / --report agree on Node.js finding', (t) => {
  // Cross-platform plan sanity: macOS official keeps installer download; Linux official keeps archive guidance.
  const macPlan = buildNodeUpgradePlan({ id: 'official' }, { ltsMajor: 26, platform: 'darwin' });
  assert.deepEqual(macPlan.commands, []);
  assert.match(macPlan.notes[0], /Download the LTS installer/);
  const linuxPlan = buildNodeUpgradePlan({ id: 'official', installStyle: 'archive' }, { ltsMajor: 26, platform: 'linux' });
  assert.deepEqual(linuxPlan.commands, []);
  assert.match(linuxPlan.notes[0], /Linux LTS binary archive/);

  // Back-to-back CLI parity on the current host with a future Active LTS in the offline cache.
  const root = tmpDir(t);
  const cacheDir = path.join(root, 'cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(
    path.join(cacheDir, 'node-lts.json'),
    JSON.stringify({
      schemaVersion: 1,
      fetchedAt: new Date().toISOString(),
      activeLts: { version: '99.1.0', major: 99, codename: 'Future', date: '2026-12-10' },
      latestByMajor: { 99: '99.1.0' },
    })
  );
  const env = {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    HM_CONFIG_DIR: path.join(root, 'config'),
    HM_CACHE_DIR: cacheDir,
    XDG_CONFIG_HOME: path.join(root, '.config'),
    XDG_CACHE_HOME: path.join(root, '.cache'),
    HM_OFFLINE: '1',
    NO_COLOR: '1',
    HM_NO_DEPRECATION: '1',
  };
  const jsonRes = spawnSync(process.execPath, [BIN, 'doctor', '--json'], { env, encoding: 'utf8', timeout: 120_000 });
  assert.equal(jsonRes.status, 0, jsonRes.stderr);
  const reportRes = spawnSync(process.execPath, [BIN, 'doctor', '--report'], { env, encoding: 'utf8', timeout: 120_000 });
  assert.equal(reportRes.status, 0, reportRes.stderr);

  const parsed = JSON.parse(jsonRes.stdout);
  const nodeItem = parsed.items.find((it) => it.kind === 'node-outdated' || it.kind === 'node-eol');
  assert.ok(nodeItem, 'expected a Node.js doctor item against Active LTS v99.1.0');
  assert.ok(reportRes.stdout.includes(nodeItem.title), 'doctor --report must include the same Node.js finding title');
  if (nodeItem.nodeUpgrade.commands.length > 0) {
    assert.ok(
      reportRes.stdout.includes(nodeItem.nodeUpgrade.commands.join(' && ')),
      'doctor --report must match doctor --json nodeUpgrade.commands'
    );
  }
  if (parsed.nodeRuntime.manager.id === 'official') {
    assert.deepEqual(nodeItem.nodeUpgrade.commands, []);
    assert.doesNotMatch(nodeItem.detail, /Upgrade with official installer:/);
    assert.doesNotMatch(reportRes.stdout, /Upgrade with official installer:/);
  }
});

test('#1074: terminateChildProcess unrefs killed child handles by default, including captureSubprocess timeouts', async () => {
  const makeFakeChild = () => {
    const state = { killed: 0, unreffed: 0, stdoutDestroyed: 0, stderrDestroyed: 0 };
    const child = {
      pid: 42424,
      exitCode: null,
      signalCode: null,
      on() {},
      kill() {
        state.killed += 1;
      },
      unref() {
        state.unreffed += 1;
      },
      stdout: {
        on() {},
        destroy() {
          state.stdoutDestroyed += 1;
        },
      },
      stderr: {
        on() {},
        destroy() {
          state.stderrDestroyed += 1;
        },
      },
    };
    return { child, state };
  };

  // Default async teardown unrefs the child handle so callers that settle without awaiting exit never stall CLI exit.
  const defaultCase = makeFakeChild();
  terminateChildProcess(defaultCase.child, { isWin: true, isRealSpawn: false });
  assert.equal(defaultCase.state.killed, 1);
  assert.equal(defaultCase.state.stdoutDestroyed, 1);
  assert.equal(defaultCase.state.stderrDestroyed, 1);
  assert.equal(defaultCase.state.unreffed, 1, 'timed-out child handle must be unreffed after async teardown');

  // captureSubprocess settles immediately on timeout without awaiting child exit, so its child handle is unreffed.
  const timeoutCase = makeFakeChild();
  const res = await captureSubprocess('winget', ['list'], {
    timeoutMs: 15,
    platform: 'win32',
    spawn: () => /** @type {any} */ (timeoutCase.child),
  });
  assert.equal(res.timedOut, true);
  assert.equal(timeoutCase.state.killed, 1);
  assert.equal(timeoutCase.state.unreffed, 1, 'timed-out captureSubprocess child handle must be unreffed');
});

test('#1074: MCP and LSP bounded exit waits stay alive after terminateChildProcess unrefs the child', () => {
  const liveProbesHref = JSON.stringify(new URL('../../src/live-probes.js', import.meta.url).href);
  const lspProbeHref = JSON.stringify(new URL('../../src/doctor/lsp-live-probe.js', import.meta.url).href);
  const script = `
import { EventEmitter } from 'node:events';
const { probeStdioMcpServer } = await import(${liveProbesHref});
const { probeLspServerLive } = await import(${lspProbeHref});

const makeHangingChild = () => {
  const ch = new EventEmitter();
  ch.pid = 42424;
  ch.exitCode = null;
  ch.signalCode = null;
  ch.stdin = Object.assign(new EventEmitter(), { writable: true, write() { return true; }, end() {}, destroy() {} });
  ch.stdout = Object.assign(new EventEmitter(), { destroy() {} });
  ch.stderr = Object.assign(new EventEmitter(), { destroy() {} });
  ch.kill = () => {};
  ch.unref = () => { ch.unreffed = true; };
  return ch;
};

let mcpChild;
const mcpAc = new AbortController();
const mcpRes = await probeStdioMcpServer(
  { name: 'hang-mcp', command: process.execPath, args: ['-v'], scope: 'global' },
  {
    offline: false,
    configOffline: false,
    signal: mcpAc.signal,
    spawnFn: () => {
      mcpChild = makeHangingChild();
      setTimeout(() => mcpAc.abort(), 10);
      return mcpChild;
    },
  }
);

let lspChild;
const lspAc = new AbortController();
const lspRes = await probeLspServerLive(
  { serverId: 'hang-lsp', command: process.execPath, args: ['-v'] },
  {
    offline: false,
    configOffline: false,
    signal: lspAc.signal,
    spawnFn: () => {
      lspChild = makeHangingChild();
      setTimeout(() => lspAc.abort(), 10);
      return lspChild;
    },
  }
);

process.stdout.write(JSON.stringify({
  mcpStatus: mcpRes.status,
  mcpUnreffed: Boolean(mcpChild?.unreffed),
  lspStatus: lspRes.status,
  lspUnreffed: Boolean(lspChild?.unreffed),
}));
`;
  const childEnv = { ...process.env };
  delete childEnv.HM_OFFLINE;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: childEnv,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 15_000,
  });
  assert.equal(run.status, 0, `standalone top-level await must settle cleanly (stderr: ${run.stderr})`);
  const parsed = JSON.parse(run.stdout);
  assert.deepEqual(parsed, {
    mcpStatus: 'aborted',
    mcpUnreffed: true,
    lspStatus: 'aborted',
    lspUnreffed: true,
  });
});
