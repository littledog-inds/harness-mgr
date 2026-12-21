// @ts-check
/**
 * WSL isolation environment policy, package-manager mount guards, and distro config reader (#638).
 *
 * Keeps `src/cli/wsl-bridge.js` focused on process bridging while enforcing strict Windows/WSL
 * isolation across env vars, npm/uv prefixes & caches, and read-only distro policy loading.
 */

import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MIN_NODE_MAJOR } from '../app-version.js';
import { execCapture } from '../scanner.js';
import { CliError, cleanSingleLine, createAbortError, throwIfAborted } from './shared.js';
import { WSL_MOUNT_GUARD_FUNCS, WSL_PROBE_EXEC_GUARD_FUNCS } from '../wsl-mount-guard.js';
import { WSL_BRIDGE_INSTALL_MANAGERS_GUARD, buildWslPackageInstallPreludeWithBase } from '../wsl-pkg-guards.js';

export { WSL_BRIDGE_INSTALL_MANAGERS_GUARD };

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_HOST_HM_BIN_PATH = path.resolve(MODULE_DIR, '..', '..', 'bin', 'hm.js');

export const SAFE_WSL_DISTRO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const WSL_BRIDGE_UNAVAILABLE_SENTINEL = '__HM_WSL_BRIDGE_UNAVAILABLE__';
export const WSL_HOST_PATH_BLOCKED_SENTINEL = '__HM_WSL_HOST_PATH_BLOCKED__';
export const WSL_CFG_MISSING_SENTINEL = '__HM_WSL_CFG_MISSING__';
export const WSL_CONFIG_MAX_BYTES = 262_144;
export const WSL_CONFIG_MAX_STDOUT_BYTES = WSL_CONFIG_MAX_BYTES + 65_536;

/** Environment variables stripped before crossing into WSL so host dirs & pkg prefixes never leak into Linux. */
export const WSL_ISOLATION_ENV_VARS = Object.freeze([
  'HM_CONFIG_DIR',
  'HM_CACHE_DIR',
  'HM_BACKUP_DIR',
  'HM_DOTFILES_DIR',
  'CODEX_HOME',
  'CLAUDE_CONFIG_DIR',
  'OPENCODE_CONFIG',
  'HERMES_HOME',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_BIN_HOME',
  'NPM_CONFIG_PREFIX',
  'npm_config_prefix',
  'NPM_CONFIG_CACHE',
  'npm_config_cache',
  'NPM_CONFIG_LOGS_DIR',
  'npm_config_logs_dir',
  'NPM_CONFIG_USERCONFIG',
  'npm_config_userconfig',
  'NPM_CONFIG_GLOBALCONFIG',
  'npm_config_globalconfig',
  'NPM_CONFIG_STORE_DIR',
  'npm_config_store_dir',
  'PNPM_HOME',
  'PNPM_STORE_PATH',
  'BUN_INSTALL',
  'BUN_INSTALL_CACHE_DIR',
  'BUN_INSTALL_GLOBAL_DIR',
  'BUN_INSTALL_BIN',
  'VOLTA_HOME',
  'UV_CACHE_DIR',
  'UV_TOOL_DIR',
  'UV_TOOL_BIN_DIR',
  'PIPX_HOME',
  'PIPX_BIN_DIR',
  'PIPX_MAN_DIR',
  'PIPX_LOCAL_VENVS',
  'PIPX_SHARED_LIBS',
  'PIP_CACHE_DIR',
  'PIP_CONFIG_FILE',
  'CARGO_HOME',
  'CARGO_INSTALL_ROOT',
  'CARGO_TARGET_DIR',
  'CARGO_BUILD_TARGET_DIR',
  'GOPATH',
  'GOBIN',
  'GOCACHE',
  'GOMODCACHE',
  'GOTMPDIR',
  'GOENV',
  'TMPDIR',
  'HOMEBREW_PREFIX',
  'HOMEBREW_CELLAR',
  'HOMEBREW_REPOSITORY',
  'HOMEBREW_CACHE',
  'HOMEBREW_LOGS',
  'HOMEBREW_TEMP',
  'NODE_V8_COVERAGE',
  'NODE_COMPILE_CACHE',
  'NODE_REDIRECT_WARNINGS',
  'NODE_REPL_HISTORY',
  'PYTHONPYCACHEPREFIX',
  'PYTHONUSERBASE',
]);

/** `env -u <VAR>` argv pairs for WSL-side process isolation (always strips host shell/runtime/loader startup vars and Windows HM_OFFLINE). */
export const WSL_ISOLATION_UNSET_ARGS = Object.freeze([
  '-u',
  'HM_OFFLINE',
  '-u',
  'LD_PRELOAD',
  '-u',
  'LD_LIBRARY_PATH',
  '-u',
  'LD_AUDIT',
  '-u',
  'BASH_ENV',
  '-u',
  'ENV',
  '-u',
  'NODE_OPTIONS',
  '-u',
  'NODE_PATH',
  '-u',
  'PYTHONSTARTUP',
  '-u',
  'PYTHONPATH',
  '-u',
  'GIT_TRACE',
  '-u',
  'GIT_TRACE2',
  '-u',
  'GIT_TRACE2_EVENT',
  '-u',
  'GIT_TRACE2_PERF',
  '-u',
  'GIT_TRACE_PACKET',
  '-u',
  'GIT_TRACE_CURL',
  '-u',
  'GIT_TRACE_SETUP',
  '-u',
  'SSLKEYLOGFILE',
  '-u',
  'HISTFILE',
  '-u',
  'LESSHISTFILE',
  '-u',
  'GOCOVERDIR',
  '-u',
  'LLVM_PROFILE_FILE',
  ...WSL_ISOLATION_ENV_VARS.flatMap((name) => ['-u', name]),
]);

/** Guest-side policy & state directory vars stripped on the Windows host before WSL launch, then preserved and mount-validated inside WSL. */
const WSL_GUEST_POLICY_VARS = Object.freeze(
  new Set([
    'HM_OFFLINE',
    'HM_CONFIG_DIR',
    'HM_CACHE_DIR',
    'HM_BACKUP_DIR',
    'HM_DOTFILES_DIR',
    'XDG_CONFIG_HOME',
    'XDG_CACHE_HOME',
    'XDG_DATA_HOME',
    'XDG_STATE_HOME',
    'XDG_BIN_HOME',
    'CODEX_HOME',
    'CLAUDE_CONFIG_DIR',
    'OPENCODE_CONFIG',
    'HERMES_HOME',
  ])
);

/** `env -u <VAR>` argv pairs that strip loader/runtime/tracing and pkg overrides inside WSL while preserving trusted guest policy vars (which are stripped on Windows BEFORE starting WSL and mount-checked by `WSL_NATIVE_PATH_PRELUDE`). */
export const WSL_POLICY_PRESERVING_UNSET_ARGS = Object.freeze(
  (() => {
    /** @type {string[]} */
    const out = [];
    for (let i = 0; i < WSL_ISOLATION_UNSET_ARGS.length; i += 2) {
      const name = WSL_ISOLATION_UNSET_ARGS[i + 1];
      if (!WSL_GUEST_POLICY_VARS.has(name)) out.push('-u', name);
    }
    return out;
  })()
);

