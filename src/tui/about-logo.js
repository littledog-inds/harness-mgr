// littledog industries Chihuahua portrait for the About modal (#733, #1015).
// Pure: no I/O, no timers, no globals. The caller picks the color mode and the animation tick.

/** Visible width of every logo line, in terminal columns. */
export const ABOUT_LOGO_WIDTH = 28;
/** Ticks in one animation loop; the TUI advances one tick per `ABOUT_LOGO_TICK_MS`. */
export const ABOUT_LOGO_CYCLE = 40;
export const ABOUT_LOGO_TICK_MS = 250;
/** Sprite frames: the shimmer is an overlay on the wordmark, not a separate sprite. */
export const ABOUT_LOGO_FRAMES = Object.freeze(['base', 'blink', 'perk']);

const WORDMARK = 'littledog industries';
const SHIMMER_SPAN = 3;
const SHIMMER_TICKS = 12;

// 2x2 Unicode Quadrant Block glyphs indexed by 4-bit mask (bit 0=TL, 1=TR, 2=BL, 3=BR).
const QUAD_GLYPHS = Object.freeze([
  ' ', '▘', '▝', '▀',
  '▖', '▌', '▞', '▛',
  '▗', '▚', '▐', '▜',
  '▄', '▙', '▟', '█',
]);

/** @type {Record<string, [number, number, number]>} */
const PALETTE = {
  '.': [2, 56, 68],
  'A': [22, 13, 10],
  'B': [252, 245, 234],
  'C': [202, 122, 60],
  'D': [77, 111, 109],
  'E': [182, 180, 164],
  'F': [255, 176, 94],
  'G': [146, 72, 29],
  'H': [46, 73, 71],
  'I': [247, 211, 169],
  'J': [138, 125, 96],
  'K': [82, 38, 7],
  'L': [108, 99, 72],
  'M': [236, 184, 130],
  'N': [216, 157, 95],
  'O': [172, 95, 41],
  'P': [6, 49, 52],
  'Q': [82, 64, 49],
  'R': [138, 152, 134],
  'S': [233, 151, 76],
  'T': [248, 222, 192],
  'U': [59, 82, 72],
  'V': [33, 82, 92],
  'W': [159, 118, 55],
  'X': [252, 196, 132],
  'Y': [169, 138, 94],
  'Z': [107, 46, 16],
  'a': [99, 130, 129],
  'b': [235, 159, 87],
  'c': [0, 4, 31],
  'd': [253, 237, 208],
  'e': [209, 194, 166],
  'f': [135, 110, 78],
  'g': [248, 203, 152],
  'h': [130, 85, 51],
  'i': [156, 122, 80],
  'j': [21, 60, 62],
  'k': [240, 173, 107],
  'l': [42, 60, 55],
  'm': [185, 107, 50],
  'n': [188, 139, 81],
  'o': [159, 84, 38],
  'p': [218, 138, 69],
  'q': [127, 123, 100],
  'r': [82, 85, 64],
  's': [54, 91, 96],
  't': [247, 165, 90],
  'u': [0, 0, 9],
};
/** @type {[number, number, number]} */
const BG_TEAL = PALETTE['.'];
/** @type {[number, number, number]} */
const CONTOUR_RGB = [42, 126, 134];
/** @type {[number, number, number]} */
const RULE_RGB = [52, 118, 126];
/** @type {[number, number, number]} */
const WORDMARK_RGB = [247, 234, 181];
/** @type {[number, number, number]} */
const SHIMMER_RGB = [255, 255, 255];

// 56 x 26 cropped Chihuahua bust facing left (matching the official littledog-inds avatar);
// each 2x2 subpixel block maps to one optimal Unicode quadrant cell (13 portrait rows +
// 1 teal hairline divider + 1 italic wordmark row = 15 lines total).
const BASE = Object.freeze([
  "............................................ULinYU......",
  ".........................................HibtpCmtN......",
  ".......................................rNFSOGGGGmk......",
  ".....................................rNFpoGooooGCN......",
  "...................................lnFtOGooooooGti......",
  "........................rl........LFFpGGoooooooOFH......",
  ".......................nCmLHUUHjPiFtSGooooooooGFi.......",
  "....................VaegkkFFFFFFtFbtmGooooooGGSN........",
  ".................PqTdgFSSbbbbbbbbpbFmGoooooooSN.........",
  "................LgdXSpSbbbbbbbbbbCCtCGooooGGFY..........",
  "...............WgdktktbSbbbbbbbbbtSSkOGGGGoSkP..........",
  ".............HTXTgbNkXXXbbbbbbbbbbbbtmomptbYj...........",
  ".............rIBTXKALBhNkbbbbbbbbbbbttktnU..............",
  ".............uqdIpKAAAZpbbbbbbbbbbbbSCmCf...............",
  "..........VDReTgMbkNCpttbSbbbbbbbbbbbOmtb...............",
  "......lQQQiITTTTTTgXXXkkkkbSbbbbbbbbtpStFL..............",
  "......QZKKhMgITTTTTIIggXXggkSbbbbtbbbbbbtN..............",
  ".......ligTIITdddddddddTMMMbbbttbCCbbbbbbFL.............",
  "........sqYMMgIIgMMXgIgkbtbbbbpCmCbbbbbbbtFj............",
  "...........UJYYJJqqqYNFSCmmmmOOCStbbbbbbbbFN............",
  "......................UIgMNmOCbtbbbbbbbbbbbFNj..........",
  "......................cDdTgMCbtbbbbbbbbbbbbbFbl.........",
  ".......................EddggMSbbbbbbbbbbtFFFFFkj........",
  "......................EdTTITMSbbbbbbtFFFNiLHjPj.........",
  ".....................EBTTTdMSbbbbtFFtnLj................",
  ".....................TdTTTMSbbtttbYLj...................",
]);

