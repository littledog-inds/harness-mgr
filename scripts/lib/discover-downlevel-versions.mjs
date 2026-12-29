// Published stable releases only. Never turn a failed registry request into a coverage skip.
import { compareSemver } from '../../src/versions.js';
import { readResponseBytesLimited } from '../../src/registry.js';
import {
  createItemSandbox, executableInvocation, findHostExecutable, removeSandbox, runSubprocess,
} from '../discover-live-install-qa.mjs';
import { diagnosticCode } from './discover-upgrade-report.mjs';
import { classifyExecutionMode, MAX_CAPTURE_BYTES, normalizeCmdBase } from './discover-live-core.mjs';

const NAME = /^[a-z0-9][a-z0-9._-]{0,213}$/i;
const REPO = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_][a-z0-9_.-]{0,99}$/i;
const STABLE = /^(?:0|[1-9]\d{0,14})\.(?:0|[1-9]\d{0,14})\.(?:0|[1-9]\d{0,14})$/;
/** @param {string} reason */
const skip = (reason) => ({ status: /** @type {const} */ ('unpinnable'), reason });

/** Prefer the same package hm checks. A homepage or a GitHub stars repo alone is not an installer.
 * @param {any} item
 */
export function downlevelSource(item) {
  const action = item.sandboxInstall ?? item.defaultInstall ?? item.install;
  const cmd = normalizeCmdBase(action?.cmd);
  const args = Array.isArray(action?.args) ? action.args : [];
  const latest = item.latestSource;
  if (item.manualInstall) return skip('manual-install');
  let source = latest?.type;
  let name = latest?.pkg;
  if (item.skillRepo) {
    source = 'skill';
    name = item.skillRepo;
  } else if (source === 'github') {
    name = latest.repo;
  } else if (!source) {
    if (cmd === 'cargo' && args[0] === 'install') {
      source = 'crates';
      name = args[1];
    } else if (cmd === 'uv' && args[0] === 'tool' && args[1] === 'install') {
      source = 'pypi';
      name = args[2];
    } else if (item.npmPkg || cmd === 'npm') {
      source = 'npm';
      name = item.npmPkg || (typeof args.at(-1) === 'string' ? args.at(-1).replace(/@latest$/, '') : null);
    } else if (item.pypiPackage) {
      source = 'pypi';
      name = item.pypiPackage;
    } else if (item.githubRepo) {
      source = 'github';
      name = item.githubRepo;
    }
  }
  if (!['npm', 'pypi', 'crates', 'github', 'skill'].includes(source)) return skip('no-version-source');
  if (typeof name !== 'string') return skip('invalid-source');
  if (source === 'github' || source === 'skill') {
    if (!REPO.test(name)) return skip('invalid-source');
  } else if (source === 'npm' && name.startsWith('@')) {
    const parts = name.slice(1).split('/');
    if (parts.length !== 2 || !parts.every((part) => NAME.test(part))) return skip('invalid-source');
  } else if (!NAME.test(name)) return skip('invalid-source');
  return { status: /** @type {const} */ ('supported'), source, name };
}

/** @param {string} source @param {string} name */
function metadataUrl(source, name) {
  switch (source) {
    case 'npm': return `https://registry.npmjs.org/${encodeURIComponent(name).replaceAll('%40', '@')}`;
    case 'pypi': return `https://pypi.org/pypi/${name}/json`;
    case 'crates': return `https://crates.io/api/v1/crates/${name}`;
    case 'github': return `https://api.github.com/repos/${name}/releases?per_page=100`;
    case 'skill': return `https://api.github.com/repos/${name}/tags?per_page=100`;
    default: throw new Error('Unsupported registry');
  }
}

const record = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);

/** Return stable versions mapped to the original published spec, including a tag's v prefix.
 * @param {string} source @param {any} data
 */
