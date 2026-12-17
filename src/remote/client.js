// Zero-dependency remote control client for local IPC and authenticated LAN HTTP/HTTPS (#335)

import fs from 'node:fs';
import { IS_WIN } from '../platform.js';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import {
  isOfflineMode,
  isTraceNetEnabled,
  emitNetworkTrace,
  makeOfflineError,
} from '../net.js';
import {
  DEFAULT_REMOTE_REQUEST_TIMEOUT_MS,
  listLocalSessions,
  readTrustedSessionDescriptor,
  getRemoteSessionDir,
  assertTrustedIpcEndpoint,
  isLoopbackHost,
} from './protocol.js';
import { verifyWindowsPipeServerIdentity } from './win-security.js';
import { assertRemoteControlEnabled, getRemoteDisableReason, readRemoteControlConfig } from './policy.js';

const MAX_REMOTE_RESPONSE_BYTES = 4 * 1024 * 1024; // 4 MiB safety cap for screen/diagnostics RPCs
const MAX_REMOTE_EVENT_LINE_BYTES = 256 * 1024; // 256 KiB cap per NDJSON event line

const isLoopbackUrlHost = (hostname) => isLoopbackHost(hostname) || /^127(\.\d{1,3}){3}$/.test(hostname);

/** A bearer token sent over plaintext HTTP to another machine can be read by anyone on the path. */
function assertSafeHttpUrl(url, allowInsecureHttp) {
  if (allowInsecureHttp || url.protocol !== 'http:' || isLoopbackUrlHost(url.hostname)) return;
  throw new Error(
    `Refusing to send a bearer token over plaintext HTTP to "${url.hostname}". Use https://, or pass --allow-insecure-http on a trusted network.`
  );
}

