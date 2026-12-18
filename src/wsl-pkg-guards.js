// @ts-check
/**
 * Per-package-manager WSL destination guards (`npm`, `npx`, `pnpm`, `uv`, `bun`, `go`, `cargo`,
 * `pipx`, `volta`, native Linux system managers, and leading executables) split from `src/cli/wsl-policy.js` (#638).
 */

import { spawn } from 'node:child_process';
import { terminateChildProcess } from './subprocess.js';
import { WSL_PROBE_EXEC_GUARD_FUNCS } from './wsl-mount-guard.js';

const TOML_PARSE_FUNC_LINES = [
  '_hm_parse_toml_str() {',
  '  local raw="$1" inline_mode="${2:-0}" len i ch nxt out="" rest="" q=""',
  '  raw="${raw#"${raw%%[![:space:]]*}"}"',
  '  case "$raw" in \'"""\'*) return 1 ;; esac',
  '  if [ "${raw:0:3}" = "\'\'\'" ]; then return 1; fi',
  '  q="${raw:0:1}"',
  '  [ "$q" = \'"\' ] || [ "$q" = "\'" ] || return 1',
  '  len="${#raw}"',
  '  i=1',
  '  while [ "$i" -lt "$len" ]; do',
  '    ch="${raw:$i:1}"',
  '    if [ "$q" = \'"\' ] && [ "$ch" = \'\\\' ]; then',
  '      i=$((i + 1))',
  '      [ "$i" -lt "$len" ] || return 1',
  '      nxt="${raw:$i:1}"',
  '      if [ "$nxt" = \'"\' ] || [ "$nxt" = \'\\\' ]; then out="${out}${nxt}"; else return 1; fi',
  '      i=$((i + 1)); continue',
  '    fi',
  '    if [ "$ch" = "$q" ]; then',
  '      rest="${raw:$((i + 1))}"',
  '      rest="${rest#"${rest%%[![:space:]]*}"}"',
  '      if [ "$inline_mode" = "1" ]; then',
  '        case "$rest" in ""|","*|"}"*) printf \'%s\' "$out"; return 0 ;; *) return 1 ;; esac',
  '      fi',
  '      case "$rest" in ""|"#"*) printf \'%s\' "$out"; return 0 ;; *) return 1 ;; esac',
  '    fi',
  '    out="${out}${ch}"',
  '    i=$((i + 1))',
  '  done',
  '  return 1',
  '}',
];

const SYSTEM_PKG_GUARD_DIRS = Object.freeze({
  apt: ['/var/cache/apt', '/var/cache/apt/archives', '/var/lib/apt', '/var/lib/dpkg', '/etc/apt', '/usr/bin', '/usr/local/bin'],
  dnf: ['/var/cache/dnf', '/var/lib/dnf', '/var/lib/rpm', '/usr/bin', '/usr/local/bin'],
  yum: ['/var/cache/yum', '/var/lib/yum', '/var/lib/rpm', '/usr/bin', '/usr/local/bin'],
  pacman: ['/var/cache/pacman', '/var/cache/pacman/pkg', '/var/lib/pacman', '/usr/bin', '/usr/local/bin'],
  zypper: ['/var/cache/zypp', '/var/lib/rpm', '/usr/bin', '/usr/local/bin'],
  apk: ['/var/cache/apk', '/lib/apk', '/etc/apk', '/usr/bin', '/usr/local/bin'],
});

/** @param {string} manager */
function buildNativeLinuxPkgGuardLines(manager) {
  const dirs = SYSTEM_PKG_GUARD_DIRS[/** @type {keyof typeof SYSTEM_PKG_GUARD_DIRS} */ (manager)];
  if (!dirs) return [];
  return dirs.map((d) => {
    const q = `'${d}'`;
    return `if [ -e ${q} ] || [ -L ${q} ]; then _hm_check_no_descendant_mounts "${manager} dir" ${q} "/"; else _hm_check_both_paths "${manager} dir" ${q} "/"; fi`;
  });
}

const NPM_RC_PRECHECK_FUNCS = [
  '_hm_check_npm_cache_tree() {',
  '  local c="$1" sub',
  '  [ -n "$c" ] || return 0',
  '  _hm_check_no_descendant_mounts "npm cache" "$c" "$HOME"',
  '  for sub in "_cacache" "_cacache/content-v2" "_cacache/index-v5" "_cacache/tmp" "_logs" "_npx"; do',
  '    _hm_check_no_descendant_mounts "npm cache $sub" "${c%/}/$sub" "$HOME"',
  '  done',
  '}',
  '_hm_check_npmrc_file() {',
  '  local f="$1" line key val',
  '  [ -n "$f" ] && { [ -e "$f" ] || [ -L "$f" ]; } || return 0',
  '  _hm_check_both_paths "npmrc" "$f" "$HOME"',
  '  [ -f "$f" ] && [ -r "$f" ] || return 0',
  '  while IFS= read -r line || [ -n "$line" ]; do',
  '    line="${line#"${line%%[![:space:]]*}"}"',
  '    case "$line" in ""|"#"*|";"*) continue ;; *=*) ;; *) continue ;; esac',
  '    key="${line%%=*}"; val="${line#*=}"',
  '    key=$(printf \'%s\' "$key" | tr \'[:upper:]\' \'[:lower:]\' | tr -d \'[:space:]\')',
  '    val="${val#"${val%%[![:space:]]*}"}"; val="${val%"${val##*[![:space:]]}"}"',
  '    val="${val#\\"}"; val="${val%\\"}"; val="${val#\\\'}"; val="${val%\\\'}"',
  '    case "$key" in',
  '      cache)',
  '        [ -n "$val" ] || continue',
  '        _hm_check_npm_cache_tree "$val"',
  '        ;;',
  '      prefix|logs-dir|userconfig|globalconfig)',
  '        [ -n "$val" ] || continue',
  '        _hm_check_both_paths "npmrc $key" "$val" "$HOME"',
  '        ;;',
  '    esac',
  '  done < "$f"',
  '}',
  '_hm_check_all_npmrc() {',
  '  local extra_pfx="${1:-}" rc',
  '  for rc in "$HOME/.npmrc" "${NPM_CONFIG_USERCONFIG:-}" "${npm_config_userconfig:-}" "${NPM_CONFIG_GLOBALCONFIG:-}" "${npm_config_globalconfig:-}" "/etc/npmrc" "${extra_pfx:+${extra_pfx}/etc/npmrc}"; do',
  '    _hm_check_npmrc_file "$rc"',
  '  done',
  '  if [ -e "$HOME/.npm" ] || [ -L "$HOME/.npm" ]; then _hm_check_npm_cache_tree "$HOME/.npm"; fi',
  '}',
];

