// @ts-check
/**
 * Windows host validation, authoritative `wsl.exe` resolution, and read-only WSL
 * distribution selection shared by the WSL command bridge and WSL package commands (#638).
 */

import fs from 'node:fs';
import path from 'node:path';
import { IS_WIN, IS_WSL, getPlatformLabel, resolveAuthoritativeWindowsSystemRoot } from './platform.js';
import { execCapture } from './scanner.js';
import { CliError, cleanSingleLine, createAbortError, throwIfAborted } from './cli/shared.js';
import { isWindowsHostPath, validateWslDistroName } from './wsl-policy.js';

export { isWindowsHostPath };

/**
 * Resolve the authoritative absolute `wsl.exe` under the Windows NT kernel SystemRoot
 * (`System32\wsl.exe`, or `Sysnative\wsl.exe` from a 32-bit process). Never resolves `wsl.exe` from PATH.
 *
 * @param {{ fs?: typeof fs, resolveSystemRoot?: typeof resolveAuthoritativeWindowsSystemRoot }} [opts]
 * @returns {string | null}
 */
export function resolveTrustedWslExe(opts = {}) {
  const fsOps = opts.fs || fs;
  const resolveRoot = opts.resolveSystemRoot || resolveAuthoritativeWindowsSystemRoot;
  const sysRoot = String(resolveRoot(opts.fs ? { fs: opts.fs } : {}) || '').trim();
  if (!sysRoot || !path.win32.isAbsolute(sysRoot) || /[\0\r\n]/.test(sysRoot)) return null;
  for (const sub of ['System32', 'Sysnative']) {
    const candidate = path.win32.join(sysRoot, sub, 'wsl.exe');
    try {
      if (fsOps.statSync(candidate).isFile()) return candidate;
    } catch {
      // Missing candidate (e.g. Sysnative on 64-bit Windows); try the next directory.
    }
  }
  return null;
}

/**
 * Ensure the current invocation is on a Windows host and not already inside a WSL bridge.
 *
 * @param {string} cmdName
 * @param {{ isWin?: boolean, isWsl?: boolean, env?: Record<string, string | undefined>, platformLabel?: string, allowInSandbox?: boolean }} [opts]
 */
export function assertWindowsHostForWsl(cmdName, opts = {}) {
  const env = opts.env || process.env;
  const safeCmd = cleanSingleLine(cmdName || 'command');
  if (env.HM_WSL_BRIDGED === '1') {
    throw new CliError('Cannot use `--wsl` inside an already WSL-bridged `hm` invocation.', {
      exitCode: 2,
      code: 'WSL_BRIDGE_NESTED',
      hint: `Run \`hm ${safeCmd}\` without \`--wsl\` inside WSL.`,
    });
  }
  if (typeof env.HM_SANDBOX_ROOT === 'string' && env.HM_SANDBOX_ROOT.trim() && !opts.allowInSandbox) {
    throw new CliError('Cannot target a live WSL distribution from inside an isolated sandbox session (`HM_SANDBOX_ROOT` is set).', {
      exitCode: 1,
      code: 'WSL_SANDBOX_BLOCKED',
      hint: `Unset \`HM_SANDBOX_ROOT\` to run \`hm ${safeCmd} --wsl\` against a live WSL distribution.`,
    });
  }
  const isWin = typeof opts.isWin === 'boolean' ? opts.isWin : IS_WIN;
  if (isWin) return;
  const isWsl = typeof opts.isWsl === 'boolean' ? opts.isWsl : IS_WSL;
  if (isWsl) {
    const distro = typeof env.WSL_DISTRO_NAME === 'string' && env.WSL_DISTRO_NAME.trim()
      ? ` (${cleanSingleLine(env.WSL_DISTRO_NAME.trim())})`
      : '';
    throw new CliError(`Already running inside WSL${distro}; run \`hm ${safeCmd}\` directly without \`--wsl\`.`, {
      exitCode: 1,
      code: 'WSL_UNAVAILABLE',
      hint: `Omit \`--wsl\` when running \`hm\` natively inside WSL.`,
    });
  }
  const label = opts.platformLabel || getPlatformLabel();
  throw new CliError(`Option \`--wsl\` is only available on Windows hosts (running on ${cleanSingleLine(label)}).`, {
    exitCode: 1,
    code: 'WSL_UNAVAILABLE',
    hint: `Run \`hm ${safeCmd}\` directly without \`--wsl\`.`,
  });
}

