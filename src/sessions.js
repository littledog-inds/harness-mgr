import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { IS_WIN } from './platform.js';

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
    const spec = DATA_DIR_MAP[h.id];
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

/**
 * Launch/resume a session in a new Windows Terminal tab (Windows) or spawn directly.
 */
export function openSessionInTerminal(session) {
  const rc = session?.resumeCmd;
  if (!rc?.cmd) return { ok: false, error: 'No resume command available' };
  try {
    if (IS_WIN) {
      const child = spawn('wt.exe', ['new-tab', '--', rc.cmd, ...(rc.args || [])], {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
      child.on('error', () => {});
      child.unref();
      return { ok: true };
    }
    const child = spawn(rc.cmd, rc.args || [], { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}
