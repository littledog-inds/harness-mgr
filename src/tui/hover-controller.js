import { createRenderCoalescer } from './coalesce.js';
import { getEffectiveUi, getTabId, getTopActiveModal } from './state.js';
import { resolveHoverTarget } from './hover.js';

/** @param {import('./session.js').TuiSession} session */
export function canHover({ state, stdin, stdout, env, remoteRequested }) {
  if (!state.mouseEnabled || state.config?.mouse === false || remoteRequested || state.remoteControl?.enabled) return false;
  if (!stdin.isTTY || !stdout.isTTY || env.TERM === 'dumb') return false;
  const mode = state.config?.hover;
  return mode === 'on' || (mode === 'auto' && !env.SSH_TTY && !env.SSH_CONNECTION && !getEffectiveUi(state).reducedMotion);
}

/** Mouse and F6 share a transient cell focus, independent of the selected action row.
 * @param {import('./session.js').TuiSession} session
 */
export function createHoverController(session) {
  const { state } = session;
  let col = 0;
  let row = 0;
  let tab = '';
  let pointer = null;
  let keyboard = false;
  /** @type {string | null} */
  let id = null;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let expiry;

  function change(next) {
    if (id === next) return;
    id = next;
    session.screen.render({ reuseDerived: true, hoverOnly: true });
  }

  function inScope() {
    return !session.lifecycle.exited && !session.handoff.tuiSuspended && !session.screen.isSmallTerminal() &&
      !session.remoteRequested && !state.remoteControl?.enabled && !state.filtering && !getTopActiveModal(state);
  }

  const motion = createRenderCoalescer({
    intervalMs: 40,
    render() {
      if (!inScope() || tab !== getTabId(state.tab, state) || !canHover(session)) return clear(true);
      const target = resolveHoverTarget(session.screen.lastHitMap, col, row);
      clearTimeout(expiry);
      if (target) {
        expiry = setTimeout(() => clear(true), 5000);
        expiry.unref?.();
      }
      keyboard = false;
      pointer = target ? { col, row } : null;
      change(target?.id ?? null);
    },
  });

  function clear(repaint = false) {
    motion.cancel();
    clearTimeout(expiry);
    keyboard = false;
    if (repaint) change(null);
    else id = null;
  }

  function move(x, y) {
    if (!canHover(session) || !inScope()) return;
    col = x;
    row = y;
    tab = getTabId(state.tab, state);
    motion.request();
  }

  function focusNext(backward = false) {
    const targets = session.screen.lastHitMap.hoverTargets;
    if (!inScope() || !targets?.length) return false;
    const index = targets.findIndex(target => target.id === id);
    clearTimeout(expiry);
    motion.cancel();
    keyboard = true;
    tab = getTabId(state.tab, state);
    const next = backward ? (index < 0 ? -1 : index - 1) : index + 1;
    change(targets[(next + targets.length) % targets.length].id);
    return true;
  }

  function beforeFrame() {
    if ((id || motion.isPending()) && (!inScope() || tab !== getTabId(state.tab, state) || (!keyboard && !canHover(session)))) clear();
    return { hoverId: id, pointer: id && !keyboard ? pointer : null };
  }

  function afterFrame(map) {
    if (!id) return;
    const valid = keyboard ? map.hoverTargets?.some(target => target.id === id) : resolveHoverTarget(map, pointer.col, pointer.row)?.id === id;
    if (!valid) clear();
  }

  return { clear, move, focusNext, beforeFrame, afterFrame };
}
