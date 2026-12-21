import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  WINDOWS_NODE_HANDOFF_SCRIPT,
  WINDOWS_NODE_HANDOFF_WORKER_SCRIPT,
  WINDOWS_NODE_LOCK_HOLDERS_SCRIPT,
  buildSideBySideManagerOptions,
  buildWindowsNodeHandoffPlan,
  detectWindowsNodeSelfLock,
  formatPowerShellExeCommand,
  formatWindowsHandoffJson,
  parseNodeLockHolders,
  queryWindowsNodeLockHolders,
  resolveHandoffPowerShell,
  resolveHandoffWinget,
  sanitizeWindowsGuidanceText,
  spawnWindowsNodeHandoff,
  summarizeNodeCommandHint,
} from '../../src/node-win-handoff.js';
import { runNodeUtilityUpdate } from '../../src/node-utility.js';
import { applyNodeUpgradeDoctorFix } from '../../src/doctor/fixers/install.js';
import { cmdUpdateNode, formatWindowsNodeCliGuidance, updateNodeFromCli } from '../../src/cli/update-node.js';
import {
  executeTuiDetachedNodeHandoff,
  maybeOpenWindowsNodeDoctorHandoff,
  maybeOpenWindowsNodeHandoff,
} from '../../src/tui/node-handoff-modal.js';
import { handleInstalledTabKeypress } from '../../src/tui/keypress/installed-tab.js';
import { buildHostUpdateMenuAction } from '../../src/tui/update-gating.js';

const CLI_BIN = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));
const WINGET_STEP = { cmd: 'winget', args: ['upgrade', '--id', 'OpenJS.NodeJS.LTS', '-e'], label: 'winget upgrade --id OpenJS.NodeJS.LTS -e' };
const PWSH_EXE = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
const WINGET_EXE = 'C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps\\winget.exe';
const URL_TRIM_LEADING = new Set(['`', '"', "'", '(', '[', '<']);
const URL_TRIM_TRAILING = new Set(['`', '"', "'", ')', ']', '>', '.', ',', ';', ':']);

function hasExactHttpsUrl(text, expectedHref) {
  const expected = new URL(expectedHref);
  for (const token of String(text || '').split(/\s+/)) {
    let start = 0;
    let end = token.length;
    while (start < end && URL_TRIM_LEADING.has(token[start])) start++;
    while (end > start && URL_TRIM_TRAILING.has(token[end - 1])) end--;
    if (start === end) continue;
    const candidate = token.slice(start, end);
    if (!candidate.includes('://')) continue;
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === 'https:' && parsed.href === expected.href) return true;
    } catch {
      // ignore non-URL tokens
    }
  }
  return false;
}

function makeWinWingetNodeRow(overrides = {}) {
  return {
    id: 'util-node',
    kind: 'utility',
    itemKind: 'utility',
    name: 'Node.js',
    installed: true,
    version: '22.11.0',
    latestVersion: '24.2.0',
    outdated: true,
    activePath: 'C:\\Program Files\\nodejs\\node.exe',
    wingetPackageId: 'OpenJS.NodeJS.LTS',
    nodeRuntime: {
      managerId: 'winget',
      managerLabel: 'WinGet',
      status: 'outdated',
      activeLts: '24.2.0',
      upgradeCommands: [WINGET_STEP.label],
    },
    updateAction: {
      ...WINGET_STEP,
      upgradeSteps: [WINGET_STEP],
      managerId: 'winget',
    },
    ...overrides,
  };
}

function makeFakeChild(pid = 4242, mode = 'spawn') {
  const child = new EventEmitter();
  child.pid = pid;
  child.unreffed = false;
  child.killed = false;
  child.unreffedBeforeExit = false;
  child.unref = () => {
    child.unreffed = true;
  };
  child.kill = () => {
    child.killed = true;
  };
  queueMicrotask(() => {
    if (mode === 'spawn') {
      child.emit('spawn');
      child.unreffedBeforeExit = child.unreffed;
      child.emit('exit', 0, null);
    } else if (mode === 'bootstrap-fail') {
      child.emit('spawn');
      child.emit('exit', 1, null);
    } else if (mode === 'hang') {
      child.emit('spawn');
    } else {
      child.emit('error', new Error('spawn ENOENT'));
    }
  });
  return child;
}

// ---------------------------------------------------------------------------
// 1. Self-lock detection
// ---------------------------------------------------------------------------

test('#1060: detectWindowsNodeSelfLock triggers for Windows in-place winget/choco/official owning process.execPath', () => {
  const row = makeWinWingetNodeRow();
  const winSelf = detectWindowsNodeSelfLock(row, {
    platform: 'win32',
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    realpathSync: null,
  });
  assert.equal(winSelf.selfLocked, true);
  assert.equal(winSelf.canHandoff, true);
  assert.equal(winSelf.reason, 'win-inplace-self-lock');
  assert.deepEqual(winSelf.upgradeStep, WINGET_STEP);

  // Extended path prefix + forward slashes + mixed casing match same directory.
  const winExtended = detectWindowsNodeSelfLock(row, {
    platform: 'win32',
    execPath: '\\\\?\\c:/program files/NODEJS/node.exe',
    realpathSync: null,
  });
  assert.equal(winExtended.selfLocked, true);
  assert.equal(winExtended.canHandoff, true);

  // NTFS junction resolving into Program Files\nodejs also triggers self-lock.
  const winJunction = detectWindowsNodeSelfLock(row, {
    platform: 'win32',
    execPath: 'C:\\tools\\node-link\\node.exe',
    realpathSync: (p) => (p.toLowerCase().includes('node-link') ? 'C:\\Program Files\\nodejs\\node.exe' : p),
  });
  assert.equal(winJunction.selfLocked, true);

  // choco and official MSI detect self-lock with manual guidance (canHandoff: false).
  for (const mgr of ['choco', 'official']) {
    const manualRow = makeWinWingetNodeRow({
      wingetPackageId: null,
      packageName: mgr === 'choco' ? 'nodejs' : null,
      nodeRuntime: { managerId: mgr, managerLabel: mgr, activeLts: '24.2.0', upgradeCommands: [] },
      updateAction: null,
    });
    const res = detectWindowsNodeSelfLock(manualRow, {
      platform: 'win32',
      execPath: 'C:\\Program Files\\nodejs\\node.exe',
      realpathSync: null,
    });
    assert.equal(res.selfLocked, true, `${mgr} should detect self-lock`);
    assert.equal(res.canHandoff, false, `${mgr} should not auto-handoff`);
    assert.equal(res.reason, 'win-inplace-self-lock-manual');
  }
});

test('#1060: detectWindowsNodeSelfLock leaves non-Windows, side-by-side managers, and different install dirs unaffected', () => {
  const row = makeWinWingetNodeRow();
  for (const platform of ['darwin', 'linux']) {
    const res = detectWindowsNodeSelfLock(row, {
      platform,
      execPath: '/usr/local/bin/node',
      realpathSync: null,
    });
    assert.equal(res.selfLocked, false);
    assert.equal(res.reason, 'non-windows');
  }

  // Different install directory on Windows (e.g. hm running from Volta or nested tools dir under nodejs).
  for (const otherExec of [
    'C:\\Users\\dev\\.volta\\tools\\image\\node\\22.11.0\\node.exe',
    'C:\\Program Files\\nodejs\\tools\\nested\\node.exe',
  ]) {
    const diffDir = detectWindowsNodeSelfLock(row, {
      platform: 'win32',
      execPath: otherExec,
      realpathSync: null,
    });
    assert.equal(diffDir.selfLocked, false);
    assert.equal(diffDir.reason, 'different-install-dir');
  }

  // Side-by-side managers and scoop are never self-locked.
  for (const managerId of ['fnm', 'volta', 'mise', 'nvm-windows', 'scoop']) {
    const sbsRow = makeWinWingetNodeRow({
      activePath: `C:\\Users\\dev\\.${managerId}\\node\\22.11.0\\node.exe`,
      nodeRuntime: { managerId, managerLabel: managerId, activeLts: '24.2.0', upgradeCommands: [] },
    });
    const res = detectWindowsNodeSelfLock(sbsRow, {
      platform: 'win32',
      execPath: `C:\\Users\\dev\\.${managerId}\\node\\22.11.0\\node.exe`,
      realpathSync: null,
    });
    assert.equal(res.selfLocked, false, `${managerId} must remain unaffected`);
    assert.equal(res.reason, 'not-in-place-manager');
  }

  // UNC and drive-root paths fail closed.
  const unc = detectWindowsNodeSelfLock(
    makeWinWingetNodeRow({ activePath: '\\\\server\\share\\nodejs\\node.exe' }),
    { platform: 'win32', execPath: '\\\\server\\share\\nodejs\\node.exe', realpathSync: null }
  );
  assert.equal(unc.selfLocked, false);
});

// ---------------------------------------------------------------------------
// 2. Inline execution guard (winget upgrade never executes inline on self-lock)
// ---------------------------------------------------------------------------

test('#1060: runNodeUtilityUpdate and applyNodeUpgradeDoctorFix refuse inline winget upgrade on Windows self-lock', async () => {
  const row = makeWinWingetNodeRow();
  let inlineCalls = 0;
  const lines = [];
  const res = await runNodeUtilityUpdate(
    row,
    (line, isErr) => lines.push({ line, isErr }),
    {
      platform: 'win32',
      execPath: 'C:\\Program Files\\nodejs\\node.exe',
      realpathSync: null,
      env: {},
      runCommand: async () => {
        inlineCalls++;
        return { ok: true };
      },
    }
  );
  assert.equal(inlineCalls, 0, 'winget upgrade must never execute inline while hm locks node.exe');
  assert.equal(res.ok, false);
  assert.equal(res.selfLocked, true);
  assert.equal(res.handoffRequired, true);
  assert.match(lines.map((l) => l.line).join('\n'), /hm update-node/);

  const docRes = await applyNodeUpgradeDoctorFix(
    {
      kind: 'node-outdated',
      managerId: 'winget',
      upgradeSteps: [WINGET_STEP],
      item: { nodeRuntime: { execPath: 'C:\\Program Files\\nodejs\\node.exe', manager: { id: 'winget', packageName: 'OpenJS.NodeJS.LTS' } } },
    },
    {
      platform: 'win32',
      execPath: 'C:\\Program Files\\nodejs\\node.exe',
      realpathSync: null,
      env: {},
      runCommand: async () => {
        inlineCalls++;
        return { ok: true };
      },
    }
  );
  assert.equal(inlineCalls, 0);
  assert.equal(docRes.ok, false);
  assert.equal(docRes.selfLocked, true);
});

