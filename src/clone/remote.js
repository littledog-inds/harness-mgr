// @ts-check
// Private Git / offsite remote transport for `hm setup export` and `hm clone` (#664).
// Uses shell-free `git` subprocesses with option-injection guards, protocol restrictions, and symlink-safe reads.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { validateAncestorsNoSymlinkEscape } from '../backup-export-helpers.js';
import { isPathInsideDir, readRegularFileNoFollowSafe, writeFileAtomic } from '../fs-safe.js';
import { redactSecretsText } from '../redaction.js';
import { MAX_BUNDLE_FILE_BYTES } from './bundle.js';
import { normalizeHostAlias, normalizeProfileName } from './categories.js';

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 60_000;
const GIT_MAX_BUFFER = 8 * 1024 * 1024;
const GIT_URL_RE = /^(?:https?:\/\/|ssh:\/\/|file:\/\/|git@[A-Za-z0-9._-]+:)/i;
const SAFE_ALIAS_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

/**
 * Redact embedded credentials and local usernames from Git URLs/errors.
 *
 * @param {string} raw
 * @returns {string}
 */
export function redactGitDisplayTarget(raw) {
  const s = String(raw || '').trim();
  const scrubbedUrl = s.replace(/([a-z][a-z0-9+.-]*:\/\/)([^/@\s]+@)/gi, '$1[REDACTED]@');
  return redactSecretsText(scrubbedUrl);
}

/**
 * Validate a Git remote URL or local Git repository path against option/protocol injection.
 *
 * @param {string} target
 * @returns {{ ok: boolean, url?: string, displayUrl?: string, isLocalRepo?: boolean, error?: string }}
 */
export function validateGitRemoteTarget(target) {
  const raw = typeof target === 'string' ? target.trim() : '';
  if (!raw || raw.includes('\0') || /[\r\n]/.test(raw)) {
    return { ok: false, error: 'Git remote target cannot be empty or contain control characters.' };
  }
  if (raw.startsWith('-')) {
    return { ok: false, error: 'Refused Git remote starting with "-" (option injection blocked).' };
  }
  if (/^(?:ext|fd|remote-ext)::/i.test(raw)) {
    return { ok: false, error: 'Refused unsafe Git remote protocol helper (`ext::` / `fd::`).' };
  }
  if (GIT_URL_RE.test(raw)) {
    return { ok: true, url: raw, displayUrl: redactGitDisplayTarget(raw), isLocalRepo: raw.startsWith('file://') };
  }
  const abs = path.resolve(raw);
  if (isLocalGitRepoDir(abs)) {
    return { ok: true, url: abs, displayUrl: abs, isLocalRepo: true };
  }
  return { ok: false, error: `Unsupported Git remote or missing repository: ${redactGitDisplayTarget(raw)}` };
}

/**
 * True when `dirPath` is a local working or bare Git repository directory.
 *
 * @param {string} dirPath
 * @returns {boolean}
 */
export function isLocalGitRepoDir(dirPath) {
  try {
    const abs = path.resolve(dirPath);
    const lst = fs.lstatSync(abs);
    if (!lst.isDirectory()) return false;
    if (fs.existsSync(path.join(abs, '.git'))) return true;
    // Bare repo markers: HEAD + objects/ + refs/
    return (
      fs.existsSync(path.join(abs, 'HEAD')) &&
      fs.existsSync(path.join(abs, 'objects')) &&
      fs.existsSync(path.join(abs, 'refs'))
    );
  } catch {
    return false;
  }
}

/**
 * Resolve a target string into a Git remote descriptor (checking configured `setupRemotes` / `backupRemotes` aliases,
 * Git URLs, or local Git/bare repo directories; excludes `.hmbundle` files).
 *
 * @param {string} target
 * @param {Record<string, any> | null | undefined} [config]
 * @returns {{ isRemote: boolean, alias?: string | null, url?: string, displayUrl?: string, error?: string }}
 */
