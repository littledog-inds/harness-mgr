// Paths whose missing symlink targets Doctor can back up and restore.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { excludedBackupPathReason } from '../backup-path-rules.js';
import { isPathInsideDir } from '../fs-safe.js';
import { isRemoteOrWslUncPath } from '../ecosystem/shared.js';
import { resolveGitExecutableOutsideRepo } from '../project-audit/git.js';

export const stripExtendedLocalDrivePrefix = (p) =>
  typeof p === 'string' && /^[\\/]{2}\?[\\/][A-Za-z]:[\\/]/.test(p) ? p.slice(4) : p;

export const ROOT_INSTRUCTIONS = ['AGENTS.md', 'GEMINI.md', 'CLAUDE.md'];

const LINK_DIRS = [
  '.claude/rules', '.agents/skills', '.claude/skills', '.codex/skills', '.cursor/skills',
  '.gemini/skills', '.gemini/antigravity/skills', '.opencode/skills', '.config/opencode/skills',
  '.hermes/skills', 'AppData/Local/hermes/skills',
];

export const DANGLING_BACKUP_ACTION = 'doctor-fix-dangling-symlink';

export function instructionLinkRoot(file, roots, { nestedProjects = false } = {}) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || file !== path.resolve(file) || isRemoteOrWslUncPath(file)) return null;
  return roots.find((root) => {
    if (!isPathInsideDir(file, root)) return false;
    const rel = path.relative(root, file).split(path.sep).join('/');
    if (ROOT_INSTRUCTIONS.includes(nestedProjects ? path.basename(file) : rel)) return true;
    return LINK_DIRS.some((dir) => rel.startsWith(dir + '/') || (nestedProjects && rel.includes('/' + dir + '/')));
  });
}

// The backup manifest stores link targets as JSON strings. POSIX accepts arbitrary bytes.
export function readUtf8LinkTarget(file) {
  const bytes = fs.readlinkSync(file, { encoding: 'buffer' });
  const text = bytes.toString('utf8');
  return Buffer.from(text, 'utf8').equals(bytes) ? text : null;
}

// Refuse an indirect symlink even if it currently points inside the root. At restore
// time the same lexical path could point elsewhere. Only leading .. components are safe.
export function safeDanglingTarget(link, raw, roots) {
  if (typeof raw !== 'string' || !raw || isRemoteOrWslUncPath(raw) || /[\0\r\n]/.test(raw)) return false;
  const normalizedRaw = process.platform === 'win32' ? stripExtendedLocalDrivePrefix(raw) : raw;
  const segments = normalizedRaw.split(process.platform === 'win32' ? /[\\/]+/ : '/');
  const firstName = segments.findIndex((part) => part && part !== '..' && part !== '.');
  if (firstName >= 0 && segments.slice(firstName).includes('..')) return false;
  const target = path.resolve(path.dirname(link), normalizedRaw);
  const root = roots.find((dir) => isPathInsideDir(target, dir));
  if (!root || target === root || target === link || excludedBackupPathReason(link, { roots }) || excludedBackupPathReason(target, { roots })) return false;
  let cur = root;
  try {
    if (!fs.lstatSync(root).isDirectory()) return false;
    for (const part of path.relative(root, target).split(path.sep)) {
      cur = path.join(cur, part);
      const st = fs.lstatSync(cur);
      if (!st.isDirectory()) return false;
    }
  } catch (err) {
    return err.code === 'ENOENT';
  }
  return false;
}

const GIT_REPO_OVERRIDE_VARS = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_PREFIX',
]);

function buildCleanGitEnv() {
  /** @type {Record<string, string | undefined>} */
  const clean = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!GIT_REPO_OVERRIDE_VARS.has(k.toUpperCase())) clean[k] = v;
  }
  return clean;
}

