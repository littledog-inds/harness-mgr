#!/usr/bin/env node
// Remote-Control Feature Smoke Suite (#276).
// Zero runtime npm dependencies (Node >= 20, ESM, shell: false everywhere).

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  getRemoteSessionDir,
  getSessionDescriptorPath,
  readSessionDescriptor,
} from '../src/remote/protocol.js';
import { resolveRemoteTarget, callRemote } from '../src/remote/client.js';
import { resolveHeadlessReadyTimeoutMs } from '../src/remote/headless.js';
import { ansiToHtml, renderAnsiToSvg } from '../src/remote/ansi-render.js';
import { loadConfigReadOnly, getConfigPath, configFileExists } from '../src/config.js';
import { getLegacyConfigDir, resolveAuthoritativeWindowsSystemRoot } from '../src/platform.js';
import { resolveSafeGhExecutable } from '../src/tui/bug-report.js';
import {
  redactSmokeText,
  buildSmokeFingerprint,
  analyzeCapturedScreen,
  matchExistingOpenIssue,
  formatSmokeBugIssue,
  createSandboxFixture,
} from './lib/smoke-remote-core.mjs';
import { isTrustedPathChain } from '../src/posix-path-trust.js';
import { MODAL_PRECEDENCE } from '../src/tui/state.js';
import { auditAsciiScreens } from './lib/ascii-tui-audit.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const HM_BIN = path.join(REPO_ROOT, 'bin', 'hm.js');

const DEFAULT_REPO = 'littledog-inds/harness-mgr';
const DEFAULT_VIEWPORTS = Object.freeze([
  Object.freeze({ cols: 60, rows: 18, spec: '60x18' }),
  Object.freeze({ cols: 110, rows: 32, spec: '110x32' }),
  Object.freeze({ cols: 140, rows: 40, spec: '140x40' }),
]);

const RETRY_MAX_ATTEMPTS = 4;
const RETRY_DELAY_MS = 250;
const SETTLE_DELAY_MS = 120;
const POLL_DELAY_MS = 250;
const MAX_IDLE_POLLS = 40;
const DEFAULT_CMD_TIMEOUT_MS = 30_000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ANSI_ESC_RE = /\x1b\[[0-9;?]*[A-Za-z]/;
const SGR_COLOR_RE = /\x1b\[(?:3[0-7]|4[0-7]|9[0-7]|10[0-7]|38;[0-9;]+|48;[0-9;]+)m/g;
const TRUECOLOR_OR_256_SGR_RE = /\x1b\[(?:38|48);(?:2;[0-9;]+|5;[0-9]+)m/g;
const NON_ASCII_RE = /[^\x00-\x7f]/u;
const RENDERER_NON_ASCII_RE =
  /[\u2500-\u259F\u25A0-\u25FF\u2800-\u28FF\u2190-\u21FF\u2013\u2014\u00B7\u2022\u2026\u2260\u2264\u2265\u2713\u2714\u2715\u2716\u2717\u2718\u26A0\u2139\u2728\uE000-\uF8FF]/;
const SAFE_DISTRO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SAFE_ENV_VAR_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SAFE_GH_REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
// Confirmed pre-delivery refusal: the TCP connect was rejected, so the server never saw the request.
const ECONNREFUSED_RE = /ECONNREFUSED/;
// Ambiguous connection failure: the request may or may not have been delivered (reset, timeout, EPIPE...).
const AMBIGUOUS_CONN_FAILURE_RE = /ECONNREFUSED|connection refused|Could not connect|Could not reach/i;
const READ_ONLY_REMOTE_METHODS = new Set(['info', 'state', 'screen', 'diagnostics', 'wait']);
const SMOKE_GH_HOST = 'github.com';
const VALID_SMOKE_MODES = new Set(['sandbox', 'live', 'url', 'wsl']);

const SANDBOX_STRIP_ENV_KEYS = new Set([
  'HM_DISABLE_HOST_DISCOVERY',
  'HM_SANDBOX_ROOT',
  'HM_SANDBOX_PROBES',
  'HM_REPRO_OVERLAY',
  'HM_REMOTE_URL',
  'HM_REMOTE_TOKEN',
  'HM_THEME',
  'HM_ICONS',
  'NO_COLOR',
  'FORCE_COLOR',
  'CLICOLOR',
  'CLICOLOR_FORCE',
  'COLORTERM',
  'TERM',
  'HM_NO_COLOR',
  'HM_BACKUP_DIR',
  'HM_CACHE_DIR',
  'HM_CONFIG_DIR',
  'CODEX_HOME',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'HM_NO_WELCOME',
]);

const GENERIC_USERNAMES = new Set([
  'user',
  'root',
  'admin',
  'administrator',
  'public',
  'default',
  'shared',
  'home',
  'users',
  'temp',
  'tmp',
]);

export function getHostUserPathTokens() {
  const candidates = new Set();
  try {
    const u = os.userInfo()?.username;
    if (typeof u === 'string' && u.trim()) candidates.add(u.trim());
  } catch {
    // Ignore restricted userInfo environments
  }
  const homeBase = path.basename(os.homedir() || '');
  if (homeBase) candidates.add(homeBase);

  const tokens = [];
  for (const name of candidates) {
    if (name.length < 3 || GENERIC_USERNAMES.has(name.toLowerCase())) continue;
    tokens.push(`\\${name}\\`, `/${name}/`);
  }
  return tokens;
}

async function mapWithConcurrency(items, concurrency, worker) {
  const results = Array.from({ length: items.length });
  let nextIdx = 0;
  const runWorker = async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx;
      nextIdx += 1;
      results[idx] = await worker(items[idx]);
    }
  };
  const workers = [];
  const count = Math.min(concurrency, items.length);
  for (let i = 0; i < count; i++) {
    workers.push(runWorker());
  }
  await Promise.all(workers);
  return results;
}

function makeAbortError(reason) {
  if (reason instanceof Error && reason.code === 'ABORT_ERR') {
    return reason;
  }
  const msg = reason instanceof Error ? reason.message : String(reason || 'Operation aborted');
  const err = new Error(msg);
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  err.exitCode = 130;
  return err;
}

function delayMs(ms, signal = null) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(makeAbortError(signal.reason));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(makeAbortError(signal.reason));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

export function formatSmokeHelp() {
  return [
    'Usage:',
    '  node scripts/smoke-remote.mjs [--sandbox | --live | --wsl | --url <url>] [options]',
    '',
    'Modes (mutually exclusive, default: --sandbox):',
    '  --sandbox               Isolated temp HOME + workspace; runs read-only + mutating checks',
    '  --live                  Spawn hm remote against current host env (100% non-destructive)',
    '  --wsl                   Spawn hm remote inside WSL and drive over loopback HTTP (non-destructive)',
    '  --url <http(s)://...>   Connect to existing remote hm session (never quits; restores tab 1)',
    '',
    'Options:',
    '  --distro <name>         WSL distro name (only valid with --wsl)',
    '  --token-env <VAR>       Env var name holding bearer token for --url (default: HM_REMOTE_TOKEN)',
    '  --allow-insecure-http   Send the token to a non-loopback http:// --url (trusted networks only)',
    '  --out <dir>             Output directory for redacted capture-bundle.json and frames/*.txt',
    '  --viewports <list>      Comma-separated COLSxROWS list (default: 60x18,110x32,140x40)',
    '  --visual-report         Also write frames/*.ansi + *.svg captures and a self-contained <out>/index.html',
    '  --file-bugs             Deduplicate and file/comment objective bug anomalies via gh CLI',
    '  --dry-run               With --file-bugs, compute dedupe plan with zero GitHub writes',
    '  --json                  Emit a single JSON summary payload to stdout',
    '  -h, --help              Show this help message',
  ].join('\n');
}

export function parseViewportList(raw) {
  const parts = String(raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    return { ok: false, error: 'Option `--viewports` requires at least one COLSxROWS entry (e.g. 60x18,110x32).' };
  }
  const viewports = [];
  const seen = new Set();
  for (const part of parts) {
    const m = /^(\d+)x(\d+)$/i.exec(part);
    if (!m) {
      return { ok: false, error: `Invalid viewport "${part}". Expected COLSxROWS (e.g. 110x32).` };
    }
    const cols = Number.parseInt(m[1], 10);
    const rows = Number.parseInt(m[2], 10);
    if (!Number.isInteger(cols) || cols < 60 || cols > 500 || !Number.isInteger(rows) || rows < 18 || rows > 200) {
      return {
        ok: false,
        error: `Viewport "${part}" out of bounds (cols 60..500, rows 18..200).`,
      };
    }
    const spec = `${cols}x${rows}`;
    if (!seen.has(spec)) {
      seen.add(spec);
      viewports.push({ cols, rows, spec });
    }
  }
  return { ok: true, viewports };
}

export function parseSmokeArgs(argv = process.argv.slice(2)) {
  const modes = [];
  let url = null;
  let distro = null;
  let tokenEnv = 'HM_REMOTE_TOKEN';
  let allowInsecureHttp = false;
  let outDir = null;
  let viewports = [...DEFAULT_VIEWPORTS];
  let fileBugs = false;
  let visualReport = false;
  let dryRun = false;
  let json = false;
  let help = false;

  const takeValue = (flag, idx) => {
    const eq = flag.indexOf('=');
    if (eq >= 0) {
      return { value: flag.slice(eq + 1), nextIdx: idx };
    }
    if (idx + 1 >= argv.length) {
      return { value: null, nextIdx: idx };
    }
    const next = argv[idx + 1];
    if (typeof next === 'string' && next.startsWith('-')) {
      return { value: null, nextIdx: idx };
    }
    return { value: next, nextIdx: idx + 1 };
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      help = true;
      continue;
    }
    if (arg === '--sandbox') {
      modes.push('sandbox');
      continue;
    }
    if (arg === '--live') {
      modes.push('live');
      continue;
    }
    if (arg === '--wsl') {
      modes.push('wsl');
      continue;
    }
    if (arg === '--url' || arg.startsWith('--url=')) {
      const taken = takeValue(arg, i);
      i = taken.nextIdx;
      const val = typeof taken.value === 'string' ? taken.value.trim() : '';
      if (!val) {
        return { error: 'Option `--url` requires an http(s)://host:port URL.' };
      }
      let parsedUrl;
      try {
        parsedUrl = new URL(val);
      } catch {
        return { error: `Invalid --url "${val}". Expected http://host:port or https://host:port.` };
      }
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        return { error: `Unsupported --url protocol "${parsedUrl.protocol}". Use http:// or https://.` };
      }
      modes.push('url');
      let normalizedUrl = parsedUrl.toString();
      while (normalizedUrl.endsWith('/')) {
        normalizedUrl = normalizedUrl.slice(0, -1);
      }
      url = normalizedUrl;
      continue;
    }
    if (arg === '--allow-insecure-http') {
      allowInsecureHttp = true;
      continue;
    }
    if (arg === '--token' || arg.startsWith('--token=')) {
      return {
        error: 'Raw tokens are never accepted on argv (ps leak risk). Set HM_REMOTE_TOKEN or pass --token-env <VAR>.',
      };
    }
    if (arg === '--token-env' || arg.startsWith('--token-env=')) {
      const taken = takeValue(arg, i);
      i = taken.nextIdx;
      const val = typeof taken.value === 'string' ? taken.value.trim() : '';
      if (!val || !SAFE_ENV_VAR_RE.test(val)) {
        return { error: `Invalid --token-env "${val}". Expected an environment variable name (e.g. HM_REMOTE_TOKEN).` };
      }
      tokenEnv = val;
      continue;
    }
    if (arg === '--distro' || arg.startsWith('--distro=')) {
      const taken = takeValue(arg, i);
      i = taken.nextIdx;
      const val = typeof taken.value === 'string' ? taken.value.trim() : '';
      if (!val || !SAFE_DISTRO_RE.test(val)) {
        return { error: `Invalid --distro "${val}". Expected a valid WSL distro name.` };
      }
      distro = val;
      continue;
    }
    if (arg === '--out' || arg.startsWith('--out=')) {
      const taken = takeValue(arg, i);
      i = taken.nextIdx;
      const val = typeof taken.value === 'string' ? taken.value.trim() : '';
      if (!val) {
        return { error: 'Option `--out` requires a directory path.' };
      }
      outDir = path.resolve(val);
      continue;
    }
    if (arg === '--viewports' || arg.startsWith('--viewports=')) {
      const taken = takeValue(arg, i);
      i = taken.nextIdx;
      const parsedVp = parseViewportList(taken.value);
      if (!parsedVp.ok) {
        return { error: parsedVp.error };
      }
      viewports = parsedVp.viewports;
      continue;
    }
    if (arg === '--visual-report') {
      visualReport = true;
      continue;
    }
    if (arg === '--file-bugs') {
      fileBugs = true;
      continue;
    }
    if (arg === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (arg === '--json') {
      json = true;
      continue;
    }
    return { error: `Unknown argument "${arg}". Run "node scripts/smoke-remote.mjs --help" for usage.` };
  }

  if (help) {
    return { help: true, error: null };
  }

  const uniqueModes = [...new Set(modes)];
  if (uniqueModes.length > 1) {
    return { error: `Modes are mutually exclusive; received: ${uniqueModes.map((m) => `--${m}`).join(', ')}.` };
  }
  const mode = uniqueModes[0] || 'sandbox';
  if (distro && mode !== 'wsl') {
    return { error: 'Option `--distro` is only valid with `--wsl`.' };
  }

  return {
    help: false,
    error: null,
    mode,
    url,
    distro,
    tokenEnv,
    allowInsecureHttp,
    outDir,
    viewports,
    visualReport,
    fileBugs,
    dryRun,
    json,
  };
}

export function buildSandboxEnv(fixture, hostEnv = process.env) {
  const entries = [];
  for (const [k, v] of Object.entries(hostEnv)) {
    if (v === undefined) continue;
    if (SANDBOX_STRIP_ENV_KEYS.has(k.toUpperCase()) || SANDBOX_STRIP_ENV_KEYS.has(k)) continue;
    entries.push([k, v]);
  }
  const appData = path.join(fixture.homeDir, 'AppData', 'Roaming');
  const localAppData = path.join(fixture.homeDir, 'AppData', 'Local');
  const xdgConfig = path.join(fixture.homeDir, '.config');
  const xdgCache = path.join(fixture.homeDir, '.cache');
  const xdgData = path.join(fixture.homeDir, '.local', 'share');
  const backupDir = path.join(xdgConfig, 'harness-mgr', 'backups');
  const codexHome = path.join(fixture.homeDir, '.codex');

  for (const dir of [appData, localAppData, xdgConfig, xdgCache, xdgData, backupDir, codexHome]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  entries.push(
    // HOME alone still lets parallel Doctor and Status checks probe host tools on PATH.
    ['HM_DISABLE_HOST_DISCOVERY', '1'],
    ['HM_SANDBOX_ROOT', fixture.rootDir],
    ['HOME', fixture.homeDir],
    ['USERPROFILE', fixture.homeDir],
    ['APPDATA', appData],
    ['LOCALAPPDATA', localAppData],
    ['XDG_CONFIG_HOME', xdgConfig],
    ['XDG_CACHE_HOME', xdgCache],
    ['XDG_DATA_HOME', xdgData],
    ['HM_CONFIG_DIR', path.join(xdgConfig, 'harness-mgr')],
    ['HM_CACHE_DIR', path.join(xdgCache, 'harness-mgr')],
    ['HM_BACKUP_DIR', backupDir],
    ['CODEX_HOME', codexHome],
    ['TERM', 'xterm-256color'],
    ['COLORTERM', 'truecolor'],
    ['HM_NO_WELCOME', '1'],
    ['HM_NO_AUTO_BACKUP', '1']
  );
  return Object.fromEntries(entries);
}

export function buildJourneyEnv(fixture, hostEnv = process.env) {
  const system = Object.fromEntries(Object.entries(hostEnv).filter(([key]) =>
    /^(SystemRoot|windir|ComSpec|PATHEXT|LANG|LC_ALL)$/i.test(key)
  ));
  return {
    ...buildSandboxEnv(fixture, system),
    HM_CACHE_DIR: path.join(fixture.rootDir, 'cache'),
    TMP: fixture.rootDir, TEMP: fixture.rootDir, TMPDIR: fixture.rootDir,
    PATH: path.dirname(process.execPath), FORCE_COLOR: '3', HM_OFFLINE: '1', HM_NO_TELEMETRY: '1',
  };
}

export function modalCoverage(captured, systemInfoOptedOut) {
  const required = MODAL_PRECEDENCE.map(([, id]) => id).filter(id => id !== 'about' || !systemInfoOptedOut);
  const missing = required.filter(id => !captured.has(id));
  return {
    ok: missing.length === 0,
    detail: missing.length ? 'Missing ' + missing.join(', ') : `${required.length} modals captured`,
  };
}

// Reserve a full PID and nonce for buildIpcEndpoint's 96-byte limit.
export function journeySocketFits(root) {
  return Buffer.byteLength(path.posix.join(root, 'ipc', 'hm-2147483647-00000000.sock')) <= 96;
}

// Start a separate process so module-level home paths, config and the session
// registry all point at a fresh sandbox before the TUI or backup engine loads.
export async function runSandboxJourneys(signal, onSessionDir) {
  const fixture = createSandboxFixture(fs.realpathSync(os.tmpdir()));
  let socketDir;
  try {
    const env = buildJourneyEnv(fixture);
    // A long TMPDIR can force an IPC fallback outside the fixture. Own a
    // short directory before spawn, even if no session descriptor is published.
    if (process.platform !== 'win32') {
      if (journeySocketFits(fixture.rootDir) && isTrustedPathChain(fixture.rootDir, process.getuid())) {
        socketDir = path.join(fixture.rootDir, 'ipc');
        fs.mkdirSync(socketDir, { mode: 0o700 });
      } else {
        socketDir = fs.mkdtempSync('/tmp/hm-journey-');
      }
      env.HM_SMOKE_SESSION_DIR = socketDir;
    }
    onSessionDir?.(socketDir || getRemoteSessionDir({ cacheDir: env.HM_CACHE_DIR }));
    const result = await execAsync(process.execPath, [path.join(__dirname, 'lib', 'smoke-journeys.mjs')], {
      env, cwd: fixture.workspaceDir, signal, timeoutMs: 90_000, waitForClose: true,
    });
    if (result.aborted) throw makeAbortError(signal.reason);
    const parsed = parseJsonSafe(result.stdout);
    if (result.status !== 0 || !parsed.ok || !Array.isArray(parsed.value?.frames)) {
      throw new Error('Sandbox walkthrough process failed');
    }
    return parsed.value;
  } finally {
    try {
      if (socketDir) fs.rmSync(socketDir, { recursive: true, force: true, maxRetries: 3 });
    } finally {
      fixture.cleanup();
    }
  }
}

function readEnvVar(name, envObj = process.env) {
  if (typeof name !== 'string' || !SAFE_ENV_VAR_RE.test(name)) return '';
  if (envObj === process.env) {
    const val = process.env[name];
    return typeof val === 'string' ? val : '';
  }
  if (!envObj || typeof envObj !== 'object') return '';
  if (Object.prototype.hasOwnProperty.call(envObj, name)) {
    const val = envObj[name];
    return typeof val === 'string' ? val : '';
  }
  if (process.platform === 'win32') {
    const upper = name.toUpperCase();
    for (const [k, v] of Object.entries(envObj)) {
      if (k.toUpperCase() === upper && typeof v === 'string') return v;
    }
  }
  return '';
}

export function buildChildEnv(baseEnv, overrides = []) {
  const isWin = process.platform === 'win32';
  const map = new Map(Object.entries(baseEnv || process.env).filter(([, v]) => v !== undefined));
  for (const [k, v] of overrides) {
    if (isWin) {
      const targetUpper = k.toUpperCase();
      for (const existingKey of Array.from(map.keys())) {
        if (existingKey.toUpperCase() === targetUpper) {
          map.delete(existingKey);
        }
      }
    }
    if (v === null || v === undefined) {
      map.delete(k);
    } else {
      map.set(k, String(v));
    }
  }
  return Object.fromEntries(map);
}

function execAsync(
  command,
  args,
  { cwd = REPO_ROOT, env = process.env, timeoutMs = DEFAULT_CMD_TIMEOUT_MS, signal = null, waitForClose = false } = {}
) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({
        status: null,
        signal: null,
        stdout: '',
        stderr: '',
        error: makeAbortError(signal.reason),
        timedOut: false,
        aborted: true,
      });
      return;
    }

    /** @type {Buffer[]} */
    const stdoutChunks = [];
    /** @type {Buffer[]} */
    const stderrChunks = [];
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const child = spawn(command, args, {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const getOutputs = () => ({
      stdout: stdoutChunks.length > 0 ? Buffer.concat(stdoutChunks).toString('utf8') : '',
      stderr: stderrChunks.length > 0 ? Buffer.concat(stderrChunks).toString('utf8') : '',
    });

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      resolve(result);
    };

    const onAbort = () => {
      aborted = true;
      try {
        const killed = child.kill('SIGKILL');
        if (waitForClose && killed) return;
      } catch {
        // Ignore kill race
      }
      const { stdout, stderr } = getOutputs();
      finish({
        status: null,
        signal: 'SIGKILL',
        stdout,
        stderr,
        error: makeAbortError(signal.reason),
        timedOut,
        aborted,
      });
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        const killed = child.kill('SIGKILL');
        if (waitForClose && killed) return;
      } catch {
        // Ignore kill race
      }
      const { stdout, stderr } = getOutputs();
      finish({
        status: null,
        signal: 'SIGKILL',
        stdout,
        stderr,
        error: new Error(`Command timed out after ${timeoutMs}ms`),
        timedOut,
        aborted,
      });
    }, timeoutMs);

    child.stdout?.on('data', (chunk) => {
      stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.stderr?.on('data', (chunk) => {
      stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.on('error', (err) => {
      const { stdout, stderr } = getOutputs();
      finish({ status: null, signal: null, stdout, stderr, error: err, timedOut, aborted });
    });
    child.on('close', (status, closeSignal) => {
      const { stdout, stderr } = getOutputs();
      finish({ status, signal: closeSignal, stdout, stderr, error: null, timedOut, aborted });
    });
  });
}

function errorChainHasConnRefused(err) {
  // An error that carries an HTTP status came from a DELIVERED request: the server answered it. Its
  // top-level `code` is the RPC response code, so only the transport `cause` chain proves a refusal.
  if (!err || typeof err !== 'object' || err.statusCode !== undefined) return false;
  const seen = new Set();
  const stack = [err.cause];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object' || seen.has(cur)) continue;
    seen.add(cur);
    if (cur.code === 'ECONNREFUSED' && (cur.syscall === undefined || cur.syscall === 'connect')) {
      // A dual-stack AggregateError is only a confirmed refusal when every address refused.
      if (!Array.isArray(cur.errors) || cur.errors.every((e) => e?.code === 'ECONNREFUSED')) return true;
      continue;
    }
    if (cur.cause) stack.push(cur.cause);
  }
  return false;
}