const NPM_UNPINNED_GUARD_LINES = [
  ...NPM_RC_PRECHECK_FUNCS,
  '_hm_check_all_npmrc ""',
  'if command -v npm >/dev/null 2>&1; then',
  '  _hm_npm_cmd=$(command -v npm 2>/dev/null) || _hm_reject_win_path "npm binary" "(unreadable)"',
  '  if is_windows_backed_path "$_hm_npm_cmd"; then _hm_reject_win_path "npm binary" "$_hm_npm_cmd"; fi',
  '  _hm_node_cmd=$(command -v node 2>/dev/null) || _hm_reject_win_path "node binary" "(unreadable)"',
  '  if is_windows_backed_path "$_hm_node_cmd"; then _hm_reject_win_path "node binary" "$_hm_node_cmd"; fi',
  '  _hm_npm_real=$(_hm_readlink_any "$_hm_npm_cmd")',
  '  _hm_npm_guess_pfx="${_hm_npm_real%/bin/*}"',
  '  [ "$_hm_npm_guess_pfx" != "$_hm_npm_real" ] || _hm_npm_guess_pfx=""',
  '  _hm_check_all_npmrc "$_hm_npm_guess_pfx"',
  '  _hm_npm_pfx=""',
  '  for _hm_npm_key in cache prefix; do',
  '    _hm_npm_val=$(npm_config_logs_max=0 npm_config_loglevel=silent npm_config_update_notifier=false npm config get "$_hm_npm_key" 2>/dev/null) || _hm_reject_win_path "npm $_hm_npm_key" "(unreadable)"',
  '    [ -n "$_hm_npm_val" ] && [ "$_hm_npm_val" != "undefined" ] || _hm_reject_win_path "npm $_hm_npm_key" "(empty)"',
  '    if [ "$_hm_npm_key" = "cache" ]; then _hm_check_npm_cache_tree "$_hm_npm_val"; else _hm_check_both_paths "npm $_hm_npm_key" "$_hm_npm_val" "$HOME"; fi',
  '    if [ "$_hm_npm_key" = "prefix" ]; then _hm_npm_pfx="$_hm_npm_val"; fi',
  '  done',
  '  _hm_npm_logs=$(npm_config_logs_max=0 npm_config_loglevel=silent npm_config_update_notifier=false npm config get logs-dir 2>/dev/null) || _hm_reject_win_path "npm logs-dir" "(unreadable)"',
  '  if [ -n "$_hm_npm_logs" ] && [ "$_hm_npm_logs" != "undefined" ] && [ "$_hm_npm_logs" != "null" ]; then',
  '    _hm_check_no_descendant_mounts "npm logs-dir" "$_hm_npm_logs" "$HOME"',
  '  fi',
  '  for _hm_npm_sub in "$_hm_npm_pfx/lib" "$_hm_npm_pfx/lib/node_modules" "$_hm_npm_pfx/bin"; do',
  '    _hm_check_both_paths "npm global dest" "$_hm_npm_sub" "$HOME"',
  '  done',
  '  _hm_npm_root=$(npm_config_logs_max=0 npm_config_loglevel=silent npm_config_update_notifier=false npm root -g 2>/dev/null) || _hm_reject_win_path "npm root -g" "(unreadable)"',
  '  [ -n "$_hm_npm_root" ] || _hm_reject_win_path "npm root -g" "(empty)"',
  '  _hm_check_both_paths "npm root -g" "$_hm_npm_root" "$HOME"',
  'fi',
];

const BUN_GUARD_LINES = [
  ...TOML_PARSE_FUNC_LINES,
  '_hm_bun_root="${BUN_INSTALL:-$HOME/.bun}"',
  'for _hm_bun_def in "$_hm_bun_root" "$_hm_bun_root/bin" "$_hm_bun_root/install" "$_hm_bun_root/install/global" "$_hm_bun_root/install/cache" "${BUN_INSTALL_CACHE_DIR:-}" "${BUN_INSTALL_GLOBAL_DIR:-}" "${BUN_INSTALL_BIN:-}"; do',
  '  [ -n "$_hm_bun_def" ] || continue',
  '  _hm_check_both_paths "bun dir" "$_hm_bun_def" "$HOME"',
  'done',
  'for _hm_bunfig in "$HOME/.bunfig.toml" "$_hm_xdg_cfg/bunfig.toml"; do',
  '  if [ -f "$_hm_bunfig" ] && [ -r "$_hm_bunfig" ]; then',
  '    _hm_check_both_paths "bunfig.toml" "$_hm_bunfig" "$HOME"',
  '    while IFS= read -r _hm_bline || [ -n "$_hm_bline" ]; do',
  '      _hm_bline="${_hm_bline#"${_hm_bline%%[![:space:]]*}"}"',
  '      case "$_hm_bline" in ""|"#"*) continue ;; *=*) ;; *) continue ;; esac',
  '      _hm_bk=$(printf \'%s\' "${_hm_bline%%=*}" | tr -d "[:space:]\\"\'")',
  '      _hm_bv="${_hm_bline#*=}"',
  '      _hm_bv="${_hm_bv#"${_hm_bv%%[![:space:]]*}"}"',
  '      case "$_hm_bk" in',
  '        dir|globalDir|globalBinDir|install.globalDir|install.globalBinDir|install.cache.dir)',
  '          _hm_bp=$(_hm_parse_toml_str "$_hm_bv" 0) || _hm_reject_win_path "bunfig $_hm_bk (unparseable TOML)" "$_hm_bv"',
  '          [ -n "$_hm_bp" ] && _hm_check_both_paths "bunfig $_hm_bk" "$_hm_bp" "$HOME"',
  '          ;;',
  '      esac',
  '    done < "$_hm_bunfig"',
  '  fi',
  'done',
  'if command -v bun >/dev/null 2>&1; then',
  '  _hm_bun_exe=$(command -v bun 2>/dev/null) || _hm_reject_win_path "bun binary" "(unreadable)"',
  '  if is_windows_backed_path "$_hm_bun_exe"; then _hm_reject_win_path "bun binary" "$_hm_bun_exe"; fi',
  '  _hm_bun_cache=$(bun pm cache 2>/dev/null | head -n 1) || _hm_reject_win_path "bun pm cache" "(unreadable)"',
  '  [ -n "$_hm_bun_cache" ] || _hm_reject_win_path "bun pm cache" "(empty)"',
  '  _hm_check_no_descendant_mounts "bun pm cache" "$_hm_bun_cache" "$HOME"',
  'fi',
];

const PNPM_GUARD_LINES = [
  'for _hm_pnpm_def in "$_hm_xdg_data/pnpm" "$_hm_xdg_cache/pnpm" "$HOME/.local/share/pnpm" "$HOME/.pnpm-store"; do',
  '  if [ -e "$_hm_pnpm_def" ] || [ -L "$_hm_pnpm_def" ]; then',
  '    _hm_check_both_paths "pnpm dir" "$_hm_pnpm_def" "$HOME"',
  '  fi',
  'done',
  'if command -v pnpm >/dev/null 2>&1; then',
  '  _hm_pnpm_bin_exe=$(command -v pnpm 2>/dev/null) || _hm_reject_win_path "pnpm binary" "(unreadable)"',
  '  if is_windows_backed_path "$_hm_pnpm_bin_exe"; then _hm_reject_win_path "pnpm binary" "$_hm_pnpm_bin_exe"; fi',
  '  if _hm_pnpm_node=$(command -v node 2>/dev/null) && [ -n "$_hm_pnpm_node" ]; then',
  '    if is_windows_backed_path "$_hm_pnpm_node"; then _hm_reject_win_path "node binary" "$_hm_pnpm_node"; fi',
  '  fi',
  '  _hm_pnpm_store=$(pnpm store path 2>/dev/null) || _hm_reject_win_path "pnpm store path" "(unreadable)"',
  '  [ -n "$_hm_pnpm_store" ] || _hm_reject_win_path "pnpm store path" "(empty)"',
  '  _hm_check_no_descendant_mounts "pnpm store path" "$_hm_pnpm_store" "$HOME"',
  '  _hm_pnpm_root=$(pnpm root -g 2>/dev/null) || _hm_reject_win_path "pnpm root -g" "(unreadable)"',
  '  [ -n "$_hm_pnpm_root" ] || _hm_reject_win_path "pnpm root -g" "(empty)"',
  '  _hm_check_no_descendant_mounts "pnpm root -g" "$_hm_pnpm_root" "$HOME"',
  '  _hm_pnpm_gbin=$(pnpm bin -g 2>/dev/null) || _hm_reject_win_path "pnpm bin -g" "(unreadable)"',
  '  [ -n "$_hm_pnpm_gbin" ] || _hm_reject_win_path "pnpm bin -g" "(empty)"',
  '  _hm_check_both_paths "pnpm bin -g" "$_hm_pnpm_gbin" "$HOME"',
  '  for _hm_pk in store-dir global-dir global-bin-dir cache-dir; do',
  '    _hm_pv=$(pnpm config get "$_hm_pk" 2>/dev/null || true)',
  '    if [ -n "$_hm_pv" ] && [ "$_hm_pv" != "undefined" ]; then _hm_check_both_paths "pnpm $_hm_pk" "$_hm_pv" "$HOME"; fi',
  '  done',
  'fi',
];

