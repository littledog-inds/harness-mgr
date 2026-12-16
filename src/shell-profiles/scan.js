// Discovery and bounded reads of shell startup profiles (POSIX, fish, Windows PowerShell).
// Only the fixed set of well-known profile paths is ever read; callers cannot point this at an arbitrary file.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { decodeBackupTextBuffer } from '../backup-catalog-helpers.js';
import { parseShellProfile } from './mask.js';

export const MAX_PROFILE_BYTES = 2 * 1024 * 1024;

const POSIX_SPECS = [
  { id: 'profile', shell: 'sh', rel: ['.profile'] },
  { id: 'bashrc', shell: 'bash', rel: ['.bashrc'] },
  { id: 'bash_profile', shell: 'bash', rel: ['.bash_profile'] },
  { id: 'zshrc', shell: 'zsh', rel: ['.zshrc'] },
  { id: 'zprofile', shell: 'zsh', rel: ['.zprofile'] },
  { id: 'zshenv', shell: 'zsh', rel: ['.zshenv'] },
  { id: 'fish', shell: 'fish', rel: ['.config', 'fish', 'config.fish'] },
];

const PWSH_FILE = 'Microsoft.PowerShell_profile.ps1';
const WINDOWS_SPECS = [
  { id: 'pwsh', shell: 'pwsh', rel: ['Documents', 'PowerShell', PWSH_FILE] },
  { id: 'windows-powershell', shell: 'powershell', rel: ['Documents', 'WindowsPowerShell', PWSH_FILE] },
];

/**
 * Shell profile locations for a platform. Pure: nothing is read from disk.
 *
 * @param {{ home?: string, platform?: string, documentsDir?: string, oneDriveDir?: string, xdgConfigHome?: string }} [opts]
 * @returns {{ id: string, name: string, shell: string, path: string }[]}
 */
export function listShellProfileLocations(opts = {}) {
  const platform = opts.platform || process.platform;
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const home = pathMod.resolve(opts.home || os.homedir());
  const out = [];
  if (platform === 'win32') {
    const win = path.win32;
    const docRoots = [];
    const addDocs = (dir) => {
      if (typeof dir === 'string' && dir.trim() && !docRoots.includes(dir)) docRoots.push(dir);
    };
    addDocs(opts.documentsDir || win.join(home, 'Documents'));
    if (opts.oneDriveDir) addDocs(win.join(opts.oneDriveDir, 'Documents'));
    for (const spec of WINDOWS_SPECS) {
      docRoots.forEach((docs, i) => {
        const p = win.join(docs, ...spec.rel.slice(1));
        const label = spec.rel.join('/');
        out.push({
          id: i === 0 ? spec.id : `${spec.id}-onedrive`,
          name: i === 0 ? label : `OneDrive/${label}`,
          shell: spec.shell,
          path: p,
        });
      });
    }
    return out;
  }
  const xdg = typeof opts.xdgConfigHome === 'string' && pathMod.isAbsolute(opts.xdgConfigHome) ? opts.xdgConfigHome : null;
  for (const spec of POSIX_SPECS) {
    const base = spec.id === 'fish' && xdg ? pathMod.join(xdg, 'fish', 'config.fish') : pathMod.join(home, ...spec.rel);
    out.push({ id: spec.id, name: spec.rel.join('/'), shell: spec.shell, path: base });
  }
  return out;
}

/** Collapse the home directory to `~` for display. */
export function displayShellPath(p, home = os.homedir(), platform = process.platform) {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const norm = String(p);
  const h = pathMod.resolve(home);
  if (norm === h) return '~';
  return norm.startsWith(h + pathMod.sep) ? `~/${norm.slice(h.length + 1).replace(/\\/g, '/')}` : norm;
}

/**
 * Read one profile through a single file descriptor (symlinked dotfiles are followed on purpose: the
 * viewer shows what the shell loads). Only regular files are returned, capped at `maxBytes`.
 *
 * @param {string} filePath
 * @param {{ maxBytes?: number }} [opts]
 * @returns {{ ok: boolean, buffer?: Buffer, size?: number, mtimeMs?: number, truncated?: boolean, code?: string, error?: string }}
 */
export function readShellProfileBytes(filePath, { maxBytes = MAX_PROFILE_BYTES } = {}) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, code: 'ENOTFILE', error: 'ENOTFILE' };
    const len = Math.min(st.size, maxBytes);
    const buffer = Buffer.allocUnsafe(len);
    let off = 0;
    while (off < len) {
      const n = fs.readSync(fd, buffer, off, len - off, off);
      if (n <= 0) break;
      off += n;
    }
    return { ok: true, buffer: buffer.subarray(0, off), size: st.size, mtimeMs: st.mtimeMs, truncated: st.size > maxBytes };
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : 'EIO';
    return { ok: false, code, error: code === 'ENOENT' ? 'not found' : code };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {} // The descriptor is read-only. Keep the read result if close fails.
    }
  }
}

