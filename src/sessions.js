import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { IS_WIN, IS_MAC } from './platform.js';
import { buildSafeCmdBatchArgs } from './updater.js';

const HOME = os.homedir();
const LOCAL_APPDATA = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
const HERMES_HOME = IS_WIN ? path.join(LOCAL_APPDATA, 'hermes') : path.join(HOME, '.hermes');

function dirSizeBounded(target, maxDepth = 4) {
  try {
    const st = fs.lstatSync(target);
    if (!st.isDirectory()) return st.size;
    if (maxDepth <= 0) return 0;
    let total = 0;
    for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
      total += dirSizeBounded(path.join(target, entry.name), maxDepth - 1);
    }
    return total;
  } catch {
    return 0;
  }
}

const DATA_DIR_MAP = {
  claude: {
    dataDirs: [path.join(HOME, '.claude')],
    cacheDirs: [path.join(HOME, '.claude', 'debug'), path.join(HOME, '.claude', 'statsig')],
  },
  codex: {
    dataDirs: [path.join(HOME, '.codex')],
    cacheDirs: [path.join(HOME, '.codex', 'log')],
  },
  opencode: {
    dataDirs: [
      path.join(HOME, '.config', 'opencode'),
      IS_WIN ? path.join(LOCAL_APPDATA, 'opencode') : path.join(HOME, '.local', 'share', 'opencode'),
    ],
    cacheDirs: [path.join(HOME, '.cache', 'opencode')],
  },
  agy: {
    dataDirs: [path.join(HOME, '.gemini', 'antigravity-cli')],
    cacheDirs: [path.join(HOME, '.gemini', 'antigravity-cli', 'cache')],
  },
  gemini: {
    dataDirs: [path.join(HOME, '.gemini')],
    // Do NOT include ~/.gemini/tmp — Gemini CLI stores resumable project chats under ~/.gemini/tmp/<project>/chats
    cacheDirs: [path.join(HOME, '.gemini', 'cache')],
  },
  hermes: {
    dataDirs: [HERMES_HOME],
    cacheDirs: [
      path.join(HERMES_HOME, 'cache'),
      path.join(HERMES_HOME, 'bootstrap-cache'),
      path.join(HERMES_HOME, 'image_cache'),
      path.join(HERMES_HOME, 'audio_cache'),
    ],
  },
  pi: {
    dataDirs: [path.join(HOME, '.pi')],
    cacheDirs: [path.join(HOME, '.pi', 'agent', 'cache')],
  },
  cursor: {
    dataDirs: [path.join(HOME, '.cursor')],
    cacheDirs: [],
  },
  herdr: {
    dataDirs: [path.join(HOME, '.herdr')],
    cacheDirs: [],
  },
  grok: {
    dataDirs: [path.join(HOME, '.grok')],
    cacheDirs: [],
  },
};

/**
 * Attach bounded data & cache disk footprint metadata onto each installed harness.
 */
export function attachDiskFootprints(harnesses) {
  for (const h of harnesses || []) {
    const spec = Object.hasOwn(DATA_DIR_MAP, h.id) ? DATA_DIR_MAP[h.id] : null;
    if (!spec) {
      h.dataBytes = 0;
      h.cacheBytes = 0;
      h.cacheDirs = [];
      continue;
    }
    let dataBytes = 0;
    for (const d of spec.dataDirs) {
      if (fs.existsSync(d)) dataBytes += dirSizeBounded(d, 4);
    }
    const existingCaches = [];
    let cacheBytes = 0;
    for (const c of spec.cacheDirs) {
      if (fs.existsSync(c)) {
        const sz = dirSizeBounded(c, 4);
        if (sz > 0) {
          existingCaches.push(c);
          cacheBytes += sz;
        }
      }
    }
    h.dataBytes = dataBytes;
    h.cacheBytes = cacheBytes;
    h.cacheDirs = existingCaches;
  }
  return harnesses;
}

