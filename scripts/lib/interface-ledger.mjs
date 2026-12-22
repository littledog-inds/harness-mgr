import { ALL_TABS } from '../../src/tui.js';
import { visibleLength, stripAnsi } from '../../src/ansi.js';
import { UX_SURFACES, scanTuiModalCoverage } from './ux-surfaces.mjs';
import { checkShortcutUniqueness } from './ux-shortcuts.mjs';
import { checkClippingAndGeometry } from './ux-invariants.mjs';

export const modes = ['60x18', '110x32', '160x45'].flatMap(size =>
  ['color', 'plain', 'ascii'].map(style => size + '-' + style));

export const surfaces = [...UX_SURFACES,
  { id: 'node-handoff', tab: 'installed', modalId: 'actionMenu', routeKeys: ['u'] },
  { id: 'doctor-fix-all', tab: 'doctor', modalId: 'confirm', routeKeys: ['F'] },
  { id: 'slow-scan', tab: 'installed', routeKeys: ['R'] },
];

export function keyScopes() {
  const scopes = new Map();
  const errors = checkShortcutUniqueness(undefined, (scope, keys) => scopes.set(scope, keys));
  if (errors.length) throw new Error(errors[0].message);
  return scopes;
}

export function plan({ only, mode } = {}) {
  if (!scanTuiModalCoverage().ok || ALL_TABS.some(t => !surfaces.some(s => s.id === t.id))) {
    throw new Error('Unregistered TUI surface');
  }
  keyScopes();
  const jobs = surfaces.filter(s => !only || s.id === only).flatMap(s =>
    modes.filter(m => !mode || m === mode).map(m => ({ surface: s.id, mode: m, status: 'planned' })));
  if (!jobs.length) throw new Error('Unknown surface or viewport');
  return jobs;
}

export const mainHits = new Set(['tabs','rows','topChips','helpBtn','prefsBtn','selfUpdateBtn','advisorReviewBtn',
  'filterPills','filterPillArrows','sortPill','subCategoryPills','subCategoryArrows','skillCategoryPills',
  'skillCategoryArrows','discoverHideBtn','discoverLimitBtn','ecoGroupBtn','ecoHideBtn','ecoPivotBtn',
  'discoverFeedPills','discoverFeedPillArrows','discoverFeedsBtn','hoverTargets']);
export const modalHits = new Set(['modalItems','settingsCategories','bugReportEditBtn','noticesItems','aboutLinkHits',
  'confirmBtns','settingsConfirmBtns']);

export function keyPlan(scope, scopes = keyScopes()) {
  const keys = scopes.get(scope) ?? scopes.get(scope + '/values');
  if (!keys) throw new Error('No key registry: ' + scope);
  return keys.filter(k => k !== 'escape' && !(k === 'q' && ALL_TABS.some(t => t.id === scope)));
}

export function checkResults(expected, units) {
  const names = new Set(units.map(u => u.element));
  if (new Set(expected).size !== expected.length || names.size !== units.length || expected.length !== names.size || !expected.every(k => names.has(k))) {
    throw new Error('Missing or duplicate interface control');
  }
}

export function controls(map) {
  const result = [];
  for (const [kind, value] of Object.entries(map)) {
    if (!value) continue;
    const items = Array.isArray(value) ? value : [value];
    if (!mainHits.has(kind) && !modalHits.has(kind)) {
      if (kind !== 'actionMenuHeaderRows' && items.some(h => h?.rowStart || h?.row && h?.startCol)) {
        throw new Error('Unregistered hit map: ' + kind);
      }
      continue;
    }
    if (map.topModal ? !modalHits.has(kind) : !mainHits.has(kind)) continue;
    for (const [i, hit] of items.entries()) {
      // IDs from the renderer can contain host paths. Use stable fixture ordinals.
      const element = kind + '-' + i;
      if (kind.endsWith('Btns')) {
        for (const side of ['yes', 'no']) result.push({ kind, element: element + '-' + side,
          hit: { row: hit.row, startCol: hit[side+'Start'], endCol: hit[side+'End'], side } });
      } else result.push({ kind, element, hit });
    }
  }
  return result;
}

// NO_COLOR retains non-color emphasis such as focus underlines and reverse video.
export function layout(frame, cols, rows, plain = false) {
  const text = (plain ? frame.replace(/\x1b\[(?:0|1|2|3|4|7|22|23|24|27)m/g, '') : frame.replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/\x1b\]8;;https?:\/\/[^\x00-\x20\x7f-\x9f]{1,2048}\x07([^\x00-\x1f\x7f-\x9f]*)\x1b\]8;;\x07/g, '$1')).replaceAll('\r\n','\n');
  const lines = text.split('\n');
  return !/[\x00-\x09\x0b-\x1f\x7f-\x9f]/.test(text) && lines.length === rows &&
    lines.every(line => visibleLength(line) <= cols) && checkClippingAndGeometry(text, { cols, rows }).ok;
}

