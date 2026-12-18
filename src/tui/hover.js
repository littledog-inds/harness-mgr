// One-based inclusive terminal cells. Only display text and opaque item IDs cross into the hit map.
import path from 'node:path';
import { shellDriftText } from './shell-profiles.js';
import { createHash } from 'node:crypto';
import { sanitizeText, sliceVisible, underlineText, visibleLength } from '../ansi.js';
import { redactSensitiveOutput } from '../redaction.js';

/** @typedef {{ id: string, row: number, startCol: number, endCol: number, description: string, modal?: string }} HoverTarget */
/** @typedef {{ hoverTargets?: HoverTarget[], topModal?: string | null }} HoverMap */

/** @param {HoverMap} hitMap @param {number} col @param {number} row @returns {HoverTarget | null} */
export function resolveHoverTarget(hitMap, col, row) {
  if (!Number.isInteger(col) || !Number.isInteger(row) || col < 1 || row < 1) return null;
  return hitMap?.hoverTargets?.find(t => (t.modal ?? null) === (hitMap.topModal ?? null) &&
    t.row === row && t.startCol <= col && col <= t.endCol) ?? null;
}

function display(text) {
  return sanitizeText(redactSensitiveOutput(text)).replace(/[\r\n\t]+/g, ' ').trim();
}

/** @param {HoverTarget | null} target @param {Record<string, any>} state */
export function describeHoverTarget(target, state) {
  if (!target) return '';
  if (target.id === 'chip:updates' && state.inventoryStale) return 'Cached update status. Press R to refresh all items.';
  return display(target.description);
}

const chips = new Map(Object.entries({
  updates: 'Available updates. Check versions in Installed.',
  doctor: 'Doctor reports setup issues. Open Doctor to review fixes.',
  wsl: 'Windows Subsystem for Linux. Open Installed and filter by WSL.',
  ram: 'Memory used by AI processes versus total host memory.',
  selfUpdate: 'A new version of hm is available. Review the update before installing.',
}));

const statuses = new Map(Object.entries({
  outdated: 'Update available. Select the row and press Enter.',
  'up-to-date': 'The installed version is current. No update needed.',
  ahead: 'The installed version is newer than the registry version.',
  'needs-repair': 'This install needs repair. Open Doctor to review it.',
  'app-managed': 'The desktop app manages updates. Update the app.',
  'outdated-manual': 'A newer version is available. Update it outside hm.',
  installed: 'Installed. Select the row and press Enter for actions.',
  pinned: 'Updates skip this version. Review version pins in Preferences.',
  'shim-only': 'Only a launcher was found. Check the installation in Doctor.',
  'not-installed': 'Available to install. Select the row and press Enter.',
  partial: 'Some components are installed. Review details before installing.',
  running: 'Running. Select the row and press Enter for actions.',
  stopped: 'Stopped. Select the distribution and press w to scan it.',
  override: 'Local copies differ. Select the row and press v to compare.',
  unverified: 'Copies have not been compared. Review the files before changes.',
  disabled: 'Disabled. Review the configuration before enabling it.',
  missing: 'The executable is missing. Check its path in Doctor.',
  workspace: 'The path depends on the active workspace. Check it there.',
  path: 'The executable is on PATH. No path change needed.',
  offpath: 'The executable is outside PATH. Review its location.',
  issue: 'An issue needs attention. Open the details to review it.',
  ok: 'No issue detected. Select the row and press Enter.',
}));

export function statusDescription(key, kind = '') {
  if (key === 'installed' && ['mcp', 'skill', 'lsp'].includes(kind)) return 'Manage this item in Ecosystem or Discover.';
  if (key === 'not-in-path') return statuses.get('offpath');
  return statuses.get(key) ?? 'Version status unknown. Press R to refresh all items.';
}

/** Use the actual widths chosen by the table, never string indices or a scroll position. */
export function hoverCells(map, tab, item, row, firstCol, lastCol) {
  if (!map?.hoverTargets) return () => {};
  // Some item keys include config paths. Never put those keys in a viewer payload.
  const key = item.key ?? item.id ?? [item.kind, item.title, item.path, item.subtitle];
  const identity = createHash('sha256').update(JSON.stringify([tab, item.itemKind, key])).digest('hex').slice(0, 24);
  return (kind, offset, width, text, truncatedOnly = false) => {
    const startCol = firstCol + offset;
    const endCol = Math.min(lastCol, startCol + width - 1);
    if (!text || endCol < startCol || (truncatedOnly && visibleLength(text) <= endCol - startCol + 1)) return;
    const description = truncatedOnly ? display(text) : text;
    if (description) map.hoverTargets.push({ id: tab + ':' + identity + ':' + kind, row, startCol, endCol, description });
  };
}

