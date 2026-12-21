import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { EventEmitter, once } from 'node:events';
import { Writable } from 'node:stream';
import { spawn } from 'node:child_process';
import { waitForCondition } from '../helpers/wait-for.js';
import { isPidAlive } from '../../src/fs-safe.js';
import { buildWindowsNodeHandoffPlan, resolveHandoffPowerShell, spawnWindowsNodeHandoff } from '../../src/node-win-handoff.js';
import { copyToClipboardAsync, resolveWindowsClipExe } from '../../src/platform.js';
import { copyWindowsNodeUpgrade } from '../../src/node-win-clipboard.js';
import { updateNodeFromCli } from '../../src/cli/update-node.js';
import { executeTuiDetachedNodeHandoff, maybeOpenWindowsNodeHandoff } from '../../src/tui/node-handoff-modal.js';
import { handleTextModalKeypress } from '../../src/tui/keypress/viewer-modals.js';

const command = 'winget upgrade --id OpenJS.NodeJS.LTS -e';
const execPath = 'C:\\Program Files\\nodejs\\node.exe';
const opts = {
  platform: 'win32', execPath, powershellBin: 'C:\\Tools\\pwsh.exe',
  wingetBin: 'C:\\Tools\\winget.exe', realpathSync: null,
};
const item = {
  id: 'util-node', managerId: 'winget', activePath: execPath, version: '20.0.0', latestVersion: '22.0.0',
  upgradeSteps: [{ cmd: 'winget', args: command.split(' ').slice(1), label: 'untrusted' }],
  nodeRuntime: { upgradeCommands: ['untrusted'] },
};
const plan = buildWindowsNodeHandoffPlan(item, opts);
const queryWindowsNodeLockHolders = async () => ({ available: true, lockHolders: [] });

function tui() {
  const events = [];
  const core = {
    env: {}, stdout: { write: line => events.push(line) },
    render() {}, exitAltScreen: () => events.push('restore'), triggerExit: code => events.push(code),
    setNotice: (_, message) => events.push(message),
  };
  const services = { queryWindowsNodeLockHolders, isOfflineMode: () => false };
  return { core, services, events, state: {}, item, opts };
}

test('#1476: detached TUI waits for exact copy and reports paste or fallback after terminal restore', async () => {
  for (const [ok, copied] of [[true, true], [false, true], [true, false], [false, false]]) {
    const ctx = tui();
    const { events, services } = ctx;
    let resolveCopy, startCopy;
    const started = new Promise(resolve => { startCopy = resolve; });
    const pending = new Promise(resolve => { resolveCopy = resolve; });
    services.copyToClipboardAsync = text => { events.push(text); startCopy(); return pending; };
    services.spawnWindowsNodeHandoff = async () => { events.push('spawn'); return { ok, handedOff: ok }; };
    const result = executeTuiDetachedNodeHandoff({ ...ctx, plan });
    await started;
    assert.deepEqual(events, ['restore', command]);
    resolveCopy(copied);
    await result;
    assert.equal(events.at(-1), ok ? 0 : 1);
    assert.equal(events.filter(e => e === 'spawn').length, 1);
    const output = events.slice(2).join('');
    assert.ok(output.includes(command));
    assert.match(output, copied ? /Ctrl\+V/ : /Clipboard unavailable/);
    if (!copied) assert.doesNotMatch(output, /Ctrl\+V/);
    if (!ok) assert.match(output, /Failed to start/);
  }
});

test('#1476: copy and exit skips PowerShell, even when clipboard rejects', async () => {
  for (const copied of [true, false]) {
    const ctx = tui();
    ctx.services.copyToClipboardAsync = async text => {
      ctx.events.push(text);
      if (!copied) throw new Error('private detail');
      return true;
    };
    ctx.services.spawnWindowsNodeHandoff = () => assert.fail('must not spawn');
    await maybeOpenWindowsNodeHandoff(ctx);
    await ctx.state.actionMenu.actions.find(a => /Copy command & exit hm/.test(a.label)).run();
    assert.equal(ctx.events[1], command);
    assert.equal(ctx.events.at(-1), copied ? 0 : 1);
    assert.match(ctx.events[2], copied ? /Ctrl\+V/ : /Clipboard unavailable/);
    assert.doesNotMatch(ctx.events[2], /private detail/);
  }
});

test('#1476: manual [c] copies only validated argv even without PowerShell, not modal prose', async () => {
  const ctx = tui();
  ctx.opts = { ...opts, powershellBin: 'invalid' };
  await maybeOpenWindowsNodeHandoff(ctx);
  ctx.state.actionMenu.actions[0].run();
  assert.match(ctx.state.textModal.lines.join('\n'), /\[c\] Copy command/);
  let payload;
  ctx.core.copyTextToClipboard = (text, { onResult }) => { payload = text; onResult(false); };
  await handleTextModalKeypress({ ...ctx, runtime: { lastHitMap: {} }, actions: {} }, 'c', {});
  assert.equal(payload, command);
  assert.match(ctx.events.at(-1), /Clipboard unavailable/);
  assert.ok(ctx.state.textModal);
});

