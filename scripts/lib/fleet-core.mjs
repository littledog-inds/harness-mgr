// Pure logic for scripts/fleet-contact-sheet.mjs (#445): argument parsing, the shared journey,
// capture redaction, cross-target/baseline diffs, and the self-contained HTML contact sheet.
import os from 'node:os';
import { sliceVisible, stripAnsi, visibleLength } from '../../src/ansi.js';
import { DEFAULT_BG, DEFAULT_FG, parseCells, renderAnsiToSvg } from '../../src/remote/ansi-render.js';
import { analyzeScreenGeometry } from '../../src/remote/geometry.js';
import { isLoopbackHost } from '../../src/remote/protocol.js';
import { redactSmokeText } from './smoke-remote-core.mjs';

export const FLEET_BUNDLE_SCHEMA = 'hm-fleet-bundle/1';

/** Navigation-only, with no text field: every target receives exactly these keys, in this order. */
export const FLEET_JOURNEY = Object.freeze(
  [
    { id: 'installed', title: 'Installed', keys: ['1'], expect: { activeTab: 'installed', activeModal: null } },
    { id: 'discover', title: 'Discover', keys: ['2'], expect: { activeTab: 'discover', activeModal: null } },
    { id: 'doctor', title: 'Doctor', keys: ['3'], expect: { activeTab: 'doctor', activeModal: null } },
    { id: 'ecosystem', title: 'Ecosystem', keys: ['4'], expect: { activeTab: 'ecosystem', activeModal: null } },
    { id: 'help', title: 'Help modal', keys: ['1', '?'], expect: { activeModal: 'help' } },
    { id: 'prefs', title: 'Preferences modal', keys: ['escape', 'P'], expect: { activeModal: 'settings' } },
    { id: 'closed', title: 'Modals dismissed', keys: ['escape'], expect: { activeModal: null } },
  ].map((step) => Object.freeze({ ...step, keys: Object.freeze(step.keys) }))
);

const DOCKER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const DISTRO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const ENV_VAR_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
// Labels become directory names, so Windows device names are out on every OS.
const WIN_DEVICE_RE = /^(?:con|prn|aux|nul|com\d|lpt\d)$/i;

export function formatFleetHelp() {
  return [
    'Usage:',
    '  node scripts/fleet-contact-sheet.mjs <targets...> [options]',
    '',
    'Targets (repeatable, combine freely; default: --local):',
    '  --local                     Sandboxed headless session on this machine',
    '  --wsl                       Headless session inside WSL (Windows only)',
    '  --distro <name>             WSL distro for the preceding --wsl',
    '  --url [label=]<url>         Attach to a running `hm remote spawn --http --full` session',
    '  --token-env <VAR>           Token env var for the preceding --url (default: HM_REMOTE_TOKEN)',
    '  --allow-insecure-http       Send tokens over plain http:// to a non-loopback --url',
    '  --docker [label=]<name>     Sandboxed session inside a running Linux container',
    '  --docker-hm <path>          hm inside the preceding --docker container (default: hm; *.js runs with node)',
    '',
    'Options:',
    '  --baseline <dir|file>       Earlier output directory (or bundle.json) to diff against',
    '  --out <dir>                 Output directory (default: new temp directory)',
    '  --viewport <COLSxROWS>      Terminal size used on every target (default: 110x32)',
    '  --skip-refresh              Skip the startup network refresh on --local and --docker',
    '  --png                       Also write PNG frames (needs a local Edge/Chrome/Chromium)',
    '  --fail-on-diff              Exit 1 when any difference is found',
    '  --json                      Print a JSON summary',
    '  --help                      Show this help',
    '',
    'Exit codes: 0 ok, 1 target failed (or differences with --fail-on-diff), 2 usage error.',
  ].join('\n');
}

