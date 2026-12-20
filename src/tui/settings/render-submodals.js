import { DEFAULT_KNOWLEDGE_URL } from '../../knowledge-url.js';
import { DEFAULT_CONFIG, getConfigPath } from '../../config.js';
import { DEFAULT_REGISTRY_URL } from '../../registry.js';
import { buildModalFooter, computeScrollWindow, ruleLine } from '../primitives.js';
import { getGlyphs, clipText, padCell } from '../settings-glyphs.js';
import {
  c,
  theme,
  icons,
  visibleLength,
  paintSelectedRow,
  wrapText,
  renderBox,
  sanitizeText,
} from '../../ansi.js';
import { normalizeIgnoredList } from './schema.js';
import { hasRedactedUrlParts, maskUrlInput, redactRegistryUrl } from './validators.js';
import { getIgnorePickerItems, getPinPickerItems } from './rows.js';
import { getPickerVisibleHeight } from './layout.js';

export { getGlyphs, clipText, padCell, ruleLine };

export function makeModalResult(payload) {
  Object.defineProperty(payload, Symbol.iterator, {
    value() {
      return this.lines[Symbol.iterator]();
    },
    enumerable: false,
    configurable: true,
  });
  return payload;
}

export function buildEditUrlView(sm, dims) {
  const { boxW, innerW, maxBoxH, maxInnerH } = dims;
  const g = getGlyphs();
  // While remote control can read the screen, a half-typed URL may hold credentials no redactor recognizes yet.
  const typed = sanitizeText(sm.inputBuffer || '');
  const rawBuf = sm.maskSensitiveInput || sm.urlKey === 'knowledgeUrl' ? maskUrlInput(typed) : typed;
  const fieldW = Math.max(8, innerW - 6);
  let displayBuf = rawBuf;
  if (visibleLength(displayBuf) > fieldW - 1) {
    // Keep the trailing end of the URL visible alongside the cursor
    const chars = Array.from(displayBuf);
    const ellW = visibleLength(g.ellipsis);
    let tail = '';
    let w = ellW;
    for (let i = chars.length - 1; i >= 0; i--) {
      const cw = visibleLength(chars[i]);
      if (w + cw > fieldW - 1) break;
      tail = chars[i] + tail;
      w += cw;
    }
    displayBuf = g.ellipsis + tail;
  }

  const knowledge = sm.urlKey === 'knowledgeUrl';
  const label = knowledge ? 'Knowledge' : 'Registry';
  const savedUrl = (knowledge ? sm.configSnapshot?.knowledgeUrl : sm.configSnapshot?.registryUrl)?.trim() || '';
  const currentMasked = savedUrl
    ? knowledge ? 'Custom HTTPS URL (masked)' : `${redactRegistryUrl(savedUrl)}${hasRedactedUrlParts(savedUrl) ? ' (masked)' : ''}`
    : 'Default (GitHub)';

  const cursor = theme.accent(g.cursor);
  const inputLine = ` ${theme.accent(icons.pointer)} ${c.bold(theme.text(displayBuf))}${cursor}`;

  const content = [
    clipText(` ${theme.subtle('Enter a replacement https:// URL (blank or Esc keeps current unchanged).')}`, innerW),
    ruleLine(innerW),
    clipText(
      ` ${theme.muted('Current:')} ${savedUrl ? theme.accent2(currentMasked) : theme.subtle(currentMasked)}`,
      innerW
    ),
    clipText(` ${theme.muted('Default:')} ${theme.subtle(knowledge ? DEFAULT_KNOWLEDGE_URL : DEFAULT_REGISTRY_URL)}`, innerW),
    clipText(` ${theme.muted(`New ${label} URL (blank keeps current):`)}`, innerW),
    paintSelectedRow(clipText(inputLine, innerW), innerW),
  ];

  if (sm.inputError) {
    const errLines = wrapText(sm.inputError, Math.max(10, innerW - 4)).slice(0, 2);
    for (let i = 0; i < errLines.length; i++) {
      const prefix = i === 0 ? `${icons.error} ` : '  ';
      content.push(clipText(` ${theme.err(c.bold(prefix + errLines[i]))}`, innerW));
    }
  } else {
    content.push(
      clipText(
        ` ${theme.muted(`Paste supported ${g.sep} Blank/Esc keeps current ${g.sep} Backspace/r in list resets default.`)}`,
        innerW
      )
    );
  }

  content.push(ruleLine(innerW));
  content.push(
    buildModalFooter(
      [` ${theme.keyCap('Enter')} ${c.bold(theme.ok('Save / Keep'))}  ${theme.keyCap('Ctrl+U')} ${theme.subtle('Clear')}  ${theme.keyCap('Esc')} ${theme.subtle('Cancel')}`],
      innerW,
      clipText
    )
  );

  // If viewport is extremely short, always preserve header + input + error + footer
  let clipped = content;
  if (clipped.length > maxInnerH) {
    const essential = [
      content[0],
      paintSelectedRow(clipText(inputLine, innerW), innerW),
      sm.inputError ? clipText(` ${theme.err(c.bold(`${icons.error} ${sanitizeText(sm.inputError)}`))}`, innerW) : null,
      content[content.length - 1],
    ].filter(Boolean);
    clipped = essential.slice(0, maxInnerH);
  }

  return makeModalResult({
    lines: renderBox({
      title: c.bold(theme.accent(`Preferences ${g.sep} Custom ${label} URL`)),
      rightTitle: theme.muted('https:// only'),
      width: boxW,
      height: Math.min(maxBoxH, clipped.length + 2),
      content: clipped,
      focused: true,
    }),
    scrollStart: 0,
    visibleCount: 0,
    firstItemOffset: 0,
  });
}

