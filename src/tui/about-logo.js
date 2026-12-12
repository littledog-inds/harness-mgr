// littledog industries Chihuahua portrait for the About modal (#733).
// Pure: no I/O, no timers, no globals. The caller picks the color mode and the animation tick.

/** Visible width of every logo line, in terminal columns. */
export const ABOUT_LOGO_WIDTH = 22;
/** Ticks in one animation loop; the TUI advances one tick per `ABOUT_LOGO_TICK_MS`. */
export const ABOUT_LOGO_CYCLE = 40;
export const ABOUT_LOGO_TICK_MS = 250;
/** Sprite frames: the shimmer is an overlay on the wordmark, not a separate sprite. */
export const ABOUT_LOGO_FRAMES = Object.freeze(['base', 'blink', 'perk']);

const WORDMARK = 'littledog industries';
const SHIMMER_SPAN = 3;
const SHIMMER_TICKS = 12;

/** @type {Record<string, [number, number, number]>} */
const PALETTE = {
  '.': [5, 57, 66], // deep teal #053942
  T: [200, 149, 90], // warm tan
  C: [243, 221, 181], // cream muzzle and chest
  P: [226, 160, 146], // inner ear
  E: [27, 22, 20], // eye
  W: [250, 250, 245], // eye glint
  N: [42, 26, 20], // nose
};
const WORDMARK_RGB = PALETTE.C;
/** @type {[number, number, number]} */
const SHIMMER_RGB = [255, 255, 255];

// 22 x 16 pixels, facing right; two pixel rows share one half-block cell row.
const BASE = Object.freeze([
  '......................',
  '..TT..................',
  '..TPT.................',
  '..TPPT................',
  '..TPPPT..TTTTT........',
  '...TPPPTTTTTTTTT......',
  '...TTPPTTTTTTTTTT.....',
  '....TTTTTTTTTTTTTT....',
  '....TTTTTTTTTEETTTT...',
  '....TTTTTTTTEWETTTTC..',
  '.....TTTTTTTTEETTCCCCN',
  '.....TTTTTTTTTTCCCCCCN',
  '......TTTTTTTCCCCCC...',
  '......TTTTTTCCCC......',
  '.......TTTTCCCC.......',
  '.......TTTCCCCCC......',
]);

/** @param {readonly string[]} rows @param {Array<[number, number, string]>} edits */
function edit(rows, edits) {
  const grid = rows.map((r) => r.split(''));
  for (const [y, x, px] of edits) grid[y][x] = px;
  return Object.freeze(grid.map((r) => r.join('')));
}

const SPRITES = Object.freeze({
  base: BASE,
  // Upper lid closes; the lower eye row stays dark as the closed-eye line.
  blink: edit(BASE, [[8, 13, 'T'], [8, 14, 'T'], [9, 12, 'T'], [9, 13, 'T'], [9, 14, 'T']]),
  // Ear tip rises 1px and the nose lifts 1px.
  perk: edit(BASE, [[0, 2, 'T'], [9, 21, 'N'], [11, 21, '.']]),
});

const ASCII_ART = Object.freeze([
  '  /\\                  ',
  ' /  \\_____            ',
  ' \\  /     `--.        ',
  '  \\/   (o)    `-.__   ',
  '  |            ___ o) ',
  '   \\     __.--\'   `\'  ',
  '    \\   (             ',
  '     `--\'             ',
  ` ${WORDMARK} `,
]);

/** Height of every logo variant, in lines. */
export const ABOUT_LOGO_HEIGHT = ASCII_ART.length;

/**
 * Which sprite and shimmer column a tick shows. Most ticks are idle, so the TUI repaints only
 * when `aboutLogoFrameKey` changes.
 * @param {number} tick
 * @returns {{ sprite: 'base' | 'blink' | 'perk', shimmer: number | null }}
 */
export function aboutLogoFrame(tick) {
  const t = ((Math.floor(Number(tick) || 0) % ABOUT_LOGO_CYCLE) + ABOUT_LOGO_CYCLE) % ABOUT_LOGO_CYCLE;
  // Tick 0 is the clean static frame that reduced motion pins.
  const shimmer = t >= 1 && t <= SHIMMER_TICKS ? (t - 1) * 2 - (SHIMMER_SPAN - 1) : null;
  if (t === 18 || t === 34) return { sprite: 'blink', shimmer };
  if (t === 26 || t === 27) return { sprite: 'perk', shimmer };
  return { sprite: 'base', shimmer };
}

/** @param {number} tick */
export function aboutLogoFrameKey(tick) {
  const f = aboutLogoFrame(tick);
  return `${f.sprite}:${f.shimmer ?? '-'}`;
}

const CUBE_LEVELS = [0, 95, 135, 175, 215, 255];

