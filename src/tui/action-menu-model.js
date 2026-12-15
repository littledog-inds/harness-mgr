/**
 * Shared Enter action-menu model (#751).
 *
 * Every tab builds a flat list of actions; `assembleActionMenu()` sorts them into a compact primary
 * view (at most `MAX_PRIMARY_ACTIONS` item actions plus `More options ▸`) and a sectioned
 * `More options` submenu (`Item` then `Tab`). Menus built elsewhere (pickers) carry no `assembled`
 * flag and keep the plain flat behaviour.
 */

/**
 * @typedef {'primary' | 'more'} ActionTier
 * @typedef {'item' | 'tab'} ActionScope
 *
 * @typedef {Object} MenuActionInput
 * @property {string} label
 * @property {() => any} run
 * @property {string} [id]
 * @property {string} [hint] Legacy hint text; a leading `[k]` keycap becomes the shortcut.
 * @property {string} [shortcut] Explicit shortcut key (rendered as a keycap).
 * @property {ActionTier} [tier] Defaults to `primary` for item actions, `more` for tab or destructive ones.
 * @property {ActionScope} [scope] Defaults to `item`.
 * @property {boolean} [destructive] Sorted to the bottom of the `Item` section.
 * @property {boolean} [noPromote] Keep under `More options` even when primary rows are otherwise empty.
 * @property {number} [rank] Primary ordering: 0 = the item's main fix, 1 (default) = frequent, 2 = alternative.
 *   Primary rows beyond the cap overflow into `More options` in rank order.
 *
 * @typedef {MenuActionInput & {
 *   tier: ActionTier,
 *   scope: ActionScope,
 *   destructive: boolean,
 *   shortcuts: string[],
 *   detail: string,
 *   isMoreOptions?: boolean,
 * }} MenuAction
 *
 * @typedef {Object} AssembledActionMenu
 * @property {string} title
 * @property {string} subtitle
 * @property {string | null} tab
 * @property {MenuAction[]} actions Display order: primary, more/item, more/item destructive, more/tab.
 * @property {true} assembled
 * @property {'primary' | 'more'} view
 * @property {number} selected Index into `getActionMenuEntries(menu)` for the current view.
 *
 * @typedef {{ kind: 'header', label: string } | { kind: 'action', idx: number, action: MenuAction }} ActionMenuRow
 */

export const MAX_PRIMARY_ACTIONS = 3;
export const MORE_OPTIONS_ID = '__more-options__';
export const MORE_OPTIONS_LABEL = 'More options';
export const ACTION_SECTION_LABELS = Object.freeze({ item: 'Item', tab: 'Tab' });

// One or two leading keycaps such as `[f]` or `[f] / [K]`; bounded tokens keep the match linear.
const LEADING_KEYCAPS_RE = /^\[([^\]\s]{1,8})\](?:\s*\/\s*\[([^\]\s]{1,8})\])?/;

/**
 * Splits a legacy hint into keycap shortcuts and the remaining detail text.
 * @param {unknown} hint
 * @param {unknown} [explicitShortcut]
 * @returns {{ shortcuts: string[], detail: string }}
 */
export function splitActionHint(hint, explicitShortcut) {
  const text = typeof hint === 'string' ? hint.trim() : '';
  const shortcuts = [];
  if (typeof explicitShortcut === 'string' && explicitShortcut.trim()) shortcuts.push(explicitShortcut.trim());
  const m = LEADING_KEYCAPS_RE.exec(text);
  if (!m) return { shortcuts, detail: text };
  for (const key of [m[1], m[2]]) {
    if (key && !shortcuts.includes(key)) shortcuts.push(key);
  }
  return { shortcuts, detail: text.slice(m[0].length).trim() };
}

/**
 * @param {MenuActionInput} action
 * @returns {MenuAction}
 */
export function normalizeMenuAction(action) {
  /** @type {ActionScope} */
  const scope = action.scope === 'tab' ? 'tab' : 'item';
  const destructive = Boolean(action.destructive);
  /** @type {ActionTier} */
  const tier =
    action.tier === 'primary' || action.tier === 'more' ? action.tier : scope === 'tab' || destructive ? 'more' : 'primary';
  const { shortcuts, detail } = splitActionHint(action.hint, action.shortcut);
  return { ...action, tier, scope, destructive, shortcuts, detail };
}

/**
 * Builds the standard Enter menu: at most `maxPrimary` primary rows plus `More options ▸`.
 * @param {{ title?: string, subtitle?: string, tab?: string | null, actions: Array<MenuActionInput | null | undefined | false>, maxPrimary?: number }} spec
 * @returns {AssembledActionMenu}
 */
