#!/usr/bin/env node
// Upstream harness acceptance (#650): install the real claude, codex, gemini, and opencode CLIs into
// a throwaway sandbox HOME, let hm write their MCP configs (hm doctor --fix, hm install, hm mcp sync),
// then ask each harness to list its MCP servers with its own non-interactive command. A harness that
// rejects a config hm wrote, drops a server, or loses a field fails the run.

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { writeFileAtomic } from '../src/fs-safe.js';
import { redactSecretsText } from '../src/redaction.js';
import { resolveNpmCommand } from './check-release.mjs';
import { findIdentityLeaks } from './e2e-lifecycle-smoke.mjs';
import { LIFECYCLE_TARGETS, startFixtureRegistry } from './lib/lifecycle-fixtures.mjs';
import {
  ACCEPTANCE_HARNESSES,
  EXIT_FAIL,
  EXIT_OK,
  EXIT_USAGE,
  HELP,
  evaluateListing,
  parseAcceptanceArgs,
  renderSummaryMarkdown,
  resolvePackageLaunch,
  vettedPostinstall,
} from './lib/upstream-acceptance-core.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HM_BIN = path.join(REPO_ROOT, 'bin', 'hm.js');
const IS_WIN = process.platform === 'win32';
const HM_TIMEOUT_MS = 180_000;
const LIST_TIMEOUT_MS = 120_000;
const INSTALL_TIMEOUT_MS = 600_000;
// One budget for the whole suite, below the workflow's 25-minute job limit: each step's own
// timeout is capped by what is left, so a hang fails a check instead of killing the job.
const SUITE_BUDGET_MS = 20 * 60_000;
let deadline = Infinity;
const budgetFor = (ms) => Math.max(1, Math.min(ms, deadline - Date.now()));

// Synthetic values only: the secret is planted in the environment and must never reach a config.
const USER_MARKER = 'hmupstream650';
const SECRET = ['ctx7sk', 'Upstream650'.repeat(4)].join('-');
const SEEDED = 'keep-me';
const WINPATH = 'hm-acc-winpath';
const STDIO = 'hm-acc-stdio';
const HTTP = 'hm-acc-http';
const HTTP_URL = 'http://127.0.0.1:9/hm-acceptance';
const MCP = LIFECYCLE_TARGETS.mcp;

const writePrivate = (file, text) => writeFileAtomic(file, text, { mode: 0o600 });
const json = (v) => `${JSON.stringify(v, null, 2)}\n`;

// ---------------------------------------------------------------------------------------------
// Sandbox