function isSafeCacheRoot(dir) {
  try {
    const lst = fs.lstatSync(dir);
    // Reject symlinks / junctions pointing outside harness cache directories
    if (lst.isSymbolicLink() || !lst.isDirectory()) return false;
    const real = fs.realpathSync(dir);
    const allowedBases = [HOME, LOCAL_APPDATA].map((b) => {
      try { return fs.realpathSync(b); } catch { return path.resolve(b); }
    });
    const normReal = IS_WIN ? real.toLowerCase() : real;
    return allowedBases.some((base) => {
      const normBase = IS_WIN ? base.toLowerCase() : base;
      const prefix = normBase.endsWith(path.sep) ? normBase : normBase + path.sep;
      return normReal.startsWith(prefix) && normReal !== normBase;
    });
  } catch {
    return false;
  }
}

/**
 * Safely clear only designated cache subdirectories for a harness.
 */
export function pruneHarnessCache(harness) {
  const dirs = harness?.cacheDirs || [];
  let removedCount = 0;
  let freedBytes = 0;
  const errors = [];

  for (const dir of dirs) {
    try {
      if (!fs.existsSync(dir)) continue;
      if (!isSafeCacheRoot(dir)) {
        errors.push({ path: dir, error: 'Skipped redirected or symlinked cache root for safety' });
        continue;
      }
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        const sz = dirSizeBounded(full, 3);
        try {
          // Never follow symlinks recursively; unlink symlink entries directly
          const entryStat = fs.lstatSync(full);
          if (entryStat.isSymbolicLink()) {
            fs.unlinkSync(full);
          } else {
            fs.rmSync(full, { recursive: entryStat.isDirectory(), force: true });
          }
          removedCount++;
          freedBytes += sz;
        } catch (err) {
          errors.push({ path: full, error: err.message });
        }
      }
    } catch (err) {
      errors.push({ path: dir, error: err.message });
    }
  }

  return { ok: errors.length === 0, removedCount, freedBytes, errors };
}

function collectFilesRecursive(dir, maxDepth, predicate, out = []) {
  if (maxDepth < 0) return out;
  try {
    if (!fs.existsSync(dir)) return out;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        collectFilesRecursive(full, maxDepth - 1, predicate, out);
      } else if (entry.isFile() && predicate(entry.name, full)) {
        try {
          const st = fs.statSync(full);
          out.push({ path: full, name: entry.name, mtimeMs: st.mtimeMs, sizeBytes: st.size });
        } catch {}
      }
    }
  } catch {}
  return out;
}

function extractShortTitleFromJsonl(filePath, fallback) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(4096);
    const n = fs.readSync(fd, buf, 0, 4096, 0);
    const txt = buf.toString('utf8', 0, n);
    for (const line of txt.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line);
        const cand =
          obj.summary ||
          obj.title ||
          obj.cwd ||
          obj.payload?.cwd ||
          (typeof obj.message?.content === 'string' ? obj.message.content : null);
        if (cand && typeof cand === 'string' && cand.trim()) {
          return cand.replace(/\s+/g, ' ').trim().slice(0, 64);
        }
      } catch {}
    }
  } catch {} finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
  return fallback;
}

/**
 * Scan recent local coding sessions across Claude Code, Codex CLI, Antigravity CLI, and Hermes.
 */
