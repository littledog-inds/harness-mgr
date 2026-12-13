// TUI keypress controller: Recorded Errors tab of the bug-report modal (#675).
import { isUpKey, isDownKey } from '../input.js';

/**
 * @param {Record<string, any>} ctx Keypress context ({ state, runtime, services, core, actions, actionMenu }).
 * @param {string} str
 * @param {any} key
 * @returns {Promise<boolean>} true when the key was consumed.
 */
export async function handleErrorInboxKeypress(ctx, str, key) {
  const { state, core, actions } = ctx;
  const { render } = core;
  const bm = state.bugReportModal;
  const inbox = bm?.errorInbox;
  if (!inbox) {
    bm.view = 'report';
    render();
    return true;
  }
  const count = Array.isArray(inbox.entries) ? inbox.entries.length : 0;
  if (key?.name === 'escape' || str === 'q') {
    if (inbox.confirmUpload) {
      inbox.confirmUpload = false;
      inbox.statusMessage = '';
      render();
      return true;
    }
    if (typeof actions.closeBugReportModal === 'function') actions.closeBugReportModal();
    else {
      state.bugReportModal = null;
      render();
    }
    return true;
  }
  if (inbox.busy) return true;
  if (key?.name === 'tab' || str === '\t') {
    inbox.confirmUpload = false;
    bm.view = 'report';
    render();
    return true;
  }
  if (str === 'U') {
    const unfiled = inbox.entries.filter((e) => e.state === 'new').length;
    if (unfiled === 0) {
      inbox.statusKind = 'info';
      inbox.statusMessage = 'No new errors to upload.';
      render();
      return true;
    }
    if (!inbox.confirmUpload) {
      inbox.confirmUpload = true;
      inbox.statusKind = 'warn';
      inbox.statusMessage = `Press U again to file ${unfiled} GitHub issue(s) (redacted preview above). Esc cancels.`;
      render();
      return true;
    }
    inbox.confirmUpload = false;
    await actions.uploadRecordedErrors?.(bm);
    return true;
  }
  // Any other key cancels a pending upload confirmation.
  if (inbox.confirmUpload) {
    inbox.confirmUpload = false;
    inbox.statusMessage = '';
  }
  if (str === 'r' || str === 'R') {
    await actions.refreshRecordedErrors?.(bm);
    return true;
  }
  if (str === 'x' || str === 'X') {
    actions.dismissRecordedError?.(bm);
    return true;
  }
  if (isUpKey(key) || str === 'k') {
    inbox.selected = Math.max(0, (inbox.selected || 0) - 1);
    render();
    return true;
  }
  if (isDownKey(key) || str === 'j') {
    inbox.selected = Math.min(Math.max(0, count - 1), (inbox.selected || 0) + 1);
    render();
    return true;
  }
  // PageUp/PageDown move by the visible page the renderer last measured (#813).
  if (key?.name === 'pageup' || key?.name === 'pagedown') {
    const page = Math.max(1, Math.floor(Number(inbox.pageSize) || 0) || 5);
    const delta = key.name === 'pageup' ? -page : page;
    inbox.selected = Math.max(0, Math.min(Math.max(0, count - 1), (Number(inbox.selected) || 0) + delta));
    render();
    return true;
  }
  if (key?.name === 'home') {
    inbox.selected = 0;
    render();
    return true;
  }
  if (key?.name === 'end') {
    inbox.selected = Math.max(0, count - 1);
    render();
    return true;
  }
  render();
  return true;
}
