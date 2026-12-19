import { activeKey } from '../keybindings.js';
import { theme, icons, sanitizeText, visibleLength, truncateVisible } from '../ansi.js';
import { getSubscribedFeeds, listConfiguredFeeds, normalizeDiscoverConfig } from '../discover-feeds-config.js';
import { buildProposeCatalogUrl, formatUnvettedBadge, isUnvettedDiscoverItem } from '../discover-subscriptions.js';
import { isOfflineMode } from '../net.js';

export function initialDiscoverFilters(overrides) {
  return {
    discoverSubCategory:
      typeof overrides.discoverSubCategory === 'string'
        ? overrides.discoverSubCategory
        : typeof overrides.discoverSkillCategory === 'string' && overrides.tabFilter?.discover === 'skill'
          ? overrides.discoverSkillCategory
          : 'all',
    discoverSkillCategory:
      typeof overrides.discoverSkillCategory === 'string'
        ? overrides.discoverSkillCategory
        : typeof overrides.discoverSubCategory === 'string' && overrides.tabFilter?.discover === 'skill'
          ? overrides.discoverSubCategory
          : 'all',
    discoverFeedFilter: typeof overrides.discoverFeedFilter === 'string' ? overrides.discoverFeedFilter : 'all',
    discoverFeedSnapshots: overrides.discoverFeedSnapshots && typeof overrides.discoverFeedSnapshots === 'object' ? overrides.discoverFeedSnapshots : {},
    discoverFeedScroll: null,
    discoverFeedGen: 0,
    discoverFeedWipeMarker: /** @type {any} */ (undefined),
    _discoverFeedRefreshAc: /** @type {AbortController | null} */ (null),
    subCategoryScroll: null,
    skillCategoryScroll: null,
  };
}

/**
 * Return ordered feed filter pill definitions for the active Discover config (`All` + subscribed feeds).
 *
 * @param {Record<string, any> | null | undefined} state
 * @returns {Array<{ id: string, label: string, shortLabel: string }>}
 */
export function getDiscoverFeedFilterOptions(state) {
  const subs = getSubscribedFeeds(state?.config);
  return [
    { id: 'all', label: 'All', shortLabel: 'All' },
    ...subs.map((f) => ({ id: f.id, label: f.label, shortLabel: f.shortLabel || f.id })),
  ];
}

/**
 * Render the clickable Discover feed filter pill bar and `[F] feeds` toggle button.
 *
 * @param {Record<string, any>} state
 * @param {{
 *   innerW: number,
 *   row: number,
 *   startCol: number,
 *   isAscii: boolean,
 *   rightChipStr?: string,
 *   hitMap?: Record<string, any> | null,
 *   buildWindowedPillBar: Function,
 * }} opts
 * @returns {string}
 */
