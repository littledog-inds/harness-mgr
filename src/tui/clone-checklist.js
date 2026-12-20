// @ts-check
// Interactive TUI checklist for `hm clone` (#664): inspect cross-OS diff and toggle categories before applying.

import readline from 'node:readline';
import {
  c,
  getUiGlyphs,
  padRight,
  renderBox,
  sanitizeText,
  theme,
  truncateVisible,
} from '../ansi.js';
import { CLONE_CATEGORIES, CLONE_CATEGORY_META } from '../clone/categories.js';

/**
 * Summarize pending changes per clone category from a computed plan.
 *
 * @param {any} plan
 * @returns {Array<{ id: string, label: string, description: string, count: number, detail: string, selected: boolean }>}
 */
export function buildChecklistRows(plan) {
  const selectedSet = new Set(plan.selectedCategories || CLONE_CATEGORIES);
  const countFiles = (cat) => (plan.files || []).filter((f) => f.category === cat && f.selected).length;
  const details = {
    harnesses: `${(plan.harnesses || []).filter((x) => x.status === 'install').length} install, ${(plan.harnesses || []).filter((x) => x.status === 'present').length} present`,
    utilities: `${(plan.utilities || []).filter((x) => x.status === 'install').length} install, ${(plan.utilities || []).filter((x) => x.status === 'present').length} present`,
    lsps: `${(plan.lsps || []).filter((x) => x.status === 'install').length} install, ${(plan.lsps || []).filter((x) => x.status === 'present').length} present`,
    apps: `${(plan.apps || []).filter((x) => x.status === 'install').length} install, ${(plan.apps || []).filter((x) => x.status === 'manual').length} manual`,
    mcps: `${(plan.mcps || []).filter((x) => x.status === 'add').length} wire, ${(plan.mcps || []).filter((x) => x.status === 'present').length} present`,
    skills: `${plan.skills?.custom?.length || 0} custom, ${plan.skills?.lockEntries?.length || 0} lock entries`,
    configs: `${countFiles('configs')} file(s) to write`,
    rules: `${countFiles('rules')} file(s) to write`,
    hooks: `${countFiles('hooks')} file(s) to write`,
    settings: `${countFiles('settings')} file(s) to write`,
    statuslines: `${(plan.statuslines || []).length} harness(es), ${countFiles('statuslines')} script(s)`,
    'shell-profiles': `${countFiles('shell-profiles')} compatible, ${(plan.files || []).filter((f) => f.category === 'shell-profiles' && f.status === 'os-skipped').length} OS-skipped`,
  };
  const counts = {
    harnesses: (plan.harnesses || []).filter((x) => x.status === 'install').length,
    utilities: (plan.utilities || []).filter((x) => x.status === 'install').length,
    lsps: (plan.lsps || []).filter((x) => x.status === 'install').length,
    apps: (plan.apps || []).filter((x) => x.status === 'install').length,
    mcps: (plan.mcps || []).filter((x) => x.status === 'add').length,
    skills: (plan.skills?.custom?.length || 0) + (plan.skills?.lockEntries?.length || 0),
    configs: countFiles('configs'),
    rules: countFiles('rules'),
    hooks: countFiles('hooks'),
    settings: countFiles('settings'),
    statuslines: (plan.statuslines || []).length + countFiles('statuslines'),
    'shell-profiles': countFiles('shell-profiles'),
  };

  return CLONE_CATEGORIES.filter((id) => selectedSet.has(id)).map((id) => {
    const meta = CLONE_CATEGORY_META[/** @type {keyof typeof CLONE_CATEGORY_META} */ (id)];
    const count =
      id === 'settings'
        ? (countFiles('settings') + (plan.hmSettings ? 1 : 0))
        : id === 'lsps'
          ? (plan.lsps || []).length
          : (counts[/** @type {keyof typeof counts} */ (id)] || 0);
    return {
      id,
      label: meta.label,
      description: meta.description,
      count,
      detail: details[/** @type {keyof typeof details} */ (id)],
      selected: count > 0 || id === 'statuslines' || id === 'skills',
    };
  });
}

/**
 * @param {any} plan
 */
