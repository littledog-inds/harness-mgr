#!/usr/bin/env node
// Contributor QA for trusted catalog packages on disposable hosts. #1185 isolates state and
// probes, not arbitrary code run by third-party packages. Never log their output or paths.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { writeFileAtomic } from '../src/fs-safe.js';
import { IS_WSL } from '../src/platform.js';
import { isConfinedToSandbox } from '../src/sandbox-probes.js';
import { parseVersionString } from '../src/scanner.js';
import { buildSafeCmdBatchArgs, resolveWindowsCmdExe, resolveWindowsPowerShellExe } from '../src/updater.js';
import {
  createItemSandbox, findHostExecutable, probePosixProcessSnapshot, removeSandbox,
  MAX_CAPTURE_BYTES, runSubprocess, terminateAllLiveChildren,
} from './discover-live-install-qa.mjs';
import {
  buildSandboxBinDirs, categoryToDiscoverCliArg, classifyExecutionMode, DEFAULT_TIMEOUT_MS, filterAndShardCatalog,
  loadDiscoverCatalogForPlatform, parseShardSpec,
} from './lib/discover-live-core.mjs';
import { downlevelSource, resolveDownlevelVersion, resolveSkillRefs } from './lib/discover-downlevel-versions.mjs';
import { checkUpdateOne, statusById } from './lib/downlevel-oracle.mjs';

import {
  cacheUvLspVersion, checkPackageShims, checkSkills, checkWiring, refreshUvLaunchers, seedWiring, taggedSkills,
} from './lib/discover-upgrade-wiring.mjs';
import { diagnosticCode, upgradeReport, upgradeMarkdown } from './lib/discover-upgrade-report.mjs';

const HM = fileURLToPath(new URL('../bin/hm.js', import.meta.url));
const USAGE = `Usage: node scripts/discover-live-upgrade-qa.mjs [options]
  --category harnesses|cli|utilities|mcps|lsps|skills|all (default harnesses)
  --only id[,id...]              Repeatable catalog ID filter
  --shard k/n                    Round-robin shard after filtering, starting at 1
  --max-age-releases n           Oldest of up to n prior stable versions (default 1)
  --out dir                      Write report.json + summary.md (0600)
  --dry-run                      Offline plan without downloads, installs or updates
  -h, --help                     Print help
Live runs execute upstream packages. Use a disposable host.
`;

