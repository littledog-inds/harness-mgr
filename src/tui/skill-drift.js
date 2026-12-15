// "Resolve Skill Drift" modal (#583): pure renderer, option list and item helpers.

import path from 'node:path';
import {
  asciiVerbatim,
  c,
  theme,
  BOX,
  icons,
  getIconMode,
  getUiGlyphs,
  padRight,
  paintSelectedRow,
  renderBox,
  sanitizeText,
  truncateVisible,
} from '../ansi.js';
import { normalizeFsPath } from '../platform.js';
import { redactDoctorHomePath } from '../doctor-tier3.js';
import { rankSkillCopyRecords, skillScopeId } from '../skill-drift.js';
import { buildModalFooter } from './primitives.js';

export const SKILL_DRIFT_OPTIONS = Object.freeze([
  Object.freeze({ id: 'link', key: 'l', label: 'Link to canonical' }),
  Object.freeze({ id: 'copy', key: 'c', label: 'Copy canonical' }),
  Object.freeze({ id: 'diff', key: 'd', label: 'View diff' }),
  Object.freeze({ id: 'keep', key: 'k', label: 'Keep separate (pin override)' }),
  Object.freeze({ id: 'cancel', key: 'Esc', label: 'Cancel' }),
]);

/**
 * Doctor-shaped `skill-override` item for a scanned skill (Ecosystem / Installed rows).
 * @param {any} sk
 * @param {string|null} [fallbackPath]
 */
export function buildSkillOverrideItem(sk, fallbackPath = null) {
  const name = typeof sk?.name === 'string' ? sk.name : '';
  const paths = Array.isArray(sk?.paths) ? sk.paths : [];
  return {
    key: `skill-override:${name}`,
    kind: 'skill-override',
    severity: 'info',
    title: `Skill ${name} (customized override)`,
    skill: sk,
    path: paths[0] || fallbackPath || null,
  };
}

function copyDir(rec) {
  const file = typeof rec?.path === 'string' ? rec.path : '';
  return path.basename(file).toLowerCase() === 'skill.md' ? path.dirname(file) : file;
}

function hasLockProvenance(rec) {
  return Boolean(rec && (rec.lockSource || rec.commit || rec.skillFolderHash || rec.sourceType));
}

/**
 * Display rows for every scanned copy of a skill; the canonical winner comes first.
 * @param {any} sk
 * @param {{ platform?: string }} [opts]
 */
export function describeSkillDriftCopies(sk, opts = {}) {
  const platform = opts.platform || process.platform;
  const winner = rankSkillCopyRecords(sk)[0] || null;
  const winnerKey = winner ? normalizeFsPath(winner.dir) : null;
  const rows = [];
  for (const rec of Array.isArray(sk?.copyHashes) ? sk.copyHashes : []) {
    if (!rec || typeof rec.path !== 'string') continue;
    const dir = copyDir(rec);
    const linkType = rec.isDanglingSymlink ? 'dangling' : rec.isSymlink ? (platform === 'win32' ? 'junction' : 'symlink') : 'dir';
    rows.push({
      scopeId: skillScopeId(rec.scope, dir),
      version: rec.version || rec.installedVersion || null,
      lock: hasLockProvenance(rec),
      linkType,
      canonical: Boolean(winnerKey) && linkType === 'dir' && normalizeFsPath(dir) === winnerKey,
      path: redactDoctorHomePath(dir) || dir,
    });
  }
  return rows.sort((a, b) => Number(b.canonical) - Number(a.canonical));
}

/**
 * @param {{ item: any, selected: number, scroll?: number }} sm
 * @param {number} totalW
 * @param {number} totalH
 * @param {{ maxScroll?: number } | null} [meta]
 * @returns {{ lines: string[], firstOptionOffset: number }}
 */
