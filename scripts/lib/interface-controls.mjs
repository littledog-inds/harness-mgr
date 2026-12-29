import fs from 'node:fs';
import { getConfigPath, DEFAULT_CONFIG } from '../../src/config.js';
import { stripAnsi } from '../../src/ansi.js';
import { ALL_TABS, getListForTab } from '../../src/tui.js';
import { getActiveDiscoverSubCategory } from '../../src/tui/state.js';
import { describeHoverTarget } from '../../src/tui/hover.js';
import { getAboutLinks } from '../../src/tui/about.js';
import { getActionMenuEntries } from '../../src/tui/action-menu-model.js';
import { getVisibleSettingsRows } from '../../src/tui/settings/rows.js';
import { getVisibleCompareItems } from '../../src/tui/compare-modal.js';
import { buildNoticesSelectableItems } from '../../src/tui/notices-modal.js';
import { SKILL_DRIFT_OPTIONS } from '../../src/tui/skill-drift.js';
import { PATH_SHADOW_OPTIONS } from '../../src/tui/path-shadow.js';
import { getLogModalViewportHeight, getEffectiveLogLines } from '../../src/tui/modals.js';
import { buildCommandPaletteItems, filterPaletteItems } from '../../src/tui/palette.js';
import { encodeMouseSgr } from '../../src/remote/protocol.js';
import { controls, keyPlan, keyScopes } from './interface-ledger.mjs';

// Preserve callbacks on modal models. Reset view state between independent inputs;
// mutation journeys run separately and assert the actual files on disk.
function snapshot(s) {
  const base = { ...s };
  const fields = ['selected','selectedKey','tabFilter','tabSort','tabFilterScroll','config',
    'actionMenu','settingsModal','themeModal','noticesModal','paletteModal','advisorModal','confirm',
    'bugReportModal','picker','helpBounds','aboutModal','diffModal','textModal','modal','welcomeModal',
    'detailPopup','compareModal','backupModal','skillDriftModal','pathShadowModal'];
  return () => {
    for (const k of Object.keys(s)) if (!Object.hasOwn(base, k)) delete s[k];
    Object.assign(s, base);
    for (const k of fields) {
      if (base[k] && typeof base[k] === 'object') s[k] = Array.isArray(base[k]) ? [...base[k]] : { ...base[k] };
    }
    if (s.actionMenu) s.actionMenu.actions = base.actionMenu.actions.map(a => ({ ...a }));
    if (s.advisorModal) s.advisorModal.decisions = { ...base.advisorModal.decisions };
    if (s.batchSelected) s.batchSelected = new Set(base.batchSelected);
  };
}

const views = { settings:'settings', advisor:'advisor', 'inspect-details':'detailPopup', welcome:'welcome',
  about:'about', theme:'theme', processes:'processes', notices:'notices', backups:'backup', compare:'compare', help:'help' };
const changes = { ecoGroupBtn:'ecosystemGroupedMcp', ecoHideBtn:'ecosystemHideUnconfigured',
  ecoPivotBtn:'ecosystemHarnessPivot', discoverHideBtn:'discoverHideInstalled', discoverLimitBtn:'discoverLimit' };
