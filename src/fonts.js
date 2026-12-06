import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { IS_WIN, IS_WSL } from './platform.js';

const HOME = os.homedir();
const LOCAL_APPDATA = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
const SYSTEM_FONTS_DIR = path.join(process.env.WINDIR || 'C:\\Windows', 'Fonts');
const USER_FONTS_DIR = path.join(LOCAL_APPDATA, 'Microsoft', 'Windows', 'Fonts');

const NERD_FONT_NAME_RE = /(?:nerd\s*font|\bNF[MP]?\b|Caskaydia|MesloLG[SM]?|Hack\s*NF|FiraCode\s*NF|JetBrainsMono\s*NF)/i;
const NERD_FONT_FILE_RE = /(?:NerdFont|Nerd[_ -]?Font|Caskaydia|MesloLG[SM]?.*NF|NF[MP]?[-_.])/i;

let cachedDetection = null;

function stripJsonComments(text) {
  return text
    .replace(/^\uFEFF/, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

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
    } catch {}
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
    } catch {}
  }

  return candidates;
}

function inspectWindowsTerminalFont() {
  const files = findWindowsTerminalSettings();
  for (const file of files) {
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const parsed = JSON.parse(stripJsonComments(raw));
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
    } catch {}
  }
  return {
    settingsPath: null,
    terminalFont: null,
    defaultFont: null,
    terminalHasNerdFont: false,
    anyProfileNerdFace: null,
  };
}

function walkFontDir(dir, families, depth = 3) {
  if (depth <= 0) return;
  try {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        walkFontDir(path.join(dir, entry.name), families, depth - 1);
      } else if (/\.(ttf|otf|ttc)$/i.test(entry.name) && NERD_FONT_FILE_RE.test(entry.name)) {
        const family = entry.name
          .replace(/\.(ttf|otf|ttc)$/i, '')
          .replace(/[-_](?:Regular|Bold|Italic|Light|Medium|SemiBold|ExtraBold|ExtraLight|Thin|Black|Heavy).*$/i, '')
          .replace(/(?:Mono|Propo)$/i, '');
        families.add(family || entry.name);
      }
    }
  } catch {}
}

function scanInstalledNerdFonts() {
  const families = new Set();
  const dirs = IS_WIN
    ? [USER_FONTS_DIR, SYSTEM_FONTS_DIR]
    : [
        path.join(HOME, '.local', 'share', 'fonts'),
        path.join(HOME, '.fonts'),
        '/usr/local/share/fonts',
        '/usr/share/fonts',
        '/Library/Fonts',
        path.join(HOME, 'Library', 'Fonts'),
      ];
  for (const dir of dirs) {
    walkFontDir(dir, families, IS_WIN ? 1 : 3);
  }
  return [...families].sort();
}

/**
 * Detect whether a Nerd Font is installed and active in the terminal (Windows, WSL, Linux, macOS).
 */
export function detectNerdFont(force = false) {
  if (cachedDetection && !force) return cachedDetection;

  const wt = inspectWindowsTerminalFont();
  const installedFonts = scanInstalledNerdFonts();
  const detected = wt.terminalHasNerdFont || installedFonts.length > 0;

  let reason = 'No Nerd Font detected';
  if (wt.terminalHasNerdFont && installedFonts.length > 0) {
    reason = `Windows Terminal uses "${wt.terminalFont}" (${installedFonts[0]} installed)`;
  } else if (wt.terminalHasNerdFont) {
    reason = `Windows Terminal uses "${wt.terminalFont}"`;
  } else if (installedFonts.length > 0) {
    reason = `${installedFonts[0]} installed (terminal font: ${wt.terminalFont || 'default'})`;
  }

  cachedDetection = {
    detected,
    terminalFont: wt.terminalFont,
    terminalHasNerdFont: wt.terminalHasNerdFont,
    installedFonts,
    settingsPath: wt.settingsPath,
    reason,
  };
  return cachedDetection;
}

/**
 * Resolve effective icon mode ('nerd' | 'unicode' | 'ascii') from config setting ('auto' | 'nerd' | 'unicode' | 'ascii')
 * and optional CLI/env override.
 */
export function resolveIconMode(configSetting = 'auto', cliOverride = null) {
  const detection = detectNerdFont();
  const envRaw = (process.env.HM_ICONS || '').trim().toLowerCase();
  const effectiveSetting =
    cliOverride ||
    (envRaw === 'nerd' || envRaw === 'unicode' || envRaw === 'ascii' || envRaw === 'auto' ? envRaw : configSetting) ||
    'auto';

  if (effectiveSetting === 'ascii') {
    return { mode: 'ascii', setting: 'ascii', detection };
  }
  if (effectiveSetting === 'nerd') {
    return { mode: 'nerd', setting: 'nerd', detection };
  }
  if (effectiveSetting === 'unicode') {
    return { mode: 'unicode', setting: 'unicode', detection };
  }

  const autoUseNerd =
    detection.terminalHasNerdFont ||
    (!detection.terminalFont && detection.installedFonts.length > 0);

  return {
    mode: autoUseNerd ? 'nerd' : 'unicode',
    setting: 'auto',
    detection,
  };
}
