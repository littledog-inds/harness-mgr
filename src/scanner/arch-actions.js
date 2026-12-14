import fs from 'node:fs';
import { inspectShebangRuntime } from '../arch.js';
import { isHomebrewCellarPath } from '../platform.js';
import { SAFE_NPM_PKG_RE } from '../package-names.js';
import {
  formatShellArgForLabel,
  normalizeSafeNpmDir,
  verifyInstalledNpmPackageIdentity,
} from './npm.js';
import { resolveInstallAction } from './update-actions.js';

const VALID_NPM_CPUS = new Set([
  'arm64',
  'x64',
  'ia32',
  'arm',
  'ppc64',
  's390x',
  'riscv64',
  'loong64',
  'mips',
  'mipsel',
]);

function detectScriptInterpreterInfo(item, opts = {}) {
  const targetPath = typeof item?.activePath === 'string' && item.activePath.trim() ? item.activePath : null;
  if (targetPath) {
    const shebang = inspectShebangRuntime(targetPath, opts);
    if (shebang?.kind) {
      return {
        kind: shebang.kind,
        explicitPath: Boolean(shebang.explicitPath),
        runtimePath: shebang.runtimePath || null,
        runtimeArch: shebang.runtimeArch || null,
        inspected: Boolean(shebang.inspected),
      };
    }
  }
  const src = String(item?.source || '');
  if (src === 'bun global' || item?.packageManager === 'bun') {
    return { kind: 'bun', explicitPath: false, runtimePath: null, runtimeArch: null, inspected: false };
  }
  if (
    src.startsWith('npm') ||
    src.startsWith('local npm') ||
    src.startsWith('pnpm') ||
    src.startsWith('volta') ||
    src.startsWith('managed') ||
    (targetPath && /\.(cmd|bat|ps1)$/i.test(targetPath))
  ) {
    return { kind: 'node', explicitPath: false, runtimePath: null, runtimeArch: null, inspected: false };
  }
  return { kind: null, explicitPath: false, runtimePath: null, runtimeArch: null, inspected: false };
}

function mapHostArchToNpmCpu(host) {
  if (typeof host !== 'string') return null;
  const lower = host.trim().toLowerCase();
  const mapped = lower === 'x86' ? 'ia32' : lower;
  return VALID_NPM_CPUS.has(mapped) ? mapped : null;
}

function isItemHomebrewCellarOwned(item, isWin, opts = {}) {
  if (isWin) return false;
  const realpathSyncFn = typeof opts?.realpathSync === 'function' ? opts.realpathSync : fs.realpathSync;
  for (const cand of [item?.activePath, item?.packageDir, item?.npmPrefix]) {
    if (typeof cand !== 'string' || !cand) continue;
    if (isHomebrewCellarPath(cand, false)) return true;
    try {
      const real = realpathSyncFn(cand);
      if (isHomebrewCellarPath(real, false)) return true;
    } catch {
      // Missing or virtual path falls through to next candidate.
    }
  }
  return false;
}

function buildNpmFixArchAction(item, host, isWin, opts = {}, note = null) {
  const isLocalNpm = Boolean(item?.source?.startsWith('local npm'));
  const isGlobalNpm = !isLocalNpm && Boolean(item?.source?.startsWith('npm'));
  if (isItemHomebrewCellarOwned(item, isWin, opts)) {
    return { matched: true, rejected: true, action: null };
  }
  if (!isLocalNpm && !isGlobalNpm) {
    return { matched: false, rejected: false, action: null };
  }

  const npmCpu = mapHostArchToNpmCpu(host);
  const pkg = typeof item?.npmPackage === 'string' ? item.npmPackage.trim() : '';
  if (!npmCpu || !pkg || !SAFE_NPM_PKG_RE.test(pkg)) {
    return { matched: true, rejected: true, action: null };
  }

  if (isLocalNpm) {
    // Validate packageDir BEFORE any manifest I/O (rejects UNC paths immediately without SMB stalls).
    const safePackageDir = normalizeSafeNpmDir(item.packageDir, isWin);
    if (!safePackageDir) return { matched: true, rejected: true, action: null };
    const identity = verifyInstalledNpmPackageIdentity(item, pkg, true);
    if (!identity.ok || !identity.version) {
      return { matched: true, rejected: true, action: null };
    }
    return {
      matched: true,
      rejected: false,
      action: {
        available: true,
        label: `npm install --no-save --cpu=${npmCpu} ${pkg}@${identity.version}`,
        cmd: 'npm',
        args: ['install', '--no-save', `--cpu=${npmCpu}`, `${pkg}@${identity.version}`],
        cwd: safePackageDir,
        ...(note ? { note } : {}),
      },
    };
  }

  // When packageDir is known for a global npm hit (e.g. a symlink into a project's node_modules
  // outside lib/node_modules) without a verified owning npmPrefix, withhold global reinstall.
  if (item.packageDir && !item.npmPrefix) {
    return { matched: true, rejected: true, action: null };
  }

  let prefix = null;
  if (item.npmPrefix !== undefined && item.npmPrefix !== null && item.npmPrefix !== '') {
    prefix = normalizeSafeNpmDir(item.npmPrefix, isWin);
    if (!prefix) return { matched: true, rejected: true, action: null };
  }
  if (item.packageDir && !normalizeSafeNpmDir(item.packageDir, isWin)) {
    return { matched: true, rejected: true, action: null };
  }
  const identity = verifyInstalledNpmPackageIdentity(item, pkg, false);
  if (!identity.ok) {
    return { matched: true, rejected: true, action: null };
  }

  const prefixArgs = prefix ? ['--prefix', prefix] : [];
  const prefixLabel = prefix ? ` --prefix ${formatShellArgForLabel(prefix, isWin)}` : '';
  return {
    matched: true,
    rejected: false,
    action: {
      available: true,
      label: `npm install -g${prefixLabel} --cpu=${npmCpu} ${pkg}@latest`,
      cmd: 'npm',
      args: ['install', '-g', ...prefixArgs, `--cpu=${npmCpu}`, `${pkg}@latest`],
      ...(note ? { note } : {}),
    },
  };
}