function published(source, data) {
  const versions = new Map();
  const add = (ref, tag = false) => {
    if (typeof ref !== 'string') return;
    const v = tag ? ref.replace(/^v/, '') : ref;
    if (STABLE.test(v)) versions.set(v, ref);
  };
  let current;
  if (source === 'npm' && record(data?.versions)) {
    current = data['dist-tags']?.latest;
    for (const [v, info] of Object.entries(data.versions)) {
      if (!record(info) || (info.version !== undefined && info.version !== v)) return null;
      add(v);
    }
  } else if (source === 'pypi' && record(data?.releases)) {
    current = data.info?.version;
    if (typeof current !== 'string' || !Object.hasOwn(data.releases, current)) return null;
    for (const [v, files] of Object.entries(data.releases)) {
      if (!Array.isArray(files) || !files.every(record)) return null;
      if (files.some((file) => !file.yanked)) add(v);
    }
  } else if (source === 'crates' && Array.isArray(data?.versions)) {
    for (const row of data.versions) if (!row?.yanked) add(row?.num);
    current = data.crate?.max_stable_version;
  } else if (source === 'github' && Array.isArray(data)) {
    for (const row of data) if (!row?.draft && !row?.prerelease) add(row?.tag_name, true);
  } else if (source === 'skill' && Array.isArray(data)) {
    for (const row of data) add(row?.name, true);
  } else return null;

  const sorted = [...versions.keys()].sort((a, b) => compareSemver(b, a));
  if (source !== 'npm' && source !== 'pypi') current ??= sorted[0];
  else if (typeof current !== 'string') return null;
  return { current, versions, sorted };
}

/** @typedef {{runCmd?: typeof runSubprocess, hostEnv?: Record<string,string|undefined>, signal?: AbortSignal}} GitOptions */

/** GitHub can signal a secondary limit in the message alone. Never log the body.
 * @param {Response} res */
async function shouldCheckGitTags(res) {
  const limited = res.status === 429 || (res.status === 403 &&
    (res.headers?.get('x-ratelimit-remaining') === '0' || res.headers?.has('retry-after')));
  if (limited || res.status !== 403) {
    await res.body?.cancel();
    return limited || (res.status >= 500 && res.status <= 599);
  }
  if (!res.body) return false;
  const body = await readResponseBytesLimited(res, 8192);
  if (!body.ok) return false;
  try {
    const message = JSON.parse(new TextDecoder().decode(body.bytes))?.message;
    return typeof message === 'string' && /secondary rate limit|API rate limit exceeded/i.test(message);
  } catch {
    return false; // A non-JSON 403 is not evidence of throttling.
  }
}

// Public Git refs are independent of the API quota. Only a complete listing proves a repo has no tags.
/** @param {any} item @param {string} name @param {GitOptions} opts @param {number} deadline */
async function gitSkillTags(item, name, { runCmd = runSubprocess, hostEnv, signal }, deadline) {
  const git = findHostExecutable('git', { hostEnv });
  if (!git) return { reason: 'missing-toolchain' };
  const { root, env, layout } = createItemSandbox({ item, modeInfo: classifyExecutionMode(item), hostEnv });
  let result;
  let cleaned;
  try {
    env.GIT_TERMINAL_PROMPT = '0';
    env.GIT_CONFIG_NOSYSTEM = '1';
    env.GIT_CEILING_DIRECTORIES = root;
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY']) {
      if (env[key]?.includes('@')) delete env[key];
    }
    const timeoutMs = deadline - Date.now();
    if (timeoutMs > 0) {
      env.GIT_CONFIG_COUNT = '1';
      env.GIT_CONFIG_KEY_0 = 'http.followRedirects';
      env.GIT_CONFIG_VALUE_0 = 'false';
      const args = ['ls-remote', '--tags', '--refs', '--', `https://github.com/${name}.git`];
      const call = executableInvocation(git, args, env, process.platform);
      result = await runCmd(call.command, call.args, {
        env, cwd: layout.work, timeoutMs, windowsVerbatimArguments: call.windowsVerbatimArguments, signal,
      });
    }
  } finally {
    cleaned = await removeSandbox(root, { onError: () => {} });
  }
  if (!cleaned) return { reason: 'cleanup' };
  if (!result || result.timedOut) return { reason: 'registry-timeout' };
  if (result.code !== 0) {
    return { reason: 'registry-unavailable', exitCode: result.code, diagnostic: diagnosticCode(result) };
  }
  if (result.stdout.length >= MAX_CAPTURE_BYTES) return { reason: 'invalid-metadata' };
  return { stdout: result.stdout };
}

/**
 * Use the oldest stable release within the requested window below the registry's current
 * version. Ignore higher versions on other channels. Never invent a missing patch number.
 * @param {any} item
 * @param {GitOptions & {maxAgeReleases?: number, fetchImpl?: typeof fetch}} [opts]
 */