/** Additional Windows-originating env vars scrubbed from `WSLENV` before launching `wsl.exe`. */
const WSL_ISOLATION_WSLENV_EXTRA = Object.freeze([
  'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HM_OFFLINE',
  'LD_PRELOAD', 'LD_LIBRARY_PATH', 'LD_AUDIT', 'BASH_ENV', 'ENV',
  'NODE_OPTIONS', 'NODE_PATH', 'PYTHONSTARTUP', 'PYTHONPATH',
  'GIT_TRACE', 'GIT_TRACE2', 'GIT_TRACE2_EVENT', 'GIT_TRACE2_PERF',
  'GIT_TRACE_PACKET', 'GIT_TRACE_CURL', 'GIT_TRACE_SETUP',
  'SSLKEYLOGFILE', 'HISTFILE', 'LESSHISTFILE', 'GOCOVERDIR', 'LLVM_PROFILE_FILE',
]);

const WSL_BLOCKED_WSLENV_KEY_RE = /^(?:GIT_TRACE|GIT_CONFIG|GIT_SSH|GIT_DIR|GIT_WORK_TREE|GIT_INDEX_FILE|GIT_OBJECT_DIRECTORY|GIT_ALTERNATE_OBJECT_DIRECTORIES|GIT_ASKPASS|SSH_ASKPASS|SSLKEYLOGFILE|HISTFILE|LESSHISTFILE|GOCOVERDIR|LLVM_PROFILE_FILE|PYTHON_HISTORY|V8_LOG_FILE|CURL_HOME|NPM_CONFIG_|PNPM_|BUN_|UV_|PIPX_|PIP_|CARGO_|RUSTUP_|HOMEBREW_|XDG_|HM_|NODE_)/;

const WSL_STRIP_CHILD_ENV_UPPER = Object.freeze(
  new Set([
    'HM_OFFLINE', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'LD_AUDIT', 'BASH_ENV', 'ENV',
    'NODE_OPTIONS', 'NODE_PATH', 'NODE_V8_COVERAGE', 'NODE_COMPILE_CACHE', 'NODE_REDIRECT_WARNINGS', 'NODE_REPL_HISTORY',
    'PYTHONSTARTUP', 'PYTHONPATH', 'PYTHONPYCACHEPREFIX', 'PYTHONUSERBASE',
    'GIT_TRACE', 'GIT_TRACE2', 'GIT_TRACE2_EVENT', 'GIT_TRACE2_PERF', 'GIT_TRACE_PACKET', 'GIT_TRACE_CURL', 'GIT_TRACE_SETUP',
    'SSLKEYLOGFILE', 'HISTFILE', 'LESSHISTFILE', 'GOCOVERDIR', 'LLVM_PROFILE_FILE',
  ])
);

const WIN_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/;
const WIN_UNC_PATH_RE = /^(?:\\\\|\/\/)/;
const WSL_WIN_MNT_PATH_RE = /^\/mnt\/[a-z](?:\/|$)/i;

/**
 * True when a path targets the Windows host filesystem (`C:\...`, UNC, or `/mnt/<drive>/...`).
 * @param {unknown} rawPath
 * @returns {boolean}
 */
export function isWindowsHostPath(rawPath) {
  if (typeof rawPath !== 'string') return false;
  const trimmed = rawPath.trim();
  if (!trimmed) return false;
  if (WIN_DRIVE_PATH_RE.test(trimmed) || WIN_UNC_PATH_RE.test(trimmed)) return true;
  if (trimmed.startsWith('/')) return WSL_WIN_MNT_PATH_RE.test(path.posix.normalize(trimmed));
  return WSL_WIN_MNT_PATH_RE.test(trimmed);
}

/**
 * Build a Windows-side child environment that strips Windows `HM_*` / `XDG_*` / runtime overrides
 * and scrubs `WSLENV` BEFORE starting `wsl.exe` so guest policy vars survive untouched inside WSL.
 *
 * @param {Record<string, string | undefined>} [baseEnv]
 * @param {{ offline?: boolean, noInput?: boolean }} [opts]
 * @returns {Record<string, string | undefined>}
 */
export function buildIsolatedWslEnv(baseEnv = process.env, { offline = false, noInput = false } = {}) {
  /** @type {Record<string, string | undefined>} */
  const env = { ...baseEnv };
  const blocked = new Set([...WSL_ISOLATION_ENV_VARS.map((k) => k.toUpperCase()), ...WSL_ISOLATION_WSLENV_EXTRA]);
  /** @type {string[]} */
  const keptWslEnv = [];
  /** @type {Map<string, string>} */
  const envValByUpper = new Map();
  for (const key of Object.keys(env)) {
    const val = env[key];
    if (typeof val === 'string') envValByUpper.set(key.toUpperCase(), val);
  }
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (WSL_STRIP_CHILD_ENV_UPPER.has(upper) || WSL_BLOCKED_WSLENV_KEY_RE.test(upper)) {
      delete env[key];
      continue;
    }
    if (upper === 'WSLENV') {
      const rawVal = env[key];
      delete env[key];
      if (typeof rawVal === 'string' && rawVal.trim()) {
        for (const entry of rawVal.split(':')) {
          const [rawName, ...flagParts] = entry.split('/');
          const entryKey = rawName.trim().toUpperCase();
          const entryFlags = flagParts.join('/').toLowerCase();
          if (!entryKey) continue;
          if (blocked.has(entryKey) || WSL_BLOCKED_WSLENV_KEY_RE.test(entryKey)) continue;
          if (entryFlags.includes('p') || entryFlags.includes('l')) continue;
          const mappedVal = envValByUpper.get(entryKey);
          if (mappedVal && isWindowsHostPath(mappedVal)) continue;
          keptWslEnv.push(entry);
        }
      }
    }
  }
  if (keptWslEnv.length > 0) env.WSLENV = keptWslEnv.join(':');
  if (offline) env.HM_OFFLINE = '1';
  if (noInput) {
    env.GIT_TERMINAL_PROMPT = '0';
    env.GCM_INTERACTIVE = 'never';
  }
  return env;
}

/**
 * Validate a requested WSL distro name against shell metacharacters, leading dashes, and control chars.
 *
 * @param {string} rawDistro
 * @returns {string}
 */
export function validateWslDistroName(rawDistro) {
  const name = typeof rawDistro === 'string' ? rawDistro.trim() : '';
  if (!name || !SAFE_WSL_DISTRO_RE.test(name)) {
    throw new CliError(`Invalid WSL distro name "${cleanSingleLine(String(rawDistro ?? ''))}".`, {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: 'Pass a valid WSL distribution name (letters, digits, `.`, `_`, `-`; e.g. `--wsl Ubuntu`).',
    });
  }
  return name;
}

