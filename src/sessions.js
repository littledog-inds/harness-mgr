import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { IS_WIN, IS_MAC, IS_WSL } from './platform.js';
import { isWslInteropDir, resolveWslPathEntry } from './inventory-cache.js';
import {
  buildSafeCmdBatchArgs,
  formatBytes,
  resolveWindowsCmdExe,
  resolveWindowsCommand,
  resolveWindowsNpmNodeShim,
} from './updater.js';

export { resolveWindowsNpmNodeShim };

const POSIX_SAFE_ARG_RE = /^[A-Za-z0-9_./:-]+$/;
const PS_SAFE_ARG_RE = /^[A-Za-z0-9_.:/\\-]+$/;
const PS_SAFE_CMD_RE = /^[A-Za-z0-9_.:/\\][A-Za-z0-9_.:/\\-]*$/;
const PS_CONCAT_SPECIAL_RE = /(\r\n|\r|\n|[\u2018\u2019\u201A\u201B])/;

function quotePosixShellArg(arg) {
  const s = String(arg ?? '').replace(/\0/g, '');
  if (s.length > 0 && POSIX_SAFE_ARG_RE.test(s)) return s;
  if (/[\r\n]/.test(s)) {
    const escaped = s
      .replace(/\\/g, '\\\\')
      .replace(/'/g, "\\'")
      .replace(/\r/g, '\\r')
      .replace(/\n/g, '\\n');
    return `$'${escaped}'`;
  }
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Quote a single CLI argument/path for PowerShell using single quotes (`'...'` with `'` doubled to `''`),
 * which never expands `$`, `%VAR%`, or backticks. Embedded CR/LF and PowerShell Unicode smart single-quote
 * delimiters (`\u2018`, `\u2019`, `\u201A`, `\u201B`) are emitted via safe PowerShell string concatenation
 * so pasting can never break out of quotes or trigger premature command execution.
 */
function quotePowerShellArg(arg, { isCommand = false } = {}) {
  const s = String(arg ?? '').replace(/\0/g, '');
  const safeRe = isCommand ? PS_SAFE_CMD_RE : PS_SAFE_ARG_RE;
  if (s.length > 0 && safeRe.test(s)) return s;
  if (PS_CONCAT_SPECIAL_RE.test(s)) {
    const parts = s
      .split(PS_CONCAT_SPECIAL_RE)
      .filter(Boolean)
      .map((part) => {
        if (part === '\r\n') return '"`r`n"';
        if (part === '\r') return '"`r"';
        if (part === '\n') return '"`n"';
        if (part === '\u2018') return '[char]0x2018';
        if (part === '\u2019') return '[char]0x2019';
        if (part === '\u201A') return '[char]0x201A';
        if (part === '\u201B') return '[char]0x201B';
        return `'${part.replace(/'/g, "''")}'`;
      });
    // Ensure LHS is always a PowerShell [string] so `[char] + [char]` never performs numeric addition.
    if (parts.length > 0 && parts[0].startsWith('[char]')) {
      parts.unshift("''");
    }
    return `(${parts.join(' + ')})`;
  }
  return `'${s.replace(/'/g, "''")}'`;
}

/**
 * Quote a single CLI argument/path for copy-pasteable manual shell commands
 * (PowerShell on Windows, POSIX sh/bash/zsh on Unix).
 */
export function quoteShellArg(arg, platform = process.platform) {
  return platform === 'win32' ? quotePowerShellArg(arg) : quotePosixShellArg(arg);
}

/**
 * Format a copy-pasteable manual resume command string with strict shell quoting
 * (PowerShell on Windows: `Set-Location -LiteralPath '...'; & '...' '...'`;
 * POSIX shell on Unix: `cd '...' && ...`).
 */
export function formatManualResumeCommand(cmd, args = [], opts = {}) {
  const platform = opts.platform || process.platform;
  const isWin = platform === 'win32';
  const safeArgs = Array.isArray(args) ? args : [];
  const cwd = opts.cwd ? String(opts.cwd).replace(/\0/g, '') : null;

  if (isWin) {
    const quotedCmd = quotePowerShellArg(cmd, { isCommand: true });
    const quotedArgs = safeArgs.map((a) => quotePowerShellArg(a));
    const invoke = `& ${[quotedCmd, ...quotedArgs].join(' ')}`;
    if (cwd) {
      return `Set-Location -LiteralPath ${quotePowerShellArg(cwd)}; ${invoke}`;
    }
    return invoke;
  }

  const invoke = [quotePosixShellArg(cmd), ...safeArgs.map((a) => quotePosixShellArg(a))].join(' ');
  if (cwd) {
    return `cd ${quotePosixShellArg(cwd)} && ${invoke}`;
  }
  return invoke;
}

const HOME = os.homedir();
const LOCAL_APPDATA = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
const HERMES_HOME = IS_WIN ? path.join(LOCAL_APPDATA, 'hermes') : path.join(HOME, '.hermes');

const DEFAULT_FOOTPRINT_MAX_DEPTH = 4;
const DEFAULT_FOOTPRINT_MAX_ENTRIES_PER_HARNESS = 4000;
const DEFAULT_FOOTPRINT_MAX_TOTAL_ENTRIES = 16000;
const FOOTPRINT_YIELD_INTERVAL = 64;

/**
 * Format a disk footprint byte count, marking entry-capped (`≥ X` / `>= X`) or unscanned
 * measurements so partial totals are never displayed as exact.
 *
 * @param {number | null | undefined} bytes
 * @param {{ capped?: boolean, unscanned?: boolean, ascii?: boolean }} [opts]
 * @returns {string}
 */
export function formatDiskFootprint(bytes, { capped = false, unscanned = false, ascii = false } = {}) {
  if (unscanned || bytes === null || bytes === undefined) {
    return 'unscanned (cap reached)';
  }
  const formatted = formatBytes(bytes);
  if (capped) {
    return `${ascii ? '>=' : '≥'} ${formatted}`;
  }
  return formatted;
}

/**
 * Returns true when a harness has existing prunable cache directories — including when
 * disk footprint scanning was entry-capped or unscanned (`cacheBytes` is 0 or null).
 *
 * @param {any} harness
 * @returns {boolean}
 */
export function hasPrunableHarnessCache(harness) {
  if (!harness || typeof harness !== 'object') return false;
  const dirs = Array.isArray(harness.cacheDirs) ? harness.cacheDirs : [];
  if (dirs.length === 0) return false;
  return Boolean(
    (typeof harness.cacheBytes === 'number' && harness.cacheBytes > 0) ||
      harness.diskFootprintCapped ||
      harness.diskFootprintUnscanned
  );
}

function normalizePathForCompare(p) {
  const resolved = path.resolve(p);
  return IS_WIN ? resolved.toLowerCase() : resolved;
}

function yieldFootprintTick(signal = null) {
  return new Promise(/** @param {(value?: any) => void} resolve */ (resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    let handle = null;
    const onAbort = () => {
      if (handle !== null) {
        clearImmediate(handle);
        handle = null;
      }
      resolve();
    };
    if (signal) {
      signal.addEventListener?.('abort', onAbort, { once: true });
    }
    handle = setImmediate(() => {
      handle = null;
      if (signal) {
        try {
          signal.removeEventListener?.('abort', onAbort);
        } catch {}
      }
      resolve();
    });
  });
}

function dirSizeBounded(target, maxDepth = DEFAULT_FOOTPRINT_MAX_DEPTH, excludedDirs = null) {
  try {
    if (excludedDirs && excludedDirs.size > 0 && excludedDirs.has(normalizePathForCompare(target))) {
      return 0;
    }
    const st = fs.lstatSync(target);
    if (!st.isDirectory()) return st.size;
    if (maxDepth <= 0) return 0;
    let total = 0;
    for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
      total += dirSizeBounded(path.join(target, entry.name), maxDepth - 1, excludedDirs);
    }
    return total;
  } catch {
    return 0;
  }
}

function resolveFootprintOptions(opts = {}) {
  const maxDepth =
    Number.isFinite(Number(opts?.maxDepth)) && Number(opts.maxDepth) >= 0
      ? Math.floor(Number(opts.maxDepth))
      : DEFAULT_FOOTPRINT_MAX_DEPTH;
  const maxEntriesPerHarness =
    Number.isFinite(Number(opts?.maxEntriesPerHarness)) && Number(opts.maxEntriesPerHarness) >= 1
      ? Math.floor(Number(opts.maxEntriesPerHarness))
      : DEFAULT_FOOTPRINT_MAX_ENTRIES_PER_HARNESS;
  const maxTotalEntries =
    Number.isFinite(Number(opts?.maxTotalEntries)) && Number(opts.maxTotalEntries) >= 1
      ? Math.floor(Number(opts.maxTotalEntries))
      : DEFAULT_FOOTPRINT_MAX_TOTAL_ENTRIES;
  return { maxDepth, maxEntriesPerHarness, maxTotalEntries };
}

function prepareHarnessFootprintSpec(spec) {
  const excludedDirs = new Set();
  for (const ex of spec.excludeDataSubdirs || []) {
    if (typeof ex === 'string' && ex.trim()) {
      excludedDirs.add(normalizePathForCompare(ex));
    }
  }

  const cacheDirsOrdered = [];
  const cacheMetaByNorm = new Map();
  for (const c of spec.cacheDirs || []) {
    if (typeof c !== 'string' || !c.trim()) continue;
    const norm = normalizePathForCompare(c);
    if (!cacheMetaByNorm.has(norm)) {
      const meta = { dir: c, norm, bytes: 0, visited: false, scanned: false, capped: false };
      cacheMetaByNorm.set(norm, meta);
      cacheDirsOrdered.push(meta);
    }
  }

  // Deduplicate and order dataDirs shallowest-first so nested dataDirs are never walked twice
  const dataDirMap = new Map();
  for (const d of spec.dataDirs || []) {
    if (typeof d !== 'string' || !d.trim()) continue;
    const norm = normalizePathForCompare(d);
    if (!dataDirMap.has(norm)) {
      dataDirMap.set(norm, { dir: d, norm });
    }
  }
  const dataDirsOrdered = [...dataDirMap.values()].sort((a, b) => a.norm.length - b.norm.length);
  const dataDirNormSet = new Set(dataDirMap.keys());

  return { excludedDirs, cacheDirsOrdered, cacheMetaByNorm, dataDirsOrdered, dataDirNormSet };
}

function walkFootprintRootSync(
  rootDir,
  rootNorm,
  {
    isDataRoot,
    maxDepth,
    excludedDirs,
    cacheMetaByNorm,
    dataDirNormSet,
    visitedDirs,
    counters,
    fsOps,
  }
) {
  if (isDataRoot && excludedDirs.has(rootNorm)) {
    return { existed: false, dataBytes: 0, cacheBytes: 0 };
  }
  if (visitedDirs.has(rootNorm)) {
    return { existed: false, dataBytes: 0, cacheBytes: 0 };
  }

  let rootStat;
  try {
    rootStat = fsOps.lstatSync(rootDir);
  } catch {
    return { existed: false, dataBytes: 0, cacheBytes: 0 };
  }

  const rootCacheMeta = cacheMetaByNorm.get(rootNorm) || null;
  if (rootCacheMeta) {
    rootCacheMeta.visited = true;
  }

  if (!rootStat.isDirectory()) {
    const sz = rootStat.size || 0;
    if (rootCacheMeta) rootCacheMeta.bytes += sz;
    return {
      existed: true,
      dataBytes: isDataRoot ? sz : 0,
      cacheBytes: rootCacheMeta ? sz : 0,
    };
  }

  const initialCacheNorms = rootCacheMeta ? [rootNorm] : [];
  const stack = [
    {
      dir: rootDir,
      norm: rootNorm,
      dataDepthLeft: isDataRoot ? maxDepth : 0,
      cacheDepthLeft: rootCacheMeta ? maxDepth : 0,
      activeCacheNorms: initialCacheNorms,
    },
  ];

  let dataBytes = 0;
  let cacheBytes = 0;

  const markCachesCapped = (frames) => {
    for (const f of frames) {
      for (const cn of f?.activeCacheNorms || []) {
        const cm = cacheMetaByNorm.get(cn);
        if (cm) cm.capped = true;
      }
    }
  };

  while (stack.length > 0) {
    if (counters.exhausted()) {
      counters.capped = true;
      markCachesCapped(stack);
      break;
    }

    const frame = stack.pop();
    if (isDataRoot && excludedDirs.has(frame.norm)) continue;
    if (visitedDirs.has(frame.norm)) continue;
    visitedDirs.add(frame.norm);

    const canDescendData = isDataRoot && frame.dataDepthLeft > 0;
    const canDescendCache = frame.activeCacheNorms.length > 0 && frame.cacheDepthLeft > 0;
    if (!canDescendData && !canDescendCache) continue;

    const processEntry = (entry) => {
      const full = path.join(frame.dir, entry.name);
      const normFull = normalizePathForCompare(full);
      if (isDataRoot && excludedDirs.has(normFull)) return;

      counters.harnessEntries += 1;
      counters.totalEntries += 1;

      if (entry.isSymbolicLink() || !entry.isDirectory()) {
        let sz = 0;
        try {
          const st = fsOps.lstatSync(full);
          if (!st.isDirectory()) {
            sz = st.size || 0;
          }
        } catch {}
        if (canDescendData) {
          dataBytes += sz;
        }
        if (canDescendCache) {
          cacheBytes += sz;
          for (const cn of frame.activeCacheNorms) {
            const cm = cacheMetaByNorm.get(cn);
            if (cm) cm.bytes += sz;
          }
        }
        return;
      }

      const matchedCache = cacheMetaByNorm.get(normFull) || null;
      let nextCacheNorms = frame.activeCacheNorms;
      let nextCacheDepth = frame.cacheDepthLeft > 0 ? frame.cacheDepthLeft - 1 : 0;
      if (matchedCache) {
        matchedCache.visited = true;
        if (!nextCacheNorms.includes(normFull)) {
          nextCacheNorms = [...nextCacheNorms, normFull];
        }
        nextCacheDepth = Math.max(nextCacheDepth, maxDepth);
      }
      const isNestedDataRoot = isDataRoot && dataDirNormSet && dataDirNormSet.has(normFull);
      const nextDataDepth = isNestedDataRoot
        ? maxDepth
        : frame.dataDepthLeft > 0
          ? frame.dataDepthLeft - 1
          : 0;

      if ((isDataRoot && nextDataDepth > 0) || (nextCacheNorms.length > 0 && nextCacheDepth > 0)) {
        stack.push({
          dir: full,
          norm: normFull,
          dataDepthLeft: nextDataDepth,
          cacheDepthLeft: nextCacheDepth,
          activeCacheNorms: nextCacheNorms,
        });
      }
    };

    let frameHitCap = false;
    if (typeof fsOps.opendirSync === 'function') {
      let dirHandle = null;
      try {
        dirHandle = fsOps.opendirSync(frame.dir);
        while (true) {
          if (counters.exhausted()) {
            counters.capped = true;
            frameHitCap = true;
            break;
          }
          const entry = dirHandle.readSync();
          if (entry === null) break;
          processEntry(entry);
        }
      } catch {
        continue;
      } finally {
        if (dirHandle) {
          try {
            dirHandle.closeSync();
          } catch {}
        }
      }
    } else {
      let entries;
      try {
        entries = fsOps.readdirSync(frame.dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (counters.exhausted()) {
          counters.capped = true;
          frameHitCap = true;
          break;
        }
        processEntry(entry);
      }
    }
    if (frameHitCap) {
      markCachesCapped([frame, ...stack]);
    } else {
      const frameCacheMeta = cacheMetaByNorm.get(frame.norm);
      if (frameCacheMeta) frameCacheMeta.scanned = true;
    }
  }

  return { existed: true, dataBytes, cacheBytes };
}

async function walkFootprintRootAsync(
  rootDir,
  rootNorm,
  {
    isDataRoot,
    maxDepth,
    excludedDirs,
    cacheMetaByNorm,
    dataDirNormSet,
    visitedDirs,
    counters,
    fsp,
    signal,
  }
) {
  if (signal?.aborted) {
    return { existed: false, dataBytes: 0, cacheBytes: 0, aborted: true };
  }
  if (isDataRoot && excludedDirs.has(rootNorm)) {
    return { existed: false, dataBytes: 0, cacheBytes: 0, aborted: false };
  }
  if (visitedDirs.has(rootNorm)) {
    return { existed: false, dataBytes: 0, cacheBytes: 0, aborted: false };
  }

  let rootStat;
  try {
    rootStat = await fsp.lstat(rootDir);
  } catch {
    return { existed: false, dataBytes: 0, cacheBytes: 0, aborted: Boolean(signal?.aborted) };
  }
  if (signal?.aborted) {
    return { existed: false, dataBytes: 0, cacheBytes: 0, aborted: true };
  }

  const rootCacheMeta = cacheMetaByNorm.get(rootNorm) || null;
  if (rootCacheMeta) {
    rootCacheMeta.visited = true;
  }

  if (!rootStat.isDirectory()) {
    const sz = rootStat.size || 0;
    if (rootCacheMeta) rootCacheMeta.bytes += sz;
    return {
      existed: true,
      dataBytes: isDataRoot ? sz : 0,
      cacheBytes: rootCacheMeta ? sz : 0,
      aborted: false,
    };
  }

  const initialCacheNorms = rootCacheMeta ? [rootNorm] : [];
  const stack = [
    {
      dir: rootDir,
      norm: rootNorm,
      dataDepthLeft: isDataRoot ? maxDepth : 0,
      cacheDepthLeft: rootCacheMeta ? maxDepth : 0,
      activeCacheNorms: initialCacheNorms,
    },
  ];

  let dataBytes = 0;
  let cacheBytes = 0;

  const markCachesCapped = (frames) => {
    for (const f of frames) {
      for (const cn of f?.activeCacheNorms || []) {
        const cm = cacheMetaByNorm.get(cn);
        if (cm) cm.capped = true;
      }
    }
  };

  while (stack.length > 0) {
    if (signal?.aborted) {
      return { existed: true, dataBytes, cacheBytes, aborted: true };
    }
    if (counters.exhausted()) {
      counters.capped = true;
      markCachesCapped(stack);
      break;
    }

    const frame = stack.pop();
    if (isDataRoot && excludedDirs.has(frame.norm)) continue;
    if (visitedDirs.has(frame.norm)) continue;
    visitedDirs.add(frame.norm);

    const canDescendData = isDataRoot && frame.dataDepthLeft > 0;
    const canDescendCache = frame.activeCacheNorms.length > 0 && frame.cacheDepthLeft > 0;
    if (!canDescendData && !canDescendCache) continue;

    const processEntryAsync = async (entry) => {
      const full = path.join(frame.dir, entry.name);
      const normFull = normalizePathForCompare(full);
      if (isDataRoot && excludedDirs.has(normFull)) return false;

      counters.harnessEntries += 1;
      counters.totalEntries += 1;

      if (counters.totalEntries % FOOTPRINT_YIELD_INTERVAL === 0) {
        await yieldFootprintTick(signal);
        if (signal?.aborted) return true;
      }

      if (entry.isSymbolicLink() || !entry.isDirectory()) {
        let sz = 0;
        try {
          const st = await fsp.lstat(full);
          if (!st.isDirectory()) {
            sz = st.size || 0;
          }
        } catch {}
        if (signal?.aborted) return true;
        if (canDescendData) {
          dataBytes += sz;
        }
        if (canDescendCache) {
          cacheBytes += sz;
          for (const cn of frame.activeCacheNorms) {
            const cm = cacheMetaByNorm.get(cn);
            if (cm) cm.bytes += sz;
          }
        }
        return false;
      }

      const matchedCache = cacheMetaByNorm.get(normFull) || null;
      let nextCacheNorms = frame.activeCacheNorms;
      let nextCacheDepth = frame.cacheDepthLeft > 0 ? frame.cacheDepthLeft - 1 : 0;
      if (matchedCache) {
        matchedCache.visited = true;
        if (!nextCacheNorms.includes(normFull)) {
          nextCacheNorms = [...nextCacheNorms, normFull];
        }
        nextCacheDepth = Math.max(nextCacheDepth, maxDepth);
      }
      const isNestedDataRoot = isDataRoot && dataDirNormSet && dataDirNormSet.has(normFull);
      const nextDataDepth = isNestedDataRoot
        ? maxDepth
        : frame.dataDepthLeft > 0
          ? frame.dataDepthLeft - 1
          : 0;

      if ((isDataRoot && nextDataDepth > 0) || (nextCacheNorms.length > 0 && nextCacheDepth > 0)) {
        stack.push({
          dir: full,
          norm: normFull,
          dataDepthLeft: nextDataDepth,
          cacheDepthLeft: nextCacheDepth,
          activeCacheNorms: nextCacheNorms,
        });
      }
      return false;
    };

    let frameHitCap = false;
    if (typeof fsp.opendir === 'function') {
      let dirHandle = null;
      try {
        dirHandle = await fsp.opendir(frame.dir);
        while (true) {
          if (signal?.aborted) {
            return { existed: true, dataBytes, cacheBytes, aborted: true };
          }
          if (counters.exhausted()) {
            counters.capped = true;
            frameHitCap = true;
            break;
          }
          const entry = await dirHandle.read();
          if (entry === null) break;
          if (signal?.aborted) {
            return { existed: true, dataBytes, cacheBytes, aborted: true };
          }
          const aborted = await processEntryAsync(entry);
          if (aborted || signal?.aborted) {
            return { existed: true, dataBytes, cacheBytes, aborted: true };
          }
        }
      } catch {
        continue;
      } finally {
        if (dirHandle) {
          try {
            await dirHandle.close();
          } catch {}
        }
      }
    } else {
      let entries;
      try {
        entries = await fsp.readdir(frame.dir, { withFileTypes: true });
      } catch {
        continue;
      }
      if (signal?.aborted) {
        return { existed: true, dataBytes, cacheBytes, aborted: true };
      }
      for (const entry of entries) {
        if (signal?.aborted) {
          return { existed: true, dataBytes, cacheBytes, aborted: true };
        }
        if (counters.exhausted()) {
          counters.capped = true;
          frameHitCap = true;
          break;
        }
        const aborted = await processEntryAsync(entry);
        if (aborted || signal?.aborted) {
          return { existed: true, dataBytes, cacheBytes, aborted: true };
        }
      }
    }
    if (frameHitCap) {
      markCachesCapped([frame, ...stack]);
    } else {
      const frameCacheMeta = cacheMetaByNorm.get(frame.norm);
      if (frameCacheMeta) frameCacheMeta.scanned = true;
    }
  }

  return { existed: true, dataBytes, cacheBytes, aborted: false };
}

/**
 * Build the per-harness data & cache directory map for a home directory.
 * Defaults to the host home; `homeDir` / `localAppDataDir` relocate every entry.
 *
 * @param {{ homeDir?: string, localAppDataDir?: string }} [opts]
 */
export function buildDataDirMap(opts = {}) {
  const hostHome = os.homedir();
  const HOME = typeof opts?.homeDir === 'string' && opts.homeDir ? opts.homeDir : hostHome;
  const LOCAL_APPDATA =
    typeof opts?.localAppDataDir === 'string' && opts.localAppDataDir
      ? opts.localAppDataDir
      : HOME === hostHome
        ? process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local')
        : path.join(HOME, 'AppData', 'Local');
  const HERMES_HOME = IS_WIN ? path.join(LOCAL_APPDATA, 'hermes') : path.join(HOME, '.hermes');
  return {
  claude: {
    dataDirs: [path.join(HOME, '.claude')],
    cacheDirs: [path.join(HOME, '.claude', 'debug'), path.join(HOME, '.claude', 'statsig')],
  },
  codex: {
    dataDirs: [path.join(HOME, '.codex')],
    cacheDirs: [path.join(HOME, '.codex', 'log')],
  },
  opencode: {
    dataDirs: [
      path.join(HOME, '.config', 'opencode'),
      IS_WIN ? path.join(LOCAL_APPDATA, 'opencode') : path.join(HOME, '.local', 'share', 'opencode'),
    ],
    cacheDirs: [path.join(HOME, '.cache', 'opencode')],
  },
  agy: {
    dataDirs: [path.join(HOME, '.gemini', 'antigravity-cli')],
    cacheDirs: [path.join(HOME, '.gemini', 'antigravity-cli', 'cache')],
  },
  gemini: {
    dataDirs: [path.join(HOME, '.gemini')],
    excludeDataSubdirs: [path.join(HOME, '.gemini', 'antigravity-cli')],
    // Do NOT include ~/.gemini/tmp — Gemini CLI stores resumable project chats under ~/.gemini/tmp/<project>/chats
    cacheDirs: [path.join(HOME, '.gemini', 'cache')],
  },
  hermes: {
    dataDirs: [HERMES_HOME],
    cacheDirs: [
      path.join(HERMES_HOME, 'cache'),
      path.join(HERMES_HOME, 'bootstrap-cache'),
      path.join(HERMES_HOME, 'image_cache'),
      path.join(HERMES_HOME, 'audio_cache'),
    ],
  },
  pi: {
    dataDirs: [path.join(HOME, '.pi')],
    cacheDirs: [path.join(HOME, '.pi', 'agent', 'cache')],
  },
  cursor: {
    dataDirs: [path.join(HOME, '.cursor')],
    cacheDirs: [],
  },
  herdr: {
    dataDirs: [path.join(HOME, '.herdr')],
    cacheDirs: [],
  },
  grok: {
    dataDirs: [path.join(HOME, '.grok')],
    cacheDirs: [],
  },
};
}

const DATA_DIR_MAP = buildDataDirMap();

/**
 * Attach bounded, entry-capped, single-pass data & cache disk footprint metadata onto each installed harness.
 * Synchronous version retained for CLI callers and backward compatibility.
 */
export function attachDiskFootprints(harnesses, opts = {}) {
  const dataDirMap = opts?.dataDirMap || DATA_DIR_MAP;
  const fsOps = opts?.fs || fs;
  const { maxDepth, maxEntriesPerHarness, maxTotalEntries } = resolveFootprintOptions(opts);
  let totalEntries = 0;

  for (const h of harnesses || []) {
    const spec = Object.hasOwn(dataDirMap, h.id) ? dataDirMap[h.id] : null;
    if (!spec) {
      h.dataBytes = 0;
      h.cacheBytes = 0;
      h.cacheDirs = [];
      h.diskFootprintCapped = false;
      h.diskFootprintUnscanned = false;
      h.diskFootprintEntries = 0;
      continue;
    }

    const { excludedDirs, cacheDirsOrdered, cacheMetaByNorm, dataDirsOrdered, dataDirNormSet } =
      prepareHarnessFootprintSpec(spec);
    const visitedDirs = new Set();
    const counters = {
      harnessEntries: 0,
      get totalEntries() {
        return totalEntries;
      },
      set totalEntries(v) {
        totalEntries = v;
      },
      capped: false,
      exhausted() {
        return this.harnessEntries >= maxEntriesPerHarness || totalEntries >= maxTotalEntries;
      },
    };

    let dataBytes = 0;
    let cacheBytes = 0;
    const dataDirSizes = [];

    for (const dEntry of dataDirsOrdered) {
      if (counters.exhausted()) {
        counters.capped = true;
        break;
      }
      const res = walkFootprintRootSync(dEntry.dir, dEntry.norm, {
        isDataRoot: true,
        maxDepth,
        excludedDirs,
        cacheMetaByNorm,
        dataDirNormSet,
        visitedDirs,
        counters,
        fsOps,
      });
      if (res.existed) {
        dataDirSizes.push({ dir: dEntry.dir, sizeBytes: res.dataBytes });
        dataBytes += res.dataBytes;
        cacheBytes += res.cacheBytes;
      }
    }

    // Walk only standalone cacheDirs that were NOT already visited during the dataDirs pass
    for (const cMeta of cacheDirsOrdered) {
      if (cMeta.visited) continue;
      if (counters.exhausted()) {
        counters.capped = true;
        break;
      }
      const res = walkFootprintRootSync(cMeta.dir, cMeta.norm, {
        isDataRoot: false,
        maxDepth,
        excludedDirs,
        cacheMetaByNorm,
        dataDirNormSet,
        visitedDirs,
        counters,
        fsOps,
      });
      if (res.existed) {
        cacheBytes += res.cacheBytes;
      }
    }

    // If capped before completing measurement of any configured data/cache root, still probe its
    // existence (1 lstat each) so prune/open actions are not lost due to cap or scan order.
    if (counters.capped) {
      const recordedDataDirs = new Set(dataDirSizes.map((entry) => normalizePathForCompare(entry.dir)));
      for (const dEntry of dataDirsOrdered) {
        if (recordedDataDirs.has(dEntry.norm)) continue;
        try {
          const st = fsOps.lstatSync(dEntry.dir);
          if (!st.isSymbolicLink() && st.isDirectory()) {
            dataDirSizes.push({ dir: dEntry.dir, sizeBytes: 0 });
            recordedDataDirs.add(dEntry.norm);
          }
        } catch {}
      }
      for (const cMeta of cacheDirsOrdered) {
        if ((cMeta.scanned && !cMeta.capped) || cMeta.bytes > 0) continue;
        try {
          const st = fsOps.lstatSync(cMeta.dir);
          if (!st.isSymbolicLink() && st.isDirectory()) {
            cMeta.existsWhenCapped = true;
          }
        } catch {}
      }
    }

    dataDirSizes.sort((a, b) => b.sizeBytes - a.sizeBytes);
    const existingDataDirs = dataDirSizes.map((entry) => entry.dir);
    const existingCaches = cacheDirsOrdered
      .filter((c) => c.bytes > 0 || c.existsWhenCapped)
      .map((c) => c.dir);
    const unscanned = counters.capped && counters.harnessEntries === 0;

    h.dataBytes = unscanned ? null : dataBytes;
    h.dataDirs = existingDataDirs;
    h.cacheBytes = unscanned ? null : cacheBytes;
    h.cacheDirs = existingCaches;
    h.diskFootprintCapped = counters.capped;
    h.diskFootprintUnscanned = unscanned;
    h.diskFootprintEntries = counters.harnessEntries;
  }
  return harnesses;
}

/**
 * Non-blocking, entry-capped, single-pass disk footprint scanner for TUI usage.
 * Uses `fs.promises`, yields periodically to the event loop, never double-walks or double-counts
 * nested `cacheDirs` inside `dataDirs`, and honors `AbortSignal` cancellation cleanly.
 */
export async function attachDiskFootprintsAsync(harnesses, opts = {}) {
  const signal = opts?.signal || null;
  if (signal?.aborted) return harnesses;

  const dataDirMap = opts?.dataDirMap || DATA_DIR_MAP;
  const fsp = opts?.fsPromises || fs.promises;
  const { maxDepth, maxEntriesPerHarness, maxTotalEntries } = resolveFootprintOptions(opts);
  let totalEntries = 0;

  for (const h of harnesses || []) {
    if (signal?.aborted) return harnesses;
    const spec = Object.hasOwn(dataDirMap, h.id) ? dataDirMap[h.id] : null;
    if (!spec) {
      h.dataBytes = 0;
      h.cacheBytes = 0;
      h.cacheDirs = [];
      h.diskFootprintCapped = false;
      h.diskFootprintUnscanned = false;
      h.diskFootprintEntries = 0;
      continue;
    }

    const { excludedDirs, cacheDirsOrdered, cacheMetaByNorm, dataDirsOrdered, dataDirNormSet } =
      prepareHarnessFootprintSpec(spec);
    const visitedDirs = new Set();
    const counters = {
      harnessEntries: 0,
      get totalEntries() {
        return totalEntries;
      },
      set totalEntries(v) {
        totalEntries = v;
      },
      capped: false,
      exhausted() {
        return this.harnessEntries >= maxEntriesPerHarness || totalEntries >= maxTotalEntries;
      },
    };

    let dataBytes = 0;
    let cacheBytes = 0;
    const dataDirSizes = [];

    for (const dEntry of dataDirsOrdered) {
      if (signal?.aborted) return harnesses;
      if (counters.exhausted()) {
        counters.capped = true;
        break;
      }
      const res = await walkFootprintRootAsync(dEntry.dir, dEntry.norm, {
        isDataRoot: true,
        maxDepth,
        excludedDirs,
        cacheMetaByNorm,
        dataDirNormSet,
        visitedDirs,
        counters,
        fsp,
        signal,
      });
      if (res.aborted || signal?.aborted) return harnesses;
      if (res.existed) {
        dataDirSizes.push({ dir: dEntry.dir, sizeBytes: res.dataBytes });
        dataBytes += res.dataBytes;
        cacheBytes += res.cacheBytes;
      }
    }

    // Walk only standalone cacheDirs that were NOT already visited during the dataDirs pass
    for (const cMeta of cacheDirsOrdered) {
      if (signal?.aborted) return harnesses;
      if (cMeta.visited) continue;
      if (counters.exhausted()) {
        counters.capped = true;
        break;
      }
      const res = await walkFootprintRootAsync(cMeta.dir, cMeta.norm, {
        isDataRoot: false,
        maxDepth,
        excludedDirs,
        cacheMetaByNorm,
        dataDirNormSet,
        visitedDirs,
        counters,
        fsp,
        signal,
      });
      if (res.aborted || signal?.aborted) return harnesses;
      if (res.existed) {
        cacheBytes += res.cacheBytes;
      }
    }

    if (signal?.aborted) return harnesses;

    if (counters.capped) {
      const recordedDataDirs = new Set(dataDirSizes.map((entry) => normalizePathForCompare(entry.dir)));
      for (const dEntry of dataDirsOrdered) {
        if (signal?.aborted) return harnesses;
        if (recordedDataDirs.has(dEntry.norm)) continue;
        try {
          const st = await fsp.lstat(dEntry.dir);
          if (!st.isSymbolicLink() && st.isDirectory()) {
            dataDirSizes.push({ dir: dEntry.dir, sizeBytes: 0 });
            recordedDataDirs.add(dEntry.norm);
          }
        } catch {}
      }
      for (const cMeta of cacheDirsOrdered) {
        if (signal?.aborted) return harnesses;
        if ((cMeta.scanned && !cMeta.capped) || cMeta.bytes > 0) continue;
        try {
          const st = await fsp.lstat(cMeta.dir);
          if (!st.isSymbolicLink() && st.isDirectory()) {
            cMeta.existsWhenCapped = true;
          }
        } catch {}
      }
    }

    dataDirSizes.sort((a, b) => b.sizeBytes - a.sizeBytes);
    const existingDataDirs = dataDirSizes.map((entry) => entry.dir);
    const existingCaches = cacheDirsOrdered
      .filter((c) => c.bytes > 0 || c.existsWhenCapped)
      .map((c) => c.dir);
    const unscanned = counters.capped && counters.harnessEntries === 0;

    h.dataBytes = unscanned ? null : dataBytes;
    h.dataDirs = existingDataDirs;
    h.cacheBytes = unscanned ? null : cacheBytes;
    h.cacheDirs = existingCaches;
    h.diskFootprintCapped = counters.capped;
    h.diskFootprintUnscanned = unscanned;
    h.diskFootprintEntries = counters.harnessEntries;

    await yieldFootprintTick(signal);
  }
  return harnesses;
}

function isSafeCacheRoot(dir) {
  try {
    const lst = fs.lstatSync(dir);
    // Reject symlinks / junctions pointing outside harness cache directories
    if (lst.isSymbolicLink() || !lst.isDirectory()) return false;
    const real = fs.realpathSync(dir);
    const allowedBases = [HOME, LOCAL_APPDATA].map((b) => {
      try { return fs.realpathSync(b); } catch { return path.resolve(b); }
    });
    const normReal = IS_WIN ? real.toLowerCase() : real;
    return allowedBases.some((base) => {
      const normBase = IS_WIN ? base.toLowerCase() : base;
      const prefix = normBase.endsWith(path.sep) ? normBase : normBase + path.sep;
      return normReal.startsWith(prefix) && normReal !== normBase;
    });
  } catch {
    return false;
  }
}

/**
 * Safely clear only designated cache subdirectories for a harness.
 * @feature config-writes
 * @boundary Deletes entries only inside the designated cache subdirectories of a harness.
 */
export function pruneHarnessCache(harness) {
  const dirs = harness?.cacheDirs || [];
  let removedCount = 0;
  let freedBytes = 0;
  const errors = [];

  for (const dir of dirs) {
    try {
      if (!fs.existsSync(dir)) continue;
      if (!isSafeCacheRoot(dir)) {
        errors.push({ path: dir, error: 'Skipped redirected or symlinked cache root for safety' });
        continue;
      }
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        const sz = dirSizeBounded(full, 3);
        try {
          // Never follow symlinks recursively; unlink symlink entries directly
          const entryStat = fs.lstatSync(full);
          if (entryStat.isSymbolicLink()) {
            fs.unlinkSync(full);
          } else {
            fs.rmSync(full, { recursive: entryStat.isDirectory(), force: true });
          }
          removedCount++;
          freedBytes += sz;
        } catch (err) {
          errors.push({ path: full, error: err.message });
        }
      }
    } catch (err) {
      errors.push({ path: dir, error: err.message });
    }
  }

  return { ok: errors.length === 0, removedCount, freedBytes, errors };
}

function collectFilesRecursive(dir, maxDepth, predicate, out = [], fsOps = fs) {
  if (maxDepth < 0) return out;
  try {
    if (!fsOps.existsSync(dir)) return out;
    for (const entry of fsOps.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        collectFilesRecursive(full, maxDepth - 1, predicate, out, fsOps);
      } else if (entry.isFile() && predicate(entry.name, full)) {
        try {
          const st = fsOps.statSync(full);
          out.push({ filePath: full, name: entry.name, mtimeMs: st.mtimeMs, sizeBytes: st.size });
        } catch {}
      }
    }
  } catch {}
  return out;
}

