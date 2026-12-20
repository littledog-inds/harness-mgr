import { getEffectiveDesktopCatalog } from './desktop/catalog.js';
import fs from 'node:fs';
import path from 'node:path';
import { resolveWindowsCmdExe, resolveWindowsCommand } from './updater.js';
import { getEffectiveCatalog } from './catalog.js';
import { loadConfig } from './config.js';
import {
  DESKTOP_CATALOG,
  getPathAnchoredProcessNames,
  isCompanionProcessPathAnchored,
  isLinuxZedEditorBinary,
  verifyMacAppBundleIdentity,
  runExecCapture,
} from './desktop.js';

// Never track generic system runtimes/shells/launchers as a harness process (prevents miscounting unrelated procs)
const IGNORED_PROCESS_NAMES = new Set([
  'node', 'node.exe', 'nodejs',
  'python', 'python.exe', 'python3', 'python3.exe', 'pythonw', 'pythonw.exe',
  'java', 'java.exe', 'javaw', 'javaw.exe', 'dotnet', 'dotnet.exe',
  'ruby', 'ruby.exe', 'perl', 'perl.exe', 'php', 'php.exe', 'swift', 'swift.exe',
  'go', 'go.exe', 'cargo', 'cargo.exe', 'rustc', 'rustc.exe', 'uv', 'uv.exe', 'uvx', 'uvx.exe',
  'npm', 'npm.exe', 'npx', 'npx.exe', 'pnpm', 'pnpm.exe', 'yarn', 'yarn.exe',
  'cmd', 'cmd.exe', 'pwsh', 'pwsh.exe', 'powershell', 'powershell.exe',
  'bash', 'sh', 'zsh', 'fish', 'env', 'git', 'git.exe', 'docker', 'docker.exe', 'podman',
  'bun', 'bun.exe', 'deno', 'deno.exe',
  'flatpak', 'explorer', 'explorer.exe', 'wt', 'wt.exe',
  'electron', 'electron.exe',
]);

// Extra process-name aliases ONLY for Store/MSIX or renamed executables that aren't derivable from exePaths/commands
const EXTRA_DESKTOP_ALIASES = {
  'codex-desktop': ['codex.exe', 'openai.codex.exe'],
  'chatgpt-desktop': ['chatgpt.exe'],
  'warp-terminal': ['warp.exe', 'warp-terminal'],
};

// Companion daemon names (for example `rex-server`) that count only from an anchored install path (#273).
const PATH_ANCHORED_PROCESS_NAMES = getPathAnchoredProcessNames(DESKTOP_CATALOG);

const SCRIPT_SHIM_EXT_RE = /\.(?:cmd|bat|ps1|js|mjs|cjs|ts|py|sh)$/i;

function addProcessNameVariants(set, rawName) {
  if (!rawName || typeof rawName !== 'string') return;
  const base = path.basename(rawName.trim());
  if (!base || SCRIPT_SHIM_EXT_RE.test(base)) return;
  const lower = base.toLowerCase();
  const stem = lower.endsWith('.exe') ? lower.slice(0, -4) : lower;
  if (!stem || IGNORED_PROCESS_NAMES.has(lower) || IGNORED_PROCESS_NAMES.has(stem)) return;
  set.add(lower);
  if (lower.endsWith('.exe')) {
    set.add(stem);
  } else {
    set.add(`${stem}.exe`);
  }
}

/**
 * Extract the outermost macOS `.app` bundle from an absolute process path
 * (e.g. `/Applications/Claude.app/Contents/Frameworks/Claude Helper.app/Contents/MacOS/Claude Helper`
 * -> `{ bundleName: 'Claude.app', bundleLower: 'claude.app', bundlePath: '/Applications/Claude.app' }`).
 */
export function extractMacAppBundle(commPath) {
  if (typeof commPath !== 'string') return null;
  const normalized = commPath.trim().replace(/\\/g, '/');
  if (!normalized.startsWith('/')) return null;
  const parts = normalized.split('/');
  for (let i = 1; i < parts.length - 1; i++) {
    if (parts[i].toLowerCase().endsWith('.app') && parts[i + 1] === 'Contents') {
      return {
        bundleName: parts[i],
        bundleLower: parts[i].toLowerCase(),
        bundlePath: parts.slice(0, i + 1).join('/'),
      };
    }
  }
  return null;
}

