// Pure parts of the seeded TUI chaos fuzzer (#444): action generation, per-frame invariants,
// delta-debugging shrink, and replay-tape building.

import { stripAnsi, visibleLength } from '../../src/ansi.js';
import { redactSecretsText } from '../../src/redaction.js';
import { analyzeScreenGeometry } from '../../src/remote/geometry.js';
import { HOME_PATH_RE } from '../../src/remote/ansi-render.js';
import { MAX_TAPE_EVENTS, TAPE_SCHEMA_VERSION } from '../../src/remote/recorder.js';

export const BASE_SIZE = Object.freeze({ cols: 110, rows: 32 });

// `q` and Ctrl+C quit by design, so the fuzzer never sends them.
const NAV_KEYS = ['up', 'down', 'left', 'right', 'pageup', 'pagedown', 'home', 'end', 'tab', 'shift+tab', 'enter', 'space', 'backspace'];
const HOTKEYS = [..."abcdefghijklmnoprstuvwxyzABCDEFGHIJKLMNOPRSTUVWXYZ12345?,.:!/[]", 'ctrl+k', 'ctrl+b'];
const MODAL_OPENERS = ['?', ',', 't', ':', 'ctrl+k', 'enter', 'N', 'M', 'B', '!'];
// No letter here can spell `undefined` or `NaN`, which would be a false invariant hit.
const FILTER_CHARS = [...'aceiklorstx0-.'];
export const MOUSE_ACTIONS = ['click', 'right-click', 'scroll-up', 'scroll-down'];
const SIZES = [[40, 12], [59, 17], [60, 18], [80, 24], [110, 32], [140, 40], [200, 60], [300, 120]];

/** mulberry32: small, seedable, and identical on every platform. */
function createRng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Build the whole action sequence up front, so it depends on the seed alone and a shorter run is a
 * prefix of a longer one.
 */
export function generateActions({ seed, steps }) {
  const rng = createRng(seed);
  const int = (min, max) => min + Math.floor(rng() * (max - min + 1));
  const pick = (list) => list[int(0, list.length - 1)];
  const many = (min, max, fn) => Array.from({ length: int(min, max) }, fn);
  let size = { ...BASE_SIZE };
  const resize = () => {
    const [cols, rows] = rng() < 0.7 ? pick(SIZES) : [int(40, 300), int(12, 120)];
    size = { cols, rows };
    return { type: 'resize', cols, rows };
  };
  const keys = (list) => ({ type: 'keys', keys: list });

  const out = [];
  while (out.length < steps) {
    const roll = rng();
    if (roll < 0.35) out.push(keys(many(1, 8, () => (rng() < 0.5 ? pick(NAV_KEYS) : pick(HOTKEYS)))));
    else if (roll < 0.5) out.push(keys([pick(MODAL_OPENERS)]), ...many(2, 5, resize));
    else if (roll < 0.65) {
      out.push(keys(['/', ...many(1, 6, () => pick(FILTER_CHARS))]));
      out.push(keys([...many(1, 4, () => 'backspace'), pick(['enter', 'escape'])]));
    } else if (roll < 0.77) {
      out.push({ type: 'mouse', action: pick(MOUSE_ACTIONS), col: int(1, size.cols), row: int(1, size.rows) });
    } else if (roll < 0.87) out.push(keys(['escape']));
    else if (roll < 0.95) {
      size = { ...BASE_SIZE };
      out.push({ type: 'unwind' });
    } else out.push(resize());
  }
  return out.slice(0, steps);
}

/**
 * Check the universal invariants against one frame. Violation details never quote the leaked text.
 *
 * @param {{ text: string, cols: number, rows: number, state?: any, forbidden?: string[], forbiddenPaths?: string[] }} frame
 */
