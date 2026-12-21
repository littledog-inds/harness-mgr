import path from 'node:path';
import {
  writeFileAtomic,
  lstatSafe,
} from '../fs-safe.js';
import { captureSubprocessSync } from '../subprocess.js';
import { isRemoteOrWslUncPath } from '../ecosystem/shared.js';
import { resolveGitExecutableOutsideRepo } from '../project-audit/git.js';
import {
  exactPathKey,
  resolvePhysicalPath,
} from './paths.js';
import { resolveDotfilesEnv } from './state.js';
import { readSafeTextFile } from './fs-inspect.js';

const PROTECT_BEGIN = '# >>> hm dotfiles protect >>>';
const PROTECT_END = '# <<< hm dotfiles protect <<<';
const PROTECT_HOOK_MARKER = '# hm-dotfiles-protect-hook';
const PROTECT_GITIGNORE_BLOCK = [
  PROTECT_BEGIN,
  '# Managed by `hm dotfiles protect`: keep credentials and machine state out of this repository.',
  '.env',
  '.env.*',
  '*.pem',
  '*.key',
  '*.p12',
  '*.pfx',
  '*.jks',
  '*.keystore',
  '*.kdbx',
  '*.gpg',
  '*.asc',
  '*.ppk',
  '.netrc',
  '.npmrc',
  '.pypirc',
  '.ssh/',
  '.gnupg/',
  'id_rsa*',
  'id_ed25519*',
  'id_ecdsa*',
  'auth.json',
  '.credentials.json',
  '*credentials*',
  '*oauth*',
  '*secret*',
  '*token*',
  '*.sqlite',
  '*.sqlite3',
  '*.db',
  '*.db-wal',
  '*.db-shm',
  '*.log',
  '*.jsonl',
  'sessions/',
  'history/',
  'transcripts/',
  PROTECT_END,
].join('\n');
const PROTECT_HOOK_SCRIPT = [
  '#!/bin/sh',
  `${PROTECT_HOOK_MARKER}: written by \`hm dotfiles protect --hook\`.`,
  '# Blocks a commit while the dotfiles source tree holds plaintext secrets.',
  'top=$(git rev-parse --show-toplevel) || exit 1',
  'if ! command -v hm >/dev/null 2>&1; then',
  '  echo "hm dotfiles protect: hm is not on PATH, so the secret check cannot run. Commit blocked." >&2',
  '  echo "Install harness-mgr, or skip the check once with: git commit --no-verify" >&2',
  '  exit 1',
  'fi',
  'exec hm dotfiles status --source "$top" --fail-on-secrets',
  '',
].join('\n');

/**
 * Insert or replace the managed `hm dotfiles protect` block in `.gitignore` text.
 *
 * @param {string} current
 * @returns {string}
 */
function upsertProtectBlock(current) {
  const begin = current.indexOf(PROTECT_BEGIN);
  const end = begin === -1 ? -1 : current.indexOf(PROTECT_END, begin);
  if (begin !== -1 && end !== -1) {
    return current.slice(0, begin) + PROTECT_GITIGNORE_BLOCK + current.slice(end + PROTECT_END.length);
  }
  const sep = !current ? '' : current.endsWith('\n') ? '\n' : '\n\n';
  return `${current}${sep}${PROTECT_GITIGNORE_BLOCK}\n`;
}

/**
 * @param {string} code
 * @param {string} error
 * @param {string} sourceDir
 * @param {boolean} dryRun
 */
function protectFailure(code, error, sourceDir, dryRun) {
  return { ok: false, code, error, sourceDir, dryRun, actions: [] };
}

/**
 * Write a protective `.gitignore` block (credentials, keys, databases, history) into the dotfiles source
 * repository and, with `hook`, a git pre-commit hook that runs `hm dotfiles status --fail-on-secrets`.
 * Never overwrites a pre-commit hook that `hm` did not write. Everything is checked before anything is written.
 *
 * @param {string} sourceDir
 * @param {{ dryRun?: boolean, hook?: boolean } & Record<string, any>} [opts]
 * @feature config-writes
 * @boundary Writes a managed .gitignore block and an optional .git/hooks/pre-commit file inside the dotfiles source repository.
 */