/**
 * Bash prelude that:
 * 1. Validates `$HOME` is Linux-native (or falls back to passwd home; fails closed if Windows-backed).
 * 2. Switches to Linux `$HOME` and strips all Windows-backed interop dirs (`/mnt/<drive>`, symlinks,
 *    and custom `drvfs`/`9p` automount roots) plus relative entries from `PATH`.
 * 3. Validates effective state & package-manager directories AFTER login profile scripts run so
 *    profile-set `HM_BACKUP_DIR`/`NPM_CONFIG_PREFIX`/`OPENCODE_CONFIG`/`UV_CACHE_DIR`/etc.
 *    pointing onto Windows are blocked.
 */
export const WSL_NATIVE_PATH_PRELUDE = [
  '_hm_orig_path="${PATH:-}"',
  'export PATH="/usr/bin:/bin:/usr/sbin:/sbin"',
  WSL_MOUNT_GUARD_FUNCS,
  '_hm_reject_win_path() {',
  '  local label="$1" val="$2"',
  '  if [ "${HM_WSL_BRIDGE_PIPED:-0}" = "1" ]; then',
  `    printf '%s\\n' '${WSL_HOST_PATH_BLOCKED_SENTINEL}' >&2`,
  '  else',
  '    printf \'Error: %s "%s" resolves to a Windows-backed mount and is disallowed with --wsl.\\n\' "$label" "$val" >&2',
  '  fi',
  '  exit 2',
  '}',
  '_hm_check_both_paths() {',
  '  local label="$1" raw="$2" base="${3:-$HOME}" lex phys',
  '  [ -n "$raw" ] || return 0',
  '  lex=$(resolve_wsl_path "$raw" "$base") || _hm_reject_win_path "$label" "$raw"',
  '  if is_windows_backed_path "$lex"; then _hm_reject_win_path "$label" "$lex"; fi',
  '  phys=$(resolve_wsl_path_physical "$raw" "$base") || _hm_reject_win_path "$label" "$raw"',
  '  if is_windows_backed_path "$phys"; then _hm_reject_win_path "$label" "$phys"; fi',
  '}',
  '_hm_check_no_descendant_mounts() {',
  '  local label="$1" raw="$2" base="${3:-$HOME}" phys mtab="" src mp _rest',
  '  [ -n "$raw" ] || return 0',
  '  _hm_check_both_paths "$label" "$raw" "$base"',
  '  phys=$(resolve_wsl_path_physical "$raw" "$base") || _hm_reject_win_path "$label" "$raw"',
  '  phys="${phys%/}"; [ -n "$phys" ] || phys="/"',
  '  if [ -r /proc/mounts ]; then mtab="/proc/mounts"',
  '  elif [ -r /proc/self/mounts ]; then mtab="/proc/self/mounts"',
  '  elif [ "$(PATH="/usr/bin:/bin" command uname -s 2>/dev/null || true)" = "Linux" ] || [ -e /proc/mounts ] || [ -L /proc/mounts ]; then',
  '    _hm_reject_win_path "$label (mount table unavailable)" "$phys"',
  '  fi',
  '  if [ -n "$mtab" ]; then',
  '    while read -r src mp _rest; do',
  '      [ -n "$mp" ] || continue',
  '      printf -v mp \'%b\' "$mp"',
  '      mp="${mp%/}"; [ -n "$mp" ] || mp="/"',
  '      if [ "$mp" = "$phys" ] || [ "${mp#"$phys"/}" != "$mp" ]; then',
  '        _hm_reject_win_path "$label (mounted subtree)" "$mp"',
  '      fi',
  '    done < "$mtab"',
  '  fi',
  '  if [ -d "$phys" ] && [ ! -L "$phys" ]; then',
  '    local _hm_lnk',
  '    while IFS= read -r -d \'\' _hm_lnk; do',
  '      if is_windows_backed_path "$_hm_lnk"; then _hm_reject_win_path "$label (nested symlink)" "$_hm_lnk"; fi',
  '    done < <(PATH="/usr/bin:/bin" command find -P "$phys" -maxdepth 6 -type l -print0 2>/dev/null)',
  '  fi',
  '}',
  'if [ -z "${HOME:-}" ] || is_windows_backed_path "$HOME"; then',
  '  _hm_pw_home=$(getent passwd "$(id -u)" 2>/dev/null | cut -d: -f6 || true)',
  '  if [ -n "$_hm_pw_home" ] && ! is_windows_backed_path "$_hm_pw_home"; then',
  '    export HOME="$_hm_pw_home"',
  '  else',
  '    _hm_reject_win_path "Effective WSL HOME" "${HOME:-}"',
  '  fi',
  'fi',
  'if ! cd "$HOME" 2>/dev/null; then _hm_reject_win_path "WSL HOME (inaccessible)" "$HOME"; fi',
  '_hm_extra_paths="$HOME/.local/bin:$HOME/.opencode/bin:$HOME/.cargo/bin:$HOME/go/bin:$HOME/.bun/bin:$HOME/.npm-global/bin:$HOME/.volta/bin:$HOME/.local/share/mise/shims:$HOME/.asdf/shims:$HOME/.local/share/fnm/aliases/default/bin:$HOME/.nvm/current/bin:/home/linuxbrew/.linuxbrew/bin:/usr/local/bin:/usr/bin:/bin"',
  'if [ -d "$HOME/.nvm/versions/node" ]; then',
  '  _hm_nvm_latest=$(ls -1d "$HOME/.nvm/versions/node"/*/bin 2>/dev/null | sort -V | tail -n 1 || true)',
  '  if [ -n "$_hm_nvm_latest" ]; then _hm_extra_paths="$_hm_nvm_latest:$_hm_extra_paths"; fi',
  'fi',
  '_hm_clean_path=""',
  'IFS=: read -ra _hm_path_arr <<< "$_hm_orig_path:$_hm_extra_paths"',
  'for _hm_d in "${_hm_path_arr[@]}"; do',
  '  case "$_hm_d" in /*) ;; *) continue ;; esac',
  '  if is_windows_backed_path "$_hm_d"; then continue; fi',
  '  case ":$_hm_clean_path:" in *":$_hm_d:"*) continue ;; esac',
  '  _hm_clean_path="${_hm_clean_path:+${_hm_clean_path}:}${_hm_d}"',
  'done',
  'export PATH="${_hm_clean_path:-/usr/local/bin:/usr/bin:/bin}"',
  `for _hm_env_var in ${WSL_ISOLATION_ENV_VARS.join(' ')}; do`,
  '  _hm_env_val="${!_hm_env_var:-}"',
  '  [ -n "$_hm_env_val" ] || continue',
  '  case "$_hm_env_val" in *$\'\\n\'*|*$\'\\r\'*) _hm_reject_win_path "$_hm_env_var" "$_hm_env_val" ;; esac',
  '  _hm_env_trim="${_hm_env_val#"${_hm_env_val%%[![:space:]]*}"}"',
  '  _hm_env_trim="${_hm_env_trim%"${_hm_env_trim##*[![:space:]]}"}"',
  '  if [ -z "$_hm_env_trim" ]; then unset "$_hm_env_var"; continue; fi',
  '  if [ "$_hm_env_trim" != "$_hm_env_val" ]; then printf -v "$_hm_env_var" \'%s\' "$_hm_env_trim"; export "$_hm_env_var"; fi',
  '  _hm_check_both_paths "$_hm_env_var" "$_hm_env_trim" "$HOME"',
  'done',
  '_hm_xdg_cfg="${XDG_CONFIG_HOME:-$HOME/.config}"',
  '_hm_xdg_cache="${XDG_CACHE_HOME:-$HOME/.cache}"',
  '_hm_xdg_data="${XDG_DATA_HOME:-$HOME/.local/share}"',
  '_hm_eff_cfg="${HM_CONFIG_DIR:-$_hm_xdg_cfg/harness-mgr}"',
  '_hm_eff_cache="${HM_CACHE_DIR:-$_hm_xdg_cache/harness-mgr}"',
  '_hm_eff_bak="${HM_BACKUP_DIR:-$_hm_eff_cfg/backups}"',
  '_hm_legacy_cfg="$_hm_xdg_cfg/harness-manager"',
  '_hm_legacy_cache="$_hm_xdg_cache/harness-manager"',
  'for _hm_state_dir in "$_hm_eff_cfg" "$_hm_eff_cache" "$_hm_eff_cache/registry-cache" "$_hm_eff_bak" "$_hm_legacy_cfg" "$_hm_legacy_cache"; do',
  '  _hm_check_both_paths "Effective state dir" "$_hm_state_dir" "$HOME"',
  'done',
  'for _hm_tree_dir in "$_hm_eff_cache/registry-cache" "$_hm_legacy_cfg" "$_hm_legacy_cfg/backups" "$_hm_legacy_cache"; do',
  '  if [ -e "$_hm_tree_dir" ] || [ -L "$_hm_tree_dir" ]; then _hm_check_no_descendant_mounts "State dir" "$_hm_tree_dir" "$HOME"; fi',
  'done',
  'for _hm_bak_sub in "$_hm_eff_bak/blobs" "$_hm_eff_bak/snapshots" "$_hm_eff_bak/locks" "$_hm_eff_bak/tmp" "$_hm_legacy_cfg/backups/blobs" "$_hm_legacy_cfg/backups/snapshots" "$_hm_legacy_cfg/backups/locks" "$_hm_legacy_cfg/backups/tmp"; do',
  '  if [ -e "$_hm_bak_sub" ] || [ -L "$_hm_bak_sub" ]; then _hm_check_both_paths "Backup store dir" "$_hm_bak_sub" "$HOME"; fi',
  'done',
  '_hm_codex_dir="${CODEX_HOME:-$HOME/.codex}"',
  '_hm_claude_dir="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"',
  '_hm_hermes_dir="${HERMES_HOME:-$HOME/.hermes}"',
  'for _hm_harness_cfg in "$_hm_claude_dir" "$_hm_claude_dir/settings.json" "$_hm_claude_dir/settings.local.json" "$_hm_claude_dir/.credentials.json" "$_hm_claude_dir/CLAUDE.md" "$_hm_claude_dir/mcp.json" "$_hm_claude_dir/hooks" "$_hm_claude_dir/rules" "$_hm_claude_dir/skills" "$_hm_claude_dir/plugins" "$_hm_claude_dir/hm-lsp" "$HOME/.claude.json" "$_hm_codex_dir" "$_hm_codex_dir/config.toml" "$_hm_codex_dir/auth.json" "$_hm_codex_dir/AGENTS.md" "$_hm_codex_dir/hooks.json" "$_hm_codex_dir/skills" "$HOME/.gemini" "$HOME/.gemini/settings.json" "$HOME/.gemini/tokens.json" "$HOME/.gemini/oauth_creds.json" "$HOME/.gemini/GEMINI.md" "$HOME/.gemini/skills" "$HOME/.gemini/antigravity/skills" "$HOME/.cursor" "$HOME/.cursor/mcp.json" "$HOME/.cursor/hooks.json" "$HOME/.cursor/rules" "$HOME/.cursor/skills" "$_hm_hermes_dir" "$_hm_hermes_dir/config.yaml" "$_hm_hermes_dir/.env" "$_hm_hermes_dir/hooks" "$_hm_hermes_dir/skills" "$HOME/.agents" "$HOME/.agents/skills" "$_hm_xdg_cfg/opencode" "$_hm_xdg_cfg/opencode/opencode.json" "$_hm_xdg_cfg/opencode/opencode.jsonc" "$_hm_xdg_cfg/opencode/AGENTS.md" "$_hm_xdg_cfg/opencode/skills" "$_hm_xdg_cfg/opencode/plugins" "$_hm_xdg_data/opencode/auth.json" "$HOME/.local/share/opencode/auth.json" "$_hm_eff_cfg/config.json" "$_hm_eff_cfg/activity.jsonl" "$_hm_eff_cfg/errors.jsonl" "$_hm_legacy_cfg/config.json" "$_hm_legacy_cfg/activity.jsonl" "$_hm_legacy_cfg/errors.jsonl" "$HOME/.local/bin" "$HOME/.grok/bin" "$HOME/.opencode/bin" "$HOME/.pi/agent/bin" "$HOME/.herdr" "$HOME/.local/share/hermes"; do',
  '  if [ -e "$_hm_harness_cfg" ] || [ -L "$_hm_harness_cfg" ]; then',
  '    _hm_check_both_paths "Harness config" "$_hm_harness_cfg" "$HOME"',
  '  fi',
  'done',
].join('\n');

