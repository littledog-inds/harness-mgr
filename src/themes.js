// Curated collection of standard CLI/TUI color themes (OpenCode, Ghostty, Lazygit, btop, Neovim, Bat)
// plus validated user-defined custom JSON themes loaded from <configDir>/themes/*.json.
// Each theme defines semantic RGB tuples so widgets stay decoupled from palette values.

import fs from 'node:fs';
import path from 'node:path';
import { getConfigDir } from './platform.js';
import { isAsciiMode } from './text.js';

export const BUILTIN_THEMES = [
  {
    id: 'copper-slate',
    name: 'Copper Slate',
    mode: 'dark',
    description: 'Default warm copper & steel slate',
    palette: {
      accent: [229, 169, 60],
      accent2: [124, 167, 217],
      ok: [126, 198, 153],
      warn: [229, 169, 60],
      err: [224, 108, 117],
      info: [137, 180, 250],
      text: [222, 226, 234],
      subtle: [154, 162, 177],
      muted: [104, 112, 126],
      border: [70, 76, 88],
      borderFocus: [186, 146, 78],
      selBg: [40, 45, 56],
      tabBg: [46, 50, 62],
      chipBg: [34, 38, 46],
    },
  },
  {
    id: 'catppuccin-mocha',
    name: 'Catppuccin Mocha',
    mode: 'dark',
    description: 'Soothing pastel dark (most popular TUI theme)',
    palette: {
      accent: [203, 166, 247],      // mauve #cba6f7
      accent2: [137, 180, 250],     // blue #89b4fa
      ok: [166, 227, 161],          // green #a6e3a1
      warn: [249, 226, 175],        // yellow #f9e2af
      err: [243, 139, 168],         // red #f38ba8
      info: [137, 220, 235],        // sky #89dceb
      text: [205, 214, 244],        // text #cdd6f4
      subtle: [166, 173, 200],      // subtext0 #a6adc8
      muted: [108, 112, 134],       // overlay0 #6c7086
      border: [69, 71, 90],         // surface1 #45475a
      borderFocus: [203, 166, 247], // mauve
      selBg: [49, 50, 68],          // surface0 #313244
      tabBg: [69, 71, 90],          // surface1
      chipBg: [36, 39, 58],
    },
  },
  {
    id: 'catppuccin-macchiato',
    name: 'Catppuccin Macchiato',
    mode: 'dark',
    description: 'Medium-contrast pastel roast',
    palette: {
      accent: [198, 160, 246],      // mauve #c6a0f6
      accent2: [138, 173, 244],     // blue #8aadf4
      ok: [166, 218, 149],          // green #a6da95
      warn: [238, 212, 159],        // yellow #eed49f
      err: [237, 135, 150],         // red #ed8796
      info: [145, 215, 227],        // sky #91d7e3
      text: [202, 211, 245],        // text #cad3f5
      subtle: [165, 173, 203],      // subtext0 #a5adcb
      muted: [110, 115, 141],       // overlay0 #6e738d
      border: [73, 77, 100],        // surface1 #494d64
      borderFocus: [198, 160, 246],
      selBg: [54, 58, 79],          // surface0 #363a4f
      tabBg: [73, 77, 100],
      chipBg: [42, 46, 66],
    },
  },
  {
    id: 'catppuccin-latte',
    name: 'Catppuccin Latte',
    mode: 'light',
    description: 'Crisp pastel theme for light terminals',
    palette: {
      accent: [136, 57, 239],       // mauve #8839ef
      accent2: [30, 102, 245],      // blue #1e66f5
      ok: [64, 160, 43],            // green #40a02b
      warn: [223, 142, 29],         // yellow #df8e1d
      err: [210, 15, 57],           // red #d20f39
      info: [4, 165, 229],          // sky #04a5e5
      text: [76, 79, 105],          // text #4c4f69
      subtle: [108, 111, 133],      // subtext0 #6c6f85
      muted: [140, 143, 161],       // overlay1 #8c8fa1
      border: [188, 192, 204],      // surface1 #bcc0cc
      borderFocus: [136, 57, 239],
      selBg: [204, 208, 218],       // surface0 #ccd0da
      tabBg: [220, 224, 232],       // crust #dce0e8
      chipBg: [230, 233, 239],      // mantle #e6e9ef
    },
  },
  {
    id: 'tokyo-night',
    name: 'Tokyo Night',
    mode: 'dark',
    description: 'Clean deep indigo & electric neon blue',
    palette: {
      accent: [122, 162, 247],      // blue #7aa2f7
      accent2: [187, 154, 247],     // purple #bb9af7
      ok: [158, 206, 106],          // green #9ece6a
      warn: [224, 175, 104],        // yellow #e0af68
      err: [247, 118, 142],         // red #f7768e
      info: [125, 207, 255],        // cyan #7dcfff
      text: [192, 202, 245],        // fg #c0caf5
      subtle: [169, 177, 214],      // fg_dark #a9b1d6
      muted: [86, 95, 137],         // comment #565f89
      border: [59, 66, 97],         // #3b4261
      borderFocus: [122, 162, 247],
      selBg: [41, 46, 66],          // bg_highlight #292e42
      tabBg: [51, 59, 91],
      chipBg: [31, 35, 53],
    },
  },
  {
    id: 'gruvbox-dark',
    name: 'Gruvbox Dark',
    mode: 'dark',
    description: 'Warm retro groove & low-glare earthy tones',
    palette: {
      accent: [250, 189, 47],       // yellow #fabd2f
      accent2: [131, 165, 152],     // aqua/blue #83a598
      ok: [184, 187, 38],           // green #b8bb26
      warn: [254, 128, 25],         // orange #fe8019
      err: [251, 73, 52],           // red #fb4934
      info: [142, 192, 124],        // aqua #8ec07c
      text: [235, 219, 178],        // fg1 #ebdbb2
      subtle: [189, 174, 147],      // fg3 #bdae93
      muted: [146, 131, 116],       // gray #928374
      border: [80, 73, 69],         // bg2 #504945
      borderFocus: [250, 189, 47],
      selBg: [60, 56, 54],          // bg1 #3c3836
      tabBg: [80, 73, 69],
      chipBg: [50, 48, 47],
    },
  },
  {
    id: 'gruvbox-light',
    name: 'Gruvbox Light',
    mode: 'light',
    description: 'Warm parchment light mode',
    palette: {
      accent: [181, 118, 20],       // yellow #b57614
      accent2: [7, 102, 120],       // blue #076678
      ok: [121, 116, 14],           // green #79740e
      warn: [175, 58, 3],           // orange #af3a03
      err: [157, 0, 6],             // red #9d0006
      info: [66, 123, 88],          // aqua #427b58
      text: [60, 56, 54],           // fg1 #3c3836
      subtle: [102, 92, 84],        // fg3 #665c54
      muted: [146, 131, 116],       // gray #928374
      border: [213, 196, 161],      // bg2 #d5c4a1
      borderFocus: [181, 118, 20],
      selBg: [235, 219, 178],       // bg1 #ebdbb2
      tabBg: [213, 196, 161],
      chipBg: [242, 229, 188],
    },
  },
  {
    id: 'nord',
    name: 'Nord',
    mode: 'dark',
    description: 'Arctic cool slate & frost blues',
    palette: {
      accent: [136, 192, 208],      // nord8 #88c0d0
      accent2: [129, 161, 193],     // nord9 #81a1c1
      ok: [163, 190, 140],          // nord14 #a3be8c
      warn: [235, 203, 139],        // nord13 #ebcb8b
      err: [191, 97, 106],          // nord11 #bf616a
      info: [143, 188, 187],        // nord7 #8fbcbb
      text: [236, 239, 244],        // nord6 #eceff4
      subtle: [216, 222, 233],      // nord4 #d8dee9
      muted: [123, 136, 161],       // muted frost
      border: [76, 86, 106],        // nord3 #4c566a
      borderFocus: [136, 192, 208],
      selBg: [59, 66, 82],          // nord1 #3b4252
      tabBg: [67, 76, 94],          // nord2 #434c5e
      chipBg: [46, 52, 64],         // nord0 #2e3440
    },
  },
  {
    id: 'dracula',
    name: 'Dracula',
    mode: 'dark',
    description: 'High-contrast purple, cyan, and vibrant green',
    palette: {
      accent: [189, 147, 249],      // purple #bd93f9
      accent2: [139, 233, 253],     // cyan #8be9fd
      ok: [80, 250, 123],           // green #50fa7b
      warn: [241, 250, 140],        // yellow #f1fa8c
      err: [255, 85, 85],           // red #ff5555
      info: [255, 121, 198],        // pink #ff79c6
      text: [248, 248, 242],        // fg #f8f8f2
      subtle: [198, 202, 220],
      muted: [98, 114, 164],        // comment #6272a4
      border: [68, 71, 90],         // current line #44475a
      borderFocus: [189, 147, 249],
      selBg: [68, 71, 90],
      tabBg: [68, 71, 90],
      chipBg: [40, 42, 54],         // bg #282a36
    },
  },
  {
    id: 'rose-pine',
    get name() {
      return isAsciiMode() ? 'Rose Pine' : 'Rosé Pine';
    },
    mode: 'dark',
    description: 'Soft pine, muted rose, and warm gold',
    palette: {
      accent: [235, 188, 186],      // rose #ebbcba
      accent2: [156, 207, 216],     // foam #9ccfd8
      ok: [156, 207, 216],          // foam
      warn: [246, 193, 119],        // gold #f6c177
      err: [235, 111, 146],         // love #eb6f92
      info: [196, 167, 231],        // iris #c4a7e7
      text: [224, 222, 244],        // text #e0def4
      subtle: [144, 140, 170],      // subtle #908caa
      muted: [110, 106, 134],       // muted #6e6a86
      border: [64, 61, 82],         // highlight med #403d52
      borderFocus: [235, 188, 186],
      selBg: [38, 35, 58],          // overlay #26233a
      tabBg: [64, 61, 82],
      chipBg: [31, 29, 46],         // surface #1f1d2e
    },
  },
  {
    id: 'kanagawa',
    name: 'Kanagawa Wave',
    mode: 'dark',
    description: 'Japanese ink-painting palette inspired by Hokusai',
    palette: {
      accent: [230, 195, 132],      // carpYellow #e6c384
      accent2: [126, 156, 216],     // crystalBlue #7e9cd8
      ok: [152, 187, 108],          // springGreen #98bb6c
      warn: [255, 160, 102],        // surimiOrange #ffa066
      err: [255, 93, 98],           // peachRed #ff5d62
      info: [127, 180, 202],        // springBlue #7fb4ca
      text: [220, 215, 186],        // fujiWhite #dcd7ba
      subtle: [200, 192, 147],      // oldWhite #c8c093
      muted: [114, 113, 105],       // fujiGray #727169
      border: [84, 84, 109],        // sumiInk6 #54546d
      borderFocus: [230, 195, 132],
      selBg: [45, 79, 103],         // waveBlue2 #2d4f67
      tabBg: [54, 54, 70],          // sumiInk5 #363646
      chipBg: [31, 31, 40],         // sumiInk3 #1f1f28
    },
  },
  {
    id: 'everforest',
    name: 'Everforest Dark',
    mode: 'dark',
    description: 'Gentle forest greens & earthy low-fatigue contrast',
    palette: {
      accent: [167, 192, 128],      // green #a7c080
      accent2: [127, 187, 179],     // blue #7fbbb3
      ok: [167, 192, 128],          // green
      warn: [219, 188, 127],        // yellow #dbbc7f
      err: [230, 126, 128],         // red #e67e80
      info: [131, 192, 146],        // aqua #83c092
      text: [211, 198, 170],        // fg #d3c6aa
      subtle: [157, 169, 160],      // grey2 #9da9a0
      muted: [122, 132, 120],       // grey0 #7a8478
      border: [79, 88, 88],         // bg4 #4f5858
      borderFocus: [167, 192, 128],
      selBg: [61, 72, 77],          // bg2 #3d484d
      tabBg: [71, 82, 88],          // bg3 #475258
      chipBg: [45, 53, 59],         // bg0 #2d353b
    },
  },
  {
    id: 'one-dark',
    name: 'One Dark',
    mode: 'dark',
    description: 'Classic Atom / VS Code One Dark balanced palette',
    palette: {
      accent: [97, 175, 239],       // blue #61afef
      accent2: [198, 120, 221],     // purple #c678dd
      ok: [152, 195, 121],          // green #98c379
      warn: [229, 192, 123],        // yellow #e5c07b
      err: [224, 108, 117],         // red #e06c75
      info: [86, 182, 194],         // cyan #56b6c2
      text: [212, 217, 226],
      subtle: [171, 178, 191],      // fg #abb2bf
      muted: [92, 99, 112],         // comment #5c6370
      border: [62, 68, 81],         // #3e4451
      borderFocus: [97, 175, 239],
      selBg: [50, 56, 66],          // #323842
      tabBg: [62, 68, 81],
      chipBg: [40, 44, 52],         // #282c34
    },
  },
  {
    id: 'ayu-dark',
    name: 'Ayu Dark',
    mode: 'dark',
    description: 'Sharp amber-gold & crisp sky blue (OpenCode favorite)',
    palette: {
      accent: [255, 180, 84],       // accent #ffb454
      accent2: [89, 194, 255],      // blue #59c2ff
      ok: [170, 217, 76],           // green #aad94c
      warn: [255, 180, 84],         // orange
      err: [240, 113, 120],         // red #f07178
      info: [149, 230, 203],        // cyan #95e6cb
      text: [191, 189, 182],        // fg #bfbdb6
      subtle: [140, 146, 158],
      muted: [92, 103, 115],        // #5c6773
      border: [45, 54, 64],
      borderFocus: [255, 180, 84],
      selBg: [31, 36, 48],
      tabBg: [45, 54, 64],
      chipBg: [19, 23, 33],
    },
  },
  {
    id: 'solarized-dark',
    name: 'Solarized Dark',
    mode: 'dark',
    description: 'Ethan Schoonover precision teal & cobalt palette',
    palette: {
      accent: [38, 139, 210],       // blue #268bd2
      accent2: [42, 161, 152],      // cyan #2aa198
      ok: [133, 153, 0],            // green #859900
      warn: [181, 137, 0],          // yellow #b58900
      err: [220, 50, 47],           // red #dc322f
      info: [108, 113, 196],        // violet #6c71c4
      text: [147, 161, 161],        // base1 #93a1a1
      subtle: [131, 148, 150],      // base0 #839496
      muted: [88, 110, 117],        // base01 #586e75
      border: [7, 54, 66],          // base02 #073642
      borderFocus: [38, 139, 210],
      selBg: [7, 54, 66],
      tabBg: [12, 70, 84],
      chipBg: [0, 43, 54],          // base03 #002b36
    },
  },
  {
    id: 'monokai',
    name: 'Monokai Pro',
    mode: 'dark',
    description: 'Vibrant classic yellow, cyan, and magenta highlights',
    palette: {
      accent: [255, 216, 102],      // yellow #ffd866
      accent2: [120, 220, 232],     // cyan #78dce8
      ok: [169, 220, 118],          // green #a9dc76
      warn: [252, 152, 103],        // orange #fc9867
      err: [255, 97, 136],          // red #ff6188
      info: [171, 157, 242],        // purple #ab9df2
      text: [252, 252, 250],        // text #fcfcfa
      subtle: [193, 192, 192],
      muted: [114, 112, 114],       // #727072
      border: [76, 74, 78],
      borderFocus: [255, 216, 102],
      selBg: [64, 62, 65],          // #403e41
      tabBg: [76, 74, 78],
      chipBg: [45, 42, 46],         // #2d2a2e
    },
  },
  {
    id: 'system',
    name: 'System (ANSI-16)',
    mode: 'auto',
    description: 'Follows your terminal emulator palette automatically',
    ansiOnly: true,
    palette: null,
  },
];

