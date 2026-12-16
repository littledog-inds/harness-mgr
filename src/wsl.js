import crypto from 'node:crypto';
import path from 'node:path';
import { execCapture, parseVersionString } from './scanner.js';
import { HARNESS_CATALOG, getEffectiveCatalog } from './catalog.js';
import { getActiveRegistry } from './registry.js';
import { compareSemver } from './versions.js';
import { parseWslCache } from './wsl-cache.js';
import { buildWslUpdate, classifyWslInstall } from './wsl-update.js';
import { WSL_MOUNT_GUARD_FUNCS, WSL_PROBE_EXEC_GUARD_FUNCS } from './wsl-mount-guard.js';
import { getLocalCacheWipeGeneration, isOfflineMode } from './net.js';
import { IS_WIN, getCacheDir } from './platform.js';
import { resolveWslExePath as resolveTrustedWslExe } from './probe-security.js';
export { resolveTrustedWslExe };
import { hasCacheWipeOccurred, readCacheWipeMarker, readRegularFileNoFollowSafe, withCacheWipeLock, writeFileAtomic } from './fs-safe.js';

const CACHE_DIR = getCacheDir();
const WSL_CACHE_FILE = path.join(CACHE_DIR, 'wsl-cache.json');

const SECTION_HARNESSES = '__HM_SECTION:HARNESSES__';
const SECTION_LSPS = '__HM_SECTION:LSPS__';
const SECTION_OPENCODE_LSP = '__HM_SECTION:OPENCODE_LSP__';
const SECTION_END = '__HM_SECTION:END__';

const SAFE_BIN_RE = /^[A-Za-z0-9._-]+$/;
const WIN_MNT_PATH_RE = /^\/mnt\/[a-z](?:\/|$)/i;

// Supplemental common Linux LSP binaries probed in WSL alongside the active registry's `lsps` catalog.
// Registry entries always take precedence on ID/name/language so WSL LSPs match `scanLsps()` exactly.
const EXTRA_WSL_LSPS = [
  { id: 'lsp-lua', name: 'Lua Language Server', checkCmd: 'lua-language-server', language: 'Lua' },
  { id: 'lsp-marksman', name: 'Marksman (Markdown LSP)', checkCmd: 'marksman', language: 'Markdown' },
  { id: 'lsp-zls', name: 'ZLS (Zig LSP)', checkCmd: 'zls', language: 'Zig' },
  { id: 'lsp-jdtls', name: 'Eclipse JDT.LS', checkCmd: 'jdtls', language: 'Java' },
  { id: 'lsp-omnisharp', name: 'OmniSharp', checkCmd: 'omnisharp', language: 'C#' },
  { id: 'lsp-csharp-ls', name: 'csharp-ls', checkCmd: 'csharp-ls', language: 'C#' },
  { id: 'lsp-intelephense', name: 'Intelephense', checkCmd: 'intelephense', language: 'PHP' },
  { id: 'lsp-solargraph', name: 'Solargraph', checkCmd: 'solargraph', language: 'Ruby' },
  { id: 'lsp-elixir-ls', name: 'ElixirLS', checkCmd: 'elixir-ls', language: 'Elixir' },
  { id: 'lsp-terraform', name: 'Terraform LS', checkCmd: 'terraform-ls', language: 'Terraform' },
];

// Common OpenCode `opencode.json` built-in LSP server keys mapped to canonical catalog IDs.
const OPENCODE_KEY_ALIASES = new Map([
  ['typescript', 'lsp-typescript'],
  ['ts', 'lsp-typescript'],
  ['javascript', 'lsp-typescript'],
  ['basedpyright', 'lsp-basedpyright'],
  ['pyright', 'lsp-pyright'],
  ['ruff', 'lsp-ruff'],
  ['rust', 'lsp-rust-analyzer'],
  ['rust-analyzer', 'lsp-rust-analyzer'],
  ['go', 'lsp-gopls'],
  ['gopls', 'lsp-gopls'],
  ['json', 'lsp-vscode-web'],
  ['vscode-web', 'lsp-vscode-web'],
  ['yaml', 'lsp-yaml'],
  ['yaml-ls', 'lsp-yaml'],
  ['bash', 'lsp-bash'],
  ['shell', 'lsp-bash'],
  ['clangd', 'lsp-clangd'],
  ['c', 'lsp-clangd'],
  ['cpp', 'lsp-clangd'],
  ['taplo', 'lsp-taplo'],
  ['toml', 'lsp-taplo'],
  ['tailwind', 'lsp-tailwindcss'],
  ['tailwindcss', 'lsp-tailwindcss'],
  ['lua', 'lsp-lua'],
  ['lua-ls', 'lsp-lua'],
  ['lua_ls', 'lsp-lua'],
  ['marksman', 'lsp-marksman'],
  ['markdown', 'lsp-marksman'],
  ['zig', 'lsp-zls'],
  ['zls', 'lsp-zls'],
  ['java', 'lsp-jdtls'],
  ['jdtls', 'lsp-jdtls'],
  ['omnisharp', 'lsp-omnisharp'],
  ['csharp', 'lsp-csharp-ls'],
  ['csharp-ls', 'lsp-csharp-ls'],
  ['php', 'lsp-intelephense'],
  ['intelephense', 'lsp-intelephense'],
  ['ruby', 'lsp-solargraph'],
  ['solargraph', 'lsp-solargraph'],
  ['elixir', 'lsp-elixir-ls'],
  ['elixir-ls', 'lsp-elixir-ls'],
  ['terraform', 'lsp-terraform'],
  ['terraform-ls', 'lsp-terraform'],
]);

