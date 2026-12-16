// Reusable mock TTY streams for TUI and CLI interactive tests.
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';

/**
 * Create a Writable stream that records chunks immediately without backpressure stalls.
 *
 * @param {string[]} output
 * @param {{ isTTY: boolean, columns: number, rows: number }} meta
 */
function createCapturingWritable(output, meta) {
  return Object.assign(
    new Writable({
      highWaterMark: 1024 * 1024,
      write(chunk, _encoding, cb) {
        if (output) {
          output.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        }
        cb();
      },
    }),
    meta
  );
}

/**
 * Create a lightweight mock TTY pair (`stdin` / `stdout` / `stderr`) with captured output,
 * key emission, and terminal resize helpers.
 *
 * @param {{ cols?: number, rows?: number, isTTY?: boolean }} [options={}]
 */
export function createMockTty({ cols = 110, rows = 30, isTTY = true } = {}) {
  const output = [];

  const stdin = Object.assign(new PassThrough(), {
    isTTY,
    isRaw: false,
    setRawMode(flag) {
      this.isRaw = Boolean(flag);
      return this;
    },
  });

  const stdout = createCapturingWritable(output, { isTTY, columns: cols, rows });
  const stderr = createCapturingWritable(null, { isTTY, columns: cols, rows });

  return {
    stdin,
    stdout,
    stderr,
    signalTarget: new EventEmitter(),
    exitFn: () => {},
    output,
    getOutput() {
      return output.join('');
    },
    clearOutput() {
      output.length = 0;
    },
    sendKey(str, key) {
      stdin.emit('keypress', str, key);
    },
    resize(newCols, newRows) {
      stdout.columns = newCols;
      stdout.rows = newRows;
      stdout.emit('resize');
    },
  };
}
