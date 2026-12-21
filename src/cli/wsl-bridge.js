// @ts-check
/**
 * WSL-side command execution bridge and strict host/WSL isolation primitives (#638).
 *
 * Routes `--wsl [distro]` invocations for `doctor`, `backup`, `clean`, `mcp`, `hooks`,
 * `rules`, and `skills` (plus non-harness `install` items) directly into the target WSL
 * Linux distribution using the authoritative Windows System32 `wsl.exe` (`shell: false`).
 *
 * Guarantees:
 * - Never mutates Windows host state (config, cache, backups, activity log, or files)
 *   when targeting a WSL distro.
 * - Scrubs Windows-side `HM_*` / `XDG_*` / `CODEX_HOME` / `CLAUDE_CONFIG_DIR` overrides
 *   both from `WSLENV` and inside WSL via `env -u ...`, and switches to Linux `$HOME`
 *   so Windows CWD (`/mnt/<drive>/Users/...`) never leaks into WSL commands.
 * - Passes every forwarded CLI argument as a literal OS argv element (zero shell
 *   interpolation of user arguments).
 */

import crypto from 'node:crypto';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MIN_NODE_MAJOR } from '../app-version.js';
import { terminateChildProcess } from '../subprocess.js';
import { execCapture } from '../scanner.js';
import { runWslGuardBash } from '../wsl-pkg-guards.js';
import { isOfflineMode } from '../net.js';
import { CliError, VALUE_FLAG_MAP, cleanSingleLine, createAbortError, throwIfAborted } from './shared.js';
import {
  assertWindowsHostForWsl,
  isWindowsHostPath,
  listWslDistrosTrusted,
  parseWslDistroListOutput,
  resolveTargetWslDistro,
  resolveTrustedWslExe,
} from './wsl-target.js';
import {
  SAFE_WSL_DISTRO_RE,
  WSL_BRIDGE_INSTALL_MANAGERS_GUARD,
  WSL_BRIDGE_UNAVAILABLE_SENTINEL,
  WSL_CFG_MISSING_SENTINEL,
  WSL_CONFIG_MAX_BYTES,
  WSL_CONFIG_MAX_STDOUT_BYTES,
  WSL_FIND_NATIVE_RUNTIME_FUNCS,
  WSL_HOST_PATH_BLOCKED_SENTINEL,
  WSL_ISOLATION_ENV_VARS,
  WSL_ISOLATION_UNSET_ARGS,
  WSL_POLICY_PRESERVING_UNSET_ARGS,
  WSL_NATIVE_PATH_PRELUDE,
  WSL_PRE_MUTATION_BACKUP_SCRIPT,
  WSL_READ_CONFIG_SCRIPT,
  buildIsolatedWslEnv,
  buildWslPackageInstallPrelude,
  extractFramedWslConfigPayload,
  readWslDistroConfig,
  runWslPreMutationBackup,
  validateWslDistroName,
} from './wsl-policy.js';

export {
  SAFE_WSL_DISTRO_RE,
  WSL_BRIDGE_INSTALL_MANAGERS_GUARD,
  WSL_BRIDGE_UNAVAILABLE_SENTINEL,
  WSL_CFG_MISSING_SENTINEL,
  WSL_CONFIG_MAX_BYTES,
  WSL_CONFIG_MAX_STDOUT_BYTES,
  WSL_HOST_PATH_BLOCKED_SENTINEL,
  WSL_ISOLATION_ENV_VARS,
  WSL_ISOLATION_UNSET_ARGS,
  WSL_POLICY_PRESERVING_UNSET_ARGS,
  WSL_NATIVE_PATH_PRELUDE,
  WSL_PRE_MUTATION_BACKUP_SCRIPT,
  WSL_READ_CONFIG_SCRIPT,
  assertWindowsHostForWsl,
  buildIsolatedWslEnv,
  buildWslPackageInstallPrelude,
  extractFramedWslConfigPayload,
  isWindowsHostPath,
  listWslDistrosTrusted,
  parseWslDistroListOutput,
  readWslDistroConfig,
  resolveTargetWslDistro,
  resolveTrustedWslExe,
  runWslPreMutationBackup,
  validateWslDistroName,
};

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const HOST_HM_BIN_PATH = path.resolve(MODULE_DIR, '..', '..', 'bin', 'hm.js');

const PATH_VALUE_FLAGS = new Set(['--cwd', '--source', '--repo', '--save', '--output', '--out', '-o']);

/**
 * Fixed WSL launcher script: never interpolates any user-supplied text.
 * Protocol: `$1` = optional Windows `bin/hm.js` path, `$2` = optional effective `--cwd`,
 * `$3` = optional stdout banner-separation marker, `$4` = `1` to enforce npm/pnpm/uv/bun
 * package-manager destination guards before bridged installs (`0` otherwise),
 * `$5` = comma-separated 0-based index spec of forwarded args to tilde-expand against `$HOME`,
 * `$6` = integer count N of tagged path operands (`H:<path>` resolved against `$HOME`,
 * `C:<path>` resolved against `${base_cwd:-$HOME}`), next N args = tagged operands,
 * remaining `"$@"` = literal forwarded CLI args.
 */