/**
 * Parse `wsl.exe --list --verbose` and optional `--list --running --quiet` output.
 *
 * @param {string} verboseStdout
 * @param {string | null} [runningStdout]
 * @returns {Array<{ name: string, state: string, version: string, isDefault: boolean, running: boolean }>}
 */
export function parseWslDistroListOutput(verboseStdout, runningStdout = null) {
  /** @param {string} text */
  const toLines = (text) =>
    String(text || '')
      .replace(/^\uFEFF/, '')
      .replace(/\0/g, '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

  const runningNames =
    typeof runningStdout === 'string'
      ? new Set(toLines(runningStdout).map((n) => n.toLowerCase()))
      : null;

  /** @type {Array<{ name: string, state: string, version: string, isDefault: boolean, running: boolean }>} */
  const distros = [];
  for (const line of toLines(verboseStdout).slice(1)) {
    const isDefault = line.startsWith('*');
    const cleaned = line.replace(/^\*\s*/, '').trim();
    const parts = cleaned.split(/\s{2,}/);
    if (parts.length >= 3) {
      const name = parts[0].trim();
      const state = parts[1].trim();
      const version = parts[2].trim();
      distros.push({
        name,
        state,
        version,
        isDefault,
        running: runningNames ? runningNames.has(name.toLowerCase()) : state.toLowerCase() === 'running',
      });
    }
  }
  return distros;
}

/**
 * List installed WSL distros read-only using the authoritative `wsl.exe` (never starts stopped distros).
 *
 * @param {{
 *   signal?: AbortSignal | null,
 *   wslExe?: string | null,
 *   execCapture?: typeof execCapture,
 *   fs?: typeof fs,
 *   resolveSystemRoot?: typeof resolveAuthoritativeWindowsSystemRoot,
 * }} [opts]
 * @returns {Promise<{ available: boolean, error: string | null, wslExe: string | null, distros: Array<{ name: string, state: string, version: string, isDefault: boolean, running: boolean }> }>}
 * @feature wsl-probe
 * @boundary Enumerates WSL distributions read-only through the authoritative System32 wsl.exe without waking stopped VMs.
 */
export async function listWslDistrosTrusted(opts = {}) {
  const signal = opts.signal || null;
  throwIfAborted(signal);
  const wslExe =
    typeof opts.wslExe === 'string' && opts.wslExe.trim()
      ? opts.wslExe.trim()
      : resolveTrustedWslExe({ fs: opts.fs, resolveSystemRoot: opts.resolveSystemRoot });
  if (!wslExe) {
    return {
      available: false,
      error: 'Trusted wsl.exe not found in the Windows system directory.',
      wslExe: null,
      distros: [],
    };
  }
  const runCapture = typeof opts.execCapture === 'function' ? opts.execCapture : execCapture;
  const verboseRes = await runCapture(wslExe, ['--list', '--verbose'], {
    timeoutMs: 4000,
    encoding: 'utf16le',
    signal,
  });
  throwIfAborted(signal);
  if (!verboseRes || verboseRes.aborted) {
    throw createAbortError('WSL distro list aborted');
  }
  if (verboseRes.code !== 0) {
    const errText = cleanSingleLine(
      String(verboseRes.stderr || verboseRes.stdout || verboseRes.error || 'WSL unavailable').replace(/\0/g, '')
    );
    return { available: false, error: errText || 'WSL unavailable', wslExe, distros: [] };
  }
  const runningRes = await runCapture(wslExe, ['--list', '--running', '--quiet'], {
    timeoutMs: 4000,
    encoding: 'utf16le',
    signal,
  });
  throwIfAborted(signal);
  const runningStdout = runningRes && runningRes.code === 0 ? String(runningRes.stdout || '') : null;
  return {
    available: true,
    error: null,
    wslExe,
    distros: parseWslDistroListOutput(String(verboseRes.stdout || ''), runningStdout),
  };
}

/**
 * Resolve the target WSL distribution (explicit `[distro]` or default distro) on Windows.
 *
 * @param {string | null | undefined} requestedDistro
 * @param {{
 *   cmdName: string,
 *   signal?: AbortSignal | null,
 *   isWin?: boolean,
 *   isWsl?: boolean,
 *   env?: Record<string, string | undefined>,
 *   platformLabel?: string,
 *   allowInSandbox?: boolean,
 *   wslExe?: string | null,
 *   listDistros?: typeof listWslDistrosTrusted,
 *   execCapture?: typeof execCapture,
 *   fs?: typeof fs,
 *   resolveSystemRoot?: typeof resolveAuthoritativeWindowsSystemRoot,
 * }} opts
 * @returns {Promise<{ distro: { name: string, state: string, version: string, isDefault: boolean, running: boolean }, wslExe: string, distros: Array<{ name: string, state: string, version: string, isDefault: boolean, running: boolean }> }>}
 */
export async function resolveTargetWslDistro(requestedDistro, opts) {
  assertWindowsHostForWsl(opts.cmdName, opts);
  const validatedName =
    typeof requestedDistro === 'string' && requestedDistro.trim()
      ? validateWslDistroName(requestedDistro)
      : null;

  const listFn = typeof opts.listDistros === 'function' ? opts.listDistros : listWslDistrosTrusted;
  const info = await listFn({
    signal: opts.signal || null,
    wslExe: opts.wslExe || null,
    execCapture: opts.execCapture,
    fs: opts.fs,
    resolveSystemRoot: opts.resolveSystemRoot,
  });
  throwIfAborted(opts.signal || null);

  if (!info?.available) {
    throw new CliError(cleanSingleLine(info?.error || 'WSL is unavailable on this host.'), {
      exitCode: 1,
      code: 'WSL_UNAVAILABLE',
      hint: "Verify WSL is installed and enabled (`wsl --status` or `hm wsl`).",
    });
  }

  const distros = Array.isArray(info.distros) ? info.distros : [];
  if (distros.length === 0) {
    throw new CliError('No WSL distributions are installed on this host.', {
      exitCode: 1,
      code: 'WSL_NO_DISTROS',
      hint: 'Install a WSL distribution first (for example `wsl --install -d Ubuntu`).',
    });
  }

  let matched = null;
  if (validatedName) {
    matched = distros.find((d) => String(d.name || '').toLowerCase() === validatedName.toLowerCase()) || null;
    if (!matched) {
      const availableNames = distros.map((d) => cleanSingleLine(d.name)).filter(Boolean);
      throw new CliError(`WSL distro "${cleanSingleLine(validatedName)}" not found.`, {
        exitCode: 1,
        code: 'DISTRO_NOT_FOUND',
        hint:
          availableNames.length > 0
            ? `Available distros: ${availableNames.join(', ')}.`
            : "Run 'hm wsl' to list installed WSL distributions.",
      });
    }
  } else {
    matched = distros.find((d) => d.isDefault) || null;
    if (!matched) {
      const availableNames = distros.map((d) => cleanSingleLine(d.name)).filter(Boolean);
      throw new CliError('No default WSL distribution is configured.', {
        exitCode: 1,
        code: 'WSL_NO_DEFAULT_DISTRO',
        hint:
          availableNames.length > 0
            ? `Specify a distro explicitly with \`--wsl=<distro>\` (available: ${availableNames.join(', ')}).`
            : 'Specify a distro explicitly with `--wsl=<distro>` or set a default with `wsl --set-default <distro>`.',
      });
    }
  }

  const resolvedExe =
    (typeof info.wslExe === 'string' && info.wslExe.trim()) ||
    (typeof opts.wslExe === 'string' && opts.wslExe.trim()) ||
    resolveTrustedWslExe({ fs: opts.fs, resolveSystemRoot: opts.resolveSystemRoot });
  if (!resolvedExe) {
    throw new CliError('Trusted wsl.exe not found in the Windows system directory.', {
      exitCode: 1,
      code: 'WSL_UNAVAILABLE',
      hint: 'Ensure Windows Subsystem for Linux is installed under System32.',
    });
  }

  return { distro: matched, wslExe: resolvedExe, distros };
}
