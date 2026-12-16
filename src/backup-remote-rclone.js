// @ts-check
// Opt-in rclone offsite backup adapter (S3 / B2 / R2 / GDrive / etc.) (#648).
// Dispatches to user-installed `rclone` with `shell: false`, validated absolute executable path, and bounded I/O.

import { spawn } from 'node:child_process';
import path from 'node:path';
import { resolveCommandOnPath } from './ecosystem/shared.js';
import { isExecutableFile } from './fs-safe.js';
import { IS_WIN } from './platform.js';
import { killSurvivingProcessGroup, terminateChildProcess } from './subprocess.js';

const RCLONE_TARGET_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}:[^\x00-\x1f]*$/;
const MAX_RCLONE_OUTPUT_BYTES = 16 * 1024 * 1024;
const DEFAULT_RCLONE_TIMEOUT_MS = 60_000;

/**
 * Validate an rclone remote target string (`<remoteName>:<path>` without leading `-` or `..` traversal).
 *
 * @param {string} target
 * @returns {{ ok: true, target: string } | { ok: false, error: string }}
 */
export function validateRcloneTarget(target) {
  if (typeof target !== 'string' || !target.trim()) {
    return { ok: false, error: 'rclone target is required (e.g. myremote:hm-backups)' };
  }
  const trimmed = target.trim();
  if (trimmed.startsWith('-') || !RCLONE_TARGET_RE.test(trimmed)) {
    return { ok: false, error: `Invalid rclone target "${trimmed}" (expected <remote>:<path>)` };
  }
  const colonIdx = trimmed.indexOf(':');
  const prefix = trimmed.slice(0, colonIdx + 1);
  const remotePart = trimmed.slice(colonIdx + 1);
  if (remotePart.includes('\\') || remotePart.split('/').some((seg) => seg === '..')) {
    return { ok: false, error: `Invalid rclone path traversal in "${trimmed}"` };
  }
  const cleanRemote = /^\/+$/.test(remotePart) ? '/' : remotePart.replace(/\/+$/, '');
  return { ok: true, target: `${prefix}${cleanRemote}` };
}

/**
 * Resolve and validate an absolute executable path for `rclone`.
 *
 * @param {string | null | undefined} explicitPath
 * @returns {{ ok: true, path: string } | { ok: false, error: string }}
 */
export function resolveValidatedRclonePath(explicitPath) {
  if (typeof explicitPath === 'string' && explicitPath.trim()) {
    const candidate = explicitPath.trim();
    if (!path.isAbsolute(candidate)) {
      return { ok: false, error: `rclone executable path must be absolute: "${candidate}"` };
    }
    const resolved = path.resolve(candidate);
    if (!isExecutableFile(resolved)) {
      return { ok: false, error: `rclone executable not found or not executable: "${resolved}"` };
    }
    return { ok: true, path: resolved };
  }
  const found = resolveCommandOnPath('rclone');
  if (!found || !path.isAbsolute(found) || !isExecutableFile(found)) {
    return { ok: false, error: 'rclone executable not found on PATH (install rclone or pass --rclone-path <abs-path>)' };
  }
  return { ok: true, path: found };
}

/**
 * Spawn `rclone` with `shell: false` and bounded stdout/stderr buffers.
 *
 * @param {string} binPath
 * @param {string[]} args
 * @param {{ input?: Buffer | null, timeoutMs?: number, signal?: AbortSignal | null }} [opts]
 * @returns {Promise<{ code: number, stdout: Buffer, stderr: string }>}
 */
