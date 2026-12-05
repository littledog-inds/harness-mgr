// Curated collection of standard CLI/TUI color themes (OpenCode, Ghostty, Lazygit, btop, Neovim, Bat).
// Each theme defines semantic RGB tuples so widgets stay decoupled from palette values.

export const THEMES = [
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
    name: 'Rosé Pine',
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

export function getThemeById(id) {
  const norm = String(id || '').trim().toLowerCase();
  return THEMES.find((t) => t.id === norm) || THEMES[0];
}