/** @returns {{ error: string } | any} */
export function parseFleetArgs(argv) {
  const out = {
    targets: [],
    baseline: null,
    outDir: null,
    viewport: { cols: 110, rows: 32 },
    png: false,
    failOnDiff: false,
    allowInsecureHttp: false,
    skipRefresh: false,
    json: false,
    help: false,
    error: null,
  };
  const fail = (error) => ({ error });
  let last = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--png') out.png = true;
    else if (arg === '--fail-on-diff') out.failOnDiff = true;
    else if (arg === '--json') out.json = true;
    else if (arg === '--skip-refresh') out.skipRefresh = true;
    else if (arg === '--allow-insecure-http') out.allowInsecureHttp = true;
    else if (arg === '--local') out.targets.push((last = { kind: 'local', label: 'local' }));
    else if (arg === '--wsl') out.targets.push((last = { kind: 'wsl', label: 'wsl', distro: null }));
    else if (['--url', '--docker', '--distro', '--token-env', '--docker-hm', '--baseline', '--out', '--viewport'].includes(arg)) {
      const value = argv[++i];
      if (!value || value.startsWith('--')) return fail(`${arg} requires a value.`);
      if (arg === '--url' || arg === '--docker') {
        const kind = arg.slice(2);
        // `label=` is only a prefix when what follows is a whole target; URLs may contain `=` themselves.
        const m = (kind === 'url' ? /^([^=:/]+)=(https?:.*)$/i : /^([^=]+)=(.*)$/).exec(value);
        const label = m ? m[1] : null;
        const spec = m ? m[2] : value;
        if (label && (!LABEL_RE.test(label) || WIN_DEVICE_RE.test(label))) return fail(`Invalid target label "${label}".`);
        if (kind === 'url') {
          let parsed;
          try {
            parsed = new URL(spec);
          } catch {
            return fail('Invalid --url value. Expected [label=]http(s)://host:port.');
          }
          if (!['http:', 'https:'].includes(parsed.protocol)) return fail('--url must use http:// or https://.');
          const n = out.targets.filter((t) => t.kind === 'url').length + 1;
          out.targets.push((last = { kind, label: label || `url-${n}`, url: spec, tokenEnv: 'HM_REMOTE_TOKEN' }));
        } else {
          if (!DOCKER_NAME_RE.test(spec)) return fail(`Invalid --docker container name "${spec}".`);
          out.targets.push((last = { kind, label: label || `docker-${spec}`.slice(0, 32).replace(/\./g, '-'), container: spec, hmPath: 'hm' }));
        }
      } else if (arg === '--distro') {
        if (last?.kind !== 'wsl') return fail('--distro must follow --wsl.');
        if (!DISTRO_RE.test(value)) return fail(`Invalid --distro "${value}".`);
        last.distro = value;
      } else if (arg === '--token-env') {
        if (last?.kind !== 'url') return fail('--token-env must follow --url.');
        if (!ENV_VAR_RE.test(value)) return fail('--token-env expects an environment variable name.');
        last.tokenEnv = value;
      } else if (arg === '--docker-hm') {
        if (last?.kind !== 'docker') return fail('--docker-hm must follow --docker.');
        last.hmPath = value;
      } else if (arg === '--baseline') out.baseline = value;
      else if (arg === '--out') out.outDir = value;
      else {
        const m = /^(\d{2,3})x(\d{2,3})$/.exec(value);
        const cols = Number(m?.[1]);
        const rows = Number(m?.[2]);
        if (!m || cols < 60 || cols > 300 || rows < 18 || rows > 120) {
          return fail('--viewport expects COLSxROWS (cols 60..300, rows 18..120).');
        }
        out.viewport = { cols, rows };
      }
    } else {
      // Only the option name: `--token=<value>` must not reach a CI log.
      const name = arg.startsWith('-') ? ` "${arg.split('=')[0].slice(0, 40)}"` : '';
      return fail(`Unknown argument${name}. Tokens go in an environment variable named by --token-env. Run with --help for usage.`);
    }
  }
  if (out.targets.length === 0) out.targets.push({ kind: 'local', label: 'local' });
  const wsl = out.targets.filter((t) => t.kind === 'wsl');
  if (wsl.length > 1) {
    for (const t of wsl) if (t.distro) t.label = `wsl-${t.distro}`.slice(0, 32).replace(/\./g, '-');
  }
  const seen = new Set();
  for (const t of out.targets) {
    if (t.kind === 'url' && !out.allowInsecureHttp) {
      const { protocol, hostname } = new URL(t.url);
      if (protocol === 'http:' && !isLoopbackHost(hostname)) {
        return fail(`Target "${t.label}" would send its token in cleartext. Use https://, or pass --allow-insecure-http.`);
      }
    }
    const key = t.label.toLowerCase();
    if (seen.has(key)) return fail(`Duplicate target label "${t.label}". Use label=value to tell targets apart.`);
    seen.add(key);
  }
  return out;
}

