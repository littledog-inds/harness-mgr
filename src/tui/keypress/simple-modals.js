// TUI keypress controller: simple-modals

import { isEnterKey, isUpKey, isDownKey, isLeftKey, isRightKey } from '../input.js';
import { handleSettingsModalKey } from '../settings.js';
import { handleAdvisorModalKey } from '../advisor.js';
import { handleWelcomeModalKey, buildWelcomeModal } from '../welcome.js';
import { buildCommandPaletteItems, filterPaletteItems, handleCommandPaletteKey } from '../palette.js';
import { getFocusableAboutLinkIds } from '../about.js';

// Help overlay
/**
 * Help overlay keys.
 * @param {Record<string, any>} ctx Keypress context ({ state, runtime, services, core, actions, actionMenu }).
 * @param {string} str
 * @param {any} key
 * @returns {Promise<boolean>} true when the key was consumed.
 */
export async function handleHelpModalKeypress(ctx, str, key) {
  const { state, runtime, core, actions } = ctx;
  const { render } = core;
  const { openBugReportForActiveContext } = actions;
  const maxScroll = Math.max(0, Math.floor(Number(runtime.lastHitMap.helpMaxScroll) || 0));
  if (str === '?' || key?.name === 'escape' || str === 'q' || isEnterKey(key, str)) {
    state.showHelp = false;
    state.helpScroll = 0;
    render();
    return true;
  }
  if (str === 'a') {
    actions.openAboutModal?.();
    return true;
  }
  if (str === 'B') {
    state.showHelp = false;
    state.helpScroll = 0;
    openBugReportForActiveContext?.({ includeDiagnostics: true });
    return true;
  }
  if (maxScroll > 0 && (isUpKey(key) || str === 'k')) {
    state.helpScroll = Math.max(0, Math.min(maxScroll, state.helpScroll || 0) - 1);
    render();
    return true;
  }
  if (maxScroll > 0 && (isDownKey(key) || str === 'j')) {
    state.helpScroll = Math.min(maxScroll, (state.helpScroll || 0) + 1);
    render();
    return true;
  }
  if (maxScroll > 0 && key?.name === 'pageup') {
    state.helpScroll = Math.max(0, Math.min(maxScroll, state.helpScroll || 0) - 6);
    render();
    return true;
  }
  if (maxScroll > 0 && key?.name === 'pagedown') {
    state.helpScroll = Math.min(maxScroll, (state.helpScroll || 0) + 6);
    render();
    return true;
  }
  if (maxScroll > 0 && key?.name === 'home') {
    state.helpScroll = 0;
    render();
    return true;
  }
  if (maxScroll > 0 && key?.name === 'end') {
    state.helpScroll = maxScroll;
    render();
    return true;
  }
  return true;
}

// About harness-mgr overlay
/**
 * Move About link focus by `step` (wrapping), then scroll so the focused link is on screen.
 * @param {Record<string, any>} am
 * @param {Record<string, any>} hitMap Last frame's hit map (`aboutLinkRows`, `aboutListH`, `aboutMaxScroll`).
 * @param {number} step
 */
function focusNextAboutLink(am, hitMap, step) {
  const ids = getFocusableAboutLinkIds(am.info);
  if (!ids.length) return;
  const cur = ids.indexOf(am.focusedLink);
  const next = cur < 0 ? (step > 0 ? 0 : ids.length - 1) : (cur + step + ids.length) % ids.length;
  am.focusedLink = ids[next];
  const row = hitMap?.aboutLinkRows?.[am.focusedLink];
  const listH = Math.floor(Number(hitMap?.aboutListH) || 0);
  if (!Number.isInteger(row) || listH < 1) return;
  const maxScroll = Math.max(0, Math.floor(Number(hitMap.aboutMaxScroll) || 0));
  const scroll = Math.min(maxScroll, am.scroll || 0);
  if (row < scroll) am.scroll = row;
  else if (row >= scroll + listH) am.scroll = Math.min(maxScroll, row - listH + 1);
}

/**
 * About modal keys.
 * @param {Record<string, any>} ctx Keypress context ({ state, runtime, services, core, actions, actionMenu }).
 * @param {string} str
 * @param {any} key
 * @returns {Promise<boolean>} true when the key was consumed.
 */
export async function handleAboutModalKeypress(ctx, str, key) {
  const { state, runtime, core, actions } = ctx;
  const { render } = core;
  const am = state.aboutModal;
  if (key?.name === 'tab') {
    focusNextAboutLink(am, runtime.lastHitMap, key.shift ? -1 : 1);
    render();
    return true;
  }
  // Enter opens the focused link only while it is on screen; otherwise it closes, as with no focus.
  const focusVisible = (runtime.lastHitMap.aboutLinkHits || []).some((h) => h.id === am.focusedLink);
  if (am.focusedLink && focusVisible && isEnterKey(key, str)) {
    actions.openAboutLink(am.focusedLink);
    return true;
  }
  if (key?.name === 'escape' || str === 'q' || isEnterKey(key, str)) {
    state.aboutModal = null;
    render();
    return true;
  }
  const action = { c: 'copy', u: 'update', o: 'homepage', w: 'whatsNew' }[str];
  if (action && !key?.ctrl && !key?.meta) {
    void actions.runAboutAction(action); // the update check must not hold up later keys
    return true;
  }
  const maxScroll = Math.max(0, Math.floor(Number(runtime.lastHitMap.aboutMaxScroll) || 0));
  const cur = Math.min(maxScroll, am.scroll || 0);
  let next = null;
  if (isUpKey(key) || str === 'k') next = cur - 1;
  else if (isDownKey(key) || str === 'j') next = cur + 1;
  else if (key?.name === 'pageup') next = cur - 6;
  else if (key?.name === 'pagedown') next = cur + 6;
  else if (key?.name === 'home') next = 0;
  else if (key?.name === 'end') next = maxScroll;
  if (next !== null) {
    am.scroll = Math.max(0, Math.min(maxScroll, next));
    render();
  }
  return true;
}