const PYTHON_OPENCODE_LSP_SNIPPET = String.raw`import json, re, sys
try:
    with open(sys.argv[1], "r", encoding="utf-8", errors="ignore") as f:
        raw = f.read(524288)
    raw = raw.lstrip("\ufeff")
    clean = re.sub(r'"(?:\\.|[^"\\])*"|/\*[\s\S]*?\*/|//[^\n]*', lambda m: m.group(0) if m.group(0).startswith('"') else "", raw)
    clean = re.sub(r'"(?:\\.|[^"\\])*"|,\s*([}\]])', lambda m: m.group(0) if m.group(0).startswith('"') else m.group(1), clean)
    obj = json.loads(clean)
    lsp = obj.get("lsp") if isinstance(obj, dict) else None
    if isinstance(lsp, dict):
        for k, v in lsp.items():
            key = re.sub(r"[\x00-\x1f\x7f|]", "", str(k)).strip()[:80]
            if not key:
                continue
            if v is False:
                sys.stdout.write(key + "\x1f1\x1f\x1f0\n")
                continue
            if not isinstance(v, dict):
                continue
            dis = "1" if v.get("disabled") is True else "0"
            raw_cmd = v.get("command")
            cand = raw_cmd[0] if isinstance(raw_cmd, list) and raw_cmd and isinstance(raw_cmd[0], str) else (raw_cmd if isinstance(raw_cmd, str) else "")
            cand = cand.strip()
            has_cmd = "1" if cand else "0"
            if not cand or len(cand) > 240 or cand.startswith("-") or "://" in cand or re.search(r"[\s=\x00-\x1f\x7f|]", cand):
                cand = ""
            sys.stdout.write(key + "\x1f" + dis + "\x1f" + cand + "\x1f" + has_cmd + "\n")
except Exception:
    pass`;

const NODE_OPENCODE_LSP_SNIPPET = String.raw`const fs = require("fs");
try {
  const fd = fs.openSync(process.argv[2], "r");
  const buf = Buffer.alloc(524288);
  const n = fs.readSync(fd, buf, 0, buf.length, 0);
  fs.closeSync(fd);
  const raw = buf.subarray(0, n).toString("utf8").replace(/^\uFEFF/, "");
  const clean = raw
    .replace(/"(?:\\.|[^"\\])*"|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (m) => (m[0] === '"' ? m : ""))
    .replace(/"(?:\\.|[^"\\])*"|,\s*([}\]])/g, (m, g1) => (m[0] === '"' ? m : g1));
  const obj = JSON.parse(clean);
  const lsp = obj && typeof obj === "object" && !Array.isArray(obj) ? obj.lsp : null;
  if (lsp && typeof lsp === "object" && !Array.isArray(lsp)) {
    for (const [k, v] of Object.entries(lsp)) {
      const key = String(k).replace(/[\x00-\x1f\x7f|]/g, "").trim().slice(0, 80);
      if (!key) continue;
      if (v === false) {
        process.stdout.write(key + "\x1f1\x1f\x1f0\n");
        continue;
      }
      if (!v || typeof v !== "object" || Array.isArray(v)) continue;
      const dis = v.disabled === true ? "1" : "0";
      const rc = v.command;
      let cand = Array.isArray(rc) && typeof rc[0] === "string" ? rc[0] : (typeof rc === "string" ? rc : "");
      cand = cand.trim();
      const hasCmd = cand ? "1" : "0";
      if (!cand || cand.length > 240 || cand.startsWith("-") || cand.includes("://") || /[\s=\x00-\x1f\x7f|]/.test(cand)) {
        cand = "";
      }
      process.stdout.write(key + "\x1f" + dis + "\x1f" + cand + "\x1f" + hasCmd + "\n");
    }
  }
} catch {}`;

function resolveCacheFile(cacheFileOrOpts) {
  if (typeof cacheFileOrOpts === 'string' && cacheFileOrOpts.trim()) return cacheFileOrOpts;
  if (cacheFileOrOpts && typeof cacheFileOrOpts === 'object' && typeof cacheFileOrOpts.cacheFile === 'string') {
    return cacheFileOrOpts.cacheFile;
  }
  return WSL_CACHE_FILE;
}

function sanitizeSafeCommand(raw) {
  if (typeof raw !== 'string') return null;
  const cand = raw.trim();
  if (
    !cand ||
    cand.length > 240 ||
    cand.startsWith('-') ||
    cand.includes('://') ||
    /[\s=\x00-\x1f\x7f|]/.test(cand)
  ) {
    return null;
  }
  return cand;
}

function sanitizeServerKey(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\x00-\x1f\x7f|]/g, '').trim().slice(0, 80);
}

function posixBasename(p) {
  if (!p || typeof p !== 'string') return '';
  const trimmed = p.replace(/\/+$/, '');
  const idx = trimmed.lastIndexOf('/');
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

function isWorkspaceRelativeWslPath(cmd) {
  if (cmd.startsWith('/') || cmd.startsWith('~/') || /^[A-Za-z]:[\\/]/.test(cmd)) return false;
  return cmd.includes('/') || cmd.includes('\\');
}

/**
 * Return the merged LSP catalog probed inside WSL: active registry `lsps` first
 * (preserving exact IDs/names/languages from `scanLsps()`), plus common Linux LSPs.
 */
function getWslLspCatalog(registry = null) {
  const reg = registry || getActiveRegistry();
  const seenCmds = new Set();
  const seenIds = new Set();
  const catalog = [];

  const addSpec = (spec) => {
    if (!spec || typeof spec !== 'object') return;
    const checkCmd = typeof spec.checkCmd === 'string' ? spec.checkCmd.trim() : '';
    if (!checkCmd || !SAFE_BIN_RE.test(checkCmd)) return;
    const cmdKey = checkCmd.toLowerCase();
    const id = typeof spec.id === 'string' && spec.id.trim() ? spec.id.trim() : `lsp-${cmdKey}`;
    if (seenCmds.has(cmdKey) || seenIds.has(id.toLowerCase())) return;
    seenCmds.add(cmdKey);
    seenIds.add(id.toLowerCase());
    catalog.push({
      id,
      name: spec.name || checkCmd,
      checkCmd,
      language: spec.language || spec.category || 'LSP',
    });
  };

  for (const spec of reg?.lsps || []) addSpec(spec);
  for (const spec of EXTRA_WSL_LSPS) addSpec(spec);
  return catalog;
}

/**
 * Safely parse raw JSON/JSONC text from OpenCode `opencode.json` and extract ONLY
 * sanitized LSP server names, disabled flags, and safe executable names (never `env` or tokens).
 */
export function parseWslOpenCodeLspConfig(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) return [];
  try {
    const clean = rawText
      .replace(/^\uFEFF/, '')
      .replace(/"(?:\\.|[^"\\])*"|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (m) => (m[0] === '"' ? m : ''))
      .replace(/"(?:\\.|[^"\\])*"|,\s*([}\]])/g, (m, g1) => (m[0] === '"' ? m : g1));
    const obj = JSON.parse(clean);
    const lsp = obj && typeof obj === 'object' && !Array.isArray(obj) ? obj.lsp : null;
    if (!lsp || typeof lsp !== 'object' || Array.isArray(lsp)) return [];

    const out = [];
    for (const [rawKey, cfg] of Object.entries(lsp)) {
      const key = sanitizeServerKey(rawKey);
      if (!key) continue;
      if (cfg === false) {
        out.push({ key, disabled: true, command: null });
        continue;
      }
      if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) continue;
      const disabled = cfg.disabled === true;
      const rawCmd = Array.isArray(cfg.command)
        ? typeof cfg.command[0] === 'string'
          ? cfg.command[0]
          : ''
        : typeof cfg.command === 'string'
          ? cfg.command
          : '';
      out.push({
        key,
        disabled,
        command: sanitizeSafeCommand(rawCmd),
      });
    }
    return out;
  } catch {
    return [];
  }
}

