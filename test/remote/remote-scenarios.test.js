// `hm remote spawn --sandbox --scenario <name>` (#443)

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  SANDBOX_SCENARIOS,
  buildSandboxServices,
  createSandbox,
  createSandboxFetch,
  isSandboxEnv,
  resolveCallerPaths,
  runSandboxForeground,
} from '../../src/remote/sandbox.js';
import { resolveHeadlessReadyTimeoutMs } from '../../src/remote/headless.js';
import { listLocalSessions } from '../../src/remote/protocol.js';
import { getVersionCachePath } from '../../src/versions.js';
import { loadBundledRegistry, resolveHomebrewExecutable } from '../../src/registry.js';
import { probeLspVersionsAsync, scanLsps } from '../../src/ecosystem/lsps.js';
import { buildDiscoverCatalog } from '../../src/discover.js';
import { sandboxUtilities } from '../../src/remote/sandbox-fixtures.js';
import { applyDoctorFix } from '../../src/doctor-fixers.js';
import { parseStartupArgs, analyzeStartup } from '../../src/cli/dispatch.js';
import { waitForCondition } from '../helpers/wait-for.js';
import { rmTemp } from '../helpers/rm-temp.js';
import { withoutV8Coverage } from '../../scripts/lib/v8-coverage-env.mjs';

const BIN = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));
const HOST_ENV = {
  PATH: '/usr/bin:/bin',
  HOME: '/home/someone',
  GITHUB_TOKEN: 'host-secret',
  HM_REMOTE_TOKEN: 'another-session-token',
  HTTPS_PROXY: 'http://proxy.invalid:1',
  CLAUDE_CONFIG_DIR: '/home/someone/.claude',
  TERM: 'xterm',
};

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-443-'));
  t.after(() => rmTemp(dir));
  return dir;
}

function makeSandbox(t, scenario) {
  const sandbox = createSandbox({ scenario, hostEnv: HOST_ENV, sessionDir: tempDir(t) });
  t.after(() => sandbox.remove());
  return sandbox;
}

test('#443: the documented scenario presets exist', () => {
  assert.deepEqual(
    [...SANDBOX_SCENARIOS].sort(),
    ['bundled-utils', 'corrupt-cache', 'dense-200', 'http-429', 'offline', 'shadowed-path', 'slow-net']
  );
});

test('#443: the sandbox env points every home inside the temp root and drops host secrets', (t) => {
  const { root, env } = makeSandbox(t, null);
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'HM_CONFIG_DIR', 'HM_CACHE_DIR', 'HM_BACKUP_DIR', 'CODEX_HOME', 'PATH']) {
    assert.ok(env[key].startsWith(root + path.sep), `${key} escapes the sandbox: ${env[key]}`);
  }
  assert.equal(env.GITHUB_TOKEN, undefined);
  assert.equal(env.HM_NO_DEPRECATION, '1', 'the parent already printed any Node.js notice');
  assert.equal(env.HM_REMOTE_TOKEN, undefined, 'a sandbox must get its own token');
  assert.equal(env.HTTPS_PROXY, undefined);
  assert.equal(env.CLAUDE_CONFIG_DIR, undefined);
  assert.equal(isSandboxEnv(env), true);
  assert.equal(isSandboxEnv({ ...env, HM_SANDBOX_OWNER: 'forged' }), false);
  assert.equal(isSandboxEnv(HOST_ENV), false);
});

test('#443: remove() deletes only a root that still carries its owner marker', (t) => {
  const sandbox = createSandbox({ scenario: null, hostEnv: HOST_ENV, sessionDir: tempDir(t) });
  sandbox.remove();
  assert.equal(fs.existsSync(sandbox.root), false);
});

test('#443: an unknown scenario is rejected', (t) => {
  assert.throws(() => createSandbox({ scenario: 'nope', hostEnv: HOST_ENV, sessionDir: tempDir(t) }), /Unknown sandbox scenario/);
});

