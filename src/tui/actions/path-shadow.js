// TUI action controller: PATH-shadow modal (#519)

import { planHmShadowedFix } from '../../doctor-fixers.js';
import { FIX_PATH_COMMAND } from '../../doctor/path-check.js';
import { getListForTab } from '../lists.js';
import { getCanonicalTabIndex, itemKey } from '../state.js';

/**
 * @param {{ state: any, runtime: any, services: any, core: any, actions: Record<string, any> }} ctx Shared TUI context; `actions` is the late-bound aggregate of every action controller.
 */
export function createPathShadowActions(ctx) {
  const { state, runtime, services, core, actions } = ctx;
  const { setNotice, render, copyTextToClipboard } = core;

  function openPathShadowModal(found) {
    state.pathShadowModal = { found, selected: 0, scroll: 0 };
    render();
  }

  /** The verified commands that remove every copy except the recommended keeper. */
  async function copyCleanupCommand(found) {
    let text = FIX_PATH_COMMAND;
    try {
      const plan = await planHmShadowedFix(found.item);
      const removed = new Set((plan.status === 'planned' ? plan.removed : []).map((r) => r.execPath));
      const commands = (found.cleanupCommands || [])
        .filter((cmd) => cmd.command && cmd.commandKind !== 'posix-path-prepend' && removed.has(cmd.path))
        .map((cmd) => cmd.command);
      if (commands.length > 0) text = [...new Set(commands)].join('\n');
    } catch {
      // Fall back to static FIX_PATH_COMMAND when planning fails.
    }
    if (runtime.exited) return;
    copyTextToClipboard(text, {
      onResult: (ok) => setNotice(ok ? 'ok' : 'warn', ok ? 'Copied cleanup command' : `Clipboard unavailable. Run: ${FIX_PATH_COMMAND}`),
    });
  }

  function openDoctorOnShadow(found) {
    const allDoctorItems = () =>
      getListForTab({ ...state, filter: '', filtering: false, tabFilter: { ...state.tabFilter, doctor: 'all' } }, 'doctor');
    let list = allDoctorItems();
    let idx = list.findIndex((it) => it?.kind === 'hm-shadowed');
    if (idx < 0) {
      // The full Doctor scan has not landed yet: add this finding to the rows shown now; the scan replaces them.
      const diag = state.doctorDiagnostics || {};
      state.doctorDiagnostics = { ...diag, items: [found.item, ...list], pendingFsScan: diag.pendingFsScan ?? true };
      list = allDoctorItems();
      idx = list.findIndex((it) => it?.kind === 'hm-shadowed');
    }
    state.filter = '';
    actions.switchToTab('doctor', 'all');
    if (idx >= 0) {
      const slot = getCanonicalTabIndex('doctor');
      state.selected[slot] = idx;
      state.selectedKey[slot] = itemKey('doctor', list[idx]);
    }
    render();
  }

  async function runPathShadowOption(id) {
    const pm = state.pathShadowModal;
    if (!pm) return;
    const { found } = pm;
    if (id === 'copy') {
      await copyCleanupCommand(found); // modal stays open; the clipboard runner coalesces repeat presses
      return;
    }
    state.pathShadowModal = null;
    if (id === 'cleanup') {
      await actions.openHmShadowedPicker(found.item);
      return;
    }
    if (id === 'doctor') {
      openDoctorOnShadow(found);
      return;
    }
    if (id === 'silence') {
      const res = await services.silenceHmPathCheck(found.fingerprint, { configDir: core.env?.HM_CONFIG_DIR });
      setNotice(res?.ok ? 'ok' : 'warn', res?.ok ? 'PATH reminder silenced for this install set' : `Could not save: ${res?.error || 'unknown error'}`);
    }
    render();
  }

  return { openPathShadowModal, runPathShadowOption };
}