/** @param {boolean} includePkgGuards */
function buildWslBridgeLauncherScript(includePkgGuards) {
  return [
  'host_bin_win="$1"; shift',
  'base_cwd="$1"; shift',
  'stdout_marker="$1"; shift',
  'check_pkg_mgrs="$1"; shift',
  'expand_spec="$1"; shift',
  'check_count="$1"; shift',
  WSL_NATIVE_PATH_PRELUDE,
  'check_wsl_isolated_path() {',
  '  local p="$1" b="${2:-$HOME}"',
  '  [ -n "$p" ] || return 0',
  '  _hm_check_both_paths "Path" "$p" "$b"',
  '}',
  'if [ -n "$base_cwd" ]; then check_wsl_isolated_path "$base_cwd" "$HOME"; fi',
  '_hm_i=0',
  'while [ "$_hm_i" -lt "${check_count:-0}" ] && [ "$#" -gt 0 ]; do',
  '  _hm_entry="$1"; shift',
  '  _hm_base="$HOME"',
  '  if [ "${_hm_entry#C:}" != "$_hm_entry" ]; then',
  '    _hm_base="${base_cwd:-$HOME}"',
  '    _hm_entry="${_hm_entry#C:}"',
  '  elif [ "${_hm_entry#H:}" != "$_hm_entry" ]; then',
  '    _hm_entry="${_hm_entry#H:}"',
  '  fi',
  '  check_wsl_isolated_path "$_hm_entry" "$_hm_base"',
  '  _hm_i=$((_hm_i + 1))',
  'done',
  '_hm_expand_tilde() {',
  '  case "$1" in "~") printf \'%s\' "$HOME" ;; "~/"*) printf \'%s/%s\' "$HOME" "${1#\\~/}" ;; *) printf \'%s\' "$1" ;; esac',
  '}',
  'if [ -n "$expand_spec" ]; then',
  '  _hm_fwd=() _hm_idx=0',
  '  for _hm_arg in "$@"; do',
  '    case ",$expand_spec," in',
  '      *",=${_hm_idx},"*) _hm_k="${_hm_arg%%=*}"; _hm_v="${_hm_arg#*=}"; _hm_fwd+=("${_hm_k}=$(_hm_expand_tilde "$_hm_v")") ;;',
  '      *",${_hm_idx},"*) _hm_fwd+=("$(_hm_expand_tilde "$_hm_arg")") ;;',
  '      *) _hm_fwd+=("$_hm_arg") ;;',
  '    esac',
  '    _hm_idx=$((_hm_idx + 1))',
  '  done',
  '  set -- "${_hm_fwd[@]}"',
  'fi',
  '_hm_emit_stdout_marker() {',
  '  case "$stdout_marker" in',
  '    "") ;;',
  '    FD9:*) printf \'%s\' "${stdout_marker#FD9:}" >&9; exec 9>&- ;;',
  '    *) printf \'%s\\n\' "$stdout_marker" ;;',
  '  esac',
  '}',
  WSL_FIND_NATIVE_RUNTIME_FUNCS,
  'native_node=$(find_native_node || true)',
  'if [ -n "$native_node" ]; then',
  '  native_node_dir="${native_node%/*}"',
  '  export PATH="$native_node_dir:$PATH"',
  'fi',
  'native_hm=$(find_native_bin hm || find_native_bin harness-mgr || true)',
  'if [ -n "$native_hm" ] && [ -n "$native_node" ]; then',
  '  native_hm_dir="${native_hm%/*}"',
  '  export PATH="$native_node_dir:$native_hm_dir:$PATH"',
  'elif [ -n "$native_hm" ]; then',
  '  native_hm_dir="${native_hm%/*}"',
  '  export PATH="$native_hm_dir:$PATH"',
  'fi',
  ...(includePkgGuards
    ? [
        '# Run package-manager destination guards AFTER finalizing PATH so the checked executable matches the installer.',
        'if [ "$check_pkg_mgrs" = "1" ]; then',
        WSL_BRIDGE_INSTALL_MANAGERS_GUARD,
        'fi',
      ]
    : []),
  '# Prefer the current host bin/hm.js with a supported native Node.js runtime so bridged runs always enforce current isolation checks.',
  'if [ -n "$native_node" ] && [ -n "$host_bin_win" ]; then',
  '  host_bin_linux=$(wslpath -a -u -- "$host_bin_win" 2>/dev/null || true)',
  '  if [ -n "$host_bin_linux" ] && [ -f "$host_bin_linux" ] && [ -r "$host_bin_linux" ]; then',
  '    _hm_emit_stdout_marker',
  '    exec "$native_node" "$host_bin_linux" "$@"',
  '  fi',
  'fi',
  '_hm_guest_supports_isolation() {',
  '  local hm_bin="$1" real_hm pkg_root bridge',
  '  real_hm=$(_hm_readlink_any "$hm_bin")',
  '  pkg_root="${real_hm%/bin/*}"',
  '  [ -n "$pkg_root" ] && [ "$pkg_root" != "$real_hm" ] || return 1',
  '  bridge="$pkg_root/src/cli/wsl-bridge.js"',
  '  [ -f "$bridge" ] || bridge="$pkg_root/src/wsl-bridge.js"',
  '  [ -f "$bridge" ] && grep -q \'enforceBridgedWslInstallGuard\' "$bridge" 2>/dev/null',
  '}',
  'if [ -n "$native_node" ] && [ -n "$native_hm" ] && { [ -z "$host_bin_win" ] || _hm_guest_supports_isolation "$native_hm"; }; then',
  '  _hm_real_hm=$(_hm_readlink_any "$native_hm")',
  '  _hm_first_line=""; IFS= read -r _hm_first_line < "$native_hm" 2>/dev/null || true',
  '  case "$_hm_real_hm:$_hm_first_line" in',
  '    *.js:*|*.mjs:*|*.cjs:*|*node*)',
  '      if [ -f "$_hm_real_hm" ] && [ -r "$_hm_real_hm" ] && ! is_windows_backed_path "$_hm_real_hm"; then',
  '        _hm_emit_stdout_marker',
  '        exec "$native_node" "$_hm_real_hm" "$@"',
  '      fi',
  '      ;;',
  '    *)',
  '      if is_safe_probe_exec "$native_hm"; then',
  '        _hm_emit_stdout_marker',
  '        exec "$native_hm" "$@"',
  '      fi',
  '      ;;',
  '  esac',
  'fi',
  'if [ "${HM_WSL_BRIDGE_PIPED:-0}" = "1" ]; then',
  `  printf '%s\\n' '${WSL_BRIDGE_UNAVAILABLE_SENTINEL}' >&2`,
  'else',
  `  printf 'Error: Neither native Linux hm nor Node.js >= ${MIN_NODE_MAJOR} was found inside this WSL distro.\\n' >&2`,
  'fi',
  'exit 127',
].join('\n');
}

