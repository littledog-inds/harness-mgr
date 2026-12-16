// @ts-check
// Private Git offsite backup adapter using one branch per machine (`hm-backup/<machineId>`) (#648).
// Zero runtime dependencies; uses `shell: false`, `GIT_TERMINAL_PROMPT=0`, and best-effort `gh api` privacy checks.

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { validateAncestorsNoSymlinkEscape } from './backup-export-helpers.js';
import { getOrCreateBackupMachineId, isValidMachineId, withRemoteFileLock } from './backup-manifest-v2.js';
import { resolveCommandOnPath } from './ecosystem/shared.js';
import { isExecutableFile, isPathInsideDir, writeFileAtomic } from './fs-safe.js';
import { IS_WIN } from './platform.js';
import { killSurvivingProcessGroup, terminateChildProcess } from './subprocess.js';

const GIT_BRANCH_PREFIX = 'hm-backup/';
const GIT_META_BRANCH = 'hm-backup-meta';
const GIT_LOCK_REF = 'refs/notes/hm-backup-lock';
const GIT_LOCAL_LOCK_REF = 'refs/hm-backup-remote/lock';
const DEFAULT_GIT_TIMEOUT_MS = 90_000;
const GIT_REPO_ENV_OVERRIDES_TO_CLEAR = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_PREFIX',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_EXTERNAL_DIFF',
];
const MAX_GIT_OUTPUT_BYTES = 16 * 1024 * 1024;
const UNSAFE_GIT_URL_PREFIX_RE = /^(?:-|ext::|fd::|remote::)/i;
const REMOTE_URL_OR_SCP_RE = /^(?:[a-z][a-z0-9+.-]{1,}:\/\/|[^/\s@\\]+@[^/\s:]+:)/i;
const GITHUB_HTTPS_RE = /^https?:\/\/(?:[^/@]+@)?github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/i;
const GITHUB_SSH_RE = /^(?:ssh:\/\/)?git@github\.com[:/]([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/i;

/**
 * Validate a Git remote URL or local repository path against argument/helper injection.
 * Resolves local filesystem repository targets to canonical absolute paths.
 *
 * @param {string} target
 * @returns {{ ok: true, target: string, isLocal: boolean } | { ok: false, error: string }}
 */
export function validateGitRemoteTarget(target) {
  if (typeof target !== 'string' || !target.trim()) {
    return { ok: false, error: 'Git remote URL or repository path is required' };
  }
  const trimmed = target.trim();
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    return { ok: false, error: 'Git remote target contains invalid control characters' };
  }
  if (UNSAFE_GIT_URL_PREFIX_RE.test(trimmed)) {
    return { ok: false, error: `Refused unsafe Git remote target "${trimmed}"` };
  }
  const isRemoteUrl = REMOTE_URL_OR_SCP_RE.test(trimmed);
  return { ok: true, target: isRemoteUrl ? trimmed : path.resolve(trimmed), isLocal: !isRemoteUrl };
}

/**
 * Extract `owner/repo` when a Git remote URL points to GitHub.
 *
 * @param {string} target
 * @returns {{ owner: string, repo: string } | null}
 */
export function parseGithubRepoFromRemote(target) {
  const clean = String(target || '').trim();
  const m = GITHUB_HTTPS_RE.exec(clean) || GITHUB_SSH_RE.exec(clean);
  if (!m) return null;
  if (m[1] === '..' || m[2] === '..') return null;
  return { owner: m[1], repo: m[2] };
}

/**
 * Run a subprocess (`git` or `gh`) with `shell: false`, non-interactive env, and bounded output.
 *
 * @param {string} binPath
 * @param {string[]} args
 * @param {{ cwd?: string, env?: Record<string, string | undefined>, input?: Buffer | null, timeoutMs?: number, signal?: AbortSignal | null }} [opts]
 * @returns {Promise<{ code: number, stdout: Buffer, stderr: string }>}
 */
function runToolProcess(binPath, args, opts = {}) {
  if (opts.signal?.aborted) {
    return Promise.reject(Object.assign(new Error(`${path.basename(binPath)} ${args[0] || ''} aborted`), { code: 'EABORTED' }));
  }
  const timeoutMs = Number(opts.timeoutMs) || DEFAULT_GIT_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const child = spawn(binPath, args, {
      cwd: opts.cwd,
      env: opts.env,
      shell: false,
      detached: !IS_WIN,
      windowsHide: true,
      stdio: [opts.input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    const pgid = !IS_WIN && child.pid && child.pid > 0 ? child.pid : null;
    /** @type {Buffer[]} */
    const outChunks = [];
    /** @type {Buffer[]} */
    const errChunks = [];
    let outLen = 0;
    let errLen = 0;
    let settled = false;

    const killTree = () => {
      terminateChildProcess(child, { isWin: IS_WIN, graceMs: 500 });
      if (pgid) killSurvivingProcessGroup(pgid);
    };
    const cleanup = () => {
      clearTimeout(timer);
      if (opts.signal && onAbort) opts.signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      killTree();
      reject(Object.assign(new Error(`${path.basename(binPath)} ${args[0] || ''} aborted`), { code: 'EABORTED' }));
    };
    if (opts.signal) opts.signal.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      killTree();
      reject(Object.assign(new Error(`${path.basename(binPath)} ${args[0] || ''} timed out after ${timeoutMs}ms`), { code: 'ETIMEDOUT' }));
    }, timeoutMs);

    child.stdout.on('data', (/** @type {Buffer} */ chunk) => {
      if (outLen + chunk.length > MAX_GIT_OUTPUT_BYTES) {
        if (!settled) {
          settled = true;
          cleanup();
          killTree();
          reject(Object.assign(new Error('Subprocess stdout exceeded 16 MiB cap'), { code: 'E2BIG' }));
        }
        return;
      }
      outLen += chunk.length;
      outChunks.push(chunk);
    });
    child.stderr.on('data', (/** @type {Buffer} */ chunk) => {
      if (errLen < 65536) {
        errChunks.push(chunk.subarray(0, 65536 - errLen));
        errLen += chunk.length;
      }
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        code: typeof code === 'number' ? code : 1,
        stdout: Buffer.concat(outChunks, outLen),
        stderr: Buffer.concat(errChunks).toString('utf8').trim(),
      });
    });
    if (opts.input && child.stdin) {
      child.stdin.on('error', () => {
        // Ignore broken pipe if child exited early.
      });
      child.stdin.end(opts.input);
    }
  });
}