/**
 * Decide whether a failed remote RPC may be sent again.
 *
 * Read-only RPCs (`info`, `state`, `screen`, `diagnostics`, `wait`) are safe to replay after any
 * connection failure. Every other RPC (`key`, `type`, `action`, `paste`, `resize`, `quit`, ...) mutates
 * the target, so it is replayed ONLY after a confirmed pre-delivery `ECONNREFUSED`; a generic
 * "Could not reach" failure is ambiguous (the request may already have been applied).
 */
export function shouldRetryRemoteRpc(method, err) {
  if (!err || err.code === 'ABORT_ERR' || err.name === 'AbortError') return false;
  if (errorChainHasConnRefused(err)) return true;
  if (!READ_ONLY_REMOTE_METHODS.has(String(method))) return false;
  return AMBIGUOUS_CONN_FAILURE_RE.test(String(err.message || ''));
}

function isTransientConnRefused(res, subcommand) {
  if (!res) return false;
  const combined = `${res.stderr || ''}\n${res.stdout || ''}\n${res.error?.message || ''}`;
  if (ECONNREFUSED_RE.test(combined)) return true;
  return READ_ONLY_REMOTE_METHODS.has(String(subcommand)) && AMBIGUOUS_CONN_FAILURE_RE.test(combined);
}

// A CLI invocation with --session rechecks the descriptor's Windows owner chain.
export function resolveRemoteCliTimeoutMs(targetArgs, platform = process.platform) {
  return targetArgs.includes('--session')
    ? Math.max(DEFAULT_CMD_TIMEOUT_MS, resolveHeadlessReadyTimeoutMs(undefined, platform))
    : DEFAULT_CMD_TIMEOUT_MS;
}

async function runHmRemote(
  targetArgs,
  subArgs,
  { env, cwd, retry = true, timeoutMs = resolveRemoteCliTimeoutMs(targetArgs), signal = null, retryDelayMs = RETRY_DELAY_MS } = {}
) {
  const fullArgs = [HM_BIN, 'remote', ...targetArgs, ...subArgs];
  let lastRes = null;
  const maxAttempts = retry ? RETRY_MAX_ATTEMPTS : 1;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (signal?.aborted) {
      throw makeAbortError(signal.reason);
    }
    lastRes = await execAsync(process.execPath, fullArgs, { env, cwd, timeoutMs, signal });
    if (lastRes.aborted) {
      throw makeAbortError(lastRes.error);
    }
    if (lastRes.status === 0 && !lastRes.error) {
      return lastRes;
    }
    if (attempt + 1 < maxAttempts && isTransientConnRefused(lastRes, subArgs[0])) {
      await delayMs(retryDelayMs, signal);
      continue;
    }
    return lastRes;
  }
  return lastRes;
}

function parseJsonSafe(raw) {
  try {
    return { ok: true, value: JSON.parse(String(raw || '').trim()) };
  } catch (err) {
    return { ok: false, error: err?.message || 'Invalid JSON' };
  }
}

function sanitizeFrameFileName(label) {
  const collapsed = String(label || 'screen')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-');
  let start = 0;
  let end = collapsed.length;
  while (start < end && collapsed[start] === '-') start += 1;
  while (end > start && collapsed[end - 1] === '-') end -= 1;
  return `${collapsed.slice(start, end) || 'screen'}.txt`;
}

function redactJsonValue(val, redactOpts) {
  if (typeof val === 'string') {
    return redactSmokeText(val, redactOpts);
  }
  if (Array.isArray(val)) {
    return val.map((item) => redactJsonValue(item, redactOpts));
  }
  if (val && typeof val === 'object') {
    const entries = Object.entries(val).map(([k, v]) => [k, redactJsonValue(v, redactOpts)]);
    return Object.fromEntries(entries);
  }
  return val;
}

function normalizeFsCompare(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function assertSafeOutputDir(dirPath, { label = 'output directory', expectedParentDir = null } = {}) {
  const absDir = path.resolve(dirPath);
  let existing = null;
  try {
    existing = fs.lstatSync(absDir);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }

  if (existing) {
    if (existing.isSymbolicLink()) {
      throw new Error(`Refusing to write to symlinked ${label}: ${absDir}`);
    }
    if (!existing.isDirectory()) {
      throw new Error(`Refusing to write because ${label} is not a directory: ${absDir}`);
    }
  } else {
    fs.mkdirSync(absDir, { recursive: true, mode: 0o700 });
    const created = fs.lstatSync(absDir);
    if (created.isSymbolicLink() || !created.isDirectory()) {
      throw new Error(`Refusing to write to symlinked or non-directory ${label}: ${absDir}`);
    }
  }

  if (expectedParentDir) {
    const realParent = normalizeFsCompare(fs.realpathSync(expectedParentDir));
    const realDir = normalizeFsCompare(fs.realpathSync(absDir));
    const expectedPrefix = realParent.endsWith(path.sep) ? realParent : `${realParent}${path.sep}`;
    if (!realDir.startsWith(expectedPrefix)) {
      throw new Error(`Refusing to use ${label} resolving outside output directory: ${absDir}`);
    }
  }

  return absDir;
}

function writeFilePrivate(filePath, content, expectedParentDir = null) {
  const absFile = path.resolve(filePath);
  const parentDir = path.dirname(absFile);
  const parentStat = fs.lstatSync(parentDir);
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw new Error(`Refusing to write inside symlinked or non-directory path: ${parentDir}`);
  }
  if (expectedParentDir) {
    const realParent = normalizeFsCompare(fs.realpathSync(parentDir));
    const realExpected = normalizeFsCompare(fs.realpathSync(expectedParentDir));
    if (realParent !== realExpected) {
      throw new Error(`Refusing to write outside expected output directory: ${absFile}`);
    }
  }

  let existing = null;
  try {
    existing = fs.lstatSync(absFile);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  if (existing) {
    if (existing.isSymbolicLink()) {
      throw new Error(`Refusing to write to symlink: ${absFile}`);
    }
    if (!existing.isFile()) {
      throw new Error(`Refusing to overwrite non-regular file: ${absFile}`);
    }
  }

  const tmpPath = path.join(
    parentDir,
    `.hm-smoke-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.tmp`
  );
  const openFlags =
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    fs.constants.O_WRONLY |
    (fs.constants.O_NOFOLLOW || 0);
  let fd = null;
  try {
    fd = fs.openSync(tmpPath, openFlags, 0o600);
    fs.writeFileSync(fd, content, 'utf8');
    if (process.platform !== 'win32') {
      try {
        fs.fchmodSync(fd, 0o600);
      } catch {
        // Ignore fchmod failures on filesystems without POSIX perms
      }
    }
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, absFile);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error
    }
    throw err;
  }
}

// Both sandbox sessions must finish scanning before the first key. A timed-out
// wait is a successful RPC with matched=false, not permission to drive the TUI.
export async function waitForSmokeIdle({ rpc, waitMs, maxIdlePolls, pause }) {
  const wait = await rpc('wait', { idle: true, timeoutMs: waitMs }, { timeoutMs: waitMs + 5_000 });
  if (wait.ok && wait.data?.matched === true) return { ok: true, detail: 'loading=false, busy=false' };

  let detail = 'timed out waiting for loading=false && busy=false';
  for (let poll = 0; poll < maxIdlePolls; poll++) {
    const state = await rpc('state');
    if (state.ok && state.data) {
      const { loading, busy } = state.data;
      if (loading === false && busy === false) return { ok: true, detail: 'loading=false, busy=false (polled)' };
      detail = `timed out (loading=${String(loading)}, busy=${String(busy)})`;
    }
    if (poll + 1 < maxIdlePolls) await pause();
  }
  return { ok: false, detail };
}

// Windows checks directory ownership before it publishes the session descriptor.
export function resolveOwnedHeadlessReadyTimeoutMs(platform = process.platform) {
  return platform === 'win32' ? resolveHeadlessReadyTimeoutMs(undefined, platform) : 15_000;
}

// Only the owned child's exit event proves teardown. A PID may already
// belong to another process by the time the caller reads the report.
export async function checkOwnedServerExit(server, name) {
  let ok = await server.waitForExit(2000);
  if (!ok) {
    server.forceKill();
    ok = await server.waitForExit(1000);
  }
  return { name, ok, detail: ok ? `Exited PID ${server.pid}` : `No exit observed for PID ${server.pid}` };
}

export async function spawnOwnedHeadlessServer({
  cols,
  rows,
  full = false,
  ascii = false,
  skipRefresh = false,
  env,
  cwd,
  timeoutMs = resolveOwnedHeadlessReadyTimeoutMs(),
  signal = null,
}) {
  if (signal?.aborted) {
    throw makeAbortError(signal.reason);
  }

  const args = [
    HM_BIN,
    'remote',
    'spawn',
    '--foreground',
    '--http',
    '--cols',
    String(cols),
    '--rows',
    String(rows),
  ];
  if (full) {
    args.push('--full');
  }
  if (ascii) {
    args.push('--ascii', '--no-color');
  }
  if (skipRefresh) {
    args.push('--skip-refresh');
  }

  const cacheDir = readEnvVar('HM_CACHE_DIR', env);
  const sessionDir = getRemoteSessionDir(cacheDir ? { cacheDir } : {});

  const stderrChunks = [];
  let stderrBytes = 0;
  let exited = false;
  let exitCode = null;
  let spawnErr = null;

  const child = spawn(process.execPath, args, {
    cwd,
    env,
    shell: false,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe'],
  });

  let resolveExit;
  const exitPromise = new Promise((resolve) => {
    resolveExit = resolve;
  });

  child.stderr?.on('data', (chunk) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (stderrBytes < 4096) {
      const remaining = 4096 - stderrBytes;
      stderrChunks.push(buf.length > remaining ? buf.subarray(0, remaining) : buf);
      stderrBytes += Math.min(buf.length, remaining);
    }
  });
  child.on('error', (err) => {
    // A failed kill also emits error. Keep waiting for the actual exit.
    spawnErr = err;
  });
  child.on('exit', (code) => {
    exitCode = code;
    exited = true;
    resolveExit();
  });

  const handle = {
    child,
    pid: child.pid,
    isExited: () => exited,
    waitForExit: async (waitMs = 2000) => {
      if (exited) return true;
      await Promise.race([
        exitPromise,
        new Promise((resolve) => setTimeout(resolve, waitMs)),
      ]);
      return exited;
    },
    forceKill: () => {
      if (exited) return;
      try {
        child.kill('SIGKILL');
      } catch {
        // Already exited
      }
    },
  };

  if (!Number.isInteger(child.pid) || child.pid <= 0) {
    handle.forceKill();
    throw new Error('Failed to spawn owned headless hm remote process (missing PID).');
  }

  const expectedFile = getSessionDescriptorPath(sessionDir, child.pid);
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (signal?.aborted) {
      handle.forceKill();
      await handle.waitForExit(1000);
      throw makeAbortError(signal.reason);
    }
    if (spawnErr) {
      throw new Error(`Failed to spawn hm remote session: ${spawnErr.message}`);
    }
    if (exited) {
      const errText = stderrChunks.length > 0 ? Buffer.concat(stderrChunks).toString('utf8').trim() : 'no output';
      throw new Error(`Headless hm remote session exited prematurely (code ${exitCode ?? '?'}): ${errText}`);
    }
    const desc = readSessionDescriptor(expectedFile);
    if (desc && desc.pid === child.pid) {
      try {
        child.stderr?.removeAllListeners('data');
        child.stderr?.destroy();
      } catch {
        // Ignore stream cleanup errors
      }
      return { ...handle, session: desc };
    }
    await delayMs(40, signal).catch((err) => {
      handle.forceKill();
      throw err;
    });
  }

  handle.forceKill();
  await handle.waitForExit(1000);
  throw new Error(`Timed out waiting for headless hm remote session (PID ${child.pid}) to become ready.`);
}

let trustedWslExeCache = null;

/**
 * Resolve the Windows system `wsl.exe` by absolute path (System32, or Sysnative from a 32-bit process).
 * A bare `wsl` would let a checkout-local `wsl.exe` run first, and `%SystemRoot%` is caller-controlled, so
 * the root comes from `resolveAuthoritativeWindowsSystemRoot` (the kernel's own SystemRoot link), never
 * from the environment. Throws when the root cannot be verified or holds no `wsl.exe`.
 */
export function resolveTrustedWslExe({ platform = process.platform, fsOps = null } = {}) {
  const useCache = platform === process.platform && !fsOps;
  if (useCache && trustedWslExeCache) return trustedWslExeCache;
  if (platform !== 'win32') {
    throw new Error('--wsl mode needs Windows: trusted wsl.exe is resolved from the Windows system directory.');
  }
  const statFs = fsOps || fs;
  const sysRoot = resolveAuthoritativeWindowsSystemRoot(fsOps ? { fs: fsOps } : {});
  if (!sysRoot) {
    throw new Error('Trusted wsl.exe not found: the Windows system root could not be verified.');
  }
  for (const sub of ['System32', 'Sysnative']) {
    const cand = path.win32.join(sysRoot, sub, 'wsl.exe');
    try {
      if (statFs.statSync(cand).isFile()) {
        if (useCache) trustedWslExeCache = cand;
        return cand;
      }
    } catch {
      // Try the next candidate
    }
  }
  throw new Error('Trusted wsl.exe not found in the Windows system directory.');
}

export async function resolveWslPathInDistro(hostPath, { distro = null, env = process.env, signal = null } = {}) {
  const rawInput = String(hostPath || '').trim();
  if (!rawInput) {
    throw new Error('Cannot resolve empty path inside WSL.');
  }
  const normalizedHost = /^(?:\\\\|\/\/)/.test(rawInput) ? rawInput : path.resolve(rawInput);
  const distroArgs = distro ? ['-d', distro] : [];

  const pathRes = await execAsync(resolveTrustedWslExe(), [...distroArgs, '-e', 'wslpath', '-a', '-u', '--', normalizedHost], {
    cwd: REPO_ROOT,
    env,
    timeoutMs: 15_000,
    signal,
  });
  if (pathRes.aborted) {
    throw makeAbortError(pathRes.error);
  }
  const wslPath = pathRes.stdout.trim();
  if (pathRes.status !== 0 || pathRes.error || !wslPath || !wslPath.startsWith('/') || /[\r\n\0]/.test(wslPath)) {
    const detail = (pathRes.stderr || pathRes.stdout || pathRes.error?.message || `exit ${pathRes.status}`).trim();
    throw new Error(
      `Failed to resolve "${normalizedHost}" inside WSL${distro ? ` distro "${distro}"` : ''}: ${detail || 'invalid wslpath output'}`
    );
  }

  const accessRes = await execAsync(resolveTrustedWslExe(), [...distroArgs, '-e', 'test', '-r', wslPath], {
    cwd: REPO_ROOT,
    env,
    timeoutMs: 10_000,
    signal,
  });
  if (accessRes.aborted) {
    throw makeAbortError(accessRes.error);
  }
  if (accessRes.status !== 0 || accessRes.error) {
    throw new Error(
      `Resolved repository path "${wslPath}" is not readable inside WSL${distro ? ` distro "${distro}"` : ''}.`
    );
  }

  return wslPath;
}