test('#443: bundled-utils withholds updates for harness-bundled fd and uv', async () => {
  const utils = await buildSandboxServices('bundled-utils').scanInstalledUtilitiesAsync();
  for (const [id, source] of [['fd', 'bundled (Pi)'], ['uv', 'bundled (Hermes)']]) {
    const row = utils.find((u) => u.id === id);
    assert.equal(row.source, source);
    assert.equal(row.updateAction, null);
    assert.match(row.updateWithheldReason, /bundled/i);
  }
});

test('#443: shadowed-path puts /usr/local/bin/bat ahead of ~/.cargo/bin', async () => {
  const utils = await buildSandboxServices('shadowed-path').scanInstalledUtilitiesAsync();
  const bat = utils.find((u) => u.id === 'bat');
  assert.equal(bat.activePath, '/usr/local/bin/bat');
  assert.match(bat.updateWithheldReason, /\.cargo\/bin/);
  // Installed rows, so the missing installers show without depending on the host-aware Discover tab.
  for (const [id, installer] of [['eza', 'cargo'], ['jq', 'brew'], ['delta', 'winget']]) {
    const row = utils.find((u) => u.id === id);
    assert.equal(row.installed, true);
    assert.equal(row.updateAction, null);
    assert.match(row.updateWithheldReason, new RegExp(`\\b${installer}\\b.*not found`));
  }
});

test('#443: dense-200 has 200 uniquely identified utilities', async () => {
  const utils = await buildSandboxServices('dense-200').scanInstalledUtilitiesAsync();
  assert.equal(utils.length, 200);
  assert.equal(new Set(utils.map((u) => u.id)).size, 200);
});

test('#443: scans return fresh copies and honor onlyIds', async () => {
  const services = buildSandboxServices(null);
  const first = (await services.scanHostHarnesses()).harnesses;
  first[0].name = 'changed';
  assert.notEqual((await services.scanHostHarnesses()).harnesses[0].name, 'changed');
  const only = (await services.scanHostHarnesses({ onlyIds: [first[1].id] })).harnesses;
  assert.deepEqual(only.map((h) => h.id), [first[1].id]);
});

test('#443: host-changing services refuse to run', async () => {
  const services = buildSandboxServices(null);
  for (const name of ['updateHostHarness', 'installDiscoverHarness', 'repairHostHarness', 'removeInstallAction', 'runSelfUpdate', 'runStreamingCommand', 'addDirToUserPath']) {
    const res = await services[name]();
    assert.equal(res.ok, false, name);
    assert.match(res.error, /sandbox/i, name);
  }
});

test('#443: network scenarios are deterministic', async () => {
  await assert.rejects(createSandboxFetch('offline')('https://registry.npmjs.org/x'), /fetch failed/);

  const limited = await createSandboxFetch('http-429')('https://api.github.com/repos/a/b');
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '60');

  const slow = createSandboxFetch('slow-net', { delayMs: 60 });
  const started = Date.now();
  assert.equal((await slow('https://example.invalid')).status, 504);
  assert.ok(Date.now() - started >= 50);
  // A caller with a deadline always ends the request itself, however long that deadline is.
  const deadline = AbortSignal.timeout(150);
  // The caller's reason survives, so a deadline reads as a timeout and not as a cancellation.
  await assert.rejects(createSandboxFetch('slow-net', { delayMs: 10 })('https://example.invalid', { signal: deadline }), { name: 'TimeoutError' });
  const abort = new AbortController();
  const pending = createSandboxFetch('slow-net', { delayMs: 60_000 })('https://example.invalid', { signal: abort.signal });
  abort.abort();
  await assert.rejects(pending, { name: 'AbortError' });

  assert.equal((await createSandboxFetch(null)('https://example.invalid')).status, 404);
});