test('#1476: no copy choice for untrusted WinGet, invalid argv or non-Windows including WSL', async () => {
  for (const override of [{ wingetBin: 'invalid' }, { platform: 'darwin' }, { platform: 'linux' },
    { platform: 'linux', env: { WSL_DISTRO_NAME: 'test' } }, { env: { HM_DISABLE_HOST_DISCOVERY: '1' } }, {}]) {
    const ctx = tui();
    ctx.opts = { ...opts, ...override };
    if (!Object.keys(override).length) ctx.item = { ...item, upgradeSteps: [{ cmd: 'winget', args: ['other'] }] };
    await maybeOpenWindowsNodeHandoff(ctx);
    assert.ok(!ctx.state.actionMenu?.actions.some(a => /Copy command/.test(a.label)));
    if (override.platform) assert.equal(ctx.state.actionMenu, undefined);
  }
});

test('#1476: live CLI copies on success and startup failure, previews and cancellation never copy', async t => {
  const old = process.exitCode;
  t.after(() => { process.exitCode = old; });
  for (const [flags, ok, copied, cancel] of [[['--yes'], true, true], [[], false, true], [[], false, false],
    [['--check']], [['--json']], [['--dry-run']], [[], undefined, undefined, true]]) {
    const copies = [], out = [], errors = [];
    await updateNodeFromCli({ flags: new Set(flags) }, {
      ...opts, queryWindowsNodeLockHolders, canPromptInteractively: () => true, promptLine: async () => cancel ? 'c' : '1',
      getInstalledUtilitiesAsync: async () => [item], checkUtilityLatestVersions: async () => {},
      log: line => out.push(line), logErr: line => errors.push(line),
      copyToClipboardAsync: async text => { copies.push(text); return copied; },
      spawnWindowsNodeHandoff: async () => ({ ok, error: 'startup failed' }),
    });
    assert.deepEqual(copies, ok === undefined ? [] : [command]);
    if (ok === undefined) continue;
    assert.equal(process.exitCode, ok ? 0 : 1);
    assert.match(out.join('\n'), copied ? /Ctrl\+V/ : /Clipboard unavailable/);
    if (!ok) assert.match(errors.join('\n'), /startup failed/);
  }
});

