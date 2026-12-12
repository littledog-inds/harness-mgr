// TUI keypress controller: list-modals

import { getInputSource } from '../../remote/capability.js';
import { IS_WIN } from '../../platform.js';
import { isEnterKey, isUpKey, isDownKey, isLeftKey, isRightKey } from '../input.js';
import { attachProcessInfo } from '../../processes.js';
import {
  activateActionMenuEntry,
  closeMoreOptions,
  getActionMenuEntries,
  openMoreOptions,
} from '../action-menu-model.js';
import { scrubRedactedCopyText } from '../render.js';

// Live Processes & RAM modal
/**
 * Running-processes / live mux panes modal keys.
 * @param {Record<string, any>} ctx Keypress context ({ state, runtime, services, core, actions, actionMenu }).
 * @param {string} str
 * @param {any} key
 * @returns {Promise<boolean>} true when the key was consumed.
 */
export async function handleProcessesModalKeypress(ctx, str, key) {
  const { state, runtime, services, core, actions } = ctx;
  const { scanRunningProcesses } = services;
  const { render } = core;
  const { confirmStopWsl, refreshLiveMuxPanes, focusSelectedMuxPane, peekSelectedMuxPane, switchToTab } = actions;
  const maxScroll = Math.max(0, Math.floor(Number(runtime.lastHitMap.psMaxScroll) || 0));
  const muxPanes = Array.isArray(state.muxPanes) ? state.muxPanes : [];
  if (key?.name === 'escape' || str === 'q' || str === 'M') {
    state.psModal = false;
    state.psScroll = 0;
    render();
    return true;
  }
  if (isEnterKey(key, str)) {
    if (muxPanes.length > 0 && typeof focusSelectedMuxPane === 'function') {
      await focusSelectedMuxPane();
      return true;
    }
    state.psModal = false;
    state.psScroll = 0;
    render();
    return true;
  }
  if (str === 'f' && muxPanes.length > 0 && typeof focusSelectedMuxPane === 'function') {
    await focusSelectedMuxPane();
    return true;
  }
  if (str === 'p' && muxPanes.length > 0 && typeof peekSelectedMuxPane === 'function') {
    await peekSelectedMuxPane();
    return true;
  }
  if ((key?.name === 'tab' || str === ']') && muxPanes.length > 1) {
    state.psSelectedPane = ((state.psSelectedPane || 0) + 1) % muxPanes.length;
    render();
    return true;
  }
  if (str === '[' && muxPanes.length > 1) {
    state.psSelectedPane = ((state.psSelectedPane || 0) - 1 + muxPanes.length) % muxPanes.length;
    render();
    return true;
  }
  if (isUpKey(key) || str === 'k') {
    if (maxScroll === 0 && muxPanes.length > 1) {
      state.psSelectedPane = Math.max(0, (state.psSelectedPane || 0) - 1);
    } else {
      state.psScroll = Math.max(0, Math.min(maxScroll, state.psScroll || 0) - 1);
    }
    render();
    return true;
  }
  if (isDownKey(key) || str === 'j') {
    if (maxScroll === 0 && muxPanes.length > 1) {
      state.psSelectedPane = Math.min(muxPanes.length - 1, (state.psSelectedPane || 0) + 1);
    } else {
      state.psScroll = Math.min(maxScroll, (state.psScroll || 0) + 1);
    }
    render();
    return true;
  }
  if (key?.name === 'pageup') {
    state.psScroll = Math.max(0, Math.min(maxScroll, state.psScroll || 0) - 5);
    render();
    return true;
  }
  if (key?.name === 'pagedown') {
    state.psScroll = Math.min(maxScroll, (state.psScroll || 0) + 5);
    render();
    return true;
  }
  if (key?.name === 'home') {
    state.psScroll = 0;
    render();
    return true;
  }
  if (key?.name === 'end') {
    state.psScroll = maxScroll;
    render();
    return true;
  }
  if (str === 'r') {
    state.processInfo = await scanRunningProcesses();
    attachProcessInfo(state.harnesses, state.desktopInfo, state.processInfo);
    if (typeof refreshLiveMuxPanes === 'function') {
      await refreshLiveMuxPanes();
    } else {
      render();
    }
    return true;
  }
  if (str === 's') {
    state.tabSort.installed = 'ram';
    state.psModal = false;
    state.psScroll = 0;
    switchToTab('installed');
    return true;
  }
  if (str === 'S' && IS_WIN) {
    state.psModal = false;
    state.psScroll = 0;
    confirmStopWsl(null);
    return true;
  }
  return true;
}