export const DEFAULT_THEME_ID = 'copper-slate';

// Derived presentation slots keep existing custom theme files valid. ANSI-16 is
// also the portable subset for 256-color terminals without truecolor.
/** @typedef {[number, number, number]} BadgeRgb */
/** @type {Record<string, [number, BadgeRgb, BadgeRgb]>} */
export const BADGE_COLORS = {
  //             ANSI   dark RGB         light RGB
  live:        [36, [85, 225, 237],  [0, 97, 114]],
  ahead:       [35, [192, 157, 255], [97, 52, 158]],
  cli:         [94, [136, 184, 255], [24, 74, 162]],
  tui:         [95, [208, 159, 255], [119, 50, 152]],
  app:         [96, [105, 215, 202], [0, 102, 87]],
  utility:     [37, [188, 198, 217], [69, 78, 97]],
  mcp:         [34, [133, 213, 250], [0, 89, 128]],
  skill:       [35, [245, 157, 203], [152, 37, 100]],
  lsp:         [92, [180, 215, 133], [63, 94, 17]],
};

export const PALETTE_SLOTS = [
  'accent',
  'accent2',
  'ok',
  'warn',
  'err',
  'info',
  'text',
  'subtle',
  'muted',
  'border',
  'borderFocus',
  'selBg',
  'tabBg',
  'chipBg',
];