/**
 * Nearest xterm-256 index: the 6x6x6 color cube, or the 24-step gray ramp for near-neutral colors.
 * @param {[number, number, number]} rgb
 */
export function rgbTo256(rgb) {
  const [r, g, b] = rgb.map((v) => Math.max(0, Math.min(255, Math.round(Number(v) || 0))));
  const q = (v) => (v < 48 ? 0 : v < 115 ? 1 : Math.floor((v - 35) / 40));
  const dist = (x, y, z) => (r - x) ** 2 + (g - y) ** 2 + (b - z) ** 2;
  const [qr, qg, qb] = [q(r), q(g), q(b)];
  const cubeDist = dist(CUBE_LEVELS[qr], CUBE_LEVELS[qg], CUBE_LEVELS[qb]);
  const grayStep = Math.max(0, Math.min(23, Math.round(((r + g + b) / 3 - 8) / 10)));
  const gray = 8 + grayStep * 10;
  // Only near-neutral colors may fall to the gray ramp, so the teal stays teal.
  const neutral = Math.max(r, g, b) - Math.min(r, g, b) < 24;
  return neutral && dist(gray, gray, gray) < cubeDist ? 232 + grayStep : 16 + 36 * qr + 6 * qg + qb;
}

/** @param {'truecolor' | '256'} mode @param {[number, number, number]} rgb */
function fg(mode, rgb) {
  return mode === 'truecolor' ? `38;2;${rgb.join(';')}` : `38;5;${rgbTo256(rgb)}`;
}
/** @param {'truecolor' | '256'} mode @param {[number, number, number]} rgb */
function bg(mode, rgb) {
  return mode === 'truecolor' ? `48;2;${rgb.join(';')}` : `48;5;${rgbTo256(rgb)}`;
}

/**
 * Emit `cells` as one line, writing an SGR only when the style changes.
 * @param {Array<{ sgr: string, ch: string }>} cells
 */
function joinCells(cells) {
  let out = '';
  let last = '';
  for (const { sgr, ch } of cells) {
    if (sgr !== last) {
      out += `\x1b[0;${sgr}m`;
      last = sgr;
    }
    out += ch;
  }
  return `${out}\x1b[0m`;
}

/** @param {readonly string[]} sprite @param {'truecolor' | '256'} mode */
function renderSprite(sprite, mode) {
  const lines = [];
  const back = PALETTE['.'];
  for (let y = 0; y < sprite.length; y += 2) {
    const cells = [];
    for (let x = 0; x < ABOUT_LOGO_WIDTH; x++) {
      const top = sprite[y][x];
      const bottom = sprite[y + 1]?.[x] ?? '.';
      if (top === bottom) {
        cells.push(top === '.' ? { sgr: bg(mode, back), ch: ' ' } : { sgr: `${fg(mode, PALETTE[top])};${bg(mode, back)}`, ch: '█' });
      } else if (top === '.') {
        cells.push({ sgr: `${fg(mode, PALETTE[bottom])};${bg(mode, back)}`, ch: '▄' });
      } else {
        cells.push({ sgr: `${fg(mode, PALETTE[top])};${bg(mode, PALETTE[bottom])}`, ch: '▀' });
      }
    }
    lines.push(joinCells(cells));
  }
  return lines;
}

/** @param {'truecolor' | '256'} mode @param {number | null} shimmer */
function renderWordmark(mode, shimmer) {
  const text = ` ${WORDMARK} `;
  const base = `3;${fg(mode, WORDMARK_RGB)};${bg(mode, PALETTE['.'])}`;
  const lit = `1;3;${fg(mode, SHIMMER_RGB)};${bg(mode, PALETTE['.'])}`;
  return joinCells(
    [...text].map((ch, x) => {
      const i = x - 1; // column inside the wordmark
      const on = shimmer !== null && ch !== ' ' && i >= shimmer && i < shimmer + SHIMMER_SPAN;
      return { sgr: on ? lit : base, ch };
    })
  );
}

/**
 * Render the logo. `ascii` is plain printable ASCII with no escapes, for `--ascii` and `NO_COLOR`.
 * Every line is exactly `ABOUT_LOGO_WIDTH` columns wide and there are `ABOUT_LOGO_HEIGHT` lines.
 * @param {{ mode: 'truecolor' | '256' | 'ascii', tick?: number }} opts
 * @returns {string[]}
 */
export function renderAboutLogo({ mode, tick = 0 }) {
  if (mode !== 'truecolor' && mode !== '256') return [...ASCII_ART];
  const { sprite, shimmer } = aboutLogoFrame(tick);
  return [...renderSprite(SPRITES[sprite], mode), renderWordmark(mode, shimmer)];
}