// Activity & Notices popup modal (`N`)
/**
 * Notice log modal keys.
 * @param {Record<string, any>} ctx Keypress context ({ state, runtime, services, core, actions, actionMenu }).
 * @param {string} str
 * @param {any} key
 * @returns {Promise<boolean>} true when the key was consumed.
 */
export async function handleNoticesModalKeypress(ctx, str, key) {
  const { state, runtime, core, actions } = ctx;
  const { setNotice, copyTextToClipboard, render } = core;
  const { openBugReportModal } = actions;
  const nm = state.noticesModal;
  const maxScroll = Math.max(0, Math.floor(Number(runtime.lastHitMap.noticesMaxScroll) || 0));
  if (key?.name === 'escape' || str === 'N' || str === 'q') {
    state.noticesModal = null;
    render();
    return true;
  }
  if (str === 'c' || str === 'C') {
    const history = Array.isArray(state.noticeHistory) ? state.noticeHistory.filter(Boolean) : [];
    if (history.length === 0) {
      state.statusMessage = 'No notices to copy';
      render();
      return true;
    }
    // Scrub each entry independently without re-running the 256 KiB tail-cap across the aggregate,
    // so large newest-first notice histories never drop the latest errors.
    const payload = history
      .map((entry) => {
        const d = entry.ts instanceof Date ? entry.ts : new Date(entry.ts);
        const tsStr = Number.isFinite(d.getTime())
          ? `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`
          : '--:--:--';
        const lvl = scrubRedactedCopyText(String(entry.level || 'info'))
          .replace(/\r?\n/g, ' ')
          .trim() || 'info';
        const txt = scrubRedactedCopyText(String(entry.text ?? ''))
          .replace(/\r?\n/g, ' ')
          .trim();
        return `[${tsStr}] [${lvl}] ${txt}`;
      })
      .join('\n');
    copyTextToClipboard(payload, {
      onResult: (ok) => {
        setNotice(ok ? 'ok' : 'warn', ok ? 'Copied redacted notices to clipboard' : 'Clipboard unavailable');
      },
    });
    return true;
  }
  if (str === 'B') {
    state.noticesModal = null;
    openBugReportModal?.({
      contextKind: 'notice',
      noticeHistory: Array.isArray(state.noticeHistory) ? state.noticeHistory.slice(0, 15) : [],
      includeDiagnostics: true,
    });
    return true;
  }
  if (str === 'X' || key?.name === 'delete') {
    state.noticeHistory = [];
    nm.scrollOffset = 0;
    render();
    return true;
  }
  if (isUpKey(key) || str === 'k') {
    nm.scrollOffset = Math.max(0, (nm.scrollOffset || 0) - 1);
    render();
    return true;
  }
  if (isDownKey(key) || str === 'j') {
    nm.scrollOffset = Math.min(maxScroll, (nm.scrollOffset || 0) + 1);
    render();
    return true;
  }
  if (key?.name === 'pageup') {
    nm.scrollOffset = Math.max(0, (nm.scrollOffset || 0) - 6);
    render();
    return true;
  }
  if (key?.name === 'pagedown') {
    nm.scrollOffset = Math.min(maxScroll, (nm.scrollOffset || 0) + 6);
    render();
    return true;
  }
  if (key?.name === 'home') {
    nm.scrollOffset = 0;
    render();
    return true;
  }
  if (key?.name === 'end') {
    nm.scrollOffset = maxScroll;
    render();
    return true;
  }
  return true;
}

// Contextual Action Palette overlay (checked before textModal/modal so Troubleshoot picker stacks cleanly on top)
/**
 * Action menu keys.
 * @param {Record<string, any>} ctx Keypress context ({ state, runtime, services, core, actions, actionMenu }).
 * @param {string} str
 * @param {any} key
 * @returns {Promise<boolean>} true when the key was consumed.
 */