export const CUSTOM_THEME_TEMPLATE = {
  id: 'my-custom-theme',
  name: 'My Custom Theme',
  mode: 'dark',
  description: 'Custom Harness Manager color theme',
  palette: {
    accent: '#e5a93c',
    accent2: '#7ca7d9',
    ok: '#7ec699',
    warn: '#e5a93c',
    err: '#e06c75',
    info: '#89b4fa',
    text: '#dee2ea',
    subtle: '#9aa2b1',
    muted: '#68707e',
    border: '#464c58',
    borderFocus: '#ba924e',
    selBg: '#282d38',
    tabBg: '#2e323e',
    chipBg: '#22262e',
  },
};

const MAX_THEME_FILE_BYTES = 64 * 1024;
const MAX_CUSTOM_THEMES = 64;
export const THEME_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const HEX_COLOR_RE = /^#([0-9a-fA-F]{6})$/;
const VALID_MODES = new Set(['dark', 'light', 'auto']);
const DEFAULT_PALETTE = BUILTIN_THEMES[0].palette;
const BUILTIN_THEME_IDS = new Set(BUILTIN_THEMES.map((t) => t.id));
export const RESERVED_THEME_IDS = new Set(['list', 'default', 'reset', 'help']);

let THEME_GRAPHEME_SEGMENTER = null;
try {
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    THEME_GRAPHEME_SEGMENTER = new Intl.Segmenter('en', { granularity: 'grapheme' });
  }
} catch {
  THEME_GRAPHEME_SEGMENTER = null;
}