/** Shared native binary + Node.js locator for WSL launchers (verifies native binary format & interpreter chain, skips unsupported Node versions and Windows mounts). */
export const WSL_FIND_NATIVE_RUNTIME_FUNCS = [
  WSL_PROBE_EXEC_GUARD_FUNCS,
  'find_native_bin() {',
  '  local name="$1" d cand',
  '  local -a arr',
  '  IFS=: read -ra arr <<< "$PATH"',
  '  for d in "${arr[@]}"; do',
  '    [ -n "$d" ] || continue',
  '    cand="$d/$name"',
  '    if [ -f "$cand" ] && [ -x "$cand" ] && is_safe_probe_exec "$cand"; then printf \'%s\' "$cand"; return 0; fi',
  '  done',
  '  return 1',
  '}',
  'find_native_node() {',
  '  local d cand ver major',
  // Match supportsNode() in app-version.js before comparing the major version.
  "  local stable_re='^(0|[1-9][0-9]{0,8})([.](0|[1-9][0-9]{0,8})){2}$'",
  '  local -a arr',
  '  IFS=: read -ra arr <<< "$PATH"',
  '  for d in "${arr[@]}"; do',
  '    [ -n "$d" ] || continue',
  '    cand="$d/node"',
  '    if [ -f "$cand" ] && [ -x "$cand" ] && is_safe_probe_exec "$cand"; then',
  '      ver=$("$cand" --version 2>/dev/null || true)',
  '      ver="${ver#v}"',
  '      [[ $ver =~ $stable_re ]] || continue',
  '      major="${ver%%.*}"',
  `      if [ "$major" -ge ${MIN_NODE_MAJOR} ]; then`,
  '        printf \'%s\' "$cand"',
  '        return 0',
  '      fi',
  '    fi',
  '  done',
  '  return 1',
  '}',
].join('\n');