// Live-preview Theme Selector overlay (above Settings so Settings -> Theme works seamlessly)
/**
 * Theme selector keys.
 * @param {Record<string, any>} ctx Keypress context ({ state, runtime, services, core, actions, actionMenu }).
 * @param {string} str
 * @param {any} key
 * @returns {Promise<boolean>} true when the key was consumed.
 */
export async function handleThemeModalKeypress(ctx, str, key) {
  const { state, actions } = ctx;
  const { previewThemeIndex, saveSelectedTheme, cancelThemeSelector } = actions;
  const tm = state.themeModal;
  if (key?.name === 'escape' || str === 'q' || str === 't') {
    cancelThemeSelector(tm);
    return true;
  }
  if (isUpKey(key) || isLeftKey(key) || str === 'k') {
    previewThemeIndex(tm, tm.selected - 1);
    return true;
  }
  if (isDownKey(key) || isRightKey(key) || str === 'j') {
    previewThemeIndex(tm, tm.selected + 1);
    return true;
  }
  if (key?.name === 'pageup') {
    previewThemeIndex(tm, tm.selected - 6);
    return true;
  }
  if (key?.name === 'pagedown') {
    previewThemeIndex(tm, tm.selected + 6);
    return true;
  }
  if (key?.name === 'home') {
    previewThemeIndex(tm, 0);
    return true;
  }
  if (key?.name === 'end') {
    previewThemeIndex(tm, tm.themes.length - 1);
    return true;
  }
  if (isEnterKey(key, str) || key?.name === 'space') {
    saveSelectedTheme(tm);
  }
  return true;
}

// Unified [P] / [,] Preferences modal
/**
 * Settings modal keys.
 * @param {Record<string, any>} ctx Keypress context ({ state, runtime, services, core, actions, actionMenu }).
 * @param {string} str
 * @param {any} key
 * @returns {Promise<boolean>} true when the key was consumed.
 */
export async function handleSettingsModalKeypress(ctx, str, key) {
  const { state, runtime, core, actions } = ctx;
  const { stdout, render } = core;
  const { getSettingsCallbacks } = actions;
  handleSettingsModalKey(state.settingsModal, str, key, getSettingsCallbacks(), {
    isTwoPane: runtime.lastCols >= 76,
    totalW: runtime.lastCols,
    totalH: Math.max(10, (runtime.lastRows || stdout.rows || 30) - 3),
  });
  render();
  return true;
}

// Settings Advisor guided walkthrough modal
/**
 * Settings Advisor modal keys.
 * @param {Record<string, any>} ctx Keypress context ({ state, runtime, services, core, actions, actionMenu }).
 * @param {string} str
 * @param {any} key
 * @returns {Promise<boolean>} true when the key was consumed.
 */
export async function handleAdvisorModalKeypress(ctx, str, key) {
  const { state, runtime, core, actions } = ctx;
  const { render } = core;
  const maxScroll = Math.max(0, Math.floor(Number(runtime?.lastHitMap?.advisorMaxScroll) || 0));
  handleAdvisorModalKey(state.advisorModal, str, key, actions.getAdvisorCallbacks?.(), { maxScroll });
  render();
  return true;
}

// Welcome / What's New card modal
/**
 * Welcome / What's New modal keys.
 * @param {Record<string, any>} ctx Keypress context ({ state, runtime, services, core, actions, actionMenu }).
 * @param {string} str
 * @param {any} key
 * @returns {Promise<boolean>} true when the key was consumed.
 */
export async function handleWelcomeModalKeypress(ctx, str, key) {
  const { state, runtime, core, actions } = ctx;
  const { render } = core;
  const { getWelcomeCallbacks } = actions;
  // Lay out again from the live state: a queued key can arrive before the frame for a new tab.
  const size = runtime.lastHitMap.welcomeSize;
  const layout = { maxScroll: Math.max(0, Math.floor(Number(runtime.lastHitMap.welcomeMaxScroll) || 0)) };
  if (size) buildWelcomeModal(state.welcomeModal, size.width, size.height, layout);
  handleWelcomeModalKey(state.welcomeModal, str, key, getWelcomeCallbacks(), layout);
  render();
  return true;
}

// Global searchable Command Palette (`:` / `Ctrl+P`)
/**
 * Command palette keys.
 * @param {Record<string, any>} ctx Keypress context ({ state, runtime, services, core, actions, actionMenu }).
 * @param {string} str
 * @param {any} key
 * @returns {Promise<boolean>} true when the key was consumed.
 */
export async function handlePaletteModalKeypress(ctx, str, key) {
  const { state, runtime, core, actions } = ctx;
  const { stdout, render } = core;
  const { getCommandPaletteActions } = actions;
  const pm = state.paletteModal;
  const allItems = buildCommandPaletteItems(state, getCommandPaletteActions());
  const filtered = filterPaletteItems(allItems, pm.query);
  const res = handleCommandPaletteKey(pm, filtered, str, key, {
    totalH: Math.max(10, (runtime.lastRows || stdout.rows || 30) - 3),
    onClose: () => {
      state.paletteModal = null;
    },
    onRender: () => render(),
  });
  if (res.action === 'close') {
    render();
  } else if (res.action === 'execute') {
    await res.result;
    render();
  }
  return true;
}