test('#443: corrupt-cache plants malformed state and symlink traps inside the root', (t) => {
  const { root, env } = makeSandbox(t, 'corrupt-cache');
  const read = (file) => fs.readFileSync(path.join(env.HM_CONFIG_DIR, file), 'utf8');
  // The config must stay parseable, or the #495 kill switch refuses to start the session.
  assert.equal(JSON.parse(read('config.json')).theme, 42);
  assert.throws(() => JSON.parse(read('inventory-cache.json')), SyntaxError);
  assert.match(fs.readFileSync(path.join(env.HM_CONFIG_DIR, 'activity.jsonl'), 'utf8'), /not json/);
  // Windows without Developer Mode cannot create the file link.
  if (process.platform === 'win32') return;
  const trap = getVersionCachePath({ cacheDir: env.HM_CONFIG_DIR });
  assert.ok(fs.lstatSync(trap).isSymbolicLink());
  assert.ok(fs.realpathSync(trap).startsWith(fs.realpathSync(root) + path.sep));
  for (const name of ['loop', 'dangling']) {
    assert.ok(fs.lstatSync(path.join(env.HOME, '.claude', 'skills', name)).isSymbolicLink(), name);
  }
});

// Windows verifies ownership before publishing a session and again on each --session read.
const sessionTimeoutMs = Math.max(20_000, resolveHeadlessReadyTimeoutMs(undefined));
const sessionCommandMs = Math.max(30_000, sessionTimeoutMs);
const shutdownMs = 20_000;

// Include startup, each sequential --session command (including wait and quit), and teardown.
function scenarioTimeoutMs(commands) {
  return process.platform === 'win32' ? sessionTimeoutMs + commands * sessionCommandMs + shutdownMs + 10_000 : 60_000;
}

function runCli(args, env) {
  const timeout = args.includes('--session') ? sessionCommandMs : 30_000;
  return spawnSync(process.execPath, [BIN, ...args], { env: { ...process.env, ...env }, encoding: 'utf8', timeout });
}

test('#443: --scenario requires --sandbox, a known name, and `remote spawn`', (t) => {
  const env = { HM_CACHE_DIR: tempDir(t), HM_CONFIG_DIR: tempDir(t) };
  for (const [args, pattern] of [
    [['remote', 'spawn', '--scenario', 'offline'], /requires `--sandbox`/],
    [['remote', 'spawn', '--sandbox', '--scenario', 'nope'], /Unknown sandbox scenario "nope"/],
    [['remote', 'spawn', '--sandbox', '--scenario'], /--scenario/],
    [['remote', 'screen', '--sandbox'], /only valid with `hm remote spawn`/],
    [['remote', 'soak', '--scenario', 'offline'], /only valid with `hm remote spawn`/],
  ]) {
    const res = runCli(args, env);
    assert.equal(res.status, 2, `${args.join(' ')}: ${res.stderr}`);
    assert.match(res.stderr, pattern);
  }
});

test('#443: help lists --sandbox and --scenario', () => {
  const res = runCli(['remote', '--help'], {});
  assert.match(res.stdout, /--sandbox/);
  assert.match(res.stdout, /--scenario/);
});

async function waitForSession(child, sessionDir, label, stderr = () => '', timeoutMs = sessionTimeoutMs) {
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  const session = await waitForCondition(() => {
    if (exited()) {
      // Exit can precede the final stderr chunk. Keep the existing startup deadline.
      return !child.stderr || child.stderr.closed || child.stderr.readableEnded;
    }
    return listLocalSessions({ sessionDir, pruneStale: false })[0];
  }, { label, timeoutMs, intervalMs: 50, throwOnTimeout: false });
  if (exited()) {
    throw new Error(`${label} exited before startup (${child.exitCode ?? child.signalCode}): ${stderr()}`);
  }
  if (!session) throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
  return session;
}

test('#443: a wrapper exit before session publication reports its diagnostic', async (t) => {
  const child = { exitCode: 2, signalCode: null };
  await assert.rejects(waitForSession(child, tempDir(t), 'sandbox', () => 'invalid scenario'),
    /sandbox exited before startup \(2\): invalid scenario/);
});

test('#443: wait for the final stderr chunk after an early wrapper exit', async (t) => {
  const child = { exitCode: 1, signalCode: null, stderr: { closed: false } };
  let stderr = '';
  const session = waitForSession(child, tempDir(t), 'sandbox', () => stderr);
  setImmediate(() => {
    stderr = 'Windows identity check failed: spawnSync powershell.exe ETIMEDOUT';
    child.stderr.closed = true;
  });
  await assert.rejects(session, /sandbox exited before startup \(1\): Windows identity check failed: .*ETIMEDOUT/);
});