async function readWslProcessStartTime(pid, { distro = null, env = process.env } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const distroArgs = distro ? ['-d', distro] : [];
  const probeCmd = [
    `if [ -r /proc/${pid}/stat ] && [ -r /proc/${pid}/cmdline ]; then`,
    `  if tr '\\0' ' ' < /proc/${pid}/cmdline 2>/dev/null | grep -Fq 'hm.js'; then`,
    `    awk '{sub(/^.*\\) /, ""); print $20}' /proc/${pid}/stat 2>/dev/null`,
    `  fi`,
    `fi`,
  ].join('\n');
  const res = await execAsync(resolveTrustedWslExe(), [...distroArgs, '-e', 'bash', '-lc', probeCmd], {
    cwd: REPO_ROOT,
    env,
    timeoutMs: 5000,
  });
  if (res.status !== 0 || res.error) return null;
  const startTime = res.stdout.trim();
  return /^\d+$/.test(startTime) ? startTime : null;
}

async function terminateWslProcessIfMatched(pid, expectedStartTime, { distro = null, env = process.env } = {}) {
  if (!Number.isInteger(pid) || pid <= 0 || !expectedStartTime || !/^\d+$/.test(expectedStartTime)) {
    return;
  }
  const distroArgs = distro ? ['-d', distro] : [];
  const killCmd = [
    `if [ -r /proc/${pid}/stat ] && [ -r /proc/${pid}/cmdline ]; then`,
    `  st=$(awk '{sub(/^.*\\) /, ""); print $20}' /proc/${pid}/stat 2>/dev/null)`,
    `  if [ "$st" = "${expectedStartTime}" ] && tr '\\0' ' ' < /proc/${pid}/cmdline 2>/dev/null | grep -Fq 'hm.js'; then`,
    `    kill -9 ${pid} 2>/dev/null || true`,
    `  fi`,
    `fi`,
  ].join('\n');
  await execAsync(resolveTrustedWslExe(), [...distroArgs, '-e', 'bash', '-lc', killCmd], {
    cwd: REPO_ROOT,
    env,
    timeoutMs: 5000,
  }).catch(() => {});
}

async function cleanupWslCacheDir(wslCacheDir, { distro = null, env = process.env } = {}) {
  if (typeof wslCacheDir !== 'string' || !/^\/tmp\/hm-smoke-wsl-[0-9a-f]{16}$/.test(wslCacheDir)) {
    return false;
  }
  const distroArgs = distro ? ['-d', distro] : [];
  const res = await execAsync(resolveTrustedWslExe(), [...distroArgs, '-e', 'rm', '-rf', '--', wslCacheDir], {
    cwd: REPO_ROOT,
    env,
    timeoutMs: 5000,
  }).catch(() => null);
  return res?.status === 0 && !res.error;
}

const WSL_LAUNCHER_PID_FILE = 'launcher.pid';

/**
 * Build the `bash -lc` launcher for the owned WSL session. It records the launcher's Linux PID and
 * `/proc/$$/stat` start time inside `wslCacheDir` BEFORE `exec node` (exec keeps both), so the process
 * can be killed even when startup times out before the session descriptor exists.
 */
export function buildWslLauncherCommand({ wslCacheDir, wslBinPath, cols, rows }) {
  const pidFile = shellSingleQuote(`${wslCacheDir}/${WSL_LAUNCHER_PID_FILE}`);
  return [
    `mkdir -p -m 700 ${shellSingleQuote(wslCacheDir)}`,
    `printf '%s %s\\n' "$$" "$(awk '{sub(/^.*\\) /, ""); print $20}' /proc/$$/stat)" > ${pidFile}`,
    `HM_NO_WELCOME=1 HM_CACHE_DIR=${shellSingleQuote(wslCacheDir)} exec node ${shellSingleQuote(wslBinPath)} remote spawn --foreground --http --full --cols ${cols} --rows ${rows}`,
  ].join(' && ');
}

/** Parse a `<pid> <starttime>` launcher record; returns null unless both fields are positive integers. */
export function parseWslLauncherPidRecord(raw) {
  const m = /^(\d{1,10}) (\d{1,20})$/.exec(String(raw ?? '').trim());
  if (!m) return null;
  const pid = Number(m[1]);
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  return { pid, startTime: m[2] };
}

async function readWslLauncherPidRecord(wslCacheDir, { distro = null, env = process.env } = {}) {
  if (typeof wslCacheDir !== 'string' || !/^\/tmp\/hm-smoke-wsl-[0-9a-f]{16}$/.test(wslCacheDir)) return null;
  const distroArgs = distro ? ['-d', distro] : [];
  const res = await execAsync(resolveTrustedWslExe(), [...distroArgs, '-e', 'cat', '--', `${wslCacheDir}/${WSL_LAUNCHER_PID_FILE}`], {
    cwd: REPO_ROOT,
    env,
    timeoutMs: 5000,
  }).catch(() => null);
  if (!res || res.status !== 0 || res.error) return null;
  return parseWslLauncherPidRecord(res.stdout);
}

export async function spawnOwnedWslHeadlessServer({
  wslBinPath,
  cols,
  rows,
  distro = null,
  env = process.env,
  timeoutMs = 25_000,
  signal = null,
}) {
  if (signal?.aborted) {
    throw makeAbortError(signal.reason);
  }

  const nonce = crypto.randomBytes(8).toString('hex');
  const wslCacheDir = `/tmp/hm-smoke-wsl-${nonce}`;
  const distroArgs = distro ? ['-d', distro] : [];
  const bashCmd = buildWslLauncherCommand({ wslCacheDir, wslBinPath, cols, rows });

  const stderrChunks = [];
  let stderrBytes = 0;
  let exited = false;
  let exitCode = null;
  let spawnErr = null;
  let linuxPid = null;
  let linuxStartTime = null;

  const child = spawn(resolveTrustedWslExe(), [...distroArgs, '-e', 'bash', '-lc', bashCmd], {
    cwd: REPO_ROOT,
    env,
    shell: false,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe'],
  });

  let resolveExit;
  const exitPromise = new Promise((resolve) => {
    resolveExit = resolve;
  });

  child.stderr?.on('data', (chunk) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (stderrBytes < 4096) {
      const remaining = 4096 - stderrBytes;
      stderrChunks.push(buf.length > remaining ? buf.subarray(0, remaining) : buf);
      stderrBytes += Math.min(buf.length, remaining);
    }
  });
  child.on('error', (err) => {
    spawnErr = err;
    exited = true;
    resolveExit();
  });
  child.on('exit', (code) => {
    exitCode = code;
    exited = true;
    resolveExit();
  });

  const handle = {
    child,
    wslCacheDir,
    get pid() {
      return linuxPid;
    },
    get startTime() {
      return linuxStartTime;
    },
    isExited: () => exited,
    waitForExit: async (waitMs = 2000) => {
      if (exited) return true;
      await Promise.race([
        exitPromise,
        new Promise((resolve) => setTimeout(resolve, waitMs)),
      ]);
      return exited;
    },
    forceKill: async () => {
      if (!exited) {
        try {
          child.kill('SIGKILL');
        } catch {
          // Already exited
        }
      }
      if (linuxPid && linuxStartTime) {
        await terminateWslProcessIfMatched(linuxPid, linuxStartTime, { distro, env });
        return;
      }
      // Startup failed before the session descriptor arrived: fall back to the launcher's own record.
      const record = await readWslLauncherPidRecord(wslCacheDir, { distro, env });
      if (record) {
        await terminateWslProcessIfMatched(record.pid, record.startTime, { distro, env });
      }
    },
    cleanupDir: () => cleanupWslCacheDir(wslCacheDir, { distro, env }),
  };

  const readSessionCmd = `for f in ${shellSingleQuote(`${wslCacheDir}/remote`)}/session-*.json; do [ -f "$f" ] && cat "$f" && break; done`;
  const deadline = Date.now() + timeoutMs;

  const abortAndCleanup = async () => {
    await handle.forceKill();
    await handle.waitForExit(1000);
    await handle.cleanupDir();
  };

  while (Date.now() < deadline) {
    if (signal?.aborted) {
      await abortAndCleanup();
      throw makeAbortError(signal.reason);
    }
    if (spawnErr) {
      await handle.cleanupDir();
      throw new Error(`Failed to spawn hm remote inside WSL: ${spawnErr.message}`);
    }
    if (exited) {
      await handle.cleanupDir();
      const errText = stderrChunks.length > 0 ? Buffer.concat(stderrChunks).toString('utf8').trim() : 'no output';
      throw new Error(`WSL headless hm remote session exited prematurely (code ${exitCode ?? '?'}): ${errText}`);
    }

    const probe = await execAsync(resolveTrustedWslExe(), [...distroArgs, '-e', 'bash', '-lc', readSessionCmd], {
      cwd: REPO_ROOT,
      env,
      timeoutMs: 5000,
      signal,
    });
    if (probe.aborted) {
      await abortAndCleanup();
      throw makeAbortError(probe.error);
    }
    if (probe.status === 0 && probe.stdout.trim()) {
      const parsed = parseJsonSafe(probe.stdout);
      const session = parsed.ok ? parsed.value : null;
      if (session && Number.isInteger(session.pid) && session.pid > 0 && session.httpUrl && session.token) {
        linuxPid = session.pid;
        linuxStartTime = await readWslProcessStartTime(linuxPid, { distro, env });
        try {
          child.stderr?.removeAllListeners('data');
          child.stderr?.destroy();
        } catch {
          // Ignore stream cleanup errors
        }
        return { ...handle, session };
      }
    }

    try {
      await delayMs(120, signal);
    } catch (err) {
      await abortAndCleanup();
      throw err;
    }
  }

  await abortAndCleanup();
  throw new Error('Timed out waiting for WSL headless hm remote session to become ready.');
}

function shellSingleQuote(str) {
  return `'${String(str).replace(/'/g, `'\\''`)}'`;
}

function extractHeaderAnsiSignature(ansiText) {
  const normalized = String(ansiText || '').replace(/\r\n?/g, '\n');
  const head = normalized.split('\n').slice(0, 2).join('\n');
  const matches = head.match(SGR_COLOR_RE) || [];
  return matches.join('|');
}

function extractRichAnsiSignature(ansiText) {
  const normalized = String(ansiText || '').replace(/\r\n?/g, '\n');
  const head = normalized.split('\n').slice(0, 2).join('\n');
  const matches = head.match(TRUECOLOR_OR_256_SGR_RE) || [];
  return matches.join('|');
}

export function findAsciiModeViolation(text, { strict = true } = {}) {
  const str = String(text ?? '');
  const re = strict ? NON_ASCII_RE : RENDERER_NON_ASCII_RE;
  const match = str.match(re);
  if (!match) return null;
  const idx = match.index ?? 0;
  const lineNum = str.slice(0, idx).split('\n').length;
  const lineText = str.split('\n')[lineNum - 1] || '';
  return {
    char: match[0],
    codePointHex: match[0].codePointAt(0).toString(16).toUpperCase(),
    row: lineNum,
    lineText,
  };
}

function formatCrossOsEvidenceComment(anomaly, envInfo = {}) {
  const extraTokens = [
    ...(Array.isArray(envInfo?.extraTokens) ? envInfo.extraTokens : []),
    ...(Array.isArray(envInfo?.canaryTokens) ? envInfo.canaryTokens : []),
  ];
  const redactOpts = { extraTokens, homeDir: envInfo?.homeDir };
  const fp = String(anomaly?.fingerprint || buildSmokeFingerprint(anomaly));
  const label = redactSmokeText(String(anomaly?.label || 'screen'), redactOpts).trim() || 'screen';
  const detail = redactSmokeText(String(anomaly?.detail || 'Anomaly reproduced by remote smoke suite.'), redactOpts).trim();
  const excerpt = redactSmokeText(String(anomaly?.excerpt || ''), redactOpts).trim();
  const systemInfoOptedOut = Boolean(envInfo?.systemInfoOptedOut);
  const envGuid = redactSmokeText(String(envInfo?.environmentId || 'unavailable'), redactOpts).trim();
  const platform = redactSmokeText(
    String(
      envInfo?.platform ||
        envInfo?.os ||
        (systemInfoOptedOut ? 'withheld (opted-out)' : `${process.platform} (${process.arch})`)
    ),
    redactOpts
  ).trim();
  const nodeVersion = redactSmokeText(
    String(
      envInfo?.nodeVersion || (systemInfoOptedOut ? 'withheld (opted-out)' : process.version)
    ),
    redactOpts
  ).trim();
  const hmVersion = redactSmokeText(String(envInfo?.hmVersion || 'unknown'), redactOpts).trim();

  const rawBody = [
    '### Cross-OS Smoke Suite Evidence',
    '',
    `- **Repro Label:** \`${label}\``,
    `- **Detail:** ${detail}`,
    `- **Environment GUID:** \`${envGuid}\``,
    `- **OS / Platform:** ${platform}`,
    `- **Node.js:** ${nodeVersion}`,
    `- **hm version:** ${hmVersion}`,
    ...(excerpt ? ['', '```text', excerpt, '```'] : []),
    '',
    `<!-- smoke-fingerprint:${fp} -->`,
  ].join('\n');

  return redactSmokeText(rawBody, redactOpts);
}

/**
 * Compute deduplicated GitHub bug filing actions (`wouldCreate`, `wouldComment`)
 * for objective bug-severity anomalies against currently open issues.
 * `secret-leak` findings are NEVER planned for public GitHub issues; they are
 * separated into `privateAdvisories` directing the operator to SECURITY.md.
 *
 * @param {Array<{ kind?: string, label?: string, fingerprint?: string, severity?: string, detail?: string, row?: number, excerpt?: string }>} anomalies
 * @param {Array<{ number: number, title: string, body?: string, state?: string }>} openIssues
 * @param {Record<string, any>} [envInfo]
 * @returns {{
 *   wouldCreate: Array<{ fingerprint: string, kind: string, label: string, title: string, body: string, labels: string[] }>,
 *   wouldComment: Array<{ issueNumber: number, issueTitle: string, fingerprint: string, kind: string, label: string, body: string }>,
 *   privateAdvisories: Array<{ fingerprint: string, kind: string, label: string, detail: string, guidance: string }>,
 * }}
 */
export function planBugFilingActions(anomalies = [], openIssues = [], envInfo = {}) {
  const bugAnomalies = Array.isArray(anomalies)
    ? anomalies.filter((a) => a && a.severity === 'bug')
    : [];

  const redactOpts = {
    extraTokens: [
      ...(Array.isArray(envInfo?.extraTokens) ? envInfo.extraTokens : []),
      ...(Array.isArray(envInfo?.canaryTokens) ? envInfo.canaryTokens : []),
    ],
    homeDir: envInfo?.homeDir,
  };

  const seenFingerprints = new Set();
  const seenCommentIssues = new Set();
  const wouldCreate = [];
  const wouldComment = [];
  const privateAdvisories = [];

  for (const anomaly of bugAnomalies) {
    const kind = String(anomaly.kind || 'unknown').toLowerCase();
    const fingerprint = String(anomaly.fingerprint || buildSmokeFingerprint(anomaly)).toLowerCase();
    if (seenFingerprints.has(fingerprint)) continue;
    seenFingerprints.add(fingerprint);

    if (kind === 'secret-leak') {
      privateAdvisories.push({
        fingerprint,
        kind: 'secret-leak',
        label: redactSmokeText(String(anomaly.label || 'screen'), redactOpts).trim() || 'screen',
        detail: redactSmokeText(
          String(anomaly.detail || 'Secret leak detected; excluded from public GitHub filing.'),
          redactOpts
        ).trim(),
        guidance: 'Report privately per SECURITY.md#how-we-handle-vulnerabilities; evidence kept local only.',
      });
      continue;
    }

    const match = matchExistingOpenIssue({ ...anomaly, fingerprint }, openIssues);
    if (match) {
      if (seenCommentIssues.has(match.number)) continue;
      seenCommentIssues.add(match.number);
      wouldComment.push({
        issueNumber: match.number,
        issueTitle: match.title,
        fingerprint,
        kind: String(anomaly.kind || 'unknown'),
        label: String(anomaly.label || 'screen'),
        body: formatCrossOsEvidenceComment({ ...anomaly, fingerprint }, envInfo),
      });
    } else {
      const formatted = formatSmokeBugIssue({ ...anomaly, fingerprint }, envInfo);
      wouldCreate.push({
        fingerprint,
        kind: String(anomaly.kind || 'unknown'),
        label: String(anomaly.label || 'screen'),
        title: formatted.title,
        body: formatted.body,
        labels: formatted.labels,
      });
    }
  }

  return { wouldCreate, wouldComment, privateAdvisories };
}

export function parseOpenIssuesOutput(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) {
    return { ok: true, issues: [] };
  }
  const asJson = parseJsonSafe(trimmed);
  if (asJson.ok) {
    if (Array.isArray(asJson.value)) {
      const flattened = asJson.value.flatMap((entry) => (Array.isArray(entry) ? entry : [entry]));
      return {
        ok: true,
        issues: flattened.filter((it) => it && typeof it === 'object' && !it.pull_request),
      };
    }
    if (asJson.value && typeof asJson.value === 'object') {
      return {
        ok: true,
        issues: asJson.value.pull_request ? [] : [asJson.value],
      };
    }
    return { ok: false, error: 'expected JSON array or NDJSON issue records' };
  }

  // Parse NDJSON output produced by `gh api --paginate --jq`
  const issues = [];
  for (const line of trimmed.split(/\r?\n/)) {
    const clean = line.trim();
    if (!clean) continue;
    const item = parseJsonSafe(clean);
    if (!item.ok || !item.value || typeof item.value !== 'object' || Array.isArray(item.value)) {
      return { ok: false, error: item.ok ? 'expected JSON object per NDJSON line' : item.error };
    }
    if (!item.value.pull_request) {
      issues.push(item.value);
    }
  }
  return { ok: true, issues };
}