export function resolveSetupRemoteTarget(target, config = null) {
  const raw = typeof target === 'string' ? target.trim() : '';
  if (!raw) return { isRemote: false };
  if (/\.hmbundle$/i.test(raw)) return { isRemote: false };

  const remotes = {
    ...(config?.backupRemotes && typeof config.backupRemotes === 'object' ? config.backupRemotes : {}),
    ...(config?.setupRemotes && typeof config.setupRemotes === 'object' ? config.setupRemotes : {}),
  };
  if (SAFE_ALIAS_RE.test(raw) && Object.hasOwn(remotes, raw)) {
    const entry = remotes[raw];
    const url = typeof entry === 'string' ? entry : entry?.url;
    if (typeof url === 'string' && url.trim()) {
      const checked = validateGitRemoteTarget(url.trim());
      if (!checked.ok) return { isRemote: true, alias: raw, error: checked.error };
      return { isRemote: true, alias: raw, url: checked.url, displayUrl: checked.displayUrl };
    }
  }

  if (GIT_URL_RE.test(raw) || isLocalGitRepoDir(raw)) {
    const checked = validateGitRemoteTarget(raw);
    if (!checked.ok) return { isRemote: true, error: checked.error };
    return { isRemote: true, alias: null, url: checked.url, displayUrl: checked.displayUrl };
  }
  return { isRemote: false };
}

/**
 * Execute `git` safely without shell interpolation or repo hooks.
 *
 * @param {string[]} args
 * @param {{ cwd?: string, env?: Record<string, string | undefined>, signal?: AbortSignal | null, gitExe?: string }} [opts]
 * @returns {Promise<{ stdout: string, stderr: string }>}
 * @feature subprocess
 * @boundary Runs shell-free `git` with `protocol.ext.allow=never`, null hooksPath, and non-interactive terminal guards.
 */
async function runGitSafe(args, opts = {}) {
  const nullDev = process.platform === 'win32' ? 'NUL' : '/dev/null';
  const env = { ...(opts.env || process.env) };
  for (const k of [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_INDEX_FILE',
    'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_COMMON_DIR',
    'GIT_NAMESPACE',
    'GIT_PREFIX',
    'GIT_CONFIG_PARAMETERS',
    'GIT_CONFIG_COUNT',
  ]) {
    delete env[k];
  }
  env.GIT_TERMINAL_PROMPT = '0';
  env.GCM_INTERACTIVE = 'never';
  const gitArgs = ['-c', `core.hooksPath=${nullDev}`, '-c', 'protocol.ext.allow=never', ...args];
  try {
    return await execFileAsync(opts.gitExe || 'git', gitArgs, {
      cwd: opts.cwd || os.tmpdir(),
      env,
      shell: false,
      windowsHide: true,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
      signal: opts.signal || undefined,
    });
  } catch (err) {
    const detail = redactGitDisplayTarget(err?.stderr || err?.message || String(err));
    throw Object.assign(new Error(`Git remote command failed: ${detail}`), {
      code: err?.code === 'ENOENT' ? 'GIT_MISSING' : 'GIT_REMOTE_FAILED',
    });
  }
}

/**
 * @param {string} workDir
 * @param {string} relPath
 * @returns {string}
 */
function safeRepoChild(workDir, relPath) {
  const abs = path.resolve(workDir, relPath);
  if (!isPathInsideDir(abs, workDir)) {
    throw Object.assign(new Error(`Unsafe path inside remote repository: ${relPath}`), { code: 'EACCES' });
  }
  return abs;
}

/**
 * Select which host alias to pull from when `--from-host` is omitted.
 *
 * @param {string} workDir
 * @param {string | null | undefined} requestedHost
 * @returns {string}
 */