// ---------------------------------------------------------------------------
// 3. Pre-flight lock-holder parser & probe (0, 1, multiple, redaction)
// ---------------------------------------------------------------------------

test('#1060: parseNodeLockHolders handles zero, single (PowerShell scalar object), and multiple lock holders', () => {
  const targetDir = 'c:/program files/nodejs';
  const baseOpts = { targetInstallDir: targetDir, targetInstallDirDisplay: 'C:\\Program Files\\nodejs', currentPid: 1000, realpathSync: null };

  // Zero lock holders: empty, null, or only current PID.
  for (const raw of ['', 'null', '[]', JSON.stringify([{ pid: 1000, executablePath: 'C:\\Program Files\\nodejs\\node.exe', commandLine: 'node hm.js' }])]) {
    const res = parseNodeLockHolders(raw, baseOpts);
    assert.equal(res.available, true);
    assert.deepEqual(res.lockHolders, []);
    assert.equal(res.warning, null);
  }

  // Single lock holder emitted by PowerShell ConvertTo-Json as a single JSON object (not array).
  const fakePat = ['ghp', '1234567890abcdef1234567890abcdef1234'].join('_');
  const singleRaw = JSON.stringify({
    pid: 2048,
    parentPid: 900,
    parentName: 'Code',
    executablePath: 'C:\\Program Files\\nodejs\\node.exe',
    commandLine: `"C:\\Program Files\\nodejs\\node.exe" C:\\Users\\alice\\mcp\\server.js --token=${fakePat}`,
  });
  const single = parseNodeLockHolders(singleRaw, baseOpts);
  assert.equal(single.available, true);
  assert.equal(single.lockHolders.length, 1);
  assert.equal(single.lockHolders[0].pid, 2048);
  assert.match(single.lockHolders[0].hint, /MCP server/i);
  assert.match(single.lockHolders[0].hint, /server\.js/);
  assert.match(single.lockHolders[0].hint, /IDE: Code/);
  assert.doesNotMatch(single.lockHolders[0].hint, new RegExp(fakePat));
  assert.match(single.warning, /Found 1 other node\.exe process/);

  // Multiple lock holders: excludes currentPid and excludes node.exe from other install dirs; sorted by PID.
  const multiRaw = JSON.stringify([
    { pid: 1000, parentPid: 500, parentName: 'pwsh', executablePath: 'C:\\Program Files\\nodejs\\node.exe', commandLine: 'node hm.js' },
    { pid: 5500, parentPid: 400, parentName: 'pwsh', executablePath: 'C:\\Program Files\\nodejs\\node.exe', commandLine: 'node C:\\tools\\claude\\cli.mjs' },
    { pid: 3200, parentPid: 300, parentName: 'Cursor', executablePath: 'C:\\Program Files\\nodejs\\node.exe', commandLine: 'node mcp-server.js' },
    { pid: 3200, parentPid: 300, parentName: 'Cursor', executablePath: 'C:\\Program Files\\nodejs\\node.exe', commandLine: 'node mcp-server.js' },
    { pid: 7777, parentPid: 200, parentName: 'wt', executablePath: 'C:\\Users\\dev\\.volta\\tools\\image\\node\\22.11.0\\node.exe', commandLine: 'node other.js' },
  ]);
  const multi = parseNodeLockHolders(multiRaw, baseOpts);
  assert.equal(multi.available, true);
  assert.deepEqual(multi.lockHolders.map((p) => p.pid), [3200, 5500]);
  assert.match(multi.lockHolders[0].hint, /IDE: Cursor/);
  assert.match(multi.lockHolders[1].hint, /claude/);
  assert.match(multi.warning, /Found 2 other node\.exe processes/);

  // Invalid JSON fails gracefully.
  const bad = parseNodeLockHolders('{not-json', baseOpts);
  assert.equal(bad.available, false);
  assert.deepEqual(bad.lockHolders, []);
  assert.ok(bad.error);

  // Elevated node.exe with inaccessible ExecutablePath marks check incomplete instead of all-clear.
  const elevatedRaw = JSON.stringify([
    { pid: 1000, executablePath: 'C:\\Program Files\\nodejs\\node.exe', commandLine: 'node hm.js' },
    { pid: 6123, executablePath: '', commandLine: '' },
  ]);
  const incomplete = parseNodeLockHolders(elevatedRaw, baseOpts);
  assert.equal(incomplete.available, true);
  assert.equal(incomplete.incomplete, true);
  assert.equal(incomplete.uninspectedCount, 1);
  assert.deepEqual(incomplete.lockHolders, []);
  assert.match(incomplete.warning, /incomplete/i);
});

test('#1060: summarizeNodeCommandHint redacts credentials and queryWindowsNodeLockHolders uses shell: false', async () => {
  const fakeKey = ['sk', 'proj', 'secretsecretsecretsecret1234567890'].join('-');
  const hint = summarizeNodeCommandHint(
    `node C:\\app\\worker.js --api-key ${fakeKey}`,
    'pwsh'
  );
  assert.doesNotMatch(hint, new RegExp(fakeKey));
  assert.match(hint, /worker\.js/);
  assert.match(hint, /parent: pwsh/);

  // Non-Windows skips spawning completely.
  let called = 0;
  const nonWin = await queryWindowsNodeLockHolders('c:/program files/nodejs', {
    platform: 'darwin',
    execFileFn: () => {
      called++;
    },
  });
  assert.equal(called, 0);
  assert.equal(nonWin.available, false);

  // Windows executes static script with shell: false; CIM query fails non-zero on error.
  let seenCall = null;
  const winRes = await queryWindowsNodeLockHolders('c:/program files/nodejs', {
    platform: 'win32',
    currentPid: 1000,
    powershellBin: PWSH_EXE,
    env: { PSModulePath: 'C:\\evil\\modules', psmodulepath: 'C:\\evil2\\modules' },
    realpathSync: null,
    execFileFn: (cmd, args, opts, cb) => {
      seenCall = { cmd, args, opts };
      cb(null, JSON.stringify([{ pid: 3333, parentPid: 1, parentName: 'Code', executablePath: 'C:\\Program Files\\nodejs\\node.exe', commandLine: 'node index.js' }]));
    },
  });
  assert.equal(seenCall.cmd, PWSH_EXE);
  assert.equal(seenCall.opts.shell, false);
  assert.equal(seenCall.opts.env.psmodulepath, undefined, 'lowercase PSModulePath must be scrubbed');
  const probeModDirs = String(seenCall.opts.env.PSModulePath || '').split(';').filter(Boolean);
  assert.ok(probeModDirs.includes('C:\\Program Files\\PowerShell\\7\\Modules'));
  assert.ok(!probeModDirs.some((d) => /evil/i.test(d)));
  assert.deepEqual(seenCall.args, ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_NODE_LOCK_HOLDERS_SCRIPT]);
  assert.match(WINDOWS_NODE_LOCK_HOLDERS_SCRIPT, /UTF8Encoding/);
  assert.match(WINDOWS_NODE_LOCK_HOLDERS_SCRIPT, /-ErrorAction Stop/);
  assert.equal(winRes.available, true);
  assert.equal(winRes.lockHolders.length, 1);
  assert.equal(winRes.lockHolders[0].pid, 3333);
});

// ---------------------------------------------------------------------------
// 4. Detached PowerShell handoff planner & spawner + zero shell injection
// ---------------------------------------------------------------------------

