// About harness-mgr modal (#482): identity, update status, license, runtime, and `~`-redacted paths.
// `buildAboutInfo` gathers a snapshot once when the modal opens; `buildAboutModal` is a pure renderer.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  c,
  theme,
  BOX,
  getIconMode,
  getUiGlyphs,
  getTheme,
  renderBox,
  sanitizeText,
  segmentGraphemes,
  truncateVisible,
  visibleLength,
} from '../ansi.js';
import { getAppVersion, getRepoRoot } from '../app-version.js';
import { IS_WIN, IS_WSL, WSL_DISTRO, getCacheDir, getConfigDir, getPlatformLabel } from '../platform.js';
import { redactDoctorHomePath } from '../doctor-tier3.js';

let cachedPkg = null;

function readPackageJson() {
  if (!cachedPkg) {
    try {
      cachedPkg = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    } catch {
      cachedPkg = {};
    }
  }
  return cachedPkg;
}

/**
 * Project URLs, derived from `package.json` so an org transfer needs no code change.
 * @param {Record<string, any>} [pkg]
 */
export function getPackageLinks(pkg = readPackageJson()) {
  const rawRepo = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url;
  const repo = String(rawRepo || '').replace(/^git\+/, '').replace(/\.git$/, '');
  return {
    repo,
    homepage: String(pkg.homepage || repo),
    issues: String(pkg.bugs?.url || (repo ? `${repo}/issues` : '')),
  };
}

function resolveConfigDir() {
  return path.resolve(process.env.HM_CONFIG_DIR?.trim() || getConfigDir());
}

function resolveCacheDir() {
  return path.resolve(process.env.HM_CACHE_DIR?.trim() || getCacheDir());
}

/**
 * About `WSL` row. On a Windows host it reports the same distro list as the header chip;
 * running inside a distro is labeled as such.
 * @param {{ available?: boolean, error?: string | null, distros?: Array<{ state?: string }> } | null} [wslInfo]
 */
export function describeWslStatus(wslInfo, { isWin = IS_WIN, isWsl = IS_WSL, distro = WSL_DISTRO } = {}) {
  if (isWsl) return `inside WSL (${distro})`;
  if (!isWin) return 'no';
  if (wslInfo?.available) {
    return `available (${(wslInfo.distros || []).filter((d) => d.state === 'Running').length} running)`;
  }
  return wslInfo?.error ? 'not available' : 'not checked yet';
}

// Mirrors getBackupStoreDir() without loading backup.js on the TUI startup path (#269); a test pins parity.
function resolveBackupDir() {
  const override = process.env.HM_BACKUP_DIR?.trim();
  return override ? path.resolve(override) : path.join(resolveConfigDir(), 'backups');
}

// A WSL-mounted Windows profile (`/mnt/c/Users/Jane Smith`) can contain spaces, so cut the whole segment first.
// The real home may sit above or below that profile; the longer matching prefix wins so no name is left over.
function redactPath(p) {
  const raw = String(p);
  const home = os.homedir().replace(/\/+$/, '');
  const homeLen = home && (raw === home || raw.startsWith(`${home}/`)) ? home.length : 0;
  const profileLen = raw.match(/^\/mnt\/[a-z]\/Users\/[^/]+/i)?.[0].length || 0;
  const cut = Math.max(homeLen, profileLen);
  return redactDoctorHomePath(cut ? `~${raw.slice(cut)}` : raw);
}

/**
 * Snapshot of everything the About modal shows. Every path is redacted to `~` here, so neither the
 * renderer nor the clipboard text ever sees a raw home directory.
 */
export function buildAboutInfo({
  appVersion = getAppVersion(),
  installDir = getRepoRoot(),
  configDir = resolveConfigDir(),
  cacheDir = resolveCacheDir(),
  backupDir = resolveBackupDir(),
  installMode = null,
  iconMode = getIconMode(),
  themeName = getTheme()?.name,
  wslInfo = null,
} = {}) {
  const pkg = readPackageJson();
  return {
    version: appVersion,
    tagline: String(pkg.description || '').split(/(?<=\.)\s/)[0],
    license: String(pkg.license || 'MIT'),
    ...getPackageLinks(pkg),
    node: process.version,
    os: `${getPlatformLabel()} (${process.platform}/${process.arch})`,
    wsl: describeWslStatus(wslInfo),
    theme: String(themeName || 'default'),
    icons: String(iconMode || 'unicode'),
    installMode: installMode || 'detecting',
    installPath: redactPath(installDir),
    configDir: redactPath(configDir),
    cacheDir: redactPath(cacheDir),
    backupDir: redactPath(backupDir),
  };
}

/** One-line update status from `state.selfUpdate`. */
export function describeUpdateStatus(selfUpdate, checking = false) {
  if (checking) return { tone: 'muted', text: 'checking...' };
  if (!selfUpdate) return { tone: 'muted', text: 'not checked yet' };
  const latest = String(selfUpdate.latestVersion || '').replace(/^v/i, '');
  if (selfUpdate.updateAvailable) return { tone: 'warn', text: `v${latest} available` };
  if (latest) return { tone: 'ok', text: 'up to date' };
  return { tone: 'warn', text: 'check failed' };
}