/**
 * Dynamically build process-name match maps from:
 * - Every built-in harness in HARNESS_CATALOG + user `customHarnesses` in config.json
 * - Every companion desktop app in DESKTOP_CATALOG (plus any scanned runtime exe paths and macOS `.app` bundles)
 * Zero hardcoded harness lists — adding a harness or customHarness automatically enables RAM tracking.
 */
export function buildDynamicProcessRegistry(harnesses = null, desktopApps = null, opts = {}) {
  const effectivePlatform = opts?.platform || process.platform;
  // `honorEmptyLists` keeps an explicit empty list empty instead of falling back to the catalog.
  const honorEmpty = opts?.honorEmptyLists === true;
  const harnessList = Array.isArray(harnesses) && (honorEmpty || harnesses.length > 0)
    ? harnesses
    : getEffectiveCatalog(loadConfig().customHarnesses);
  const catalog = getEffectiveDesktopCatalog(opts);
  const desktopList = Array.isArray(desktopApps) && (honorEmpty || desktopApps.length > 0)
    ? desktopApps
    : catalog;
  const catalogById = new Map(catalog.map((entry) => [entry.id, entry]));

  const harnessNames = new Map();
  for (const h of harnessList) {
    const names = new Set();
    for (const cmd of h.commands || []) {
      addProcessNameVariants(names, cmd);
    }
    if (h.activePath) {
      addProcessNameVariants(names, h.activePath);
    }
    for (const extra of h.processNames || []) {
      addProcessNameVariants(names, extra);
    }
    if (names.size > 0) harnessNames.set(h.id, [...names]);
  }

  const desktopNames = new Map();
  const desktopAppBundles = new Map();
  const verifiedCompanionPaths = new Map();
  const anchoredNames = new Set(PATH_ANCHORED_PROCESS_NAMES);
  for (const app of desktopList) {
    const fallback = catalogById.get(app.id);
    const names = new Set();
    const skipExeDerive = Boolean(app.skipExeProcessDerivation ?? fallback?.skipExeProcessDerivation);
    if (!skipExeDerive) {
      for (const p of app.exePaths || []) {
        addProcessNameVariants(names, p);
      }
    }
    if (app.launchAction?.exePath) {
      if (skipExeDerive) {
        const lowerBase = path.basename(String(app.launchAction.exePath).trim()).toLowerCase();
        if (lowerBase.endsWith('.exe')) names.add(lowerBase);
      } else {
        addProcessNameVariants(names, app.launchAction.exePath);
      }
    }
    for (const alias of EXTRA_DESKTOP_ALIASES[app.id] || []) {
      addProcessNameVariants(names, alias);
    }
    for (const extra of app.processNames || fallback?.processNames || []) {
      addProcessNameVariants(names, extra);
    }
    if (effectivePlatform === 'win32') {
      for (const winOnly of app.winOnlyProcessNames || fallback?.winOnlyProcessNames || []) {
        const lowerBase = path.basename(String(winOnly || '').trim()).toLowerCase();
        if (lowerBase.endsWith('.exe')) names.add(lowerBase);
      }
    }
    for (const comp of Array.isArray(app.companions) ? app.companions : []) {
      if (!comp?.installed || typeof comp.path !== 'string' || !comp.path.trim()) continue;
      const lowerBase = path.posix.basename(comp.path.trim().replace(/\\/g, '/')).toLowerCase();
      if (!lowerBase || SCRIPT_SHIM_EXT_RE.test(lowerBase) || IGNORED_PROCESS_NAMES.has(lowerBase)) continue;
      if (effectivePlatform === 'win32' ? !lowerBase.endsWith('.exe') : lowerBase.endsWith('.exe')) continue;
      names.add(lowerBase);
      if (!verifiedCompanionPaths.has(lowerBase)) verifiedCompanionPaths.set(lowerBase, new Set());
      verifiedCompanionPaths.get(lowerBase).add(comp.path.trim());
      if (effectivePlatform !== 'win32') anchoredNames.add(lowerBase);
    }
    if (names.size > 0) desktopNames.set(app.id, [...names]);

    const bundleNames = new Set();
    for (const b of app.macAppNames || fallback?.macAppNames || []) {
      if (typeof b === 'string' && b.trim().toLowerCase().endsWith('.app')) {
        bundleNames.add(b.trim());
      }
    }
    if (typeof app.installPath === 'string' && app.installPath.trim().toLowerCase().endsWith('.app')) {
      bundleNames.add(path.posix.basename(app.installPath.trim().replace(/\\/g, '/')));
    }
    if (Array.isArray(app.launchAction?.args)) {
      for (const arg of app.launchAction.args) {
        if (typeof arg === 'string' && arg.trim().toLowerCase().endsWith('.app')) {
          bundleNames.add(path.posix.basename(arg.trim().replace(/\\/g, '/')));
        }
      }
    }
    const macBundleIds = Array.isArray(app.macBundleIds)
      ? app.macBundleIds
      : Array.isArray(fallback?.macBundleIds)
        ? fallback.macBundleIds
        : null;
    const displayName = app.name || fallback?.name || app.id;
    for (const bundleName of bundleNames) {
      desktopAppBundles.set(bundleName.toLowerCase(), {
        id: app.id,
        name: displayName,
        macBundleIds,
      });
    }
  }

  return { harnessNames, desktopNames, desktopAppBundles, verifiedCompanionPaths, anchoredNames };
}