export function buildSkillDriftModal(sm, totalW, totalH, meta = null) {
  const safeW = Math.max(40, Math.floor(Number(totalW) || 80));
  const safeH = Math.max(10, Math.floor(Number(totalH) || 24));
  const boxW = Math.min(safeW, 78);
  const innerW = boxW - 2;
  const isAscii = getIconMode() === 'ascii';
  const g = getUiGlyphs(isAscii);
  // User names, versions and paths print verbatim, also under `--ascii`: a folded path names a
  // directory that does not exist (#690). `asciiVerbatim` is a no-op outside the ASCII frame.
  const clean = (v) => asciiVerbatim(sanitizeText(String(v ?? '')));
  const col = (/** @type {string} */ s, /** @type {number} */ n) => padRight(truncateVisible(s, n), n);
  const item = sm?.item || {};
  const sk = item.skill || {};
  const name = clean(sk.name || item.title || 'skill');

  const rows = [];
  if (item.pinnedOverride) {
    const from = clean(item.pinnedOverride.pinnedVersion || '?');
    const to = clean(item.pinnedOverride.canonicalVersion || '?');
    rows.push(truncateVisible(` ${theme.warn(`Pin re-opened: canonical moved ${from} ${g.arrowR} ${to} (major bump)`)}`, innerW));
  }
  const copies = describeSkillDriftCopies(sk);
  if (copies.length === 0) rows.push(` ${theme.muted('No scanned copies')}`);
  for (const cp of copies) {
    const version = cp.version ? clean(cp.version) : 'no version';
    const marker = cp.canonical ? theme.ok(isAscii ? '*' : '★') : ' ';
    const head = `${col(clean(cp.scopeId), 12)} ${col(version, 12)} ${col(cp.lock ? 'lock' : g.dash, 5)}${cp.linkType}`;
    const tag = cp.canonical ? theme.ok(' canonical') : '';
    const color = cp.canonical ? theme.text : cp.linkType === 'dangling' ? theme.err : theme.subtle;
    rows.push(truncateVisible(` ${marker} ${color(head)}${tag}`, innerW));
    rows.push(truncateVisible(`   ${theme.muted(clean(cp.path))}`, innerW));
  }

  // Options stay on screen; only the copy list scrolls.
  const chrome = SKILL_DRIFT_OPTIONS.length + 4; // borders, rule, hint
  const listH = Math.max(1, Math.min(rows.length, safeH - chrome));
  const maxScroll = Math.max(0, rows.length - listH);
  const scroll = Math.max(0, Math.min(Math.floor(Number(sm?.scroll) || 0), maxScroll));
  if (meta) meta.maxScroll = maxScroll;

  const content = rows.slice(scroll, scroll + listH);
  content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
  const firstOptionOffset = 1 + content.length;
  const selIdx = Math.max(0, Math.min(SKILL_DRIFT_OPTIONS.length - 1, Math.floor(Number(sm?.selected) || 0)));
  SKILL_DRIFT_OPTIONS.forEach((opt, i) => {
    const isSel = i === selIdx;
    const marker = isSel ? theme.accent(icons.pointer) : ' ';
    const label = isSel ? c.bold(theme.text(opt.label)) : theme.subtle(opt.label);
    const row = truncateVisible(` ${marker} ${theme.keyCap(opt.key)} ${label}`, innerW);
    content.push(isSel ? paintSelectedRow(row, innerW) : row);
  });
  const scrollHint = maxScroll > 0 ? `${theme.keyCap('PgUp/Dn')} ${theme.subtle('scroll')}  ` : '';
  const footerCandidates = [
    ` ${theme.keyCap(g.arrowsUD)}/${theme.keyCap('Tab')} ${theme.subtle('select')}  ${scrollHint}${theme.keyCap('Enter')}/${theme.keyCap('Space')} ${theme.subtle('run')}  ${theme.keyCap('Esc')}/${theme.keyCap('q')} ${theme.subtle('Close')}`,
    ` ${theme.keyCap(g.arrowsUD)} ${theme.subtle('select')}  ${scrollHint}${theme.keyCap('Enter')} ${theme.subtle('run')}  ${theme.keyCap('Esc')}/${theme.keyCap('q')} ${theme.subtle('Close')}`,
    ` ${theme.keyCap(g.arrowsUD)} ${theme.subtle('select')}  ${theme.keyCap('Enter')} ${theme.subtle('run')}  ${theme.keyCap('Esc')}/${theme.keyCap('q')} ${theme.subtle('Close')}`,
    ` ${theme.keyCap(g.arrowsUD)} ${theme.subtle('select')}  ${theme.keyCap('Enter')} ${theme.subtle('run')}  ${theme.keyCap('Esc')} ${theme.subtle('Close')}`,
  ];
  content.push(buildModalFooter(footerCandidates, innerW));

  const lines = renderBox({
    // Room for ` PgUp/PgDn ` plus the border dashes and corner, so neither clips at 60x18 (#690).
    title: c.bold(theme.accent2(truncateVisible(`Resolve Skill Drift ${g.sep} ${name}`, Math.max(10, innerW - (maxScroll > 0 ? 16 : 4))))),
    rightTitle: maxScroll > 0 ? theme.muted('PgUp/PgDn') : '',
    width: boxW,
    height: content.length + 2,
    content,
    focused: true,
  });
  return { lines, firstOptionOffset };
}
