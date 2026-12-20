import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { getHostArch, readElfArch, evaluateArchMatch } from '../arch.js';
import { IS_WSL } from '../platform.js';
import { getPosixCommandPathDirs } from '../inventory-cache.js';
import { getEffectiveDesktopCatalog, LINUX_DESKTOP_SPECS } from './catalog.js';
import { withCompanionBinariesAsync } from './companions.js';
import {
  HOME,
  buildDesktopArchNote,
  buildStampDesktopApp,
  createAbortedDesktopResult,
  createUninstalledDesktopApp,
  readBoundedFileBuffer,
  readElectronFallbackVersion,
  yieldToEventLoop,
} from './shared.js';

const LINUX_DESKTOP_ENTRY_YIELD_BATCH = 16;
const LINUX_CATALOG_YIELD_BATCH = 4;
const MAX_DESKTOP_ENTRY_BYTES = 256 * 1024;
const DESKTOP_URL_HANDLER_FILE_RE = /(?:^|[-_.\s])(?:url|uri|scheme)[-_.\s]*handler(?:\.desktop|$|\b)/i;
const DESKTOP_URL_HANDLER_NAME_RE = /\b(?:url|uri|scheme)\s+handler\b/i;
const CLAUDE_CLI_NAME_RE = /\bclaude[-_\s]*(?:code|cli)\b/i;
const CLAUDE_CLI_SCHEME_RE = /\bx-scheme-handler\/claude-(?:cli|code)\b/i;
const CLAUDE_DESKTOP_GUI_HINT_RE = /\bclaude-desktop\b|com\.anthropic\.claude|\.asar\b|\belectron\b/i;
const SHELL_WRAPPER_BINS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish']);
const DESKTOP_WRAPPER_BINS = new Set(['flatpak', 'snap', 'env', 'xdg-open', ...SHELL_WRAPPER_BINS]);

const ZED_UNAMBIGUOUS_PATH_RE = /(?:^|\/)(?:opt\/zed|zed\.app|lib(?:exec)?\/zed|zed-editor|zeditor)(?:\/|$)/i;
const ZFS_SBIN_ZED_PATH_RE = /^\/(?:usr\/)?sbin\/zed\b/i;
const ZFS_DIR_PATH_RE = /\/zfs\//i;
const ZED_DESKTOP_RE = /(?:^|[-.])zed(?:\.desktop|$)|^zed\b/i;

/**
 * Parse a Linux XDG `.desktop` `Exec=` line, preserving double/single-quoted paths with spaces
 * and stripping standard desktop field codes (`%u`, `%U`, `%f`, `%F`, etc.).
 */
export function parseDesktopExecLine(rawLine) {
  if (typeof rawLine !== 'string') {
    return { execBin: null, execHasArgs: false, args: [] };
  }
  const line = rawLine.trim();
  if (!line) {
    return { execBin: null, execHasArgs: false, args: [] };
  }

  const tokens = [];
  let cur = '';
  let quote = null;
  let inToken = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < line.length) {
        const next = line[i + 1];
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          cur += next;
          i++;
          continue;
        }
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      cur += ch;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }

    if (ch === '\\' && i + 1 < line.length && /\s/.test(line[i + 1])) {
      cur += line[i + 1];
      inToken = true;
      i++;
      continue;
    }

    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(cur);
        cur = '';
        inToken = false;
      }
      continue;
    }

    cur += ch;
    inToken = true;
  }

  if (inToken) {
    tokens.push(cur);
  }

  const execBin = tokens.length > 0 && tokens[0] ? tokens[0] : null;
  // Strip only file/URL placeholders (%f/%F/%u/%U); preserve launcher-dependent codes (%k/%c/%i)
  // so selectLinuxDesktopEntry routes them through gio/gtk-launch rather than bypassing the launcher.
  const args = tokens.slice(1).filter((t) => !/^%[fFuU]$/.test(t));
  return {
    execBin,
    execHasArgs: args.length > 0,
    args,
  };
}