function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

function parseTasklistMemBytes(raw) {
  const digits = String(raw || '').replace(/[^\d]/g, '');
  if (!digits) return 0;
  return Number(digits) * 1024;
}

const LINUX_PROC_YIELD_BATCH = 32;
const PROC_AGGREGATE_YIELD_BATCH = 64;

function yieldToEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

function createAbortedProcessResult() {
  return {
    available: false,
    byHarness: new Map(),
    pidsByHarness: new Map(),
    byDesktop: new Map(),
    wslVm: { running: false, pidCount: 0, ramBytes: 0 },
    activeProcesses: [],
    totalAiRamBytes: 0,
    aborted: true,
  };
}

/**
 * Resolve a trusted absolute path to Windows `tasklist.exe` (`System32\tasklist.exe`),
 * avoiding bare executable names that could be shadowed by CWD.
 */
export function resolveWindowsTasklistExe(opts = {}) {
  if (typeof opts.resolveWindowsTasklistExe === 'function') {
    return opts.resolveWindowsTasklistExe(opts);
  }
  const fsOps = opts.fs || fs;
  const cmdExe = resolveWindowsCmdExe({ fs: fsOps, env: opts.env, excludeCwd: false });
  if (cmdExe && path.win32.isAbsolute(cmdExe)) {
    const candidate = path.win32.join(path.win32.dirname(cmdExe), 'tasklist.exe');
    try {
      if (fsOps.statSync(candidate).isFile()) return candidate;
    } catch { /* sibling tasklist.exe absent; fall back to command resolver */ }
  }
  const resolved = resolveWindowsCommand('tasklist.exe', {
    fs: fsOps,
    env: opts.env,
    platform: 'win32',
  });
  if (
    !resolved.blockedCwdShadow &&
    !resolved.isBatch &&
    typeof resolved.path === 'string' &&
    path.win32.isAbsolute(resolved.path)
  ) {
    return resolved.path;
  }
  return null;
}

export async function readWindowsProcesses(opts = {}) {
  const signal = opts.signal || null;
  if (signal?.aborted) return [];

  const tasklistExe = resolveWindowsTasklistExe(opts);
  if (!tasklistExe || signal?.aborted) return [];

  const customExecFn = typeof opts.execCapture === 'function' ? opts.execCapture : null;
  const res = await runExecCapture(customExecFn, tasklistExe, ['/FO', 'CSV', '/NH'], {
    timeoutMs: opts.timeoutMs ?? 4000,
    signal,
    spawn: opts.spawn,
    platform: opts.platform || 'win32',
    resolveWindowsTaskkillExe: opts.resolveWindowsTaskkillExe,
  });
  if (signal?.aborted || !res || res.aborted || res.code !== 0 || !res.stdout) return [];

  const rows = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    if (signal?.aborted) return [];
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith('"')) continue;
    const cols = parseCsvLine(trimmed);
    if (cols.length < 5) continue;
    const name = cols[0].trim();
    const pid = Number(cols[1]);
    const ramBytes = parseTasklistMemBytes(cols[4]);
    if (name && Number.isFinite(pid)) {
      rows.push({ name, lower: name.toLowerCase(), pid, ramBytes });
    }
  }
  return rows;
}

