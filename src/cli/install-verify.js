// Post-install verification for `hm install` (#628): find the installed executable, probe its version,
// and report whether its directory is on PATH. Also backs the skip-when-already-installed check.

import path from 'node:path';
import os from 'node:os';
import { IS_WIN } from '../platform.js';
import { isPathInsideDir } from '../fs-safe.js';
import {
  findExecutableInDirs,
  getPathEnvValue,
  getStandardPrerequisiteBinDirs,
  parsePathDirs,
} from '../discover.js';

const VERIFIABLE_KINDS = new Set(['cli', 'tui', 'harness', 'utility', 'lsp']);
const BARE_COMMAND_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;
const VERSION_PROBE_TIMEOUT_MS = 5000;

/** @param {any} target */
export function getInstallKind(target) {
  return String(target?.discoverKind || target?._kind || 'harness');
}

/** True for the install kinds that leave an executable behind: harnesses, utilities, and LSPs. */
export function isVerifiableInstallKind(target) {
  return VERIFIABLE_KINDS.has(getInstallKind(target));
}

/**
 * The bare command names an install of `target` should leave on disk, in lookup order.
 * @param {any} target
 * @returns {string[]}
 */
export function getInstallCommandNames(target) {
  const raw = [
    target?.checkCmd,
    ...(Array.isArray(target?.commands) ? target.commands : []),
    ...(Array.isArray(target?.altCmds) ? target.altCmds : []),
  ];
  const seen = new Set();
  const out = [];
  for (const name of raw) {
    if (typeof name !== 'string' || !BARE_COMMAND_RE.test(name)) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}

function envDir(env, key, ...rest) {
  const v = typeof env?.[key] === 'string' ? env[key].trim() : '';
  return v ? path.join(v, ...rest) : null;
}

/**
 * Directories that package managers install into when they are not on PATH.
 * @param {{ env?: Record<string, string|undefined>, homeDir?: string, isWin?: boolean, platform?: string }} [opts]
 * @returns {string[]}
 */
export function getManagerBinDirs(opts = {}) {
  const env = opts.env || process.env;
  const isWin = typeof opts.isWin === 'boolean' ? opts.isWin : IS_WIN;
  const sandboxed = Boolean(env.HM_SANDBOX_ROOT);
  const home = opts.homeDir || env.HOME || env.USERPROFILE || os.homedir();
  const goPaths = (typeof env.GOPATH === 'string' ? env.GOPATH : '')
    .split(isWin ? ';' : ':')
    .map((d) => d.trim())
    .filter(Boolean)
    .map((d) => path.join(d, 'bin'));
  const fromEnv = [
    envDir(env, 'GOBIN'),
    ...goPaths,
    envDir(env, 'CARGO_HOME', 'bin'),
    envDir(env, 'UV_TOOL_BIN_DIR'),
    envDir(env, 'XDG_BIN_HOME'),
    envDir(env, 'PIPX_BIN_DIR'),
    envDir(env, 'BUN_INSTALL', 'bin'),
    envDir(env, 'PNPM_HOME'),
    envDir(env, 'VOLTA_HOME', 'bin'),
    ...['npm_config_prefix', 'NPM_CONFIG_PREFIX'].map((k) => (isWin ? envDir(env, k) : envDir(env, k, 'bin'))),
  ];
  const standard = sandboxed
    ? []
    : [
        ...getStandardPrerequisiteBinDirs({ env, isWin, homeDir: home, platform: opts.platform }),
        // npm's default global prefix on POSIX puts bins next to the running node.
        ...(isWin ? [] : [path.dirname(process.execPath), path.join(home, '.npm-global', 'bin')]),
      ];
  return [...fromEnv, ...standard].filter((d) => typeof d === 'string' && d);
}

function normDir(dir, isWin) {
  const trimmed = String(dir || '').replace(isWin ? /[\\/]+$/ : /\/+$/, '');
  return isWin ? trimmed.toLowerCase() : trimmed;
}

/**
 * Find the executable that an install of `target` left behind.
 * PATH comes first; manager bin directories are searched only when PATH has no hit.
 * Under `HM_SANDBOX_ROOT`, every directory outside the sandbox root is dropped.
 * @param {any} target
 * @param {{ env?: Record<string, string|undefined>, isWin?: boolean, fs?: any, searchDirs?: string[], homeDir?: string, platform?: string }} [opts]
 * @returns {{ command: string, binaryPath: string, binDir: string, onPath: boolean } | null}
 */
export function locateInstalledBinary(target, opts = {}) {
  const env = opts.env || process.env;
  const isWin = typeof opts.isWin === 'boolean' ? opts.isWin : IS_WIN;
  const names = getInstallCommandNames(target);
  if (names.length === 0) return null;
  const pathMod = isWin ? path.win32 : path.posix;
  const sandboxRoot = typeof env.HM_SANDBOX_ROOT === 'string' ? env.HM_SANDBOX_ROOT.trim() : '';
  const keep = (dir) =>
    typeof dir === 'string' &&
    pathMod.isAbsolute(dir) &&
    (!sandboxRoot || isPathInsideDir(dir, sandboxRoot, isWin ? 'win32' : 'posix'));
  const pathDirs = parsePathDirs(getPathEnvValue(env, isWin), isWin).filter(keep);
  const extraDirs = (Array.isArray(opts.searchDirs) ? opts.searchDirs : getManagerBinDirs({ ...opts, env, isWin })).filter(keep);
  const findOpts = { isWin, ...(opts.fs ? { fs: opts.fs } : {}) };
  for (const [dirs, onPath] of /** @type {[string[], boolean][]} */ ([[pathDirs, true], [extraDirs, false]])) {
    for (const command of names) {
      const binaryPath = findExecutableInDirs(command, dirs, findOpts);
      if (binaryPath) {
        const binDir = pathMod.dirname(binaryPath);
        // A manager dir that is also on PATH counts as on PATH.
        const reallyOnPath = onPath || pathDirs.some((d) => normDir(d, isWin) === normDir(binDir, isWin));
        return { command, binaryPath, binDir, onPath: reallyOnPath };
      }
    }
  }
  return null;
}

function versionArgsFor(target, binaryPath) {
  if (Array.isArray(target?.versionArgs) && target.versionArgs.every((a) => typeof a === 'string')) {
    return target.versionArgs;
  }
  const base = path.basename(String(binaryPath)).toLowerCase().replace(/\.(?:exe|cmd|bat|com)$/, '');
  return base === 'go' ? ['version'] : ['--version'];
}

/**
 * Run `<binary> --version` (shell: false, short timeout) and parse a version string.
 * Returns null when the probe fails, times out, or prints no version.
 * @feature subprocess
 * @boundary Runs the newly installed binary with a version flag through captureSubprocess with shell: false.
 */
export async function probeInstalledVersion(target, binaryPath, opts = {}) {
  const env = opts.env || process.env;
  const sandboxRoot = typeof env.HM_SANDBOX_ROOT === 'string' ? env.HM_SANDBOX_ROOT.trim() : '';
  // A sandbox session runs only fixtures inside its own root.
  const isWin = typeof opts.isWin === 'boolean' ? opts.isWin : IS_WIN;
  if (sandboxRoot && !isPathInsideDir(binaryPath, sandboxRoot, isWin ? 'win32' : 'posix')) return null;
  const [{ resolveUtilityProbeInvocation }, { captureSubprocess }, { parseVersionString }] = await Promise.all([
    import('../utilities.js'),
    import('../subprocess.js'),
    import('../scanner.js'),
  ]);
  const inv = resolveUtilityProbeInvocation(binaryPath, { env, versionArgs: versionArgsFor(target, binaryPath) });
  if (!inv) return null;
  try {
    const res = await captureSubprocess(inv.runCmd, inv.runArgs, {
      env,
      timeoutMs: VERSION_PROBE_TIMEOUT_MS,
      windowsVerbatimArguments: inv.windowsVerbatimArguments,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    if (res?.timedOut || res?.aborted) return null;
    return parseVersionString(`${res?.stdout || ''}\n${res?.stderr || ''}`);
  } catch {
    return null;
  }
}

/**
 * Shell-ready text that adds `binDir` to PATH.
 * @param {string} binDir
 * @param {boolean} [isWin]
 */
export function formatPathRemediation(binDir, isWin = IS_WIN) {
  if (isWin) {
    return `Add ${binDir} to your user PATH (System Settings > Environment Variables), then open a new terminal.`;
  }
  const quoted = `'${String(binDir).replace(/'/g, `'\\''`)}'`;
  return `Add it to your shell profile: export PATH=${quoted}:"$PATH"`;
}

/**
 * Verify an install of `target`.
 * - `verified: null` when the target kind leaves no executable or names no command (nothing to check).
 * - `verified: false` when no executable exists on PATH or in any known manager bin directory.
 * - `verified: true` otherwise; `onPath: false` carries `pathRemediation`.
 * @param {any} target
 * @param {{ env?: Record<string, string|undefined>, isWin?: boolean, fs?: any, searchDirs?: string[], homeDir?: string, platform?: string, signal?: AbortSignal|null, probeVersion?: ((target: any, binaryPath: string, opts: any) => Promise<string|null>) | false }} [opts]
 */
export async function verifyInstalledTarget(target, opts = {}) {
  const isWin = typeof opts.isWin === 'boolean' ? opts.isWin : IS_WIN;
  const commands = getInstallCommandNames(target);
  if (!isVerifiableInstallKind(target) || commands.length === 0) {
    return { verified: null, commands, binaryPath: null, binDir: null, onPath: null, version: null };
  }
  const hit = locateInstalledBinary(target, { ...opts, isWin });
  if (!hit) {
    return { verified: false, commands, binaryPath: null, binDir: null, onPath: false, version: null };
  }
  const probe =
    opts.probeVersion === false ? null : typeof opts.probeVersion === 'function' ? opts.probeVersion : probeInstalledVersion;
  const version = probe ? await probe(target, hit.binaryPath, { env: opts.env, signal: opts.signal, isWin }) : null;
  return {
    verified: true,
    commands,
    command: hit.command,
    binaryPath: hit.binaryPath,
    binDir: hit.binDir,
    onPath: hit.onPath,
    version: typeof version === 'string' && version ? version : null,
    ...(hit.onPath ? {} : { pathRemediation: formatPathRemediation(hit.binDir, isWin) }),
  };
}