const WSL_BRIDGE_LAUNCHER_SCRIPT_BASE = buildWslBridgeLauncherScript(false);
const WSL_BRIDGE_LAUNCHER_SCRIPT_PKG = buildWslBridgeLauncherScript(true);

/**
 * Return the static WSL bridge launcher bash script (with or without package-manager guards).
 * @param {boolean} [includePkgGuards]
 * @returns {string}
 */
export function getWslBridgeLauncherScript(includePkgGuards = false) {
  return includePkgGuards ? WSL_BRIDGE_LAUNCHER_SCRIPT_PKG : WSL_BRIDGE_LAUNCHER_SCRIPT_BASE;
}

/**
 * Collect every parsed path operand (both option values and command-specific positional paths,
 * case-insensitive on subactions) paired with the handler's resolution base (`home` vs `cwd`).
 *
 * @param {string} cmdName
 * @param {Record<string, any>} ctx
 * @returns {Array<{ label: string, value: string, base: 'home' | 'cwd' }>}
 */
export function collectWslPathOperands(cmdName, ctx) {
  /** @type {Array<{ label: string, value: string, base: 'home' | 'cwd' }>} */
  const paths = [];
  /** @param {string} label @param {unknown} val @param {'home' | 'cwd'} [base] */
  const add = (label, val, base = 'home') => {
    if (typeof val === 'string' && val.trim() && val.trim() !== '-') {
      paths.push({ label, value: val.trim(), base });
    }
  };
  const pos = Array.isArray(ctx?.positional) ? ctx.positional : [];
  const sub = String(pos[0] || '').toLowerCase();
  const isProjectSyncSource = (cmdName === 'rules' || cmdName === 'mcp') && sub === 'sync';

  // Process CWD inside the bridge is `$HOME`; `--save`/`--output`/`--cwd` resolve against it,
  // while `rules sync` / `mcp sync` resolve `--source` against the selected `--cwd`.
  const isSkillsSyncScope =
    cmdName === 'skills' &&
    sub === 'sync' &&
    typeof ctx?.cliSource === 'string' &&
    !/[\\/]/.test(ctx.cliSource.trim()) &&
    !ctx.cliSource.trim().startsWith('.') &&
    !ctx.cliSource.trim().startsWith('~') &&
    !/^[A-Za-z]:/.test(ctx.cliSource.trim());
  add('--cwd', ctx?.cliCwd, 'home');
  if (!isSkillsSyncScope) add('--source', ctx?.cliSource, isProjectSyncSource ? 'cwd' : 'home');
  if (ctx?.cliSourceDir && ctx.cliSourceDir !== ctx?.cliSource) {
    add('--repo', ctx.cliSourceDir, 'home');
  }
  add('--save', ctx?.cliSavePath, 'home');
  add('--output', ctx?.cliOutPath, 'home');

  if (cmdName === 'backup') {
    if (sub === 'export' && pos[2]) add('export destination', pos[2], 'home');
    if (sub === 'import' && pos[1]) add('import source', pos[1], 'home');
    if ((sub === 'restore' || sub === 'diff') && pos[2]) add(`backup ${sub} path`, pos[2], 'home');
  } else if (cmdName === 'skills') {
    if ((sub === 'split' || sub === 'lazy-load') && pos[1]) add(`skills ${sub} target`, pos[1], 'cwd');
  } else if (cmdName === 'rules') {
    if (sub === 'lazy-load' && pos[1]) add('rules lazy-load target', pos[1], 'cwd');
  }
  return paths;
}

/**
 * Reject any path argument targeting the Windows host filesystem when `--wsl` is active
 * so a WSL-targeted command can never read from or mutate Windows host paths.
 *
 * @param {string} cmdName
 * @param {Record<string, any>} ctx
 * @returns {string[]} Tagged path operands (`H:<path>` / `C:<path>`) for WSL-side mount/symlink verification.
 */
export function validateWslIsolatedArgs(cmdName, ctx) {
  const entries = collectWslPathOperands(cmdName, ctx);
  for (const { label, value } of entries) {
    if (/[\r\n\0]/.test(value)) {
      throw new CliError(
        `Invalid ${label} path "${cleanSingleLine(value)}" for \`--wsl\`: newlines and NUL bytes are disallowed.`,
        {
          exitCode: 2,
          code: 'INVALID_OPTION',
          hint: 'Pass a single-line WSL Linux path without newline or NUL characters.',
        }
      );
    }
    if (isWindowsHostPath(value)) {
      throw new CliError(
        `Invalid ${label} path "${cleanSingleLine(value)}" for \`--wsl\`: Windows host paths are disallowed when targeting a WSL distro.`,
        {
          exitCode: 2,
          code: 'INVALID_OPTION',
          hint: 'Pass a WSL Linux path (for example `/home/<user>/project` or `~/project`) to keep Windows host and WSL state isolated.',
        }
      );
    }
  }
  return [...new Set(entries.map((e) => `${e.base === 'cwd' ? 'C' : 'H'}:${e.value}`))];
}

/**
 * Compute exact 0-based indices inside `forwardedArgs` whose values should have leading `~` / `~/`
 * expanded against Linux `$HOME` inside WSL (aligned with `VALUE_FLAG_MAP` and host path checks).
 * Attached `--flag=val` / `-o=val` entries are prefixed with `=`.
 *
 * @param {string} cmdName
 * @param {string[]} forwardedArgs
 * @returns {string}
 */