const ZED_UNAMBIGUOUS_EXE_RE = /(?:^|\/)(?:opt\/zed|zed\.app|lib(?:exec)?\/zed|zed-editor|zeditor)(?:\/|$)|\/\.local\//i;
const ZFS_SBIN_ZED_EXE_RE = /^\/(?:usr\/)?sbin\/zed\b/i;
const ZFS_DIR_EXE_RE = /\/zfs\//i;
const ZFS_DAEMON_ARGV0_RE = /^\/(?:usr\/)?sbin\/zed\b/i;
const ZFS_DAEMON_FLAG_RE = /^-[FMILZ]+$/;
const ZFS_DAEMON_PATH_RE = /(?:^|\/)etc\/zfs(?:\/|$)|(?:^|\/)zed\.d(?:\/|$)|(?:^|\/)zed\.pid$/i;

function isZfsDaemonExe(normalizedPath) {
  return ZFS_SBIN_ZED_EXE_RE.test(normalizedPath) || ZFS_DIR_EXE_RE.test(normalizedPath);
}

/**
 * Guard Linux `zed` process detection so the ZFS Event Daemon (`/usr/sbin/zed` or `/usr/bin/zed`
 * on usr-merged Linux distros running as root/daemon without Zed Editor markers) is never
 * misattributed as Zed Editor in AI RAM tracking.
 */
export function isLinuxZedEditorProcess(proc = {}, opts = {}) {
  const rawExe = typeof proc.exePath === 'string' ? proc.exePath.replace(/ \(deleted\)$/, '').trim() : '';
  if (!rawExe) return false;
  const normExe = rawExe.replace(/\\/g, '/');

  // Explicit sbin/zfs executable path is never Zed Editor
  if (isZfsDaemonExe(normExe)) return false;

  // Parse real UID from /proc/<pid>/status when available
  let uid = typeof proc.uid === 'number' ? proc.uid : null;
  if (uid === null && typeof proc.statusTxt === 'string') {
    const uidMatch = proc.statusTxt.match(/^Uid:\s*(\d+)/m);
    if (uidMatch) uid = Number(uidMatch[1]);
  }

  const argv = Array.isArray(proc.cmdlineArgs)
    ? proc.cmdlineArgs.filter(Boolean)
    : typeof proc.cmdline === 'string'
      ? proc.cmdline.split('\0').filter(Boolean)
      : [];
  const hasZfsArgv0 = argv.length > 0 && ZFS_DAEMON_ARGV0_RE.test(argv[0]);
  const hasZfsDaemonFlag = argv.slice(1).some((arg) => ZFS_DAEMON_FLAG_RE.test(arg));
  const hasZfsDaemonPath = argv.slice(1).some((arg) => ZFS_DAEMON_PATH_RE.test(arg));

  // Explicit ZFS Event Daemon argv[0] (`/sbin/zed`, `/usr/sbin/zed`) or daemon flags (`-F`, `-M`, `-I`, `-L`, `-Z`)
  if (hasZfsArgv0 || hasZfsDaemonFlag) return false;

  // Check unambiguous Zed Editor binary paths FIRST (e.g. /opt/zed/..., ~/.local/bin/zed,
  // ~/.local/zed.app, /usr/libexec/zed-editor, /usr/bin/zeditor) so file arguments in argv
  // (like `/opt/zed/bin/zed /etc/zfs/zed.d/zed.rc`) are never mistaken for ZFS daemon args.
  if (ZED_UNAMBIGUOUS_EXE_RE.test(normExe)) {
    return uid !== 0;
  }

  // Ambiguous usr-merged paths (`/usr/bin/zed` or `/bin/zed`): reject root/daemon, verify
  // binary identity as Zed Editor (which takes precedence over `/etc/zfs/` file arguments),
  // and require GUI/Zed session markers when `/proc/<pid>/environ` is readable.
  if (normExe === '/usr/bin/zed' || normExe === '/bin/zed') {
    if (uid === 0 || uid === null) return false;

    const verifyZedBinary = typeof opts.verifyZedBinary === 'function' ? opts.verifyZedBinary : isLinuxZedEditorBinary;
    if (!verifyZedBinary(normExe)) return false;

    const envTxt = typeof proc.environTxt === 'string' ? proc.environTxt : '';
    const hasGuiOrZedEnv = /(?:^|\0)(?:DISPLAY|WAYLAND_DISPLAY|ZED_[A-Z0-9_]+)=/.test(envTxt);
    // If /proc/<pid>/environ is readable, require GUI or Zed session env markers (daemons lack both)
    if (envTxt && !hasGuiOrZedEnv) return false;
    return true;
  }

  // For other paths referencing `/etc/zfs/` or `zed.d`/`zed.pid`, require positive binary verification
  if (hasZfsDaemonPath) {
    const verifyZedBinary = typeof opts.verifyZedBinary === 'function' ? opts.verifyZedBinary : null;
    if (!verifyZedBinary || !verifyZedBinary(normExe)) return false;
  }

  return uid !== 0;
}