test('#443: an open stderr pipe at the deadline preserves the wrapper diagnostic', async (t) => {
  const child = { exitCode: 1, signalCode: null, stderr: { closed: false } };
  await assert.rejects(waitForSession(child, tempDir(t), 'sandbox', () => 'access denied', 0),
    /sandbox exited before startup \(1\): access denied/);
  child.exitCode = null;
  await assert.rejects(waitForSession(child, tempDir(t), 'sandbox', () => '', 0),
    /Timed out after 0ms waiting for sandbox/);
});

// Foreground mode keeps stderr attached, so an unhandled error in the session is observable.
async function runScenario(t, scenario, check, extraArgs = []) {
  const cacheDir = tempDir(t);
  const tmp = tempDir(t);
  // The caller's own Node.js deprecation notice (#502) is not a session error.
  const env = { ...process.env, HM_NO_DEPRECATION: '1', HM_CACHE_DIR: cacheDir, HM_CONFIG_DIR: tempDir(t), TMPDIR: tmp, TEMP: tmp, TMP: tmp };
  const child = spawn(process.execPath, [BIN, 'remote', 'spawn', '--sandbox', '--scenario', scenario, '--foreground', '--full', ...extraArgs], {
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (d) => (stderr += d));
  t.after(() => child.kill('SIGKILL'));

  const sessionDir = path.join(cacheDir, 'remote');
  const session = await waitForSession(child, sessionDir, `${scenario} session`, () => stderr);
  const remote = (...args) => {
    const res = runCli(['remote', '--session', session.sessionFile, ...args], env);
    assert.equal(res.status, 0, `${args.join(' ')}: ${res.error?.message || res.stderr}${stderr}`);
    return res.stdout;
  };
  remote('wait', '--idle', '--timeout', '15s');
  await check(remote, tmp);
  remote('quit');
  await waitForCondition(() => child.exitCode !== null || child.signalCode !== null, {
    label: `${scenario} wrapper exit`, timeoutMs: shutdownMs,
  });
  assert.equal(child.exitCode, 0, stderr);
  assert.equal(stderr, '');
  assert.deepEqual(fs.readdirSync(tmp).filter((n) => n.startsWith('hm-sandbox-')), [], 'sandbox root was left behind');
}

test('#443 E2E: bundled-utils', { timeout: scenarioTimeoutMs(6) }, (t) =>
  runScenario(t, 'bundled-utils', (remote) => {
    remote('action', 'filter', 'utility');
    // The inspector shows the source of the selected row only.
    assert.match(remote('screen'), /bundled \(Pi\)/);
    remote('key', 'down');
    assert.match(remote('screen'), /bundled \(Hermes\)/);
  })
);

test('#443 E2E: shadowed-path', { timeout: scenarioTimeoutMs(4) }, (t) =>
  runScenario(t, 'shadowed-path', (remote) => {
    remote('action', 'filter', 'utility');
    assert.match(remote('screen'), /bat/);
  })
);

test('#443 E2E: offline', { timeout: scenarioTimeoutMs(5) }, (t) =>
  runScenario(t, 'offline', (remote) => {
    assert.match(remote('screen'), /Claude Code/);
    remote('key', 'r');
    remote('wait', '--idle', '--timeout', '15s');
  })
);

test('#443 E2E: corrupt-cache', { timeout: scenarioTimeoutMs(8) }, (t) =>
  runScenario(t, 'corrupt-cache', (remote, tmp) => {
    assert.match(remote('screen'), /Claude Code/);
    remote('key', 'r');
    remote('wait', '--idle', '--timeout', '15s');
    remote('action', 'filter', 'utility');
    remote('action', 'tab', 'doctor');
    remote('wait', '--idle', '--timeout', '15s');
    const root = fs.readdirSync(tmp).find((n) => n.startsWith('hm-sandbox-'));
    assert.equal(fs.readFileSync(path.join(tmp, root, 'trap', 'victim.txt'), 'utf8'), 'must stay unchanged\n');
  })
);

function plantLsp(dir) {
  const file = path.join(dir, process.platform === 'win32' ? 'xls.cmd' : 'xls');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, process.platform === 'win32' ? '@exit /b 0\r\n' : '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  return file;
}

function writeOpencodeConfig(file, extra = {}) {
  const lsp = { 'e2e-a': { command: ['./bin/a'] }, ...extra };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ lsp }), { mode: 0o600 });
}