function runRcloneSubprocess(binPath, args, opts = {}) {
  if (opts.signal?.aborted) {
    return Promise.reject(Object.assign(new Error('rclone command aborted'), { code: 'EABORTED' }));
  }
  const timeoutMs = Number(opts.timeoutMs) || DEFAULT_RCLONE_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const child = spawn(binPath, args, {
      shell: false,
      detached: !IS_WIN,
      windowsHide: true,
      stdio: [opts.input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    const pgid = !IS_WIN && child.pid && child.pid > 0 ? child.pid : null;
    /** @type {Buffer[]} */
    const outChunks = [];
    /** @type {Buffer[]} */
    const errChunks = [];
    let outLen = 0;
    let errLen = 0;
    let settled = false;

    const killTree = () => {
      terminateChildProcess(child, { isWin: IS_WIN, graceMs: 500 });
      if (pgid) killSurvivingProcessGroup(pgid);
    };
    const cleanup = () => {
      clearTimeout(timer);
      if (opts.signal && onAbort) opts.signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      killTree();
      reject(Object.assign(new Error(`rclone ${args[0] || ''} aborted`), { code: 'EABORTED' }));
    };
    if (opts.signal) opts.signal.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      killTree();
      reject(Object.assign(new Error(`rclone ${args[0] || ''} timed out after ${timeoutMs}ms`), { code: 'ETIMEDOUT' }));
    }, timeoutMs);

    child.stdout.on('data', (/** @type {Buffer} */ chunk) => {
      if (outLen + chunk.length > MAX_RCLONE_OUTPUT_BYTES) {
        if (!settled) {
          settled = true;
          cleanup();
          killTree();
          reject(Object.assign(new Error('rclone output exceeded 16 MiB cap'), { code: 'E2BIG' }));
        }
        return;
      }
      outLen += chunk.length;
      outChunks.push(chunk);
    });

    child.stderr.on('data', (/** @type {Buffer} */ chunk) => {
      if (errLen < 65536) {
        errChunks.push(chunk.subarray(0, 65536 - errLen));
        errLen += chunk.length;
      }
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        code: typeof code === 'number' ? code : 1,
        stdout: Buffer.concat(outChunks, outLen),
        stderr: Buffer.concat(errChunks).toString('utf8').trim(),
      });
    });

    if (opts.input && child.stdin) {
      child.stdin.on('error', () => {
        // Child may exit early; close listener reports exit status.
      });
      child.stdin.end(opts.input);
    }
  });
}

/**
 * Create an opt-in `rclone` offsite backup adapter (`list`, `get`, `put`, `del`, `check`).
 *
 * @param {{ target: string, rclonePath?: string | null, validateKey: (key: string) => string }} cfg
 * @param {{ execFn?: typeof runRcloneSubprocess, timeoutMs?: number, offline?: boolean, signal?: AbortSignal | null }} [opts]
 * @feature backup-store
 * @feature subprocess
 * @boundary Invokes validated absolute rclone binaries with shell: false and strict remote key/target validation.
 */