/**
 * Classify a script-based runtime architecture (`js/*` or `py/*`) by inspecting the script's
 * interpreter shebang/source and checking whether the runtime architecture was directly confirmed.
 */
export function classifyScriptRuntimeArch(item, archEval, opts = {}) {
  const rawArch = String(archEval?.arch || '');
  const archLower = rawArch.toLowerCase();
  const isJs = archLower.startsWith('js/');
  const isPy = archLower.startsWith('py/');
  if (!isJs && !isPy) return null;

  const rawRtArch = rawArch.slice(3);
  const rtArch = archLower.slice(3) || 'emulated';
  const interp = detectScriptInterpreterInfo(item, opts);
  const runtimeLabel = isPy
    ? 'Python'
    : interp.kind === 'bun'
      ? 'Bun'
      : interp.kind === 'deno'
        ? 'Deno'
        : interp.kind === 'node'
          ? 'Node.js'
          : 'JavaScript';
  const confirmedInspected = Boolean(
    interp.inspected && interp.runtimeArch && interp.runtimeArch.toLowerCase() === rtArch
  );
  const src = String(item?.source || '');
  const isManagedNodePkg =
    src.startsWith('npm') || src.startsWith('local npm') || src.startsWith('managed');
  const isManagedPureJsNode = isJs && interp.kind === 'node' && isManagedNodePkg && !interp.explicitPath;

  return {
    family: isJs ? 'js' : 'py',
    rawRtArch,
    rtArch,
    interp,
    runtimeLabel,
    confirmedInspected,
    isManagedNodePkg,
    isManagedPureJsNode,
  };
}

function isX64OnlyOnArm64Platform(harness, hostArch, platform = process.platform) {
  if (harness?.arm64NativeStatus !== 'x64-only' || hostArch !== 'arm64') return false;
  const platforms = Array.isArray(harness.arm64NotePlatforms) ? harness.arm64NotePlatforms : null;
  return !platforms || platforms.includes(platform);
}

/**
 * Build the human-readable architecture mismatch note for a scanned harness item.
 */
export function buildArchNote(harness, archEval, scriptRt = undefined, opts = {}) {
  if (!archEval?.mismatch) return null;
  const hostArch = archEval.hostArch;
  const platform = opts?.platform || process.platform;
  if (archEval.status === 'incompatible') {
    return `Installed binary is ${archEval.arch}, which is incompatible with this ${hostArch} host`;
  }
  if (isX64OnlyOnArm64Platform(harness, hostArch, platform) && harness.arm64Note) {
    return harness.arm64Note;
  }
  const rt = scriptRt !== undefined ? scriptRt : classifyScriptRuntimeArch(harness, archEval, opts);
  if (rt?.family === 'js') {
    const rtArchLabel = rt.rawRtArch || rt.rtArch;
    if (rt.confirmedInspected) {
      return `${rt.runtimeLabel} script runs on ${rtArchLabel} ${rt.runtimeLabel}${rt.interp.runtimePath ? ` (${rt.interp.runtimePath})` : ''} under emulation on a ${hostArch} host`;
    }
    if (rt.isManagedPureJsNode) {
      return `Pure-JS CLI runs on ${rtArchLabel} Node.js under emulation on a ${hostArch} host`;
    }
    return `Script runtime arch (${rtArchLabel}) was inferred from hm's Node.js process on a ${hostArch} host; verify interpreter arch`;
  }
  if (rt?.family === 'py') {
    const rtArchLabel = rt.rawRtArch || rt.rtArch;
    if (rt.confirmedInspected) {
      return `Python script runs on ${rtArchLabel} Python${rt.interp.runtimePath ? ` (${rt.interp.runtimePath})` : ''} under emulation on a ${hostArch} host`;
    }
    return `Python runtime arch (${rtArchLabel}) was inferred from hm's Node.js process on a ${hostArch} host; verify interpreter arch`;
  }
  return `Installed binary is ${archEval.arch} on a ${hostArch} host (running emulated)`;
}