/**
 * Build the WSL package install/update prelude. Verifies the owning executable for every
 * command plus npm/pnpm/uv/bun/go/pipx/volta effective destinations, failing closed if any
 * path resolves onto a Windows-backed mount.
 *
 * @param {string | null | undefined} cmdStr
 * @param {{ owner?: string | null, activePath?: string | null, nativePackageManager?: string | null, checkAllManagers?: boolean, args?: string[] | null, cwd?: string | null }} [opts]
 * @returns {string}
 */
export function buildWslPackageInstallPrelude(cmdStr, opts = {}) {
  return buildWslPackageInstallPreludeWithBase(WSL_NATIVE_PATH_PRELUDE, cmdStr, opts);
}

/**
 * Framed read-only config reader script.
 * Protocol: `$1` = per-invocation hex nonce for stdout framing (separating any login-profile
 * banners from the config payload). Distinguishes confirmed `ENOENT` (missing config) from
 * inaccessible parent directories (`EACCES` / non-directory / broken symlink) by walking every
 * ancestor from `/` and checking `-d` + `-x` before declaring absence.
 */
export const WSL_READ_CONFIG_SCRIPT = [
  '_hm_cfg_nonce="$1"',
  '_hm_begin="__HM_WSL_CFG_BEGIN_${_hm_cfg_nonce}__"',
  '_hm_end="__HM_WSL_CFG_END_${_hm_cfg_nonce}__"',
  WSL_NATIVE_PATH_PRELUDE,
  '_hm_probe_cfg_dir() {',
  '  local raw="$1" dir cur="" next seg cfg',
  '  local -a parts norm=()',
  '  case "$raw" in *$\'\\n\'*|*$\'\\r\'*) return 2 ;; esac',
  '  dir="$raw"',
  '  case "$dir" in /*) ;; *) dir="$HOME/$dir" ;; esac',
  '  IFS=/ read -ra parts <<< "$dir"',
  '  for seg in "${parts[@]}"; do',
  '    case "$seg" in',
  '      ""|".") ;;',
  '      "..") [ "${#norm[@]}" -gt 0 ] && unset \'norm[${#norm[@]}-1]\' ;;',
  '      *) norm+=("$seg") ;;',
  '    esac',
  '  done',
  '  for seg in "${norm[@]}"; do',
  '    next="$cur/$seg"',
  '    if [ ! -e "$next" ] && [ ! -L "$next" ]; then return 1; fi',
  '    if [ ! -d "$next" ] || [ ! -x "$next" ]; then return 2; fi',
  '    cur="$next"',
  '  done',
  '  cfg="${cur:-/}/config.json"',
  '  if [ -e "$cfg" ] || [ -L "$cfg" ]; then _hm_probed_cfg="$cfg"; return 0; fi',
  '  return 1',
  '}',
  '_hm_cfg=""',
  '_hm_probed_cfg=""',
  '_hm_probe_cfg_dir "$_hm_eff_cfg"; _hm_st=$?',
  'if [ "$_hm_st" -eq 0 ]; then',
  '  _hm_cfg="$_hm_probed_cfg"',
  'elif [ "$_hm_st" -eq 2 ]; then',
  '  printf \'Cannot access WSL config directory "%s" (permission denied or invalid).\\n\' "$_hm_eff_cfg" >&2',
  '  exit 1',
  'elif [ -z "${HM_CONFIG_DIR:-}" ]; then',
  '  _hm_probe_cfg_dir "$_hm_legacy_cfg"; _hm_st=$?',
  '  if [ "$_hm_st" -eq 0 ]; then',
  '    _hm_cfg="$_hm_probed_cfg"',
  '  elif [ "$_hm_st" -eq 2 ]; then',
  '    printf \'Cannot access legacy WSL config directory "%s" (permission denied or invalid).\\n\' "$_hm_legacy_cfg" >&2',
  '    exit 1',
  '  fi',
  'fi',
  'if [ -z "$_hm_cfg" ]; then',
  `  printf '\\n%s\\nHM_OFFLINE=%s\\n%s\\n%s\\n' "$_hm_begin" "\${HM_OFFLINE:-}" '${WSL_CFG_MISSING_SENTINEL}' "$_hm_end"`,
  '  exit 0',
  'fi',
  '_hm_check_both_paths "WSL config.json" "$_hm_cfg" "$HOME"',
  'if [ ! -f "$_hm_cfg" ] || [ ! -r "$_hm_cfg" ]; then',
  '  printf \'WSL config.json "%s" is unreadable or not a regular file.\\n\' "$_hm_cfg" >&2',
  '  exit 1',
  'fi',
  'sz=$(wc -c < "$_hm_cfg" 2>/dev/null | tr -d \'[:space:]\' || echo 999999)',
  `if ! [ "$sz" -eq "$sz" ] 2>/dev/null || [ "$sz" -gt ${WSL_CONFIG_MAX_BYTES} ]; then`,
  `  printf 'WSL config.json exceeds %s-byte limit.\\n' '${WSL_CONFIG_MAX_BYTES}' >&2`,
  '  exit 1',
  'fi',
  'printf \'\\n%s\\nHM_OFFLINE=%s\\n\' "$_hm_begin" "${HM_OFFLINE:-}"',
  'cat -- "$_hm_cfg" || exit 1',
  'printf \'\\n%s\\n\' "$_hm_end"',
].join('\n');

/**
 * Parse a distro `HM_OFFLINE` environment boolean (`1`/`true`/`yes`/`on` => `true`, `0`/`false`/`no`/`off` => `false`, else `null`).
 * @param {string} raw
 * @returns {boolean | null}
 */
function parseWslEnvBool(raw) {
  const norm = String(raw || '').trim().toLowerCase();
  if (!norm) return null;
  if (norm === '1' || norm === 'true' || norm === 'yes' || norm === 'on') return true;
  if (norm === '0' || norm === 'false' || norm === 'no' || norm === 'off') return false;
  return null;
}

/**
 * Extract the framed payload emitted by `WSL_READ_CONFIG_SCRIPT`, ignoring any prior login-profile banner.
 *
 * @param {string} stdout
 * @param {string} nonce
 * @returns {{ body: string, envOffline: boolean | null } | null}
 */
