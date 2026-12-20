import { approvedInstall, cancelChangedInstall } from '../install-guard.js';
// TUI keypress controller: discover-tab

import { setNavigationStatus } from '../navigation-status.js';
import { c, theme } from '../../ansi.js';
import { getSubCategoriesForKind, getSubCategoryMeta } from '../../discover.js';
import { isUnvettedDiscoverItem } from '../../discover-subscriptions.js';
import { cycleDiscoverFeedFilter, openDiscoverFeedsModal } from '../discover-feeds.js';
import {
  TAB_FILTERS,
  batchKeyForItem,
  isBatchSelectableItem,
  isDiscoverBreakdownEnabled,
  getActiveDiscoverSubCategory,
  setActiveDiscoverSubCategory,
} from '../state.js';
import { getSelectedBatchItems, getListForTab } from '../lists.js';

// Tab: Discover (CLIs, TUIs, Desktop Apps, Utilities, MCP servers, Skills packs, LSPs)
/**
 * Discover tab keys.
 * @param {Record<string, any>} ctx Keypress context ({ state, runtime, services, core, actions, actionMenu }).
 * @param {string} str
 * @param {any} _key
 * @returns {Promise<boolean>} true when the key was consumed.
 */
export async function handleDiscoverTabKeypress(ctx, str, _key) {
  const { state, services, core, actions } = ctx;
  const { loadConfig, openExternalTarget, installDiscoverHarness } = services;
  const { setNotice, persistConfig, resetTabSelection, getActiveItem, applyConfigState, render, runInModal } = core;
  const { toggleBatchSelectCurrent, confirmBatchInstallDiscover, confirmInstallDiscoverItem } = actions;
  if (str === 'b' || str === '*') {
    toggleBatchSelectCurrent();
    return true;
  }
  if (str === 'B') {
    const visibleInstallable = getListForTab(state, 'discover').filter((it) =>
      isBatchSelectableItem('discover', it)
    );
    const capped = visibleInstallable.slice(0, 10);
    if (capped.length === 0) {
      setNotice('info', 'No installable Discover items visible to select');
      render();
      return true;
    }
    if (!(state.batchSelected instanceof Set)) state.batchSelected = new Set();
    const allSelected = capped.every((it) => state.batchSelected.has(batchKeyForItem('discover', it)));
    for (const it of capped) {
      const k = batchKeyForItem('discover', it);
      if (allSelected) state.batchSelected.delete(k);
      else state.batchSelected.add(k);
    }
    const totalCount = getSelectedBatchItems(state, 'discover').length;
    setNotice(
      'info',
      allSelected
        ? 'Cleared visible Discover selection'
        : `Selected ${capped.length} installable item(s)${visibleInstallable.length > 10 ? ' (capped at 10)' : ''} (${totalCount} total)`
    );
    render();
    return true;
  }
  if (str === 'c' || str === 'C') {
    const activeFilter = state.tabFilter?.discover || 'all';
    const subCats = isDiscoverBreakdownEnabled(state) ? getSubCategoriesForKind(activeFilter) : [];
    if (subCats.length > 0) {
      const order = ['all', ...subCats.map((sc) => sc.slug)];
      const curSlug = getActiveDiscoverSubCategory(state, activeFilter);
      const curIdx = Math.max(0, order.indexOf(curSlug || 'all'));
      const nextIdx = (curIdx + (str === 'C' ? order.length - 1 : 1)) % order.length;
      const nextSlug = setActiveDiscoverSubCategory(state, order[nextIdx], activeFilter);
      resetTabSelection('discover');
      state.inspectorScroll = 0;
      const lbl = nextSlug === 'all' ? 'All' : getSubCategoryMeta(activeFilter, nextSlug)?.label || nextSlug;
      const typeLbl =
        activeFilter === 'skill'
          ? 'Skill'
          : (TAB_FILTERS.discover.find((f) => f.id === activeFilter)?.label || activeFilter);
      setNavigationStatus(state, `${typeLbl} category: ${lbl}`);
      render();
      return true;
    }
  }
  if (str === 'f') {
    cycleDiscoverFeedFilter(state, resetTabSelection);
    render();
    return true;
  }
  if (str === 'F') {
    openDiscoverFeedsModal(ctx);
    return true;
  }
  if (str === 'H') {
    state.discoverHideInstalled = !state.discoverHideInstalled;
    resetTabSelection('discover');
    state.inspectorScroll = 0;
    setNavigationStatus(state, state.discoverHideInstalled ? 'Showing available items only' : 'Showing all Discover items');
    render();
    return true;
  }
  if (str === 'L') {
    const steps = [10, 20, 0];
    const curIdx = steps.indexOf(state.discoverLimit);
    const nextLimit = steps[(curIdx + 1) % steps.length];
    const res = persistConfig({ discoverLimitPerCategory: nextLimit });
    if (res?.ok) {
      state.discoverLimit = nextLimit;
      resetTabSelection('discover');
      applyConfigState(res.config || loadConfig());
      setNavigationStatus(state,
        state.discoverLimit > 0 ? `Discover cap: top ${state.discoverLimit} per category` : 'Discover cap: showing all items');
    }
    render();
    return true;
  }
  const item = getActiveItem('discover');
  // #614: uninstall the highlighted MCP server, skill pack, utility or LSP (confirmation + backup).
  if (str === 'X' && item && typeof actions.confirmUninstallItem === 'function') {
    await actions.confirmUninstallItem(item);
    return true;
  }
  if (str === 'o' && item?.homepage) {
    if (openExternalTarget(item.homepage) !== false) {
      setNotice('info', `Opened ${item.homepage}`);
    }
    render();
    return true;
  }
  if (str === 'i') {
    const batchTargets = getSelectedBatchItems(state, 'discover');
    if (batchTargets.length > 0) {
      confirmBatchInstallDiscover(batchTargets);
      return true;
    }
    if (!item) return true;
    if (isUnvettedDiscoverItem(item)) {
      setNotice('warn', `${item.name} is an unvetted feed item — use [Space] to inspect or [o] to open repo.`);
      render();
      return true;
    }
    if (typeof confirmInstallDiscoverItem === 'function') {
      confirmInstallDiscoverItem(item);
      return true;
    }
    if (!item.defaultInstall?.cmd) {
      if (item.homepage) {
        if (openExternalTarget(item.homepage) !== false) {
          setNotice('info', `Opened download page for ${item.name} (${item.homepage})`);
        }
      } else {
        setNotice('warn', `${item.name} requires manual installation`);
      }
      render();
      return true;
    }
    state.confirm = {
      title: `Install ${item.name}`,
      lines: [
        `Item:    ${c.bold(theme.text(item.name))} (${item.vendor} · ${item.category})`,
        `Command: ${theme.accent2(item.defaultInstall.label)}`,
      ],
      onConfirm: async () => {
        if (cancelChangedInstall(state, [item], render)) return;
        const discoverKind = item.discoverKind || item.itemKind || 'harness';
        const versionTarget =
          discoverKind === 'utility'
            ? { kind: 'utility', id: item.id, name: item.name }
            : discoverKind === 'harness' || discoverKind === 'cli' || discoverKind === 'tui'
              ? { kind: 'harness', id: item.id, name: item.name }
              : null;
        await runInModal(
          `Installing ${item.name}`,
          (onLine, signal) => approvedInstall(state, item, render, installDiscoverHarness)(item, onLine, { signal }),
          {
            actionLabel: `Installing ${item.name}`,
            commandLabel: item.defaultInstall?.label || null,
            beforeVersion: versionTarget ? item.installedVersion || item.version || null : null,
            allowScriptsPrefix: item.defaultInstall?.cwd || item.packageDir || null,
            versionTarget,
          }
        );
      },
    };
    render();
    return true;
  }
  return false;
}
