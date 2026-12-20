// Selection uses a known background only in truecolor. Preserve hue where
// possible by mixing towards white or black until normal text reaches 4.5:1.
/** @param {number[]} rgb */
function luminance(rgb) {
  const [r, g, b] = rgb.map(channel => {
    const v = channel / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** @param {number[]} background @param {number[]} text */
export function selectionPainter(background, text) {
  const bg = luminance(background) + 0.05;
  const end = bg > Math.sqrt(0.05 * 1.05) ? 0 : 255;
  const cache = new Map();

  /** @param {string} channels */
  function foreground(channels) {
    if (cache.has(channels)) return cache.get(channels);
    const rgb = channels.split(';').map(Number);
    let color = rgb;
    for (let i = 1; i <= 32; i++) {
      const fg = luminance(color) + 0.05;
      if (Math.max(bg / fg, fg / bg) >= 4.5) break;
      color = rgb.map(v => Math.round(v + (end - v) * i / 32));
    }
    const code = `\x1b[38;2;${color.join(';')}m`;
    if (cache.size < 128) cache.set(channels, code);
    return code;
  }

  const base = foreground(text.join(';'));
  const start = `\x1b[48;2;${background.join(';')}m${base}`;
  return (line) => {
    const styled = line.replace(/\x1b\[(?:38;2;(\d{1,3};\d{1,3};\d{1,3})|39|0)m/g,
      (code, rgb) => rgb ? foreground(rgb) : code === '\x1b[0m' ? code + start : base);
    return start + styled + '\x1b[0m';
  };
}

// Let the terminal choose its inverse color pair. Keep bold and search underlines.
/** @param {string} line */
export function inverseSelection(line) {
  const plain = line.replace(/\x1b\[([0-9;]*)m/g, (code, n) => ['1', '4', '22', '24'].includes(n) ? code : '');
  return `\x1b[7m${plain}\x1b[0m`;
}