const chipModal = { ram:'processes', theme:'theme' };
function clickContract(ui, kind, hit) {
  const { state: s, tab, modal, fixture } = ui;
  const { idx, id, tabId } = hit;
  if (changes[kind]) {
    const field = changes[kind];
    const before = s[field];
    return () => s[field] !== before;
  }
  switch (kind) {
    case 'rows': return () => s.selected[s.tab] === idx && !modal();
    case 'tabs': return () => tab() === tabId;
    case 'topChips':
      if (chipModal[id]) return () => modal() === chipModal[id];
      if (id === 'doctor') return () => tab() === 'doctor';
      return () => tab() === 'installed' && s.tabFilter.installed === (id === 'installed' ? 'all' : id);
    case 'prefsBtn': return () => modal() === 'settings';
    case 'helpBtn': return () => modal() === 'help';
    case 'advisorReviewBtn': return () => modal() === 'advisor';
    case 'selfUpdateBtn': case 'discoverFeedsBtn': return () => modal() === 'confirm';
    case 'filterPills': return () => s.tabFilter[tabId] === hit.filterId;
    case 'filterPillArrows': return () => s.tabFilterScroll?.[tabId]?.offset === hit.targetOffset;
    case 'discoverFeedPills': return () => s.discoverFeedFilter === hit.feedId;
    case 'discoverFeedPillArrows': return () => s.discoverFeedScroll?.offset === hit.targetOffset;
    case 'skillCategoryArrows': case 'subCategoryArrows': return () => s.subCategoryScroll?.offset === hit.targetOffset;
    case 'skillCategoryPills': case 'subCategoryPills': return () => getActiveDiscoverSubCategory(s) === hit.categoryId;
    case 'sortPill': {
      const before = s.tabSort[tabId];
      return () => s.tabSort[tabId] !== before;
    }
    case 'settingsCategories': return () => s.settingsModal?.categoryIdx === idx && s.settingsModal.focusPane === 'items';
    case 'bugReportEditBtn': return () => s.bugReportModal?.editingDescription;
    case 'aboutLinkHits': {
      fixture.link = null;
      const url = getAboutLinks(s.aboutModal.info).find(link => link.id === id)?.url;
      return () => Boolean(url) && fixture.link === url;
    }
    case 'noticesItems': return () => s.noticesModal?.selectedIndex === idx;
    case 'settingsConfirmBtns': {
      const config = () => fs.readFileSync(getConfigPath(), 'utf8');
      const before = config();
      return () => s.settingsModal?.mode === 'main' && (hit.side === 'no'
        ? config() === before
        : !s.loading && JSON.parse(before).hover === 'on' && JSON.parse(config()).hover === DEFAULT_CONFIG.hover);
    }
    case 'confirmBtns': {
      // Test dispatch without authorizing an install. Doctor apply has its own disk oracle.
      let applied = false;
      s.confirm.onConfirm = () => { applied = true; ui.render(); };
      return () => applied === (hit.side === 'yes') && !s.confirm;
    }
    case 'modalItems': return itemContract(ui, idx);
    default: throw new Error('Missing click contract: ' + kind);
  }
}

function itemContract(ui, idx) {
  const { state: s, modal, tab } = ui;
  switch (modal()) {
    case 'actionMenu': {
      const entry = getActionMenuEntries(s.actionMenu)[idx];
      if (entry?.isMoreOptions) return () => s.actionMenu?.view === 'more';
      let activated = false;
      entry.run = () => { activated = true; ui.render(); };
      return () => activated && !s.actionMenu;
    }
    case 'palette': {
      const [kind, name] = buildCommandPaletteItems(s, {})[idx].id.split(':');
      if (kind === 'nav') return () => !s.paletteModal && tab() === name.split('-')[0];
      if (kind === 'view' && views[name]) return () => modal() === views[name];
      return null;
    }
    case 'confirm': {
      const toggle = s.confirm.toggles[idx];
      s.confirm.toggles = s.confirm.toggles.map(t => ({ ...t }));
      return () => s.confirm.toggles[idx].checked !== toggle.checked;
    }
    case 'theme': case 'settings': case 'picker': {
      const model = s.themeModal ?? s.settingsModal ?? s.picker;
      // A second click commits. Here each row must be selectable.
      model.selected = idx ? 0 : 1;
      return () => model.selected === idx;
    }
    case 'backup': return () => s.backupModal.selectedSnap === idx || s.backupModal.view === 'files';
    default: return null;
  }
}