// Only color/weight (SGR) sequences are kept: OSC-8 links and the like carry text no redactor sees.
function keepOnlySgr(ansi) {
  return String(ansi || '')
    .replace(/\r\n?/g, '\n')
    .replace(/(?:\x1b[\]P^_X]|[\x90\x98\x9d-\x9f])[\s\S]*?(?:\x07|\x9c|\x1b\\|$)/g, '')
    .replace(/\x9b[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\[(?![0-9;]*m)[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b(?!\[[0-9;]*m)[\s\S]?/g, '')
    .replace(/[\x00-\x08\x0b-\x1a\x1c-\x1f\x7f-\x9f]/g, '');
}

const BORDER_SPLIT_RE = /([|│┃║])/;

function fitWidth(text, width) {
  const cut = visibleLength(text) > width ? stripAnsi(sliceVisible(text, 0, width)) : text;
  return cut + ' '.repeat(Math.max(0, width - visibleLength(cut)));
}

/** Shorten redaction markers until the segment fits, so the text after them survives. */
function shrinkMarkers(text, width) {
  let excess = visibleLength(text) - width;
  return text.replace(/<REDACTED>|\[REDACTED\]|<user>/g, (marker) => {
    const by = Math.max(0, Math.min(excess, marker.length - 1));
    excess -= by;
    return by ? '*'.repeat(marker.length - by) : marker;
  });
}

/** Keep every border on its column: each segment of a redacted row takes the width it had before. */
function fitRedactedRow(before, after) {
  const a = before.split(BORDER_SPLIT_RE);
  const b = after.split(BORDER_SPLIT_RE);
  const fit = (part, original) => fitWidth(shrinkMarkers(part, visibleLength(original)), visibleLength(original));
  if (a.length !== b.length) return fit(after, before);
  return b.map((part, i) => (part === a[i] ? part : fit(part, a[i]))).join('');
}

/** Fold SGR parameters into one slot per attribute, so the restore sequence stays short. */
function applyStyle(slots, params) {
  const codes = params.split(';').map(Number);
  for (let i = 0; i < codes.length; i++) {
    const n = codes[i];
    if (n === 0) slots.clear();
    else if (n === 1 || n === 2 || n === 4 || n === 7) slots.set(n, n);
    else if (n === 22) [1, 2].forEach((k) => slots.delete(k));
    else if (n === 24) slots.delete(4);
    else if (n === 27) slots.delete(7);
    else if (n === 39) slots.delete('fg');
    else if (n === 49) slots.delete('bg');
    else if ((n >= 30 && n <= 37) || (n >= 90 && n <= 97)) slots.set('fg', n);
    else if ((n >= 40 && n <= 47) || (n >= 100 && n <= 107)) slots.set('bg', n);
    else if (n === 38 || n === 48) {
      const length = codes[i + 1] === 5 ? 3 : codes[i + 1] === 2 ? 5 : 1;
      slots.set(n === 38 ? 'fg' : 'bg', codes.slice(i, i + length).join(';'));
      i += length - 1;
    }
  }
}

/**
 * Redact an ANSI frame. The whole frame is redacted at once so multi-line secrets (PEM blocks) are seen;
 * a line that needs redaction loses its colors, and if lines merge the whole frame goes plain.
 */
export function redactAnsiFrame(ansi, redactOpts = {}) {
  const raw = keepOnlySgr(ansi);
  const plain = stripAnsi(raw);
  const safe = redactText(plain, redactOpts);
  if (safe === plain) return raw;
  const lines = raw.split('\n');
  const before = plain.split('\n');
  const after = safe.split('\n');
  if (after.length !== before.length || lines.length !== before.length) return safe;
  const slots = new Map(); // the style in effect
  const restore = () => (slots.size ? `\x1b[${[...slots.values()].join(';')}m` : '');
  return lines
    .map((line, i) => {
      const entering = slots.size > 0;
      for (const [, params] of line.matchAll(/\x1b\[([0-9;]*)m/g)) applyStyle(slots, params);
      if (after[i] === before[i]) return line;
      const row = fitRedactedRow(before[i], after[i]);
      // The row itself goes plain, but the rows below must start in the same style as before.
      return entering || line.includes('\x1b') ? `\x1b[0m${row}\x1b[0m${restore()}` : row;
    })
    .join('\n');
}

function redactDeep(value, redactOpts) {
  if (typeof value === 'string') return redactText(value, redactOpts);
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, redactOpts));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [redactSmokeText(k, { ...redactOpts, hosts: [] }), redactDeep(v, redactOpts)])
    );
  }
  return value;
}

