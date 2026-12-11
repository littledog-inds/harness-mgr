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
  // Hotkeys are letters, so `j`/`k` are not list keys here (`k` is Keep); both cases match.
  const lower = typeof str === 'string' && str.length === 1 ? str.toLowerCase() : '';
  const hotkey =
    !key?.ctrl && !key?.meta && lower && SKILL_DRIFT_OPTIONS.find((o) => o.key.length === 1 && o.key.toLowerCase() === lower);
  if (hotkey) {
    await actions.runSkillDriftOption(hotkey.id);
    return true;
  }
  if (isEnterKey(key, str)) {
    await actions.runSkillDriftOption(SKILL_DRIFT_OPTIONS[sm.selected].id);
    return true;
  }
  const maxScroll = Math.max(0, Math.floor(Number(runtime.lastHitMap?.skillDriftMaxScroll) || 0));
  if (isUpKey(key)) sm.selected = Math.max(0, sm.selected - 1);
  else if (isDownKey(key)) sm.selected = Math.min(SKILL_DRIFT_OPTIONS.length - 1, sm.selected + 1);
  else if (key?.name === 'pageup') sm.scroll = Math.max(0, Math.min(maxScroll, sm.scroll) - 3);
  else if (key?.name === 'pagedown') sm.scroll = Math.min(maxScroll, sm.scroll + 3);
  else return true;
  render();
  return true;
}
