// Doctor submodule: POSIX shell profile PATH extraction (read-only, no shell execution)

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readTextFileBoundedSafe } from './helpers.js';

const SOURCES_PROFILE_RE = /^\s*(?:[^#\n]*[\s;&|])?(?:\.|source)\s+["']?(?:~|\$HOME|\$\{HOME\})\/\.profile\b/m;
const HM_MARKER_RE = /^# (?:Added by harness-mgr \(hm\)|harness-mgr)$/;
const PATH_ASSIGN_RE = /^(export\s+)?PATH=(.+)$/;
const WORD_STOP_CHARS = new Set([' ', '\t', ';', '#', '&', '|', ')']);
const NEXT_EXPORT_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const TOOLCHAIN_ENV_SOURCE_RE =
  /^(?:\.|source)\s+["']?(?:~|\$HOME|\$\{HOME\})\/(\.cargo|\.local\/bin)\/env(?:\.fish)?["']?(?:\s|$)/;
const TOOLCHAIN_CARGO_HOME_ENV_RE =
  /^(?:\.|source)\s+["']?(?:\$CARGO_HOME|\$\{CARGO_HOME\})\/env(?:\.fish)?["']?(?:\s|$)/;
const FISH_TOOLCHAIN_ADD_PATH_RE =
  /^fish_add_path\s+(?:-[A-Za-z]+\s+)*["']?(?:~|\$HOME|\$\{HOME\})(\/[A-Za-z0-9._/-]+)["']?$/;

function joinHomeSubdirSafe(home, subdir) {
  if (typeof subdir !== 'string' || !subdir.startsWith('/') || subdir.includes('\0')) return null;
  if (subdir.split('/').includes('..')) return null;
  return path.posix.join(home, subdir);
}

function recordToolchainProfileLine(line, home, env, outDirs) {
  const envSrc = TOOLCHAIN_ENV_SOURCE_RE.exec(line);
  if (envSrc) {
    outDirs.push(envSrc[1] === '.cargo' ? path.posix.join(home, '.cargo', 'bin') : path.posix.join(home, '.local', 'bin'));
    return;
  }
  if (TOOLCHAIN_CARGO_HOME_ENV_RE.test(line) && typeof env?.CARGO_HOME === 'string') {
    const cargoHome = env.CARGO_HOME.trim();
    if (cargoHome && !cargoHome.includes('\0') && path.posix.isAbsolute(cargoHome) && !cargoHome.startsWith('//')) {
      outDirs.push(path.posix.join(cargoHome, 'bin'));
    }
  }
}

function skipBalanced(str, start, openCh, closeCh) {
  let depth = 1;
  let j = start;
  while (j < str.length && depth > 0) {
    if (str[j] === '\\' && j + 1 < str.length) {
      j += 2;
      continue;
    }
    if (str[j] === openCh) depth++;
    else if (str[j] === closeCh) depth--;
    j++;
  }
  return depth === 0 ? j : -1;
}

function consumeDollarExpansion(rhs, i, state, flushSegment, homeBase) {
  const next = rhs[i + 1];
  if (next === '{') {
    const end = skipBalanced(rhs, i + 2, '{', '}');
    if (end < 0) return -1;
    const expr = rhs.slice(i + 2, end - 1);
    if (expr === 'HOME') {
      if (homeBase) {
        state.current += homeBase;
        state.hasContent = true;
      } else {
        state.segmentInvalid = true;
        state.hasUnknownExpansion = true;
      }
      state.atSegmentStart = false;
    } else if (expr === 'PATH' || /^PATH[:\-+=?]/.test(expr)) {
      if (state.hasContent && !state.segmentInvalid && (expr.startsWith('PATH:+:') || expr.startsWith('PATH:+":'))) {
        flushSegment();
      }
      state.referencesPath = true;
      const endsWithColon = expr.endsWith(':') || expr.endsWith(':"');
      state.segmentInvalid = !endsWithColon;
      state.atSegmentStart = endsWithColon;
    } else {
      state.segmentInvalid = true;
      state.hasUnknownExpansion = true;
      state.atSegmentStart = false;
    }
    return end;
  }
  if (next === '(') {
    const end = skipBalanced(rhs, i + 2, '(', ')');
    if (end < 0) return -1;
    state.segmentInvalid = true;
    state.hasUnknownExpansion = true;
    state.atSegmentStart = false;
    return end;
  }
  if (next && /[A-Za-z_]/.test(next)) {
    let j = i + 2;
    while (j < rhs.length && /[A-Za-z0-9_]/.test(rhs[j])) j++;
    const varName = rhs.slice(i + 1, j);
    if (varName === 'HOME') {
      if (homeBase) {
        state.current += homeBase;
        state.hasContent = true;
      } else {
        state.segmentInvalid = true;
        state.hasUnknownExpansion = true;
      }
    } else if (varName === 'PATH') {
      state.referencesPath = true;
      state.segmentInvalid = true;
    } else {
      state.segmentInvalid = true;
      state.hasUnknownExpansion = true;
    }
    state.atSegmentStart = false;
    return j;
  }
  state.current += '$';
  state.hasContent = true;
  state.atSegmentStart = false;
  return i + 1;
}

function consumeDoubleQuoted(rhs, start, state, flushSegment, homeBase) {
  let i = start;
  while (i < rhs.length) {
    const dc = rhs[i];
    if (dc === '"') return i + 1;
    if (dc === '\\' && i + 1 < rhs.length) {
      const esc = rhs[i + 1];
      if (esc === '"' || esc === '\\' || esc === '$' || esc === '`') {
        state.current += esc;
        state.hasContent = true;
        state.atSegmentStart = false;
        i += 2;
        continue;
      }
    }
    if (dc === ':') {
      flushSegment();
      i++;
      continue;
    }
    if (dc === '$') {
      const nextIdx = consumeDollarExpansion(rhs, i, state, flushSegment, homeBase);
      if (nextIdx < 0) return -1;
      i = nextIdx;
      continue;
    }
    if (dc === '`') {
      const closeTick = rhs.indexOf('`', i + 1);
      if (closeTick === -1) return -1;
      state.segmentInvalid = true;
      state.hasUnknownExpansion = true;
      state.atSegmentStart = false;
      i = closeTick + 1;
      continue;
    }
    state.current += dc;
    state.hasContent = true;
    state.atSegmentStart = false;
    i++;
  }
  return -1;
}

/**
 * Parse the RHS of a POSIX `[export ]PATH=<rhs>` assignment without executing shell code.
 * Handles unquoted, single-quoted, double-quoted, mixed quoting, `$HOME`/`${HOME}`/`~`,
 * `$PATH`/`${PATH}`/`${PATH:+...}`, and colon-separated entries.
 * Returns null on unterminated quotes, or `{ ignored: true, ... }` for command-prefix assignments
 * like `PATH=/foo:$PATH some-cmd` that do not persist into the shell environment.
 *
 * @param {string} rhs
 * @param {string} expandedHome
 * @param {{ exported?: boolean }} [opts]
 * @returns {{ entries: string[], referencesPath: boolean, hasUnknownExpansion: boolean, ignored?: boolean } | null}
 */
export function parsePosixPathAssignment(rhs, expandedHome, opts = {}) {
  const entries = [];
  const state = {
    current: '',
    hasContent: false,
    segmentInvalid: false,
    referencesPath: false,
    hasUnknownExpansion: false,
    atSegmentStart: true,
  };
  const homeBase = expandedHome ? expandedHome.replace(/\/+$/, '') || '/' : '';

  const flushSegment = () => {
    if (state.hasContent && !state.segmentInvalid && state.current) entries.push(state.current);
    state.current = '';
    state.hasContent = false;
    state.segmentInvalid = false;
    state.atSegmentStart = true;
  };

  let i = 0;
  while (i < rhs.length) {
    const ch = rhs[i];
    if (WORD_STOP_CHARS.has(ch)) break;
    if (ch === ':') {
      flushSegment();
      i++;
      continue;
    }
    if (ch === "'") {
      const close = rhs.indexOf("'", i + 1);
      if (close === -1) return null;
      const parts = rhs.slice(i + 1, close).split(':');
      for (let p = 0; p < parts.length; p++) {
        if (p > 0) flushSegment();
        if (parts[p].length > 0) {
          state.current += parts[p];
          state.hasContent = true;
          state.atSegmentStart = false;
        }
      }
      i = close + 1;
      continue;
    }
    if (ch === '"') {
      const nextIdx = consumeDoubleQuoted(rhs, i + 1, state, flushSegment, homeBase);
      if (nextIdx < 0) return null;
      i = nextIdx;
      continue;
    }
    if (ch === '\\' && i + 1 < rhs.length) {
      state.current += rhs[i + 1];
      state.hasContent = true;
      state.atSegmentStart = false;
      i += 2;
      continue;
    }
    if (ch === '$') {
      const nextIdx = consumeDollarExpansion(rhs, i, state, flushSegment, homeBase);
      if (nextIdx < 0) return null;
      i = nextIdx;
      continue;
    }
    if (ch === '`') {
      const closeTick = rhs.indexOf('`', i + 1);
      if (closeTick === -1) return null;
      state.segmentInvalid = true;
      state.hasUnknownExpansion = true;
      state.atSegmentStart = false;
      i = closeTick + 1;
      continue;
    }
    if (ch === '~' && state.atSegmentStart) {
      const nxt = rhs[i + 1];
      if (!nxt || nxt === '/' || nxt === ':' || WORD_STOP_CHARS.has(nxt)) {
        if (homeBase) {
          state.current += homeBase;
          state.hasContent = true;
        } else {
          state.segmentInvalid = true;
          state.hasUnknownExpansion = true;
        }
        state.atSegmentStart = false;
        i++;
        continue;
      }
    }
    state.current += ch;
    state.hasContent = true;
    state.atSegmentStart = false;
    i++;
  }
  flushSegment();
  while (i < rhs.length && (rhs[i] === ' ' || rhs[i] === '\t')) i++;
  if (i < rhs.length) {
    const rest = rhs.slice(i);
    const validTerminator =
      rest[0] === '#' ||
      rest[0] === ';' ||
      rest[0] === ')' ||
      rest.startsWith('&&') ||
      rest.startsWith('||') ||
      (Boolean(opts.exported) && NEXT_EXPORT_ASSIGN_RE.test(rest));
    if (!validTerminator) {
      return { entries: [], referencesPath: false, hasUnknownExpansion: false, ignored: true };
    }
  }
  return { entries, referencesPath: state.referencesPath, hasUnknownExpansion: state.hasUnknownExpansion };
}

/**
 * Return true only when `(dirUid, dirGid)` represents a genuine Linux/WSL User Private Group (UPG)
 * for the current user — never shared primary groups like macOS `staff` (gid 20) or Linux `users` (gid 100),
 * never missing `gid`, and never when `/etc/group` lists other members.
 *
 * @param {string} platform
 * @param {number | null} currentUid
 * @param {number | null} currentGid
 * @param {number} dirUid
 * @param {number | undefined} dirGid
 * @param {{ etcGroupText?: string | null, username?: string | null, allowHostEtcGroup?: boolean }} [opts]
 * @returns {boolean}
 */
export function isLinuxUserPrivateGroup(platform, currentUid, currentGid, dirUid, dirGid, opts = {}) {
  if (platform !== 'linux') return false;
  if (!Number.isInteger(currentUid) || /** @type {number} */ (currentUid) <= 0) return false;
  if (!Number.isInteger(dirUid) || dirUid !== currentUid) return false;
  if (!Number.isInteger(dirGid) || /** @type {number} */ (dirGid) <= 0) return false;
  if (Number.isInteger(currentGid) && dirGid !== currentGid) return false;

  let groupText = typeof opts.etcGroupText === 'string' ? opts.etcGroupText : null;
  if (groupText === null && opts.allowHostEtcGroup && process.platform === 'linux') {
    groupText = readTextFileBoundedSafe('/etc/group');
  }
  if (groupText !== null) {
    let username = typeof opts.username === 'string' && opts.username ? opts.username : null;
    if (!username && opts.allowHostEtcGroup) {
      try {
        username = os.userInfo().username || null;
      } catch {
        username = null;
      }
    }
    const targetGid = String(dirGid);
    for (const rawLine of groupText.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const parts = line.split(':');
      if (parts.length < 4 || parts[2] !== targetGid) continue;
      const groupName = parts[0];
      const members = parts[3]
        .split(',')
        .map((m) => m.trim())
        .filter(Boolean);
      if (members.some((m) => !username || m !== username)) return false;
      return Boolean(username) && groupName === username;
    }
    return dirGid === currentUid && /** @type {number} */ (currentUid) >= 1000;
  }

  return dirGid === currentUid;
}

/**
 * Read literal PATH settings from active POSIX (or fish) shell profiles without executing them.
 * Recognizes both hm-managed exports and existing user/installer PATH entries.
 *
 * @param {string | null} home
 * @param {string | undefined} shell
 * @param {string | null} [expandedHome]
 * @param {Record<string, string | undefined> | null} [env]
 * @returns {{ managed: string[], other: string[], toolchainDirs: string[], complete: boolean }}
 */
export function readShellPathSettings(home, shell, expandedHome = home, env = null) {
  const saved = { managed: [], other: [], toolchainDirs: [], complete: false };
  if (!home) return saved;
  const homeForExpansion = expandedHome || home;
  const name = path.basename(shell || '').toLowerCase();
  if (name === 'fish') {
    // fish_add_path skips entries already present, so only hm's own conf.d files matter for managed fixes.
    for (const conf of ['harness-mgr.fish', 'harness-manager.fish']) {
      const text = readTextFileBoundedSafe(path.join(home, '.config', 'fish', 'conf.d', conf));
      for (const line of (text || '').split(/\r?\n/)) {
        const added = /^fish_add_path '((?:[^'\\]|\\[\\'])+)'$/.exec(line);
        if (added) saved.managed.push(added[1].replace(/\\([\\'])/g, '$1'));
      }
    }
    for (const rel of [['conf.d', 'rustup.fish'], ['conf.d', 'uv.fish'], ['config.fish']]) {
      const text = readTextFileBoundedSafe(path.join(home, '.config', 'fish', ...rel));
      for (const rawLine of (text || '').split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        recordToolchainProfileLine(line, homeForExpansion, env, saved.toolchainDirs);
        const fishAdd = FISH_TOOLCHAIN_ADD_PATH_RE.exec(line);
        if (fishAdd) {
          const resolved = joinHomeSubdirSafe(homeForExpansion, fishAdd[1]);
          if (resolved) saved.toolchainDirs.push(resolved);
        }
      }
    }
    return saved;
  }
  const profilesByShell = { bash: ['.bashrc'], zsh: ['.zprofile', '.zshrc'], sh: ['.profile'], dash: ['.profile'] };
  const profiles = Object.hasOwn(profilesByShell, name) ? [...profilesByShell[name]] : [];
  if (!name) profiles.push('.profile', '.bashrc', '.zprofile', '.zshrc');
  else if (!Object.hasOwn(profilesByShell, name)) profiles.push('.profile');
  if (name === 'bash') {
    // A Bash login shell reads only the first of these; ~/.profile is active when
    // neither exists or when the one that exists sources it.
    const login = ['.bash_profile', '.bash_login'].find((file) => fs.existsSync(path.join(home, file)));
    const loginText = login ? readTextFileBoundedSafe(path.join(home, login)) || '' : null;
    if (login) profiles.unshift(login);
    if (loginText === null || SOURCES_PROFILE_RE.test(loginText)) profiles.unshift('.profile');
  }
  for (const profile of profiles) {
    const text = readTextFileBoundedSafe(path.join(home, profile));
    if (!text) continue;
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      recordToolchainProfileLine(trimmed, homeForExpansion, env, saved.toolchainDirs);
      const assign = PATH_ASSIGN_RE.exec(trimmed);
      if (!assign) {
        // Sourced scripts, shell initializers and zsh's tied path array can change a literal PATH.
        // Keep the known entries for positive matches, but stop inferring absence.
        if (/(?:^|[\s;&|])(?:source|\.|eval)(?:\s|$)/.test(trimmed) ||
            /\b(?:path|PATH)\+?=/.test(trimmed) || /^typeset\b.*\b(?:path|PATH)\b/.test(trimmed)) {
          saved.complete = false;
        }
        continue;
      }
      const marked = HM_MARKER_RE.test(lines[i - 1]?.trim() || '');
      const parsed = parsePosixPathAssignment(assign[2], homeForExpansion, { exported: Boolean(assign[1]) });
      if (!parsed) {
        saved.complete = false;
        continue;
      }
      if (parsed.ignored) continue;
      if (parsed.referencesPath) {
        // hm's literal append preserves a known PATH. Keep other inherited-only warnings after one fix.
        if (!marked || parsed.hasUnknownExpansion || !trimmed.startsWith('export PATH="$PATH":')) saved.complete = false;
        (marked ? saved.managed : saved.other).push(...parsed.entries);
        continue;
      }
      saved.complete = false;
      saved.managed = [];
      saved.other = [];
      if (!parsed.hasUnknownExpansion) {
        if (marked) {
          saved.managed = [...parsed.entries];
          saved.complete = true;
        } else {
          saved.other = [...parsed.entries];
        }
      }
    }
  }
  return saved;
}