export function extractFramedWslConfigPayload(stdout, nonce) {
  const text = String(stdout || '');
  const beginMarker = `__HM_WSL_CFG_BEGIN_${nonce}__`;
  const endMarker = `__HM_WSL_CFG_END_${nonce}__`;
  const beginIdx = text.lastIndexOf(beginMarker);
  if (beginIdx < 0) return null;
  let bodyStart = beginIdx + beginMarker.length;
  if (text[bodyStart] === '\r') bodyStart += 1;
  if (text[bodyStart] === '\n') bodyStart += 1;
  const endIdx = text.indexOf(endMarker, bodyStart);
  if (endIdx < 0) return null;
  let raw = text.slice(bodyStart, endIdx).trim();
  let envOffline = null;
  if (raw.startsWith('HM_OFFLINE=')) {
    const nl = raw.indexOf('\n');
    const headerLine = (nl >= 0 ? raw.slice(0, nl) : raw).replace(/\r$/, '');
    envOffline = parseWslEnvBool(headerLine.slice('HM_OFFLINE='.length));
    raw = nl >= 0 ? raw.slice(nl + 1).trim() : '';
  }
  return { body: raw, envOffline };
}

/**
 * Read `pinnedVersions`, `ignoredHarnesses`, and `offlineMode` from a target WSL distro's own Linux
 * `config.json` (`harness-mgr`, with legacy `harness-manager` fallback). Strictly read-only, uses
 * `--exec` with isolated env, frames output to ignore login banners, and fails closed (`ok: false`)
 * if the file or its directory is inaccessible, truncated, or unparseable.
 *
 * @param {string} distroName
 * @param {{ wslExe: string, env?: Record<string, string | undefined>, signal?: AbortSignal | null, execCapture?: typeof execCapture }} opts
 * @returns {Promise<{ ok: boolean, missing?: boolean, truncated?: boolean, error?: string | null, pinnedVersions: Record<string, string>, ignoredHarnesses: Set<string>, offlineMode: boolean }>}
 * @feature wsl-probe
 * @boundary Reads pinnedVersions, ignoredHarnesses, and offlineMode read-only from the target WSL distro's Linux config.json without touching Windows config.
 */
export async function readWslDistroConfig(distroName, opts) {
  const safeDistro = validateWslDistroName(distroName);
  const runCapture = typeof opts?.execCapture === 'function' ? opts.execCapture : execCapture;
  const nonce = crypto.randomBytes(12).toString('hex');
  const args = [
    '-d',
    safeDistro,
    '--cd',
    '/',
    '--exec',
    'env',
    ...WSL_POLICY_PRESERVING_UNSET_ARGS,
    'HM_WSL_BRIDGE_PIPED=1',
    'bash',
    '--noprofile',
    '--norc',
    '-c',
    WSL_READ_CONFIG_SCRIPT,
    '_',
    nonce,
  ];
  const scrubbedEnv = buildIsolatedWslEnv(opts.env || process.env);
  const res = await runCapture(opts.wslExe, args, {
    timeoutMs: 5000,
    maxStdoutBytes: WSL_CONFIG_MAX_STDOUT_BYTES,
    env: scrubbedEnv,
    signal: opts.signal || null,
  });
  if (opts.signal?.aborted || res?.aborted) {
    throw createAbortError(`Reading WSL config aborted for ${safeDistro}`);
  }
  if (!res || res.code !== 0) {
    const errText = cleanSingleLine(String(res?.stderr || res?.error || 'Failed to read WSL distro config.json').replace(/\0/g, ''));
    return { ok: false, error: errText || 'Failed to read WSL distro config.json', pinnedVersions: {}, ignoredHarnesses: new Set(), offlineMode: false };
  }
  if (res.truncated) {
    return {
      ok: false,
      truncated: true,
      error: `WSL distro config.json output exceeded capture limit (${WSL_CONFIG_MAX_STDOUT_BYTES} bytes) and was truncated.`,
      pinnedVersions: {},
      ignoredHarnesses: new Set(),
      offlineMode: false,
    };
  }
  const framed = extractFramedWslConfigPayload(String(res.stdout || ''), nonce);
  if (framed === null) {
    return { ok: false, error: 'WSL distro config.json reply was missing expected framing markers.', pinnedVersions: {}, ignoredHarnesses: new Set(), offlineMode: false };
  }
  const { body: raw, envOffline } = framed;
  if (raw === WSL_CFG_MISSING_SENTINEL) {
    return { ok: true, missing: true, error: null, pinnedVersions: {}, ignoredHarnesses: new Set(), offlineMode: envOffline === true };
  }
  try {
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      return { ok: false, error: 'WSL distro config.json is not a JSON object.', pinnedVersions: {}, ignoredHarnesses: new Set(), offlineMode: false };
    }
    /** @type {Record<string, string>} */
    const pinnedVersions = {};
    if (obj.pinnedVersions && typeof obj.pinnedVersions === 'object' && !Array.isArray(obj.pinnedVersions)) {
      for (const [k, v] of Object.entries(obj.pinnedVersions)) {
        if (typeof k === 'string' && k.trim() && typeof v === 'string' && v.trim()) {
          pinnedVersions[k.trim().toLowerCase()] = v.trim();
        }
      }
    }
    const ignoredHarnesses = new Set(
      Array.isArray(obj.ignoredHarnesses)
        ? obj.ignoredHarnesses.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim().toLowerCase())
        : []
    );
    const effectiveOffline = envOffline !== null ? envOffline : obj.offlineMode === true;
    return { ok: true, missing: false, error: null, pinnedVersions, ignoredHarnesses, offlineMode: effectiveOffline };
  } catch {
    return { ok: false, error: 'WSL distro config.json contains invalid JSON.', pinnedVersions: {}, ignoredHarnesses: new Set(), offlineMode: false };
  }
}

const BACKUP_CAPTURE_FAILURE_REASONS = new Set([
  'changed-identity',
  'read-error',
  'store-cap',
  'walk-limit',
  'max-depth',
  'exceeds-dir-cap',
  'exceeds-size-cap',
  'not-found',
]);

const WSL_AUTO_BACKUP_NODE_SNIPPET = [
  'import { pathToFileURL } from "node:url";',
  'const [modPath, action, ...harnessIds] = process.argv.slice(1);',
  'const mod = await import(pathToFileURL(modPath).href);',
  'const targets = mod.harnessBackupTargets(harnessIds);',
  'const res = await mod.snapshotBeforeMutation(action, targets, { allowSkipped: false });',
  'process.stdout.write(JSON.stringify({ ok: Boolean(res?.ok), backupId: res?.backupId ?? null, error: res?.error ?? null }) + "\\n");',
  'process.exitCode = res?.ok ? 0 : 1;',
].join('\n');