export async function handleActionMenuModalKeypress(ctx, str, key) {
  const { state, runtime, core } = ctx;
  const { render } = core;
  const menu = state.actionMenu;
  const inMore = Boolean(menu.assembled) && menu.view === 'more';
  const entries = getActionMenuEntries(menu);
  const last = Math.max(0, entries.length - 1);
  const close = () => {
    state.actionMenu = null;
  };
  // `Esc` / `←` inside `More options` go back one level with focus on `More options ▸` (#751).
  if (inMore && (key?.name === 'escape' || isLeftKey(key) || str === 'h')) {
    closeMoreOptions(menu);
    render();
    return true;
  }
  if (key?.name === 'escape' || str === 'q') {
    close();
    render();
    return true;
  }
  if (!inMore && (str === 'm' || isRightKey(key)) && openMoreOptions(menu)) {
    render();
    return true;
  }
  if (isUpKey(key) || isLeftKey(key) || str === 'k') {
    menu.selected = Math.max(0, menu.selected - 1);
    render();
    return true;
  }
  if (isDownKey(key) || isRightKey(key) || str === 'j') {
    menu.selected = Math.min(last, menu.selected + 1);
    render();
    return true;
  }
  if (key?.name === 'pageup') {
    menu.selected = Math.max(0, menu.selected - 6);
    render();
    return true;
  }
  if (key?.name === 'pagedown') {
    menu.selected = Math.min(last, menu.selected + 6);
    render();
    return true;
  }
  if (key?.name === 'tab') {
    if (entries.length > 0) menu.selected = (menu.selected + (key.shift ? entries.length - 1 : 1)) % entries.length;
    render();
    return true;
  }
  if (key?.name === 'home') {
    menu.selected = 0;
    render();
    return true;
  }
  if (key?.name === 'end') {
    menu.selected = last;
    render();
    return true;
  }
  if (str && /^[1-9]$/.test(str)) {
    const idx = Number(str) - 1;
    if (idx < entries.length) {
      const visibleItems = Array.isArray(runtime.lastHitMap?.modalItems) ? runtime.lastHitMap.modalItems : [];
      const isVisible = visibleItems.length === 0 || visibleItems.some((m) => m.idx === idx);
      if (isVisible) {
        await activateActionMenuEntry(menu, idx, { close, render });
      } else {
        menu.selected = idx;
        render();
      }
    }
    return true;
  }
  if (isEnterKey(key, str) || key?.name === 'space') {
    if (!(await activateActionMenuEntry(menu, menu.selected, { close, render }))) close();
    return true;
  }
  return true;
}

// Dedupe Picker overlay
/**
 * Picker modal keys.
 * @param {Record<string, any>} ctx Keypress context ({ state, runtime, services, core, actions, actionMenu }).
 * @param {string} str
 * @param {any} key
 * @returns {Promise<boolean>} true when the key was consumed.
 */
export async function handlePickerModalKeypress(ctx, str, key) {
  const { state, core, actionMenu } = ctx;
  const { render } = core;
  const { confirmDedupeSelection } = actionMenu;
  const pk = state.picker;
  if (key?.name === 'escape' || str === 'q') {
    state.picker = null;
    state.statusMessage = 'Cancelled';
    render();
    return true;
  }
  if (isUpKey(key) || isLeftKey(key) || str === 'k') {
    pk.selected = Math.max(0, pk.selected - 1);
    render();
    return true;
  }
  if (isDownKey(key) || isRightKey(key) || str === 'j') {
    pk.selected = Math.min(pk.copies.length - 1, pk.selected + 1);
    render();
    return true;
  }
  if (key?.name === 'pageup') {
    pk.selected = Math.max(0, pk.selected - 4);
    render();
    return true;
  }
  if (key?.name === 'pagedown') {
    pk.selected = Math.min(pk.copies.length - 1, pk.selected + 4);
    render();
    return true;
  }
  if (key?.name === 'tab') {
    pk.selected = (pk.selected + (key.shift ? pk.copies.length - 1 : 1)) % pk.copies.length;
    render();
    return true;
  }
  if (key?.name === 'home') {
    pk.selected = 0;
    render();
    return true;
  }
  if (key?.name === 'end') {
    pk.selected = pk.copies.length - 1;
    render();
    return true;
  }
  if (str && /^[1-9]$/.test(str)) {
    const idx = Number(str) - 1;
    if (idx < pk.copies.length) {
      pk.selected = idx;
      render();
    }
    return true;
  }
  if (isEnterKey(key, str) || key?.name === 'space') {
    await confirmDedupeSelection(pk);
  }
  return true;
}