/** Plain-text, redacted version/system report for the clipboard. */
export function formatAboutClipboardText(info, selfUpdate) {
  return [
    `harness-mgr (hm) v${info.version}`,
    `Update: ${describeUpdateStatus(selfUpdate).text}`,
    `License: ${info.license}`,
    `Node.js: ${info.node}`,
    `OS: ${info.os}`,
    `WSL: ${info.wsl}`,
    `Theme: ${info.theme}`,
    `Icons: ${info.icons}`,
    `Install mode: ${info.installMode}`,
    `Install path: ${info.installPath}`,
    `Config: ${info.configDir}`,
    `Cache: ${info.cacheDir}`,
    `Backups: ${info.backupDir}`,
    `Repository: ${info.repo}`,
    `Docs: ${info.homepage}`,
    `Issues: ${info.issues}`,
  ].join('\n');
}

/** Hard-wrap by display width so long paths and URLs are never truncated. */
function wrapValue(value, width) {
  const out = [];
  let line = '';
  for (const seg of segmentGraphemes(value)) {
    const g = typeof seg === 'string' ? seg : seg.segment;
    if (line && visibleLength(line + g) > width) {
      out.push(line);
      line = '';
    }
    line += g;
  }
  out.push(line);
  return out;
}

/**
 * Pure About overlay renderer, bounded to `totalW x totalH`, with a single footer.
 * @param {{ info: ReturnType<typeof buildAboutInfo>, scroll?: number, checking?: boolean }} am
 * @param {any} selfUpdate
 * @param {number} totalW
 * @param {number} totalH
 * @param {{ maxScroll?: number } | null} [meta]
 */
export function buildAboutModal(am, selfUpdate, totalW, totalH, meta = null) {
  const safeW = Math.max(40, Math.floor(Number(totalW) || 80));
  const safeH = Math.max(6, Math.floor(Number(totalH) || 24));
  const boxW = Math.min(safeW, Math.max(Math.min(58, safeW), Math.min(78, safeW - 8)));
  const innerW = boxW - 2;
  const isAscii = getIconMode() === 'ascii';
  const g = getUiGlyphs(isAscii);
  const clean = (v) => {
    const s = sanitizeText(String(v ?? ''));
    return isAscii ? s.replace(/[^\x20-\x7e]/g, '?') : s;
  };
  const info = am.info;
  const labelW = 8;
  const valueW = innerW - labelW - 2;
  const field = (label, value, color = theme.text) =>
    wrapValue(clean(value), valueW).map((part, i) => ` ${theme.subtle((i ? '' : label).padEnd(labelW))}${color(part)}`);
  const link = (label, url) => field(label, url.replace(/^https:\/\//, ''), theme.accent2);
  const heading = (text) => ` ${c.bold(theme.accent(text))}`;
  const status = describeUpdateStatus(selfUpdate, am.checking);

  const rows = [
    ` ${c.bold(theme.accent(`harness-mgr (hm) v${clean(info.version)}`))}`,
    ...wrapValue(clean(info.tagline), innerW - 2).map((l) => ` ${theme.muted(l)}`),
    '',
    ...field('Update', status.text, theme[status.tone]),
    ...field('License', info.license),
    ...link('Repo', info.repo),
    ...link('Docs', info.homepage),
    ...link('Issues', info.issues),
    '',
    heading('Runtime'),
    ...field('Node.js', info.node),
    ...field('OS', info.os),
    ...field('WSL', info.wsl),
    ...field('Theme', info.theme),
    ...field('Icons', info.icons),
    '',
    heading('Paths'),
    ...field('Mode', info.installMode),
    ...field('Install', info.installPath),
    ...field('Config', info.configDir),
    ...field('Cache', info.cacheDir),
    ...field('Backups', info.backupDir),
  ];

  const boxH = Math.min(safeH, rows.length + 4);
  const listH = Math.max(1, boxH - 4);
  const maxScroll = Math.max(0, rows.length - listH);
  const scroll = Math.max(0, Math.min(Math.floor(Number(am.scroll) || 0), maxScroll));
  if (meta) meta.maxScroll = maxScroll;

  const content = rows.slice(scroll, scroll + listH);
  while (content.length < listH) content.push('');
  content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
  const key = (k, label) => `${theme.keyCap(k)} ${theme.subtle(label)}`;
  const scrollKey = maxScroll > 0 ? [theme.keyCap(g.arrowsUD)] : [];
  const footers = [
    [key('c', 'copy'), key('u', 'update'), key('o', 'homepage'), key('w', "what's new"), key('Esc', 'close'), ...scrollKey],
    [key('c', 'copy'), key('u', 'update'), key('o', 'web'), key('w', 'news'), key('Esc', 'close'), ...scrollKey],
    [key('c', 'copy'), key('u', 'upd'), key('o', 'web'), key('w', 'new'), theme.keyCap('Esc')],
  ].map((parts) => ` ${parts.join(' ')}`);
  content.push(truncateVisible(footers.find((f) => visibleLength(f) <= innerW) || footers.at(-1), innerW));

  return renderBox({
    title: c.bold(theme.accent('About harness-mgr')),
    rightTitle: maxScroll > 0 ? theme.muted(`${scroll + 1}-${scroll + listH}/${rows.length}`) : '',
    width: boxW,
    height: boxH,
    content,
    focused: true,
    scrollbar: maxScroll > 0 ? { offset: scroll, visible: listH, total: rows.length } : null,
  });
}