/**
 * Fixed WSL pre-mutation backup launcher.
 * Protocol: `$1` = host `bin/hm.js`, `$2` = nonce, `$3` = action (`update`/`install`),
 * `$4` = fallback note, `$5` = inline ESM snippet, remaining `"$@"` = harness IDs.
 * Prefers calling `src/auto-backup.js` (`snapshotBeforeMutation` + `harnessBackupTargets`) so
 * snapshots are scoped to the target harnesses with `pre-<action>` retention, falling back to
 * `hm backup create --json` only when a standalone binary has no `src/auto-backup.js`.
 */
export const WSL_PRE_MUTATION_BACKUP_SCRIPT = [
  'host_bin_win="$1"; shift',
  'bak_nonce="$1"; shift',
  'bak_action="$1"; shift',
  'bak_note="$1"; shift',
  'node_snippet="$1"; shift',
  '_hm_bak_begin="__HM_WSL_BAK_BEGIN_${bak_nonce}__"',
  '_hm_bak_end="__HM_WSL_BAK_END_${bak_nonce}__"',
  WSL_NATIVE_PATH_PRELUDE,
  WSL_FIND_NATIVE_RUNTIME_FUNCS,
  'native_node=$(find_native_node || true)',
  'if [ -n "$native_node" ]; then export PATH="${native_node%/*}:$PATH"; fi',
  'native_hm=$(find_native_bin hm || find_native_bin harness-mgr || true)',
  'auto_mod=""',
  'if [ -n "$host_bin_win" ]; then',
  '  if [ -f "$host_bin_win" ] && [ -r "$host_bin_win" ]; then',
  '    host_bin_linux="$host_bin_win"',
  '  else',
  '    host_bin_linux=$(wslpath -a -u -- "$host_bin_win" 2>/dev/null || true)',
  '  fi',
  '  if [ -n "$host_bin_linux" ]; then',
  '    _hm_cand="${host_bin_linux%/*}/../src/auto-backup.js"',
  '    if [ -f "$_hm_cand" ] && [ -r "$_hm_cand" ]; then auto_mod="$_hm_cand"; fi',
  '  fi',
  'fi',
  'if [ -z "$auto_mod" ] && [ -n "$native_hm" ]; then',
  '  _hm_real=$(_hm_readlink_any "$native_hm")',
  '  _hm_pkg_root="${_hm_real%/bin/*}"',
  '  _hm_cand="${_hm_real%/*}/../src/auto-backup.js"',
  '  if [ -n "$_hm_pkg_root" ] && [ "$_hm_pkg_root" != "$_hm_real" ] && [ -f "$_hm_cand" ] && [ -r "$_hm_cand" ] && [ -f "$_hm_pkg_root/src/backup.js" ] && grep -q \'isPathOrSubtreeWindowsMountInWsl\' "$_hm_pkg_root/src/backup.js" 2>/dev/null; then',
  '    auto_mod="$_hm_cand"',
  '  fi',
  'fi',
  'if [ -n "$native_node" ] && [ -n "$auto_mod" ]; then',
  '  printf \'\\n%s\\n\' "$_hm_bak_begin"',
  '  "$native_node" --input-type=module -e "$node_snippet" "$auto_mod" "$bak_action" "$@"',
  '  _hm_rc=$?',
  '  printf \'\\n%s\\n\' "$_hm_bak_end"',
  '  exit "$_hm_rc"',
  'fi',
  `printf '%s\\n' '${WSL_BRIDGE_UNAVAILABLE_SENTINEL}' >&2`,
  'exit 127',
].join('\n');

/**
 * Extract the framed JSON reply from `WSL_PRE_MUTATION_BACKUP_SCRIPT`, ignoring login banners.
 * @param {string} stdout
 * @param {string} nonce
 * @returns {Record<string, any> | null}
 */
function parseFramedWslBackupJson(stdout, nonce) {
  const text = String(stdout || '');
  const beginMarker = `__HM_WSL_BAK_BEGIN_${nonce}__`;
  const endMarker = `__HM_WSL_BAK_END_${nonce}__`;
  const beginIdx = text.lastIndexOf(beginMarker);
  if (beginIdx < 0) return null;
  let bodyStart = beginIdx + beginMarker.length;
  if (text[bodyStart] === '\r') bodyStart += 1;
  if (text[bodyStart] === '\n') bodyStart += 1;
  const endIdx = text.indexOf(endMarker, bodyStart);
  if (endIdx < 0) return null;
  const raw = text.slice(bodyStart, endIdx).trim();
  if (!raw) return null;
  try {
    const obj = JSON.parse(raw);
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null;
  } catch {
    return null;
  }
}

/**
 * Create a scoped pre-mutation recovery snapshot inside the target WSL distribution before
 * mutating harness installations (`hm update --wsl` or `hm install --force --wsl`), keeping
 * all backup state strictly inside the WSL distro's own backup store.
 *
 * @param {{
 *   distroName: string,
 *   wslExe: string,
 *   action: string,
 *   harnessIds: string[],
 *   env?: Record<string, string | undefined>,
 *   signal?: AbortSignal | null,
 *   hostBinPath?: string | null,
 *   execCapture?: typeof execCapture,
 * }} opts
 * @returns {Promise<{ ok: boolean, backupId: string | null, error: string | null }>}
 * @feature backup-store
 * @feature wsl-probe
 * @boundary Captures a scoped pre-mutation config recovery snapshot inside the target WSL distro via the isolated WSL bridge without touching Windows host backups.
 */