function createSandbox({ rootParent, ids }) {
  const parent = rootParent ? path.resolve(rootParent) : os.tmpdir();
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'hm-upstream-')));
  const home = path.join(root, 'home');
  const d = {
    home,
    work: path.join(root, 'work'),
    hmConfig: path.join(root, 'hm-config'),
    hmBackups: path.join(root, 'hm-backups'),
    npmPrefix: path.join(root, 'npm-global'),
    harnessPrefix: path.join(root, 'harnesses'),
    npmCache: path.join(root, 'npm-cache'),
    tmp: path.join(root, 'tmp'),
    appData: path.join(home, 'AppData', 'Roaming'),
    localAppData: path.join(home, 'AppData', 'Local'),
    xdgConfig: path.join(home, '.config'),
    xdgCache: path.join(home, '.cache'),
    xdgData: path.join(home, '.local', 'share'),
    xdgState: path.join(home, '.local', 'state'),
  };
  const binOf = (prefix) => (IS_WIN ? prefix : path.join(prefix, 'bin'));
  const configs = {
    claude: path.join(home, '.claude.json'),
    codex: path.join(home, '.codex', 'config.toml'),
    gemini: path.join(home, '.gemini', 'settings.json'),
    opencode: path.join(d.xdgConfig, 'opencode', 'opencode.json'),
  };
  for (const dir of [...Object.values(d), binOf(d.npmPrefix), binOf(d.harnessPrefix), path.join(home, '.claude'), ...Object.values(configs).map((f) => path.dirname(f))]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const seeded = { command: 'node', args: ['keep.js'] };
  if (ids.includes('claude')) writePrivate(configs.claude, json({ mcpServers: { [SEEDED]: { type: 'stdio', ...seeded } } }));
  // Unescaped Windows backslashes: invalid TOML that `hm doctor --fix mcp-windows` must repair.
  if (ids.includes('codex')) writePrivate(configs.codex, `[mcp_servers.${SEEDED}]\ncommand = "node"\nargs = ["keep.js"]\n\n[mcp_servers.${WINPATH}]\ncommand = "C:\\tools\\new\\srv.exe"\nargs = []\n`);
  if (ids.includes('gemini')) writePrivate(configs.gemini, json({ mcpServers: { [SEEDED]: seeded } }));
  if (ids.includes('opencode')) writePrivate(configs.opencode, json({ $schema: 'https://opencode.ai/config.json', mcp: { [SEEDED]: { type: 'local', command: ['node', 'keep.js'], enabled: true } } }));
  writePrivate(path.join(d.hmConfig, 'config.json'), json({ detectDesktopApps: false }));
  writePrivate(path.join(home, '.npmrc'), '');
  writePrivate(
    path.join(d.work, 'hm.mcp.json'),
    json({
      mcpServers: {
        [STDIO]: { command: 'node', args: ['fixture-server.js', '--flag'], env: { HM_ACC_TOKEN: '${HM_ACC_TOKEN}', HM_ACC_MODE: 'acceptance' } },
        [HTTP]: { type: 'http', url: HTTP_URL, headers: { Authorization: 'Bearer ${HM_ACC_TOKEN}' } },
      },
    })
  );

  // Allowlisted environment: no host `*_HOME`, config dir, npm prefix, or credential variable leaks in.
  const inherited = {};
  for (const key of ['SystemRoot', 'windir', 'ComSpec', 'PATHEXT', 'SystemDrive', 'ProgramFiles', 'ProgramData', 'LANG']) {
    if (process.env[key]) inherited[key] = process.env[key];
  }
  const systemDirs = IS_WIN ? [path.join(process.env.SystemRoot || 'C:\\Windows', 'System32')] : ['/usr/bin', '/bin'];
  const base = {
    ...inherited,
    PATH: [binOf(d.harnessPrefix), binOf(d.npmPrefix), path.dirname(process.execPath), ...systemDirs].join(path.delimiter),
    HOME: home,
    USERPROFILE: home,
    USER: USER_MARKER,
    USERNAME: USER_MARKER,
    LOGNAME: USER_MARKER,
    APPDATA: d.appData,
    LOCALAPPDATA: d.localAppData,
    XDG_CONFIG_HOME: d.xdgConfig,
    XDG_CACHE_HOME: d.xdgCache,
    XDG_DATA_HOME: d.xdgData,
    XDG_STATE_HOME: d.xdgState,
    // Codex resolves its home from the OS profile on Windows, not USERPROFILE; pin it to the sandbox.
    CODEX_HOME: path.join(home, '.codex'),
    TMPDIR: d.tmp,
    TEMP: d.tmp,
    TMP: d.tmp,
    NO_COLOR: '1',
    TERM: 'dumb',
    DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    npm_config_prefix: d.npmPrefix,
    npm_config_cache: d.npmCache,
    npm_config_userconfig: path.join(home, '.npmrc'),
    npm_config_globalconfig: path.join(d.npmPrefix, 'etc', 'npmrc'),
    npm_config_logs_dir: path.join(d.npmCache, '_logs'),
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_update_notifier: 'false',
    HM_ACC_TOKEN: SECRET,
    CONTEXT7_API_KEY: SECRET,
  };
  // Claude Code on Windows needs Git Bash; the runner image ships it.
  const gitBash = process.env.CLAUDE_CODE_GIT_BASH_PATH || (IS_WIN ? path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe') : '');
  if (IS_WIN && gitBash && fs.existsSync(gitBash)) base.CLAUDE_CODE_GIT_BASH_PATH = gitBash;
  const hm = { ...base, HM_CONFIG_DIR: d.hmConfig, HM_BACKUP_DIR: d.hmBackups, HM_NO_AUTO_BACKUP: '1', HM_SANDBOX_ROOT: root, HM_SANDBOX_PROBES: '1' };
  return { root, ...d, configs, env: { base, hm }, binOf };
}

// ---------------------------------------------------------------------------------------------
// Child processes

const transcript = [];
const liveChildren = new Set();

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

/** Run a command without a shell; resolves with the exit code, output, and whether it timed out. */
function run(command, args, { env, cwd, timeoutMs, record = false }) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let timer = null;
    let child;
    const done = (code, err = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      liveChildren.delete(child);
      stderr += err;
      if (record) transcript.push(`$ ${path.basename(args[0] || command)} ${args.slice(1).join(' ')}\n${stdout}\n${stderr}`);
      let parsed = null;
      try {
        parsed = JSON.parse(stdout);
      } catch {}
      resolve({ code, stdout, stderr, timedOut, json: parsed });
    };
    try {
      child = spawn(command, args, { cwd, env, shell: false, windowsHide: true, detached: !IS_WIN });
    } catch (err) {
      done(-1, String(err?.message || err));
      return;
    }
    liveChildren.add(child);
    child.stdout.setEncoding('utf8').on('data', (c) => (stdout += c));
    child.stderr.setEncoding('utf8').on('data', (c) => (stderr += c));
    child.stdin.end();
    timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, budgetFor(timeoutMs));
    child.once('error', (err) => done(-1, String(err?.message || err)));
    child.once('close', (code) => done(code));
  });
}