export function buildPinPickerView(sm, dims) {
  const { boxW, innerW, maxBoxH, maxInnerH } = dims;
  const g = getGlyphs();
  const items = getPinPickerItems(sm);
  const pinnedCount = Object.keys(sm?.configSnapshot?.pinnedVersions || {}).length;
  const maxVisible = getPickerVisibleHeight(dims, items.length);
  const win = computeScrollWindow(sm.subSelected, items.length, maxVisible, sm.subScrollStart);
  const visible = items.slice(win.scrollStart, win.scrollStart + win.visibleCount);

  const content = [
    clipText(` ${theme.subtle('Pin an installed version to skip updates. Enter/Space toggles pin.')}`, innerW),
    ruleLine(innerW),
  ];

  if (items.length === 0) {
    content.push(clipText(`   ${theme.muted('No installed or pinned harnesses detected.')}`, innerW));
  } else {
    const badgeW = 7;
    const nameW = Math.min(24, Math.max(12, Math.floor((innerW - 12) * 0.45)));
    for (let i = 0; i < visible.length; i++) {
      const idx = win.scrollStart + i;
      const item = visible[i];
      const isSel = idx === win.selected;
      const prefix = isSel ? theme.accent(` ${icons.pointer} `) : '   ';
      const badge = item.pinnedVersion ? theme.accent2(c.bold('[PIN]')) : theme.muted('[ - ]');
      const nameTxt = isSel
        ? c.bold(theme.text(clipText(item.name, nameW - 1)))
        : theme.text(clipText(item.name, nameW - 1));
      let detail;
      if (item.pinnedVersion) {
        const diff =
          item.installedVersion && item.installedVersion !== item.pinnedVersion
            ? theme.muted(` (installed v${item.installedVersion})`)
            : '';
        detail = theme.accent2(`pinned v${item.pinnedVersion}`) + diff;
      } else if (item.installedVersion) {
        detail = theme.subtle(`installed v${item.installedVersion}`);
      } else {
        detail = theme.muted('version unknown');
      }
      const line = clipText(prefix + padCell(badge, badgeW) + padCell(nameTxt, nameW) + detail, innerW);
      content.push(isSel ? paintSelectedRow(line, innerW) : line);
    }
  }

  content.push(ruleLine(innerW));
  content.push(
    buildModalFooter(
      [` ${theme.keyCap(g.arrowsUD)} ${theme.subtle('select')}  ${theme.keyCap('Enter')}/${theme.keyCap('Space')} ${c.bold(theme.ok('pin / unpin'))}  ${theme.keyCap('Esc')} ${theme.subtle('Back')}`],
      innerW,
      clipText
    )
  );

  const clipped = content.slice(0, maxInnerH);
  const scrollbar =
    items.length > maxVisible
      ? { offset: win.scrollStart, visible: maxVisible, total: items.length }
      : null;
  return makeModalResult({
    lines: renderBox({
      title: c.bold(theme.accent(`Preferences ${g.sep} Pinned Versions`)),
      rightTitle: theme.muted(
        items.length > 0 ? `${pinnedCount} pinned ${g.sep} ${win.selected + 1}/${items.length}` : '0 items'
      ),
      width: boxW,
      height: Math.min(maxBoxH, clipped.length + 2),
      content: clipped,
      focused: true,
      scrollbar,
    }),
    scrollStart: win.scrollStart,
    visibleCount: win.visibleCount,
    firstItemOffset: 3,
  });
}

