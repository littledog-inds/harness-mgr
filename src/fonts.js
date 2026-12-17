import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { IS_WIN, IS_WSL } from './platform.js';
import { parseJsoncSafe } from './parsers/jsonc.js';

const HOME = os.homedir();
const LOCAL_APPDATA = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
const SYSTEM_FONTS_DIR = path.join(process.env.WINDIR || 'C:\\Windows', 'Fonts');
const USER_FONTS_DIR = path.join(LOCAL_APPDATA, 'Microsoft', 'Windows', 'Fonts');

const NERD_FONT_NAME_RE = /(?:nerd\s*font|\bNF[MP]?\b|Caskaydia|MesloLG[SM]?|Hack\s*NF|FiraCode\s*NF|JetBrainsMono\s*NF)/i;
const NERD_FONT_FILE_RE = /(?:NerdFont|Nerd[_ -]?Font|Caskaydia|MesloLG[SM]?.*NF|NF[MP]?[-_.])/i;

let cachedDetection = null;

function findWindowsTerminalSettings() {
  const candidates = [];

  if (IS_WIN) {
    const pkgRoot = path.join(LOCAL_APPDATA, 'Packages');
    try {
      if (fs.existsSync(pkgRoot)) {
        for (const entry of fs.readdirSync(pkgRoot, { withFileTypes: true })) {
          if (entry.isDirectory() && /^Microsoft\.WindowsTerminal/i.test(entry.name)) {
            const p = path.join(pkgRoot, entry.name, 'LocalState', 'settings.json');
            if (fs.existsSync(p)) candidates.push(p);
          }
        }
      }
    } catch {
      // Ignore unreadable or missing Windows Terminal settings directory.
    }
    const unpackaged = path.join(LOCAL_APPDATA, 'Microsoft', 'Windows Terminal', 'settings.json');
    if (fs.existsSync(unpackaged)) candidates.push(unpackaged);
  } else if (IS_WSL) {
    // When running inside WSL under Windows Terminal, inspect the host Windows Terminal settings.json
    try {
      const usersRoot = '/mnt/c/Users';
      if (fs.existsSync(usersRoot)) {
        for (const u of fs.readdirSync(usersRoot, { withFileTypes: true })) {
          if (!u.isDirectory() || /^(Public|Default|Default User|All Users)$/i.test(u.name)) continue;
          const pkgRoot = path.join(usersRoot, u.name, 'AppData', 'Local', 'Packages');
          if (!fs.existsSync(pkgRoot)) continue;
          for (const entry of fs.readdirSync(pkgRoot, { withFileTypes: true })) {
            if (entry.isDirectory() && /^Microsoft\.WindowsTerminal/i.test(entry.name)) {
              const p = path.join(pkgRoot, entry.name, 'LocalState', 'settings.json');
              if (fs.existsSync(p)) candidates.push(p);
            }
          }
        }
      }
    } catch {
      // Ignore unreadable or missing Windows Terminal settings directory.
    }
  }

  return candidates;
}

function inspectWindowsTerminalFont() {
  const files = findWindowsTerminalSettings();
  for (const file of files) {
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const parsed = parseJsoncSafe(raw);
      if (!parsed) continue;
      const defaultFace = parsed?.profiles?.defaults?.font?.face || null;
      const defaultGuid = parsed?.defaultProfile || null;
      const profiles = Array.isArray(parsed?.profiles?.list) ? parsed.profiles.list : [];
      const defaultProfile = defaultGuid
        ? profiles.find((p) => String(p.guid || '').toLowerCase() === String(defaultGuid).toLowerCase())
        : null;
      const activeFace = defaultProfile?.font?.face || defaultFace || null;
      const anyProfileNerdFace = profiles.find((p) => p?.font?.face && NERD_FONT_NAME_RE.test(p.font.face))?.font?.face || null;

      return {
        settingsPath: file,
        terminalFont: activeFace,
        defaultFont: defaultFace,
        terminalHasNerdFont: Boolean(activeFace && NERD_FONT_NAME_RE.test(activeFace)),
        anyProfileNerdFace,
      };
    } catch {
      // Skip unreadable or malformed Windows Terminal settings file.
    }
  }
  return {
    settingsPath: null,
    terminalFont: null,
    defaultFont: null,
    terminalHasNerdFont: false,
    anyProfileNerdFace: null,
  };
}