test('#1060: buildWindowsNodeHandoffPlan and spawnWindowsNodeHandoff enforce strict argv, trusted winget.exe, shell: false, supervised launch, unref()', async () => {
  const row = makeWinWingetNodeRow();
  const plan = buildWindowsNodeHandoffPlan(row, {
    platform: 'win32',
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    parentPid: 9876,
    relaunch: true,
    cwd: 'C:\\Users\\dev\\my-project',
    powershellBin: PWSH_EXE,
    wingetBin: WINGET_EXE,
    realpathSync: null,
  });

  assert.equal(plan.needed, true);
  assert.equal(plan.canHandoff, true);
  assert.equal(plan.mode, 'detached-powershell');
  assert.equal(plan.command, PWSH_EXE);
  assert.equal(plan.wingetExe, WINGET_EXE);
  assert.deepEqual(plan.args, ['-NoProfile', '-NoLogo', '-NonInteractive', '-Command', WINDOWS_NODE_HANDOFF_SCRIPT]);
  assert.equal(plan.handoffEnv.HM_HANDOFF_PARENT_PID, '9876');
  assert.equal(plan.handoffEnv.HM_HANDOFF_PS_EXE, PWSH_EXE);
  assert.equal(plan.handoffEnv.HM_HANDOFF_CMD, 'winget');
  assert.equal(plan.handoffEnv.HM_HANDOFF_WINGET_EXE, WINGET_EXE);
  assert.deepEqual(JSON.parse(plan.handoffEnv.HM_HANDOFF_ARGS_JSON), ['upgrade', '--id', 'OpenJS.NodeJS.LTS', '-e']);
  assert.equal(plan.handoffEnv.HM_HANDOFF_RELAUNCH, '1');
  assert.equal(plan.handoffEnv.HM_HANDOFF_RELAUNCH_CWD, 'C:\\Users\\dev\\my-project');

  // Bootstrap launches an interactive PowerShell console window via Start-Process -File -PassThru
  // so WinGet prompts/output and relaunched hm TUI have unredirected CONIN$/CONOUT$ handles.
  assert.match(WINDOWS_NODE_HANDOFF_SCRIPT, /Start-Process -FilePath \$psExe .*'-ExecutionPolicy', 'RemoteSigned', '-File'.*-WindowStyle Normal -PassThru/);
  assert.doesNotMatch(WINDOWS_NODE_HANDOFF_SCRIPT, /-EncodedCommand/);
  assert.ok(WINDOWS_NODE_HANDOFF_SCRIPT.length < 2048);
  // Worker waits for parent PID, aborts if still alive, verifies parent-acknowledged gate token,
  // runs resolved winget.exe via splatting, refreshes PATH, restores HM_HANDOFF_RELAUNCH_CWD,
  // and relaunches hm via absolute upgraded node.exe + hm entry script (zero CWD node resolution).
  assert.match(WINDOWS_NODE_HANDOFF_WORKER_SCRIPT, /Wait-Process -Id \$parentPid/);
  assert.match(WINDOWS_NODE_HANDOFF_WORKER_SCRIPT, /Get-Process -Id \$parentPid/);
  assert.match(WINDOWS_NODE_HANDOFF_WORKER_SCRIPT, /HM_HANDOFF_GATE_FILE/);
  assert.match(WINDOWS_NODE_HANDOFF_WORKER_SCRIPT, /& \$wingetExe @argList/);
  assert.match(WINDOWS_NODE_HANDOFF_WORKER_SCRIPT, /GetEnvironmentVariable\('Path', 'Machine'\)/);
  assert.match(WINDOWS_NODE_HANDOFF_WORKER_SCRIPT, /Set-Location -LiteralPath \$env:HM_HANDOFF_RELAUNCH_CWD/);
  assert.match(WINDOWS_NODE_HANDOFF_WORKER_SCRIPT, /& \$nodeExe \$hmEntry/);
  assert.doesNotMatch(WINDOWS_NODE_HANDOFF_WORKER_SCRIPT, /hm\.cmd/);

  // Dry run never spawns.
  let spawnCalls = 0;
  const dryRes = await spawnWindowsNodeHandoff(plan, {
    dryRun: true,
    spawnFn: () => {
      spawnCalls++;
      return makeFakeChild();
    },
  });
  assert.equal(spawnCalls, 0);
  assert.equal(dryRes.ok, true);
  assert.equal(dryRes.dryRun, true);
  assert.equal(dryRes.handedOff, false);

  // Live spawn verifies supervised bootstrap, shell: false, env vars, worker.pid reporting, and unref() after exit 0.
  let captured = null;
  let spawnedChild = null;
  const liveRes = await spawnWindowsNodeHandoff(plan, {
    env: { SystemRoot: 'C:\\Windows' },
    spawnFn: (cmd, args, opts) => {
      captured = { cmd, args, opts };
      const pidFile = path.join(path.dirname(opts.env.HM_HANDOFF_GATE_FILE), 'worker.pid');
      fs.writeFileSync(pidFile, '7788\n');
      spawnedChild = makeFakeChild(5544, 'spawn');
      return spawnedChild;
    },
  });
  assert.equal(liveRes.ok, true);
  assert.equal(liveRes.handedOff, true);
  assert.equal(liveRes.pid, 7788, 'must report worker.pid rather than exited bootstrapper PID');
  assert.equal(captured.cmd, PWSH_EXE);
  assert.deepEqual(captured.args, ['-NoProfile', '-NoLogo', '-NonInteractive', '-Command', WINDOWS_NODE_HANDOFF_SCRIPT]);
  assert.equal(captured.opts.detached, false);
  assert.equal(captured.opts.windowsHide, true);
  assert.equal(captured.opts.shell, false);
  assert.deepEqual(captured.opts.stdio, ['ignore', 'ignore', 'pipe']);
  assert.equal(captured.opts.env.HM_HANDOFF_PARENT_PID, '9876');
  assert.equal(captured.opts.env.HM_HANDOFF_WINGET_EXE, WINGET_EXE);
  assert.equal(captured.opts.env.HM_HANDOFF_NODE_EXE, 'C:\\Program Files\\nodejs\\node.exe');
  assert.equal(captured.opts.env.HM_HANDOFF_RELAUNCH, '1');
  assert.equal(spawnedChild.unreffedBeforeExit, false, 'child must stay referenced until bootstrapper exits');
  assert.equal(spawnedChild.unreffed, true, 'child must be unreffed once bootstrapper confirms startup');
  // Gate file is armed with matching token after bootstrap exit 0.
  const gateFile = captured.opts.env.HM_HANDOFF_GATE_FILE;
  const worker = path.join(path.dirname(gateFile), 'worker.ps1');
  assert.equal(fs.readFileSync(worker, 'utf8'), WINDOWS_NODE_HANDOFF_WORKER_SCRIPT);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.dirname(gateFile)).mode & 0o777, 0o700);
    assert.equal(fs.statSync(worker).mode & 0o777, 0o600);
    assert.equal(fs.statSync(gateFile).mode & 0o777, 0o600);
  }
  assert.equal(fs.readFileSync(gateFile, 'utf8').trim(), captured.opts.env.HM_HANDOFF_GATE_TOKEN);
  fs.rmSync(path.dirname(gateFile), { recursive: true, force: true });

  // Inherited HM_HANDOFF_* env vars (any casing) are stripped so unapproved relaunch paths cannot leak in.
  let scrubbedEnv = null;
  const noEntryPlan = buildWindowsNodeHandoffPlan(row, {
    platform: 'win32',
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    parentPid: 9876,
    relaunch: true,
    hmEntryScript: '\\\\evil\\share\\hm.js',
    powershellBin: PWSH_EXE,
    wingetBin: WINGET_EXE,
    realpathSync: null,
  });
  assert.equal(noEntryPlan.hmEntryScript, null);
  const scrubRes = await spawnWindowsNodeHandoff(noEntryPlan, {
    env: { SystemRoot: 'C:\\Windows', hm_handoff_hm_entry: 'C:\\evil\\inject.js', HM_HANDOFF_RELAUNCH_CWD: 'C:\\evil' },
    spawnFn: (_cmd, _args, opts) => {
      scrubbedEnv = opts.env;
      fs.writeFileSync(path.join(path.dirname(scrubbedEnv.HM_HANDOFF_GATE_FILE), 'worker.pid'), '7789');
      return makeFakeChild(6700, 'spawn');
    },
  });
  assert.equal(scrubRes.ok, true);
  assert.equal(scrubbedEnv.hm_handoff_hm_entry, undefined);
  assert.equal(scrubbedEnv.HM_HANDOFF_HM_ENTRY, undefined);
  const handoffModDirs = String(scrubbedEnv.PSModulePath || '').split(';').filter(Boolean);
  assert.ok(handoffModDirs.includes('C:\\Program Files\\PowerShell\\7\\Modules'));
  assert.ok(!handoffModDirs.some((d) => /evil/i.test(d)));
  fs.rmSync(path.dirname(scrubbedEnv.HM_HANDOFF_GATE_FILE), { recursive: true, force: true });

  // WindowsApps App Execution Alias for winget.exe resolves via lstatSync even when statSync fails.
  const aliasPath = 'C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps\\winget.exe';
  const resolvedAlias = resolveHandoffWinget({
    env: { LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local', PATH: '' },
    cwd: 'C:\\Users\\dev\\project',
    fs: {
      statSync: () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); },
      lstatSync: (p) => {
        if (p.toLowerCase() === aliasPath.toLowerCase()) return { isDirectory: () => false };
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
    },
  });
  assert.equal(resolvedAlias, aliasPath);

  // Authoritative fallback refuses spoofed SystemRoot env var when kernel SystemRoot cannot be resolved.
  const spoofedPs = resolveHandoffPowerShell({
    env: { SystemRoot: 'C:\\Users\\attacker\\Windows', windir: 'C:\\Users\\attacker\\Windows', PATH: '' },
    fs: {
      realpathSync: () => { throw new Error('ENOENT'); },
      statSync: () => ({ isFile: () => true }),
    },
  });
  assert.equal(spoofedPs, null, 'must never fall back to spoofed SystemRoot env var');

  // Sandbox session (HM_SANDBOX_ROOT) refuses both lock probe and detached handoff without spawning.
  let sandboxSpawns = 0;
  const sandboxLock = await queryWindowsNodeLockHolders('c:/program files/nodejs', {
    platform: 'win32',
    powershellBin: PWSH_EXE,
    env: { HM_SANDBOX_ROOT: '/tmp/sandbox' },
    execFileFn: () => { sandboxSpawns++; },
  });
  assert.equal(sandboxLock.available, false);
  const sandboxSpawn = await spawnWindowsNodeHandoff(plan, {
    env: { HM_SANDBOX_ROOT: '/tmp/sandbox' },
    spawnFn: () => { sandboxSpawns++; return makeFakeChild(); },
  });
  assert.equal(sandboxSpawn.ok, false);
  assert.equal(sandboxSpawns, 0);

  // Mid-bootstrap AbortSignal stops bootstrapper, cleans up gate, and never arms gate even if exit fires after.
  const abortCtrl = new AbortController();
  let abortedChild = null;
  let abortedGateFile = null;
  const abortRes = await spawnWindowsNodeHandoff(plan, {
    signal: abortCtrl.signal,
    spawnFn: (_cmd, _args, opts) => {
      abortedGateFile = opts.env.HM_HANDOFF_GATE_FILE;
      abortedChild = makeFakeChild(6699, 'hang');
      queueMicrotask(() => {
        abortCtrl.abort(new Error('SIGINT'));
        abortedChild.emit('exit', 0, null);
      });
      return abortedChild;
    },
  });
  assert.equal(abortRes.ok, false);
  assert.equal(abortRes.cancelled, true);
  assert.equal(abortedChild.killed, true);
  assert.equal(fs.existsSync(path.dirname(abortedGateFile)), false);

  // Spawn error returns ok: false without throwing.
  const errRes = await spawnWindowsNodeHandoff(plan, {
    spawnFn: () => makeFakeChild(0, 'error'),
  });
  assert.equal(errRes.ok, false);
  assert.equal(errRes.handedOff, false);
  assert.match(errRes.error, /ENOENT/);

  // Non-zero bootstrap exit (e.g. Start-Process failed) cleans up gate dir and returns ok: false.
  let failGateFile = null;
  const bootFailRes = await spawnWindowsNodeHandoff(plan, {
    spawnFn: (_cmd, _args, opts) => {
      failGateFile = opts.env.HM_HANDOFF_GATE_FILE;
      return makeFakeChild(6677, 'bootstrap-fail');
    },
  });
  assert.equal(bootFailRes.ok, false);
  assert.equal(bootFailRes.handedOff, false);
  assert.match(bootFailRes.error, /exit code 1/);
  assert.equal(fs.existsSync(failGateFile), false);

  // Timeout kills stalled bootstrapper and never arms the gate file so a late worker aborts.
  let timedOutChild = null;
  let timedOutGateFile = null;
  const timeoutRes = await spawnWindowsNodeHandoff(plan, {
    bootstrapTimeoutMs: 25,
    spawnFn: (_cmd, _args, opts) => {
      timedOutGateFile = opts.env.HM_HANDOFF_GATE_FILE;
      timedOutChild = makeFakeChild(6688, 'hang');
      return timedOutChild;
    },
  });
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.handedOff, false);
  assert.match(timeoutRes.error, /Timed out/);
  assert.equal(timedOutChild.killed, true);
  assert.equal(fs.existsSync(path.dirname(timedOutGateFile)), false);
});

