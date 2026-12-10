// Animated SVG replay of a recorded flight-recorder tape (#446)

import { visibleLength } from '../text.js';
import { renderAnsiToSvg } from './ansi-render.js';

const MIN_FRAME_MS = 400;
const MAX_FRAME_MS = 3000;
const LAST_FRAME_MS = 2000;
// The largest terminal `hm remote spawn` allows. A frame beyond it did not come from a real screen.
const MAX_COLS = 500;
const MAX_ROWS = 200;
const MAX_FRAME_CHARS = 512 * 1024;

const clampSize = (value, max) => Math.max(0, Math.min(max, Math.floor(Number(value) || 0)));

function fitsTerminal(ansi) {
  if (ansi.length > MAX_FRAME_CHARS) return false;
  // Same line breaks as the renderer, which treats a bare CR as a newline.
  const lines = ansi.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n', MAX_ROWS + 1);
  return lines.length <= MAX_ROWS && lines.every((line) => visibleLength(line) <= MAX_COLS);
}

function collectFrames(tape) {
  const raw = (tape.events || []).map((e) => ({ ansi: e.frame, cols: e.cols, rows: e.rows, at: Date.parse(e.ts) }));
  // Fail closed: older tapes carry no marker, so their final screen may show typed text.
  if (tape.frame?.textEntry === false) raw.push({ ansi: tape.frame.ansi, cols: tape.frame.cols, rows: tape.frame.rows, at: Date.parse(tape.createdAt) });
  const frames = [];
  for (const f of raw) {
    if (typeof f.ansi !== 'string' || !fitsTerminal(f.ansi)) continue;
    const last = frames.at(-1);
    if (last?.ansi !== f.ansi || last.cols !== f.cols || last.rows !== f.rows) frames.push(f);
  }
  return frames;
}

/**
 * Stitch a tape's frames into one self-contained SVG that loops with CSS keyframes (no script).
 * Each frame is shown for the recorded gap to the next one, clamped so the replay stays watchable.
 *
 * @param {any} tape parsed tape
 * @returns {{ svg: string, frames: number, durationMs: number }}
 */
export function renderTapeToAnimatedSvg(tape) {
  const frames = collectFrames(tape);
  if (frames.length === 0) {
    throw Object.assign(new Error('The tape has no captured screen frames to animate.'), { code: 'NO_FRAMES' });
  }
  const durations = frames.map((f, i) => {
    if (i === frames.length - 1) return LAST_FRAME_MS;
    const gap = frames[i + 1].at - f.at;
    return Number.isFinite(gap) ? Math.max(MIN_FRAME_MS, Math.min(MAX_FRAME_MS, gap)) : MIN_FRAME_MS * 2;
  });
  const durationMs = durations.reduce((sum, ms) => sum + ms, 0);

  const bodies = frames.map((f) =>
    renderAnsiToSvg(f.ansi, {
      limits: { maxCols: MAX_COLS, maxRows: MAX_ROWS },
      cols: clampSize(f.cols, MAX_COLS),
      rows: clampSize(f.rows, MAX_ROWS),
    })
  );
  const largest = (attr) => Math.max(...bodies.map((svg) => Number(new RegExp(` ${attr}="(\\d+)"`).exec(svg)?.[1]) || 0));
  const width = largest('width');
  const height = largest('height');

  let elapsed = 0;
  const percent = (ms) => `${Number(((ms / durationMs) * 100).toFixed(3))}%`;
  const css = durations.map((ms, i) => {
    const stops = [
      i > 0 && '0%{visibility:hidden}',
      `${percent(elapsed)}{visibility:visible}`,
      i < durations.length - 1 && `${percent(elapsed + ms)}{visibility:hidden}`,
    ].filter(Boolean);
    elapsed += ms;
    return `@keyframes hm-f${i}{${stops.join('')}}.hm-f${i}{animation:hm-f${i} ${durationMs}ms step-end infinite}`;
  });

  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    '<style>',
    '.hm-f{visibility:hidden}',
    ...css,
    `@media (prefers-reduced-motion:reduce){.hm-f{animation:none}.hm-f${frames.length - 1}{visibility:visible}}`,
    '</style>',
    ...bodies.map((body, i) => `<g class="hm-f hm-f${i}">\n${body}</g>`),
    '</svg>',
    '',
  ].join('\n');
  return { svg, frames: frames.length, durationMs };
}
