#!/usr/bin/env node
// Synchronized multi-OS fleet contact sheet (#445): drive one scripted `hm remote` journey against
// several targets in lockstep, then write a redacted HTML contact sheet and diff report.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getAppVersion } from '../src/app-version.js';
import { callRemote, resolveRemoteTarget } from '../src/remote/client.js';
import { ensurePrivateDir, parseViewportSize } from '../src/remote/protocol.js';
import { resolveSafeExternalCommand } from '../src/safe-env.js';
import { renderAnsiToPng } from '../src/remote/ansi-render.js';
import {
  assertSafeOutputDir,
  buildChildEnv,
  buildSandboxEnv,
  getHostUserPathTokens,
  spawnOwnedHeadlessServer,
  spawnOwnedWslHeadlessServer,
  resolveWslPathInDistro,
  resolveTrustedWslExe,
} from './smoke-remote.mjs';
import { createSandboxFixture, redactSmokeText } from './lib/smoke-remote-core.mjs';
import {
  FLEET_BUNDLE_SCHEMA,
  FLEET_JOURNEY,
  checkFrame,
  checkState,
  compareFleet,
  formatDiffMarkdown,
  formatFleetHelp,
  highlightedSvg,
  hostRedactTokens,
  parseBaselineBundle,
  parseFleetArgs,
  redactAnsiFrame,
  redactState,
  redactText,
  renderContactSheet,
} from './lib/fleet-core.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HM_BIN = path.join(REPO_ROOT, 'bin', 'hm.js');
const IDLE_TIMEOUT_MS = 20_000;
const SETTLE_MS = 150;
const MAX_BASELINE_BYTES = 32 * 1024 * 1024;
const DOCKER_SANDBOX_RE = /^\/tmp\/hm-fleet\.[A-Za-z0-9]+$/;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function httpSession(session, signal) {
  const target = resolveRemoteTarget({ url: session.httpUrl, token: session.token, allowInsecureHttp: session.allowInsecureHttp });
  return (method, params = {}, { cleanup = false } = {}) =>
    callRemote(target, method, params, { timeoutMs: IDLE_TIMEOUT_MS + 5000, signal: cleanup ? null : signal });
}

/** Quit politely, then make sure the owned process is gone. */
export async function stopOwned(server, call) {
  if (!server.isExited()) {
    await call('quit', {}, { cleanup: true }).catch(() => {});
    if (!(await server.waitForExit(2000))) {
      await server.forceKill();
      if (!(await server.waitForExit(1000))) {
        throw new Error('headless session did not exit; left its files in place');
      }
    }
  }
}

async function startLocal(_spec, { viewport, signal, skipRefresh }) {
  const fixture = createSandboxFixture(os.tmpdir());
  try {
    const server = await spawnOwnedHeadlessServer({
      ...viewport,
      full: true,
      skipRefresh,
      env: buildSandboxEnv(fixture),
      cwd: fixture.workspaceDir,
      signal,
    });
    const call = httpSession(server.session, signal);
    return {
      call,
      secrets: [server.session.token, fixture.canaryToken, fixture.rootDir],
      close: async () => {
        await stopOwned(server, call);
        fixture.cleanup();
      },
    };
  } catch (err) {
    fixture.cleanup();
    throw err;
  }
}

/** The launcher exiting says nothing about the Linux server, so look for its PID and start time. */
export async function assertWslExited({ pid, startTime }, sh) {
  const fail = () => new Error(`could not confirm that the WSL session (PID ${pid}) exited; left its files in place`);
  if (!Number.isInteger(pid) || pid <= 0 || !startTime) throw fail();
  const res = await sh(`if [ -e /proc/${pid}/stat ]; then awk '{sub(/^.*\\) /, ""); print $20}' /proc/${pid}/stat; else echo gone; fi`);
  const seen = res.stdout.trim();
  if (res.status !== 0 || !seen || seen === startTime) throw fail();
}