test('#1060: spawnWindowsNodeHandoff refuses tampered args, injected commands, invalid PIDs, and CWD-shadowed pwsh/winget', async () => {
  const row = makeWinWingetNodeRow();
  const plan = buildWindowsNodeHandoffPlan(row, {
    platform: 'win32',
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    parentPid: 1234,
    powershellBin: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    wingetBin: WINGET_EXE,
    realpathSync: null,
  });

  let calls = 0;
  const spawnFn = () => {
    calls++;
    return makeFakeChild();
  };

  // Tampered upgradeStep args (shell injection attempt).
  const injectedStep = await spawnWindowsNodeHandoff(
    { ...plan, upgradeStep: { cmd: 'winget', args: ['upgrade', '--id', 'OpenJS.NodeJS.LTS', '-e', '; calc.exe'], label: 'x' } },
    { spawnFn }
  );
  assert.equal(injectedStep.ok, false);

  // Tampered PowerShell script argument.
  const tamperedScript = await spawnWindowsNodeHandoff(
    { ...plan, args: [...plan.args.slice(0, -1), 'Start-Process calc.exe'] },
    { spawnFn }
  );
  assert.equal(tamperedScript.ok, false);

  // Invalid PID.
  const badPid = await spawnWindowsNodeHandoff({ ...plan, parentPid: -5 }, { spawnFn });
  assert.equal(badPid.ok, false);

  // Control characters in PowerShell binary path or tampered wingetExe.
  const badCmd = await spawnWindowsNodeHandoff({ ...plan, command: 'C:\\Windows\\powershell.exe\nwhoami' }, { spawnFn });
  assert.equal(badCmd.ok, false);
  const badWinget = await spawnWindowsNodeHandoff({ ...plan, wingetExe: 'C:\\evil\\not-winget.exe' }, { spawnFn });
  assert.equal(badWinget.ok, false);

  assert.equal(calls, 0, 'no tampered plan may ever spawn');

  // CWD-shadowed pwsh falls back to trusted Windows PowerShell 5.1.
  const resolved = resolveHandoffPowerShell({
    resolveWindowsCommand: () => ({ path: 'C:\\repo\\pwsh.exe', blockedCwdShadow: true, isBatch: false }),
    resolveWindowsPowerShellExe: () => 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  });
  assert.equal(resolved, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');

  // CWD-shadowed winget is rejected (returns null and disables auto-handoff).
  const blockedWinget = resolveHandoffWinget({
    resolveWindowsCommand: () => ({ path: 'C:\\repo\\winget.exe', blockedCwdShadow: true, isBatch: false }),
  });
  assert.equal(blockedWinget, null);
  const blockedPlan = buildWindowsNodeHandoffPlan(row, {
    platform: 'win32',
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    parentPid: 1234,
    powershellBin: PWSH_EXE,
    resolveWindowsCommand: () => ({ path: 'C:\\repo\\winget.exe', blockedCwdShadow: true, isBatch: false }),
    realpathSync: null,
  });
  assert.equal(blockedPlan.canHandoff, false);
  assert.match(blockedPlan.error, /winget\.exe/);
});

// ---------------------------------------------------------------------------
// 5. Side-by-side version manager options (fnm / Volta / mise)
// ---------------------------------------------------------------------------

test('#1060: buildSideBySideManagerOptions offers fnm, Volta, and mise with accurate winget/choco uninstall guidance', () => {
  const opts = buildSideBySideManagerOptions({ managerId: 'winget', wingetPackageId: 'OpenJS.NodeJS.LTS' });
  assert.match(opts.summary, /avoiding Windows MSI file locks/i);
  assert.match(opts.noStackingNote, /Do not stack two Node\.js managers/i);
  assert.deepEqual(opts.managers.map((m) => m.id), ['fnm', 'volta', 'mise']);
  for (const mgr of opts.managers) {
    assert.ok(mgr.setupCommands.some((c) => c.includes('winget uninstall --id OpenJS.NodeJS.LTS -e')));
  }
  assert.ok(opts.managers.find((m) => m.id === 'volta').setupCommands.includes('volta install harness-mgr'));
  // fnm activates in the current shell and verifies node/npm (PowerShell 5.1 safe, no `&&`) before uninstalling old MSI.
  const fnmCmds = opts.managers.find((m) => m.id === 'fnm').setupCommands;
  const useIdx = fnmCmds.indexOf('fnm use lts-latest');
  const uninstIdx = fnmCmds.findIndex((c) => c.startsWith('winget uninstall'));
  assert.ok(useIdx >= 0 && uninstIdx > useIdx, 'fnm must activate LTS before uninstalling old MSI');
  for (const mgr of opts.managers) {
    assert.ok(mgr.setupCommands.every((c) => !c.includes('&&')), `${mgr.id} commands must work in Windows PowerShell 5.1`);
  }

  // Chocolatey uses the detected package (`nodejs` vs `nodejs-lts`), or manual guidance if unknown.
  const chocoCurrent = buildSideBySideManagerOptions({ managerId: 'choco', packageName: 'nodejs' });
  assert.equal(chocoCurrent.uninstallOldCommand, 'choco uninstall nodejs -y');
  const chocoLts = buildSideBySideManagerOptions({ managerId: 'choco', packageName: 'nodejs-lts' });
  assert.equal(chocoLts.uninstallOldCommand, 'choco uninstall nodejs-lts -y');
  const chocoUnknown = buildSideBySideManagerOptions({ managerId: 'choco', packageName: null });
  assert.match(chocoUnknown.uninstallOldCommand, /choco list nodejs/);

  const withExisting = buildSideBySideManagerOptions({ managerId: 'winget', existingVersionManager: 'fnm' });
  assert.match(withExisting.stackingWarning, /fnm is already detected/);
});

// ---------------------------------------------------------------------------
// 6. CLI flows (`hm update-node` / `updateNodeFromCli` / `cmdUpdateNode`)
// ---------------------------------------------------------------------------

test('#1060: updateNodeFromCli emits structured handoff metadata in --dry-run/--check/--json without spawning', async () => {
  const row = makeWinWingetNodeRow();
  const lockHolders = [
    { pid: 4444, parentPid: 100, parentName: 'Code', executablePath: 'C:\\Program Files\\nodejs\\node.exe', hint: 'MCP server · IDE: Code' },
  ];
  let spawnCalls = 0;

  for (const flagList of [['--dry-run', '--json'], ['--check', '--json'], ['--json']]) {
    const out = [];
    let activitySkipped = false;
    await updateNodeFromCli(
      {
        flags: new Set(flagList),
        jsonMode: true,
        signal: null,
        activity: { skip: () => { activitySkipped = true; } },
      },
      {
        platform: 'win32',
        execPath: 'C:\\Program Files\\nodejs\\node.exe',
        parentPid: 1111,
        powershellBin: PWSH_EXE,
        wingetBin: WINGET_EXE,
        realpathSync: null,
        getInstalledUtilitiesAsync: async () => [{ ...row }],
        checkUtilityLatestVersions: async () => {},
        queryWindowsNodeLockHolders: async () => ({
          available: true,
          lockHolders,
          warning: 'Found 1 other node.exe process running from C:\\Program Files\\nodejs.',
          error: null,
        }),
        spawnWindowsNodeHandoff: async () => {
          spawnCalls++;
          return { ok: true, handedOff: true, pid: 9999 };
        },
        log: (line) => out.push(line),
        logErr: (line) => out.push(line),
      }
    );
    assert.equal(activitySkipped, true, `${flagList.join(' ')} must skip activity mutation logging`);
    assert.equal(out.length, 1);
    const payload = JSON.parse(out[0]);
    assert.equal(payload.ok, true);
    assert.equal(payload.handedOff, false);
    assert.equal(payload.windowsHandoff.selfLocked, true);
    assert.equal(payload.windowsHandoff.canHandoff, true);
    assert.equal(payload.windowsHandoff.mode, 'detached-powershell');
    assert.equal(payload.windowsHandoff.wingetExe, WINGET_EXE);
    assert.deepEqual(payload.windowsHandoff.upgradeArgv, ['winget', 'upgrade', '--id', 'OpenJS.NodeJS.LTS', '-e']);
    assert.equal(payload.windowsHandoff.lockHolders.length, 1);
    assert.equal(payload.windowsHandoff.lockHolders[0].pid, 4444);
    assert.deepEqual(payload.windowsHandoff.sideBySideManagers.map((m) => m.id), ['fnm', 'volta', 'mise']);
    assert.match(payload.windowsHandoff.sideBySideSummary, /MSI file locks/i);
  }
  assert.equal(spawnCalls, 0, '--dry-run, --check, and --json must never spawn a detached helper');
});

test('#1060: updateNodeFromCli handles Option 1, Option 2, EOF cancellation, and SIGINT abort before spawn', async () => {
  const row = makeWinWingetNodeRow();
  const baseDeps = {
    copyToClipboardAsync: async () => true,
    platform: 'win32',
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    parentPid: 2222,
    powershellBin: PWSH_EXE,
    wingetBin: WINGET_EXE,
    realpathSync: null,
    getInstalledUtilitiesAsync: async () => [{ ...row }],
    checkUtilityLatestVersions: async () => {},
    queryWindowsNodeLockHolders: async () => ({ available: true, lockHolders: [], warning: null, error: null }),
    canPromptInteractively: () => true,
  };

  // Option 2: prints side-by-side manager migration guide without spawning.
  let spawned = 0;
  const opt2Lines = [];
  await updateNodeFromCli(
    { flags: new Set([]), jsonMode: false, signal: null },
    {
      ...baseDeps,
      promptLine: async () => '2',
      spawnWindowsNodeHandoff: async () => {
        spawned++;
        return { ok: true, handedOff: true, pid: 7000 };
      },
      log: (l) => opt2Lines.push(l),
      logErr: (l) => opt2Lines.push(l),
    }
  );
  assert.equal(spawned, 0);
  const opt2Text = opt2Lines.join('\n');
  assert.match(opt2Text, /fnm/);
  assert.match(opt2Text, /Volta/);
  assert.match(opt2Text, /mise/);
  assert.match(opt2Text, /avoiding Windows MSI file locks/i);

  // Option 1 with --relaunch: spawns detached helper with relaunch: true.
  let seenPlan = null;
  const opt1Lines = [];
  await updateNodeFromCli(
    { flags: new Set(['--relaunch']), jsonMode: false, signal: null },
    {
      ...baseDeps,
      promptLine: async () => '1',
      spawnWindowsNodeHandoff: async (plan) => {
        seenPlan = plan;
        return { ok: true, handedOff: true, pid: 8080 };
      },
      log: (l) => opt1Lines.push(l),
      logErr: (l) => opt1Lines.push(l),
    }
  );
  assert.ok(seenPlan);
  assert.equal(seenPlan.relaunch, true);
  assert.equal(seenPlan.parentPid, 2222);
  assert.match(opt1Lines.join('\n'), /PID 8080/);
  assert.equal(process.exitCode, 0);

  // Closed stdin (EOF -> null from promptLine) cancels instead of defaulting to Option 1.
  let eofSpawned = 0;
  await updateNodeFromCli(
    { flags: new Set([]), jsonMode: false, signal: null },
    {
      ...baseDeps,
      promptLine: async () => null,
      spawnWindowsNodeHandoff: async () => {
        eofSpawned++;
        return { ok: true, handedOff: true, pid: 8081 };
      },
      log: () => {},
      logErr: () => {},
    }
  );
  assert.equal(eofSpawned, 0, 'EOF on interactive prompt must cancel rather than start upgrade');

  // Aborted signal during lock probe aborts before spawning detached upgrade even with --yes.
  const ac = new AbortController();
  let abortedSpawned = 0;
  await assert.rejects(
    updateNodeFromCli(
      { flags: new Set(['--yes']), jsonMode: false, signal: ac.signal },
      {
        ...baseDeps,
        queryWindowsNodeLockHolders: async () => {
          ac.abort(new Error('SIGINT'));
          return { available: false, lockHolders: [], warning: null, error: 'aborted' };
        },
        spawnWindowsNodeHandoff: async () => {
          abortedSpawned++;
          return { ok: true, handedOff: true, pid: 8082 };
        },
        log: () => {},
        logErr: () => {},
      }
    ),
    /SIGINT/
  );
  assert.equal(abortedSpawned, 0, 'aborted signal must never spawn detached upgrade');

  // cmdUpdateNode --check skips activity logging even on non-Windows preview.
  const checkCtx = { flags: new Set(['--check']), jsonMode: false, signal: null };
  let checkActivityFinish = null;
  await cmdUpdateNode(checkCtx, {
    platform: 'linux',
    getInstalledUtilitiesAsync: async () => {
      assert.ok(checkCtx.activity && typeof checkCtx.activity.finish === 'function');
      const origFinish = checkCtx.activity.finish;
      checkCtx.activity.finish = (...args) => {
        checkActivityFinish = origFinish.apply(checkCtx.activity, args);
        return checkActivityFinish;
      };
      return [{ ...row, activePath: '/usr/bin/node', nodeRuntime: { managerId: 'apt' } }];
    },
    checkUtilityLatestVersions: async () => {},
    log: () => {},
    logErr: () => {},
  });
  assert.equal(checkActivityFinish?.reason, 'skipped');
  assert.equal(checkActivityFinish?.written, false);

  // Self-locked Chocolatey install prints manual Chocolatey upgrade command alongside Option 2 side-by-side options.
  const chocoLines = [];
  const chocoRow = makeWinWingetNodeRow({
    wingetPackageId: null,
    packageName: 'nodejs',
    nodeRuntime: {
      managerId: 'choco',
      managerLabel: 'Chocolatey',
      activeLts: '24.2.0',
      upgradeCommands: ['choco uninstall nodejs -y', 'choco install nodejs-lts -y'],
      upgradeNotes: ['Run these from an elevated (administrator) terminal.'],
    },
    updateAction: null,
    updateGuidance: 'choco uninstall nodejs -y\nchoco install nodejs-lts -y',
  });
  await updateNodeFromCli(
    { flags: new Set([]), jsonMode: false, signal: null },
    {
      ...baseDeps,
      getInstalledUtilitiesAsync: async () => [chocoRow],
      log: (l) => chocoLines.push(l),
      logErr: (l) => chocoLines.push(l),
    }
  );
  assert.equal(process.exitCode, 1);
  process.exitCode = 0;
  const chocoOut = chocoLines.join('\n');
  assert.match(chocoOut, /Exit hm first/);
  assert.match(chocoOut, /choco install nodejs-lts -y/);
  assert.match(chocoOut, /choco uninstall nodejs -y/);
  assert.match(chocoOut, /elevated \(administrator\) terminal/);

  // Non-interactive without --yes fails with CONFIRMATION_REQUIRED (exit 2) without spawning.
  let nonInteractiveSpawns = 0;
  await assert.rejects(
    updateNodeFromCli(
      { flags: new Set([]), jsonMode: false, signal: null },
      {
        ...baseDeps,
        canPromptInteractively: () => false,
        spawnWindowsNodeHandoff: async () => {
          nonInteractiveSpawns++;
          return { ok: true, handedOff: true };
        },
        log: () => {},
        logErr: () => {},
      }
    ),
    (err) => err?.code === 'CONFIRMATION_REQUIRED' && err?.exitCode === 2
  );
  // --no-input / --ci refuses launching an interactive upgrade console even with --yes.
  await assert.rejects(
    updateNodeFromCli(
      { flags: new Set(['--no-input', '--yes']), noInput: true, jsonMode: false, signal: null },
      {
        ...baseDeps,
        canPromptInteractively: () => false,
        spawnWindowsNodeHandoff: async () => {
          nonInteractiveSpawns++;
          return { ok: true, handedOff: true };
        },
        log: () => {},
        logErr: () => {},
      }
    ),
    (err) => err?.code === 'INTERACTIVE_REQUIRED' && err?.exitCode === 2
  );
  assert.equal(nonInteractiveSpawns, 0);

  // `hm update util-node --json` (non-preview target update) returns ok: false + exit 1 on Windows self-lock.
  const targetJsonOut = [];
  await updateNodeFromCli(
    { flags: new Set(['--json']), jsonMode: true, signal: null },
    {
      ...baseDeps,
      fromUpdateTarget: true,
      log: (l) => targetJsonOut.push(l),
      logErr: (l) => targetJsonOut.push(l),
    }
  );
  assert.equal(process.exitCode, 1);
  process.exitCode = 0;
  const targetPayload = JSON.parse(targetJsonOut[0]);
  assert.equal(targetPayload.ok, false);
  assert.equal(targetPayload.selfLocked, true);
  assert.equal(targetPayload.handedOff, false);

  // Up-to-date Windows MSI install reports up-to-date in --check without probing locks or printing migration commands.
  let upToDateLockQueries = 0;
  const upToDateLines = [];
  await updateNodeFromCli(
    { flags: new Set(['--check']), jsonMode: false, signal: null },
    {
      ...baseDeps,
      getInstalledUtilitiesAsync: async () => [makeWinWingetNodeRow({ version: '24.2.0', latestVersion: '24.2.0', outdated: false, updateAction: null })],
      queryWindowsNodeLockHolders: async () => {
        upToDateLockQueries++;
        return { available: true, lockHolders: [], warning: null, error: null };
      },
      log: (l) => upToDateLines.push(l),
      logErr: (l) => upToDateLines.push(l),
    }
  );
  assert.equal(upToDateLockQueries, 0);
  assert.match(upToDateLines.join('\n'), /already at or above the Active LTS/i);
});

test('#1060: CLI `hm update-node --help` is wired and documents flags', () => {
  const res = spawnSync(process.execPath, [CLI_BIN, 'update-node', '--help'], {
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1' },
    timeout: 15000,
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /hm update-node/);
  assert.match(res.stdout, /--dry-run/);
  assert.match(res.stdout, /--check/);
  assert.match(res.stdout, /--relaunch/);
  assert.match(res.stdout, /--json/);
});

// ---------------------------------------------------------------------------
// 7. TUI flow ([u], Enter action menu, Doctor Tier 2 cancel default, offline check, terminal restore)
// ---------------------------------------------------------------------------

test('#1060: TUI [u] on Windows self-locked Node.js shows detached handoff + fnm/Volta/mise choices and restores terminal before exit', async () => {
  const row = makeWinWingetNodeRow();
  const events = [];
  const state = {
    tabFilter: { installed: 'all' },
    selectedBatch: {},
    actionMenu: null,
    confirm: null,
    textModal: null,
    statusMessage: '',
  };
  const stdoutChunks = [];
  const core = {
    stdout: { write: (s) => stdoutChunks.push(s) },
    env: {},
    setNotice: () => {},
    getActiveItem: () => row,
    render: () => events.push('render'),
    runInModal: async () => {
      events.push('runInModal');
    },
    exitAltScreen: () => events.push('exitAltScreen'),
    triggerExit: (code) => events.push(`triggerExit:${code}`),
  };
  let spawnReceivedPlan = null;
  const services = {
    updateHostHarness: async () => {
      events.push('inlineUpdate');
      return { ok: true };
    },
    repairHostHarness: async () => ({ ok: true }),
    isOfflineMode: () => false,
    winNodeHandoffPlatform: 'win32',
    winNodeHandoffExecPath: 'C:\\Program Files\\nodejs\\node.exe',
    winNodeHandoffParentPid: 3456,
    winNodeHandoffPowerShellBin: PWSH_EXE,
    winNodeHandoffWingetBin: WINGET_EXE,
    winNodeHandoffRealpathSync: null,
    queryWindowsNodeLockHolders: async () => ({
      available: true,
      lockHolders: [
        { pid: 5100, parentPid: 200, parentName: 'Code', executablePath: 'C:\\Program Files\\nodejs\\node.exe', hint: 'MCP server · IDE: Code' },
      ],
      warning: 'Found 1 other node.exe process running from C:\\Program Files\\nodejs.',
      error: null,
    }),
    copyToClipboardAsync: async () => true,
    spawnWindowsNodeHandoff: async (plan) => {
      events.push('spawnHandoff');
      spawnReceivedPlan = plan;
      return { ok: true, handedOff: true, pid: 9090 };
    },
  };

  const handled = await handleInstalledTabKeypress(
    { state, services, core, actions: {} },
    'u',
    { name: 'u' }
  );
  assert.equal(handled, true);
  assert.equal(events.includes('runInModal'), false, 'must never run inline modal on Windows self-lock');
  assert.equal(events.includes('inlineUpdate'), false);
  assert.ok(state.actionMenu, 'should open choice action menu');
  assert.match(state.actionMenu.subtitle, /1 other node\.exe lock holder/);

  const labels = state.actionMenu.actions.map((a) => a.label);
  assert.ok(labels.some((l) => /detached Windows upgrade/i.test(l)));
  assert.ok(labels.some((l) => /fnm/i.test(l)));
  assert.ok(labels.some((l) => /Volta/i.test(l)));
  assert.ok(labels.some((l) => /mise/i.test(l)));
  assert.ok(labels.some((l) => /lock holders \(1\)/i.test(l)));

  // Option 2 (fnm): opens copyable textModal explaining MSI lock avoidance.
  const fnmAct = state.actionMenu.actions.find((a) => /fnm/i.test(a.label));
  fnmAct.run();
  assert.ok(state.textModal);
  const fnmText = state.textModal.lines.join('\n');
  assert.match(fnmText, /Schniz\.fnm/);
  assert.match(fnmText, /MSI file locks/i);

  // Lock holders inspector opens textModal with PID and hint.
  const lockAct = state.actionMenu.actions.find((a) => /lock holders/i.test(a.label));
  lockAct.run();
  assert.match(state.textModal.lines.join('\n'), /PID 5100/);

  // Option 1: opens confirmation dialog, then restores terminal BEFORE spawning detached helper and exiting 0.
  const detachedAct = state.actionMenu.actions.find((a) => /detached Windows upgrade/i.test(a.label));
  detachedAct.run();
  assert.ok(state.confirm);
  assert.match(state.confirm.lines.join('\n'), /PID 5100/);
  assert.match(state.confirm.lines.join('\n'), /winget upgrade --id OpenJS\.NodeJS\.LTS -e/);

  await state.confirm.onConfirm();
  const exitAltIdx = events.indexOf('exitAltScreen');
  const spawnIdx = events.indexOf('spawnHandoff');
  const exitIdx = events.indexOf('triggerExit:0');
  assert.ok(exitAltIdx >= 0 && spawnIdx > exitAltIdx && exitIdx > spawnIdx, `expected exitAltScreen -> spawnHandoff -> triggerExit:0, got ${events.join(' -> ')}`);
  assert.equal(spawnReceivedPlan.relaunch, true);
  assert.match(stdoutChunks.join(''), /PID 9090/);
});

test('#1060: TUI offline mode blocks detached handoff before exitAltScreen, and Doctor Tier 2 defaults to Cancel', async () => {
  const row = makeWinWingetNodeRow();
  const plan = buildWindowsNodeHandoffPlan(row, {
    platform: 'win32',
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    parentPid: 3456,
    relaunch: true,
    powershellBin: PWSH_EXE,
    wingetBin: WINGET_EXE,
    realpathSync: null,
  });

  // Offline mode refuses BEFORE leaving alternate screen or spawning.
  let exitedAlt = false;
  let spawned = false;
  let exitedProc = false;
  let noticeText = '';
  const offlineRes = await executeTuiDetachedNodeHandoff({
    plan,
    core: {
      env: { HM_OFFLINE: '1' },
      setNotice: (_lvl, msg) => { noticeText = msg; },
      render: () => {},
      exitAltScreen: () => { exitedAlt = true; },
      triggerExit: () => { exitedProc = true; },
    },
    services: {
      spawnWindowsNodeHandoff: async () => {
        spawned = true;
        return { ok: true, handedOff: true };
      },
    },
  });
  assert.equal(offlineRes.ok, false);
  assert.equal(offlineRes.offline, true);
  assert.equal(exitedAlt, false);
  assert.equal(spawned, false);
  assert.equal(exitedProc, false);
  assert.match(noticeText, /Offline mode/);

  // Doctor Tier 2 node-outdated handoff defaults confirmation to Cancel even with zero lock holders.
  const docState = { actionMenu: null, confirm: null };
  const docOpened = await maybeOpenWindowsNodeDoctorHandoff(
    { kind: 'node-outdated', upgradeSteps: [WINGET_STEP] },
    {
      nodeRuntime: {
        managerId: 'winget',
        execPath: 'C:\\Program Files\\nodejs\\node.exe',
        manager: { id: 'winget', packageName: 'OpenJS.NodeJS.LTS' },
      },
    },
    {
      state: docState,
      core: { env: {}, render: () => {} },
      services: {
        winNodeHandoffPlatform: 'win32',
        winNodeHandoffExecPath: 'C:\\Program Files\\nodejs\\node.exe',
        winNodeHandoffParentPid: 3456,
        winNodeHandoffPowerShellBin: PWSH_EXE,
        winNodeHandoffWingetBin: WINGET_EXE,
        winNodeHandoffRealpathSync: null,
        queryWindowsNodeLockHolders: async () => ({ available: true, lockHolders: [], warning: null, error: null }),
      },
    }
  );
  assert.equal(docOpened, true);
  docState.actionMenu.actions[0].run();
  assert.equal(docState.confirm.destructive, true);
  assert.equal(docState.confirm.selected, 1, 'Doctor Tier 2 handoff must default to Cancel');

  // Confirmed Doctor detached upgrade records pending Doctor audit entry before exiting.
  let recordedAudit = null;
  await executeTuiDetachedNodeHandoff({
    plan,
    state: { config: {} },
    doctorPlan: { kind: 'node-outdated', key: 'node:outdated', summary: 'Upgrade Node.js' },
    core: {
      stdout: { write: () => {} },
      env: {},
      exitAltScreen: () => {},
      triggerExit: () => {},
    },
    services: {
      isOfflineMode: () => false,
      copyToClipboardAsync: async () => true,
      spawnWindowsNodeHandoff: async () => ({ ok: true, handedOff: true, pid: 7788 }),
      recordDoctorFixActivity: (dp, res, o) => { recordedAudit = { dp, res, o }; },
    },
  });
  assert.ok(recordedAudit);
  assert.equal(recordedAudit.dp.kind, 'node-outdated');
  assert.equal(recordedAudit.res.status, 'pending');

  // Stale TUI lock probe is discarded if the user opens Help (`state.showHelp`) while probing.
  const helpState = { tab: 0, tabFilter: { installed: 'all' }, showHelp: false, actionMenu: null };
  await maybeOpenWindowsNodeHandoff({
    item: row,
    state: helpState,
    core: { env: {}, render: () => {}, getActiveItem: () => row },
    services: {
      winNodeHandoffPlatform: 'win32',
      winNodeHandoffExecPath: 'C:\\Program Files\\nodejs\\node.exe',
      winNodeHandoffPowerShellBin: PWSH_EXE,
      winNodeHandoffWingetBin: WINGET_EXE,
      winNodeHandoffRealpathSync: null,
      queryWindowsNodeLockHolders: async () => {
        helpState.showHelp = true; // User opened Help overlay mid-probe
        return { available: true, lockHolders: [], warning: null, error: null };
      },
    },
  });
  assert.equal(helpState.actionMenu, null, 'stale lock probe must not install actionMenu while Help overlay is open');

  // Stale TUI lock probe is discarded if the user switches tabs or moves Installed selection while probing.
  const staleState = { tab: 0, tabFilter: { installed: 'all' }, actionMenu: null };
  let activeInstalledItem = row;
  await maybeOpenWindowsNodeHandoff({
    item: row,
    state: staleState,
    core: { env: {}, render: () => {}, getActiveItem: () => activeInstalledItem },
    services: {
      winNodeHandoffPlatform: 'win32',
      winNodeHandoffExecPath: 'C:\\Program Files\\nodejs\\node.exe',
      winNodeHandoffPowerShellBin: PWSH_EXE,
      winNodeHandoffWingetBin: WINGET_EXE,
      winNodeHandoffRealpathSync: null,
      queryWindowsNodeLockHolders: async () => {
        activeInstalledItem = { id: 'claude', name: 'Claude Code' }; // User moved selection mid-probe
        return { available: true, lockHolders: [], warning: null, error: null };
      },
    },
  });
  assert.equal(staleState.actionMenu, null, 'stale lock probe must not overwrite UI after selection change');

  // Failed lock probe (available: false) also warns clearly and defaults TUI confirm to Cancel.
  const failedProbeState = { actionMenu: null, confirm: null };
  await maybeOpenWindowsNodeHandoff({
    item: row,
    state: failedProbeState,
    core: { env: {}, render: () => {} },
    services: {
      winNodeHandoffPlatform: 'win32',
      winNodeHandoffExecPath: 'C:\\Program Files\\nodejs\\node.exe',
      winNodeHandoffParentPid: 3456,
      winNodeHandoffPowerShellBin: PWSH_EXE,
      winNodeHandoffWingetBin: WINGET_EXE,
      winNodeHandoffRealpathSync: null,
      queryWindowsNodeLockHolders: async () => ({
        available: false,
        incomplete: false,
        uninspectedCount: 0,
        lockHolders: [],
        warning: null,
        error: 'CIM access denied',
      }),
    },
  });
  assert.match(failedProbeState.actionMenu.subtitle, /Could not verify/i);
  failedProbeState.actionMenu.actions[0].run();
  assert.equal(failedProbeState.confirm.selected, 1, 'failed lock probe must default to Cancel');
  assert.match(failedProbeState.confirm.lines.join('\n'), /CIM access denied/);
});

test('#1060: TUI non-Windows and Windows side-by-side managers keep inline update modal unchanged', async () => {
  const fnmRow = makeWinWingetNodeRow({
    activePath: 'C:\\Users\\dev\\.fnm\\node-versions\\v22.11.0\\installation\\node.exe',
    nodeRuntime: { managerId: 'fnm', managerLabel: 'fnm', activeLts: '24.2.0', upgradeCommands: ['fnm install --lts'] },
    updateAction: { cmd: 'fnm', args: ['install', '--lts'], label: 'fnm install --lts', managerId: 'fnm' },
  });
  let modalOpened = 0;
  const state = { tabFilter: { installed: 'all' }, selectedBatch: {}, actionMenu: null };
  const core = {
    env: {},
    setNotice: () => {},
    getActiveItem: () => fnmRow,
    render: () => {},
    runInModal: async () => {
      modalOpened++;
    },
  };
  await handleInstalledTabKeypress(
    {
      state,
      services: {
        updateHostHarness: async () => ({ ok: true }),
        repairHostHarness: async () => ({ ok: true }),
        winNodeHandoffPlatform: 'win32',
        winNodeHandoffExecPath: 'C:\\Users\\dev\\.fnm\\node-versions\\v22.11.0\\installation\\node.exe',
      },
      core,
      actions: {},
    },
    'u',
    { name: 'u' }
  );
  assert.equal(modalOpened, 1);
  assert.equal(state.actionMenu, null);

  // Enter Action Menu routes Windows self-locked Node.js through onBeforeHostUpdate.
  let intercepted = 0;
  let menuRunInModal = 0;
  const winRow = makeWinWingetNodeRow();
  const act = buildHostUpdateMenuAction({
    item: winRow,
    state,
    runInModal: async () => {
      menuRunInModal++;
    },
    updateHostHarness: async () => ({ ok: true }),
    repairHostHarness: async () => ({ ok: true }),
    onBeforeHostUpdate: async (target) => {
      const opened = await maybeOpenWindowsNodeHandoff({
        item: target,
        state,
        core,
        services: {
          winNodeHandoffPlatform: 'win32',
          winNodeHandoffExecPath: 'C:\\Program Files\\nodejs\\node.exe',
          winNodeHandoffPowerShellBin: PWSH_EXE,
          winNodeHandoffWingetBin: WINGET_EXE,
          winNodeHandoffRealpathSync: null,
          queryWindowsNodeLockHolders: async () => ({ available: true, lockHolders: [], warning: null, error: null }),
        },
      });
      if (opened) intercepted++;
      return opened;
    },
  });
  await act.run();
  assert.equal(intercepted, 1);
  assert.equal(menuRunInModal, 0);
  assert.ok(state.actionMenu);
  assert.equal(formatWindowsHandoffJson(buildWindowsNodeHandoffPlan(winRow, { platform: 'darwin' })).selfLocked, false);

  // Extended local drive paths (\\?\C:\...) are validated and preserved for MAX_PATH-safe --relaunch handoff.
  const longDir = 'a'.repeat(120) + '\\' + 'b'.repeat(120);
  const extendedEntry = `\\\\?\\C:\\Users\\dev\\${longDir}\\hm\\bin\\hm.js`;
  const extendedNode = '\\\\?\\C:\\Program Files\\nodejs\\node.exe';
  const extendedWinRow = makeWinWingetNodeRow({ activePath: extendedNode });
  const extendedPlan = buildWindowsNodeHandoffPlan(extendedWinRow, {
    platform: 'win32',
    execPath: extendedNode,
    parentPid: 43210,
    powershellBin: PWSH_EXE,
    wingetBin: WINGET_EXE,
    realpathSync: null,
    relaunch: true,
    hmEntryScript: extendedEntry,
  });
  assert.equal(extendedPlan.selfLocked, true);
  assert.equal(extendedPlan.canHandoff, true);
  assert.equal(extendedPlan.nodeExe, extendedNode);
  assert.equal(extendedPlan.hmEntryScript, extendedEntry);
  assert.equal(extendedPlan.handoffEnv?.HM_HANDOFF_NODE_EXE, extendedNode);
  assert.equal(extendedPlan.handoffEnv?.HM_HANDOFF_HM_ENTRY, extendedEntry);

  // runNodeUtilityUpdate with allowDetachedHandoff + dryRun returns dryRun preview without spawning or claiming handoff.
  const dryLogs = [];
  const dryUtilRes = await runNodeUtilityUpdate(winRow, (l) => dryLogs.push(l), {
    platform: 'win32',
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    powershellBin: PWSH_EXE,
    wingetBin: WINGET_EXE,
    realpathSync: null,
    allowDetachedHandoff: true,
    dryRun: true,
  });
  assert.equal(dryUtilRes.ok, true);
  assert.equal(dryUtilRes.dryRun, true);
  assert.equal(dryUtilRes.handedOff, false);
  assert.equal(dryLogs.some((l) => /started|handed off/i.test(l)), false);

  // TUI manual self-lock guide falls back to nodeRuntime.upgrade.commands when upgradeCommands is absent.
  const legacyUpgradeRow = makeWinWingetNodeRow({
    wingetPackageId: null,
    updateAction: null,
    nodeRuntime: {
      managerId: 'choco',
      managerLabel: 'Chocolatey',
      upgrade: {
        commands: ['choco upgrade nodejs-lts -y'],
        notes: ['Run elevated after exiting hm.'],
      },
    },
  });
  const manualState = { tab: 'installed', actionMenu: null, textModal: null };
  const manualOpened = await maybeOpenWindowsNodeHandoff({
    item: legacyUpgradeRow,
    state: manualState,
    core: { ...core, getActiveItem: () => legacyUpgradeRow },
    services: {
      winNodeHandoffPlatform: 'win32',
      winNodeHandoffExecPath: 'C:\\Program Files\\nodejs\\node.exe',
      winNodeHandoffPowerShellBin: PWSH_EXE,
      winNodeHandoffWingetBin: WINGET_EXE,
      winNodeHandoffRealpathSync: null,
      queryWindowsNodeLockHolders: async () => ({ available: true, lockHolders: [], warning: null, error: null }),
    },
  });
  assert.equal(manualOpened, true);
  manualState.actionMenu.actions[0].run();
  assert.ok(manualState.textModal);
  assert.match(manualState.textModal.lines.join('\n'), /choco upgrade nodejs-lts -y/);
  assert.match(manualState.textModal.lines.join('\n'), /Run elevated after exiting hm/);

  // TUI & CLI withhold bare `winget` commands in both Option 1 (manual) and Option 2 (side-by-side) when trusted winget.exe lookup fails.
  const shadowedWingetRow = makeWinWingetNodeRow({
    nodeRuntime: {
      managerId: 'winget',
      managerLabel: 'WinGet',
      activeLts: '24.2.0',
      upgradeCommands: [WINGET_STEP.label],
    },
    updateGuidance: WINGET_STEP.label,
  });
  const blockedWingetState = { tab: 'installed', actionMenu: null, textModal: null };
  const blockedOpened = await maybeOpenWindowsNodeHandoff({
    item: shadowedWingetRow,
    state: blockedWingetState,
    core: { ...core, getActiveItem: () => shadowedWingetRow },
    services: {
      winNodeHandoffPlatform: 'win32',
      winNodeHandoffExecPath: 'C:\\Program Files\\nodejs\\node.exe',
      winNodeHandoffPowerShellBin: PWSH_EXE,
      resolveWindowsCommand: (cmd) =>
        cmd === 'winget' ? { path: 'C:\\repo\\winget.exe', blockedCwdShadow: true, isBatch: false } : null,
      winNodeHandoffRealpathSync: null,
      queryWindowsNodeLockHolders: async () => ({ available: true, lockHolders: [], warning: null, error: null }),
    },
  });
  assert.equal(blockedOpened, true);
  blockedWingetState.actionMenu.actions[0].run();
  const blockedManualText = blockedWingetState.textModal.lines.join('\n');
  assert.match(blockedManualText, /trusted winget\.exe/i);
  assert.doesNotMatch(blockedManualText, /winget upgrade --id OpenJS\.NodeJS\.LTS/);
  // Side-by-side fnm modal also withholds bare `winget install` / `winget uninstall`, omits Windows Settings prose from setupCommands, and offers the official installer URL.
  blockedWingetState.actionMenu.actions[1].run();
  const blockedFnmText = blockedWingetState.textModal.lines.join('\n');
  assert.equal(hasExactHttpsUrl(blockedFnmText, 'https://github.com/Schniz/fnm/releases'), true);
  assert.doesNotMatch(blockedFnmText, /\bwinget\s+(?:install|uninstall)\b/i);
  // CLI guidance mirrors the same withholding across both Option 1 and Option 2.
  const blockedCliPlan = buildWindowsNodeHandoffPlan(shadowedWingetRow, {
    platform: 'win32',
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    powershellBin: PWSH_EXE,
    resolveWindowsCommand: (cmd) =>
      cmd === 'winget' ? { path: 'C:\\repo\\winget.exe', blockedCwdShadow: true, isBatch: false } : null,
    realpathSync: null,
  });
  assert.equal(blockedCliPlan.wingetTrusted, false);
  for (const mgr of blockedCliPlan.sideBySideOptions.managers) {
    assert.equal(mgr.setupCommands.some((c) => /Windows Settings/i.test(c)), false, 'prose Settings instruction must live in notes, not setupCommands');
    assert.ok(mgr.notes.some((n) => /Windows Settings/i.test(n)), 'Settings instruction must appear in notes');
  }
  const blockedCliText = formatWindowsNodeCliGuidance(
    blockedCliPlan,
    { available: true, lockHolders: [], warning: null, error: null },
    { upgradeCommands: [WINGET_STEP.label], guidance: WINGET_STEP.label }
  ).join('\n');
  assert.doesNotMatch(blockedCliText, /\bwinget\s+(?:upgrade|install|uninstall)\b/i);
  assert.equal(hasExactHttpsUrl(blockedCliText, 'https://volta.sh'), true);

  // Manual OpenJS.NodeJS Current -> LTS channel-switch plan rewrites manual & side-by-side WinGet commands to the quoted resolved winget.exe path (never bare `winget`).
  const currentChannelRow = makeWinWingetNodeRow({
    wingetPackageId: 'OpenJS.NodeJS',
    packageName: 'OpenJS.NodeJS',
    updateAction: null,
    updateGuidance: 'winget uninstall --id OpenJS.NodeJS -e && winget install --id OpenJS.NodeJS.LTS -e',
    nodeRuntime: {
      managerId: 'winget',
      managerLabel: 'WinGet',
      activeLts: '24.2.0',
      upgradeCommands: ['winget uninstall --id OpenJS.NodeJS -e', 'winget install --id OpenJS.NodeJS.LTS -e'],
    },
  });
  const currentPlan = buildWindowsNodeHandoffPlan(currentChannelRow, {
    platform: 'win32',
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    powershellBin: PWSH_EXE,
    wingetBin: WINGET_EXE,
    realpathSync: null,
  });
  assert.equal(currentPlan.canHandoff, false);
  assert.equal(currentPlan.wingetTrusted, true);
  assert.equal(currentPlan.wingetExe, WINGET_EXE);
  const quotedWinget = `& '${WINGET_EXE}'`;
  assert.ok(
    currentPlan.sideBySideOptions.managers[0].setupCommands.some((c) => c === `${quotedWinget} install --id Schniz.fnm -e`),
    'side-by-side install command must use quoted resolved winget.exe'
  );
  const currentCliText = formatWindowsNodeCliGuidance(
    currentPlan,
    { available: true, lockHolders: [], warning: null, error: null },
    { upgradeCommands: currentChannelRow.nodeRuntime.upgradeCommands }
  ).join('\n');
  assert.ok(currentCliText.includes(`${quotedWinget} uninstall --id OpenJS.NodeJS -e`));
  assert.ok(currentCliText.includes(`${quotedWinget} install --id OpenJS.NodeJS.LTS -e`));
  assert.doesNotMatch(currentCliText, /^\s*winget\s+(?:install|uninstall|upgrade)\b/im);
  const currentTuiState = { tab: 'installed', actionMenu: null, textModal: null };
  await maybeOpenWindowsNodeHandoff({
    item: currentChannelRow,
    state: currentTuiState,
    core: { ...core, getActiveItem: () => currentChannelRow },
    services: {
      winNodeHandoffPlatform: 'win32',
      winNodeHandoffExecPath: 'C:\\Program Files\\nodejs\\node.exe',
      winNodeHandoffPowerShellBin: PWSH_EXE,
      winNodeHandoffWingetBin: WINGET_EXE,
      winNodeHandoffRealpathSync: null,
      queryWindowsNodeLockHolders: async () => ({ available: true, lockHolders: [], warning: null, error: null }),
    },
  });
  currentTuiState.actionMenu.actions[0].run();
  const currentTuiText = currentTuiState.textModal.lines.join('\n');
  assert.ok(currentTuiText.includes(`${quotedWinget} uninstall --id OpenJS.NodeJS -e`));
  assert.ok(currentTuiText.includes(`${quotedWinget} install --id OpenJS.NodeJS.LTS -e`));

  // `--json` preview withholds bare WinGet commands in `guidance` when trusted WinGet lookup fails.
  const jsonBlockedLines = [];
  await updateNodeFromCli(
    { flags: new Set(['--dry-run', '--json']), jsonMode: true, signal: null },
    {
      platform: 'win32',
      execPath: 'C:\\Program Files\\nodejs\\node.exe',
      powershellBin: PWSH_EXE,
      resolveWindowsCommand: (cmd) =>
        cmd === 'winget' ? { path: 'C:\\repo\\winget.exe', blockedCwdShadow: true, isBatch: false } : null,
      realpathSync: null,
      getInstalledUtilitiesAsync: async () => [currentChannelRow],
      checkUtilityLatestVersions: async () => {},
      queryWindowsNodeLockHolders: async () => ({ available: true, lockHolders: [], warning: null, error: null }),
      log: (l) => jsonBlockedLines.push(l),
      logErr: () => {},
    }
  );
  const blockedJsonPayload = JSON.parse(jsonBlockedLines[0]);
  assert.doesNotMatch(blockedJsonPayload.guidance, /\bwinget\s+(?:install|uninstall|upgrade)\b/i);
  assert.equal(hasExactHttpsUrl(blockedJsonPayload.guidance, 'https://nodejs.org'), true);

  // Official MSI install recommending `winget upgrade` also withholds bare WinGet when trusted lookup fails and preserves https://nodejs.org fallback.
  const officialWinRow = makeWinWingetNodeRow({
    wingetPackageId: null,
    packageName: null,
    updateAction: null,
    updateGuidance: 'winget upgrade --id OpenJS.NodeJS.LTS -e',
    nodeRuntime: {
      managerId: 'official',
      managerLabel: 'Official MSI',
      activeLts: '24.2.0',
      upgradeCommands: ['winget upgrade --id OpenJS.NodeJS.LTS -e'],
    },
  });
  const officialBlockedPlan = buildWindowsNodeHandoffPlan(officialWinRow, {
    platform: 'win32',
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    powershellBin: PWSH_EXE,
    resolveWindowsCommand: (cmd) =>
      cmd === 'winget' ? { path: 'C:\\repo\\winget.exe', blockedCwdShadow: true, isBatch: false } : null,
    realpathSync: null,
  });
  const officialCliText = formatWindowsNodeCliGuidance(
    officialBlockedPlan,
    { available: true, lockHolders: [], warning: null, error: null },
    { upgradeCommands: officialWinRow.nodeRuntime.upgradeCommands, guidance: officialWinRow.updateGuidance }
  ).join('\n');
  assert.doesNotMatch(officialCliText, /\bwinget\s+(?:upgrade|install|uninstall)\b/i);
  assert.equal(hasExactHttpsUrl(officialCliText, 'https://nodejs.org'), true);

  const officialTuiState = { tab: 'installed', actionMenu: null, textModal: null };
  await maybeOpenWindowsNodeHandoff({
    item: officialWinRow,
    state: officialTuiState,
    core: { ...core, getActiveItem: () => officialWinRow },
    services: {
      winNodeHandoffPlatform: 'win32',
      winNodeHandoffExecPath: 'C:\\Program Files\\nodejs\\node.exe',
      winNodeHandoffPowerShellBin: PWSH_EXE,
      resolveWindowsCommand: (cmd) =>
        cmd === 'winget' ? { path: 'C:\\repo\\winget.exe', blockedCwdShadow: true, isBatch: false } : null,
      winNodeHandoffRealpathSync: null,
      queryWindowsNodeLockHolders: async () => ({ available: true, lockHolders: [], warning: null, error: null }),
    },
  });
  officialTuiState.actionMenu.actions[0].run();
  const officialTuiText = officialTuiState.textModal.lines.join('\n');
  assert.doesNotMatch(officialTuiText, /\bwinget\s+(?:upgrade|install|uninstall)\b/i);
  assert.equal(hasExactHttpsUrl(officialTuiText, 'https://nodejs.org'), true);

  // HM_DISABLE_HOST_DISCOVERY=1 skips WinGet/PowerShell host probes completely and falls back to official installer links.
  let probeCalled = 0;
  const disabledDiscoveryPlan = buildWindowsNodeHandoffPlan(officialWinRow, {
    platform: 'win32',
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    env: { HM_DISABLE_HOST_DISCOVERY: '1' },
    resolveWindowsCommand: () => {
      probeCalled++;
      return { path: WINGET_EXE, blockedCwdShadow: false, isBatch: false };
    },
    realpathSync: null,
  });
  assert.equal(probeCalled, 0, 'HM_DISABLE_HOST_DISCOVERY=1 must not probe host PATH/WindowsApps');
  assert.equal(disabledDiscoveryPlan.canHandoff, false);
  assert.equal(disabledDiscoveryPlan.wingetTrusted, false);
  assert.equal(disabledDiscoveryPlan.sideBySideOptions.wingetWithheld, true);
  assert.match(disabledDiscoveryPlan.sideBySideOptions.wingetWarning || '', /Host discovery is disabled/i);

  // HM_DISABLE_HOST_DISCOVERY=1 on a WinGet LTS row also omits upgradeStep from JSON metadata so no bare command leaks.
  const disabledWingetPlan = buildWindowsNodeHandoffPlan(winRow, {
    platform: 'win32',
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    env: { HM_DISABLE_HOST_DISCOVERY: '1' },
    realpathSync: null,
  });
  const disabledWingetJson = formatWindowsHandoffJson(disabledWingetPlan);
  assert.equal(disabledWingetJson.canHandoff, false);
  assert.equal(disabledWingetJson.upgradeCommand, null);
  assert.equal(disabledWingetJson.upgradeArgv, null);

  // PowerShell smart single quotes (e.g. U+2019 in C:\Users\O’Brien\...) are doubled in both commands and guidance/notes,
  // `winget list` notes are rewritten, and manual WinGet commands are clearly labeled for PowerShell.
  const smartQuoteWinget = 'C:\\Users\\O\u2019Brien\\AppData\\Local\\Microsoft\\WindowsApps\\winget.exe';
  const expectedSmartQuoted = `& 'C:\\Users\\O\u2019\u2019Brien\\AppData\\Local\\Microsoft\\WindowsApps\\winget.exe'`;
  assert.equal(
    formatPowerShellExeCommand(smartQuoteWinget, 'upgrade --id OpenJS.NodeJS.LTS -e'),
    `${expectedSmartQuoted} upgrade --id OpenJS.NodeJS.LTS -e`
  );
  assert.equal(
    sanitizeWindowsGuidanceText('Check with `winget list node` first.', { wingetExe: smartQuoteWinget, wingetTrusted: true }),
    `Check with \`${expectedSmartQuoted} list node\` first.`
  );
  const smartPlan = buildWindowsNodeHandoffPlan(currentChannelRow, {
    platform: 'win32',
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    powershellBin: PWSH_EXE,
    wingetBin: smartQuoteWinget,
    realpathSync: null,
  });
  const smartCliText = formatWindowsNodeCliGuidance(
    smartPlan,
    { available: true, lockHolders: [], warning: null, error: null },
    {
      upgradeCommands: currentChannelRow.nodeRuntime.upgradeCommands,
      upgradeNotes: ['Verify with `winget list node` first.'],
    }
  ).join('\n');
  assert.match(smartCliText, /run in PowerShell:/);
  assert.ok(smartCliText.includes(`${expectedSmartQuoted} list node`));
  assert.ok(smartCliText.includes(`${expectedSmartQuoted} uninstall --id OpenJS.NodeJS -e`));
  assert.doesNotMatch(smartCliText, /\bwinget\s+(?:list|install|uninstall|upgrade)\b/i);
});