export function scanRecentSessions(limit = 25, filterHarnessId = null) {
  const sessions = [];

  // 1. Claude Code (~/.claude/projects/*/*.jsonl)
  if (!filterHarnessId || filterHarnessId === 'claude') {
    const claudeProj = path.join(HOME, '.claude', 'projects');
    const files = collectFilesRecursive(claudeProj, 2, (n) => n.endsWith('.jsonl'));
    for (const f of files) {
      const id = path.basename(f.name, '.jsonl');
      const projectFolder = path.basename(path.dirname(f.path));
      sessions.push({
        id,
        harnessId: 'claude',
        harnessName: 'Claude Code',
        title: extractShortTitleFromJsonl(f.path, projectFolder),
        mtimeMs: f.mtimeMs,
        sizeBytes: f.sizeBytes,
        filePath: f.path,
        resumeLabel: `claude --resume ${id}`,
        resumeCmd: { cmd: 'claude', args: ['--resume', id] },
      });
    }
  }

  // 2. Codex CLI (~/.codex/sessions/**/*.jsonl)
  if (!filterHarnessId || filterHarnessId === 'codex') {
    const codexSess = path.join(HOME, '.codex', 'sessions');
    const files = collectFilesRecursive(codexSess, 4, (n) => n.endsWith('.jsonl'));
    for (const f of files) {
      const idMatch = f.name.match(/([0-9a-f]{8}-[0-9a-f-]{27})/i);
      const id = idMatch ? idMatch[1] : path.basename(f.name, '.jsonl');
      sessions.push({
        id,
        harnessId: 'codex',
        harnessName: 'OpenAI Codex',
        title: extractShortTitleFromJsonl(f.path, id.slice(0, 24)),
        mtimeMs: f.mtimeMs,
        sizeBytes: f.sizeBytes,
        filePath: f.path,
        resumeLabel: `codex resume ${id}`,
        resumeCmd: { cmd: 'codex', args: ['resume', id] },
      });
    }
  }

  // 3. Antigravity CLI (~/.gemini/antigravity-cli/brain/<conv-id>)
  if (!filterHarnessId || filterHarnessId === 'agy') {
    const agyBrain = path.join(HOME, '.gemini', 'antigravity-cli', 'brain');
    try {
      if (fs.existsSync(agyBrain)) {
        for (const entry of fs.readdirSync(agyBrain, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const full = path.join(agyBrain, entry.name);
          try {
            const st = fs.statSync(full);
            sessions.push({
              id: entry.name,
              harnessId: 'agy',
              harnessName: 'Antigravity CLI',
              title: `conversation ${entry.name.slice(0, 12)}`,
              mtimeMs: st.mtimeMs,
              sizeBytes: 0,
              filePath: full,
              resumeLabel: `agy --resume ${entry.name}`,
              resumeCmd: { cmd: 'agy', args: ['--resume', entry.name] },
            });
          } catch {}
        }
      }
    } catch {}
  }

  // 4. Hermes (<hermesHome>/sessions/*)
  if (!filterHarnessId || filterHarnessId === 'hermes') {
    const hermesSess = path.join(HERMES_HOME, 'sessions');
    const files = collectFilesRecursive(hermesSess, 2, (n) => /\.(json|jsonl|db|md)$/i.test(n));
    for (const f of files) {
      const id = path.basename(f.name, path.extname(f.name));
      sessions.push({
        id,
        harnessId: 'hermes',
        harnessName: 'Hermes Agent',
        title: id.slice(0, 48),
        mtimeMs: f.mtimeMs,
        sizeBytes: f.sizeBytes,
        filePath: f.path,
        resumeLabel: 'browse only (open in Hermes)',
        resumeCmd: null,
      });
    }
  }

  sessions.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return sessions.slice(0, limit);
}

export const LINUX_TERMINAL_CANDIDATES = [
  'x-terminal-emulator',
  'kitty',
  'alacritty',
  'wezterm',
  'gnome-terminal',
  'konsole',
  'foot',
  'xterm',
];

function resolvePosixExecutable(cmdName, pathEnv = process.env.PATH || '', fsOps = fs) {
  if (!cmdName || typeof cmdName !== 'string') return null;
  if (cmdName.includes('/')) {
    try {
      if (fsOps.existsSync(cmdName) && fsOps.statSync(cmdName).isFile()) {
        fsOps.accessSync(cmdName, fs.constants.X_OK);
        return cmdName;
      }
    } catch {}
    return null;
  }
  const dirs = String(pathEnv || '').split(':').filter(Boolean);
  for (const dir of dirs) {
    try {
      const candidate = path.posix.join(dir, cmdName);
      if (fsOps.existsSync(candidate) && fsOps.statSync(candidate).isFile()) {
        fsOps.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      }
    } catch {}
  }
  return null;
}

/**
 * Build a strict `shell: false` argv array for launching an interactive command inside
 * a Linux/macOS terminal emulator without any shell interpolation.
 */
export function buildTerminalLaunchArgs(terminalName, cmd, args = [], cwd = null) {
  const safeArgs = Array.isArray(args) ? args.map(String) : [];
  switch (terminalName) {
    case 'kitty':
      return [...(cwd ? ['--directory', cwd] : []), '--', cmd, ...safeArgs];
    case 'alacritty':
      return [...(cwd ? ['--working-directory', cwd] : []), '-e', cmd, ...safeArgs];
    case 'wezterm':
      return ['start', ...(cwd ? ['--cwd', cwd] : []), '--', cmd, ...safeArgs];
    case 'gnome-terminal':
      return [...(cwd ? [`--working-directory=${cwd}`] : []), '--', cmd, ...safeArgs];
    case 'konsole':
      return [...(cwd ? ['--workdir', cwd] : []), '-e', cmd, ...safeArgs];
    case 'foot':
      return [...(cwd ? ['--working-directory', cwd] : []), '--', cmd, ...safeArgs];
    case 'ghostty':
    case 'x-terminal-emulator':
    case 'xterm':
    default:
      return ['-e', cmd, ...safeArgs];
  }
}

/**
 * Detect an available Linux GUI terminal emulator on PATH (only when a GUI display is present).
 */
export function detectLinuxTerminalEmulator(opts = {}) {
  const env = opts.env || process.env;
  const fsOps = opts.fs || fs;
  if (!opts.ignoreDisplayCheck && !env.DISPLAY && !env.WAYLAND_DISPLAY) {
    return null;
  }
  const pathEnv = env.PATH || '';
  for (const name of LINUX_TERMINAL_CANDIDATES) {
    const resolved = resolvePosixExecutable(name, pathEnv, fsOps);
    if (resolved) {
      return { name, path: resolved };
    }
  }
  return null;
}

function detectMacTerminalEmulator(opts = {}) {
  const env = opts.env || process.env;
  const fsOps = opts.fs || fs;
  if (!opts.ignoreDisplayCheck && (env.SSH_TTY || env.SSH_CONNECTION)) {
    return null;
  }
  const pathEnv = env.PATH || '';
  const directCandidates = [
    { name: 'kitty', appBin: '/Applications/kitty.app/Contents/MacOS/kitty' },
    { name: 'wezterm', appBin: '/Applications/WezTerm.app/Contents/MacOS/wezterm' },
    { name: 'alacritty', appBin: '/Applications/Alacritty.app/Contents/MacOS/alacritty' },
    { name: 'ghostty', appBin: '/Applications/Ghostty.app/Contents/MacOS/ghostty' },
  ];
  for (const cand of directCandidates) {
    const resolved =
      resolvePosixExecutable(cand.name, pathEnv, fsOps) ||
      resolvePosixExecutable(cand.appBin, pathEnv, fsOps);
    if (resolved) {
      return { kind: 'direct', name: cand.name, path: resolved };
    }
  }

  const openPath = resolvePosixExecutable('open', pathEnv, fsOps) || resolvePosixExecutable('/usr/bin/open', pathEnv, fsOps);
  if (openPath) {
    const appBundles = [
      '/Applications/iTerm.app',
      '/System/Applications/Utilities/Terminal.app',
      '/Applications/Utilities/Terminal.app',
    ];
    for (const appPath of appBundles) {
      try {
        if (fsOps.existsSync(appPath)) {
          return { kind: 'open-app', name: path.posix.basename(appPath, '.app'), appPath, openPath };
        }
      } catch {}
    }
  }

  return null;
}

function getEnvCaseInsensitive(env, key) {
  if (!env || typeof env !== 'object') return '';
  if (env[key] !== undefined) return env[key];
  const upper = key.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper && v !== undefined) return v;
  }
  return '';
}

