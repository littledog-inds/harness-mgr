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
} from '../ansi.js';
import { formatBytes } from '../updater.js';
import { getAppVersion } from '../self-update.js';

export function renderCenteredOverlay(totalW, totalH, modalLines, withMeta = false) {
  const modalH = modalLines.length;
  const modalW = modalLines[0] ? visibleLength(modalLines[0]) : 40;
  const topPad = Math.max(0, Math.floor((totalH - modalH) / 2));
  const leftPadLen = Math.max(0, Math.floor((totalW - modalW) / 2));
  const leftPad = ' '.repeat(leftPadLen);

  const out = [];
  for (let i = 0; i < topPad; i++) out.push('');
  for (const l of modalLines) out.push(leftPad + l);
  while (out.length < totalH) out.push('');
  const sliced = out.slice(0, totalH);
  return withMeta ? { lines: sliced, topPad, leftPad: leftPadLen, modalW, modalH } : sliced;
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

export function buildConfirmModal(cf, totalW) {
  const boxW = Math.min(Math.max(54, totalW - 10), 78);
  const innerW = boxW - 2;
  const sel = cf.selected === 1 ? 1 : 0; // 0 = Confirm & Run, 1 = Cancel
  const content = [''];
  for (const raw of cf.lines) {
    if (!raw) {
      content.push('');
    } else {
      content.push(' ' + truncateVisible(raw, innerW - 2));
    }
  }
  content.push('');
  content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
  const yesBtn = sel === 0
    ? theme.tabActive(` ${icons.pointer} [y] Confirm & Run `)
    : ` ${theme.keyCap('y')} ${theme.ok('Confirm & Run')} `;
  const noBtn = sel === 1
    ? theme.tabActive(` ${icons.pointer} [n] Cancel `)
    : ` ${theme.keyCap('n')} ${theme.subtle('Cancel')} `;
  content.push(` ${yesBtn}   ${noBtn}   ${theme.muted('←→ / Enter')}`);
  content.push('');
  return renderBox({
    title: c.bold(theme.warn(`Confirm · ${cf.title}`)),
    width: boxW,
    height: content.length + 2,
    content,
    focused: true,
  });
}

export function buildThemeModal(tm, totalW, totalH) {
  const boxW = Math.min(Math.max(60, totalW - 10), 82);
  const innerW = boxW - 2;
  const themes = tm.themes || listThemes();
  const sel = Math.max(0, Math.min(tm.selected || 0, themes.length - 1));
  const maxVisible = Math.max(6, Math.min(themes.length, totalH - 8));
  const scrollStart = Math.max(0, Math.min(sel - Math.floor(maxVisible / 2), Math.max(0, themes.length - maxVisible)));
  const visible = themes.slice(scrollStart, scrollStart + maxVisible);

  const content = [
    ` ${theme.subtle('Live preview active — move ↑↓ to try themes, Enter to save, Esc to revert.')}`,
    ' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))),
  ];

  const swW = 7;
  const nameW = 24;
  const modeW = 7;
  for (let i = 0; i < visible.length; i++) {
    const idx = scrollStart + i;
    const t = visible[i];
    const isSel = idx === sel;
    const isOrig = t.id === tm.originalThemeId;
    const prefix = isSel ? theme.accent(` ${icons.pointer} `) : '   ';
    const swatches = padRight(renderThemeSwatches(t), swW);
    const label = (isSel ? c.bold(theme.text(t.name)) : theme.text(t.name)) + (isOrig ? theme.muted(' ●') : '');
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
      theme.subtle(t.description || '');
    content.push(isSel ? paintSelectedRow(line, innerW) : truncateVisible(line, innerW));
  }

  content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
  content.push(
    ` ${theme.keyCap('↑↓')} ${theme.subtle('live preview')}   ${theme.keyCap('Enter')} ${c.bold(theme.ok('Save Theme'))}   ${theme.keyCap('Esc')} ${theme.subtle('Cancel')}`
  );

  const active = themes[sel];
  return {
    lines: renderBox({
      title: c.bold(theme.accent(`Theme Selector · ${active?.name || ''}`)),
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
  const boxW = Math.min(Math.max(58, totalW - 8), 76);
  const verStr = `v${state?.appVersion || getAppVersion()}`;
  const upHint = state?.selfUpdate?.updateAvailable ? ` → v${state.selfUpdate.latestVersion} available!` : '';
  const rows = [
    '',
    ` ${c.bold(theme.accent(`Harness Manager ${verStr}`))}${upHint ? theme.warn(upHint) : theme.muted(' · github.com/ookla-ariel-ride/harness-manager')}`,
    '',
    ` ${c.bold(theme.accent('Navigation'))}`,
    `   ${theme.keyCap('←→')} / ${theme.keyCap('1-5')} / ${theme.keyCap('Tab')}  Switch tabs (Installed, Discover, Doctor, WSL, Ecosystem)`,
    `   ${theme.keyCap('↑↓')} / ${theme.keyCap('PgUp/Dn')}     Move selection (or ${theme.keyCap('Home')} / ${theme.keyCap('End')}, ${theme.keyCap('j k')})`,
    `   ${theme.keyCap('g')} / ${theme.keyCap('s')} / ${theme.keyCap('/')}         Cycle category filter / Cycle sort / Live search`,
    `   ${theme.keyCap('Enter')} / ${theme.keyCap('[ ]')} / ${theme.keyCap('v')}     Actions menu / Scroll Inspector / Preview notes or SKILL.md`,
    `   ${theme.keyCap('t')} / ${theme.keyCap('P')} / ${theme.keyCap('n')} / ${theme.keyCap('m')}   Theme (${getTheme().name}) / Live RAM / Icons / Mouse`,
    `   ${theme.keyCap('r')} / ${theme.keyCap('?')} / ${theme.keyCap('Esc')}       Refresh / Help / Dismiss notice or filter   ${theme.keyCap('q')} Quit`,
    `   ${theme.keyCap('Mouse')}             Click top chips, tabs, pills, or rows; wheel to scroll`,
    '',
    ` ${c.bold(theme.accent('Installed Tab (CLI · TUI · Desktop Apps)'))}`,
    `   ${theme.keyCap('u')} / ${theme.keyCap('U')}             Update (or repair) selected CLI / Update ALL outdated`,
    `   ${theme.keyCap('l')} / ${theme.keyCap('a')}             Launch selected desktop app / Toggle desktop app detection`,
    `   ${theme.keyCap('x')} / ${theme.keyCap('p')} / ${theme.keyCap('d')}       Fix duplicates / Add off-PATH dir / Run native doctor`,
    '',
    ` ${c.bold(theme.accent('Discover · Doctor · WSL · Ecosystem'))}`,
    `   ${theme.keyCap('i')} / ${theme.keyCap('o')} / ${theme.keyCap('H')} / ${theme.keyCap('L')}   Install / Open homepage / Hide installed / Cap (Discover)`,
    `   ${theme.keyCap('f')} / ${theme.keyCap('F')} / ${theme.keyCap('o')}       Repair/fix arch / Repair all / Run native doctor (Doctor)`,
    `   ${theme.keyCap('d')} / ${theme.keyCap('D')} / ${theme.keyCap('c')} / ${theme.keyCap('C')}  Remove dupes / Clean .old (keeps newest) / Purge all`,
    `   ${theme.keyCap('w')} / ${theme.keyCap('S')} / ${theme.keyCap('u')}       Scan WSL distro / Stop WSL (free RAM) / Update WSL CLI`,
    '',
  ];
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

export function renderLogModal(m, totalW, totalH, spinIdx) {
  const innerH = Math.max(4, totalH - 4);
  const innerW = Math.max(20, totalW - 2);
  const elapsed = ((Date.now() - m.startedAt) / 1000).toFixed(1);
  const silentSec = Math.floor((Date.now() - (m.lastOutputAt || m.startedAt)) / 1000);

  const rightTitle = m.running
    ? `${theme.accent(SPINNER_FRAMES[spinIdx % SPINNER_FRAMES.length])} ${theme.warn(`running · ${elapsed}s`)}`
    : m.cancelled
      ? theme.warn(`${icons.cancel} cancelled · ${m.finalElapsed || elapsed}s`)
      : m.ok
        ? theme.ok(`${icons.check} done · ${m.finalElapsed || elapsed}s`)
        : theme.err(`${icons.error} failed · ${m.finalElapsed || elapsed}s`);

  const totalLines = m.lines.length;
  const maxOffset = Math.max(0, totalLines - innerH);
  const offset = m.follow ? maxOffset : Math.max(0, Math.min(m.scrollOffset || 0, maxOffset));
  const slice = m.lines.slice(offset, offset + innerH);

  const content = slice.map((l) => ' ' + truncateVisible(l, innerW - 2));
  while (content.length < innerH) content.push('');
  content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
  const quietNote = m.running && silentSec >= 5 ? theme.muted(` (no output for ${silentSec}s — still running)`) : '';
  content.push(
    m.running
      ? ` ${theme.subtle('Streaming live output…')}${quietNote}  ${theme.keyCap('x')} ${theme.err('cancel')}  ${theme.muted(m.follow ? '● follow' : '○ scrolled')}`
      : ` ${theme.keyCap('Enter')} ${theme.text('Return & refresh')}   ${theme.keyCap('↑↓')} ${theme.subtle('Scroll log')}`
  );

  return renderBox({
    title: c.bold(theme.text(m.title)),
    rightTitle,
    width: totalW,
    height: totalH,
    content,
    focused: true,
  });
}