export function buildFixArchActionWithScriptRt(item, archEval, opts = {}, precomputedScriptRt = undefined) {
  if (!archEval?.mismatch) return null;

  const host = archEval.hostArch;
  const archLower = String(archEval.arch || '').toLowerCase();
  const platform = opts?.platform || process.platform;
  const isWin = platform === 'win32';
  const isX64OnlyHere = Array.isArray(item?.arm64NotePlatforms)
    ? isX64OnlyOnArm64Platform(item, host, platform)
    : isWin && host === 'arm64' && item?.arm64NativeStatus === 'x64-only';

  if (archEval.status === 'incompatible') {
    // Restore native reinstall for npm-installed binaries where --cpu=<host> can fetch the right build.
    // Never claim emulation/Rosetta, never offer --cpu for script runtimes (js/*, py/*), and keep null for non-npm sources.
    if (archLower.startsWith('js/') || archLower.startsWith('py/')) return null;
    if (isX64OnlyHere) return null;
    return buildNpmFixArchAction(
      item,
      host,
      isWin,
      opts,
      `Installed ${archEval.arch} binary is incompatible with ${host}; reinstall the native ${host} build via npm.`
    ).action;
  }

  const scriptRt =
    precomputedScriptRt !== undefined ? precomputedScriptRt : classifyScriptRuntimeArch(item, archEval, opts);
  if (scriptRt?.family === 'js') {
    const { rtArch, interp, runtimeLabel, confirmedInspected, isManagedPureJsNode } = scriptRt;
    if (confirmedInspected) {
      return {
        available: false,
        cmd: null,
        args: [],
        label: `Switch to native ${host} ${runtimeLabel} runtime`,
        note: `${runtimeLabel} script runs on ${rtArch} ${runtimeLabel}${interp.runtimePath ? ` (${interp.runtimePath})` : ''} under emulation on ${host}; reinstalling the package does not change runtime architecture. Install or switch to native ${host} ${runtimeLabel} instead.`,
      };
    }
    if (isManagedPureJsNode) {
      return {
        available: false,
        cmd: null,
        args: [],
        label: `Switch to native ${host} Node.js runtime`,
        note: `Pure-JS CLI runs on ${rtArch} Node.js under emulation on ${host}; reinstalling the npm package does not change Node.js architecture. Install or switch to native ${host} Node.js instead.`,
      };
    }
    return {
      available: false,
      cmd: null,
      args: [],
      label: `Verify native ${host} ${runtimeLabel} runtime`,
      note: `${runtimeLabel} script runtime architecture (${rtArch}) was inferred from hm's Node.js process on ${host}; verify that the script's ${runtimeLabel} executable is a native ${host} build (reinstalling the package does not change runtime architecture).`,
    };
  }

  if (scriptRt?.family === 'py') {
    const { rtArch, interp, confirmedInspected } = scriptRt;
    if (confirmedInspected) {
      return {
        available: false,
        cmd: null,
        args: [],
        label: `Switch to native ${host} Python runtime`,
        note: `Python script runs on ${rtArch} Python${interp.runtimePath ? ` (${interp.runtimePath})` : ''} under emulation on ${host}; reinstalling the package does not change interpreter architecture. Install or switch to native ${host} Python instead.`,
      };
    }
    return {
      available: false,
      cmd: null,
      args: [],
      label: `Verify native ${host} Python runtime`,
      note: `Python script runtime architecture (${rtArch}) was inferred from hm's Node.js process on ${host}; verify that the script's Python interpreter is a native ${host} build (reinstalling the package does not change interpreter architecture).`,
    };
  }

  if (isX64OnlyHere) {
    return {
      available: false,
      isCheckOnly: true,
      note: item.arm64Note || 'No native Windows ARM64 release is published upstream yet (running via Prism emulation).',
      label: 'No native ARM64 build available yet',
      cmd: null,
      args: [],
    };
  }

  const npmFixRes = buildNpmFixArchAction(item, host, isWin, opts);
  if (npmFixRes.action) return npmFixRes.action;
  if (npmFixRes.rejected) {
    return {
      available: false,
      note: `Reinstall the native ${host} build manually for this installation.`,
      label: `Manual ${host} reinstall required`,
      cmd: null,
      args: [],
    };
  }

  const inst = resolveInstallAction(item, opts);
  if (inst?.cmd) {
    return {
      available: true,
      label: `Reinstall native ${host}: ${inst.label}`,
      cmd: inst.cmd,
      args: inst.args || [],
    };
  }

  return {
    available: false,
    note: `Reinstall the native ${host} build from ${item.homepage || item.vendor}.`,
    label: `Manual ${host} reinstall required`,
    cmd: null,
    args: [],
  };
}

export function buildFixArchAction(item, archEval, opts = {}) {
  return buildFixArchActionWithScriptRt(item, archEval, opts, undefined);
}
