// Opt-in local IPC + authenticated loopback/LAN HTTP(S) debug remote control server (#335)

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import { stripAnsi } from '../text.js';
import { redactSensitiveOutput, redactClippedHomePaths, realignRedactedRows } from '../redaction.js';

export { realignRedactedRows };
import { redactSecretsText } from '../diff.js';
import { buildTransparentEnvironmentMetadata } from '../diagnostics.js';
import {
  getTopActiveModal,
  getVisibleTabs,
  getTabId,
  getSelectedSlot,
  dismissActiveModal,
  TAB_FILTERS,
  TAB_SORTS,
} from '../tui/state.js';
import { getListForTab } from '../tui/lists.js';
import {
  REMOTE_PROTOCOL_VERSION,
  MAX_REMOTE_PAYLOAD_BYTES,
  MAX_REMOTE_WAIT_TIMEOUT_MS,
  AUTH_RATE_LIMIT_MAX_FAILS,
  AUTH_RATE_LIMIT_WINDOW_MS,
  READONLY_ALLOWED_METHODS,
  getRemoteSessionDir,
  ensurePrivateDir,
  createSessionToken,
  verifyTokenConstantTime,
  buildIpcEndpoint,
  writeSessionDescriptor,
  removeSessionFileQuietly,
  parseListenSpec,
  listLanIpv4Addresses,
  encodeKeySpec,
  encodeBracketedPaste,
  encodeMouseSgr,
  parseViewportSize,
  removeShortSocketDir,
} from './protocol.js';
import {
  DEFAULT_INSECURE_LAN_TTL_MS,
  assertRemoteControlEnabled,
  readRemoteControlConfig,
  isLanSourceAllowed,
  isStrongRemoteToken,
  isWildcardAddress,
  rateLimitKey,
} from './policy.js';
import { analyzeScreenGeometry } from './geometry.js';
import { recordError } from '../error-journal.js';
import { TAPE_SCHEMA_VERSION, createFlightRecorder, redactRecordedPayload, computeStateHash, sha256Short } from './recorder.js';
import { REMOTE_DATA_HTTP_ROUTES, REMOTE_DATA_RPC_METHODS, handleRemoteDataRpc } from './data-rpc.js';

/**
 * Record a server-side remote RPC failure in the local error journal (#675). Only an explicit 5xx counts:
 * an error without a status (a malformed body, bad params) is the client's, exactly as the HTTP handler
 * answers it with 400, so a remote client can never fill the journal with text it chooses.
 *
 * @param {any} err
 */
function recordServerRpcError(err) {
  const status = Number.isInteger(err?.statusCode) ? err.statusCode : null;
  if (status === null || status < 500) return;
  try {
    recordError(err, { kind: 'remote-rpc', source: 'remote', subcommand: 'remote' });
  } catch {} // The RPC response must still carry the original server error if recording fails.
}

// A foreground or background color SGR (16, bright, 256, or truecolor).
const COLOR_SGR_RE = /\x1b\[(?:[0-9;]*;)?(?:3[0-8]|4[0-8]|9[0-7]|10[0-7])(?:;[0-9;]*)?m/;

function scrubPayloadText(text) {
  if (text === null || text === undefined) return '';
  return redactSecretsText(redactSensitiveOutput(String(text)));
}

function scrubShortField(val, maxLen = 120) {
  if (val === null || val === undefined || val === '') return null;
  const cleaned = scrubPayloadText(String(val)).slice(0, maxLen).trim();
  return cleaned || null;
}

const NON_SGR_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANY_CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const VALID_SGR_RE = /^\x1b\[[0-9;]*m$/;
const NON_SGR_ESC_RE = /\x1b[@-Z\\-_]/g;
const SAFE_C0_RE = /[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]/g;

/**
 * Keep only SGR colour sequences. Complete OSC/CSI/ESC sequences go first, while their terminators
 * (`BEL`, `ESC \\`) still mark where they end; stripping raw control bytes first would leave an OSC
 * payload (e.g. a terminal title) behind as visible text.
 */
function stripUnsafeControlSequences(rawFrame) {
  return String(rawFrame || '')
    .replace(/\r\n?/g, '\n')
    .replace(NON_SGR_OSC_RE, '')
    .replace(ANY_CSI_RE, (seq) => (VALID_SGR_RE.test(seq) ? seq : ''))
    .replace(NON_SGR_ESC_RE, '')
    .replace(SAFE_C0_RE, '');
}

function scrubAnsiScreenFrame(rawFrame) {
  const safeControl = stripUnsafeControlSequences(rawFrame);

  // Redact the COMPLETE plain frame first so multiline secrets (e.g. PEM private keys)
  // are caught across line boundaries; if redaction changes anything, fail closed to the safe frame.
  const fullPlain = stripAnsi(safeControl);
  const scrubbedFull = redactClippedHomePaths(scrubPayloadText(fullPlain));
  if (scrubbedFull !== fullPlain) {
    return realignRedactedRows(fullPlain, scrubbedFull);
  }
  return safeControl;
}

/** Redacted, ANSI-free frame text with box borders kept on their original columns (#364). */
export function scrubPlainScreenFrame(rawFrame) {
  const original = stripAnsi(stripUnsafeControlSequences(rawFrame)).replace(/\x1b/g, '');
  return realignRedactedRows(original, redactClippedHomePaths(stripAnsi(scrubPayloadText(original))));
}

const RECORDED_METHODS = new Set(['key', 'keys', 'type', 'paste', 'mouse', 'action', 'resize']);
const NAVIGATION_ONLY_MODALS = new Set(['help', 'about', 'theme', 'notices', 'processes', 'confirm', 'actionMenu', 'pathShadow', 'compare']);

/** Is a printable key about to land in a free-text field? Unknown modals count as yes. */
function isTakingText(state) {
  if (state.filtering) return true;
  const modal = getTopActiveModal(state);
  if (!modal || NAVIGATION_ONLY_MODALS.has(modal)) return false;
  if (modal !== 'settings') return true;
  const sm = state.settingsModal;
  return Boolean(sm?.searchMode || (sm?.mode && sm.mode !== 'main'));
}

const TYPED_TEXT_FIELDS = ['query', 'searchQuery', 'inputBuffer', 'editBuffer'];

/** Does a filter or a modal hold typed text? (A submitted Preferences search stays visible.) */
function holdsTypedText(state) {
  if (state.filter) return true;
  return [state, ...Object.values(state)].some(
    (o) => o && typeof o === 'object' && TYPED_TEXT_FIELDS.some((k) => typeof o[k] === 'string' && o[k] !== '')
  );
}

function summarizeItemRedacted(item) {
  if (!item || typeof item !== 'object') return null;
  return {
    id: scrubShortField(item.id || item.harness?.id || item.skill?.id || item.lsp?.id, 120),
    name: scrubShortField(
      item.name || item.title || item.harness?.name || item.mcpGroup?.displayName || item.mcp?.name || item.skill?.name || item.lsp?.name || item.distro?.name,
      120
    ),
    kind: scrubShortField(item.itemKind || item.discoverKind || item.kind, 48),
    version: scrubShortField(item.installedVersion || item.version || item.harness?.installedVersion, 64),
    latestVersion: scrubShortField(item.latestVersion || item.harness?.latestVersion, 64),
    health: scrubShortField(item.health || item.severity || item.status || item.updateStatus, 48),
  };
}

export function createAuthRateLimiter({ maxBuckets = 1024, globalMax = 200 } = {}) {
  const buckets = new Map();
  let global = { count: 0, resetAt: 0 };
  return {
    isBlocked(key) {
      const now = Date.now();
      if (now < global.resetAt && global.count >= globalMax) return true;
      const entry = buckets.get(key);
      if (!entry) return false;
      if (now >= entry.resetAt) {
        buckets.delete(key);
        return false;
      }
      return entry.count >= AUTH_RATE_LIMIT_MAX_FAILS;
    },
    recordFailure(key) {
      const now = Date.now();
      if (now >= global.resetAt) global = { count: 0, resetAt: now + AUTH_RATE_LIMIT_WINDOW_MS };
      global.count += 1;
      let entry = buckets.get(key);
      if (!entry || now >= entry.resetAt) {
        entry = { count: 0, resetAt: now + AUTH_RATE_LIMIT_WINDOW_MS };
        buckets.set(key, entry);
      }
      entry.count += 1;
      // Hard cap: drop the oldest buckets (Map keeps insertion order).
      while (buckets.size > maxBuckets) buckets.delete(buckets.keys().next().value);
    },
    recordSuccess(key) {
      buckets.delete(key);
    },
    size: () => buckets.size,
  };
}

export const REMOTE_SERVER_LIMITS = Object.freeze({
  maxConnections: 64,
  keepAliveTimeout: 2000,
  handshakeTimeout: 5000,
  minTlsVersion: 'TLSv1.2',
  maxConnectionsPerIp: 16,
  maxEventSubscribers: 8,
  maxWaitsPerConnection: 4,
});

/**
 * Error carrying the HTTP status (and optional machine code) the RPC layer sends back.
 *
 * @param {number} statusCode
 * @param {string} message
 * @param {string} [code]
 * @returns {Error & { statusCode: number, code?: string }}
 */
function httpStatusError(statusCode, message, code) {
  return Object.assign(new Error(message), code ? { statusCode, code } : { statusCode });
}

/** Request ids are echoed back, so only short scalars are accepted. */
function safeRequestId(id) {
  if (typeof id === 'string') return id.length <= 64 ? id : null;
  return Number.isFinite(id) ? id : null;
}

const bareHost = (h) => String(h || '').toLowerCase().replace(/^\[|\]$/g, '').split('%')[0].replace(/\.$/, '');

/** Hostname part of a `Host` header; the port is ignored so SSH and WSL port forwards keep working. */
function hostHeaderName(header) {
  const m = /^(\[[^\]]+\]|[^:]+)(?::\d{1,5})?$/.exec(String(header || '').trim());
  return m ? bareHost(m[1]) : '';
}

/** Names this server answers to: loopback, this machine, the bind address, and the TLS certificate's names. */
function createHostAllowList(listenHost, cert) {
  const hostname = os.hostname().toLowerCase();
  const short = hostname.split('.')[0];
  const names = new Set(['localhost', '127.0.0.1', '::1', bareHost(listenHost), hostname, short, `${short}.local`]);
  let x509 = null;
  if (cert) {
    try {
      x509 = new crypto.X509Certificate(cert);
    } catch { /* unparseable cert skips SAN/host checks */ }
  }
  return (header) => {
    const name = hostHeaderName(header);
    if (!name) return false;
    if (names.has(name)) return true;
    // Node applies the real wildcard rules (`*.example.org` covers one label only).
    if (x509 && (net.isIP(name) ? x509.checkIP(name) : x509.checkHost(name))) return true;
    return Object.values(os.networkInterfaces()).some((list) => list?.some((i) => bareHost(i.address) === name));
  };
}

function readHttpBody(req, maxBytes = MAX_REMOTE_PAYLOAD_BYTES) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    let settled = false;
    const finish = (err, buf) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(buf);
    };
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        finish(httpStatusError(413, 'Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => finish(null, Buffer.concat(chunks).toString('utf8')));
    req.on('error', (err) => finish(err));
  });
}