export function assembleActionMenu(spec) {
  const maxPrimary = Math.max(1, Math.floor(Number(spec?.maxPrimary) || MAX_PRIMARY_ACTIONS));
  const seen = new Set();
  /** @type {MenuAction[]} */
  const all = [];
  for (const raw of Array.isArray(spec?.actions) ? spec.actions : []) {
    if (!raw || typeof raw.run !== 'function' || typeof raw.label !== 'string' || !raw.label) continue;
    // The shared tail can repeat an action a tab builder already added (same id): keep the first.
    if (raw.id) {
      if (seen.has(raw.id)) continue;
      seen.add(raw.id);
    }
    all.push(normalizeMenuAction(raw));
  }

  const rankOf = (/** @type {MenuAction} */ a) => (Number.isFinite(a.rank) ? Number(a.rank) : 1);
  // Stable sort: equal ranks keep the order the tab builder pushed them in.
  let primary = all
    .map((a, i) => ({ a, i }))
    .filter(({ a }) => a.tier === 'primary')
    .sort((x, y) => rankOf(x.a) - rankOf(y.a) || x.i - y.i)
    .map(({ a }) => a);
  const overflow = primary.slice(maxPrimary);
  primary = primary.slice(0, maxPrimary);
  // Overflowed primaries keep their rank order and come before the explicitly secondary actions.
  const moreOrdered = [...overflow, ...all.filter((a) => a.tier === 'more')];
  const moreItem = moreOrdered.filter((a) => a.scope === 'item' && !a.destructive);
  const moreDestructive = moreOrdered.filter((a) => a.scope === 'item' && a.destructive);
  const moreTab = moreOrdered.filter((a) => a.scope === 'tab');

  let more = [...moreItem, ...moreDestructive, ...moreTab];
  // A submenu is pointless when everything fits in the primary rows (unless a `noPromote` action
  // explicitly opts to stay tucked under `More options`); empty primaries promote safe rows first.
  if (primary.length + more.length <= maxPrimary && !more.some((a) => a.noPromote)) {
    primary = [...primary, ...more];
    more = [];
  } else if (primary.length === 0) {
    // Promote safe rows first (item utilities, then tab actions); noPromote and destructive rows only as a last resort.
    const promotableItem = moreItem.filter((a) => !a.noPromote);
    const deferredItem = moreItem.filter((a) => a.noPromote);
    const promoted = new Set([...promotableItem, ...moreTab, ...deferredItem, ...moreDestructive].slice(0, maxPrimary));
    primary = more.filter((a) => promoted.has(a));
    more = more.filter((a) => !promoted.has(a));
  }

  const actions = [
    ...primary.map((a) => ({ ...a, tier: /** @type {ActionTier} */ ('primary') })),
    ...more.map((a) => ({ ...a, tier: /** @type {ActionTier} */ ('more') })),
  ];
  return {
    title: typeof spec?.title === 'string' ? spec.title : '',
    subtitle: typeof spec?.subtitle === 'string' ? spec.subtitle : '',
    tab: typeof spec?.tab === 'string' ? spec.tab : null,
    actions,
    assembled: true,
    view: 'primary',
    selected: 0,
  };
}

/**
 * @param {any} menu
 * @returns {boolean}
 */
export function hasMoreOptions(menu) {
  return Boolean(menu?.assembled) && Array.isArray(menu.actions) && menu.actions.some((a) => a?.tier === 'more');
}

/** @returns {MenuAction} */
function buildMoreOptionsEntry() {
  return {
    id: MORE_OPTIONS_ID,
    label: MORE_OPTIONS_LABEL,
    run: () => {},
    tier: 'primary',
    scope: 'item',
    destructive: false,
    shortcuts: ['m'],
    detail: '',
    isMoreOptions: true,
  };
}

/**
 * Selectable entries of the current view (what digits, arrows and clicks index into).
 * @param {any} menu
 * @returns {any[]}
 */
export function getActionMenuEntries(menu) {
  const actions = Array.isArray(menu?.actions) ? menu.actions : [];
  if (!menu?.assembled) return actions;
  if (menu.view === 'more') {
    const item = actions.filter((a) => a.tier === 'more' && a.scope !== 'tab');
    const tab = actions.filter((a) => a.tier === 'more' && a.scope === 'tab');
    return [...item, ...tab];
  }
  const primary = actions.filter((a) => a.tier !== 'more');
  return hasMoreOptions(menu) ? [...primary, buildMoreOptionsEntry()] : primary;
}

/**
 * Rendered rows of the current view: section headers (More view only) and selectable actions.
 * @param {any} menu
 * @returns {ActionMenuRow[]}
 */
export function getActionMenuRows(menu) {
  const entries = getActionMenuEntries(menu);
  /** @type {ActionMenuRow[]} */
  const rows = [];
  const sectioned = Boolean(menu?.assembled) && menu.view === 'more';
  /** @type {string | null} */
  let lastScope = null;
  entries.forEach((action, idx) => {
    const scope = action?.scope === 'tab' ? 'tab' : 'item';
    if (sectioned && scope !== lastScope) {
      rows.push({ kind: 'header', label: ACTION_SECTION_LABELS[scope] });
      lastScope = scope;
    }
    rows.push({ kind: 'action', idx, action });
  });
  return rows;
}

/**
 * Opens the `More options` submenu. Returns false when the menu has none.
 * @param {any} menu
 * @returns {boolean}
 */
export function openMoreOptions(menu) {
  if (!hasMoreOptions(menu) || menu.view === 'more') return false;
  menu.view = 'more';
  menu.selected = 0;
  return true;
}

/**
 * Returns from `More options` to the primary view with focus on the `More options ▸` row.
 * @param {any} menu
 * @returns {boolean}
 */
export function closeMoreOptions(menu) {
  if (!menu?.assembled || menu.view !== 'more') return false;
  menu.view = 'primary';
  const entries = getActionMenuEntries(menu);
  const moreIdx = entries.findIndex((a) => a?.isMoreOptions);
  menu.selected = moreIdx >= 0 ? moreIdx : 0;
  return true;
}

/**
 * Activates an entry of the current view. `More options ▸` opens the submenu (menu stays open);
 * any other action closes the menu via `close()` and then runs.
 * @param {any} menu
 * @param {number} idx
 * @param {{ close: () => void, render: () => void }} hooks
 * @returns {Promise<boolean>} true when an entry existed at `idx`.
 */
export async function activateActionMenuEntry(menu, idx, hooks) {
  const entry = getActionMenuEntries(menu)[idx];
  if (!entry) return false;
  if (entry.isMoreOptions) {
    openMoreOptions(menu);
    hooks.render();
    return true;
  }
  hooks.close();
  await entry.run();
  return true;
}