function hasControlChars(str) {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Resolve `$XDG_DATA_HOME/fonts` when `XDG_DATA_HOME` is an absolute, valid POSIX path.
 * Ignores empty, relative, root-only, or control-character-containing values.
 */
export function resolveXdgDataFontsDir(env = process.env) {
  const raw = env?.XDG_DATA_HOME;
  if (typeof raw !== 'string' || raw.length === 0) return null;
  if (!raw.startsWith('/') || hasControlChars(raw)) return null;
  const normalized = path.posix.normalize(raw);
  if (!normalized || normalized === '/' || !normalized.startsWith('/')) return null;
  return path.posix.join(normalized, 'fonts');
}

/**
 * Return the ordered, deduplicated list of font search directories for the target platform.
 */
export function getInstalledFontSearchDirs(opts = {}) {
  const isWin =
    opts.isWin !== undefined
      ? Boolean(opts.isWin)
      : opts.platform
        ? opts.platform === 'win32'
        : IS_WIN;

  if (isWin) {
    if (!opts.homeDir && !opts.env) {
      return [USER_FONTS_DIR, SYSTEM_FONTS_DIR];
    }
    const homeDir = opts.homeDir || HOME;
    const localAppData =
      opts.env?.LOCALAPPDATA ||
      (opts.homeDir ? path.join(homeDir, 'AppData', 'Local') : LOCAL_APPDATA);
    const winDir =
      opts.env?.WINDIR || (opts.env ? 'C:\\Windows' : process.env.WINDIR || 'C:\\Windows');
    return [
      path.join(localAppData, 'Microsoft', 'Windows', 'Fonts'),
      path.join(winDir, 'Fonts'),
    ];
  }

  const homeDir = opts.homeDir || HOME;
  const env = opts.env || process.env;
  const p = path.posix;
  const candidates = [];
  const xdgFontsDir = resolveXdgDataFontsDir(env);
  if (xdgFontsDir) candidates.push(xdgFontsDir);
  candidates.push(
    p.join(homeDir, '.local', 'share', 'fonts'),
    p.join(homeDir, '.fonts'),
    '/usr/local/share/fonts',
    '/usr/share/fonts',
    '/Library/Fonts',
    p.join(homeDir, 'Library', 'Fonts')
  );

  const seen = new Set();
  const dirs = [];
  for (const dir of candidates) {
    const norm = p.normalize(dir);
    if (seen.has(norm)) continue;
    seen.add(norm);
    dirs.push(norm);
  }
  return dirs;
}

function walkFontDir(dir, families, depth = 3, fsImpl = fs, pathImpl = path) {
  if (depth <= 0) return;
  try {
    if (!fsImpl.existsSync(dir)) return;
    for (const entry of fsImpl.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        walkFontDir(pathImpl.join(dir, entry.name), families, depth - 1, fsImpl, pathImpl);
      } else if (/\.(ttf|otf|ttc)$/i.test(entry.name) && NERD_FONT_FILE_RE.test(entry.name)) {
        const family = entry.name
          .replace(/\.(ttf|otf|ttc)$/i, '')
          .replace(/[-_](?:Regular|Bold|Italic|Light|Medium|SemiBold|ExtraBold|ExtraLight|Thin|Black|Heavy).*$/i, '')
          .replace(/(?:Mono|Propo)$/i, '');
        families.add(family || entry.name);
      }
    }
  } catch {
    // Ignore unreadable or missing font directory.
  }
}

function scanInstalledNerdFonts(opts = {}) {
  const isWin =
    opts.isWin !== undefined
      ? Boolean(opts.isWin)
      : opts.platform
        ? opts.platform === 'win32'
        : IS_WIN;
  const fsImpl = opts.fs || fs;
  const pathImpl = isWin ? path : path.posix;
  const families = new Set();
  const dirs = getInstalledFontSearchDirs(opts);
  for (const dir of dirs) {
    walkFontDir(dir, families, isWin ? 1 : 3, fsImpl, pathImpl);
  }
  return [...families].sort();
}

/**
 * Detect whether a Nerd Font is installed and active in the terminal (Windows, WSL, Linux, macOS).
 */
export function detectNerdFont(force = false, opts = null) {
  const hasCustomOpts = Boolean(opts && typeof opts === 'object');
  if (!hasCustomOpts && cachedDetection && !force) return cachedDetection;

  const isWin = hasCustomOpts
    ? opts.isWin !== undefined
      ? Boolean(opts.isWin)
      : opts.platform
        ? opts.platform === 'win32'
        : IS_WIN
    : IS_WIN;
  const isWsl = hasCustomOpts
    ? opts.isWsl !== undefined
      ? Boolean(opts.isWsl)
      : !opts.platform && IS_WSL
    : IS_WSL;

  const wt =
    isWin || isWsl
      ? inspectWindowsTerminalFont()
      : {
          settingsPath: null,
          terminalFont: null,
          defaultFont: null,
          terminalHasNerdFont: false,
          anyProfileNerdFace: null,
        };
  const installedFonts = scanInstalledNerdFonts(hasCustomOpts ? opts : {});
  const detected = wt.terminalHasNerdFont || installedFonts.length > 0;

  let reason = 'No Nerd Font detected';
  if (wt.terminalHasNerdFont && installedFonts.length > 0) {
    reason = `Windows Terminal uses "${wt.terminalFont}" (${installedFonts[0]} installed)`;
  } else if (wt.terminalHasNerdFont) {
    reason = `Windows Terminal uses "${wt.terminalFont}"`;
  } else if (installedFonts.length > 0) {
    reason = `${installedFonts[0]} installed (terminal font: ${wt.terminalFont || 'default'})`;
  }

  const result = {
    detected,
    terminalFont: wt.terminalFont,
    terminalHasNerdFont: wt.terminalHasNerdFont,
    installedFonts,
    settingsPath: wt.settingsPath,
    reason,
  };
  if (!hasCustomOpts) cachedDetection = result;
  return result;
}