async function pointer(ui, target) {
  const { hit, kind, element } = target;
  const { map, send, check, until, frame } = ui;
  const row = hit.row ?? hit.rowStart;
  const col = Math.floor((hit.startCol + hit.endCol) / 2);
  const hover = kind === 'hoverTargets';
  const contract = hover ? null : clickContract(ui, kind, hit);
  if (!hover && !contract) return ui.exclude(element, 'Host command or destructive modal option');
  await check(element, async () => {
    if (!(row >= 1 && row <= process.stdout.rows && hit.startCol >= 1 && hit.endCol <= process.stdout.columns &&
        hit.startCol <= hit.endCol && (hit.rowEnd ?? row) <= process.stdout.rows)) return false;
    const previous = map();
    if (hover) {
      const detail = describeHoverTarget(hit, ui.state);
      await send('\x1b[<35;' + col + ';' + row + 'M');
      return until(() => map().hoverId === hit.id && stripAnsi(frame()).split('\n').at(-1).includes(detail.slice(0, 12)), 450);
    }
    if (kind === 'settingsConfirmBtns' && hit.side === 'yes') ui.beginWork();
    await send(encodeMouseSgr('click', col, row));
    return until(() => map() !== previous && contract(), kind === 'settingsConfirmBtns' ? 10000 : 650);
  });
}

const opens = { '?':'help', P:'settings', ',':'settings', W:'advisor', ':':'palette', 'Ctrl+K':'palette',
  'Ctrl+P':'palette', N:'notices', '!':'bugReport', 'Ctrl+B':'bugReport', I:'detailPopup', space:'detailPopup',
  M:'processes', t:'theme', enter:'actionMenu' };
const movement = { j:1, down:1, k:-1, up:-1, home:-Infinity, end:Infinity, pageup:-8, pagedown:8 };

// A clamped or unavailable movement can legitimately leave the screen untouched.
export function modalMovement({ state: s, modal, map }, k) {
  const top = modal();
  const hits = map();
  const step = movement[k];
  const page = k.startsWith('page');
  function at(model, field, max, size = 1, start = model[field] || 0) {
    const next = Math.max(0, Math.min(max || 0, start + (page ? Math.sign(step) * size : step)));
    return () => modal() === top && (model[field] ?? 0) === next;
  }
  const list = (model, count, size, field = 'selected') => at(model, field, count - 1, size);
  switch (top) {
    case 'help': return at(s, 'helpScroll', hits.helpMaxScroll, 6);
    case 'about': return at(s.aboutModal, 'scroll', hits.aboutMaxScroll, 6);
    case 'text': return at(s.textModal, 'scrollOffset', hits.textModalMaxScroll, 8);
    case 'diff': return at(s.diffModal, 'scrollOffset', hits.diffModalMaxScroll, 10);
    case 'detailPopup': return at(s.detailPopup, 'scroll', hits.detailPopupMaxScroll, 6);
    case 'advisor': return at(s.advisorModal, 'scroll', hits.advisorMaxScroll, 6);
    case 'processes': return at(s, 'psScroll', hits.psMaxScroll, 5);
    case 'confirm':
      if (!hits.confirmMaxScroll && Math.abs(step) === 1) {
        return () => modal() === top && s.confirm.selected === Number(step > 0);
      }
      return at(s.confirm, 'scrollOffset', hits.confirmMaxScroll, 5);
    case 'actionMenu': return list(s.actionMenu, getActionMenuEntries(s.actionMenu).length, 6);
    case 'picker': return list(s.picker, s.picker.copies.length, 4);
    case 'theme': return list(s.themeModal, s.themeModal.themes.length, 6);
    case 'settings': return list(s.settingsModal, getVisibleSettingsRows(s.settingsModal).length, 5);
    case 'palette': return list(s.paletteModal, filterPaletteItems(buildCommandPaletteItems(s, {}), s.paletteModal.query).length, 6);
    case 'backup': return list(s.backupModal, s.backupModal.snapshots.length, 6, 'selectedSnap');
    case 'compare': return list(s.compareModal, getVisibleCompareItems(s.compareModal).length, 10, 'selectedIdx');
    case 'notices': {
      const count = buildNoticesSelectableItems(s.noticesModal, s.noticeHistory).length;
      return count ? list(s.noticesModal, count, 6, 'selectedIndex') : at(s.noticesModal, 'scrollOffset', hits.noticesMaxScroll, 6);
    }
    case 'bugReport': {
      const inbox = s.bugReportModal.errorInbox;
      return inbox ? list(inbox, inbox.entries.length, inbox.pageSize || 5)
        : at(s.bugReportModal, 'scrollOffset', hits.bugReportMaxScroll, 8);
    }
    case 'skillDrift': return page ? at(s.skillDriftModal, 'scroll', hits.skillDriftMaxScroll, 3)
      : list(s.skillDriftModal, SKILL_DRIFT_OPTIONS.length);
    case 'pathShadow': return page ? at(s.pathShadowModal, 'scroll', hits.pathShadowMaxScroll, 3)
      : list(s.pathShadowModal, PATH_SHADOW_OPTIONS.length);
    case 'welcome': {
      const w = s.welcomeModal;
      if (w.mode !== 'whats-new' && Math.abs(step) === 1 && (step > 0 ? (w.selectedRow || 0) < 2 : !w.scroll)) {
        return list(w, 3, 1, 'selectedRow');
      }
      return at(w, 'scroll', hits.welcomeMaxScroll, 4);
    }
    case 'modal': {
      const height = getLogModalViewportHeight(s.modal, Math.max(10, process.stdout.rows - 3));
      const max = Math.max(0, getEffectiveLogLines(s.modal).length - height);
      return at(s.modal, 'scrollOffset', max, Math.max(4, Math.floor(height / 2)),
        s.modal.follow === false ? s.modal.scrollOffset : max);
    }
    default: throw new Error('Missing navigation contract');
  }
}