async function startWsl(spec, { viewport, signal }) {
  const env = buildChildEnv(process.env, [
    ['HM_REMOTE_URL', null],
    ['HM_REMOTE_TOKEN', null],
  ]);
  const wslBinPath = await resolveWslPathInDistro(HM_BIN, { distro: spec.distro, env, signal });
  const server = await spawnOwnedWslHeadlessServer({ ...viewport, wslBinPath, distro: spec.distro, env, signal });
  const call = httpSession(server.session, signal);
  return {
    call,
    secrets: [server.session.token],
    close: async () => {
      await stopOwned(server, call);
      await assertWslExited(server, (script) =>
        runCommand(resolveTrustedWslExe(), [...(spec.distro ? ['-d', spec.distro] : []), '-e', 'sh', '-c', script], { timeoutMs: 5000 })
      );
      if (!(await server.cleanupDir())) throw new Error('could not remove the WSL session cache directory');
    },
  };
}

export async function startUrl(spec, { viewport, signal, addSecrets, addHosts = () => {}, claimSession = () => true, env = process.env }) {
  const token = String(env[spec.tokenEnv] || '').trim();
  // The variable name is not echoed: a token passed to --token-env by mistake would end up here.
  if (!token) throw new Error(`Set the --token-env variable to the bearer token for target "${spec.label}".`);
  const { hostname } = new URL(spec.url);
  // Registered before the first request: its error message may echo either one.
  addSecrets([token]);
  if (!/^(127\.|localhost$|\[::1\]$)/.test(hostname)) addHosts([hostname.replace(/^\[|\]$/g, '')]);
  // `parseFleetArgs` already refused a cleartext non-loopback URL without --allow-insecure-http.
  const call = httpSession({ httpUrl: spec.url, token, allowInsecureHttp: true }, signal);
  const info = await call('info');
  if (info.readonly) throw new Error('Session is read-only; the journey needs to send keys.');
  // Without these, typing at a keyboard or a racing client cannot be detected before a key lands.
  if (!info.conditionalInput || !info.headless) {
    throw new Error('--url needs a headless session from this hm version or later (`hm remote spawn --http --full`).');
  }
  // Two URLs (loopback and LAN, say) can reach one TUI, which would then receive every key twice.
  if (!claimSession(JSON.stringify([token, info.pid, info.environmentId, info.startedAt]))) {
    throw new Error('Same session as another --url target.');
  }
  const before = await call('state');
  // The journey presses Escape, which would discard an open draft or filter.
  if (before.activeModal || before.filtering || before.filter) {
    throw new Error('Session has an open modal or filter; close it before attaching.');
  }
  const original = parseViewportSize(info.cols, info.rows);
  if (!original.ok) {
    throw new Error(`Session size ${info.cols}x${info.rows} could not be restored afterwards; resize it first.`);
  }
  return {
    call,
    size: { cols: original.cols, rows: original.rows },
    // The session belongs to someone else: put its size back, never quit it.
    close: async () => {
      // Conditional on our own size: if someone resized it since, theirs wins.
      await call('resize', { cols: original.cols, rows: original.rows, ifCols: viewport?.cols, ifRows: viewport?.rows }, { cleanup: true });
    },
  };
}

function findDocker() {
  const found = resolveSafeExternalCommand('docker', { cwd: REPO_ROOT });
  if (!found) throw new Error('docker was not found on PATH outside this checkout.');
  return found;
}