export function buildIgnorePickerView(sm, dims) {
  const { boxW, innerW, maxBoxH, maxInnerH } = dims;
  const g = getGlyphs();
  const items = getIgnorePickerItems(sm);
  const ignoredCount = normalizeIgnoredList(sm?.configSnapshot?.ignoredHarnesses).length;
  const maxVisible = getPickerVisibleHeight(dims, items.length);
  const win = computeScrollWindow(sm.subSelected, items.length, maxVisible, sm.subScrollStart);
  const visible = items.slice(win.scrollStart, win.scrollStart + win.visibleCount);

  const content = [
    clipText(` ${theme.subtle('Exclude harnesses from bulk updates (remains visible in Installed). Enter/Space toggles.')}`, innerW),
    ruleLine(innerW),
  ];

  if (items.length === 0) {
    content.push(clipText(`   ${theme.muted('No harnesses available to configure.')}`, innerW));
  } else {
    const checkW = 5;
    const nameW = Math.min(24, Math.max(12, Math.floor((innerW - 12) * 0.45)));
    const stateW = 10;
    for (let i = 0; i < visible.length; i++) {
      const idx = win.scrollStart + i;
      const item = visible[i];
      const isSel = idx === win.selected;
      const prefix = isSel ? theme.accent(` ${icons.pointer} `) : '   ';
      const box = item.ignored ? theme.warn(c.bold('[x]')) : theme.muted('[ ]');
      const nameTxt = isSel
        ? c.bold(theme.text(clipText(item.name, nameW - 1)))
        : theme.text(clipText(item.name, nameW - 1));
      const stateTxt = item.ignored ? theme.warn('ignored') : theme.ok('active');
      const verTxt = item.installedVersion
        ? theme.subtle(`v${item.installedVersion}`)
        : item.installed
          ? theme.subtle('installed')
          : theme.muted('not installed');
      const line = clipText(prefix + padCell(box, checkW) + padCell(nameTxt, nameW) + padCell(stateTxt, stateW) + verTxt, innerW);
      content.push(isSel ? paintSelectedRow(line, innerW) : line);
    }
  }

  content.push(ruleLine(innerW));
  content.push(
    buildModalFooter(
      [` ${theme.keyCap(g.arrowsUD)} ${theme.subtle('select')}  ${theme.keyCap('Enter')}/${theme.keyCap('Space')} ${c.bold(theme.ok('ignore / unignore'))}  ${theme.keyCap('Esc')} ${theme.subtle('Back')}`],
      innerW,
      clipText
    )
  );

  const clipped = content.slice(0, maxInnerH);
  const scrollbar =
    items.length > maxVisible
      ? { offset: win.scrollStart, visible: maxVisible, total: items.length }
      : null;
  return makeModalResult({
    lines: renderBox({
      title: c.bold(theme.accent(`Preferences ${g.sep} Ignored Harnesses`)),
      rightTitle: theme.muted(
        items.length > 0 ? `${ignoredCount} ignored ${g.sep} ${win.selected + 1}/${items.length}` : '0 items'
      ),
      width: boxW,
      height: Math.min(maxBoxH, clipped.length + 2),
      content: clipped,
      focused: true,
      scrollbar,
    }),
    scrollStart: win.scrollStart,
    visibleCount: win.visibleCount,
    firstItemOffset: 3,
  });
}