/**
 * `redactSmokeText` plus hostnames. A hostname can be a short common string, so it only matches as a
 * whole name (never inside a word), and never in property names.
 */
export function redactText(text, { hosts = [], ...opts } = {}) {
  return hosts.filter(Boolean).reduce((out, host) => {
    const literal = host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return out.replace(new RegExp(`(?<![A-Za-z0-9_-])${literal}(?![A-Za-z0-9_-])`, 'gi'), '<REDACTED>');
  }, redactSmokeText(text, opts));
}

/** Drop machine identifiers from a state payload, then redact every string in it. */
export function redactState(state, redactOpts = {}) {
  const { pid: _pid, environmentId: _env, ...rest } = state && typeof state === 'object' ? state : {};
  return redactDeep(rest, redactOpts);
}

export function hostRedactTokens(extra = []) {
  const host = os.hostname();
  return [host, host.split('.')[0], ...extra].filter((t) => typeof t === 'string' && t.length >= 4 && t !== 'localhost');
}

/** Mask values that change between any two runs, so they do not read as differences. */
function maskVolatile(text) {
  return String(text)
    .replace(/\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?)?/g, '<time>')
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, '<time>')
    .replace(/\b\d+(?:\.\d+)?\s?(?:ms|s|m|h|d) ago\b/g, '<ago>')
    .replace(/\bPID \d+/g, 'PID <n>')
    .replace(/[⠀-⣿]/g, '⠀');
}

const plainRows = (ansi) => maskVolatile(stripAnsi(String(ansi || ''))).split('\n').map((l) => l.trimEnd());

const GLYPH_RE = /[←-⇿⌀-⏿─-➿⬀-⯿-\u{1F300}-\u{1FAFF}]/gu;
const glyphSet = (rows) => new Set(rows.join('\n').match(GLYPH_RE) || []);

const truncatedRows = (rows) => rows.flatMap((line, i) => (/…|\.\.\.(?=\s*(?:[|│]|$))/.test(line) ? [i] : []));

const show = (v) => (v === undefined || v === null || v === '' ? 'none' : String(v));
const sample = (list) => `${list.slice(0, 6).join(', ')}${list.length > 6 ? ` (+${list.length - 6} more)` : ''}`;

