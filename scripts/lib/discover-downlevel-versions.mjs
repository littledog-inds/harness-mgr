// Published stable releases only. Never turn a failed registry request into a coverage skip.
import { compareSemver } from '../../src/versions.js';
import { normalizeCmdBase } from './discover-live-core.mjs';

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

/** Parse only complete git ls-remote --tags --refs output. An empty listing is valid.
 * @param {string} stdout
 */
function gitTags(stdout) {
  if (!stdout) return [];
  if (!stdout.endsWith('\n')) return null;
  const tags = [];
  for (const line of stdout.split(/\r?\n/).slice(0, -1)) {
    const match = /^(?:[0-9a-f]{40}|[0-9a-f]{64})\trefs\/tags\/([^\x00-\x20\x7f]+)$/.exec(line);
    if (!match) return null;
    tags.push({ name: match[1] });
  }
  return tags;
}

/**
 * Use the oldest stable release within the requested window below the registry's current
 * version. Ignore higher versions on other channels. Never invent a missing patch number.
 * @param {any} item
 * @param {{maxAgeReleases?: number, fetchImpl?: typeof fetch, signal?: AbortSignal,
 * listSkillTags?: (repo: string, timeoutMs: number, signal: AbortSignal) => Promise<string | null>}} [opts]
 */
export async function resolveDownlevelVersion(item, { maxAgeReleases = 1, fetchImpl = fetch, signal, listSkillTags } = {}) {
  if (!Number.isSafeInteger(maxAgeReleases) || maxAgeReleases < 1) throw new RangeError('Invalid release window');
  const spec = downlevelSource(item);
  if (spec.status !== 'supported') return spec;
  const { source, name } = spec;
  const failure = (reason) => ({ status: /** @type {const} */ ('failed'), source, reason });
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const timeoutMs = 30_000;
  const deadline = performance.now() + timeoutMs;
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
    let data;
    if (res.ok) {
      data = await res.json();
    } else {
      await res.body?.cancel();
      controller.signal.throwIfAborted();
      // Anonymous GitHub API quotas are shared across runners. Git advertises the
      // same skill tags without a token, but cannot substitute for release metadata.
      const transient = [403, 408, 429].includes(res.status) || res.status >= 500;
      if (source !== 'skill' || !transient || !listSkillTags) return failure('registry-http');
      const remaining = Math.floor(deadline - performance.now());
      if (remaining <= 0) return failure('registry-timeout');
      const stdout = await listSkillTags(name, remaining, controller.signal);
      controller.signal.throwIfAborted();
      if (stdout === null) return failure('registry-http');
      data = gitTags(stdout);
    }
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
  } catch {
    if (signal?.aborted) return failure('cancelled');
    return failure(controller.signal.aborted ? 'registry-timeout' : 'registry-unavailable');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}