function getLinuxDesktopDirs(opts = {}) {
  const home = opts.home || HOME;
  return Array.isArray(opts.dirs)
    ? opts.dirs
    : [
        path.join(home, '.local', 'share', 'applications'),
        '/usr/local/share/applications',
        '/usr/share/applications',
        path.join(home, '.local', 'share', 'flatpak', 'exports', 'share', 'applications'),
        '/var/lib/flatpak/exports/share/applications',
        '/var/lib/snapd/desktop/applications',
      ];
}

function extractDesktopEntrySection(txt) {
  const lines = String(txt || '').split(/\r?\n/);
  let inEntry = false;
  let sawHeader = false;
  const sectionLines = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      sawHeader = true;
      if (trimmed === '[Desktop Entry]') {
        inEntry = true;
        continue;
      }
      if (inEntry) break;
      continue;
    }
    if (inEntry || !sawHeader) {
      sectionLines.push(line);
    }
  }
  return sectionLines.join('\n');
}

function isClaudeCliExecToken(token) {
  if (typeof token !== 'string' || !token.trim() || token.startsWith('-')) return false;
  const base = path.posix.basename(token.trim().replace(/\\/g, '/')).toLowerCase();
  return base === 'claude' || base === 'claude-code';
}

function isShellWrapperInvocation(execBase, execArgs) {
  if (SHELL_WRAPPER_BINS.has(execBase)) return true;
  if (execBase === 'env' && Array.isArray(execArgs)) {
    for (const arg of execArgs) {
      if (typeof arg !== 'string' || !arg.trim()) continue;
      const trimmed = arg.trim();
      if (trimmed.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(trimmed)) {
        continue;
      }
      const base = path.posix.basename(trimmed.replace(/\\/g, '/')).toLowerCase();
      return SHELL_WRAPPER_BINS.has(base);
    }
  }
  return false;
}

function isExcludedClaudeDesktopEntry(hit, execBase, isWrapperExec) {
  if (!hit) return true;
  if (hit.noDisplay === true || hit.terminal === true) return true;
  if (DESKTOP_URL_HANDLER_FILE_RE.test(hit.file || '') || DESKTOP_URL_HANDLER_NAME_RE.test(hit.name || '')) {
    return true;
  }
  if (CLAUDE_CLI_NAME_RE.test(hit.file || '') || CLAUDE_CLI_NAME_RE.test(hit.name || '')) return true;
  if (CLAUDE_CLI_SCHEME_RE.test(hit.mimeType || '')) return true;
  if (execBase === 'claude' || execBase === 'claude-code' || execBase === 'xdg-open') return true;
  const execArgs = Array.isArray(hit.execArgs) ? hit.execArgs : [];
  if (isShellWrapperInvocation(execBase, execArgs)) {
    const payload = execArgs.join(' ');
    if (!CLAUDE_DESKTOP_GUI_HINT_RE.test(payload)) {
      return true;
    }
  }
  if (isWrapperExec && execArgs.some((arg) => isClaudeCliExecToken(arg))) {
    return true;
  }
  return false;
}

function dedupeLinuxDesktopEntriesById(desktopEntries) {
  const seen = new Set();
  const deduped = [];
  for (const entry of desktopEntries) {
    if (!entry) continue;
    const key = typeof entry.file === 'string' && entry.file ? entry.file : entry.path;
    if (key) {
      if (seen.has(key)) continue;
      seen.add(key);
    }
    deduped.push(entry);
  }
  return deduped;
}