function diffState(ref, other) {
  const diffs = [];
  const add = (kind, detail) => diffs.push({ kind, detail });
  for (const key of ['activeTab', 'activeModal', 'listLength', 'selectedIndex', 'loading']) {
    if (show(ref[key]) !== show(other[key])) add('state', `${key}: ${show(ref[key])} -> ${show(other[key])}`);
  }
  const tabs = (s) => (s.visibleTabs || []).map((t) => t.label || t.id).join(', ');
  if (tabs(ref) !== tabs(other)) add('action', `tabs: [${tabs(ref)}] -> [${tabs(other)}]`);
  for (const group of ['counts', 'doctorSummary']) {
    const keys = new Set([...Object.keys(ref[group] || {}), ...Object.keys(other[group] || {})]);
    for (const k of keys) {
      if (show(ref[group]?.[k]) !== show(other[group]?.[k])) {
        add('state', `${group}.${k}: ${show(ref[group]?.[k])} -> ${show(other[group]?.[k])}`);
      }
    }
  }
  const items = (s) => new Map((s.visibleItems || []).map((it) => [it.id || it.name, it]));
  const a = items(ref);
  const b = items(other);
  const onlyRef = [...a.keys()].filter((k) => !b.has(k));
  const onlyOther = [...b.keys()].filter((k) => !a.has(k));
  if (onlyRef.length) add('items', `missing items: ${sample(onlyRef)}`);
  if (onlyOther.length) add('items', `extra items: ${sample(onlyOther)}`);
  const badges = [...a].flatMap(([k, it]) =>
    b.has(k) && show(it.health) !== show(b.get(k).health) ? [`${k}: ${show(it.health)} -> ${show(b.get(k).health)}`] : []
  );
  if (badges.length) add('badge', sample(badges));
  return diffs;
}

/** What the cell looks like once defaults and inverse are resolved. A space shows no glyph, only fills. */
function cellLook(ch, style) {
  const own = [style.fg || DEFAULT_FG, style.bg || DEFAULT_BG];
  const [fg, bg] = style.inverse ? [own[1], own[0]] : own;
  const blank = ch === ' ';
  const underline = !!style.underline;
  return JSON.stringify([blank && !underline ? null : fg, bg, !blank && !!style.bold, !blank && !!style.dim, underline]);
}

const BLANK_CELL = { ch: ' ', look: cellLook(' ', {}) };

/** Rows of one entry per terminal column. The frame is parsed whole so colors carry across newlines. */
function toGrid(ansi) {
  return parseCells(ansi).map((row) =>
    row.flatMap(({ ch, width, style }) => {
      const look = cellLook(ch, style);
      return Array.from({ length: width }, (_, i) => ({ ch: i ? `${ch}+${i}` : ch, look }));
    })
  );
}

function countColumns(left = [], right = [], key) {
  let n = 0;
  for (let c = 0; c < Math.max(left.length, right.length); c++) {
    if ((left[c] || BLANK_CELL)[key] !== (right[c] || BLANK_CELL)[key]) n++;
  }
  return n;
}

/**
 * Compare two captures of the same step. `rows` lists the 0-based screen rows to highlight.
 * @returns {{ diffs: Array<{kind: string, detail: string}>, rows: number[], changedCells: number }}
 */