export function buildConfirmResetView(sm, dims) {
  const { boxW, innerW, maxBoxH, maxInnerH } = dims;
  const g = getGlyphs();
  const cfg = sm?.configSnapshot || DEFAULT_CONFIG;
  const sel = sm.confirmSelected === 0 ? 0 : 1; // 0 = Reset, 1 = Cancel

  const pinnedCount = Object.keys(cfg.pinnedVersions || {}).length;
  const ignoredCount = normalizeIgnoredList(cfg.ignoredHarnesses).length;
  const customCount = Array.isArray(cfg.customHarnesses) ? cfg.customHarnesses.length : 0;
  const overrideCount = Object.keys(cfg.updateOverrides || {}).length;
  const cfgPath = sanitizeText(getConfigPath());

  const impactParts = [];
  if (cfg.knowledgeUrl) impactParts.push('custom knowledge URL');
  if (cfg.registryUrl) impactParts.push('custom registry URL');
  if (pinnedCount > 0) impactParts.push(`${pinnedCount} pinned version(s)`);
  if (ignoredCount > 0) impactParts.push(`${ignoredCount} ignored harness(es)`);
  if (customCount > 0) impactParts.push(`${customCount} custom harness(es)`);
  if (overrideCount > 0) impactParts.push(`${overrideCount} update override(s)`);
  const impactText =
    impactParts.length > 0
      ? `Clears: ${impactParts.join(', ')}, and restores all view, tab, theme, and detection defaults.`
      : 'Restores all preferences (view mode, tabs, chips, theme, icons, mouse, detection, backup) to factory defaults.';

  const content = [
    '',
    clipText(` ${theme.warn(c.bold(`${icons.warn} Reset all preferences in config.json to defaults?`))}`, innerW),
    clipText(` ${theme.muted('Target:')} ${theme.subtle(cfgPath)}`, innerW),
    '',
  ];

  for (const wrapped of wrapText(impactText, Math.max(12, innerW - 2)).slice(0, 3)) {
    content.push(' ' + clipText(theme.subtle(wrapped), Math.max(1, innerW - 1)));
  }

  content.push('');
  content.push(ruleLine(innerW));

  const yesBtn =
    sel === 0
      ? theme.tabActive(` ${icons.pointer} [y] Reset to Defaults `)
      : ` ${theme.keyCap('y')} ${theme.err('Reset to Defaults')} `;
  const noBtn =
    sel === 1
      ? theme.tabActive(` ${icons.pointer} [n] Cancel `)
      : ` ${theme.keyCap('n')} ${theme.subtle('Cancel')} `;
  const lead = ' ';
  const gap = '   ';
  const yesStartOff = visibleLength(lead);
  const yesW = visibleLength(yesBtn);
  const noStartOff = yesStartOff + yesW + visibleLength(gap);
  const noW = visibleLength(noBtn);
  const btnContentIdx = content.length;
  content.push(clipText(`${lead}${yesBtn}${gap}${noBtn}`, innerW));
  content.push(
    buildModalFooter(
      [` ${theme.keyCap(g.arrowsLR)} ${theme.subtle('choose')}  ${theme.keyCap('Enter')} ${theme.ok('confirm')}  ${theme.keyCap('Esc')} ${theme.subtle('Back')}`],
      innerW,
      clipText
    )
  );

  let clipped = content;
  let finalBtnIdx = btnContentIdx;
  if (clipped.length > maxInnerH) {
    clipped = [
      content[1],
      content[content.length - 3],
      content[content.length - 2],
      content[content.length - 1],
    ].slice(0, maxInnerH);
    finalBtnIdx = clipped.length >= 3 ? 2 : -1;
  }

  const confirmBtns =
    finalBtnIdx >= 0 && finalBtnIdx < clipped.length
      ? {
          rowOffset: 1 + finalBtnIdx,
          yesStart: 1 + yesStartOff,
          yesEnd: Math.min(innerW, 1 + yesStartOff + yesW - 1),
          noStart: 1 + noStartOff,
          noEnd: Math.min(innerW, 1 + noStartOff + noW - 1),
        }
      : null;

  return makeModalResult({
    lines: renderBox({
      title: c.bold(theme.warn(`Confirm ${g.sep} Reset All Preferences`)),
      rightTitle: theme.muted('config.json'),
      width: boxW,
      height: Math.min(maxBoxH, clipped.length + 2),
      content: clipped,
      focused: true,
    }),
    scrollStart: 0,
    visibleCount: 0,
    firstItemOffset: 0,
    confirmBtns,
  });
}

