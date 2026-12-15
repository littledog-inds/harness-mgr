import path from 'node:path';
import { stripAnsi } from './text.js';

export const TLS_UNKNOWN_ISSUER_CODE = '[TLS_UNKNOWN_ISSUER]';

const MAX_SCAN_CHARS = 4096;

// Linear-time patterns matching corporate TLS-inspecting proxy / untrusted root CA errors
// across Rustls (`uv`, `cargo`), OpenSSL (`curl`, `git`, Python), Node/npm, Go, and Windows Schannel.
const TLS_UNKNOWN_ISSUER_PATTERNS = Object.freeze([
  /\binvalid peer certificate\s*:\s*UnknownIssuer\b/i,
  /\bCertificateError::UnknownIssuer\b/i,
  /\bunable to get local issuer certificate\b/i,
  /\bUNABLE_TO_GET_ISSUER_CERT(?:_LOCALLY)?\b/,
  /\bSELF_SIGNED_CERT_IN_CHAIN\b/,
  /\bself[- ]signed certificate in certificate chain\b/i,
  /\bDEPTH_ZERO_SELF_SIGNED_CERT\b/,
  /\bUNABLE_TO_VERIFY_LEAF_SIGNATURE\b/,
  /\bunable to verify the first certificate\b/i,
  /\bCERT_UNTRUSTED\b/,
  /\bx509:\s*certificate signed by unknown authority\b/i,
  /\bSEC_E_UNTRUSTED_ROOT\b/,
  /\bcertificate chain was issued by an authority that is not trusted\b/i,
]);

/**
 * Return true when command output or an error message indicates a TLS unknown-issuer /
 * untrusted root CA error (typical behind corporate TLS-inspecting proxies).
 *
 * @param {unknown} text
 * @returns {boolean}
 */
export function isTlsUnknownIssuerError(text) {
  if (typeof text !== 'string' || !text) return false;
  const clean = stripAnsi(text.slice(0, MAX_SCAN_CHARS));
  for (const re of TLS_UNKNOWN_ISSUER_PATTERNS) {
    if (re.test(clean)) return true;
  }
  return false;
}

/**
 * Return true when a package update action invokes `uv self update`.
 *
 * @param {{ cmd?: unknown, args?: unknown } | null | undefined} action
 * @returns {boolean}
 */
export function isUvSelfUpdateAction(action) {
  if (!action || typeof action.cmd !== 'string' || !Array.isArray(action.args)) return false;
  const trimmed = action.cmd.trim();
  if (!trimmed) return false;
  const base = path.posix.basename(trimmed.replace(/\\/g, '/')).toLowerCase();
  if (base !== 'uv' && base !== 'uv.exe') return false;
  return action.args.length >= 2 && action.args[0] === 'self' && action.args[1] === 'update';
}

/**
 * @param {unknown} val
 * @returns {boolean}
 */
function isTruthyEnvFlag(val) {
  if (typeof val !== 'string') return false;
  const norm = val.trim().toLowerCase();
  return norm === 'true' || norm === '1' || norm === 'yes';
}

/**
 * @param {Record<string, string | undefined> | null | undefined} env
 * @param {string} key
 * @param {boolean} isWin
 * @returns {string | undefined}
 */
function readEnvKey(env, key, isWin) {
  if (!env || typeof env !== 'object') return undefined;
  if (!isWin) return env[key];
  const target = key.toLowerCase();
  let found;
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === target) found = v;
  }
  return found;
}

/**
 * Return true when both `UV_SYSTEM_CERTS` and `UV_NATIVE_TLS` are already enabled in `env`.
 *
 * @param {Record<string, string | undefined> | null | undefined} env
 * @param {string} [platform]
 * @returns {boolean}
 */
export function hasUvSystemCertsEnabled(env, platform = process.platform) {
  const isWin = platform === 'win32';
  return (
    isTruthyEnvFlag(readEnvKey(env, 'UV_SYSTEM_CERTS', isWin)) &&
    isTruthyEnvFlag(readEnvKey(env, 'UV_NATIVE_TLS', isWin))
  );
}

/**
 * Clone `baseEnv` with `UV_SYSTEM_CERTS=true` and `UV_NATIVE_TLS=true` enabled so `uv` uses the
 * OS native CA trust store with full TLS verification (never disabling certificate validation).
 *
 * @param {Record<string, string | undefined> | null | undefined} [baseEnv]
 * @param {string} [platform]
 * @returns {Record<string, string | undefined>}
 */