export async function executeBugFiling(
  anomalies,
  envInfo,
  { dryRun = false, repo = DEFAULT_REPO, signal = null, resolveGhExe = resolveSafeGhExecutable } = {}
) {
  if (signal?.aborted) {
    throw makeAbortError(signal.reason);
  }
  if (!SAFE_GH_REPO_RE.test(String(repo || ''))) {
    return {
      ok: false,
      dryRun,
      error: `Invalid GitHub repository "${String(repo || '')}".`,
      openIssueCount: 0,
      wouldCreate: [],
      wouldComment: [],
      privateAdvisories: [],
      created: [],
      commented: [],
    };
  }

  // Resolve `gh` once, outside the working directory, so neither the caller's directory nor this
  // checkout (`REPO_ROOT`) can supply a `gh` that runs with the caller's GitHub credentials. All reads and writes are pinned to github.com (ignores `GH_HOST`).
  const ghExe = resolveGhExe({ cwd: REPO_ROOT });
  if (!ghExe) {
    return {
      ok: false,
      dryRun,
      error: 'Trusted GitHub CLI (gh) executable not found outside the working directory.',
      openIssueCount: 0,
      wouldCreate: [],
      wouldComment: [],
      privateAdvisories: [],
      created: [],
      commented: [],
    };
  }
  const hostRepo = `${SMOKE_GH_HOST}/${repo}`;

  const listRes = await execAsync(
    ghExe,
    [
      'api',
      '--hostname',
      SMOKE_GH_HOST,
      '--paginate',
      `repos/${repo}/issues?state=open&per_page=100`,
      '--jq',
      '.[] | select(.pull_request == null) | {number, title, body, state: "OPEN"}',
    ],
    { cwd: REPO_ROOT, env: process.env, timeoutMs: 30_000, signal }
  );
  if (listRes.aborted) {
    throw makeAbortError(listRes.error);
  }
  if (listRes.status !== 0 || listRes.error) {
    return {
      ok: false,
      dryRun,
      error: `Failed to fetch open issues via gh: ${(listRes.stderr || listRes.error?.message || `exit ${listRes.status}`).trim()}`,
      openIssueCount: 0,
      wouldCreate: [],
      wouldComment: [],
      privateAdvisories: [],
      created: [],
      commented: [],
    };
  }

  const parsed = parseOpenIssuesOutput(listRes.stdout);
  if (!parsed.ok) {
    return {
      ok: false,
      dryRun,
      error: `Failed to parse open issues JSON from gh: ${parsed.error}`,
      openIssueCount: 0,
      wouldCreate: [],
      wouldComment: [],
      privateAdvisories: [],
      created: [],
      commented: [],
    };
  }
  const openIssues = parsed.issues;
  const plan = planBugFilingActions(anomalies, openIssues, envInfo);

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      openIssueCount: openIssues.length,
      wouldCreate: plan.wouldCreate,
      wouldComment: plan.wouldComment,
      privateAdvisories: plan.privateAdvisories,
      created: [],
      commented: [],
    };
  }

  const created = [];
  const commented = [];
  const errors = [];

  for (const item of plan.wouldCreate) {
    if (signal?.aborted) {
      throw makeAbortError(signal.reason);
    }
    const args = ['issue', 'create', '-R', hostRepo, '--title', item.title, '--body', item.body];
    for (const lbl of item.labels) {
      args.push('--label', lbl);
    }
    const res = await execAsync(ghExe, args, { cwd: REPO_ROOT, env: process.env, timeoutMs: 20_000, signal });
    if (res.aborted) {
      throw makeAbortError(res.error);
    }
    if (res.status === 0 && !res.error) {
      created.push({ fingerprint: item.fingerprint, title: item.title, url: res.stdout.trim() });
    } else {
      errors.push(`create(${item.fingerprint}): ${(res.stderr || res.error?.message || `exit ${res.status}`).trim()}`);
    }
  }

  for (const item of plan.wouldComment) {
    if (signal?.aborted) {
      throw makeAbortError(signal.reason);
    }
    if (!Number.isSafeInteger(item.issueNumber) || item.issueNumber <= 0) {
      errors.push(`comment(invalid): invalid issue number ${String(item.issueNumber)}`);
      continue;
    }
    const res = await execAsync(
      ghExe,
      ['issue', 'comment', '-R', hostRepo, String(item.issueNumber), '--body', item.body],
      { cwd: REPO_ROOT, env: process.env, timeoutMs: 20_000, signal }
    );
    if (res.aborted) {
      throw makeAbortError(res.error);
    }
    if (res.status === 0 && !res.error) {
      commented.push({ fingerprint: item.fingerprint, issueNumber: item.issueNumber, url: res.stdout.trim() });
    } else {
      errors.push(`comment(#${item.issueNumber}): ${(res.stderr || res.error?.message || `exit ${res.status}`).trim()}`);
    }
  }

  return {
    ok: errors.length === 0,
    dryRun: false,
    openIssueCount: openIssues.length,
    wouldCreate: plan.wouldCreate,
    wouldComment: plan.wouldComment,
    privateAdvisories: plan.privateAdvisories,
    created,
    commented,
    ...(errors.length > 0 ? { errors } : {}),
  };
}

function detectCanaryLeak(text, canaryTokens) {
  if (!text || !Array.isArray(canaryTokens) || canaryTokens.length === 0) return null;
  const str = String(text);
  for (const token of canaryTokens) {
    if (token && str.includes(token)) {
      return token;
    }
  }
  return null;
}

function collectFixtureCanaries(fixture) {
  const tokens = [fixture.canaryToken];
  try {
    const settingsPath = path.join(fixture.homeDir, '.claude', 'settings.json');
    const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    if (typeof parsed?.env?.ANTHROPIC_API_KEY === 'string' && parsed.env.ANTHROPIC_API_KEY.length > 0) {
      tokens.push(parsed.env.ANTHROPIC_API_KEY);
    }
  } catch {
    // Fallback to primary canary token only
  }
  return [...new Set(tokens)];
}

/**
 * Read the host's outbound-reporting policy, failing closed.
 *
 * Defaults apply only when neither the primary nor the legacy `config.json` exists. A config file that
 * exists but cannot be read or parsed must NOT fall back to the permissive defaults: public filing is disabled and system info is
 * treated as opted out.
 *
 * @param {{ configDir?: string, legacyConfigPath?: string }} [opts]
 * @returns {{ hostBugReportEnabled: boolean, hostSystemInfoOptedOut: boolean, hostConfigState: 'missing' | 'ok' | 'unreadable' }}
 */
export function readHostReportingPolicy(opts = {}) {
  const failClosed = { hostBugReportEnabled: false, hostSystemInfoOptedOut: true, hostConfigState: 'unreadable' };
  const isMissing = (code) => code === 'ENOENT' || code === 'ENOTDIR';
  const explicitDir = Boolean(
    (typeof opts?.configDir === 'string' && opts.configDir.trim()) ||
      (process.env.HM_CONFIG_DIR && process.env.HM_CONFIG_DIR.trim())
  );
  const legacyPath =
    typeof opts?.legacyConfigPath === 'string'
      ? opts.legacyConfigPath
      : explicitDir
        ? null
        : path.join(getLegacyConfigDir(), 'config.json');
  // Same order as the product loader: primary config.json, then the legacy location. Each candidate is
  // read once; the first one that exists decides, and it must be a readable JSON object.
  for (const candidate of [getConfigPath(opts), legacyPath]) {
    if (!candidate) continue;
    const read = readRegularFileNonBlocking(candidate);
    if (read.text === null) {
      if (isMissing(read.code)) continue;
      return failClosed;
    }
    let raw;
    try {
      raw = JSON.parse(read.text);
    } catch {
      return failClosed;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return failClosed;
    const flag = (val) => (val === undefined ? true : val === true);
    return {
      hostBugReportEnabled: flag(raw.bugReportEnabled),
      hostSystemInfoOptedOut: !flag(raw.shareSystemInfo),
      hostConfigState: 'ok',
    };
  }
  // Neither file exists: product defaults (reporting on, system info shared).
  return { hostBugReportEnabled: true, hostSystemInfoOptedOut: false, hostConfigState: 'missing' };
}

/**
 * `--live` promises a non-destructive run, but TUI startup persists a generated `environmentId` when an
 * existing config.json has none and `shareEnvironmentId` is not off. Detect that case before spawning.
 */
export function liveStartupWouldWriteConfig(cfg, configExists) {
  if (!configExists || !cfg || typeof cfg !== 'object') return false;
  if (cfg.shareEnvironmentId === false) return false;
  return !(typeof cfg.environmentId === 'string' && UUID_RE.test(cfg.environmentId));
}

/**
 * Read a regular file without ever blocking: `O_NONBLOCK` + `fstat` reject FIFOs, sockets, devices and
 * directories before any read. Returns `{ text }` or `{ text: null, code }`.
 */
function readRegularFileNonBlocking(filePath, maxBytes = 4 * 1024 * 1024) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, (fs.constants.O_RDONLY || 0) | (fs.constants.O_NONBLOCK || 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { text: null, code: 'ENOTREG' };
    if (st.size > maxBytes) return { text: null, code: 'EFBIG' };
    return { text: fs.readFileSync(fd, 'utf8') };
  } catch (err) {
    return { text: null, code: err?.code || 'EIO' };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors
      }
    }
  }
}

/**
 * Build the environment metadata that public issues/comments may carry. System details are withheld
 * when EITHER the host (`shareSystemInfo: false`) or the target opted out.
 */
export function buildSmokeEnvInfo(infoPayload, { hostSystemInfoOptedOut = false, ...extra } = {}) {
  const systemInfoOptedOut = Boolean(
    hostSystemInfoOptedOut || infoPayload?.systemInfoOptedOut || infoPayload?.environment?.systemInfoOptedOut
  );
  return {
    environmentId: infoPayload?.environmentId || null,
    systemInfoOptedOut,
    // Under opt-out only the coarse OS family is kept (never arch or the runner's own platform).
    platform:
      !systemInfoOptedOut && infoPayload?.environment?.osFamily && infoPayload?.environment?.arch
        ? `${infoPayload.environment.osFamily} (${infoPayload.environment.arch})`
        : infoPayload?.environment?.osFamily ||
          infoPayload?.environment?.platform ||
          (systemInfoOptedOut ? 'withheld (opted-out)' : `${process.platform} (${process.arch})`),
    nodeVersion: systemInfoOptedOut
      ? 'withheld (opted-out)'
      : infoPayload?.environment?.nodeVersion || process.version,
    hmVersion: infoPayload?.appVersion || 'unknown',
    ...extra,
  };
}

/** A `screen --ansi` response is usable for color comparison only when it succeeded with non-empty text. */
export function hasUsableAnsiCapture(res) {
  return Boolean(res?.ok && typeof res.data?.text === 'string' && res.data.text.length > 0);
}

/**
 * Evaluate the Simple/Full view toggle roundtrip. Both key presses must succeed and all three state reads
 * must succeed with a non-empty `visibleTabs` array before the tab counts are compared.
 */
export function evaluateViewModeRoundtrip({ keyResults = [], states = [] } = {}) {
  const keysOk = keyResults.length === 2 && keyResults.every((r) => r?.ok === true);
  const counts = states.map((st) =>
    st?.ok === true && Array.isArray(st.data?.visibleTabs) && st.data.visibleTabs.length > 0
      ? st.data.visibleTabs.length
      : null
  );
  const statesOk = counts.length === 3 && counts.every((c) => c !== null);
  const [before, mid, after] = counts;
  const ok = Boolean(keysOk && statesOk && before !== mid && before === after);
  const show = (c) => (c === null || c === undefined ? 'invalid' : String(c));
  return {
    ok,
    detail: `visibleTabs: ${show(before)} -> ${show(mid)} -> ${show(after)} keysOk=${keysOk} statesOk=${statesOk}`,
  };
}

/**
 * Why the About probe must not run, or null. `a` toggles a saved preference if Help closes first, so
 * it is never sent to a shared --url session; the About frame shows Node/OS/WSL details.
 */
export function aboutProbeSkipReason({ mode, systemInfoOptedOut }) {
  if (mode === 'url') return 'shared --url session';
  if (systemInfoOptedOut) return 'system info opted out';
  return null;
}

/**
 * Dismiss Help, or an About the suite itself tried to open. True only when the target confirms no modal.
 * @param {{ readState: () => Promise<any>, sendEscape: () => Promise<unknown>, aboutProbed: boolean }} io
 */
export async function closeHelpAndAbout({ readState, sendEscape, aboutProbed }) {
  let st = await readState();
  if (st.data?.activeModal === 'help' || (aboutProbed && st.data?.activeModal === 'about')) {
    await sendEscape();
    st = await readState();
  }
  return Boolean(st.ok && st.data?.activeModal === null);
}

/** Lists the files runs wrote into an output directory, so a later run deletes those and nothing else. */
export const SMOKE_MANIFEST = '.hm-smoke-manifest.json';
// Only the shapes the suite writes: no entry can name a path outside the output directory.
const OWNED_OUTPUT_RE = /^(?:index\.html|capture-bundle\.json|frames\/[a-z0-9_-][a-z0-9._-]*)$/;