/**
 * Return `true` when `file` lives inside a Git repository and is tracked in the Git index
 * (or when Git cannot conclusively confirm the path is untracked — fail closed).
 * Tier 1 `safe-auto` rules must never delete git-tracked files or symlinks (#923).
 *
 * @param {string} file
 * @param {string} root
 * @param {{ spawnGit?: typeof spawnSync }} [opts]
 * @returns {boolean}
 */
export function isGitTrackedInstructionPath(file, root, opts = {}) {
  if (typeof file !== 'string' || !file || typeof root !== 'string' || !root) return false;
  let gitRoot = null;
  let reachedFsRoot = false;
  let cur = path.dirname(path.resolve(file));
  for (let i = 0; i < 256; i++) {
    if (fs.lstatSync(path.join(cur, '.git'), { throwIfNoEntry: false })) {
      gitRoot = cur;
      break;
    }
    const parent = path.dirname(cur);
    if (parent === cur) {
      reachedFsRoot = true;
      break;
    }
    cur = parent;
  }
  // Fail closed if the directory walk did not reach filesystem root without finding `.git`.
  if (!gitRoot) return !reachedFsRoot;
  const rel = path.relative(gitRoot, path.resolve(file));
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false;
  const runGit = typeof opts.spawnGit === 'function' ? opts.spawnGit : spawnSync;
  const gitBin = typeof opts.spawnGit === 'function' ? 'git' : resolveGitExecutableOutsideRepo(gitRoot, root);
  if (!gitBin) return true;
  const res = runGit(
    gitBin,
    ['-C', gitRoot, '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '--no-optional-locks', 'ls-files', '--error-unmatch', '--', rel.split(path.sep).join('/')],
    {
      stdio: 'ignore',
      shell: false,
      windowsHide: true,
      timeout: 5000,
      env: buildCleanGitEnv(),
    }
  );
  // Fail closed inside a Git repo: ONLY an explicit exit-1 (untracked) with no spawn error/signal proves untracked.
  if (!res || res.error || res.signal) return true;
  return res.status !== 1;
}

export function fixableInstructionLink(file, { cwd = null, homeDir = null } = {}) {
  const roots = [cwd, homeDir].filter(Boolean).map((r) => path.resolve(r));
  const root = instructionLinkRoot(file, roots);
  if (!root) return false;
  if (isGitTrackedInstructionPath(file, root)) return false;
  let dir = root;
  try {
    if (!fs.lstatSync(dir).isDirectory()) return false;
    for (const part of path.relative(root, path.dirname(file)).split(path.sep)) {
      dir = path.join(dir, part);
      if (!fs.lstatSync(dir).isDirectory()) return false;
    }
    return safeDanglingTarget(file, readUtf8LinkTarget(file), roots);
  } catch {
    return false;
  }
}

// A child working directory pins the parent for a relative create without
// changing the working directory of the CLI or any other pending operation.
const createRelativeLink = `
  const fs = require('node:fs');
  const path = require('node:path');
  const [physical, dev, ino, name, raw, type] = process.argv.slice(1);
  const here = fs.statSync('.', { bigint: true });
  if (String(here.dev) !== dev || String(here.ino) !== ino ||
      path.relative(physical, fs.realpathSync.native('.')) !== '') process.exit(1);
  fs.symlinkSync(raw, name, type || undefined);
`;

/**
 * @feature backup-store
 * @boundary Recreates a verified link by basename in a child process whose working directory matches the checked parent.
 */
export function createCheckedInstructionLink(file, raw, root, type) {
  const parent = path.dirname(file);
  const physical = path.join(fs.realpathSync.native(path.dirname(root)), path.basename(root), path.relative(root, parent));
  const stat = fs.lstatSync(parent, { bigint: true });
  if (!stat.isDirectory() || !stat.ino || !isPathInsideDir(file, root)) return false;
  const result = spawnSync(process.execPath, ['--input-type=commonjs', '-e', createRelativeLink, '--',
    physical, String(stat.dev), String(stat.ino), path.basename(file), raw, type || ''], {
    cwd: parent, env: {}, timeout: 10000, windowsHide: true, stdio: 'ignore',
  });
  return result.status === 0;
}