const UV_GUARD_LINES = [
  'for _hm_uv_def in "$_hm_xdg_cache/uv" "$HOME/.local/share/uv" "$_hm_xdg_data/uv/tools" "$HOME/.local/share/uv/tools" "${UV_TOOL_DIR:-}"; do',
  '  if [ -n "$_hm_uv_def" ] && { [ -e "$_hm_uv_def" ] || [ -L "$_hm_uv_def" ]; }; then',
  '    _hm_check_no_descendant_mounts "uv dir" "$_hm_uv_def" "$HOME"',
  '  fi',
  'done',
  'if command -v uv >/dev/null 2>&1; then',
  '  _hm_uv_bin=$(command -v uv 2>/dev/null) || _hm_reject_win_path "uv binary" "(unreadable)"',
  '  if is_windows_backed_path "$_hm_uv_bin"; then _hm_reject_win_path "uv binary" "$_hm_uv_bin"; fi',
  '  _hm_uv_cache=$(uv cache dir 2>/dev/null) || _hm_reject_win_path "uv cache dir" "(unreadable)"',
  '  [ -n "$_hm_uv_cache" ] || _hm_reject_win_path "uv cache dir" "(empty)"',
  '  _hm_check_no_descendant_mounts "uv cache dir" "$_hm_uv_cache" "$HOME"',
  '  if _hm_uv_tool_dir=$(uv tool dir 2>/dev/null) && [ -n "$_hm_uv_tool_dir" ]; then',
  '    _hm_check_no_descendant_mounts "uv tool dir" "$_hm_uv_tool_dir" "$HOME"',
  '  fi',
  '  if _hm_uv_bin_dir=$(uv tool dir --bin 2>/dev/null) && [ -n "$_hm_uv_bin_dir" ]; then',
  '    _hm_check_both_paths "uv tool bin dir" "$_hm_uv_bin_dir" "$HOME"',
  '  fi',
  'fi',
];

const GO_GUARD_LINES = [
  'if command -v go >/dev/null 2>&1; then',
  '  _hm_go_exe=$(command -v go 2>/dev/null) || _hm_reject_win_path "go binary" "(unreadable)"',
  '  if is_windows_backed_path "$_hm_go_exe"; then _hm_reject_win_path "go binary" "$_hm_go_exe"; fi',
  '  _hm_go_bin=$(go env GOBIN 2>/dev/null) || _hm_reject_win_path "go GOBIN" "(unreadable)"',
  '  _hm_go_path=$(go env GOPATH 2>/dev/null) || _hm_reject_win_path "go GOPATH" "(unreadable)"',
  '  _hm_go_cache=$(go env GOCACHE 2>/dev/null) || _hm_reject_win_path "go GOCACHE" "(unreadable)"',
  '  _hm_go_modcache=$(go env GOMODCACHE 2>/dev/null) || _hm_reject_win_path "go GOMODCACHE" "(unreadable)"',
  '  _hm_go_tmp=$(go env GOTMPDIR 2>/dev/null) || _hm_reject_win_path "go GOTMPDIR" "(unreadable)"',
  '  if [ -n "$_hm_go_bin" ]; then',
  '    _hm_check_no_descendant_mounts "go GOBIN" "$_hm_go_bin" "$HOME"',
  '  else',
  '    _hm_go_first="${_hm_go_path%%:*}"',
  '    [ -n "$_hm_go_first" ] || _hm_reject_win_path "go GOPATH" "(empty)"',
  '    _hm_check_no_descendant_mounts "go default bin" "$_hm_go_first/bin" "$HOME"',
  '  fi',
  '  if [ -n "$_hm_go_path" ]; then',
  '    IFS=: read -ra _hm_go_paths <<< "$_hm_go_path"',
  '    for _hm_gp in "${_hm_go_paths[@]}"; do',
  '      [ -n "$_hm_gp" ] && _hm_check_no_descendant_mounts "go GOPATH" "$_hm_gp" "$HOME"',
  '    done',
  '  fi',
  '  [ -n "$_hm_go_cache" ] && [ "$_hm_go_cache" != "off" ] && _hm_check_no_descendant_mounts "go GOCACHE" "$_hm_go_cache" "$HOME"',
  '  if [ -n "$_hm_go_modcache" ]; then',
  '    _hm_check_no_descendant_mounts "go GOMODCACHE" "$_hm_go_modcache" "$HOME"',
  '    _hm_check_no_descendant_mounts "go GOMODCACHE download" "${_hm_go_modcache%/}/cache/download" "$HOME"',
  '  fi',
  '  if [ -n "$_hm_go_tmp" ]; then',
  '    _hm_check_both_paths "go GOTMPDIR" "$_hm_go_tmp" "$HOME"',
  '  else',
  '    _hm_check_both_paths "go TMPDIR" "${TMPDIR:-/tmp}" "$HOME"',
  '  fi',
  'fi',
];