const runHm = (sb, args) => run(process.execPath, [HM_BIN, ...args], { env: sb.env.hm, cwd: sb.work, timeoutMs: HM_TIMEOUT_MS, record: true });
const why = (r) => `exit ${r.code}${r.timedOut ? ' (timeout)' : ''}; ${(r.stderr || r.stdout).trim().split('\n').slice(-3).join(' | ').slice(0, 400)}`;

// ---------------------------------------------------------------------------------------------
// Harness binaries

const nodeModulesOf = (prefix) => (IS_WIN ? path.join(prefix, 'node_modules') : path.join(prefix, 'lib', 'node_modules'));

/** Find `name` on the host PATH (an `.exe` on Windows: a `.cmd` shim cannot start without a shell). */
function findOnHostPath(name) {
  const exts = IS_WIN ? ['.exe'] : [''];
  for (const dir of String(process.env.PATH || '').split(path.delimiter).filter((p) => path.isAbsolute(p))) {
    for (const ext of exts) {
      const file = path.join(dir, name + ext);
      try {
        if (fs.statSync(file).isFile()) return file;
      } catch {}
    }
  }
  return null;
}

// An @latest release can reach registry mirrors before all its tarballs do.
// Retry missing tarballs or versions, refreshing metadata within the original install budget.
export async function installHarnesses(sb, npm, pkgs, { execute = run, wait = delay, now = Date.now } = {}) {
  const end = Math.min(deadline, now() + INSTALL_TIMEOUT_MS);
  const args = [...(npm.prefixArgs || []), 'install', '-g', '--prefix', sb.harnessPrefix, '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error'];
  const backoff = [10_000, 30_000];
  let result;
  for (let attempt = 0; ; attempt++) {
    const timeoutMs = end - now();
    if (timeoutMs <= 0) return { ok: false, detail: 'npm install budget exhausted' };
    result = await execute(npm.command, [...args, ...(attempt ? ['--prefer-online'] : []), ...pkgs], { env: sb.env.base, cwd: sb.work, timeoutMs });
    if (result.code === 0 && !result.timedOut) return { ok: true, detail: '' };
    const pause = backoff[attempt];
    if (!pause || result.timedOut || !/^npm (?:error|ERR!) (?:code E404|404|code ETARGET)\b/m.test(result.stderr) || now() + pause >= end) break;
    await wait(pause);
  }
  // The tail normally contains only npm's generic install advice and debug log path.
  let diagnostic = (result.stderr || result.stdout).trim().split(/\r?\n/).slice(0, 3).join(' | ');
  if (/^npm (?:error|ERR!) (?:code E404|404)\b/im.test(result.stderr)) {
    // Only report the public package path, never registry credentials or query strings.
    const resource = result.stderr.match(/ GET https:\/\/registry\.npmjs\.org\/([a-z0-9@%._+/-]+)/i)?.[1];
    diagnostic = resource ? 'npm E404: ' + resource : 'npm E404: package not found';
  }
  return { ok: false, detail: scrubber(sb)(`exit ${result.code}${result.timedOut ? ' (timeout)' : ''}; ${diagnostic}`).slice(0, 400) };
}

