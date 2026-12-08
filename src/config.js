import fs from 'node:fs';
import path from 'node:path';
import { getConfigDir, getLegacyConfigDir, migrateLegacyAppDirs, normalizeFsPath } from './platform.js';

export const DEFAULT_CONFIG = {
  detectDesktopApps: true,
  icons: 'auto', // 'auto' | 'nerd' | 'unicode' | 'ascii'
  theme: 'copper-slate', // e.g. 'catppuccin-mocha', 'tokyo-night', 'gruvbox-dark', 'nord', 'dracula', 'system'
  noColor: false, // disable ANSI colors in CLI & TUI when no CLI/env color override is active
  oscProgress: true, // emit OSC 9;4 terminal taskbar/tab progress (overridden by HM_OSC_PROGRESS)
  registryUrl: null, // optional custom https:// URL for catalog/registry.json
  discoverLimitPerCategory: 10, // max items shown per category in Discover (0 = unlimited)
  mouse: true,
  keepLatestOldBackup: true,
  pinnedVersions: {}, // e.g. { "opencode": "2.4.5" }
  ignoredHarnesses: [], // e.g. ["copilot"]
  updateOverrides: {}, // e.g. { "claude": "npm install -g @anthropic-ai/claude-code@latest" }
  customHarnesses: [], // array of catalog-shaped custom harness definitions
  viewMode: 'simple', // 'simple' | 'full'
  density: 'comfortable', // 'comfortable' | 'compact'
  reducedMotion: false,
  showWhatsNew: true,
  bugReportEnabled: true, // allow in-app bug report submission (browser / gh CLI)
  lastSeenVersion: null,
  ui: {
    showRamChip: null,
    showDoctorChip: null,
    showWslChip: null,
    showThemeHint: null,
    inspectorMode: null,
    tabs: {
      discover: null,
      doctor: null,
      ecosystem: null,
    },
  },
};

const MAX_SYMLINK_HOPS = 16;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,64})?$/;
const VALID_ICON_MODES = new Set(['auto', 'nerd', 'unicode', 'ascii']);
const CANONICAL_TAB_IDS = ['installed', 'discover', 'doctor', 'ecosystem'];

function normalizeTriBool(val) {
  return val === true || val === false ? val : null;
}

function normalizeInspectorMode(val) {
  return val === 'split' || val === 'popup' ? val : null;
}

function normalizeViewMode(val) {
  return val === 'full' || val === 'simple' ? val : DEFAULT_CONFIG.viewMode;
}

function normalizeDensity(val) {
  return val === 'compact' || val === 'comfortable' ? val : DEFAULT_CONFIG.density;
}

/**
 * @param {unknown} val
 * @returns {'auto' | 'nerd' | 'unicode' | 'ascii'}
 */
function normalizeIconConfig(val) {
  return typeof val === 'string' && VALID_ICON_MODES.has(val)
    ? /** @type {'auto' | 'nerd' | 'unicode' | 'ascii'} */ (val)
    : /** @type {'auto' | 'nerd' | 'unicode' | 'ascii'} */ (DEFAULT_CONFIG.icons);
}

function normalizeLastSeenVersion(val) {
  return typeof val === 'string' && SEMVER_RE.test(val) ? val : null;
}

function normalizeUi(rawUi) {
  const src = rawUi && typeof rawUi === 'object' && !Array.isArray(rawUi) ? rawUi : {};
  const rawTabs = src.tabs && typeof src.tabs === 'object' && !Array.isArray(src.tabs) ? src.tabs : {};
  return {
    showRamChip: normalizeTriBool(src.showRamChip),
    showDoctorChip: normalizeTriBool(src.showDoctorChip),
    showWslChip: normalizeTriBool(src.showWslChip),
    showThemeHint: normalizeTriBool(src.showThemeHint),
    inspectorMode: normalizeInspectorMode(src.inspectorMode),
    tabs: {
      discover: normalizeTriBool(rawTabs.discover),
      doctor: normalizeTriBool(rawTabs.doctor),
      ecosystem: normalizeTriBool(rawTabs.ecosystem),
    },
  };
}

/**
 * @returns {import('./types.js').HmConfig}
 */
function createDefaultConfig() {
  return {
    ...DEFAULT_CONFIG,
    icons: normalizeIconConfig(DEFAULT_CONFIG.icons),
    viewMode: normalizeViewMode(DEFAULT_CONFIG.viewMode),
    density: normalizeDensity(DEFAULT_CONFIG.density),
    pinnedVersions: {},
    ignoredHarnesses: [],
    updateOverrides: {},
    customHarnesses: [],
    ui: normalizeUi(null),
  };
}

