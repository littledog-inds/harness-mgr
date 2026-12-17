// CLI runner helpers for spawning `bin/hm.js` hermetically (#264).
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..', '..');
export const HM_BIN = path.join(REPO_ROOT, 'bin', 'hm.js');

/**
 * Spawn `bin/hm.js` synchronously with `shell: false` and `windowsHide: true`.
 *
 * @param {string[]} [args=[]]
 * @param {{
 *   cwd?: string,
 *   env?: NodeJS.ProcessEnv,
 *   timeout?: number,
 *   input?: string | Buffer,
 *   maxBuffer?: number,
 * }} [opts={}]
 * @returns {import('node:child_process').SpawnSyncReturns<string>}
 */
export function runHm(args = [], opts = {}) {
  return spawnSync(process.execPath, [HM_BIN, ...args], {
    cwd: opts.cwd ?? REPO_ROOT,
    env: opts.env ?? process.env,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: opts.timeout ?? 15_000,
    input: opts.input,
    maxBuffer: opts.maxBuffer,
  });
}

/**
 * Spawn `bin/hm.js` and parse its JSON stdout.
 * Throws if the process fails to spawn, exits non-zero (unless `allowNonZero`), or emits invalid JSON.
 *
 * @param {string[]} [args=[]]
 * @param {{
 *   cwd?: string,
 *   env?: NodeJS.ProcessEnv,
 *   timeout?: number,
 *   input?: string | Buffer,
 *   allowNonZero?: boolean,
 * }} [opts={}]
 * @returns {{ res: import('node:child_process').SpawnSyncReturns<string>, data: any }}
 */
export function runHmJson(args = [], opts = {}) {
  const res = runHm(args, opts);
  if (res.error) {
    throw res.error;
  }
  if (!opts.allowNonZero && res.status !== 0) {
    throw new Error(`hm ${args.join(' ')} exited ${res.status}: ${(res.stderr || res.stdout || '').trim()}`);
  }
  const raw = (res.stdout || '').trim();
  if (!raw) {
    throw new Error(`hm ${args.join(' ')} produced empty stdout`);
  }
  return { res, data: JSON.parse(raw) };
}