/** Install (or locate) each harness; returns id -> launch. */
async function prepareHarnesses(sb, opts, specs, check) {
  const launches = new Map();
  let prefix = sb.harnessPrefix;
  if (opts.source === 'install') {
    const npm = resolveNpmCommand(REPO_ROOT);
    if (!check('setup: npm resolves without a shell', npm.found, npm.error || 'npm not found')) return launches;
    const pkgs = specs.map((h) => `${h.pkg}@latest`);
    const install = await installHarnesses(sb, npm, pkgs);
    if (!check('setup: npm installs the harnesses into the sandbox prefix', install.ok, install.detail)) return launches;
  } else if (opts.source === 'prefix') {
    prefix = path.resolve(opts.prefix);
    if (!check('setup: --harness-prefix is a directory', fs.statSync(prefix, { throwIfNoEntry: false })?.isDirectory() === true, prefix)) return launches;
  }
  for (const h of specs) {
    if (opts.source === 'path') {
      const file = findOnHostPath(h.bin);
      if (check(`setup: ${h.id} found on PATH`, Boolean(file))) launches.set(h.id, { command: file, args: [] });
      continue;
    }
    const pkgDir = path.join(nodeModulesOf(prefix), ...h.pkg.split('/'));
    if (h.postinstall && opts.source === 'install') {
      const post = vettedPostinstall(pkgDir);
      if (!check(`setup: ${h.id} postinstall is a vetted "node <file>" script`, post.ok, post.ok ? '' : post.error)) continue;
      if (post.file) {
        const res = await run(process.execPath, [post.file], { env: sb.env.base, cwd: pkgDir, timeoutMs: INSTALL_TIMEOUT_MS });
        if (!check(`setup: ${h.id} postinstall places its binary`, res.code === 0, why(res))) continue;
      }
    }
    const launch = resolvePackageLaunch(pkgDir, h.bin);
    if (check(`setup: ${h.id} bin resolves inside its package`, launch.ok, launch.ok ? '' : launch.error)) launches.set(h.id, launch);
  }
  // hm finds a harness CLI on PATH; put the chosen prefix (or each found executable's dir) there.
  if (opts.source !== 'install' && launches.size > 0) {
    const dirs = opts.source === 'prefix' ? [sb.binOf(prefix)] : [...launches.values()].map((l) => path.dirname(l.command));
    for (const env of [sb.env.base, sb.env.hm]) env.PATH = [...new Set([...dirs, ...env.PATH.split(path.delimiter)])].join(path.delimiter);
  }
  return launches;
}

// ---------------------------------------------------------------------------------------------
// Expectations

/** The list commands to run per harness, and the servers each must show. */
function listingsFor(id, sb, { context7 }) {
  const keep = { name: SEEDED, match: ['keep.js'] };
  const c7 = context7 ? [{ name: MCP.serverName, match: [MCP.command] }] : [];
  const stdio = { name: STDIO, match: ['fixture-server.js --flag'] };
  const http = { name: HTTP, match: [HTTP_URL] };
  if (id === 'codex') {
    return [
      { scope: 'user', env: {}, expected: [{ name: SEEDED, match: ['"command":"node"'] }, { name: WINPATH, match: [`"command":${JSON.stringify('C:\\tools\\new\\srv.exe')}`] }, ...c7.map((e) => ({ ...e, match: [`"command":"${MCP.command}"`] }))] },
      {
        scope: 'project',
        // Codex loads a project .codex/config.toml only for trusted projects; read hm's file directly.
        env: { CODEX_HOME: path.join(sb.work, '.codex') },
        expected: [
          { name: STDIO, match: ['"args":["fixture-server.js","--flag"]', '"env_vars":["HM_ACC_TOKEN"]', '"HM_ACC_MODE":"acceptance"'] },
          { name: HTTP, match: [`"url":"${HTTP_URL}"`, '"bearer_token_env_var":"HM_ACC_TOKEN"'] },
        ],
      },
    ];
  }
  return [{ scope: 'user + project', env: {}, expected: [keep, ...c7, stdio, http] }];
}

