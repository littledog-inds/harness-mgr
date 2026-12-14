// Inspector action hints for Installed desktop apps and CLIs (#813). Pure: builds `fitActionHints` input only.
import { theme } from '../ansi.js';
import { canOfferPrimaryUpdate } from './update-gating.js';
import { canOfferUninstall } from './actions/uninstall.js';

/** @typedef {{ key: string, label: string, short?: string, style?: (s: string) => string }} ActionHint */

/** @param {any} item @returns {ActionHint[]} */
function uninstallHint(item) {
  return canOfferUninstall(item) ? [{ key: 'X', label: 'uninstall', style: theme.warn }] : [];
}

/**
 * Desktop app hints. `u` runs the owned update or explains how the app updates itself; `X` backs up first.
 * `fitActionHints` keeps the last hint and drops from the one before it, so `X` goes first at narrow widths.
 *
 * @param {any} item
 * @returns {ActionHint[]}
 */
export function installedAppHints(item) {
  return [
    ...(item?.launchAction ? [{ key: 'l', label: 'launch' }] : []),
    { key: 'u', label: 'update' },
    ...uninstallHint(item),
    { key: 'a', label: 'toggle apps', style: theme.subtle },
  ];
}

/**
 * CLI and agent TUI hints, in the same keycap style as the other Installed rows. Update (or repair) is the
 * primary hint and stays visible longest; without one, `Enter` actions takes the primary slot.
 *
 * @param {any} item
 * @param {Record<string, any> | null} [state]
 * @returns {ActionHint[]}
 */
export function installedCliHints(item, state = null) {
  const acts = [];
  if (item?.duplicates?.length) acts.push({ key: 'x', label: 'fix dupes', short: 'dupes', style: theme.warn });
  if (item && !item.inPath && item.addToPathAction) acts.push({ key: 'p', label: 'add PATH', short: 'PATH', style: theme.warn });
  if (item?.doctorAction) acts.push({ key: 'd', label: 'doctor' });
  acts.push(...uninstallHint(item));
  if (item?.health === 'needs-repair') acts.push({ key: 'u', label: 'repair' });
  else if (canOfferPrimaryUpdate(item, state)) acts.push({ key: 'u', label: 'update' });
  else acts.push({ key: 'Enter', label: 'actions', style: theme.subtle });
  return acts;
}