export function buildUvSystemCertsEnv(baseEnv = process.env, platform = process.platform) {
  const src = baseEnv && typeof baseEnv === 'object' ? baseEnv : process.env;
  const isWin = platform === 'win32';
  /** @type {Record<string, string | undefined>} */
  const next = {};
  for (const [k, v] of Object.entries(src)) {
    if (isWin) {
      const lower = k.toLowerCase();
      if (lower === 'uv_system_certs' || lower === 'uv_native_tls') continue;
    } else if (k === 'UV_SYSTEM_CERTS' || k === 'UV_NATIVE_TLS') {
      continue;
    }
    next[k] = v;
  }
  next.UV_SYSTEM_CERTS = 'true';
  next.UV_NATIVE_TLS = 'true';
  return next;
}

/**
 * Build an actionable remediation hint for corporate TLS-inspecting proxy certificate failures.
 * Never suggests disabling TLS verification.
 *
 * @param {{ retriedWithSystemCerts?: boolean }} [opts]
 * @returns {string}
 */
export function buildTlsProxyFailureHint(opts = {}) {
  if (opts?.retriedWithSystemCerts) {
    return (
      'TLS certificate verification failed even after retrying with OS system certificates ' +
      '(UV_SYSTEM_CERTS=true, UV_NATIVE_TLS=true), likely due to a corporate TLS-inspecting proxy ' +
      'whose root CA is not in the OS trust store. Install your corporate root CA into the OS CA store ' +
      '(on Linux/WSL: `sudo update-ca-certificates`), or set `SSL_CERT_FILE` (uv/OpenSSL/Python) ' +
      'and `NODE_EXTRA_CA_CERTS` (Node/npm) to your PEM CA bundle.'
    );
  }
  return (
    'TLS certificate verification failed (likely a corporate TLS-inspecting proxy). ' +
    'Install your corporate root CA into the OS CA store (on Linux/WSL: `sudo update-ca-certificates`), ' +
    'set `UV_SYSTEM_CERTS=true` / `UV_NATIVE_TLS=true` for uv, or point `SSL_CERT_FILE` ' +
    '(uv/OpenSSL/Python) and `NODE_EXTRA_CA_CERTS` (Node/npm) to your PEM CA bundle.'
  );
}

/**
 * Track whether a streaming command emitted a TLS unknown-issuer error on stdout/stderr.
 *
 * @returns {{
 *   push: (line: unknown, meta?: unknown) => void,
 *   detected: () => boolean,
 *   tap: <A extends unknown[]>(onLine: (line: unknown, isErr?: unknown, meta?: unknown, ...rest: A) => void) =>
 *     (line: unknown, isErr?: unknown, meta?: unknown, ...rest: A) => void,
 * }}
 */
export function createTlsErrorTracker() {
  let matchedFinal = false;
  /** @type {Map<string, boolean>} */
  const previewMatched = new Map();

  const tracker = {
    /** @param {unknown} line @param {unknown} [meta] */
    push(line, meta) {
      const info = meta && typeof meta === 'object' ? /** @type {{ final?: unknown, stream?: unknown }} */ (meta) : {};
      if (info.stream === 'meta') return;
      const stream = typeof info.stream === 'string' ? info.stream : 'stdout';
      const isMatch = isTlsUnknownIssuerError(typeof line === 'string' ? line : String(line ?? ''));
      if (info.final === false) {
        previewMatched.set(stream, isMatch);
        return;
      }
      previewMatched.delete(stream);
      if (isMatch) matchedFinal = true;
    },
    detected() {
      if (matchedFinal) return true;
      for (const hit of previewMatched.values()) {
        if (hit) return true;
      }
      return false;
    },
    /** @param {(line: unknown, isErr?: unknown, meta?: unknown, ...rest: any[]) => void} onLine */
    tap(onLine) {
      const safe = typeof onLine === 'function' ? onLine : () => {};
      return (line, isErr, meta, ...rest) => {
        tracker.push(line, meta);
        safe(line, isErr, meta, ...rest);
      };
    },
  };
  return tracker;
}

/**
 * Attach TLS unknown-issuer diagnostics to a failed command result and optionally emit a meta hint line.
 *
 * @param {Record<string, any>} res
 * @param {boolean} sawTlsError
 * @param {(line: unknown, isErr?: boolean, meta?: Record<string, any>) => void} onLine
 * @param {{ signal?: AbortSignal | null, emitFailureHint?: boolean }} [opts]
 * @returns {Record<string, any>}
 */