function createSkippedDetection(reason) {
  return {
    detected: false,
    terminalFont: null,
    terminalHasNerdFont: false,
    installedFonts: [],
    settingsPath: null,
    reason,
  };
}

function hasFontScanOverrides(opts) {
  if (!opts || typeof opts !== 'object') return false;
  return Boolean(
    opts.platform !== undefined ||
      opts.isWin !== undefined ||
      opts.isWsl !== undefined ||
      opts.homeDir !== undefined ||
      opts.fs !== undefined ||
      (opts.env && opts.env !== process.env)
  );
}

/**
 * Return the validated `HM_ICONS` environment override (`'auto' | 'nerd' | 'unicode' | 'ascii'`), or `null` if unset/invalid.
 *
 * @param {Record<string, string | undefined> | null | undefined} [env]
 * @returns {'auto' | 'nerd' | 'unicode' | 'ascii' | null}
 */
export function getIconEnvOverride(env = process.env) {
  const envRaw = String(env?.HM_ICONS || '').trim().toLowerCase();
  if (envRaw === 'nerd' || envRaw === 'unicode' || envRaw === 'ascii' || envRaw === 'auto') {
    return envRaw;
  }
  return null;
}

/**
 * Resolve effective icon mode ('nerd' | 'unicode' | 'ascii') from config setting ('auto' | 'nerd' | 'unicode' | 'ascii')
 * and optional CLI/env override.
 *
 * Accepts either `(configSetting, cliOverride, opts)` or `(configSetting, opts)`.
 * When effective setting is `'auto'`, falls back to `'ascii'` (skipping Nerd Font detection)
 * when `opts.json`, `opts.plain`, `TERM=dumb`, or stdout is not a TTY.
 *
 * @param {string} [configSetting]
 * @param {string | null | Record<string, any>} [cliOverride]
 * @param {Record<string, any> | null} [opts]
 */
export function resolveIconMode(configSetting = 'auto', cliOverride = null, opts = null) {
  /** @type {string | null} */
  let resolvedCliOverride = null;
  /** @type {Record<string, any> | null} */
  let resolvedOpts = opts;

  if (cliOverride && typeof cliOverride === 'object') {
    resolvedOpts = cliOverride;
    resolvedCliOverride =
      typeof cliOverride.cliOverride === 'string' ? cliOverride.cliOverride : null;
  } else if (typeof cliOverride === 'string' && cliOverride.length > 0) {
    resolvedCliOverride = cliOverride;
  }

  const env = resolvedOpts?.env || process.env;
  const envOverride = resolvedOpts?.ignoreEnv === true ? null : getIconEnvOverride(env);
  const effectiveSetting = resolvedCliOverride || envOverride || configSetting || 'auto';

  const detect = () =>
    hasFontScanOverrides(resolvedOpts) ? detectNerdFont(true, resolvedOpts) : detectNerdFont();

  if (effectiveSetting === 'ascii') {
    return {
      mode: 'ascii',
      setting: 'ascii',
      detection: createSkippedDetection('explicit ascii icon mode'),
    };
  }
  if (effectiveSetting === 'nerd') {
    return {
      mode: 'nerd',
      setting: 'nerd',
      detection: createSkippedDetection('explicit nerd icon mode'),
    };
  }
  if (effectiveSetting === 'unicode') {
    return {
      mode: 'unicode',
      setting: 'unicode',
      detection: createSkippedDetection('explicit unicode icon mode'),
    };
  }

  // Effective setting is 'auto': degrade cleanly to ASCII for machine output, TERM=dumb, or non-TTY stdout
  if (resolvedOpts?.json === true) {
    return {
      mode: 'ascii',
      setting: 'auto',
      detection: createSkippedDetection('JSON output (ASCII fallback)'),
    };
  }
  if (resolvedOpts?.plain === true) {
    return {
      mode: 'ascii',
      setting: 'auto',
      detection: createSkippedDetection('plain output (ASCII fallback)'),
    };
  }
  const term = String(env?.TERM ?? '').trim().toLowerCase();
  if (term === 'dumb') {
    return {
      mode: 'ascii',
      setting: 'auto',
      detection: createSkippedDetection('TERM=dumb (ASCII fallback)'),
    };
  }

  let isTTY;
  if (resolvedOpts && resolvedOpts.isTTY !== undefined) {
    isTTY = Boolean(resolvedOpts.isTTY);
  } else if (resolvedOpts && resolvedOpts.stdout !== undefined) {
    isTTY = Boolean(resolvedOpts.stdout?.isTTY);
  } else {
    isTTY = Boolean(process.stdout?.isTTY);
  }

  if (!isTTY) {
    return {
      mode: 'ascii',
      setting: 'auto',
      detection: createSkippedDetection('non-TTY stdout (ASCII fallback)'),
    };
  }

  const detection = detect();
  const autoUseNerd =
    detection.terminalHasNerdFont ||
    (!detection.terminalFont && detection.installedFonts.length > 0);

  return {
    mode: autoUseNerd ? 'nerd' : 'unicode',
    setting: 'auto',
    detection,
  };
}
