// #1441: an npm script approval is necessary, but never substitutes for a repair prompt.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { HARNESS_CATALOG } from './catalog.js';
import { isPathInsideDir } from './fs-safe.js';
import { localNpmProbePath } from './local-npm-update.js';
import { redactSecretsText } from './redaction.js';
import { isSafeRegistryDepSpec } from './scanner/npm.js';
import {
  evaluateNpmAllowScriptsPolicy, inspectInstalledAndLockfileSpec, isSafeNpmPackageName,
  readJsonRegularBounded, readPrefixLockfileBounded, SAFE_NPM_VERSION_RE, UNSAFE_PREFIX_CONTROL_RE,
} from './updater/npm-scripts-policy.js';

const installArgs = ['install', '--ignore-scripts', '--include=optional'];

function absent(file) {
  try {
    return !fs.lstatSync(file, { throwIfNoEntry: false });
  } catch {
    return false;
  }
}

function isStandaloneWrapper(cwd) {
  if (UNSAFE_PREFIX_CONTROL_RE.test(cwd) || /^[/\\]{2}/.test(cwd) || path.dirname(cwd) === cwd) return false;
  for (let dir = cwd; dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (!absent(path.join(dir, '.git'))) return false;
  }
  return ['.npmrc', 'binding.gyp'].every(file => absent(path.join(cwd, file)));
}

let linuxLibc;
function detectLinuxLibc() {
  if (linuxLibc) return linuxLibc;
  const report = process.report;
  const previous = report.excludeNetwork;
  try {
    if (typeof previous === 'boolean') report.excludeNetwork = true;
    linuxLibc = report.getReport().header.glibcVersionRuntime ? 'gnu' : 'musl';
    return linuxLibc;
  } finally {
    if (typeof previous === 'boolean') report.excludeNetwork = previous;
  }
}

// WSL uses the Linux Node runtime. Prefer a libc-specific build over the generic one.
export function platformDependency(optional, platform = process.platform, arch = process.arch, libc = '') {
  const names = Object.keys(optional || {}).filter(isSafeNpmPackageName);
  const os = platform === 'win32' ? 'windows' : platform === 'wsl' ? 'linux' : platform;
  const suffix = '-' + os + '-' + arch;
  const find = end => names.find(name => name.endsWith(end));
  if (os === 'linux' && names.length) {
    if (!find(suffix + '-gnu') && !find(suffix + '-musl')) return find(suffix);
    const runtime = libc || detectLinuxLibc();
    return find(suffix + '-' + runtime) || find(suffix);
  }
  return find(suffix) || find('-' + platform + '-' + arch);
}

function trustedWrapper(root, pkg, dep, cwd) {
  const policy = root?.allowScripts;
  if (!policy || typeof policy !== 'object' || Array.isArray(policy) ||
      !isSafeRegistryDepSpec(root.dependencies?.[pkg]) || Object.keys(root.dependencies).length !== 1 ||
      root.workspaces || root.overrides || Object.keys(root.scripts || {}).length ||
      Object.keys(root.devDependencies || {}).length || Object.keys(root.optionalDependencies || {}).length ||
      (root.packageManager && !String(root.packageManager).startsWith('npm@'))) return false;
  if (dep?.name !== pkg || typeof dep.version !== 'string' || !SAFE_NPM_VERSION_RE.test(dep.version) ||
      !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(dep.version) ||
      typeof dep.scripts?.postinstall !== 'string' || !dep.scripts.postinstall.trim() ||
      dep.scripts.preinstall || dep.scripts.install || dep.scripts.prepare) return false;
  const spec = pkg + '@' + dep.version;
  if (evaluateNpmAllowScriptsPolicy(policy, pkg, dep.version) !== 'allowed' ||
      !(policy[pkg] === true || policy[spec] === true)) return false;
  const lock = readPrefixLockfileBounded(cwd);
  if (!lock.ok) return lock.reason === 'missing-lockfile' && policy[pkg] === true;
  const match = inspectInstalledAndLockfileSpec(cwd, lock, pkg, dep.version);
  return match.ok && match.relPath === 'node_modules/' + pkg;
}