const CARGO_GUARD_LINES = [
  ...TOML_PARSE_FUNC_LINES,
  '_hm_cargo_home="${CARGO_HOME:-$HOME/.cargo}"',
  'for _hm_cg_dir in "$_hm_cargo_home" "$_hm_cargo_home/bin" "$_hm_cargo_home/registry" "$_hm_cargo_home/registry/index" "$_hm_cargo_home/registry/cache" "$_hm_cargo_home/registry/src" "$_hm_cargo_home/git" "$_hm_cargo_home/git/db" "$_hm_cargo_home/git/checkouts" "${CARGO_TARGET_DIR:-}" "${CARGO_BUILD_TARGET_DIR:-}"; do',
  '  [ -n "$_hm_cg_dir" ] && _hm_check_both_paths "cargo dir" "$_hm_cg_dir" "$HOME"',
  'done',
  'for _hm_cg_sub in "$_hm_cargo_home/registry" "$_hm_cargo_home/git"; do',
  '  if [ -e "$_hm_cg_sub" ] || [ -L "$_hm_cg_sub" ]; then _hm_check_no_descendant_mounts "cargo cache" "$_hm_cg_sub" "$HOME"; fi',
  'done',
  'if [ -n "${CARGO_INSTALL_ROOT:-}" ]; then',
  '  _hm_check_both_paths "cargo install root" "$CARGO_INSTALL_ROOT" "$HOME"',
  '  _hm_check_both_paths "cargo install bin" "${CARGO_INSTALL_ROOT%/}/bin" "$HOME"',
  'fi',
  '_hm_check_cargo_cfg() {',
  '  local f="$1" cfg_base line key val parsed="" _hm_after="" _hm_subk=""',
  '  [ -n "$f" ] && { [ -e "$f" ] || [ -L "$f" ]; } || return 0',
  '  _hm_check_both_paths "cargo config" "$f" "$HOME"',
  '  [ -f "$f" ] && [ -r "$f" ] || _hm_reject_win_path "cargo config" "$f"',
  '  case "$f" in',
  '    */.cargo/*) cfg_base="${f%/.cargo/*}"; [ -n "$cfg_base" ] || cfg_base="/" ;;',
  '    *) cfg_base=$(dirname -- "$f") ;;',
  '  esac',
  '  while IFS= read -r line || [ -n "$line" ]; do',
  '    line="${line#"${line%%[![:space:]]*}"}"',
  '    case "$line" in ""|"#"*) continue ;; *=*) ;; *) continue ;; esac',
  '    key=$(printf \'%s\' "${line%%=*}" | tr \'[:upper:]\' \'[:lower:]\' | tr -d "[:space:]\\"\'")',
  '    val="${line#*=}"',
  '    val="${val#"${val%%[![:space:]]*}"}"',
  '    case "$key" in',
  '      root|install.root)',
  '        parsed=$(_hm_parse_toml_str "$val" 0) || _hm_reject_win_path "cargo $key (unparseable TOML)" "$val"',
  '        if [ -n "$parsed" ]; then',
  '          _hm_check_both_paths "cargo $key" "$parsed" "$cfg_base"',
  '          _hm_check_both_paths "cargo $key bin" "${parsed%/}/bin" "$cfg_base"',
  '        fi',
  '        ;;',
  '      target-dir|build.target-dir)',
  '        parsed=$(_hm_parse_toml_str "$val" 0) || _hm_reject_win_path "cargo $key (unparseable TOML)" "$val"',
  '        [ -n "$parsed" ] && _hm_check_both_paths "cargo $key" "$parsed" "$cfg_base"',
  '        ;;',
  '      install|build)',
  '        case "$val" in "{"*) ;; *) continue ;; esac',
  '        for _hm_subk in root target-dir; do',
  '          _hm_cg_re="(^|[{,[:space:]])(\\"?${_hm_subk}\\"?|\'${_hm_subk}\')[[:space:]]*=[[:space:]]*(.*)$"',
  '          if [[ "$val" =~ $_hm_cg_re ]]; then',
  '            _hm_after="${BASH_REMATCH[3]}"',
  '            parsed=$(_hm_parse_toml_str "$_hm_after" 1) || _hm_reject_win_path "cargo $key.$_hm_subk (unparseable TOML)" "$_hm_after"',
  '            if [ -n "$parsed" ]; then',
  '              _hm_check_both_paths "cargo $key.$_hm_subk" "$parsed" "$cfg_base"',
  '              if [ "$_hm_subk" = "root" ]; then',
  '                _hm_check_both_paths "cargo $key.$_hm_subk bin" "${parsed%/}/bin" "$cfg_base"',
  '              fi',
  '            fi',
  '          fi',
  '        done',
  '        ;;',
  '    esac',
  '  done < "$f"',
  '}',
  '_hm_cg_walk="$PWD"',
  'while :; do',
  '  _hm_check_cargo_cfg "$_hm_cg_walk/.cargo/config.toml"',
  '  _hm_check_cargo_cfg "$_hm_cg_walk/.cargo/config"',
  '  [ "$_hm_cg_walk" = "/" ] || [ -z "$_hm_cg_walk" ] && break',
  '  _hm_cg_walk="${_hm_cg_walk%/*}"; [ -n "$_hm_cg_walk" ] || _hm_cg_walk="/"',
  'done',
  '_hm_check_cargo_cfg "$_hm_cargo_home/config.toml"',
  '_hm_check_cargo_cfg "$_hm_cargo_home/config"',
  'if command -v cargo >/dev/null 2>&1; then',
  '  _hm_cg_exe=$(command -v cargo 2>/dev/null) || _hm_reject_win_path "cargo binary" "(unreadable)"',
  '  if is_windows_backed_path "$_hm_cg_exe"; then _hm_reject_win_path "cargo binary" "$_hm_cg_exe"; fi',
  'fi',
];