export function diffScreens(ref, other, viewport = {}) {
  const a = plainRows(ref.ansi);
  const b = plainRows(other.ansi);
  const diffs = diffState(ref.state || {}, other.state || {});

  const textA = toGrid(a.join('\n'));
  const textB = toGrid(b.join('\n'));
  const gridA = toGrid(ref.ansi || '');
  const gridB = toGrid(other.ansi || '');
  // Colors are compared wherever both frames show the same character, so a changing clock hides only itself.
  const restyled = (left = [], right = []) =>
    Array.from({ length: Math.max(left.length, right.length) }).some((_, c) => {
      const x = left[c] || BLANK_CELL;
      const y = right[c] || BLANK_CELL;
      return x.ch === y.ch && x.look !== y.look;
    });
  const textRows = [];
  const styleRows = [];
  let changedCells = 0;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] || '') !== (b[i] || '')) {
      textRows.push(i);
      changedCells += countColumns(textA[i], textB[i], 'ch');
    } else if (restyled(gridA[i], gridB[i])) {
      styleRows.push(i);
    }
  }
  if (textRows.length) diffs.push({ kind: 'text', detail: `${textRows.length} row(s) differ (${changedCells} cell(s))` });
  if (styleRows.length) diffs.push({ kind: 'style', detail: `${styleRows.length} row(s) differ in color or weight only` });

  const footer = (rows) => [...rows].reverse().find((l) => l.trim())?.trim() || '';
  if (footer(a) !== footer(b)) diffs.push({ kind: 'action', detail: `footer actions: "${footer(a)}" -> "${footer(b)}"` });

  const cutA = truncatedRows(a);
  const cutB = truncatedRows(b);
  if (cutA.join() !== cutB.join()) {
    diffs.push({ kind: 'truncation', detail: `truncated rows: ${cutA.length} -> ${cutB.length} (rows ${sample(cutB.map((r) => r + 1)) || 'none'})` });
  }
  const geometry = (ansi) => analyzeScreenGeometry(stripAnsi(String(ansi || '')), viewport).ok;
  if (geometry(ref.ansi) !== geometry(other.ansi)) {
    diffs.push({ kind: 'layout', detail: `geometry audit: ${geometry(ref.ansi) ? 'ok' : 'broken'} -> ${geometry(other.ansi) ? 'ok' : 'broken'}` });
  }

  const glyphsA = glyphSet(a);
  const glyphsB = glyphSet(b);
  const missing = [...glyphsA].filter((g) => !glyphsB.has(g));
  if (missing.length) {
    diffs.push({ kind: 'glyph', detail: `missing glyphs: ${sample(missing.map((g) => `${g} U+${g.codePointAt(0).toString(16).toUpperCase()}`))}` });
  }
  if (b.join('').includes('�') && !a.join('').includes('�')) {
    diffs.push({ kind: 'glyph', detail: 'replacement character U+FFFD on screen' });
  }

  return { diffs, rows: [...textRows, ...styleRows].sort((x, y) => x - y), changedCells };
}

/**
 * Cross-target diffs use the first target that captured the step as reference; baseline diffs match by label.
 */
export function compareFleet(bundle, baseline = null) {
  const crossTarget = [];
  const regressions = [];
  const missingBaseline = [];
  let baselineCompared = 0;
  const unreached = bundle.targets.flatMap((t) =>
    Object.entries(t.unreached || {}).map(([step, reason]) => ({ step, target: t.label, reason }))
  );
  for (const step of bundle.journey) {
    const captured = bundle.targets.filter((t) => t.screens[step.id]);
    const [ref, ...rest] = captured;
    for (const target of rest) {
      const res = diffScreens(ref.screens[step.id], target.screens[step.id], bundle.viewport);
      if (res.diffs.length) crossTarget.push({ step: step.id, reference: ref.label, target: target.label, ...res });
    }
    if (!baseline) continue;
    for (const target of captured) {
      const before = baseline.targets.find((t) => t.label === target.label)?.screens[step.id];
      if (!before) {
        missingBaseline.push({ step: step.id, target: target.label });
        continue;
      }
      baselineCompared++;
      const res = diffScreens(before, target.screens[step.id], bundle.viewport);
      if (res.diffs.length) regressions.push({ step: step.id, target: target.label, ...res });
    }
  }
  return {
    crossTarget,
    baseline: regressions,
    missingBaseline,
    baselineCompared,
    unreached,
    total: crossTarget.length + regressions.length + unreached.length,
  };
}

const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** A frame may not be larger than the terminal it claims to come from. */
export function checkFrame(ansi, { cols, rows }) {
  const fits = () => {
    if (ansi.length > cols * rows * 64) return false;
    const lines = stripAnsi(ansi.replace(/\r\n?/g, '\n')).replace(/\n$/, '').split('\n', rows + 1);
    return lines.length <= rows && lines.every((line) => visibleLength(line) <= cols);
  };
  if (typeof ansi !== 'string' || !fits()) throw new Error(`Screen frame does not fit ${cols}x${rows}.`);
  return ansi;
}

const isScalar = (v) => v === null || ['string', 'number', 'boolean', 'undefined'].includes(typeof v);
const isFlat = (v) => isRecord(v) && Object.values(v).every(isScalar);