test('#443/#589: a sandbox scan lists only what is inside the root and runs nothing', (t) => {
  const root = tempDir(t);
  const outside = tempDir(t);
  const home = path.join(root, 'home');
  const insideBin = path.join(root, 'bin');
  const insideLsp = plantLsp(insideBin);
  const outsideLsp = plantLsp(path.join(outside, 'bin'));
  // A config inside the root may still name a binary outside it: that binary is never resolved.
  writeOpencodeConfig(path.join(home, '.config', 'opencode', 'opencode.json'), { 'e2e-out': { command: [outsideLsp] } });
  const registry = { lsps: [{ id: 'lsp-x', name: 'X', checkCmd: 'xls', language: 'X' }] };
  let spawns = 0;
  const base = {
    env: { HM_SANDBOX_ROOT: root },
    homeDir: home,
    // The outside directory comes first, so it would win if the scan searched it.
    pathEnv: [path.join(outside, 'bin'), insideBin].join(path.delimiter),
    pathExt: '.CMD;.EXE',
    registry,
    cacheDir: path.join(root, 'cache'),
    probeVersions: true,
    allowUntrustedProbes: true,
    spawnSync: () => {
      spawns += 1;
      return { status: 0, stdout: '9.9.9\n', stderr: '', error: null, signal: null };
    },
  };

  const lsps = scanLsps(base);
  const x = lsps.find((l) => l.id === 'lsp-x');
  assert.equal(x?.path, insideLsp);
  assert.ok(lsps.every((l) => l.path !== outsideLsp), 'the binary outside the root was reported');
  assert.ok(lsps.some((l) => l.id === 'lsp-cfg-opencode-e2e-a'), 'the OpenCode record inside the root is missing');
  assert.equal(spawns, 0, 'a sandbox scan ran a binary');

  const outsideCfg = path.join(outside, 'opencode.json');
  writeOpencodeConfig(outsideCfg);
  const ignored = scanLsps({ ...base, opencodeConfigPath: outsideCfg });
  assert.ok(
    ignored.every((l) => l.configPath !== outsideCfg),
    'an OpenCode config outside the root was read'
  );
  assert.equal(spawns, 0, 'a sandbox scan ran a binary');
});

test('#589: a sandbox never probes language-server versions', async (t) => {
  const root = tempDir(t);
  const lsps = [{ id: 'lsp-x', name: 'X', command: 'xls', path: plantLsp(path.join(root, 'bin')), broken: false }];
  let spawns = 0;
  const out = await probeLspVersionsAsync(lsps, {
    env: { HM_SANDBOX_ROOT: root },
    pathEnv: path.join(root, 'bin'),
    allowUntrustedProbes: true,
    cacheDir: path.join(root, 'cache'),
    spawn: () => {
      spawns += 1;
      throw new Error('a sandbox probe spawned a process');
    },
  });
  assert.equal(out, lsps);
  assert.equal(spawns, 0, 'a sandbox probe spawned a process');
});

test('#443: a relative TMPDIR still yields absolute sandbox paths', (t) => {
  const base = tempDir(t);
  const moduleUrl = new URL('../../src/remote/sandbox.js', import.meta.url).href;
  const script = `const { createSandbox } = await import(${JSON.stringify(moduleUrl)});
    const s = createSandbox({ sessionDir: process.cwd() });
    process.stdout.write(JSON.stringify([s.root, s.env.TMPDIR, s.env.TEMP, s.env.TMP]));
    s.remove();`;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: base,
    env: { ...process.env, TMPDIR: '.', TEMP: '.', TMP: '.' },
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(res.status, 0, res.stderr);
  for (const dir of JSON.parse(res.stdout)) assert.ok(path.isAbsolute(dir), dir);
});