export function collectForwardedTildeExpandSpec(cmdName, forwardedArgs) {
  if (!Array.isArray(forwardedArgs) || forwardedArgs.length === 0) return '';
  const normCmd = String(cmdName || '').trim().toLowerCase();
  /** @type {string[]} */
  const specs = [];
  /** @type {number[]} */
  const posArgIndices = [];
  let sawCmd = false;
  let afterDd = false;
  for (let i = 0; i < forwardedArgs.length; i++) {
    const a = String(forwardedArgs[i] ?? '');
    if (!afterDd) {
      if (a === '--') { afterDd = true; continue; }
      const eq = a.indexOf('=');
      if (eq > 0 && a.startsWith('-')) {
        if (PATH_VALUE_FLAGS.has(a.slice(0, eq))) specs.push(`=${i}`);
        continue;
      }
      if (PATH_VALUE_FLAGS.has(a)) {
        if (i + 1 < forwardedArgs.length) specs.push(String(++i));
        continue;
      }
      const meta = VALUE_FLAG_MAP.get(a);
      if (meta && !meta.booleanOnCommands?.includes(normCmd)) {
        const next = forwardedArgs[i + 1];
        if (next !== undefined && (!meta.optionalOnCommands?.includes(normCmd) || !String(next).startsWith('-'))) {
          i += 1;
        }
        continue;
      }
      if (a.startsWith('-') && a.length > 1) continue;
    }
    if (!sawCmd) { sawCmd = true; continue; }
    posArgIndices.push(i);
  }
  const sub = posArgIndices.length > 0 ? String(forwardedArgs[posArgIndices[0]] || '').toLowerCase() : '';
  if (normCmd === 'backup') {
    if (sub === 'export' && posArgIndices[2] !== undefined) specs.push(String(posArgIndices[2]));
    if (sub === 'import' && posArgIndices[1] !== undefined) specs.push(String(posArgIndices[1]));
    if ((sub === 'restore' || sub === 'diff') && posArgIndices[2] !== undefined) specs.push(String(posArgIndices[2]));
  } else if (normCmd === 'skills') {
    if ((sub === 'split' || sub === 'lazy-load') && posArgIndices[1] !== undefined) specs.push(String(posArgIndices[1]));
  } else if (normCmd === 'rules') {
    if (sub === 'lazy-load' && posArgIndices[1] !== undefined) specs.push(String(posArgIndices[1]));
  }
  return specs.join(',');
}

/**
 * Construct the literal `wsl.exe` argument vector for bridging `hm <cmd> ...` into a WSL distro.
 *
 * @param {string} distroName
 * @param {string[]} forwardedArgs
 * @param {{ offline?: boolean, noInput?: boolean, hostBinPath?: string | null, piped?: boolean, checkPaths?: string[], baseCwd?: string | null, stdoutMarker?: string | null, checkPackageManagers?: boolean, cmdName?: string | null }} [opts]
 * @returns {string[]}
 */
export function buildWslBridgeSpawnArgs(distroName, forwardedArgs, opts = {}) {
  const safeDistro = validateWslDistroName(distroName);
  const offline = Boolean(opts.offline);
  const noInput = Boolean(opts.noInput);
  const piped = opts.piped !== false;
  const hostBin = typeof opts.hostBinPath === 'string' ? opts.hostBinPath : HOST_HM_BIN_PATH;
  const baseCwd = typeof opts.baseCwd === 'string' ? opts.baseCwd.trim() : '';
  const stdoutMarker = typeof opts.stdoutMarker === 'string' ? opts.stdoutMarker : '';
  const checkPkgMgrs = opts.checkPackageManagers ? '1' : '0';
  const inferredCmd = opts.cmdName || forwardedArgs.find((a) => typeof a === 'string' && !a.startsWith('-')) || '';
  const expandSpec = collectForwardedTildeExpandSpec(inferredCmd, forwardedArgs);
  const checkPaths = Array.isArray(opts.checkPaths)
    ? opts.checkPaths.filter((p) => typeof p === 'string' && p.trim().length > 0)
    : [];
  const envArgs = [
    ...WSL_POLICY_PRESERVING_UNSET_ARGS,
    ...(offline ? ['HM_OFFLINE=1'] : []),
    ...(noInput ? ['GIT_TERMINAL_PROMPT=0', 'GCM_INTERACTIVE=never'] : []),
    `HM_WSL_BRIDGE_PIPED=${piped ? '1' : '0'}`,
    'HM_WSL_BRIDGED=1',
  ];
  const scriptArgs = [hostBin, baseCwd, stdoutMarker, checkPkgMgrs, expandSpec, String(checkPaths.length), ...checkPaths, ...forwardedArgs];
  const launcherScript = getWslBridgeLauncherScript(Boolean(opts.checkPackageManagers));
  // Never run guest login/rc profiles before WSL isolation checks so host-touching startup hooks cannot execute.
  const bashInvocation = ['bash', '--noprofile', '--norc', '-c', launcherScript, '_', ...scriptArgs];
  return ['-d', safeDistro, '--cd', '/', '--exec', 'env', ...envArgs, ...bashInvocation];
}

const BRIDGED_PKG_OWNERS = Object.freeze({
  npm: 'npm',
  npx: 'npm',
  pnpm: 'pnpm',
  uv: 'uv',
  bun: 'bun',
  go: 'go',
  cargo: 'cargo',
  pipx: 'pipx',
  volta: 'volta',
  brew: 'homebrew',
});

const SYSTEM_PKG_CMD_MAP = Object.freeze({
  'apt-get': 'apt',
  apt: 'apt',
  dnf: 'dnf',
  yum: 'yum',
  pacman: 'pacman',
  zypper: 'zypper',
  apk: 'apk',
});

/**
 * Quote an argv array as a shell command string for `buildWslPackageInstallPrelude` inspection.
 * @param {string} cmd
 * @param {string[]} args
 * @returns {string}
 */
