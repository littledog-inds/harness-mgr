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
  paintSelectedRow,
  wrapText,
  renderBox,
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

  if (Number.isFinite(maxH) && maxH > 0) {
    // Fixed modal chrome: top border (1) + leading blank (1) + footer blank (1) + separator (1) + buttons (1) + trailing blank (1) + bottom border (1) = 7
    const maxBodyLines = Math.max(0, Math.floor(maxH) - 7);
    if (allBodyLines.length > maxBodyLines) {
      maxScroll = Math.max(0, allBodyLines.length - maxBodyLines);
      const scrollOff = Math.max(0, Math.min(Math.floor(Number(cf.scrollOffset) || 0), maxScroll));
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
  });
}

export function renderLogModal(m, totalW, totalH, spinIdx, opts = {}) {
  const canRestart = Boolean(!m.running && m.done && m.ok && m.allowRestart);
  const boxInnerH = Math.max(1, totalH - 2);
  const showDualFooter = canRestart && boxInnerH >= 6;
  const footerRows = showDualFooter ? 3 : 2;
  const viewportH = Math.max(1, boxInnerH - footerRows);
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

  const content = slice.map((l) => ' ' + truncateVisible(l, innerW - 2));
  while (content.length < viewportH) content.push('');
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
  });
}