function createLinuxZedVerifier(opts, fsOps, signal) {
  const zedBinaryCache = new Map();
  return (exe) => {
    if (signal?.aborted) return false;
    if (!zedBinaryCache.has(exe)) {
      const ok = isLinuxZedEditorBinary(exe, {
        fs: fsOps,
        spawnSync: opts.spawnSync,
        home: opts.home,
        // Metadata-only callers (the MCP `hm_ps` tool) never run `<exe> --version`.
        noExec: opts.noExec === true,
        signal,
      });
      if (signal?.aborted) return false;
      zedBinaryCache.set(exe, ok);
    }
    return zedBinaryCache.get(exe);
  };
}

function readLinuxProcEntry(procDir, entry, fsOps, verifyZedBinary, signal, anchoredNames = PATH_ANCHORED_PROCESS_NAMES) {
  if (signal?.aborted) return { aborted: true, row: null };
  if (!/^\d+$/.test(entry)) return { aborted: false, row: null };
  try {
    const comm = fsOps.readFileSync(`${procDir}/${entry}/comm`, 'utf8').trim();
    const lower = comm.toLowerCase();
    // Read VmRSS & Uid from /proc/<pid>/status (independent of kernel page size, e.g. 4 KiB vs 64 KiB on ARM64)
    const statusTxt = fsOps.readFileSync(`${procDir}/${entry}/status`, 'utf8');
    // Disambiguate `zed` on Linux: ignore the ZFS Event Daemon (/usr/sbin/zed, /sbin/zed, or usr-merged /usr/bin/zed)
    if (lower === 'zed') {
      if (signal?.aborted) return { aborted: true, row: null };
      let exePath = null;
      let cmdline = '';
      let environTxt = '';
      try { exePath = fsOps.readlinkSync(`${procDir}/${entry}/exe`); } catch { /* proc entry exited or unreadable */ }
      try { cmdline = fsOps.readFileSync(`${procDir}/${entry}/cmdline`, 'utf8'); } catch { /* proc entry exited or unreadable */ }
      try { environTxt = fsOps.readFileSync(`${procDir}/${entry}/environ`, 'utf8'); } catch { /* proc entry exited or unreadable */ }
      if (!isLinuxZedEditorProcess({ exePath, cmdline, statusTxt, environTxt }, { verifyZedBinary })) {
        return { aborted: Boolean(signal?.aborted), row: null };
      }
      if (signal?.aborted) return { aborted: true, row: null };
    }
    const rssMatch = statusTxt.match(/^VmRSS:\s*(\d+)\s*kB/m);
    const ramBytes = rssMatch ? Number(rssMatch[1]) * 1024 : 0;
    const row = { name: comm, lower, pid: Number(entry), ramBytes };
    if (anchoredNames.has(lower)) {
      // `scanRunningProcesses` checks this path; an unreadable link leaves it null and the row is dropped.
      row.exePath = null;
      try { row.exePath = fsOps.readlinkSync(`${procDir}/${entry}/exe`); } catch { /* unreadable /proc exe link stays null */ }
    }
    return { aborted: false, row };
  } catch {
    return { aborted: Boolean(signal?.aborted), row: null };
  }
}