function keyContract(ui, k) {
  const { state: s, modal, tab, map } = ui;
  const top = modal();
  if (top) {
    if (k === 'q') return () => modal() !== top;
    const dismiss = { help: ['?', 'enter'], theme: ['t'], notices: ['N'], detailPopup: ['space', 'I'], text: ['enter'], processes: ['M'], about: ['enter'] };
    if (dismiss[top]?.includes(k)) return () => modal() !== top;
    if (top === 'palette' && k === 'enter') return itemContract(ui, s.paletteModal.selected);
    if (top === 'about' && k === 'tab') return () => Boolean(s.aboutModal?.focusedLink);
    if (top === 'confirm' && ['left','right','tab','h','l'].includes(k)) {
      const next = k === 'tab' ? 1 - s.confirm.selected : Number(k === 'right' || k === 'l');
      return () => s.confirm?.selected === next;
    }
    if (top === 'diff' && k === 'f') {
      const before = s.diffModal.changesOnly;
      return () => s.diffModal.changesOnly !== before;
    }
    if (top === 'help' && k === 'a') return () => modal() === 'about';
    if (top === 'bugReport' && k === 'e') return () => s.bugReportModal.editingDescription;
    if (top === 'settings' && k === 'R') return () => s.settingsModal.mode === 'confirm-reset';
    if (top === 'settings' && k === '/') return () => s.settingsModal.searchMode;
    if (top === 'diff' && k === 's') {
      const initial = s.diffModal.mode;
      return () => s.diffModal.mode !== initial;
    }
    if (top === 'advisor' && ['a','k','s','d','enter','right'].includes(k)) {
      const id = s.advisorModal.items[0]?.id;
      return () => s.advisorModal?.decisions[id] === ({ a:'accepted', enter:'accepted', k:'kept', s:'skipped', right:'skipped', d:'dismissed' })[k];
    }
    if (top === 'actionMenu' && (/^[1-9]$/.test(k) || ['enter','space'].includes(k))) {
      const idx = Number(k) ? Number(k) - 1 : s.actionMenu.selected;
      if (getActionMenuEntries(s.actionMenu)[idx]) {
        if (Number(k) && map().modalItems.length && !map().modalItems.some(h => h.idx === idx)) {
          return () => s.actionMenu?.selected === idx;
        }
        return itemContract(ui, idx);
      }
    }
    if (top === 'confirm' && k === 'n') return () => !s.confirm;
    if (top === 'text' && k === 'c') return () => ui.fixture.clipboard.length > 0;
    if (k in movement) return modalMovement(ui, k);
    return null;
  }
  const slot = s.tab;
  const current = getListForTab(s, slot)[s.selected[slot]];
  if (!current && ['I','space','enter'].includes(k)) return null;
  if (k === 'o' && current?.homepage && ['installed','discover'].includes(tab())) {
    ui.fixture.link = null;
    return () => ui.fixture.link === current.homepage;
  }
  if (k === 'g' && tab() !== 'doctor' || k === 'e' && tab() === 'ecosystem') {
    const before = s.tabFilter[tab()];
    return () => s.tabFilter[tab()] !== before;
  }
  if (k === 'f' && tab() === 'discover') {
    const before = s.discoverFeedFilter;
    return () => s.discoverFeedFilter !== before;
  }
  if (k in opens && !(k === 'space' && tab() === 'doctor')) return () => modal() === opens[k];
  if (k in movement) {
    const end = getListForTab(s, slot).length - 1;
    const target = Math.max(0, Math.min(end, s.selected[slot] + movement[k]));
    return () => s.selected[slot] === target;
  }
  if (/^[1-4]$/.test(k)) return () => s.tab === Number(k) - 1;
  if (['tab','right','left'].includes(k)) return () => s.tab === (slot + (k === 'left' ? 3 : 1)) % ALL_TABS.length;
  if (k === '/') return () => s.filtering;
  if (k === 'f6') return () => map().hoverId === map().hoverTargets?.[0]?.id;
  if (k === 's') return clickContract(ui, 'sortPill', { tabId: tab() });
  if (k === ']' || k === '[') {
    const next = Math.max(0, Math.min(map().inspectorMaxScroll, s.inspectorScroll + (k === ']' ? 2 : -2)));
    return () => s.inspectorScroll === next;
  }
  if (tab() === 'discover') {
    if (k === 'F' || k === 'i') return () => modal() === 'confirm';
    if (k === 'H' || k === 'L') return clickContract(ui, k === 'H' ? 'discoverHideBtn' : 'discoverLimitBtn', {});
  }
  if (tab() === 'ecosystem' && ['G','H','b'].includes(k)) return clickContract(ui, { G:'ecoGroupBtn', H:'ecoHideBtn', b:'ecoPivotBtn' }[k], {});
  return null;
}