function splitGraphemes(str) {
  const s = String(str ?? '');
  if (!s) return [];
  if (THEME_GRAPHEME_SEGMENTER) {
    return Array.from(THEME_GRAPHEME_SEGMENTER.segment(s), (seg) => seg.segment);
  }
  return Array.from(s);
}

function graphemeLength(str) {
  return splitGraphemes(str).length;
}

function truncateGraphemes(str, maxLen) {
  const segs = splitGraphemes(str);
  return segs.length > maxLen ? segs.slice(0, maxLen).join('') : segs.join('');
}

function stripControlChars(str) {
  return String(str ?? '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\x00-\x1f\x7f-\x9f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeThemeSlug(raw) {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
}

/**
 * Parse a color slot from `#RRGGBB` hex string or `[r, g, b]` integer tuple (0..255).
 * Returns a normalized `[r, g, b]` tuple or `null` if invalid.
 */
function parseThemeColor(value) {
  if (typeof value === 'string') {
    const m = HEX_COLOR_RE.exec(value.trim());
    if (!m) return null;
    const hex = m[1];
    return [
      parseInt(hex.slice(0, 2), 16),
      parseInt(hex.slice(2, 4), 16),
      parseInt(hex.slice(4, 6), 16),
    ];
  }
  if (Array.isArray(value) && value.length === 3) {
    const [r, g, b] = value;
    if (
      Number.isInteger(r) &&
      Number.isInteger(g) &&
      Number.isInteger(b) &&
      r >= 0 && r <= 255 &&
      g >= 0 && g <= 255 &&
      b >= 0 && b <= 255
    ) {
      return [r, g, b];
    }
  }
  return null;
}

export function getThemesDir(opts = {}) {
  if (opts && typeof opts.themesDir === 'string' && opts.themesDir.trim()) {
    return path.resolve(opts.themesDir.trim());
  }
  const baseDir =
    opts && typeof opts.configDir === 'string' && opts.configDir.trim()
      ? path.resolve(opts.configDir.trim())
      : process.env.HM_CONFIG_DIR && process.env.HM_CONFIG_DIR.trim()
        ? path.resolve(process.env.HM_CONFIG_DIR.trim())
        : getConfigDir();
  return path.join(baseDir, 'themes');
}

/**
 * Strictly validate a parsed custom theme JSON object.
 * Missing or invalid palette slots fall back safely to the default theme palette.
 */
export function validateCustomTheme(raw, { filePath = null, fallbackId = null, existingIds = null } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Theme file must contain a JSON object' };
  }

  if (typeof raw.name !== 'string') {
    return { ok: false, error: 'Theme must define a string "name"' };
  }
  const name = stripControlChars(raw.name);
  const nameLen = graphemeLength(name);
  if (nameLen < 1 || nameLen > 60) {
    return { ok: false, error: 'Theme "name" must be 1–60 visible characters' };
  }

  let id;
  if (raw.id !== undefined) {
    if (typeof raw.id !== 'string') {
      return { ok: false, error: 'Theme "id" must be a string' };
    }
    const normId = raw.id.trim().toLowerCase();
    if (!THEME_ID_RE.test(normId)) {
      return {
        ok: false,
        error: `Invalid theme id "${stripControlChars(raw.id)}" (must match /^[a-z0-9][a-z0-9-]{0,39}$/)`,
      };
    }
    id = normId;
  } else {
    const derived = normalizeThemeSlug(fallbackId);
    if (!THEME_ID_RE.test(derived)) {
      return { ok: false, error: 'Could not derive a valid theme id from filename' };
    }
    id = derived;
  }

  if (RESERVED_THEME_IDS.has(id)) {
    return { ok: false, error: `Theme id "${id}" is reserved and cannot be used for a custom theme` };
  }
  if (BUILTIN_THEME_IDS.has(id)) {
    return { ok: false, error: `Theme id "${id}" collides with a built-in theme and was skipped` };
  }
  if (existingIds && existingIds.has(id)) {
    return { ok: false, error: `Duplicate custom theme id "${id}" skipped` };
  }

  if (!raw.palette || typeof raw.palette !== 'object' || Array.isArray(raw.palette)) {
    return { ok: false, error: 'Theme must define a "palette" object' };
  }

  const palette = {};
  const warnings = [];
  for (const slot of PALETTE_SLOTS) {
    if (Object.prototype.hasOwnProperty.call(raw.palette, slot)) {
      const parsed = parseThemeColor(raw.palette[slot]);
      if (parsed) {
        palette[slot] = parsed;
      } else {
        palette[slot] = [...DEFAULT_PALETTE[slot]];
        warnings.push(`Invalid color for palette.${slot}; fell back to default`);
      }
    } else {
      palette[slot] = [...DEFAULT_PALETTE[slot]];
    }
  }

  const rawMode = typeof raw.mode === 'string' ? raw.mode.trim().toLowerCase() : '';
  const mode = VALID_MODES.has(rawMode) ? rawMode : 'dark';
  const rawDesc =
    typeof raw.description === 'string' ? truncateGraphemes(stripControlChars(raw.description), 120) : '';
  const description = rawDesc || 'Custom theme';

  return {
    ok: true,
    theme: {
      id,
      name,
      mode,
      description,
      palette,
      custom: true,
      filePath: filePath ? path.resolve(filePath) : null,
    },
    warnings,
  };
}

