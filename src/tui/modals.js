import os from 'node:os';
import { IS_WIN } from '../platform.js';
import {
  c,
  theme,
  BOX,
  SPINNER_FRAMES,
  padRight,
  truncateVisible,
  visibleLength,
  sliceVisible,
  isColorEnabled,
  getIconMode,
  paintSelectedRow,
  wrapText,
  renderBox,
  renderProgressBar,
  sanitizeText,
  icons,
  getTheme,
  listThemes,
  renderThemeSwatches,
  compositeCenteredOverlay,
} from '../ansi.js';
import { formatBytes } from '../updater.js';
import { getAppVersion } from '../self-update.js';

export function renderCenteredOverlay(totalW, totalH, modalLines, withMeta = false, bgLines = null, opts = {}) {
  if (Array.isArray(bgLines)) {
    return compositeCenteredOverlay(bgLines, modalLines, totalW, totalH, {
      withMeta,
      shadow: opts?.shadow,
    });
  }
  const fullModalH = modalLines.length;
  const modalH = Math.min(totalH, fullModalH);
  const modalW = modalLines[0] ? visibleLength(modalLines[0]) : 40;
  const topPad = Math.max(0, Math.floor((totalH - modalH) / 2));
  const leftPadLen = Math.max(0, Math.floor((totalW - modalW) / 2));
  const leftPad = ' '.repeat(leftPadLen);

  const out = [];
  for (let i = 0; i < topPad; i++) out.push('');
  for (const l of modalLines) out.push(leftPad + l);
  while (out.length < totalH) out.push('');
  const sliced = out.slice(0, totalH);
  return withMeta ? { lines: sliced, topPad, leftPad: leftPadLen, modalW, modalH, fullModalH } : sliced;
}

export function buildActionMenuModal(menu, totalW) {
  const boxW = Math.min(Math.max(54, totalW - 12), 72);
  const innerW = boxW - 2;
  const content = [''];
  if (menu.subtitle) {
    content.push(' ' + truncateVisible(theme.muted(sanitizeText(menu.subtitle)), innerW - 2));
    content.push('');
  }
  for (let i = 0; i < menu.actions.length; i++) {
    const act = menu.actions[i];
    const isSel = i === menu.selected;
    const prefix = isSel ? theme.accent(` ${icons.pointer} `) : '   ';
    const num = theme.accent(`[${i + 1}] `);
    const lbl = isSel ? c.bold(theme.text(act.label)) : theme.text(act.label);
    const hint = act.hint ? `  ${theme.muted(sanitizeText(act.hint))}` : '';
    const line = prefix + num + lbl + hint;
    content.push(isSel ? paintSelectedRow(line, innerW) : truncateVisible(line, innerW));
  }
  content.push('');
  content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
  content.push(
    ` ${theme.keyCap('↑↓')} / ${theme.keyCap(`1-${menu.actions.length}`)} ${theme.subtle('select')}   ` +
      `${theme.keyCap('Enter')} ${c.bold(theme.ok('Run'))}   ${theme.keyCap('Esc')} ${theme.subtle('Cancel')}`
  );
  content.push('');

  return renderBox({
    title: c.bold(theme.accent(`Actions · ${sanitizeText(menu.title)}`)),
    width: boxW,
    height: content.length + 2,
    content,
    focused: true,
  });
}

export function buildDedupePickerModal(pk, totalW) {
  const boxW = Math.min(Math.max(64, totalW - 8), 86);
  const innerW = boxW - 2;
  const content = [
    '',
    ' ' + theme.subtle('Choose which installation to KEEP (all other copies will be removed):'),
    '',
  ];

  for (let i = 0; i < pk.copies.length; i++) {
    const cp = pk.copies[i];
    const isSel = i === pk.selected;
    const prefix = isSel ? theme.accent(` ${icons.pointer} `) : '   ';
    const roleBadge = cp.role === 'ACTIVE' ? theme.ok('ACTIVE') : theme.warn('DUP   ');
    const sz = cp.sizeBytes ? theme.muted(` (${formatBytes(cp.sizeBytes)})`) : '';
    const line1 =
      prefix +
      theme.accent(`[${i + 1}] `) +
      roleBadge +
      '  ' +
      (isSel ? c.bold(theme.text(sanitizeText(cp.source))) : theme.text(sanitizeText(cp.source))) +
      '  ' +
      theme.subtle(`v${sanitizeText(cp.version || '—')}`) +
      sz;
    const line2 = '       ' + theme.muted(sanitizeText(cp.path));
    content.push(isSel ? paintSelectedRow(line1, innerW) : truncateVisible(line1, innerW));
    content.push(truncateVisible(line2, innerW));
  }

  content.push('');
  content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
  content.push(
    ` ${theme.keyCap('↑↓')} / ${theme.keyCap(`1-${pk.copies.length}`)} ${theme.subtle('select copy to keep')}   ` +
      `${theme.keyCap('Enter')} ${c.bold(theme.ok('Continue'))}   ${theme.keyCap('Esc')} ${theme.subtle('Cancel')}`
  );
  content.push('');

  return renderBox({
    title: c.bold(theme.warn(`Deduplicate · ${pk.harness.name}`)),
    rightTitle: theme.muted(`${pk.copies.length} installs`),
    width: boxW,
    height: content.length + 2,
    content,
    focused: true,
  });
}