function extractShortTitleFromJsonl(filePath, fallback, fsOps = fs) {
  let fd = null;
  try {
    fd = fsOps.openSync(filePath, 'r');
    const buf = Buffer.alloc(4096);
    const n = fsOps.readSync(fd, buf, 0, 4096, 0);
    const txt = buf.toString('utf8', 0, n);
    for (const line of txt.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line);
        const cand =
          obj.summary ||
          obj.title ||
          obj.cwd ||
          obj.payload?.cwd ||
          (typeof obj.message?.content === 'string' ? obj.message.content : null);
        if (cand && typeof cand === 'string' && cand.trim()) {
          return cand.replace(/\s+/g, ' ').trim().slice(0, 64);
        }
      } catch {}
    }
  } catch {} finally {
    if (fd !== null) {
      try { fsOps.closeSync(fd); } catch {}
    }
  }
  return fallback;
}

/**
 * Scan recent local coding sessions across Claude Code, Codex CLI, Antigravity CLI, and Hermes.
 * Collects lightweight `{ filePath, mtimeMs, sizeBytes }` metadata first, sorts newest-first,
 * and reads 4 KiB title snippets ONLY for the top `limit` winners.
 */
export function scanRecentSessions(limit = 25, filterHarnessId = null, opts = null) {
  const rawLimit = Number(limit);
  const maxItems =
    rawLimit === Infinity
      ? Infinity
      : Number.isFinite(rawLimit)
        ? Math.max(0, Math.floor(rawLimit))
        : 25;
  if (maxItems === 0) return [];

  const fsOps = opts?.fs || fs;
  const homeDir = opts?.homeDir || HOME;
  const hermesHome =
    opts?.hermesHome ||
    (opts?.homeDir
      ? IS_WIN
        ? path.join(opts.localAppDataDir || path.join(homeDir, 'AppData', 'Local'), 'hermes')
        : path.join(homeDir, '.hermes')
      : HERMES_HOME);

  const candidates = [];

  // 1. Claude Code (~/.claude/projects/*/*.jsonl)
  if (!filterHarnessId || filterHarnessId === 'claude') {
    const claudeProj = path.join(homeDir, '.claude', 'projects');
    const files = collectFilesRecursive(claudeProj, 2, (n) => n.endsWith('.jsonl'), [], fsOps);
    for (const f of files) {
      candidates.push({
        harnessId: 'claude',
        filePath: f.filePath,
        name: f.name,
        mtimeMs: f.mtimeMs,
        sizeBytes: f.sizeBytes,
      });
    }
  }

  // 2. Codex CLI (~/.codex/sessions/**/*.jsonl)
  if (!filterHarnessId || filterHarnessId === 'codex') {
    const codexSess = path.join(homeDir, '.codex', 'sessions');
    const files = collectFilesRecursive(codexSess, 4, (n) => n.endsWith('.jsonl'), [], fsOps);
    for (const f of files) {
      candidates.push({
        harnessId: 'codex',
        filePath: f.filePath,
        name: f.name,
        mtimeMs: f.mtimeMs,
        sizeBytes: f.sizeBytes,
      });
    }
  }

  // 3. Antigravity CLI (~/.gemini/antigravity-cli/brain/<conv-id>)
  if (!filterHarnessId || filterHarnessId === 'agy') {
    const agyBrain = path.join(homeDir, '.gemini', 'antigravity-cli', 'brain');
    try {
      if (fsOps.existsSync(agyBrain)) {
        for (const entry of fsOps.readdirSync(agyBrain, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const full = path.join(agyBrain, entry.name);
          try {
            const st = fsOps.statSync(full);
            candidates.push({
              harnessId: 'agy',
              filePath: full,
              name: entry.name,
              mtimeMs: st.mtimeMs,
              sizeBytes: 0,
            });
          } catch {}
        }
      }
    } catch {}
  }

  // 4. Hermes (<hermesHome>/sessions/*)
  if (!filterHarnessId || filterHarnessId === 'hermes') {
    const hermesSess = path.join(hermesHome, 'sessions');
    const files = collectFilesRecursive(hermesSess, 2, (n) => /\.(json|jsonl|db|md)$/i.test(n), [], fsOps);
    for (const f of files) {
      candidates.push({
        harnessId: 'hermes',
        filePath: f.filePath,
        name: f.name,
        mtimeMs: f.mtimeMs,
        sizeBytes: f.sizeBytes,
      });
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const winners = candidates.slice(0, maxItems);

  return winners.map((w) => {
    if (w.harnessId === 'claude') {
      const id = path.basename(w.name, '.jsonl');
      const projectFolder = path.basename(path.dirname(w.filePath));
      return {
        id,
        harnessId: 'claude',
        harnessName: 'Claude Code',
        title: extractShortTitleFromJsonl(w.filePath, projectFolder, fsOps),
        mtimeMs: w.mtimeMs,
        sizeBytes: w.sizeBytes,
        filePath: w.filePath,
        resumeLabel: formatManualResumeCommand('claude', ['--resume', id]),
        resumeCmd: { cmd: 'claude', args: ['--resume', id] },
      };
    }
    if (w.harnessId === 'codex') {
      const idMatch = w.name.match(/([0-9a-f]{8}-[0-9a-f-]{27})/i);
      const id = idMatch ? idMatch[1] : path.basename(w.name, '.jsonl');
      return {
        id,
        harnessId: 'codex',
        harnessName: 'OpenAI Codex',
        title: extractShortTitleFromJsonl(w.filePath, id.slice(0, 24), fsOps),
        mtimeMs: w.mtimeMs,
        sizeBytes: w.sizeBytes,
        filePath: w.filePath,
        resumeLabel: formatManualResumeCommand('codex', ['resume', id]),
        resumeCmd: { cmd: 'codex', args: ['resume', id] },
      };
    }
    if (w.harnessId === 'agy') {
      return {
        id: w.name,
        harnessId: 'agy',
        harnessName: 'Antigravity CLI',
        title: `conversation ${w.name.slice(0, 12)}`,
        mtimeMs: w.mtimeMs,
        sizeBytes: 0,
        filePath: w.filePath,
        resumeLabel: formatManualResumeCommand('agy', ['--resume', w.name]),
        resumeCmd: { cmd: 'agy', args: ['--resume', w.name] },
      };
    }
    const id = path.basename(w.name, path.extname(w.name));
    return {
      id,
      harnessId: 'hermes',
      harnessName: 'Hermes Agent',
      title: id.slice(0, 48),
      mtimeMs: w.mtimeMs,
      sizeBytes: w.sizeBytes,
      filePath: w.filePath,
      resumeLabel: 'browse only (open in Hermes)',
      resumeCmd: null,
    };
  });
}

export const LINUX_TERMINAL_CANDIDATES = [
  'x-terminal-emulator',
  'kitty',
  'alacritty',
  'wezterm',
  'gnome-terminal',
  'konsole',
  'foot',
  'xterm',
];

function resolvePosixExecutable(cmdName, pathEnv = process.env.PATH || '', fsOps = fs, opts = {}) {
  if (!cmdName || typeof cmdName !== 'string') return null;
  if (cmdName.includes('/')) {
    try {
      if (fsOps.statSync(cmdName).isFile()) {
        fsOps.accessSync(cmdName, fs.constants.X_OK);
        return cmdName;
      }
    } catch {}
    return null;
  }
  const isWsl = typeof opts.isWsl === 'boolean' ? opts.isWsl : IS_WSL;
  // WSL: skip Windows `/mnt/<drive>` interop dirs (slow 9P stats, Windows host binaries).
  const dirs = String(pathEnv || '')
    .split(':')
    .filter(Boolean)
    .map((d) => (isWsl ? resolveWslPathEntry(d, opts.cwd) : d))
    .filter((d) => d !== null && !isWslInteropDir(d, { isWsl }));
  for (const dir of dirs) {
    try {
      const candidate = path.posix.join(dir, cmdName);
      if (fsOps.statSync(candidate).isFile()) {
        fsOps.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      }
    } catch {}
  }
  return null;
}

/**
 * Build a strict `shell: false` argv array for launching an interactive command inside
 * a Linux/macOS terminal emulator without any shell interpolation.
 */
export function buildTerminalLaunchArgs(terminalName, cmd, args = [], cwd = null) {
  const safeArgs = Array.isArray(args) ? args.map(String) : [];
  switch (terminalName) {
    case 'kitty':
      return [...(cwd ? ['--directory', cwd] : []), '--', cmd, ...safeArgs];
    case 'alacritty':
      return [...(cwd ? ['--working-directory', cwd] : []), '-e', cmd, ...safeArgs];
    case 'wezterm':
      return ['start', ...(cwd ? ['--cwd', cwd] : []), '--', cmd, ...safeArgs];
    case 'gnome-terminal':
      return [...(cwd ? [`--working-directory=${cwd}`] : []), '--', cmd, ...safeArgs];
    case 'konsole':
      return [...(cwd ? ['--workdir', cwd] : []), '-e', cmd, ...safeArgs];
    case 'foot':
      return [...(cwd ? ['--working-directory', cwd] : []), '--', cmd, ...safeArgs];
    case 'ghostty':
    case 'x-terminal-emulator':
    case 'xterm':
    default:
      return ['-e', cmd, ...safeArgs];
  }
}

/**
 * Detect an available Linux GUI terminal emulator on PATH (only when a GUI display is present).
 */
export function detectLinuxTerminalEmulator(opts = {}) {
  const env = opts.env || process.env;
  const fsOps = opts.fs || fs;
  if (!opts.ignoreDisplayCheck && !env.DISPLAY && !env.WAYLAND_DISPLAY) {
    return null;
  }
  const pathEnv = env.PATH || '';
  for (const name of LINUX_TERMINAL_CANDIDATES) {
    const resolved = resolvePosixExecutable(name, pathEnv, fsOps, { isWsl: opts.isWsl, cwd: opts.cwd });
    if (resolved) {
      return { name, path: resolved };
    }
  }
  return null;
}

function detectMacTerminalEmulator(opts = {}) {
  const env = opts.env || process.env;
  const fsOps = opts.fs || fs;
  if (!opts.ignoreDisplayCheck && (env.SSH_TTY || env.SSH_CONNECTION)) {
    return null;
  }
  const pathEnv = env.PATH || '';
  const directCandidates = [
    { name: 'kitty', appBin: '/Applications/kitty.app/Contents/MacOS/kitty' },
    { name: 'wezterm', appBin: '/Applications/WezTerm.app/Contents/MacOS/wezterm' },
    { name: 'alacritty', appBin: '/Applications/Alacritty.app/Contents/MacOS/alacritty' },
    { name: 'ghostty', appBin: '/Applications/Ghostty.app/Contents/MacOS/ghostty' },
  ];
  for (const cand of directCandidates) {
    const resolved =
      resolvePosixExecutable(cand.name, pathEnv, fsOps) ||
      resolvePosixExecutable(cand.appBin, pathEnv, fsOps);
    if (resolved) {
      return { kind: 'direct', name: cand.name, path: resolved };
    }
  }

  const openPath = resolvePosixExecutable('open', pathEnv, fsOps) || resolvePosixExecutable('/usr/bin/open', pathEnv, fsOps);
  if (openPath) {
    const appBundles = [
      '/Applications/iTerm.app',
      '/System/Applications/Utilities/Terminal.app',
      '/Applications/Utilities/Terminal.app',
    ];
    for (const appPath of appBundles) {
      try {
        if (fsOps.existsSync(appPath)) {
          return { kind: 'open-app', name: path.posix.basename(appPath, '.app'), appPath, openPath };
        }
      } catch {}
    }
  }

  return null;
}

const UNSAFE_CMD_BATCH_ARG_RE = /[%\r\n\0]/;
const UNSAFE_CMD_BATCH_PATH_RE = /[\r\n\0]/;

function resolveWindowsSessionCommand(cmd, opts = {}) {
  return resolveWindowsCommand(cmd, { ...opts, platform: 'win32' });
}

function launchDetachedTerminal(bin, termArgs, spawnOpts, terminalName, fallback, opts = {}) {
  const fsOps = opts.fs || fs;
  const runAsync = typeof opts.spawn === 'function' ? opts.spawn : spawn;
  const checkExec = Boolean(opts.checkExecutable);
  const manualHint = fallback.manualHint || `run inline: ${fallback.resumeLabel}`;

  if (checkExec) {
    try {
      if (typeof fsOps.accessSync === 'function') {
        fsOps.accessSync(bin, fs.constants.X_OK);
      }
    } catch (accessErr) {
      return {
        ok: false,
        mode: 'inline',
        cmd: fallback.cmd,
        args: fallback.args,
        cwd: fallback.cwd,
        error: `Terminal emulator ${terminalName} is not executable (${accessErr?.code || accessErr?.message || 'EACCES'}); ${manualHint}`,
      };
    }
  }

  let spawnError = null;
  let child;
  try {
    child = runAsync(bin, termArgs, spawnOpts);
  } catch (err) {
    return {
      ok: false,
      mode: 'inline',
      cmd: fallback.cmd,
      args: fallback.args,
      cwd: fallback.cwd,
      error: `Failed to launch ${terminalName} (${err?.message || String(err)}); ${manualHint}`,
    };
  }

  if (child && typeof child.on === 'function') {
    child.on('error', (err) => {
      spawnError = err;
    });
  }

  if (!child || !child.pid || spawnError) {
    const reason = spawnError?.message || 'spawn failed without PID';
    return {
      ok: false,
      mode: 'inline',
      cmd: fallback.cmd,
      args: fallback.args,
      cwd: fallback.cwd,
      error: `Failed to launch ${terminalName} (${reason}); ${manualHint}`,
    };
  }

  if (typeof child.unref === 'function') {
    child.unref();
  }
  return { ok: true, mode: 'terminal', terminal: terminalName };
}

function cleanupMacCommandLauncher(launcherPath) {
  if (!launcherPath) return;
  try { fs.unlinkSync(launcherPath); } catch {}
  try { fs.rmdirSync(path.dirname(launcherPath)); } catch {}
}

/**
 * @feature config-writes
 * @boundary Writes a private, self-deleting launcher script to a temporary directory.
 */
function writeMacCommandLauncher(cmd, args, cwd) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-resume-'));
  try { fs.chmodSync(dir, 0o700); } catch {}
  const file = path.join(dir, `resume-${crypto.randomBytes(6).toString('hex')}.command`);
  const shebang = /\s/.test(process.execPath) ? '#!/usr/bin/env node' : `#!${process.execPath}`;
  const payload = JSON.stringify({ cmd, args: args || [], cwd: cwd || null });
  const script = [
    shebang,
    'const fs = require("node:fs");',
    'const os = require("node:os");',
    'const path = require("node:path");',
    'const { spawnSync } = require("node:child_process");',
    `const payload = ${payload};`,
    'try { fs.unlinkSync(__filename); } catch {}',
    'try { fs.rmdirSync(path.dirname(__filename)); } catch {}',
    'const spawnOpts = { stdio: "inherit", shell: false };',
    'if (payload.cwd) spawnOpts.cwd = payload.cwd;',
    'const res = spawnSync(payload.cmd, payload.args, spawnOpts);',
    'if (res.error) process.exit(1);',
    'if (res.signal) {',
    '  const sigNum = os.constants && os.constants.signals ? os.constants.signals[res.signal] : undefined;',
    '  process.exit(typeof sigNum === "number" ? 128 + sigNum : 128);',
    '}',
    'process.exit(typeof res.status === "number" ? res.status : 1);',
    '',
  ].join('\n');
  fs.writeFileSync(file, script, { encoding: 'utf8', mode: 0o700 });
  return file;
}

/**
 * Launch/resume a session in a new terminal emulator window/tab (Windows Terminal on Windows,
 * detected GUI terminal on Linux/macOS with strict `shell: false`), or inline with `stdio: 'inherit'`
 * when `{ interactive: true }` is passed. Returns `{ ok: false, mode: 'inline', cmd, args, cwd }`
 * on headless POSIX environments instead of silently spawning detached with `stdio: 'ignore'`.
 * @feature subprocess
 * @boundary Spawns a terminal emulator with shell: false to resume a session in a new window or tab.
 */
export function openSessionInTerminal(session, opts = {}) {
  const rc = session?.resumeCmd;
  if (!rc?.cmd) return { ok: false, error: 'No resume command available' };

  const cmd = String(rc.cmd);
  const args = Array.isArray(rc.args) ? rc.args.map(String) : [];
  const fsOps = opts.fs || fs;
  const rawCwd = opts.cwd || session?.cwd || null;
  let validCwd = null;
  if (rawCwd) {
    try {
      if (fsOps.statSync(rawCwd).isDirectory()) validCwd = rawCwd;
    } catch {}
  }

  const runAsync = typeof opts.spawn === 'function' ? opts.spawn : spawn;
  const runSync = typeof opts.spawnSync === 'function' ? opts.spawnSync : spawnSync;
  const platform = opts.platform || process.platform;
  const isWin = opts.platform ? opts.platform === 'win32' : IS_WIN;
  const isMac = opts.platform ? opts.platform === 'darwin' : IS_MAC;
  const fallbackLabel = formatManualResumeCommand(cmd, args, { platform, cwd: validCwd });
  const needsBashAnsiC = !isWin && /[\r\n]/.test([cmd, ...args, validCwd || ''].join(''));
  const manualHint = isWin
    ? `Run manually (PowerShell): ${fallbackLabel}`
    : needsBashAnsiC
      ? `Run manually (bash): ${fallbackLabel}`
      : `run inline: ${fallbackLabel}`;
  const fallbackInfo = { cmd, args, cwd: validCwd, resumeLabel: fallbackLabel, manualHint };

  // Explicit interactive inline mode (e.g. caller suspended TUI via onBeforeSpawn / onAfterSpawn)
  if (opts.interactive || opts.mode === 'inline') {
    const resolved = isWin
      ? resolveWindowsSessionCommand(cmd, { ...opts, cwd: validCwd })
      : { path: cmd, isBatch: false };

    if (resolved.blockedCwdShadow || !resolved.path) {
      return {
        ok: false,
        mode: 'inline',
        status: -1,
        signal: null,
        cmd,
        args,
        cwd: validCwd,
        error: `Refused to launch ${cmd} from current working directory`,
      };
    }

    let spawnCmd = resolved.path;
    let spawnArgs = args;
    let useCmdBatch = false;

    if (isWin && resolved.isBatch) {
      const nodeScript = resolveWindowsNpmNodeShim(resolved.path, fsOps);
      if (nodeScript) {
        // Bypass cmd.exe completely for standard npm Node shims so session IDs stay 100% literal.
        spawnCmd = opts.nodePath || process.execPath;
        spawnArgs = [nodeScript, ...args];
      } else {
        if (UNSAFE_CMD_BATCH_PATH_RE.test(resolved.path) || args.some((a) => UNSAFE_CMD_BATCH_ARG_RE.test(a))) {
          return {
            ok: false,
            mode: 'inline',
            status: -1,
            signal: null,
            cmd,
            args,
            cwd: validCwd,
            error: 'Refused to pass session argument containing %, NUL, or newline characters to a Windows batch shim',
          };
        }
        const cmdExePath = resolveWindowsCmdExe({ fs: fsOps, env: opts.env, cwd: validCwd, processCwd: opts.processCwd });
        if (!cmdExePath) {
          return {
            ok: false,
            mode: 'inline',
            status: -1,
            signal: null,
            cmd,
            args,
            cwd: validCwd,
            error: 'Could not locate a trusted Windows cmd.exe interpreter',
          };
        }
        spawnCmd = cmdExePath;
        spawnArgs = buildSafeCmdBatchArgs(resolved.path, args);
        useCmdBatch = true;
      }
    }

    try {
      if (typeof opts.onBeforeSpawn === 'function') opts.onBeforeSpawn();
      const res = runSync(spawnCmd, spawnArgs, {
        cwd: validCwd || undefined,
        stdio: 'inherit',
        shell: false,
        ...(useCmdBatch ? { windowsVerbatimArguments: true } : {}),
      });
      const signal = res?.signal || null;
      const ok = !res?.error && !signal && res?.status === 0;
      const status = typeof res?.status === 'number'
        ? res.status
        : res?.error
          ? -1
          : null;
      const error = ok
        ? undefined
        : res?.error
          ? res.error.message
          : signal
            ? `Terminated by signal ${signal}`
            : typeof res?.status === 'number'
              ? `Exited with code ${res.status}`
              : 'Process exited without status';
      return {
        ok,
        mode: 'inline',
        status,
        signal,
        cmd,
        args,
        cwd: validCwd,
        ...(ok ? {} : { error }),
      };
    } catch (err) {
      return { ok: false, mode: 'inline', status: -1, signal: null, cmd, args, cwd: validCwd, error: err.message };
    } finally {
      if (typeof opts.onAfterSpawn === 'function') {
        try { opts.onAfterSpawn(); } catch {}
      }
    }
  }

  try {
    if (isWin) {
      const wtArgs = ['new-tab', ...(validCwd ? ['-d', validCwd] : []), '--', cmd, ...args];
      return launchDetachedTerminal(
        'wt.exe',
        wtArgs,
        {
          detached: true,
          stdio: 'ignore',
          shell: false,
          windowsHide: false,
        },
        'wt.exe',
        fallbackInfo,
        { ...opts, spawn: runAsync, checkExecutable: false }
      );
    }

    if (isMac) {
      const macTerm = detectMacTerminalEmulator(opts);
      if (macTerm?.kind === 'direct') {
        const termArgs = buildTerminalLaunchArgs(macTerm.name, cmd, args, validCwd);
        return launchDetachedTerminal(
          macTerm.path,
          termArgs,
          {
            cwd: validCwd || undefined,
            detached: true,
            stdio: 'ignore',
            shell: false,
          },
          macTerm.name,
          fallbackInfo,
          { ...opts, spawn: runAsync, checkExecutable: true }
        );
      }
      if (macTerm?.kind === 'open-app') {
        const launcherPath = writeMacCommandLauncher(cmd, args, validCwd);
        let res;
        try {
          res = runSync(macTerm.openPath || 'open', ['-a', macTerm.appPath, launcherPath], {
            shell: false,
            stdio: 'ignore',
            timeout: 5000,
          });
        } catch (err) {
          cleanupMacCommandLauncher(launcherPath);
          res = { error: err, status: null, signal: null };
        }
        if (!res?.error && !res?.signal && res?.status === 0) {
          return { ok: true, mode: 'terminal', terminal: macTerm.name };
        }
        cleanupMacCommandLauncher(launcherPath);
        const reason = res?.error
          ? res.error.message
          : res?.signal
            ? `terminated by signal ${res.signal}`
            : `exited with code ${res?.status}`;
        return {
          ok: false,
          mode: 'inline',
          cmd,
          args,
          cwd: validCwd,
          error: `Failed to open ${macTerm.name} (${reason}); ${manualHint}`,
        };
      }
      return {
        ok: false,
        mode: 'inline',
        cmd,
        args,
        cwd: validCwd,
        error: `No GUI terminal emulator detected; ${manualHint}`,
      };
    }

    // Linux / other POSIX: launch inside a detected GUI terminal emulator with strict `shell: false`
    const linuxTerm = detectLinuxTerminalEmulator(opts);
    if (linuxTerm) {
      const termArgs = buildTerminalLaunchArgs(linuxTerm.name, cmd, args, validCwd);
      return launchDetachedTerminal(
        linuxTerm.path,
        termArgs,
        {
          cwd: validCwd || undefined,
          detached: true,
          stdio: 'ignore',
          shell: false,
        },
        linuxTerm.name,
        fallbackInfo,
        { ...opts, spawn: runAsync, checkExecutable: true }
      );
    }

    return {
      ok: false,
      mode: 'inline',
      cmd,
      args,
      cwd: validCwd,
      error: `No GUI terminal emulator detected; ${manualHint}`,
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}