/** Masks the planted secret, the sandbox root (raw, JSON-escaped, `/`-separated, and macOS `/var` spellings), and known token shapes. */
function scrubber(sb) {
  const roots = [sb.root, JSON.stringify(sb.root).slice(1, -1), sb.root.replace(/\\/g, '/')];
  if (sb.root.startsWith('/private/')) roots.push(sb.root.slice('/private'.length));
  const spellings = [...new Set(roots)].sort((a, b) => b.length - a.length);
  return (text) => {
    let out = String(text ?? '').split(SECRET).join('<redacted>');
    for (const r of spellings) out = out.split(r).join('<sandbox>');
    return redactSecretsText(out) || '';
  };
}

async function listOnce(sb, h, launch, l) {
  const env = { ...sb.env.base, ...l.env };
  const res = await run(launch.command, [...launch.args, ...h.listArgs], { env, cwd: sb.work, timeoutMs: LIST_TIMEOUT_MS });
  return { res, verdict: evaluateListing(res, h.format, l.expected) };
}

// ---------------------------------------------------------------------------------------------
// Suite

const HOST_CONFIGS = ['.claude.json', '.codex/config.toml', '.gemini/settings.json', '.config/opencode/opencode.json'];

/**
 * A hash of the MCP part of each host harness config. A running harness rewrites other keys of its
 * own config (Claude Code updates `~/.claude.json` counters), so size or mtime would flake.
 */
