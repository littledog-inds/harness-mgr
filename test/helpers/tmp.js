// Temp directory helpers for isolated tests (#264).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rmTemp } from './rm-temp.js';

export { rmTemp };

/**
 * Create a unique temporary directory under `os.tmpdir()`.
 *
 * @param {string} [prefix='hm-test-']
 * @returns {string}
 */
export function makeTempDir(prefix = 'hm-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * Create a temporary directory, invoke `fn(dir)`, and clean it up in `finally`.
 * Supports both synchronous and async callbacks.
 *
 * @template T
 * @param {string | ((dir: string) => T | Promise<T>)} prefixOrFn
 * @param {(dir: string) => T | Promise<T>} [maybeFn]
 * @returns {Promise<T>}
 */
export async function withTempDir(prefixOrFn, maybeFn) {
  const prefix = typeof prefixOrFn === 'function' ? 'hm-test-' : prefixOrFn;
  const fn = typeof prefixOrFn === 'function' ? prefixOrFn : maybeFn;
  if (typeof fn !== 'function') {
    throw new TypeError('withTempDir requires a callback function');
  }
  const dir = makeTempDir(prefix);
  try {
    return await fn(dir);
  } finally {
    rmTemp(dir);
  }
}