export function readLinuxProcesses(opts = {}) {
  const signal = opts.signal || null;
  if (signal?.aborted) return [];

  const fsOps = opts.fs || fs;
  const procDir = typeof opts.procDir === 'string' && opts.procDir ? opts.procDir : '/proc';
  const anchoredNames = opts.anchoredNames instanceof Set ? opts.anchoredNames : PATH_ANCHORED_PROCESS_NAMES;
  const rows = [];
  const verifyZedBinary = createLinuxZedVerifier(opts, fsOps, signal);

  try {
    for (const entry of fsOps.readdirSync(procDir)) {
      if (signal?.aborted) return [];
      const res = readLinuxProcEntry(procDir, entry, fsOps, verifyZedBinary, signal, anchoredNames);
      if (res.aborted) return [];
      if (res.row) rows.push(res.row);
    }
  } catch { /* /proc unavailable or unreadable; return rows collected so far */ }
  return signal?.aborted ? [] : rows;
}

async function readLinuxProcessesAsync(opts = {}) {
  const signal = opts.signal || null;
  if (signal?.aborted) return [];

  const fsOps = opts.fs || fs;
  const procDir = typeof opts.procDir === 'string' && opts.procDir ? opts.procDir : '/proc';
  const anchoredNames = opts.anchoredNames instanceof Set ? opts.anchoredNames : PATH_ANCHORED_PROCESS_NAMES;
  const rows = [];
  const verifyZedBinary = createLinuxZedVerifier(opts, fsOps, signal);

  let entries;
  try {
    entries = fsOps.readdirSync(procDir);
  } catch {
    return [];
  }

  for (let i = 0; i < entries.length; i++) {
    if (signal?.aborted) return [];
    if (i > 0 && i % LINUX_PROC_YIELD_BATCH === 0) {
      await yieldToEventLoop();
      if (signal?.aborted) return [];
    }
    const res = readLinuxProcEntry(procDir, entries[i], fsOps, verifyZedBinary, signal, anchoredNames);
    if (res.aborted) return [];
    if (res.row) rows.push(res.row);
  }
  return signal?.aborted ? [] : rows;
}

/**
 * Parse output from macOS `/bin/ps -eo pid=,rss=,comm=`, preserving the full `comm` path
 * and extracting enclosing `.app` bundle info for helper/renderer/Electron subprocess attribution.
 */
export function parseMacPsOutput(stdout, opts = {}) {
  const signal = opts?.signal || null;
  if (signal?.aborted || !stdout || typeof stdout !== 'string') return [];
  const rows = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (signal?.aborted) return [];
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
    if (!m) continue;
    const rawComm = m[3].trim();
    if (!rawComm) continue;
    const comm = rawComm.replace(/\/+$/, '') || rawComm;
    const name = path.posix.basename(comm).trim();
    if (!name) continue;
    rows.push({
      name,
      lower: name.toLowerCase(),
      comm,
      appBundle: extractMacAppBundle(comm),
      pid: Number(m[1]),
      ramBytes: Number(m[2]) * 1024,
    });
  }
  return rows;
}

export async function readMacProcesses(opts = {}) {
  const signal = opts.signal || null;
  if (signal?.aborted) return [];
  const customExecFn = typeof opts.execCapture === 'function' ? opts.execCapture : null;
  const res = await runExecCapture(customExecFn, '/bin/ps', ['-eo', 'pid=,rss=,comm='], {
    timeoutMs: opts.timeoutMs ?? 3000,
    signal,
    spawn: opts.spawn,
    platform: opts.platform || 'darwin',
  });
  if (signal?.aborted || !res || res.aborted || res.code !== 0 || !res.stdout) return [];
  return parseMacPsOutput(res.stdout, { signal });
}

/**
 * Snapshot live running AI harness processes, companion desktop apps, and WSL2 VM RAM usage.
 *
 * @feature subprocess
 * @boundary Reads local running process tables (Windows tasklist, Linux /proc, macOS ps) read-only to detect active AI harnesses and desktop apps.
 */
