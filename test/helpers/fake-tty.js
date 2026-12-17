// Fake TTY stdin/stdout pair for interactive TUI tests (#264).
import { EventEmitter } from 'node:events';

/**
 * Create a lightweight fake TTY stream pair (`stdin`, `stdout`) with resize and output capture.
 *
 * @param {{ cols?: number, rows?: number, isTTY?: boolean }} [opts={}]
 */
export function createFakeTty({ cols = 120, rows = 34, isTTY = true } = {}) {
  const chunks = [];
  const stdin = new EventEmitter();
  stdin.isTTY = isTTY;
  stdin.isRaw = false;
  stdin.setRawMode = (value) => {
    stdin.isRaw = Boolean(value);
    return stdin;
  };
  stdin.resume = () => stdin;
  stdin.pause = () => stdin;
  stdin.ref = () => stdin;
  stdin.unref = () => stdin;
  stdin.setEncoding = () => stdin;

  const stdout = new EventEmitter();
  stdout.isTTY = isTTY;
  stdout.columns = cols;
  stdout.rows = rows;
  stdout.write = (chunk) => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  };

  /**
   * Simulate user input on `stdin` (`'data'` event).
   * @param {string | Buffer} data
   */
  function write(data) {
    stdin.emit('data', typeof data === 'string' ? data : Buffer.from(data).toString('utf8'));
  }

  /**
   * Update terminal dimensions and emit `'resize'` on `stdout`.
   * @param {number} newCols
   * @param {number} newRows
   */
  function resize(newCols, newRows) {
    stdout.columns = newCols;
    stdout.rows = newRows;
    stdout.emit('resize');
  }

  /** @returns {string} */
  function getOutput() {
    return chunks.join('');
  }

  function clearOutput() {
    chunks.length = 0;
  }

  return { stdin, stdout, write, resize, getOutput, clearOutput };
}