const GIT_ENV_CLEAR_SET = new Set(GIT_REPO_ENV_OVERRIDES_TO_CLEAR);

function buildGitEnv() {
  /** @type {Record<string, string | undefined>} */
  const clean = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (GIT_ENV_CLEAR_SET.has(key.toUpperCase())) continue;
    clean[key] = value;
  }
  return {
    ...clean,
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '',
    GCM_INTERACTIVE: 'never',
  };
}

/**
 * Best-effort check of GitHub repository visibility via `gh api repos/<owner>/<repo> --jq .private`.
 *
 * @param {string} target
 * @param {{ offline?: boolean, ghPath?: string | null, signal?: AbortSignal | null }} [opts]
 * @returns {Promise<{ checked: boolean, repo?: string, isPrivate?: boolean, warning?: string, reason?: string }>}
 */
export async function checkGithubRepoPrivacy(target, opts = {}) {
  const parsed = parseGithubRepoFromRemote(target);
  if (!parsed) return { checked: false, reason: 'not-github' };
  if (opts.offline) return { checked: false, repo: `${parsed.owner}/${parsed.repo}`, reason: 'offline' };
  if (opts.signal?.aborted) {
    throw Object.assign(new Error('GitHub privacy check aborted'), { code: 'EABORTED' });
  }
  const ghBin = opts.ghPath || resolveCommandOnPath('gh');
  if (!ghBin || !path.isAbsolute(ghBin) || !isExecutableFile(ghBin)) {
    return { checked: false, repo: `${parsed.owner}/${parsed.repo}`, reason: 'gh-missing' };
  }
  try {
    const res = await runToolProcess(
      ghBin,
      ['api', `repos/${parsed.owner}/${parsed.repo}`, '--jq', '.private'],
      { env: buildGitEnv(), timeoutMs: 5000, ...(opts.signal ? { signal: opts.signal } : {}) }
    );
    if (res.code !== 0) {
      return { checked: false, repo: `${parsed.owner}/${parsed.repo}`, reason: 'gh-api-failed' };
    }
    const val = res.stdout.toString('utf8').trim().toLowerCase();
    if (val !== 'true' && val !== 'false') {
      return { checked: false, repo: `${parsed.owner}/${parsed.repo}`, reason: 'unexpected-response' };
    }
    const isPrivate = val === 'true';
    return {
      checked: true,
      repo: `${parsed.owner}/${parsed.repo}`,
      isPrivate,
      ...(isPrivate
        ? {}
        : {
            warning: `GitHub repository "${parsed.owner}/${parsed.repo}" is PUBLIC! Backup remotes should always use a private repository.`,
          }),
    };
  } catch (err) {
    if (err?.code === 'EABORTED') throw err;
    return { checked: false, repo: `${parsed.owner}/${parsed.repo}`, reason: 'gh-error' };
  }
}

/**
 * Initialize or refresh the local Git cache repository and fetch `hm-backup/*` branches.
 *
 * @param {any} state
 * @param {boolean} [forceFetch]
 */
async function ensureGitCacheRepo(state, forceFetch = false) {
  const { targetCheck, storeDir, workDir, git, offline } = state;
  if (!targetCheck.ok) {
    throw Object.assign(new Error(targetCheck.error), { code: 'EINVAL' });
  }
  if (offline) {
    throw Object.assign(new Error('Offline mode disables Git remote network operations'), { code: 'OFFLINE_MODE' });
  }
  const cacheRoot = path.join(storeDir, 'remote-cache');
  fs.mkdirSync(cacheRoot, { recursive: true, mode: 0o700 });
  fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });
  const realStore = fs.realpathSync(storeDir);
  const relWork = path.relative(path.resolve(storeDir), path.resolve(workDir));
  const anc = validateAncestorsNoSymlinkEscape(path.join(realStore, relWork), realStore);
  if (!anc.ok) throw Object.assign(new Error(anc.error), { code: 'EACCES' });

  const dotGit = path.join(workDir, '.git');
  if (!fs.lstatSync(dotGit, { throwIfNoEntry: false })) {
    await git(['init', '--quiet']);
    await git(['remote', 'add', 'origin', targetCheck.target]);
  } else {
    const cur = await git(['remote', 'get-url', 'origin'], { allowFail: true });
    if (cur.code !== 0) await git(['remote', 'add', 'origin', targetCheck.target]);
    else if (cur.stdout.toString('utf8').trim() !== targetCheck.target) {
      await git(['remote', 'set-url', 'origin', targetCheck.target]);
    }
  }

  if (forceFetch || !state.fetchedThisRun) {
    await git(['fetch', '--prune', 'origin', '+refs/heads/hm-backup*:refs/remotes/origin/hm-backup*']);
    state.fetchedThisRun = true;
  }
}

