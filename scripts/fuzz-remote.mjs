#!/usr/bin/env node
// Seeded TUI chaos fuzzer (#444). Drives a sandboxed headless `hm` over remote control, checks
// universal invariants after every step, and shrinks any failure to a minimal replay tape.
// Zero runtime npm dependencies (Node >= 20, ESM, shell: false).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { writeFileAtomic } from '../src/fs-safe.js';
import { renderAnsiToSvg } from '../src/remote/ansi-render.js';
import { callRemote, resolveRemoteTarget, watchRemoteEvents } from '../src/remote/client.js';
import { encodeKeySpec, parseViewportSize } from '../src/remote/protocol.js';
import { readBoundedFile } from '../src/cli/remote.js';
import { MAX_TAPE_BYTES, computeStateHash, parseTape, sha256Short } from '../src/remote/recorder.js';
import { BASE_SIZE, MOUSE_ACTIONS, buildFuzzTape, checkFrame, generateActions, redactSnapshot, shrinkActions } from './lib/fuzz-remote-core.mjs';

const TARGET = fileURLToPath(new URL('./lib/fuzz-remote-target.mjs', import.meta.url));
const DEFAULT_SEED = 444;
const DEFAULT_STEPS = 200;
const START_TIMEOUT_MS = 30_000;
const RPC_TIMEOUT_MS = 20_000;
const EXIT_GRACE_MS = 5000;
const UNWIND_MAX_ESC = 12;
// Keeps every repro tape under the size `hm remote replay` accepts.
const MAX_STEPS = 20_000;
const CANARY = ['HM', 'FUZZ', 'CANARY', 'SECRET', '5d1c9a'].join('_');

const HELP = `Usage: node scripts/fuzz-remote.mjs [--sandbox] [--seed <N>] [--steps <M>] [options]

  --sandbox        Isolated temp home with fixture inventory (the only mode, and the default)
  --seed <N>       Seed for the action sequence (default: ${DEFAULT_SEED})
  --steps <M>      Number of actions, 1..${MAX_STEPS} (default: ${DEFAULT_STEPS})
  --out <dir>      Where to write the repro tape and snapshots on failure (default: a new temp dir)
  --replay <tape>  Run the actions of a saved repro tape instead of generating them
  --json           Print one JSON report to stdout
  -h, --help       Show this help

Exit codes: 0 clean, 1 invariant failure, 2 usage error.`;