function sendJson(res, statusCode, payload) {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

export function acceptHttpConnection(sock, { insecureLan = false, perIp, activeSockets }) {
  const ip = rateLimitKey(sock.remoteAddress);
  const open = perIp.get(ip) || 0;
  if ((insecureLan && !isLanSourceAllowed(sock.remoteAddress)) || open >= REMOTE_SERVER_LIMITS.maxConnectionsPerIp) {
    sock.destroy();
    return false;
  }
  perIp.set(ip, open + 1);
  activeSockets.add(sock);
  sock.on('close', () => {
    activeSockets.delete(sock);
    const left = (perIp.get(ip) || 1) - 1;
    if (left > 0) perIp.set(ip, left);
    else perIp.delete(ip);
  });
  return true;
}

/**
 * Live TUI hooks the remote server drives. Optional members are probes a test bridge may omit.
 *
 * @typedef {object} RemoteBridge
 * @property {any} state - Live TUI state (read for payloads, never replaced).
 * @property {() => string} getLastFrame
 * @property {() => any} [getLastFrameModal]
 * @property {() => any} getLastHitMap
 * @property {() => { cols: number, rows: number }} getDims
 * @property {() => (number | null)} [getFirstPaintMs]
 * @property {() => number} getPaletteLength
 * @property {() => (() => (number | null))} [armPaintProbe]
 * @property {() => number} [getDenialCount]
 * @property {() => { code?: string, operation?: string, error?: string }} [getLastDenial]
 * @property {(seq: string) => Promise<void>} injectInput
 * @property {(cols: number, rows: number) => void} resize
 * @property {() => void} render
 * @property {(force?: boolean) => (Promise<unknown> | void)} refreshAll
 * @property {() => any} collectLiveDiagnostics
 * @property {(idx: number) => void} selectItem
 * @property {(tabId: string) => void} resetSelection
 * @property {(name: string) => boolean} openModal
 * @property {(target: string | number) => boolean} selectTab - Tab id or 1-based tab number.
 * @property {(code?: number) => void} exit
 */

/**
 * @typedef {object} RemoteServerOptions
 * @property {Record<string, string | undefined>} [env]
 * @property {boolean} [ipc] - IPC endpoint (default on; `false` disables it).
 * @property {boolean} [http]
 * @property {boolean} [lan]
 * @property {string} [listen]
 * @property {string} [tlsCert]
 * @property {string} [tlsKey]
 * @property {boolean} [allowInsecureLan]
 * @property {boolean} [readonly]
 * @property {boolean} [allowMutations]
 * @property {number} [ttlMs]
 * @property {number} [maxTtlMs]
 * @property {number} [idleTtlMs]
 * @property {string} [token]
 * @property {boolean} [headless]
 * @property {string} [launchNonce]
 * @property {boolean} [writeSessionFile]
 * @property {(reason?: string) => void} [onShutdown]
 * @property {string} [sessionDir]
 * @property {string} [cacheDir]
 * @property {Record<string, any>} [dataRpcDeps]
 */

/**
 * Start an opt-in debug remote control server attached to a live TUI controller bridge.
 *
 * @param {RemoteBridge} bridge - Live TUI hooks.
 * @param {RemoteServerOptions} [opts]
 * @feature remote-control
 * @feature network
 * @boundary Starts the opt-in IPC and HTTP(S) TUI debug server (refused under the kill-switch) with 256-bit bearer auth, browser and foreign-Host blocking, TLS 1.2+ LAN binds (insecure LAN is read-only, private-source only, and expires), rate, connection, subscriber and wait caps, 64 KiB body caps, and secret-redacted outputs.
 */
export async function startRemoteControlServer(bridge, opts = {}) {
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  assertRemoteControlEnabled({ env: opts.env, config: bridge.state?.config });
  const enableIpc = opts.ipc !== false;
  const enableHttp = Boolean(opts.http || opts.lan || opts.listen);
  const tlsCertPath = typeof opts.tlsCert === 'string' && opts.tlsCert.trim() ? opts.tlsCert.trim() : null;
  const tlsKeyPath = typeof opts.tlsKey === 'string' && opts.tlsKey.trim() ? opts.tlsKey.trim() : null;
  const allowInsecureLan = Boolean(opts.allowInsecureLan);
  const sessionDir = getRemoteSessionDir(opts);
  const hasTls = Boolean(tlsCertPath || tlsKeyPath);
  const listenSpec = enableHttp ? parseListenSpec(opts.listen, { lan: Boolean(opts.lan) }) : null;
  if (listenSpec && !listenSpec.ok) {
    throw new Error(listenSpec.error);
  }
  const insecureLan = Boolean(listenSpec?.isLan && !hasTls && allowInsecureLan);
  if (insecureLan) {
    const bare = bareHost(listenSpec.host);
    if (!net.isIP(bare) || isWildcardAddress(bare)) {
      throw new Error(
        '--remote-allow-insecure-lan requires an explicit interface IP (e.g. --remote-listen 192.168.1.50:45821), not a wildcard or hostname.'
      );
    }
  }
  // Plaintext LAN traffic can be sniffed, so a captured token must never grant control, or outlive its TTL.
  const readonly = Boolean(opts.readonly) || insecureLan;
  const allowMutations = false; // Legacy wire field. TUI input never grants write access.
  // The token TTL comes from the caller or the transport; `maxTtlMs` (headless sessions) only shortens it.
  const tokenTtlMs = Number(opts.ttlMs) > 0 ? Number(opts.ttlMs) : insecureLan ? DEFAULT_INSECURE_LAN_TTL_MS : null;
  const maxTtlMs = Number(opts.maxTtlMs) > 0 ? Number(opts.maxTtlMs) : null;
  const ttlMs = maxTtlMs ? Math.min(tokenTtlMs ?? maxTtlMs, maxTtlMs) : tokenTtlMs;
  const idleTtlMs = Number(opts.idleTtlMs) > 0 ? Number(opts.idleTtlMs) : null;
  const expiresMs = ttlMs ? startedMs + ttlMs : null;
  let lastActivityMs = startedMs;
  const timers = [];
  let token;
  if (opts.token !== undefined && opts.token !== null && String(opts.token) !== '') {
    const rawToken = String(opts.token);
    if (rawToken.length < 16 || /[\s\x00-\x1f\x7f]/.test(rawToken)) {
      throw new Error(
        'Invalid remote auth token (HM_REMOTE_TOKEN / opts.token): must be at least 16 characters with no whitespace or control characters.'
      );
    }
    if (listenSpec?.isLan && !isStrongRemoteToken(rawToken)) {
      throw new Error('LAN remote control requires a high-entropy custom HM_REMOTE_TOKEN of at least 32 characters.');
    }
    token = rawToken;
  } else {
    token = createSessionToken();
  }

  const rateLimiter = createAuthRateLimiter();
  // A generated 256-bit token cannot be guessed, so it is accepted even while a bucket is full and nobody
  // can lock the owner out. A user-chosen token might be guessable, so there the limit is a hard one.
  const userChosenToken = opts.token !== undefined && opts.token !== null && String(opts.token) !== '';
  const isLockedOut = (key) => userChosenToken && rateLimiter.isBlocked(key);
  const recorder = createFlightRecorder(bridge.getDims());
  /** @type {Map<any, { paused: boolean, pending: string[], droppedRenders: number }>} */
  const eventClients = new Map();
  const activeSockets = new Set();
  const waitListeners = new Set();
  let closed = false;
  let started = false;
  let ipcServer = null;
  let httpServer = null;
  let ipcEndpoint = null;
  let httpUrl = null;
  let httpHost = null;
  let httpPort = null;
  let lanUrls = [];
  let isLanExposed = false;
  let sessionFile = null;

  const MAX_EVENT_QUEUE_SIZE = 32;

  function addEventClient(client) {
    if (eventClients.has(client)) return;
    const entry = { paused: false, pending: [], droppedRenders: 0 };
    eventClients.set(client, entry);
    const onDrain = () => {
      const cur = eventClients.get(client);
      if (!cur || closed || client.destroyed || client.writableEnded) {
        eventClients.delete(client);
        return;
      }
      cur.paused = false;
      while (cur.pending.length > 0) {
        const nextLine = cur.pending.shift();
        try {
          if (!client.write(nextLine)) {
            cur.paused = true;
            return;
          }
        } catch {
          eventClients.delete(client);
          return;
        }
      }
      if (cur.droppedRenders > 0) {
        const dropped = cur.droppedRenders;
        cur.droppedRenders = 0;
        const summary = JSON.stringify({
          type: 'render',
          ts: new Date().toISOString(),
          coalesced: dropped,
          activeTab: getTabId(bridge.state.tab, bridge.state),
          activeModal: getTopActiveModal(bridge.state),
          loading: Boolean(bridge.state.loading),
          busy: Boolean(bridge.state.busy),
        });
        try {
          if (!client.write(`${summary}\n`)) {
            cur.paused = true;
          }
        } catch {
          eventClients.delete(client);
        }
      }
    };
    client.on?.('drain', onDrain);
    client.once?.('close', () => {
      eventClients.delete(client);
      client.removeListener?.('drain', onDrain);
    });
    client.once?.('error', () => {
      eventClients.delete(client);
      client.removeListener?.('drain', onDrain);
    });
  }

  function close() {
    if (closed) return;
    if (started) {
      emitEvent('exit');
    }
    closed = true;
    for (const timer of timers.splice(0)) clearTimeout(timer);
    for (const waiter of Array.from(waitListeners)) {
      waitListeners.delete(waiter);
      waiter.resolve({ matched: false, closed: true });
    }
    for (const client of Array.from(eventClients.keys())) {
      try { client.end?.(); } catch { /* best-effort event client close */ }
    }
    eventClients.clear();
    for (const sock of Array.from(activeSockets)) {
      try { sock.destroy?.(); } catch { /* best-effort socket teardown */ }
    }
    activeSockets.clear();
    if (ipcServer) {
      try { ipcServer.close(); } catch { /* server already closed */ }
      ipcServer = null;
    }
    if (httpServer) {
      try { httpServer.close(); } catch { /* server already closed */ }
      httpServer = null;
    }
    if (ipcEndpoint && !ipcEndpoint.startsWith('\\\\.\\pipe\\')) {
      removeSessionFileQuietly(ipcEndpoint);
      removeShortSocketDir(path.dirname(ipcEndpoint));
    }
    if (sessionFile) {
      removeSessionFileQuietly(sessionFile);
      sessionFile = null;
    }
  }

  function shutdown(reason) {
    if (closed) return;
    close();
    opts.onShutdown?.(reason);
  }

  const isExpired = () => Boolean(expiresMs && Date.now() >= expiresMs);
  const startRevocation = readRemoteControlConfig().remoteControlRevocation;
  /** Read from disk on every use: a saved switch-off applies before the TUI's next poll closes us. */
  function isRevoked() {
    const now = readRemoteControlConfig();
    return now.remoteControlEnabled === false || now.remoteControlRevocation !== startRevocation;
  }

  /** Open streams and waits never authenticate again, so they are checked here while any exist. */
  function closeIfRevoked() {
    if (closed || (eventClients.size === 0 && waitListeners.size === 0) || !isRevoked()) return false;
    shutdown('revoked');
    return true;
  }

  /** Constant-time token check that also enforces expiry and revocation; a success counts as session activity. */
  function authenticate(provided) {
    if (!verifyTokenConstantTime(provided, token) || isExpired() || isRevoked()) return false;
    lastActivityMs = Date.now();
    return true;
  }

  function cancelWaits(owner) {
    for (const waiter of Array.from(waitListeners)) {
      if (waiter.owner !== owner) continue;
      waitListeners.delete(waiter);
      waiter.resolve({ matched: false, cancelled: true });
    }
  }

  function buildInfoPayload({ viaHttp = false } = {}) {
    const state = bridge.state;
    const dims = bridge.getDims();
    const envMeta = buildTransparentEnvironmentMetadata({
      config: state.config,
      appVersion: state.appVersion,
      wslInfo: state.wslInfo,
      cols: dims.cols,
      rows: dims.rows,
      iconMode: state.iconInfo?.mode,
    });
    const mode = isLanExposed ? 'lan' : enableHttp ? 'http' : 'ipc';
    return {
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      pid: process.pid,
      startedAt,
      uptimeMs: Math.max(0, Date.now() - startedMs),
      mode,
      readonly,
      allowMutations,
      // A headless session has no keyboard of its own: every input arrives through this server.
      headless: Boolean(opts.headless),
      conditionalInput: true,
      environmentId: envMeta.environmentId,
      environmentIdOptedOut: envMeta.environmentIdOptedOut,
      systemInfoOptedOut: envMeta.systemInfoOptedOut,
      environment: envMeta,
      appVersion: state.appVersion,
      cols: dims.cols,
      rows: dims.rows,
      activeTab: getTabId(state.tab, state),
      activeModal: getTopActiveModal(state),
      loading: Boolean(state.loading),
      busy: Boolean(state.busy),
      // The socket path sits under the user's home directory and is useless to a network client.
      ...(viaHttp ? {} : { ipcEndpoint }),
      httpUrl,
      lanUrls,
    };
  }

  function buildStatePayload() {
    const state = bridge.state;
    const visibleTabs = getVisibleTabs(state).map((t) => ({ id: t.id, label: t.label, num: t.num }));
    const activeTab = getTabId(state.tab, state);
    const slot = getSelectedSlot(state, activeTab);
    const list = getListForTab(state, activeTab);
    const selectedIndex = list.length > 0 ? Math.max(0, Math.min(state.selected?.[slot] ?? 0, list.length - 1)) : -1;
    const selectedItem = selectedIndex >= 0 ? summarizeItemRedacted(list[selectedIndex]) : null;
    const visibleItems = list.slice(0, 40).map((it, idx) => ({ idx, ...summarizeItemRedacted(it) }));
    const dims = bridge.getDims();
    const docSummary = state.doctorDiagnostics?.summary || null;

    return {
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      pid: process.pid,
      environmentId: state.config?.shareEnvironmentId !== false ? state.config?.environmentId || null : null,
      cols: dims.cols,
      rows: dims.rows,
      activeTab,
      visibleTabs,
      activeModal: getTopActiveModal(state),
      loading: Boolean(state.loading),
      busy: Boolean(state.busy),
      filtering: Boolean(state.filtering),
      filter: scrubPayloadText(state.filter || ''),
      tabFilter: { ...state.tabFilter },
      tabSort: { ...state.tabSort },
      selectedIndex,
      selectedItem,
      listLength: list.length,
      // Raw (unclamped) indices, so QA tooling can catch a selection that left its list (#444).
      selections: [
        { name: 'list', index: state.selected?.[slot] ?? 0, length: list.length },
        ...[['actionMenu', 'actions'], ['picker', 'copies'], ['themeModal', 'themes']].flatMap(([name, items]) =>
          state[name] ? [{ name, index: state[name].selected, length: state[name][items]?.length ?? 0 }] : []
        ),
        ...(state.paletteModal && bridge.getPaletteLength
          ? [{ name: 'palette', index: state.paletteModal.selected ?? 0, length: bridge.getPaletteLength() }]
          : []),
      ],
      visibleItems,
      statusMessage: scrubPayloadText(state.statusMessage || ''),
      notice: state.notice
        ? { level: state.notice.level || 'info', text: scrubPayloadText(state.notice.text || '') }
        : null,
      recentNotices: (Array.isArray(state.noticeHistory) ? state.noticeHistory.slice(0, 10) : []).map((n) => ({
        level: n?.level || 'info',
        text: scrubPayloadText(n?.text || ''),
      })),
      doctorSummary: docSummary
        ? {
            total: Number(docSummary.total) || 0,
            errors: Number(docSummary.errors) || 0,
            warnings: Number(docSummary.warnings) || 0,
            info: Number(docSummary.info) || 0,
          }
        : null,
      counts: {
        harnesses: Array.isArray(state.harnesses) ? state.harnesses.filter((h) => h?.installed).length : 0,
        discover: Array.isArray(state.discoverCatalog) ? state.discoverCatalog.length : 0,
        mcpServers: Array.isArray(state.ecosystem?.mcpServers) ? state.ecosystem.mcpServers.length : 0,
        skills: Array.isArray(state.ecosystem?.skills) ? state.ecosystem.skills.length : 0,
      },
    };
  }

  function buildScreenPayload({ ansi = false, includeHitMap = false } = {}) {
    const rawFrame = String(bridge.getLastFrame() || '');
    const dims = bridge.getDims();
    const safeAnsi = ansi ? scrubAnsiScreenFrame(rawFrame) : '';
    // Reported from the raw frame: redaction may drop every color, which would hide a NO_COLOR leak.
    const hasColor = COLOR_SGR_RE.test(rawFrame);
    const plain = scrubPlainScreenFrame(rawFrame);
    return {
      cols: dims.cols,
      rows: dims.rows,
      activeTab: getTabId(bridge.state.tab, bridge.state),
      // The modal on the returned frame: live state may already have dismissed or opened one (#531).
      activeModal: bridge.getLastFrameModal ? bridge.getLastFrameModal() : getTopActiveModal(bridge.state),
      text: ansi ? safeAnsi : plain,
      ansi: Boolean(ansi),
      hasColor,
      ...(includeHitMap ? { hitMap: bridge.getLastHitMap() } : {}),
    };
  }

  const readWaitFrame = () => scrubPlainScreenFrame(bridge.getLastFrame());

  function matchesWaitCondition(cond = {}, getFrame = readWaitFrame) {
    const state = bridge.state;
    if (cond.idle && (state.loading || state.busy)) return false;
    if (typeof cond.tab === 'string' && cond.tab) {
      if (getTabId(state.tab, state) !== cond.tab.toLowerCase()) return false;
    }
    if (cond.modal !== undefined) {
      const top = getTopActiveModal(state);
      const want = cond.modal === 'none' || cond.modal === '' ? null : cond.modal;
      if (top !== want) return false;
    }
    if (typeof cond.text === 'string' && cond.text.length > 0) {
      if (!getFrame().includes(cond.text)) return false;
    }
    return true;
  }

  function checkWaiters() {
    // Scrubbing is the expensive part: do it at most once per render, however many waiters there are.
    let frame;
    const getFrame = () => (frame ??= readWaitFrame());
    for (const waiter of Array.from(waitListeners)) {
      if (waiter.check(getFrame)) {
        waitListeners.delete(waiter);
        waiter.resolve({ matched: true, elapsedMs: Date.now() - waiter.startedAt, state: buildStatePayload() });
      }
    }
  }

  function emitEvent(type, extra = {}) {
    if (closed) return;
    // The wall clock can jump past `expiresAt` before the relative timer fires.
    if (type !== 'exit' && isExpired()) return shutdown('ttl'); // `close` itself emits 'exit'
    if (type !== 'exit' && closeIfRevoked()) return;
    // The exit event of a revoked server must not hand screen state to a pending wait.
    if (type !== 'exit' || !isRevoked()) checkWaiters();
    if (eventClients.size === 0) return;
    const state = bridge.state;
    const payload = JSON.stringify({
      type,
      ts: new Date().toISOString(),
      activeTab: getTabId(state.tab, state),
      activeModal: getTopActiveModal(state),
      loading: Boolean(state.loading),
      busy: Boolean(state.busy),
      ...extra,
    });
    const line = `${payload}\n`;
    for (const [client, entry] of Array.from(eventClients.entries())) {
      if (client.destroyed || client.writableEnded) {
        eventClients.delete(client);
        continue;
      }
      if (entry.paused) {
        if (type === 'render') {
          entry.droppedRenders += 1;
        } else if (entry.pending.length < MAX_EVENT_QUEUE_SIZE) {
          entry.pending.push(line);
        } else {
          eventClients.delete(client);
          try { client.destroy?.(); } catch { /* best-effort slow-client disconnect */ }
        }
        continue;
      }
      try {
        if (!client.write(line)) {
          entry.paused = true;
        }
      } catch {
        eventClients.delete(client);
      }
    }
  }

  async function resizeViewport(rawCols, rawRows) {
    const size = parseViewportSize(rawCols, rawRows);
    if (!size.ok) {
      throw Object.assign(new Error(size.error), { statusCode: 400, code: 'INVALID_ARG' });
    }
    const t0 = performance.now();
    const paintMs = bridge.armPaintProbe?.();
    bridge.resize(size.cols, size.rows);
    await new Promise((r) => setImmediate(r));
    return { ok: true, cols: size.cols, rows: size.rows, paintMs: paintMs?.() ?? null, renderMs: Math.round((performance.now() - t0) * 100) / 100 };
  }

  async function executeAction(params = {}) {
    const name = String(params.action || params.name || '').trim().toLowerCase();
    const state = bridge.state;
    switch (name) {
      case 'tab': {
        const target = params.value ?? params.tab ?? params.args?.[0];
        if (target === undefined || target === null || target === '') {
          throw new Error('action "tab" requires a tab id (installed|discover|doctor|ecosystem) or 1-based number');
        }
        const ok = bridge.selectTab(target);
        if (!ok) throw new Error(`Unknown or hidden tab "${target}"`);
        return { activeTab: getTabId(state.tab, state) };
      }
      case 'select': {
        const raw = params.value ?? params.index ?? params.args?.[0];
        const rawStr = raw === undefined || raw === null ? '' : String(raw).trim();
        if (!rawStr) {
          throw new Error('action "select" requires a 0-based index or item id/name');
        }
        const tid = getTabId(state.tab, state);
        const list = getListForTab(state, tid);
        const slot = getSelectedSlot(state, tid);
        let idx = -1;
        if (/^\d+$/.test(rawStr)) {
          idx = Number(rawStr);
        } else {
          const needle = rawStr.toLowerCase();
          idx = list.findIndex(
            (it) =>
              String(it?.id || '').toLowerCase() === needle ||
              String(it?.name || it?.title || '').toLowerCase().includes(needle)
          );
        }
        if (!Number.isInteger(idx) || idx < 0 || idx >= list.length) {
          throw new Error(`Selection "${rawStr}" out of range (0..${Math.max(0, list.length - 1)})`);
        }
        if (typeof bridge.selectItem === 'function') {
          bridge.selectItem(idx);
        } else {
          state.selected[slot] = idx;
          bridge.render();
        }
        return { selectedIndex: idx, selectedItem: summarizeItemRedacted(list[idx]) };
      }
      case 'filter': {
        const val = String(params.value ?? params.args?.[0] ?? '').trim().toLowerCase();
        const tid = getTabId(state.tab, state);
        const defs = TAB_FILTERS[tid] || [];
        if (!defs.some((f) => f.id === val)) {
          throw new Error(`Invalid filter "${val}" for tab "${tid}". Valid: ${defs.map((f) => f.id).join(', ')}`);
        }
        state.tabFilter[tid] = val;
        if (typeof bridge.resetSelection === 'function') {
          bridge.resetSelection(tid);
        } else {
          state.selected[getSelectedSlot(state, tid)] = 0;
          bridge.render();
        }
        return { tab: tid, filter: val };
      }
      case 'sort': {
        const val = String(params.value ?? params.args?.[0] ?? '').trim().toLowerCase();
        const tid = getTabId(state.tab, state);
        const defs = TAB_SORTS[tid] || [];
        if (!defs.some((s) => s.id === val)) {
          throw new Error(`Invalid sort "${val}" for tab "${tid}". Valid: ${defs.map((s) => s.id).join(', ')}`);
        }
        state.tabSort[tid] = val;
        if (typeof bridge.resetSelection === 'function') {
          bridge.resetSelection(tid);
        } else {
          state.selected[getSelectedSlot(state, tid)] = 0;
          bridge.render();
        }
        return { tab: tid, sort: val };
      }
      case 'search': {
        const q = String(params.value ?? params.args?.[0] ?? '');
        state.filter = q;
        state.filtering = false;
        bridge.render();
        return { filter: scrubPayloadText(q) };
      }
      case 'open-modal': {
        const modalName = String(params.value ?? params.modal ?? params.args?.[0] ?? '').trim().toLowerCase();
        const ok = bridge.openModal(modalName);
        if (!ok) {
          throw new Error(
            `Unknown modal "${modalName}". Valid: help, settings, theme, palette, notices, ps, backup, compare, bug-report, remote-info`
          );
        }
        return { activeModal: getTopActiveModal(state) };
      }
      case 'dismiss': {
        const dismissed = dismissActiveModal(state);
        bridge.render();
        return { dismissed, activeModal: getTopActiveModal(state) };
      }
      case 'refresh': {
        await bridge.refreshAll(true);
        return { refreshed: true };
      }
      case 'resize':
        return resizeViewport(params.cols ?? params.args?.[0], params.rows ?? params.args?.[1]);
      case 'quit': {
        setTimeout(() => bridge.exit(0), 15);
        return { quitting: true };
      }
      default:
        throw new Error(
          `Unknown action "${name}". Valid: tab, select, filter, sort, search, open-modal, dismiss, refresh, resize, quit`
        );
    }
  }

  // Entered text can be saved and shown anywhere later (a registry URL, a notice), so the first
  // actual text turns frame capture off for the rest of the session. An open but still empty text
  // field only pauses it.
  let sawText = false;
  function screenMayShowText() {
    sawText ||= holdsTypedText(bridge.state);
    return sawText || isTakingText(bridge.state);
  }

  function recordEvent(method, params, textEntry, renderMs) {
    try {
      const dims = bridge.getDims();
      const plain = scrubPlainScreenFrame(bridge.getLastFrame());
      const geometry = analyzeScreenGeometry(plain, dims);
      const state = buildStatePayload();
      // Half-typed text slips past secret patterns, so such frames are never stored.
      const payload = redactRecordedPayload(method, params, { textEntry });
      // `redacted` covers typed and pasted text, and keys that went into a text field.
      sawText ||= payload.redacted === true;
      const typing = screenMayShowText() || textEntry.some(Boolean);
      recorder.record({
        ...(typing ? {} : { frame: scrubAnsiScreenFrame(bridge.getLastFrame()) }),
        type: method,
        payload,
        cols: dims.cols,
        rows: dims.rows,
        renderMs,
        stateHash: computeStateHash(state),
        screenDigest: sha256Short(plain),
        geometry: { ok: geometry.ok, boxCount: geometry.boxes.length },
      });
    } catch {
      // Recording is diagnostic only; it must never fail the input that was already applied.
    }
  }

  function buildTape(params) {
    const dims = bridge.getDims();
    const frame =
      params.frame === false
        ? null
        : {
            cols: dims.cols,
            rows: dims.rows,
            // A screen that may show typed text is not written to the tape at all.
            ...(screenMayShowText()
              ? { ansi: '', textEntry: true }
              : { ansi: scrubAnsiScreenFrame(bridge.getLastFrame()), textEntry: false }),
          };
    return {
      schemaVersion: TAPE_SCHEMA_VERSION,
      createdAt: new Date().toISOString(),
      appVersion: bridge.state.appVersion,
      ...recorder.snapshot({
        tail: Number(params.tail) || undefined,
        frames: Boolean(frame),
        reservedBytes: frame ? Buffer.byteLength(JSON.stringify(frame)) : 0,
      }),
      ...(frame ? { frame } : {}),
      input: { generation: inputGeneration, inFlight: inputsInFlight },
    };
  }

  // Counted when an input request arrives, so a slow or failed one is visible before it is recorded.
  let inputGeneration = 0;
  let inputsInFlight = 0;

  async function dispatchRpc(methodRaw, params = {}, conn = {}) {
    const method = String(methodRaw || '').trim().toLowerCase();
    if (!method) {
      throw httpStatusError(400, 'Missing RPC method');
    }
    // Checked again here: the request may have authenticated before its body finished arriving.
    if (closed || isRevoked() || isExpired()) {
      throw Object.assign(new Error('Remote control was closed'), { statusCode: 403, code: 'REMOTE_CLOSED' });
    }
    if (readonly && !READONLY_ALLOWED_METHODS.has(method)) {
      throw httpStatusError(403, `Remote control is in read-only mode (method "${method}" is blocked)`, 'READONLY_MODE');
    }

    if (!RECORDED_METHODS.has(method)) return runRpc(method, params, [], conn);
    const textEntry = [];
    const t0 = performance.now();
    inputGeneration++;
    inputsInFlight++;
    let result;
    try {
      const denials = bridge.getDenialCount?.() ?? 0;
      result = await runRpc(method, params, textEntry, conn);
      if ((bridge.getDenialCount?.() ?? 0) > denials) {
        // A bridge that counts denials without exposing details still reports the block.
        const { code, operation, error } = bridge.getLastDenial?.() ?? {};
        result = { ...result, blocked: { code, operation, error } };
      }
    } finally {
      inputsInFlight--;
    }
    const isQuit = method === 'action' && String(params.action || params.name).toLowerCase() === 'quit';
    if (!isQuit) recordEvent(method, params, textEntry, Math.round((performance.now() - t0) * 100) / 100);
    return result;
  }

  /** Input already queued (e.g. a long `keys` list) must not outlive revoked access. */
  async function injectWhileOpen(seq) {
    if (closed || isRevoked() || isExpired()) throw Object.assign(new Error('Remote control was closed'), { statusCode: 403, code: 'REMOTE_CLOSED' });
    await bridge.injectInput(seq);
  }

  async function runRpc(method, params, textEntry, conn) {
    if (REMOTE_DATA_RPC_METHODS.has(method)) {
      const ac = new AbortController();
      const onClose = () => ac.abort();
      conn.owner?.once?.('close', onClose);
      try { return await handleRemoteDataRpc(method, params, { bridge, signal: ac.signal, deps: opts.dataRpcDeps }); } finally { conn.owner?.removeListener?.('close', onClose); }
    }
    switch (method) {
      case 'record':
        return buildTape(params);
      case 'ping':
        return { pong: true, pid: process.pid, protocolVersion: REMOTE_PROTOCOL_VERSION, rssBytes: process.memoryUsage.rss(), firstPaintMs: bridge.getFirstPaintMs?.() ?? null };
      case 'info':
        return buildInfoPayload(conn);
      case 'screen':
        return buildScreenPayload({ ansi: Boolean(params.ansi), includeHitMap: Boolean(params.hitmap) });
      case 'state':
        return buildStatePayload();
      case 'diagnostics':
        return bridge.collectLiveDiagnostics();
      case 'key': {
        const spec = params.key ?? params.value;
        const seq = encodeKeySpec(String(spec ?? ''));
        if (!seq) {
          throw httpStatusError(400, `Unknown key spec "${spec}"`);
        }
        // `ifSeq`: send only if no other input arrived since generation `ifSeq` and no text field is open.
        if (params.ifSeq !== undefined) {
          // This request is already counted.
          if (params.ifSeq !== inputGeneration - 1 || inputsInFlight > 1 || isTakingText(bridge.state)) {
            throw httpStatusError(
              409,
              'Key not sent: the session received other input or has a text field open',
              'INPUT_CONFLICT'
            );
          }
        }
        textEntry.push(isTakingText(bridge.state));
        const paintMs = bridge.armPaintProbe?.();
        await injectWhileOpen(seq);
        return { sent: spec, paintMs: paintMs?.() ?? null, activeTab: getTabId(bridge.state.tab, bridge.state), activeModal: getTopActiveModal(bridge.state) };
      }
      case 'keys': {
        const list = Array.isArray(params.keys) ? params.keys : [];
        if (list.length === 0 || list.length > 64) {
          throw httpStatusError(400, 'keys requires an array of 1..64 key specs');
        }
        const rawDelay = Math.max(0, Math.min(2000, Math.floor(Number(params.delayMs) || 15)));
        const delayTicks = rawDelay > 0 ? Math.max(1, Math.min(134, Math.round(rawDelay / 15))) : 0;
        for (const k of list) {
          const seq = encodeKeySpec(String(k ?? ''));
          if (!seq) {
            throw httpStatusError(400, `Unknown key spec "${k}"`);
          }
          textEntry.push(isTakingText(bridge.state));
          await injectWhileOpen(seq);
          for (let t = 0; t < delayTicks; t++) {
            await new Promise((r) => setTimeout(r, 15));
          }
        }
        return { sentCount: list.length, activeTab: getTabId(bridge.state.tab, bridge.state), activeModal: getTopActiveModal(bridge.state) };
      }
      case 'type': {
        const text = String(params.text ?? '');
        if (!text) {
          throw httpStatusError(400, 'type requires non-empty text');
        }
        await injectWhileOpen(text);
        return { typedLength: text.length };
      }
      case 'paste': {
        const text = String(params.text ?? '');
        await injectWhileOpen(encodeBracketedPaste(text));
        return { pastedLength: text.length };
      }
      case 'mouse': {
        const seq = encodeMouseSgr(params.action || 'click', params.col, params.row);
        await injectWhileOpen(seq);
        return { ok: true, action: params.action || 'click', col: params.col, row: params.row };
      }
      case 'action':
        return executeAction(params);
      case 'resize': {
        // `ifCols`/`ifRows`: resize only while the viewport still has that size.
        const dims = bridge.getDims();
        if (params.ifCols !== undefined && (params.ifCols !== dims.cols || params.ifRows !== dims.rows)) return { resized: false, ...dims };
        return resizeViewport(params.cols, params.rows);
      }
      case 'quit':
        return executeAction({ action: 'quit' });
      case 'wait': {
        const clampedMs = Math.max(50, Math.min(MAX_REMOTE_WAIT_TIMEOUT_MS, Math.floor(Number(params.timeoutMs) || 5000)));
        const maxTicks = Math.max(1, Math.min(600, Math.ceil(clampedMs / 50)));
        if (matchesWaitCondition(params)) {
          return { matched: true, elapsedMs: 0, state: buildStatePayload() };
        }
        const owner = conn.owner || null;
        if (owner && Array.from(waitListeners).filter((w) => w.owner === owner).length >= REMOTE_SERVER_LIMITS.maxWaitsPerConnection) {
          throw Object.assign(new Error('Too many concurrent wait calls on this connection'), { statusCode: 429, code: 'TOO_MANY_WAITS' });
        }
        return new Promise((resolve) => {
          const startedWait = Date.now();
          let settled = false;
          let ticks = 0;
          const waiter = {
            owner,
            startedAt: startedWait,
            check: (getFrame) => matchesWaitCondition(params, getFrame),
            resolve: (val) => {
              if (settled) return;
              settled = true;
              clearInterval(timer);
              resolve(val);
            },
          };
          const timer = setInterval(() => {
            ticks += 1;
            if (ticks < maxTicks) return;
            if (settled || closeIfRevoked()) return;
            settled = true;
            clearInterval(timer);
            waitListeners.delete(waiter);
            resolve({ matched: false, timedOut: true, elapsedMs: Date.now() - startedWait, state: buildStatePayload() });
          }, 50);
          waitListeners.add(waiter);
        });
      }
      default: {
        throw httpStatusError(400, `Unknown RPC method "${method}"`);
      }
    }
  }

  try {
  // 1. Start Local IPC server (Unix socket / Windows named pipe)
  if (enableIpc) {
    ensurePrivateDir(sessionDir);
    ipcEndpoint = buildIpcEndpoint(sessionDir, process.pid);
    if (!ipcEndpoint.startsWith('\\\\.\\pipe\\')) {
      removeSessionFileQuietly(ipcEndpoint);
    }

    ipcServer = net.createServer((socket) => {
      activeSockets.add(socket);
      socket.setEncoding('utf8');
      let buf = '';
      socket.on('close', () => {
        activeSockets.delete(socket);
        eventClients.delete(socket);
        cancelWaits(socket);
      });
      socket.on('error', () => {
        activeSockets.delete(socket);
        eventClients.delete(socket);
      });
      socket.on('data', (chunk) => {
        buf += chunk;
        while (true) {
          const nlIdx = buf.indexOf('\n');
          if (nlIdx < 0) {
            if (Buffer.byteLength(buf, 'utf8') > MAX_REMOTE_PAYLOAD_BYTES) {
              buf = '';
              try {
                socket.end(JSON.stringify({ ok: false, code: 'PAYLOAD_TOO_LARGE', error: 'Payload too large' }) + '\n');
              } catch { /* socket closing; destroy below tears it down */ }
              socket.destroy();
            }
            break;
          }
          const rawFrame = buf.slice(0, nlIdx);
          buf = buf.slice(nlIdx + 1);
          if (Buffer.byteLength(rawFrame, 'utf8') > MAX_REMOTE_PAYLOAD_BYTES) {
            buf = '';
            try {
              socket.end(JSON.stringify({ ok: false, code: 'PAYLOAD_TOO_LARGE', error: 'Payload too large' }) + '\n');
            } catch { /* socket closing; destroy below tears it down */ }
            socket.destroy();
            return;
          }
          const line = rawFrame.trim();
          if (!line) continue;
          // A throw here would be an unhandled rejection that takes down the host TUI.
          handleIpcLine(socket, line).catch(() => socket.destroy());
        }
      });
    });

    const handleIpcLine = async (socket, line) => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        socket.write(JSON.stringify({ id: null, ok: false, error: 'Invalid JSON' }) + '\n');
        return;
      }
      const id = safeRequestId(msg?.id);
      // A valid token is checked first so a flood of bad attempts cannot lock the owner out.
      if (isLockedOut('ipc') || !authenticate(msg?.token)) {
        if (rateLimiter.isBlocked('ipc')) {
          socket.write(JSON.stringify({ id, ok: false, code: 'RATE_LIMITED', error: 'Too many failed auth attempts' }) + '\n');
          return;
        }
        rateLimiter.recordFailure('ipc');
        socket.write(JSON.stringify({ id, ok: false, code: 'UNAUTHORIZED', error: 'Unauthorized' }) + '\n');
        return;
      }
      rateLimiter.recordSuccess('ipc');

      if (msg?.method === 'subscribe' || msg?.method === 'watch') {
        if (!eventClients.has(socket) && eventClients.size >= REMOTE_SERVER_LIMITS.maxEventSubscribers) {
          socket.write(JSON.stringify({ id, ok: false, code: 'TOO_MANY_SUBSCRIBERS', error: 'Too many event subscribers' }) + '\n');
          return;
        }
        addEventClient(socket);
        socket.write(JSON.stringify({ id, ok: true, result: { subscribed: true } }) + '\n');
        return;
      }

      try {
        const result = await dispatchRpc(msg?.method, msg?.params || {}, { owner: socket });
        if (!socket.destroyed) {
          socket.write(JSON.stringify({ id, ok: true, result }) + '\n');
        }
      } catch (err) {
        recordServerRpcError(err);
        if (!socket.destroyed) {
          socket.write(
            JSON.stringify({
              id,
              ok: false,
              code: err?.code || 'RPC_ERROR',
              error: scrubPayloadText(err?.message || 'RPC error'),
            }) + '\n'
          );
        }
      }
    };

    ipcServer.maxConnections = REMOTE_SERVER_LIMITS.maxConnections;
    await new Promise(/** @param {(value?: any) => void} resolve */ (resolve, reject) => {
      ipcServer.once('error', reject);
      ipcServer.listen(ipcEndpoint, () => {
        ipcServer.removeListener('error', reject);
        if (!ipcEndpoint.startsWith('\\\\.\\pipe\\')) {
          try {
            fs.chmodSync(ipcEndpoint, 0o600);
          } catch { /* defense-in-depth: parent socket dir is already 0700; some filesystems reject socket chmod */ }
        }
        resolve();
      });
    });
  }

  // 2. Start optional HTTP / HTTPS loopback or LAN server
  if (enableHttp) {
    const parsedListen = listenSpec;
    isLanExposed = parsedListen.isLan;

    if (hasTls && (!tlsCertPath || !tlsKeyPath)) {
      throw new Error('Both --remote-tls-cert and --remote-tls-key are required for HTTPS remote control.');
    }
    if (isLanExposed && !hasTls && !allowInsecureLan) {
      throw new Error(
        'LAN remote control requires TLS (--remote-tls-cert and --remote-tls-key) to protect bearer credentials on the network. For a trusted local network without TLS, pass --remote-allow-insecure-lan.'
      );
    }

    const requestHandler = async (req, res) => {
      // Block browser cross-origin / DNS-rebinding attempts immediately
      if (req.headers.origin) {
        sendJson(res, 403, { ok: false, code: 'ORIGIN_FORBIDDEN', error: 'Browser Origin header is not permitted' });
        return;
      }

      // Browser-only headers and rebound hostnames are rejected before they can consume a rate-limit slot.
      if (req.headers['sec-fetch-site'] || req.headers['sec-fetch-mode']) {
        sendJson(res, 403, { ok: false, code: 'BROWSER_FORBIDDEN', error: 'Browser requests are not permitted' });
        return;
      }
      if (!isAllowedHost(req.headers.host)) {
        sendJson(res, 403, { ok: false, code: 'HOST_FORBIDDEN', error: 'Unexpected Host header' });
        return;
      }

      const clientKey = rateLimitKey(req.socket?.remoteAddress);
      const authHeader = String(req.headers.authorization || '');
      const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      if (isLockedOut(clientKey) || !authenticate(bearer)) {
        if (rateLimiter.isBlocked(clientKey)) {
          sendJson(res, 429, { ok: false, code: 'RATE_LIMITED', error: 'Too many failed auth attempts' });
          return;
        }
        rateLimiter.recordFailure(clientKey);
        sendJson(res, 401, { ok: false, code: 'UNAUTHORIZED', error: 'Unauthorized' });
        return;
      }
      rateLimiter.recordSuccess(clientKey);

      let urlObj;
      try {
        urlObj = new URL(req.url || '/', 'http://localhost');
      } catch {
        sendJson(res, 400, { ok: false, error: 'Malformed URL' });
        return;
      }

      const pathname = urlObj.pathname;
      try {
        if (req.method === 'GET' && pathname === '/api/v1/info') return sendJson(res, 200, { ok: true, result: buildInfoPayload({ viaHttp: true }) });
        if (req.method === 'GET' && pathname === '/api/v1/screen') {
          const ansi = urlObj.searchParams.get('ansi') === '1' || urlObj.searchParams.get('ansi') === 'true';
          const hitmap = urlObj.searchParams.get('hitmap') === '1' || urlObj.searchParams.get('hitmap') === 'true';
          return sendJson(res, 200, { ok: true, result: buildScreenPayload({ ansi, includeHitMap: hitmap }) });
        }
        if (req.method === 'GET' && pathname === '/api/v1/state') return sendJson(res, 200, { ok: true, result: buildStatePayload() });
        if (req.method === 'GET' && pathname === '/api/v1/diagnostics') return sendJson(res, 200, { ok: true, result: bridge.collectLiveDiagnostics() });
        if (req.method === 'GET' && Object.hasOwn(REMOTE_DATA_HTTP_ROUTES, pathname)) {
          const result = await dispatchRpc(REMOTE_DATA_HTTP_ROUTES[pathname], Object.fromEntries(urlObj.searchParams.entries()), { viaHttp: true, owner: req.socket });
          return sendJson(res, 200, { ok: true, result });
        }
        if (req.method === 'GET' && pathname === '/api/v1/events') {
          if (eventClients.size >= REMOTE_SERVER_LIMITS.maxEventSubscribers) {
            sendJson(res, 429, { ok: false, code: 'TOO_MANY_SUBSCRIBERS', error: 'Too many event subscribers' });
            return;
          }
          res.writeHead(200, {
            'Content-Type': 'application/x-ndjson; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            Connection: 'keep-alive',
          });
          addEventClient(res);
          res.write(
            JSON.stringify({
              type: 'connected',
              ts: new Date().toISOString(),
              activeTab: getTabId(bridge.state.tab, bridge.state),
              activeModal: getTopActiveModal(bridge.state),
            }) + '\n'
          );
          req.on('close', () => eventClients.delete(res));
          return;
        }
        if (req.method === 'POST' && pathname === '/api/v1/rpc') {
          const rawBody = await readHttpBody(req, MAX_REMOTE_PAYLOAD_BYTES);
          let parsed;
          try {
            parsed = rawBody ? JSON.parse(rawBody) : {};
          } catch {
            sendJson(res, 400, { ok: false, error: 'Invalid JSON body' });
            return;
          }
          res.once('close', () => {
            if (!res.writableFinished) cancelWaits(req.socket);
          });
          const result = await dispatchRpc(parsed?.method, parsed?.params || {}, { viaHttp: true, owner: req.socket });
          sendJson(res, 200, { ok: true, result });
          return;
        }
        sendJson(res, 404, { ok: false, error: 'Not found' });
      } catch (err) {
        recordServerRpcError(err);
        const status = Number.isInteger(err?.statusCode) ? err.statusCode : 400;
        sendJson(res, status, {
          ok: false,
          code: err?.code || 'RPC_ERROR',
          error: scrubPayloadText(err?.message || 'Request failed'),
        });
      }
    };

    let useTls = false;
    let isAllowedHost = createHostAllowList(parsedListen.host, null);
    if (hasTls) {
      const cert = fs.readFileSync(tlsCertPath);
      const key = fs.readFileSync(tlsKeyPath);
      isAllowedHost = createHostAllowList(parsedListen.host, cert);
      httpServer = https.createServer(
        { cert, key, minVersion: /** @type {const} */ ('TLSv1.2'), handshakeTimeout: REMOTE_SERVER_LIMITS.handshakeTimeout },
        requestHandler
      );
      useTls = true;
    } else {
      httpServer = http.createServer(requestHandler);
    }

    httpServer.headersTimeout = 5000;
    httpServer.requestTimeout = 35_000;
    httpServer.maxConnections = REMOTE_SERVER_LIMITS.maxConnections;
    httpServer.keepAliveTimeout = REMOTE_SERVER_LIMITS.keepAliveTimeout;
    const perIp = new Map();
    httpServer.on('connection', (sock) => {
      acceptHttpConnection(sock, { insecureLan, perIp, activeSockets });
    });

    await new Promise(/** @param {(value?: any) => void} resolve */ (resolve, reject) => {
      httpServer.once('error', reject);
      httpServer.listen(parsedListen.port, parsedListen.host, () => {
        httpServer.removeListener('error', reject);
        resolve();
      });
    });

    const addr = httpServer.address();
    const boundPort = typeof addr === 'object' && addr ? addr.port : parsedListen.port;
    const scheme = useTls ? 'https' : 'http';
    const hostDisplay = parsedListen.host.includes(':') ? `[${parsedListen.host}]` : parsedListen.host;
    httpUrl = `${scheme}://${parsedListen.host === '0.0.0.0' ? '127.0.0.1' : hostDisplay}:${boundPort}`;
    // Raw connect target for readiness probes: a scoped IPv6 host (`fe80::1%en0`) is not a valid URL host.
    httpHost = parsedListen.host === '0.0.0.0' ? '127.0.0.1' : parsedListen.host === '::' ? '::1' : parsedListen.host;
    httpPort = boundPort;
    if (parsedListen.host === '0.0.0.0' || parsedListen.host === '::') {
      lanUrls = listLanIpv4Addresses().map((ip) => `${scheme}://${ip}:${boundPort}`);
    } else if (isLanExposed) {
      lanUrls = [`${scheme}://${hostDisplay}:${boundPort}`];
    }
  }

  const info = buildInfoPayload();
  if (opts.writeSessionFile !== false) {
    sessionFile = writeSessionDescriptor(sessionDir, {
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      pid: process.pid,
      startedAt,
      appVersion: info.appVersion,
      environmentId: info.environmentId,
      osFamily: info.systemInfoOptedOut ? null : info.environment?.osFamily || null,
      platform: info.systemInfoOptedOut ? null : info.environment?.platform || null,
      arch: info.systemInfoOptedOut ? null : info.environment?.arch || null,
      mode: info.mode,
      readonly,
      headless: Boolean(opts.headless),
      ...(opts.launchNonce ? { launchNonce: opts.launchNonce } : {}),
      ...(expiresMs ? { expiresAt: new Date(expiresMs).toISOString() } : {}),
      ipcEndpoint,
      httpUrl,
      httpHost,
      httpPort,
      lanUrls,
      token,
      cols: info.cols,
      rows: info.rows,
    });
  }
  started = true;
  timers.push(setInterval(closeIfRevoked, 500).unref());
  // Measured from the advertised expiry, not from now, so open subscriptions end exactly when the token does.
  if (expiresMs) timers.push(setTimeout(() => shutdown('ttl'), Math.max(0, expiresMs - Date.now())).unref());
  if (idleTtlMs) {
    const check = setInterval(() => {
      if (eventClients.size === 0 && waitListeners.size === 0 && Date.now() - lastActivityMs >= idleTtlMs) shutdown('idle');
    }, Math.min(30_000, Math.max(25, Math.floor(idleTtlMs / 4))));
    timers.push(check.unref());
  }
  } catch (err) {
    close();
    throw err;
  }

  return {
    token,
    mode: buildInfoPayload().mode,
    readonly,
    allowMutations,
    isLan: isLanExposed,
    ipcEndpoint,
    httpUrl,
    lanUrls,
    sessionFile,
    expiresAt: expiresMs ? new Date(expiresMs).toISOString() : null,
    limits: REMOTE_SERVER_LIMITS,
    getHttpServer: () => httpServer,
    getInfo: () => buildInfoPayload(),
    notifyRender: () => {
      screenMayShowText(); // also catches text typed at the local keyboard
      emitEvent('render');
    },
    notifyNotice: (level, text) => emitEvent('notice', { level, text: scrubPayloadText(text) }),
    notifyKey: (name) => emitEvent('key', { key: name || null }),
    close,
  };
}