export function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * Discover profiles and summarise each one (existence, size, mtime, PATH additions, AI env names).
 * Values are never included; drift is added separately by `attachShellProfileDrift`.
 *
 * @param {Parameters<typeof listShellProfileLocations>[0] & { env?: Record<string, string | undefined> }} [opts]
 */
export function scanShellProfiles(opts = {}) {
  const env = opts.env || process.env;
  const platform = opts.platform || process.platform;
  const home = (platform === 'win32' ? path.win32 : path.posix).resolve(opts.home || os.homedir());
  const locations = listShellProfileLocations({
    ...opts,
    home,
    oneDriveDir: opts.oneDriveDir ?? env.OneDrive,
    xdgConfigHome: opts.xdgConfigHome ?? env.XDG_CONFIG_HOME,
  });
  const profiles = [];
  for (const loc of locations) {
    // The read never depends on a prior stat: the lstat below only labels symlinks and hides absent OneDrive variants.
    const read = readShellProfileBytes(loc.path);
    let lst = null;
    try {
      lst = fs.lstatSync(loc.path);
    } catch {} // Profile contents come from the read above. Missing stat metadata only affects how the profile is listed.
    if (loc.id.endsWith('-onedrive') && !lst) continue;
    const base = {
      id: loc.id,
      name: loc.name,
      shell: loc.shell,
      platform,
      path: loc.path,
      displayPath: displayShellPath(loc.path, home, platform),
      exists: false,
      isSymlink: Boolean(lst?.isSymbolicLink()),
      size: 0,
      modified: null,
      readable: false,
      truncated: false,
      pathAdditions: [],
      aiEnvNames: [],
      maskedAssignments: 0,
      error: null,
    };
    if (read.ok) {
      base.exists = true;
      base.readable = true;
      base.size = read.size;
      base.modified = new Date(read.mtimeMs).toISOString();
      base.truncated = read.truncated;
      const parsed = parseShellProfile(
        decodeBackupTextBuffer(read.buffer, loc.path, 'shell-profile', { partial: Boolean(read.truncated) }).text
      );
      base.pathAdditions = parsed.pathAdditions;
      base.aiEnvNames = parsed.aiEnvNames;
      base.maskedAssignments = parsed.maskedAssignments;
    } else if (read.code === 'ENOENT') {
      if (lst) base.error = 'dangling symlink';
    } else {
      base.exists = true;
      base.error = read.error;
    }
    profiles.push(base);
  }
  return profiles;
}

/**
 * Resolve a user selector (`zshrc`, `.zshrc`, `~/.zshrc`, `config.fish`, an absolute path) to one of the
 * discovered profiles. Arbitrary paths that are not a known profile are rejected.
 *
 * @template {{ id: string, name: string, path: string }} P
 * @param {P[]} profiles
 * @param {string} selector
 * @param {{ home?: string, platform?: string }} [opts]
 * @returns {{ ok: boolean, profile?: P, code?: string, error?: string, matches?: string[] }}
 */
export function resolveShellProfile(profiles, selector, opts = {}) {
  const raw = typeof selector === 'string' ? selector.trim() : '';
  if (!raw || raw.includes('\0')) return { ok: false, code: 'EINVAL', error: 'Shell profile name or path cannot be empty' };
  const win = (opts.platform || process.platform) === 'win32';
  const pathMod = win ? path.win32 : path.posix;
  const norm = (s) => (win ? String(s).replace(/\//g, '\\').toLowerCase() : String(s));
  const home = opts.home || os.homedir();
  const expanded = raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\') ? pathMod.join(home, raw.slice(1)) : raw;
  const wanted = norm(expanded);
  const lowered = raw.toLowerCase();
  const strip = (s) => s.toLowerCase().replace(/^\./, '');
  const tiers = [
    (p) => norm(p.path) === wanted,
    (p) => p.id === lowered || p.name.toLowerCase() === lowered,
    (p) => strip(p.name) === strip(raw) || strip(pathMod.basename(p.path)) === strip(raw),
  ];
  for (const match of tiers) {
    const hits = profiles.filter(match);
    if (hits.length === 1) return { ok: true, profile: hits[0] };
    if (hits.length > 1) {
      return {
        ok: false,
        code: 'EAMBIGUOUS',
        error: `"${raw}" matches ${hits.length} shell profiles; use the full path`,
        matches: hits.map((p) => p.name),
      };
    }
  }
  return {
    ok: false,
    code: 'ENOENT',
    error: `No detected shell profile matches "${raw}"`,
    matches: profiles.map((p) => p.name),
  };
}
