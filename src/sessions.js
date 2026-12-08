import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { IS_WIN, IS_MAC } from './platform.js';
import {
  buildSafeCmdBatchArgs,
  resolveWindowsCmdExe,
  resolveWindowsCommand,
  resolveWindowsNpmNodeShim,
} from './updater.js';

export { resolveWindowsNpmNodeShim };

const POSIX_SAFE_ARG_RE = /^[A-Za-z0-9_./:-]+$/;
const PS_SAFE_ARG_RE = /^[A-Za-z0-9_.:/\\-]+$/;
const PS_SAFE_CMD_RE = /^[A-Za-z0-9_.:/\\][A-Za-z0-9_.:/\\-]*$/;
const PS_CONCAT_SPECIAL_RE = /(\r\n|\r|\n|[\u2018\u2019\u201A\u201B])/;

function quotePosixShellArg(arg) {
  const s = String(arg ?? '').replace(/\0/g, '');
  if (s.length > 0 && POSIX_SAFE_ARG_RE.test(s)) return s;
  if (/[\r\n]/.test(s)) {
    const escaped = s
      .replace(/\\/g, '\\\\')
      .replace(/'/g, "\\'")
      .replace(/\r/g, '\\r')
      .replace(/\n/g, '\\n');
    return `$'${escaped}'`;
  }
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Quote a single CLI argument/path for PowerShell using single quotes (`'...'` with `'` doubled to `''`),
 * which never expands `$`, `%VAR%`, or backticks. Embedded CR/LF and PowerShell Unicode smart single-quote
 * delimiters (`\u2018`, `\u2019`, `\u201A`, `\u201B`) are emitted via safe PowerShell string concatenation
 * so pasting can never break out of quotes or trigger premature command execution.
 */
function quotePowerShellArg(arg, { isCommand = false } = {}) {
  const s = String(arg ?? '').replace(/\0/g, '');
  const safeRe = isCommand ? PS_SAFE_CMD_RE : PS_SAFE_ARG_RE;
  if (s.length > 0 && safeRe.test(s)) return s;
  if (PS_CONCAT_SPECIAL_RE.test(s)) {
    const parts = s
      .split(PS_CONCAT_SPECIAL_RE)
      .filter(Boolean)
      .map((part) => {
        if (part === '\r\n') return '"`r`n"';
        if (part === '\r') return '"`r"';
        if (part === '\n') return '"`n"';
        if (part === '\u2018') return '[char]0x2018';
        if (part === '\u2019') return '[char]0x2019';
        if (part === '\u201A') return '[char]0x201A';
        if (part === '\u201B') return '[char]0x201B';
        return `'${part.replace(/'/g, "''")}'`;
      });
    // Ensure LHS is always a PowerShell [string] so `[char] + [char]` never performs numeric addition.
    if (parts.length > 0 && parts[0].startsWith('[char]')) {
      parts.unshift("''");
    }
    return `(${parts.join(' + ')})`;
  }
  return `'${s.replace(/'/g, "''")}'`;
}

/**
 * Quote a single CLI argument/path for copy-pasteable manual shell commands
 * (PowerShell on Windows, POSIX sh/bash/zsh on Unix).
 */
export function quoteShellArg(arg, platform = process.platform) {
  return platform === 'win32' ? quotePowerShellArg(arg) : quotePosixShellArg(arg);
}

/**
 * Format a copy-pasteable manual resume command string with strict shell quoting
 * (PowerShell on Windows: `Set-Location -LiteralPath '...'; & '...' '...'`;
 * POSIX shell on Unix: `cd '...' && ...`).
 */
export function formatManualResumeCommand(cmd, args = [], opts = {}) {
  const platform = opts.platform || process.platform;
  const isWin = platform === 'win32';
  const safeArgs = Array.isArray(args) ? args : [];
  const cwd = opts.cwd ? String(opts.cwd).replace(/\0/g, '') : null;

  if (isWin) {
    const quotedCmd = quotePowerShellArg(cmd, { isCommand: true });
    const quotedArgs = safeArgs.map((a) => quotePowerShellArg(a));
    const invoke = `& ${[quotedCmd, ...quotedArgs].join(' ')}`;
    if (cwd) {
      return `Set-Location -LiteralPath ${quotePowerShellArg(cwd)}; ${invoke}`;
    }
    return invoke;
  }

  const invoke = [quotePosixShellArg(cmd), ...safeArgs.map((a) => quotePosixShellArg(a))].join(' ');
  if (cwd) {
    return `cd ${quotePosixShellArg(cwd)} && ${invoke}`;
  }
  return invoke;
}

const HOME = os.homedir();
const LOCAL_APPDATA = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
const HERMES_HOME = IS_WIN ? path.join(LOCAL_APPDATA, 'hermes') : path.join(HOME, '.hermes');

function normalizePathForCompare(p) {
  const resolved = path.resolve(p);
  return IS_WIN ? resolved.toLowerCase() : resolved;
}

function dirSizeBounded(target, maxDepth = 4, excludedDirs = null) {
  try {
    if (excludedDirs && excludedDirs.size > 0 && excludedDirs.has(normalizePathForCompare(target))) {
      return 0;
    }
    const st = fs.lstatSync(target);
    if (!st.isDirectory()) return st.size;
    if (maxDepth <= 0) return 0;
    let total = 0;
    for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
      total += dirSizeBounded(path.join(target, entry.name), maxDepth - 1, excludedDirs);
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
    excludeDataSubdirs: [path.join(HOME, '.gemini', 'antigravity-cli')],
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
export function attachDiskFootprints(harnesses, opts = {}) {
  const dataDirMap = opts?.dataDirMap || DATA_DIR_MAP;
  for (const h of harnesses || []) {
    const spec = Object.hasOwn(dataDirMap, h.id) ? dataDirMap[h.id] : null;
    if (!spec) {
      h.dataBytes = 0;
      h.cacheBytes = 0;
      h.cacheDirs = [];
      continue;
    }
    const excludedDirs = new Set();
    for (const ex of spec.excludeDataSubdirs || []) {
      if (typeof ex === 'string' && ex.trim()) {
        excludedDirs.add(normalizePathForCompare(ex));
      }
    }
    let dataBytes = 0;
    const dataDirSizes = [];
    for (const d of spec.dataDirs) {
      if (fs.existsSync(d)) {
        const sz = dirSizeBounded(d, 4, excludedDirs.size > 0 ? excludedDirs : null);
        dataDirSizes.push({ dir: d, sizeBytes: sz });
        dataBytes += sz;
      }
    }
    dataDirSizes.sort((a, b) => b.sizeBytes - a.sizeBytes);
    const existingDataDirs = dataDirSizes.map((entry) => entry.dir);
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
    h.dataDirs = existingDataDirs;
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
        resumeLabel: formatManualResumeCommand('claude', ['--resume', id]),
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
        resumeLabel: formatManualResumeCommand('codex', ['resume', id]),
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
              resumeLabel: formatManualResumeCommand('agy', ['--resume', entry.name]),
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
      if (fsOps.statSync(cmdName).isFile()) {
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
      if (fsOps.statSync(candidate).isFile()) {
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

const UNSAFE_CMD_BATCH_ARG_RE = /[%\r\n\0]/;
const UNSAFE_CMD_BATCH_PATH_RE = /[\r\n\0]/;

function resolveWindowsSessionCommand(cmd, opts = {}) {
  return resolveWindowsCommand(cmd, { ...opts, platform: 'win32' });
}

function launchDetachedTerminal(bin, termArgs, spawnOpts, terminalName, fallback, opts = {}) {
  const fsOps = opts.fs || fs;
  const runAsync = typeof opts.spawn === 'function' ? opts.spawn : spawn;
  const checkExec = Boolean(opts.checkExecutable);
  const manualHint = fallback.manualHint || `run inline: ${fallback.resumeLabel}`;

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
        error: `Terminal emulator ${terminalName} is not executable (${accessErr?.code || accessErr?.message || 'EACCES'}); ${manualHint}`,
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
      error: `Failed to launch ${terminalName} (${err?.message || String(err)}); ${manualHint}`,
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
      error: `Failed to launch ${terminalName} (${reason}); ${manualHint}`,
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
  const fsOps = opts.fs || fs;
  const rawCwd = opts.cwd || session?.cwd || null;
  let validCwd = null;
  if (rawCwd) {
    try {
      if (fsOps.statSync(rawCwd).isDirectory()) validCwd = rawCwd;
    } catch {}
  }

  const runAsync = typeof opts.spawn === 'function' ? opts.spawn : spawn;
  const runSync = typeof opts.spawnSync === 'function' ? opts.spawnSync : spawnSync;
  const platform = opts.platform || process.platform;
  const isWin = opts.platform ? opts.platform === 'win32' : IS_WIN;
  const isMac = opts.platform ? opts.platform === 'darwin' : IS_MAC;
  const fallbackLabel = formatManualResumeCommand(cmd, args, { platform, cwd: validCwd });
  const needsBashAnsiC = !isWin && /[\r\n]/.test([cmd, ...args, validCwd || ''].join(''));
  const manualHint = isWin
    ? `Run manually (PowerShell): ${fallbackLabel}`
    : needsBashAnsiC
      ? `Run manually (bash): ${fallbackLabel}`
      : `run inline: ${fallbackLabel}`;
  const fallbackInfo = { cmd, args, cwd: validCwd, resumeLabel: fallbackLabel, manualHint };

  // Explicit interactive inline mode (e.g. caller suspended TUI via onBeforeSpawn / onAfterSpawn)
  if (opts.interactive || opts.mode === 'inline') {
    const resolved = isWin
      ? resolveWindowsSessionCommand(cmd, { ...opts, cwd: validCwd })
      : { path: cmd, isBatch: false };

    if (resolved.blockedCwdShadow || !resolved.path) {
      return {
        ok: false,
        mode: 'inline',
        status: -1,
        signal: null,
        cmd,
        args,
        cwd: validCwd,
        error: `Refused to launch ${cmd} from current working directory`,
      };
    }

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
        if (UNSAFE_CMD_BATCH_PATH_RE.test(resolved.path) || args.some((a) => UNSAFE_CMD_BATCH_ARG_RE.test(a))) {
          return {
            ok: false,
            mode: 'inline',
            status: -1,
            signal: null,
            cmd,
            args,
            cwd: validCwd,
            error: 'Refused to pass session argument containing %, NUL, or newline characters to a Windows batch shim',
          };
        }
        const cmdExePath = resolveWindowsCmdExe({ fs: fsOps, env: opts.env, cwd: validCwd, processCwd: opts.processCwd });
        if (!cmdExePath) {
          return {
            ok: false,
            mode: 'inline',
            status: -1,
            signal: null,
            cmd,
            args,
            cwd: validCwd,
            error: 'Could not locate a trusted Windows cmd.exe interpreter',
          };
        }
        spawnCmd = cmdExePath;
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
          error: `Failed to open ${macTerm.name} (${reason}); ${manualHint}`,
        };
      }
      return {
        ok: false,
        mode: 'inline',
        cmd,
        args,
        cwd: validCwd,
        error: `No GUI terminal emulator detected; ${manualHint}`,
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
      error: `No GUI terminal emulator detected; ${manualHint}`,
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

export const resumeSession = openSessionInTerminal;
