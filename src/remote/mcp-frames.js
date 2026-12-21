// MCP stdio uses one UTF-8 JSON-RPC message per line. Never forward a partial line.
import stream from 'node:stream';

export const MAX_MCP_FRAME_BYTES = 1024 * 1024;

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/** @param {any} msg */
function validEnvelope(msg) {
  if (!record(msg) || msg.jsonrpc !== '2.0') return false;
  const hasId = Object.hasOwn(msg, 'id');
  const validId = typeof msg.id === 'string' || Number.isSafeInteger(msg.id);
  // An uncorrelated error can omit the ID (MCP) or use null (JSON-RPC).
  const unknownId = 'error' in msg && (!hasId || msg.id === null);
  if (hasId && !validId && !unknownId) return false;
  if (Object.hasOwn(msg, 'method')) {
    return typeof msg.method === 'string' && msg.method.trim().length > 0 &&
      !('result' in msg || 'error' in msg) && (!('params' in msg) || record(msg.params));
  }
  if ((!hasId && !unknownId) || 'params' in msg || ('result' in msg) === ('error' in msg)) return false;
  return 'result' in msg ? record(msg.result) :
    record(msg.error) && Number.isSafeInteger(msg.error.code) && typeof msg.error.message === 'string';
}

/** Fixed storage bounds even a stream of one-byte chunks with no newline. */
export function mcpFrameFilter(enabled = () => true) {
  const buffer = Buffer.alloc(MAX_MCP_FRAME_BYTES);
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let size = 0;
  return new stream.Transform({
    transform(chunk, _encoding, done) {
      let start = 0;
      while (start < chunk.length) {
        const lf = chunk.indexOf(10, start);
        const end = lf < 0 ? chunk.length : lf;
        if (size + end - start > buffer.length) return done(new Error('oversized'));
        size += chunk.copy(buffer, size, start, end);
        if (lf < 0) break;
        if (size && buffer[size - 1] === 13) size--;
        const bytes = buffer.subarray(0, size);
        let valid = false;
        try {
          valid = !bytes.includes(13) && validEnvelope(JSON.parse(decoder.decode(bytes)));
        } catch {
          // Never propagate decoder/parser diagnostics containing payload fragments.
          valid = false;
        }
        if (!valid) return done(new Error('invalid-frame'));
        if (!enabled()) return done(new Error('revoked'));
        // Preserve numeric precision and escapes. Do not retain a view into the reusable buffer.
        this.push(Buffer.concat([bytes, Buffer.from('\n')]));
        size = 0;
        start = end + 1;
      }
      done();
    },
    flush(done) {
      done(size ? new Error('invalid-frame') : null);
    },
  });
}