export function checkFrame({ text, cols, rows, state = {}, forbidden = [], forbiddenPaths = [] }) {
  const g = analyzeScreenGeometry(text, { cols, rows });
  const violations = [];
  const add = (id, detail) => violations.push({ id, detail });
  const at = (hit) => `row ${hit.row}, col ${hit.col}`;
  if (g.overflowLines.length) add('line-overflow', `row ${g.overflowLines[0].row} is ${g.overflowLines[0].width} > ${cols} columns`);
  if (rows > 0 && g.lineCount > rows) add('row-overflow', `${g.lineCount} rows on a ${rows}-row terminal`);
  const torn = g.boxes.find((b) => !b.closed);
  if (torn) add('torn-border', `box at col ${torn.x}, row ${torn.y} (${cols}x${rows}) is torn: ${torn.tornEdges.join(', ')}`);
  if (g.rawEscLeaks.length) add('ansi-leak', `raw escape sequence at ${at(g.rawEscLeaks[0])}`);
  if (g.jsArtifacts.length) add('js-artifact', `"${g.jsArtifacts[0].match}" at ${at(g.jsArtifacts[0])}`);
  if (g.unredactedHomePaths.length) add('path-leak', `home path at ${at(g.unredactedHomePaths[0])}`);
  else if (forbiddenPaths.some((p) => p && text.includes(p))) add('path-leak', 'real home directory on screen');
  if (forbidden.some((s) => s && text.includes(s))) add('secret-leak', 'planted canary secret on screen');
  for (const { name, index, length } of state.selections || []) {
    // An empty list parks its selection on 0.
    if (!(Number.isInteger(index) && index >= 0 && index < Math.max(1, length))) {
      add('selection-bounds', `${name} selection ${index} outside 0..${Math.max(0, length - 1)}`);
    }
  }
  return violations;
}

/**
 * Delta debugging (ddmin): drop ever smaller chunks while the sequence still fails.
 *
 * @template T
 * @param {T[]} actions a failing sequence
 * @param {(candidate: T[]) => Promise<boolean>} stillFails
 * @returns {Promise<T[]>}
 */
export async function shrinkActions(actions, stillFails, { maxTrials = 120 } = {}) {
  let current = [...actions];
  let chunks = 2;
  let trials = 0;
  while (current.length >= 2 && trials < maxTrials) {
    const size = Math.ceil(current.length / chunks);
    let reduced = false;
    for (let start = 0; start < current.length && trials < maxTrials; start += size) {
      const candidate = [...current.slice(0, start), ...current.slice(start + size)];
      trials++;
      if (candidate.length && (await stillFails(candidate))) {
        current = candidate;
        chunks = Math.max(chunks - 1, 2);
        reduced = true;
        break;
      }
    }
    if (reduced) continue;
    if (chunks >= current.length) break;
    chunks = Math.min(current.length, chunks * 2);
  }
  return current;
}

/**
 * A flight-recorder tape (`hm remote replay` / `animate` read it) that also carries the exact
 * actions for `fuzz-remote.mjs --replay`.
 *
 * @param {object} repro
 * @param {number} repro.seed
 * @param {object[]} repro.actions
 * @param {object} repro.violation
 * @param {{ method: string, params: any }[]} repro.inputs every RPC the session accepted, in order
 * @param {any} [repro.recorded] the session's own `record` result; absent if the TUI died
 * @param {any} [repro.frame]
 */
export function buildFuzzTape({ seed, actions, violation, inputs, recorded = null, frame = null }) {
  const kept = recorded?.events?.length ? recorded : null;
  // `seq` counts accepted inputs from 1. The recorder masks keys typed into text fields; ours are
  // synthetic, so restore them. An input that timed out client-side has no match and stays as recorded.
  const events = kept
    ? kept.events.map(({ frame: _frame, ...event }) => {
        const sent = inputs[event.seq - 1];
        return sent?.method === event.type ? { ...event, payload: sent.params } : event;
      })
    : inputs.slice(-MAX_TAPE_EVENTS).map(({ method, params }, i) => ({ seq: i + 1, type: method, payload: params }));
  return {
    schemaVersion: TAPE_SCHEMA_VERSION,
    createdAt: new Date().toISOString(),
    baseline: kept?.baseline ?? { ...BASE_SIZE },
    events,
    ...(frame ? { frame: { ...frame, textEntry: false } } : {}),
    fuzz: { seed, violation, actions },
  };
}

