// Post-install verification for `hm install` (#628): find the installed executable, probe its version,
// and report whether its directory is on PATH. Also backs the skip-when-already-installed check.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { IS_WIN } from '../platform.js';
import { isPathInsideDir, lstatSafe, readRegularFileNoFollowSafe, realpathSafe } from '../fs-safe.js';
import {
  findExecutableInDirs,
  getPathEnvValue,
  getStandardPrerequisiteBinDirs,
  parsePathDirs,
} from '../discover.js';
import { resolveCatalogSkillNames } from '../skill-install.js';
import { REX_SERVER_UTILITY_ID, verifyRexServerTarget } from '../utility-rex.js';

const VERIFIABLE_KINDS = new Set(['cli', 'tui', 'harness', 'utility', 'lsp']);
const POST_INSTALL_VERIFIABLE_KINDS = new Set([...VERIFIABLE_KINDS, 'mcp', 'skill']);
const BARE_COMMAND_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;
// Package runners / shells / interpreters are not the MCP package's own executable.
const MCP_NON_OWN_COMMANDS = new Set([
  'npx', 'uvx', 'bunx', 'pnpx', 'pipx',
  'node', 'deno', 'bun', 'python', 'python3', 'docker', 'podman',
  'sh', 'bash', 'zsh', 'fish', 'dash', 'cmd', 'powershell', 'pwsh',
]);
const NPM_CMD_TARGET_RE = /(?:%~dp0|%dp0%)[\\/]+(node_modules[\\/][^"'\r\n]{1,512})/i;
const MAX_SHIM_BYTES = 8192;
const VERSION_PROBE_TIMEOUT_MS = 5000;

/** @param {any} target */
export function getInstallKind(target) {
  return String(target?.discoverKind || target?._kind || 'harness');
}

/** True for the install kinds that leave an executable behind and support already-installed skip: harnesses, utilities, and LSPs. */
export function isVerifiableInstallKind(target) {
  return VERIFIABLE_KINDS.has(getInstallKind(target));
}

/** True for install kinds that are verified after an exit-0 install: harnesses, utilities, LSPs, MCP servers, and skills. */
export function canVerifyPostInstall(target) {
  return POST_INSTALL_VERIFIABLE_KINDS.has(getInstallKind(target));
}

/**
 * The package's own stdio command from a catalog MCP `mcpConfig`, or null when the server is remote
 * (`http`/`sse`), has no `mcpConfig`, or launches via a package runner (`npx`/`uvx`/etc.).
 * @param {any} target
 * @returns {string | null}
 */
export function getMcpOwnCommand(target) {
  const cfg = target?.mcpConfig;
  if (!cfg || typeof cfg !== 'object') return null;
  const transport = cfg.transport === undefined ? 'stdio' : cfg.transport;
  if (transport !== 'stdio') return null;
  const cmd = typeof cfg.command === 'string' ? cfg.command.trim() : '';
  if (!cmd || !BARE_COMMAND_RE.test(cmd)) return null;
  const base = cmd.toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/, '');
  if (MCP_NON_OWN_COMMANDS.has(base)) return null;
  return cmd;
}

/**
 * The bare command names an install of `target` should leave on disk, in lookup order.
 * @param {any} target
 * @returns {string[]}
 */
export function getInstallCommandNames(target) {
  if (getInstallKind(target) === 'mcp') {
    const own = getMcpOwnCommand(target);
    return own ? [own] : [];
  }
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
 * True when a Windows `.cmd`/`.bat` launcher is empty or is an npm shim whose `node_modules` target
 * script is missing (e.g. a partial write).
 * @param {string} binaryPath
 * @param {{ fs?: any }} [opts]
 */
function isBrokenWinBatchShim(binaryPath, opts = {}) {
  if (!/\.(?:cmd|bat)$/i.test(binaryPath)) return false;
  const fsOps = opts.fs || fs;
  let text = null;
  if (fsOps === fs) {
    const read = readRegularFileNoFollowSafe(binaryPath, { maxBytes: MAX_SHIM_BYTES, skipTruncated: true });
    if (read.status === 'missing') return true;
    if (read.status !== 'ok') return false;
    if (read.st.size === 0) return true;
    if (read.truncated) return false;
    text = read.raw;
  } else {
    if (typeof fsOps.readFileSync !== 'function') return false;
    try {
      text = String(fsOps.readFileSync(binaryPath, 'utf8'));
    } catch {
      return false;
    }
    if (text.length === 0) return true;
  }
  const m = NPM_CMD_TARGET_RE.exec(text);
  if (!m) return false;
  const binDir = path.dirname(binaryPath);
  const target = path.resolve(binDir, m[1].replace(/[\\/]+/g, path.sep));
  if (!isPathInsideDir(target, binDir)) return false;
  try {
    return !fsOps.existsSync(target);
  } catch {
    return false;
  }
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
    (pathMod.isAbsolute(dir) || path.isAbsolute(dir)) &&
    (!sandboxRoot || isPathInsideDir(dir, sandboxRoot, isWin ? 'win32' : 'posix'));
  const pathDirs = parsePathDirs(getPathEnvValue(env, isWin), isWin).filter(keep);
  const extraDirs = (Array.isArray(opts.searchDirs) ? opts.searchDirs : getManagerBinDirs({ ...opts, env, isWin })).filter(keep);
  const findOpts = { isWin, ...(opts.fs ? { fs: opts.fs } : {}) };
  for (const [dirs, onPath] of /** @type {[string[], boolean][]} */ ([[pathDirs, true], [extraDirs, false]])) {
    for (const command of names) {
      for (const dir of dirs) {
        const binaryPath = findExecutableInDirs(command, [dir], findOpts);
        if (!binaryPath) continue;
        if (isWin && isBrokenWinBatchShim(binaryPath, { fs: opts.fs || fs })) continue;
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
  return base === 'go' || base === 'rex' ? ['version'] : ['--version'];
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
 * Verify that every expected skill folder (with `SKILL.md`) exists under `~/.agents/skills`.
 * @param {any} target
 * @param {{ env?: Record<string, string|undefined>, homeDir?: string, isWin?: boolean }} [opts]
 */
export function verifyInstalledSkillTarget(target, opts = {}) {
  const env = opts.env || process.env;
  const isWin = typeof opts.isWin === 'boolean' ? opts.isWin : IS_WIN;
  const home = path.resolve(opts.homeDir || env.HOME || env.USERPROFILE || os.homedir());
  const expectedSkills = resolveCatalogSkillNames(target, { homeDir: home });
  if (expectedSkills.length === 0) {
    return {
      verified: null,
      kind: 'skill',
      commands: [],
      skills: [],
      missingSkills: [],
      binaryPath: null,
      binDir: null,
      onPath: null,
      version: null,
    };
  }
  const skillsRoot = path.join(home, '.agents', 'skills');
  const sandboxRoot = typeof env.HM_SANDBOX_ROOT === 'string' ? env.HM_SANDBOX_ROOT.trim() : '';
  const platformKey = isWin ? 'win32' : 'posix';
  const rootReal = realpathSafe(skillsRoot);
  if (sandboxRoot) {
    const sandboxReal = realpathSafe(sandboxRoot) || sandboxRoot;
    const rawInside =
      isPathInsideDir(skillsRoot, sandboxRoot, platformKey) || isPathInsideDir(skillsRoot, sandboxReal, platformKey);
    const realInside = !rootReal || isPathInsideDir(rootReal, sandboxReal, platformKey);
    if (!rawInside || !realInside) {
      return {
        verified: false,
        kind: 'skill',
        commands: [],
        skills: expectedSkills,
        missingSkills: [...expectedSkills],
        binaryPath: null,
        binDir: null,
        onPath: null,
        version: null,
      };
    }
  }
  /** @type {string[]} */
  const missingSkills = [];
  for (const name of expectedSkills) {
    const dir = path.join(skillsRoot, name);
    const lst = lstatSafe(dir);
    const dirReal = lst ? realpathSafe(dir) : null;
    const insideRoot = Boolean(rootReal && dirReal && isPathInsideDir(dirReal, rootReal, platformKey));
    const mdLst = insideRoot ? lstatSafe(path.join(dir, 'SKILL.md')) : null;
    const present = Boolean(lst?.isDirectory() && !lst.isSymbolicLink() && insideRoot && mdLst?.isFile());
    if (!present) missingSkills.push(name);
  }
  return {
    verified: missingSkills.length === 0,
    kind: 'skill',
    commands: [],
    skills: expectedSkills,
    missingSkills,
    binaryPath: null,
    binDir: null,
    onPath: null,
    version: null,
  };
}

/**
 * Single-line JSON error text for a failed post-install verification.
 * @param {any} v
 * @param {(s: string) => string} [clean]
 */
export function formatInstallVerificationError(v, clean = (s) => String(s)) {
  if (v?.kind === 'skill') {
    const missing = (Array.isArray(v.missingSkills) ? v.missingSkills : []).map(clean).join(', ');
    return `Installer exited 0, but expected skill folder(s) with SKILL.md were not found under ~/.agents/skills: ${missing}.`;
  }
  const cmds = (Array.isArray(v?.commands) ? v.commands : []).map(clean).join("' / '");
  return `Installer exited 0, but no '${cmds}' executable was found on PATH or in known install directories.`;
}

/**
 * Human-readable status lines for post-install verification.
 * @param {any} target
 * @param {any} v
 * @param {{ clean?: (s: string) => string, quiet?: boolean }} [opts]
 * @returns {{ stream: 'out' | 'err', color: 'green' | 'yellow' | 'red', text: string }[]}
 */
export function formatInstallVerificationLines(target, v, opts = {}) {
  if (!v || v.verified === null) return [];
  const clean = opts.clean || ((s) => String(s));
  const name = clean(target?.name || target?.id || 'Item');
  const id = clean(target?.id || '');
  if (v.verified === false) {
    const detail =
      v.kind === 'skill'
        ? `expected skill folder(s) with SKILL.md were not found under ~/.agents/skills: ${(Array.isArray(v.missingSkills) ? v.missingSkills : []).map(clean).join(', ')}.`
        : `no '${(Array.isArray(v.commands) ? v.commands : []).map(clean).join("' / '")}' executable was found on PATH or in known install directories.`;
    return [
      { stream: 'err', color: 'red', text: `${name}: install reported success, but ${detail}` },
      { stream: 'err', color: 'yellow', text: `Check the installer output above, then run 'hm install ${id} --force' to retry.` },
    ];
  }
  if (v.kind === 'skill') {
    if (opts.quiet) return [];
    const skills = (Array.isArray(v.skills) ? v.skills : []).map(clean).join(', ');
    return [{ stream: 'out', color: 'green', text: `Verified ${name}: ${skills} (~/.agents/skills)` }];
  }
  if (!v.onPath) {
    return [
      { stream: 'err', color: 'yellow', text: `${name} installed to ${clean(v.binDir)}, which is not on PATH.` },
      { stream: 'err', color: 'yellow', text: clean(v.pathRemediation) },
    ];
  }
  if (opts.quiet) return [];
  const ver = v.version ? ` (v${clean(v.version)})` : '';
  return [{ stream: 'out', color: 'green', text: `Verified ${name}: ${clean(v.binaryPath)}${ver}` }];
}

/**
 * Verify an install of `target`.
 * - `verified: null` when the target kind leaves no executable/skill or names nothing to check.
 * - `verified: false` when no executable exists on PATH or in any known manager bin directory,
 *   or when an expected skill folder (with `SKILL.md`) is missing under `~/.agents/skills`.
 * - `verified: true` otherwise; `onPath: false` carries `pathRemediation`.
 * @param {any} target
 * @param {{ env?: Record<string, string|undefined>, isWin?: boolean, fs?: any, searchDirs?: string[], homeDir?: string, platform?: string, signal?: AbortSignal|null, probeVersion?: ((target: any, binaryPath: string, opts: any) => Promise<string|null>) | false }} [opts]
 */
export async function verifyInstalledTarget(target, opts = {}) {
  const isWin = typeof opts.isWin === 'boolean' ? opts.isWin : IS_WIN;
  const kind = getInstallKind(target);
  if (kind === 'skill') {
    return verifyInstalledSkillTarget(target, { ...opts, isWin });
  }
  if (target?.id === REX_SERVER_UTILITY_ID) {
    return verifyRexServerTarget(target, { ...opts, isWin }, formatPathRemediation);
  }
  const commands = getInstallCommandNames(target);
  if (!canVerifyPostInstall(target) || commands.length === 0) {
    return { verified: null, commands, binaryPath: null, binDir: null, onPath: null, version: null };
  }
  const hit = locateInstalledBinary(target, { ...opts, isWin });
  if (!hit) {
    return { verified: false, commands, binaryPath: null, binDir: null, onPath: false, version: null };
  }
  // Stdio MCP servers often block on stdin when invoked with `--version`; resolve only unless a probe is explicitly passed.
  const probe =
    opts.probeVersion === false
      ? null
      : typeof opts.probeVersion === 'function'
        ? opts.probeVersion
        : kind === 'mcp'
          ? null
          : probeInstalledVersion;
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