/** Use fitted chip and pill bounds. Background controls never participate in a modal hit test. */
export function finishHover(map, lines, width, state) {
  if (!map?.hoverTargets || map.topModal) return '';
  const targets = map.hoverTargets;
  function add(hit, id, description) {
    if (!hit || !description) return;
    const { row, startCol, endCol } = hit;
    targets.push({ id, row, startCol, endCol: Math.min(endCol, width), description });
  }
  add(map.selfUpdateBtn, 'chip:selfUpdate', chips.get('selfUpdate'));
  for (const chip of map.topChips) add(chip, 'chip:' + chip.id, chips.get(chip.id));
  for (const pill of map.filterPills) {
    add(pill, 'filter:' + pill.tabId + ':' + pill.filterId, 'Filter the list by ' + display(pill.filterId) + '.');
  }
  for (const pill of map.subCategoryPills) {
    add(pill, 'category:' + pill.typeId + ':' + pill.categoryId, 'Show the ' + display(pill.categoryId) + ' category.');
  }
  if (map.sortPill) add(map.sortPill, 'sort:' + map.sortPill.tabId, 'Press s to change the sort order.');
  if (!map.hoverId) return '';
  const target = map.pointer
    ? resolveHoverTarget(map, map.pointer.col, map.pointer.row)
    : targets.find(t => t.id === map.hoverId);
  if (!target || target.id !== map.hoverId) return '';
  const { row, startCol, endCol } = target;
  const line = lines[row - 1];
  lines[row - 1] = sliceVisible(line, 0, startCol - 1) +
    underlineText(sliceVisible(line, startCol - 1, endCol)) + sliceVisible(line, endCol, width);
  return describeHoverTarget(target, state);
}

export function addWslCells(cell, item, nameW, stateW, versionW, innerW) {
  const statusAt = 2 + nameW;
  const pathAt = statusAt + stateW + versionW;
  if (item.kind === 'distro') {
    cell('name', 2, nameW - 1, item.distro.name, true);
    cell('status', statusAt, stateW - 1, statusDescription(item.distro.state === 'Running' ? 'running' : 'stopped'));
    return;
  }
  const lsp = item.lsp;
  const indent = lsp ? 9 : 5;
  cell('name', 2 + indent, nameW - 1 - indent, lsp?.name || lsp?.binary || item.harness?.name, true);
  cell('path', pathAt, innerW - pathAt, lsp?.path || item.harness?.activePath, true);
  if (lsp) {
    const status = lsp.opencodeDisabled ? 'disabled' : lsp.workspaceRelative ? 'workspace'
      : lsp.installed === false ? 'missing' : lsp.onPath ? 'path' : 'offpath';
    cell('status', statusAt + stateW, versionW - 1, statusDescription(status));
  }
}

// The formatter removes hidden columns and shrinks the widest ones to fit its gutters.
export function tableCells(cell, columns, fields) {
  let offset = 0;
  for (const { index, width } of columns) {
    const field = fields[index];
    if (field) cell(field[0], offset, width, field[1], field[2]);
    offset += width + 1;
  }
}

// The table can fall back to a command, but hover only reveals file paths.
export function lspPathText(lsp) {
  if (lsp?.configPath && lsp.path && lsp.configPath !== lsp.path) return `${path.basename(lsp.configPath)} · ${lsp.path}`;
  return lsp?.path || lsp?.configPath || '';
}

export function addEcosystemCells(map, item, section, columns, row, start, end) {
  const cell = hoverCells(map, 'ecosystem', item, row, start, end);
  const name = ['name', item.name, true];
  const status = ['status', item.kind === 'shell'
    ? 'Shell profile: ' + shellDriftText(item.shell?.drift?.status) + '. Review the backup details.'
    : statusDescription(item.isDisabled ? 'disabled' : item.hasIssue ? 'issue' : 'ok')];
  // Never expose MCP commands, URLs, config values, statusline contents or environment variables.
  const fields = {
    mcp: [name, null, null, status],
    skill: [name, status, ['description', item.skill?.description, true]],
    lsp: [name, null, null, ['path', lspPathText(item.lsp), true], status],
    rule: [['file', item.rule?.fileName || item.name, true]],
    config: [name, ['auth', 'Authentication file presence. Check the details for this harness.'], status],
    hook: [name, null, null, status],
    shell: [name, null, null, status],
    statusline: [null, name, null, status],
  };
  tableCells(cell, columns, Object.hasOwn(fields, section) ? fields[section] : [null, name, null, status]);
}