export async function exercise(ui, hits) {
  const { state, key, check, modal, tab, render, exclude, until, id } = ui;
  const reset = snapshot(state);
  const scope = id === 'error-inbox' ? 'bugReport/errors' : modal() ?? tab();
  const scopes = keyScopes();
  const keys = keyPlan(scope, scopes);
  for (const k of keys) ui.expected.add('key-' + k);
  for (const [name, fields] of scopes) {
    if (name.startsWith(scope + '/') && !(name === 'settings/values' && scope === 'settings') ||
        scope === 'discover' && name === 'filter') {
      for (const k of fields) exclude(name + '/key-' + k, 'Separate input mode: ' + name);
    }
  }
  for (const hit of hits) {
    reset();
    render();
    await pointer(ui, hit);
  }
  for (const k of keys) {
    reset();
    const name = 'key-' + k;
    render();
    const contract = keyContract(ui, k);
    if (!contract) {
      exclude(name, ['Ctrl+C','Ctrl+Z'].includes(k) ? 'Process signal' : 'Needs a different item, subview or external service');
      continue;
    }
    await check(name, async () => {
      await key(k);
      return until(contract, 750);
    });
  }
  reset();
  render();
  if (id === 'settings') {
    // Cancellation must preserve the original file before we allow a reset.
    for (const side of ['no', 'yes']) {
      await key('R');
      const element = 'settingsConfirmBtns-0-' + side;
      const target = controls(ui.map()).find(h => h.element === element);
      if (target) await pointer(ui, target);
      else await check(element, () => false);
      if (state.settingsModal?.mode === 'confirm-reset') await key('escape');
    }
  }
}