/**
 * Scan `<configDir>/themes/*.json` (or `opts.themesDir`) and return all valid custom themes
 * along with any non-fatal schema/file warnings. Does not mutate the global `THEMES` list.
 */
export function loadCustomThemes(opts = {}) {
  const dir = getThemesDir(opts);
  const themes = [];
  const warnings = [];

  let entries;
  try {
    entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((ent) => ent.name.toLowerCase().endsWith('.json'))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { themes, warnings, dir };
    }
    if (err?.code === 'ENOTDIR') {
      warnings.push({ file: dir, message: 'Themes path is not a directory' });
      return { themes, warnings, dir };
    }
    warnings.push({ file: dir, message: `Unable to read themes directory: ${err?.message || String(err)}` });
    return { themes, warnings, dir };
  }

  const seenIds = new Set();
  const openFlags =
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  for (const ent of entries) {
    if (themes.length >= MAX_CUSTOM_THEMES) {
      warnings.push({ file: dir, message: `Custom theme limit (${MAX_CUSTOM_THEMES}) reached; remaining files skipped` });
      break;
    }
    const entry = ent.name;
    const filePath = path.join(dir, entry);
    if (ent.isSymbolicLink() || ent.isDirectory()) {
      warnings.push({ file: filePath, message: 'Skipped non-regular file or symlink' });
      continue;
    }

    let rawText = null;
    let fd = null;
    try {
      fd = fs.openSync(filePath, openFlags);
      const fdStat = fs.fstatSync(fd);
      if (!fdStat.isFile()) {
        warnings.push({ file: filePath, message: 'Skipped non-regular file or symlink' });
        continue;
      }
      if (fdStat.size > MAX_THEME_FILE_BYTES) {
        warnings.push({ file: filePath, message: `Skipped theme file exceeding ${MAX_THEME_FILE_BYTES} bytes` });
        continue;
      }
      const maxRead = MAX_THEME_FILE_BYTES + 1;
      const buf = Buffer.allocUnsafe(maxRead);
      let totalRead = 0;
      while (totalRead < maxRead) {
        const bytesRead = fs.readSync(fd, buf, totalRead, maxRead - totalRead, totalRead);
        if (bytesRead === 0) break;
        totalRead += bytesRead;
      }
      if (totalRead > MAX_THEME_FILE_BYTES) {
        warnings.push({ file: filePath, message: `Skipped theme file exceeding ${MAX_THEME_FILE_BYTES} bytes` });
        continue;
      }
      rawText = buf.subarray(0, totalRead).toString('utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') {
        continue;
      }
      if (err?.code === 'ELOOP' || err?.code === 'EISDIR' || err?.code === 'EMLINK') {
        warnings.push({ file: filePath, message: 'Skipped non-regular file or symlink' });
      } else {
        warnings.push({ file: filePath, message: `Unable to read theme file: ${err?.message || String(err)}` });
      }
      continue;
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch { /* best-effort fd close */ }
      }
    }

    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch (err) {
      warnings.push({ file: filePath, message: `Invalid JSON: ${err?.message || String(err)}` });
      continue;
    }

    const stem = path.basename(entry, path.extname(entry));
    const res = validateCustomTheme(parsed, { filePath, fallbackId: stem, existingIds: seenIds });
    if (!res.ok) {
      warnings.push({ file: filePath, message: res.error });
      continue;
    }
    seenIds.add(res.theme.id);
    themes.push(res.theme);
    for (const w of res.warnings) {
      warnings.push({ file: filePath, message: w });
    }
  }

  return { themes, warnings, dir };
}