export async function runWslPreMutationBackup(opts) {
  const safeDistro = validateWslDistroName(opts.distroName);
  const signal = opts.signal || null;
  throwIfAborted(signal);
  const action = cleanSingleLine(opts.action || 'update') || 'update';
  const ids = Array.isArray(opts.harnessIds)
    ? [...new Set(opts.harnessIds.map((id) => cleanSingleLine(String(id || ''))).filter(Boolean))]
    : [];
  const note = `pre-${action}${ids.length > 0 ? `: ${ids.join(', ')}` : ''}`.slice(0, 200);
  const nonce = crypto.randomBytes(12).toString('hex');
  const hostBin = typeof opts.hostBinPath === 'string' ? opts.hostBinPath : DEFAULT_HOST_HM_BIN_PATH;
  const spawnArgs = [
    '-d',
    safeDistro,
    '--cd',
    '/',
    '--exec',
    'env',
    ...WSL_POLICY_PRESERVING_UNSET_ARGS,
    'HM_WSL_BRIDGE_PIPED=1',
    'HM_WSL_BRIDGED=1',
    'bash',
    '--noprofile',
    '--norc',
    '-c',
    WSL_PRE_MUTATION_BACKUP_SCRIPT,
    '_',
    hostBin,
    nonce,
    action,
    note,
    WSL_AUTO_BACKUP_NODE_SNIPPET,
    ...ids,
  ];
  const runCapture = typeof opts.execCapture === 'function' ? opts.execCapture : execCapture;
  const scrubbedEnv = buildIsolatedWslEnv(opts.env || process.env);
  const res = await runCapture(opts.wslExe, spawnArgs, {
    timeoutMs: 20_000,
    maxStdoutBytes: WSL_CONFIG_MAX_STDOUT_BYTES,
    env: scrubbedEnv,
    signal,
  });
  if (signal?.aborted || res?.aborted) {
    throw createAbortError(`WSL pre-${action} backup aborted`);
  }
  const stderrText = String(res?.stderr || '');
  if (res?.code === 2 && stderrText.includes(WSL_HOST_PATH_BLOCKED_SENTINEL)) {
    throw new CliError(
      `WSL backup path resolved to a Windows-backed mount inside WSL distro "${cleanSingleLine(safeDistro)}" and was rejected.`,
      {
        exitCode: 2,
        code: 'INVALID_OPTION',
        hint: 'Ensure WSL backup/config directories and harness configs live inside the Linux filesystem (not `/mnt/<drive>`).',
      }
    );
  }
  const parsed = parseFramedWslBackupJson(String(res?.stdout || ''), nonce);
  if (!res || res.code !== 0) {
    const errMsg =
      res?.code === 127 && stderrText.includes(WSL_BRIDGE_UNAVAILABLE_SENTINEL)
        ? `Neither native Linux \`hm\` nor Node.js >= ${MIN_NODE_MAJOR} was found inside WSL distro "${cleanSingleLine(safeDistro)}".`
        : parsed && typeof parsed.error === 'string' && parsed.error.trim()
          ? cleanSingleLine(parsed.error)
          : cleanSingleLine(String(stderrText || res?.stdout || res?.error || 'WSL backup command failed').replace(/\0/g, ''));
    return { ok: false, backupId: typeof parsed?.backupId === 'string' ? parsed.backupId : null, error: errMsg || 'WSL backup command failed' };
  }
  if (!parsed) {
    return { ok: false, backupId: null, error: 'WSL pre-mutation backup returned an invalid or unparseable response.' };
  }
  if (parsed.ok !== true) {
    return {
      ok: false,
      backupId: typeof parsed.backupId === 'string' ? parsed.backupId : null,
      error: cleanSingleLine(String(parsed.error || 'WSL pre-mutation backup failed')),
    };
  }
  // Fallback `backup create --json` path: fail if any target file hit a capture failure in `snapshot.skipped`.
  const skipped = Array.isArray(parsed.snapshot?.skipped) ? parsed.snapshot.skipped : [];
  const captureFailures = skipped.filter((item) => item && BACKUP_CAPTURE_FAILURE_REASONS.has(String(item.reason || '')));
  if (captureFailures.length > 0) {
    const first = captureFailures[0];
    return {
      ok: false,
      backupId: typeof parsed.snapshot?.id === 'string' ? parsed.snapshot.id : null,
      error: cleanSingleLine(
        `backup could not cover ${captureFailures.length} item(s): ${first.path || 'unknown'} (${first.reason})`
      ),
    };
  }
  const backupId =
    typeof parsed.backupId === 'string'
      ? parsed.backupId
      : typeof parsed.snapshot?.id === 'string'
        ? parsed.snapshot.id
        : null;
  return { ok: true, backupId, error: null };
}

/**
 * Classify the owning package manager for a WSL install command string.
 * @param {string | null | undefined} cmdStr
 * @returns {string}
 */
export function inferWslInstallOwner(cmdStr) {
  const s = typeof cmdStr === 'string' ? cmdStr.trim() : '';
  if (!s) return 'unknown';
  if (/^npm\s+install\b/.test(s)) return 'npm';
  if (/^pnpm\s+(?:add|install)\b/.test(s)) return 'pnpm';
  if (/^bun\s+(?:add|install)\b/.test(s)) return 'bun';
  if (/^volta\s+install\b/.test(s)) return 'volta';
  if (/^uv\s+tool\s+install\b/.test(s)) return 'uv';
  if (/^pipx\s+install\b/.test(s)) return 'pipx';
  if (/^brew\s+install\b/.test(s)) return 'homebrew';
  return 'native';
}

/**
 * Resolve the true owning-manager reinstall command for `hm install <id> --force --wsl`
 * when a harness is already installed in WSL, rather than reusing a no-op `upgrade` command.
 *
 * @param {Record<string, any>} entry
 * @param {Record<string, any>} existing
 * @param {string | null} freshInstallCmd
 * @returns {{ command: string | null, note: string | null }}
 */
export function resolveWslForceReinstallCommand(entry, existing, freshInstallCmd) {
  const owner = String(existing?.updateOwner || '').trim().toLowerCase();
  const label = typeof existing?.updateLabel === 'string' ? existing.updateLabel.trim() : '';
  if (!label) {
    return {
      command: null,
      note:
        existing?.updateNote ||
        `Automated reinstall is not supported for ${owner || 'manual'}-managed ${entry?.name || 'this harness'} in WSL.`,
    };
  }
  if (owner === 'pipx') {
    const m = label.match(/^pipx\s+upgrade\s+(.+)$/);
    return m
      ? { command: `pipx reinstall ${m[1]}`, note: null }
      : { command: null, note: `Reinstall manually inside WSL with \`pipx reinstall <package>\`.` };
  }
  if (owner === 'uv') {
    const m = label.match(/^uv\s+tool\s+upgrade\s+(.+)$/);
    return m
      ? { command: `uv tool install --force --reinstall ${m[1]}`, note: null }
      : { command: null, note: `Reinstall manually inside WSL with \`uv tool install --force --reinstall <package>\`.` };
  }
  if (owner === 'homebrew') {
    const m = label.match(/^brew\s+upgrade\s+(.+)$/);
    return m
      ? { command: `brew reinstall ${m[1]}`, note: null }
      : { command: null, note: `Reinstall manually inside WSL with \`brew reinstall <formula>\`.` };
  }
  if (owner === 'npm') {
    if (/\binstall\s+-g\b/.test(label) && !/\s--force\b/.test(label)) {
      return { command: label.replace(/\binstall\s+-g\b/, 'install -g --force'), note: null };
    }
    return { command: label, note: null };
  }
  if (owner === 'pnpm' || owner === 'bun') {
    if (/\badd\s+-g\b/.test(label) && !/\s--force\b/.test(label)) {
      return { command: label.replace(/\badd\s+-g\b/, 'add -g --force'), note: null };
    }
    return { command: label, note: null };
  }
  if (owner === 'volta') return { command: label, note: null };
  if (owner === 'native') {
    if (typeof freshInstallCmd === 'string' && freshInstallCmd.trim() && inferWslInstallOwner(freshInstallCmd) === 'native') {
      return { command: freshInstallCmd.trim(), note: null };
    }
    return { command: null, note: `Reinstall is not supported for native ${entry?.name || 'harness'} in WSL; reinstall manually.` };
  }
  return { command: null, note: existing?.updateNote || `Automated reinstall is not supported for ${owner}-managed installs in WSL.` };
}