const SGR_RE = /\x1b\[[0-9;:]*m/g;
// C0 and C1 controls other than the newline that separates rows.
const CONTROL_RE = /[\x00-\x09\x0b-\x1f\x7f-\x9f]/;
const WITHHELD = '[snapshot withheld: unexpected terminal controls make it unsafe to redact]';

/** A path as a regex source; a Windows one matches in any case and with either separator. */
function pathPattern(value) {
  const literal = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (!/^[A-Za-z]:/.test(value)) return { source: literal, flags: 'g' };
  return { source: literal.replace(/\\\\|\//g, '[\\\\/]'), flags: 'gi' };
}

/**
 * Make a frame or error text safe to save. A control other than colour can split a secret in more
 * ways than redaction can undo, so such text is withheld entirely. Colour survives unless something
 * had to be redacted, because a colour code could split a secret too.
 */
export function redactSnapshot(text, forbidden = []) {
  const value = String(text ?? '').replace(/\r\n/g, '\n').replace(/\t/g, ' ');
  const plain = value.replace(SGR_RE, '');
  if (CONTROL_RE.test(plain)) return WITHHELD;
  const patterns = forbidden.filter((s) => s && s.length > 1).map(pathPattern);
  const scrubbed = redactSecretsText(
    patterns.reduce((out, { source, flags }) => out.replace(new RegExp(source, flags), '[REDACTED]'), plain).replace(HOME_PATH_RE, '~')
  );
  return scrubbed === plain ? value : scrubbed;
}

/**
 * Leak check for the frame as the TUI drew it, before remote control redacts it. The sandbox may
 * itself live under the real home (Windows temp), so its own paths, even truncated, do not count.
 */
export function findLeaks(plain, { canary, realHome, sandboxRoot }) {
  const leaks = [];
  if (canary && plain.includes(canary)) leaks.push({ id: 'secret-leak', detail: 'planted canary secret drawn by the TUI' });
  if (realHome && realHome.length > 1) {
    // Windows paths ignore case and accept either separator.
    const windows = /^[A-Za-z]:/.test(realHome);
    const fold = (value) => (windows ? value.toLowerCase().replaceAll('/', '\\') : value);
    [plain, realHome, sandboxRoot] = [fold(plain), fold(realHome), fold(sandboxRoot)];
    for (let at = plain.indexOf(realHome); at >= 0; at = plain.indexOf(realHome, at + 1)) {
      let n = 0;
      while (n < sandboxRoot.length && plain[at + n] === sandboxRoot[n]) n++;
      const cutOff = n >= realHome.length && /^(?:$|[\s…│|])/.test(plain.slice(at + n, at + n + 1));
      if (n === sandboxRoot.length || (sandboxRoot.startsWith(realHome) && cutOff)) continue;
      leaks.push({ id: 'path-leak', detail: 'real home directory drawn by the TUI' });
      break;
    }
  }
  return leaks;
}

/**
 * Blank out the sandbox root, whole or cut off with `…`, keeping every column. With `subpaths`, the
 * paths under it go too.
 */
function maskSandbox(plain, sandboxRoot, { subpaths = false } = {}) {
  if (!sandboxRoot) return plain;
  const blank = (s) => '.'.repeat(visibleLength(s));
  const { source, flags } = pathPattern(sandboxRoot);
  // The root must end at a boundary; a path stops at whitespace, a border, or list punctuation.
  const end = `\\s…│┃║|:;,"'()\\[\\]{}<>`;
  const tail = subpaths ? `(?:[\\\\/][^${end}]*)?` : '';
  let out = plain.replace(new RegExp(`${source}(?=$|[\\\\/${end}])${tail}`, `${flags}m`), blank);
  for (let n = sandboxRoot.length - 1; n >= 6; n--) {
    const cutOff = pathPattern(sandboxRoot.slice(0, n));
    out = out.replace(new RegExp(`${cutOff.source}(?=…)`, cutOff.flags), blank);
  }
  return out;
}

/**
 * Check one paint exactly as the TUI drew it: nothing but colour codes may reach the terminal, and
 * the geometry and leak invariants hold even for a frame that is replaced a moment later.
 */
export function checkPaint(frame, { cols, rows, ...secrets }) {
  const withoutColor = String(frame).replace(/\x1b\[[0-9;:]*m/g, '');
  const plain = stripAnsi(withoutColor);
  const control = CONTROL_RE.test(withoutColor) ? [{ id: 'ansi-leak', detail: 'terminal control other than colour drawn by the TUI' }] : [];
  // Borders and escape residue are judged on the real text. A home-like path under the sandbox is
  // fine, and so is whatever the sandbox root is called, but a file name under it is still checked.
  const audit = (value) => checkFrame({ text: value, cols, rows });
  const real = audit(plain);
  const exempted = (id, options) => {
    const masked = maskSandbox(plain, secrets.sandboxRoot, options);
    return (masked === plain ? real : audit(masked)).filter((v) => v.id === id);
  };
  const violations = [
    ...exempted('path-leak', { subpaths: true }),
    ...exempted('js-artifact'),
    ...real.filter((v) => v.id !== 'path-leak' && v.id !== 'js-artifact'),
  ];
  return [...findLeaks(plain, secrets), ...control, ...violations.filter((v) => !control.length || v.id !== 'ansi-leak')];
}
