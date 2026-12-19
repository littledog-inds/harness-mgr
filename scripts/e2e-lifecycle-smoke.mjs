#!/usr/bin/env node
// Install -> verify-working -> uninstall -> verify-clean lifecycle smoke (#615) for a catalog MCP
// server, a skill, and a utility, driven through the real `hm install` / `hm uninstall` CLI.
//
// Default (offline) mode: a throwaway sandbox (HOME, hm config/cache/backups, npm prefix and cache)
// with `HM_SANDBOX_ROOT` + `HM_SANDBOX_PROBES=1` (#627), seeded Claude/Codex/Gemini configs, and a
// loopback npm registry that serves fixture packages under the bundled catalog names. Every phase:
//   - MCP (#613): package in the sandbox prefix, entries in ~/.claude.json, ~/.codex/config.toml and
//     ~/.gemini/settings.json, `hm mcp --json` / `hm discover mcp --json`, then the exact configured
//     command + args from each config is spawned for a JSON-RPC 2.0 `initialize` + `tools/list`.
//   - Skill (#617): canonical ~/.agents/skills copy, lock entry, one link per harness that resolves
//     to it, `hm skills --json` version + provenance.
//   - Utility (#628): `hm install` verification, the installed executable's `--version`, and
//     `hm discover utils --json`.
//   - `hm uninstall` (#614) removes each one, leaves seeded entries alone and no dangling links, and
//     the pre-mutation backup restores the removed MCP entries.
// After all phases: host files are unchanged and no transcript names the real home, user, host, or
// the planted secret.
//
// `--live-network` installs the real upstream packages instead (npm registry + GitHub). It still runs
// in the sandbox and needs `--sandbox` or `--live-mutate` as an explicit opt-in.
// Zero runtime dependencies; Node >=20 ESM; every child process runs with `shell: false`.

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import { writeFileAtomic } from '../src/fs-safe.js';
import { GENERIC_ACCOUNTS } from './lib/bug-filer.mjs';
import {
  FIXTURE_SKILL_VERSION,
  FIXTURE_TOOL_NAME,
  FIXTURE_VERSION,
  LIFECYCLE_TARGETS,
  startFixtureRegistry,
} from './lib/lifecycle-fixtures.mjs';

const HM_BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'hm.js');
const IS_WIN = process.platform === 'win32';
const HM_TIMEOUT_MS = 180_000;
const HANDSHAKE_TIMEOUT_MS = 30_000;
// The sandbox user name. It must never reach any output: home paths are reported as `~`.
const USER_MARKER = 'hmleakuser615';
// Synthetic, assembled at run time so secret scanners do not flag this file.
const SECRET = ['ctx7sk', 'E2e615'.repeat(8)].join('-');
const SEEDED_SERVER = 'keep-me';
const MCP_HARNESSES = ['claude', 'codex', 'gemini'];
const SKILL_HARNESSES = ['claude', 'codex', 'antigravity'];

export const EXIT_OK = 0;
export const EXIT_FAIL = 1;
export const EXIT_USAGE = 2;

export const HELP = `Usage: node scripts/e2e-lifecycle-smoke.mjs [options]

Runs hm install -> verify-working -> uninstall -> verify-clean for an MCP server, a skill, and a
utility in a throwaway sandbox. The default mode is offline: a loopback npm registry serves fixtures.

Options:
  --live-network   Install the real upstream packages (npm registry, GitHub). Needs --sandbox or
                   --live-mutate.
  --sandbox        Confirm the run stays in the throwaway sandbox (always true).
  --live-mutate    Confirm a --live-network run may download and run upstream packages.
  --keep           Keep the sandbox directory and print its path.
  -h, --help       Show this help.

Exit codes: 0 pass, 1 a check failed, 2 usage error.
`;

/**
 * @param {string[]} argv
 * @returns {{ ok: true, help: boolean, liveNetwork: boolean, keep: boolean } | { ok: false, error: string }}
 */
export function parseLifecycleArgs(argv) {
  const opts = { help: false, liveNetwork: false, sandbox: false, liveMutate: false, keep: false };
  /** @type {Record<string, keyof typeof opts>} */
  const flags = { '--live-network': 'liveNetwork', '--sandbox': 'sandbox', '--live-mutate': 'liveMutate', '--keep': 'keep', '--help': 'help', '-h': 'help' };
  for (const arg of argv) {
    const key = Object.hasOwn(flags, arg) ? flags[arg] : null;
    if (!key) return { ok: false, error: `Unknown option: ${String(arg).slice(0, 60)}` };
    opts[key] = true;
  }
  if (opts.liveNetwork && !opts.sandbox && !opts.liveMutate) {
    return { ok: false, error: '--live-network downloads and runs upstream packages; pass --sandbox or --live-mutate to confirm.' };
  }
  return { ok: true, help: opts.help, liveNetwork: opts.liveNetwork, keep: opts.keep };
}