const PIPX_GUARD_LINES = [
  '_hm_check_pip_cache_tree() {',
  '  local c="$1"',
  '  [ -n "$c" ] || return 0',
  '  _hm_check_both_paths "pip cache" "$c" "$HOME"',
  '  _hm_check_both_paths "pip cache http" "${c%/}/http" "$HOME"',
  '  _hm_check_both_paths "pip cache http-v2" "${c%/}/http-v2" "$HOME"',
  '  _hm_check_both_paths "pip cache wheels" "${c%/}/wheels" "$HOME"',
  '}',
  '_hm_check_pip_cfg() {',
  '  local f="$1" line key val',
  '  [ -n "$f" ] && { [ -e "$f" ] || [ -L "$f" ]; } || return 0',
  '  _hm_check_both_paths "pip config" "$f" "$HOME"',
  '  [ -f "$f" ] && [ -r "$f" ] || return 0',
  '  while IFS= read -r line || [ -n "$line" ]; do',
  '    line="${line#"${line%%[![:space:]]*}"}"',
  '    case "$line" in ""|"#"*|";"*) continue ;; *=*) ;; *) continue ;; esac',
  '    key=$(printf \'%s\' "${line%%=*}" | tr \'[:upper:]\' \'[:lower:]\' | tr -d \'[:space:]\')',
  '    val="${line#*=}"; val="${val%%#*}"',
  '    val="${val#"${val%%[![:space:]]*}"}"; val="${val%"${val##*[![:space:]]}"}"',
  '    val="${val#\\"}"; val="${val%\\"}"; val="${val#\\\'}"; val="${val%\\\'}"',
  '    case "$key" in',
  '      cache-dir|cache_dir|global.cache-dir|global.cache_dir)',
  '        [ -n "$val" ] && _hm_check_pip_cache_tree "$val"',
  '        ;;',
  '    esac',
  '  done < "$f"',
  '}',
  'for _hm_px_dir in "${PIPX_HOME:-}" "${PIPX_BIN_DIR:-}" "${PIPX_MAN_DIR:-}" "${PIPX_LOCAL_VENVS:-}" "${PIPX_SHARED_LIBS:-}" "$HOME/.local/pipx" "$HOME/.local/share/pipx" "$_hm_xdg_data/pipx" "$HOME/.local/bin"; do',
  '  [ -n "$_hm_px_dir" ] && _hm_check_both_paths "pipx dir" "$_hm_px_dir" "$HOME"',
  'done',
  'for _hm_px_venv in "${PIPX_LOCAL_VENVS:-}" "${PIPX_SHARED_LIBS:-}" "${PIPX_HOME:+${PIPX_HOME%/}/venvs}" "${PIPX_HOME:+${PIPX_HOME%/}/shared}" "$HOME/.local/pipx/venvs" "$HOME/.local/share/pipx/venvs" "$_hm_xdg_data/pipx/venvs" "$HOME/.local/pipx/shared" "$HOME/.local/share/pipx/shared" "$_hm_xdg_data/pipx/shared"; do',
  '  if [ -n "$_hm_px_venv" ] && { [ -e "$_hm_px_venv" ] || [ -L "$_hm_px_venv" ]; }; then',
  '    _hm_check_no_descendant_mounts "pipx venvs" "$_hm_px_venv" "$HOME"',
  '  fi',
  'done',
  'for _hm_pip_c in "${PIP_CACHE_DIR:-}" "$_hm_xdg_cache/pip" "$HOME/.cache/pip"; do',
  '  [ -n "$_hm_pip_c" ] && _hm_check_pip_cache_tree "$_hm_pip_c"',
  'done',
  'for _hm_pip_cf in "${PIP_CONFIG_FILE:-}" "$_hm_xdg_cfg/pip/pip.conf" "$HOME/.config/pip/pip.conf" "$HOME/.pip/pip.conf" "/etc/pip.conf"; do',
  '  _hm_check_pip_cfg "$_hm_pip_cf"',
  'done',
  'for _hm_pip_bin in pip3 pip; do',
  '  if _hm_pip_exe=$(command -v "$_hm_pip_bin" 2>/dev/null) && [ -n "$_hm_pip_exe" ]; then',
  '    if is_windows_backed_path "$_hm_pip_exe"; then _hm_reject_win_path "pip binary" "$_hm_pip_exe"; fi',
  '    if _hm_pip_dir=$("$_hm_pip_exe" cache dir 2>/dev/null) && [ -n "$_hm_pip_dir" ]; then',
  '      _hm_check_pip_cache_tree "$_hm_pip_dir"',
  '    fi',
  '    break',
  '  fi',
  'done',
  'if command -v pipx >/dev/null 2>&1; then',
  '  _hm_px_exe=$(command -v pipx 2>/dev/null) || _hm_reject_win_path "pipx binary" "(unreadable)"',
  '  if is_windows_backed_path "$_hm_px_exe"; then _hm_reject_win_path "pipx binary" "$_hm_px_exe"; fi',
  '  _hm_px_env_ok=0',
  '  for _hm_px_var in PIPX_HOME PIPX_BIN_DIR PIPX_MAN_DIR PIPX_LOCAL_VENVS PIPX_SHARED_LIBS; do',
  '    if _hm_px_val=$(pipx environment --value "$_hm_px_var" 2>/dev/null) && [ -n "$_hm_px_val" ]; then',
  '      _hm_px_env_ok=1',
  '      _hm_check_both_paths "pipx $_hm_px_var" "$_hm_px_val" "$HOME"',
  '      if [ "$_hm_px_var" = "PIPX_LOCAL_VENVS" ] || [ "$_hm_px_var" = "PIPX_SHARED_LIBS" ]; then',
  '        _hm_check_no_descendant_mounts "pipx $_hm_px_var" "$_hm_px_val" "$HOME"',
  '      elif [ "$_hm_px_var" = "PIPX_HOME" ]; then',
  '        _hm_check_no_descendant_mounts "pipx venvs" "${_hm_px_val%/}/venvs" "$HOME"',
  '      fi',
  '    fi',
  '  done',
  '  if [ "$_hm_px_env_ok" = "0" ]; then',
  '    _hm_px_out=$(pipx environment 2>/dev/null) || _hm_reject_win_path "pipx environment" "(unreadable)"',
  '    while IFS= read -r _hm_px_line; do',
  '      case "$_hm_px_line" in',
  '        *PIPX_HOME=*|*PIPX_BIN_DIR=*|*PIPX_MAN_DIR=*|*PIPX_LOCAL_VENVS=*|*PIPX_SHARED_LIBS=*)',
  '          _hm_px_v="${_hm_px_line#*=}"',
  '          _hm_px_v="${_hm_px_v#"${_hm_px_v%%[![:space:]]*}"}"; _hm_px_v="${_hm_px_v%"${_hm_px_v##*[![:space:]]}"}"',
  '          if [ -n "$_hm_px_v" ]; then',
  '            _hm_check_both_paths "pipx environment" "$_hm_px_v" "$HOME"',
  '            case "$_hm_px_line" in',
  '              *PIPX_LOCAL_VENVS=*|*PIPX_SHARED_LIBS=*) _hm_check_no_descendant_mounts "pipx environment" "$_hm_px_v" "$HOME" ;;',
  '              *PIPX_HOME=*) _hm_check_no_descendant_mounts "pipx venvs" "${_hm_px_v%/}/venvs" "$HOME" ;;',
  '            esac',
  '          fi',
  '          ;;',
  '      esac',
  '    done <<< "$_hm_px_out"',
  '  fi',
  'fi',
];

const BREW_GUARD_LINES = [
  'for _hm_br_dir in "${HOMEBREW_PREFIX:-}" "${HOMEBREW_CELLAR:-}" "${HOMEBREW_REPOSITORY:-}" "${HOMEBREW_CACHE:-}" "${HOMEBREW_LOGS:-}" "${HOMEBREW_TEMP:-}" "$_hm_xdg_cache/Homebrew" "$_hm_xdg_cache/Homebrew/Logs" "$HOME/.cache/Homebrew" "$HOME/.cache/Homebrew/Logs" "${TMPDIR:-/tmp}"; do',
  '  [ -n "$_hm_br_dir" ] && _hm_check_both_paths "homebrew dir" "$_hm_br_dir" "$HOME"',
  'done',
  '_hm_br_exe=$(command -v brew 2>/dev/null || true)',
  'if [ -z "$_hm_br_exe" ] && [ -n "${_hm_mgr_exe:-}" ]; then',
  '  case "$_hm_mgr_exe" in */brew) [ -x "$_hm_mgr_exe" ] && _hm_br_exe="$_hm_mgr_exe" ;; esac',
  'fi',
  'if [ -n "$_hm_br_exe" ]; then',
  '  if is_windows_backed_path "$_hm_br_exe"; then _hm_reject_win_path "brew binary" "$_hm_br_exe"; fi',
  '  _hm_br_pfx=$(HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_ENV_HINTS=1 HOMEBREW_NO_INSTALL_CLEANUP=1 "$_hm_br_exe" --prefix 2>/dev/null) || _hm_reject_win_path "brew --prefix" "(unreadable)"',
  '  [ -n "$_hm_br_pfx" ] || _hm_reject_win_path "brew --prefix" "(empty)"',
  '  for _hm_br_sub in "$_hm_br_pfx" "$_hm_br_pfx/bin" "$_hm_br_pfx/opt" "$_hm_br_pfx/var" "$_hm_br_pfx/etc" "$_hm_br_pfx/share" "$_hm_br_pfx/Library"; do',
  '    _hm_check_both_paths "brew prefix" "$_hm_br_sub" "$HOME"',
  '  done',
  '  for _hm_br_flag in --cellar --repository --cache; do',
  '    _hm_br_val=$(HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_ENV_HINTS=1 HOMEBREW_NO_INSTALL_CLEANUP=1 "$_hm_br_exe" "$_hm_br_flag" 2>/dev/null) || _hm_reject_win_path "brew $_hm_br_flag" "(unreadable)"',
  '    [ -n "$_hm_br_val" ] || _hm_reject_win_path "brew $_hm_br_flag" "(empty)"',
  '    _hm_check_no_descendant_mounts "brew $_hm_br_flag" "$_hm_br_val" "$HOME"',
  '    if [ "$_hm_br_flag" = "--cache" ]; then _hm_check_no_descendant_mounts "brew logs" "${_hm_br_val%/}/Logs" "$HOME"; fi',
  '  done',
  'fi',
];