const NODE_SHIM_PROG_RE = /SET\s+"?_prog=(?:%dp0%\\node\.exe|node)"?/i;
const NODE_SHIM_SCRIPT_RE =
  /(?:^|[&\s])("%_prog%"|"%~?dp0%?[\\/]node\.exe"|node(?:\.exe)?)\s+"%(?:~dp0|dp0%)([\\/]?[^"\r\n%<>|&^]+\.(?:cjs|mjs|js))"\s+%\*\s*$/im;
const UNSAFE_CMD_BATCH_ARG_RE = /[%\r\n]/;

function joinWinDir(dir, file) {
  return dir.includes('/') && !dir.includes('\\') ? path.posix.join(dir, file) : path.win32.join(dir, file);
}

/**
 * Inspect a Windows `.cmd`/`.bat` shim to see if it is a standard npm Node shim
 * pointing at a `.js`/`.mjs`/`.cjs` script via `%~dp0` or `%dp0%`. Returns the
 * verified script path on disk, or `null` for non-Node batch shims.
 */
export function resolveWindowsNpmNodeShim(batchPath, fsOps = fs) {
  if (!batchPath || typeof batchPath !== 'string') return null;
  try {
    if (!fsOps.existsSync(batchPath)) return null;
    const st = fsOps.statSync(batchPath);
    if (!st.isFile() || st.size > 16384) return null;
    const content = fsOps.readFileSync(batchPath, 'utf8');
    const match = content.match(NODE_SHIM_SCRIPT_RE);
    if (!match) return null;
    const runner = match[1];
    if (runner.toLowerCase() === '"%_prog%"' && !NODE_SHIM_PROG_RE.test(content)) {
      return null;
    }
    const rawRel = match[2];
    if (!rawRel || rawRel.includes('\0') || /^[A-Za-z]:/.test(rawRel) || /^[\\/]{2}/.test(rawRel)) {
      return null;
    }
    const baseDir = path.dirname(batchPath);
    const normalizedRel = rawRel.replace(/^[\\/]+/, '').replace(/[\\/]+/g, path.sep);
    const scriptPath = path.resolve(baseDir, normalizedRel);
    if (fsOps.existsSync(scriptPath) && fsOps.statSync(scriptPath).isFile()) {
      return scriptPath;
    }
    return null;
  } catch {
    return null;
  }
}

