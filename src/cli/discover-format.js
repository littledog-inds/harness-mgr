import {
  applyDiscoverCategoryLimit,
  applyDiscoverLens,
  filterDiscoverBySubCategory,
  getEntryDiscoverTier,
} from '../discover.js';

export const DISCOVER_KIND_ALIASES = Object.freeze({
  all: 'all',
  essential: 'essential',
  essentials: 'essential',
  'for-you': 'for-you',
  foryou: 'for-you',
  recommended: 'for-you',
  new: 'new',
  newest: 'new',
  cli: 'cli',
  tui: 'cli',
  app: 'app',
  apps: 'app',
  desktop: 'app',
  util: 'utility',
  utils: 'utility',
  utility: 'utility',
  utilities: 'utility',
  mcp: 'mcp',
  mcps: 'mcp',
  skill: 'skill',
  skills: 'skill',
  lsp: 'lsp',
  lsps: 'lsp',
});

/**
 * Filter, score, and cap Discover items for `hm discover` CLI lenses (`essential`, `for-you`, `all`, `new`, kind).
 * @param {any[]} fullItems
 * @param {string} effectiveFilter
 * @param {{
 *   subCategoryFilter?: string | null,
 *   onlyNewOrHot?: boolean,
 *   sortTrending?: boolean,
 *   limitPerCat?: number,
 *   harnesses?: any[],
 *   desktopInfo?: any,
 *   repoSnapshot?: any,
 * }} [opts]
 */
export function selectDiscoverCliItems(fullItems, effectiveFilter, opts = {}) {
  const { subCategoryFilter = null, onlyNewOrHot = false, sortTrending = false, limitPerCat = 10 } = opts;
  let filtered;
  if (effectiveFilter === 'essential' || effectiveFilter === 'for-you') {
    filtered = applyDiscoverLens(fullItems, effectiveFilter, {
      harnesses: opts.harnesses,
      desktopInfo: opts.desktopInfo,
      repoSnapshot: opts.repoSnapshot,
    });
  } else if (effectiveFilter === 'all') {
    filtered = fullItems;
  } else if (effectiveFilter === 'new') {
    filtered = fullItems.filter((it) => it.isNew).sort((a, b) => (b.addedAt || '').localeCompare(a.addedAt || ''));
  } else if (effectiveFilter === 'cli') {
    filtered = fullItems.filter((it) => it.discoverKind === 'cli' || it.discoverKind === 'tui');
  } else {
    filtered = fullItems.filter((it) => it.discoverKind === effectiveFilter);
  }

  if (subCategoryFilter && subCategoryFilter !== 'all') {
    const isLens = effectiveFilter === 'all' || effectiveFilter === 'new' || effectiveFilter === 'essential' || effectiveFilter === 'for-you';
    filtered = filterDiscoverBySubCategory(filtered, subCategoryFilter, isLens ? null : effectiveFilter);
  }
  if (onlyNewOrHot) {
    filtered = filtered.filter((it) => (it.isNew || it.isTrending) && !it.archived);
  }
  if (sortTrending) {
    const momentum = (it) => (Number(it?.starDelta7d) || 0) * 4 + (Number(it?.starDelta30d) || 0);
    filtered = [...filtered].sort(
      (a, b) =>
        (a.archived ? 1 : 0) - (b.archived ? 1 : 0) ||
        momentum(b) - momentum(a) ||
        (b.isNew ? 1 : 0) - (a.isNew ? 1 : 0) ||
        (b.stars || 0) - (a.stars || 0) ||
        (a.popularRank ?? 99) - (b.popularRank ?? 99) ||
        String(a.name || '').localeCompare(String(b.name || ''))
    );
  }
  return applyDiscoverCategoryLimit(filtered, limitPerCat);
}

/**
 * Style a Discover item's concrete "Why shown" badge for CLI table output.
 * @param {any} item
 * @param {any} c
 * @returns {string}
 */
export function formatDiscoverCliWhyTag(item, c) {
  const badge = typeof item?.whyBadge === 'string' ? item.whyBadge.trim() : '';
  if (!badge) return '';
  if (badge.startsWith('[essential')) return ` ${c.yellow(badge)}`;
  if (badge.startsWith('[repo:')) return ` ${c.cyan(badge)}`;
  if (badge.startsWith('[gap:')) return ` ${c.yellow(badge)}`;
  if (badge.startsWith('[pairs:')) return ` ${c.magenta(badge)}`;
  return ` ${c.cyan(badge)}`;
}

/**
 * Shape a single Discover catalog item for `hm discover --json`.
 * @param {any} it
 * @param {(item: any) => { worksWith: string[], worksWithLabel: string | null, pairsWith: string[], pairsWithLabel: string | null }} resolveDiscoverWorksWith
 */
export function formatDiscoverJsonItem(it, resolveDiscoverWorksWith) {
  const compat = resolveDiscoverWorksWith(it);
  const discoverTier = getEntryDiscoverTier(it);
  return {
    ...it,
    tier: it.discoverKind === 'cli' || it.discoverKind === 'tui' ? it.tier ?? null : discoverTier,
    ...(it.discoverKind === 'cli' || it.discoverKind === 'tui' ? { discoverTier } : {}),
    pairsWith: compat.pairsWith.length ? compat.pairsWith : null,
    pairsWithLabel: compat.pairsWithLabel,
    repoSignals: Array.isArray(it.repoSignals) ? it.repoSignals : null,
    whyBadge: typeof it.whyBadge === 'string' ? it.whyBadge : null,
    whyShown: Array.isArray(it.whyShown) ? it.whyShown : [],
    feedScore: typeof it.feedScore === 'number' ? it.feedScore : null,
    feedReasons: Array.isArray(it.feedReasons) ? it.feedReasons : [],
    starDelta7d: it.starDelta7d ?? null,
    starDelta30d: it.starDelta30d ?? null,
    lastPushedAt: it.lastPushedAt ?? null,
    archived: Boolean(it.archived),
    isTrending: Boolean(it.isTrending),
    isStale: Boolean(it.isStale),
    velocityLabel: typeof it.velocityLabel === 'string' ? it.velocityLabel : '',
    worksWith: compat.worksWith,
    worksWithLabel: compat.worksWithLabel,
    platforms: Array.isArray(it.platforms) ? it.platforms : null,
    ...(it.discoverKind === 'utility' ? { hmCore: Boolean(it.hmCore) } : {}),
    subCategory: it.subCategory || null,
    subCategoryLabel: it.subCategoryLabel || null,
    ...(it.discoverKind === 'skill'
      ? {
          skillCategory: it.skillCategory || null,
          skillCategoryLabel: it.skillCategoryLabel || null,
        }
      : {}),
  };
}