const NATIVE_INSTALLER_GUARD_LINES = [
  '_hm_xdg_state="${XDG_STATE_HOME:-$HOME/.local/state}"',
  'for _hm_nat_dir in "${TMPDIR:-/tmp}" "$HOME/.local" "$HOME/.local/bin" "$HOME/.local/share" "$_hm_xdg_data" "$_hm_xdg_cache" "$_hm_xdg_state" "$HOME/.local/share/claude" "$HOME/.local/share/claude/versions" "$_hm_xdg_data/claude" "$_hm_xdg_data/claude/versions" "$_hm_xdg_cache/claude" "$HOME/.cache/claude" "$_hm_xdg_state/claude" "$HOME/.opencode" "$HOME/.opencode/bin" "$_hm_xdg_data/opencode" "$_hm_xdg_cache/opencode" "$HOME/.hermes" "$HOME/.local/share/hermes" "$_hm_xdg_data/hermes" "$HOME/.local/share/cursor-agent" "$_hm_xdg_data/cursor-agent" "$HOME/.factory" "$HOME/.antigravity" "$_hm_xdg_data/antigravity" "$HOME/.herdr" "$_hm_xdg_data/goose"; do',
  '  [ -n "$_hm_nat_dir" ] && _hm_check_both_paths "native installer dir" "$_hm_nat_dir" "$HOME"',
  'done',
  'for _hm_nat_tree in "$HOME/.local/bin" "$HOME/.local/share/claude" "$_hm_xdg_data/claude" "$_hm_xdg_cache/claude" "$HOME/.cache/claude" "$_hm_xdg_state/claude" "$HOME/.opencode" "$_hm_xdg_data/opencode" "$_hm_xdg_cache/opencode" "$HOME/.hermes" "$HOME/.local/share/hermes" "$_hm_xdg_data/hermes" "$HOME/.local/share/cursor-agent" "$_hm_xdg_data/cursor-agent" "$HOME/.factory" "$HOME/.antigravity" "$_hm_xdg_data/antigravity" "$HOME/.herdr" "$_hm_xdg_data/goose"; do',
  '  if [ -e "$_hm_nat_tree" ] || [ -L "$_hm_nat_tree" ]; then _hm_check_no_descendant_mounts "native installer dir" "$_hm_nat_tree" "$HOME"; fi',
  'done',
  'for _hm_nat_prof in "$HOME/.bashrc" "$HOME/.bash_profile" "$HOME/.profile" "$HOME/.zshrc" "$_hm_xdg_cfg/fish/config.fish"; do',
  '  if [ -e "$_hm_nat_prof" ] || [ -L "$_hm_nat_prof" ]; then _hm_check_both_paths "shell profile" "$_hm_nat_prof" "$HOME"; fi',
  'done',
];

/** Combined package-manager destination guard for explicit checkAllManagers runs inside WSL. */
export const WSL_BRIDGE_INSTALL_MANAGERS_GUARD = [
  ...NPM_UNPINNED_GUARD_LINES,
  ...PNPM_GUARD_LINES,
  ...UV_GUARD_LINES,
  ...BUN_GUARD_LINES,
  ...GO_GUARD_LINES,
].join('\n');

/**
 * Tokenize a shell command string (or return explicit argv directly when provided).
 * @param {string} cmdStr
 * @param {string[] | null | undefined} [explicitArgs]
 * @returns {string[]}
 */
function tokenizeCommandArgs(cmdStr, explicitArgs = null) {
  if (Array.isArray(explicitArgs) && explicitArgs.length > 0) {
    return explicitArgs.map((t) => String(t));
  }
  /** @type {string[]} */
  const tokens = [];
  const tokRe = /'((?:[^']|'\\'')*)'|"([^"]*)"|(\S+)/g;
  let m;
  while ((m = tokRe.exec(cmdStr)) !== null) {
    const raw = m[1] !== undefined ? m[1].replace(/'\\''/g, "'") : m[2] !== undefined ? m[2] : m[3];
    if (raw) tokens.push(raw);
  }
  return tokens;
}

/**
 * Extract the value for a long option (`--opt val` or `--opt=val`) from parsed tokens.
 * @param {string[]} tokens
 * @param {string} optName
 * @returns {string | null}
 */
function extractOptionValue(tokens, optName) {
  const eqPrefix = `${optName}=`;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === '--') break;
    if (t === optName && i + 1 < tokens.length) return String(tokens[i + 1]).trim() || null;
    if (t.startsWith(eqPrefix)) return t.slice(eqPrefix.length).trim() || null;
  }
  return null;
}

/**
 * Extract relative global `node_modules` package and scope directories from parsed npm tokens
 * (e.g., `@openai/codex@latest` -> `['@openai', '@openai/codex']`) so scoped bind mounts are checked.
 * @param {string[]} tokens
 * @returns {string[]}
 */
function extractNpmPackageTargets(tokens) {
  const subIdx = tokens.findIndex((t) => /^(?:install|i|add|update|up)$/.test(t));
  if (subIdx < 0) return [];
  const valueFlags = new Set(['--prefix', '-C', '--cache', '--registry', '--loglevel', '--userconfig', '--globalconfig', '--tag', '--os', '--cpu']);
  /** @type {string[]} */
  const rels = [];
  for (let i = subIdx + 1; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === '--') continue;
    if (valueFlags.has(t)) { i += 1; continue; }
    if (t.startsWith('-')) continue;
    const base = t.startsWith('@')
      ? t.replace(/^(@[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)(?:@.*)?$/, '$1')
      : t.replace(/^([A-Za-z0-9._-]+)(?:@.*)?$/, '$1');
    if (!/^(?:@[A-Za-z0-9._-]+\/)?[A-Za-z0-9._-]+$/.test(base) || base.includes('..')) continue;
    if (base.startsWith('@')) {
      const scope = base.split('/')[0];
      if (!rels.includes(scope)) rels.push(scope);
    }
    if (!rels.includes(base)) rels.push(base);
  }
  return rels;
}

/**
 * Extract the leading executable token from a WSL package command (skipping leading `VAR=val` assignments).
 * @param {string} cmdStr
 * @returns {string | null}
 */