function resolveWindowsSessionCommand(cmd, opts = {}) {
  if (!cmd) return { path: cmd, isBatch: false };
  const fsOps = opts.fs || fs;
  const env = opts.env || process.env;
  const lower = cmd.toLowerCase();
  if (lower.endsWith('.cmd') || lower.endsWith('.bat')) {
    if (cmd.includes('\\') || cmd.includes('/')) {
      return { path: cmd, isBatch: true };
    }
    const pathEnv = String(getEnvCaseInsensitive(env, 'PATH') || '');
    for (const rawDir of pathEnv.split(';').filter(Boolean)) {
      const dir = rawDir.trim().replace(/^"|"$/g, '');
      if (!dir) continue;
      const cand = joinWinDir(dir, cmd);
      try {
        if (fsOps.existsSync(cand) && fsOps.statSync(cand).isFile()) {
          return { path: cand, isBatch: true };
        }
      } catch {}
    }
    return { path: cmd, isBatch: true };
  }
  if (lower.endsWith('.exe') || lower.endsWith('.com')) return { path: cmd, isBatch: false };

  const exts = ['.exe', '.com', '.cmd', '.bat'];
  if (cmd.includes('\\') || cmd.includes('/')) {
    try {
      if (fsOps.existsSync(cmd) && fsOps.statSync(cmd).isFile()) {
        return { path: cmd, isBatch: false };
      }
    } catch {}
    for (const ext of exts) {
      const cand = cmd + ext;
      try {
        if (fsOps.existsSync(cand) && fsOps.statSync(cand).isFile()) {
          return { path: cand, isBatch: ext === '.cmd' || ext === '.bat' };
        }
      } catch {}
    }
    return { path: cmd, isBatch: false };
  }

  const pathEnv = String(getEnvCaseInsensitive(env, 'PATH') || '');
  const dirs = pathEnv.split(';').filter(Boolean);
  for (const rawDir of dirs) {
    const dir = rawDir.trim().replace(/^"|"$/g, '');
    if (!dir) continue;
    for (const ext of exts) {
      const cand = joinWinDir(dir, cmd + ext);
      try {
        if (fsOps.existsSync(cand) && fsOps.statSync(cand).isFile()) {
          return { path: cand, isBatch: ext === '.cmd' || ext === '.bat' };
        }
      } catch {}
    }
  }
  return { path: cmd, isBatch: false };
}