function runCommand(exe, args, { input = '', signal = null, timeoutMs = 40_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, {
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      signal: signal || undefined,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d) => {
      if (stdout.length < 4 * 1024 * 1024) stdout += d;
    });
    child.stderr.setEncoding('utf8').on('data', (d) => {
      if (stderr.length < 4096) stderr += d;
    });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

const runDocker = async (args, opts) => runCommand(findDocker(), args, opts);

function remoteCliArgs(method, params) {
  if (method === 'screen') return ['screen', '--ansi'];
  if (method === 'key') return ['key', params.key];
  if (method === 'resize') return ['resize', String(params.cols), String(params.rows)];
  if (method === 'wait') return ['wait', '--idle', '--timeout', `${params.timeoutMs}ms`];
  return [method];
}

// Every process of ours inherits the unique sandbox HOME, which identifies it without trusting a PID.
// Exit 3 means the scan itself cannot work, which must not read as "nothing running".
const LIST_SANDBOX_PIDS =
  'command -v tr >/dev/null && command -v grep >/dev/null && [ -r /proc/self/environ ] || exit 3; ' +
  'for p in /proc/[0-9]*; do ' +
  'if cat "$p/environ" >/dev/null 2>&1; then tr "\\0" "\\n" 2>/dev/null < "$p/environ" | grep -qx "HOME=$1" && echo "${p#/proc/}"; ' +
  // Our own live process that cannot be read might be the session; a vanished PID or a zombie cannot.
  'elif [ -O "$p" ] && [ -r "$p/status" ] && ! grep -q "^State:[[:space:]]*Z" "$p/status" 2>/dev/null; then exit 4; fi; ' +
  'done; true';

/**
 * Wait for the session to exit, then remove the sandbox. Nothing is force-killed: a PID can be reused
 * between two `docker exec` calls, so a survivor is reported and its directory left in place.
 */
async function removeDockerSandbox(exec, container, dir, polls, quit) {
  for (let i = 0; ; i++) {
    const res = await exec(['exec', container, 'sh', '-c', LIST_SANDBOX_PIDS, 'sh', dir]);
    if (res.status !== 0) throw new Error(`could not list processes in container ${container}; left ${dir} in place`);
    if (!res.stdout.trim()) break;
    if (i >= polls) {
      throw new Error(`session in container ${container} did not exit (PID ${res.stdout.trim().split(/\s+/).join(', ')}); left ${dir} in place`);
    }
    // A server still starting up misses the first quit.
    if (i % 5 === 4) await quit();
    await sleep(200);
  }
  const res = await exec(['exec', container, 'rm', '-rf', '--', dir]);
  if (res.status !== 0) throw new Error(`could not remove ${dir} in container ${container}`);
}

/** Containers publish no port, so every call goes through `docker exec ... hm remote`. */
export async function startDocker(spec, { viewport, signal, skipRefresh = false, exec = runDocker, exitPolls = 15 }) {
  const must = async (args, opts) => {
    const res = await exec(args, opts);
    if (res.status !== 0) throw new Error(`docker ${args[0]} failed: ${(res.stderr || res.stdout).trim().slice(0, 300) || `exit ${res.status}`}`);
    return res.stdout;
  };
  const dir = (await must(['exec', spec.container, 'mktemp', '-d', '/tmp/hm-fleet.XXXXXX'], { signal })).trim();
  if (!DOCKER_SANDBOX_RE.test(dir)) throw new Error('Container did not return a usable sandbox directory.');
  const quit = () => exec([...base, 'quit', '--json']).catch(() => {});
  const removeDir = () => removeDockerSandbox(exec, spec.container, dir, exitPolls, quit);
  const envArgs = Object.entries({
    HOME: dir,
    XDG_CONFIG_HOME: `${dir}/.config`,
    XDG_CACHE_HOME: `${dir}/.cache`,
    XDG_DATA_HOME: `${dir}/.local/share`,
    HM_CONFIG_DIR: `${dir}/.config/harness-mgr`,
    HM_CACHE_DIR: `${dir}/.cache/harness-mgr`,
    CODEX_HOME: `${dir}/.codex`,
    HM_BACKUP_DIR: `${dir}/.config/harness-mgr/backups`,
    HM_NO_WELCOME: '1',
    // A container-level remote URL would redirect `hm remote` (including quit) to someone else's session.
    HM_REMOTE_URL: '',
    HM_REMOTE_TOKEN: '',
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
  }).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
  const hm = spec.hmPath.endsWith('.js') ? ['node', spec.hmPath] : [spec.hmPath];
  const base = ['exec', ...envArgs, '-w', dir, spec.container, ...hm, 'remote'];
  try {
    const seed = 'mkdir -p "$1/.config/harness-mgr" && cat > "$1/.config/harness-mgr/config.json"';
    await must(['exec', '-i', spec.container, 'sh', '-c', seed, 'sh', dir], {
      input: JSON.stringify({ welcomeCompleted: true, showWhatsNew: false, lastSeenVersion: '9.9.9', detectDesktopApps: false }),
      signal,
    });
    const raw = await must([...base, 'spawn', '--full', ...(skipRefresh ? ['--skip-refresh'] : []), '--cols', String(viewport.cols), '--rows', String(viewport.rows), '--json'], { signal });
    let spawned;
    try {
      spawned = JSON.parse(raw);
    } catch {
      // A parse error quotes its input, which holds the session token.
      throw new Error('Container session did not return valid JSON.');
    }
    const pid = spawned?.session?.pid;
    if (!Number.isInteger(pid) || pid <= 0) throw new Error('Container session did not report a PID.');
    const call = async (method, params = {}, { cleanup = false } = {}) => {
      const args = [...base, '--pid', String(pid), ...remoteCliArgs(method, params), '--json'];
      const res = await exec(args, { signal: cleanup ? null : signal });
      let data = null;
      try {
        data = JSON.parse(res.stdout);
      } catch {
        // Reported below.
      }
      // `wait` exits 1 on an idle timeout; any other nonzero exit is a failure.
      const timedOut = method === 'wait' && data?.matched === false;
      if (!data || (res.status !== 0 && !timedOut)) {
        throw new Error(`hm remote ${method} failed in container: ${(res.stderr || (data ? res.stdout : 'invalid output')).trim().slice(0, 300)}`);
      }
      return data;
    };
    return {
      call,
      // `spawn` omits the token unless asked (#495); redact it when an older hm still prints it.
      secrets: [spawned.session.token].filter(Boolean),
      close: async () => {
        await call('quit', {}, { cleanup: true }).catch(() => {});
        await removeDir();
      },
    };
  } catch (err) {
    // The server may be up even though its reply was lost; the sandbox's own descriptor finds it.
    await quit();
    try {
      await removeDir();
    } catch (cleanupErr) {
      throw new Error(`${err.message}; cleanup failed: ${cleanupErr.message}`);
    }
    throw err;
  }
}

const STARTERS = { local: startLocal, wsl: startWsl, url: startUrl, docker: startDocker };

/**
 * Run `fn` with every token variable removed from `process.env`, so no child process inherits one.
 * `fn` receives a copy that still has them. Windows names match case-insensitively.
 */
export async function withoutTokenVars(targets, fn, platform = process.platform) {
  const names = ['HM_REMOTE_TOKEN', ...targets.flatMap((t) => (t.tokenEnv ? [t.tokenEnv] : []))];
  const fold = (k) => (platform === 'win32' ? k.toLowerCase() : k);
  const callerEnv = { ...process.env };
  const removed = [];
  for (const name of names) {
    const key = Object.keys(process.env).find((k) => fold(k) === fold(name));
    if (key === undefined) continue;
    callerEnv[name] = process.env[key];
    removed.push([key, process.env[key]]);
    delete process.env[key];
  }
  // A second name may refer to an already removed key.
  for (const name of names) {
    const hit = removed.find(([key]) => fold(key) === fold(name));
    if (hit) callerEnv[name] = hit[1];
  }
  try {
    return await fn(callerEnv);
  } finally {
    for (const [key, value] of removed) process.env[key] = value;
  }
}

/**
 * The server counts every input as it arrives and flags a screen that may show typed text. Returns the
 * count; throws if it is not `expected` (when given), an input is in flight, or text was typed.
 */
async function assertExclusive(call, expected) {
  const tape = await call('record', { tail: 1 });
  const { generation, inFlight } = tape?.input || {};
  // Missing fields are not clearance.
  if (tape?.frame?.textEntry !== false || inFlight !== 0 || !Number.isInteger(generation) || (expected !== null && generation !== expected)) {
    throw new Error('Someone else is using the attached session (or it holds typed text); stopped without capturing.');
  }
  return generation;
}

/**
 * Run the journey on every target in lockstep: all targets finish a step before any starts the next.
 * A failing target is dropped and reported; the others carry on.
 */
export async function runFleet(options) {
  // Local sessions probe other installed tools, which must not see any token.
  return withoutTokenVars(options.targets, (callerEnv) => driveFleet(options, callerEnv));
}

async function driveFleet({ targets, viewport, journey = FLEET_JOURNEY, signal = null, starters = STARTERS, skipRefresh = false }, callerEnv) {
  const secrets = [...getHostUserPathTokens()];
  const hosts = hostRedactTokens();
  const addHosts = (list) => hosts.push(...list);
  const redactOpts = () => ({ extraTokens: secrets.filter(Boolean), hosts });
  const runs = targets.map((spec) => ({
    spec,
    session: null,
    modal: null, // the modal this run last left open
    seq: 0, // last remote input number seen on an attached session
    result: { label: spec.label, kind: spec.kind, os: null, appVersion: null, error: null, screens: {}, unreached: {} },
  }));
  const claimed = new Set();
  const claimSession = (id) => !claimed.has(id) && Boolean(claimed.add(id));
  const guard = async (run, fn) => {
    if (run.result.error) return;
    try {
      signal?.throwIfAborted();
      await fn();
    } catch (err) {
      run.result.error = redactText(err?.message || String(err), redactOpts());
      if (signal?.aborted && run.result.error.includes('cleanup failed')) console.error(`[fleet] ${run.spec.label}: ${run.result.error}`);
    }
  };
  const idle = async (call) => (await call('wait', { idle: true, timeoutMs: IDLE_TIMEOUT_MS }))?.matched !== false;
  try {
    await Promise.all(
      runs.map((run) =>
        guard(run, async () => {
          const addSecrets = (list) => secrets.push(...list);
          run.session = await starters[run.spec.kind](run.spec, { viewport, signal, addSecrets, addHosts, claimSession, skipRefresh, env: callerEnv });
          addSecrets(run.session.secrets || []);
          const { call } = run.session;
          const info = await call('info');
          const env = info.environment || {};
          const optedOut = info.systemInfoOptedOut || env.systemInfoOptedOut;
          run.result.os = optedOut ? null : redactText([env.osFamily || env.platform, env.arch].filter(Boolean).join(' '), redactOpts()) || null;
          run.result.appVersion = redactText(String(info.appVersion || ''), redactOpts()) || null;
          const attached = run.spec.kind === 'url';
          const startSeq = attached ? await assertExclusive(call, null) : 0;
          const seen = run.session.size;
          const resized = await call('resize', { ...viewport, ...(seen ? { ifCols: seen.cols, ifRows: seen.rows } : {}) });
          if (resized?.resized === false) throw new Error('Someone else resized the attached session; stopped.');
          await idle(call);
          // Only our resize may have arrived since.
          if (attached) run.seq = await assertExclusive(call, startSeq + 1);
        })
      )
    );
    for (const step of journey) {
      await Promise.all(
        runs.map((run) =>
          guard(run, async () => {
            const { call } = run.session;
            if (run.spec.kind === 'url') {
              await assertExclusive(call, run.seq);
              const now = await call('state');
              if (now.filtering || now.filter || (now.activeModal ?? null) !== run.modal) {
                throw new Error('Someone else is using the attached session; stopped sending keys to it.');
              }
            }
            for (const key of step.keys) {
              if (run.spec.kind !== 'url') {
                await call('key', { key });
                continue;
              }
              // The server refuses the key atomically if anything else arrived since `ifSeq`.
              await call('key', { key, ifSeq: run.seq });
              run.seq++;
            }
            await sleep(SETTLE_MS);
            const settled = await idle(call);
            const [state, screen] = await Promise.all([call('state'), call('screen', { ansi: true })]);
            // Checked after the capture, so a frame with someone else's input in it is never stored.
            if (run.spec.kind === 'url') await assertExclusive(call, run.seq);
            checkState(state);
            const modal = state.activeModal ?? null;
            // A modal or filter this step did not open is someone's work: the next Escape would discard it.
            if (run.spec.kind === 'url' && (state.filtering || state.filter || (modal !== null && modal !== (step.expect?.activeModal ?? null)))) {
              throw new Error('Someone else is using the attached session; stopped sending keys to it.');
            }
            run.modal = modal;
            if (typeof screen?.text !== 'string' || !screen.text) throw new Error('Target returned no screen text.');
            // Both replies must show the destination: someone else can drive an attached session between them.
            const wrong = Object.entries(step.expect || {}).flatMap(([k, v]) =>
              [state, screen].filter((r) => (r[k] ?? null) !== v).map((r) => `expected ${k}=${v}, got ${r[k] ?? null}`)
            );
            for (const r of [state, screen]) {
              if (r.cols !== viewport.cols || r.rows !== viewport.rows) {
                wrong.push(`expected size ${viewport.cols}x${viewport.rows}, got ${r.cols}x${r.rows}`);
              }
            }
            if (wrong.length) {
              // Never file another screen under this step's name.
              run.result.unreached[step.id] = redactText([...new Set(wrong)].join('; '), redactOpts());
              return;
            }
            checkFrame(screen.text, viewport);
            run.result.screens[step.id] = {
              settled,
              state: redactState(state, redactOpts()),
              ansi: redactAnsiFrame(screen.text, redactOpts()),
            };
          })
        )
      );
    }
  } finally {
    await Promise.all(
      runs.map((run) =>
        run.session?.close().catch((err) => {
          const note = `cleanup failed: ${redactText(err?.message || String(err), redactOpts())}`;
          run.result.error = run.result.error ? `${run.result.error}; ${note}` : note;
          // An interrupted run returns no report, so this is the only place the operator can see it.
          if (signal?.aborted) console.error(`[fleet] ${run.spec.label}: ${note}`);
        })
      )
    );
  }
  signal?.throwIfAborted();
  return {
    schema: FLEET_BUNDLE_SCHEMA,
    appVersion: getAppVersion(),
    createdAt: new Date().toISOString(),
    viewport,
    journey: journey.map((s) => ({ id: s.id, title: s.title, keys: [...s.keys] })),
    targets: runs.map((r) => r.result),
  };
}

/** One non-blocking descriptor, read at most limit + 1 bytes: the file may grow or be swapped under us. */
export function readBounded(file, maxBytes) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error('Baseline bundle must be a regular file.');
    const buf = Buffer.alloc(maxBytes + 1);
    let length = 0;
    for (let n = 1; n && length < buf.length; length += n) n = fs.readSync(fd, buf, length, buf.length - length, null);
    if (length > maxBytes) throw new Error(`Baseline bundle is larger than ${maxBytes} bytes.`);
    return buf.toString('utf8', 0, length);
  } finally {
    fs.closeSync(fd);
  }
}