/** Reject state shapes and values `diffState` cannot read, from a baseline file or a live target. */
export function checkState(state) {
  const ok =
    state === undefined ||
    (isRecord(state) &&
      ['activeTab', 'activeModal', 'listLength', 'selectedIndex', 'loading'].every((k) => isScalar(state[k])) &&
      ['visibleTabs', 'visibleItems'].every((k) => state[k] === undefined || (Array.isArray(state[k]) && state[k].every(isFlat))) &&
      ['counts', 'doctorSummary'].every((k) => state[k] === undefined || state[k] === null || isFlat(state[k])));
  if (!ok) throw new Error('Malformed screen state.');
  return state;
}

/** Validate an untrusted baseline bundle and re-redact it; nothing from it is trusted as markup. */
export function parseBaselineBundle(raw, redactOpts = {}) {
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error('Baseline bundle is not valid JSON.');
  }
  if (data?.schema !== FLEET_BUNDLE_SCHEMA || !Array.isArray(data.targets)) {
    throw new Error(`Baseline is not a ${FLEET_BUNDLE_SCHEMA} bundle.`);
  }
  const { cols, rows } = data.viewport || {};
  if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || cols > 500 || rows < 1 || rows > 200) {
    throw new Error('Baseline bundle has no usable viewport.');
  }
  return {
    viewport: { cols, rows },
    appVersion: redactText(String(data.appVersion || '?'), redactOpts),
    targets: data.targets
      .filter((t) => t && typeof t.label === 'string' && t.screens && typeof t.screens === 'object')
      .map((t) => ({
        label: t.label,
        appVersion: redactText(String(t.appVersion || data.appVersion || '?'), redactOpts),
        screens: Object.fromEntries(
          Object.entries(t.screens)
            .filter(([, s]) => typeof s?.ansi === 'string')
            .map(([id, s]) => [id, { ansi: redactAnsiFrame(checkFrame(s.ansi, { cols, rows }), redactOpts), state: redactState(checkState(s.state), redactOpts) }])
        ),
      })),
  };
}

const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** SVG frame with translucent bars over the differing rows (geometry mirrors `renderAnsiToSvg`). */
export function highlightedSvg(ansi, viewport, rows = []) {
  const svg = renderAnsiToSvg(ansi, viewport);
  const bars = rows
    .map((r) => `<rect x="0" y="${12 + r * 18}" width="100%" height="18" fill="#f5a623" opacity="0.22"/>`)
    .join('');
  return bars ? svg.replace(/<\/svg>\s*$/, `${bars}</svg>\n`) : svg;
}

const diffList = (entries) =>
  entries.length
    ? `<ul>${entries.flatMap((e) => e.diffs.map((d) => `<li><b>${esc(d.kind)}</b> ${esc(d.detail)}</li>`)).join('')}</ul>`
    : '';