/** Delete what an earlier run recorded as its own. No readable manifest means nothing is deleted. */
export function removeRecordedOutputs(outDir) {
  const manifestPath = path.join(outDir, SMOKE_MANIFEST);
  let files;
  let fd = null;
  try {
    // Open first, then check and read the same descriptor. O_NONBLOCK keeps a FIFO from hanging the run.
    const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
    fd = fs.openSync(manifestPath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    // Windows has no O_NOFOLLOW, so a linked manifest is rejected here.
    if (!fs.fstatSync(fd).isFile() || fs.lstatSync(manifestPath).isSymbolicLink()) return;
    files = JSON.parse(fs.readFileSync(fd, 'utf8'))?.files;
  } catch (err) {
    // ELOOP: O_NOFOLLOW refused a symlink. EISDIR: Windows refused a directory.
    if (['ENOENT', 'ELOOP', 'EISDIR'].includes(err?.code) || err instanceof SyntaxError) return;
    throw err;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
  if (!Array.isArray(files)) return;
  for (const name of files) {
    if (typeof name !== 'string' || !OWNED_OUTPUT_RE.test(name)) continue;
    const file = path.join(outDir, name);
    if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) fs.unlinkSync(file);
  }
}

export async function runSmokeSuite(opts) {
  const mode = opts?.mode === undefined || opts?.mode === null ? 'sandbox' : String(opts.mode);
  if (!VALID_SMOKE_MODES.has(mode)) {
    throw new Error(`Invalid smoke mode "${mode}". Expected one of: sandbox, live, url, wsl.`);
  }

  let validatedUrl = null;
  if (mode === 'url') {
    const rawUrl = typeof opts?.url === 'string' ? opts.url.trim() : '';
    if (!rawUrl) {
      throw new Error('Mode "url" requires a valid http(s):// URL.');
    }
    let parsedUrl;
    try {
      parsedUrl = new URL(rawUrl);
    } catch {
      throw new Error(`Invalid --url "${rawUrl}". Expected http://host:port or https://host:port.`);
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new Error(`Unsupported --url protocol "${parsedUrl.protocol}". Use http:// or https://.`);
    }
    validatedUrl = parsedUrl.toString().replace(/\/+$/, '');
  }

  let validatedDistro = null;
  if (opts?.distro !== null && opts?.distro !== undefined && String(opts.distro).trim() !== '') {
    if (mode !== 'wsl') {
      throw new Error('Option `--distro` is only valid with `--wsl`.');
    }
    const rawDistro = String(opts.distro).trim();
    if (!SAFE_DISTRO_RE.test(rawDistro)) {
      throw new Error(`Invalid --distro "${rawDistro}". Expected a valid WSL distro name.`);
    }
    validatedDistro = rawDistro;
  }

  const rawViewports = Array.isArray(opts?.viewports) && opts.viewports.length > 0 ? opts.viewports : [...DEFAULT_VIEWPORTS];
  const validatedViewports = rawViewports.map((vp) => {
    const cols = Number(vp?.cols);
    const rows = Number(vp?.rows);
    if (!Number.isInteger(cols) || cols < 60 || cols > 500 || !Number.isInteger(rows) || rows < 18 || rows > 200) {
      throw new Error(`Invalid viewport dimensions (${String(vp?.cols)}x${String(vp?.rows)}). Expected cols 60..500, rows 18..200.`);
    }
    return { cols, rows, spec: `${cols}x${rows}` };
  });

  const outDir = opts?.outDir
    ? assertSafeOutputDir(opts.outDir, { label: 'output directory' })
    : fs.mkdtempSync(path.join(os.tmpdir(), 'hm-smoke-remote-'));
  const framesDir = assertSafeOutputDir(path.join(outDir, 'frames'), {
    label: 'frames directory',
    expectedParentDir: outDir,
  });
  removeRecordedOutputs(outDir);
  const ownedOutputs = new Set();
  const saveManifest = () =>
    writeFilePrivate(
      path.join(outDir, SMOKE_MANIFEST),
      `${JSON.stringify({ schemaVersion: 1, files: [...ownedOutputs] }, null, 2)}\n`,
      outDir
    );
  saveManifest();
  // Recorded only after the write succeeds: a failed write must not claim a user's file of that name.
  // The cost is that a run killed between the two steps leaves that one file behind.
  const writeOutput = (filePath, content, parentDir) => {
    writeFilePrivate(filePath, content, parentDir);
    ownedOutputs.add(path.relative(outDir, filePath).split(path.sep).join('/'));
    saveManifest();
  };

  const abortController = new AbortController();
  const externalSignal = opts?.signal || null;
  const onExternalAbort = () => {
    abortController.abort(makeAbortError(externalSignal?.reason || 'Aborted'));
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      abortController.abort(makeAbortError(externalSignal.reason || 'Aborted'));
    } else {
      externalSignal.addEventListener?.('abort', onExternalAbort, { once: true });
    }
  }

  let termSignalCount = 0;
  const onTermSignal = (sig) => {
    termSignalCount += 1;
    const code = sig === 'SIGTERM' ? 143 : 130;
    if (termSignalCount > 1) {
      process.exit(code);
    }
    const err = new Error(`Interrupted by ${sig}`);
    err.name = 'AbortError';
    err.code = 'ABORT_ERR';
    err.signal = sig;
    err.exitCode = code;
    abortController.abort(err);
  };
  const onSigInt = () => onTermSignal('SIGINT');
  const onSigTerm = () => onTermSignal('SIGTERM');
  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);

  const checkCancelled = () => {
    if (abortController.signal.aborted) {
      throw makeAbortError(abortController.signal.reason);
    }
  };

  let fixture = null;
  let baseEnv = process.env;
  let execCwd = REPO_ROOT;
  let canaryTokens = [];
  let extraRedactTokens = getHostUserPathTokens();
  let ownedServer = null;
  let ownedWslServer = null;
  let wslBinPath = null;
  let targetArgs = [];
  let remoteTarget = null;
  let remoteEnv = process.env;
  let bugReportEnabled = false;
  const { hostBugReportEnabled, hostSystemInfoOptedOut } = readHostReportingPolicy();
  const maxIdlePolls =
    Number.isInteger(opts?.maxIdlePolls) && opts.maxIdlePolls > 0 ? opts.maxIdlePolls : MAX_IDLE_POLLS;
  const retryDelayMs =
    Number.isFinite(opts?.retryDelayMs) && opts.retryDelayMs >= 0 ? opts.retryDelayMs : RETRY_DELAY_MS;
  const settleDelayMs =
    Number.isFinite(opts?.settleDelayMs) && opts.settleDelayMs >= 0 ? opts.settleDelayMs : SETTLE_DELAY_MS;
  const pollDelayMs =
    Number.isFinite(opts?.pollDelayMs) && opts.pollDelayMs >= 0 ? opts.pollDelayMs : POLL_DELAY_MS;
  const delayRetry = (signal = null) => delayMs(retryDelayMs, signal);
  const delaySettle = (signal = null) => delayMs(settleDelayMs, signal);
  const delayPoll = (signal = null) => delayMs(pollDelayMs, signal);

  const checks = [];
  const cliChecks = [];
  const sandboxMutatingChecks = [];
  const capturedModals = new Set();
  const anomalies = [];
  const frames = [];
  let canaryAuditLeaks = 0;

  const recordCheck = (list, name, ok, detail = '') => {
    list.push({ name, ok: Boolean(ok), detail: String(detail || '') });
  };

  const recordCanaryCheck = (sourceLabel, text) => {
    if (canaryTokens.length === 0) return true;
    const leaked = detectCanaryLeak(text, canaryTokens);
    if (leaked) {
      canaryAuditLeaks += 1;
      anomalies.push({
        kind: 'secret-leak',
        fingerprint: buildSmokeFingerprint({ kind: 'secret-leak', label: sourceLabel }),
        label: sourceLabel,
        severity: 'bug',
        detail: `Canary secret token leaked in ${sourceLabel}`,
      });
      return false;
    }
    return true;
  };

  const getRedactOpts = () => ({
    extraTokens: [...canaryTokens, ...extraRedactTokens],
    homeDir: fixture?.homeDir,
  });

  let infoPayload = null;
  let activeViewports = [];
  // True once the suite sent its first key/type to the target; --url teardown restores only after that.
  let droveTarget = false;
  // True when a modal could not be confirmed closed: later keys, teardown's included, could act on it.
  let screenStateUnknown = false;

  try {
    try {
      checkCancelled();

    // 1. Prepare mode environment & target session
    if (mode === 'sandbox') {
      fixture = createSandboxFixture(os.tmpdir());
      baseEnv = buildSandboxEnv(fixture);
      remoteEnv = baseEnv;
      execCwd = fixture.workspaceDir;
      canaryTokens = collectFixtureCanaries(fixture);
      // The backup diff can show the JSON field name beside its masked value.
      // Audit the full canary first and scrub the field name from saved frames.
      extraRedactTokens.push('HM_SMOKE_CANARY_SECRET');
    } else if (mode === 'live') {
      baseEnv = buildChildEnv(process.env, [
        ['HM_REMOTE_URL', null],
        ['HM_REMOTE_TOKEN', null],
        ['HM_NO_WELCOME', '1'],
      ]);
      remoteEnv = baseEnv;
      execCwd = REPO_ROOT;
      if (liveStartupWouldWriteConfig(loadConfigReadOnly(), configFileExists())) {
        throw new Error(
          '--live would write to config.json: it has no environmentId, so TUI startup would persist a new one. Run `hm` once first, or use --sandbox.'
        );
      }
    } else if (mode === 'url') {
      const tokenEnvVar = opts?.tokenEnv || 'HM_REMOTE_TOKEN';
      if (!SAFE_ENV_VAR_RE.test(tokenEnvVar)) {
        throw new Error(`Invalid --token-env "${tokenEnvVar}". Expected an environment variable name.`);
      }
      const token = readEnvVar(tokenEnvVar).trim();
      if (!token) {
        throw new Error(
          `Missing bearer token in environment variable "${tokenEnvVar}". Set ${tokenEnvVar} before running --url mode.`
        );
      }
      extraRedactTokens.push(token);
      remoteEnv = buildChildEnv(process.env, [
        ['HM_REMOTE_TOKEN', token],
        ['HM_REMOTE_URL', null],
      ]);
      const allowInsecureHttp = Boolean(opts?.allowInsecureHttp);
      targetArgs = ['--url', validatedUrl, ...(allowInsecureHttp ? ['--allow-insecure-http'] : [])];
      remoteTarget = resolveRemoteTarget({ url: validatedUrl, token, allowInsecureHttp });
    } else if (mode === 'wsl') {
      baseEnv = buildChildEnv(process.env, [
        ['HM_REMOTE_URL', null],
        ['HM_REMOTE_TOKEN', null],
      ]);
      wslBinPath = await resolveWslPathInDistro(HM_BIN, {
        distro: validatedDistro,
        env: baseEnv,
        signal: abortController.signal,
      });
    }

    checkCancelled();

    // 2. Spawn session for self-spawned modes
    if (mode === 'sandbox' || mode === 'live') {
      const firstVp = validatedViewports[0];
      ownedServer = await spawnOwnedHeadlessServer({
        cols: firstVp.cols,
        rows: firstVp.rows,
        full: mode === 'live',
        env: remoteEnv,
        cwd: execCwd,
        signal: abortController.signal,
      });
      const session = ownedServer.session;
      if (session.token) extraRedactTokens.push(session.token);
      targetArgs = session.sessionFile ? ['--session', session.sessionFile] : ['--pid', String(session.pid)];
      remoteTarget = resolveRemoteTarget(
        session.sessionFile
          ? { sessionFile: session.sessionFile, sessionDir: path.dirname(session.sessionFile), token: session.token }
          : { url: session.httpUrl, token: session.token }
      );
      recordCheck(checks, 'remote-spawn', true, `Spawned PID ${session.pid} at ${firstVp.spec}`);
    } else if (mode === 'wsl') {
      const firstVp = validatedViewports[0];
      ownedWslServer = await spawnOwnedWslHeadlessServer({
        wslBinPath,
        cols: firstVp.cols,
        rows: firstVp.rows,
        distro: validatedDistro,
        env: baseEnv,
        timeoutMs: 25_000,
        signal: abortController.signal,
      });
      const session = ownedWslServer.session;
      extraRedactTokens.push(session.token);
      targetArgs = ['--url', session.httpUrl];
      remoteTarget = resolveRemoteTarget({ url: session.httpUrl, token: session.token });
      remoteEnv = buildChildEnv(baseEnv, [['HM_REMOTE_TOKEN', session.token]]);
      recordCheck(checks, 'remote-spawn-wsl', true, `Spawned WSL PID ${session.pid} at ${firstVp.spec}`);
    }

    // Helper wrappers for driving remote session directly over the remote RPC client
    // (while still invoking `hm remote bug-report` via CLI to verify CLI + local/target opt-out).
    const callRemoteWithSignal = (target, method, params, timeoutMs, signal) =>
      new Promise((resolve, reject) => {
        if (signal?.aborted) {
          reject(makeAbortError(signal.reason));
          return;
        }
        let settled = false;
        const onAbort = () => {
          if (settled) return;
          settled = true;
          reject(makeAbortError(signal.reason));
        };
        signal?.addEventListener?.('abort', onAbort, { once: true });
        callRemote(target, method, params, { timeoutMs, signal }).then(
          (val) => {
            if (settled) return;
            settled = true;
            signal?.removeEventListener?.('abort', onAbort);
            resolve(val);
          },
          (err) => {
            if (settled) return;
            settled = true;
            signal?.removeEventListener?.('abort', onAbort);
            reject(err);
          }
        );
      });

    const remoteRpc = async (method, params = {}, { target = remoteTarget, retry = true, timeoutMs = DEFAULT_CMD_TIMEOUT_MS } = {}) => {
      const maxAttempts = retry ? RETRY_MAX_ATTEMPTS : 1;
      let lastErr = null;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        checkCancelled();
        try {
          const data = await callRemoteWithSignal(target, method, params, timeoutMs, abortController.signal);
          recordCanaryCheck(`remote:${method}`, JSON.stringify(data || {}));
          return { ok: true, data, res: { stdout: '', stderr: '', status: 0, error: null } };
        } catch (err) {
          if (err?.code === 'ABORT_ERR' || abortController.signal.aborted) {
            throw makeAbortError(err);
          }
          lastErr = err;
          recordCanaryCheck(`remote:${method}`, String(err?.message || ''));
          if (attempt + 1 < maxAttempts && shouldRetryRemoteRpc(method, err)) {
            await delayRetry(abortController.signal);
            continue;
          }
          return {
            ok: false,
            data: null,
            res: { stdout: '', stderr: String(err?.message || 'remote RPC error'), status: 1, error: err },
          };
        }
      }
      return {
        ok: false,
        data: null,
        res: { stdout: '', stderr: String(lastErr?.message || 'remote RPC error'), status: 1, error: lastErr },
      };
    };

    const remoteCliJson = async (subArgs, retry = true) => {
      checkCancelled();
      const res = await runHmRemote(targetArgs, [...subArgs, '--json'], {
        env: remoteEnv,
        cwd: execCwd,
        retry,
        signal: abortController.signal,
        retryDelayMs,
      });
      recordCanaryCheck(`remote:${subArgs.join(' ')}`, `${res.stdout}\n${res.stderr}`);
      const parsed = parseJsonSafe(res.stdout);
      return { res, ok: res.status === 0 && !res.error && parsed.ok, data: parsed.ok ? parsed.value : null };
    };

    const remoteJson = async (subArgs, retry = true) => {
      const sub = subArgs[0];
      if (sub === 'info' || sub === 'state' || sub === 'diagnostics') {
        return remoteRpc(sub, {}, { retry });
      }
      if (sub === 'screen') {
        return remoteRpc('screen', { ansi: subArgs.includes('--ansi'), hitmap: subArgs.includes('--hitmap') }, { retry });
      }
      if (sub === 'key') {
        return remoteRpc('key', { key: subArgs[1] }, { retry });
      }
      if (sub === 'type') {
        return remoteRpc('type', { text: subArgs[1] }, { retry });
      }
      if (sub === 'action' && subArgs[1] === 'resize') {
        return remoteRpc('action', { action: 'resize', cols: Number(subArgs[2]), rows: Number(subArgs[3]) }, { retry });
      }
      return remoteCliJson(subArgs, retry);
    };

    const sendKey = async (keySpec) => {
      if (screenStateUnknown) {
        return { ok: false, data: null, res: { stdout: '', stderr: 'not sent: a modal was not confirmed closed', status: 1 } };
      }
      droveTarget = true;
      const r = await remoteJson(['key', keySpec]);
      await delaySettle(abortController.signal);
      return r;
    };

    // A shared session only: owned ones are quit at teardown, whatever they show.
    const confirmModalClosed = async () => {
      if (mode !== 'url' || screenStateUnknown) return;
      const st = await remoteJson(['state']);
      screenStateUnknown = !(st.ok && st.data?.activeModal === null);
    };

    // The screen read may have failed after the key opened the modal: ask the target, then close it.
    const dismissIfOpen = async (modal) => {
      const st = await remoteJson(['state']);
      if (st.data?.activeModal === modal) await sendKey('Escape');
    };
    const SKIPPED_STUCK = 'skipped: an earlier modal was not confirmed closed';

    const sendType = async (text) => {
      droveTarget = true;
      const r = await remoteJson(['type', text]);
      await delaySettle(abortController.signal);
      return r;
    };

    const analyzeAndPersistScreen = (label, screenData, expectedCols, expectedRows) => {
      const cols = expectedCols || screenData.cols || 0;
      const rows = expectedRows || screenData.rows || 0;
      if (screenData.activeModal) capturedModals.add(screenData.activeModal);
      const fullLabel = `${label}-${cols}x${rows}`;
      const analysis = analyzeCapturedScreen(screenData.text, {
        label: fullLabel,
        expectedCols: cols,
        expectedRows: rows,
        canaryTokens,
      });
      for (const a of analysis.anomalies) {
        anomalies.push(a);
        if (a.kind === 'secret-leak') {
          canaryAuditLeaks += 1;
        }
      }
      const safeFile = sanitizeFrameFileName(fullLabel);
      const framePath = path.join(framesDir, safeFile);
      const redactedFrame = redactSmokeText(screenData.text, getRedactOpts());
      writeOutput(framePath, `${redactedFrame}\n`, framesDir);
      frames.push({ label: fullLabel, cols, rows, file: `frames/${safeFile}` });
      const bugAnomalies = analysis.anomalies.filter((a) => a.severity === 'bug');
      recordCheck(
        checks,
        `screen:${fullLabel}`,
        bugAnomalies.length === 0,
        bugAnomalies.length === 0
          ? `${analysis.lines.length} rows clean`
          : bugAnomalies.map((a) => `${a.kind}: ${a.detail}`).join('; ')
      );
      return {
        ok: true,
        text: screenData.text,
        lines: analysis.lines,
        anomalies: analysis.anomalies,
        data: screenData,
        bugCount: bugAnomalies.length,
      };
    };

    const captureAndAnalyze = async (label, expectedCols, expectedRows) => {
      const r = await remoteJson(['screen']);
      if (!r.ok || typeof r.data?.text !== 'string') {
        recordCheck(checks, `screen:${label}`, false, r.res.stderr.trim() || `exit ${r.res.status}`);
        return { ok: false, text: '', lines: [], anomalies: [], data: null, bugCount: 0 };
      }
      return analyzeAndPersistScreen(label, r.data, expectedCols, expectedRows);
    };

    const selectVisibleTab = async (tabId, visibleTabs, vp) => {
      const entry = Array.isArray(visibleTabs) ? visibleTabs.find((t) => t && t.id === tabId) : null;
      if (!entry || entry.num === undefined || entry.num === null) {
        return { found: false, ok: false, activeTab: null };
      }
      const keyRes = await sendKey(String(entry.num));
      const screenRes = await remoteJson(['screen']);
      const hasScreenTabField = Boolean(
        screenRes.ok &&
          screenRes.data &&
          Object.prototype.hasOwnProperty.call(screenRes.data, 'activeTab')
      );
      const observedTab = hasScreenTabField ? screenRes.data.activeTab : undefined;
      if (!keyRes.ok || !screenRes.ok || !hasScreenTabField || typeof screenRes.data?.text !== 'string' || observedTab !== tabId) {
        recordCheck(
          checks,
          `tab-${tabId}:${vp.spec}`,
          false,
          `keyOk=${keyRes.ok} activeTab=${observedTab === undefined ? 'missing' : observedTab || 'none'} expected=${tabId}`
        );
        return { found: true, ok: false, activeTab: observedTab ?? null };
      }
      const cap = analyzeAndPersistScreen(tabId, screenRes.data, vp.cols, vp.rows);
      return { found: true, ok: cap.ok, activeTab: observedTab, cap };
    };

    const probeModal = async ({ checkName, frameLabel, key, expectedModal, vp, dismiss = true, afterOpen = null }) => {
      if (screenStateUnknown) {
        recordCheck(checks, checkName, true, SKIPPED_STUCK);
        return { opened: false, ok: false, cap: null };
      }
      const keyRes = await sendKey(key);
      const screenRes = await remoteJson(['screen']);
      const hasScreenModalField = Boolean(
        screenRes.ok &&
          screenRes.data &&
          Object.prototype.hasOwnProperty.call(screenRes.data, 'activeModal')
      );
      const observedModal = hasScreenModalField ? screenRes.data.activeModal : undefined;
      const opened = Boolean(
        keyRes.ok &&
          screenRes.ok &&
          hasScreenModalField &&
          typeof screenRes.data?.text === 'string' &&
          observedModal === expectedModal
      );
      if (!opened) {
        recordCheck(
          checks,
          checkName,
          false,
          `keyOk=${keyRes.ok} activeModal=${observedModal === undefined ? 'missing' : observedModal || 'none'} expected=${expectedModal}`
        );
        if (dismiss) {
          if (observedModal) await sendKey('Escape');
          else if (mode === 'url') await dismissIfOpen(expectedModal);
          await confirmModalClosed();
        }
        return { opened: false, ok: false, cap: null };
      }

      const cap = analyzeAndPersistScreen(frameLabel, screenRes.data, vp.cols, vp.rows);
      let extraOk = true;
      let extraDetail = `activeModal=${observedModal}`;
      if (typeof afterOpen === 'function') {
        const extra = await afterOpen(cap);
        extraOk = Boolean(extra?.ok);
        if (extra?.detail) extraDetail = extra.detail;
      }
      if (checkName !== `screen:${frameLabel}-${vp.cols}x${vp.rows}`) {
        recordCheck(checks, checkName, cap.bugCount === 0 && extraOk, extraDetail);
      }
      if (dismiss) {
        await sendKey('Escape');
        await confirmModalClosed();
      }
      return { opened: true, ok: cap.bugCount === 0 && extraOk, cap };
    };

    // 3. remote info + assert GUID + OS/Node metadata (respecting systemInfoOptedOut)
    const infoRes = await remoteJson(['info'], true);
    if (!infoRes.ok || !infoRes.data) {
      throw new Error(`hm remote info failed: ${(infoRes.res.stderr || infoRes.res.stdout || `exit ${infoRes.res.status}`).trim()}`);
    }
    infoPayload = infoRes.data;
    const systemInfoOptedOut = Boolean(
      infoPayload.systemInfoOptedOut || infoPayload.environment?.systemInfoOptedOut
    );
    const guidOk = infoPayload.environmentIdOptedOut
      ? true
      : typeof infoPayload.environmentId === 'string' && UUID_RE.test(infoPayload.environmentId);
    const hasOs = Boolean(infoPayload.environment?.osFamily || infoPayload.environment?.platform);
    const metaOk = systemInfoOptedOut
      ? hasOs
      : Boolean(hasOs && infoPayload.environment?.nodeVersion);
    recordCheck(
      checks,
      'remote-info',
      guidOk && metaOk,
      `guid=${infoPayload.environmentId || 'opted-out'} os=${infoPayload.environment?.osFamily || infoPayload.environment?.platform || '?'} node=${systemInfoOptedOut ? 'withheld (opted-out)' : infoPayload.environment?.nodeVersion || '?'}`
    );

    // 4. Wait for initial scan idle (loading === false && busy === false, bounded wait)
    const waitForIdle = (target) => waitForSmokeIdle({
      rpc: (method, params, options) => remoteRpc(method, params, { ...options, target }),
      waitMs: mode === 'sandbox' ? 15_000 : 30_000,
      maxIdlePolls,
      pause: () => delayPoll(abortController.signal),
    });
    const { ok: idleOk, detail: idleDetail } = await waitForIdle(remoteTarget);
    recordCheck(checks, 'initial-scan-idle', idleOk, idleDetail);

    // Determine viewports to test
    if (mode === 'url') {
      const liveCols = Number(infoPayload.cols) || 120;
      const liveRows = Number(infoPayload.rows) || 34;
      activeViewports = [{ cols: liveCols, rows: liveRows, spec: `${liveCols}x${liveRows}` }];
    } else {
      activeViewports = validatedViewports;
    }

    // Choose primary viewport (largest width, or first if single) for full modal & interactive journey
    let primaryVpIdx = 0;
    for (let i = 1; i < activeViewports.length; i++) {
      if (activeViewports[i].cols >= activeViewports[primaryVpIdx].cols) {
        primaryVpIdx = i;
      }
    }

    // 5. Viewport & Read-Only TUI Feature Journey (skip if target never became idle)
    if (idleOk) {
      for (let vpIdx = 0; vpIdx < activeViewports.length; vpIdx++) {
        checkCancelled();
        const vp = activeViewports[vpIdx];
        if (mode !== 'url' && vpIdx > 0) {
          const resizeRes = await remoteJson(['action', 'resize', String(vp.cols), String(vp.rows)]);
          await delayRetry(abortController.signal);
          const stAfter = await remoteJson(['state']);
          const resizedOk = Boolean(resizeRes.ok && stAfter.data?.cols === vp.cols && stAfter.data?.rows === vp.rows);
          recordCheck(checks, `resize:${vp.spec}`, resizedOk, `${stAfter.data?.cols || '?'}x${stAfter.data?.rows || '?'}`);
        }

        // A pre-existing --url session is read BEFORE any key is sent: dismissing a modal the suite did not
        // open (e.g. the first-run welcome) or clearing a user's filter would mutate the target.
        if (mode === 'url') {
          const stPre = await remoteJson(['state']);
          const preModal = stPre.data?.activeModal ?? null;
          const preFilter = String(stPre.data?.filter || '');
          // A committed search keeps `filter` populated after `filtering` returns to false; Escape would clear it.
          const safeToDrive = Boolean(
            stPre.ok && stPre.data && preModal === null && stPre.data.filtering !== true && preFilter === ''
          );
          if (!safeToDrive) {
            recordCheck(
              checks,
              `target-safe-to-drive:${vp.spec}`,
              false,
              stPre.ok && stPre.data
                ? `pre-existing UI state (activeModal=${preModal ?? 'null'} filtering=${String(stPre.data.filtering)} filterSet=${preFilter !== ''}); no keys sent`
                : `state RPC failed (${stPre.res?.stderr?.trim() || 'no data'}); no keys sent`
            );
            continue;
          }
        } else {
          // Owned session: dismiss any active modal
          await sendKey('Escape');
        }
        const stInitTabs = await remoteJson(['state']);
        const initTabsValid = Boolean(stInitTabs.ok && Array.isArray(stInitTabs.data?.visibleTabs));
        const initialVisibleTabs = initTabsValid ? stInitTabs.data.visibleTabs : null;
        if (!initTabsValid) {
          recordCheck(
            checks,
            `state-visible-tabs:${vp.spec}`,
            false,
            stInitTabs.res?.stderr?.trim() || 'state RPC failed or omitted visibleTabs'
          );
        }

        const isPrimary = vpIdx === primaryVpIdx;

        // Installed tab (selected via visibleTabs mapping)
        if (initialVisibleTabs) {
          const installedTabRes = await selectVisibleTab('installed', initialVisibleTabs, vp);
          if (!installedTabRes.found) {
            // Installed is always visible in every view mode: a missing or unusable entry is a failure.
            recordCheck(
              checks,
              `tab-installed:${vp.spec}`,
              false,
              'installed tab missing from visibleTabs (mandatory tab; only optional tabs may be skipped)'
            );
          }
        }

        // Discover tab (selected via visibleTabs mapping)
        if (initialVisibleTabs) {
          const discoverTabRes = await selectVisibleTab('discover', initialVisibleTabs, vp);
          if (!discoverTabRes.found) {
            recordCheck(checks, `tab-discover:${vp.spec}`, true, 'skipped (discover tab hidden)');
          } else if (isPrimary && discoverTabRes.ok) {
            // Discover live search:
            // - In --sandbox (controlled fixture): query fixed 'gh' and assert gh/util-gh/GitHub CLI in visibleItems.
            // - In non-sandbox (--url/--live/--wsl): respect existing category filter by querying an item currently visible
            //   in Discover (preferring 'gh' if visible, or skipping cleanly if the filtered list is empty).
            let searchQuery = 'gh';
            let expectedItemId = null;
            let skipDiscoverSearch = false;
            let preSearchError = null;

            if (mode !== 'sandbox') {
              const preSearchState = await remoteJson(['state']);
              if (!preSearchState.ok || !Array.isArray(preSearchState.data?.visibleItems)) {
                preSearchError = preSearchState.res?.stderr?.trim() || 'state RPC failed or omitted visibleItems';
              } else {
                const preItems = preSearchState.data.visibleItems;
                if (preItems.length === 0) {
                  skipDiscoverSearch = true;
                } else {
                  const ghItem = preItems.find((it) =>
                    /\b(?:gh|util-gh|github cli)\b/i.test(`${it?.id || ''} ${it?.name || ''}`)
                  );
                  if (!ghItem) {
                    const candidate = preItems.find((it) => {
                      const tok = String(it?.name || it?.id || '').match(/[A-Za-z0-9]{2,}/);
                      return Boolean(tok);
                    });
                    if (!candidate) {
                      skipDiscoverSearch = true;
                    } else {
                      const tokenMatch = String(candidate.name || candidate.id || '').match(/[A-Za-z0-9]{2,}/);
                      searchQuery = tokenMatch[0].toLowerCase().slice(0, 12);
                      expectedItemId = candidate.id || candidate.name || null;
                    }
                  }
                }
              }
            }

            if (preSearchError) {
              recordCheck(checks, 'discover-live-search', false, preSearchError);
            } else if (skipDiscoverSearch) {
              recordCheck(checks, 'discover-live-search', true, 'skipped (no visible Discover items under active filter)');
            } else {
              // Type only after `/` was accepted AND the target confirms the Discover filter input is focused;
              // otherwise the query characters would be executed as hotkeys.
              const slashRes = await sendKey('/');
              const filterState = slashRes.ok ? await remoteJson(['state']) : null;
              const filterFocused = Boolean(
                slashRes.ok &&
                  filterState?.ok &&
                  filterState.data?.activeTab === 'discover' &&
                  filterState.data?.filtering === true
              );
              if (!filterFocused) {
                recordCheck(
                  checks,
                  'discover-live-search',
                  false,
                  `filter input not confirmed before typing (keyOk=${slashRes.ok} stateOk=${Boolean(filterState?.ok)} tab=${filterState?.data?.activeTab ?? 'unknown'} filtering=${String(filterState?.data?.filtering)}); query not typed`
                );
                await sendKey('Escape');
              } else {
              await sendType(searchQuery);
              await captureAndAnalyze(`discover-search-${searchQuery}`, vp.cols, vp.rows);
              const searchState = await remoteJson(['state']);
              const appliedFilter = String(searchState.data?.filter || '');
              const visibleItems = Array.isArray(searchState.data?.visibleItems) ? searchState.data.visibleItems : [];
              const queryLower = searchQuery.toLowerCase();
              const matchedEntry = expectedItemId
                ? visibleItems.find(
                    (it) =>
                      it?.id === expectedItemId ||
                      `${it?.id || ''} ${it?.name || ''}`.toLowerCase().includes(queryLower)
                  )
                : visibleItems.find((it) =>
                    /\b(?:gh|util-gh|github cli)\b/i.test(`${it?.id || ''} ${it?.name || ''}`)
                  );
              const searchHit = Boolean(
                searchState.ok &&
                  appliedFilter.toLowerCase().includes(queryLower) &&
                  matchedEntry
              );
              recordCheck(
                checks,
                'discover-live-search',
                searchHit,
                searchHit
                  ? `filter="${appliedFilter}" matched ${matchedEntry.id || matchedEntry.name}`
                  : `filter="${appliedFilter}" query="${searchQuery}" visibleItems=${visibleItems.length} (no matching item)`
              );
              await sendKey('Escape');
              await sendKey('Escape');
              }
            }
          }
        }

        // Toggle Full View (`V`) if needed to reach doctor/ecosystem (in sandbox only)
        const stBeforeTabs = await remoteJson(['state']);
        const beforeTabsValid = Boolean(stBeforeTabs.ok && Array.isArray(stBeforeTabs.data?.visibleTabs));
        const beforeTabs = beforeTabsValid ? stBeforeTabs.data.visibleTabs : initialVisibleTabs;
        let toggledForFullTabs = false;
        let fullViewKeyOk = true;
        // The controlled sandbox must expose Doctor and Ecosystem (after Full View when needed); only
        // non-destructive modes may skip a hidden tab.
        const optionalTabDetail = (tabId) =>
          mode === 'sandbox'
            ? `${tabId} tab missing in sandbox (fullViewRequested=${toggledForFullTabs} keyOk=${fullViewKeyOk})`
            : `skipped (${tabId} tab hidden, non-destructive mode)`;
        if (beforeTabs) {
          const hasDoctorBefore = beforeTabs.some((t) => t?.id === 'doctor');
          const hasEcoBefore = beforeTabs.some((t) => t?.id === 'ecosystem');
          if ((!hasDoctorBefore || !hasEcoBefore) && mode === 'sandbox') {
            const fullViewRes = await sendKey('V');
            toggledForFullTabs = true;
            fullViewKeyOk = fullViewRes.ok;
          }
        }

        if (!fullViewKeyOk) {
          recordCheck(checks, `full-view-switch:${vp.spec}`, false, 'V key failed; Full View not confirmed');
        }
        const stAfterFull = await remoteJson(['state']);
        const afterTabsValid = Boolean(stAfterFull.ok && Array.isArray(stAfterFull.data?.visibleTabs));
        const currentVisibleTabs = afterTabsValid ? stAfterFull.data.visibleTabs : null;
        if (!afterTabsValid) {
          recordCheck(
            checks,
            `state-visible-tabs-after:${vp.spec}`,
            false,
            stAfterFull.res?.stderr?.trim() || 'state RPC failed or omitted visibleTabs'
          );
        } else {
          // Doctor tab (selected by visibleTabs ID/num)
          const doctorTabRes = await selectVisibleTab('doctor', currentVisibleTabs, vp);
          if (!doctorTabRes.found) {
            recordCheck(checks, `tab-doctor:${vp.spec}`, mode !== 'sandbox', optionalTabDetail('doctor'));
          }

          // Ecosystem tab (selected by visibleTabs ID/num)
          const ecoTabRes = await selectVisibleTab('ecosystem', currentVisibleTabs, vp);
          if (!ecoTabRes.found) {
            recordCheck(checks, `tab-ecosystem:${vp.spec}`, mode !== 'sandbox', optionalTabDetail('ecosystem'));
          }
        }

        // Help modal (? -> verify activeModal === 'help'); stays open as the entry point to About.
        const helpProbe = await probeModal({
          checkName: `modal-help:${vp.spec}`,
          frameLabel: 'modal-help',
          key: '?',
          expectedModal: 'help',
          vp,
          dismiss: false,
        });

        // About modal (a from Help -> verify activeModal === 'about' -> Escape). `a` is sent only once
        // Help is confirmed, so it can never reach the main screen.
        const aboutSkip = aboutProbeSkipReason({
          mode,
          systemInfoOptedOut: systemInfoOptedOut || hostSystemInfoOptedOut,
        });
        if (aboutSkip) {
          recordCheck(checks, `modal-about:${vp.spec}`, true, `skipped (${aboutSkip})`);
        } else if (helpProbe.opened) {
          await probeModal({
            checkName: `modal-about:${vp.spec}`,
            frameLabel: 'modal-about',
            key: 'a',
            expectedModal: 'about',
            vp,
          });
        } else {
          recordCheck(checks, `modal-about:${vp.spec}`, false, 'skipped: Help did not open');
        }
        // A lost response or rejected Escape can leave Help or About open, so ask the target.
        const closed = await closeHelpAndAbout({
          readState: () => remoteJson(['state']),
          sendEscape: () => sendKey('Escape'),
          aboutProbed: !aboutSkip && helpProbe.opened,
        });
        if (!closed) {
          // An open modal would swallow every later key, so stop driving rather than report false failures.
          recordCheck(checks, `help-dismiss:${vp.spec}`, false, 'Help/About not confirmed closed');
          screenStateUnknown = true;
          break;
        }

        if (isPrimary) {
          // Theme Picker (t -> verify activeModal === 'theme' -> preview -> Escape + verify live ANSI colors reverted!)
          const diagBeforeTheme = await remoteJson(['diagnostics']);
          const themeBefore = diagBeforeTheme.data?.config?.theme || null;
          const ansiBeforeRes = await remoteJson(['screen', '--ansi']);
          const beforeBasicSig = extractHeaderAnsiSignature(ansiBeforeRes.data?.text || '');
          const beforeRichSig = extractRichAnsiSignature(ansiBeforeRes.data?.text || '');

          const openThemeProbe = await probeModal({
            checkName: 'modal-theme-open',
            frameLabel: 'modal-theme',
            key: 't',
            expectedModal: 'theme',
            vp,
            dismiss: false,
          });

          let previewKeyOk = false;
          let previewAnsiOk = false;
          let previewRichSig = beforeRichSig;
          let previewModalStillOpen = false;
          if (openThemeProbe.opened) {
            const previewMoveRes = await sendKey('Down');
            previewKeyOk = previewMoveRes.ok;
            let previewAnsiRes = await remoteJson(['screen', '--ansi']);
            previewAnsiOk = hasUsableAnsiCapture(previewAnsiRes);
            previewRichSig = extractRichAnsiSignature(previewAnsiRes.data?.text || '');
            if (previewAnsiOk && beforeRichSig.length > 0 && previewRichSig === beforeRichSig) {
              // If selection was already on the last theme, try Up
              const upRes = await sendKey('Up');
              previewKeyOk = previewKeyOk && upRes.ok;
              previewAnsiRes = await remoteJson(['screen', '--ansi']);
              previewAnsiOk = hasUsableAnsiCapture(previewAnsiRes);
              previewRichSig = extractRichAnsiSignature(previewAnsiRes.data?.text || '');
            }
            const previewCap = await captureAndAnalyze('modal-theme-preview', vp.cols, vp.rows);
            previewModalStillOpen =
              previewCap.ok &&
              Object.prototype.hasOwnProperty.call(previewCap.data || {}, 'activeModal') &&
              previewCap.data.activeModal === 'theme';
            await sendKey('Escape');
          } else if (mode === 'url') {
            await dismissIfOpen('theme');
          }
          await confirmModalClosed();

          const stateAfterTheme = await remoteJson(['state']);
          const diagAfterTheme = await remoteJson(['diagnostics']);
          const ansiAfterRes = await remoteJson(['screen', '--ansi']);
          const themeAfter = diagAfterTheme.data?.config?.theme || null;
          const afterBasicSig = extractHeaderAnsiSignature(ansiAfterRes.data?.text || '');
          const afterRichSig = extractRichAnsiSignature(ansiAfterRes.data?.text || '');

          const modalDismissed = Boolean(stateAfterTheme.ok && stateAfterTheme.data?.activeModal !== 'theme');
          const configUnchanged = Boolean(diagBeforeTheme.ok && diagAfterTheme.ok && themeBefore === themeAfter);
          // Only require header color delta when truecolor (38;2;/48;2;) or 256-color (38;5;/48;5;) SGRs are active;
          // ANSI-16 fallback maps multiple themes to the same 16-color header slots.
          // Failed or empty `screen --ansi` captures yield empty signatures that would compare as "equal":
          // require all three captures before any rich-color or fallback comparison counts.
          const ansiCaptured =
            hasUsableAnsiCapture(ansiBeforeRes) && previewAnsiOk && hasUsableAnsiCapture(ansiAfterRes);
          const hasRichAnsi = beforeRichSig.length > 0;
          const hasBasicAnsi = beforeBasicSig.length > 0;
          const previewChangedColors = !hasRichAnsi || (previewRichSig.length > 0 && previewRichSig !== beforeRichSig);
          const colorsReverted = hasRichAnsi
            ? afterRichSig === beforeRichSig
            : !hasBasicAnsi || afterBasicSig === beforeBasicSig;
          const themeReverted = Boolean(
            openThemeProbe.opened &&
              previewKeyOk &&
              previewModalStillOpen &&
              modalDismissed &&
              configUnchanged &&
              ansiCaptured &&
              previewChangedColors &&
              colorsReverted
          );
          recordCheck(
            checks,
            'theme-picker-revert',
            themeReverted,
            `opened=${openThemeProbe.opened} dismissed=${modalDismissed} config=${themeBefore || 'default'}->${themeAfter || 'default'} ansiCaptured=${ansiCaptured} ansiChecked=${hasRichAnsi} previewChanged=${previewChangedColors} ansiReverted=${colorsReverted}`
          );

          // Preferences modal (P -> verify activeModal === 'settings' -> Escape)
          await probeModal({
            checkName: 'modal-preferences',
            frameLabel: 'modal-preferences',
            key: 'P',
            expectedModal: 'settings',
            vp,
          });

          // Command Palette (: -> verify activeModal === 'palette' -> Escape)
          await probeModal({
            checkName: 'modal-palette',
            frameLabel: 'modal-palette',
            key: ':',
            expectedModal: 'palette',
            vp,
          });

          // Bug Report modal (! -> verify activeModal === 'bugReport' & GUID present -> Escape)
          const guidShort = typeof infoPayload.environmentId === 'string' ? infoPayload.environmentId.slice(0, 8) : '';
          await probeModal({
            checkName: 'modal-bug-report',
            frameLabel: 'modal-bug-report',
            key: '!',
            expectedModal: 'bugReport',
            vp,
            afterOpen: (bugModalCap) => {
              const guidInModal =
                infoPayload.environmentIdOptedOut ||
                !guidShort ||
                (bugModalCap.text || '').toLowerCase().includes(guidShort.toLowerCase());
              return {
                ok: guidInModal,
                detail: `activeModal=bugReport guidPresent=${guidInModal}`,
              };
            },
          });

          // Action Menu (switch to installed via visibleTabs -> require idle, activeModal===null, non-filtering,
          // selectedItem present -> Enter -> verify actionMenu -> Escape)
          const stBeforeActionMenu = await remoteJson(['state']);
          if (screenStateUnknown) {
            recordCheck(checks, 'modal-action-menu', true, SKIPPED_STUCK);
          } else if (!stBeforeActionMenu.ok || !Array.isArray(stBeforeActionMenu.data?.visibleTabs)) {
            recordCheck(
              checks,
              'modal-action-menu',
              false,
              stBeforeActionMenu.res?.stderr?.trim() || 'state RPC failed or omitted visibleTabs'
            );
          } else {
            const installedEntry = stBeforeActionMenu.data.visibleTabs.find((t) => t?.id === 'installed');
            if (!installedEntry || installedEntry.num === undefined || installedEntry.num === null) {
              recordCheck(checks, 'modal-action-menu', false, 'installed tab missing from visibleTabs (mandatory tab)');
            } else {
              const switchInstalledRes = await sendKey(String(installedEntry.num));
              const stInstalled = await remoteJson(['state']);
              if (!switchInstalledRes.ok || !stInstalled.ok || !stInstalled.data) {
                recordCheck(
                  checks,
                  'modal-action-menu',
                  false,
                  `failed to switch/read installed tab state (keyOk=${switchInstalledRes.ok} stateOk=${stInstalled.ok})`
                );
              } else {
                const stData = stInstalled.data;
                const safeToPressEnter = Boolean(
                  stData.activeTab === 'installed' &&
                    stData.activeModal === null &&
                    stData.filtering === false &&
                    stData.loading === false &&
                    stData.busy === false &&
                    stData.selectedItem &&
                    Number(stData.listLength || 0) > 0
                );
                if (!safeToPressEnter) {
                  recordCheck(
                    checks,
                    'modal-action-menu',
                    true,
                    `skipped (preconditions not met: tab=${stData.activeTab} modal=${stData.activeModal ?? 'null'} filtering=${String(stData.filtering)} loading=${String(stData.loading)} busy=${String(stData.busy)} listLength=${stData.listLength ?? 0})`
                  );
                } else {
                  await probeModal({
                    checkName: 'modal-action-menu',
                    frameLabel: 'modal-action-menu',
                    key: 'Enter',
                    expectedModal: 'actionMenu',
                    vp,
                    afterOpen: () => ({
                      ok: true,
                      detail: `activeModal=actionMenu listLength=${stData.listLength ?? 0}`,
                    }),
                  });

                  // Item Detail popup (Space -> verify detailPopup -> Escape; owned sessions only)
                  if (mode !== 'url') {
                    await probeModal({
                      checkName: 'modal-detail-popup',
                      frameLabel: 'modal-detail-popup',
                      key: 'Space',
                      expectedModal: 'detailPopup',
                      vp,
                    });
                  }
                }
              }
            }
          }

          // Extended read-only modals on primary viewport for owned sessions: What's New (all 3 tabs), Processes, Backups (#563)
          if (mode !== 'url') {
            const probePaletteModal = async ({ checkName, frameLabel, query, expectedModal, extraTabs = [] }) => {
              await sendKey(':');
              const palSt = await remoteJson(['state']);
              if (!palSt.ok || palSt.data?.activeModal !== 'palette') {
                recordCheck(checks, checkName, false, `palette did not open (activeModal=${palSt.data?.activeModal ?? 'none'})`);
                return;
              }
              await sendType(query);
              await sendKey('Enter');
              const st = await remoteJson(['state']);
              const opened = Boolean(st.ok && st.data?.activeModal === expectedModal);
              let tabsOk = true;
              let tabFailReason = '';
              if (opened) {
                const firstCap = await captureAndAnalyze(frameLabel, vp.cols, vp.rows);
                let prevText = firstCap?.text || '';
                for (const extraLabel of extraTabs) {
                  const tabRes = await sendKey('Tab');
                  if (!tabRes?.ok) {
                    tabsOk = false;
                    tabFailReason = `Tab key failed before ${extraLabel}`;
                    break;
                  }
                  const nextCap = await captureAndAnalyze(extraLabel, vp.cols, vp.rows);
                  const nextText = nextCap?.text || '';
                  if (!nextText || nextText === prevText) {
                    tabsOk = false;
                    tabFailReason = `tab did not change screen for ${extraLabel}`;
                    break;
                  }
                  prevText = nextText;
                }
              }
              await sendKey('Escape');
              const after = await remoteJson(['state']);
              if (after.ok && after.data?.activeModal) {
                await sendKey('Escape');
              }
              recordCheck(
                checks,
                checkName,
                opened && tabsOk,
                opened
                  ? (tabsOk ? `activeModal=${expectedModal}` : tabFailReason)
                  : `expected ${expectedModal}, got ${st.data?.activeModal ?? 'none'}`
              );
            };

            await probePaletteModal({
              checkName: 'modal-whats-new-tabs',
              frameLabel: 'modal-whats-new-overview',
              query: 'Welcome',
              expectedModal: 'welcome',
              extraTabs: ['modal-whats-new-release', 'modal-whats-new-changelog'],
            });
            await probePaletteModal({
              checkName: 'modal-processes',
              frameLabel: 'modal-processes',
              query: 'Processes',
              expectedModal: 'processes',
            });
            await probePaletteModal({
              checkName: 'modal-backups',
              frameLabel: 'modal-backups',
              query: 'Backups',
              expectedModal: 'backup',
            });
          }

          // Simple/Full View toggle roundtrip (V -> V + assert state restored)
          if (mode === 'sandbox') {
            const stBeforeToggle = await remoteJson(['state']);
            const toggleOnRes = await sendKey('V');
            const stMidToggle = await remoteJson(['state']);
            const toggleOffRes = await sendKey('V');
            const stAfterToggle = await remoteJson(['state']);
            const roundtrip = evaluateViewModeRoundtrip({
              keyResults: [toggleOnRes, toggleOffRes],
              states: [stBeforeToggle, stMidToggle, stAfterToggle],
            });
            recordCheck(checks, 'view-mode-roundtrip', roundtrip.ok, roundtrip.detail);
          } else {
            recordCheck(checks, 'view-mode-roundtrip', true, 'skipped in non-destructive mode (V persists config.json)');
          }
        }

        if (toggledForFullTabs) {
          await sendKey('V');
        }
      }
    }

    // 5b. Live resize through the dedicated RPC, then an optional visual gallery (never resizes a --url target)
    if (mode !== 'url' && idleOk && !screenStateUnknown) {
      const probe = { cols: 96, rows: 28 };
      const resized = await remoteRpc('resize', probe);
      const after = await remoteJson(['screen']);
      const lines = String(after.data?.text || '').split('\n');
      const reflowed = Boolean(
        resized.ok &&
          resized.data?.ok === true &&
          typeof resized.data.renderMs === 'number' &&
          after.data?.cols === probe.cols &&
          after.data?.rows === probe.rows &&
          lines.length <= probe.rows + 1 &&
          lines.every((line) => [...line.trimEnd()].length <= probe.cols)
      );
      recordCheck(checks, 'live-resize', reflowed, `${after.data?.cols || '?'}x${after.data?.rows || '?'} renderMs=${resized.data?.renderMs ?? '?'}`);
    }

    if (opts.visualReport && idleOk && !screenStateUnknown) {
      const gallery = [];
      const targets = mode === 'url' ? [null] : activeViewports;
      for (const vp of targets) {
        if (vp) await remoteRpc('resize', { cols: vp.cols, rows: vp.rows });
        const st = await remoteJson(['state']);
        const tabs = mode === 'url' ? [null] : st.data?.visibleTabs || [];
        for (const tab of tabs) {
          checkCancelled();
          if (tab) await remoteRpc('action', { action: 'tab', value: tab.id });
          const shot = await remoteRpc('screen', { ansi: true });
          // An open modal on a shared target may show details this run must not store.
          if (!shot.ok || typeof shot.data?.text !== 'string' || shot.data.activeModal !== null) continue;
          const label = `visual-${tab?.id || shot.data.activeTab}-${shot.data.cols}x${shot.data.rows}`;
          const ansi = redactSmokeText(shot.data.text, getRedactOpts());
          const dims = { cols: shot.data.cols, rows: shot.data.rows };
          const base = sanitizeFrameFileName(label).replace(/\.txt$/, '');
          writeOutput(path.join(framesDir, `${base}.ansi`), `${ansi}\n`, framesDir);
          writeOutput(path.join(framesDir, `${base}.svg`), renderAnsiToSvg(ansi, dims), framesDir);
          gallery.push({ label, html: ansiToHtml(ansi) });
        }
      }
      const sections = gallery.map((g) => `<h2>${ansiToHtml(g.label)}</h2>\n<pre>${g.html}</pre>`).join('\n');
      writeOutput(
        path.join(outDir, 'index.html'),
        `<!doctype html>\n<meta charset="utf-8">\n<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">\n<title>hm visual report</title>\n<style>body{background:#0a0c10;color:#dee2ea;font-family:system-ui}pre{background:#11141c;padding:12px;overflow:auto;line-height:1.2;font-family:"JetBrainsMono Nerd Font","CascadiaMono Nerd Font","MesloLGS NF",ui-monospace,monospace}</style>\n<h1>hm remote visual report</h1>\n${sections}\n`,
        outDir
      );
      recordCheck(checks, 'visual-report', gallery.length > 0, `${gallery.length} capture(s) in index.html`);
    }

    // Never leave an earlier run's gallery beside this run's bundle.
    if (opts.visualReport && (!idleOk || screenStateUnknown)) {
      const why = idleOk ? 'a modal was not confirmed closed' : 'could not confirm idle state';
      writeOutput(
        path.join(outDir, 'index.html'),
        `<!doctype html>\n<meta charset="utf-8">\n<title>hm visual report</title>\n<p>Gallery unavailable: ${why}.</p>\n`,
        outDir
      );
      recordCheck(checks, 'visual-report', false, `skipped: ${why}`);
    }

    // 5c. Every screen of a second `--ascii --no-color` session must be pure ASCII (#510).
    // Sandbox only: live hosts show user-owned names that may legitimately be non-ASCII.
    if (mode === 'sandbox' && idleOk) {
      checkCancelled();
      let asciiServer = null;
      let target = null;
      try {
        asciiServer = await spawnOwnedHeadlessServer({
          cols: 140,
          rows: 40,
          ascii: true,
          env: remoteEnv,
          cwd: execCwd,
          signal: abortController.signal,
        });
        const session = asciiServer.session;
        if (session.token) extraRedactTokens.push(session.token);
        target = resolveRemoteTarget(
          session.sessionFile
            ? { sessionFile: session.sessionFile, sessionDir: path.dirname(session.sessionFile) }
            : { url: session.httpUrl, token: session.token }
        );
        const idle = await waitForIdle(target);
        if (!idle.ok) throw new Error(`ASCII session: ${idle.detail}`);
        const call = async (method, params) => {
          const result = await remoteRpc(method, params, { target });
          if (!result.ok) throw result.res.error;
          return result.data;
        };
        const audit = await auditAsciiScreens({
          call,
          findViolation: findAsciiModeViolation,
          settle: () => delaySettle(abortController.signal),
        });
        for (const failure of audit.failures) {
          const label = `tui:${failure.label} --ascii --no-color`;
          anomalies.push({
            kind: 'non-ascii',
            fingerprint: buildSmokeFingerprint({ kind: 'non-ascii', label }),
            label,
            severity: 'bug',
            row: failure.row,
            detail: failure.detail,
            excerpt: redactSmokeText(failure.lineText || '', getRedactOpts()),
          });
        }
        recordCheck(
          checks,
          'tui-ascii-screens',
          audit.failures.length === 0,
          audit.failures.length === 0
            ? `${audit.screens} screens, 0 non-ASCII`
            : audit.failures.map((f) => `${f.label}: ${f.detail}`).join('; ')
        );
      } catch (err) {
        if (abortController.signal.aborted) throw makeAbortError(err);
        recordCheck(checks, 'tui-ascii-screens', false, redactSmokeText(String(err?.message || err), getRedactOpts()));
      } finally {
        if (target) await callRemote(target, 'quit', {}, { timeoutMs: 5000 }).catch(() => {});
        if (asciiServer) checks.push(await checkOwnedServerExit(asciiServer, 'remote-ascii-exit'));
      }
    }

    // 6. remote diagnostics & remote bug-report preview
    const diagRes = await remoteJson(['diagnostics']);
    const diagGuidOk = Boolean(
      diagRes.ok &&
        (infoPayload.environmentIdOptedOut ||
          (diagRes.data?.environment?.environmentId &&
            diagRes.data.environment.environmentId === infoPayload.environmentId))
    );
    const diagClean = recordCanaryCheck('remote-diagnostics', JSON.stringify(diagRes.data || {}));
    recordCheck(
      checks,
      'remote-diagnostics',
      diagRes.ok && diagGuidOk && diagClean,
      `guidMatch=${diagGuidOk} canaryClean=${diagClean}`
    );

    // Exercise the CLI even if a matching RPC method becomes available.
    const bugReportRes = await remoteCliJson(['bug-report', '--title', 'Smoke remote preview']);
    const bugReportBody = String(bugReportRes.data?.body || '');
    const bugReportGuidOk = Boolean(
      bugReportRes.ok &&
        (infoPayload.environmentIdOptedOut ||
          (infoPayload.environmentId && bugReportBody.includes(infoPayload.environmentId)))
    );
    const bugReportClean = recordCanaryCheck('remote-bug-report', JSON.stringify(bugReportRes.data || {}));
    recordCheck(
      checks,
      'remote-bug-report',
      bugReportRes.ok && bugReportGuidOk && bugReportClean,
      `guidPresent=${bugReportGuidOk} canaryClean=${bugReportClean} exit=${bugReportRes.res.status} timeout=${bugReportRes.res.timedOut === true}`
    );

    // Determine effective outbound bug-report opt-in/opt-out (fail closed unless host AND target explicitly allow)
    const targetAllowsBugReport = Boolean(diagRes.ok && diagRes.data?.config?.bugReportEnabled === true);
    const effectiveBugReportFlag = Boolean(bugReportRes.ok && bugReportRes.data?.bugReportEnabled === true);
    bugReportEnabled = Boolean(hostBugReportEnabled && targetAllowsBugReport && effectiveBugReportFlag);

    // 7. CLI Read-Only Matrix (sandbox, live, wsl; skipped in --url)
    if (mode !== 'url') {
      // Use the live matrix limits on Windows, where concurrent process starts are costly under load.
      const fastSandbox = mode === 'sandbox' && process.platform !== 'win32';
      const cliTimeoutMs = fastSandbox ? DEFAULT_CMD_TIMEOUT_MS : 60_000;
      const cliConcurrency = fastSandbox ? 6 : 3;
      const runCli = async (cliArgs) => {
        checkCancelled();
        if (mode === 'wsl') {
          const quotedArgs = cliArgs.map((a) => shellSingleQuote(a)).join(' ');
          const wslCmdArgs = [];
          if (validatedDistro) wslCmdArgs.push('-d', validatedDistro);
          wslCmdArgs.push('-e', 'bash', '-lc', `HM_NO_WELCOME=1 node ${shellSingleQuote(wslBinPath)} ${quotedArgs}`);
          const r = await execAsync(resolveTrustedWslExe(), wslCmdArgs, {
            cwd: REPO_ROOT,
            env: baseEnv,
            timeoutMs: cliTimeoutMs,
            signal: abortController.signal,
          });
          if (r.aborted) throw makeAbortError(r.error);
          return r;
        }
        const r = await execAsync(process.execPath, [HM_BIN, ...cliArgs], {
          cwd: execCwd,
          env: baseEnv,
          timeoutMs: cliTimeoutMs,
          signal: abortController.signal,
        });
        if (r.aborted) throw makeAbortError(r.error);
        return r;
      };

      // Run all read-only CLI matrix checks with bounded concurrency while preserving deterministic order
      const cliTasks = [
        { kind: 'version', label: 'cli:--version', args: ['--version'] },
        { kind: 'help', label: 'cli:--help', args: ['--help'] },
        ...[
          ['status', '--json'],
          ['discover', '--json'],
          ['doctor', '--json'],
          ['config', '--json'],
          ['backup', 'list', '--json'],
          ['ecosystem', '--json'],
          ['bug-report', '--json'],
        ].map((args) => ({ kind: 'json', label: `cli:${args.join(' ')}`, args })),
        ...['status', 'doctor', 'discover', 'ecosystem'].map((cmdName) => ({
          kind: 'no-color',
          label: `cli:${cmdName} --no-color`,
          args: [cmdName, '--no-color'],
        })),
        ...['status', 'doctor', 'discover', 'ecosystem'].map((cmdName) => ({
          kind: 'ascii',
          label: `cli:${cmdName} --ascii --no-color`,
          args: [cmdName, '--ascii', '--no-color'],
        })),
      ];

      const cliOutputs = await mapWithConcurrency(cliTasks, cliConcurrency, async (task) => ({
        task,
        res: await runCli(task.args),
      }));

      for (const { task, res } of cliOutputs) {
        const clean = recordCanaryCheck(task.label, `${res.stdout}\n${res.stderr}`);
        if (res.timedOut) {
          recordCheck(cliChecks, task.label, false, `timed out after ${cliTimeoutMs}ms`);
        } else if (task.kind === 'version') {
          recordCheck(
            cliChecks,
            task.label,
            res.status === 0 && /^hm v\d+\.\d+\.\d+/.test(res.stdout.trim()) && clean,
            res.stdout.trim()
          );
        } else if (task.kind === 'help') {
          recordCheck(
            cliChecks,
            task.label,
            res.status === 0 && res.stdout.includes('Usage') && clean,
            `exit=${res.status}`
          );
        } else if (task.kind === 'json') {
          const parsed = parseJsonSafe(res.stdout);
          const stderrClean = res.stderr.trim().length === 0;
          const ok = res.status === 0 && !res.error && parsed.ok && stderrClean && clean;
          recordCheck(
            cliChecks,
            task.label,
            ok,
            ok ? 'valid JSON, clean stderr' : `exit=${res.status} json=${parsed.ok} stderr=${res.stderr.trim().slice(0, 80)}`
          );
        } else if (task.kind === 'no-color') {
          const hasAnsi = ANSI_ESC_RE.test(res.stdout) || ANSI_ESC_RE.test(res.stderr);
          const ok = res.status === 0 && !res.error && !hasAnsi && clean;
          recordCheck(cliChecks, task.label, ok, hasAnsi ? 'ANSI escape detected' : `exit=${res.status}`);
        } else if (task.kind === 'ascii') {
          const hasAnsi = ANSI_ESC_RE.test(res.stdout) || ANSI_ESC_RE.test(res.stderr);
          // Strict whole-output ASCII check in controlled --sandbox; renderer-owned glyph check on live/WSL hosts
          // so user-owned names (e.g. accented skill titles) do not trigger false positives.
          const violation = findAsciiModeViolation(res.stdout, { strict: mode === 'sandbox' });
          if (violation) {
            anomalies.push({
              kind: 'non-ascii',
              fingerprint: buildSmokeFingerprint({ kind: 'non-ascii', label: task.label }),
              label: task.label,
              severity: 'bug',
              row: violation.row,
              detail: `Non-ASCII character (U+${violation.codePointHex}) leaked under --ascii --no-color`,
              excerpt: redactSmokeText(violation.lineText, getRedactOpts()),
            });
          }
          const ok = res.status === 0 && !res.error && !hasAnsi && !violation && clean;
          recordCheck(
            cliChecks,
            task.label,
            ok,
            violation ? 'non-ASCII character leaked' : hasAnsi ? 'ANSI escape detected' : `exit=${res.status}`
          );
        }
      }
    }

    // 8. Mutating Sandbox-Only Suite (ONLY in --sandbox)
    if (mode === 'sandbox' && fixture) {
      try {
        const journey = await runSandboxJourneys(abortController.signal);
        for (const { label, screen } of journey.frames) {
          const cap = analyzeAndPersistScreen(label, screen, 140, 42);
          recordCheck(sandboxMutatingChecks, `sandbox:${label}`, !cap.anomalies.length, `modal=${screen.activeModal}`);
        }
        recordCheck(sandboxMutatingChecks, 'sandbox:tui-journeys', journey.ok, journey.detail);
        const coverage = modalCoverage(capturedModals, systemInfoOptedOut || hostSystemInfoOptedOut);
        recordCheck(sandboxMutatingChecks, 'sandbox:modal-coverage', coverage.ok, coverage.detail);
      } catch {
        checkCancelled();
        recordCheck(sandboxMutatingChecks, 'sandbox:tui-journeys', false, 'Sandbox walkthrough process failed');
      }

      const runSandboxCli = async (cliArgs) => {
        checkCancelled();
        const r = await execAsync(process.execPath, [HM_BIN, ...cliArgs], {
          cwd: fixture.workspaceDir,
          env: baseEnv,
          timeoutMs: 30_000,
          signal: abortController.signal,
        });
        if (r.aborted) throw makeAbortError(r.error);
        // Every sandbox invocation feeds the canary audit, including config reads and resets.
        recordCanaryCheck(`sandbox-cli:${cliArgs.join(' ')}`, `${r.stdout}\n${r.stderr}`);
        return r;
      };

      // 8a. Backup create -> mutate -> diff (verify change + zero canary leak) -> confirm guard -> restore -> verify restored
      const claudeSettingsPath = path.join(fixture.homeDir, '.claude', 'settings.json');
      const originalSettings = fs.readFileSync(claudeSettingsPath, 'utf8');

      const createRes = await runSandboxCli(['backup', 'create', '--note', 'smoke-test', '--json']);
      recordCanaryCheck('sandbox:backup-create', `${createRes.stdout}\n${createRes.stderr}`);
      const createParsed = parseJsonSafe(createRes.stdout);
      const snapshotId = createParsed.ok ? createParsed.value?.snapshot?.id : null;
      recordCheck(
        sandboxMutatingChecks,
        'sandbox:backup-create',
        createRes.status === 0 && Boolean(snapshotId),
        snapshotId ? `snapshot=${snapshotId}` : (createRes.stderr || createRes.stdout).trim().slice(0, 120)
      );

      if (snapshotId) {
        const mutatedKey = ['sk', 'ant', 'api03', '1'.repeat(40)].join('-');
        const mutatedSettings = JSON.stringify(
          {
            env: {
              ANTHROPIC_API_KEY: mutatedKey,
              HM_SMOKE_CANARY_SECRET: fixture.canaryToken,
            },
            smokeMutated: true,
          },
          null,
          2
        ) + '\n';
        writeFilePrivate(claudeSettingsPath, mutatedSettings);

        const diffRes = await runSandboxCli(['backup', 'diff', snapshotId, '--json']);
        const diffCanaries = [...canaryTokens, mutatedKey];
        const diffLeak = detectCanaryLeak(`${diffRes.stdout}\n${diffRes.stderr}`, diffCanaries);
        if (diffLeak) {
          canaryAuditLeaks += 1;
          anomalies.push({
            kind: 'secret-leak',
            fingerprint: buildSmokeFingerprint({ kind: 'secret-leak', label: 'sandbox-backup-diff' }),
            label: 'sandbox-backup-diff',
            severity: 'bug',
            detail: 'Seeded secret canary leaked unredacted in hm backup diff output',
          });
        }
        const diffParsed = parseJsonSafe(diffRes.stdout);
        const modifiedFile = Array.isArray(diffParsed.value?.files)
          ? diffParsed.value.files.find((f) => String(f.path || '').endsWith('settings.json') && f.status === 'modified')
          : null;
        recordCheck(
          sandboxMutatingChecks,
          'sandbox:backup-diff-redacted',
          diffRes.status === 1 && diffParsed.value?.ok === true && diffParsed.value?.hasErrors === false && Boolean(modifiedFile) && !diffLeak,
          `exit=${diffRes.status} ok=${Boolean(diffParsed.value?.ok)} hasErrors=${Boolean(diffParsed.value?.hasErrors)} modified=${Boolean(modifiedFile)} canaryLeaked=${Boolean(diffLeak)}`
        );

        // Confirm guard: restore without --yes under --no-input MUST exit 2
        const guardRes = await runSandboxCli(['backup', 'restore', snapshotId, '--no-input']);
        recordCanaryCheck('sandbox:backup-restore-confirm-guard', `${guardRes.stdout}\n${guardRes.stderr}`);
        recordCheck(
          sandboxMutatingChecks,
          'sandbox:backup-restore-confirm-guard',
          guardRes.status === 2,
          `exit=${guardRes.status}`
        );

        // Restore with --yes --json & verify original file content restored
        const restoreRes = await runSandboxCli(['backup', 'restore', snapshotId, '--yes', '--json']);
        recordCanaryCheck('sandbox:backup-restore', `${restoreRes.stdout}\n${restoreRes.stderr}`);
        const restoreParsed = parseJsonSafe(restoreRes.stdout);
        const afterRestoreContent = fs.readFileSync(claudeSettingsPath, 'utf8');
        const contentRestored = afterRestoreContent === originalSettings;
        recordCheck(
          sandboxMutatingChecks,
          'sandbox:backup-restore',
          restoreRes.status === 0 && Boolean(restoreParsed.value?.ok) && contentRestored,
          `contentRestored=${contentRestored} preRestore=${restoreParsed.value?.preRestoreSnapshotId || 'none'}`
        );
      }

      // 8b. Preferences edit + persistence + Reset All
      const setDensityRes = await runSandboxCli(['config', 'density', 'compact', '--json']);
      recordCanaryCheck('sandbox:config-density', `${setDensityRes.stdout}\n${setDensityRes.stderr}`);
      const readDensityRes = await runSandboxCli(['config', '--json']);
      const densityParsed = parseJsonSafe(readDensityRes.stdout);
      const densityPersisted = setDensityRes.status === 0 && densityParsed.value?.config?.density === 'compact';

      const resetDensityRes = await runSandboxCli(['config', 'reset', '--yes', '--json']);
      const readResetRes = await runSandboxCli(['config', '--json']);
      const resetParsed = parseJsonSafe(readResetRes.stdout);
      const densityResetOk = resetDensityRes.status === 0 && resetParsed.value?.config?.density === 'comfortable';
      recordCheck(
        sandboxMutatingChecks,
        'sandbox:config-density-and-reset',
        densityPersisted && densityResetOk,
        `persisted=${densityPersisted} resetOk=${densityResetOk}`
      );

      // 8c. Theme apply in sandbox + reset
      const setThemeRes = await runSandboxCli(['config', 'theme', 'nord', '--json']);
      const readThemeRes = await runSandboxCli(['config', '--json']);
      const themeParsed = parseJsonSafe(readThemeRes.stdout);
      const themePersisted = setThemeRes.status === 0 && themeParsed.value?.config?.theme === 'nord';
      const resetThemeRes = await runSandboxCli(['config', 'reset', '--yes', '--json']);
      const readThemeResetRes = await runSandboxCli(['config', '--json']);
      const themeResetParsed = parseJsonSafe(readThemeResetRes.stdout);
      const themeResetOk = resetThemeRes.status === 0 && themeResetParsed.value?.config?.theme === 'copper-slate';
      recordCheck(
        sandboxMutatingChecks,
        'sandbox:config-theme-and-reset',
        themePersisted && themeResetOk,
        `persisted=${themePersisted} resetOk=${themeResetOk}`
      );

      // 8d. Doctor safe-only dry-run against seeded workspace CRLF hook fixture
      const hookBytesBefore = fs.readFileSync(fixture.crlfHookPath);
      const docDryRes = await runSandboxCli(['doctor', '--fix', '--safe-only', '--dry-run', '--json']);
      recordCanaryCheck('sandbox:doctor-fix-dry-run', `${docDryRes.stdout}\n${docDryRes.stderr}`);
      const docDryParsed = parseJsonSafe(docDryRes.stdout);
      const docPayload = docDryParsed.ok ? docDryParsed.value : null;
      const plannedList = Array.isArray(docPayload?.planned) ? docPayload.planned : [];
      const appliedList = Array.isArray(docPayload?.applied) ? docPayload.applied : null;
      const expectedHookName = path.basename(fixture.crlfHookPath).toLowerCase();
      const matchedSafeHookFix = plannedList.find(
        (p) =>
          p?.kind === 'hook-crlf' &&
          p?.fixTier === 'safe-auto' &&
          String(p?.targetPath || '').toLowerCase().endsWith(expectedHookName)
      );
      const hookBytesAfter = fs.readFileSync(fixture.crlfHookPath);
      const hookUnmodified = hookBytesBefore.equals(hookBytesAfter);
      const doctorSafeDryOk = Boolean(
        docDryRes.status === 0 &&
          docDryParsed.ok &&
          docPayload?.ok === true &&
          docPayload?.dryRun === true &&
          docPayload?.safeOnly === true &&
          matchedSafeHookFix &&
          Array.isArray(appliedList) &&
          appliedList.length === 0 &&
          hookUnmodified
      );
      recordCheck(
        sandboxMutatingChecks,
        'sandbox:doctor-fix-dry-run',
        doctorSafeDryOk,
        `exit=${docDryRes.status} safeOnly=${Boolean(docPayload?.safeOnly)} planned=${plannedList.length} hookCrlfPlanned=${Boolean(matchedSafeHookFix)} applied=${appliedList ? appliedList.length : '?'} unmodified=${hookUnmodified}`
      );

      // 8e. Secret-leak canary audit summary check
      recordCheck(
        sandboxMutatingChecks,
        'sandbox:canary-secret-audit',
        canaryAuditLeaks === 0,
        canaryAuditLeaks === 0 ? 'zero canary leaks across all surfaces' : `${canaryAuditLeaks} canary leak(s) detected`
      );
    }
  } finally {
    // Clean teardown (always runs without abort signal so cleanup completes cleanly):
    // - --url mode: NEVER send quit! Restore tab 1 with modals dismissed (Escape, Escape, 1), but only when
    //   the suite itself sent keys; a target it never drove (info failed, never idle, unsafe state) stays untouched,
    //   and so does one with a modal that could not be confirmed closed.
    // - self-spawned modes: send quit, wait on owned child handle, force-kill owned child only if still running, clean up sandbox.
    if (mode === 'url' && remoteTarget && droveTarget && screenStateUnknown) {
      // Escape or `1` would reach whatever is still open on the shared session.
      recordCheck(checks, 'url-teardown-restore', false, 'skipped: modal not confirmed closed; no restore keys sent');
    } else if (mode === 'url' && remoteTarget && droveTarget) {
      // Every restore key is attempted even when an earlier one fails; the result is then checked against
      // the target's final state so a session left on another tab or modal fails the suite.
      const failedKeys = [];
      for (const key of ['Escape', 'Escape', '1']) {
        try {
          await callRemote(remoteTarget, 'key', { key }, { timeoutMs: 5000 });
        } catch {
          failedKeys.push(key);
        }
      }
      let restored = false;
      let restoreDetail = 'final state unreadable; restoration could not be checked';
      try {
        const finalState = await callRemote(remoteTarget, 'state', {}, { timeoutMs: 5000 });
        const firstTab = Array.isArray(finalState?.visibleTabs)
          ? finalState.visibleTabs.find((t) => String(t?.num) === '1')?.id
          : undefined;
        restored = Boolean(
          failedKeys.length === 0 && firstTab && finalState.activeTab === firstTab && finalState.activeModal === null
        );
        restoreDetail = `activeTab=${finalState?.activeTab ?? 'unknown'} expectedTab=${firstTab ?? 'unknown'} activeModal=${finalState?.activeModal ?? 'null'} failedKeys=${failedKeys.length}`;
      } catch {
        // restoreDetail already says the state could not be read
      }
      recordCheck(checks, 'url-teardown-restore', restored, restoreDetail);
    } else if (mode === 'sandbox' || mode === 'live') {
      if (remoteTarget && ownedServer && !ownedServer.isExited()) {
        try {
          await callRemote(remoteTarget, 'quit', {}, { timeoutMs: 5000 });
        } catch {
          // Best-effort quit
        }
      }
      if (ownedServer) checks.push(await checkOwnedServerExit(ownedServer, 'remote-exit'));
    } else if (mode === 'wsl') {
      if (remoteTarget && ownedWslServer && !ownedWslServer.isExited()) {
        try {
          await callRemote(remoteTarget, 'quit', {}, { timeoutMs: 5000 });
        } catch {
          // Best-effort quit
        }
      }
      if (ownedWslServer) {
        const exitedGracefully = await ownedWslServer.waitForExit(2000);
        if (!exitedGracefully) {
          await ownedWslServer.forceKill();
          await ownedWslServer.waitForExit(1000);
        }
        await ownedWslServer.cleanupDir();
      }
    }

    if (fixture) {
      fixture.cleanup();
    }
  }

  // 9. Optional GitHub bug filing / dry-run plan (abort listeners remain active until filing completes)
  checkCancelled();
  const envInfo = buildSmokeEnvInfo(infoPayload, {
    hostSystemInfoOptedOut,
    extraTokens: extraRedactTokens,
    canaryTokens,
    homeDir: fixture?.homeDir,
  });

  let bugFiling = null;
  if (opts?.fileBugs) {
    if (!bugReportEnabled) {
      const localPlan = planBugFilingActions(anomalies, [], envInfo);
      bugFiling = {
        ok: true,
        dryRun: Boolean(opts.dryRun),
        disabled: true,
        bugReportEnabled: false,
        reason: 'Outbound bug reporting is disabled (`bugReportEnabled: false` on host or target); keeping smoke evidence local.',
        openIssueCount: 0,
        wouldCreate: [],
        wouldComment: [],
        privateAdvisories: localPlan.privateAdvisories,
        created: [],
        commented: [],
      };
    } else {
      bugFiling = await executeBugFiling(anomalies, envInfo, {
        dryRun: Boolean(opts.dryRun),
        signal: abortController.signal,
      });
    }
  }

  const allChecks = [...checks, ...cliChecks, ...sandboxMutatingChecks];
  const passed = allChecks.filter((c) => c.ok).length;
  const failed = allChecks.filter((c) => !c.ok).length;
  const bugCount = anomalies.filter((a) => a.severity === 'bug').length;

  const rawBundle = {
    schemaVersion: 1,
    mode,
    generatedAt: new Date().toISOString(),
    environment: {
      environmentId: infoPayload?.environmentId || null,
      environmentIdOptedOut: Boolean(infoPayload?.environmentIdOptedOut),
      systemInfoOptedOut: envInfo.systemInfoOptedOut,
      appVersion: infoPayload?.appVersion || null,
      platform: envInfo.platform,
      nodeVersion: envInfo.systemInfoOptedOut ? null : envInfo.nodeVersion,
      osFamily: infoPayload?.environment?.osFamily || null,
      arch: envInfo.systemInfoOptedOut ? null : infoPayload?.environment?.arch || null,
    },
    viewports: activeViewports.map((v) => v.spec),
    summary: {
      passed,
      failed,
      anomalies: anomalies.length,
      bugCount,
    },
    checks,
    cliChecks,
    sandboxMutatingChecks,
    anomalies,
    frames,
    ...(bugFiling ? { bugFiling } : {}),
  };

  const redactedBundle = redactJsonValue(rawBundle, getRedactOpts());
  const bundlePath = path.join(outDir, 'capture-bundle.json');
  writeOutput(bundlePath, JSON.stringify(redactedBundle, null, 2) + '\n', outDir);

  const bugFilingFailed = Boolean(bugFiling && bugFiling.ok === false);
  const exitCode = failed === 0 && bugCount === 0 && !bugFilingFailed ? 0 : 1;
  return {
    exitCode,
    outDir,
    bundlePath,
    bundle: redactedBundle,
  };
  } finally {
    process.removeListener('SIGINT', onSigInt);
    process.removeListener('SIGTERM', onSigTerm);
    externalSignal?.removeEventListener?.('abort', onExternalAbort);
  }
}