function pickRemoteHost(workDir, requestedHost) {
  if (requestedHost) {
    const norm = normalizeHostAlias(requestedHost);
    if (!norm.ok) throw Object.assign(new Error(norm.error), { code: 'INVALID_OPTION' });
    return norm.value;
  }
  const manifestPath = safeRepoChild(workDir, 'manifest.json');
  const manifestRead = readRegularFileNoFollowSafe(manifestPath, { maxBytes: 1024 * 1024 });
  if (manifestRead.status === 'ok' && !manifestRead.truncated) {
    try {
      const m = JSON.parse(manifestRead.raw);
      const hosts = m?.hosts && typeof m.hosts === 'object' ? Object.entries(m.hosts) : [];
      hosts.sort((a, b) => String(b[1]?.updatedAt || '').localeCompare(String(a[1]?.updatedAt || '')));
      for (const [rawHost] of hosts) {
        const checked = normalizeHostAlias(rawHost);
        if (checked.ok) return checked.value;
      }
    } catch {
      // Fall back to directory scan if manifest.json is corrupt or missing.
    }
  }
  const hostsDir = safeRepoChild(workDir, 'hosts');
  if (!fs.existsSync(hostsDir)) {
    throw Object.assign(new Error('Remote setup repository contains no host snapshots under hosts/.'), { code: 'ENOENT' });
  }
  const entries = fs.readdirSync(hostsDir, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.isSymbolicLink());
  if (entries.length === 0) {
    throw Object.assign(new Error('Remote setup repository contains no host snapshots under hosts/.'), { code: 'ENOENT' });
  }
  if (entries.length === 1) return entries[0].name;
  return entries.map((e) => e.name).sort()[0];
}

/**
 * Clone a Git setup remote shallowly and read `hosts/<host>/profiles/<profile>.hmbundle`.
 *
 * @param {{ url: string, displayUrl: string }} remoteSpec
 * @param {{ fromHost?: string | null, profile?: string | null, signal?: AbortSignal | null, env?: Record<string, string | undefined>, gitExe?: string }} [opts]
 * @returns {Promise<{ rawBundle: string, host: string, profile: string, remoteDisplayUrl: string }>}
 * @feature backup-store
 * @boundary Clones a validated Git setup remote into an isolated 0700 temp directory and reads the requested profile bundle without following symlinks.
 */