function formatInstallActionForGuard(cmd, args) {
  const quote = (/** @type {string} */ s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
  return [cmd, ...args].map((tok) => quote(tok)).join(' ');
}

/**
 * Guard a single resolved Discover install action inside a WSL-bridged `hm install` run,
 * checking ONLY the executable and package manager that `inst` actually invokes.
 *
 * @param {{ cmd: string, args?: string[], label?: string, cwd?: string | null, nativePackageManager?: string | null }} inst
 * @param {(line: string, isErr?: boolean) => void} [onLine]
 * @param {{ env?: Record<string, string | undefined>, cwd?: string | null, signal?: AbortSignal | null, execCapture?: typeof execCapture }} [opts]
 * @returns {Promise<{ ok: false, cancelled?: boolean, code: number | null, error?: string } | null>}
 */
export async function enforceBridgedWslInstallGuard(inst, onLine = () => {}, opts = {}) {
  const cmd = typeof inst?.cmd === 'string' ? inst.cmd.trim() : '';
  if (!cmd) return null;
  const args = Array.isArray(inst?.args) ? inst.args.map((a) => String(a)) : [];
  const effectiveCwd =
    (typeof opts?.cwd === 'string' && opts.cwd.trim()) ||
    (typeof inst?.cwd === 'string' && inst.cwd.trim()) ||
    null;
  if (effectiveCwd && isWindowsHostPath(effectiveCwd)) {
    const cleanedErr = `Blocked Windows-backed WSL installer cwd: ${cleanSingleLine(effectiveCwd)}`;
    if (typeof onLine === 'function') onLine(cleanedErr, true);
    return { ok: false, code: 2, error: cleanedErr };
  }
  const base = path.posix.basename(cmd.replace(/\\/g, '/')).toLowerCase();
  let cmdDesc = '';
  /** @type {string | null} */
  let owner = null;
  /** @type {string | null} */
  let nativePackageManager = typeof inst?.nativePackageManager === 'string' && inst.nativePackageManager.trim()
    ? inst.nativePackageManager.trim().toLowerCase()
    : null;
  /** @type {string | null} */
  let activePath = null;
  /** @type {string[] | null} */
  let guardArgs = null;
  if (base === 'bash' || base === 'sh') {
    const cIdx = args.findIndex((a) => a === '-c' || a === '-lc');
    cmdDesc = cIdx >= 0 && typeof args[cIdx + 1] === 'string' ? args[cIdx + 1] : formatInstallActionForGuard(cmd, args);
  } else {
    owner = BRIDGED_PKG_OWNERS[/** @type {keyof typeof BRIDGED_PKG_OWNERS} */ (base)] || null;
    if (!nativePackageManager) nativePackageManager = SYSTEM_PKG_CMD_MAP[/** @type {keyof typeof SYSTEM_PKG_CMD_MAP} */ (base)] || null;
    if (base === 'sudo') {
      const targetBin = args.find((a) => a && !a.startsWith('-')) || '';
      const targetBase = targetBin ? path.posix.basename(targetBin.replace(/\\/g, '/')).toLowerCase() : '';
      if (!nativePackageManager && targetBase) nativePackageManager = SYSTEM_PKG_CMD_MAP[/** @type {keyof typeof SYSTEM_PKG_CMD_MAP} */ (targetBase)] || null;
      if (targetBin.startsWith('/')) activePath = targetBin;
    }
    cmdDesc = formatInstallActionForGuard(cmd, args);
    guardArgs = [cmd, ...args];
  }
  const prelude = buildWslPackageInstallPrelude(cmdDesc, { owner, nativePackageManager, activePath, args: guardArgs, cwd: effectiveCwd });
  const guardOpts = {
    env: opts?.env || process.env,
    signal: opts?.signal || null,
    timeoutMs: 10_000,
  };
  const res =
    typeof opts?.execCapture === 'function'
      ? await opts.execCapture('bash', ['--noprofile', '--norc', '-c', prelude], guardOpts)
      : await runWslGuardBash(prelude, guardOpts);
  if (opts?.signal?.aborted || res?.aborted) {
    return { ok: false, cancelled: true, code: null };
  }
  if (!res || res.code !== 0) {
    const rawErr = String(res?.stderr || res?.error || 'Blocked Windows-backed WSL package destination').trim();
    const cleanedErr = cleanSingleLine(rawErr.replaceAll(WSL_HOST_PATH_BLOCKED_SENTINEL, '')) || 'Blocked Windows-backed WSL package destination';
    if (typeof onLine === 'function') onLine(cleanedErr, true);
    return { ok: false, code: Number.isInteger(res?.code) ? res.code : 2, error: cleanedErr };
  }
  return null;
}

/**
 * Write chunks to a destination stream while pausing the child readable stream on backpressure
 * until `drain`, cleaning up any pending `drain` listener on exit/abort.
 *
 * @param {any} srcStream
 * @param {any} destStream
 */
function createBackpressureWriter(srcStream, destStream) {
  let paused = false;
  let broken = false;
  const onDrain = () => {
    paused = false;
    if (!broken) srcStream?.resume?.();
  };
  const onError = () => {
    broken = true;
    if (paused) {
      paused = false;
      destStream?.removeListener?.('drain', onDrain);
    }
    srcStream?.resume?.();
  };
  if (typeof destStream?.on === 'function') destStream.on('error', onError);
  return {
    write: (/** @type {any} */ chunk) => {
      if (broken) return false;
      let ok;
      try {
        ok = destStream.write(chunk);
      } catch {
        onError();
        return false;
      }
      if (ok === false && !paused && typeof srcStream?.pause === 'function' && typeof destStream?.once === 'function') {
        paused = true;
        srcStream.pause();
        destStream.once('drain', onDrain);
      }
      return ok;
    },
    dispose: () => {
      if (paused) {
        paused = false;
        destStream?.removeListener?.('drain', onDrain);
      }
      destStream?.removeListener?.('error', onError);
    },
  };
}

/**
 * Strip any WSL login-profile banner emitted on stdout before our per-invocation marker line,
 * keeping `--json` and piped stdout strictly free of shell startup chatter.
 *
 * @param {string} stdoutMarker
 * @param {{ write: (chunk: any) => any }} outStream
 */
function createStdoutBannerFilter(stdoutMarker, outStream) {
  if (!stdoutMarker) {
    return {
      write: (/** @type {any} */ chunk) => outStream.write(chunk),
      sawMarker: () => true,
      getPreMarkerText: () => '',
      discard: () => {},
    };
  }
  const markerBuf = Buffer.from(stdoutMarker, 'utf8');
  let sawMarker = false;
  /** @type {Buffer} */
  let pending = Buffer.alloc(0);
  /** @type {Buffer} */
  let preMarkerHead = Buffer.alloc(0);
  return {
    write: (/** @type {any} */ chunk) => {
      if (sawMarker) {
        outStream.write(chunk);
        return;
      }
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      if (preMarkerHead.length < 2048) {
        preMarkerHead = Buffer.concat([preMarkerHead, buf.subarray(0, 2048 - preMarkerHead.length)]);
      }
      pending = Buffer.concat([pending, buf]);
      const idx = pending.indexOf(stdoutMarker, 0, 'utf8');
      if (idx >= 0) {
        let afterIdx = idx + markerBuf.length;
        if (afterIdx < pending.length && pending[afterIdx] === 0x0d) afterIdx += 1;
        if (afterIdx < pending.length && pending[afterIdx] === 0x0a) {
          afterIdx += 1;
          sawMarker = true;
          preMarkerHead = Buffer.alloc(0);
          const remainder = pending.subarray(afterIdx);
          pending = Buffer.alloc(0);
          if (remainder.length > 0) outStream.write(remainder);
        }
      } else if (pending.length > 65_536) {
        // Retain enough tail bytes to catch a marker split across chunk boundaries.
        pending = pending.subarray(pending.length - (markerBuf.length + 16));
      }
    },
    sawMarker: () => sawMarker,
    getPreMarkerText: () => (sawMarker ? '' : cleanSingleLine(preMarkerHead.toString('utf8').replace(/\0/g, '')).slice(0, 300)),
    discard: () => {
      pending = Buffer.alloc(0);
    },
  };
}

/**
 * Reuse an already-resolved WSL target from a caller (avoiding duplicate `wsl.exe --list` probes).
 * @param {Record<string, any> | null | undefined} resolvedTarget
 */
function reuseResolvedWslTarget(resolvedTarget) {
  if (
    !resolvedTarget ||
    typeof resolvedTarget.distro?.name !== 'string' ||
    !resolvedTarget.distro.name.trim() ||
    typeof resolvedTarget.wslExe !== 'string' ||
    !resolvedTarget.wslExe.trim()
  ) {
    return null;
  }
  return {
    distro: { ...resolvedTarget.distro, name: validateWslDistroName(resolvedTarget.distro.name) },
    wslExe: resolvedTarget.wslExe.trim(),
  };
}

/**
 * Map sentinel-tagged WSL bridge close outcomes to structured `CliError` instances.
 * @param {{ distroName: string, exitCode: number, sawHostPathBlocked: boolean, sawUnavailable: boolean, stderrTail: string, preMarkerStdout?: string, missingStdoutMarker: boolean }} state
 * @returns {CliError | null}
 */
function buildWslBridgeCloseError({ distroName, exitCode, sawHostPathBlocked, sawUnavailable, stderrTail, preMarkerStdout = '', missingStdoutMarker }) {
  const safeName = cleanSingleLine(distroName);
  if (exitCode === 2 && (sawHostPathBlocked || stderrTail.includes(WSL_HOST_PATH_BLOCKED_SENTINEL))) {
    return new CliError(
      `Path argument resolved to the Windows host filesystem (/mnt/<drive>) inside WSL distro "${safeName}" and was rejected.`,
      {
        exitCode: 2,
        code: 'INVALID_OPTION',
        hint: 'Pass a WSL Linux path outside `/mnt/<drive>` (and not symlinked into `/mnt/<drive>`) to keep Windows host and WSL state isolated.',
      }
    );
  }
  if (exitCode === 127 && (sawUnavailable || stderrTail.includes(WSL_BRIDGE_UNAVAILABLE_SENTINEL))) {
    return new CliError(`Neither native Linux \`hm\` nor Node.js >= ${MIN_NODE_MAJOR} was found inside WSL distro "${safeName}".`, {
      exitCode: 1,
      code: 'WSL_HM_UNAVAILABLE',
      hint: `Install Node.js >= ${MIN_NODE_MAJOR} or harness-mgr inside WSL (for example \`wsl -d ${safeName} -- npm install -g harness-mgr\`).`,
    });
  }
  if (missingStdoutMarker) {
    const diag = cleanSingleLine((stderrTail || preMarkerStdout || '').replace(/\0/g, '')).slice(0, 300);
    const suffix = diag ? `: ${diag}` : '';
    return new CliError(
      `WSL bridge for "${safeName}" exited before launching \`hm\` (exit ${exitCode})${suffix}`,
      {
        exitCode: exitCode > 0 && exitCode <= 255 ? exitCode : 1,
        code: 'WSL_BRIDGE_FAILED',
        hint: `Verify WSL distro "${safeName}" starts cleanly (\`wsl -d ${safeName} -- echo ok\`) and retry.`,
      }
    );
  }
  return null;
}

const WSL_ACTIVITY_NODE_SNIPPET = [
  'import { pathToFileURL } from "node:url";',
  'const [modPath, payloadJson] = process.argv.slice(1);',
  'const mod = await import(pathToFileURL(modPath).href);',
  'const res = mod.appendActivity(JSON.parse(payloadJson));',
  'process.exitCode = res?.ok === false && !res?.skipped ? 1 : 0;',
].join('\n');

const WSL_RECORD_ACTIVITY_SCRIPT = [
  'host_bin_win="$1"; shift',
  'node_snippet="$1"; shift',
  'payload_json="$1"; shift',
  WSL_NATIVE_PATH_PRELUDE,
  WSL_FIND_NATIVE_RUNTIME_FUNCS,
  'native_node=$(find_native_node || true)',
  'if [ -n "$native_node" ]; then export PATH="${native_node%/*}:$PATH"; fi',
  'native_hm=$(find_native_bin hm || find_native_bin harness-mgr || true)',
  'act_mod=""',
  'if [ -n "$host_bin_win" ]; then',
  '  if [ -f "$host_bin_win" ] && [ -r "$host_bin_win" ]; then host_bin_linux="$host_bin_win"; else host_bin_linux=$(wslpath -a -u -- "$host_bin_win" 2>/dev/null || true); fi',
  '  if [ -n "$host_bin_linux" ]; then _hm_cand="${host_bin_linux%/*}/../src/activity-log.js"; [ -f "$_hm_cand" ] && [ -r "$_hm_cand" ] && act_mod="$_hm_cand"; fi',
  'fi',
  'if [ -z "$act_mod" ] && [ -n "$native_hm" ]; then',
  '  _hm_real=$(_hm_readlink_any "$native_hm"); _hm_cand="${_hm_real%/*}/../src/activity-log.js"',
  '  [ -f "$_hm_cand" ] && [ -r "$_hm_cand" ] && ! is_windows_backed_path "$_hm_cand" && act_mod="$_hm_cand"',
  'fi',
  'if [ -n "$native_node" ] && [ -n "$act_mod" ]; then',
  '  exec "$native_node" --input-type=module -e "$node_snippet" "$act_mod" "$payload_json"',
  'fi',
  'exit 0',
].join('\n');

/**
 * Append a redacted mutation entry to the target WSL distro's guest `activity.jsonl`
 * (honoring the guest's `activityLogEnabled` setting and mount guards; never touches Windows logs).
 *
 * @param {{ distroName: string, wslExe: string, entry: Record<string, any>, env?: Record<string, string | undefined>, signal?: AbortSignal | null, hostBinPath?: string | null, execCapture?: typeof execCapture }} opts
 * @returns {Promise<{ ok: boolean }>}
 * @feature config-writes
 * @feature subprocess
 * @boundary Appends one redacted CLI mutation record inside the target WSL distribution without modifying Windows host state.
 */
export async function recordWslGuestActivity(opts) {
  const safeDistro = validateWslDistroName(opts.distroName);
  const hostBin = typeof opts.hostBinPath === 'string' ? opts.hostBinPath : HOST_HM_BIN_PATH;
  const runCapture = typeof opts.execCapture === 'function' ? opts.execCapture : execCapture;
  const spawnArgs = [
    '-d',
    safeDistro,
    '--cd',
    '/',
    '--exec',
    'env',
    ...WSL_POLICY_PRESERVING_UNSET_ARGS,
    '-u',
    'NODE_TEST_CONTEXT',
    'HM_WSL_BRIDGE_PIPED=1',
    'HM_WSL_BRIDGED=1',
    'bash',
    '--noprofile',
    '--norc',
    '-c',
    WSL_RECORD_ACTIVITY_SCRIPT,
    '_',
    hostBin,
    WSL_ACTIVITY_NODE_SNIPPET,
    JSON.stringify(opts.entry || {}),
  ];
  const res = await runCapture(opts.wslExe, spawnArgs, {
    timeoutMs: 5000,
    env: buildIsolatedWslEnv(opts.env || process.env),
    signal: opts.signal || null,
  });
  return { ok: Boolean(res && res.code === 0) };
}

/**
 * Execute a WSL-bridged CLI command (`doctor`, `backup`, `clean`, `mcp`, `hooks`, `rules`,
 * `skills`, or non-harness `install`) natively inside the resolved WSL distribution.
 *
 * @param {string} cmdName
 * @param {Record<string, any>} ctx
 * @param {Record<string, any> | null} [deps]
 * @returns {Promise<{ ok: boolean, code: number, distro: string, forwardedArgs: string[] }>}
 * @feature wsl-probe
 * @feature subprocess
 * @boundary Executes hm inside the target WSL distribution through authoritative wsl.exe with shell: false, isolated env, and zero Windows host mutations.
 */
export async function runWslBridgeCommand(cmdName, ctx, deps = null) {
  const signal = ctx?.signal || null;
  throwIfAborted(signal);
  const checkPaths = validateWslIsolatedArgs(cmdName, ctx);

  const requestedDistro = typeof ctx?.cliWslDistro === 'string' ? ctx.cliWslDistro : null;
  const { distro, wslExe } =
    reuseResolvedWslTarget(deps?.resolvedTarget) ||
    (await resolveTargetWslDistro(requestedDistro, {
      cmdName,
      signal,
      isWin: deps?.isWin,
      isWsl: deps?.isWsl,
      env: deps?.env || process.env,
      platformLabel: deps?.platformLabel,
      allowInSandbox: deps?.allowInSandbox,
      wslExe: deps?.wslExe,
      listDistros: deps?.listDistros,
      execCapture: deps?.execCapture,
      fs: deps?.fs,
      resolveSystemRoot: deps?.resolveSystemRoot,
    }));

  const forwardedArgs =
    Array.isArray(ctx?.cliWslForwardArgs) && ctx.cliWslForwardArgs.length > 0
      ? ctx.cliWslForwardArgs
      : [cmdName, ...(Array.isArray(ctx?.positional) ? ctx.positional : [])];

  // Pass `offline: true` ONLY when explicitly requested on CLI so `HM_OFFLINE` and host config offlineMode still apply.
  const explicitOffline = ctx?.flags?.has('--offline') || ctx?.offlineMode ? true : undefined;
  const offline = isOfflineMode({
    env: deps?.env || process.env,
    ...(explicitOffline ? { offline: true } : {}),
    ...(typeof deps?.configOffline === 'boolean' ? { configOffline: deps.configOffline } : {}),
  });
  const noInput = Boolean(
    ctx?.noInput ||
      ctx?.jsonMode ||
      ctx?.flags?.has('--no-input') ||
      ctx?.flags?.has('--ci')
  );
  const hasCustomStreams = Boolean(deps?.stdout || deps?.stderr || ctx?.stdout || ctx?.stderr);
  const inStream = deps?.stdin || ctx?.stdin || process.stdin;
  const outStream = deps?.stdout || ctx?.stdout || process.stdout;
  const errStream = deps?.stderr || ctx?.stderr || process.stderr;
  const inheritInteractiveTty =
    !noInput &&
    !hasCustomStreams &&
    Boolean(inStream?.isTTY && outStream?.isTTY && errStream?.isTTY);
  const hostBinPath = deps?.hostBinPath !== undefined ? deps.hostBinPath : HOST_HM_BIN_PATH;
  const stdoutMarker = !inheritInteractiveTty
    ? `__HM_WSL_STDOUT_${crypto.randomBytes(12).toString('hex')}__`
    : '';
  const spawnArgs = buildWslBridgeSpawnArgs(distro.name, forwardedArgs, {
    offline,
    noInput,
    hostBinPath,
    piped: !inheritInteractiveTty,
    checkPaths,
    baseCwd: typeof ctx?.cliCwd === 'string' ? ctx.cliCwd : null,
    stdoutMarker,
    cmdName,
  });
  const childEnv = buildIsolatedWslEnv(deps?.env || process.env, { offline, noInput });

  if (typeof deps?.runBridge === 'function') {
    const customRes = await deps.runBridge({
      cmdName,
      distro: distro.name,
      wslExe,
      spawnArgs,
      forwardedArgs,
      env: childEnv,
      offline,
      noInput,
      inheritInteractiveTty,
      signal,
    });
    const code = Number.isInteger(customRes?.code) ? customRes.code : customRes?.ok ? 0 : 1;
    process.exitCode = code;
    return { ok: code === 0, code, distro: distro.name, forwardedArgs };
  }

  const spawnFn = typeof deps?.spawn === 'function' ? deps.spawn : spawn;

  return await new Promise((resolve, reject) => {
    let settled = false;
    let sawUnavailableSentinel = false;
    let sawHostPathBlockedSentinel = false;
    let stderrTail = '';

    const child = spawnFn(wslExe, spawnArgs, {
      env: childEnv,
      shell: false,
      windowsHide: true,
      stdio: inheritInteractiveTty ? ['inherit', 'inherit', 'inherit'] : ['ignore', 'pipe', 'pipe'],
    });

    const onAbort = () => {
      terminateChildProcess(child);
      if (!settled) {
        settled = true;
        reject(createAbortError(`WSL ${cmdName} aborted`));
      }
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const outWriter = createBackpressureWriter(child.stdout, outStream);
    const errWriter = createBackpressureWriter(child.stderr, errStream);
    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
      outWriter.dispose();
      errWriter.dispose();
    };

    const stdoutFilter = createStdoutBannerFilter(inheritInteractiveTty ? '' : stdoutMarker, outWriter);
    if (child.stdout) {
      child.stdout.on('data', (chunk) => {
        stdoutFilter.write(chunk);
      });
    }
    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
        stderrTail = (stderrTail + text).slice(-2048);
        let cleaned = text;
        if (cleaned.includes(WSL_BRIDGE_UNAVAILABLE_SENTINEL)) {
          sawUnavailableSentinel = true;
          cleaned = cleaned.replaceAll(WSL_BRIDGE_UNAVAILABLE_SENTINEL, '').replace(/^\r?\n/, '');
        }
        if (cleaned.includes(WSL_HOST_PATH_BLOCKED_SENTINEL)) {
          sawHostPathBlockedSentinel = true;
          cleaned = cleaned.replaceAll(WSL_HOST_PATH_BLOCKED_SENTINEL, '').replace(/^\r?\n/, '');
        }
        if (cleaned !== text) {
          if (cleaned) errWriter.write(cleaned);
          return;
        }
        errWriter.write(chunk);
      });
    }

    child.once('error', (err) => {
      cleanup();
      if (settled) return;
      settled = true;
      reject(
        new CliError(`Failed to start WSL bridge for "${cleanSingleLine(distro.name)}": ${cleanSingleLine(err?.message || String(err))}`, {
          exitCode: 1,
          code: 'WSL_BRIDGE_FAILED',
          hint: "Verify WSL is healthy with `hm wsl` or `wsl --status`.",
        })
      );
    });

    child.once('close', (code) => {
      cleanup();
      if (settled) return;
      settled = true;
      const preMarkerStdout = stdoutFilter.getPreMarkerText();
      stdoutFilter.discard();
      const exitCode = Number.isInteger(code) ? /** @type {number} */ (code) : 1;
      const closeErr = buildWslBridgeCloseError({
        distroName: distro.name,
        exitCode,
        sawHostPathBlocked: sawHostPathBlockedSentinel,
        sawUnavailable: sawUnavailableSentinel,
        stderrTail,
        preMarkerStdout,
        missingStdoutMarker: !inheritInteractiveTty && Boolean(stdoutMarker) && !stdoutFilter.sawMarker(),
      });
      if (closeErr) {
        reject(closeErr);
        return;
      }
      process.exitCode = exitCode;
      resolve({ ok: exitCode === 0, code: exitCode, distro: distro.name, forwardedArgs });
    });
  });
}