// ---------------------------------------------------------------------------------------------
// Sandbox

const writePrivate = (file, text) => writeFileAtomic(file, text, { mode: 0o600 });

function createSandbox({ registryUrl }) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-lifecycle-')));
  const home = path.join(root, 'home');
  const dirs = {
    home,
    work: path.join(root, 'work'),
    hmConfig: path.join(root, 'hm-config'),
    hmBackups: path.join(root, 'hm-backups'),
    npmPrefix: path.join(root, 'npm-global'),
    npmCache: path.join(root, 'npm-cache'),
    tmp: path.join(root, 'tmp'),
    appData: path.join(home, 'AppData', 'Roaming'),
    localAppData: path.join(home, 'AppData', 'Local'),
    xdgConfig: path.join(home, '.config'),
    xdgCache: path.join(home, '.cache'),
  };
  for (const d of [...Object.values(dirs), path.join(home, '.claude'), path.join(home, '.codex'), path.join(home, '.gemini', 'antigravity')]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  }
  const npmBin = IS_WIN ? dirs.npmPrefix : path.join(dirs.npmPrefix, 'bin');
  fs.mkdirSync(npmBin, { recursive: true, mode: 0o700 });
  const configs = {
    claude: path.join(home, '.claude.json'),
    codex: path.join(home, '.codex', 'config.toml'),
    gemini: path.join(home, '.gemini', 'settings.json'),
  };
  const seeded = { command: 'node', args: ['keep.js'] };
  writePrivate(configs.claude, `${JSON.stringify({ numStartups: 3, mcpServers: { [SEEDED_SERVER]: { type: 'stdio', ...seeded } } }, null, 2)}\n`);
  writePrivate(configs.codex, `model = "gpt-5"\n\n[mcp_servers.${SEEDED_SERVER}]\ncommand = "node"\nargs = ["keep.js"]\n`);
  writePrivate(configs.gemini, `${JSON.stringify({ theme: 'Default', mcpServers: { [SEEDED_SERVER]: seeded } }, null, 2)}\n`);
  writePrivate(path.join(dirs.hmConfig, 'config.json'), `${JSON.stringify({ detectDesktopApps: false }, null, 2)}\n`);
  writePrivate(path.join(home, '.npmrc'), '');

  // Allowlisted environment: no host `*_HOME`, `*_CONFIG_DIR`, npm prefix, or token variable leaks in.
  const inherited = {};
  for (const key of ['SystemRoot', 'windir', 'ComSpec', 'PATHEXT', 'SystemDrive', 'ProgramFiles', 'ProgramData', 'LANG']) {
    if (process.env[key]) inherited[key] = process.env[key];
  }
  const systemDirs = IS_WIN ? [path.join(process.env.SystemRoot || 'C:\\Windows', 'System32')] : ['/usr/bin', '/bin'];
  const env = {
    ...inherited,
    PATH: [npmBin, path.dirname(process.execPath), ...systemDirs].join(path.delimiter),
    HOME: home,
    USERPROFILE: home,
    USER: USER_MARKER,
    USERNAME: USER_MARKER,
    LOGNAME: USER_MARKER,
    APPDATA: dirs.appData,
    LOCALAPPDATA: dirs.localAppData,
    XDG_CONFIG_HOME: dirs.xdgConfig,
    XDG_CACHE_HOME: dirs.xdgCache,
    TMPDIR: dirs.tmp,
    TEMP: dirs.tmp,
    TMP: dirs.tmp,
    HM_CONFIG_DIR: dirs.hmConfig,
    HM_NO_AUTO_BACKUP: '1',
    HM_BACKUP_DIR: dirs.hmBackups,
    HM_SANDBOX_ROOT: root,
    HM_SANDBOX_PROBES: '1',
    NO_COLOR: '1',
    npm_config_prefix: dirs.npmPrefix,
    npm_config_cache: dirs.npmCache,
    npm_config_userconfig: path.join(home, '.npmrc'),
    npm_config_globalconfig: path.join(dirs.npmPrefix, 'etc', 'npmrc'),
    npm_config_logs_dir: path.join(dirs.npmCache, '_logs'),
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_update_notifier: 'false',
    // An optional catalog variable: it must never be written to a config or printed.
    CONTEXT7_API_KEY: SECRET,
  };
  if (registryUrl) {
    env.npm_config_registry = registryUrl;
    // Anything that is not the loopback registry goes to a dead proxy and fails fast.
    env.npm_config_proxy = 'http://127.0.0.1:9';
    env.npm_config_https_proxy = 'http://127.0.0.1:9';
    env.npm_config_noproxy = '127.0.0.1,localhost';
  }
  const npmRoot = IS_WIN ? path.join(dirs.npmPrefix, 'node_modules') : path.join(dirs.npmPrefix, 'lib', 'node_modules');
  return { root, ...dirs, npmBin, npmRoot, configs, env };
}

