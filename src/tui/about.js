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
  formatOsc8Link,
  isColorEnabled,
  hasTruecolor,
  renderBox,
  sanitizeText,
  segmentGraphemes,
  visibleLength,
} from '../ansi.js';
import { getAppVersion, getRepoRoot } from '../app-version.js';
import { IS_WIN, IS_WSL, WSL_DISTRO, getCacheDir, getConfigDir, getPlatformLabel } from '../platform.js';
import { redactDoctorHomePath } from '../doctor-tier3.js';
import { ABOUT_LOGO_WIDTH, renderAboutLogo } from './about-logo.js';
import { buildModalFooter } from './primitives.js';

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
    org: githubOrgUrl(repo),
  };
}

/** `https://github.com/<owner>` for a GitHub repository URL, else ''. @param {string} repo */
function githubOrgUrl(repo) {
  const safe = toSafeHttpsUrl(repo);
  if (!safe) return '';
  const u = new URL(safe);
  const owner = u.pathname.split('/')[1] || '';
  return u.hostname === 'github.com' && /^[A-Za-z0-9-]{1,39}$/.test(owner) ? `https://github.com/${owner}` : '';
}

/**
 * Normalized `https:` URL, or null. Rejects other schemes, embedded credentials, whitespace and
 * control characters, so a tampered `package.json` cannot hand the opener a local path or a flag.
 * @param {unknown} raw
 * @returns {string | null}
 */
export function toSafeHttpsUrl(raw) {
  if (typeof raw !== 'string' || raw.length > 2048 || /[\x00-\x20\x7f-\x9f]/.test(raw)) return null;
  let u;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || !u.hostname || u.username || u.password) return null;
  return u.href;
}

/** Link rows in display and `Tab` order; `info` field name for each. */
export const ABOUT_LINK_DEFS = Object.freeze([
  { id: 'repo', label: 'Repo', field: 'repo' },
  { id: 'docs', label: 'Docs', field: 'homepage' },
  { id: 'issues', label: 'Issues', field: 'issues' },
  { id: 'org', label: 'Org', field: 'org' },
]);

/**
 * The About links with their validated URL (`null` when the value is not a safe `https:` URL).
 * @param {Record<string, any>} info
 * @returns {Array<{ id: string, label: string, text: string, url: string | null }>}
 */
export function getAboutLinks(info) {
  return ABOUT_LINK_DEFS.map(({ id, label, field }) => {
    const text = String(info?.[field] ?? '');
    return { id, label, text, url: toSafeHttpsUrl(text) };
  }).filter((l) => l.text);
}

/** Ids of the links that `Tab` and a click can open. @param {Record<string, any>} info */
export function getFocusableAboutLinkIds(info) {
  return getAboutLinks(info)
    .filter((l) => l.url)
    .map((l) => l.id);
}