export function loadBaseline(baselinePath, secrets = []) {
  let file = path.resolve(baselinePath);
  if (fs.statSync(file).isDirectory()) file = path.join(file, 'bundle.json');
  return parseBaselineBundle(readBounded(file, MAX_BASELINE_BYTES), {
    extraTokens: [...getHostUserPathTokens(), ...secrets.filter(Boolean)],
    hosts: hostRedactTokens(),
  });
}

const LOCK_NAME = '.hm-fleet-lock';

/**
 * 0700 through an open handle, so a symlink swapped in after our checks is never followed. Windows has no
 * file modes and `icacls` takes only a path, so there the directory must sit where other users cannot
 * swap it (the user profile) before it gets a current-user-only ACL.
 */
export function makeDirPrivate(dir, platform = process.platform) {
  if (platform === 'win32') {
    const real = fs.realpathSync.native(dir).toLowerCase();
    const home = `${fs.realpathSync.native(os.homedir()).toLowerCase()}${path.sep}`;
    if (!real.startsWith(home)) throw new Error('On Windows, --out must be inside your user profile.');
    ensurePrivateDir(dir);
    return;
  }
  const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    if (fs.fstatSync(fd).uid !== process.getuid()) throw new Error('--out must be a directory you own.');
    fs.fchmodSync(fd, 0o700);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Claim a new or empty output directory until `release()`. The exclusive lock file stops two runs from
 * mixing their output; leftovers from an earlier run would be shared along with the new report.
 */
export function reserveOutputDir(dirPath) {
  const root = assertSafeOutputDir(dirPath);
  const used = () => new Error('--out must be a new or empty directory.');
  const lock = path.join(root, LOCK_NAME);
  if (fs.readdirSync(root).length) throw used();
  makeDirPrivate(root);
  try {
    fs.writeFileSync(lock, `${process.pid}\n`, { flag: 'wx', mode: 0o600 });
  } catch (err) {
    throw err?.code === 'EEXIST' ? used() : err;
  }
  const identity = () =>
    [root, lock].map((p) => {
      const st = fs.lstatSync(p, { bigint: true });
      return `${st.dev}:${st.ino}`;
    }).join();
  const claimed = identity();
  const owned = () => {
    try {
      return identity() === claimed;
    } catch {
      return false;
    }
  };
  // Never touch a directory that replaced ours.
  const release = () => {
    if (owned()) fs.rmSync(lock, { force: true });
  };
  if (fs.readdirSync(root).length !== 1) {
    release();
    throw used();
  }
  const assertOwned = () => {
    if (!owned()) throw new Error('Output directory was replaced during the run; nothing more was written.');
  };
  return { root, release, assertOwned };
}

/** Throws once `dir` is no longer the directory that was created. */
export function dirGuard(dir) {
  const identity = () => {
    const st = fs.lstatSync(dir, { bigint: true });
    return st.isDirectory() ? `${st.dev}:${st.ino}` : '';
  };
  const claimed = identity();
  return () => {
    if (!claimed || identity() !== claimed) throw new Error('Output directory was replaced during the run; nothing more was written.');
  };
}

const NO_HARDLINK_CODES = new Set(['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM', 'EISDIR']);

/** Atomically create `dest` with mode 0600. Unlike rename, link fails when the name already exists. */
export function publishExclusive(dest, content, check, link = fs.linkSync) {
  check();
  const tmp = path.join(path.dirname(dest), `.hm-fleet-${crypto.randomBytes(6).toString('hex')}.tmp`);
  fs.writeFileSync(tmp, content, { flag: 'wx', mode: 0o600 });
  try {
    link(tmp, dest);
  } catch (err) {
    if (!NO_HARDLINK_CODES.has(err?.code)) throw err;
    // exFAT and some network shares: still exclusive, just not atomic.
    fs.writeFileSync(dest, content, { flag: 'wx', mode: 0o600 });
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** Rendering takes seconds, so it happens in a private directory; ownership is checked afterwards. */
export async function publishPng(dest, check, render) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-fleet-png-'));
  try {
    const tmp = path.join(tmpDir, 'frame.png');
    await render(tmp);
    publishExclusive(dest, fs.readFileSync(tmp), check);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/** Write bundle.json, per-target frames, index.html, and the diff report (all mode 0600). */
export async function writeFleetOutput(outDir, bundle, report, baseline = null, { png = false, signal = null, reservation = null } = {}) {
  const held = reservation || reserveOutputDir(outDir);
  try {
    return await writeInto(held, bundle, report, baseline, { png, signal });
  } finally {
    if (!reservation) held.release();
  }
}

async function writeInto({ root, assertOwned }, bundle, report, baseline, { png, signal }) {
  assertOwned();
  for (const target of bundle.targets) {
    const dir = assertSafeOutputDir(path.join(root, target.label), { expectedParentDir: root });
    const sameDir = dirGuard(dir);
    const check = () => {
      assertOwned();
      sameDir();
    };
    for (const [step, screen] of Object.entries(target.screens)) {
      signal?.throwIfAborted();
      const write = (ext, content) => publishExclusive(path.join(dir, `${step}.${ext}`), content, check);
      write('state.json', `${JSON.stringify(screen.state, null, 2)}\n`);
      write('ansi', screen.ansi);
      write('svg', highlightedSvg(screen.ansi, bundle.viewport));
      if (png) {
        await publishPng(path.join(dir, `${step}.png`), check, (tmp) => renderAnsiToPng(screen.ansi, tmp, { ...bundle.viewport, signal }));
      }
    }
  }
  const write = (name, content) => publishExclusive(path.join(root, name), content, assertOwned);
  write('bundle.json', `${JSON.stringify(bundle, null, 2)}\n`);
  write('diff-report.json', `${JSON.stringify(report, null, 2)}\n`);
  write('diff-report.md', formatDiffMarkdown(bundle, report));
  write('index.html', renderContactSheet(bundle, report, baseline));
  signal?.throwIfAborted();
  return root;
}

export async function main(argv = process.argv.slice(2), { capture = runFleet } = {}) {
  const cli = parseFleetArgs(argv);
  if (cli.error) {
    console.error(`[fleet] Error: ${cli.error}`);
    return 2;
  }
  if (cli.help) {
    console.log(formatFleetHelp());
    return 0;
  }
  const abort = new AbortController();
  let interrupted = 0;
  const onSignal = (sig) => {
    const code = sig === 'SIGTERM' ? 143 : 130;
    if (interrupted) process.exit(code);
    interrupted = code;
    abort.abort();
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  let reservation = null;
  try {
    // Check inputs first: a bad baseline or used --out must fail before any session starts.
    const tokens = cli.targets.map((t) => (t.kind === 'url' ? String(process.env[t.tokenEnv] || '').trim() : ''));
    const baseline = cli.baseline ? loadBaseline(cli.baseline, tokens) : null;
    const size = (v) => `${v.cols}x${v.rows}`;
    if (baseline && size(baseline.viewport) !== size(cli.viewport)) {
      throw new Error(`Baseline was captured at ${size(baseline.viewport)}; pass --viewport ${size(baseline.viewport)}.`);
    }
    reservation = reserveOutputDir(cli.outDir || fs.mkdtempSync(path.join(os.tmpdir(), 'hm-fleet-')));
    const outDir = reservation.root;
    const bundle = await capture({ targets: cli.targets, viewport: cli.viewport, signal: abort.signal, skipRefresh: cli.skipRefresh });
    const report = compareFleet(bundle, baseline);
    // The PNG renderer is a browser process: it gets no token either.
    await withoutTokenVars(cli.targets, () =>
      writeFleetOutput(outDir, bundle, report, baseline, { png: cli.png, signal: abort.signal, reservation })
    );
    const failed = bundle.targets.filter((t) => t.error);
    const unmatched = Boolean(baseline) && report.baselineCompared === 0;
    if (unmatched) console.error('[fleet] No capture matched the baseline by target label and step; nothing was compared.');
    const incomplete = unmatched || report.missingBaseline.length > 0;
    const ok = failed.length === 0 && !(cli.failOnDiff && (report.total > 0 || incomplete));
    if (cli.json) {
      console.log(
        JSON.stringify(
          {
            ok,
            outDir,
            targets: bundle.targets.map((t) => ({ label: t.label, kind: t.kind, error: t.error, screens: Object.keys(t.screens).length })),
            crossTargetDiffs: report.crossTarget.length,
            baselineDiffs: baseline ? report.baseline.length : null,
            missingBaseline: baseline ? report.missingBaseline.length : null,
          },
          null,
          2
        )
      );
    } else {
      for (const t of bundle.targets) {
        console.log(`${t.error ? 'FAIL' : 'ok  '} ${t.label}: ${t.error || `${Object.keys(t.screens).length} screen(s)`}`);
      }
      for (const u of report.unreached) console.log(`warn ${u.target}: ${u.step} not reached (${u.reason})`);
      console.log(`Cross-target diffs: ${report.crossTarget.length}${baseline ? `, baseline diffs: ${report.baseline.length}` : ''}`);
      console.log(`Contact sheet: ${path.join(outDir, 'index.html')}`);
    }
    return ok ? 0 : 1;
  } catch (err) {
    if (interrupted) return interrupted;
    console.error(`[fleet] Fatal: ${redactSmokeText(err?.message || String(err), { extraTokens: getHostUserPathTokens() })}`);
    return 1;
  } finally {
    reservation?.release();
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

function isDirectExecution() {
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  process.exitCode = await main();
}