export function parseFuzzArgs(argv) {
  const opts = { seed: DEFAULT_SEED, steps: DEFAULT_STEPS, outDir: null, replay: null, json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const [flag, inline] = argv[i].split(/=(.*)/s);
    if (flag === '--sandbox') continue;
    if (flag === '--json') opts.json = true;
    else if (flag === '--help' || flag === '-h') opts.help = true;
    else if (['--seed', '--steps', '--out', '--replay'].includes(flag)) {
      const value = inline ?? argv[++i];
      if (!value || value.startsWith('--')) return { error: `Option \`${flag}\` requires a value.` };
      if (flag === '--out') opts.outDir = path.resolve(value);
      else if (flag === '--replay') opts.replay = path.resolve(value);
      else {
        const n = /^\d{1,10}$/.test(value) ? Number(value) : NaN;
        const [min, max] = flag === '--seed' ? [0, 0xffffffff] : [1, MAX_STEPS];
        if (!(n >= min && n <= max)) return { error: `Invalid ${flag} value. Expected an integer ${min}..${max}.` };
        opts[flag.slice(2)] = n;
      }
    } else return { error: `Unknown argument "${argv[i]}". Run with --help for usage.` };
  }
  return opts;
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Wait for `promise` at most `ms`, without leaving a timer that holds the process open. */
function within(promise, ms) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const redact = (text) => redactSnapshot(text, [CANARY, os.homedir()]);

function sandboxEnv(root) {
  const home = path.join(root, 'home');
  const env = {
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(root, 'config'),
    XDG_CACHE_HOME: path.join(root, 'cache'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    HM_CONFIG_DIR: path.join(root, 'config'),
    HM_CACHE_DIR: path.join(root, 'cache'),
    HM_BACKUP_DIR: path.join(root, 'backups'),
    CODEX_HOME: path.join(home, '.codex'),
    // An empty PATH directory: no real tool is discoverable.
    PATH: path.join(root, 'bin'),
    TERM: 'xterm-256color',
    HM_NO_WELCOME: '1',
    HM_FUZZ_CANARY: CANARY,
    HM_FUZZ_REAL_HOME: os.homedir(),
  };
  // Windows needs these to run icacls on the private session directory and to find temp space.
  for (const key of ['SystemRoot', 'SYSTEMROOT', 'windir', 'SystemDrive', 'ComSpec', 'TEMP', 'TMP', 'TMPDIR', 'USERNAME', 'USERDOMAIN']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

function groupAlive(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/** Start one sandboxed TUI process and return the handle `runActions` drives. */
export async function startSandboxSession({ cols, rows } = BASE_SIZE) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-fuzz-'));
  for (const name of ['home', 'config', 'cache', 'workspace', 'bin']) fs.mkdirSync(path.join(root, name), { mode: 0o700 });
  const posix = process.platform !== 'win32';
  const child = spawn(process.execPath, [TARGET, String(cols), String(rows), root], {
    cwd: path.join(root, 'workspace'),
    env: sandboxEnv(root),
    shell: false,
    windowsHide: true,
    // Own process group, so anything it leaves behind can be found after it exits.
    detached: posix,
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk).slice(-4000);
  });
  let exit = null;
  const exited = new Promise((resolve) => {
    child.once('exit', (code, signal) => {
      exit = { code, signal };
      resolve();
    });
    // A failed spawn emits only `error`; without a listener it would take the fuzzer down.
    child.on('error', (err) => {
      if (child.pid) return;
      exit = { code: 1, signal: null };
      stderr = err.message;
      resolve();
    });
  });
  const watcher = new AbortController();
  let socketPath = null;
  const cleanup = () => {
    process.off('exit', onParentExit);
    watcher.abort();
    if (socketPath) fs.rmSync(socketPath, { force: true });
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
  const onParentExit = () => {
    child.kill('SIGKILL');
    cleanup();
  };
  process.on('exit', onParentExit);

  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Sandbox TUI did not start in time')), START_TIMEOUT_MS);
      child.once('message', () => {
        clearTimeout(timer);
        resolve();
      });
      exited.then(() => {
        clearTimeout(timer);
        reject(new Error(`Sandbox TUI exited during startup (code ${exit.code}): ${redact(stderr.trim())}`));
      });
    });
    const target = resolveRemoteTarget({ pid: String(child.pid), sessionDir: path.join(root, 'cache', 'remote') });
    if (posix) socketPath = target.ipcEndpoint || null;
    let watchedEvents = 0;
    Promise.resolve(watchRemoteEvents(target, () => watchedEvents++, { signal: watcher.signal })).catch(() => {});

    let askId = 0;
    const askPaint = async () => {
      const id = ++askId;
      let onMessage;
      const reply = new Promise((resolve) => {
        onMessage = (message) => message?.id === id && resolve(message);
        child.on('message', onMessage);
        child.send({ id }, (err) => err && resolve(null));
      });
      const answer = await within(reply, RPC_TIMEOUT_MS);
      child.off('message', onMessage);
      if (!answer) throw new Error('Sandbox TUI did not answer the paint check');
      return answer.paint;
    };

    return {
      badPaint: askPaint,
      call: (method, params = {}) => callRemote(target, method, params, { timeoutMs: RPC_TIMEOUT_MS }),
      watchedEvents: () => watchedEvents,
      /** `null` while running. Waits up to `ms` for an exit that is already under way. */
      async exited(ms = 0) {
        if (!exit && ms) await within(exited, ms);
        return exit && { ...exit, stderr: stderr.trim() };
      },
      async stop() {
        const orphans = [];
        watcher.abort();
        const diedEarly = Boolean(exit);
        let acknowledged = false;
        if (!exit) {
          acknowledged = await callRemote(target, 'quit', {}, { timeoutMs: 3000 }).then(() => true, () => false);
          await within(exited, EXIT_GRACE_MS);
        }
        if (!exit) {
          orphans.push('TUI process ignored quit');
          child.kill('SIGKILL');
          await exited;
        }
        if (posix && groupAlive(child.pid)) {
          await delay(500);
          if (groupAlive(child.pid)) {
            orphans.push('child process outlived the TUI');
            process.kill(-child.pid, 'SIGKILL');
          }
        }
        cleanup();
        // An exit that never acknowledged `quit` happened on its own.
        const bad = diedEarly || (!orphans.length && (!acknowledged || exit.code !== 0));
        const crash = bad ? `TUI ${diedEarly ? 'exited before shutdown' : 'failed on shutdown'} with ${exit.signal || `code ${exit.code}`}: ${redact(stderr.trim())}` : null;
        return { orphans, crash };
      },
    };
  } catch (err) {
    child.kill('SIGKILL');
    cleanup();
    throw err;
  }
}

/** Send one action input by input, checking the frame after each so nothing hides inside a burst. */
async function applyAction(action, send) {
  if (action.type === 'resize') return send('resize', { cols: action.cols, rows: action.rows });
  if (action.type === 'mouse') return send('mouse', { action: action.action, col: action.col, row: action.row });
  if (action.type === 'keys') {
    let checked = null;
    for (const key of action.keys) {
      checked = await send('key', { key });
      if (checked.violation) break;
    }
    return checked;
  }
  // A too-small terminal swallows Esc by design, so unwind at the base size.
  let checked = await send('resize', { ...BASE_SIZE });
  for (let i = 0; !checked.violation && (checked.state.activeModal || checked.state.filtering); i++) {
    if (i === UNWIND_MAX_ESC) {
      const open = checked.state.activeModal || 'filter input';
      return { violation: { id: 'esc-unwind', detail: `${open} still open after ${UNWIND_MAX_ESC} Esc presses` } };
    }
    checked = await send('key', { key: 'escape' });
  }
  return checked;
}

async function inspectFrame(session) {
  const idle = await session.call('wait', { idle: true, timeoutMs: 10_000 });
  if (!idle.matched) return { violation: { id: 'hang', detail: 'TUI still busy after 10s' } };
  const screen = await session.call('screen');
  const state = await session.call('state');
  const paint = await session.badPaint?.();
  // The paint check judges artifacts and paths with the sandbox exemption; do not redo them without it.
  const [violation] = checkFrame({ ...screen, state, forbidden: [CANARY] }).filter(
    (v) => !session.badPaint || (v.id !== 'js-artifact' && v.id !== 'path-leak')
  );
  return { violation: paint?.violation || violation || null, frame: paint?.frame, state };
}

/**
 * Run actions against a fresh session until the first violation. No input the fuzzer sends quits
 * the TUI, so any exit is a failure.
 */
export async function runActions(actions, { startSession = startSandboxSession } = {}) {
  const result = { violation: null, step: 0, stepsRun: 0, watchedEvents: 0, finalStateHash: null, frame: null, inputs: [], recorded: null };
  const session = await startSession(BASE_SIZE);
  const send = async (method, params) => {
    // Recorded before the call: the input that crashes the TUI belongs in the repro.
    result.inputs.push({ method, params });
    await session.call(method, params);
    return inspectFrame(session);
  };
  try {
    for (let i = 0; i <= actions.length && !result.violation; i++) {
      result.step = i;
      try {
        // Step 0 checks the first frame before any input.
        const checked = i ? await applyAction(actions[i - 1], send) : await inspectFrame(session);
        result.violation = checked?.violation ?? null;
        result.frame = checked?.frame ?? null;
        if (checked?.state) result.finalStateHash = computeStateHash(checked.state);
      } catch (err) {
        const exit = await session.exited(2000);
        result.violation = exit
          ? { id: 'crash', detail: `TUI exited with ${exit.signal || `code ${exit.code}`}: ${redact(exit.stderr)}` }
          : { id: 'rpc-error', detail: redact(err?.message || String(err)) };
      }
      result.stepsRun = i;
    }
    if (result.violation) {
      result.recorded = await session.call('record', { frame: false }).catch(() => null);
      const screen = await session.call('screen', { ansi: true }).catch(() => null);
      // A bad paint was captured as it happened; the current screen may already look fine.
      if (screen) result.frame ||= { cols: screen.cols, rows: screen.rows, ansi: redact(screen.text) };
    }
  } finally {
    result.watchedEvents = session.watchedEvents?.() ?? 0;
    const { orphans, crash } = await session.stop();
    if (crash) result.violation ||= { id: 'crash', detail: crash };
    if (orphans.length) result.violation ||= { id: 'orphan-process', detail: orphans.join('; ') };
  }
  return result;
}

function writeArtifacts(outDir, name, seed, actions, run) {
  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const file = (ext) => path.join(outDir, `fuzz-${name}.${ext}`);
  const files = { tape: file('tape.json'), ansi: file('ansi'), svg: file('svg') };
  const ansi = run.frame?.ansi || '(no frame captured: the TUI was gone)';
  const save = (target, content) => writeFileAtomic(target, content, { mode: 0o600, tmpPrefix: '.hm-fuzz' });
  const { violation, inputs, recorded, frame } = run;
  const tape = buildFuzzTape({ seed, actions, violation, inputs, recorded, frame });
  save(files.tape, `${JSON.stringify(tape, null, 2)}\n`);
  save(files.ansi, `${ansi}\n`);
  save(files.svg, renderAnsiToSvg(ansi));
  return files;
}

export async function fuzz({ seed, actions, outDir = null, startSession = startSandboxSession, log = (_line) => {} }) {
  const run = await runActions(actions, { startSession });
  const report = {
    ok: !run.violation,
    seed,
    steps: actions.length,
    stepsRun: run.stepsRun,
    watchedEvents: run.watchedEvents,
    sequenceDigest: sha256Short(JSON.stringify(actions)),
    finalStateHash: run.finalStateHash,
  };
  if (!run.violation) return report;

  const { id } = run.violation;
  log(`Invariant "${id}" failed at step ${run.step}: ${run.violation.detail}. Shrinking…`);
  const dir = outDir || fs.mkdtempSync(path.join(os.tmpdir(), 'hm-fuzz-repro-'));
  // Saved before shrinking, so a timeout or a sandbox that fails to start cannot lose the failure.
  let best = run;
  let minimal = actions.slice(0, run.step);
  // Unique per run, so two runs sharing `--out` never overwrite or delete each other's files.
  const prefix = `${seed}-${Date.now().toString(36)}-${process.pid}`;
  const original = writeArtifacts(dir, prefix, seed, minimal, run);
  let files = original;
  let trials = 0;
  try {
    await shrinkActions(minimal, async (candidate) => {
      const trial = await runActions(candidate, { startSession });
      if (trial.violation?.id !== id) return false;
      // Each repro gets its own names, so the reported three files always belong together.
      const written = writeArtifacts(dir, `${prefix}-min${++trials}`, seed, candidate, trial);
      const superseded = files === original ? [] : Object.values(files);
      [files, best, minimal] = [written, trial, candidate];
      for (const old of superseded) {
        try {
          fs.rmSync(old, { force: true });
        } catch {
          // A leftover file is harmless.
        }
      }
      return true;
    });
  } catch (err) {
    log(`Shrinking stopped early: ${redact(err?.message || String(err))}`);
  }
  return { ...report, violation: best.violation, failingStep: run.step, minimalSteps: minimal.length, files };
}

function isValidAction(a) {
  if (a?.type === 'unwind') return true;
  if (a?.type === 'resize') return parseViewportSize(a.cols, a.rows).ok;
  if (a?.type === 'mouse') {
    return MOUSE_ACTIONS.includes(a.action) && [a.col, a.row].every((n) => Number.isInteger(n) && n >= 1 && n <= 500);
  }
  return a?.type === 'keys' && Array.isArray(a.keys) && a.keys.length > 0 && a.keys.length <= 64 && a.keys.every((k) => typeof k === 'string' && encodeKeySpec(k) !== null);
}

/** Read a repro tape. It is untrusted input, and its seed names the artifact files. */
export function loadReplayTape(file) {
  const { fuzz: saved } = parseTape(readBoundedFile(file, MAX_TAPE_BYTES));
  if (!Array.isArray(saved?.actions)) throw new Error('not a fuzzer tape');
  if (!(Number.isInteger(saved.seed) && saved.seed >= 0 && saved.seed <= 0xffffffff)) throw new Error('invalid seed');
  if (saved.actions.length > MAX_STEPS || !saved.actions.every(isValidAction)) throw new Error('invalid action');
  return { seed: saved.seed, actions: saved.actions };
}

async function main(argv) {
  const opts = parseFuzzArgs(argv);
  if (opts.error) {
    console.error(opts.error);
    return 2;
  }
  if (opts.help) {
    console.log(HELP);
    return 0;
  }
  let { seed } = opts;
  let actions;
  if (opts.replay) {
    try {
      ({ seed, actions } = loadReplayTape(opts.replay));
    } catch (err) {
      console.error(`Cannot replay tape: ${err.message}`);
      return 2;
    }
  } else actions = generateActions({ seed, steps: opts.steps });

  const report = await fuzz({ seed, actions, outDir: opts.outDir, log: (line) => console.error(line) });
  if (opts.json) console.log(JSON.stringify(report, null, 2));
  else if (report.ok) {
    console.log(`PASS seed ${seed}: ${report.stepsRun} steps, 0 invariant failures (sequence ${report.sequenceDigest})`);
  } else {
    console.log(`FAIL seed ${seed}: ${report.violation.id} (${report.violation.detail})`);
    console.log(`Minimal repro: ${report.minimalSteps} step(s)`);
    for (const target of Object.values(report.files)) console.log(`  ${target}`);
    console.log(`Replay: node scripts/fuzz-remote.mjs --replay "${report.files.tape}"`);
  }
  return report.ok ? 0 : 1;
}

/** Canonical paths on both sides: through a symlink, a plain comparison would skip the run and exit 0. */
function isMainModule() {
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  // Run the `exit` cleanup handlers on Ctrl+C too.
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) process.once(signal, () => process.exit(code));
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      console.error(`Fuzzer error: ${err?.message || err}`);
      process.exitCode = 1;
    }
  );
}