function parseLinuxDesktopEntryFile(dir, fileName, fsOps) {
  if (!fileName.endsWith('.desktop')) return null;
  const full = path.join(dir, fileName);
  try {
    const rawBuf = readBoundedFileBuffer(full, MAX_DESKTOP_ENTRY_BYTES, fsOps);
    if (!rawBuf) return null;
    const section = extractDesktopEntrySection(rawBuf.toString('utf8'));
    const execMatch = section.match(/^Exec=(.+)$/m);
    const nameMatch = section.match(/^Name=(.+)$/m);
    const mimeMatch = section.match(/^MimeType=(.+)$/m);
    const rawExecLine = execMatch ? execMatch[1].trim() : '';
    const { execBin, execHasArgs, args } = parseDesktopExecLine(rawExecLine);
    const noDisplay = /^NoDisplay\s*=\s*true\b/mi.test(section);
    const hidden = /^Hidden\s*=\s*true\b/mi.test(section);
    const terminal = /^Terminal\s*=\s*true\b/mi.test(section);
    const hasLauncherSettings =
      /^Path=\S/m.test(section) ||
      terminal ||
      /^DBusActivatable=true\b/mi.test(section) ||
      /^PrefersNonDefaultGPU=true\b/mi.test(section);
    return {
      file: fileName,
      path: full,
      name: nameMatch ? nameMatch[1].trim() : fileName,
      execBin,
      execArgs: args,
      execHasArgs: execHasArgs || hasLauncherSettings,
      noDisplay,
      hidden,
      terminal,
      mimeType: mimeMatch ? mimeMatch[1].trim() : '',
      source: dir.includes('flatpak') ? 'Flatpak' : dir.includes('snap') ? 'Snap' : 'Desktop (.desktop)',
    };
  } catch {
    return null;
  }
}

function scanLinuxDesktopEntries(opts = {}) {
  const signal = opts.signal || null;
  if (signal?.aborted) return [];
  const fsOps = opts.fs || fs;
  const dirs = getLinuxDesktopDirs(opts);
  const entries = [];
  for (const dir of dirs) {
    if (signal?.aborted) return [];
    try {
      if (!fsOps.existsSync(dir)) continue;
      for (const f of fsOps.readdirSync(dir)) {
        if (signal?.aborted) return [];
        const parsed = parseLinuxDesktopEntryFile(dir, f, fsOps);
        if (parsed) entries.push(parsed);
      }
    } catch { /* skip unreadable XDG applications directory */ }
  }
  return entries;
}

async function scanLinuxDesktopEntriesAsync(opts = {}) {
  const signal = opts.signal || null;
  if (signal?.aborted) return [];
  const fsOps = opts.fs || fs;
  const dirs = getLinuxDesktopDirs(opts);
  const entries = [];
  let workUnits = 0;
  for (const dir of dirs) {
    if (signal?.aborted) return [];
    if (workUnits > 0 && workUnits % LINUX_DESKTOP_ENTRY_YIELD_BATCH === 0) {
      await yieldToEventLoop();
      if (signal?.aborted) return [];
    }
    workUnits++;
    try {
      if (!fsOps.existsSync(dir)) continue;
      const files = fsOps.readdirSync(dir);
      for (const f of files) {
        if (signal?.aborted) return [];
        if (workUnits > 0 && workUnits % LINUX_DESKTOP_ENTRY_YIELD_BATCH === 0) {
          await yieldToEventLoop();
          if (signal?.aborted) return [];
        }
        workUnits++;
        const parsed = parseLinuxDesktopEntryFile(dir, f, fsOps);
        if (parsed) entries.push(parsed);
      }
    } catch { /* skip unreadable XDG applications directory */ }
  }
  return signal?.aborted ? [] : entries;
}

function resolveLinuxCommandOnPath(cmdName, pathEnv = process.env.PATH || '', fsOps = fs, opts = {}) {
  if (!cmdName || typeof cmdName !== 'string') return null;
  for (const dir of getPosixCommandPathDirs(pathEnv, opts)) {
    try {
      const p = path.posix.join(dir, cmdName);
      if (fsOps.existsSync(p) && fsOps.statSync(p).isFile()) {
        fsOps.accessSync(p, fs.constants.X_OK);
        return p;
      }
    } catch { /* ignore non-executable or inaccessible PATH candidate */ }
  }
  return null;
}

function isZfsDaemonPath(normalizedPath) {
  return ZFS_SBIN_ZED_PATH_RE.test(normalizedPath) || ZFS_DIR_PATH_RE.test(normalizedPath);
}

function isAmbiguousLinuxZedPath(binPath) {
  if (!binPath || typeof binPath !== 'string') return false;
  const normalized = binPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const base = path.posix.basename(normalized);
  if (base !== 'zed') return false;
  const dir = path.posix.dirname(normalized);
  return dir === '/usr/bin' || dir === '/bin' || dir === '/usr/sbin' || dir === '/sbin';
}