export function loadWslCache(cacheFileOrOpts) {
  const read = readRegularFileNoFollowSafe(resolveCacheFile(cacheFileOrOpts), { maxBytes: Infinity });
  return read.status === 'ok' ? parseWslCache(read.raw, getEffectiveCatalog()) : {};
}

/**
 * @feature config-writes
 * @boundary Atomically writes the WSL distro inventory cache file.
 */
export function saveWslDistroCache(distroName, scanResult, cacheFileOrOpts) {
  if (!distroName || !scanResult?.scanned || scanResult.complete === false) return;
  const targetFile = resolveCacheFile(cacheFileOrOpts);
  const read = readRegularFileNoFollowSafe(targetFile, { maxBytes: Infinity });
  if (read.status !== 'ok' && read.status !== 'missing') return;
  const cache = read.status === 'ok' ? parseWslCache(read.raw, getEffectiveCatalog()) : {};
  cache[distroName] = {
    distro: distroName,
    scanned: true,
    cached: true,
    scannedAt: scanResult.scannedAt || Date.now(),
    harnesses: Array.isArray(scanResult.harnesses) ? scanResult.harnesses : [],
    lsps: Array.isArray(scanResult.lsps) ? scanResult.lsps : [],
    lspsScanned: scanResult.lspsScanned !== false,
  };
  try {
    writeFileAtomic(targetFile, JSON.stringify(cache, null, 2) + '\n', {
      mode: 0o600,
      tmpPrefix: '.wsl-cache',
      expectedHash: read.status === 'ok' ? crypto.createHash('sha256').update(read.bytes).digest('hex') : null,
    });
  } catch {
    // Cache write is best-effort; callers still receive the scan result.
  }
}

