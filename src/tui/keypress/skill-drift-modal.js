// TUI keypress controller: "Resolve Skill Drift" modal (#583)

import { isEnterKey, isUpKey, isDownKey } from '../input.js';
import { SKILL_DRIFT_OPTIONS } from '../skill-drift.js';

/**
 * @param {Record<string, any>} ctx Keypress context ({ state, runtime, services, core, actions, actionMenu }).
 * @param {string} str
 * @param {any} key
 * @returns {Promise<boolean>} true when the key was consumed.
 */
export async function handleSkillDriftModalKeypress(ctx, str, key) {
  const { state, runtime, core, actions } = ctx;
  const { render } = core;
  const sm = state.skillDriftModal;
  if (key?.name === 'escape' || str === 'q') {
    await actions.runSkillDriftOption('cancel');
    return true;
  }
  // Hotkeys are lowercase letters, so `j`/`k` are not list keys here (`k` is Keep); match exact case.
  const hotkey =
    !key?.ctrl &&
    !key?.meta &&
    typeof str === 'string' &&
    str.length === 1 &&
    SKILL_DRIFT_OPTIONS.find((o) => o.key === str);
  if (hotkey) {
    await actions.runSkillDriftOption(hotkey.id);
    return true;
  }
  const len = SKILL_DRIFT_OPTIONS.length;
  const curSel = Math.max(0, Math.min(len - 1, Math.floor(Number(sm.selected) || 0)));
  if (isEnterKey(key, str) || key?.name === 'space' || str === ' ') {
    await actions.runSkillDriftOption(SKILL_DRIFT_OPTIONS[curSel].id);
    return true;
  }
  const maxScroll = Math.max(0, Math.floor(Number(runtime.lastHitMap?.skillDriftMaxScroll) || 0));
  const curScroll = Math.floor(Number(sm.scroll) || 0);
  if (isUpKey(key)) sm.selected = Math.max(0, curSel - 1);
  else if (isDownKey(key)) sm.selected = Math.min(len - 1, curSel + 1);
  else if (key?.name === 'tab') sm.selected = (curSel + (key.shift ? len - 1 : 1)) % len;
  else if (key?.name === 'home') sm.selected = 0;
  else if (key?.name === 'end') sm.selected = len - 1;
  else if (key?.name === 'pageup') sm.scroll = Math.max(0, Math.min(maxScroll, curScroll) - 3);
  else if (key?.name === 'pagedown') sm.scroll = Math.min(maxScroll, curScroll + 3);
  else return true;
  render();
  return true;
}