function launchDetachedTerminal(bin, termArgs, spawnOpts, terminalName, fallback, opts = {}) {
  const fsOps = opts.fs || fs;
  const runAsync = typeof opts.spawn === 'function' ? opts.spawn : spawn;
  const checkExec = Boolean(opts.checkExecutable);

  if (checkExec) {
    try {
      if (typeof fsOps.accessSync === 'function') {
        fsOps.accessSync(bin, fs.constants.X_OK);
      }
    } catch (accessErr) {
      return {
        ok: false,
        mode: 'inline',
        cmd: fallback.cmd,
        args: fallback.args,
        cwd: fallback.cwd,
        error: `Terminal emulator ${terminalName} is not executable (${accessErr?.code || accessErr?.message || 'EACCES'}); run inline: ${fallback.resumeLabel}`,
      };
    }
  }

  let spawnError = null;
  let child;
  try {
    child = runAsync(bin, termArgs, spawnOpts);
  } catch (err) {
    return {
      ok: false,
      mode: 'inline',
      cmd: fallback.cmd,
      args: fallback.args,
      cwd: fallback.cwd,
      error: `Failed to launch ${terminalName} (${err?.message || String(err)}); run inline: ${fallback.resumeLabel}`,
    };
  }

  if (child && typeof child.on === 'function') {
    child.on('error', (err) => {
      spawnError = err;
    });
  }

  if (!child || !child.pid || spawnError) {
    const reason = spawnError?.message || 'spawn failed without PID';
    return {
      ok: false,
      mode: 'inline',
      cmd: fallback.cmd,
      args: fallback.args,
      cwd: fallback.cwd,
      error: `Failed to launch ${terminalName} (${reason}); run inline: ${fallback.resumeLabel}`,
    };
  }

  if (typeof child.unref === 'function') {
    child.unref();
  }
  return { ok: true, mode: 'terminal', terminal: terminalName };
}

function cleanupMacCommandLauncher(launcherPath) {
  if (!launcherPath) return;
  try { fs.unlinkSync(launcherPath); } catch {}
  try { fs.rmdirSync(path.dirname(launcherPath)); } catch {}
}

function writeMacCommandLauncher(cmd, args, cwd) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-resume-'));
  try { fs.chmodSync(dir, 0o700); } catch {}
  const file = path.join(dir, `resume-${crypto.randomBytes(6).toString('hex')}.command`);
  const shebang = /\s/.test(process.execPath) ? '#!/usr/bin/env node' : `#!${process.execPath}`;
  const payload = JSON.stringify({ cmd, args: args || [], cwd: cwd || null });
  const script = [
    shebang,
    'const fs = require("node:fs");',
    'const os = require("node:os");',
    'const path = require("node:path");',
    'const { spawnSync } = require("node:child_process");',
    `const payload = ${payload};`,
    'try { fs.unlinkSync(__filename); } catch {}',
    'try { fs.rmdirSync(path.dirname(__filename)); } catch {}',
    'const spawnOpts = { stdio: "inherit", shell: false };',
    'if (payload.cwd) spawnOpts.cwd = payload.cwd;',
    'const res = spawnSync(payload.cmd, payload.args, spawnOpts);',
    'if (res.error) process.exit(1);',
    'if (res.signal) {',
    '  const sigNum = os.constants && os.constants.signals ? os.constants.signals[res.signal] : undefined;',
    '  process.exit(typeof sigNum === "number" ? 128 + sigNum : 128);',
    '}',
    'process.exit(typeof res.status === "number" ? res.status : 1);',
    '',
  ].join('\n');
  fs.writeFileSync(file, script, { encoding: 'utf8', mode: 0o700 });
  return file;
}