function parseExactPositivePid(raw) {
  const str = String(raw ?? '').trim();
  if (!/^[1-9]\d*$/.test(str)) return null;
  const num = Number(str);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

function readCaCertFile(caFilePath, fsOps = fs) {
  let fd = null;
  try {
    const openFlags = (fs.constants.O_RDONLY || 0) | (fs.constants.O_NONBLOCK || 0);
    fd = fsOps.openSync(caFilePath, openFlags);
    const st = fsOps.fstatSync(fd);
    if (!st.isFile() || st.size <= 0 || st.size > 256 * 1024) {
      throw new Error('CA certificate file must be a non-empty regular PEM file (<= 256 KiB)');
    }
    const buf = Buffer.allocUnsafe(st.size);
    const bytesRead = fsOps.readSync(fd, buf, 0, st.size, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    if (fd !== null) {
      try { fsOps.closeSync(fd); } catch { /* best-effort fd close */ }
    }
  }
}

export function readTokenFromFile(tokenFilePath, fsOps = fs) {
  let fd = null;
  try {
    const openFlags = (fs.constants.O_RDONLY || 0) | (fs.constants.O_NONBLOCK || 0);
    fd = fsOps.openSync(tokenFilePath, openFlags);
    const st = fsOps.fstatSync(fd);
    if (!st.isFile() || st.size <= 0 || st.size > 4096) {
      throw new Error('Token file must be a small non-empty regular file');
    }
    const buf = Buffer.allocUnsafe(st.size);
    const bytesRead = fsOps.readSync(fd, buf, 0, st.size, 0);
    const tok = buf.subarray(0, bytesRead).toString('utf8').trim();
    if (!tok) throw new Error('Token file is empty');
    return tok;
  } finally {
    if (fd !== null) {
      try { fsOps.closeSync(fd); } catch { /* best-effort fd close */ }
    }
  }
}

/**
 * Resolve connection target with explicit selector precedence:
 * explicit `--url` / `--session` / `--pid` (mutually exclusive) ALWAYS take precedence over `HM_REMOTE_URL`.
 */
export function resolveRemoteTarget(opts = {}) {
  const env = opts.env || process.env;
  assertRemoteControlEnabled({ env });
  const explicitUrl = typeof opts.url === 'string' && opts.url.trim() ? opts.url.trim() : '';
  const explicitSession = typeof opts.sessionFile === 'string' && opts.sessionFile.trim() ? opts.sessionFile.trim() : '';
  const explicitPid =
    opts.pid !== undefined && opts.pid !== null && String(opts.pid).trim() !== '' ? String(opts.pid).trim() : '';
  const explicitCount = [explicitUrl, explicitSession, explicitPid].filter(Boolean).length;
  if (explicitCount > 1) {
    const err = new Error('Conflicting remote targets: specify only one of --url, --pid, or --session.');
    /** @type {any} */ (err).code = 'CONFLICTING_OPTIONS';
    throw err;
  }

  const envUrl = typeof env.HM_REMOTE_URL === 'string' ? env.HM_REMOTE_URL.trim() : '';
  const explicitToken =
    (typeof opts.token === 'string' && opts.token.trim()) ||
    (opts.tokenFile ? readTokenFromFile(opts.tokenFile) : '') ||
    '';
  const envToken = typeof env.HM_REMOTE_TOKEN === 'string' ? env.HM_REMOTE_TOKEN.trim() : '';

  /** Every way of picking a local session ends here, so the plaintext guard cannot be skipped. */
  const sessionTarget = (desc) => {
    if (!desc.ipcEndpoint && desc.httpUrl) assertSafeHttpUrl(new URL(desc.httpUrl), opts.allowInsecureHttp);
    // A Windows descriptor's permissions are not verified, so it may not choose where another token goes.
    if ((opts.isWin ?? IS_WIN) && explicitToken && explicitToken !== desc.token) {
      throw new Error('The supplied token does not match the session file. Use --url with --token-file instead.');
    }
    return {
      transport: desc.ipcEndpoint ? 'ipc' : 'http',
      ipcEndpoint: desc.ipcEndpoint || null,
      url: desc.httpUrl || null,
      token: explicitToken || desc.token,
      session: desc,
      allowInsecureHttp: Boolean(opts.allowInsecureHttp),
    };
  };

  /** A discovered descriptor names where a token will be sent, so it gets the same checks as `--session`. */
  const trustDiscovered = (listed) => {
    const desc = readTrustedSessionDescriptor(listed.sessionFile, {
      sessionDir: path.dirname(listed.sessionFile),
      isWin: opts.isWin ?? IS_WIN,
      ...(opts.winOps ? { winOps: opts.winOps } : {}),
    });
    if (desc.pid !== listed.pid) throw new Error('Remote session file changed while it was being read.');
    return desc;
  };

  const buildHttpTarget = (rawUrl) => {
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error(`Invalid remote URL "${rawUrl}". Expected http://<host>:<port> or https://<host>:<port>.`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Unsupported remote URL protocol "${parsed.protocol}". Use http:// or https://.`);
    }
    assertSafeHttpUrl(parsed, opts.allowInsecureHttp);
    const token = explicitToken || envToken;
    if (!token) {
      throw new Error(
        'Missing authentication token for remote URL. Set HM_REMOTE_TOKEN=<token> or pass --token-file <path>.'
      );
    }
    return {
      transport: 'http',
      url: parsed.toString().replace(/\/+$/, ''),
      token,
      allowInsecureHttp: Boolean(opts.allowInsecureHttp),
      caPem: typeof opts.caFile === 'string' && opts.caFile.trim() ? readCaCertFile(opts.caFile.trim()) : null,
    };
  };

  if (explicitUrl) {
    return buildHttpTarget(explicitUrl);
  }

  if (explicitSession) {
    const desc = readTrustedSessionDescriptor(explicitSession, {
      sessionDir: getRemoteSessionDir(opts),
      isWin: opts.isWin ?? IS_WIN,
      ...(opts.winOps ? { winOps: opts.winOps } : {}),
    });
    if (desc.ipcEndpoint) assertTrustedIpcEndpoint(desc.ipcEndpoint);
    return sessionTarget(desc);
  }

  if (explicitPid) {
    const wantPid = parseExactPositivePid(explicitPid);
    if (wantPid === null) {
      throw new Error(`Invalid PID "${explicitPid}". Expected a positive integer PID.`);
    }
    const sessions = listLocalSessions({ sessionDir: opts.sessionDir, cacheDir: opts.cacheDir });
    const found = sessions.find((s) => s.pid === wantPid);
    if (!found) {
      throw new Error(`No active hm remote-control session found for PID ${explicitPid}.`);
    }
    return sessionTarget(trustDiscovered(found));
  }

  if (envUrl) {
    return buildHttpTarget(envUrl);
  }

  const sessions = listLocalSessions({ sessionDir: opts.sessionDir, cacheDir: opts.cacheDir });
  if (sessions.length === 0) {
    throw new Error(
      'No active local hm remote-control sessions found. Start one with `hm --remote-control` or `hm remote spawn`, or connect to another machine with `--url http://<host>:<port>`.'
    );
  }
  if (sessions.length > 1) {
    const pids = sessions.map((s) => s.pid).join(', ');
    throw new Error(
      `Multiple active hm remote-control sessions found (PIDs: ${pids}). Specify one with --pid <pid> (or inspect with \`hm remote sessions\`).`
    );
  }
  return sessionTarget(trustDiscovered(sessions[0]));
}

/**
 * Re-checked right before connecting, whichever way the target was chosen. On Windows the pipe's
 * server process and its user are verified too, so a squatted pipe never receives the token (#526).
 */
async function verifyIpcPeer(target, opts = {}, signal = null) {
  const isWin = opts.isWin ?? IS_WIN;
  assertTrustedIpcEndpoint(target.ipcEndpoint, isWin);
  if (isWin) {
    const verify = opts.verifyPipeServer || verifyWindowsPipeServerIdentity;
    await verify(target.ipcEndpoint, target.session?.pid, signal ? { signal } : undefined);
  }
}

/**
 * Race `verifyIpcPeer` against an abort signal and optional deadline so a slow or hung Windows
 * pipe-identity helper cannot block `--timeout` or Ctrl+C up to `HELPER_TIMEOUT_MS` (#586).
 *
 * @param {any} target
 * @param {any} opts
 * @param {{ signal?: AbortSignal | null, timeoutMs?: number, timeoutMessage?: string, resolveOnAbort?: boolean }} [race]
 * @returns {Promise<boolean>} Resolves `true` only when `resolveOnAbort` is set and the signal aborted.
 */
function raceIpcPeerVerify(target, opts, { signal = null, timeoutMs = 0, timeoutMessage = '', resolveOnAbort = false } = {}) {
  if (signal?.aborted) {
    return resolveOnAbort ? Promise.resolve(true) : Promise.reject(makeAbortError());
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const probeAbort = new AbortController();
    let timer = null;
    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      signal?.removeEventListener?.('abort', onAbort);
    };
    const finish = (err, aborted = false) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(aborted);
    };
    const onAbort = () => {
      probeAbort.abort();
      if (resolveOnAbort) finish(null, true);
      else finish(makeAbortError());
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        probeAbort.abort();
        finish(new Error(timeoutMessage));
      }, timeoutMs);
    }
    verifyIpcPeer(target, opts, probeAbort.signal).then(
      () => finish(null, false),
      (err) => finish(err)
    );
  });
}