/** @param {readonly string[]} rows @param {Array<[number, number, string]>} edits */
function edit(rows, edits) {
  const next = rows.map((r) => r.split(''));
  for (const [y, x, px] of edits) next[y][x] = px;
  return Object.freeze(next.map((r) => r.join('')));
}

const SPRITES = Object.freeze({
  base: BASE,
  // Eyelid closes cleanly in warm golden tan across row 6 (subpixel rows 12-13) with a soft closed lash.
  blink: edit(BASE, [
    [12, 19, 'k'],
    [12, 20, 'k'],
    [12, 21, 'k'],
    [12, 22, 'k'],
    [13, 19, 'Q'],
    [13, 20, 'Q'],
    [13, 21, 'Q'],
    [13, 22, 'k'],
  ]),
  // Sweeping right ear tip perks slightly higher on row 0 and the nose tip twitches up on rows 7-8.
  perk: edit(BASE, [
    [0, 49, 'S'],
    [0, 50, 'S'],
    [14, 6, 'A'],
    [15, 6, 'A'],
    [16, 6, '.'],
  ]),
});

const ASCII_ART = Object.freeze([
  "                     .-.    ",
  "                    /::\\    ",
  "                   /::::|   ",
  "           /\\     /:::::|   ",
  "          /  `---/:::::/    ",
  "         /  |    |::::/     ",
  "        /  (o)    \\::/      ",
  "      ,@____       \\ \\      ",
  "      `---._        \\ \\     ",
  "            \\        \\ \\    ",
  "             )        \\ \\   ",
  "            /          \\ |  ",
  "            \\____  ____/ |  ",
  "  ------------------------  ",
  `    ${WORDMARK}    `,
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

/** @param {[number, number, number]} a @param {[number, number, number]} b */
function distSq(a, b) {
  return (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;
}

/**
 * Precompute the 1-cell silhouette dot contour (Afterglyph-inspired subtle teal aura)
 * from the resting bust so animations never cause background dots to flicker.
 */
const CONTOUR_MASK = (() => {
  const rows = BASE.length / 2;
  const occ = Array.from({ length: rows }, (_, cy) =>
    Array.from({ length: ABOUT_LOGO_WIDTH }, (_, cx) => {
      const y = cy * 2;
      const x = cx * 2;
      const pts = [
        PALETTE[BASE[y][x]],
        PALETTE[BASE[y][x + 1]],
        PALETTE[BASE[y + 1][x]],
        PALETTE[BASE[y + 1][x + 1]],
      ];
      return pts.filter((p) => distSq(p, BG_TEAL) > 1600).length >= 2;
    })
  );
  return Object.freeze(
    Array.from({ length: rows }, (_, cy) =>
      Object.freeze(
        Array.from({ length: ABOUT_LOGO_WIDTH }, (_, cx) => {
          if (occ[cy][cx]) return false;
          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              if (dy === 0 && dx === 0) continue;
              const ny = cy + dy;
              const nx = cx + dx;
              if (ny >= 0 && ny < rows && nx >= 0 && nx < ABOUT_LOGO_WIDTH && occ[ny][nx]) return true;
            }
          }
          return false;
        })
      )
    )
  );
})();

/**
 * Solve the optimal 2-color Unicode quadrant block (▖▗▘▝▚▞▙▟▛▜▀▄▌▐█) for a 2x2 subpixel cell,
 * minimizing squared RGB error across the four subpixels.
 * @param {readonly string[]} sprite
 * @param {'truecolor' | '256'} mode
 */
function renderSprite(sprite, mode) {
  const lines = [];
  const bgTealSgr = bg(mode, BG_TEAL);
  const contourSgr = `${fg(mode, CONTOUR_RGB)};${bgTealSgr}`;

  for (let y = 0; y < sprite.length; y += 2) {
    const cy = y / 2;
    const cells = [];
    for (let cx = 0; cx < ABOUT_LOGO_WIDTH; cx++) {
      const x = cx * 2;
      const k0 = sprite[y][x];
      const k1 = sprite[y][x + 1];
      const k2 = sprite[y + 1][x];
      const k3 = sprite[y + 1][x + 1];
      if (k0 === '.' && k1 === '.' && k2 === '.' && k3 === '.') {
        cells.push(CONTOUR_MASK[cy][cx] ? { sgr: contourSgr, ch: '·' } : { sgr: bgTealSgr, ch: ' ' });
        continue;
      }

      const p = [PALETTE[k0], PALETTE[k1], PALETTE[k2], PALETTE[k3]];
      /** @type {[number, number, number]} */
      const meanAll = [
        Math.round((p[0][0] + p[1][0] + p[2][0] + p[3][0]) / 4),
        Math.round((p[0][1] + p[1][1] + p[2][1] + p[3][1]) / 4),
        Math.round((p[0][2] + p[1][2] + p[2][2] + p[3][2]) / 4),
      ];
      let err0 = 0;
      for (let k = 0; k < 4; k++) err0 += distSq(p[k], meanAll);

      let bestErr = err0;
      let bestMask = 0;
      /** @type {[number, number, number]} */
      let bestFg = meanAll;
      /** @type {[number, number, number]} */
      let bestBg = meanAll;

      for (let mask = 1; mask <= 7; mask++) {
        let fgR = 0, fgG = 0, fgB = 0, fgN = 0;
        let bgR = 0, bgG = 0, bgB = 0, bgN = 0;
        for (let k = 0; k < 4; k++) {
          if (mask & (1 << k)) {
            fgR += p[k][0]; fgG += p[k][1]; fgB += p[k][2]; fgN++;
          } else {
            bgR += p[k][0]; bgG += p[k][1]; bgB += p[k][2]; bgN++;
          }
        }
        /** @type {[number, number, number]} */
        const fgRgb = [Math.round(fgR / fgN), Math.round(fgG / fgN), Math.round(fgB / fgN)];
        /** @type {[number, number, number]} */
        const bgRgb = [Math.round(bgR / bgN), Math.round(bgG / bgN), Math.round(bgB / bgN)];
        let err = 0;
        for (let k = 0; k < 4; k++) err += distSq(p[k], (mask & (1 << k)) ? fgRgb : bgRgb);
        if (err < bestErr) {
          bestErr = err;
          bestMask = mask;
          bestFg = fgRgb;
          bestBg = bgRgb;
        }
      }

      if (bestMask === 0 || bestErr === err0) {
        if (distSq(bestBg, BG_TEAL) < 400 && CONTOUR_MASK[cy][cx]) {
          cells.push({ sgr: contourSgr, ch: '·' });
        } else {
          cells.push({ sgr: bg(mode, bestBg), ch: ' ' });
        }
      } else {
        cells.push({ sgr: `${fg(mode, bestFg)};${bg(mode, bestBg)}`, ch: QUAD_GLYPHS[bestMask] });
      }
    }
    lines.push(joinCells(cells));
  }
  return lines;
}

/** @param {'truecolor' | '256'} mode */
function renderHairline(mode) {
  const pad = bg(mode, BG_TEAL);
  const rule = `${fg(mode, RULE_RGB)};${pad}`;
  return joinCells([
    { sgr: pad, ch: '  ' },
    { sgr: rule, ch: '─'.repeat(ABOUT_LOGO_WIDTH - 4) },
    { sgr: pad, ch: '  ' },
  ]);
}

/** @param {'truecolor' | '256'} mode @param {number | null} shimmer */
function renderWordmark(mode, shimmer) {
  const padL = Math.floor((ABOUT_LOGO_WIDTH - WORDMARK.length) / 2);
  const padR = ABOUT_LOGO_WIDTH - WORDMARK.length - padL;
  const text = `${' '.repeat(padL)}${WORDMARK}${' '.repeat(padR)}`;
  const base = `3;${fg(mode, WORDMARK_RGB)};${bg(mode, BG_TEAL)}`;
  const lit = `1;3;${fg(mode, SHIMMER_RGB)};${bg(mode, BG_TEAL)}`;
  return joinCells(
    [...text].map((ch, x) => {
      const i = x - padL; // column inside the wordmark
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
  return [...renderSprite(SPRITES[sprite], mode), renderHairline(mode), renderWordmark(mode, shimmer)];
}