// Confirmation overlay (supports ←→ / Tab for buttons, ↑↓ / PgUp / PgDn for scrolling long target lists, and y / n / q / Esc)
/**
 * Confirm dialog keys.
 * @param {Record<string, any>} ctx Keypress context ({ state, runtime, services, core, actions, actionMenu }).
 * @param {string} str
 * @param {any} key
 * @returns {Promise<boolean>} true when the key was consumed.
 */
export async function handleConfirmModalKeypress(ctx, str, key) {
  const { state, runtime, core } = ctx;
  const { render } = core;
  const cf = state.confirm;
  if (typeof cf.selected !== 'number') cf.selected = cf.destructive ? 1 : 0;
  const maxScroll = Math.max(0, Number(runtime.lastHitMap.confirmMaxScroll) || 0);
  if (maxScroll > 0 && (isUpKey(key) || str === 'k')) {
    cf.scrollOffset = Math.max(0, (cf.scrollOffset || 0) - 1);
    render();
    return true;
  }
  if (maxScroll > 0 && (isDownKey(key) || str === 'j')) {
    cf.scrollOffset = Math.min(maxScroll, (cf.scrollOffset || 0) + 1);
    render();
    return true;
  }
  if (maxScroll > 0 && key?.name === 'pageup') {
    cf.scrollOffset = Math.max(0, (cf.scrollOffset || 0) - 5);
    render();
    return true;
  }
  if (maxScroll > 0 && key?.name === 'pagedown') {
    cf.scrollOffset = Math.min(maxScroll, (cf.scrollOffset || 0) + 5);
    render();
    return true;
  }
  if (maxScroll > 0 && key?.name === 'home') {
    cf.scrollOffset = 0;
    render();
    return true;
  }
  if (maxScroll > 0 && key?.name === 'end') {
    cf.scrollOffset = maxScroll;
    render();
    return true;
  }
  if (isLeftKey(key) || (maxScroll === 0 && (isUpKey(key) || str === 'k')) || str === 'h') {
    cf.selected = 0;
    render();
    return true;
  }
  if (isRightKey(key) || (maxScroll === 0 && (isDownKey(key) || str === 'j')) || str === 'l') {
    cf.selected = 1;
    render();
    return true;
  }
  if (key?.name === 'tab') {
    cf.selected = cf.selected === 0 ? 1 : 0;
    render();
    return true;
  }
  if (Array.isArray(cf.toggles) && cf.toggles.length > 0) {
    // #613: checkbox rows (MCP harness picker). 1-9 toggles one row, `a` toggles every row.
    const idx = /^[1-9]$/.test(str || '') ? Number(str) - 1 : -1;
    if (idx >= 0 && idx < Math.min(9, cf.toggles.length)) {
      cf.toggles[idx].checked = !cf.toggles[idx].checked;
      render();
      return true;
    }
    if (str === 'a' || str === 'A') {
      const next = !cf.toggles.every((t) => t.checked);
      for (const t of cf.toggles) t.checked = next;
      render();
      return true;
    }
  }
  if (str === 'y' || str === 'Y' || ((isEnterKey(key, str) || key?.name === 'space') && cf.selected === 0)) {
    const fn = cf.onConfirm;
    const toggles = Array.isArray(cf.toggles) ? cf.toggles.map((t) => ({ ...t })) : null;
    state.confirm = null;
    await fn({ source: getInputSource(), ...(toggles ? { toggles } : {}) });
    return true;
  }
  if (
    str === 'n' ||
    str === 'N' ||
    str === 'q' ||
    str === 'Q' ||
    key?.name === 'escape' ||
    ((isEnterKey(key, str) || key?.name === 'space') && cf.selected === 1)
  ) {
    state.confirm = null;
    state.statusMessage = 'Cancelled';
    render();
    return true;
  }
  return true;
}