test('#443: on Windows the system root comes from the OS, never from the caller env', (t) => {
  const hostEnv = { SystemRoot: 'C:\\evil', WINDIR: 'C:\\evil', ComSpec: 'C:\\evil\\cmd.exe' };
  const opts = { hostEnv, sessionDir: tempDir(t), platform: 'win32' };
  const sandbox = createSandbox({ ...opts, resolveSystemRoot: () => 'C:\\Windows' });
  t.after(() => sandbox.remove());
  assert.equal(sandbox.env.SystemRoot, 'C:\\Windows');
  assert.equal(sandbox.env.WINDIR, 'C:\\Windows');
  assert.equal(sandbox.env.ComSpec, 'C:\\Windows\\System32\\cmd.exe');
  assert.throws(() => createSandbox({ ...opts, resolveSystemRoot: () => null }), /system root/i);
});

test('#443: a sandbox never resolves the host Homebrew or system tool directories', () => {
  assert.equal(resolveHomebrewExecutable({ env: { HM_SANDBOX_ROOT: '/x', PATH: '/opt/homebrew/bin:/usr/local/bin' } }), null);
});

test('#443: doctor fixes that run commands or edit the user PATH are refused in a sandbox', async (t) => {
  const previous = process.env.HM_SANDBOX_ROOT;
  process.env.HM_SANDBOX_ROOT = tempDir(t);
  t.after(() => {
    if (previous === undefined) delete process.env.HM_SANDBOX_ROOT;
    else process.env.HM_SANDBOX_ROOT = previous;
  });
  for (const kind of ['path', 'not-in-path', 'lsp-off-path', 'path-hygiene', 'toolchain', 'lsp-broken', 'repair', 'duplicate', 'hm-shadowed', 'npm-allow-scripts']) {
    const res = await applyDoctorFix({ kind, status: 'planned' });
    assert.equal(res.ok, false, kind);
    assert.match(res.error, /sandbox/i, kind);
  }
});

test('#443: sandbox invocations, valid or not, never migrate the caller config at startup', () => {
  for (const args of [['spawn', '--sandbox'], ['spawn', '--scenario', 'offline'], ['screen', '--scenario=offline']]) {
    const startup = analyzeStartup(parseStartupArgs(['remote', ...args]));
    assert.equal(startup.shouldSkipConfigLoad, true, args.join(' '));
  }
});

test('#443: --scenario accepts the equals form', () => {
  const parsed = parseStartupArgs(['remote', 'spawn', '--sandbox', '--scenario=offline']);
  assert.equal(parsed.cliScenario, 'offline');
  assert.equal(analyzeStartup(parsed).startupError, null);
});

test('#443: refused clipboard and browser actions report failure', async () => {
  const services = buildSandboxServices(null);
  assert.equal(await services.copyToClipboardAsync('x'), false);
  assert.equal(services.openExternalTarget('https://example.invalid'), false);
});

test('#443: relative TLS paths resolve against the caller directory', () => {
  const opts = resolveCallerPaths({ tlsCert: 'cert.pem', tlsKey: null });
  assert.equal(opts.tlsCert, path.resolve('cert.pem'));
  assert.equal(opts.tlsKey, null);
});

test('#443: an already-aborted foreground run starts nothing', async () => {
  await assert.rejects(runSandboxForeground({ signal: AbortSignal.abort() }), { name: 'AbortError' });
});

// A loaded Windows worker can time out in PowerShell before the session exists (#1241).
// Only retry that setup failure. Never retry a failed shutdown or an ownership rejection.
async function startWrapper(start, platform = process.platform) {
  try {
    return await start();
  } catch (err) {
    if (platform !== 'win32' || !/Windows identity check failed: [^\r\n]*\b(?:ETIMEDOUT|timed out)\b/.test(err.message)) throw err;
    return start();
  }
}

test('#443: retry only one Windows identity timeout before publication', async () => {
  const timeout = new Error('Windows identity check failed: spawnSync powershell.exe ETIMEDOUT');
  const denied = new Error('Windows identity check failed: access denied');
  for (const [platform, error, expected] of [['win32', timeout, 2], ['win32', denied, 1], ['linux', timeout, 1]]) {
    let attempts = 0;
    await assert.rejects(startWrapper(() => { attempts++; throw error; }, platform), error);
    assert.equal(attempts, expected);
  }
});