export function protectDotfilesSource(sourceDir, opts = {}) {
  const env = resolveDotfilesEnv(opts);
  const dryRun = Boolean(opts.dryRun);
  if (typeof sourceDir !== 'string' || !sourceDir.trim()) {
    return protectFailure('EINVAL', 'Dotfiles source directory is required.', '', dryRun);
  }
  if (isRemoteOrWslUncPath(sourceDir)) {
    return protectFailure('EACCES', 'Refused remote SMB or WSL UNC path as dotfiles source directory.', sourceDir, dryRun);
  }
  const absSource = path.resolve(sourceDir.trim());
  const rootLst = lstatSafe(absSource, env.fsOps);
  if (!rootLst) return protectFailure('ENOENT', `Dotfiles source directory does not exist: ${absSource}`, absSource, dryRun);
  if (rootLst.isSymbolicLink() || !rootLst.isDirectory()) {
    return protectFailure('ENOTDIR', `Dotfiles source path is not a real directory: ${absSource}`, absSource, dryRun);
  }

  /** @type {Array<{ kind: string, path: string, content: string, mode: number, action: string, expectedHash: string | null, mkdir?: string }>} */
  const plan = [];
  const giPath = path.join(absSource, '.gitignore');
  const giLst = lstatSafe(giPath, env.fsOps);
  let current = '';
  let gitignoreHash = null;
  if (giLst) {
    const read = readSafeTextFile(giPath, { fsOps: env.fsOps, allowSymlink: false });
    if (read.ok === false) {
      return protectFailure('EACCES', `Refused to update .gitignore (${read.reason}): ${giPath}`, absSource, dryRun);
    }
    current = read.text;
    gitignoreHash = read.sha256;
  }
  const nextGi = upsertProtectBlock(current);
  plan.push({ kind: 'gitignore', path: giPath, content: nextGi, mode: 0o600, expectedHash: gitignoreHash,
    action: nextGi === current ? 'unchanged' : giLst ? 'update' : 'create' });

  if (opts.hook) {
    const gitDir = path.join(absSource, '.git');
    const gitLst = lstatSafe(gitDir, env.fsOps);
    if (!gitLst || gitLst.isSymbolicLink() || !gitLst.isDirectory()) {
      return protectFailure('ENOGIT', `--hook needs a git repository with a .git directory at the source root: ${absSource}`, absSource, dryRun);
    }
    const hooksDir = path.join(gitDir, 'hooks');
    const hooksLst = lstatSafe(hooksDir, env.fsOps);
    if (hooksLst && (hooksLst.isSymbolicLink() || !hooksLst.isDirectory())) {
      return protectFailure('EACCES', `Refused to write a hook: ${hooksDir} is not a real directory.`, absSource, dryRun);
    }
    // Ask git where it runs hooks (`core.hooksPath` included). A hook anywhere else would never run, and a
    // git that cannot answer (missing, `safe.directory` refusal, bad config) fails closed.
    const gitBin = resolveGitExecutableOutsideRepo(absSource, absSource);
    if (!gitBin) {
      return protectFailure(
        'EGITCONFIG',
        `git executable could not be resolved safely outside ${absSource}; no hook was written.`,
        absSource,
        dryRun
      );
    }
    const gitHooks = captureSubprocessSync(
      gitBin,
      ['-C', absSource, '-c', 'core.fsmonitor=false', '--no-optional-locks', 'rev-parse', '--git-path', 'hooks'],
      {
        timeoutMs: 5000,
        ...(opts.gitEnv ? { env: opts.gitEnv } : {}),
      }
    );
    const gitHooksOut = gitHooks.ok ? gitHooks.stdout.trim() : '';
    if (!gitHooksOut) {
      return protectFailure(
        'EGITCONFIG',
        `git could not report the hooks directory of ${absSource}; no hook was written.`,
        absSource,
        dryRun
      );
    }
    const resolvedHooks = path.resolve(absSource, gitHooksOut);
    const physicalKey = (p) => {
      const key = exactPathKey(resolvePhysicalPath(p, env.fsOps) || path.resolve(p), env);
      return env.platform === 'win32' || env.platform === 'darwin' ? key.toLowerCase() : key;
    };
    if (physicalKey(resolvedHooks) !== physicalKey(hooksDir)) {
      return protectFailure(
        'EHOOKSPATH',
        `Git runs hooks from ${resolvedHooks} (core.hooksPath), so a hook in ${hooksDir} would never run. ` +
          'Add `hm dotfiles status --source <dir> --fail-on-secrets` to the pre-commit hook there yourself.',
        absSource,
        dryRun
      );
    }
    const hookPath = path.join(hooksDir, 'pre-commit');
    let hookAction = 'create';
    let hookHash = null;
    if (lstatSafe(hookPath, env.fsOps)) {
      const read = readSafeTextFile(hookPath, { fsOps: env.fsOps, allowSymlink: false });
      if (read.ok === false || !read.text.includes(PROTECT_HOOK_MARKER)) {
        return protectFailure(
          'EEXIST',
          `A pre-commit hook that hm did not write already exists: ${hookPath}. Add \`hm dotfiles status --source <dir> --fail-on-secrets\` to it yourself.`,
          absSource,
          dryRun
        );
      }
      hookAction = read.text === PROTECT_HOOK_SCRIPT ? 'unchanged' : 'update';
      hookHash = read.sha256;
    }
    plan.push({
      kind: 'pre-commit-hook',
      path: hookPath,
      content: PROTECT_HOOK_SCRIPT,
      mode: 0o700,
      action: hookAction,
      expectedHash: hookHash,
      ...(hooksLst ? {} : { mkdir: hooksDir }),
    });
  }

  const actions = [];
  for (const item of plan) {
    if (!dryRun && item.action !== 'unchanged') {
      if (item.mkdir) env.fsOps.mkdirSync(item.mkdir, { recursive: false, mode: 0o700 });
      try {
        writeFileAtomic(item.path, item.content, {
          mode: item.mode,
          tmpPrefix: '.dotfiles-protect',
          expectedHash: item.expectedHash,
          fsOps: env.fsOps,
          platform: env.platform,
        });
      } catch (err) {
        if (err?.code !== 'ECONFLICT') throw err;
        return { ...protectFailure('ECONFLICT', `File changed before commit: ${item.path}. Retry dotfiles protect.`, absSource, dryRun), actions };
      }
    }
    actions.push({ kind: item.kind, path: item.path, action: item.action });
  }
  return {
    ok: true,
    dryRun,
    sourceDir: absSource,
    actions,
  };
}