function attachTlsDiagnostics(res, sawTlsError, onLine, opts = {}) {
  if (!res || res.ok || res.cancelled || res.skipped || opts.signal?.aborted) return res;
  if (!sawTlsError && !isTlsUnknownIssuerError(res.error)) return res;
  const failureHint = buildTlsProxyFailureHint({ retriedWithSystemCerts: Boolean(res.retriedWithSystemCerts) });
  if (opts.emitFailureHint !== false && typeof onLine === 'function') {
    onLine(`Hint: ${failureHint}`, true, {
      replace: false,
      stream: 'meta',
      final: true,
      isFailureHint: true,
    });
  }
  return {
    ...res,
    failureReason: res.failureReason || TLS_UNKNOWN_ISSUER_CODE,
    failureHint: res.failureHint || failureHint,
  };
}

/**
 * Run an update action via `runCommand`. When `uv self update` fails with a TLS unknown-issuer
 * error, automatically retries once with `UV_SYSTEM_CERTS=true` and `UV_NATIVE_TLS=true` in the
 * child environment (keeping full TLS verification via the OS trust store). Attaches corporate
 * TLS proxy failure diagnostics when any update fails with a TLS unknown-issuer error.
 *
 * @param {{ cmd: string, args?: string[], cwd?: string }} action
 * @param {(line: unknown, isErr?: boolean, meta?: Record<string, any>) => void} onLine
 * @param {Record<string, any>} opts
 * @param {(cmd: string, args: string[], runOpts: Record<string, any>) => Promise<Record<string, any>>} runCommand
 * @returns {Promise<Record<string, any>>}
 */
export async function runUpdateActionWithTlsRetry(action, onLine, opts, runCommand) {
  const safeOnLine = typeof onLine === 'function' ? onLine : () => {};
  const platform = typeof opts?.platform === 'string' ? opts.platform : process.platform;
  const hasExplicitEnv = Boolean(opts?.env && typeof opts.env === 'object');
  const baseEnv = hasExplicitEnv ? opts.env : process.env;
  const args = Array.isArray(action.args) ? action.args : [];

  const attempt1 = createTlsErrorTracker();
  let res = await runCommand(action.cmd, args, {
    cwd: action.cwd,
    ...(hasExplicitEnv ? { env: opts.env } : {}),
    onLine: attempt1.tap(safeOnLine),
    signal: opts?.signal,
  });

  let finalTracker = attempt1;
  const attempt1Tls = attempt1.detected() || isTlsUnknownIssuerError(res?.error);
  const canRetryUvTls =
    !res?.ok &&
    !res?.cancelled &&
    !opts?.signal?.aborted &&
    attempt1Tls &&
    isUvSelfUpdateAction(action) &&
    !hasUvSystemCertsEnabled(baseEnv, platform);

  if (canRetryUvTls) {
    safeOnLine(
      '⚠ TLS unknown-issuer error detected; retrying uv self update with OS system certificates (UV_SYSTEM_CERTS=true, UV_NATIVE_TLS=true)…',
      false,
      { replace: false, stream: 'meta', final: true, isRetryStart: true }
    );
    const retryEnv = buildUvSystemCertsEnv(baseEnv, platform);
    const attempt2 = createTlsErrorTracker();
    const retryRes = await runCommand(action.cmd, args, {
      cwd: action.cwd,
      env: retryEnv,
      onLine: attempt2.tap(safeOnLine),
      signal: opts?.signal,
    });
    res = { ...retryRes, retriedWithSystemCerts: true };
    finalTracker = attempt2;
  }

  return attachTlsDiagnostics(res, finalTracker.detected(), safeOnLine, opts);
}

/**
 * Run an install or auxiliary command via `runCommand` and attach corporate TLS proxy
 * failure diagnostics if the command fails with a TLS unknown-issuer error.
 *
 * @param {{ cmd: string, args?: string[], cwd?: string }} action
 * @param {(line: unknown, isErr?: boolean, meta?: Record<string, any>) => void} onLine
 * @param {Record<string, any>} opts
 * @param {(cmd: string, args: string[], runOpts: Record<string, any>) => Promise<Record<string, any>>} runCommand
 * @returns {Promise<Record<string, any>>}
 */
export async function runActionWithTlsDiagnostics(action, onLine, opts, runCommand) {
  const safeOnLine = typeof onLine === 'function' ? onLine : () => {};
  const args = Array.isArray(action.args) ? action.args : [];
  const tracker = createTlsErrorTracker();
  const res = await runCommand(action.cmd, args, {
    cwd: opts?.cwd ?? action.cwd,
    ...(opts?.env !== undefined ? { env: opts.env } : {}),
    onLine: tracker.tap(safeOnLine),
    signal: opts?.signal,
  });
  return attachTlsDiagnostics(res, tracker.detected(), safeOnLine, opts);
}