function callIpc(target, method, params, opts = {}) {
  const timeoutMs = Math.max(200, Math.floor(Number(opts.timeoutMs) || DEFAULT_REMOTE_REQUEST_TIMEOUT_MS));
  const deadline = performance.now() + timeoutMs;
  const id = `req-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;

  const signal = opts.signal || null;
  if (signal?.aborted) return Promise.reject(makeAbortError());

  const timeoutMessage = `Remote IPC request "${method}" timed out after ${timeoutMs}ms`;
  const connect = opts.connect || net.createConnection;

  return raceIpcPeerVerify(target, opts, { signal, timeoutMs, timeoutMessage }).then(() => new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(makeAbortError());
      return;
    }
    const remainingMs = deadline - performance.now();
    if (remainingMs <= 0) {
      reject(new Error(timeoutMessage));
      return;
    }
    let settled = false;
    let buf = '';
    const socket = connect(target.ipcEndpoint);
    const onAbort = () => finish(makeAbortError());
    signal?.addEventListener?.('abort', onAbort, { once: true });
    socket.setEncoding('utf8');

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      try { socket.destroy(); } catch { /* best-effort socket teardown */ }
    };
    const finish = (err, res) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(res);
    };

    const timer = setTimeout(() => {
      finish(new Error(timeoutMessage));
    }, Math.ceil(remainingMs));

    socket.on('connect', () => {
      socket.write(JSON.stringify({ id, token: target.token, method, params }) + '\n');
    });
    socket.on('data', (chunk) => {
      buf += chunk;
      const nlIdx = buf.indexOf('\n');
      if (nlIdx < 0) {
        if (Buffer.byteLength(buf, 'utf8') > MAX_REMOTE_RESPONSE_BYTES) {
          finish(new Error('Remote IPC response exceeded safety byte limit'));
        }
        return;
      }
      const rawLine = buf.slice(0, nlIdx);
      if (Buffer.byteLength(rawLine, 'utf8') > MAX_REMOTE_RESPONSE_BYTES) {
        finish(new Error('Remote IPC response exceeded safety byte limit'));
        return;
      }
      const line = rawLine.trim();
      try {
        const msg = JSON.parse(line);
        if (!msg.ok) {
          const err = new Error(msg.error || `Remote command "${method}" failed`);
          err.code = msg.code || 'REMOTE_ERROR';
          finish(err);
          return;
        }
        finish(null, msg.result);
      } catch (parseErr) {
        finish(new Error(`Invalid response from remote hm instance: ${parseErr.message}`));
      }
    });
    socket.on('error', (err) => {
      finish(new Error(`Could not connect to local hm IPC endpoint: ${err.message}`));
    });
    socket.on('end', () => {
      if (!settled) {
        finish(new Error('Remote hm IPC connection closed before response'));
      }
    });
  }));
}

// Backoff between attempts when the endpoint refuses the connection (#366). A refused connect never
// reached the server, so a retry cannot repeat a key press or an action. Total wait: 1 second.
const CONNECT_REFUSED_RETRY_DELAYS_MS = [100, 200, 300, 400];

function makeAbortError() {
  const err = Object.assign(new Error('Operation cancelled'), { code: 'ABORT_ERR', exitCode: 130 });
  err.name = 'AbortError';
  return err;
}

function sleepAbortable(ms, signal) {
  return new Promise(/** @param {(value?: any) => void} resolve */ (resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(makeAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

/**
 * HTTP(S) RPC with a short, bounded retry on a transient `ECONNREFUSED` (a listener that is still
 * binding, or WSL2 localhost forwarding that lags behind `hm remote spawn --http`). One deadline timer
 * covers every attempt, the backoff, and the response read: `timeoutMs` is the total budget, not an idle
 * timeout. `opts.signal` cancels both the backoff and the request.
 */
async function callHttp(target, method, params, opts = {}) {
  // Checked where the token is sent, so a hand-built target cannot skip it.
  assertSafeHttpUrl(new URL(target.url), target.allowInsecureHttp);
  const timeoutMs = Math.max(200, Math.floor(Number(opts.timeoutMs) || DEFAULT_REMOTE_REQUEST_TIMEOUT_MS));
  const signal = opts.signal || null;
  const deadline = performance.now() + timeoutMs;
  // The active attempt registers how to stop itself; the single timer below fires it at the deadline.
  let expireActive = null;
  // If the timer fires during backoff, no timer remains to stop another attempt.
  let expired = false;
  const deadlineTimer = setTimeout(() => {
    expired = true;
    expireActive?.();
  }, timeoutMs);
  let lastErr = null;
  const startRevocation = readRemoteControlConfig().remoteControlRevocation;
  try {
    for (let attempt = 0; ; attempt += 1) {
      if (signal?.aborted) throw makeAbortError();
      // A retry must not send the token after a switch-off made while it was waiting.
      assertRemoteControlEnabled();
      if (readRemoteControlConfig().remoteControlRevocation !== startRevocation) {
        throw Object.assign(new Error('Remote control was switched off during the request.'), { exitCode: 2, code: 'REMOTE_DISABLED' });
      }
      if (expired || performance.now() >= deadline) {
        throw lastErr || new Error(`Remote HTTP request "${method}" timed out after ${timeoutMs}ms`);
      }
      try {
        return await callHttpOnce(target, method, params, {
          timeoutMs,
          signal,
          env: opts.env || process.env,
          onDeadline: (fn) => {
            expireActive = fn;
          },
        });
      } catch (err) {
        lastErr = err;
        const delayMs = CONNECT_REFUSED_RETRY_DELAYS_MS[attempt];
        const refused = err?.cause?.code === 'ECONNREFUSED';
        if (!refused || delayMs === undefined || performance.now() + delayMs >= deadline) throw err;
        await sleepAbortable(delayMs, signal);
      }
    }
  } finally {
    clearTimeout(deadlineTimer);
  }
}

function callHttpOnce(target, method, params, { timeoutMs, signal, onDeadline, env = process.env }) {
  const fullUrl = new URL('/api/v1/rpc', `${target.url}/`);
  const purpose = `remote control HTTP RPC (${method})`;
  const traceEnabled = isTraceNetEnabled({ env });
  if (isOfflineMode({ env })) {
    if (traceEnabled) {
      emitNetworkTrace({ method: 'POST', url: fullUrl, purpose, blocked: true });
    }
    return Promise.reject(makeOfflineError(purpose));
  }
  if (traceEnabled) {
    emitNetworkTrace({ method: 'POST', url: fullUrl, purpose });
  }
  const mod = fullUrl.protocol === 'https:' ? https : http;
  const body = JSON.stringify({ method, params });

  return new Promise((resolve, reject) => {
    let settled = false;
    let req = null;
    const onAbort = () => {
      req?.destroy();
      finish(makeAbortError());
    };
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener?.('abort', onAbort);
      if (err) reject(err);
      else resolve(val);
    };

    req = mod.request(
      fullUrl,
      {
        method: 'POST',
        // A fresh agent for loopback ignores HTTP_PROXY, which would forward the token off this machine.
        ...(isLoopbackUrlHost(fullUrl.hostname) ? { agent: false } : {}),
        ...(fullUrl.protocol === 'https:' && target.caPem ? { ca: target.caPem } : {}),
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(body),
          Authorization: `Bearer ${target.token}`,
        },
      },
      (res) => {
        const chunks = [];
        let totalBytes = 0;
        let ended = false;
        res.on('data', (c) => {
          const chunkBuf = Buffer.isBuffer(c) ? c : Buffer.from(String(c));
          totalBytes += chunkBuf.length;
          if (totalBytes > MAX_REMOTE_RESPONSE_BYTES) {
            req.destroy();
            finish(new Error('Remote HTTP response exceeded safety byte limit'));
            return;
          }
          chunks.push(chunkBuf);
        });
        res.on('error', (err) => {
          finish(new Error(`Remote HTTP response stream error: ${err?.message || err}`));
        });
        res.on('close', () => {
          if (!ended && !settled) {
            finish(new Error('Remote HTTP response connection closed prematurely'));
          }
        });
        res.on('end', () => {
          ended = true;
          const raw = Buffer.concat(chunks).toString('utf8');
          let parsed;
          try {
            parsed = raw ? JSON.parse(raw) : {};
          } catch {
            finish(new Error(`Remote server returned non-JSON response (HTTP ${res.statusCode})`));
            return;
          }
          if (!parsed.ok || (res.statusCode && res.statusCode >= 400)) {
            finish(
              Object.assign(new Error(parsed.error || `HTTP ${res.statusCode} error`), {
                statusCode: res.statusCode,
                code: parsed.code || 'REMOTE_HTTP_ERROR',
              })
            );
            return;
          }
          finish(null, parsed.result);
        });
      }
    );

    onDeadline(() => {
      if (settled) return;
      req.destroy();
      finish(new Error(`Remote HTTP request "${method}" timed out after ${timeoutMs}ms`));
    });
    req.on('error', (err) => {
      // A dual-stack `localhost` refusal is an AggregateError with an empty message: fall back to its code.
      const reason = err?.message || err?.code || 'connection failed';
      finish(new Error(`Could not reach remote hm endpoint (${fullUrl.host}): ${reason}`, { cause: err }));
    });
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener?.('abort', onAbort, { once: true });
    req.write(body);
    req.end();
  });
}

/**
 * @feature remote-control
 * @boundary Sends authenticated JSON-RPC commands to a local IPC pipe/socket or remote HTTP(S) hm debug server.
 */
export async function callRemote(target, method, params = {}, opts = {}) {
  assertRemoteControlEnabled();
  if (target.transport === 'ipc' && target.ipcEndpoint) {
    return callIpc(target, method, params, opts);
  }
  return callHttp(target, method, params, opts);
}

function subscribeRemoteEvents(target, onEvent, opts) {
  const signal = opts.signal || null;

  if (target.transport === 'ipc' && target.ipcEndpoint) {
    if (signal?.aborted) return Promise.resolve();
    const connect = opts.connect || net.createConnection;
    return raceIpcPeerVerify(target, opts, { signal, resolveOnAbort: true }).then((aborted) => {
      if (aborted || signal?.aborted) return;
      return new Promise(/** @param {(value?: any) => void} resolve */ (resolve, reject) => {
        const socket = connect(target.ipcEndpoint);
        socket.setEncoding('utf8');
        let buf = '';
        let authed = false;

        const onAbort = () => {
          try { socket.destroy(); } catch { /* best-effort socket teardown */ }
          resolve();
        };
        if (signal) {
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener('abort', onAbort, { once: true });
        }

        socket.on('connect', () => {
          socket.write(JSON.stringify({ id: 'sub', token: target.token, method: 'subscribe', params: {} }) + '\n');
        });
        socket.on('data', (chunk) => {
          buf += chunk;
          let nlIdx;
          while ((nlIdx = buf.indexOf('\n')) >= 0) {
            if (signal?.aborted) return;
            const rawLine = buf.slice(0, nlIdx);
            buf = buf.slice(nlIdx + 1);
            if (Buffer.byteLength(rawLine, 'utf8') > MAX_REMOTE_EVENT_LINE_BYTES) {
              socket.destroy();
              reject(new Error('Remote IPC event frame exceeded safety byte limit'));
              return;
            }
            const line = rawLine.trim();
            if (!line) continue;
            try {
              const msg = JSON.parse(line);
              if (!authed && msg.id === 'sub') {
                if (!msg.ok) {
                  socket.destroy();
                  reject(new Error(msg.error || 'Failed to subscribe'));
                  return;
                }
                authed = true;
                continue;
              }
              onEvent(msg);
            } catch { /* ignore malformed event frame or subscriber error */ }
          }
          if (Buffer.byteLength(buf, 'utf8') > MAX_REMOTE_EVENT_LINE_BYTES) {
            socket.destroy();
            reject(new Error('Remote IPC event frame exceeded safety byte limit'));
          }
        });
        socket.on('error', (err) => {
          if (signal?.aborted) resolve();
          else reject(err);
        });
        socket.on('close', () => {
          if (signal) signal.removeEventListener?.('abort', onAbort);
          resolve();
        });
      });
    });
  }

  assertSafeHttpUrl(new URL(target.url), target.allowInsecureHttp);
  return new Promise(/** @param {(value?: any) => void} resolve */ (resolve, reject) => {
    if (signal?.aborted) return resolve();
    const fullUrl = new URL('/api/v1/events', `${target.url}/`);
    const env = opts.env || process.env;
    const purpose = 'remote control HTTP event stream';
    const traceEnabled = isTraceNetEnabled({ env });
    if (isOfflineMode({ env })) {
      if (traceEnabled) {
        emitNetworkTrace({ method: 'GET', url: fullUrl, purpose, blocked: true });
      }
      reject(makeOfflineError(purpose));
      return;
    }
    if (traceEnabled) {
      emitNetworkTrace({ method: 'GET', url: fullUrl, purpose });
    }
    const mod = fullUrl.protocol === 'https:' ? https : http;
    const req = mod.request(
      fullUrl,
      {
        method: 'GET',
        ...(isLoopbackUrlHost(fullUrl.hostname) ? { agent: false } : {}),
        ...(fullUrl.protocol === 'https:' && target.caPem ? { ca: target.caPem } : {}),
        headers: {
          Authorization: `Bearer ${target.token}`,
        },
      },
      (res) => {
        if (res.statusCode && res.statusCode >= 400) {
          res.resume();
          reject(new Error(`Remote event stream rejected (HTTP ${res.statusCode})`));
          return;
        }
        res.setEncoding('utf8');
        let buf = '';
        res.on('data', (chunk) => {
          buf += chunk;
          let nlIdx;
          while ((nlIdx = buf.indexOf('\n')) >= 0) {
            if (signal?.aborted) return;
            const rawLine = buf.slice(0, nlIdx);
            buf = buf.slice(nlIdx + 1);
            if (Buffer.byteLength(rawLine, 'utf8') > MAX_REMOTE_EVENT_LINE_BYTES) {
              req.destroy();
              reject(new Error('Remote HTTP event frame exceeded safety byte limit'));
              return;
            }
            const line = rawLine.trim();
            if (!line) continue;
            try {
              onEvent(JSON.parse(line));
            } catch { /* ignore malformed event frame or subscriber error */ }
          }
          if (Buffer.byteLength(buf, 'utf8') > MAX_REMOTE_EVENT_LINE_BYTES) {
            req.destroy();
            reject(new Error('Remote HTTP event frame exceeded safety byte limit'));
          }
        });
        res.on('error', (err) => {
          if (signal?.aborted) resolve();
          else reject(err);
        });
        res.on('end', () => resolve());
      }
    );

    const onAbort = () => {
      req.destroy();
      resolve();
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      req.once('close', () => signal.removeEventListener('abort', onAbort));
    }
    req.on('error', (err) => {
      if (signal?.aborted) resolve();
      else reject(err);
    });
    req.end();
  });
}

/**
 * Subscribe to live NDJSON events from a local IPC or remote HTTP(S) `hm` instance.
 *
 * @feature remote-control
 * @boundary Subscribes to authenticated NDJSON event streams from a local IPC or remote HTTP(S) hm instance.
 */
export function watchRemoteEvents(target, onEvent, opts = {}) {
  assertRemoteControlEnabled();
  const startRevocation = readRemoteControlConfig().remoteControlRevocation;
  const stop = new AbortController();
  const signal = opts.signal ? AbortSignal.any([opts.signal, stop.signal]) : stop.signal;
  const watching = subscribeRemoteEvents(target, onEvent, { ...opts, signal });
  let disabled = null;
  // A remote server cannot see this machine's switch, so the subscription watches it itself.
  const timer = setInterval(() => {
    const revoked = readRemoteControlConfig().remoteControlRevocation !== startRevocation;
    const reason = getRemoteDisableReason() || (revoked ? 'Remote control was switched off while watching.' : null);
    if (!reason) return;
    disabled = Object.assign(new Error(reason), { exitCode: 2, code: 'REMOTE_DISABLED' });
    stop.abort();
  }, 1000);
  return watching
    .then(() => {
      if (disabled) throw disabled;
    })
    .finally(() => clearInterval(timer));
}