export function buildDiscoverFeedPillRow(state, opts) {
  const { innerW, row, startCol, isAscii, rightChipStr = '', hitMap = null, buildWindowedPillBar } = opts;
  const options = getDiscoverFeedFilterOptions(state);
  const rawActive = typeof state?.discoverFeedFilter === 'string' ? state.discoverFeedFilter.toLowerCase() : 'all';
  const activeId = options.some((o) => o.id === rawActive) ? rawActive : 'all';

  const feedsBtnStr = `${theme.keyCap(activeKey(state, 'discover', 'F'))} ${theme.accent('Feeds')}`;
  const feedsBtnW = visibleLength(feedsBtnStr);
  const rightChipW = rightChipStr ? visibleLength(rightChipStr) : 0;
  const rightTotalW = feedsBtnW + (rightChipW > 0 ? 1 + rightChipW : 0);
  const maxPillsW = Math.max(8, innerW - rightTotalW - 3);

  const prepared = options.map((opt) => {
    const lbl = sanitizeText(opt.shortLabel || opt.label || opt.id);
    const rendered = opt.id === activeId ? theme.tabActive(` ${lbl} `) : theme.chip(lbl, theme.subtle);
    return { id: opt.id, rendered, width: visibleLength(rendered) };
  });
  const activeIdx = Math.max(0, prepared.findIndex((p) => p.id === activeId));
  const scrollEntry = state?.discoverFeedScroll;
  const manualOffset =
    scrollEntry && typeof scrollEntry === 'object' && scrollEntry.anchorFilter === activeId ? scrollEntry.offset : null;
  const windowed = buildWindowedPillBar({
    items: prepared,
    activeIndex: activeIdx,
    manualOffset,
    maxWidth: maxPillsW,
    startCol,
    isAscii,
  });

  if (hitMap) {
    hitMap.discoverFeedPills = windowed.visibleItems.map((vp) => ({
      feedId: vp.item.id,
      row,
      startCol: vp.startCol,
      endCol: vp.endCol,
    }));
    hitMap.discoverFeedPillArrows = windowed.arrows.map((ar) => ({
      dir: ar.dir,
      row,
      startCol: ar.startCol,
      endCol: ar.endCol,
      targetOffset: ar.targetOffset,
      anchorFilter: activeId,
    }));
    const feedsStartCol = Math.max(startCol, startCol + innerW - 3 - rightTotalW);
    hitMap.discoverFeedsBtn = {
      row,
      startCol: feedsStartCol,
      endCol: Math.min(startCol + innerW - 3, feedsStartCol + feedsBtnW - 1),
    };
  }

  const leftText = ' ' + windowed.text;
  const rightBlock = rightChipStr ? `${feedsBtnStr} ${rightChipStr}` : feedsBtnStr;
  const gap = Math.max(1, innerW - visibleLength(leftText) - visibleLength(rightBlock) - 1);
  return truncateVisible(leftText, Math.max(4, innerW - visibleLength(rightBlock) - 2)) + ' '.repeat(gap) + rightBlock + ' ';
}

/**
 * Format compact feed trust & source signal badges for a Discover master-list row.
 *
 * @param {Record<string, any>} item
 * @param {{ maxBudget: number, isAscii?: boolean }} opts
 * @returns {{ styled: string, len: number }}
 */
export function formatDiscoverRowBadges(item, { maxBudget, isAscii = false }) {
  if (!item || maxBudget <= 4) return { styled: '', len: 0 };
  let styled = '';
  let len = 0;
  if (isUnvettedDiscoverItem(item)) {
    const fullBadge = ' ' + sanitizeText(item.unvettedBadge || formatUnvettedBadge(item.sourceFeedId || 'feed', { ascii: isAscii }));
    const shortBadge = ' [unvetted]';
    const picked = visibleLength(fullBadge) <= maxBudget ? fullBadge : visibleLength(shortBadge) <= maxBudget ? shortBadge : '';
    if (picked) {
      styled += theme.warn(picked);
      len += visibleLength(picked);
    }
  }
  const signals = Array.isArray(item.signalBadges) ? item.signalBadges : [];
  for (const sig of signals.slice(0, 2)) {
    const txt = ' ' + sanitizeText(sig);
    const w = visibleLength(txt);
    if (w <= 2 || len + w > maxBudget) break;
    styled += theme.info(txt);
    len += w;
  }
  return { styled, len };
}

/**
 * Append feed provenance, signal badges, and unvetted trust-boundary warnings to the Discover Inspector.
 *
 * @param {string[]} content
 * @param {Record<string, any>} item
 * @param {{ innerW: number, kvRow: Function, wrapText: Function, isAscii: boolean }} opts
 */
export function appendDiscoverFeedInspectorRows(content, item, { innerW, kvRow, wrapText, isAscii }) {
  const unvetted = isUnvettedDiscoverItem(item);
  if (unvetted) {
    const badge = sanitizeText(item.unvettedBadge || formatUnvettedBadge(item.sourceFeedId || 'feed', { ascii: isAscii }));
    for (const line of wrapText(`${icons.warn} ${badge} — inspect or propose to catalog`, Math.max(8, innerW - 2))) {
      content.push(' ' + theme.warn(line));
    }
  }
  if (Array.isArray(item?.feedIds) && item.feedIds.length > 0) {
    content.push(kvRow('Feeds', theme.info(sanitizeText(item.feedIds.join(', '))), innerW));
  }
  if (Array.isArray(item?.signalBadges) && item.signalBadges.length > 0) {
    content.push(kvRow('Signals', theme.accent2(sanitizeText(item.signalBadges.join(' '))), innerW));
  }
  if (unvetted) {
    content.push(kvRow('Trust', theme.warn('Unvetted (no install)'), innerW));
  }
}