/**
 * Launch/resume a session in a new terminal emulator window/tab (Windows Terminal on Windows,
 * detected GUI terminal on Linux/macOS with strict `shell: false`), or inline with `stdio: 'inherit'`
 * when `{ interactive: true }` is passed. Returns `{ ok: false, mode: 'inline', cmd, args, cwd }`
 * on headless POSIX environments instead of silently spawning detached with `stdio: 'ignore'`.
 */
export function openSessionInTerminal(session, opts = {}) {
  const rc = session?.resumeCmd;
  if (!rc?.cmd) return { ok: false, error: 'No resume command available' };

  const cmd = String(rc.cmd);
  const args = Array.isArray(rc.args) ? rc.args.map(String) : [];
  const rawCwd = opts.cwd || session?.cwd || null;
  let validCwd = null;
  if (rawCwd) {
    try {
      if (fs.existsSync(rawCwd) && fs.statSync(rawCwd).isDirectory()) validCwd = rawCwd;
    } catch {}
  }

  const runAsync = typeof opts.spawn === 'function' ? opts.spawn : spawn;
  const runSync = typeof opts.spawnSync === 'function' ? opts.spawnSync : spawnSync;
  const isWin = opts.platform ? opts.platform === 'win32' : IS_WIN;
  const isMac = opts.platform ? opts.platform === 'darwin' : IS_MAC;
  const fallbackLabel = session.resumeLabel || [cmd, ...args].join(' ');
  const fallbackInfo = { cmd, args, cwd: validCwd, resumeLabel: fallbackLabel };

  // Explicit interactive inline mode (e.g. caller suspended TUI via onBeforeSpawn / onAfterSpawn)
  if (opts.interactive || opts.mode === 'inline') {
    const env = opts.env || process.env;
    const fsOps = opts.fs || fs;
    const resolved = isWin
      ? resolveWindowsSessionCommand(cmd, opts)
      : { path: cmd, isBatch: false };

    let spawnCmd = resolved.path;
    let spawnArgs = args;
    let useCmdBatch = false;

    if (isWin && resolved.isBatch) {
      const nodeScript = resolveWindowsNpmNodeShim(resolved.path, fsOps);
      if (nodeScript) {
        // Bypass cmd.exe completely for standard npm Node shims so session IDs stay 100% literal.
        spawnCmd = opts.nodePath || process.execPath;
        spawnArgs = [nodeScript, ...args];
      } else {
        if (args.some((a) => UNSAFE_CMD_BATCH_ARG_RE.test(a))) {
          return {
            ok: false,
            mode: 'inline',
            status: -1,
            signal: null,
            cmd,
            args,
            cwd: validCwd,
            error: 'Refused to pass session argument containing % or newline characters to a Windows batch shim',
          };
        }
        spawnCmd = getEnvCaseInsensitive(env, 'ComSpec') || 'cmd.exe';
        spawnArgs = buildSafeCmdBatchArgs(resolved.path, args);
        useCmdBatch = true;
      }
    }

    try {
      if (typeof opts.onBeforeSpawn === 'function') opts.onBeforeSpawn();
      const res = runSync(spawnCmd, spawnArgs, {
        cwd: validCwd || undefined,
        stdio: 'inherit',
        shell: false,
        ...(useCmdBatch ? { windowsVerbatimArguments: true } : {}),
      });
      const signal = res?.signal || null;
      const ok = !res?.error && !signal && res?.status === 0;
      const status = typeof res?.status === 'number'
        ? res.status
        : res?.error
          ? -1
          : null;
      const error = ok
        ? undefined
        : res?.error
          ? res.error.message
          : signal
            ? `Terminated by signal ${signal}`
            : typeof res?.status === 'number'
              ? `Exited with code ${res.status}`
              : 'Process exited without status';
      return {
        ok,
        mode: 'inline',
        status,
        signal,
        cmd,
        args,
        cwd: validCwd,
        ...(ok ? {} : { error }),
      };
    } catch (err) {
      return { ok: false, mode: 'inline', status: -1, signal: null, cmd, args, cwd: validCwd, error: err.message };
    } finally {
      if (typeof opts.onAfterSpawn === 'function') {
        try { opts.onAfterSpawn(); } catch {}
      }
    }
  }

  try {
    if (isWin) {
      const wtArgs = ['new-tab', ...(validCwd ? ['-d', validCwd] : []), '--', cmd, ...args];
      return launchDetachedTerminal(
        'wt.exe',
        wtArgs,
        {
          detached: true,
          stdio: 'ignore',
          shell: false,
          windowsHide: false,
        },
        'wt.exe',
        fallbackInfo,
        { ...opts, spawn: runAsync, checkExecutable: false }
      );
    }

    if (isMac) {
      const macTerm = detectMacTerminalEmulator(opts);
      if (macTerm?.kind === 'direct') {
        const termArgs = buildTerminalLaunchArgs(macTerm.name, cmd, args, validCwd);
        return launchDetachedTerminal(
          macTerm.path,
          termArgs,
          {
            cwd: validCwd || undefined,
            detached: true,
            stdio: 'ignore',
            shell: false,
          },
          macTerm.name,
          fallbackInfo,
          { ...opts, spawn: runAsync, checkExecutable: true }
        );
      }
      if (macTerm?.kind === 'open-app') {
        const launcherPath = writeMacCommandLauncher(cmd, args, validCwd);
        let res;
        try {
          res = runSync(macTerm.openPath || 'open', ['-a', macTerm.appPath, launcherPath], {
            shell: false,
            stdio: 'ignore',
            timeout: 5000,
          });
        } catch (err) {
          cleanupMacCommandLauncher(launcherPath);
          res = { error: err, status: null, signal: null };
        }
        if (!res?.error && !res?.signal && res?.status === 0) {
          return { ok: true, mode: 'terminal', terminal: macTerm.name };
        }
        cleanupMacCommandLauncher(launcherPath);
        const reason = res?.error
          ? res.error.message
          : res?.signal
            ? `terminated by signal ${res.signal}`
            : `exited with code ${res?.status}`;
        return {
          ok: false,
          mode: 'inline',
          cmd,
          args,
          cwd: validCwd,
          error: `Failed to open ${macTerm.name} (${reason}); run inline: ${fallbackLabel}`,
        };
      }
      return {
        ok: false,
        mode: 'inline',
        cmd,
        args,
        cwd: validCwd,
        error: `No GUI terminal emulator detected; run inline: ${fallbackLabel}`,
      };
    }

    // Linux / other POSIX: launch inside a detected GUI terminal emulator with strict `shell: false`
    const linuxTerm = detectLinuxTerminalEmulator(opts);
    if (linuxTerm) {
      const termArgs = buildTerminalLaunchArgs(linuxTerm.name, cmd, args, validCwd);
      return launchDetachedTerminal(
        linuxTerm.path,
        termArgs,
        {
          cwd: validCwd || undefined,
          detached: true,
          stdio: 'ignore',
          shell: false,
        },
        linuxTerm.name,
        fallbackInfo,
        { ...opts, spawn: runAsync, checkExecutable: true }
      );
    }

    return {
      ok: false,
      mode: 'inline',
      cmd,
      args,
      cwd: validCwd,
      error: `No GUI terminal emulator detected; run inline: ${fallbackLabel}`,
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

export const resumeSession = openSessionInTerminal;
