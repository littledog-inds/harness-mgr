#!/usr/bin/env node
// Contributor QA for trusted catalog packages on disposable hosts. #1185 isolates state and
// probes, not arbitrary code run by third-party packages. Never log their output or paths.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { writeFileAtomic } from '../src/fs-safe.js';
import { IS_WSL } from '../src/platform.js';
import { isConfinedToSandbox } from '../src/sandbox-probes.js';
import { parseVersionString } from '../src/scanner.js';
import { buildSafeCmdBatchArgs, resolveWindowsCmdExe, resolveWindowsPowerShellExe } from '../src/updater.js';
import {
  createItemSandbox, findHostExecutable, probePosixProcessSnapshot, removeSandbox,
  runSubprocess, terminateAllLiveChildren,
} from './discover-live-install-qa.mjs';
import {
  buildSandboxBinDirs, classifyExecutionMode, DEFAULT_TIMEOUT_MS, filterAndShardCatalog,
  loadDiscoverCatalogForPlatform, parseShardSpec,
} from './lib/discover-live-core.mjs';
import { downlevelSource, resolveDownlevelVersion } from './lib/discover-downlevel-versions.mjs';
import { checkUpdateOne, statusById } from './lib/downlevel-oracle.mjs';

const HM = fileURLToPath(new URL('../bin/hm.js', import.meta.url));
const USAGE = `Usage: node scripts/discover-live-upgrade-qa.mjs [options]
  --category harnesses|cli|all   Harnesses and CLIs only
  --only id[,id...]              Repeatable catalog ID filter
  --shard k/n                    Round-robin shard after filtering, starting at 1
  --max-age-releases n           Oldest of up to n prior stable versions (default 1)
  --out dir                      Write report.json (0600)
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
  if (!['all', 'harnesses', 'cli'].includes(values.category) || only.some((id) => !id) ||
      !/^[1-9]\d*$/.test(age) || !Number.isSafeInteger(Number(age)) ||
      (values.out !== undefined && !values.out.trim())) throw new Error('Invalid upgrade options');
  return {
    only, shard: values.shard === undefined ? null : parseShardSpec(values.shard),
    maxAgeReleases: Number(age), dryRun: Boolean(values['dry-run']), out: values.out, help: values.help,
  };
}

/** @param {any} item */
function seedSource(item) {
  const spec = downlevelSource(item);
  if (spec.status !== 'supported') return spec;
  // Some native installers use npm only as a version feed. Only seed recognized owners.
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
  if (preview?.scope !== 'target' || preview.ok !== true || preview.checkOnly !== true || preview.dryRun !== true ||
      preview.id !== id || preview.kind !== 'harness' || !matchesVersion(preview, expected, current) ||
      Boolean(preview.alreadyUpToDate) !== (expected === current)) return 'check-version';
  const action = entry.updateAction;
  if (!action?.cmd || entry.pinnedVersion || entry.ignored || !Array.isArray(action.args) ||
      !Array.isArray(preview.planned) || preview.planned.length !== 1) return 'no-update-action';
  for (const target of [preview, preview.planned[0]]) {
    if (target?.id !== id || target.kind !== 'harness' || target.cmd !== action.cmd ||
        !Array.isArray(target.args) || target.args.length !== action.args.length ||
        target.args.some((arg, i) => typeof arg !== 'string' || arg !== action.args[i]) ||
        !matchesVersion(target, expected, current) ||
        (target.alreadyUpToDate ?? false) !== (expected === current)) return 'no-update-action';
  }
  return null;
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
  const pin = await resolveDownlevelVersion(item, opts);
  if (pin.status !== 'resolved') return { id, ...pin };
  const { source, name, prior, current, age } = pin;
  const base = { id, source, prior, current, age };
  const fail = (reason) => ({ ...base, status: 'failed', reason });
  let stage = 'sandbox';
  /** @type {ReturnType<typeof createItemSandbox>} */
  let sb;
  let cleaned = true;
  const lifecycle = async () => {
    signal?.throwIfAborted();
    const modeInfo = classifyExecutionMode(item);
    // Use only the toolchain for this seed, never the catalog's native installer.
    modeInfo.installCmd = source === 'npm' ? 'npm' : 'uv';
    sb = createItemSandbox({ item, modeInfo, hostEnv });
    const { env, layout } = sb;
    // Never forward authenticated proxy URLs to package lifecycle scripts.
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY']) {
      if (env[key]?.includes('@')) delete env[key];
    }
    if (source === 'pypi') env.UV_TOOL_BIN_DIR = layout.localBin;
    const run = async (file, args) => {
      signal?.throwIfAborted();
      const call = executableInvocation(file, args, env, process.platform);
      const result = await runCmd(call.command, call.args, {
        env, cwd: layout.work, timeoutMs: DEFAULT_TIMEOUT_MS, windowsVerbatimArguments: call.windowsVerbatimArguments,
      });
      if (result.timedOut || result.code !== 0) {
        if (result.timedOut) stage += '-timeout';
        throw new Error('Command failed');
      }
      return result;
    };
    const hm = (...args) => run(process.execPath, [HM, ...args, '--json']);
    stage = 'seed';
    const pm = findHostExecutable(modeInfo.installCmd, { hostEnv: env });
    if (!pm) return fail('missing-toolchain');
    if (source === 'npm') {
      await run(pm, ['install', '-g', `${name}@${prior}`]);
    } else {
      // uv persists tool install constraints. Keep an unconstrained receipt and downgrade
      // only the sandbox venv so a normal "uv tool upgrade" can reach current.
      await run(pm, ['tool', 'install', name]);
      await run(pm, ['pip', 'install', '--python', path.join(layout.uvToolDir, name), `${name}==${prior}`]);
    }

    const observe = async (phase, expected) => {
      stage = phase + '-status';
      const status = await hm('status', '--fresh', '--no-desktop');
      const entry = statusById(status.json?.harnesses).get(id);
      stage = phase + '-discover';
      const discover = await hm('discover', 'cli', '--limit', 'all');
      stage = phase + '-check';
      const preview = await hm('update', id, '--check');
      const problem = checkUpgradeObservation({
        id, expected, current, entry, discover: discover.json, preview: preview.json,
      });
      stage = phase + '-shims';
      const reason = problem || await checkShims(item, sb, entry.activePath, expected, run);
      return { entry, reason: reason && phase + '-' + reason };
    };
    const before = await observe('before', prior);
    if (before.reason) return fail(before.reason);
    stage = 'update';
    const { code, json } = await hm('update', id);
    if (json?.ok !== true || json.id !== id || json.kind !== 'harness') return fail('update-result');
    const after = await observe('after', current);
    const violations = checkUpdateOne({ id, code, json, before: before.entry, after: after.entry, target: current });
    if (violations.length) return fail(violations[0].id);
    return after.reason ? fail(after.reason) : { ...base, status: 'passed' };
  };
  let result;
  try {
    result = await lifecycle();
  } catch {
    result = fail(stage);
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
  const catalog = loadDiscoverCatalogForPlatform().filter((i) => i.qaCategory === 'harnesses');
  const { items, unknownIds } = filterAndShardCatalog(catalog, opts);
  if (unknownIds.length) {
    stderr('Unknown or unavailable harness ID for this platform.\n');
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
      results.push(await exerciseUpgrade(item, { ...deps, ...opts, signal: controller.signal }));
      if (controller.signal.aborted) return 130;
    }
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
  const ok = !results.some((r) => r.status === 'failed');
  const report = {
    schemaVersion: 1, platform: process.platform, isWsl: IS_WSL, dryRun: opts.dryRun,
    shard: opts.shard, maxAgeReleases: opts.maxAgeReleases, ok, results,
  };
  const text = JSON.stringify(report, null, 2) + '\n';
  if (opts.out) {
    const requested = path.resolve(opts.out);
    fs.mkdirSync(requested, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(requested).isSymbolicLink()) throw new Error('Invalid output directory');
    const dir = fs.realpathSync.native(requested);
    writeFileAtomic(path.join(dir, 'report.json'), text, { mode: 0o600 });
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
