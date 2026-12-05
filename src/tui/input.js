import { PassThrough } from 'node:stream';

/**
 * Demultiplex SGR 1006 mouse packets (\x1b[<btn;col;rowM/m) out of raw stdin BEFORE
 * readline.emitKeypressEvents sees them, preventing leaked digit/'m' keypresses.
 */
export function createInputDemuxer(inputStream, onMouse) {
  const keyStream = new PassThrough();
  let pending = '';
  let flushTimer = null;

  const sgrRe = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g;

  const clearFlush = () => {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
  };

  inputStream.on('data', (chunk) => {
    clearFlush();
    const data = pending + chunk.toString('utf8');
    pending = '';

    // Hold ONLY an explicit partial SGR mouse prefix (\x1b[<...) across chunk boundaries.
    // Never hold lone \x1b (Esc) or \x1b[ (arrow key prefix) so Esc & arrows fire immediately!
    const tailIdx = data.lastIndexOf('\x1b[<');
    let processPart = data;
    if (tailIdx >= 0) {
      const tail = data.slice(tailIdx);
      if (/^\x1b\[<[\d;]*$/.test(tail) && tail.length < 24) {
        processPart = data.slice(0, tailIdx);
        pending = tail;
        flushTimer = setTimeout(() => {
          if (pending) {
            keyStream.write(pending);
            pending = '';
          }
        }, 30);
        flushTimer.unref?.();
      }
    }

    let last = 0;
    sgrRe.lastIndex = 0;
    let m;
    while ((m = sgrRe.exec(processPart)) !== null) {
      if (m.index > last) {
        keyStream.write(processPart.slice(last, m.index));
      }
      if (onMouse) {
        onMouse({
          btn: Number(m[1]),
          col: Number(m[2]),
          row: Number(m[3]),
          release: m[4] === 'm',
        });
      }
      last = m.index + m[0].length;
    }
    if (last < processPart.length) {
      keyStream.write(processPart.slice(last));
    }
  });

  return keyStream;
}

export function isEnterKey(key, str) {
  return key?.name === 'return' || key?.name === 'enter' || str === '\r' || str === '\n';
}

export function isUpKey(key) {
  return key?.name === 'up' || key?.sequence === '\x1b[A' || key?.sequence === '\x1bOA';
}

export function isDownKey(key) {
  return key?.name === 'down' || key?.sequence === '\x1b[B' || key?.sequence === '\x1bOB';
}

export function isLeftKey(key) {
  return key?.name === 'left' || key?.sequence === '\x1b[D' || key?.sequence === '\x1bOD';
}

export function isRightKey(key) {
  return key?.name === 'right' || key?.sequence === '\x1b[C' || key?.sequence === '\x1bOC';
}