export function buildConfirmClearDataView(sm, dims) {
  const { boxW, innerW, maxBoxH, maxInnerH } = dims;
  const g = getGlyphs();
  const sel = sm.confirmSelected === 0 ? 0 : 1; // 0 = Clear, 1 = Cancel

  const impactText =
    'Deletes local caches (version-cache, inventory-cache, registry-cache, self-update-cache, wsl-cache, node-lts) and activity.jsonl. Keeps config.json, custom themes, and backups.';

  const content = [
    '',
    clipText(` ${theme.warn(c.bold(`${icons.warn} Clear local caches and activity log?`))}`, innerW),
    '',
  ];

  for (const wrapped of wrapText(impactText, Math.max(12, innerW - 2)).slice(0, 3)) {
    content.push(' ' + clipText(theme.subtle(wrapped), Math.max(1, innerW - 1)));
  }

  content.push('');
  content.push(ruleLine(innerW));

  const yesBtn =
    sel === 0
      ? theme.tabActive(` ${icons.pointer} [y] Clear Local Data `)
      : ` ${theme.keyCap('y')} ${theme.warn('Clear Local Data')} `;
  const noBtn =
    sel === 1
      ? theme.tabActive(` ${icons.pointer} [n] Cancel `)
      : ` ${theme.keyCap('n')} ${theme.subtle('Cancel')} `;
  const lead = ' ';
  const gap = '   ';
  const yesStartOff = visibleLength(lead);
  const yesW = visibleLength(yesBtn);
  const noStartOff = yesStartOff + yesW + visibleLength(gap);
  const noW = visibleLength(noBtn);
  const btnContentIdx = content.length;
  content.push(clipText(`${lead}${yesBtn}${gap}${noBtn}`, innerW));
  content.push(
    buildModalFooter(
      [` ${theme.keyCap(g.arrowsLR)} ${theme.subtle('choose')}  ${theme.keyCap('Enter')} ${theme.ok('confirm')}  ${theme.keyCap('Esc')} ${theme.subtle('Back')}`],
      innerW,
      clipText
    )
  );

  let clipped = content;
  let finalBtnIdx = btnContentIdx;
  if (clipped.length > maxInnerH) {
    clipped = [
      content[1],
      content[content.length - 3],
      content[content.length - 2],
      content[content.length - 1],
    ].slice(0, maxInnerH);
    finalBtnIdx = clipped.length >= 3 ? 2 : -1;
  }

  const confirmBtns =
    finalBtnIdx >= 0 && finalBtnIdx < clipped.length
      ? {
          rowOffset: 1 + finalBtnIdx,
          yesStart: 1 + yesStartOff,
          yesEnd: Math.min(innerW, 1 + yesStartOff + yesW - 1),
          noStart: 1 + noStartOff,
          noEnd: Math.min(innerW, 1 + noStartOff + noW - 1),
        }
      : null;

  return makeModalResult({
    lines: renderBox({
      title: c.bold(theme.warn(`Confirm ${g.sep} Clear Local Caches & Activity Log`)),
      rightTitle: theme.muted('local data'),
      width: boxW,
      height: Math.min(maxBoxH, clipped.length + 2),
      content: clipped,
      focused: true,
    }),
    scrollStart: 0,
    visibleCount: 0,
    firstItemOffset: 0,
    confirmBtns,
  });
}