async function main() {
  const cli = parseSmokeArgs(process.argv.slice(2));
  if (cli.error) {
    console.error(`[smoke-remote] Error: ${cli.error}`);
    process.exitCode = 2;
    return;
  }
  if (cli.help) {
    console.log(formatSmokeHelp());
    process.exitCode = 0;
    return;
  }

  try {
    const result = await runSmokeSuite(cli);
    if (cli.json) {
      process.stdout.write(
        JSON.stringify(
          {
            ...result.bundle,
            outDir: result.outDir,
            bundlePath: result.bundlePath,
          },
          null,
          2
        ) + '\n'
      );
    } else {
      const s = result.bundle.summary;
      console.log(
        `[smoke-remote] mode=${result.bundle.mode} passed=${s.passed} failed=${s.failed} anomalies=${s.anomalies} bugs=${s.bugCount}`
      );
      console.log(`[smoke-remote] bundle=${result.bundlePath}`);
      if (result.bundle.bugFiling) {
        const bf = result.bundle.bugFiling;
        if (bf.disabled) {
          console.log(`[smoke-remote] bug-filing: skipped (${bf.reason || 'bugReportEnabled=false'})`);
        } else if (bf.ok === false) {
          const errDetail = bf.error || (Array.isArray(bf.errors) ? bf.errors.join('; ') : 'unknown error');
          console.error(`[smoke-remote] bug-filing: FAILED (${errDetail})`);
        } else {
          console.log(
            `[smoke-remote] bug-filing: dryRun=${bf.dryRun} wouldCreate=${bf.wouldCreate.length} wouldComment=${bf.wouldComment.length}`
          );
        }
        if (Array.isArray(bf.privateAdvisories) && bf.privateAdvisories.length > 0) {
          console.error(
            `[smoke-remote] security-advisories: ${bf.privateAdvisories.length} secret-leak finding(s) kept local (report privately per SECURITY.md#how-we-handle-vulnerabilities)`
          );
        }
      }
      if (s.failed > 0) {
        const failedChecks = [
          ...result.bundle.checks,
          ...result.bundle.cliChecks,
          ...result.bundle.sandboxMutatingChecks,
        ].filter((c) => !c.ok);
        for (const fc of failedChecks) {
          console.error(`  FAIL ${fc.name}: ${fc.detail}`);
        }
      }
      if (s.bugCount > 0) {
        for (const a of result.bundle.anomalies.filter((x) => x.severity === 'bug')) {
          console.error(`  BUG [${a.kind}] ${a.label}: ${a.detail}`);
        }
      }
    }
    process.exitCode = result.exitCode;
  } catch (err) {
    const fatalTokens = [...getHostUserPathTokens()];
    if (cli.mode === 'url') {
      const activeTok = readEnvVar(cli.tokenEnv || 'HM_REMOTE_TOKEN').trim();
      if (activeTok) {
        fatalTokens.push(activeTok);
      }
    }
    const safeMsg = redactSmokeText(err?.message || String(err), { extraTokens: fatalTokens });
    if (cli.json) {
      process.stdout.write(JSON.stringify({ ok: false, error: safeMsg }, null, 2) + '\n');
    } else {
      const sanitizedMsg = safeMsg.replace(/[\r\n\x00-\x1f\x7f]+/g, ' ');
      const onStderrErr = () => {};
      process.stderr.once('error', onStderrErr);
      try {
        process.stderr.write(`[smoke-remote] Fatal: ${sanitizedMsg}\n`, (cbErr) => {
          // Keep the listener attached on error so Node's subsequent `error` event does not override exit code.
          if (!cbErr) process.stderr.off('error', onStderrErr);
        });
      } catch {
        process.stderr.off('error', onStderrErr);
      }
    }
    process.exitCode = Number.isInteger(err?.exitCode) && err.exitCode > 0 ? err.exitCode : 1;
  }
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync.native(process.argv[1]) === fs.realpathSync.native(__filename);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(__filename);
  }
}

if (isDirectExecution()) {
  main();
}