/** One self-contained page: no scripts, no external requests. */
export function renderContactSheet(bundle, report, baseline = null) {
  const sections = bundle.journey.map((step) => {
    const figures = bundle.targets.map((target) => {
      const screen = target.screens[step.id];
      const cross = report.crossTarget.filter((d) => d.step === step.id && d.target === target.label);
      const regress = report.baseline.filter((d) => d.step === step.id && d.target === target.label);
      const before = baseline?.targets.find((t) => t.label === target.label)?.screens[step.id];
      const current = screen
        ? `${highlightedSvg(screen.ansi, bundle.viewport, cross[0]?.rows)}${
            screen.settled === false ? '<p class="warn">Captured before the screen went idle.</p>' : ''
          }${cross.length ? `<p class="warn">Differs from ${esc(cross[0].reference)}:</p>${diffList(cross)}` : ''}`
        : `<p class="fail">No capture: ${esc(target.unreached?.[step.id] || target.error || 'target failed')}</p>`;
      const past = !baseline
        ? ''
        : before
          ? `<h4>Baseline v${esc(baseline.targets.find((t) => t.label === target.label)?.appVersion || baseline.appVersion)}</h4>${highlightedSvg(before.ansi, bundle.viewport, regress[0]?.rows)}${
              regress.length ? `<p class="warn">Changed since baseline:</p>${diffList(regress)}` : screen ? '<p class="ok">Unchanged since baseline.</p>' : ''
            }`
          : '<h4>Baseline</h4><p class="warn">No baseline capture for this target and step.</p>';
      return `<figure><figcaption>${esc(target.label)} · ${esc(target.os || target.kind)}</figcaption>${current}${past}</figure>`;
    });
    return `<section id="${esc(step.id)}"><h2>${esc(step.title)} <small>keys: ${esc(step.keys.join(' '))}</small></h2><div class="row">${figures.join('')}</div></section>`;
  });
  const summary = bundle.targets
    .map(
      (t) =>
        `<li><b>${esc(t.label)}</b> ${esc(t.kind)} · ${esc(t.os || 'unknown OS')} · v${esc(t.appVersion || '?')} · ${
          t.error ? `<span class="fail">failed: ${esc(t.error)}</span>` : '<span class="ok">captured</span>'
        }</li>`
    )
    .join('');
  return [
    '<!doctype html>',
    '<html lang="en"><head><meta charset="utf-8">',
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'">',
    '<title>hm fleet contact sheet</title>',
    '<style>body{background:#0b0d10;color:#d8dee9;font:14px system-ui,sans-serif;margin:24px}.row{display:flex;gap:16px;overflow-x:auto;align-items:flex-start}figure{margin:0;flex:0 0 min(640px,90vw)}figure svg{width:100%;height:auto;display:block}figcaption{font-weight:700;margin-bottom:6px}.warn{color:#f5a623}.fail{color:#ff6b6b}.ok{color:#7bd88f}li{overflow-wrap:anywhere}</style>',
    '</head><body>',
    `<h1>hm fleet contact sheet</h1><p>v${esc(bundle.appVersion)} · ${bundle.viewport.cols}x${bundle.viewport.rows} · ${esc(bundle.createdAt)} · ${report.crossTarget.length} cross-target diff(s) · ${
      baseline ? `${report.baseline.length} baseline diff(s)` : 'no baseline'
    }</p><ul>${summary}</ul>`,
    ...sections,
    '</body></html>',
    '',
  ].join('\n');
}

/** Remote text goes into the Markdown report as a code span, so it cannot become a link or image. */
function mdLiteral(value) {
  const text = String(value).replace(/\s+/g, ' ');
  const fence = '`'.repeat(Math.max(0, ...(text.match(/`+/g) || []).map((run) => run.length)) + 1);
  return `${fence} ${text} ${fence}`;
}

export function formatDiffMarkdown(bundle, report) {
  const lines = ['# hm fleet diff report', '', `Version ${bundle.appVersion}, ${bundle.viewport.cols}x${bundle.viewport.rows}.`, ''];
  for (const t of bundle.targets) lines.push(`- ${t.label} (${t.kind}): ${t.error ? `failed: ${mdLiteral(t.error)}` : 'captured'}`);
  for (const [title, entries] of [['Cross-target differences', report.crossTarget], ['Changes since baseline', report.baseline]]) {
    lines.push('', `## ${title}`, '');
    if (!entries.length) lines.push('None.');
    for (const e of entries) {
      lines.push(`- \`${e.step}\` ${e.reference ? `${e.reference} vs ` : ''}${e.target}`);
      for (const d of e.diffs) lines.push(`  - ${d.kind}: ${mdLiteral(d.detail)}`);
    }
  }
  if (report.unreached.length) {
    lines.push('', '## Screens not reached', '', ...report.unreached.map((u) => `- \`${u.step}\` ${u.target}: ${mdLiteral(u.reason)}`));
  }
  if (report.missingBaseline.length) {
    lines.push('', '## No baseline capture', '', ...report.missingBaseline.map((m) => `- \`${m.step}\` ${m.target}`));
  }
  return `${lines.join('\n')}\n`;
}