function copySafeRecord(val) {
  const out = {};
  if (!val || typeof val !== 'object' || Array.isArray(val)) return out;
  for (const [k, v] of Object.entries(val)) {
    if (k === '__proto__' || v === undefined) continue;
    Object.defineProperty(out, k, {
      value: v,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

function sanitizeConfigInput(raw) {
  return copySafeRecord(raw);
}

function normalizeConfig(raw) {
  const cleaned = sanitizeConfigInput(raw);
  const defaults = createDefaultConfig();
  return {
    ...defaults,
    ...cleaned,
    icons: normalizeIconConfig(cleaned.icons),
    noColor: typeof cleaned.noColor === 'boolean' ? cleaned.noColor : defaults.noColor,
    oscProgress: typeof cleaned.oscProgress === 'boolean' ? cleaned.oscProgress : defaults.oscProgress,
    viewMode: normalizeViewMode(cleaned.viewMode),
    density: normalizeDensity(cleaned.density),
    reducedMotion: typeof cleaned.reducedMotion === 'boolean' ? cleaned.reducedMotion : defaults.reducedMotion,
    showWhatsNew: typeof cleaned.showWhatsNew === 'boolean' ? cleaned.showWhatsNew : defaults.showWhatsNew,
    bugReportEnabled:
      typeof cleaned.bugReportEnabled === 'boolean' ? cleaned.bugReportEnabled : defaults.bugReportEnabled,
    lastSeenVersion: normalizeLastSeenVersion(cleaned.lastSeenVersion),
    ui: normalizeUi(cleaned.ui),
    pinnedVersions: copySafeRecord(cleaned.pinnedVersions),
    ignoredHarnesses: Array.isArray(cleaned.ignoredHarnesses) ? [...cleaned.ignoredHarnesses] : [],
    updateOverrides: copySafeRecord(cleaned.updateOverrides),
    customHarnesses: Array.isArray(cleaned.customHarnesses) ? [...cleaned.customHarnesses] : [],
  };
}

function mergeUiObjects(existingUi, rawPatchUi) {
  const baseUi = normalizeUi(existingUi);
  const patchUi = sanitizeConfigInput(rawPatchUi);
  let mergedTabs = { ...baseUi.tabs };
  if (Object.hasOwn(patchUi, 'tabs')) {
    mergedTabs =
      patchUi.tabs && typeof patchUi.tabs === 'object' && !Array.isArray(patchUi.tabs)
        ? { ...baseUi.tabs, ...sanitizeConfigInput(patchUi.tabs) }
        : patchUi.tabs;
  }
  return {
    ...baseUi,
    ...patchUi,
    tabs: mergedTabs,
  };
}

function resolveConfigDir(opts = {}) {
  if (opts && typeof opts.configDir === 'string' && opts.configDir.trim()) {
    return path.resolve(opts.configDir.trim());
  }
  if (process.env.HM_CONFIG_DIR && process.env.HM_CONFIG_DIR.trim()) {
    return path.resolve(process.env.HM_CONFIG_DIR.trim());
  }
  return getConfigDir();
}

export function getConfigPath(opts = {}) {
  return path.join(resolveConfigDir(opts), 'config.json');
}

/**
 * Check whether config.json exists on disk (including symlinks) without throwing on ENOENT.
 *
 * @param {{ configDir?: string }} [opts]
 * @returns {boolean}
 */
export function configFileExists(opts = {}) {
  try {
    fs.lstatSync(getConfigPath(opts));
    return true;
  } catch (err) {
    return err?.code !== 'ENOENT';
  }
}

/**
 * Resolve effective UI flags, preset defaults, and visible tabs for a config and optional CLI session overrides.
 *
 * @param {Record<string, unknown>} [config]
 * @param {Record<string, unknown>} [sessionOverrides]
 * @returns {import('./types.js').EffectiveUi}
 */
export function resolveEffectiveUi(config = {}, sessionOverrides = {}) {
  const cfg = normalizeConfig(config);
  const overrides = sessionOverrides && typeof sessionOverrides === 'object' && !Array.isArray(sessionOverrides)
    ? sessionOverrides
    : {};
  const isCliViewOverride = overrides.viewMode === 'simple' || overrides.viewMode === 'full';
  const viewMode = isCliViewOverride ? overrides.viewMode : cfg.viewMode;
  const isFull = viewMode === 'full';

  const ui = cfg.ui;
  const showRamChip = ui.showRamChip ?? isFull;
  const showDoctorChip = ui.showDoctorChip ?? isFull;
  const showWslChip = ui.showWslChip ?? isFull;
  const showThemeHint = ui.showThemeHint ?? isFull;
  const inspectorMode = ui.inspectorMode ?? (isFull ? 'split' : 'popup');

  const tabs = {
    installed: true,
    discover: ui.tabs.discover ?? true,
    doctor: ui.tabs.doctor ?? isFull,
    ecosystem: ui.tabs.ecosystem ?? isFull,
  };
  const visibleTabIds = CANONICAL_TAB_IDS.filter((id) => tabs[id]);

  const density =
    overrides.density === 'compact' || overrides.density === 'comfortable' ? overrides.density : cfg.density;
  const reducedMotion = typeof overrides.reducedMotion === 'boolean' ? overrides.reducedMotion : cfg.reducedMotion;

  let asciiMode = cfg.icons === 'ascii';
  if (typeof overrides.asciiMode === 'boolean') {
    asciiMode = overrides.asciiMode;
  } else if (overrides.icons === 'ascii' || overrides.iconOverride === 'ascii') {
    asciiMode = true;
  } else if (
    (typeof overrides.iconOverride === 'string' && VALID_ICON_MODES.has(overrides.iconOverride)) ||
    (typeof overrides.icons === 'string' && VALID_ICON_MODES.has(overrides.icons))
  ) {
    asciiMode = false;
  }

  return {
    viewMode,
    showRamChip,
    showDoctorChip,
    showWslChip,
    showThemeHint,
    inspectorMode,
    tabs,
    visibleTabIds,
    density,
    reducedMotion,
    asciiMode,
    isCliViewOverride,
  };
}

function hasExplicitConfigOpt(opts = {}) {
  return Boolean(opts && typeof opts.configDir === 'string' && opts.configDir.trim());
}

function hasExplicitConfigDir(opts = {}) {
  if (hasExplicitConfigOpt(opts)) return true;
  if (process.env.HM_CONFIG_DIR && process.env.HM_CONFIG_DIR.trim()) return true;
  return false;
}

function readRegularConfigNoFollow(filePath) {
  const legacyDir = path.dirname(filePath);
  const constants = fs.constants || {};
  const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
  const nonBlock = typeof constants.O_NONBLOCK === 'number' ? constants.O_NONBLOCK : 0;
  const openFlags = (constants.O_RDONLY ?? 0) | noFollow | nonBlock;

  let fd = null;
  try {
    const dirStat = fs.lstatSync(legacyDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;
    fd = fs.openSync(filePath, openFlags);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > 4 * 1024 * 1024) return null;
    if (!noFollow) {
      const realParent =
        typeof fs.realpathSync?.native === 'function'
          ? fs.realpathSync.native(legacyDir)
          : fs.realpathSync(legacyDir);
      const realFile =
        typeof fs.realpathSync?.native === 'function'
          ? fs.realpathSync.native(filePath)
          : fs.realpathSync(filePath);
      if (normalizeFsPath(realFile) !== normalizeFsPath(path.join(realParent, path.basename(filePath)))) {
        return null;
      }
    }
    return fs.readFileSync(fd, 'utf8');
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function readRegularFileNonBlocking(filePath) {
  const constants = fs.constants || {};
  const nonBlock = typeof constants.O_NONBLOCK === 'number' ? constants.O_NONBLOCK : 0;
  const openFlags = (constants.O_RDONLY ?? 0) | nonBlock;
  let fd = null;
  try {
    fd = fs.openSync(filePath, openFlags);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      return { text: null, err: null };
    }
    return { text: fs.readFileSync(fd, 'utf8'), err: null };
  } catch (err) {
    return { text: null, err };
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

/**
 * Read and normalize `config.json` strictly read-only (no legacy directory migration or filesystem writes).
 * Uses `O_NONBLOCK` + regular-file verification so non-regular files (e.g. POSIX FIFOs) never block startup.
 *
 * @param {{ configDir?: string }} [opts]
 * @returns {import('./types.js').HmConfig}
 */
export function loadConfigReadOnly(opts = {}) {
  const explicitDir = hasExplicitConfigDir(opts);
  const configFile = getConfigPath(opts);
  const primary = readRegularFileNonBlocking(configFile);
  let text = primary.text;
  if (
    text === null &&
    !explicitDir &&
    (primary.err?.code === 'ENOENT' ||
      primary.err?.code === 'ENOTDIR' ||
      primary.err?.code === 'EACCES' ||
      primary.err?.code === 'EPERM')
  ) {
    text = readRegularConfigNoFollow(path.join(getLegacyConfigDir(), 'config.json'));
  }
  if (text === null) return createDefaultConfig();
  try {
    const raw = JSON.parse(text);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return createDefaultConfig();
    return normalizeConfig(raw);
  } catch {
    return createDefaultConfig();
  }
}

export function loadConfig(opts = {}) {
  const explicitOpt = hasExplicitConfigOpt(opts);
  // Still migrate separate default XDG cache dir when HM_CONFIG_DIR env var is set
  // (migrateLegacyAppDirs itself skips config dir migration whenever HM_CONFIG_DIR is set).
  if (!explicitOpt) {
    migrateLegacyAppDirs();
  }
  return loadConfigReadOnly(opts);
}

function splitPathSegments(relPath) {
  return relPath
    .split(process.platform === 'win32' ? /[\\/]+/ : '/')
    .filter((seg) => seg.length > 0);
}

function hasTrailingSeparator(p) {
  return p.endsWith('/') || (process.platform === 'win32' && p.endsWith('\\'));
}

function resolveSymlinkLeftToRight(configFile, startDir, initialLinkTarget) {
  let curPath;
  let pending;
  let expectsDir = hasTrailingSeparator(initialLinkTarget);

  if (path.isAbsolute(initialLinkTarget)) {
    let root = path.parse(initialLinkTarget).root;
    if (process.platform === 'win32' && (root === '\\' || root === '/')) {
      root = path.parse(startDir).root || root;
    }
    curPath = root;
    pending = splitPathSegments(initialLinkTarget.slice(path.parse(initialLinkTarget).root.length));
  } else {
    curPath = startDir;
    pending = splitPathSegments(initialLinkTarget);
  }

  let hops = 1;
  let hasMissingPrefix = false;

  while (pending.length > 0) {
    const seg = pending.shift();
    if (!seg) continue;

    if (seg === '.') {
      if (hasMissingPrefix) {
        const err = new Error(`ENOENT: no such file or directory, stat '${curPath}'`);
        err.code = 'ENOENT';
        throw err;
      }
      const curStat = fs.statSync(curPath);
      if (!curStat.isDirectory()) {
        const err = new Error(`ENOTDIR: not a directory, scandir '${curPath}'`);
        err.code = 'ENOTDIR';
        throw err;
      }
      if (pending.length === 0) {
        expectsDir = true;
      }
      continue;
    }

    if (seg === '..') {
      if (hasMissingPrefix) {
        const err = new Error(
          `Cannot traverse '..' through non-existent directory in config symlink target: ${configFile}`
        );
        err.code = 'EINVAL';
        throw err;
      }
      const curStat = fs.statSync(curPath);
      if (!curStat.isDirectory()) {
        const err = new Error(`ENOTDIR: not a directory, scandir '${curPath}'`);
        err.code = 'ENOTDIR';
        throw err;
      }
      curPath = path.dirname(curPath);
      continue;
    }

    if (hasMissingPrefix) {
      curPath = path.join(curPath, seg);
      continue;
    }

    const candidate = path.join(curPath, seg);
    let candStat = null;
    try {
      candStat = fs.lstatSync(candidate);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        curPath = candidate;
        hasMissingPrefix = true;
        continue;
      }
      throw err;
    }

    if (candStat.isSymbolicLink()) {
      hops += 1;
      if (hops > MAX_SYMLINK_HOPS) {
        const loopErr = new Error(`Too many symbolic links encountered resolving config path: ${configFile}`);
        loopErr.code = 'ELOOP';
        throw loopErr;
      }
      const nextTarget = fs.readlinkSync(candidate);
      if (pending.length === 0 && hasTrailingSeparator(nextTarget)) {
        expectsDir = true;
      }
      if (path.isAbsolute(nextTarget)) {
        let root = path.parse(nextTarget).root;
        if (process.platform === 'win32' && (root === '\\' || root === '/')) {
          root = path.parse(curPath).root || root;
        }
        curPath = root;
        const targetSegs = splitPathSegments(nextTarget.slice(path.parse(nextTarget).root.length));
        pending.unshift(...targetSegs);
      } else {
        const targetSegs = splitPathSegments(nextTarget);
        pending.unshift(...targetSegs);
      }
      continue;
    }

    if (pending.length > 0 && !candStat.isDirectory()) {
      const notDirErr = new Error(`ENOTDIR: not a directory, scandir '${candidate}'`);
      notDirErr.code = 'ENOTDIR';
      throw notDirErr;
    }

    curPath = candidate;
  }

  if (expectsDir) {
    const dirErr = new Error(`Config symlink target is a directory: ${curPath}`);
    dirErr.code = 'EISDIR';
    throw dirErr;
  }

  if (hasMissingPrefix) {
    return {
      targetPath: curPath,
      targetDir: path.dirname(curPath),
      existingStat: null,
      exists: false,
    };
  }

  const resolvedTarget = fs.realpathSync(curPath);
  const targetStat = fs.statSync(resolvedTarget);
  if (targetStat.isDirectory()) {
    const dirErr = new Error(`Config symlink target is a directory: ${resolvedTarget}`);
    dirErr.code = 'EISDIR';
    throw dirErr;
  }

  return {
    targetPath: resolvedTarget,
    targetDir: path.dirname(resolvedTarget),
    existingStat: targetStat,
    exists: true,
  };
}

function resolveConfigWriteTarget(configFile, configDir) {
  let existingStat = null;
  try {
    existingStat = fs.lstatSync(configFile);
  } catch (statErr) {
    if (statErr?.code !== 'ENOENT') throw statErr;
  }

  if (!existingStat) {
    return {
      targetPath: configFile,
      targetDir: configDir,
      existingStat: null,
      exists: false,
    };
  }

  if (existingStat.isDirectory()) {
    const dirErr = new Error(`Config path is a directory: ${configFile}`);
    dirErr.code = 'EISDIR';
    throw dirErr;
  }

  if (!existingStat.isSymbolicLink()) {
    return {
      targetPath: configFile,
      targetDir: configDir,
      existingStat,
      exists: true,
    };
  }

  // Resolve symlink components left-to-right in filesystem order (up to MAX_SYMLINK_HOPS)
  // so symlinks before '..' match kernel resolution and dangling targets resolve accurately.
  const startDir = fs.realpathSync(path.dirname(configFile));
  const initialLinkTarget = fs.readlinkSync(configFile);
  return resolveSymlinkLeftToRight(configFile, startDir, initialLinkTarget);
}

function readExistingConfigStrict(targetPath, displayPath) {
  const rawText = fs.readFileSync(targetPath, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (parseErr) {
    // Never forward raw JSON.parse error messages verbatim — they can quote unquoted file content/credentials.
    const rawMsg = String(parseErr?.message || '');
    const lineColMatch = /line\s+(\d+)\s+column\s+(\d+)/i.exec(rawMsg);
    const posMatch = /position\s+(\d+)/i.exec(rawMsg);
    let locSuffix = '';
    if (lineColMatch) {
      locSuffix = ` at line ${lineColMatch[1]} column ${lineColMatch[2]}`;
    } else if (posMatch) {
      locSuffix = ` at position ${posMatch[1]}`;
    }
    const err = new Error(`Failed to parse config file ${displayPath} (invalid JSON${locSuffix})`);
    err.code = 'ECONFIGPARSE';
    throw err;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const err = new Error(`Existing config (${displayPath}) must be a JSON object`);
    err.code = 'ECONFIGINVALID';
    throw err;
  }
  return normalizeConfig(parsed);
}

/**
 * @param {Record<string, unknown>} input
 * @param {{ configDir?: string, replace?: boolean }} [opts]
 * @param {{ replace?: boolean }} [mode]
 * @returns {{ ok: true, config: import('./types.js').HmConfig, path: string } | { ok: false, error: string, code: string | null, config: import('./types.js').HmConfig, path: string }}
 */
function writeConfigAtomic(input, opts = {}, { replace = false } = {}) {
  const configDir = resolveConfigDir(opts);
  const configFile = path.join(configDir, 'config.json');
  const shouldReplace = Boolean(replace || opts?.replace === true);
  let next = normalizeConfig(input);

  let tmpFile = null;
  let renamed = false;
  try {
    const target = resolveConfigWriteTarget(configFile, configDir);

    // On POSIX, atomic rename would otherwise silently replace a read-only (0444) config file.
    if (process.platform !== 'win32' && target.exists) {
      fs.accessSync(target.targetPath, fs.constants.W_OK);
      if (target.existingStat && (target.existingStat.mode & 0o222) === 0) {
        const roErr = new Error(`EACCES: permission denied, open '${target.targetPath}'`);
        roErr.code = 'EACCES';
        throw roErr;
      }
    }

    if (shouldReplace) {
      next = normalizeConfig(input);
    } else if (target.exists) {
      // Require existing config to be readable and valid JSON before merging so we never clobber it silently.
      const existing = readExistingConfigStrict(target.targetPath, configFile);
      const cleanPatch = sanitizeConfigInput(input);
      const mergedInput = { ...existing, ...cleanPatch };
      if (Object.hasOwn(cleanPatch, 'ui') && cleanPatch.ui && typeof cleanPatch.ui === 'object' && !Array.isArray(cleanPatch.ui)) {
        mergedInput.ui = mergeUiObjects(existing.ui, cleanPatch.ui);
      }
      next = normalizeConfig(mergedInput);
    } else {
      // When canonical config.json does not yet exist (e.g. migration deferred on no-hardlink FS),
      // merge the patch over any valid legacy harness-manager/config.json so pins/overrides are preserved.
      let legacyBase = null;
      if (!hasExplicitConfigDir(opts)) {
        const legacyText = readRegularConfigNoFollow(path.join(getLegacyConfigDir(), 'config.json'));
        if (legacyText !== null) {
          try {
            const parsedLegacy = JSON.parse(legacyText);
            if (parsedLegacy && typeof parsedLegacy === 'object' && !Array.isArray(parsedLegacy)) {
              legacyBase = normalizeConfig(parsedLegacy);
            }
          } catch {}
        }
      }
      if (legacyBase) {
        const cleanPatch = sanitizeConfigInput(input);
        const mergedInput = { ...legacyBase, ...cleanPatch };
        if (Object.hasOwn(cleanPatch, 'ui') && cleanPatch.ui && typeof cleanPatch.ui === 'object' && !Array.isArray(cleanPatch.ui)) {
          mergedInput.ui = mergeUiObjects(legacyBase.ui, cleanPatch.ui);
        }
        next = normalizeConfig(mergedInput);
      } else {
        next = normalizeConfig(input);
      }
    }

    const payload = JSON.stringify(next, null, 2) + '\n';
    fs.mkdirSync(target.targetDir, { recursive: true });
    if (process.platform !== 'win32') {
      fs.accessSync(target.targetDir, fs.constants.W_OK);
    }

    tmpFile = path.join(
      target.targetDir,
      `.config.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`
    );
    fs.writeFileSync(tmpFile, payload, { encoding: 'utf8', mode: 0o600 });
    if (process.platform !== 'win32' && target.exists && target.existingStat) {
      // Clamp replacement permissions to owner-only so group/other never gain read access to config credentials.
      const clampedMode = (target.existingStat.mode & 0o600) || 0o600;
      fs.chmodSync(tmpFile, clampedMode);
    }
    fs.renameSync(tmpFile, target.targetPath);
    renamed = true;
    return { ok: true, config: next, path: configFile };
  } catch (err) {
    if (tmpFile && !renamed) {
      try {
        fs.unlinkSync(tmpFile);
      } catch {
        // Best-effort temp file cleanup (including partial writes on ENOSPC)
      }
    }
    return {
      ok: false,
      error: err?.message || String(err),
      code: err?.code || null,
      config: next,
      path: configFile,
    };
  }
}

/**
 * Atomically persist a config patch to disk (temp file + rename) and return
 * a structured result so callers can surface write errors cleanly.
 *
 * @param {Record<string, unknown>} patch
 * @param {{ configDir?: string, replace?: boolean }} [opts]
 * @returns {{ ok: true, config: import('./types.js').HmConfig, path: string } | { ok: false, error: string, code: string | null, config: import('./types.js').HmConfig, path: string }}
 */
export function saveConfigSafe(patch, opts = {}) {
  return writeConfigAtomic(patch, opts, { replace: Boolean(opts?.replace === true) });
}

/**
 * Atomically replace config.json with `{ ...DEFAULT_CONFIG, ...(sanitized nextConfig) }`
 * without merging obsolete or unknown keys from any existing config file.
 *
 * @param {Record<string, unknown>} nextConfig
 * @param {{ configDir?: string }} [opts]
 * @returns {{ ok: true, config: import('./types.js').HmConfig, path: string } | { ok: false, error: string, code: string | null, config: import('./types.js').HmConfig, path: string }}
 */
export function replaceConfigSafe(nextConfig, opts = {}) {
  return writeConfigAtomic(nextConfig, opts, { replace: true });
}

export function saveConfig(patch, opts = {}) {
  return saveConfigSafe(patch, opts);
}