export function evaluate({ ok, frames = [], elapsed = 0, cols, rows, exit = 0, restored = true, plain }) {
  if (exit !== 0) return 'exit';
  if (!restored) return 'restoration';
  if (cols && (!frames.length || frames.some(f => !layout(f, cols, rows, plain)))) return 'layout';
  if (!ok) return 'outcome';
  if (elapsed > 300) {
    const glyphs = new Set();
    for (const frame of frames) {
      for (const line of stripAnsi(frame).split('\n')) {
        if (!/\b(?:apply\w*|sav\w*|scan\w*|refresh\w*|load\w*|back\w*|restor\w*|check\w*|updat\w*|run\w*|fix\w*|install\w*)\b/i.test(line) ||
            !/\b(?:\d+(?:\.\d+)?\s*(?:ms|s|sec)|\d+:\d\d)\b/.test(line)) continue;
        const spin = line.match(/[⠁-⣿◐◓◑◒]|(?:^|\s)([|/\\-])(?=\s)/);
        if (spin) glyphs.add(spin[1] || spin[0]);
      }
    }
    if (glyphs.size < 2) return 'progress';
  }
  return null;
}

// Public artifacts keep the positions of a closed vocabulary of UI words only.
// Never copy arbitrary strings (including machine names, issue mentions or paths).
const words = new Set(('Installed Discover Doctor Ecosystem Settings Preferences Help Advisor Apply Applying Review ' +
  'Cancel Confirm Backups Restore Refresh Scanning Saving Loading Enter Esc More Action Menu About Filter ' +
  'Error Commands Palette Theme Activity Options Node Show Exit Update Install Search Quit').split(' '));
export function capture(frame) {
  return stripAnsi(frame).split('\n').slice(0, 45).map(line =>
    line.slice(0, 160).replace(/\S+/gu, token => words.has(token) ? token : '·').trimEnd()).join('\n');
}

export async function replay(run, failureElements = ['open', 'restore']) {
  async function attempt() {
    try {
      return await run();
    } catch {
      // Driver diagnostics can contain raw terminal output and host paths.
      return failureElements.map(element => ({ element, assertion: 'driver', environment: true }));
    }
  }
  const first = await attempt();
  const second = first.some(u => u.assertion) ? await attempt() : [];
  return first.map(u => {
    if (u.reason) return { ...u, status: 'out_of_scope' };
    if (!u.assertion) return { ...u, status: 'covered' };
    const repeat = second.find(r => r.element === u.element && r.assertion === u.assertion && r.step === u.step && !r.reason);
    return { ...u, status: repeat && !u.environment && !repeat.environment ? 'confirmed' : 'needs_validation' };
  });
}

const journeys = {
  advisor: ['cancel','review','apply'], backup: ['create','explore','restore-file'],
  'doctor-fix-all': ['diff','fix','rollback'], 'node-handoff': ['handoff-guidance','clipboard'],
  discover: ['filter','install-dry-run'], settings: ['settingsConfirmBtns-0-no','settingsConfirmBtns-0-yes'],
};

export function validate(jobs, rows) {
  const missing = new Map(jobs.map(j => [j.surface + '/' + j.mode, new Set(['open','restore'])]));
  const scopes = keyScopes();
  for (const row of rows) {
    if (row.element !== 'open' || !row.outcome) continue;
    const def = surfaces.find(s => s.id === row.surface);
    const required = missing.get(row.surface + '/' + row.mode);
    if (!def || !required) throw new Error('Unknown job');
    required.add('quit');
    if (def.modalId) required.add('Escape');
    for (const element of journeys[def.id] ?? []) required.add(element);
    const scope = def.id === 'error-inbox' ? 'bugReport/errors' : def.modalId || def.tab;
    if (def.id !== 'slow-scan') for (const key of keyPlan(scope, scopes)) required.add('key-' + key);
  }
  const seen = new Set();
  for (const row of rows) {
    const id = row.surface + '/' + row.mode;
    const key = id + '/' + row.element;
    if (!missing.has(id) || seen.has(key) || !row.element ||
        !['covered','confirmed','needs_validation','out_of_scope'].includes(row.status) ||
        (row.status === 'out_of_scope') !== Boolean(row.reason) ||
        ['confirmed','needs_validation'].includes(row.status) !== Boolean(row.assertion)) {
      throw new Error('Invalid or duplicate ledger unit');
    }
    seen.add(key);
    missing.get(id).delete(row.element);
  }
  if ([...missing.values()].some(s => s.size)) throw new Error('Incomplete sweep');
}