// ---------------------------------------------------------------------------------------------
// Child processes

const transcript = [];
// Children still running; stopped on a timeout, a signal, or the end of the run.
const liveChildren = new Set();

/** Stop a timed-out child and everything it started (npm, npx), so cleanup is not blocked. */
function killTree(child) {
  if (!child?.pid) return;
  if (IS_WIN) {
    const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
    spawn(taskkill, ['/PID', String(child.pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill());
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
}

/** Run a command (no shell) in the sandbox; resolves with exit code, stdout, stderr, and parsed JSON. */
function run(command, args, sandbox, { label = path.basename(command), timeoutMs = HM_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timer = null;
    let settled = false;
    let child;
    const done = (code, err = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      liveChildren.delete(child);
      stderr += err;
      transcript.push(`$ ${label} ${args.join(' ')}\n${stdout}\n${stderr}`);
      let json = null;
      try {
        json = JSON.parse(stdout);
      } catch {}
      resolve({ code, stdout, stderr, json });
    };
    try {
      // POSIX: a process group of its own, so a timeout or a signal can stop npm/npx grandchildren too.
      child = spawn(command, args, { cwd: sandbox.work, env: sandbox.env, shell: false, windowsHide: true, detached: !IS_WIN });
    } catch (err) {
      done(-1, String(err?.message || err));
      return;
    }
    liveChildren.add(child);
    child.stdout.setEncoding('utf8').on('data', (d) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d) => (stderr += d));
    child.stdin.end();
    timer = setTimeout(() => killTree(child), timeoutMs);
    child.once('error', (err) => done(-1, String(err?.message || err)));
    child.once('close', (code) => done(code));
  });
}

const runHm = (sandbox, args) => run(process.execPath, [HM_BIN, ...args], sandbox, { label: 'hm' });

/**
 * Spawn a stdio MCP server exactly as a harness would (command + args, no shell) and run the
 * JSON-RPC 2.0 `initialize` -> `notifications/initialized` -> `tools/list` handshake.
 *
 * @returns {Promise<{ ok: boolean, serverInfo?: any, tools?: string[], error?: string }>}
 */
export function mcpHandshake(command, args, { env, cwd, timeoutMs = HANDSHAKE_TIMEOUT_MS }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { cwd, env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({ ok: false, error: `spawn failed: ${err?.message || err}` });
      return;
    }
    liveChildren.add(child);
    let settled = false;
    let stderr = '';
    const pending = new Map();
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      liveChildren.delete(child);
      child.stdin.end();
      child.kill();
      transcript.push(`$ ${command} (mcp handshake)\n${stderr}`);
      resolve(result);
    };
    const timer = setTimeout(() => finish({ ok: false, error: `no handshake within ${timeoutMs} ms; stderr: ${stderr.slice(-300)}` }), timeoutMs);
    child.once('error', (err) => finish({ ok: false, error: `spawn failed: ${err?.message || err}` }));
    child.once('exit', (code) => finish({ ok: false, error: `server exited (${code}) before the handshake; stderr: ${stderr.slice(-300)}` }));
    child.stdin.on('error', () => {});
    child.stderr.setEncoding('utf8').on('data', (d) => (stderr += d));
    createInterface({ input: child.stdout }).on('line', (line) => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      const waiter = pending.get(msg?.id);
      if (waiter) {
        pending.delete(msg.id);
        waiter(msg);
      }
    });
    const request = (id, method, params) =>
      new Promise((res) => {
        pending.set(id, res);
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    (async () => {
      const init = await request(1, 'initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'hm-lifecycle-smoke', version: '1.0.0' },
      });
      if (init.jsonrpc !== '2.0' || !init.result?.serverInfo) return finish({ ok: false, error: `bad initialize reply: ${JSON.stringify(init).slice(0, 300)}` });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
      const list = await request(2, 'tools/list', {});
      const tools = Array.isArray(list.result?.tools) ? list.result.tools.map((t) => t?.name).filter((n) => typeof n === 'string') : null;
      if (!tools || tools.length === 0) return finish({ ok: false, error: `bad tools/list reply: ${JSON.stringify(list).slice(0, 300)}` });
      return finish({ ok: true, serverInfo: init.result.serverInfo, tools });
    })().catch((err) => finish({ ok: false, error: String(err?.message || err) }));
  });
}

// ---------------------------------------------------------------------------------------------
// Config readers. Independent of hm's own parsers, so a writer bug cannot hide behind a reader bug.

const readText = (file) => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
};

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};