async function spawnWrapper(t) {
  const cacheDir = tempDir(t);
  const tmp = tempDir(t);
  const env = { ...withoutV8Coverage(), HM_CACHE_DIR: cacheDir, HM_CONFIG_DIR: tempDir(t), TMPDIR: tmp, TEMP: tmp, TMP: tmp };
  const wrapper = spawn(process.execPath, [BIN, 'remote', 'spawn', '--sandbox', '--foreground'], {
    env, stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  wrapper.stderr.on('data', (chunk) => (stderr += chunk));
  // Killing the wrapper closes the IPC channel, which also ends the session if an assertion fails.
  t.after(() => wrapper.kill('SIGKILL'));
  const sessionDir = path.join(cacheDir, 'remote');
  const session = await waitForSession(wrapper, sessionDir, 'sandbox session', () => stderr);
  return { wrapper, session, tmp };
}

const wrapperTimeoutMs = scenarioTimeoutMs(0) + (process.platform === 'win32' ? sessionTimeoutMs : 0);
test('#443 E2E: killing the foreground wrapper stops the session', { timeout: wrapperTimeoutMs }, async (t) => {
  const { wrapper, session, tmp } = await startWrapper(() => spawnWrapper(t));
  const roots = fs.readdirSync(tmp).filter((n) => n.startsWith('hm-sandbox-'));
  assert.equal(roots.length, 1);
  const root = path.join(tmp, roots[0]);
  wrapper.kill('SIGKILL');
  if (process.platform !== 'win32') {
    // Only the session removes the root here, and only on its way out (a zombie PID would still look alive).
    await waitForCondition(() => !fs.existsSync(root), { label: 'sandbox root removal', timeoutMs: shutdownMs });
    return;
  }
  // Windows terminates the child together with its parent, before it can remove anything.
  await waitForCondition(() => {
    try {
      return !process.kill(session.pid, 0);
    } catch {
      return true;
    }
  }, { label: 'sandbox session exit', timeoutMs: shutdownMs });
});

// The wrapper can die while the TUI is still starting, which is a bare `process.exit()`: the
// terminal safety hooks then tear the session down (and log it) from their own `exit` listener.
test('#443: an exit during TUI startup leaves no sandbox root behind', { timeout: 60_000 }, (t) => {
  const sandbox = makeSandbox(t, null);
  const moduleUrl = new URL('../../src/remote/sandbox.js', import.meta.url).href;
  const script = `const { runSandboxForeground } = await import(${JSON.stringify(moduleUrl)});
    await runSandboxForeground({ onFrame: (frame) => { if (JSON.stringify(frame).includes('REMOTE')) process.exit(42); } });`;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: sandbox.cwd,
    env: sandbox.env,
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(res.status, 42, res.stderr);
  assert.equal(fs.existsSync(sandbox.root), false, 'sandbox root was left behind');
});

test('#443: a sandbox root that cannot be made private is removed and refused', (t) => {
  let seen = null;
  const protectDir = (dir) => {
    seen = dir;
    assert.deepEqual(fs.readdirSync(dir), [], 'the ACL must come before any file');
    throw new Error('icacls failed');
  };
  assert.throws(() => createSandbox({ hostEnv: HOST_ENV, sessionDir: tempDir(t), protectDir }), /icacls failed/);
  assert.equal(fs.existsSync(seen), false);
});

test('#443: Discover takes installed utilities from the fixtures, never from the host', (t) => {
  const previous = { root: process.env.HM_SANDBOX_ROOT, path: process.env.PATH };
  const bin = tempDir(t);
  fs.writeFileSync(path.join(bin, process.platform === 'win32' ? 'rg.cmd' : 'rg'), '', { mode: 0o755 });
  process.env.HM_SANDBOX_ROOT = bin;
  process.env.PATH = bin;
  t.after(() => {
    process.env.PATH = previous.path;
    if (previous.root === undefined) delete process.env.HM_SANDBOX_ROOT;
    else process.env.HM_SANDBOX_ROOT = previous.root;
  });
  const catalog = buildDiscoverCatalog(
    { harnesses: [], utilities: sandboxUtilities('bundled-utils') },
    // The bundled catalog only: a cached remote registry on this machine must not change the result.
    { registry: loadBundledRegistry(), includeInstalledApps: true, includeInstalledHarnesses: true }
  );
  const items = Array.isArray(catalog) ? catalog : catalog.items;
  assert.ok(items.length > 10);
  assert.deepEqual(items.filter((i) => i.alreadyInstalled).map((i) => i.id).sort(), ['util-fd', 'util-uv']);
});

test('#443: bundled-utils includes the harnesses that own the bundled copies', async () => {
  const { harnesses } = await buildSandboxServices('bundled-utils').scanHostHarnesses();
  const ids = new Set(harnesses.filter((h) => h.installed).map((h) => h.id));
  for (const util of sandboxUtilities('bundled-utils')) assert.ok(ids.has(util.bundledByHarnessId), util.id);
});

test('#443: the child env fixes the icon mode before startup can scan for fonts', (t) => {
  assert.equal(makeSandbox(t, null).env.HM_ICONS, 'unicode');
  const explicit = createSandbox({ hostEnv: { HM_ICONS: ' ASCII ' }, sessionDir: tempDir(t) });
  t.after(() => explicit.remove());
  assert.equal(explicit.env.HM_ICONS, 'ascii');
});

test('#443: a sandbox child that was already cancelled starts no session', (t) => {
  const sandbox = createSandbox({ sessionDir: tempDir(t) });
  t.after(() => sandbox.remove());
  const moduleUrl = new URL('../../src/remote/sandbox.js', import.meta.url).href;
  const script = `const { runSandboxForeground } = await import(${JSON.stringify(moduleUrl)});
    await runSandboxForeground({ signal: AbortSignal.abort() }).catch((e) => process.stdout.write(e.name));`;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: sandbox.env, cwd: sandbox.cwd, encoding: 'utf8', timeout: 20_000 });
  assert.equal(res.stdout, 'AbortError', res.stderr);
  assert.equal(fs.existsSync(sandbox.root), false);
});