/**
 * Detect usr-merged Linux systems where `/usr/sbin` symlinks to `/usr/bin`.
 */
export function isUsrSbinMerged(fsOps = fs) {
  try {
    return fsOps.realpathSync('/usr/sbin') === fsOps.realpathSync('/usr/bin');
  } catch {
    return false;
  }
}

/**
 * Guard against the ZFS Event Daemon (`/usr/sbin/zed` or `/usr/bin/zed` on usr-merged Linux distros)
 * being misclassified as Zed Editor. Requires Zed-Editor-specific evidence for `/usr/bin/zed`.
 * @feature subprocess
 * @boundary Runs a candidate zed binary with shell: false to tell the editor apart from the ZFS Event Daemon.
 */
export function isLinuxZedEditorBinary(binPath, opts = {}) {
  const signal = opts.signal || null;
  if (signal?.aborted) return false;
  if (!binPath || typeof binPath !== 'string') return false;
  const fsOps = opts.fs || fs;
  const runSync = opts.spawnSync || spawnSync;
  const home = opts.home || HOME;

  let realPath = binPath;
  try {
    realPath = fsOps.realpathSync(binPath);
  } catch { /* fall back to literal binPath when realpath fails */ }
  const normReal = realPath.replace(/\\/g, '/');

  // Explicit ZFS or sbin daemon path is never Zed Editor
  if (isZfsDaemonPath(normReal)) return false;
  // Unambiguous Zed Editor install target (e.g. /opt/zed, zed.app, /usr/libexec/zed-editor, zeditor)
  if (ZED_UNAMBIGUOUS_PATH_RE.test(normReal)) return true;

  // Non-`zed` binaries (e.g. `zeditor`) do not collide with ZFS Event Daemon
  const baseName = path.posix.basename(binPath.replace(/\\/g, '/'));
  if (baseName !== 'zed') return true;

  // Only guard ambiguous `/usr/bin/zed` (or `/bin/zed`, `/usr/sbin/zed`, `/sbin/zed`) paths
  const ambiguous = isAmbiguousLinuxZedPath(binPath) || isAmbiguousLinuxZedPath(normReal);
  if (!ambiguous) return true;

  // Inspect wrapper script header if it is a shell/launcher script
  try {
    const fd = fsOps.openSync(binPath, 'r');
    try {
      const buf = Buffer.alloc(512);
      const n = fsOps.readSync(fd, buf, 0, 512, 0);
      const head = buf.toString('utf8', 0, n);
      if (head.startsWith('#!')) {
        if (/\bzfs\b/i.test(head)) return false;
        if (/zed-editor|zed\.app|\/opt\/zed|zeditor/i.test(head)) return true;
      }
    } finally {
      try { fsOps.closeSync(fd); } catch { /* best-effort fd cleanup */ }
    }
  } catch { /* ignore unreadable header; continue to version/marker checks */ }

  // Metadata-only callers (the read-only MCP server) never execute the binary. With no positive
  // evidence left to gather, an ambiguous `zed` path fails closed and is reported as not Zed Editor.
  if (opts.noExec === true) return false;
  // Probe `zed --version` (Zed Editor outputs "Zed <version>"; ZFS Event Daemon rejects `--version` or prints ZFS/Usage)
  if (signal?.aborted) return false;
  let versionRejectedByUsage = false;
  try {
    const res = runSync(binPath, ['--version'], {
      encoding: 'utf8',
      timeout: 1500,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const combined = `${res?.stdout || ''}\n${res?.stderr || ''}`.trim();
    if (/\bzfs\b|zfs event daemon/i.test(combined)) return false;
    if (!res?.error && res?.status === 0 && /\bZed\b/.test(combined)) {
      return true;
    }
    if (
      !res?.error &&
      res?.status !== 0 &&
      /invalid option|unrecognized option|illegal option|usage:\s*zed\b/i.test(combined)
    ) {
      versionRejectedByUsage = true;
    }
  } catch { /* ignore spawn error; fall through to desktop/marker checks */ }

  // Reject if `--version` explicitly behaved like ZFS Event Daemon getopt usage failure
  if (versionRejectedByUsage || signal?.aborted) return false;

  // Require Zed-Editor-specific desktop entry or installation marker evidence
  const entries = Array.isArray(opts.desktopEntries)
    ? opts.desktopEntries
    : scanLinuxDesktopEntries({ signal, fs: fsOps, home });
  if (signal?.aborted) return false;
  const hasZedDesktop = entries.some((e) => {
    if (!e || /\bzfs\b/i.test(e.name || '') || /\bzfs\b/i.test(e.file || '')) return false;
    if (e.execBin && isZfsDaemonPath(String(e.execBin).replace(/\\/g, '/'))) return false;
    const matchesNameOrFile = ZED_DESKTOP_RE.test(e.file || '') || ZED_DESKTOP_RE.test(e.name || '');
    if (!matchesNameOrFile) return false;
    // Ignore Flatpak/Snap sandbox entries as proof that host `/usr/bin/zed` is Zed Editor
    if (e.source === 'Flatpak' || e.source === 'Snap') return false;
    return true;
  });
  if (hasZedDesktop) return true;

  const normHome = home.replace(/\\/g, '/');
  const markerPaths = [
    '/opt/zed',
    '/opt/zed.app',
    '/usr/lib/zed',
    '/usr/libexec/zed-editor',
    path.posix.join(normHome, '.local', 'share', 'zed'),
    path.posix.join(normHome, '.local', 'zed.app'),
    path.posix.join(normHome, '.local', 'bin', 'zed'),
  ];
  for (const marker of markerPaths) {
    if (signal?.aborted) return false;
    try {
      if (fsOps.existsSync(marker)) return true;
    } catch { /* skip inaccessible marker path */ }
  }

  return false;
}

export function selectLinuxDesktopEntry(entryId, spec, desktopEntries = [], opts = {}) {
  const signal = opts.signal || null;
  if (signal?.aborted) return null;
  if (!spec?.desktopRe || !Array.isArray(desktopEntries)) return null;
  const fsOps = opts.fs || fs;
  const verifyZedBinary = typeof opts.verifyZedBinary === 'function' ? opts.verifyZedBinary : isLinuxZedEditorBinary;

  const effectiveEntries = dedupeLinuxDesktopEntriesById(desktopEntries);
  for (const hit of effectiveEntries) {
    if (signal?.aborted) return null;
    if (!hit) continue;
    if (hit.hidden === true) {
      continue;
    }
    if (entryId === 'zed-editor' && (/\bzfs\b/i.test(hit.name || '') || /\bzfs\b/i.test(hit.file || ''))) {
      continue;
    }
    if (!spec.desktopRe.test(hit.file || '') && !spec.desktopRe.test(hit.name || '')) {
      continue;
    }

    const execBase = hit.execBin ? path.posix.basename(String(hit.execBin).replace(/\\/g, '/')).toLowerCase() : '';
    const isWrapperExec = DESKTOP_WRAPPER_BINS.has(execBase);
    if (entryId === 'claude-desktop' && isExcludedClaudeDesktopEntry(hit, execBase, isWrapperExec)) {
      continue;
    }
    let existsExec = false;
    if (!isWrapperExec && hit.execBin) {
      try {
        existsExec = Boolean(fsOps.existsSync(hit.execBin));
      } catch { /* treat unreadable exec path as missing */ }
    }
    const verifiedExe = existsExec ? hit.execBin : null;

    if (entryId === 'zed-editor' && !isWrapperExec && hit.execBin) {
      const normExec = String(hit.execBin).replace(/\\/g, '/');
      const zedCheckTarget =
        verifiedExe ||
        (normExec.startsWith('/') ? normExec : resolveLinuxCommandOnPath(normExec, opts.pathEnv, fsOps, { isWsl: opts.isWsl, cwd: opts.cwd }));
      if (
        zedCheckTarget &&
        !verifyZedBinary(zedCheckTarget, {
          fs: fsOps,
          spawnSync: opts.spawnSync,
          noExec: opts.noExec,
          home: opts.home,
          desktopEntries: desktopEntries.filter((other) => other !== hit),
          signal,
        })
      ) {
        if (signal?.aborted) return null;
        // Positively rejected (e.g. ZFS Event Daemon `/usr/sbin/zed` or `/usr/bin/zed`):
        // discard this .desktop entry completely and continue looking for a valid launcher.
        continue;
      }
    }

    const hasDirectNoArgsExe = Boolean(verifiedExe && !hit.execHasArgs);
    return {
      hit,
      desktopEntryPath: hit.path,
      needsDesktopLauncher: !hasDirectNoArgsExe,
      // Keep verified absolute executable for ELF arch & version inspection even when launching via .desktop
      inspectBin: verifiedExe,
      foundBin: verifiedExe || hit.path,
      source: hit.source,
    };
  }
  return null;
}

/**
 * Evaluate Linux desktop app binary architecture without assuming native hostArch
 * when ELF inspection is unavailable (e.g. Flatpak/Snap/.desktop or shell wrappers).
 */
export function evaluateLinuxDesktopArch(inspectBin, hostArch = getHostArch(), readElfFn = readElfArch, opts = {}) {
  const elfArch = inspectBin && !inspectBin.endsWith('.desktop') ? readElfFn(inspectBin) : null;
  return evaluateArchMatch(elfArch || null, hostArch, { ...opts, platform: 'linux' });
}

export async function scanLinuxDesktopApps(opts = {}) {
  const signal = opts.signal || null;
  if (signal?.aborted) return createAbortedDesktopResult();

  const fsOps = opts.fs || fs;
  const home = opts.home || HOME;
  const hostArch = opts.hostArch || getHostArch();
  const readElfFn = typeof opts.readElfArch === 'function' ? opts.readElfArch : readElfArch;
  const desktopEntries = await scanLinuxDesktopEntriesAsync({ signal, fs: fsOps, home, dirs: opts.desktopDirs });
  if (signal?.aborted) return createAbortedDesktopResult();

  const pathEnv = opts.pathEnv !== undefined ? opts.pathEnv : process.env.PATH || '';
  const isWsl = typeof opts.isWsl === 'boolean' ? opts.isWsl : IS_WSL;
  const gtkLaunchPath = resolveLinuxCommandOnPath('gtk-launch', pathEnv, fsOps, { isWsl, cwd: opts.cwd });
  const gioPath = resolveLinuxCommandOnPath('gio', pathEnv, fsOps, { isWsl, cwd: opts.cwd });
  const hasGtkLaunch = Boolean(gtkLaunchPath);
  const hasGio = Boolean(gioPath);
  const catalog = Array.isArray(opts.catalog) ? opts.catalog : getEffectiveDesktopCatalog({ ...opts, platform: 'linux' });

  const apps = [];
  for (let i = 0; i < catalog.length; i++) {
    if (signal?.aborted) return createAbortedDesktopResult();
    if (i > 0 && i % LINUX_CATALOG_YIELD_BATCH === 0) {
      await yieldToEventLoop();
      if (signal?.aborted) return createAbortedDesktopResult();
    }
    const entry = catalog[i];
    // Registry-defined apps (#637) carry their own spec.
    const spec = entry.linuxSpec || LINUX_DESKTOP_SPECS[entry.id];
    let foundBin = null;
    let inspectBin = null;
    let desktopEntryPath = null;
    let needsDesktopLauncher = false;
    let source = null;

    // The spec, then its edition fallback (VS Code Insiders) when the stable app is not found.
    for (const layer of spec ? [spec, spec.edition].filter(Boolean) : []) {
      if (foundBin) break;
      for (const b of layer.bins || []) {
        if (signal?.aborted) return createAbortedDesktopResult();
        try {
          if (fsOps.existsSync(b) && fsOps.statSync(b).isFile()) {
            if (
              entry.id === 'zed-editor' &&
              !isLinuxZedEditorBinary(b, {
                desktopEntries,
                fs: fsOps,
                spawnSync: opts.spawnSync,
                noExec: opts.noExec,
                home,
                signal,
              })
            ) {
              if (signal?.aborted) return createAbortedDesktopResult();
              continue;
            }
            foundBin = b;
            inspectBin = b;
            source = b.includes('snap') ? 'Snap' : b.endsWith('.AppImage') ? 'AppImage' : 'Linux binary';
            break;
          }
        } catch { /* skip inaccessible Linux binary candidate */ }
      }
      if (!foundBin && layer.desktopRe) {
        const selected = selectLinuxDesktopEntry(entry.id, layer, desktopEntries, {
          fs: fsOps,
          spawnSync: opts.spawnSync,
          noExec: opts.noExec,
          home,
          pathEnv,
          isWsl,
          cwd: opts.cwd,
          signal,
        });
        if (signal?.aborted) return createAbortedDesktopResult();
        if (selected) {
          desktopEntryPath = selected.desktopEntryPath;
          needsDesktopLauncher = selected.needsDesktopLauncher;
          inspectBin = selected.inspectBin;
          foundBin = selected.foundBin;
          source = selected.source;
        }
      }
    }

    if (signal?.aborted) return createAbortedDesktopResult();

    if (foundBin) {
      const archEval = evaluateLinuxDesktopArch(
        inspectBin,
        hostArch,
        readElfFn,
        typeof opts.linuxX64EmulationSupported === 'boolean'
          ? { linuxX64EmulationSupported: opts.linuxX64EmulationSupported }
          : {}
      );
      const fallbackVer = inspectBin ? readElectronFallbackVersion(inspectBin, fsOps) : null;
      const useDesktopLauncher = Boolean(desktopEntryPath && needsDesktopLauncher);
      let launchAction = null;
      if (useDesktopLauncher) {
        // Prefer `gio launch` with the exact discovered .desktop path (works even when Flatpak/Snap dirs
        // aren't in XDG_DATA_DIRS); fall back to `gtk-launch` by desktop ID.
        if (hasGio) {
          launchAction = { type: 'cmd', cmd: isWsl ? gioPath : 'gio', args: ['launch', desktopEntryPath], label: `Launch ${entry.name}` };
        } else if (hasGtkLaunch) {
          launchAction = { type: 'cmd', cmd: isWsl ? gtkLaunchPath : 'gtk-launch', args: [path.basename(desktopEntryPath, '.desktop')], label: `Launch ${entry.name}` };
        }
      } else if (inspectBin && !inspectBin.endsWith('.desktop')) {
        launchAction = { type: 'exe', exePath: inspectBin, label: `Launch ${entry.name}` };
      }
      const archNote = buildDesktopArchNote(entry, archEval, { platform: 'linux' });
      apps.push({
        ...entry,
        installed: true,
        version: fallbackVer || 'installed',
        source: source || 'Linux',
        installPath: foundBin,
        arch: archEval.arch,
        hostArch: archEval.hostArch,
        archStatus: archEval.status,
        archMismatch: archEval.mismatch,
        archLabel: archEval.label,
        archNote,
        arm64Note: archNote,
        launchAction,
      });
      continue;
    }

    // Hermes desktop local build stamp on Linux (~/.hermes/desktop-build-stamp.json)
    const linuxStamp = entry.id === 'hermes-desktop' ? path.join(home, '.hermes', 'desktop-build-stamp.json') : null;
    if (linuxStamp && fsOps.existsSync(linuxStamp)) {
      apps.push(buildStampDesktopApp(entry, linuxStamp, hostArch, fsOps));
      continue;
    }

    apps.push(createUninstalledDesktopApp(entry, hostArch));
  }

  const finalApps = await withCompanionBinariesAsync(apps, {
    platform: 'linux',
    fs: fsOps,
    home,
    hostArch,
    readElfArch: readElfFn,
    linuxX64EmulationSupported: opts.linuxX64EmulationSupported,
    pathEnv,
    isWsl,
    cwd: opts.cwd,
    env: opts.env,
    sandboxRoot: opts.sandboxRoot,
    spawnSync: opts.spawnSync,
    noExec: opts.noExec,
    signal,
  });
  if (signal?.aborted) return createAbortedDesktopResult();

  return {
    apps: finalApps,
    installed: finalApps.filter((a) => a.installed),
    appxAvailable: true,
  };
}