export function formatRelativeAge(ts) {
  if (!ts) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d ago`;
}

/**
 * Compute update status for a WSL harness against the host's latest online version metadata.
 */
export function getWslHarnessStatus(wslHarness, hostMatch) {
  if (!hostMatch) return 'unknown';
  if (hostMatch.latestSource?.type === 'none') return 'managed';
  const latest = hostMatch.latestVersion;
  if (!latest) return 'unknown';
  const cmp = compareSemver(wslHarness.installedVersion, latest);
  if (cmp === null) return 'unknown';
  if (cmp < 0) return 'outdated';
  if (cmp === 0) return 'up-to-date';
  return 'ahead';
}

/**
 * List WSL distributions and their state WITHOUT starting stopped distros.
 *
 * @feature wsl-probe
 * @boundary Runs wsl.exe --list --verbose read-only to enumerate WSL distributions and running states without waking stopped WSL2 VMs.
 */
export async function listWslDistros(opts = {}) {
  const signal = opts?.signal || null;
  if (signal?.aborted) return { available: false, aborted: true, error: 'WSL list aborted', distros: [] };
  if (!IS_WIN) return { available: false, error: 'Running natively on Linux/non-Windows', distros: [] };
  const wslExe = resolveTrustedWslExe(opts);
  if (!wslExe) return { available: false, error: 'WSL executable could not be resolved in System32', distros: [] };
  const res = await execCapture(wslExe, ['--list', '--verbose'], {
    timeoutMs: 4000,
    encoding: 'utf16le',
    signal,
  });
  if (signal?.aborted || res.aborted) {
    return { available: false, aborted: true, error: 'WSL list aborted', distros: [] };
  }
  if (res.code !== 0) {
    return { available: false, error: (res.stderr || res.stdout || res.error || 'WSL unavailable').trim(), distros: [] };
  }

  const text = res.stdout.replace(/^\uFEFF/, '').replace(/\0/g, '');
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const distros = [];

  for (const line of lines.slice(1)) {
    const isDefault = line.startsWith('*');
    const cleaned = line.replace(/^\*\s*/, '').trim();
    const parts = cleaned.split(/\s{2,}/);
    if (parts.length >= 3) {
      distros.push({
        name: parts[0].trim(),
        state: parts[1].trim(),
        version: parts[2].trim(),
        isDefault,
      });
    }
  }

  return { available: true, error: null, distros };
}

/**
 * Build the single batched Linux bash probe script for harnesses, cataloged LSP binaries,
 * and secret-safe OpenCode LSP config inspection inside a WSL distro.
 *
 * @feature wsl-probe
 * @boundary Builds a bounded read-only bash inventory script from allowlisted catalog binary names for probing inside a WSL distro.
 */
export function buildWslProbeScript(opts = {}) {
  const harnessCmds = [...new Set(HARNESS_CATALOG.flatMap((h) => h.commands))].filter((cmd) => SAFE_BIN_RE.test(cmd));
  const lspCatalog = getWslLspCatalog(opts.registry);
  const lspBins = [...new Set(lspCatalog.map((l) => l.checkCmd))].filter((cmd) => SAFE_BIN_RE.test(cmd));
  const offline = Boolean(opts.offline);

  return [
    'cd / 2>/dev/null || true',
    WSL_MOUNT_GUARD_FUNCS,
    WSL_PROBE_EXEC_GUARD_FUNCS,
    'orig_path="$PATH"',
    'export PATH="/usr/bin:/bin:/usr/sbin:/sbin"',
    'extra_paths="$HOME/.local/bin:$HOME/.opencode/bin:$HOME/.cargo/bin:$HOME/go/bin:$HOME/.bun/bin:$HOME/.npm-global/bin:$HOME/.volta/bin:$HOME/.local/share/mise/shims:$HOME/.asdf/shims:$HOME/.local/share/fnm/aliases/default/bin:$HOME/.nvm/current/bin:/home/linuxbrew/.linuxbrew/bin:/usr/local/bin:/usr/bin"',
    'if [ -d "$HOME/.nvm/versions/node" ]; then',
    '  nvm_latest=$(ls -1d "$HOME/.nvm/versions/node"/*/bin 2>/dev/null | sort -V | tail -n 1 || true)',
    '  if [ -n "$nvm_latest" ]; then extra_paths="$nvm_latest:$extra_paths"; fi',
    'fi',
    'filter_native_dirs() {',
    '  local d out=""; local -a arr; IFS=: read -ra arr <<< "$1"',
    '  for d in "${arr[@]}"; do',
    '    case "$d" in /*) ;; *) continue ;; esac',
    '    is_windows_backed_path "$d" && continue',
    '    case ":$out:" in *":$d:"*) continue ;; esac',
    '    out="${out:+${out}:}${d}"',
    '  done; printf "%s" "$out"',
    '}',
    'orig_path=$(filter_native_dirs "$orig_path")',
    'extra_paths=$(filter_native_dirs "$extra_paths")',
    'find_native_bin() {',
    '  local name="$1" dirs="$2" d cand; local -a arr; IFS=: read -ra arr <<< "$dirs"',
    '  for d in "${arr[@]}"; do',
    '    [ -n "$d" ] || continue',
    '    cand="${d%/}/$name"',
    '    if [ -f "$cand" ] && [ -x "$cand" ] && ! is_windows_backed_path "$cand"; then printf "%s" "$cand"; return 0; fi',
    '  done; return 1',
    '}',
    'has_prefix_npm() {',
    '  case "$1" in */lib/node_modules/*) ;; *) return 1 ;; esac',
    '  local bin="${1%%/lib/node_modules/*}/bin" exe target',
    '  for exe in "$bin/node" "$bin/npm"; do',
    '    [ -f "$exe" ] && [ -x "$exe" ] || return 1',
    '    is_windows_backed_path "$exe" && return 1',
    '  done',
    '  return 0',
    '}',
    'is_dir_in_orig_path() {',
    '  local target="${1%/}" d',
    '  [ -n "$target" ] || target="/"',
    '  local -a arr',
    '  IFS=: read -ra arr <<< "$orig_path"',
    '  for d in "${arr[@]}"; do',
    '    [ -n "$d" ] || continue',
    '    d="${d%/}"',
    '    [ -n "$d" ] || d="/"',
    '    if [ "$d" = "$target" ]; then return 0; fi',
    '  done',
    '  return 1',
    '}',
    'resolve_lsp_cmd() {',
    '  local cmd="$1" p=""',
    '  case "$cmd" in "~/"*) cmd="$HOME/${cmd:2}" ;; esac',
    '  case "$cmd" in',
    '    /*)',
    '      is_windows_backed_path "$cmd" && return 1',
    '      if [ -f "$cmd" ] && [ -x "$cmd" ]; then',
    '        local dir="${cmd%/*}"',
    '        [ -n "$dir" ] || dir="/"',
    '        if is_dir_in_orig_path "$dir"; then printf "%s\\t1" "$cmd"; else printf "%s\\t0" "$cmd"; fi',
    '        return 0',
    '      fi',
    '      return 1',
    '      ;;',
    '    */*)',
    '      return 1',
    '      ;;',
    '    *)',
    '      if p=$(find_native_bin "$cmd" "$orig_path"); then',
    '        printf "%s\\t1" "$p"',
    '        return 0',
    '      elif p=$(find_native_bin "$cmd" "$extra_paths"); then',
    '        printf "%s\\t0" "$p"',
    '        return 0',
    '      fi',
    '      return 1',
    '      ;;',
    '  esac',
    '}',
    'export PATH="$extra_paths:$orig_path"',
    'export GOTOOLCHAIN=local RUSTUP_AUTO_INSTALL=0 UV_OFFLINE=1 PIP_NO_INDEX=1 COREPACK_ENABLE_DOWNLOAD_PROMPT=0 MISE_AUTO_INSTALL=0 ASDF_AUTO_INSTALL=0',
    `printf "${SECTION_HARNESSES}\\n"`,
    `for cmd in ${harnessCmds.join(' ')}; do`,
    '  p=$(find_native_bin "$cmd" "$orig_path" || find_native_bin "$cmd" "$extra_paths" || true)',
    '  if [ -n "$p" ]; then',
    // Fields 4 and 5 identify the package owner and whether its prefix supplies both npm and Node.
    '    r=$(readlink -f -- "$p" 2>/dev/null || true)',
    '    case "$p$r" in *[[:cntrl:]]*) continue ;; esac',
    '    has_npm=0; if has_prefix_npm "$r"; then has_npm=1; fi',
    '    safe_exec=0; if is_safe_probe_exec "$p"; then safe_exec=1; fi',
    ...(offline
      ? ['    printf "%s\\t%s\\t\\t%s\\t%s\\t%s\\n" "$cmd" "$p" "$r" "$has_npm" "$safe_exec"']
      : [
          '    v=""; if [ "$safe_exec" = "1" ]; then v=$(timeout 3 "$p" --version 2>&1 | head -n 2 | tr "\\r\\n\\t" "   " || true); fi',
          '    printf "%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n" "$cmd" "$p" "$v" "$r" "$has_npm" "$safe_exec"',
        ]),
    '  fi',
    'done',
    `printf "${SECTION_LSPS}\\n"`,
    `for cmd in ${lspBins.join(' ')}; do`,
    '  if p=$(find_native_bin "$cmd" "$orig_path"); then',
    '    printf "%s\\t%s\\t1\\n" "$cmd" "$p"',
    '  elif p=$(find_native_bin "$cmd" "$extra_paths"); then',
    '    printf "%s\\t%s\\t0\\n" "$cmd" "$p"',
    '  fi',
    'done',
    `printf "${SECTION_OPENCODE_LSP}\\n"`,
    'oc_cfg=""',
    'cfg_root="${XDG_CONFIG_HOME:-$HOME/.config}/opencode"',
    'case "$cfg_root" in /*) ;; *) cfg_root="$HOME/.config/opencode" ;; esac',
    'for oc_dir in "$cfg_root" "$HOME/.config/opencode"; do',
    '  [ -n "$oc_dir" ] || continue',
    '  for oc_name in opencode.jsonc opencode.json; do',
    '    if [ -f "$oc_dir/$oc_name" ] && ! is_windows_backed_path "$oc_dir/$oc_name"; then',
    '      oc_cfg="$oc_dir/$oc_name"',
    '      break 2',
    '    fi',
    '  done',
    'done',
    'if [ -n "$oc_cfg" ]; then',
    '  oc_lines=""',
    '  native_py3=$(find_native_bin python3 "$extra_paths:$orig_path" || true)',
    '  native_node=$(find_native_bin node "$extra_paths:$orig_path" || true)',
    '  if [ -n "$native_py3" ] && is_safe_probe_exec "$native_py3"; then',
    '    oc_lines=$(cd / && timeout 3 "$native_py3" -I - "$oc_cfg" 2>/dev/null <<\'__HM_PY__\'',
    PYTHON_OPENCODE_LSP_SNIPPET,
    '__HM_PY__',
    '    )',
    '  elif [ -n "$native_node" ] && is_safe_probe_exec "$native_node"; then',
    '    oc_lines=$(cd / && NODE_PATH= timeout 3 "$native_node" - "$oc_cfg" 2>/dev/null <<\'__HM_NODE__\'',
    NODE_OPENCODE_LSP_SNIPPET,
    '__HM_NODE__',
    '    )',
    '  fi',
    '  if [ -n "$oc_lines" ]; then',
    '    while IFS=$\'\\x1f\' read -r oc_key oc_dis oc_cmd oc_has_cmd; do',
    '      [ -n "$oc_key" ] || continue',
    '      oc_path=""',
    '      oc_onpath=""',
    '      if [ -n "$oc_cmd" ]; then',
    '        resolved=$(resolve_lsp_cmd "$oc_cmd" || true)',
    '        if [ -n "$resolved" ]; then',
    '          IFS=$\'\\t\' read -r oc_path oc_onpath <<< "$resolved"',
    '        fi',
    '      fi',
    '      printf "%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n" "$oc_key" "$oc_dis" "$oc_cmd" "$oc_path" "$oc_onpath" "$oc_has_cmd"',
    '    done <<< "$oc_lines"',
    '  fi',
    'fi',
    `printf '${SECTION_END}\\n'`,
  ].join('\n');
}

function splitProbeSections(rawOutput) {
  const text = String(rawOutput || '').replace(/\0/g, '');
  const lines = text.split(/\r?\n/);
  const hasMarkers = lines.some(
    (l) => l === SECTION_HARNESSES || l === SECTION_LSPS || l === SECTION_OPENCODE_LSP || l === SECTION_END
  );
  const hasEndMarker = lines.some((l) => l === SECTION_END);

  const harnessLines = [];
  const lspLines = [];
  const opencodeLines = [];

  if (!hasMarkers) {
    for (const line of lines) {
      if (line.trim()) harnessLines.push(line);
    }
    return { hasMarkers: false, hasEndMarker: false, harnessLines, lspLines, opencodeLines };
  }

  let section = null;
  for (const line of lines) {
    if (line === SECTION_HARNESSES) {
      section = 'harnesses';
      continue;
    }
    if (line === SECTION_LSPS) {
      section = 'lsps';
      continue;
    }
    if (line === SECTION_OPENCODE_LSP) {
      section = 'opencode';
      continue;
    }
    if (line === SECTION_END) {
      section = null;
      continue;
    }
    if (!line.trim()) continue;
    if (section === 'harnesses') harnessLines.push(line);
    else if (section === 'lsps') lspLines.push(line);
    else if (section === 'opencode') opencodeLines.push(line);
  }

  return { hasMarkers: true, hasEndMarker, harnessLines, lspLines, opencodeLines };
}

function parseLspLinesAndOpenCode(lspLines, opencodeLines, distroName, opts = {}) {
  const lspCatalog = getWslLspCatalog(opts.registry);
  const specByCmd = new Map();
  const specById = new Map();
  for (const spec of lspCatalog) {
    specByCmd.set(spec.checkCmd.toLowerCase(), spec);
    specById.set(spec.id.toLowerCase(), spec);
  }

  const recordById = new Map();
  const claimedCatalogIds = new Set();

  const allocateCustomId = (ocKey) => {
    const base = `lsp-wsl-opencode-${ocKey.toLowerCase()}`;
    if (!recordById.has(base)) return base;
    let n = 2;
    while (recordById.has(`${base}-${n}`)) n += 1;
    return `${base}-${n}`;
  };

  for (const line of lspLines) {
    const [rawBin, rawPath, rawOnPath] = line.split('\t');
    const bin = sanitizeSafeCommand(rawBin);
    const binPath = typeof rawPath === 'string' ? rawPath.trim() : '';
    if (!bin || !binPath || !binPath.startsWith('/') || WIN_MNT_PATH_RE.test(binPath)) continue;

    const spec = specByCmd.get(bin.toLowerCase());
    const id = spec ? spec.id : `lsp-${bin.toLowerCase()}`;
    const onPath = rawOnPath === '1' || rawOnPath === 'true';
    recordById.set(id.toLowerCase(), {
      id,
      name: spec ? spec.name : bin,
      binary: spec ? spec.checkCmd : bin,
      language: spec ? spec.language : 'LSP',
      installed: true,
      path: binPath,
      onPath,
      offPath: !onPath,
      opencodeConfigured: false,
      opencodeDisabled: false,
      distro: distroName,
    });
  }

  const matchCatalogSpec = (ocKey, ocCmd, hasExplicitCommand) => {
    // Only fall back to key-alias matching when no explicit command was specified.
    if (hasExplicitCommand) {
      if (!ocCmd) return null;
      const base = posixBasename(ocCmd).toLowerCase();
      return specByCmd.get(base) || null;
    }
    const keyLower = ocKey.toLowerCase();
    if (specByCmd.has(keyLower)) return specByCmd.get(keyLower);
    if (specById.has(keyLower)) return specById.get(keyLower);
    if (specById.has(`lsp-${keyLower}`)) return specById.get(`lsp-${keyLower}`);
    const aliasId = OPENCODE_KEY_ALIASES.get(keyLower);
    if (aliasId && specById.has(aliasId)) return specById.get(aliasId);
    return null;
  };

  for (const line of opencodeLines) {
    const [rawKey, rawDis, rawCmd, rawPath, rawOnPath, rawHasCmd] = line.split('\t');
    const ocKey = sanitizeServerKey(rawKey);
    if (!ocKey) continue;
    const disabled = rawDis === '1' || rawDis === 'true';
    const ocCmd = sanitizeSafeCommand(rawCmd);
    const hasExplicitCommand = Boolean(ocCmd) || rawHasCmd === '1' || rawHasCmd === 'true';

    // Workspace-relative commands (./..., ../..., .venv/...) are resolved per-workspace by OpenCode,
    // never probed against CWD, and must not be marked `missing bin` or merged into global binaries.
    if (ocCmd && isWorkspaceRelativeWslPath(ocCmd)) {
      const customId = allocateCustomId(ocKey);
      recordById.set(customId, {
        id: customId,
        name: `${ocKey} LSP`,
        binary: posixBasename(ocCmd) || ocCmd,
        command: ocCmd,
        language: ocKey,
        installed: null,
        workspaceRelative: true,
        path: null,
        onPath: false,
        offPath: false,
        opencodeConfigured: true,
        opencodeDisabled: disabled,
        distro: distroName,
      });
      continue;
    }

    const rawResolvedPath = typeof rawPath === 'string' ? rawPath.trim() : '';
    const resolvedPath =
      rawResolvedPath && rawResolvedPath.startsWith('/') && !WIN_MNT_PATH_RE.test(rawResolvedPath)
        ? rawResolvedPath
        : null;
    const resolvedOnPath = resolvedPath ? rawOnPath === '1' || rawOnPath === 'true' : false;
    const isExplicitPath = Boolean(ocCmd && ocCmd.includes('/'));
    const explicitPathMissing = isExplicitPath && !resolvedPath;

    const matchedSpec = !explicitPathMissing ? matchCatalogSpec(ocKey, ocCmd, hasExplicitCommand) : null;
    if (matchedSpec) {
      const catalogKey = matchedSpec.id.toLowerCase();
      const existing = recordById.get(catalogKey);
      if (existing) {
        const differentExplicitPath = isExplicitPath && resolvedPath && resolvedPath !== existing.path;
        // Keep distinct if this catalog record was already claimed by an earlier OpenCode block,
        // or if OpenCode points to a different existing explicit path than the catalog binary.
        if (claimedCatalogIds.has(catalogKey) || differentExplicitPath) {
          const customId = allocateCustomId(ocKey);
          const useExistingResolution = !hasExplicitCommand && !resolvedPath;
          const recPath = useExistingResolution ? existing.path : resolvedPath;
          const recInstalled = useExistingResolution ? existing.installed : Boolean(resolvedPath);
          const recOnPath = useExistingResolution ? existing.onPath : recInstalled ? resolvedOnPath : false;
          const recOffPath = useExistingResolution ? existing.offPath : recInstalled ? !resolvedOnPath : false;
          recordById.set(customId, {
            id: customId,
            name: `${ocKey} LSP`,
            binary: ocCmd ? posixBasename(ocCmd) || ocCmd : matchedSpec.checkCmd,
            language: ocKey,
            installed: recInstalled,
            path: recPath,
            onPath: recOnPath,
            offPath: recOffPath,
            opencodeConfigured: true,
            opencodeDisabled: disabled,
            distro: distroName,
          });
        } else {
          claimedCatalogIds.add(catalogKey);
          existing.opencodeConfigured = true;
          existing.opencodeDisabled = disabled;
        }
        continue;
      }

      const installed = Boolean(resolvedPath);
      claimedCatalogIds.add(catalogKey);
      recordById.set(catalogKey, {
        id: matchedSpec.id,
        name: matchedSpec.name,
        binary: matchedSpec.checkCmd,
        language: matchedSpec.language,
        installed,
        path: resolvedPath,
        onPath: installed ? resolvedOnPath : false,
        offPath: installed ? !resolvedOnPath : false,
        opencodeConfigured: true,
        opencodeDisabled: disabled,
        distro: distroName,
      });
      continue;
    }

    const customId = allocateCustomId(ocKey);
    const installed = Boolean(resolvedPath);
    recordById.set(customId, {
      id: customId,
      name: `${ocKey} LSP`,
      binary: ocCmd ? posixBasename(ocCmd) || ocCmd : null,
      language: ocKey,
      installed,
      path: resolvedPath,
      onPath: installed ? resolvedOnPath : false,
      offPath: installed ? !resolvedOnPath : false,
      opencodeConfigured: true,
      opencodeDisabled: disabled,
      distro: distroName,
    });
  }

  return [...recordById.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Pure parser for WSL LSP probe output (accepts either full sectioned probe stdout
 * or direct LSP lines `binary\tpath\tonPathFlag`).
 */
export function parseWslLspProbeOutput(rawOutput, distroName = '', opts = {}) {
  const { hasMarkers, harnessLines, lspLines, opencodeLines } = splitProbeSections(rawOutput);
  if (!hasMarkers) {
    return parseLspLinesAndOpenCode(harnessLines, [], distroName, opts);
  }
  return parseLspLinesAndOpenCode(lspLines, opencodeLines, distroName, opts);
}

/** Update fields for a WSL harness row (#632): the owning manager's command, or null with a note. */
function wslUpdateFields(entry, hit) {
  if (hit.unsafeExec) {
    return { ...(hit.realPath ? { realPath: hit.realPath } : {}), updateOwner: 'manual', updateLabel: null, updateNote: 'Executable or its interpreter is not a verified Linux-native binary; update manually inside WSL.', unsafeExec: true };
  }
  const owner = classifyWslInstall(hit.path, hit.realPath || '');
  const upd = buildWslUpdate(entry, owner, hit);
  return {
    ...(hit.realPath ? { realPath: hit.realPath } : {}),
    updateOwner: upd.owner,
    updateLabel: upd.label,
    ...(upd.note ? { updateNote: upd.note } : {}),
  };
}

/**
 * Pure parser for full batched WSL probe output returning `{ harnesses, lsps, complete }`.
 * Backward-compatible with legacy unsectioned harness-only probe output.
 */
export function parseWslProbeOutput(rawOutput, distroName = '', opts = {}) {
  const { harnessLines, lspLines, opencodeLines, hasEndMarker } = splitProbeSections(rawOutput);

  const foundByCmd = new Map();
  for (const line of harnessLines) {
    const [cmd, binPath, rawVer, rawReal, hasPrefixNpm, rawSafeExec] = line.split('\t');
    const realPath = typeof rawReal === 'string' && rawReal.trim().startsWith('/') ? rawReal.trim() : null;
    // A Linux link into a Windows mount is a Windows binary: never a WSL harness to update (#632).
    if (cmd && binPath && !WIN_MNT_PATH_RE.test(binPath.trim()) && !(realPath && WIN_MNT_PATH_RE.test(realPath))) {
      foundByCmd.set(cmd.trim(), {
        command: cmd.trim(),
        path: binPath.trim(),
        realPath,
        hasPrefixNpm: hasPrefixNpm === '1',
        unsafeExec: rawSafeExec === '0',
        version: parseVersionString(rawVer) || 'unknown',
        raw: (rawVer || '').trim(),
      });
    }
  }

  const harnesses = [];
  for (const entry of getEffectiveCatalog()) {
    for (const cmd of entry.commands) {
      if (foundByCmd.has(cmd)) {
        const hit = foundByCmd.get(cmd);
        harnesses.push({
          ...entry,
          distro: distroName,
          installed: true,
          activeCommand: cmd,
          activePath: hit.path,
          installedVersion: hit.version,
          source: `WSL (${distroName})`,
          ...wslUpdateFields(entry, hit),
        });
        break;
      }
    }
  }

  const lsps = parseLspLinesAndOpenCode(lspLines, opencodeLines, distroName, opts);
  return { harnesses, lsps, complete: hasEndMarker };
}

/**
 * Scan a specific WSL distro (e.g., Ubuntu-26.04) for installed AI harnesses & LSPs in one batched shell call.
 *
 * @feature wsl-probe
 * @feature subprocess
 * @boundary Executes the batched read-only bash probe inside a specified WSL distribution via wsl.exe and caches complete inventory results.
 */
export async function scanWslDistro(distroName, opts = {}) {
  const startWipeGen = getLocalCacheWipeGeneration();
  const wslCacheDir = path.dirname(opts?.cacheFile || WSL_CACHE_FILE);
  const startWipeMarker = readCacheWipeMarker(wslCacheDir);
  const signal = opts?.signal || null;
  if (signal?.aborted) {
    return {
      distro: distroName,
      scanned: false,
      cached: false,
      complete: false,
      lspsScanned: false,
      aborted: true,
      error: `WSL scan aborted for ${distroName}`,
      harnesses: [],
      lsps: [],
    };
  }

  const offline = isOfflineMode({
    env: opts?.env || process.env,
    offline: opts?.offline,
    configOffline: opts?.configOffline,
  });
  const bashScript = buildWslProbeScript({ ...opts, offline });
  // Always unset host-inherited startup/runtime env vars and skip login/rc profiles so host-touching hooks never run before isolation checks.
  const bashArgs = ['-d', distroName, '--cd', '/', '--exec', 'env', '-u', 'BASH_ENV', '-u', 'ENV', '-u', 'NODE_OPTIONS', '-u', 'NODE_V8_COVERAGE', '-u', 'NODE_COMPILE_CACHE', '-u', 'NODE_REDIRECT_WARNINGS', '-u', 'GIT_TRACE', '-u', 'GIT_TRACE2', '-u', 'GIT_TRACE2_EVENT', '-u', 'GIT_TRACE2_PERF', '-u', 'SSLKEYLOGFILE', 'bash', '--noprofile', '--norc', '-c', bashScript];

  const wslExe = resolveTrustedWslExe(opts);
  if (!wslExe) return { distro: distroName, scanned: false, cached: false, complete: false, lspsScanned: false, error: 'WSL executable could not be resolved in System32', harnesses: [], lsps: [] };
  const captureFn = typeof opts?.execCapture === 'function' ? opts.execCapture : execCapture;
  const res = await captureFn(wslExe, bashArgs, {
    timeoutMs: 15000,
    ...(opts?.env ? { env: opts.env } : {}),
    signal,
  });

  if (signal?.aborted || res.aborted) {
    return {
      distro: distroName,
      scanned: false,
      cached: false,
      complete: false,
      lspsScanned: false,
      aborted: true,
      error: `WSL scan aborted for ${distroName}`,
      harnesses: [],
      lsps: [],
    };
  }

  // Never cache a timed-out or failed scan as a complete inventory (would overwrite valid cached data with partial rows)
  if (res.timedOut || res.code !== 0) {
    return {
      distro: distroName,
      scanned: false,
      cached: false,
      complete: false,
      lspsScanned: false,
      error: res.timedOut
        ? `WSL scan timed out for ${distroName}`
        : (res.stderr || res.error || 'Failed to scan WSL distro').replace(/\0/g, '').trim(),
      harnesses: [],
      lsps: [],
    };
  }

  const { harnesses, lsps, complete } = parseWslProbeOutput(res.stdout, distroName, opts);

  if (!complete) {
    return {
      distro: distroName,
      scanned: false,
      cached: false,
      complete: false,
      lspsScanned: false,
      error: `WSL scan output incomplete for ${distroName}`,
      harnesses: [],
      lsps: [],
    };
  }

  // When an offline scan skips `--version` execution inside WSL, preserve previously cached
  // last-known versions (`installedVersion`) only when the detected executable path matches the
  // cached path (or for legacy cache records that stored no path at all). If the binary path
  // changed, leave the version as `'unknown'` rather than attaching a stale version.
  if (offline && Array.isArray(harnesses) && harnesses.length > 0) {
    const prevScan = loadWslCache(opts.cacheFile)?.[distroName];
    if (Array.isArray(prevScan?.harnesses) && prevScan.harnesses.length > 0) {
      const prevVerByPath = new Map();
      const prevVerByIdNoPath = new Map();
      for (const prev of prevScan.harnesses) {
        const ver =
          typeof prev?.installedVersion === 'string' && prev.installedVersion && prev.installedVersion !== 'unknown'
            ? prev.installedVersion
            : typeof prev?.version === 'string' && prev.version && prev.version !== 'unknown'
              ? prev.version
              : null;
        if (!ver) continue;
        const idPrefix = typeof prev?.id === 'string' ? prev.id : '';
        const prevActive = typeof prev.activePath === 'string' && prev.activePath.trim() ? prev.activePath.trim() : null;
        const prevPath = typeof prev.path === 'string' && prev.path.trim() ? prev.path.trim() : null;
        if (prevActive) prevVerByPath.set(`${idPrefix}\0${prevActive}`, ver);
        if (prevPath) prevVerByPath.set(`${idPrefix}\0${prevPath}`, ver);
        if (!prevActive && !prevPath && idPrefix) {
          prevVerByIdNoPath.set(idPrefix, ver);
        }
      }
      for (const h of harnesses) {
        if (!h) continue;
        const curVer = h.installedVersion ?? h.version;
        if (curVer && curVer !== 'unknown') continue;
        const idPrefix = typeof h.id === 'string' ? h.id : '';
        const hActive = typeof h.activePath === 'string' && h.activePath.trim() ? h.activePath.trim() : null;
        const hPath = typeof h.path === 'string' && h.path.trim() ? h.path.trim() : null;
        const cachedVer =
          (hActive && prevVerByPath.get(`${idPrefix}\0${hActive}`)) ||
          (hPath && prevVerByPath.get(`${idPrefix}\0${hPath}`)) ||
          (idPrefix && prevVerByIdNoPath.get(idPrefix));
        if (cachedVer) {
          if ('installedVersion' in h) h.installedVersion = cachedVer;
          if ('version' in h) h.version = cachedVer;
        }
      }
    }
  }

  if (signal?.aborted) {
    return {
      distro: distroName,
      scanned: false,
      cached: false,
      complete: false,
      lspsScanned: false,
      aborted: true,
      error: `WSL scan aborted for ${distroName}`,
      harnesses: [],
      lsps: [],
    };
  }

  const result = {
    distro: distroName,
    scanned: true,
    cached: false,
    complete: true,
    lspsScanned: true,
    scannedAt: Date.now(),
    error: null,
    harnesses,
    lsps,
  };
  if (!opts?.skipCacheWrite) {
    withCacheWipeLock(wslCacheDir, () => {
      if (
        getLocalCacheWipeGeneration() !== startWipeGen ||
        hasCacheWipeOccurred(wslCacheDir, startWipeMarker)
      ) {
        return;
      }
      saveWslDistroCache(distroName, result, opts.cacheFile);
    });
  }
  return result;
}

/**
 * RAM-safe WSL scan: probes ONLY already-running distros and returns cached results for stopped distros
 * without ever waking stopped WSL2 VMs.
 *
 * @feature wsl-probe
 * @boundary Probes only already-running WSL distributions and returns cached results for stopped distros without starting stopped VMs.
 */
export async function scanRunningWslDistros(opts = {}) {
  const signal = opts?.signal || null;
  const info = opts.wslInfo || (await listWslDistros({ signal }));
  if (!info.available) {
    return { available: false, error: info.error, distros: [], scans: new Map() };
  }
  const cache = loadWslCache(opts.cacheFile);
  const scans = new Map();
  const running = [];
  for (const d of info.distros) {
    if (d.state === 'Running') {
      running.push(d);
    } else if (cache[d.name]?.scanned) {
      scans.set(d.name, cache[d.name]);
    }
  }
  if (running.length > 0 && !signal?.aborted) {
    const WSL_PROBE_CONCURRENCY = 2;
    let nextIdx = 0;
    const workerCount = Math.min(WSL_PROBE_CONCURRENCY, running.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (nextIdx < running.length) {
          if (signal?.aborted) return;
          const d = running[nextIdx++];
          const scan = await scanWslDistro(d.name, opts);
          if (signal?.aborted) return;
          scans.set(d.name, scan);
        }
      })
    );
  }
  return { available: true, error: null, distros: info.distros, scans };
}

/**
 * Terminate a single running WSL distro to free RAM.
 *
 * @feature wsl-probe
 * @feature subprocess
 * @boundary Terminates a single running WSL distribution via wsl.exe --terminate.
 */
export async function terminateWslDistro(distroName, opts = {}) {
  const signal = opts?.signal || null;
  if (signal?.aborted) return { ok: false, aborted: true, error: 'Aborted' };
  if (!distroName) return { ok: false, error: 'No distro specified' };
  const wslExe = resolveTrustedWslExe(opts);
  if (!wslExe) return { ok: false, error: 'WSL executable could not be resolved in System32' };
  const res = await execCapture(wslExe, ['--terminate', distroName], { timeoutMs: 8000, signal });
  if (signal?.aborted || res.aborted) return { ok: false, aborted: true, error: 'Aborted' };
  if (res.code !== 0) return { ok: false, error: (res.stderr || res.stdout || res.error || 'Failed to terminate distro').replace(/\0/g, '').trim() };
  return { ok: true };
}

/**
 * Shut down all WSL2 distros and the WSL2 lightweight VM to reclaim RAM immediately.
 *
 * @feature wsl-probe
 * @feature subprocess
 * @boundary Shuts down all running WSL2 distributions and the WSL2 lightweight VM via wsl.exe --shutdown.
 */
export async function shutdownWsl(opts = {}) {
  const signal = opts?.signal || null;
  if (signal?.aborted) return { ok: false, aborted: true, error: 'Aborted' };
  const wslExe = resolveTrustedWslExe(opts);
  if (!wslExe) return { ok: false, error: 'WSL executable could not be resolved in System32' };
  const res = await execCapture(wslExe, ['--shutdown'], { timeoutMs: 10000, signal });
  if (signal?.aborted || res.aborted) return { ok: false, aborted: true, error: 'Aborted' };
  if (res.code !== 0) return { ok: false, error: (res.stderr || res.stdout || res.error || 'Failed to shut down WSL').replace(/\0/g, '').trim() };
  return { ok: true };
}