export async function resolveDownlevelVersion(item, opts = {}) {
  const { maxAgeReleases = 1, fetchImpl = fetch, signal } = opts;
  if (!Number.isSafeInteger(maxAgeReleases) || maxAgeReleases < 1) throw new RangeError('Invalid release window');
  const spec = downlevelSource(item);
  if (spec.status !== 'supported') return spec;
  const { source, name } = spec;
  let httpStatus;
  const failure = (reason) => ({ status: /** @type {const} */ ('failed'), source, reason,
    ...(httpStatus && reason !== 'cancelled' ? { httpStatus } : {}) });
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const timeoutMs = 30_000;
  const deadline = Date.now() + timeoutMs;
  const timer = setTimeout(cancel, timeoutMs);
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    signal?.throwIfAborted();
    const res = await fetchImpl(metadataUrl(source, name), {
      redirect: 'error',
      signal: controller.signal,
      headers: {
        'User-Agent': 'harness-mgr-discovery-qa (https://github.com/littledog-inds/harness-mgr)',
        Accept: source === 'npm' ? 'application/vnd.npm.install-v1+json' : 'application/json',
      },
    });
    if (!res.ok) {
      httpStatus = res.status;
      if (source !== 'skill') {
        await res.body?.cancel();
        controller.signal.throwIfAborted();
        return failure('registry-http');
      }
      const retry = await shouldCheckGitTags(res);
      controller.signal.throwIfAborted();
      if (!retry) return failure('registry-http');
      const refs = await gitSkillTags(item, name, { ...opts, signal: controller.signal }, deadline);
      controller.signal.throwIfAborted();
      if ('reason' in refs) return { ...failure(refs.reason), ...refs };
      // Only a successful, untruncated command can establish that the repository has no tags.
      if (refs.stdout === '') return selectRelease(spec, [], maxAgeReleases);
      const pin = resolveSkillRefs(spec, refs.stdout, maxAgeReleases);
      return pin.status === 'failed' ? { ...pin, httpStatus: res.status } : pin;
    }
    return selectRelease(spec, await res.json(), maxAgeReleases);
  } catch {
    if (signal?.aborted) return failure('cancelled');
    return failure(controller.signal.aborted ? 'registry-timeout' : 'registry-unavailable');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}

/** Parse only complete git ls-remote --tags --refs records. Never use a ref as an
 * installer argument until it passes the same stable-version filter as API tags.
 * @param {{source:string, name:string}} spec @param {string} stdout @param {number} [maxAgeReleases]
 */
export function resolveSkillRefs(spec, stdout, maxAgeReleases = 1) {
  const tags = [];
  const invalid = { status: /** @type {const} */ ('failed'), source: 'skill', reason: 'invalid-metadata' };
  if (spec.source !== 'skill' || !Number.isSafeInteger(maxAgeReleases) || maxAgeReleases < 1) return invalid;
  if (stdout.length >= MAX_CAPTURE_BYTES || !stdout.endsWith('\n')) return invalid;
  for (const line of stdout.split(/\r?\n/).slice(0, -1)) {
    // Git forbids ASCII spaces and controls, but permits Unicode whitespace in refs.
    const match = /^(?:[a-f0-9]{40}|[a-f0-9]{64})\trefs\/tags\/([^\x00-\x20\x7f]+)$/.exec(line);
    if (!match) return invalid;
    tags.push({ name: match[1] });
  }
  return selectRelease(spec, tags, maxAgeReleases);
}

/** @param {{source:string, name:string}} spec @param {any} data @param {number} maxAgeReleases */
function selectRelease({ source, name }, data, maxAgeReleases) {
  const failure = (reason) => ({ status: /** @type {const} */ ('failed'), source, reason });
  const catalog = published(source, data);
  if (!catalog) return failure('invalid-metadata');
  const { current, sorted, versions } = catalog;
  if (STABLE.test(current) && source === 'npm' && !versions.has(current)) return failure('invalid-metadata');
  if (!versions.has(current)) return { ...skip('no-stable-current'), source };
  const older = sorted.slice(sorted.indexOf(current) + 1);
  if (!older.length) return { ...skip('no-prior-release'), source };
  const age = Math.min(maxAgeReleases, older.length);
  const prior = older[age - 1];
  return { status: /** @type {const} */ ('resolved'), source, name, current, prior, ref: versions.get(prior), age,
    ...(source === 'skill' ? { currentRef: versions.get(current) } : {}) };
}