test('#443: automatic icon mode does not scan host terminal profiles', () => {
  const { resolveIconMode } = buildSandboxServices(null);
  assert.equal(resolveIconMode('auto', null, { env: {} }).mode, 'unicode');
  assert.equal(resolveIconMode(undefined, 'auto', { env: {} }).mode, 'unicode');
  assert.equal(resolveIconMode('auto', 'ascii', { env: {} }).mode, 'ascii');
  assert.equal(resolveIconMode('nerd', null, { env: {} }).mode, 'nerd');
});

test('#443 E2E: a refused browser action is not reported as opened', { timeout: scenarioTimeoutMs(9) }, (t) =>
  runScenario(t, 'offline', (remote) => {
    remote('action', 'tab', 'discover');
    const refusals = () => JSON.parse(remote('state', '--json')).notice?.text || '';
    remote('key', 'o');
    const first = refusals();
    assert.match(first, /^Could not open http/);
    // Use a different discover item that also has Open homepage in browser action.
    remote('key', 'down');
    remote('key', 'o');
    const second = refusals();
    assert.match(second, /^Could not open http/);
    assert.notEqual(second, first);
    const screen = remote('screen');
    assert.match(screen, /Could not open/);
    assert.ok(screen.includes(second), `the screen does not show "${second}":\n${screen}`);
    assert.doesNotMatch(screen, /Opened http/);
  }, ['--remote-allow-mutations'])
);

test('#443: refused services that are called synchronously answer synchronously', () => {
  const services = buildSandboxServices(null);
  for (const name of ['cleanLeftoverArtifacts', 'launchDesktopApp']) {
    const res = services[name]();
    assert.equal(res.ok, false, name);
    assert.match(res.error, /sandbox/i, name);
    assert.match(res.errors[0].error, /sandbox/i, name);
  }
});