/** @returns {import('./types.js').CommandAction | null} */
export function planLocalNpmRepair(h, afterRestore = false) {
  if (h?.localPackageManager !== 'npm' || h.health !== 'needs-repair' || !h.installed ||
      h.localRegistrySpecValid === false || !path.isAbsolute(h.packageDir || '') ||
      /^[/\\]{2}/.test(h.packageDir) || UNSAFE_PREFIX_CONTROL_RE.test(h.packageDir)) return null;
  const pkg = h.npmPackage;
  const catalog = HARNESS_CATALOG.find(entry => entry.id === h.id);
  if (!catalog?.npmPackages?.includes(pkg) || !isSafeNpmPackageName(pkg)) return null;
  try {
    if (fs.lstatSync(h.packageDir).isSymbolicLink()) return null;
    const cwd = fs.realpathSync.native(h.packageDir);
    if (!isStandaloneWrapper(cwd)) return null;
    const modules = path.join(cwd, 'node_modules');
    const depDir = path.join(modules, pkg);
    const binDir = path.join(modules, '.bin');
    const read = dir => readJsonRegularBounded(path.join(dir, 'package.json'), undefined, cwd);
    const root = read(cwd).json;
    const dep = read(depDir).json;
    if (!trustedWrapper(root, pkg, dep, cwd) || !absent(path.join(depDir, 'binding.gyp'))) return null;
    if (fs.lstatSync(binDir).isSymbolicLink()) return null;
    const bin = localNpmProbePath(h.activePath, cwd);
    if (!bin || !(isPathInsideDir(bin, depDir) || path.dirname(bin) === binDir)) return null;
    const optional = platformDependency(dep.optionalDependencies);
    let missing = Boolean(optional);
    if (optional) {
      for (const parent of [path.join(depDir, 'node_modules'), modules]) {
        const candidate = readJsonRegularBounded(path.join(parent, optional, 'package.json'), undefined, cwd);
        if (candidate.reason === 'missing') continue;
        if (!candidate.ok || candidate.json.name !== optional) return null;
        missing = false;
        break;
      }
    }
    const spec = pkg + '@' + dep.version;
    const args = ['rebuild', spec, '--ignore-scripts=false'];
    // Recompute the original preview after the optional package appears. Only its absence may change.
    const commands = missing || afterRestore ? [installArgs, args] : [args];
    const label = commands.map(a => 'npm ' + a.join(' ')).join(' then ') +
      ' (postinstall, cwd: ' + redactSecretsText(cwd) + ')';
    const signature = createHash('sha256').update(JSON.stringify([cwd, bin, root, dep, commands])).digest('hex');
    return { cmd: 'npm', args, cwd, label, localNpmRepair: signature, restoreOptional: Boolean(missing) };
  } catch {
    return null; // Unreadable wrapper or target: keep manual guidance.
  }
}

/** Run only the exact plan the user saw. Do not forward npm or script output to logs. */
export async function applyLocalNpmRepair(h, onLine, opts) {
  const fail = error => {
    onLine(error, true);
    return { ok: false, code: 1, error };
  };
  const approved = opts.confirmedLocalNpmRepair;
  if (!approved || opts.safeOnly || opts.dryRun) return fail('Confirm postinstall in Doctor or run hm repair ' + h.id + ' interactively.');
  const { runStreamingCommand } = await import('./updater/runner.js');
  const { probeBinaryVersion } = await import('./scanner/probe.js');
  const { resolveStandaloneInstallerCommand } = await import('./utilities/installers.js');
  const npm = resolveStandaloneInstallerCommand('npm', { cwd: h.packageDir, processCwd: process.cwd() });
  if (!npm.ok) return fail('No trusted npm executable found outside the wrapper.');
  const changed = 'The npm wrapper changed. Review the repair again.';
  const run = opts.runCommand || runStreamingCommand;
  // Do not inherit npm flags that can redirect the operation outside this prefix.
  const networkSetting = /^npm_config_(?:registry|userconfig|cafile|ca|proxy|https_proxy|noproxy|strict_ssl)$/i;
  const env = Object.fromEntries(Object.entries(npm.env).filter(([key]) => !/^npm_config_/i.test(key) || networkSetting.test(key)));
  const invoke = (args, cwd) => run(npm.path, args, { cwd, env, signal: opts.signal, shell: false, onLine: () => {} });
  const plan = planLocalNpmRepair(h);
  if (plan?.localNpmRepair !== approved || opts.signal?.aborted) return fail(changed);
  if (plan.restoreOptional) {
    const installed = await invoke(installArgs, plan.cwd);
    if (!installed.ok || installed.cancelled) return fail('npm could not restore the optional platform package.');
    const next = planLocalNpmRepair(h, true);
    if (!next || next.localNpmRepair !== approved || opts.signal?.aborted) return fail(changed);
    if (next.restoreOptional) return fail('The optional platform package is still missing after npm install.');
  }
  const result = await invoke(plan.args, plan.cwd);
  if (!result.ok || result.cancelled || result.hasBlockedInstallScripts) return fail('npm rebuild failed or blocked postinstall.');
  if (opts.signal?.aborted || planLocalNpmRepair(h, plan.restoreOptional)?.localNpmRepair !== approved) return fail(changed);
  const hit = { path: h.activePath, ext: path.extname(h.activePath).toLowerCase() };
  const probe = await probeBinaryVersion(hit, h, h, opts.signal, npm.env);
  if (probe.aborted || probe.health !== 'ok') return fail('npm rebuild finished but the local --version check failed.');
  onLine('Local --version check passed.', false);
  return { ok: true, code: 0, afterVersion: probe.version };
}