test('#1476: real child stderr is bounded and redacted, failed bootstrap removes private worker', async () => {
  let dir, workerPresent;
  const result = await spawnWindowsNodeHandoff(plan, {
    spawnFn: (_, __, options) => {
      dir = path.dirname(options.env.HM_HANDOFF_GATE_FILE);
      workerPresent = fs.existsSync(path.join(dir, 'worker.ps1'));
      return spawn(process.execPath, ['-e', [
        'console.error("Access denied\\nTOKEN=hidden_value");',
        'console.error(String.raw`C:\\Users\\fixture profile\\AppData\\Local\\Temp\\worker.ps1`);',
        'console.error(process.env.HM_HANDOFF_GATE_TOKEN);',
        'console.error("x".repeat(100000), "outside-limit");',
        'process.exitCode = 7;',
      ].join('')], options);
    },
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /^PowerShell bootstrapper failed .*exit code 7/);
  assert.match(result.error, /Access denied/);
  assert.doesNotMatch(result.error, /hidden_value|fixture profile|[0-9a-f]{32}|outside-limit/);
  assert.ok(result.error.length < 4300);
  assert.equal(workerPresent, true);
  assert.equal(fs.existsSync(dir), false);
});

test('#1476: platform clipboard uses the trusted system path, literal stdin and no shell', async () => {
  const clip = resolveWindowsClipExe({
    env: { SystemRoot: 'C:\\Spoof' },
    fs: { realpathSync: () => 'D:\\Windows', statSync: () => ({ isFile: () => true }) },
  });
  let call, input;
  const result = await copyWindowsNodeUpgrade({ ...plan, upgradeStep: { ...plan.upgradeStep, label: 'untrusted' } }, {
    copyToClipboardAsync: text => copyToClipboardAsync(text, {
      candidates: [[clip, []]],
      spawn: (file, args, options) => {
        call = { file, args, shell: options.shell };
        const child = new EventEmitter();
        child.stdin = { end(data) { input = data; child.emit('close', 0); } };
        return child;
      },
    }),
  });
  assert.deepEqual(call, { file: 'D:\\Windows\\System32\\clip.exe', args: [], shell: false });
  assert.equal(input, command);
  assert.equal(result.copied, true);
  assert.equal(await copyWindowsNodeUpgrade({ ...plan, upgradeStep: { cmd: 'winget', args: ['other'] } }, {
    copyToClipboardAsync: () => assert.fail('invalid command'),
  }), null);
});

test('#1476: CLI copy only and missing PowerShell both leave a manual fallback without spawning', async t => {
  const old = process.exitCode;
  t.after(() => { process.exitCode = old; });
  for (const missing of [true, false]) {
    const out = [], copies = [];
    let spawned = false;
    await updateNodeFromCli({ flags: new Set() }, {
      ...opts, powershellBin: missing ? 'invalid' : opts.powershellBin,
      queryWindowsNodeLockHolders, canPromptInteractively: () => true, promptLine: async () => '3',
      getInstalledUtilitiesAsync: async () => [item], checkUtilityLatestVersions: async () => {},
      log: line => out.push(line), logErr() {},
      copyToClipboardAsync: async text => { copies.push(text); return true; },
      spawnWindowsNodeHandoff: async () => { spawned = true; return { ok: true }; },
    });
    assert.equal(spawned, false);
    assert.deepEqual(copies, [command]);
    assert.match(out.join('\n'), /Ctrl\+V/);
    assert.equal(process.exitCode, missing ? 1 : 0);
  }
});

test('#1476: a successful bootstrap exit without worker readiness cannot arm the gate', async () => {
  let dir;
  const result = await spawnWindowsNodeHandoff(plan, {
    spawnFn: (_, __, options) => {
      dir = path.dirname(options.env.HM_HANDOFF_GATE_FILE);
      return spawn(process.execPath, ['-e', 'process.exitCode = 0'], options);
    },
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /worker\.pid.*missing/);
  assert.equal(fs.existsSync(dir), false);
});

test('#1476: a conflicting gate after worker readiness fails closed with a distinct diagnostic', async () => {
  let dir;
  const result = await spawnWindowsNodeHandoff(plan, {
    spawnFn: (_, __, options) => {
      dir = path.dirname(options.env.HM_HANDOFF_GATE_FILE);
      return spawn(process.execPath, ['-e', [
        'const fs = require("node:fs"), path = require("node:path");',
        'const gate = process.env.HM_HANDOFF_GATE_FILE;',
        'fs.writeFileSync(path.join(path.dirname(gate), "worker.pid"), String(process.pid));',
        'fs.writeFileSync(gate, "other", { flag: "wx" });',
      ].join('')], options);
    },
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /go\.flag/);
  assert.equal(fs.existsSync(dir), false);
});

test('#1476: cold startup gets 20 seconds, then the parent stops the bootstrapper and removes the worker', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let dir, stopped = false;
  const child = new EventEmitter();
  child.kill = () => { stopped = true; };
  const result = spawnWindowsNodeHandoff(plan, {
    spawnFn: (_, __, options) => {
      dir = path.dirname(options.env.HM_HANDOFF_GATE_FILE);
      return child;
    },
  });
  t.mock.timers.tick(19999);
  assert.equal(stopped, false);
  assert.equal(fs.existsSync(path.join(dir, 'worker.ps1')), true);
  t.mock.timers.tick(1);
  assert.equal(stopped, true);
  assert.match((await result).error, /^Timed out waiting for the PowerShell bootstrapper/);
  assert.equal(fs.existsSync(dir), false);
});

test('#1476: TUI waits for the paste instruction to reach a slow terminal before exit', async () => {
  const ctx = tui();
  const { promise: started, resolve: start } = Promise.withResolvers();
  const { promise: pending, resolve: finish } = Promise.withResolvers();
  ctx.core.stdout = new Writable({
    write(chunk, _, done) {
      start(chunk.toString());
      pending.then(() => done());
    },
  });
  ctx.services.copyToClipboardAsync = async () => true;
  ctx.core.triggerExit = code => ctx.events.push([code, ctx.core.stdout.writableLength]);
  const result = executeTuiDetachedNodeHandoff({ ...ctx, plan, copyOnly: true });
  assert.match(await started, /Ctrl\+V/);
  finish();
  await result;
  assert.deepEqual(ctx.events, ['restore', [0, 0]]);
});

test('#1476: native PowerShell -File worker cleans up when the parent never arms the gate', {
  skip: process.platform !== 'win32',
}, async t => {
  const command = resolveHandoffPowerShell();
  if (!command) return t.skip('No trusted PowerShell installation');
  let cleanedByWorker = false;
  const result = await spawnWindowsNodeHandoff({ ...plan, command }, {
    spawnFn: (exe, _, options) => {
      const dir = path.dirname(options.env.HM_HANDOFF_GATE_FILE);
      // Use a nonexistent parent and no upgrade executable. The worker must fail closed.
      const child = spawn(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File', path.join(dir, 'worker.ps1')], {
        ...options, detached: false,
        env: { ...options.env, HM_HANDOFF_PARENT_PID: '2147483647', HM_HANDOFF_WINGET_EXE: '' },
      });
      child.once('close', () => { cleanedByWorker = !fs.existsSync(dir); });
      return child;
    },
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /exit code 1\)/);
  assert.equal(cleanedByWorker, true);
});

test('#1476: quiet detached upgrades still copy and report clipboard or handoff failures', async t => {
  const old = process.exitCode;
  t.after(() => { process.exitCode = old; });
  for (const [copied, ok] of [[true, true], [true, false], [false, true]]) {
    const out = [], copies = [];
    await updateNodeFromCli({ flags: new Set(['--yes', '--quiet']) }, {
      ...opts, queryWindowsNodeLockHolders,
      getInstalledUtilitiesAsync: async () => [item], checkUtilityLatestVersions: async () => {},
      log: line => out.push(line), logErr() {},
      copyToClipboardAsync: async text => { copies.push(text); return copied; },
      spawnWindowsNodeHandoff: async () => ({ ok }),
    });
    assert.deepEqual(copies, [command]);
    if (ok && copied) assert.deepEqual(out, []);
    else assert.match(out.join(' '), copied ? /Ctrl\+V/ : /Clipboard unavailable/);
  }
});

test('#1476: aliased TEMP resolves to the worker directory, including a native Windows bootstrap', async t => {
  const win = process.platform === 'win32';
  const ps = win ? resolveHandoffPowerShell() : opts.powershellBin;
  if (!ps) return t.skip('No trusted PowerShell installation');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm worker '));
  const key = win ? 'TEMP' : 'TMPDIR';
  const old = process.env[key];
  let parent;
  t.after(() => {
    if (old === undefined) delete process.env[key];
    else process.env[key] = old;
    if (parent?.exitCode === null && parent.signalCode === null) parent.kill();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const target = path.join(root, 'long path');
  fs.mkdirSync(target);
  // NTFS can already expose "long path" as LONGPA~1. Reproduce that collision on POSIX.
  if (!win) fs.mkdirSync(path.join(root, 'LONGPA~1'));
  const alias = path.join(root, 'temp-link');
  fs.symlinkSync(target, alias, win ? 'junction' : 'dir');
  process.env[key] = alias;
  assert.equal(os.tmpdir(), alias);
  assert.equal(fs.realpathSync.native(alias), fs.realpathSync.native(target));
  parent = spawn(process.execPath, ['-e', 'process.on("message", () => process.disconnect()); process.send("ready");'], {
    cwd: target, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  const [message] = await once(parent, 'message', { signal: AbortSignal.timeout(15000) });
  assert.equal(message, 'ready');
  let dir, cwd;
  const result = await spawnWindowsNodeHandoff({ ...plan, command: ps, parentPid: parent.pid }, {
    spawnFn: (file, args, options) => {
      dir = path.dirname(options.env.HM_HANDOFF_GATE_FILE);
      cwd = options.cwd;
      // Never start an installer, even if the bootstrapper and the gate both succeed.
      options.env.HM_HANDOFF_WINGET_EXE = '';
      options.env.HM_HANDOFF_CMD = '';
      if (win) return spawn(file, args, options);
      return spawn(process.execPath, ['-e', [
        'const fs = require("node:fs"), path = require("node:path");',
        'const dir = path.dirname(process.env.HM_HANDOFF_GATE_FILE);',
        'if (process.cwd() !== path.dirname(dir)) process.exit(1);',
        'fs.writeFileSync(path.join(dir, "worker.tmp"), String(process.pid));',
        'fs.renameSync(path.join(dir, "worker.tmp"), path.join(dir, "worker.pid"));',
      ].join('')], options);
    },
  });
  assert.equal(path.dirname(dir), fs.realpathSync.native(target));
  assert.equal(cwd, path.dirname(dir));
  assert.equal(parent.exitCode, null);
  assert.equal(result.ok, true, result.error);
  assert.equal(fs.existsSync(path.join(dir, 'go.flag')), true);
  const closed = once(parent, 'close', { signal: AbortSignal.timeout(15000) });
  parent.send('exit');
  assert.deepEqual(await closed, [0, null]);
  // PowerShell deletes the gate in finally, then still holds TEMP as its working directory
  // until it exits. A directory change alone cannot tell us when that handle is released.
  await waitForCondition(() => !isPidAlive(result.pid), {
    timeoutMs: 15000, label: 'handoff worker exit',
  });
  if (win) assert.equal(fs.existsSync(dir), false);
});
