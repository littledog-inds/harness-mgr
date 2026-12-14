// Incremental JSON-RPC stdio stream parser supporting Content-Length framing and NDJSON.

import {
  CONTENT_LENGTH_LINE_RE,
  CONTENT_LENGTH_PREFIX_RE,
  MAX_HEADER_BYTES,
  MAX_STDIO_RESPONSE_BYTES,
} from './constants.js';

/**
 * Incremental JSON-RPC stdio stream parser supporting both `Content-Length` framed
 * messages and newline-delimited JSON-RPC messages.
 *
 * @param {(msg: any) => void} onMessage
 * @param {(reason: string, fatal?: boolean) => void} onMalformed
 * @param {number} [maxBufferBytes]
 */
export function createJsonRpcStreamParser(onMessage, onMalformed, maxBufferBytes = MAX_STDIO_RESPONSE_BYTES) {
  let buf = Buffer.alloc(0);
  let aborted = false;

  const emitJsonLine = (rawText) => {
    const trimmed = rawText.trim();
    if (!trimmed) return;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        onMessage(parsed);
      } else {
        onMalformed('JSON-RPC response must be a JSON object', false);
      }
    } catch {
      onMalformed('Malformed JSON-RPC output on stdout', false);
    }
  };

  const drain = () => {
    while (!aborted && buf.length > 0) {
      let skip = 0;
      while (skip < buf.length && (buf[skip] === 0x0d || buf[skip] === 0x0a)) {
        skip++;
      }
      if (skip > 0) {
        buf = buf.subarray(skip);
        if (buf.length === 0) break;
      }

      const headProbe = buf.subarray(0, Math.min(buf.length, 32)).toString('ascii');
      if (CONTENT_LENGTH_PREFIX_RE.test(headProbe)) {
        let sepIdx = buf.indexOf('\r\n\r\n');
        let sepLen = 4;
        if (sepIdx === -1) {
          sepIdx = buf.indexOf('\n\n');
          sepLen = 2;
        }
        if (sepIdx === -1) {
          if (buf.length > MAX_HEADER_BYTES) {
            aborted = true;
            onMalformed('Oversized Content-Length header', true);
          }
          return;
        }
        const headerBlock = buf.subarray(0, sepIdx).toString('ascii');
        let contentLength = -1;
        for (const hLine of headerBlock.split(/\r?\n/)) {
          const m = hLine.trim().match(CONTENT_LENGTH_LINE_RE);
          if (m) {
            contentLength = Number.parseInt(m[1], 10);
            break;
          }
        }
        if (!Number.isInteger(contentLength) || contentLength < 0 || contentLength > maxBufferBytes) {
          aborted = true;
          onMalformed('Invalid Content-Length frame size', true);
          return;
        }
        const bodyStart = sepIdx + sepLen;
        if (buf.length < bodyStart + contentLength) {
          return;
        }
        const bodyText = buf.subarray(bodyStart, bodyStart + contentLength).toString('utf8');
        buf = buf.subarray(bodyStart + contentLength);
        emitJsonLine(bodyText);
        continue;
      }

      const nlIdx = buf.indexOf(0x0a);
      if (nlIdx === -1) {
        return;
      }
      const lineText = buf.subarray(0, nlIdx).toString('utf8');
      buf = buf.subarray(nlIdx + 1);
      emitJsonLine(lineText);
    }
  };

  return {
    /**
     * @param {Buffer | string} chunk
     */
    push(chunk) {
      if (aborted || !chunk) return;
      const chunkBuf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      if (buf.length + chunkBuf.length > maxBufferBytes) {
        aborted = true;
        buf = Buffer.alloc(0);
        onMalformed(`MCP stdout exceeded ${Math.round(maxBufferBytes / 1024)} KiB safety limit`, true);
        return;
      }
      buf = buf.length === 0 ? chunkBuf : Buffer.concat(/** @type {any[]} */ ([buf, chunkBuf]));
      drain();
    },
    flush() {
      if (aborted || buf.length === 0) return;
      const tail = buf.toString('utf8').trim();
      buf = Buffer.alloc(0);
      if (!tail) return;
      if (CONTENT_LENGTH_PREFIX_RE.test(tail)) {
        onMalformed('Truncated Content-Length frame', false);
        return;
      }
      emitJsonLine(tail);
    },
  };
}
