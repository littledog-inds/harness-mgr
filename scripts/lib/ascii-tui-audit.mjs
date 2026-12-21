// Walk every TUI screen of an `--ascii --no-color` remote session (#510).
// Read-only: it opens views and closes them again; it never confirms an action.

// Allow up to 3 seconds of extra settling at the smoke runner's default 120 ms interval.
const SETTLE_RETRIES = 25;

const TAB_STEPS = Object.freeze([
  Object.freeze({ label: 'installed-simple', keys: ['1'] }),
  Object.freeze({ label: 'installed-full', keys: ['V'] }),
  Object.freeze({ label: 'discover', keys: ['2'] }),
  Object.freeze({ label: 'discover-accordion', keys: [']'] }),
  Object.freeze({ label: 'doctor', keys: ['3'] }),
  Object.freeze({ label: 'ecosystem', keys: ['4'] }),
]);

const MODAL_STEPS = Object.freeze(
  [
    { label: 'detail-popup', modal: 'detailPopup', keys: ['Space'] },
    { label: 'help', modal: 'help', keys: ['?'] },
    { label: 'preferences', modal: 'settings', keys: ['P'] },
    { label: 'theme', modal: 'theme', keys: ['t'] },
    { label: 'palette', modal: 'palette', keys: [':'] },
    { label: 'bug-report', modal: 'bugReport', keys: ['!'] },
    { label: 'action-menu', modal: 'actionMenu', keys: ['Enter'] },
    { label: 'about', modal: 'about', palette: 'About harness-mgr' },
    { label: 'welcome', modal: 'welcome', palette: 'Welcome', extraTabs: ['welcome-this-release', 'welcome-full-changelog'] },
    { label: 'notices', modal: 'notices', palette: 'Notices' },
    { label: 'backups', modal: 'backup', palette: 'Backups' },
    { label: 'processes', modal: 'processes', palette: 'Processes' },
  ].map(Object.freeze)
);

/**
 * @param {{
 *   call: (method: string, params?: object) => Promise<any>,
 *   findViolation: (text: string) => { codePointHex: string, row: number, lineText: string } | null,
 *   settle?: () => Promise<unknown>,
 * }} io
 * @returns {Promise<{ screens: number, failures: Array<{ label: string, detail: string, row?: number, lineText?: string }> }>}
 */
export async function auditAsciiScreens({ call, findViolation, settle = async () => {} }) {
  const failures = [];
  let screens = 0;
  const press = async (key) => {
    await call('key', { key });
    await settle();
  };
  // An idle session can still have an empty Installed list. Space is a no-op
  // there, and replaying Enter after the menu opens can select an action.
  const waitForSelection = async () => {
    for (let attempt = 0; attempt < 40; attempt++) {
      if (attempt) await settle();
      const state = await call('state', {});
      if (state?.activeTab === 'installed' && state.activeModal === null &&
          state.loading === false && state.busy === false && state.filtering === false &&
          state.listLength > 0 && state.selectedItem) return true;
    }
    return false;
  };
  const check = async (label, expectedModal = null) => {
    let shot = await call('screen', {});
    // The screen reports the last rendered modal, while state reports the live one.
    // Allow a slow render to catch up without replaying a key or accepting a wrong modal.
    for (let retry = 0; retry < SETTLE_RETRIES; retry++) {
      if (!expectedModal || shot?.activeModal === expectedModal) break;
      if ((await call('state', {}))?.activeModal !== expectedModal) break;
      await settle();
      shot = await call('screen', {});
    }
    if (typeof shot?.text !== 'string' || !shot.text.trim()) {
      failures.push({ label, detail: 'empty screen capture' });
      return;
    }
    if (expectedModal && shot.activeModal !== expectedModal) {
      failures.push({ label, detail: `expected modal ${expectedModal}, got ${shot.activeModal ?? 'none'}` });
      return;
    }
    screens += 1;
    const hit = findViolation(shot.text);
    if (hit) {
      failures.push({ label, detail: `non-ASCII U+${hit.codePointHex}`, row: hit.row, lineText: hit.lineText });
    }
  };

  for (const step of TAB_STEPS) {
    for (const key of step.keys) await press(key);
    await check(step.label);
  }
  await press('1');
  for (const step of MODAL_STEPS) {
    if ((step.modal === 'detailPopup' || step.modal === 'actionMenu') && !(await waitForSelection())) {
      failures.push({ label: step.label, detail: 'timed out waiting for an installed item' });
      break;
    }
    if (step.palette) {
      await press(':');
      await call('type', { text: step.palette });
      await settle();
      await press('Enter');
    } else {
      for (const key of step.keys) await press(key);
    }
    await check(step.label, step.modal);
    if (Array.isArray(step.extraTabs)) {
      for (const tabLabel of step.extraTabs) {
        await press('Tab');
        await check(tabLabel, step.modal);
      }
    }
    await press('Escape');
    // Some views need a second Escape (nested pane or search field).
    if ((await call('state', {}))?.activeModal) await press('Escape');
  }
  return { screens, failures };
}