/**
 * Build the safe action menu for an unvetted feed item (Inspect / Open Repo / Copy / Propose to Catalog).
 *
 * @param {Record<string, any>} item
 * @param {{
 *   openDetailPopup?: Function,
 *   openExternalTarget: Function,
 *   copyTextToClipboard: Function,
 *   setNotice: Function,
 *   render: Function,
 *   env?: Record<string, string | undefined>,
 * }} deps
 */
export function buildUnvettedDiscoverActionMenu(item, deps) {
  const { openDetailPopup, openExternalTarget, copyTextToClipboard, setNotice, render, env = process.env } = deps;
  const repoUrl = item?.repoUrl || item?.homepage || item?.url || '';
  const proposeUrl = item?.proposeUrl || buildProposeCatalogUrl(item, item?.sourceFeedId);
  const badge = sanitizeText(item?.unvettedBadge || formatUnvettedBadge(item?.sourceFeedId || 'feed'));
  const actions = [];

  if (typeof openDetailPopup === 'function') {
    actions.push({
      label: 'Inspect item details',
      hint: '[Space]',
      run: () => openDetailPopup(),
    });
  }
  if (repoUrl) {
    actions.push({
      label: 'Open repository in browser',
      hint: `[o] ${sanitizeText(repoUrl)}`,
      run: () => {
        if (isOfflineMode({ env })) {
          setNotice('warn', `Offline mode is active — copy URL instead: ${repoUrl}`);
        } else if (openExternalTarget(repoUrl) !== false) {
          setNotice('info', `Opened ${repoUrl}`);
        }
        render();
      },
    });
    actions.push({
      label: 'Copy repository URL',
      hint: sanitizeText(repoUrl),
      run: () => {
        copyTextToClipboard(repoUrl, {
          onResult: (ok) => {
            setNotice(ok ? 'ok' : 'warn', ok ? `Copied ${repoUrl}` : 'Clipboard unavailable');
          },
        });
      },
    });
  }
  actions.push({
    label: 'Propose to vetted catalog',
    hint: 'GitHub issue draft',
    run: () => {
      if (!isOfflineMode({ env }) && openExternalTarget(proposeUrl) !== false) {
        setNotice('info', `Opened catalog proposal for ${sanitizeText(item?.name || item?.id || 'item')}`);
        render();
        return;
      }
      copyTextToClipboard(proposeUrl, {
        onResult: (ok) => {
          setNotice(ok ? 'info' : 'warn', ok ? 'Copied catalog proposal URL to clipboard' : `Proposal URL: ${proposeUrl}`);
          render();
        },
      });
    },
  });

  return {
    title: sanitizeText(item?.name || item?.id || 'Feed Item'),
    subtitle: `${badge} · ${sanitizeText(item?.vendor || item?.category || 'feed')}`,
    actions,
  };
}

/**
 * Cycle the active Discover feed filter pill (`All` -> enabled feeds -> `All`).
 *
 * @param {Record<string, any>} state
 * @param {Function} resetTabSelection
 * @returns {{ id: string, label: string }}
 */
export function cycleDiscoverFeedFilter(state, resetTabSelection) {
  const options = getDiscoverFeedFilterOptions(state);
  const cur = typeof state?.discoverFeedFilter === 'string' ? state.discoverFeedFilter.toLowerCase() : 'all';
  const curIdx = Math.max(0, options.findIndex((o) => o.id === cur));
  const next = options[(curIdx + 1) % options.length] || options[0];
  state.discoverFeedFilter = next.id;
  state.discoverFeedScroll = null;
  resetTabSelection('discover');
  state.inspectorScroll = 0;
  state.statusMessage = next.id === 'all' ? 'Discover feed: All' : `Discover feed: ${next.label}`;
  return next;
}

/**
 * Handle a left-click inside Discover feed filter pills, scroll arrows, or `[F] Feeds` toggle button.
 *
 * @param {Record<string, any>} hitMap
 * @param {number} row
 * @param {number} col
 * @param {Record<string, any>} ctx
 * @returns {boolean}
 */