/**
 * One `[mcp_servers.<name>]` table from Codex TOML: `command` and `args` (basic strings only).
 *
 * @returns {{ command: string, args: string[] } | null}
 */
export function codexServerFromToml(text, name) {
  if (typeof text !== 'string') return null;
  const lines = text.split(/\r?\n/);
  const header = new Set([`[mcp_servers.${name}]`, `[mcp_servers."${name}"]`]);
  const start = lines.findIndex((l) => header.has(l.trim()));
  if (start < 0) return null;
  const out = { command: '', args: [] };
  for (const line of lines.slice(start + 1)) {
    const t = line.trim();
    if (t.startsWith('[')) break;
    const m = /^(command|args)\s*=\s*(.+)$/.exec(t);
    if (!m) continue;
    try {
      // TOML basic strings and arrays of them parse as JSON.
      out[m[1]] = JSON.parse(m[2]);
    } catch {
      return null;
    }
  }
  return typeof out.command === 'string' && out.command && Array.isArray(out.args) ? out : null;
}

/** The `{ command, args }` that a harness config registers for `name`, or null. */
function configuredServer(sandbox, harness, name) {
  if (harness === 'codex') return codexServerFromToml(readText(sandbox.configs.codex), name);
  const entry = readJson(sandbox.configs[harness])?.mcpServers?.[name];
  return entry && typeof entry.command === 'string' ? { command: entry.command, args: Array.isArray(entry.args) ? entry.args : [] } : null;
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/**
 * Claude Code rewrites ~/.claude.json while it runs (startup counters, project stats), so only its
 * MCP sections are compared: the top-level `mcpServers` and each project's `mcpServers`.
 */
function claudeMcpFingerprint(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return sha256(text);
  }
  const projects = parsed?.projects && typeof parsed.projects === 'object' ? parsed.projects : {};
  const perProject = Object.keys(projects).sort().map((k) => [k, projects[k]?.mcpServers ?? null]);
  return sha256(JSON.stringify([parsed?.mcpServers ?? null, perProject]));
}

