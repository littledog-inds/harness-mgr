import { getEntryDiscoverTier } from '../discover-feeds.js';
import { MIN_WIDTH } from './layout.js';

function styleWhyBadge(badge, theme) {
  if (badge.startsWith('[essential')) return theme.accent(badge);
  if (badge.startsWith('[repo:')) return theme.info(badge);
  if (badge.startsWith('[gap:')) return theme.warn(badge);
  if (badge.startsWith('[pairs:')) return theme.accent2(badge);
  return theme.subtle(badge);
}

/**
 * Format inline row badges for a Discover master-table row, keeping `buildMasterPanel` lean.
 * Prioritizes concrete `whyBadge` (`[essential]`, `[pairs: ...]`, `[repo: ...]`, `[gap: ...]`)
 * when viewing the `essential` or `for-you` lenses.
 * @param {any} h
 * @param {{ nameW: number, activeFilter: string, showNew: boolean, theme: any, sanitizeText: (s: string) => string, visibleLength: (s: string) => number }} opts
 */
export function formatDiscoverRowBadges(h, { nameW, activeFilter, showNew, theme, sanitizeText, visibleLength }) {
  const safeVel = !h.archived && h.isTrending ? sanitizeText(h.velocityLabel || '').trim() : '';
  let badgeStyled = '';
  let badgeLen = 0;
  const reservedName = Math.min(MIN_WIDTH.name, visibleLength(sanitizeText(h.name || '')));
  const maxBadgeBudget = Math.max(0, nameW - 1 - reservedName);

  if (h.archived === true) {
    const archTxt = ' ARCHIVED';
    const archW = visibleLength(archTxt);
    if (archW <= maxBadgeBudget) {
      return { badgeStyled: theme.warn(archTxt), badgeLen: archW };
    }
    return { badgeStyled: '', badgeLen: 0 };
  }

  const isFeedLens = activeFilter === 'essential' || activeFilter === 'for-you';
  if (isFeedLens && typeof h.whyBadge === 'string' && h.whyBadge.trim()) {
    const feedBudget = maxBadgeBudget;
    const rawWhy = sanitizeText(h.whyBadge).trim();
    const whyTxt = ` ${rawWhy}`;
    const whyW = visibleLength(whyTxt);
    if (whyW <= feedBudget) {
      badgeStyled += ` ${styleWhyBadge(rawWhy, theme)}`;
      badgeLen += whyW;
    } else if (feedBudget >= 6) {
      const clipped = `${rawWhy.slice(0, Math.max(3, feedBudget - 3))}…]`;
      const clipTxt = ` ${clipped}`;
      badgeStyled += ` ${styleWhyBadge(clipped, theme)}`;
      badgeLen += visibleLength(clipTxt);
    }
    return { badgeStyled, badgeLen };
  }

  const isHmCore = h.discoverKind === 'utility' && h.hmCore === true;
  const coreFull = isHmCore ? ' HM Core' : '';
  const coreShort = isHmCore ? ' CORE' : '';
  let coreTxt = '';
  if (isHmCore) {
    if (visibleLength(coreFull) <= maxBadgeBudget) coreTxt = coreFull;
    else if (visibleLength(coreShort) <= maxBadgeBudget) coreTxt = coreShort;
  }
  if (coreTxt) {
    badgeStyled += theme.info(coreTxt);
    badgeLen += visibleLength(coreTxt);
  }
  const newTxt = showNew && h.isNew ? ' NEW' : '';
  const newW = newTxt ? visibleLength(newTxt) : 0;
  let hotTxt = '';
  if (h.isTrending) {
    const fullHot = safeVel ? ` HOT ${safeVel}` : ' HOT';
    const shortHot = safeVel ? ` ${safeVel}` : ' HOT';
    const fullW = visibleLength(fullHot);
    const shortW = visibleLength(shortHot);
    if (badgeLen + newW + fullW <= maxBadgeBudget) hotTxt = fullHot;
    else if (badgeLen + newW + shortW <= maxBadgeBudget) hotTxt = shortHot;
    else if (badgeLen + newW + 4 <= maxBadgeBudget) hotTxt = ' HOT';
  }
  if (newTxt && badgeLen + newW <= maxBadgeBudget) {
    badgeStyled += theme.accent(newTxt);
    badgeLen += newW;
  }
  if (hotTxt && badgeLen + visibleLength(hotTxt) <= maxBadgeBudget) {
    badgeStyled += theme.ok(hotTxt);
    badgeLen += visibleLength(hotTxt);
  }
  return { badgeStyled, badgeLen };
}

/**
 * Append Discover feed metadata rows (`Why`, `Tier`, `Pairs with`, `Repo`) to the Inspector panel.
 * @param {string[]} content
 * @param {any} item
 * @param {{ innerW: number, kvRow: Function, theme: any, sanitizeText: (s: string) => string }} opts
 */
export function appendDiscoverFeedInspectorRows(content, item, { innerW, kvRow, theme, sanitizeText }) {
  const badges = Array.isArray(item?.whyShown) && item.whyShown.length > 0
    ? item.whyShown
    : typeof item?.whyBadge === 'string' && item.whyBadge.trim()
      ? [item.whyBadge]
      : [];
  if (badges.length > 0) {
    const styled = badges.map((b) => styleWhyBadge(sanitizeText(String(b)), theme)).join(theme.muted(' · '));
    content.push(kvRow('Why', styled, innerW));
  }
  const tier = getEntryDiscoverTier(item);
  if (tier) {
    const tierLabel = tier === 'essential' ? theme.accent('Essential') : theme.info('Recommended');
    content.push(kvRow('Tier', tierLabel, innerW));
  }
  if (Array.isArray(item?.pairsWith) && item.pairsWith.length > 0) {
    const matched = new Set(Array.isArray(item.matchedPairs) ? item.matchedPairs : []);
    const pairText = item.pairsWith
      .map((id) => {
        const clean = sanitizeText(String(id));
        return matched.has(clean.toLowerCase()) ? theme.ok(clean) : theme.subtle(clean);
      })
      .join(theme.muted(', '));
    content.push(kvRow('Pairs', pairText, innerW));
  }
  if (Array.isArray(item?.matchedRepoLabels) && item.matchedRepoLabels.length > 0) {
    content.push(kvRow('Repo', theme.info(sanitizeText(item.matchedRepoLabels.join(', '))), innerW));
  }
}