export function createCloneChecklistState(plan) {
  const pendingFiles = [
    ...(plan.files || [])
      .filter((f) => f && f.selected && f.logicalPath)
      .map((f) => String(f.logicalPath)),
    ...[...(plan.harnesses || []), ...(plan.utilities || []), ...(plan.lsps || []), ...(plan.apps || [])]
      .filter((t) => t && t.selected && t.status === 'install' && t.translation?.installAction?.label)
      .map((t) => `install: ${t.name} (${t.translation.installAction.label})`),
  ];
  return {
    profile: plan.profile || 'gold',
    sourcePlatform: plan.source?.platform || 'unknown',
    targetPlatform: plan.target?.platform || process.platform,
    cursor: 0,
    rows: buildChecklistRows(plan),
    pendingFiles,
    confirmed: false,
    cancelled: false,
  };
}

/**
 * Pure key reducer for the interactive `hm clone` checklist.
 *
 * @param {ReturnType<typeof createCloneChecklistState>} state
 * @param {{ name?: string, sequence?: string, ctrl?: boolean }} key
 */
export function handleCloneChecklistKey(state, key) {
  const next = {
    ...state,
    rows: state.rows.map((r) => ({ ...r })),
  };
  const name = String(key?.name || '').toLowerCase();
  const seq = String(key?.sequence || '').toLowerCase();
  if (key?.ctrl && name === 'c') {
    next.cancelled = true;
    return next;
  }
  if (name === 'q' || name === 'escape' || seq === 'q') {
    next.cancelled = true;
    return next;
  }
  if (name === 'return' || name === 'enter') {
    next.confirmed = true;
    return next;
  }
  if (next.rows.length === 0) return next;
  if (name === 'up' || seq === 'k') {
    next.cursor = (next.cursor - 1 + next.rows.length) % next.rows.length;
  } else if (name === 'down' || seq === 'j') {
    next.cursor = (next.cursor + 1) % next.rows.length;
  } else if (name === 'space' || seq === ' ') {
    const row = next.rows[next.cursor];
    if (row) row.selected = !row.selected;
  } else if (seq === 'a') {
    for (const r of next.rows) r.selected = true;
  } else if (seq === 'n') {
    for (const r of next.rows) r.selected = false;
  }
  return next;
}

/**
 * Render the interactive checklist box (NO_COLOR and ASCII safe).
 *
 * @param {ReturnType<typeof createCloneChecklistState>} state
 * @param {number} [width]
 * @returns {string}
 */
export function renderCloneChecklist(state, width = 88) {
  const w = Math.max(52, Math.min(110, width || 88));
  const innerW = w - 4;
  const g = getUiGlyphs();
  const lines = [
    truncateVisible(
      `Profile: ${c.bold(sanitizeText(state.profile))}   Route: ${sanitizeText(state.sourcePlatform)} ${g.arrowR} ${sanitizeText(state.targetPlatform)}`,
      innerW
    ),
    theme.subtle('Select categories to apply on this machine:'),
    '',
  ];

  for (let i = 0; i < state.rows.length; i++) {
    const row = state.rows[i];
    const active = i === state.cursor;
    const pointer = active ? theme.accent(`${g.right} `) : '  ';
    const box = row.selected ? theme.ok('[x]') : theme.subtle('[ ]');
    const title = active ? c.bold(row.label) : row.label;
    const detail = theme.subtle(`(${row.detail})`);
    const rawLine = `${pointer}${box} ${padRight(title, 20)} ${detail}`;
    lines.push(truncateVisible(rawLine, innerW));
  }

  lines.push('');
  const pendingFiles = (state.pendingFiles || []);
  if (pendingFiles.length > 0) {
    lines.push(theme.subtle('Target paths:'));
    for (const fp of pendingFiles.slice(0, 16)) {
      lines.push(truncateVisible(`  ${sanitizeText(fp)}`, innerW));
    }
    if (pendingFiles.length > 16) {
      lines.push(theme.subtle(`  ... +${pendingFiles.length - 16} more path(s)`));
    }
    lines.push('');
  }
  lines.push(
    truncateVisible(
      theme.subtle(`${g.arrowsUD}/j/k Move  Space Toggle  a All  n None  Enter Apply  q Cancel`),
      innerW
    )
  );
  return renderBox({
    title: 'Gold Setup Clone Checklist',
    width: w,
    height: lines.length + 2,
    content: lines,
    focused: true,
  }).join('\n');
}