export async function scanRunningProcesses(opts = {}) {
  const signal = opts.signal || null;
  if (signal?.aborted) return createAbortedProcessResult();

  const platform = opts.platform || process.platform;
  const { harnessNames, desktopNames, desktopAppBundles, verifiedCompanionPaths, anchoredNames } = buildDynamicProcessRegistry(
    opts.harnesses,
    opts.desktopApps,
    { platform, honorEmptyLists: opts.honorEmptyLists === true }
  );
  if (signal?.aborted) return createAbortedProcessResult();

  const isWin = platform === 'win32';
  const isLinux = platform === 'linux';
  const isMac = platform === 'darwin';

  const raw = Array.isArray(opts.rawProcesses)
    ? opts.rawProcesses
    : isWin
      ? await readWindowsProcesses(opts)
      : isLinux
        ? await readLinuxProcessesAsync({ ...opts, anchoredNames })
        : await readMacProcesses(opts);
  if (signal?.aborted) return createAbortedProcessResult();

  const byName = new Map();
  const byDesktop = new Map();
  const activeByBundle = new Map();
  const bundleIdentityCache = new Map();

  const isBundleAllowed = (bundlePath, matchedDesktop) => {
    if (signal?.aborted) return false;
    if (!Array.isArray(matchedDesktop.macBundleIds) || matchedDesktop.macBundleIds.length === 0) {
      return true;
    }
    const cacheKey = `${bundlePath}::${matchedDesktop.id}`;
    if (bundleIdentityCache.has(cacheKey)) {
      return bundleIdentityCache.get(cacheKey);
    }
    const identity = verifyMacAppBundleIdentity(bundlePath, matchedDesktop.macBundleIds, {
      fs: opts.fs,
      platform,
      spawnSync: opts.spawnSync,
      signal,
    });
    if (signal?.aborted || identity?.aborted) {
      return false;
    }
    bundleIdentityCache.set(cacheKey, identity.allowed);
    return identity.allowed;
  };

  // Path-anchored companion daemons (#273): Linux rows carry `exePath` (/proc/<pid>/exe) and macOS rows
  // carry the full `comm` path. Windows `tasklist` rows carry no path, so there the exact image name
  // (`rex-server.exe`) is the only anchor unless the caller supplies `exePath`.
  const anchoredPathCache = new Map();
  const isAnchoredCompanionRow = (p) => {
    const procPath =
      typeof p.exePath === 'string' && p.exePath
        ? p.exePath
        : typeof p.comm === 'string' && /[\\/]/.test(p.comm)
          ? p.comm
          : null;
    if (!procPath) return isWin && p.exePath === undefined;
    const cacheKey = `${p.lower}\0${procPath}`;
    if (!anchoredPathCache.has(cacheKey)) {
      const verified = verifiedCompanionPaths.get(p.lower);
      anchoredPathCache.set(cacheKey, isCompanionProcessPathAnchored(p.lower, procPath, { platform, home: opts.home, fs: opts.fs, ...(verified ? { verifiedPaths: [...verified] } : {}) }));
    }
    return anchoredPathCache.get(cacheKey);
  };

  for (let i = 0; i < raw.length; i++) {
    if (signal?.aborted) return createAbortedProcessResult();
    if (i > 0 && i % PROC_AGGREGATE_YIELD_BATCH === 0) {
      await yieldToEventLoop();
      if (signal?.aborted) return createAbortedProcessResult();
    }
    const p = raw[i];
    const bundle = p.appBundle !== undefined ? p.appBundle : p.comm ? extractMacAppBundle(p.comm) : null;
    if (bundle) {
      const matchedDesktop = desktopAppBundles.get(bundle.bundleLower);
      if (matchedDesktop && isBundleAllowed(bundle.bundlePath, matchedDesktop)) {
        if (signal?.aborted) return createAbortedProcessResult();
        const curDesktop = byDesktop.get(matchedDesktop.id) || { running: true, pidCount: 0, ramBytes: 0 };
        curDesktop.pidCount++;
        curDesktop.ramBytes += p.ramBytes;
        byDesktop.set(matchedDesktop.id, curDesktop);

        const curActive = activeByBundle.get(matchedDesktop.id) || {
          name: matchedDesktop.name,
          pidCount: 0,
          ramBytes: 0,
        };
        curActive.pidCount++;
        curActive.ramBytes += p.ramBytes;
        activeByBundle.set(matchedDesktop.id, curActive);
      } else if (signal?.aborted) {
        return createAbortedProcessResult();
      }
      // Processes inside a macOS .app/Contents bundle are attributed exclusively via bundle matching
      // (never via loose basename fallback, preventing double-counting or false matches on unrelated apps).
      continue;
    }

    if (anchoredNames.has(p.lower) && !isAnchoredCompanionRow(p)) continue;

    const existing = byName.get(p.lower) || { name: p.name, pidCount: 0, ramBytes: 0, pids: [] };
    existing.pidCount++;
    existing.ramBytes += p.ramBytes;
    existing.pids.push(p.pid);
    byName.set(p.lower, existing);
  }

  const byHarness = new Map();
  const pidsByHarness = new Map();
  const matchedHarnessNames = new Set();
  for (const [id, names] of harnessNames.entries()) {
    if (signal?.aborted) return createAbortedProcessResult();
    let pidCount = 0;
    let ramBytes = 0;
    const harnessPids = [];
    for (const n of names) {
      const hit = byName.get(n);
      if (hit) {
        pidCount += hit.pidCount;
        ramBytes += hit.ramBytes;
        for (const pid of hit.pids || []) {
          if (Number.isInteger(pid) && pid > 0) harnessPids.push(pid);
        }
        matchedHarnessNames.add(n);
      }
    }
    if (pidCount > 0) {
      byHarness.set(id, { running: true, pidCount, ramBytes });
      if (harnessPids.length > 0) pidsByHarness.set(id, harnessPids);
    }
  }

  const matchedDesktopNonBundleNames = new Set();
  for (const [id, names] of desktopNames.entries()) {
    if (signal?.aborted) return createAbortedProcessResult();
    let pidCount = 0;
    let ramBytes = 0;
    for (const n of names) {
      // On macOS, standalone CLI binaries matching a harness (e.g. ~/.local/bin/claude)
      // belong to the CLI harness, not the .app desktop bundle.
      if (isMac && matchedHarnessNames.has(n)) continue;
      const hit = byName.get(n);
      if (hit) {
        pidCount += hit.pidCount;
        ramBytes += hit.ramBytes;
        matchedDesktopNonBundleNames.add(n);
      }
    }
    if (pidCount > 0) {
      const existingDesktop = byDesktop.get(id);
      if (existingDesktop) {
        existingDesktop.pidCount += pidCount;
        existingDesktop.ramBytes += ramBytes;
      } else {
        byDesktop.set(id, { running: true, pidCount, ramBytes });
      }
    }
  }

  const wslHit = byName.get('vmmemwsl') || byName.get('vmmem') || null;
  const wslVm = wslHit
    ? { running: true, pidCount: wslHit.pidCount, ramBytes: wslHit.ramBytes }
    : { running: false, pidCount: 0, ramBytes: 0 };

  // Deduplicated total AI RAM footprint (sum bundle entries + unique matched non-bundle process names)
  const trackedNames = new Set([
    ...matchedHarnessNames,
    ...matchedDesktopNonBundleNames,
  ]);
  const activeProcesses = [];
  let totalAiRamBytes = 0;

  for (const entry of activeByBundle.values()) {
    totalAiRamBytes += entry.ramBytes;
    activeProcesses.push({ name: entry.name, pidCount: entry.pidCount, ramBytes: entry.ramBytes });
  }

  for (const n of trackedNames) {
    const hit = byName.get(n);
    if (hit) {
      totalAiRamBytes += hit.ramBytes;
      activeProcesses.push({
        name: hit.name,
        pidCount: hit.pidCount,
        ramBytes: hit.ramBytes,
        pids: Array.isArray(hit.pids) ? hit.pids.filter((pid) => Number.isInteger(pid) && pid > 0) : [],
      });
    }
  }
  activeProcesses.sort((a, b) => b.ramBytes - a.ramBytes);

  return {
    available: raw.length > 0,
    byHarness,
    pidsByHarness,
    byDesktop,
    wslVm,
    activeProcesses,
    totalAiRamBytes,
  };
}

/**
 * Attach live runtime status (running / pidCount / ramBytes) onto scanned harnesses and desktop apps.
 */
export function attachProcessInfo(harnesses, desktopInfo, procInfo) {
  if (!procInfo) return;
  for (const h of harnesses || []) {
    h.runtime = procInfo.byHarness.get(h.id) || { running: false, pidCount: 0, ramBytes: 0 };
  }
  for (const app of desktopInfo?.apps || []) {
    app.runtime = procInfo.byDesktop.get(app.id) || { running: false, pidCount: 0, ramBytes: 0 };
  }
}
