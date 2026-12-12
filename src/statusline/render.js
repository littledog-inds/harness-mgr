// `hm statusline render`: print one statusline from the JSON that Claude Code sends on stdin (#667).
// Reads only bounded stdin and the repository's HEAD file; never spawns a process.

import fs from 'node:fs';
import { readStatuslineFile } from './read-file.js';
import os from 'node:os';
import path from 'node:path';
import { normalizeSegments } from './model.js';

const MAX_STDIN_BYTES = 1024 * 1024;
const MAX_HEAD_BYTES = 512;
const MAX_GIT_WALK = 64;
export const STATUSLINE_SEPARATOR = ' | ';

/** Remove control characters (ANSI/OSC escapes included) from untrusted display text. */
export function sanitizeStatuslineText(value, max = 120) {
  // eslint-disable-next-line no-control-regex
  const s = String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function readSmallFile(filePath, max) {
  try {
    return readStatuslineFile(filePath, max);
  } catch {
    return null;
  }
}

/**
 * Find the current git branch (or short detached SHA) by reading `.git/HEAD` upward from `dir`.
 *
 * @param {string} dir
 * @returns {string | null}
 */
export function readGitBranch(dir) {
  if (typeof dir !== 'string' || !dir) return null;
  let cur = path.resolve(dir);
  for (let i = 0; i < MAX_GIT_WALK; i++) {
    const dotGit = path.join(cur, '.git');
    let lst = null;
    try {
      lst = fs.lstatSync(dotGit);
    } catch {
      // Missing or inaccessible .git at this ancestor; continue walking up.
    }
    if (lst) {
      let gitDir = null;
      if (lst.isDirectory()) {
        gitDir = dotGit;
      } else if (lst.isFile()) {
        const m = /^gitdir:\s*(.+?)\s*$/m.exec(readSmallFile(dotGit, MAX_HEAD_BYTES) || '');
        if (m) gitDir = path.resolve(cur, m[1]);
      }
      if (!gitDir) return null;
      const head = (readSmallFile(path.join(gitDir, 'HEAD'), MAX_HEAD_BYTES) || '').trim();
      const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
      if (ref) return sanitizeStatuslineText(ref[1], 60);
      if (/^[0-9a-f]{40,64}$/i.test(head)) return head.slice(0, 7);
      return null;
    }
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
  return null;
}

function formatTokens(n) {
  if (!Number.isFinite(n) || n <= 0) return null;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M tok`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k tok`;
  return `${Math.round(n)} tok`;
}

function formatCwd(dir, homeDir) {
  if (typeof dir !== 'string' || !dir) return null;
  const abs = path.resolve(dir);
  if (homeDir && abs === path.resolve(homeDir)) return '~';
  return sanitizeStatuslineText(path.basename(abs), 60) || null;
}

/**
 * Render a statusline line from Claude Code's statusline JSON.
 *
 * @param {any} data Parsed stdin JSON (may be empty).
 * @param {string[]} segments Canonical segment ids.
 * @param {{ cwd?: string, homeDir?: string }} [opts]
 * @returns {string}
 */
export function renderStatusline(data, segments, opts = {}) {
  const d = data && typeof data === 'object' ? data : {};
  const dir = typeof d.workspace?.current_dir === 'string' ? d.workspace.current_dir : typeof d.cwd === 'string' ? d.cwd : opts.cwd || process.cwd();
  const cw = d.context_window && typeof d.context_window === 'object' ? d.context_window : {};
  /** @type {string[]} */
  const parts = [];
  for (const seg of segments) {
    let text = null;
    if (seg === 'model') {
      const name = d.model?.display_name || d.model?.id;
      text = name ? sanitizeStatuslineText(name, 40) : null;
    } else if (seg === 'context') {
      const pct = Number(cw.used_percentage);
      text = Number.isFinite(pct) ? `ctx ${Math.max(0, Math.min(100, Math.round(pct)))}%` : null;
    } else if (seg === 'git-branch') {
      const br = readGitBranch(dir);
      text = br ? `⎇ ${br}` : null;
    } else if (seg === 'cwd') {
      text = formatCwd(dir, opts.homeDir || os.homedir());
    } else if (seg === 'tokens') {
      text = formatTokens(Number(cw.total_input_tokens || 0) + Number(cw.total_output_tokens || 0));
    } else if (seg === 'cost') {
      const usd = Number(d.cost?.total_cost_usd);
      text = Number.isFinite(usd) && usd >= 0 ? `$${usd.toFixed(2)}` : null;
    }
    if (text) parts.push(text);
  }
  return parts.join(STATUSLINE_SEPARATOR);
}

/**
 * Read bounded stdin; resolves with '' when stdin is a TTY, closed, or too slow.
 *
 * @param {{ isTTY?: boolean, on: (event: string, listener: (...args: any[]) => void) => void,
 *   once: (event: string, listener: () => void) => void, removeListener: (event: string, listener: (...args: any[]) => void) => void,
 *   pause?: () => void }} [stdin]
 * @param {number} [timeoutMs]
 * @returns {Promise<string>}
 */
export function readStatuslineStdin(stdin = process.stdin, timeoutMs = 1500) {
  if (!stdin || stdin.isTTY) return Promise.resolve('');
  return new Promise((resolve) => {
    /** @type {Buffer[]} */
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stdin.removeListener('data', onData);
      stdin.removeListener('end', finish);
      stdin.removeListener('error', finish);
      try {
        stdin.pause?.();
      } catch {
        // Best-effort stream teardown when stdin is already closed or destroyed.
      }
      resolve(size > MAX_STDIN_BYTES ? '' : Buffer.concat(chunks).toString('utf8'));
    };
    const onData = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      size += buf.length;
      if (size > MAX_STDIN_BYTES) finish();
      else chunks.push(buf);
    };
    const timer = setTimeout(finish, timeoutMs);
    stdin.on('data', onData);
    stdin.once('end', finish);
    stdin.once('error', finish);
  });
}

/**
 * Parse `--segments`, read stdin JSON, and render the line.
 *
 * @param {{ segments?: string | null, stdin?: any, cwd?: string, homeDir?: string, timeoutMs?: number }} [opts]
 * @returns {Promise<{ ok: true, line: string } | { ok: false, error: string, unknown: string[] }>}
 */
export async function renderStatuslineFromStdin(opts = {}) {
  const norm = normalizeSegments(opts.segments || 'model,context,git-branch,cwd');
  if (!norm.ok) return { ok: false, error: 'Unknown or empty `--segments` list.', unknown: norm.unknown };
  const raw = await readStatuslineStdin(opts.stdin, opts.timeoutMs);
  let data = {};
  if (raw.trim()) {
    try {
      data = JSON.parse(raw);
    } catch {
      data = {};
    }
  }
  return { ok: true, line: renderStatusline(data, norm.segments, opts) };
}