export async function fetchBundleFromGitRemote(remoteSpec, opts = {}) {
  const profCheck = normalizeProfileName(opts.profile);
  if (!profCheck.ok) throw Object.assign(new Error(profCheck.error), { code: 'INVALID_OPTION' });
  const profile = profCheck.value;

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-clone-remote-'));
  try {
    try { fs.chmodSync(tmpRoot, 0o700); } catch { /* Windows ignores POSIX chmod */ }
    const workDir = path.join(tmpRoot, 'repo');
    await runGitSafe(['clone', '--depth', '1', '--', remoteSpec.url, workDir], opts);
    const realWorkDir = fs.realpathSync(workDir);
    const host = pickRemoteHost(realWorkDir, opts.fromHost);
    const bundleRel = path.posix.join('hosts', host, 'profiles', `${profile}.hmbundle`);
    const bundleAbs = safeRepoChild(realWorkDir, bundleRel);
    const anc = validateAncestorsNoSymlinkEscape(path.dirname(bundleAbs), realWorkDir);
    if (!anc.ok) {
      throw Object.assign(new Error(anc.error), { code: 'EACCES' });
    }
    const read = readRegularFileNoFollowSafe(bundleAbs, { maxBytes: MAX_BUNDLE_FILE_BYTES });
    if (read.status === 'missing') {
      throw Object.assign(
        new Error(`Profile "${profile}" for host "${host}" was not found in ${remoteSpec.displayUrl}.`),
        { code: 'ENOENT' }
      );
    }
    if (read.status !== 'ok' || read.truncated) {
      throw Object.assign(new Error(`Unable to read remote bundle for "${host}/${profile}" (${read.status}).`), {
        code: 'EIO',
      });
    }
    return { rawBundle: read.raw, host, profile, remoteDisplayUrl: remoteSpec.displayUrl };
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

/**
 * Push a Gold Setup bundle envelope to a private Git remote (`hosts/<host>/profiles/<profile>.hmbundle`).
 *
 * @param {{ url: string, displayUrl: string }} remoteSpec
 * @param {Record<string, any>} envelope
 * @param {{ host?: string | null, profile?: string | null, dryRun?: boolean, signal?: AbortSignal | null, env?: Record<string, string | undefined>, gitExe?: string }} [opts]
 * @returns {Promise<{ ok: true, host: string, profile: string, bundleRelPath: string, remoteDisplayUrl: string, pushed: boolean }>}
 * @feature backup-store
 * @boundary Clones, commits, and pushes an encoded setup bundle to a validated Git setup remote without shell interpolation.
 */
export async function pushBundleToGitRemote(remoteSpec, envelope, opts = {}) {
  const profCheck = normalizeProfileName(opts.profile);
  if (!profCheck.ok) throw Object.assign(new Error(profCheck.error), { code: 'INVALID_OPTION' });
  const hostCheck = normalizeHostAlias(opts.host);
  if (!hostCheck.ok) throw Object.assign(new Error(hostCheck.error), { code: 'INVALID_OPTION' });
  const profile = profCheck.value;
  const host = hostCheck.value;
  const bundleRelPath = `hosts/${host}/profiles/${profile}.hmbundle`;

  if (opts.dryRun) {
    return { ok: true, host, profile, bundleRelPath, remoteDisplayUrl: remoteSpec.displayUrl, pushed: false };
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-export-remote-'));
  try {
    try { fs.chmodSync(tmpRoot, 0o700); } catch { /* Windows ignores POSIX chmod */ }
    const workDir = path.join(tmpRoot, 'repo');
    await runGitSafe(['clone', '--depth', '1', '--', remoteSpec.url, workDir], opts);

    const realWorkDir = fs.realpathSync(workDir);
    const bundleAbs = safeRepoChild(realWorkDir, bundleRelPath);
    const anc = validateAncestorsNoSymlinkEscape(path.dirname(bundleAbs), realWorkDir);
    if (!anc.ok) {
      throw Object.assign(new Error(anc.error), { code: 'EACCES' });
    }
    fs.mkdirSync(path.dirname(bundleAbs), { recursive: true });
    const body = `${JSON.stringify(envelope, null, 2)}\n`;
    writeFileAtomic(bundleAbs, body, { mode: 0o600, mkdir: true, fsync: true, tmpPrefix: '.hm-bundle' });

    const manifestPath = safeRepoChild(workDir, 'manifest.json');
    let manifest = { schemaVersion: 1, hosts: {} };
    const prevManifest = readRegularFileNoFollowSafe(manifestPath, { maxBytes: 1024 * 1024 });
    if (prevManifest.status === 'ok' && !prevManifest.truncated) {
      try {
        const parsed = JSON.parse(prevManifest.raw);
        if (parsed && typeof parsed === 'object') manifest = { schemaVersion: 1, hosts: {}, ...parsed };
      } catch {
        // Recreate corrupt manifest cleanly.
      }
    }
    if (!manifest.hosts || typeof manifest.hosts !== 'object') manifest.hosts = {};
    const prevHost = manifest.hosts[host] && typeof manifest.hosts[host] === 'object' ? manifest.hosts[host] : {};
    const profiles = Array.isArray(prevHost.profiles) ? [...new Set([...prevHost.profiles, profile])].sort() : [profile];
    manifest.hosts[host] = {
      updatedAt: envelope.createdAt || new Date().toISOString(),
      latestProfile: profile,
      profiles,
    };
    writeFileAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, {
      mode: 0o600,
      mkdir: true,
      fsync: true,
      tmpPrefix: '.hm-manifest',
    });

    await runGitSafe(['add', '--', bundleRelPath, 'manifest.json'], { ...opts, cwd: workDir });
    const status = await runGitSafe(['status', '--porcelain'], { ...opts, cwd: workDir });
    const pushed = Boolean(status.stdout.trim());
    if (pushed) {
      await runGitSafe(
        ['-c', 'commit.gpgsign=false', '-c', 'user.name=harness-mgr', '-c', 'user.email=hm@local', 'commit', '-m', `chore(setup): update ${host}/${profile}`],
        { ...opts, cwd: workDir }
      );
      await runGitSafe(['push', 'origin', 'HEAD'], { ...opts, cwd: workDir });
    }
    return { ok: true, host, profile, bundleRelPath, remoteDisplayUrl: remoteSpec.displayUrl, pushed };
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}