export function buildConfirmModal(cf, totalW, maxH = null, meta = null) {
  const boxW = Math.min(Math.max(54, totalW - 10), 78);
  const innerW = boxW - 2;
  const sel = cf.selected === 1 ? 1 : 0; // 0 = Confirm & Run, 1 = Cancel
  const rawLines = Array.isArray(cf.lines) ? cf.lines : [];
  const allBodyLines = rawLines.map((raw) => (!raw ? '' : ' ' + truncateVisible(raw, innerW - 2)));
  let bodyLines = allBodyLines;
  let rightTitle = '';
  let maxScroll = 0;
  let scrollOff = 0;
  let maxBodyLines = allBodyLines.length;

  if (Number.isFinite(maxH) && maxH > 0) {
    // Fixed modal chrome: top border (1) + leading blank (1) + footer blank (1) + separator (1) + buttons (1) + trailing blank (1) + bottom border (1) = 7
    maxBodyLines = Math.max(0, Math.floor(maxH) - 7);
    if (allBodyLines.length > maxBodyLines) {
      maxScroll = Math.max(0, allBodyLines.length - maxBodyLines);
      scrollOff = Math.max(0, Math.min(Math.floor(Number(cf.scrollOffset) || 0), maxScroll));
      bodyLines = maxBodyLines > 0 ? allBodyLines.slice(scrollOff, scrollOff + maxBodyLines) : [];
      if (maxBodyLines > 0) {
        const endRow = Math.min(allBodyLines.length, scrollOff + maxBodyLines);
        rightTitle = theme.muted(`${scrollOff + 1}-${endRow}/${allBodyLines.length} (↑↓)`);
      }
    }
  }
  if (meta && typeof meta === 'object') {
    meta.maxScroll = maxScroll;
  }

  const content = ['', ...bodyLines, '', ' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2)))];
  const yesBtn = sel === 0
    ? theme.tabActive(` ${icons.pointer} [y] Confirm & Run `)
    : ` ${theme.keyCap('y')} ${theme.ok('Confirm & Run')} `;
  const noBtn = sel === 1
    ? theme.tabActive(` ${icons.pointer} [n] Cancel `)
    : ` ${theme.keyCap('n')} ${theme.subtle('Cancel')} `;
  const navHint = maxScroll > 0 ? '↑↓ scroll · ←→ / Enter' : '←→ / Enter';
  content.push(` ${yesBtn}   ${noBtn}   ${theme.muted(navHint)}`);
  content.push('');
  return renderBox({
    title: c.bold(theme.warn(`Confirm · ${cf.title}`)),
    rightTitle,
    width: boxW,
    height: content.length + 2,
    content,
    focused: true,
    ...(maxScroll > 0
      ? { scrollbar: { offset: scrollOff, visible: maxBodyLines, total: allBodyLines.length } }
      : {}),
  });
}

export function buildThemeModal(tm, totalW, totalH) {
  const safeW = Math.max(40, Math.floor(Number(totalW) || 80));
  const boxW = Math.min(safeW, Math.max(Math.min(60, safeW), Math.min(82, safeW - 10)));
  const innerW = Math.max(20, boxW - 2);
  const themes = tm.themes || listThemes();
  const sel = Math.max(0, Math.min(tm.selected || 0, themes.length - 1));
  const maxVisible = Math.max(6, Math.min(themes.length, totalH - 8));
  const scrollStart = Math.max(0, Math.min(sel - Math.floor(maxVisible / 2), Math.max(0, themes.length - maxVisible)));
  const visible = themes.slice(scrollStart, scrollStart + maxVisible);

  const content = [
    truncateVisible(` ${theme.subtle('Live preview active — move ↑↓ to try themes, Enter to save, Esc to revert.')}`, innerW),
    ' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))),
  ];

  const swW = 7;
  const modeW = 7;
  const hasCustom = themes.some((t) => t?.custom === true);
  const nameW = hasCustom
    ? Math.min(30, Math.max(20, innerW - swW - modeW - 14))
    : Math.min(24, Math.max(14, innerW - swW - modeW - 10));
  for (let i = 0; i < visible.length; i++) {
    const idx = scrollStart + i;
    const t = visible[i];
    const isSel = idx === sel;
    const isOrig = t.id === tm.originalThemeId;
    const isCustom = t.custom === true;
    const prefix = isSel ? theme.accent(` ${icons.pointer} `) : '   ';
    const swatches = padRight(renderThemeSwatches(t), swW);
    const safeName = sanitizeText(t.name || '');
    const customTag = isCustom ? ` ${theme.accent2('[custom]')}` : '';
    const origTag = isOrig ? theme.muted(' ●') : '';
    const reservedSuffixW = (isCustom ? 9 : 0) + (isOrig ? 2 : 0);
    const displayName = truncateVisible(safeName, Math.max(4, nameW - 1 - reservedSuffixW));
    const label = (isSel ? c.bold(theme.text(displayName)) : theme.text(displayName)) + customTag + origTag;
    const modeCol =
      t.mode === 'light'
        ? theme.warn('light')
        : t.mode === 'auto'
          ? theme.info('auto')
          : theme.muted('dark');
    const line =
      prefix +
      swatches +
      padRight(label, nameW) +
      padRight(modeCol, modeW) +
      theme.subtle(sanitizeText(t.description || ''));
    content.push(isSel ? paintSelectedRow(line, innerW) : truncateVisible(line, innerW));
  }

  content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
  content.push(
    truncateVisible(
      ` ${theme.keyCap('↑↓')} ${theme.subtle('live preview')}   ${theme.keyCap('Enter')} ${c.bold(theme.ok('Save Theme'))}   ${theme.keyCap('Esc')} ${theme.subtle('Cancel')}`,
      innerW
    )
  );

  const active = themes[sel];
  const activeName = sanitizeText(active?.name || '');
  const activeTitle = active?.custom === true ? `${activeName} [custom]` : activeName;
  return {
    lines: renderBox({
      title: c.bold(theme.accent(`Theme Selector · ${activeTitle}`)),
      rightTitle: theme.muted(`${sel + 1}/${themes.length}`),
      width: boxW,
      height: content.length + 2,
      content,
      focused: true,
      scrollbar: { offset: scrollStart, visible: maxVisible, total: themes.length },
    }),
    scrollStart,
    visibleCount: visible.length,
  };
}

export function buildProcessesModal(state, totalW, totalH) {
  const boxW = Math.min(Math.max(58, totalW - 10), 78);
  const innerW = boxW - 2;
  const proc = state.processInfo || { totalAiRamBytes: 0, wslVm: { running: false, ramBytes: 0 }, activeProcesses: [] };
  const hostTotal = os.totalmem();
  const hostPct = hostTotal > 0 ? ((proc.totalAiRamBytes / hostTotal) * 100).toFixed(1) : '0.0';
  const wslLine = proc.wslVm?.running
    ? theme.warn(`${formatBytes(proc.wslVm.ramBytes)} running`)
    : theme.muted('stopped (0 B)');

  const content = [
    '',
    ` ${theme.muted('Tracked AI RAM:')}  ${c.bold(theme.info(formatBytes(proc.totalAiRamBytes)))} ${theme.subtle(`of ${formatBytes(hostTotal)} host (${hostPct}%)`)}`,
    ` ${theme.muted('WSL2 VM (vmmem):')} ${wslLine}`,
    '',
    ' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))),
    `  ${padRight(theme.muted('PROCESS'), 24)}${padRight(theme.muted('PROCS'), 8)}${padRight(theme.muted('RAM'), 12)}${theme.muted('SHARE')}`,
    ' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))),
  ];

  const procs = proc.activeProcesses || [];
  const maxRows = Math.max(4, Math.min(procs.length || 1, totalH - 12));
  if (procs.length === 0) {
    content.push(`  ${theme.muted('No tracked AI harnesses or companion apps currently running.')}`);
  } else {
    const barW = Math.max(6, Math.min(18, innerW - 50));
    const maxRam = Math.max(1, procs[0].ramBytes);
    for (const p of procs.slice(0, maxRows)) {
      const pct = hostTotal > 0 ? `${((p.ramBytes / hostTotal) * 100).toFixed(1)}%` : '';
      const filled = Math.max(1, Math.round((p.ramBytes / maxRam) * barW));
      const bar = theme.accent('█'.repeat(filled)) + theme.border('░'.repeat(Math.max(0, barW - filled)));
      content.push(
        `  ${padRight(theme.text(sanitizeText(p.name)), 24)}${padRight(theme.subtle(String(p.pidCount)), 8)}${padRight(theme.ok(formatBytes(p.ramBytes)), 12)}${bar} ${theme.muted(pct)}`
      );
    }
  }

  content.push('');
  content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
  const wslHint = IS_WIN && proc.wslVm?.running ? `   ${theme.keyCap('S')} ${theme.warn('stop WSL2')}` : '';
  content.push(
    ` ${theme.keyCap('r')} ${theme.text('refresh')}   ${theme.keyCap('s')} ${theme.subtle('sort Installed by RAM')}${wslHint}   ${theme.keyCap('Esc')} ${theme.subtle('close')}`
  );
  content.push('');

  return renderBox({
    title: c.bold(theme.info('Live AI Processes & RAM')),
    rightTitle: theme.muted(`${procs.length} active`),
    width: boxW,
    height: content.length + 2,
    content,
    focused: true,
  });
}

export function buildHelpModal(totalW, state = null) {
  const safeW = Math.max(40, Math.floor(Number(totalW) || 80));
  const boxW = Math.min(safeW, Math.max(Math.min(58, safeW), Math.min(82, safeW - 8)));
  const innerW = Math.max(20, boxW - 2);
  const verStr = `v${state?.appVersion || getAppVersion()}`;
  const upHint = state?.selfUpdate?.updateAvailable
    ? ` → v${state.selfUpdate.latestVersion} available! (U to self-update)`
    : '';
  const themeName = truncateVisible(sanitizeText(getTheme().name || ''), 12);
  const themeLabel = innerW >= 78 && themeName ? `Theme (${themeName})` : 'Theme';
  const rows = [
    '',
    ` ${c.bold(theme.accent(`Harness Manager ${verStr}`))}${upHint ? theme.warn(upHint) : theme.muted(' · github.com/ookla-ariel-ride/harness-manager')}`,
    '',
    ` ${c.bold(theme.accent('Navigation & Global'))}`,
    `   ${theme.keyCap('←→')} ${theme.keyCap('1-4')} ${theme.keyCap('Tab')}  Tabs: Installed · Discover · Doctor · Ecosystem`,
    `   ${theme.keyCap('↑↓')} ${theme.keyCap('PgUp/Dn')} ${theme.keyCap('j k')}  Move selection (${theme.keyCap('Home')} / ${theme.keyCap('End')})`,
    `   ${theme.keyCap(':')} / ${theme.keyCap('Ctrl+P')}    Command Palette   ${theme.keyCap(',')} Settings modal`,
    `   ${theme.keyCap('g')} ${theme.keyCap('s')} ${theme.keyCap('/')}       Category filter / Sort / Live search`,
    `   ${theme.keyCap('Enter')} ${theme.keyCap('[ ]')} ${theme.keyCap('v')}  Actions menu / Scroll Inspector / Preview`,
    `   ${theme.keyCap('t')} ${theme.keyCap('P')} ${theme.keyCap('M')} ${theme.keyCap('n')} ${theme.keyCap('m')}  ${themeLabel} / Prefs / Live RAM / Icons / Mouse`,
    `   ${theme.keyCap('r')} ${theme.keyCap('?')} ${theme.keyCap('Esc')}     Refresh / Help / Dismiss   ${theme.keyCap('q')} Quit`,
    '',
    ` ${c.bold(theme.accent('Installed Tab (CLI · TUI · Desktop · WSL)'))}`,
    `   ${theme.keyCap('u')} / ${theme.keyCap('U')}         Update selected / Update ALL (or Self-update hm)`,
    `   ${theme.keyCap('l')} / ${theme.keyCap('a')}         Launch desktop app / Toggle desktop app detection`,
    `   ${theme.keyCap('x')} ${theme.keyCap('p')} ${theme.keyCap('d')}       Fix duplicates / Add off-PATH dir / Native doctor`,
    '',
    ` ${c.bold(theme.accent('Discover · Doctor · Ecosystem'))}`,
    `   ${theme.keyCap('i')} ${theme.keyCap('o')} ${theme.keyCap('H')} ${theme.keyCap('L')}  Install / Homepage / Hide / Limit (Discover)`,
    `   ${theme.keyCap('f')} ${theme.keyCap('F')} ${theme.keyCap('d')} ${theme.keyCap('c')}  Fix arch / Fix all / Dupes / Clean .old (Doctor)`,
    `   ${theme.keyCap('w')} ${theme.keyCap('S')}   WSL scan / Stop VM   ${theme.keyCap('G')} Log follow   ${theme.keyCap('R')} Restart hm`,
    '',
  ].map((row) => (row ? truncateVisible(row, innerW) : ''));
  return renderBox({
    title: c.bold(theme.accent('Keyboard Shortcuts')),
    rightTitle: theme.muted('Esc to close'),
    width: boxW,
    height: rows.length + 2,
    content: rows,
    focused: true,
  });
}

export function renderTextModal(tm, totalW, totalH) {
  const innerH = Math.max(4, totalH - 4);
  const innerW = Math.max(20, totalW - 2);
  const wrapped = [];
  for (const raw of tm.lines || []) {
    if (!raw) {
      wrapped.push('');
    } else {
      for (const w of wrapText(raw, innerW - 3)) wrapped.push(w);
    }
  }
  const maxOff = Math.max(0, wrapped.length - innerH);
  const off = Math.max(0, Math.min(tm.scrollOffset || 0, maxOff));
  const slice = wrapped.slice(off, off + innerH);

  const content = slice.map((l) => ' ' + theme.text(l));
  while (content.length < innerH) content.push('');
  content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
  const openHint = tm.url ? `  ${theme.keyCap('o')} ${theme.accent2('open in browser')}` : '';
  content.push(
    ` ${theme.keyCap('↑↓')} / ${theme.keyCap('PgUp/Dn')} ${theme.subtle('scroll')}${openHint}  ${theme.keyCap('Esc')} ${theme.text('close')}`
  );

  return renderBox({
    title: c.bold(theme.accent(sanitizeText(tm.title))),
    rightTitle: theme.muted(sanitizeText(tm.subtitle || `${off + 1}/${Math.max(1, wrapped.length)}`)),
    width: totalW,
    height: totalH,
    content,
    focused: true,
    scrollbar: { offset: off, visible: innerH, total: wrapped.length },
  });
}

function clipPlainForMode(str, maxWidth, isAscii) {
  if (maxWidth <= 0) return '';
  if (visibleLength(str) <= maxWidth) return str;
  const clipped = truncateVisible(str, maxWidth);
  return isAscii ? clipped.replaceAll('…', '.') : clipped;
}

function formatNoticeTimestamp(ts) {
  if (ts === null || ts === undefined || ts === '') return '--:--:--';
  if (typeof ts === 'string' && /^\d{2}:\d{2}:\d{2}$/.test(ts.trim())) {
    return ts.trim();
  }
  const d = ts instanceof Date ? ts : new Date(ts);
  if (!Number.isFinite(d.getTime())) return '--:--:--';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

/**
 * Composite a compact 3-row framed toast notification pill onto the bottom-right corner of `bodyLines`.
 * Guarantees `visibleLength(row) === width` for every output row and zero ANSI color leaks under `NO_COLOR`.
 */
export function compositeToastPill(bodyLines, toast, width, height) {
  const W = Math.floor(Number(width) || 0);
  const H = Math.floor(Number(height) || 0);
  if (!toast?.text || !Array.isArray(bodyLines) || W < 60 || H < 8) {
    return bodyLines;
  }

  const plainMsg = sanitizeText(toast.text).replace(/\r?\n/g, ' ').trim();
  if (!plainMsg) return bodyLines;

  const isAscii = getIconMode() === 'ascii';
  const colorOn = isColorEnabled();
  const level = toast.level || 'info';
  const badge =
    level === 'error'
      ? theme.err(c.bold(icons.error))
      : level === 'warn'
        ? theme.warn(c.bold(icons.warn))
        : level === 'ok'
          ? theme.ok(icons.check)
          : theme.info(isAscii ? '*' : '·');
  const msgStyle = level === 'error' ? theme.err : level === 'warn' ? theme.warn : theme.text;

  const pillW = Math.min(Math.min(54, W - 4), Math.max(24, visibleLength(plainMsg) + 8));
  const pillInnerW = Math.max(6, pillW - 2);
  const hintStr = theme.muted('[N]');
  const hintW = visibleLength(hintStr); // 3

  let pillText;
  // Include subtle [N] hint at right inside pill when room permits without squeezing the message
  if (visibleLength(plainMsg) + 4 + hintW + 1 <= pillInnerW) {
    const left = ` ${badge} ${msgStyle(plainMsg)}`;
    pillText = padRight(left, pillInnerW - hintW - 1) + hintStr + ' ';
  } else {
    const msgBudget = Math.max(4, pillInnerW - 4);
    const clippedMsg = clipPlainForMode(plainMsg, msgBudget, isAscii);
    pillText = ` ${badge} ${msgStyle(clippedMsg)} `;
  }

  const pillLines = renderBox({
    width: pillW,
    height: 3,
    content: [pillText],
    focused: level === 'error' || level === 'warn',
  });

  const reset = colorOn ? '\x1b[0m' : '';
  const startRow = Math.max(0, H - 3);
  const startCol = Math.max(0, W - pillW - 1);
  const rightStart = startCol + pillW;

  const out = [];
  for (let r = 0; r < H; r++) {
    const row = bodyLines[r] ?? '';
    if (r < startRow || r >= startRow + 3) {
      if (visibleLength(row) === W && (colorOn || !/\x1b\[/.test(row))) {
        out.push(row);
      } else {
        out.push(sliceVisible(row, 0, W, { pad: true, plain: !colorOn }));
      }
      continue;
    }

    const left = startCol > 0 ? sliceVisible(row, 0, startCol, { pad: true, plain: !colorOn }) : '';
    const pillRow = padRight(pillLines[r - startRow] ?? '', pillW);
    const right = rightStart < W ? sliceVisible(row, rightStart, W, { pad: true, plain: !colorOn }) : '';
    out.push(left + reset + pillRow + reset + right);
  }

  return out;
}

/**
 * Render a centered scrollable Activity & Notices popup showing recent session toasts (newest first).
 */
export function buildNoticesModal(nm, history, totalW, totalH, meta = null) {
  const safeW = Math.max(24, Math.floor(Number(totalW) || 80));
  const safeH = Math.max(6, Math.floor(Number(totalH) || 24));
  const maxW = Math.min(safeW, Math.max(Math.min(44, safeW), Math.min(safeW - 6, 86)));
  const maxH = Math.min(safeH, Math.max(Math.min(8, safeH), Math.min(safeH - 2, 24)));
  const innerW = Math.max(16, maxW - 2);
  const isAscii = getIconMode() === 'ascii';

  const items = Array.isArray(history) ? history : [];
  const rows = [];
  const prefixW = 19; // ' ' + HH:MM:SS (8) + '  ' (2) + badge (7) + ' ' (1)
  const msgW = Math.max(10, innerW - prefixW - 1);

  for (const entry of items) {
    if (!entry) continue;
    const tsStr = formatNoticeTimestamp(entry.ts);
    const level = entry.level || 'info';
    const badge =
      level === 'error'
        ? theme.err(c.bold(`${icons.error} err`))
        : level === 'warn'
          ? theme.warn(c.bold(`${icons.warn} warn`))
          : level === 'ok'
            ? theme.ok(`${icons.check} ok`)
            : theme.info(`${isAscii ? '*' : '·'} info`);
    const msgStyle = level === 'error' ? theme.err : level === 'warn' ? theme.warn : theme.text;
    const safeText = sanitizeText(entry.text || '').replace(/\r?\n/g, ' ').trim() || '(empty notice)';
    const wrapped = wrapText(safeText, msgW);
    const indent = ' '.repeat(Math.min(prefixW, Math.max(4, innerW - 10)));

    for (let i = 0; i < wrapped.length; i++) {
      if (i === 0) {
        const line = ` ${theme.muted(tsStr)}  ${padRight(badge, 7)} ${msgStyle(wrapped[i])}`;
        rows.push(truncateVisible(line, innerW));
      } else {
        rows.push(truncateVisible(`${indent}${theme.subtle(wrapped[i])}`, innerW));
      }
    }
  }

  const desiredH = items.length === 0 ? Math.min(maxH, 9) : Math.min(maxH, Math.max(9, rows.length + 4));
  const boxH = Math.min(safeH, Math.max(6, desiredH));
  const innerH = Math.max(4, boxH - 2);
  const listH = Math.max(1, innerH - 2);

  const maxOff = Math.max(0, rows.length - listH);
  const off = Math.max(0, Math.min(Math.floor(Number(nm?.scrollOffset) || 0), maxOff));
  if (meta && typeof meta === 'object') {
    meta.maxScroll = maxOff;
  }

  const content = [];
  if (items.length === 0) {
    const emptyMsg = 'No activity notices recorded in this session yet.';
    const emptyPadLeft = Math.max(1, Math.floor((innerW - visibleLength(emptyMsg)) / 2));
    const emptyPadTop = Math.max(0, Math.floor((listH - 1) / 2));
    for (let i = 0; i < emptyPadTop; i++) content.push('');
    content.push(truncateVisible(' '.repeat(emptyPadLeft) + theme.muted(emptyMsg), innerW));
    while (content.length < listH) content.push('');
  } else {
    const visible = rows.slice(off, off + listH);
    for (const r of visible) content.push(r);
    while (content.length < listH) content.push('');
  }

  const scrollKey = isAscii ? 'up/dn' : '↑↓';
  content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
  content.push(
    truncateVisible(
      ` ${theme.keyCap(scrollKey)} ${theme.subtle('scroll')}  ` +
        `${theme.keyCap('c')} ${theme.subtle('clear log')}  ` +
        `${theme.keyCap('Esc')}/${theme.keyCap('N')} ${theme.text('close')}`,
      innerW
    )
  );

  const countLabel = `${items.length} ${items.length === 1 ? 'notice' : 'notices'}`;
  const sepDot = isAscii ? ' | ' : ' · ';
  const rightTitle =
    maxOff > 0
      ? theme.muted(`${countLabel}${sepDot}${off + 1}-${Math.min(rows.length, off + listH)}/${rows.length}`)
      : theme.muted(countLabel);

  return renderBox({
    title: c.bold(theme.accent('Activity & Notices')),
    rightTitle,
    width: maxW,
    height: boxH,
    content,
    focused: true,
    scrollbar: { offset: off, visible: listH, total: rows.length },
  });
}

export function renderLogModal(m, totalW, totalH, spinIdx, opts = {}) {
  const canRestart = Boolean(!m.running && m.done && m.ok && m.allowRestart);
  const boxInnerH = Math.max(1, totalH - 2);
  const showDualFooter = canRestart && boxInnerH >= 6;
  const footerRows = showDualFooter ? 3 : 2;
  const hasBatch = Boolean(
    m.batch && typeof m.batch === 'object' && Number(m.batch.total) > 0 && boxInnerH >= footerRows + 3
  );
  const batchHeaderRows = hasBatch ? 2 : 0;
  const viewportH = Math.max(1, boxInnerH - footerRows - batchHeaderRows);
  const innerW = Math.max(20, totalW - 2);
  const elapsed = ((Date.now() - m.startedAt) / 1000).toFixed(1);
  const silentSec = Math.floor((Date.now() - (m.lastOutputAt || m.startedAt)) / 1000);
  const activityGlyph =
    typeof opts?.spinGlyph === 'string' && opts.spinGlyph.length > 0
      ? opts.spinGlyph
      : SPINNER_FRAMES[(spinIdx || 0) % SPINNER_FRAMES.length];

  const rightTitle = m.running
    ? `${theme.accent(activityGlyph)} ${theme.warn(`running · ${elapsed}s`)}`
    : m.cancelled
      ? theme.warn(`${icons.cancel} cancelled · ${m.finalElapsed || elapsed}s`)
      : m.ok
        ? theme.ok(`${icons.check} done · ${m.finalElapsed || elapsed}s`)
        : theme.err(`${icons.error} failed · ${m.finalElapsed || elapsed}s`);

  const lines = Array.isArray(m.lines) ? m.lines : [];
  const totalLines = lines.length;
  const isFollowing = m.follow !== false;
  const maxOffset = Math.max(0, totalLines - viewportH);
  const offset = isFollowing ? maxOffset : Math.max(0, Math.min(m.scrollOffset || 0, maxOffset));
  const slice = lines.slice(offset, offset + viewportH);
  const unseenLines = isFollowing ? 0 : Math.max(0, totalLines - (offset + viewportH));

  const followBadge = isFollowing
    ? c.bold(theme.ok('[FOLLOW]'))
    : c.bold(theme.warn(unseenLines > 0 ? `[PAUSED · +${unseenLines}]` : '[PAUSED]'));
  const followHints = isFollowing
    ? `${theme.keyCap('↑/↓')} ${theme.subtle('scroll')}  ${theme.keyCap('G')} ${theme.subtle('follow')}`
    : `${theme.keyCap('G')} ${theme.ok('resume follow')}  ${theme.keyCap('↑/↓')} ${theme.subtle('scroll')}`;

  const content = [];
  if (hasBatch) {
    const isAscii = getIconMode() === 'ascii';
    const sepDot = isAscii ? '|' : '·';
    const totalBatch = Math.max(1, Math.floor(Number(m.batch.total)));
    const doneCount = Math.max(0, Math.min(totalBatch, Number(m.batch.completed) || 0));
    const currentNum = Math.max(1, Math.min(totalBatch, Number(m.batch.current) || doneCount || 1));
    const computedPct = Math.round(
      ((m.running ? Math.max(doneCount, currentNum - 1) : doneCount) / totalBatch) * 100
    );
    const pct =
      typeof m.progressPct === 'number' && Number.isFinite(m.progressPct)
        ? Math.max(0, Math.min(100, Math.round(m.progressPct)))
        : Math.max(0, Math.min(100, computedPct));
    const barW = Math.max(8, Math.min(20, Math.floor(innerW * 0.24)));
    const bar = renderProgressBar(pct, 100, barW, {
      fillStyle: m.done && !m.ok ? theme.warn : theme.ok,
    });
    const statusText = m.running
      ? `${currentNum}/${totalBatch} (${pct}%) ${sepDot} ${sanitizeText(m.batch.currentLabel || (isAscii ? 'Working...' : 'Working…'))}`
      : `${doneCount}/${totalBatch} ${sepDot} ${theme.ok(`${icons.check} ${m.batch.succeeded || 0} ok`)}` +
        `${m.batch.failed ? ` ${theme.err(`${icons.error} ${m.batch.failed} failed`)}` : ''}` +
        `${m.cancelled ? ` ${theme.warn('cancelled')}` : ''}`;
    content.push(truncateVisible(` ${bar} ${statusText}`, innerW));
    content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
  }

  for (const l of slice) {
    content.push(' ' + truncateVisible(l, innerW - 2));
  }
  while (content.length < batchHeaderRows + viewportH) content.push('');
  content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));

  if (canRestart) {
    const lead = innerW >= 70 ? ` ${theme.ok(icons.pointer)} ` : ' ';
    const restartPrompt =
      `${lead}${c.bold(theme.ok('Press [R] to Restart hm now'))}  ${theme.muted('·')}  ` +
      `${c.bold(theme.text('[Enter/Esc]'))} ${theme.subtle('Stay in current session')}`;
    content.push(paintSelectedRow(restartPrompt, innerW));
    if (showDualFooter) {
      content.push(truncateVisible(` ${followBadge}  ${followHints}`, innerW));
    }
  } else if (m.running) {
    const quietNote = silentSec >= 5 ? theme.muted(` (no output for ${silentSec}s — still running)`) : '';
    content.push(
      truncateVisible(` ${followBadge}  ${followHints}  ${theme.keyCap('x')} ${theme.err('cancel')}${quietNote}`, innerW)
    );
  } else {
    content.push(
      truncateVisible(` ${followBadge}  ${theme.keyCap('Enter')} ${theme.text('Return & refresh')}  ${followHints}`, innerW)
    );
  }

  return renderBox({
    title: c.bold(theme.text(sanitizeText(m.title))),
    rightTitle,
    width: totalW,
    height: totalH,
    content,
    focused: true,
    scrollbar: { offset, visible: viewportH, total: totalLines },
  });
}