export function handleDiscoverFeedMouseClick(hitMap, row, col, ctx) {
  const { state, core } = ctx;
  const { resetTabSelection, render } = core;
  const btn = hitMap?.discoverFeedsBtn;
  if (btn && row === btn.row && col >= btn.startCol && col <= btn.endCol) {
    openDiscoverFeedsModal(ctx);
    return true;
  }
  const arrowHit = (hitMap?.discoverFeedPillArrows || []).find(
    (a) => row === a.row && col >= a.startCol && col <= a.endCol
  );
  if (arrowHit) {
    state.discoverFeedScroll = { offset: arrowHit.targetOffset, anchorFilter: arrowHit.anchorFilter };
    render();
    return true;
  }
  const pillHit = (hitMap?.discoverFeedPills || []).find(
    (p) => row === p.row && col >= p.startCol && col <= p.endCol
  );
  if (pillHit) {
    state.discoverFeedFilter = pillHit.feedId;
    state.discoverFeedScroll = null;
    resetTabSelection('discover');
    state.inspectorScroll = 0;
    const opt = getDiscoverFeedFilterOptions(state).find((o) => o.id === pillHit.feedId);
    state.statusMessage = pillHit.feedId === 'all' ? 'Discover feed: All' : `Discover feed: ${opt?.label || pillHit.feedId}`;
    render();
    return true;
  }
  return false;
}

async function applyFeedTogglePatch(ctx, patch, labelSummary) {
  const { state, services, core } = ctx;
  const { persistConfig, applyConfigState, rebuildDiscoverCatalog, setNotice, render, advisorAbortSignal } = core;
  const res = persistConfig(patch, { discover: state.config?.discover });
  if (!res?.ok) {
    render();
    return;
  }
  const nextCfg = res.config || services.loadConfig();
  applyConfigState(nextCfg);
  const subs = getSubscribedFeeds(nextCfg);
  if (state.discoverFeedFilter && state.discoverFeedFilter !== 'all' && !subs.some((f) => f.id === state.discoverFeedFilter)) {
    state.discoverFeedFilter = 'all';
    state.discoverFeedScroll = null;
  }
  if (typeof services.loadCachedSubscribedFeedSnapshots === 'function') {
    state.discoverFeedSnapshots = services.loadCachedSubscribedFeedSnapshots(nextCfg);
  }
  (rebuildDiscoverCatalog || ctx.settings?.rebuildDiscoverCatalog)?.();
  state.statusMessage = labelSummary;
  render();

  if (typeof services.refreshSubscribedFeeds === 'function' && !isOfflineMode({ env: ctx.env, configOffline: nextCfg?.offlineMode })) {
    const reqGen = (state.discoverFeedGen = (state.discoverFeedGen || 0) + 1);
    if (state._discoverFeedRefreshAc) {
      state._discoverFeedRefreshAc.abort();
    }
    const ac = new AbortController();
    state._discoverFeedRefreshAc = ac;
    const onExitAbort = () => ac.abort();
    if (advisorAbortSignal) {
      if (advisorAbortSignal.aborted) ac.abort();
      else advisorAbortSignal.addEventListener('abort', onExitAbort, { once: true });
    }
    try {
      const refRes = await services.refreshSubscribedFeeds(nextCfg, { signal: ac.signal });
      if (ctx.runtime?.exited || advisorAbortSignal?.aborted || ac.signal.aborted || (state.discoverFeedGen || 0) !== reqGen) {
        return;
      }
      if (refRes?.snapshots) {
        state.discoverFeedSnapshots = refRes.snapshots;
        (rebuildDiscoverCatalog || ctx.settings?.rebuildDiscoverCatalog)?.();
      }
      state.statusMessage = labelSummary;
      render();
    } catch (err) {
      if (!ctx.runtime?.exited && !ac.signal.aborted && (state.discoverFeedGen || 0) === reqGen) {
        setNotice('warn', `Saved feed subscriptions, refresh warning: ${err?.message || 'offline'}`);
        render();
      }
    } finally {
      if (advisorAbortSignal) advisorAbortSignal.removeEventListener('abort', onExitAbort);
      if (state._discoverFeedRefreshAc === ac) state._discoverFeedRefreshAc = null;
    }
  }
}