function extractLeadingExecutable(cmdStr) {
  let rest = cmdStr.trim();
  while (rest) {
    const envAssign = rest.match(/^[A-Za-z_][A-Za-z0-9_]*=(?:'(?:[^']|'\\'')*'|"[^"]*"|\S+)\s+/);
    if (!envAssign) break;
    rest = rest.slice(envAssign[0].length).trimStart();
  }
  const m = rest.match(/^(?:'((?:[^']|'\\'')*)'|"([^"]+)"|(\S+))/);
  if (!m) return null;
  const raw = (m[1] ? m[1].replace(/'\\''/g, "'") : m[2] || m[3] || '').trim();
  if (!raw || /[\r\n\0]/.test(raw)) return null;
  return raw;
}

/**
 * Build the WSL package install/update prelude. Verifies the owning executable for every
 * command plus npm/pnpm/uv/bun/go/pipx/volta effective destinations, failing closed if any
 * path resolves onto a Windows-backed mount.
 *
 * @param {string} nativePathPrelude
 * @param {string | null | undefined} cmdStr
 * @param {{ owner?: string | null, activePath?: string | null, nativePackageManager?: string | null, checkAllManagers?: boolean, args?: string[] | null, cwd?: string | null }} [opts]
 * @returns {string}
 */
export function buildWslPackageInstallPreludeWithBase(nativePathPrelude, cmdStr, opts = {}) {
  const s = typeof cmdStr === 'string' ? cmdStr.trim() : '';
  const tokens = tokenizeCommandArgs(s, opts?.args);
  const checkAll = Boolean(opts?.checkAllManagers);
  const effectiveCwd = typeof opts?.cwd === 'string' && opts.cwd.trim() ? opts.cwd.trim() : null;
  const activePath = typeof opts?.activePath === 'string' && opts.activePath.trim() ? opts.activePath.trim() : null;
  const isNpmCmd = checkAll || opts?.owner === 'npm' || /\b(?:npm|npx)['"]?\s+/.test(s);
  const isPnpmCmd = checkAll || opts?.owner === 'pnpm' || /\bpnpm['"]?\s+(?:add|install)\b/.test(s);
  const isUvCmd = checkAll || opts?.owner === 'uv' || /\buv['"]?\s+tool\b/.test(s);
  const isBunCmd = checkAll || opts?.owner === 'bun' || /\bbun['"]?\s+(?:add|install)\b/.test(s);
  const isGoCmd = checkAll || opts?.owner === 'go' || /\bgo['"]?\s+install\b/.test(s);
  const isCargoCmd = checkAll || opts?.owner === 'cargo' || /\bcargo['"]?\s+install\b/.test(s);
  const isPipxCmd = opts?.owner === 'pipx' || /\bpipx['"]?\s+(?:install|upgrade|reinstall)\b/.test(s);
  const isBrewCmd = opts?.owner === 'homebrew' || opts?.owner === 'brew' || /\bbrew['"]?\s+(?:install|upgrade|reinstall)\b/.test(s);
  const isNativeCmd = opts?.owner === 'native' || /\b(?:curl|wget)\b[^|]*\|\s*(?:ba)?sh\b/.test(s);
  const inferredSysPkg =
    (typeof opts?.nativePackageManager === 'string' && opts.nativePackageManager.trim().toLowerCase()) ||
    (/\b(?:apt-get|apt)['"]?\s+/.test(s)
      ? 'apt'
      : /\bdnf['"]?\s+/.test(s)
        ? 'dnf'
        : /\byum['"]?\s+/.test(s)
          ? 'yum'
          : /\bpacman['"]?\s+/.test(s)
            ? 'pacman'
            : /\bzypper['"]?\s+/.test(s)
              ? 'zypper'
              : /\bapk['"]?\s+/.test(s)
                ? 'apk'
                : '');
  const leadingExe = extractLeadingExecutable(s);
  if (!isNpmCmd && !isPnpmCmd && !isUvCmd && !isBunCmd && !isGoCmd && !isCargoCmd && !isPipxCmd && !isBrewCmd && !isNativeCmd && !inferredSysPkg && !leadingExe && !activePath && !effectiveCwd) return nativePathPrelude;

  /** @type {string[]} */
  const probeLines = [];

  if (effectiveCwd) {
    if (/[\r\n\0]/.test(effectiveCwd)) {
      probeLines.push('_hm_reject_win_path "Installer cwd" "(invalid)"');
    } else {
      const qCwd = `'${effectiveCwd.replace(/'/g, `'\\''`)}'`;
      probeLines.push(
        `_hm_inst_cwd=${qCwd}`,
        '_hm_check_both_paths "Installer cwd" "$_hm_inst_cwd" "$HOME"',
        'if [ -e "${_hm_inst_cwd%/}/node_modules" ] || [ -L "${_hm_inst_cwd%/}/node_modules" ]; then _hm_check_no_descendant_mounts "Installer cwd node_modules" "${_hm_inst_cwd%/}/node_modules" "$HOME"; fi',
        'cd "$_hm_inst_cwd" 2>/dev/null || _hm_reject_win_path "Installer cwd (inaccessible)" "$_hm_inst_cwd"'
      );
    }
  }

  if (leadingExe || activePath || inferredSysPkg) {
    probeLines.push(WSL_PROBE_EXEC_GUARD_FUNCS);
  }
  if (leadingExe) {
    const quotedExe = `'${leadingExe.replace(/'/g, `'\\''`)}'`;
    probeLines.push(
      `_hm_mgr_exe=${quotedExe}`,
      'case "$_hm_mgr_exe" in',
      '  /*)',
      '    _hm_check_both_paths "Package executable" "$_hm_mgr_exe" "$HOME"',
      '    if [ -e "$_hm_mgr_exe" ] || [ -L "$_hm_mgr_exe" ]; then is_safe_probe_exec "$_hm_mgr_exe" || _hm_reject_win_path "Unsafe package executable" "$_hm_mgr_exe"; fi',
      '    ;;',
      '  *)',
      '    if _hm_mgr_res=$(command -v -- "$_hm_mgr_exe" 2>/dev/null) && [ -n "$_hm_mgr_res" ]; then',
      '      _hm_check_both_paths "Package executable" "$_hm_mgr_res" "$HOME"',
      '      is_safe_probe_exec "$_hm_mgr_res" || _hm_reject_win_path "Unsafe package executable" "$_hm_mgr_res"',
      '    fi',
      '    ;;',
      'esac'
    );
  }
  if (activePath && !/[\r\n\0]/.test(activePath)) {
    const qAct = `'${activePath.replace(/'/g, `'\\''`)}'`;
    probeLines.push(
      `_hm_act_exe=${qAct}`,
      '_hm_check_both_paths "Active harness executable" "$_hm_act_exe" "$HOME"',
      'if [ -e "$_hm_act_exe" ] || [ -L "$_hm_act_exe" ]; then is_safe_probe_exec "$_hm_act_exe" || _hm_reject_win_path "Unsafe harness executable" "$_hm_act_exe"; fi'
    );
  }
  if (inferredSysPkg) {
    probeLines.push(...buildNativeLinuxPkgGuardLines(inferredSysPkg));
  }
  if (isPipxCmd) probeLines.push(...PIPX_GUARD_LINES);
  if (isBrewCmd) probeLines.push(...BREW_GUARD_LINES);
  if (isNativeCmd) probeLines.push(...NATIVE_INSTALLER_GUARD_LINES);
  if (isCargoCmd) {
    probeLines.push(...CARGO_GUARD_LINES);
    const cliCargoRoot = extractOptionValue(tokens, '--root') || '';
    if (cliCargoRoot && !/[\r\n\0]/.test(cliCargoRoot)) {
      const qRoot = `'${cliCargoRoot.replace(/'/g, `'\\''`)}'`;
      const qBin = `'${`${cliCargoRoot.replace(/\/+$/, '')}/bin`.replace(/'/g, `'\\''`)}'`;
      probeLines.push(`_hm_check_both_paths "cargo --root" ${qRoot} "$HOME"`, `_hm_check_both_paths "cargo --root bin" ${qBin} "$HOME"`);
    }
  }
  if (opts?.owner === 'volta' || /\bvolta['"]?\s+install\b/.test(s)) {
    probeLines.push('_hm_check_both_paths "volta dir" "${VOLTA_HOME:-$HOME/.volta}" "$HOME"');
  }

  if (isNpmCmd) {
    const pinnedPrefix = extractOptionValue(tokens, '--prefix');
    const quotedPinnedBin =
      pinnedPrefix && !/[\r\n\0]/.test(pinnedPrefix)
        ? `'${`${pinnedPrefix}/bin`.replace(/'/g, `'\\''`)}'`
        : '';
    if (quotedPinnedBin) {
      const quotedPinnedPrefix = `'${/** @type {string} */ (pinnedPrefix).replace(/'/g, `'\\''`)}'`;
      probeLines.push(
        ...NPM_RC_PRECHECK_FUNCS,
        `_hm_npm_bin=${quotedPinnedBin}`,
        `_hm_npm_pinned_pfx=${quotedPinnedPrefix}`,
        'if [ ! -x "$_hm_npm_bin/node" ] || [ ! -x "$_hm_npm_bin/npm" ]; then _hm_reject_win_path "Owning npm binary" "$_hm_npm_bin"; fi',
        'if is_windows_backed_path "$_hm_npm_bin" || is_windows_backed_path "$_hm_npm_bin/node" || is_windows_backed_path "$_hm_npm_bin/npm"; then _hm_reject_win_path "Owning npm binary" "$_hm_npm_bin"; fi',
        '_hm_check_all_npmrc "$_hm_npm_pinned_pfx"',
        'for _hm_npm_sub in "$_hm_npm_pinned_pfx" "$_hm_npm_pinned_pfx/lib" "$_hm_npm_pinned_pfx/lib/node_modules" "$_hm_npm_pinned_pfx/bin"; do',
        '  _hm_check_both_paths "npm global dest" "$_hm_npm_sub" "$HOME"',
        'done',
        'for _hm_npm_key in cache prefix; do',
        '  _hm_npm_val=$(PATH="$_hm_npm_bin:$PATH" npm_config_logs_max=0 npm_config_loglevel=silent npm_config_update_notifier=false "$_hm_npm_bin/node" "$_hm_npm_bin/npm" config get "$_hm_npm_key" 2>/dev/null) || _hm_reject_win_path "npm $_hm_npm_key" "(unreadable)"',
        '  [ -n "$_hm_npm_val" ] && [ "$_hm_npm_val" != "undefined" ] || _hm_reject_win_path "npm $_hm_npm_key" "(empty)"',
        '  if [ "$_hm_npm_key" = "cache" ]; then _hm_check_npm_cache_tree "$_hm_npm_val"; else _hm_check_both_paths "npm $_hm_npm_key" "$_hm_npm_val" "$HOME"; fi',
        'done',
        '_hm_npm_logs=$(PATH="$_hm_npm_bin:$PATH" npm_config_logs_max=0 npm_config_loglevel=silent npm_config_update_notifier=false "$_hm_npm_bin/node" "$_hm_npm_bin/npm" config get logs-dir 2>/dev/null) || _hm_reject_win_path "npm logs-dir" "(unreadable)"',
        'if [ -n "$_hm_npm_logs" ] && [ "$_hm_npm_logs" != "undefined" ] && [ "$_hm_npm_logs" != "null" ]; then',
        '  _hm_check_no_descendant_mounts "npm logs-dir" "$_hm_npm_logs" "$HOME"',
        'fi',
        '_hm_npm_root=$(PATH="$_hm_npm_bin:$PATH" npm_config_logs_max=0 npm_config_loglevel=silent npm_config_update_notifier=false "$_hm_npm_bin/node" "$_hm_npm_bin/npm" root -g --prefix "$_hm_npm_pinned_pfx" 2>/dev/null) || _hm_reject_win_path "npm root -g" "(unreadable)"',
        '[ -n "$_hm_npm_root" ] || _hm_reject_win_path "npm root -g" "(empty)"',
        '_hm_check_both_paths "npm root -g" "$_hm_npm_root" "$HOME"'
      );
    } else {
      probeLines.push(...NPM_UNPINNED_GUARD_LINES);
    }
    const npmPkgRels = extractNpmPackageTargets(tokens);
    if (npmPkgRels.length > 0) {
      probeLines.push('if [ -n "${_hm_npm_root:-}" ]; then');
      for (const rel of npmPkgRels) {
        const qRel = `'${rel.replace(/'/g, `'\\''`)}'`;
        probeLines.push(`  _hm_check_no_descendant_mounts "npm package dest" "\${_hm_npm_root%/}/"${qRel} "$HOME"`);
      }
      probeLines.push('fi');
    }
  }

  if (isPnpmCmd) probeLines.push(...PNPM_GUARD_LINES);
  if (isUvCmd) probeLines.push(...UV_GUARD_LINES);
  if (isBunCmd) probeLines.push(...BUN_GUARD_LINES);
  if (isGoCmd) probeLines.push(...GO_GUARD_LINES);

  return [nativePathPrelude, ...probeLines].join('\n');
}

/**
 * Execute a read-only WSL install-guard bash prelude with bounded capture, timeout,
 * and abort teardown (without routing `'bash'` through shared `captureSubprocess`).
 *
 * @param {string} prelude
 * @param {{ env?: Record<string, string | undefined>, signal?: AbortSignal | null, timeoutMs?: number }} [opts]
 * @returns {Promise<{ code: number | null, stdout: string, stderr: string, error?: string, aborted?: boolean }>}
 * @feature subprocess
 * @boundary Executes a read-only WSL package destination guard bash prelude with shell: false, timeout, and abort teardown.
 */
export function runWslGuardBash(prelude, opts = {}) {
  const signal = opts?.signal || null;
  const timeoutMs =
    typeof opts?.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : 10_000;
  if (signal?.aborted) {
    return Promise.resolve({ code: -1, stdout: '', stderr: '', error: 'aborted', aborted: true });
  }
  return new Promise((resolve) => {
    let settled = false;
    let errText = '';
    /** @type {ReturnType<typeof setTimeout> | null} */
    let timer = null;
    /** @type {ReturnType<typeof spawn> | null} */
    let child = null;

    /** @param {number | null} code @param {string | undefined} error @param {boolean} aborted */
    const finish = (code, error, aborted) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve({ code, stdout: '', stderr: errText, ...(error ? { error } : {}), ...(aborted ? { aborted: true } : {}) });
    };
    const onAbort = () => {
      if (child) terminateChildProcess(child);
      finish(-1, 'aborted', true);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    timer = setTimeout(() => {
      if (child) terminateChildProcess(child);
      finish(-1, 'timeout', false);
    }, timeoutMs);
    timer.unref?.();

    try {
      child = spawn('bash', ['--noprofile', '--norc', '-c', prelude], {
        windowsHide: true,
        shell: false,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'ignore', 'pipe'],
        env: opts?.env || process.env,
      });
      child.once('error', (err) => finish(-1, err?.message || 'spawn error', Boolean(signal?.aborted)));
      child.stderr?.on('error', () => {});
      if (settled || signal?.aborted) {
        terminateChildProcess(child);
        finish(-1, 'aborted', true);
        return;
      }
      child.stderr?.on('data', (chunk) => {
        if (errText.length < 65_536) {
          errText += (Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)).slice(0, 65_536 - errText.length);
        }
      });
      child.once('close', (code) => finish(Number.isInteger(code) ? code : -1, undefined, Boolean(signal?.aborted)));
    } catch (err) {
      finish(-1, err instanceof Error ? err.message : String(err), Boolean(signal?.aborted));
    }
  });
}