function resolveConfigDir() {
  return path.resolve(process.env.HM_CONFIG_DIR?.trim() || getConfigDir());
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
  cacheDir = getCacheDir(),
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
    ...(info.org ? [`Org: ${info.org}`] : []),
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

/** Terminal width at which the portrait sits beside the details. */
export const ABOUT_SIDE_BY_SIDE_MIN_COLS = 68;
/** Below this width the portrait collapses to a one-line wordmark. */
export const ABOUT_LOGO_MIN_COLS = 64;

/**
 * @typedef {{ row: number, col: number, width: number, id: string, url: string }} AboutLinkHit
 *   `row`/`col` are 0-based offsets inside the rendered box (border included).
 * @typedef {{ maxScroll?: number, scroll?: number, listH?: number, links?: AboutLinkHit[],
 *   linkRows?: Record<string, number>, animated?: boolean }} AboutModalMeta
 */

/**
 * Pure About overlay renderer, bounded to `totalW x totalH`, with a single footer.
 * Wide terminals show the littledog portrait beside the details; it stacks above them at
 * `ABOUT_LOGO_MIN_COLS` and collapses to a wordmark below that.
 * @param {{ info: ReturnType<typeof buildAboutInfo>, scroll?: number, checking?: boolean,
 *   focusedLink?: string | null, animTick?: number }} am
 * @param {any} selfUpdate
 * @param {number} totalW
 * @param {number} totalH
 * @param {AboutModalMeta | null} [meta] Filled with scroll limits, visible link hit boxes, and whether the logo animates.
 * @param {{ reducedMotion?: boolean, colorDepth?: 'truecolor' | '256' }} [opts]
 */
export function buildAboutModal(am, selfUpdate, totalW, totalH, meta = null, opts = {}) {
  const safeW = Math.max(40, Math.floor(Number(totalW) || 80));
  const safeH = Math.max(6, Math.floor(Number(totalH) || 24));
  const layout = safeW >= ABOUT_SIDE_BY_SIDE_MIN_COLS ? 'side' : safeW >= ABOUT_LOGO_MIN_COLS ? 'stacked' : 'compact';
  const boxW =
    layout === 'side'
      ? Math.min(safeW, Math.max(ABOUT_SIDE_BY_SIDE_MIN_COLS, Math.min(96, safeW - 8)))
      : Math.min(safeW, Math.max(Math.min(58, safeW), Math.min(78, safeW - 8)));
  const innerW = boxW - 2;
  const isAscii = getIconMode() === 'ascii';
  const colorOn = isColorEnabled();
  const g = getUiGlyphs(isAscii);
  const clean = (v) => {
    const s = sanitizeText(String(v ?? ''));
    return isAscii ? s.replace(/[^\x20-\x7e]/g, '?') : s;
  };
  const info = am.info;
  const logoMode = isAscii || !colorOn ? 'ascii' : opts.colorDepth || (hasTruecolor() ? 'truecolor' : '256');
  const animates = layout !== 'compact' && logoMode !== 'ascii' && !opts.reducedMotion;
  const logo = layout === 'compact' ? [] : renderAboutLogo({ mode: logoMode, tick: animates ? am.animTick || 0 : 0 });
  const logoPad = layout === 'side' ? ABOUT_LOGO_WIDTH + 2 : 0;
  const colW = innerW - logoPad;
  const labelW = 8;
  const valueW = colW - labelW - 2;
  const field = (label, value, color = theme.text) =>
    wrapValue(clean(value), valueW).map((part, i) => ` ${theme.subtle((i ? '' : label).padEnd(labelW))}${color(part)}`);
  const heading = (text) => ` ${c.bold(theme.accent(text))}`;
  const status = describeUpdateStatus(selfUpdate, am.checking);
  const useOsc8 = colorOn && !isAscii;

  /** @type {Array<{ row: number, col: number, width: number, id: string, url: string }>} */
  const spans = [];
  /** @type {Record<string, number>} */
  const linkRows = {};
  const info0 = [
    ` ${c.bold(theme.accent(`harness-mgr (hm) v${clean(info.version)}`))}`,
    ...wrapValue(clean(info.tagline), colW - 2).map((l) => ` ${theme.muted(l)}`),
    ...(layout === 'compact' ? [` ${theme.subtle('by littledog industries')}`] : []),
    '',
    ...field('Update', status.text, theme[status.tone]),
    ...field('License', info.license),
  ];
  for (const l of getAboutLinks(info)) {
    if (!l.url) {
      info0.push(...field(l.label, l.text));
      continue;
    }
    const focused = am.focusedLink === l.id;
    const style = focused ? (s) => c.underline(c.bold(theme.accent(s))) : theme.accent2;
    linkRows[l.id] = info0.length;
    wrapValue(clean(l.text.replace(/^https:\/\//, '')), valueW).forEach((part, i) => {
      spans.push({ row: info0.length, col: 1 + labelW, width: visibleLength(part), id: l.id, url: l.url });
      // The focus marker takes the leading space, so focus never shifts the columns.
      const marker = focused && !i ? theme.accent(g.right) : ' ';
      const label = theme[focused ? 'accent' : 'subtle']((i ? '' : l.label).padEnd(labelW));
      info0.push(`${marker}${label}${style(formatOsc8Link(part, l.url, { enabled: useOsc8 }))}`);
    });
  }
  info0.push(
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
    ...field('Backups', info.backupDir)
  );

  let rows = info0;
  let rowShift = 0;
  if (layout === 'side') {
    const blank = ' '.repeat(ABOUT_LOGO_WIDTH);
    rows = Array.from({ length: Math.max(logo.length, info0.length) }, (_, i) => ` ${logo[i] ?? blank} ${info0[i] ?? ''}`);
  } else if (layout === 'stacked') {
    const lead = ' '.repeat(Math.max(0, Math.floor((innerW - ABOUT_LOGO_WIDTH) / 2)));
    rows = [...logo.map((l) => lead + l), ...info0];
    rowShift = logo.length;
  }
  for (const id of Object.keys(linkRows)) linkRows[id] += rowShift;

  const boxH = Math.min(safeH, rows.length + 4);
  const listH = Math.max(1, boxH - 4);
  const maxScroll = Math.max(0, rows.length - listH);
  const scroll = Math.max(0, Math.min(Math.floor(Number(am.scroll) || 0), maxScroll));
  if (meta) {
    meta.maxScroll = maxScroll;
    meta.scroll = scroll;
    meta.listH = listH;
    meta.linkRows = linkRows;
    // Box row 0 is the top border; content row i sits on box row 1 + i - scroll.
    meta.links = spans
      .map((s) => ({ ...s, row: s.row + rowShift }))
      .filter((s) => s.row >= scroll && s.row < scroll + listH)
      .map((s) => ({ ...s, row: 1 + s.row - scroll, col: 1 + s.col + logoPad }));
    // Animate only while some portrait row is on screen.
    meta.animated = animates && scroll < logo.length;
  }

  const content = rows.slice(scroll, scroll + listH);
  while (content.length < listH) content.push('');
  content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
  const key = (k, label) => `${theme.keyCap(k)} ${theme.subtle(label)}`;
  // `[Enter] open` only while the focused link is on screen, matching what Enter does.
  const onScreen = (r) => r >= scroll && r < scroll + listH;
  const focusShown = spans.some((s) => s.id === am.focusedLink && onScreen(s.row + rowShift));
  const linkKey = focusShown ? key('Enter', 'open') : key('Tab', 'links');
  const footers = [
    [key('c', 'copy'), key('u', 'update'), key('o', 'homepage'), key('w', "what's new"), linkKey, key('Esc', 'Close')].join('  '),
    [key('c', 'copy'), key('u', 'update'), key('o', 'web'), key('w', 'news'), linkKey, key('Esc', 'Close')].join('  '),
    [key('c', 'copy'), key('u', 'upd'), key('o', 'web'), key('w', 'new'), linkKey, theme.keyCap('Esc')].join('  '),
    [key('c', 'copy'), key('u', 'upd'), key('o', 'web'), key('w', 'new'), linkKey, theme.keyCap('Esc')].join(' '),
    [key('c', 'copy'), key('u', 'upd'), key('o', 'web'), key('w', 'new'), theme.keyCap('Esc')].join('  '),
  ].map((line) => ` ${line}`);
  content.push(buildModalFooter(footers, innerW));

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

/**
 * Translate About content coordinates into one-based terminal mouse coordinates.
 * @param {Record<string, any>} hitMap
 * @param {AboutModalMeta} meta
 * @param {{ leftPad: number, topPad: number, modalW: number, modalH: number }} placement
 */
export function setAboutHitMap(hitMap, meta, placement) {
  const startCol = placement.leftPad + 1;
  const startRow = placement.topPad + 3;
  hitMap.aboutMaxScroll = meta.maxScroll;
  hitMap.aboutListH = meta.listH;
  hitMap.aboutLinkRows = meta.linkRows;
  hitMap.aboutAnimated = Boolean(meta.animated);
  hitMap.aboutLinkHits = (meta.links || []).map((link) => ({
    id: link.id,
    url: link.url,
    row: startRow + link.row,
    startCol: startCol + link.col,
    endCol: startCol + link.col + link.width - 1,
  }));
  hitMap.aboutBounds = {
    startCol,
    endCol: startCol + placement.modalW - 1,
    startRow,
    endRow: startRow + placement.modalH - 1,
  };
}