/** Fingerprint host files the suite must never touch (content hash + mtime; paths never printed). */
function hostFingerprint() {
  const home = os.homedir();
  const files = [['.claude.json'], ['.claude', 'settings.json'], ['.codex', 'config.toml'], ['.gemini', 'settings.json'], ['.agents', '.skill-lock.json'], ['.npmrc']];
  const dirs = [['.agents', 'skills'], ['.claude', 'skills'], ['.codex', 'skills'], ['.gemini', 'antigravity', 'skills']];
  const out = {};
  for (const rel of files) {
    const f = path.join(home, ...rel);
    const key = `~/${rel.join('/')}`;
    try {
      const fd = fs.openSync(f, 'r'); // one handle for stat and read: no check-then-use race
      try {
        out[key] = rel[0] === '.claude.json' ? claudeMcpFingerprint(fs.readFileSync(fd, 'utf8')) : `${fs.fstatSync(fd).mtimeMs}:${sha256(fs.readFileSync(fd))}`;
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      out[key] = 'absent';
    }
  }
  for (const rel of dirs) {
    const key = `~/${rel.join('/')}/`;
    try {
      out[key] = fs.readdirSync(path.join(home, ...rel)).sort().join('\n');
    } catch {
      out[key] = 'absent';
    }
  }
  return out;
}

function safeUserName() {
  try {
    return os.userInfo().username;
  } catch {
    return '';
  }
}

/**
 * Names of the host identity values that appear in `text`: the real home directory, user name, and
 * hostname, plus the planted secret. The Node install and this checkout are expected paths (they
 * often sit under the real home) and are masked first.
 */
export function findIdentityLeaks(text, { home = os.homedir(), user = safeUserName(), hostname = os.hostname(), secret = SECRET, expectedDirs = [] } = {}) {
  const literal = (v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // JSON output escapes backslashes, so check both spellings.
  const spellings = (v) => [...new Set([v, JSON.stringify(v).slice(1, -1)])].map((s) => s.toLowerCase());
  let lower = String(text).toLowerCase();
  for (const dir of expectedDirs) {
    for (const s of spellings(dir)) lower = lower.replace(new RegExp(`${literal(s)}(?![\\w.-])`, 'g'), '<expected>');
  }
  const leaks = [];
  const trimmedHome = home ? String(home).replace(/[\\/]+$/, '') : '';
  if (trimmedHome && path.parse(home).root !== home && spellings(trimmedHome).some((s) => new RegExp(`${literal(s)}(?![\\w.-])`).test(lower))) leaks.push('home directory');
  const u = String(user || '').toLowerCase();
  // Generic CI/container account names (e.g. `runner`, `node`, `ubuntu`) occur in ordinary catalog prose;
  // real leaks under their home directories (e.g. `/home/runner/...`) are still caught by the home check above.
  if (u.length >= 4 && u !== USER_MARKER && !GENERIC_ACCOUNTS.has(u) && new RegExp(`(?<![a-z0-9_-])${literal(u)}(?![a-z0-9_-])`).test(lower)) leaks.push('user name');
  const host = String(hostname || '').toLowerCase();
  if (host.length >= 8 && !host.startsWith('localhost') && new RegExp(`(?<![a-z0-9-])${literal(host)}(?![a-z0-9-])`).test(lower)) leaks.push('hostname');
  if (secret && lower.includes(secret.toLowerCase())) leaks.push('planted secret');
  return leaks;
}

/** Every symlink or junction directly under `dir` whose target does not exist. */
function danglingLinks(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const resolves = (p) => {
    try {
      fs.statSync(p);
      return true;
    } catch {
      // ENOENT, a link loop (ELOOP), or no access: the link does not lead anywhere usable.
      return false;
    }
  };
  return entries.filter((e) => e.isSymbolicLink() && !resolves(path.join(dir, e.name))).map((e) => e.name);
}

const exists = (p) => Boolean(fs.lstatSync(p, { throwIfNoEntry: false }));

/** True when a launcher for `command` (`cmd`, `cmd.cmd`, `cmd.ps1`, ...) is in `dir`. */
const hasLauncher = (dir, command) => {
  try {
    return fs.readdirSync(dir).some((n) => n === command || n.startsWith(`${command}.`));
  } catch {
    return false;
  }
};

// ---------------------------------------------------------------------------------------------
// Checks

function createReporter() {
  const results = [];
  const check = (name, ok, detail = '') => {
    results.push({ name, ok: Boolean(ok), detail });
    process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${name}${!ok && detail ? ` -- ${detail}` : ''}\n`);
    return Boolean(ok);
  };
  return { results, check };
}

const why = (r) => `exit ${r.code}; ${(r.stderr || r.stdout).trim().split('\n').slice(-3).join(' | ').slice(0, 400)}`;

function findItem(json, id) {
  const lists = [Array.isArray(json) ? json : null, json?.items, json?.results, json?.entries].filter(Array.isArray);
  for (const list of lists) {
    const hit = list.find((it) => it?.id === id);
    if (hit) return hit;
  }
  return null;
}

const isInstalledItem = (item) => item?.alreadyInstalled === true || item?.installed === true;

async function mcpPhase(sandbox, { check }, live) {
  const t = LIFECYCLE_TARGETS.mcp;
  const pkgDir = path.join(sandbox.npmRoot, ...t.pkg.split('/'));
  const before = Object.fromEntries(MCP_HARNESSES.map((h) => [h, readText(sandbox.configs[h])]));
  const install = await runHm(sandbox, ['install', t.id, '--yes', '--json', '--harnesses', MCP_HARNESSES.join(',')]);
  if (!check('mcp: hm install exits 0 with JSON', install.code === 0 && install.json?.ok === true, why(install))) return;
  const pkgJson = readJson(path.join(pkgDir, 'package.json'));
  check('mcp: package installed in the sandbox npm prefix', pkgJson?.name === t.pkg && (live || pkgJson.version === FIXTURE_VERSION), JSON.stringify(pkgJson?.version));
  const statuses = Object.fromEntries((install.json?.mcp?.harnesses || []).map((h) => [h.id, h.status]));

  if (IS_WIN) {
    // Windows harnesses cannot start an npm `.cmd` shim without a shell, so hm must refuse to write
    // the entry (docs/mcp-server.md, "Windows .cmd shim") and leave every config byte-identical.
    // The installed server still has to answer, started from its package bin with Node.
    check('mcp(win32): every harness reported unsupported (npm .cmd shim)', MCP_HARNESSES.every((h) => statuses[h] === 'unsupported'), JSON.stringify(statuses));
    check('mcp(win32): configs unchanged', MCP_HARNESSES.every((h) => readText(sandbox.configs[h]) === before[h]));
    const bin = typeof pkgJson?.bin === 'string' ? pkgJson.bin : pkgJson?.bin?.[t.command];
    const hs = bin ? await mcpHandshake(process.execPath, [path.join(pkgDir, bin)], { env: sandbox.env, cwd: sandbox.work }) : { ok: false, error: 'no bin entry' };
    check('mcp(win32): installed server answers initialize + tools/list', hs.ok, hs.error);
  } else {
    check('mcp: entry added to Claude, Codex, and Gemini configs', MCP_HARNESSES.every((h) => statuses[h] === 'added'), JSON.stringify(statuses));
    check('mcp: pre-mutation backup id reported', typeof install.json?.mcp?.backupId === 'string' && install.json.mcp.backupId.length > 0, JSON.stringify(install.json?.mcp?.backupId));
    for (const h of MCP_HARNESSES) {
      const server = configuredServer(sandbox, h, t.serverName);
      check(`mcp: ${h} config registers "${t.serverName}" -> ${t.command}`, server?.command === t.command, JSON.stringify(server));
      check(`mcp: ${h} config keeps the seeded "${SEEDED_SERVER}" entry`, configuredServer(sandbox, h, SEEDED_SERVER)?.command === 'node');
      const mode = fs.statSync(sandbox.configs[h]).mode & 0o777;
      check(`mcp: ${h} config written with mode 0600`, mode === 0o600, mode.toString(8));
      if (!server) continue;
      const hs = await mcpHandshake(server.command, server.args, { env: sandbox.env, cwd: sandbox.work });
      check(`mcp: ${h} configured command answers initialize + tools/list`, hs.ok && (live || hs.tools.includes(FIXTURE_TOOL_NAME)), hs.error || JSON.stringify(hs.tools));
    }
    const mcpList = await runHm(sandbox, ['mcp', '--json']);
    check('mcp: hm mcp --json lists the server', mcpList.code === 0 && JSON.stringify(mcpList.json ?? '').includes(`"${t.serverName}"`), why(mcpList));
    const discover = await runHm(sandbox, ['discover', 'mcp', '--json']);
    const item = findItem(discover.json, t.id);
    const harnesses = Array.isArray(item?.configuredHarnesses) ? item.configuredHarnesses : [];
    check('mcp: hm discover mcp --json reports configuredHarnesses', MCP_HARNESSES.every((h) => harnesses.includes(h)), JSON.stringify(item?.configuredHarnesses));
    check('mcp: hm discover mcp --json reports it installed', isInstalledItem(item), JSON.stringify({ alreadyInstalled: item?.alreadyInstalled, installed: item?.installed }));
  }
  const configsAfterInstall = Object.fromEntries(MCP_HARNESSES.map((h) => [h, readText(sandbox.configs[h])]));
  check('mcp: no secret written to any harness config', MCP_HARNESSES.every((h) => !String(configsAfterInstall[h]).includes(SECRET)));

  const uninstall = await runHm(sandbox, ['uninstall', t.id, '--yes', '--json']);
  if (!check('mcp: hm uninstall exits 0', uninstall.code === 0, why(uninstall))) return;
  for (const h of MCP_HARNESSES) {
    check(`mcp: ${h} config no longer registers "${t.serverName}"`, configuredServer(sandbox, h, t.serverName) === null);
    check(`mcp: ${h} config still has "${SEEDED_SERVER}"`, configuredServer(sandbox, h, SEEDED_SERVER)?.command === 'node');
  }
  check('mcp: package removed from the sandbox prefix', !exists(pkgDir));
  check('mcp: launcher removed from the sandbox bin dir', !hasLauncher(sandbox.npmBin, t.command));
  if (IS_WIN) return;

  const backupId = uninstall.json?.backupId || uninstall.json?.mcp?.backupId || null;
  if (!check('mcp: uninstall reports its pre-mutation backup id', typeof backupId === 'string' && backupId.length > 0, JSON.stringify(uninstall.json).slice(0, 300))) return;
  const restore = await runHm(sandbox, ['backup', 'restore', backupId, '--yes', '--json']);
  check('mcp: hm backup restore of the pre-uninstall backup exits 0', restore.code === 0, why(restore));
  const differ = MCP_HARNESSES.filter((h) => readText(sandbox.configs[h]) !== configsAfterInstall[h]);
  check('mcp: restore brings back every config byte-for-byte', differ.length === 0, differ.join(','));
}

async function skillPhase(sandbox, { check }, live) {
  const t = LIFECYCLE_TARGETS.skill;
  const canonical = path.join(sandbox.home, '.agents', 'skills', t.skillName);
  const lockPath = path.join(sandbox.home, '.agents', '.skill-lock.json');
  const roots = {
    claude: path.join(sandbox.home, '.claude', 'skills'),
    codex: path.join(sandbox.home, '.codex', 'skills'),
    antigravity: path.join(sandbox.home, '.gemini', 'antigravity', 'skills'),
  };
  const install = await runHm(sandbox, ['install', t.id, '--yes', '--json', '--harnesses', SKILL_HARNESSES.join(',')]);
  if (!check('skill: hm install exits 0 with JSON', install.code === 0 && install.json?.ok === true, why(install))) return;
  if (!check('skill: canonical SKILL.md installed', fs.statSync(path.join(canonical, 'SKILL.md'), { throwIfNoEntry: false })?.isFile() === true)) return;
  const lockEntry = readJson(lockPath)?.skills?.[t.skillName];
  check('skill: .skill-lock.json records the repo', String(lockEntry?.source || '').toLowerCase() === t.repo, JSON.stringify(lockEntry?.source));
  const realCanonical = fs.realpathSync.native(canonical);
  for (const h of SKILL_HARNESSES) {
    const link = path.join(roots[h], t.skillName);
    let real = null;
    try {
      real = fs.realpathSync.native(link);
    } catch {}
    const isLink = Boolean(fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink());
    check(`skill: ${h} entry is a ${IS_WIN ? 'junction' : 'symlink'} to the canonical copy`, isLink && real === realCanonical, real ? 'points elsewhere' : 'missing');
  }
  const linked = (install.json?.skillLinks?.skills || []).find((s) => s?.name === t.skillName);
  check('skill: install reports no version drift', linked?.versionDrift === false, JSON.stringify(linked?.versionDrift));
  const skills = await runHm(sandbox, ['skills', '--json']);
  const list = Array.isArray(skills.json) ? skills.json : Array.isArray(skills.json?.skills) ? skills.json.skills : [];
  const rec = list.find((s) => s?.name === t.skillName);
  check('skill: hm skills --json reports the skill', skills.code === 0 && Boolean(rec), why(skills));
  if (rec) {
    // The scan's record for the canonical copy must carry the version install reported (a
    // frontmatter version, else the lock commit as `@<sha>`); offline, that is the fixture version.
    const suffix = `/.agents/skills/${t.skillName}`;
    const copy = (Array.isArray(rec.copyHashes) ? rec.copyHashes : []).find((c) => {
      const p = String(c?.path || '').replaceAll('\\', '/').replace(/\/SKILL\.md$/i, '');
      return p.endsWith(suffix);
    });
    const reported = linked?.canonical?.version ?? null;
    check(
      'skill: hm skills --json reports the exact version install reported',
      Boolean(reported) && copy?.version === reported && (live || reported === FIXTURE_SKILL_VERSION),
      JSON.stringify({ scan: copy?.version, install: reported })
    );
    check(
      'skill: hm skills --json reports lock provenance',
      String(rec.lockSource || '').toLowerCase().includes(t.repo) && Boolean(rec.skillFolderHash || rec.commit),
      JSON.stringify({ lockSource: rec.lockSource, skillFolderHash: rec.skillFolderHash, commit: rec.commit })
    );
    check('skill: hm skills --json reports no dangling link or version mismatch', rec.danglingCount === 0 && rec.versionMismatch !== true, JSON.stringify({ danglingCount: rec.danglingCount, versionMismatch: rec.versionMismatch }));
  }

  const uninstall = await runHm(sandbox, ['uninstall', t.id, '--yes', '--json']);
  if (!check('skill: hm uninstall exits 0', uninstall.code === 0, why(uninstall))) return;
  check('skill: canonical copy removed', !exists(canonical));
  for (const h of SKILL_HARNESSES) {
    check(`skill: ${h} link removed`, !exists(path.join(roots[h], t.skillName)));
    const dangling = danglingLinks(roots[h]);
    check(`skill: no dangling links under the ${h} skill root`, dangling.length === 0, dangling.join(','));
  }
  check('skill: lock entry removed', !readJson(lockPath)?.skills?.[t.skillName]);
  const backupId = uninstall.json?.backupId || uninstall.json?.skills?.backupId || null;
  check('skill: uninstall reports its pre-mutation backup id', typeof backupId === 'string' && backupId.length > 0, JSON.stringify(uninstall.json).slice(0, 300));
}

async function utilityPhase(sandbox, { check }, live) {
  const t = LIFECYCLE_TARGETS.utility;
  const pkgDir = path.join(sandbox.npmRoot, ...t.pkg.split('/'));
  const install = await runHm(sandbox, ['install', t.id, '--yes', '--json']);
  if (!check('utility: hm install exits 0 with JSON', install.code === 0 && install.json?.ok === true, why(install))) return;
  check('utility: install verified the executable on PATH', install.json?.verified === true && install.json?.onPath === true, JSON.stringify({ verified: install.json?.verified, onPath: install.json?.onPath }));
  check('utility: install reports the version', live ? Boolean(install.json?.version) : install.json?.version === FIXTURE_VERSION, JSON.stringify(install.json?.version));
  // Run `--version` through the installed launcher. Windows cannot spawn the npm `.cmd` shim
  // without a shell, so it runs the shim's target script with Node.
  const bin = readJson(path.join(pkgDir, 'package.json'))?.bin;
  const binRel = typeof bin === 'string' ? bin : bin?.[t.command];
  const version = IS_WIN
    ? await run(process.execPath, [path.join(pkgDir, String(binRel)), '--version'], sandbox, { label: t.command })
    : await run(t.command, ['--version'], sandbox);
  check(`utility: ${t.command} --version runs`, version.code === 0 && (live ? /\d+\.\d+/.test(version.stdout) : version.stdout.trim() === FIXTURE_VERSION), why(version));
  const before = await runHm(sandbox, ['discover', 'utils', '--json']);
  const item = findItem(before.json, t.id);
  check('utility: hm discover utils --json sees it installed', isInstalledItem(item), JSON.stringify({ alreadyInstalled: item?.alreadyInstalled, installed: item?.installed }));

  const uninstall = await runHm(sandbox, ['uninstall', t.id, '--yes', '--json']);
  if (!check('utility: hm uninstall exits 0', uninstall.code === 0, why(uninstall))) return;
  check('utility: package removed from the sandbox prefix', !exists(pkgDir));
  check('utility: executable removed from the sandbox bin dir', !hasLauncher(sandbox.npmBin, t.command));
  const after = await runHm(sandbox, ['discover', 'utils', '--json']);
  const gone = findItem(after.json, t.id);
  check('utility: hm discover utils --json reflects the removal', Boolean(gone) && !isInstalledItem(gone), JSON.stringify({ alreadyInstalled: gone?.alreadyInstalled, installed: gone?.installed }));
}

// ---------------------------------------------------------------------------------------------

const FIXTURE_REQUEST_RE = /^GET (?:@upstash\/context7-mcp|ccusage|skills|-\/tarballs\/[\w.-]+\.tgz)$/;

export async function runLifecycleSuite({ liveNetwork = false, keep = false } = {}) {
  transcript.length = 0;
  const hostBefore = hostFingerprint();
  const registry = liveNetwork ? null : await startFixtureRegistry();
  const reporter = createReporter();
  const { check } = reporter;
  let sandbox = null;
  let sandboxRoot = null;
  const stopChildren = () => {
    for (const child of liveChildren) killTree(child);
    liveChildren.clear();
  };
  // Ctrl-C or a cancelled CI step: stop every process group, remove the sandbox, and exit.
  const onSignal = (signal) => {
    stopChildren();
    if (sandboxRoot && !keep) fs.rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    process.exit(signal === 'SIGINT' ? 130 : 143);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  process.stdout.write(`hm lifecycle smoke (${liveNetwork ? 'live network' : 'offline fixtures'}) on ${process.platform}\n`);
  try {
    sandbox = createSandbox({ registryUrl: registry?.url || null });
    sandboxRoot = sandbox.root;
    await mcpPhase(sandbox, reporter, liveNetwork);
    await skillPhase(sandbox, reporter, liveNetwork);
    await utilityPhase(sandbox, reporter, liveNetwork);

    const backups = await runHm(sandbox, ['backup', 'list', '--json']);
    const listed = JSON.stringify(backups.json ?? '').match(/"id"/g)?.length || 0;
    check('backups: pre-mutation snapshots are listed in the sandbox', backups.code === 0 && listed > 0, why(backups));
    if (registry) {
      const foreign = registry.requests.filter((r) => !FIXTURE_REQUEST_RE.test(r));
      check('offline: npm fetched only the fixture packages', foreign.length === 0, foreign.slice(0, 5).join(', '));
    }
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    stopChildren();
    await registry?.close();
    if (sandbox && keep) process.stdout.write(`sandbox kept: ${sandbox.root}\n`);
    else if (sandbox) fs.rmSync(sandbox.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  const hostAfter = hostFingerprint();
  const changed = Object.keys(hostBefore).filter((k) => hostBefore[k] !== hostAfter[k]);
  check('host: no host harness config, skill, or npm file changed', changed.length === 0, changed.join(', '));
  // The sandbox is expected output too: on Windows `os.tmpdir()` (and so the sandbox) is under the
  // real home. Masking it whole keeps any other mention of the home or user name a leak.
  const expectedDirs = [path.dirname(process.execPath), path.dirname(fs.realpathSync(process.execPath)), path.resolve(HM_BIN, '..', '..'), sandboxRoot].filter(Boolean);
  const leaks = findIdentityLeaks(transcript.join('\n'), { expectedDirs });
  check('privacy: no real home, user name, hostname, or secret in any output', leaks.length === 0, leaks.join(', '));

  const failed = reporter.results.filter((r) => !r.ok);
  process.stdout.write(`\n${reporter.results.length - failed.length}/${reporter.results.length} checks passed\n`);
  return failed.length === 0 ? EXIT_OK : EXIT_FAIL;
}

export async function main(argv = process.argv.slice(2)) {
  const parsed = parseLifecycleArgs(argv);
  if (!parsed.ok) {
    process.stderr.write(`${parsed.error}\n\n${HELP}`);
    return EXIT_USAGE;
  }
  if (parsed.help) {
    process.stdout.write(HELP);
    return EXIT_OK;
  }
  return runLifecycleSuite(parsed);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`lifecycle smoke crashed: ${err?.stack || err}\n`);
      process.exitCode = EXIT_FAIL;
    }
  );
}
