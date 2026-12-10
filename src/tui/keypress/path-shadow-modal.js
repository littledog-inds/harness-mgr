// TUI keypress controller: PATH-shadow modal (#519)

import { isEnterKey, isUpKey, isDownKey } from '../input.js';
import { PATH_SHADOW_OPTIONS } from '../path-shadow.js';

/**
 * @param {Record<string, any>} ctx Keypress context ({ state, runtime, services, core, actions, actionMenu }).
 * @param {string} str
 * @param {any} key
 * @returns {Promise<boolean>} true when the key was consumed.
 */
export async function handlePathShadowModalKeypress(ctx, str, key) {
  const { state, runtime, core, actions } = ctx;
  const { render } = core;
  const pm = state.pathShadowModal;
  if (key?.name === 'escape' || str === 'q') {
    await actions.runPathShadowOption('dismiss');
    return true;
  }
  const hotkey = !key?.ctrl && !key?.meta && PATH_SHADOW_OPTIONS.find((o) => o.key === str);
  if (hotkey) {
    await actions.runPathShadowOption(hotkey.id);
    return true;
  }
  if (isEnterKey(key, str)) {
    await actions.runPathShadowOption(PATH_SHADOW_OPTIONS[pm.selected].id);
    return true;
  }
  const maxScroll = Math.max(0, Math.floor(Number(runtime.lastHitMap.pathShadowMaxScroll) || 0));
  if (isUpKey(key) || str === 'k') pm.selected = Math.max(0, pm.selected - 1);
  else if (isDownKey(key) || str === 'j') pm.selected = Math.min(PATH_SHADOW_OPTIONS.length - 1, pm.selected + 1);
  else if (key?.name === 'pageup') pm.scroll = Math.max(0, Math.min(maxScroll, pm.scroll) - 3);
  else if (key?.name === 'pagedown') pm.scroll = Math.min(maxScroll, pm.scroll + 3);
  else return true;
  render();
  return true;
}
