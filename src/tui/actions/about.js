// TUI action controller: About modal (#482)

import {
  buildAboutInfo,
  describeUpdateStatus,
  describeWslStatus,
  formatAboutClipboardText,
  getAboutLinks,
} from '../about.js';
import { mergeSelfUpdate } from '../state.js';

/**
 * Open the About modal and run its quick actions.
 * @param {{ state: any, runtime: any, services: any, core: any, actions: Record<string, any> }} ctx Shared TUI context; `actions` is the late-bound aggregate of every action controller.
 */
export function createAboutActions(ctx) {
  const { state, runtime, services, core, actions } = ctx;
  const { setNotice, render, copyTextToClipboard } = core;
  // Outlives the modal, so closing and reopening About cannot start a second check.
  let checking = false;

  function openAboutModal() {
    state.filtering = false;
    state.showHelp = false;
    state.helpScroll = 0;
    state.settingsModal = null;
    state.paletteModal = null;
    state.detailPopup = null;
    const info = buildAboutInfo({
      ...services.getAboutPaths?.(),
      appVersion: state.appVersion,
      installMode: state.selfUpdate?.installMode,
      iconMode: state.iconInfo?.mode,
    });
    // The WSL list streams in after startup; read it live so the modal never disagrees with the header chip.
    Object.defineProperty(info, 'wsl', { enumerable: true, get: () => describeWslStatus(state.wslInfo) });
    state.aboutModal = { info, scroll: 0, checking, focusedLink: null, animTick: 0 };
    if (!state.selfUpdate?.installMode) {
      // self-update.js stays off the startup import path
      import('../../self-update.js')
        .then((m) => {
          info.installMode = m.detectInstallMode().mode;
        })
        .catch(() => {
          info.installMode = 'unknown';
        })
        .finally(() => {
          if (!runtime.exited && state.aboutModal?.info === info) render();
        });
    }
    render();
  }

  async function checkForUpdate(am) {
    if (state.selfUpdate?.updateAvailable) {
      state.aboutModal = null;
      actions.confirmSelfUpdate();
      return;
    }
    if (checking) return;
    checking = true;
    am.checking = true;
    render();
    let result;
    try {
      result = await services.checkSelfUpdate({ force: true });
    } catch (err) {
      result = { updateAvailable: false, latestVersion: null, error: err?.message || String(err) };
    }
    checking = false;
    if (state.aboutModal) state.aboutModal.checking = false;
    if (runtime.exited) return;
    state.selfUpdate = mergeSelfUpdate(state.selfUpdate, result);
    if (result?.updateAvailable) {
      let next = 'press Ctrl+U to update';
      if (state.aboutModal) {
        next = result.canSelfUpdate === false ? 'press u for upgrade instructions' : 'press u again to update';
      }
      setNotice('info', `hm ${describeUpdateStatus(result).text}: ${next}`);
    } else if (result?.latestVersion) setNotice('ok', `hm v${state.appVersion} is up to date.`);
    else setNotice('warn', `Update check failed: ${result?.error || 'no version found'}`);
    render();
  }

  /** @param {'copy' | 'update' | 'homepage' | 'whatsNew'} id */
  async function runAboutAction(id) {
    const am = state.aboutModal;
    if (!am) return;
    if (id === 'copy') {
      copyTextToClipboard(formatAboutClipboardText(am.info, state.selfUpdate), {
        onResult: (ok) => setNotice(ok ? 'ok' : 'warn', ok ? 'Copied version and system info' : 'Clipboard unavailable'),
      });
    } else if (id === 'update') {
      await checkForUpdate(am);
      return;
    } else if (id === 'homepage') {
      openAboutLink('docs');
      return;
    } else if (id === 'whatsNew') {
      state.aboutModal = null;
      actions.openWelcomeModal('manual');
      return;
    }
    render();
  }

  /**
   * Open one About link (`repo`, `docs`, `issues`, `org`) in the browser. Only a validated
   * `https:` URL reaches `openExternalTarget`.
   * @param {string} id
   */
  function openAboutLink(id) {
    const am = state.aboutModal;
    if (!am) return;
    const link = getAboutLinks(am.info).find((l) => l.id === id);
    if (!link) return;
    if (!link.url) {
      setNotice('warn', `Not opening ${link.label}: not an https:// link`);
    } else {
      const ok = services.openExternalTarget(link.url);
      setNotice(ok === false ? 'warn' : 'info', `${ok === false ? 'Could not open' : 'Opened'} ${link.url}`);
    }
    render();
  }

  return { openAboutModal, runAboutAction, openAboutLink };
}