export function createRcloneRemoteAdapter(cfg, opts = {}) {
  const validateKey = cfg.validateKey;
  const rawExecFn = typeof opts.execFn === 'function' ? opts.execFn : runRcloneSubprocess;
  const targetRes = /** @type {any} */ (validateRcloneTarget(cfg.target));

  const execFn = (/** @type {string} */ bin, /** @type {string[]} */ args, /** @type {any} */ callOpts = {}) =>
    rawExecFn(bin, args, { ...callOpts, signal: opts.signal || null });

  const ensureReady = () => {
    if (opts.offline) {
      throw Object.assign(new Error('Offline mode disables rclone offsite remote network operations'), { code: 'OFFLINE_MODE' });
    }
    if (!targetRes.ok) throw Object.assign(new Error(targetRes.error), { code: 'EINVAL' });
    const bin = /** @type {any} */ (resolveValidatedRclonePath(cfg.rclonePath));
    if (!bin.ok) throw Object.assign(new Error(bin.error), { code: 'ENOENT' });
    return { baseTarget: targetRes.target, binPath: bin.path };
  };

  const joinRemote = (/** @type {string} */ base, /** @type {string} */ rel) => {
    if (!rel) return base;
    return base.endsWith(':') || base.endsWith('/') ? `${base}${rel}` : `${base}/${rel}`;
  };

  return {
    type: /** @type {const} */ ('rclone'),
    supportsAtomicExclusive: false,
    supportsRemoteLock: false,

    /** @param {string} [prefix] */
    async list(prefix = '') {
      const { baseTarget, binPath } = ensureReady();
      const cleanPrefix = String(prefix || '').replace(/^\/+/, '').replace(/\/+$/, '');
      const listTarget = cleanPrefix ? joinRemote(baseTarget, cleanPrefix) : baseTarget;
      const res = await execFn(binPath, ['lsf', '--files-only', '-R', listTarget], { timeoutMs: opts.timeoutMs });
      if (res.code !== 0) {
        const partialOut = res.stdout.toString('utf8').trim();
        if (!partialOut && /not found|doesn't exist|directory not found/i.test(res.stderr)) {
          if (!cleanPrefix) return [];
          const topDir = cleanPrefix.split('/')[0];
          const rootProbe = await execFn(binPath, ['lsf', '--max-depth', '1', '--dirs-only', baseTarget], { timeoutMs: opts.timeoutMs });
          if (rootProbe.code === 0) {
            const dirs = rootProbe.stdout.toString('utf8').split(/\r?\n/).map((s) => s.trim().replace(/\/+$/, ''));
            if (!dirs.includes(topDir)) return [];
          }
        }
        throw Object.assign(new Error(`rclone lsf incomplete: ${res.stderr || `exit ${res.code}`}`), { code: 'EINCOMPLETE' });
      }
      return res.stdout
        .toString('utf8')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((rel) => (cleanPrefix ? `${cleanPrefix}/${rel}` : rel).replace(/\/+/g, '/'))
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    },

    /** @param {string} rawKey */
    async get(rawKey) {
      const { baseTarget, binPath } = ensureReady();
      const key = validateKey(rawKey);
      const res = await execFn(binPath, ['cat', joinRemote(baseTarget, key)], { timeoutMs: opts.timeoutMs });
      if (res.code !== 0) {
        if (/not found|object not found|no such/i.test(res.stderr)) return null;
        throw Object.assign(new Error(`rclone cat failed for "${key}": ${res.stderr || `exit ${res.code}`}`), { code: 'EIO' });
      }
      return res.stdout;
    },

    /** @param {string} rawKey @param {Buffer | string} bytes */
    async put(rawKey, bytes) {
      const { baseTarget, binPath } = ensureReady();
      const key = validateKey(rawKey);
      const payload = Buffer.isBuffer(bytes) ? bytes : Buffer.from(String(bytes), 'utf8');
      const res = await execFn(binPath, ['rcat', joinRemote(baseTarget, key)], {
        input: payload,
        timeoutMs: opts.timeoutMs,
      });
      if (res.code !== 0) {
        throw Object.assign(new Error(`rclone rcat failed for "${key}": ${res.stderr || `exit ${res.code}`}`), { code: 'EIO' });
      }
    },

    /** @param {string} rawKey */
    async del(rawKey) {
      const { baseTarget, binPath } = ensureReady();
      const key = validateKey(rawKey);
      const res = await execFn(binPath, ['deletefile', joinRemote(baseTarget, key)], { timeoutMs: opts.timeoutMs });
      if (res.code !== 0) {
        if (/not found|object not found|no such/i.test(res.stderr)) return false;
        throw Object.assign(new Error(`rclone deletefile failed for "${key}": ${res.stderr || `exit ${res.code}`}`), { code: 'EIO' });
      }
      return true;
    },

    async check() {
      if (opts.offline) {
        return { ok: false, type: 'rclone', target: cfg.target, error: 'Offline mode disables rclone network checks', code: 'OFFLINE_MODE' };
      }
      if (!targetRes.ok) return { ok: false, type: 'rclone', target: cfg.target, error: targetRes.error, code: 'EINVAL' };
      const bin = /** @type {any} */ (resolveValidatedRclonePath(cfg.rclonePath));
      if (!bin.ok) return { ok: false, type: 'rclone', target: targetRes.target, error: bin.error, code: 'ENOENT' };
      const ver = await execFn(bin.path, ['version'], { timeoutMs: opts.timeoutMs });
      if (ver.code !== 0) {
        return { ok: false, type: 'rclone', target: targetRes.target, error: ver.stderr || 'rclone version failed', code: 'EIO' };
      }
      const probe = await execFn(bin.path, ['lsf', '--max-depth', '1', targetRes.target], { timeoutMs: opts.timeoutMs });
      const exists = probe.code === 0;
      const lines = exists ? probe.stdout.toString('utf8').split(/\r?\n/).map((s) => s.trim()) : [];
      const hasMeta = lines.includes('meta.json');
      if (!exists && !/not found|doesn't exist|directory not found/i.test(probe.stderr)) {
        return { ok: false, type: 'rclone', target: targetRes.target, error: probe.stderr || 'rclone remote check failed', code: 'EIO' };
      }
      return {
        ok: true,
        type: 'rclone',
        target: targetRes.target,
        rclonePath: bin.path,
        version: ver.stdout.toString('utf8').split(/\r?\n/)[0]?.trim() || 'rclone',
        exists,
        hasMeta,
      };
    },
  };
}