/**
 * Atomically create remote `meta.json` on shared `refs/heads/hm-backup-meta` if absent.
 * Throws `{ code: 'EEXIST' }` if another machine won the first-push race.
 *
 * @param {any} state
 * @param {Buffer | string} bytes
 */
async function putExclusiveGitMeta(state, bytes) {
  await ensureGitCacheRepo(state, true);
  const { git, machineId } = state;
  const checkMeta = await git(['show-ref', '--verify', '--quiet', `refs/remotes/origin/${GIT_META_BRANCH}`], { allowFail: true });
  if (checkMeta.code === 0) {
    throw Object.assign(new Error('Remote meta.json already exists'), { code: 'EEXIST' });
  }
  const payload = Buffer.isBuffer(bytes) ? bytes : Buffer.from(String(bytes), 'utf8');
  const hashRes = await git(['hash-object', '-w', '--no-filters', '--stdin'], { input: payload });
  const blobSha = hashRes.stdout.toString('utf8').trim();
  const treeRes = await git(['mktree'], { input: Buffer.from(`100644 blob ${blobSha}\tmeta.json\n`, 'utf8') });
  const treeSha = treeRes.stdout.toString('utf8').trim();
  const commitRes = await git([
    '-c', 'user.name=hm-backup',
    '-c', 'user.email=hm-backup@local',
    'commit-tree', treeSha, '-m', `hm backup init meta (${machineId})`,
  ]);
  const commitSha = commitRes.stdout.toString('utf8').trim();
  const pushRes = await git(['push', 'origin', `${commitSha}:refs/heads/${GIT_META_BRANCH}`], { allowFail: true });
  if (pushRes.code !== 0) {
    if (/rejected|non-fast-forward|already exists/i.test(pushRes.stderr)) {
      throw Object.assign(new Error('Remote meta.json was created concurrently'), { code: 'EEXIST' });
    }
    throw Object.assign(new Error(`git push meta failed: ${pushRes.stderr}`), { code: 'EIO' });
  }
  state.fetchedThisRun = false;
}

