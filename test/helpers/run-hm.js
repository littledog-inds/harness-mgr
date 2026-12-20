// Reusable CLI runner helpers for spawning bin/hm.js cleanly across platforms.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const HM_BIN = path.join(REPO_ROOT, 'bin', 'hm.js');

/**
 * Spawn `bin/hm.js` synchronously with `shell: false` and `windowsHide: true`.
 * Accepts a `createSandbox()` object or `{ env, cwd, nodeArgs, input, timeout, stdio }`.
 *
 * @param {string[]} args
 * @param {Record<string, any>} [sandboxOrOpts={}]
 * @param {Record<string, string | undefined>} [extraEnv={}]
 * @param {Record<string, any>} [spawnOpts={}]
 */
export function runHm(args, sandboxOrOpts = {}, extraEnv = {}, spawnOpts = {}) {
  const baseEnv = sandboxOrOpts?.env && typeof sandboxOrOpts.env === 'object' ? sandboxOrOpts.env : process.env;
  const mergedEnv = { ...baseEnv };
  for (const [k, v] of Object.entries(extraEnv || {})) {
    if (v === undefined) delete mergedEnv[k];
    else mergedEnv[k] = v;
  }

  const nodeArgs = Array.isArray(spawnOpts.nodeArgs)
    ? spawnOpts.nodeArgs
    : Array.isArray(sandboxOrOpts?.nodeArgs)
      ? sandboxOrOpts.nodeArgs
      : [];

  const cwd =
    spawnOpts.cwd ??
    sandboxOrOpts?.cwd ??
    sandboxOrOpts?.work ??
    sandboxOrOpts?.root ??
    REPO_ROOT;

  const { nodeArgs: _ignoredNodeArgs, ...restSpawnOpts } = spawnOpts || {};
  const forwardedFromSecond = {};
  for (const key of ['input', 'timeout', 'stdio', 'maxBuffer']) {
    if (sandboxOrOpts && sandboxOrOpts[key] !== undefined) {
      forwardedFromSecond[key] = sandboxOrOpts[key];
    }
  }
  const res = spawnSync(process.execPath, [...nodeArgs, HM_BIN, ...args], {
    cwd,
    env: mergedEnv,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 30_000,
    ...forwardedFromSecond,
    ...restSpawnOpts,
  });

  return {
    ...res,
    code: res.status,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
}

/**
 * Spawn `bin/hm.js` and parse stdout as JSON. Throws with captured output on non-zero exit or invalid JSON.
 *
 * @param {string[]} args
 * @param {Record<string, any>} [sandboxOrOpts={}]
 * @param {Record<string, string | undefined>} [extraEnv={}]
 * @param {Record<string, any>} [spawnOpts={}]
 */
export function runHmJson(args, sandboxOrOpts = {}, extraEnv = {}, spawnOpts = {}) {
  const res = runHm(args, sandboxOrOpts, extraEnv, spawnOpts);
  if (res.status !== 0) {
    throw new Error(
      `hm ${args.join(' ')} exited with status ${res.status}\nstdout: ${res.stdout}\nstderr: ${res.stderr}`
    );
  }
  return {
    ...res,
    json: JSON.parse(res.stdout),
  };
}