/**
 * Filter a clone plan in-place according to selected checklist categories.
 *
 * @param {any} plan
 * @param {string[]} selectedIds
 * @returns {any}
 */
export function applyChecklistSelectionToPlan(plan, selectedIds) {
  const allow = new Set(selectedIds);
  return {
    ...plan,
    selectedCategories: (plan.selectedCategories || []).filter((cName) => allow.has(cName)),
    harnesses: (plan.harnesses || []).map((h) => ({ ...h, selected: allow.has('harnesses') && h.selected })),
    utilities: (plan.utilities || []).map((u) => ({ ...u, selected: allow.has('utilities') && u.selected })),
    lsps: (plan.lsps || []).map((l) => ({ ...l, selected: allow.has('lsps') && l.selected })),
    apps: (plan.apps || []).map((a) => ({ ...a, selected: allow.has('apps') && a.selected })),
    mcps: (plan.mcps || []).map((m) => ({ ...m, selected: allow.has('mcps') && m.selected })),
    skills: allow.has('skills') ? plan.skills : { lockEntries: [], custom: [], linkedHarnesses: {}, selected: false },
    statuslines: (plan.statuslines || []).map((s) => ({ ...s, selected: allow.has('statuslines') && s.selected })),
    files: (plan.files || []).map((f) => ({ ...f, selected: allow.has(f.category) && f.selected })),
  };
}

/**
 * Run the interactive checklist over a TTY stream (with injectable key driver for tests).
 *
 * @param {any} plan
 * @param {{ stdin?: any, stdout?: any, driverFn?: (state: any) => Promise<any> }} [opts]
 * @returns {Promise<{ confirmed: boolean, selectedCategories: string[] }>}
 */
export async function runInteractiveCloneChecklist(plan, opts = {}) {
  let state = createCloneChecklistState(plan);
  if (typeof opts.driverFn === 'function') {
    state = await opts.driverFn(state);
    return {
      confirmed: Boolean(state.confirmed && !state.cancelled),
      selectedCategories: state.rows.filter((r) => r.selected).map((r) => r.id),
    };
  }
  const stdin = opts.stdin || process.stdin;
  const stdout = opts.stdout || process.stdout;
  if (!stdin?.isTTY || !stdout?.isTTY) {
    return {
      confirmed: false,
      selectedCategories: [],
    };
  }

  readline.emitKeypressEvents(stdin);
  const wasRaw = Boolean(stdin.isRaw);
  const wasFlowing = Boolean(stdin.readableFlowing);
  let lastLineCount = 0;
  const draw = () => {
    if (lastLineCount > 0) {
      readline.moveCursor(stdout, 0, -lastLineCount);
      stdout.write('\r');
      readline.clearScreenDown(stdout);
    }
    const rendered = renderCloneChecklist(state, stdout.columns || 88);
    lastLineCount = rendered.split('\n').length;
    stdout.write(`${rendered}\n`);
  };

  return new Promise((resolve) => {
    let settled = false;
    const cleanup = () => {
      stdin.removeListener('keypress', onKey);
      stdin.removeListener('end', onAbort);
      stdin.removeListener('error', onAbort);
      if (typeof stdin.setRawMode === 'function') stdin.setRawMode(wasRaw);
      if (!wasFlowing && typeof stdin.pause === 'function') stdin.pause();
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ confirmed: false, selectedCategories: [] });
    };
    const onKey = (_str, key) => {
      if (settled) return;
      state = handleCloneChecklistKey(state, key || {});
      if (state.confirmed || state.cancelled) {
        settled = true;
        cleanup();
        resolve({
          confirmed: Boolean(state.confirmed && !state.cancelled),
          selectedCategories: state.rows.filter((r) => r.selected).map((r) => r.id),
        });
        return;
      }
      draw();
    };
    if (typeof stdin.setRawMode === 'function') stdin.setRawMode(true);
    stdin.resume();
    draw();
    stdin.on('keypress', onKey);
    stdin.on('end', onAbort);
    stdin.on('error', onAbort);
  });
}