export function mcpSectionDigest(rel, text) {
  if (text === null) return 'absent';
  let section = text;
  if (rel.endsWith('.toml')) {
    const keep = [];
    let inMcp = false;
    for (const line of text.split(/\r?\n/)) {
      const table = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(?:#.*)?$/.exec(line);
      if (table) inMcp = /^mcp_servers(?:\.|$)/.test(table[1]);
      if (inMcp) keep.push(line);
    }
    section = keep.join('\n');
  } else {
    try {
      const parsed = JSON.parse(text);
      section = JSON.stringify(parsed?.mcpServers ?? parsed?.mcp ?? null);
    } catch {}
  }
  return crypto.createHash('sha256').update(section).digest('hex');
}

function hostFingerprint() {
  return Object.fromEntries(
    HOST_CONFIGS.map((rel) => {
      let text = null;
      try {
        text = fs.readFileSync(path.join(os.homedir(), ...rel.split('/')), 'utf8');
      } catch {}
      return [rel, mcpSectionDigest(rel, text)];
    })
  );
}

export async function runAcceptanceSuite(opts) {
  transcript.length = 0;
  deadline = Date.now() + SUITE_BUDGET_MS;
  const results = [];
  const check = (name, ok, detail = '') => {
    results.push({ name, ok: Boolean(ok), detail: ok ? '' : String(detail || '') });
    process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || !detail ? '' : ` -- ${String(detail).slice(0, 600)}`}\n`);
    return Boolean(ok);
  };
  const specs = ACCEPTANCE_HARNESSES.filter((h) => opts.only.includes(h.id));
  const hostBefore = hostFingerprint();
  const harnessReports = specs.map((h) => ({ id: h.id, pkg: h.pkg, version: null, listings: [] }));
  const reportOf = (id) => harnessReports.find((r) => r.id === id);
  let sb = null;
  let registry = null;
  const cleanup = async () => {
    for (const child of liveChildren) killTree(child);
    await registry?.close();
    registry = null;
    if (sb && !opts.keep) {
      const retryable = new Set(['ENOTEMPTY', 'EBUSY', 'EPERM']);
      let lastErr = null;
      for (let attempt = 0; attempt < 8; attempt++) {
        try {
          await fs.promises.rm(sb.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          if (!retryable.has(err?.code) || attempt === 7) break;
          await new Promise((r) => setTimeout(r, 150 * (attempt + 1)));
        }
      }
      if (lastErr) throw lastErr;
    }
  };
  const onSignal = () => {
    cleanup().finally(() => process.exit(130));
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  let scrub = (t) => t;
  try {
    sb = createSandbox({ rootParent: opts.root, ids: opts.only });
    scrub = scrubber(sb);
    const launches = await prepareHarnesses(sb, opts, specs, check);
    for (const h of specs) {
      const launch = launches.get(h.id);
      if (!launch) continue;
      const v = await run(launch.command, [...launch.args, '--version'], { env: sb.env.base, cwd: sb.work, timeoutMs: LIST_TIMEOUT_MS });
      reportOf(h.id).version = v.code === 0 ? v.stdout.trim().split('\n')[0].slice(0, 80) : null;
      check(`setup: ${h.id} --version answers without a login`, v.code === 0, why(v));
    }
    const ready = specs.filter((h) => launches.has(h.id));

    // Baseline: each list command works in the empty sandbox (no login); codex must reject the
    // seeded invalid TOML, which proves the gate trips on a rejected config.
    for (const h of ready) {
      const l = h.id === 'codex' ? { env: {}, expected: [] } : { env: {}, expected: [{ name: SEEDED, match: ['keep.js'] }] };
      const { res, verdict } = await listOnce(sb, h, launches.get(h.id), l);
      if (h.id === 'codex') {
        const tomlError = res.code !== 0 && /toml|parse|escape/i.test(`${res.stderr}\n${res.stdout}`);
        check('control: codex rejects the unescaped-backslash TOML before hm doctor --fix', verdict.status === 'rejected' && tomlError, `${verdict.status}; ${scrub(why(res))}`);
      }
      else check(`baseline: ${h.id} ${h.listArgs.join(' ')} lists the seeded server without a login`, verdict.ok, `${verdict.status}; ${scrub(why(res))}`);
    }

    // hm doctor --fix: escape the Windows backslashes so codex can parse its config again.
    if (opts.only.includes('codex')) {
      const fix = await runHm(sb, ['doctor', '--fix', 'mcp-windows', '--yes', '--json']);
      check('fix: hm doctor --fix mcp-windows repairs the codex TOML', fix.code === 0 && fix.json?.summary?.applied >= 1 && fix.json?.summary?.failed === 0, why(fix));
    }

    // hm install: a catalog MCP server into every selected harness's user config (offline registry).
    registry = await startFixtureRegistry();
    Object.assign(sb.env.hm, {
      npm_config_registry: registry.url,
      npm_config_proxy: 'http://127.0.0.1:9',
      npm_config_https_proxy: 'http://127.0.0.1:9',
      npm_config_noproxy: '127.0.0.1,localhost',
      npm_config_fetch_retries: '1',
      npm_config_fetch_retry_mintimeout: '100',
      npm_config_fetch_retry_maxtimeout: '1000',
    });
    const install = await runHm(sb, ['install', MCP.id, '--yes', '--json', '--harnesses', opts.only.join(',')]);
    const statuses = Object.fromEntries((install.json?.mcp?.harnesses || []).map((h) => [h.id, h.status]));
    // Native Windows harnesses cannot start the npm `.cmd` shim, so hm reports `unsupported` there.
    const wantStatus = IS_WIN ? 'unsupported' : 'added';
    check(`install: hm install ${MCP.id} reports ${wantStatus} for ${opts.only.join(', ')}`, install.code === 0 && opts.only.every((id) => statuses[id] === wantStatus), `${JSON.stringify(statuses)}; ${why(install)}`);

    // hm mcp sync: project-level stdio and http servers with env references into each harness format.
    const sync = await runHm(sb, ['mcp', 'sync', '--yes', '--json', '--targets', opts.only.join(',')]);
    check('sync: hm mcp sync writes every target', sync.code === 0 && sync.json?.ok === true && (sync.json?.refusedServers || []).length === 0, why(sync));

    for (const file of [...Object.values(sb.configs), path.join(sb.work, '.mcp.json'), path.join(sb.work, '.codex', 'config.toml'), path.join(sb.work, '.gemini', 'settings.json'), path.join(sb.work, 'opencode.json')]) {
      let text = '';
      try {
        text = fs.readFileSync(file, 'utf8');
      } catch {}
      if (text.includes(SECRET)) check(`privacy: ${path.relative(sb.root, file)} holds no planted secret`, false);
    }
    check('privacy: no hm-written config holds the planted secret', !results.some((r) => r.name.endsWith('holds no planted secret')));

    // The gate: each real harness lists every server hm wrote, with its fields intact.
    for (const h of ready) {
      for (const l of listingsFor(h.id, sb, { context7: !IS_WIN })) {
        const { res, verdict } = await listOnce(sb, h, launches.get(h.id), l);
        const command = `${h.bin} ${h.listArgs.join(' ')}`;
        reportOf(h.id).listings.push({ scope: l.scope, command, ...verdict, listed: verdict.listed.map(scrub), errors: verdict.errors.map(scrub), outputTail: verdict.ok ? undefined : scrub(`${res.stdout}\n${res.stderr}`).trim().split('\n').slice(-25).join('\n') });
        const detail = [verdict.status, verdict.missing.length ? `missing ${verdict.missing.join(', ')}` : '', ...verdict.mismatched.map((m) => `${m.name} lacks ${m.missing.join(', ')}`), ...verdict.errors].filter(Boolean).join('; ');
        check(`verify: ${h.id} (${l.scope}) accepts and lists every hm-written server`, verdict.ok, scrub(detail));
      }
    }
  } catch (err) {
    check('suite: finished without an exception', false, scrub(String(err?.stack || err)));
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    const root = sb?.root;
    await cleanup();
    if (root && opts.keep) process.stdout.write(`sandbox kept: ${root}\n`);
  }
  const hostAfter = hostFingerprint();
  const changed = Object.keys(hostBefore).filter((k) => hostBefore[k] !== hostAfter[k]);
  check('host: no host harness config changed', changed.length === 0, changed.join(', '));
  const leaks = findIdentityLeaks(transcript.join('\n'), { secret: SECRET, expectedDirs: [path.dirname(process.execPath), path.dirname(fs.realpathSync(process.execPath)), REPO_ROOT, sb?.root].filter(Boolean) });
  check('privacy: no real home, user name, hostname, or secret in hm output', leaks.length === 0, leaks.join(', '));

  const failures = results.filter((r) => !r.ok).map((r) => `${r.name}${r.detail ? ` -- ${scrub(r.detail).slice(0, 300)}` : ''}`);
  const report = { schemaVersion: 1, ok: failures.length === 0, platform: `${process.platform}-${process.arch}`, node: process.version, source: opts.source, harnesses: harnessReports, checks: results.map((r) => ({ ...r, detail: scrub(r.detail) })), failures };
  if (opts.report) writePrivate(path.resolve(opts.report), json(report));
  if (opts.summary) fs.appendFileSync(path.resolve(opts.summary), renderSummaryMarkdown(report), { encoding: 'utf8', mode: 0o600 });
  process.stdout.write(`\n${results.length - failures.length}/${results.length} checks passed\n`);
  return report.ok ? EXIT_OK : EXIT_FAIL;
}

export async function main(argv = process.argv.slice(2)) {
  const parsed = parseAcceptanceArgs(argv);
  if (!parsed.ok) {
    process.stderr.write(`${parsed.error}\n\n${HELP}`);
    return EXIT_USAGE;
  }
  if (parsed.help) {
    process.stdout.write(HELP);
    return EXIT_OK;
  }
  return runAcceptanceSuite(parsed);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`upstream harness acceptance crashed: ${err?.stack || err}\n`);
      process.exitCode = EXIT_FAIL;
    }
  );
}