/** @param {any} state @param {string} [prefix] @param {boolean} [ownOnly] */
async function listGitRemoteKeys(state, prefix = '', ownOnly = false) {
  await ensureGitCacheRepo(state, false);
  const refs = ownOnly ? [`refs/remotes/origin/${state.ownBranch}`] : await listGitBranchRefs(state);
  const cleanPrefix = String(prefix || '').replace(/^\/+/, '');
  const keys = new Set();
  if (!ownOnly && (!cleanPrefix || cleanPrefix === 'meta.json' || 'meta.json'.startsWith(cleanPrefix))) {
    const metaCheck = await state.git(['cat-file', '-e', `refs/remotes/origin/${GIT_META_BRANCH}:meta.json`], { allowFail: true });
    if (metaCheck.code === 0) keys.add('meta.json');
  }
  for (const ref of refs) {
    if (ownOnly) {
      const hasRef = await state.git(['show-ref', '--verify', '--quiet', ref], { allowFail: true });
      if (hasRef.code !== 0) continue;
    }
    const lsArgs = cleanPrefix
      ? ['ls-tree', '-r', '-z', '--name-only', ref, '--', cleanPrefix]
      : ['ls-tree', '-r', '-z', '--name-only', ref];
    const res = await state.git(lsArgs, { allowFail: true });
    if (res.code !== 0) {
      throw Object.assign(new Error(`Git branch tree listing failed for "${ref}": ${res.stderr || `exit ${res.code}`}`), {
        code: 'EINCOMPLETE',
      });
    }
    for (const rawKey of res.stdout.toString('utf8').split('\0')) {
      if (rawKey && (!cleanPrefix || rawKey.startsWith(cleanPrefix))) keys.add(rawKey);
    }
  }
  return [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** @param {any} state */
async function listGitBranchRefs(state) {
  const { ownBranch, git } = state;
  // Remote inventory reads ONLY fetched remote-tracking refs so unpushed local commits never pass as uploaded.
  const res = await git([
    'for-each-ref',
    '--format=%(refname)',
    `refs/remotes/origin/${GIT_BRANCH_PREFIX}`,
  ]);
  const refs = res.stdout
    .toString('utf8')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const originOwn = `refs/remotes/origin/${ownBranch}`;
  return [...new Set([originOwn, ...refs].filter((r) => refs.includes(r)))];
}

/** @param {any} state */
async function checkoutOwnGitBranch(state) {
  if (state.branchCheckedOut) return;
  await ensureGitCacheRepo(state, false);
  const { ownBranch, git } = state;
  const originRef = `refs/remotes/origin/${ownBranch}`;
  const localRef = `refs/heads/${ownBranch}`;
  const hasOrigin = (await git(['show-ref', '--verify', '--quiet', originRef], { allowFail: true })).code === 0;
  const hasLocal = (await git(['show-ref', '--verify', '--quiet', localRef], { allowFail: true })).code === 0;
  if (hasOrigin) {
    // Always reset the working branch to the fetched remote branch so prior unpushed local commits (e.g. failed GC) never leak.
    await git(['checkout', '--force', '-B', ownBranch, originRef]);
    await git(['clean', '-fdqx']);
  } else {
    if (hasLocal) {
      await git(['checkout', '--detach'], { allowFail: true });
      await git(['branch', '-D', ownBranch]);
    }
    await git(['checkout', '--orphan', ownBranch]);
    await git(['rm', '-rf', '--ignore-unmatch', '--quiet', '.'], { allowFail: true });
    await git(['clean', '-fdqx']);
  }
  state.branchCheckedOut = true;
}

/** @param {any} state */
async function createGitLockCommit(state) {
  const { git, machineId } = state;
  const payload = Buffer.from(
    JSON.stringify({ pid: process.pid, machineId, createdAt: Date.now(), nonce: crypto.randomBytes(8).toString('hex') }) + '\n',
    'utf8'
  );
  const hashRes = await git(['hash-object', '-w', '--stdin'], { input: payload });
  const treeRes = await git(['mktree'], { input: Buffer.from(`100644 blob ${hashRes.stdout.toString('utf8').trim()}\tlock.json\n`, 'utf8') });
  const commitRes = await git(['-c', 'user.name=hm-backup', '-c', 'user.email=hm-backup@local', 'commit-tree', treeRes.stdout.toString('utf8').trim(), '-m', `hm backup lock (${machineId})`]);
  return commitRes.stdout.toString('utf8').trim();
}

/**
 * Atomically push ref updates bound to an explicit `--force-with-lease` renewal of `refs/notes/hm-backup-lock`,
 * serialized against background lease renewals so an expired/stolen lock can never push stale branch writes.
 *
 * @param {any} state
 * @param {string[]} refSpecs
 * @param {string[]} [extraPushArgs]
 */
async function pushRefWithActiveLockLease(state, refSpecs, extraPushArgs = []) {
  if (!state.activeRemoteLockCommit) {
    await state.git(['push', ...extraPushArgs, 'origin', ...refSpecs]);
    return;
  }
  state.lockPushInFlight = true;
  try {
    if (state.lockRenewInFlight) {
      try {
        await state.lockRenewInFlight;
      } catch {
        // Renewal failure already flagged on state.remoteLockLost.
      }
    }
    if (state.remoteLockLost || !state.activeRemoteLockCommit) {
      throw Object.assign(new Error('Git remote mutation lock lease was lost before push; retry safely'), { code: 'ELOCKED' });
    }
    const baseLockCommit = state.activeRemoteLockCommit;
    const nextLockCommit = await createGitLockCommit(state);
    const res = await state.git(
      [
        'push',
        '--atomic',
        ...extraPushArgs,
        `--force-with-lease=${GIT_LOCK_REF}:${baseLockCommit}`,
        'origin',
        ...refSpecs,
        `${nextLockCommit}:${GIT_LOCK_REF}`,
      ],
      { allowFail: true }
    );
    if (res.code !== 0) {
      if (/stale info|rejected|failed to lock|cannot lock|lease|non-fast-forward|atomic/i.test(res.stderr)) {
        state.remoteLockLost = true;
        throw Object.assign(new Error(`Git remote mutation lock lease lost during atomic push: ${res.stderr}`), { code: 'ELOCKED' });
      }
      throw Object.assign(new Error(`git push failed: ${res.stderr || `exit ${res.code}`}`), { code: 'EIO' });
    }
    state.activeRemoteLockCommit = nextLockCommit;
  } finally {
    state.lockPushInFlight = false;
  }
}

/**
 * Acquire a server-coordinated orphan lock ref on the Git remote (`refs/notes/hm-backup-lock`)
 * with lease renewal, stale-lock recovery, and cancellation-independent release, then refresh remote refs.
 * Using `refs/notes/*` avoids creating a branch under `refs/heads/*` on an empty GitHub repository.
 *
 * @template T
 * @param {any} state
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withGitRemoteLock(state, fn) {
  await ensureGitCacheRepo(state, false);
  const { git, resolveGit, workDir } = state;
  const lockCommit = await createGitLockCommit(state);
  state.activeRemoteLockCommit = lockCommit;
  state.remoteLockLost = false;
  state.lockRenewInFlight = null;
  state.lockPushInFlight = false;
  const startMs = Date.now();
  while (true) {
    const pushRes = await git(['push', 'origin', `${lockCommit}:${GIT_LOCK_REF}`], { allowFail: true });
    if (pushRes.code === 0) break;
    if (!/rejected|non-fast-forward|already exists/i.test(pushRes.stderr)) {
      throw Object.assign(new Error(`Git remote lock push failed: ${pushRes.stderr}`), { code: 'EIO' });
    }
    const fetchLock = await git(['fetch', '--prune', 'origin', `+${GIT_LOCK_REF}:${GIT_LOCAL_LOCK_REF}`], { allowFail: true });
    if (fetchLock.code === 0) {
      const revLock = await git(['rev-parse', '--verify', GIT_LOCAL_LOCK_REF], { allowFail: true });
      const staleSha = revLock.code === 0 ? revLock.stdout.toString('utf8').trim() : '';
      const lockObj = staleSha ? await git(['cat-file', '-p', `${staleSha}:lock.json`], { allowFail: true }) : null;
      if (staleSha && lockObj?.code === 0) {
        try {
          const parsedLock = JSON.parse(lockObj.stdout.toString('utf8'));
          if (Number.isFinite(Number(parsedLock?.createdAt)) && Date.now() - Number(parsedLock.createdAt) > 300_000) {
            const takeOver = await git(['push', `--force-with-lease=${GIT_LOCK_REF}:${staleSha}`, 'origin', `${lockCommit}:${GIT_LOCK_REF}`], { allowFail: true });
            if (takeOver.code === 0) break;
          }
        } catch {
          // Malformed remote lock waits for timeout rather than breaking ambiguously.
        }
      }
    }
    if (Date.now() - startMs > 10_000) {
      throw Object.assign(new Error(`Timed out waiting for Git remote mutation lock (${GIT_LOCK_REF})`), { code: 'ELOCKED' });
    }
    await new Promise((r) => setTimeout(r, 75));
  }
  let stopped = false;
  const renewTimer = setInterval(() => {
    if (stopped || state.lockRenewInFlight || state.lockPushInFlight || state.remoteLockLost) return;
    const baseSha = state.activeRemoteLockCommit;
    if (!baseSha) return;
    state.lockRenewInFlight = (async () => {
      try {
        const nextCommit = await createGitLockCommit(state);
        if (stopped) return;
        const res = await runToolProcess(
          resolveGit(),
          ['push', `--force-with-lease=${GIT_LOCK_REF}:${baseSha}`, 'origin', `${nextCommit}:${GIT_LOCK_REF}`],
          { cwd: workDir, env: buildGitEnv(), timeoutMs: 10_000, signal: state.signal || null }
        );
        if (res.code === 0) {
          state.activeRemoteLockCommit = nextCommit;
        } else {
          state.remoteLockLost = true;
        }
      } catch {
        state.remoteLockLost = true;
      } finally {
        state.lockRenewInFlight = null;
      }
    })();
  }, 60_000);
  if (typeof renewTimer.unref === 'function') renewTimer.unref();
  try {
    await ensureGitCacheRepo(state, true);
    return await fn();
  } finally {
    stopped = true;
    clearInterval(renewTimer);
    if (state.lockRenewInFlight) {
      try {
        await state.lockRenewInFlight;
      } catch {
        // Renewal failure already flagged; proceed with latest observed activeRemoteLockCommit.
      }
    }
    const releaseSha = state.activeRemoteLockCommit;
    state.activeRemoteLockCommit = null;
    state.branchCheckedOut = false;
    if (releaseSha) {
      try {
        // Release intentionally ignores state.signal (bounded by 10s timeout) so Ctrl+C still unlocks the remote ref.
        await runToolProcess(
          resolveGit(),
          ['push', `--force-with-lease=${GIT_LOCK_REF}:${releaseSha}`, 'origin', `:${GIT_LOCK_REF}`],
          { cwd: workDir, env: buildGitEnv(), timeoutMs: 10_000, signal: null }
        );
      } catch {
        // Best-effort bounded remote lock release even when outer operation was cancelled.
      }
    }
  }
}

/**
 * Hash and stage raw object bytes into the Git index without running clean/smudge filters (e.g. Git LFS).
 *
 * @param {any} state
 * @param {string[]} puts
 * @returns {Promise<Map<string, string>>}
 */
async function stageRawGitObjects(state, puts) {
  /** @type {Map<string, string>} */
  const expectedOids = new Map();
  for (let i = 0; i < puts.length; i += 200) {
    const chunk = puts.slice(i, i + 200);
    const hashRes = await state.git(['hash-object', '-w', '--no-filters', '--stdin-paths'], {
      input: Buffer.from(chunk.join('\n') + '\n', 'utf8'),
    });
    const oids = hashRes.stdout.toString('utf8').trim().split(/\r?\n/).filter(Boolean);
    if (oids.length !== chunk.length || oids.some((/** @type {string} */ oid) => !/^[0-9a-f]{40,64}$/i.test(oid))) {
      throw Object.assign(new Error('git hash-object returned unexpected blob OID count or format'), { code: 'EIO' });
    }
    let indexInfo = '';
    for (let j = 0; j < chunk.length; j += 1) {
      expectedOids.set(chunk[j], oids[j]);
      indexInfo += `100644 ${oids[j]}\t${chunk[j]}\n`;
    }
    await state.git(['update-index', '--index-info'], { input: Buffer.from(indexInfo, 'utf8') });
  }
  return expectedOids;
}

/** @param {any} state @param {string} message */
async function commitAndPushGitBranch(state, message) {
  const { ownBranch, git, dirtyPutKeys, dirtyDelKeys } = state;
  if (state.remoteLockLost) {
    throw Object.assign(new Error('Git remote mutation lock lease was lost before push; retry safely'), { code: 'ELOCKED' });
  }
  if (state.activeRemoteLockCommit) {
    state.lockPushInFlight = true;
    try {
      if (state.lockRenewInFlight) {
        try {
          await state.lockRenewInFlight;
        } catch {
          // Renewal failure already flagged on state.remoteLockLost.
        }
      }
      if (state.remoteLockLost || !state.activeRemoteLockCommit) {
        throw Object.assign(new Error('Git remote mutation lock lease was lost before push; retry safely'), { code: 'ELOCKED' });
      }
      const lsLock = await git(['ls-remote', 'origin', GIT_LOCK_REF], { allowFail: true });
      const liveSha = lsLock.code === 0 ? lsLock.stdout.toString('utf8').split(/\s+/)[0] : '';
      if (lsLock.code !== 0 || !liveSha || liveSha !== state.activeRemoteLockCommit) {
        state.remoteLockLost = true;
        throw Object.assign(new Error('Git remote mutation lock ownership could not be verified before push'), { code: 'ELOCKED' });
      }
    } finally {
      state.lockPushInFlight = false;
    }
  }
  try {
    // Stage raw bytes without clean/LFS filters and only touch explicit written/deleted keys.
    const puts = [...dirtyPutKeys];
    const expectedOids = puts.length > 0 ? await stageRawGitObjects(state, puts) : new Map();
    const dels = [...dirtyDelKeys];
    for (let i = 0; i < dels.length; i += 200) {
      await git(['rm', '-f', '--ignore-unmatch', '--', ...dels.slice(i, i + 200)]);
    }
    const staged = await git(['diff', '--cached', '--name-only']);
    let committed = false;
    if (staged.stdout.toString('utf8').trim()) {
      await git(['-c', 'user.name=hm-backup', '-c', 'user.email=hm-backup@local', 'commit', '--no-verify', '-m', message]);
      committed = true;
    }
    const localRev = await git(['rev-parse', '--verify', `refs/heads/${ownBranch}`], { allowFail: true });
    const originRev = await git(['rev-parse', '--verify', `refs/remotes/origin/${ownBranch}`], { allowFail: true });
    const needsPush =
      committed ||
      (localRev.code === 0 && (originRev.code !== 0 || localRev.stdout.toString('utf8').trim() !== originRev.stdout.toString('utf8').trim()));
    if (!needsPush) {
      return { committed: false };
    }
    if (puts.length > 0 && localRev.code === 0) {
      /** @type {Map<string, string>} */
      const committedOids = new Map();
      for (let i = 0; i < puts.length; i += 200) {
        const chunk = puts.slice(i, i + 200);
        const lsHead = await git(['ls-tree', '-r', '-z', `refs/heads/${ownBranch}`, '--', ...chunk]);
        for (const rec of lsHead.stdout.toString('utf8').split('\0')) {
          if (!rec) continue;
          const tabIdx = rec.indexOf('\t');
          if (tabIdx <= 0) continue;
          const parts = rec.slice(0, tabIdx).split(' ');
          if (parts[1] === 'blob' && parts[2]) {
            committedOids.set(rec.slice(tabIdx + 1), parts[2]);
          }
        }
      }
      for (const k of puts) {
        if (committedOids.get(k) !== expectedOids.get(k)) {
          throw Object.assign(new Error(`Git backup commit object hash mismatch for "${k}"`), { code: 'EIO' });
        }
      }
    }
    await pushRefWithActiveLockLease(state, [`refs/heads/${ownBranch}:refs/heads/${ownBranch}`]);
    state.fetchedThisRun = false;
    return { committed: true };
  } finally {
    state.dirtyPutKeys.clear();
    state.dirtyDelKeys.clear();
    state.batchDirty = false;
    state.branchCheckedOut = false;
  }
}

/** @param {any} state @param {any} cfg @param {any} opts @param {any} adapter */
async function checkGitRemote(state, cfg, opts, adapter) {
  const { targetCheck, ownBranch, resolveGit, offline } = state;
  if (offline) {
    return { ok: false, type: 'git', target: cfg.target, error: 'Offline mode disables Git remote network checks', code: 'OFFLINE_MODE' };
  }
  if (!targetCheck.ok) return { ok: false, type: 'git', target: cfg.target, error: targetCheck.error, code: 'EINVAL' };
  let gitBin;
  try {
    gitBin = resolveGit();
  } catch (err) {
    return { ok: false, type: 'git', target: targetCheck.target, error: err.message, code: 'ENOENT' };
  }
  const probe = await runToolProcess(gitBin, ['ls-remote', '--heads', targetCheck.target], {
    env: buildGitEnv(),
    timeoutMs: 15_000,
    ...((/** @type {any} */ (opts)).signal ? { signal: /** @type {any} */ (opts).signal } : {}),
  });
  if (probe.code !== 0) {
    return {
      ok: false,
      type: 'git',
      target: targetCheck.target,
      error: probe.stderr || `Cannot access Git remote "${targetCheck.target}"`,
      code: 'EIO',
    };
  }
  const branches = probe.stdout
    .toString('utf8')
    .split(/\r?\n/)
    .map((line) => line.split('\t')[1]?.replace('refs/heads/', '') || '')
    .filter((name) => name.startsWith(GIT_BRANCH_PREFIX));
  const privacy = await checkGithubRepoPrivacy(targetCheck.target, {
    offline: opts.offline,
    ghPath: opts.ghPath,
    signal: /** @type {any} */ (opts).signal || null,
  });
  const hasMeta = (await adapter.get('meta.json')) !== null;
  return {
    ok: true,
    type: 'git',
    target: targetCheck.target,
    branch: ownBranch,
    machineBranches: branches,
    hasMeta,
    githubPrivacy: privacy,
    ...(privacy.warning ? { warning: privacy.warning } : {}),
  };
}

/** @param {any} adapter @param {any} state */
async function compactGitRemote(adapter, state) {
  return adapter.withMutationLock(async () => {
    const { ownBranch, machineId, git } = state;
    await ensureGitCacheRepo(state, true);
    const originRev = await git(['rev-parse', '--verify', `refs/remotes/origin/${ownBranch}`], { allowFail: true });
    const expectedSha = originRev.code === 0 ? originRev.stdout.toString('utf8').trim() : '';
    if (!expectedSha) {
      return { ok: true, branch: ownBranch, commit: null, skipped: true };
    }
    const treeRes = await git(['rev-parse', '--verify', `${expectedSha}^{tree}`]);
    const treeSha = treeRes.stdout.toString('utf8').trim();
    const commitRes = await git([
      '-c', 'user.name=hm-backup',
      '-c', 'user.email=hm-backup@local',
      'commit-tree', treeSha, '-m', `hm backup compact (${machineId})`,
    ]);
    const newSha = commitRes.stdout.toString('utf8').trim();
    const leaseArg = `--force-with-lease=refs/heads/${ownBranch}:${expectedSha}`;
    await pushRefWithActiveLockLease(state, [`${newSha}:refs/heads/${ownBranch}`], [leaseArg]);
    await git(['update-ref', `refs/heads/${ownBranch}`, newSha]);
    state.branchCheckedOut = false;
    await git(['gc', '--prune=now']);
    state.fetchedThisRun = false;
    return { ok: true, branch: ownBranch, commit: newSha };
  });
}

/** @param {any} state @param {(k: string) => string} validateKey @param {string} rawKey @param {{ verify?: (buf: Buffer) => boolean }} [getOpts] */
async function getGitRemoteObject(state, validateKey, rawKey, getOpts = {}) {
  const key = validateKey(rawKey);
  await ensureGitCacheRepo(state, false);
  const refs = await listGitBranchRefs(state);
  const machineMatch = /^machines\/([^/]+)\//.exec(key);
  const verifyFn = typeof getOpts?.verify === 'function' ? getOpts.verify : null;
  const candidateRefs =
    key === 'meta.json'
      ? [`refs/remotes/origin/${GIT_META_BRANCH}`, ...refs]
      : machineMatch
        ? [`refs/remotes/origin/${GIT_BRANCH_PREFIX}${machineMatch[1]}`, ...refs]
        : [`refs/remotes/origin/${state.ownBranch}`, ...refs];
  const seen = new Set();
  for (const ref of candidateRefs) {
    if (seen.has(ref)) continue;
    seen.add(ref);
    const res = await state.git(['cat-file', 'blob', `${ref}:${key}`], { allowFail: true });
    if (res.code !== 0) continue;
    if (verifyFn && !verifyFn(res.stdout)) continue;
    return res.stdout;
  }
  return null;
}

/** @param {any} state @param {(k: string) => string} validateKey @param {string} rawKey @param {Buffer | string} bytes */
async function putGitRemoteObject(state, validateKey, rawKey, bytes) {
  const key = validateKey(rawKey);
  await checkoutOwnGitBranch(state);
  const dest = path.resolve(state.workDir, ...key.split('/'));
  if (!isPathInsideDir(dest, state.workDir)) {
    throw Object.assign(new Error(`Git remote key "${key}" escapes worktree`), { code: 'EACCES' });
  }
  const parentDir = path.dirname(dest);
  fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  const realWork = fs.realpathSync(state.workDir);
  const relParent = path.relative(path.resolve(state.workDir), path.resolve(parentDir));
  const anc = validateAncestorsNoSymlinkEscape(path.join(realWork, relParent), realWork);
  if (!anc.ok) throw Object.assign(new Error(anc.error), { code: 'EACCES' });
  const destStat = fs.lstatSync(dest, { throwIfNoEntry: false });
  if (destStat && (destStat.isSymbolicLink() || !destStat.isFile())) {
    throw Object.assign(new Error(`Refused non-regular or symlinked Git object destination "${key}"`), { code: 'EACCES' });
  }
  const payload = Buffer.isBuffer(bytes) ? bytes : Buffer.from(String(bytes), 'utf8');
  writeFileAtomic(dest, payload, { mode: 0o600, mkdir: false, tmpPrefix: '.hm-git-obj' });
  state.dirtyPutKeys.add(key);
  state.dirtyDelKeys.delete(key);
  state.batchDirty = true;
  if (!state.batchActive) await commitAndPushGitBranch(state, `hm backup update ${key}`);
}

/**
 * Create a per-machine-branch Git offsite adapter (`list`, `get`, `put`, `del`, `check`, `compact`,
 * `beginBatch`, `commitBatch`). Each machine owns `hm-backup/<machineId>` so concurrent machines
 * never hit merge conflicts, while Git packs deduplicate shared `blobs/*` objects automatically.
 *
 * @param {{ name?: string, target: string, validateKey: (key: string) => string }} cfg
 * @param {{ storeDir: string, machineId?: string, gitPath?: string, ghPath?: string, offline?: boolean, signal?: AbortSignal | null, persist?: boolean }} opts
 * @feature backup-store
 * @feature subprocess
 * @boundary Syncs per-machine backup branches (hm-backup/<machineId>) via git subprocesses with shell: false and GIT_TERMINAL_PROMPT=0.
 */
export function createGitRemoteAdapter(cfg, opts) {
  const validateKey = cfg.validateKey;
  const targetCheck = validateGitRemoteTarget(cfg.target);
  const storeDir = path.resolve(opts.storeDir);
  const machineId = isValidMachineId(opts.machineId)
    ? String(opts.machineId)
    : getOrCreateBackupMachineId(storeDir, { persist: opts.persist });
  const ownBranch = `${GIT_BRANCH_PREFIX}${machineId}`;
  const repoSlug = crypto.createHash('sha256').update(`${cfg.name || 'git'}:${cfg.target}`).digest('hex').slice(0, 12);
  const workDir = path.join(storeDir, 'remote-cache', `git-${repoSlug}`);

  const resolveGit = () => {
    const gitBin = opts.gitPath || resolveCommandOnPath('git');
    if (!gitBin || !path.isAbsolute(gitBin) || !isExecutableFile(gitBin)) {
      throw Object.assign(new Error('git executable not found on PATH'), { code: 'ENOENT' });
    }
    return gitBin;
  };

  const git = async (/** @type {string[]} */ args, /** @type {{ cwd?: string, allowFail?: boolean, input?: Buffer | null }} */ callOpts = {}) => {
    const gitBin = resolveGit();
    const res = await runToolProcess(gitBin, args, {
      cwd: callOpts.cwd ?? workDir,
      env: buildGitEnv(),
      ...(callOpts.input !== undefined ? { input: callOpts.input } : {}),
      signal: opts.signal || null,
    });
    if (res.code !== 0 && !callOpts.allowFail) {
      throw Object.assign(new Error(`git ${args.slice(0, 2).join(' ')} failed: ${res.stderr || `exit ${res.code}`}`), {
        code: 'EIO',
      });
    }
    return res;
  };

  const state = {
    targetCheck,
    storeDir,
    workDir,
    ownBranch,
    machineId,
    offline: Boolean(opts.offline),
    signal: opts.signal || null,
    resolveGit,
    git,
    fetchedThisRun: false,
    batchActive: false,
    batchDirty: false,
    branchCheckedOut: false,
    selective: false,
    activeRemoteLockCommit: null,
    remoteLockLost: false,
    dirtyPutKeys: new Set(),
    dirtyDelKeys: new Set(),
  };

  const adapter = {
    type: /** @type {const} */ ('git'),
    machineId,
    branch: ownBranch,

    /** @param {{ selective?: boolean }} [batchOpts] */
    async beginBatch(batchOpts = {}) {
      state.batchActive = true;
      state.batchDirty = false;
      state.branchCheckedOut = false;
      state.selective = Boolean(batchOpts?.selective);
      state.dirtyPutKeys.clear();
      state.dirtyDelKeys.clear();
      await checkoutOwnGitBranch(state);
    },

    /** @param {string} [message] */
    async commitBatch(message = `hm backup sync (${machineId})`) {
      if (!state.batchActive) return { committed: false };
      try {
        if (!state.batchDirty) {
          state.dirtyPutKeys.clear();
          state.dirtyDelKeys.clear();
          return { committed: false };
        }
        return await commitAndPushGitBranch(state, message);
      } finally {
        state.batchActive = false;
        state.batchDirty = false;
        state.selective = false;
        state.branchCheckedOut = false;
        state.dirtyPutKeys.clear();
        state.dirtyDelKeys.clear();
      }
    },

    /** @param {string} rawKey @param {Buffer | string} bytes */
    async putExclusive(rawKey, bytes) {
      const key = validateKey(rawKey);
      if (key === 'meta.json') {
        await putExclusiveGitMeta(state, bytes);
        return;
      }
      await ensureGitCacheRepo(state, true);
      const existing = await adapter.get(key);
      if (existing !== null) {
        throw Object.assign(new Error(`Remote object "${key}" already exists`), { code: 'EEXIST' });
      }
      const prevActive = state.batchActive;
      state.batchActive = false;
      try {
        await adapter.put(key, bytes);
      } finally {
        state.batchActive = prevActive;
      }
    },

    /** @template T @param {() => Promise<T>} fn @returns {Promise<T>} */
    async withMutationLock(fn) {
      const lockRoot = path.join(storeDir, 'remote-cache');
      fs.mkdirSync(lockRoot, { recursive: true, mode: 0o700 });
      return withRemoteFileLock(path.join(lockRoot, `.hm-git-${repoSlug}.lock`), () => withGitRemoteLock(state, fn), 'Git cache');
    },

    /** @param {string} [prefix] */
    async list(prefix = '') {
      return listGitRemoteKeys(state, prefix, false);
    },

    /** @param {string} [prefix] */
    async listOwn(prefix = '') {
      return listGitRemoteKeys(state, prefix, true);
    },

    /** @param {string} rawKey @param {{ verify?: (buf: Buffer) => boolean }} [getOpts] */
    get(rawKey, getOpts = {}) {
      return getGitRemoteObject(state, validateKey, rawKey, getOpts);
    },

    /** @param {string} rawKey @param {Buffer | string} bytes */
    put(rawKey, bytes) {
      return putGitRemoteObject(state, validateKey, rawKey, bytes);
    },

    /** @param {string} rawKey */
    async del(rawKey) {
      const key = validateKey(rawKey);
      await checkoutOwnGitBranch(state);
      const dest = path.resolve(workDir, ...key.split('/'));
      if (!isPathInsideDir(dest, workDir)) {
        throw Object.assign(new Error(`Git remote key "${key}" escapes worktree`), { code: 'EACCES' });
      }
      let lst;
      try {
        lst = fs.lstatSync(dest);
      } catch (err) {
        if (err?.code === 'ENOENT') return false;
        throw err;
      }
      if (lst.isSymbolicLink() || !lst.isFile()) {
        throw Object.assign(new Error(`Refused to delete non-regular worktree file "${key}"`), { code: 'EACCES' });
      }
      fs.unlinkSync(dest);
      state.dirtyDelKeys.add(key);
      state.dirtyPutKeys.delete(key);
      state.batchDirty = true;
      if (!state.batchActive) await commitAndPushGitBranch(state, `hm backup remove ${key}`);
      return true;
    },

    check() {
      return checkGitRemote(state, cfg, opts, adapter);
    },

    compact() {
      return compactGitRemote(adapter, state);
    },
  };
  return adapter;
}