/** @param {string[]} argv */
export function parseUpgradeArgs(argv) {
  const { values } = parseArgs({ args: argv, strict: true, allowPositionals: false, options: {
    category: { type: 'string', default: 'harnesses' },
    only: { type: 'string', multiple: true },
    shard: { type: 'string' },
    'max-age-releases': { type: 'string', default: '1' },
    out: { type: 'string' },
    'dry-run': { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  } });
  const only = (values.only || []).flatMap((s) => s.split(',')).map((s) => s.trim().toLowerCase());
  const age = values['max-age-releases'];
  if (!['all', 'harnesses', 'cli', 'utilities', 'mcps', 'lsps', 'skills'].includes(values.category) || only.some((id) => !id) ||
      !/^[1-9]\d*$/.test(age) || !Number.isSafeInteger(Number(age)) ||
      (values.out !== undefined && !values.out.trim())) throw new Error('Invalid upgrade options');
  return {
    category: values.category === 'cli' ? 'harnesses' : values.category,
    only, shard: values.shard === undefined ? null : parseShardSpec(values.shard),
    maxAgeReleases: Number(age), dryRun: Boolean(values['dry-run']), out: values.out, help: values.help,
  };
}

/** @param {any} item */
function seedSource(item) {
  const spec = downlevelSource(item);
  if (spec.status !== 'supported') return spec;
  // Some native installers use npm only as a version feed. Only seed recognized owners.
  if (item.qaCategory === 'skills' && spec.source === 'skill' && item.skillIds?.length &&
      item.sandboxInstall?.cmd === 'npx') return spec;
  if (item.qaCategory !== 'harnesses' && (
    (spec.source === 'npm' && item.npmPkg === spec.name && item.sandboxInstall?.cmd === 'npm') ||
    (spec.source === 'pypi' && item.sandboxInstall?.cmd === 'uv' && item.sandboxInstall.args[2] === spec.name)
  )) return spec;
  if (spec.source === 'npm' && item.npmPackages?.includes(spec.name)) return spec;
  if (spec.source === 'pypi' && item.pypiPackage === spec.name && item.sandboxInstall?.cmd === 'uv') return spec;
  return { status: /** @type {const} */ ('unpinnable'), source: spec.source, reason: 'no-isolated-pin-installer' };
}

/** @param {any} entry @param {string} expected @param {string} current */
function matchesVersion(entry, expected, current) {
  return entry?.installedVersion === expected && entry.latestVersion === current &&
    entry.updateStatus === (expected === current ? 'up-to-date' : 'outdated');
}

/** Discover normally omits installed CLIs. If listed, they must be marked installed.
 * Check status and the single-target preview independently against the registry.
 * @param {{id: string, expected: string, current: string, entry: any, discover: any, preview: any}} observation
 */
export function checkUpgradeObservation({ id, expected, current, entry, discover, preview }) {
  if (entry?.id !== id || entry.installed !== true || entry.inPath !== true ||
      !matchesVersion(entry, expected, current)) return 'status-version';
  if (!Array.isArray(entry.duplicates) || entry.duplicates.length) return 'duplicate-install';
  if (!Array.isArray(discover) || discover.some((it) => !it?.id || (it.id === id &&
      (it.alreadyInstalled !== true || (it.updateStatus && !matchesVersion(it, expected, current)))))) {
    return 'discover-install';
  }
  return checkPreview(id, 'harness', expected, current, preview, entry.updateAction, entry);
}

function checkPreview(id, kind, expected, current, preview, action, entry) {
  if (preview?.scope !== 'target' || preview.ok !== true || preview.checkOnly !== true || preview.dryRun !== true ||
      preview.id !== id || preview.kind !== kind || !matchesVersion(preview, expected, current) ||
      Boolean(preview.alreadyUpToDate) !== (expected === current)) return 'check-version';
  if (!action?.cmd || entry?.pinnedVersion || entry?.ignored || !Array.isArray(action.args) ||
      !Array.isArray(preview.planned) || preview.planned.length !== 1) return 'no-update-action';
  for (const target of [preview, preview.planned[0]]) {
    if (target?.id !== id || target.kind !== kind || target.cmd !== action.cmd ||
        !Array.isArray(target.args) || target.args.length !== action.args.length ||
        target.args.some((arg, i) => typeof arg !== 'string' || arg !== action.args[i]) ||
        !matchesVersion(target, expected, current) ||
        (target.alreadyUpToDate ?? false) !== (expected === current)) return 'no-update-action';
  }
  return null;
}

// Status exposes individual utilities and skills, but only counts for MCPs and LSPs.
// For those servers, require the item-specific Discover entry and the on-disk wiring too.
export function checkExtraObservation({ item, expected, current, status, discover, preview, missing, npmPrefix }) {
  const { id, discoverKind: kind } = item;
  const matches = Array.isArray(discover) ? discover.filter((d) => d?.id === id) : [];
  const row = matches[0];
  if (matches.length !== 1 || row.alreadyInstalled !== true || row.discoverKind !== kind ||
      row.partialMatch || (row.updateStatus && !matchesVersion(row, expected, current))) return 'discover-install';
  if ((kind === 'mcp' || kind === 'skill') &&
      (!Array.isArray(row.configuredHarnesses) || !row.configuredHarnesses.includes('claude'))) return 'discover-wiring';
  if (kind === 'mcp' || kind === 'lsp') {
    const count = status?.ecosystemSummary?.[item.qaCategory];
    if (!Number.isInteger(count) || count < 1) return 'status-server';
  }
  const entry = statusById(status?.utilities).get(id);
  if (kind === 'utility' && (entry?.installed !== true || entry.inPath !== true || entry.duplicates?.length ||
      !matchesVersion({ ...entry, installedVersion: entry.version }, expected, current))) return 'status-version';
  if (missing && (kind === 'mcp' || kind === 'skill') && preview?.code === 'NOT_INSTALLED') return null;
  const spec = downlevelSource(item);
  if (spec.status !== 'supported') return 'wrong-package';
  let action;
  if (spec.source === 'npm') {
    const prefix = preview?.args?.[2] === '--prefix' && npmPrefix ? ['--prefix', npmPrefix] : [];
    action = { cmd: 'npm', args: ['install', '-g', ...prefix, spec.name + '@latest'] };
  } else if (spec.source === 'pypi') {
    action = { cmd: 'uv', args: ['tool', 'upgrade', spec.name] };
  } else if (spec.source === 'skill') {
    action = { cmd: 'npx', args: item.sandboxInstall.args };
  }
  if (kind === 'utility' && (entry.updateAction?.cmd !== action?.cmd ||
      !isDeepStrictEqual(entry.updateAction?.args, action?.args))) return 'wrong-package';
  return checkPreview(id, kind, expected, current, preview, action, entry);
}

/** @param {string} file @param {string[]} args @param {Record<string,string>} env @param {string} platform */
export function executableInvocation(file, args, env, platform) {
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(file)) {
    const cmd = resolveWindowsCmdExe({ env });
    if (!cmd || [file, ...args].some((a) => /[%!"\r\n]/.test(a))) throw new Error('Unsafe Windows batch path');
    return { command: cmd, args: buildSafeCmdBatchArgs(file, args), windowsVerbatimArguments: true };
  }
  if (platform === 'win32' && /\.ps1$/i.test(file)) {
    const ps = resolveWindowsPowerShellExe({ env });
    if (!ps) throw new Error('No trusted PowerShell');
    return { command: ps, args: ['-NoProfile', '-NonInteractive', '-File', file, ...args] };
  }
  return { command: file, args };
}

/**
 * Check each alias and shim, even if hm inferred the version from a package manifest.
 * Accept Windows companion launchers in one directory only when they all agree.
 * @param {any} item @param {ReturnType<typeof createItemSandbox>} sb
 * @param {string} activePath @param {string} expected @param {Function} run
 */
async function checkShims(item, sb, activePath, expected, run) {
  const win = process.platform === 'win32';
  const key = (p) => win ? path.normalize(p).toLowerCase() : path.normalize(p);
  if (!isConfinedToSandbox(activePath, sb.root, sb.root)) return 'unconfined-active-path';
  let found = false;
  const dirs = new Set();
  for (const dir of [...buildSandboxBinDirs(sb.layout), sb.layout.toolchainsBin]) {
    if (!isConfinedToSandbox(dir, sb.root, sb.root)) return 'unconfined-bin';
    for (const name of item.commands) {
      if (!/^[a-z0-9][a-z0-9_-]*$/i.test(name)) return 'invalid-command';
      for (const ext of win ? ['.exe', '.cmd', '.bat', '.ps1'] : ['']) {
        const file = path.join(dir, name + ext);
        if (!fs.lstatSync(file, { throwIfNoEntry: false })) continue;
        const real = fs.realpathSync.native(file);
        if (!isConfinedToSandbox(real, sb.root, sb.root) || !fs.statSync(real).isFile()) return 'unconfined-shim';
        dirs.add(key(dir));
        if (key(file) === key(activePath)) found = true;
        const result = await run(real, ['--version']);
        if (parseVersionString(result.stdout + '\n' + result.stderr) !== expected) return 'stale-shim';
      }
    }
  }
  if (!found) return 'missing-shim';
  return dirs.size === 1 ? null : 'duplicate-shim';
}

/** @typedef {{runCmd?: typeof runSubprocess, fetchImpl?: typeof fetch, signal?: AbortSignal,
 * dryRun?: boolean, maxAgeReleases?: number, hostEnv?: Record<string,string|undefined>}} Options */

/** @param {any} item @param {Options} [opts] */
export async function exerciseUpgrade(item, opts = {}) {
  const { runCmd = runSubprocess, signal, hostEnv } = opts;
  const { id } = item;
  const spec = seedSource(item);
  if (spec.status !== 'supported') return { id, ...spec };
  if (opts.dryRun) return { id, status: 'dry-run', source: spec.source };
  const initial = await resolveDownlevelVersion(item, opts);
  const { source, name } = spec;
  const useGit = source === 'skill' && initial.status === 'failed' && initial.reason === 'registry-http';
  if (initial.status !== 'resolved' && !useGit) return { id, ...initial };
  const reportBase = (pin) => pin.status === 'resolved'
    ? { id, source, prior: pin.prior, current: pin.current, age: pin.age }
    : { id, source };
  let base = reportBase(initial);
  let coverage = 'failed-downlevel-install';
  let exitCode;
  let diagnostic;
  const fail = (reason) => ({ ...base, status: 'failed', coverage, reason, exitCode, diagnostic });
  let stage = 'sandbox';
  /** @type {ReturnType<typeof createItemSandbox>} */
  let sb;
  let cleaned = true;
  const lifecycle = async () => {
    signal?.throwIfAborted();
    const modeInfo = classifyExecutionMode(item);
    // Use only the toolchain for this seed, never the catalog's native installer.
    modeInfo.installCmd = source === 'skill' ? 'npx' : source === 'npm' ? 'npm' : 'uv';
    sb = createItemSandbox({ item, modeInfo, hostEnv });
    const { env, layout } = sb;
    // Never forward authenticated proxy URLs to package lifecycle scripts.
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY']) {
      if (env[key]?.includes('@')) delete env[key];
    }
    if (source === 'pypi') env.UV_TOOL_BIN_DIR = layout.localBin;
    const wiring = seedWiring(item, layout);
    const kind = item.qaCategory === 'harnesses' ? 'harness' : item.discoverKind;
    const canReinstall = kind === 'mcp' || kind === 'skill';
    const run = async (file, args, allowMissing = false) => {
      signal?.throwIfAborted();
      const call = executableInvocation(file, args, env, process.platform);
      const result = await runCmd(call.command, call.args, {
        env, cwd: layout.work, timeoutMs: DEFAULT_TIMEOUT_MS, windowsVerbatimArguments: call.windowsVerbatimArguments,
      });
      if (allowMissing && !result.timedOut && result.code === 1 && result.json?.ok === false &&
          result.json.code === 'NOT_INSTALLED') return result;
      if (result.timedOut || result.code !== 0) {
        exitCode = result.code;
        diagnostic = diagnosticCode(result);
        if (result.timedOut) stage = stage === 'registry-unavailable' ? 'registry-timeout' : stage + '-timeout';
        throw new Error('Command failed');
      }
      return result;
    };
    const hm = (...args) => run(process.execPath, [HM, ...args, '--json']);
    stage = 'seed';
    const pm = findHostExecutable(modeInfo.installCmd, { hostEnv: env });
    if (!pm) return fail('missing-toolchain');
    const git = source === 'skill' ? findHostExecutable('git', { hostEnv: env }) : null;
    if (source === 'skill' && !git) return fail('missing-toolchain');
    if (git) env.GIT_TERMINAL_PROMPT = '0';
    const remote = `https://github.com/${name}.git`;
    /** @type {Awaited<ReturnType<typeof resolveDownlevelVersion>>} */
    let pin = initial;
    // Public Git refs remain available when the unauthenticated tags API is rate limited.
    if (useGit) {
      stage = 'registry-unavailable';
      const refs = await run(git, ['ls-remote', '--tags', '--refs', '--', remote]);
      signal?.throwIfAborted();
      if (refs.stdout.length >= MAX_CAPTURE_BYTES) return fail('invalid-metadata');
      pin = resolveSkillRefs(spec, refs.stdout, opts.maxAgeReleases);
      base = reportBase(pin);
      stage = 'seed';
    }
    if (pin.status !== 'resolved') return { id, ...pin };
    const { prior, current } = pin;
    const tags = new Map();
    const installTag = (version) => {
      const selection = item.skillSelector ? ['--skill', item.skillSelector] : ['--all'];
      return run(pm, ['--yes', '--package=skills', 'skills', 'add', path.join(layout.work, version), ...selection, '-g', '-y']);
    };
    if (source === 'skill') {
      for (const [version, ref] of [[prior, pin.ref], [current, pin.currentRef]]) {
        const dir = path.join(layout.work, version);
        await run(git, ['clone', '--depth', '1', '--branch', ref, '--', remote, dir]);
        const head = await run(git, ['-C', dir, 'rev-parse', 'HEAD', `refs/tags/${ref}^{commit}`]);
        const hashes = head.stdout.trim().split(/\s+/);
        if (hashes.length !== 2 || hashes[0] !== hashes[1]) return fail('wrong-skill-tag');
        tags.set(version, taggedSkills(dir, item.skillIds));
      }
      // Some repositories added skills on the default branch after both releases.
      if (!tags.get(prior) && !tags.get(current)) {
        return { ...base, status: 'unpinnable', reason: 'no-skill-manifests' };
      }
      if ([prior, current].some((v) => tags.get(v)?.size !== item.skillIds.length)) return fail('incomplete-skill-tag');
      if (isDeepStrictEqual(tags.get(prior), tags.get(current))) {
        return { ...base, status: 'unpinnable', reason: 'indistinguishable-skill-tags' };
      }
      await installTag(prior);
    } else if (source === 'npm') {
      const peers = id === 'lsp-typescript' ? ['typescript'] : [];
      await run(pm, ['install', '-g', ...peers, `${name}@${prior}`]);
    } else {
      // uv persists tool install constraints. Keep an unconstrained receipt and downgrade
      // only the sandbox venv so a normal "uv tool upgrade" can reach current.
      await run(pm, ['tool', 'install', name]);
      await run(pm, ['pip', 'install', '--python', path.join(layout.uvToolDir, name), `${name}==${prior}`]);
      if (process.platform === 'win32' && kind !== 'harness') refreshUvLaunchers(layout, name);
    }

    const previousBins = new Set();
    const observe = async (phase, expected) => {
      stage = phase + '-wiring';
      const changed = checkWiring(layout, wiring);
      if (changed) return { reason: phase + '-' + changed };
      if (kind !== 'harness' && kind !== 'skill') {
        stage = phase + '-shims';
        let observed;
        if (source === 'pypi') {
          const info = await run(pm, ['pip', 'show', '--python', path.join(layout.uvToolDir, name), name]);
          observed = /^Version: (\S+)\r?$/m.exec(info.stdout)?.[1];
          if (observed !== expected) return { reason: phase + '-stale-package' };
        }
        const problem = checkPackageShims(item, layout, pin, expected, null, previousBins);
        if (phase === 'before' && problem === 'package-only-utility') return { unpinnable: problem };
        if (problem) return { reason: phase + '-' + problem };
        if (kind === 'lsp' && observed) cacheUvLspVersion(layout, item.checkCmd, observed);
      }
      if (phase === 'before') coverage = 'failed-outdated-detect';
      stage = phase + '-status';
      const status = await hm('status', '--fresh', '--no-desktop');
      if (kind === 'skill') {
        stage = phase + '-wiring';
        const problem = checkSkills(item, layout, status.json, tags.get(expected));
        if (problem) return { reason: phase + '-' + problem };
      }
      stage = phase + '-discover';
      const discover = await hm('discover', categoryToDiscoverCliArg(item.qaCategory), '--limit', 'all');
      stage = phase + '-check';
      const preview = await run(process.execPath, [HM, 'update', id, '--check', '--json'], canReinstall);
      if (kind !== 'harness') {
        const reason = checkExtraObservation({ item, expected, current, status: status.json,
          discover: discover.json, preview: preview.json, missing: preview.code === 1, npmPrefix: layout.npmPrefix });
        if (reason) return { reason: phase + '-' + reason };
        if (kind === 'utility') {
          stage = phase + '-shims';
          const active = statusById(status.json.utilities).get(id).activePath;
          if (!isConfinedToSandbox(active, layout.root, layout.root) || checkPackageShims(item, layout, pin, expected, active, previousBins)) {
            return { reason: phase + '-active-path' };
          }
          const probe = await run(active, ['--version']);
          if (parseVersionString(probe.stdout + '\n' + probe.stderr) !== expected) return { reason: phase + '-stale-shim' };
        }
        return { missing: preview.code === 1, reason: null };
      }
      const entry = statusById(status.json?.harnesses).get(id);
      const problem = checkUpgradeObservation({
        id, expected, current, entry, discover: discover.json, preview: preview.json,
      });
      stage = phase + '-shims';
      const reason = problem || await checkShims(item, sb, entry.activePath, expected, run);
      return { entry, reason: reason && phase + '-' + reason };
    };
    const before = await observe('before', prior);
    if (before.unpinnable) return { ...base, status: 'unpinnable', reason: before.unpinnable };
    if (before.reason) return fail(before.reason);
    coverage = 'failed-upgrade';
    stage = 'update';
    // If an MCP or skill has no update target, test the supported reinstall path too,
    // but never count it as a successful update or hide an arbitrary --check failure.
    let update;
    if (before.missing && kind === 'skill') {
      // hm install uses the default branch, which may already be ahead of the target.
      await installTag(current);
    } else {
      update = before.missing
        ? await hm('install', id, '--force', '--yes', '--harnesses', 'claude')
        : await hm('update', id);
      const { json } = update;
      if (json?.ok !== true || json.id !== id || json.code !== 0 ||
          (before.missing ? json.verified !== true : json.kind !== kind)) return fail('update-result');
    }
    coverage = 'stale-after-upgrade';
    const after = await observe('after', current);
    if (kind === 'harness') {
      const violations = checkUpdateOne({ id, code: update.code, json: update.json, before: before.entry, after: after.entry, target: current });
      if (violations.length) return fail(violations[0].id);
    }
    if (after.reason) return fail(after.reason);
    if (before.missing || after.missing) {
      coverage = before.missing ? 'failed-outdated-detect' : 'stale-after-upgrade';
      diagnostic = 'NOT_INSTALLED';
      return { ...fail('unsupported-update-target'), reinstallVerified: Boolean(before.missing) };
    }
    return { ...base, status: 'passed' };
  };
  let result;
  try {
    result = await lifecycle();
  } catch {
    result = fail(signal?.aborted ? 'cancelled' : stage);
  } finally {
    if (sb) cleaned = await removeSandbox(sb.root, { onError: () => {} });
  }
  return cleaned ? result : fail('cleanup');
}

/** @param {string[]} argv @param {Options & {stdout?: Function, stderr?: Function}} [deps] */
export async function main(argv, deps = {}) {
  const { stdout = (s) => process.stdout.write(s), stderr = (s) => process.stderr.write(s) } = deps;
  let opts;
  try {
    opts = parseUpgradeArgs(argv);
  } catch {
    stderr(USAGE);
    return 2;
  }
  if (opts.help) {
    stdout(USAGE);
    return 0;
  }
  const selected = (i) => i.qaCategory !== 'apps' && (opts.category === 'all' || i.qaCategory === opts.category);
  const catalog = loadDiscoverCatalogForPlatform().filter(selected);
  // A dispatch can name a valid item available on only some matrix hosts.
  const allCatalogIds = opts.only.length ? new Set(['linux', 'darwin', 'win32'].flatMap((platform) =>
    loadDiscoverCatalogForPlatform({ platform, isWsl: false }).filter(selected).map((i) => i.id))) : null;
  const { items, unknownIds, inapplicableIds } = filterAndShardCatalog(catalog, { ...opts, allCatalogIds });
  if (unknownIds.length) {
    stderr('Unknown or unavailable catalog ID for this platform.\n');
    return 2;
  }
  if (!opts.dryRun && !deps.runCmd && process.platform !== 'win32' && !probePosixProcessSnapshot().ok) {
    stderr('Cannot safely clean up subprocesses.\n');
    return 1;
  }
  const controller = new AbortController();
  const stop = () => {
    controller.abort();
    terminateAllLiveChildren();
  };
  const results = [];
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    for (const item of items) {
      const result = await exerciseUpgrade(item, { ...deps, ...opts, signal: controller.signal });
      results.push({ ...result, category: item.qaCategory });
      if (controller.signal.aborted) return 130;
    }
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
  const ok = !results.some((r) => r.status === 'failed');
  const report = upgradeReport({
    schemaVersion: 1, platform: process.platform, isWsl: IS_WSL, dryRun: opts.dryRun,
    shard: opts.shard, maxAgeReleases: opts.maxAgeReleases, ok, inapplicableIds, results,
  });
  const text = JSON.stringify(report, null, 2) + '\n';
  if (opts.out) {
    const requested = path.resolve(opts.out);
    fs.mkdirSync(requested, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(requested).isSymbolicLink()) throw new Error('Invalid output directory');
    const dir = fs.realpathSync.native(requested);
    writeFileAtomic(path.join(dir, 'report.json'), text, { mode: 0o600 });
    writeFileAtomic(path.join(dir, 'summary.md'), upgradeMarkdown(report), { mode: 0o600 });
  }
  stdout(text);
  return ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, () => {
    process.stderr.write('Discovery upgrade QA failed. Check the sandbox and output directory.\n');
    process.exitCode = 1;
  });
}