// Live combined list (built-in + loaded custom themes), mutated in-place by reloadThemes()
// so callers importing THEMES (such as src/ansi.js) automatically see custom themes.
export const THEMES = [...BUILTIN_THEMES];
let cachedCustomWarnings = [];

export function getCustomThemeWarnings() {
  return [...cachedCustomWarnings];
}

export function reloadThemes(opts = {}) {
  const result = loadCustomThemes(opts);
  THEMES.splice(0, THEMES.length, ...BUILTIN_THEMES, ...result.themes);
  cachedCustomWarnings = result.warnings;
  return {
    themes: [...THEMES],
    customThemes: result.themes,
    warnings: result.warnings,
    dir: result.dir,
  };
}

export const reloadCustomThemes = reloadThemes;

export function listThemes(opts) {
  if (opts && (opts.configDir || opts.themesDir)) {
    return [...BUILTIN_THEMES, ...loadCustomThemes(opts).themes];
  }
  return THEMES;
}

export function getThemeById(id, opts) {
  const norm = String(id || '').trim().toLowerCase();
  const pool = opts && (opts.configDir || opts.themesDir) ? listThemes(opts) : THEMES;
  return pool.find((t) => t.id === norm) || BUILTIN_THEMES[0];
}

// Custom themes are loaded explicitly via reloadThemes() / reloadCustomThemes()
// rather than at module load so read-only/repo-only fast paths (e.g. `hm doctor --project`)
// never read `<configDir>/themes`.