/**
 * Open the Discover feed subscription manager modal (`[F]`).
 *
 * @param {Record<string, any>} ctx
 */
export function openDiscoverFeedsModal(ctx) {
  const { state, core } = ctx;
  const { render } = core;
  const feeds = listConfiguredFeeds(state.config);
  if (feeds.length <= 9) {
    const toggles = feeds.map((f) => ({
      id: f.id,
      builtin: f.builtin,
      label: `${f.label}${f.builtin ? '' : ' (custom)'}`,
      note: f.remote ? (f.defaultEnabled ? 'remote' : 'opt-in') : 'local',
      checked: Boolean(f.enabled),
    }));
    state.confirm = {
      title: 'Discover Feed Subscriptions',
      lines: [
        theme.subtle('Toggle built-in and custom discovery feeds. Unvetted feed items never auto-install.'),
      ],
      toggles,
      togglesTitle: 'Feeds (1-9 toggle, a = all):',
      onConfirm: async ({ toggles: nextToggles = [] } = {}) => {
        const norm = normalizeDiscoverConfig(state.config?.discover);
        /** @type {Record<string, any>} */
        const nextFeedsPatch = {};
        const customChecked = new Map();
        for (const t of nextToggles) {
          if (t.builtin) nextFeedsPatch[t.id] = Boolean(t.checked);
          else customChecked.set(t.id, Boolean(t.checked));
        }
        if (customChecked.size > 0) {
          nextFeedsPatch.custom = (norm.feeds.custom || []).map((cEntry) =>
            customChecked.has(cEntry.id) ? { ...cEntry, enabled: Boolean(customChecked.get(cEntry.id)) } : cEntry
          );
        }
        const enabledCount = nextToggles.filter((t) => t.checked).length;
        await applyFeedTogglePatch(ctx, { discover: { feeds: nextFeedsPatch } }, `Discover feeds updated (${enabledCount} enabled)`);
      },
    };
    render();
    return;
  }

  state.actionMenu = {
    title: 'Discover Feed Subscriptions',
    subtitle: `${feeds.filter((f) => f.enabled).length}/${feeds.length} enabled`,
    selected: 0,
    actions: feeds.map((f) => ({
      label: `${f.enabled ? '[x]' : '[ ]'} ${f.label}`,
      hint: f.builtin ? f.id : `custom · ${f.id}`,
      run: async () => {
        const nextEnabled = !f.enabled;
        let patch;
        if (f.builtin) {
          patch = { discover: { feeds: { [f.id]: nextEnabled } } };
        } else {
          const norm = normalizeDiscoverConfig(state.config?.discover);
          patch = {
            discover: {
              feeds: {
                custom: (norm.feeds.custom || []).map((cEntry) =>
                  cEntry.id === f.id ? { ...cEntry, enabled: nextEnabled } : cEntry
                ),
              },
            },
          };
        }
        await applyFeedTogglePatch(
          ctx,
          patch,
          `${nextEnabled ? 'Enabled' : 'Disabled'} ${f.label}`
        );
      },
    })),
  };
  render();
}

export function discoverInspectorActions(item, isUnvetted, wslCmd) {
  const dActs = [];
  if (isUnvetted) {
    dActs.push({ key: 'Space', label: 'inspect', style: theme.accent2 });
    if (item.homepage) dActs.push({ key: 'o', label: 'open repo', short: 'repo', style: theme.subtle });
    dActs.push({ key: 'Enter', label: 'actions' });
  } else {
    if (item.defaultInstall?.cmd) dActs.push({ key: 'i', label: item.alreadyInstalled ? 'reinstall' : 'install', style: theme.ok });
    if (item.homepage) dActs.push({ key: 'o', label: 'web', style: theme.subtle });
    if ((item.alreadyInstalled || item.partialMatch) && ['mcp', 'skill', 'utility', 'lsp'].includes(item.discoverKind)) {
      dActs.push({ key: 'X', label: 'uninstall', style: theme.warn });
    }
    dActs.push({ key: 'Enter', label: wslCmd ? 'actions / WSL' : 'more', short: wslCmd ? 'actions' : 'more' });
  }
  return dActs;
}
