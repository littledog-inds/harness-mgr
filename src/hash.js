// @ts-check
import crypto from 'node:crypto';

/**
 * Compute lowercase hex SHA-256 digest of a UTF-8 string or binary buffer.
 *
 * @param {Buffer | Uint8Array | string} data
 * @returns {string}
 */
export function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}
