// #654: QAos Monkey dirty-network and clock-skew test suite.
// Exercises captive-portal 200 OK HTML responses, slowloris timeout budget enforcement,
// truncated gzip/deflate/brotli + mid-stream TCP RST without unhandled stream crashes,
// clock-skew resilience across TTL caches and auto-backup, and expired/self-signed/
// custom-CA (NODE_EXTRA_CA_CERTS + tlsCa) TLS verification under proxy CONNECT.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { rmTemp } from '../helpers/rm-temp.js';

const execFileP = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const NET_MODULE_URL = pathToFileURL(path.join(REPO_ROOT, 'src', 'net.js')).href;

// Isolate platform cache/config roots BEFORE importing production modules so in-process
// loadConfig() calls never touch real developer cache files outside this temp root.
const ISOLATED_ENV_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-654-env-'));
const ISOLATED_HOME = path.join(ISOLATED_ENV_ROOT, 'home');
const ISOLATED_LOCAL = path.join(ISOLATED_ENV_ROOT, 'local');
const ISOLATED_ROAMING = path.join(ISOLATED_ENV_ROOT, 'roaming');
const ISOLATED_CFG = path.join(ISOLATED_ENV_ROOT, 'cfg');
for (const d of [ISOLATED_HOME, ISOLATED_LOCAL, ISOLATED_ROAMING, ISOLATED_CFG]) {
  fs.mkdirSync(d, { recursive: true });
}
const SAVED_ROOT_ENV = new Map();
for (const [k, v] of Object.entries({
  HOME: ISOLATED_HOME,
  USERPROFILE: ISOLATED_HOME,
  LOCALAPPDATA: ISOLATED_LOCAL,
  APPDATA: ISOLATED_ROAMING,
  XDG_CONFIG_HOME: ISOLATED_CFG,
  XDG_CACHE_HOME: ISOLATED_LOCAL,
  HM_CONFIG_DIR: ISOLATED_CFG,
  HM_CACHE_DIR: ISOLATED_LOCAL,
})) {
  SAVED_ROOT_ENV.set(k, Object.hasOwn(process.env, k) ? process.env[k] : undefined);
  process.env[k] = v;
}
after(() => {
  for (const [k, prev] of SAVED_ROOT_ENV.entries()) {
    if (prev === undefined) delete process.env[k];
    else process.env[k] = prev;
  }
  rmTemp(ISOLATED_ENV_ROOT);
});

const [
  { fetchWithNetPolicy },
  { fetchJson, checkLatestVersions, fetchReleaseNotes, getVersionCachePath, readVersionCache, writeVersionCache },
  { refreshRemoteRegistry, getRegistryStatus, clearInMemoryRegistryCache },
  { checkSelfUpdate },
  { getNodeLtsInfo },
  { runAutoBackup },
  { refreshErrorStatuses },
  { fetchBrewOutdatedForUtilities },
  { probeHttpMcpServer },
  { saveConfig },
  { writeFileAtomic },
] = await Promise.all([
  import('../../src/net.js'),
  import('../../src/versions.js'),
  import('../../src/registry.js'),
  import('../../src/self-update.js'),
  import('../../src/node-runtime.js'),
  import('../../src/auto-backup.js'),
  import('../../src/error-upload.js'),
  import('../../src/utility-version-helpers.js'),
  import('../../src/live-probes.js'),
  import('../../src/config.js'),
  import('../../src/fs-safe.js'),
]);

function makeTempDir(t, prefix = 'hm-654-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => rmTemp(dir));
  return dir;
}

function resetSocket(sock) {
  const raw = sock?._parent || sock;
  if (raw && typeof raw.resetAndDestroy === 'function') {
    try {
      raw.resetAndDestroy();
      return;
    } catch {
      // Fallback to destroy() when handle cannot issue SO_LINGER reset.
    }
  }
  sock?.destroy?.();
}

async function startHttpServer(t, handler, onConnect = null) {
  const server = http.createServer(handler);
  const sockets = new Set();
  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.once('close', () => sockets.delete(sock));
  });
  if (typeof onConnect === 'function') server.on('connect', onConnect);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  t.after(async () => {
    for (const sock of sockets) sock.destroy();
    sockets.clear();
    await new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  });
  return { server, port, baseUrl: `http://127.0.0.1:${port}` };
}

async function startHttpsServer(t, tlsCreds, handler, onConnect = null) {
  const server = https.createServer(tlsCreds, handler);
  const sockets = new Set();
  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.once('close', () => sockets.delete(sock));
  });
  if (typeof onConnect === 'function') server.on('connect', onConnect);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  t.after(async () => {
    for (const sock of sockets) sock.destroy();
    sockets.clear();
    await new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  });
  return { server, port, baseUrl: `https://127.0.0.1:${port}` };
}

async function startTcpServer(t, onConnection) {
  const server = net.createServer();
  const sockets = new Set();
  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.once('close', () => sockets.delete(sock));
    onConnection(sock);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  t.after(async () => {
    for (const sock of sockets) sock.destroy();
    sockets.clear();
    await new Promise((resolve) => server.close(() => resolve()));
  });
  return { server, port, baseUrl: `http://127.0.0.1:${port}` };
}

function makeConnectProxyHandler(t, allowedPorts, { onTunnel = null } = {}) {
  const upstreamSockets = new Set();
  t.after(() => {
    for (const s of upstreamSockets) s.destroy();
    upstreamSockets.clear();
  });
  return (req, clientSocket, head) => {
    const m = /^([^:]+):(\d+)$/.exec(String(req.url || ''));
    const targetPort = m ? Number(m[2]) : 0;
    if (!allowedPorts.has(targetPort)) {
      clientSocket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    const upstream = net.connect(targetPort, '127.0.0.1', () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length > 0) upstream.write(head);
      if (typeof onTunnel === 'function') {
        onTunnel(clientSocket, upstream);
      } else {
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      }
    });
    upstreamSockets.add(upstream);
    upstream.once('close', () => upstreamSockets.delete(upstream));
    upstream.on('error', () => {
      try { clientSocket.destroy(); } catch { /* ignore teardown error */ }
    });
    clientSocket.on('error', () => {
      try { upstream.destroy(); } catch { /* ignore teardown error */ }
    });
  };
}

// ---------------------------------------------------------------------------
// Ephemeral zero-dependency DER ASN.1 X.509 v3 mini-PKI for loopback TLS tests
// (Generates keys strictly in memory at test runtime; no static keys in repo.)

function derLen(len) {
  if (len < 0x80) return Buffer.from([len]);
  const bytes = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
function derTag(tag, content) {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}
function derSeq(...items) {
  return derTag(0x30, Buffer.concat(items));
}
function derSet(...items) {
  return derTag(0x31, Buffer.concat(items));
}
function derInt(bufOrNum) {
  let buf = typeof bufOrNum === 'number' ? Buffer.from([bufOrNum]) : Buffer.from(bufOrNum);
  while (buf.length > 1 && buf[0] === 0 && (buf[1] & 0x80) === 0) buf = buf.subarray(1);
  if (buf[0] & 0x80) buf = Buffer.concat([Buffer.from([0x00]), buf]);
  return derTag(0x02, buf);
}
function derBitString(buf, unusedBits = 0) {
  return derTag(0x03, Buffer.concat([Buffer.from([unusedBits]), buf]));
}
function derOid(dotStr) {
  const parts = dotStr.split('.').map(Number);
  const out = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i++) {
    let v = parts[i];
    const enc = [v & 0x7f];
    v >>= 7;
    while (v > 0) {
      enc.unshift((v & 0x7f) | 0x80);
      v >>= 7;
    }
    out.push(...enc);
  }
  return derTag(0x06, Buffer.from(out));
}
function derUtcTime(date) {
  const pad = (n) => String(n).padStart(2, '0');
  const s =
    String(date.getUTCFullYear()).slice(-2) +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds()) +
    'Z';
  return derTag(0x17, Buffer.from(s, 'ascii'));
}
function derCnName(commonName) {
  return derSeq(derSet(derSeq(derOid('2.5.4.3'), derTag(0x0c, Buffer.from(commonName, 'utf8')))));
}
function derToPem(certDer) {
  const b64 = certDer.toString('base64').match(/.{1,64}/g).join('\n');
  return `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;
}
function randomPositiveSerial() {
  const b = crypto.randomBytes(8);
  b[0] = (b[0] & 0x7f) | 0x01;
  return b;
}

const SHA256_RSA_ALG = derSeq(derOid('1.2.840.113549.1.1.11'), Buffer.from([0x05, 0x00]));
const DER_BOOL_TRUE = Buffer.from([0x01, 0x01, 0xff]);

function generateRootCa(commonName = 'HM QA Test Root CA') {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const subjectDer = derCnName(commonName);
  const now = Date.now();
  const validity = derSeq(derUtcTime(new Date(now - 60_000)), derUtcTime(new Date(now + 7 * 86_400_000)));
  const basicConstraintsExt = derSeq(derOid('2.5.29.19'), DER_BOOL_TRUE, derTag(0x04, derSeq(DER_BOOL_TRUE)));
  // KeyUsage: keyCertSign (bit 5 = 0x04) | cRLSign (bit 6 = 0x02) -> 0x06, 1 unused bit
  const keyUsageExt = derSeq(derOid('2.5.29.15'), DER_BOOL_TRUE, derTag(0x04, derBitString(Buffer.from([0x06]), 1)));
  const tbs = derSeq(
    derTag(0xa0, derInt(2)),
    derInt(randomPositiveSerial()),
    SHA256_RSA_ALG,
    subjectDer,
    validity,
    subjectDer,
    spkiDer,
    derTag(0xa3, derSeq(basicConstraintsExt, keyUsageExt))
  );
  const sig = crypto.createSign('sha256').update(tbs).sign(privateKey);
  return {
    key: keyPem,
    cert: derToPem(derSeq(tbs, SHA256_RSA_ALG, derBitString(sig))),
    privateKey,
    subjectDer,
  };
}

function generateSignedCert({
  ca = null,
  commonName = 'localhost',
  dnsNames = ['localhost'],
  ipv4Addresses = ['127.0.0.1'],
  notBeforeMs = Date.now() - 60_000,
  notAfterMs = Date.now() + 86_400_000,
} = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const subjectDer = derCnName(commonName);
  const issuerDer = ca ? ca.subjectDer : subjectDer;
  const signingKey = ca ? ca.privateKey : privateKey;
  const validity = derSeq(derUtcTime(new Date(notBeforeMs)), derUtcTime(new Date(notAfterMs)));
  const basicConstraintsExt = derSeq(
    derOid('2.5.29.19'),
    DER_BOOL_TRUE,
    derTag(0x04, ca ? derSeq() : derSeq(DER_BOOL_TRUE))
  );
  // KeyUsage: digitalSignature (0x80) | keyEncipherment (0x20) -> 0xa0, 5 unused bits
  const keyUsageExt = derSeq(derOid('2.5.29.15'), DER_BOOL_TRUE, derTag(0x04, derBitString(Buffer.from([0xa0]), 5)));
  const ekuExt = derSeq(derOid('2.5.29.37'), derTag(0x04, derSeq(derOid('1.3.6.1.5.5.7.3.1'))));
  const sanEntries = [
    ...dnsNames.map((dns) => derTag(0x82, Buffer.from(dns, 'ascii'))),
    ...ipv4Addresses.map((ip) => derTag(0x87, Buffer.from(ip.split('.').map(Number)))),
  ];
  const exts = [basicConstraintsExt, keyUsageExt, ekuExt];
  if (sanEntries.length > 0) exts.push(derSeq(derOid('2.5.29.17'), derTag(0x04, derSeq(...sanEntries))));
  const tbs = derSeq(
    derTag(0xa0, derInt(2)),
    derInt(randomPositiveSerial()),
    SHA256_RSA_ALG,
    issuerDer,
    validity,
    subjectDer,
    spkiDer,
    derTag(0xa3, derSeq(...exts))
  );
  const sig = crypto.createSign('sha256').update(tbs).sign(signingKey);
  return {
    key: keyPem,
    cert: derToPem(derSeq(tbs, SHA256_RSA_ALG, derBitString(sig))),
  };
}

// Track any unhandled stream error or unhandled rejection across the entire suite.
const unhandledErrors = [];
const onUncaught = (err) => unhandledErrors.push({ kind: 'uncaughtException', message: err?.message || String(err) });
const onUnhandledRej = (err) => unhandledErrors.push({ kind: 'unhandledRejection', message: err?.message || String(err) });
process.on('uncaughtException', onUncaught);
process.on('unhandledRejection', onUnhandledRej);
after(() => {
  process.off('uncaughtException', onUncaught);
  process.off('unhandledRejection', onUnhandledRej);
  assert.deepEqual(unhandledErrors, [], `Expected zero unhandled stream/promise errors, saw: ${JSON.stringify(unhandledErrors)}`);
});

const CAPTIVE_PORTAL_HTML = [
  '<!DOCTYPE html>',
  '<html><head><title>Airport WiFi Captive Portal</title></head>',
  '<body>',
  '<h1>Sign in to access the internet</h1>',
  '<!-- Even a sneaky markdown-like line inside HTML must not parse as a changelog: -->',
  '## [99.9.9] - 2026-12-01',
  '- Fake portal release note',
  '<form action="/login" method="post"><input name="code" /></form>',
  '</body></html>',
].join('\n');

// ===========================================================================
// 1. Captive-portal 200 OK text/html responses
// ===========================================================================

test('#654 captive portal: 200 OK text/html across version check, release notes, self-update, registry, node-lts, and MCP probe fails cleanly without poisoning caches', async (t) => {
  const tmpDir = makeTempDir(t, 'hm-654-portal-');
  const cacheDir = path.join(tmpDir, 'cache');
  fs.mkdirSync(cacheDir, { recursive: true });

  let portalHits = 0;
  const { baseUrl: portalBase } = await startHttpServer(t, (req, res) => {
    portalHits += 1;
    if (req.url === '/redirect-to-portal') {
      res.writeHead(302, { Location: `${portalBase}/wifi-login` });
      res.end('redirecting');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(CAPTIVE_PORTAL_HTML);
  });

  // Helper fetchFn that routes any upstream URL to our local captive portal server.
  const routeToPortalFetch = (targetUrl, init) => {
    const pathname = targetUrl.includes('redirect') ? '/redirect-to-portal' : '/wifi-login';
    return fetchWithNetPolicy(`${portalBase}${pathname}`, init, { env: {}, timeoutMs: 3000 });
  };

  // 1a. fetchJson rejects captive portal HTML cleanly as null
  const jsonRes = await fetchJson(`${portalBase}/api`, 3000, { env: {} });
  assert.equal(jsonRes, null);

  // 1b. checkLatestVersions: cold cache stays null & does not persist HTML; warm stale cache preserves prior version
  const versionCacheFile = getVersionCachePath({ cacheDir });
  const staleTs = Date.now() - 24 * 60 * 60 * 1000;
  writeVersionCache({ 'npm:portal-pkg': { version: '1.4.2', ts: staleTs } }, { cacheDir });
  const harnesses = [
    { id: 'warm-tool', name: 'Warm Tool', installed: true, installedVersion: '1.4.0', latestSource: { type: 'npm', pkg: 'portal-pkg' } },
    { id: 'cold-tool', name: 'Cold Tool', installed: true, installedVersion: '0.1.0', latestSource: { type: 'npm', pkg: 'cold-portal-pkg' } },
  ];
  const checked = await checkLatestVersions(harnesses, {
    cacheDir,
    force: true,
    env: {},
    fetchFn: routeToPortalFetch,
  });
  const warm = checked.find((h) => h.id === 'warm-tool');
  const cold = checked.find((h) => h.id === 'cold-tool');
  assert.equal(warm.latestVersion, '1.4.2', 'warm stale version must be preserved on captive portal HTML');
  assert.equal(warm.latestCheckFailed, true);
  assert.equal(cold.latestVersion, null);
  assert.equal(cold.latestCheckFailed, true);
  const persistedVersionCache = JSON.parse(fs.readFileSync(versionCacheFile, 'utf8'));
  assert.equal(persistedVersionCache['npm:cold-portal-pkg'], undefined, 'captive portal HTML must never be persisted');
  assert.equal(persistedVersionCache['npm:portal-pkg']?.version, '1.4.2');

  // 1c. fetchReleaseNotes: must NOT parse HTML (even with sneaky `## [99.9.9]` inside) as CHANGELOG.md, nor persist fallback
  const notes = await fetchReleaseNotes(
    {
      id: 'portal-notes-tool',
      name: 'Portal Notes Tool',
      vendor: 'Example',
      homepage: 'https://example.invalid',
      githubRepo: 'example/portal-tool',
      latestSource: { type: 'github', repo: 'example/portal-tool' },
    },
    { cacheDir, force: true, env: {}, fetchFn: routeToPortalFetch }
  );
  assert.notEqual(notes.version, '99.9.9', 'captive portal HTML must never be mistaken for CHANGELOG.md');
  assert.doesNotMatch(notes.body || '', /Fake portal release note|Sign in to access/i);
  const cacheAfterNotes = readVersionCache({ cacheDir });
  assert.equal(cacheAfterNotes['notes:portal-notes-tool'], undefined, 'transient captive-portal fallback must not be cached');

  // 1d. checkSelfUpdate (npm + GitHub paths) against captive portal HTML
  const selfUpdateCacheFile = path.join(cacheDir, 'self-update-cache.json');
  const selfUpdateRes = await checkSelfUpdate({
    force: true,
    cacheFile: selfUpdateCacheFile,
    npmRegistryBaseUrl: portalBase,
    env: {},
    timeoutMs: 3000,
    fetchFn: routeToPortalFetch,
  });
  assert.equal(selfUpdateRes.latestVersion, null);
  assert.equal(selfUpdateRes.updateAvailable, false);
  assert.ok(selfUpdateRes.error, 'expected structured error on captive portal HTML');
  assert.equal(fs.existsSync(selfUpdateCacheFile), false, 'self-update cache must not be written from captive portal HTML');

  // 1e. refreshRemoteRegistry against captive portal HTML (HTTPS URL routed to local portal via fetchFn)
  const regCacheDir = path.join(tmpDir, 'reg-cache');
  fs.mkdirSync(regCacheDir, { recursive: true });
  clearInMemoryRegistryCache(regCacheDir);
  const regRes = await refreshRemoteRegistry({
    force: true,
    registryUrl: 'https://example.invalid/catalog/registry.json',
    cacheDir: regCacheDir,
    env: {},
    timeoutMs: 3000,
    fetchFn: routeToPortalFetch,
  });
  assert.equal(regRes.ok, false);
  assert.ok(regRes.error);
  assert.equal(regRes.registry.source, 'bundled', 'registry must fall back cleanly to bundled catalog');

  // 1f. getNodeLtsInfo against captive portal HTML
  const ltsCacheDir = path.join(tmpDir, 'lts-cache');
  fs.mkdirSync(ltsCacheDir, { recursive: true });
  const ltsRes = await getNodeLtsInfo({
    cacheDir: ltsCacheDir,
    force: true,
    env: {},
    timeoutMs: 3000,
    fetchFn: routeToPortalFetch,
  });
  assert.equal(ltsRes.status, 'unavailable');
  assert.equal(ltsRes.activeLts, null);

  // 1g. probeHttpMcpServer against captive portal 200 OK HTML
  const mcpProbe = await probeHttpMcpServer(
    { name: 'portal-mcp', url: `${portalBase}/mcp`, transport: 'http', harnessId: 'claude', scope: 'user' },
    { timeoutMs: 3000, env: {} }
  );
  assert.equal(mcpProbe.status, 'error');
  assert.equal(mcpProbe.httpStatus, 200);
  assert.ok(mcpProbe.error);

  // 1h. 302 redirect to captive portal HTML over proxy fails JSON parse cleanly
  const { port: proxyPort } = await startHttpServer(t, (req, res) => {
    const target = new URL(req.url);
    const upstream = http.request({ host: target.hostname, port: target.port, path: target.pathname, method: req.method }, (upRes) => {
      res.writeHead(upRes.statusCode || 200, upRes.headers);
      upRes.pipe(res);
    });
    upstream.on('error', () => { res.statusCode = 502; res.end(); });
    upstream.end();
  });
  const redirectedPortalJson = await fetchJson(`${portalBase}/redirect-to-portal`, 3000, {
    env: { HTTP_PROXY: `http://127.0.0.1:${proxyPort}` },
  });
  assert.equal(redirectedPortalJson, null);
  assert.ok(portalHits >= 6, `expected mock captive portal to serve requests, got ${portalHits}`);
});

// ===========================================================================
// 2. Slowloris timeout budget enforcement
// ===========================================================================

test('#654 slowloris: 1-byte trickle body, header trickle, gzip trickle, and CONNECT trickle enforce timeout budget across all transports', async (t) => {
  const timers = new Set();
  t.after(() => {
    for (const id of timers) clearInterval(id);
    timers.clear();
  });

  // Slowloris HTTP body server: sends 200 OK headers immediately, then drips 1 byte every 120ms.
  const trickleHandler = (req, res) => {
    const isGzip = req.url === '/slow-gzip';
    res.writeHead(200, {
      'Content-Type': 'application/json',
      ...(isGzip ? { 'Content-Encoding': 'gzip' } : {}),
    });
    const gz = isGzip ? zlib.gzipSync(Buffer.from('{"version":"1.2.3","pad":"' + 'x'.repeat(2000) + '"}')) : null;
    let idx = 0;
    const iv = setInterval(() => {
      if (res.destroyed || res.writableEnded) {
        clearInterval(iv);
        timers.delete(iv);
        return;
      }
      if (isGzip) {
        res.write(gz.subarray(idx % gz.length, (idx % gz.length) + 1));
      } else {
        res.write(idx === 0 ? '{' : ' ');
      }
      idx += 1;
    }, 120);
    timers.add(iv);
    res.once('close', () => {
      clearInterval(iv);
      timers.delete(iv);
    });
  };

  const { port: slowHttpPort, baseUrl: slowHttpBase } = await startHttpServer(t, trickleHandler);

  // Raw TCP header-trickle server: drips `HTTP/1.1 200 OK\r\n` 1 byte every 100ms.
  const { baseUrl: slowHeaderBase } = await startTcpServer(t, (sock) => {
    sock.once('data', () => {
      const hdr = Buffer.from('HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 5\r\n\r\nhello');
      let i = 0;
      const iv = setInterval(() => {
        if (sock.destroyed || i >= hdr.length) {
          clearInterval(iv);
          timers.delete(iv);
          return;
        }
        sock.write(hdr.subarray(i, i + 1));
        i += 1;
      }, 100);
      timers.add(iv);
      sock.once('close', () => {
        clearInterval(iv);
        timers.delete(iv);
      });
    });
    sock.on('error', () => { /* expected client abort */ });
  });

  // HTTPS slowloris origin + HTTP forward/CONNECT proxy
  const ca = generateRootCa('HM Slowloris CA');
  const leaf = generateSignedCert({ ca, commonName: 'slowloris.local', dnsNames: ['localhost'], ipv4Addresses: ['127.0.0.1'] });
  const { port: slowHttpsPort } = await startHttpsServer(t, leaf, trickleHandler);

  const { port: proxyPort } = await startHttpServer(
    t,
    (req, res) => {
      const target = new URL(req.url);
      const upstream = http.request({ host: target.hostname, port: target.port, path: target.pathname, method: req.method }, (upRes) => {
        res.writeHead(upRes.statusCode || 200, upRes.headers);
        upRes.pipe(res);
      });
      upstream.on('error', () => {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      req.once('close', () => upstream.destroy());
      upstream.end();
    },
    makeConnectProxyHandler(t, new Set([slowHttpsPort]))
  );

  // Slowloris CONNECT handshake proxy: drips `HTTP/1.1 200` 1 byte every 100ms
  const { port: slowConnectPort } = await startTcpServer(t, (sock) => {
    sock.once('data', () => {
      const resp = Buffer.from('HTTP/1.1 200 Connection Established\r\n\r\n');
      let i = 0;
      const iv = setInterval(() => {
        if (sock.destroyed || i >= resp.length) {
          clearInterval(iv);
          timers.delete(iv);
          return;
        }
        sock.write(resp.subarray(i, i + 1));
        i += 1;
      }, 100);
      timers.add(iv);
      sock.once('close', () => {
        clearInterval(iv);
        timers.delete(iv);
      });
    });
    sock.on('error', () => { /* expected client abort */ });
  });

  const BUDGET_MS = 350;
  const MAX_ELAPSED_MS = 2500;

  const scenarios = [
    { name: 'direct-fetch-body-trickle', url: `${slowHttpBase}/slow`, env: {}, tlsCa: undefined },
    { name: 'direct-node-body-trickle', url: `${slowHttpBase}/slow`, env: { NO_PROXY: '127.0.0.1', HTTP_PROXY: 'http://127.0.0.1:1' }, tlsCa: undefined },
    { name: 'direct-node-gzip-trickle', url: `${slowHttpBase}/slow-gzip`, env: { NO_PROXY: '127.0.0.1', HTTP_PROXY: 'http://127.0.0.1:1' }, tlsCa: undefined },
    { name: 'http-proxy-body-trickle', url: `http://127.0.0.1:${slowHttpPort}/slow`, env: { HTTP_PROXY: `http://127.0.0.1:${proxyPort}` }, tlsCa: undefined },
    { name: 'https-connect-body-trickle', url: `https://127.0.0.1:${slowHttpsPort}/slow`, env: { HTTPS_PROXY: `http://127.0.0.1:${proxyPort}` }, tlsCa: ca.cert },
    { name: 'direct-header-trickle', url: `${slowHeaderBase}/headers`, env: {}, tlsCa: undefined },
    { name: 'connect-handshake-trickle', url: `https://127.0.0.1:${slowHttpsPort}/slow`, env: { HTTPS_PROXY: `http://127.0.0.1:${slowConnectPort}` }, tlsCa: ca.cert },
  ];

  for (const sc of scenarios) {
    const start = Date.now();
    let watchdogFired = false;
    const watchdog = setTimeout(() => {
      watchdogFired = true;
    }, MAX_ELAPSED_MS);
    try {
      await assert.rejects(
        async () => {
          const reqPromise = (async () => {
            const res = await fetchWithNetPolicy(sc.url, {}, { env: sc.env, timeoutMs: BUDGET_MS, tlsCa: sc.tlsCa });
            return await res.text();
          })();
          await Promise.race([
            reqPromise,
            new Promise((_, reject) => {
              const tId = setTimeout(() => reject(new Error('TEST_WATCHDOG_EXPIRED')), MAX_ELAPSED_MS);
              tId.unref?.();
            }),
          ]);
        },
        (err) => {
          assert.ok(err instanceof Error, `${sc.name}: expected Error`);
          assert.notEqual(err.message, 'TEST_WATCHDOG_EXPIRED', `${sc.name}: slowloris hung past independent watchdog`);
          return true;
        },
        `${sc.name}: slowloris must abort within timeout budget`
      );
    } finally {
      clearTimeout(watchdog);
    }
    assert.equal(watchdogFired, false, `${sc.name}: independent watchdog expired`);
    const elapsed = Date.now() - start;
    assert.ok(elapsed >= BUDGET_MS - 50, `${sc.name}: aborted too early (${elapsed}ms < ${BUDGET_MS}ms)`);
    assert.ok(elapsed < MAX_ELAPSED_MS, `${sc.name}: exceeded timeout budget (${elapsed}ms >= ${MAX_ELAPSED_MS}ms)`);
  }

  // High-level caller: fetchJson under slowloris must return null within budget
  const fjStart = Date.now();
  const fjRes = await fetchJson(`${slowHttpBase}/slow`, BUDGET_MS, { env: {} });
  assert.equal(fjRes, null);
  assert.ok(Date.now() - fjStart < MAX_ELAPSED_MS, 'fetchJson must enforce timeout budget under slowloris');
});

// ===========================================================================
// 3. Truncated gzip / deflate / brotli + mid-stream TCP RST without crashes
// ===========================================================================

test('#654 truncated compression and mid-stream TCP RST: rejects cleanly across direct, HTTP proxy, and HTTPS CONNECT without unhandled zlib/socket errors', async (t) => {
  const payload = Buffer.from(JSON.stringify({ version: '2.99.0', data: 'payload-'.repeat(400) }));
  const fullGzip = zlib.gzipSync(payload);
  const truncGzip = fullGzip.subarray(0, Math.max(18, Math.floor(fullGzip.length / 2)));
  const corruptGzip = Buffer.concat([fullGzip.subarray(0, 14), Buffer.from([0xff, 0x00, 0xfe, 0x01, 0xaa, 0xbb, 0xcc, 0xdd])]);
  const fullDeflate = zlib.deflateSync(payload);
  const truncDeflate = fullDeflate.subarray(0, Math.max(12, Math.floor(fullDeflate.length / 2)));
  const fullBrotli = zlib.brotliCompressSync(payload);
  const truncBrotli = fullBrotli.subarray(0, Math.max(12, Math.floor(fullBrotli.length / 2)));

  // Raw TCP fault server for exact HTTP framing + TCP RST control
  const { port: rawFaultPort } = await startTcpServer(t, (sock) => {
    sock.on('error', () => { /* expected during forced RST */ });
    sock.once('data', (buf) => {
      const reqLine = buf.toString('utf8').split('\r\n')[0] || '';
      const urlPath = (reqLine.split(' ')[1] || '/').replace(/^https?:\/\/[^/]+/, '');

      if (urlPath === '/trunc-gzip-fin') {
        sock.end(Buffer.concat([
          Buffer.from('HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n'),
          truncGzip,
        ]));
        return;
      }
      if (urlPath === '/corrupt-gzip') {
        sock.end(Buffer.concat([
          Buffer.from(`HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: ${corruptGzip.length}\r\nConnection: close\r\n\r\n`),
          corruptGzip,
        ]));
        return;
      }
      if (urlPath === '/trunc-deflate-fin') {
        sock.end(Buffer.concat([
          Buffer.from('HTTP/1.1 200 OK\r\nContent-Encoding: deflate\r\nConnection: close\r\n\r\n'),
          truncDeflate,
        ]));
        return;
      }
      if (urlPath === '/trunc-br-fin') {
        sock.end(Buffer.concat([
          Buffer.from('HTTP/1.1 200 OK\r\nContent-Encoding: br\r\nConnection: close\r\n\r\n'),
          truncBrotli,
        ]));
        return;
      }
      if (urlPath === '/gzip-rst-midstream') {
        sock.write(Buffer.concat([
          Buffer.from(`HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: ${fullGzip.length}\r\nConnection: close\r\n\r\n`),
          truncGzip,
        ]));
        setTimeout(() => resetSocket(sock), 20);
        return;
      }
      if (urlPath === '/gzip-rst-immediate') {
        sock.write(Buffer.concat([
          Buffer.from(`HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: ${fullGzip.length}\r\nConnection: close\r\n\r\n`),
          truncGzip,
        ]));
        resetSocket(sock);
        return;
      }
      if (urlPath === '/chunked-rst') {
        sock.write('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Type: application/json\r\n\r\n10\r\n{"version":"1.0.\r\n');
        setTimeout(() => resetSocket(sock), 20);
        return;
      }
      sock.end('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n');
    });
  });

  // HTTPS origin serving truncated gzip + mid-stream TCP RST inside TLS
  const ca = generateRootCa('HM RST Test CA');
  const leaf = generateSignedCert({ ca, commonName: 'rst.local', dnsNames: ['localhost'], ipv4Addresses: ['127.0.0.1'] });
  const { port: tlsFaultPort } = await startHttpsServer(t, leaf, (req, res) => {
    if (req.url === '/trunc-gzip-fin') {
      res.writeHead(200, { 'Content-Encoding': 'gzip', 'Content-Type': 'application/json', Connection: 'close' });
      res.end(truncGzip);
      return;
    }
    if (req.url === '/tls-gzip-rst') {
      res.writeHead(200, { 'Content-Encoding': 'gzip', 'Content-Length': String(fullGzip.length), Connection: 'close' });
      res.write(truncGzip);
      setTimeout(() => resetSocket(req.socket), 20);
      return;
    }
    if (req.url === '/tls-hold-open') {
      res.writeHead(200, { 'Content-Encoding': 'gzip', 'Content-Length': String(fullGzip.length), Connection: 'close' });
      res.write(truncGzip);
      // Intentionally hold the origin socket open so only the proxy can issue the mid-stream RST.
      return;
    }
    res.writeHead(200, { 'Content-Encoding': 'gzip', 'Content-Length': String(fullGzip.length), Connection: 'close' });
    res.write(truncGzip);
    setTimeout(() => res.end(fullGzip.subarray(truncGzip.length)), 10);
  });

  // HTTP forward + CONNECT proxy (plus a proxy that drops the tunnel mid-body with TCP RST)
  const { port: proxyPort } = await startHttpServer(
    t,
    (req, _res) => {
      const target = new URL(req.url);
      const upstream = net.connect(Number(target.port), target.hostname, () => {
        upstream.write(`${req.method} ${target.pathname} HTTP/1.1\r\nHost: ${target.host}\r\nConnection: close\r\n\r\n`);
      });
      upstream.pipe(req.socket);
      upstream.on('error', () => { try { req.socket.destroy(); } catch { /* ignore */ } });
      req.socket.on('error', () => { try { upstream.destroy(); } catch { /* ignore */ } });
    },
    makeConnectProxyHandler(t, new Set([tlsFaultPort]))
  );

  let proxyIssuedReset = false;
  let proxyTunnelSockets = null;
  const { port: rstProxyPort } = await startHttpServer(
    t,
    (_req, res) => { res.writeHead(502); res.end(); },
    makeConnectProxyHandler(t, new Set([tlsFaultPort]), {
      onTunnel: (clientSock, upstreamSock) => {
        proxyTunnelSockets = { clientSock, upstreamSock };
        upstreamSock.pipe(clientSock);
        clientSock.pipe(upstreamSock);
      },
    })
  );

  const nodeDirectEnv = { NO_PROXY: '127.0.0.1', HTTP_PROXY: 'http://127.0.0.1:1' };
  const httpProxyEnv = { HTTP_PROXY: `http://127.0.0.1:${proxyPort}` };
  const connectProxyEnv = { HTTPS_PROXY: `http://127.0.0.1:${proxyPort}` };

  // Node HTTP direct & HTTP proxy: truncated gzip/deflate/br, corrupt gzip, mid-stream RST, paused RST, chunked RST
  const mustRejectCases = [
    ['node-direct trunc-gzip-fin', `http://127.0.0.1:${rawFaultPort}/trunc-gzip-fin`, nodeDirectEnv, undefined, 0],
    ['node-direct corrupt-gzip', `http://127.0.0.1:${rawFaultPort}/corrupt-gzip`, nodeDirectEnv, undefined, 0],
    ['node-direct trunc-deflate-fin', `http://127.0.0.1:${rawFaultPort}/trunc-deflate-fin`, nodeDirectEnv, undefined, 0],
    ['node-direct trunc-br-fin', `http://127.0.0.1:${rawFaultPort}/trunc-br-fin`, nodeDirectEnv, undefined, 0],
    ['node-direct gzip-rst-midstream', `http://127.0.0.1:${rawFaultPort}/gzip-rst-midstream`, nodeDirectEnv, undefined, 0],
    ['node-direct gzip-rst-paused', `http://127.0.0.1:${rawFaultPort}/gzip-rst-immediate`, nodeDirectEnv, undefined, 60],
    ['node-direct chunked-rst', `http://127.0.0.1:${rawFaultPort}/chunked-rst`, nodeDirectEnv, undefined, 0],
    ['direct-fetch corrupt-gzip', `http://127.0.0.1:${rawFaultPort}/corrupt-gzip`, {}, undefined, 0],
    ['direct-fetch gzip-rst-midstream', `http://127.0.0.1:${rawFaultPort}/gzip-rst-midstream`, {}, undefined, 0],
    ['direct-fetch chunked-rst', `http://127.0.0.1:${rawFaultPort}/chunked-rst`, {}, undefined, 0],
    ['http-proxy trunc-gzip-fin', `http://127.0.0.1:${rawFaultPort}/trunc-gzip-fin`, httpProxyEnv, undefined, 0],
    ['http-proxy gzip-rst-midstream', `http://127.0.0.1:${rawFaultPort}/gzip-rst-midstream`, httpProxyEnv, undefined, 0],
    ['https-connect trunc-gzip-fin', `https://127.0.0.1:${tlsFaultPort}/trunc-gzip-fin`, connectProxyEnv, ca.cert, 0],
    ['https-connect origin-tls-rst', `https://127.0.0.1:${tlsFaultPort}/tls-gzip-rst`, connectProxyEnv, ca.cert, 0],
  ];

  const assertNotTimeoutError = (err, label) => {
    assert.ok(err instanceof Error, `${label}: expected Error`);
    assert.notEqual(err.name, 'TimeoutError', `${label}: failed by timeout instead of transport/decoder fault`);
    assert.notEqual(err.code, 'ETIMEDOUT', `${label}: failed by ETIMEDOUT instead of transport/decoder fault`);
    assert.doesNotMatch(err.message, /timed out/i, `${label}: failed by timeout instead of transport/decoder fault`);
    return true;
  };

  for (const [label, url, env, tlsCa, delayBeforeReadMs] of mustRejectCases) {
    await assert.rejects(
      async () => {
        const res = await fetchWithNetPolicy(url, {}, { env, timeoutMs: 3000, tlsCa });
        if (delayBeforeReadMs > 0) await new Promise((r) => setTimeout(r, delayBeforeReadMs));
        await res.text();
      },
      (err) => assertNotTimeoutError(err, label),
      `${label}: expected truncated/reset stream to reject cleanly`
    );
  }

  // Proxy-only CONNECT tunnel RST: origin holds body open; proxy resets tunnel right after client receives headers
  await assert.rejects(
    async () => {
      const res = await fetchWithNetPolicy(
        `https://127.0.0.1:${tlsFaultPort}/tls-hold-open`,
        {},
        { env: { HTTPS_PROXY: `http://127.0.0.1:${rstProxyPort}` }, timeoutMs: 3000, tlsCa: ca.cert }
      );
      assert.equal(res.status, 200);
      assert.ok(proxyTunnelSockets, 'expected proxy CONNECT tunnel to be active');
      const textPromise = res.text();
      setTimeout(() => {
        proxyIssuedReset = true;
        resetSocket(proxyTunnelSockets.clientSock);
        resetSocket(proxyTunnelSockets.upstreamSock);
      }, 25);
      await textPromise;
    },
    (err) => assertNotTimeoutError(err, 'https-connect proxy-tunnel-rst'),
    'https-connect proxy-tunnel-rst: expected proxy tunnel reset to reject cleanly'
  );
  assert.equal(proxyIssuedReset, true, 'proxy must be the sole issuer of the tunnel reset');

  // High-level caller: fetchJson against truncated gzip / RST returns null cleanly without crashing
  assert.equal(await fetchJson(`http://127.0.0.1:${rawFaultPort}/trunc-gzip-fin`, 3000, { env: nodeDirectEnv }), null);
  assert.equal(await fetchJson(`http://127.0.0.1:${rawFaultPort}/gzip-rst-midstream`, 3000, { env: nodeDirectEnv }), null);

  // Subprocess isolation check: run truncated gzip + TCP RST in a fresh Node process and verify exit 0 (no uncaught stream crash)
  const childScript = `
    import { fetchWithNetPolicy } from ${JSON.stringify(NET_MODULE_URL)};
    const port = process.env.HM_TEST_FAULT_PORT;
    const env = { NO_PROXY: '127.0.0.1', HTTP_PROXY: 'http://127.0.0.1:1' };
    for (const p of ['/trunc-gzip-fin', '/corrupt-gzip', '/gzip-rst-midstream', '/gzip-rst-immediate', '/chunked-rst']) {
      let failed = false;
      try {
        const res = await fetchWithNetPolicy('http://127.0.0.1:' + port + p, {}, { env, timeoutMs: 3000 });
        await res.text();
      } catch {
        failed = true;
      }
      if (!failed) throw new Error('Expected failure for ' + p);
    }
    console.log('CHILD_OK');
  `;
  const { stdout } = await execFileP(process.execPath, ['--input-type=module', '-e', childScript], {
    env: { ...process.env, HM_TEST_FAULT_PORT: String(rawFaultPort) },
    timeout: 15_000,
    windowsHide: true,
  });
  assert.equal(stdout.trim(), 'CHILD_OK');
  assert.deepEqual(unhandledErrors, []);
});

// ===========================================================================
// 4. Clock-skew resilience across TTL caches and auto-backup
// ===========================================================================

test('#654 clock skew: backward and forward clock jumps invalidate future-dated/expired TTL caches and heal cleanly', async (t) => {
  const tmpDir = makeTempDir(t, 'hm-654-clock-');
  const cacheDir = path.join(tmpDir, 'cache');
  const regCacheDir = path.join(tmpDir, 'reg-cache');
  const ltsCacheDir = path.join(tmpDir, 'lts-cache');
  for (const d of [cacheDir, regCacheDir, ltsCacheDir]) fs.mkdirSync(d, { recursive: true });

  const T0 = Date.UTC(2026, 6, 15, 12, 0, 0);
  const FUTURE = T0 + 365 * 24 * 60 * 60 * 1000; // +1 year
  const PAST = T0 - 2 * 60 * 60 * 1000;          // -2 hours
  const AFTER_TTL = T0 + 24 * 60 * 60 * 1000;    // +24 hours
  let fakeNow = T0;
  t.mock.method(Date, 'now', () => fakeNow);

  // 4a. Version cache + GitHub stars + Release notes (src/versions.js)
  let versionFetchCount = 0;
  let starsFetchCount = 0;
  let notesFetchCount = 0;
  let liveVer = '2.0.0';
  let liveStars = 100;
  let liveNotesTag = 'v2.0.0';

  const mockVersionsFetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === 'registry.npmjs.org') {
      versionFetchCount += 1;
      return new Response(JSON.stringify({ version: liveVer }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.hostname === 'api.github.com' && parsed.pathname.endsWith('/releases/latest')) {
      notesFetchCount += 1;
      return new Response(
        JSON.stringify({ tag_name: liveNotesTag, published_at: '2026-07-15T00:00:00Z', body: `Release ${liveNotesTag}` }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    if (parsed.hostname === 'api.github.com' && parsed.pathname.startsWith('/repos/')) {
      starsFetchCount += 1;
      return new Response(JSON.stringify({ stargazers_count: liveStars }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  };

  const harness = {
    id: 'skew-tool',
    name: 'Skew Tool',
    installed: true,
    installedVersion: '1.0.0',
    githubRepo: 'example/skew-tool',
    latestSource: { type: 'npm', pkg: 'skew-tool' },
  };

  // Seed cache while system clock is +1 year in the future
  fakeNow = FUTURE;
  await checkLatestVersions([harness], { cacheDir, env: {}, fetchFn: mockVersionsFetch });
  await fetchReleaseNotes(harness, { cacheDir, env: {}, fetchFn: mockVersionsFetch });
  assert.equal(versionFetchCount, 1);
  assert.equal(starsFetchCount, 1);
  assert.equal(notesFetchCount, 1);

  // Sanity check: while clock stays within TTL at FUTURE + 1 min, cache hits (no refetch)
  fakeNow = FUTURE + 60_000;
  await checkLatestVersions([harness], { cacheDir, env: {}, fetchFn: mockVersionsFetch });
  await fetchReleaseNotes(harness, { cacheDir, env: {}, fetchFn: mockVersionsFetch });
  assert.equal(versionFetchCount, 1, 'should serve cached version within normal TTL');
  assert.equal(starsFetchCount, 1, 'should serve cached stars within normal TTL');
  assert.equal(notesFetchCount, 1, 'should serve cached notes within normal TTL');

  // Backward clock jump (NTP snaps clock back from FUTURE to T0):
  // Future-dated cache entries MUST NOT stay immortal — they must re-fetch and heal timestamps!
  fakeNow = T0;
  liveVer = '2.1.0';
  liveStars = 250;
  liveNotesTag = 'v2.1.0';
  const afterBackward = await checkLatestVersions([harness], { cacheDir, env: {}, fetchFn: mockVersionsFetch });
  const notesAfterBackward = await fetchReleaseNotes(harness, { cacheDir, env: {}, fetchFn: mockVersionsFetch });
  assert.equal(versionFetchCount, 2, 'backward clock jump must invalidate future-dated version cache');
  assert.equal(starsFetchCount, 2, 'backward clock jump must invalidate future-dated stars cache');
  assert.equal(notesFetchCount, 2, 'backward clock jump must invalidate future-dated notes cache');
  assert.equal(afterBackward[0].latestVersion, '2.1.0');
  assert.equal(afterBackward[0].stars, 250);
  assert.equal(notesAfterBackward.version, 'v2.1.0');

  // After healing to T0, T0 + 60s should hit cache again
  fakeNow = T0 + 60_000;
  await checkLatestVersions([harness], { cacheDir, env: {}, fetchFn: mockVersionsFetch });
  assert.equal(versionFetchCount, 2, 'healed cache must serve within TTL');

  // Forward clock jump (+24h past TTL) must expire cache and re-fetch
  fakeNow = AFTER_TTL;
  liveVer = '2.2.0';
  const afterForward = await checkLatestVersions([harness], { cacheDir, env: {}, fetchFn: mockVersionsFetch });
  assert.equal(versionFetchCount, 3, 'forward clock jump past TTL must refresh version cache');
  assert.equal(afterForward[0].latestVersion, '2.2.0');

  // 4b. Discover remote registry cache (src/registry.js)
  clearInMemoryRegistryCache(regCacheDir);
  let regFetchCount = 0;
  const regUrl = 'https://example.invalid/skew-registry.json';
  const makeValidRegistry = (updatedAt) => ({
    schemaVersion: 1,
    updatedAt,
    harnesses: [],
    apps: [],
    utilities: [],
    mcps: [],
    skills: [],
    lsps: [],
  });
  const mockRegFetch = async () => {
    regFetchCount += 1;
    return new Response(JSON.stringify(makeValidRegistry(`2026-07-${String(10 + regFetchCount).padStart(2, '0')}`)), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  fakeNow = FUTURE;
  const r1 = await refreshRemoteRegistry({ registryUrl: regUrl, cacheDir: regCacheDir, env: {}, fetchFn: mockRegFetch });
  assert.equal(r1.ok, true);
  assert.equal(regFetchCount, 1);

  // Backward jump: getRegistryStatus cacheAgeMs stays >= 0 and refreshRemoteRegistry invalidates future-dated cache
  fakeNow = T0;
  const statusBeforeHeal = getRegistryStatus({ registryUrl: regUrl, cacheDir: regCacheDir });
  assert.ok(statusBeforeHeal.cacheAgeMs !== null && statusBeforeHeal.cacheAgeMs >= 0, 'cacheAgeMs must never be negative');
  const r2 = await refreshRemoteRegistry({ registryUrl: regUrl, cacheDir: regCacheDir, env: {}, fetchFn: mockRegFetch });
  assert.equal(r2.ok, true);
  assert.equal(r2.cached, false, 'backward clock jump must invalidate future-dated registry cache');
  assert.equal(regFetchCount, 2);

  // Forward jump past 6h TTL expires registry cache
  fakeNow = AFTER_TTL;
  const r3 = await refreshRemoteRegistry({ registryUrl: regUrl, cacheDir: regCacheDir, env: {}, fetchFn: mockRegFetch });
  assert.equal(r3.ok, true);
  assert.equal(r3.cached, false);
  assert.equal(regFetchCount, 3);

  // 4c. Self-update cache (src/self-update.js)
  const selfUpdateCache = path.join(cacheDir, 'self-update-skew.json');
  let selfUpdateFetchCount = 0;
  let selfUpdateTag = 'v9.0.1';
  const mockSelfUpdateFetch = async () => {
    selfUpdateFetchCount += 1;
    return new Response(
      JSON.stringify({ tag_name: selfUpdateTag, html_url: 'https://github.com/littledog-inds/harness-mgr/releases/tag/v9.0.1', published_at: '2026-07-15T00:00:00Z' }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  };
  fakeNow = FUTURE;
  const su1 = await checkSelfUpdate({ cacheFile: selfUpdateCache, env: {}, fetchFn: mockSelfUpdateFetch });
  assert.equal(su1.latestVersion, '9.0.1');
  assert.equal(selfUpdateFetchCount, 1);

  // Backward clock jump must invalidate future-dated self-update cache
  fakeNow = T0;
  selfUpdateTag = 'v9.0.2';
  const su2 = await checkSelfUpdate({ cacheFile: selfUpdateCache, env: {}, fetchFn: mockSelfUpdateFetch });
  assert.equal(su2.cached, false);
  assert.equal(su2.latestVersion, '9.0.2');
  assert.equal(selfUpdateFetchCount, 2);

  // Forward clock jump past 10m TTL must invalidate self-update cache
  fakeNow = T0 + 20 * 60 * 1000;
  selfUpdateTag = 'v9.0.3';
  const su3 = await checkSelfUpdate({ cacheFile: selfUpdateCache, env: {}, fetchFn: mockSelfUpdateFetch });
  assert.equal(su3.cached, false);
  assert.equal(su3.latestVersion, '9.0.3');
  assert.equal(selfUpdateFetchCount, 3);

  // 4d. Node LTS cache (src/node-runtime.js)
  let ltsFetchCount = 0;
  let ltsVersion = 'v22.14.0';
  const mockLtsFetch = async () => {
    ltsFetchCount += 1;
    return new Response(JSON.stringify([{ version: ltsVersion, lts: 'Jod', date: '2026-07-01' }]), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const lts1 = await getNodeLtsInfo({ cacheDir: ltsCacheDir, now: FUTURE, env: {}, fetchFn: mockLtsFetch });
  assert.equal(lts1.status, 'fresh');
  assert.equal(ltsFetchCount, 1);

  // Backward jump invalidates future-dated Node LTS cache
  ltsVersion = 'v22.15.0';
  const lts2 = await getNodeLtsInfo({ cacheDir: ltsCacheDir, now: T0, env: {}, fetchFn: mockLtsFetch });
  assert.equal(lts2.status, 'fresh');
  assert.equal(lts2.activeLts?.version, '22.15.0');
  assert.equal(ltsFetchCount, 2);

  // 4e. Error-journal status refresh TTL (src/error-upload.js)
  let ghCalls = 0;
  const mockRunGh = () => {
    ghCalls += 1;
    return {
      ok: true,
      stdout: JSON.stringify({ state: 'CLOSED', stateReason: 'COMPLETED', labels: [], milestone: null, url: 'https://github.com/example/repo/issues/42' }),
    };
  };
  const errRefresh = await refreshErrorStatuses(
    [
      {
        fingerprint: 'fp-future',
        issueNumber: 42,
        lastCheckedAt: new Date(FUTURE).toISOString(),
        issueState: 'OPEN',
      },
      {
        fingerprint: 'fp-corrupt',
        issueNumber: 43,
        lastCheckedAt: 'not-a-timestamp',
        issueState: 'OPEN',
      },
    ],
    { now: PAST, persist: false, env: {}, runGh: mockRunGh }
  );
  assert.equal(errRefresh.checked, 2, 'backward clock jump and corrupt timestamps must be treated as due for refresh');
  assert.equal(ghCalls, 2);

  // 4f. Brew utility cache (src/utility-version-helpers.js)
  const brewCacheDir = path.join(tmpDir, 'brew-cache');
  fs.mkdirSync(brewCacheDir, { recursive: true });
  writeVersionCache({ 'brew:jq': { version: '1.7.0', ts: FUTURE } }, { cacheDir: brewCacheDir });
  const brewUtil = { id: 'jq', name: 'jq', installed: true, source: 'brew', activePath: '/opt/homebrew/bin/jq', osPackageManager: 'brew', osPackageName: 'jq' };
  let brewSubprocessCalls = 0;
  const brewDeps = { resolveBrewKeg: () => ({ prefix: '/opt/homebrew', formula: 'jq' }) };
  const mockBrewCapture = async () => {
    brewSubprocessCalls += 1;
    return { ok: true, code: 0, stdout: JSON.stringify({ formulae: [{ name: 'jq', current_version: '1.7.1' }] }) };
  };
  fakeNow = FUTURE + 60_000;
  const brewHit = await fetchBrewOutdatedForUtilities([brewUtil], { platform: 'darwin', cacheDir: brewCacheDir, env: {}, captureSubprocess: mockBrewCapture }, brewDeps);
  assert.equal(brewSubprocessCalls, 0, 'normal TTL should serve cached brew version');
  assert.equal(brewHit.cachedByFormula.get('jq'), '1.7.0');

  fakeNow = T0;
  const brewState = await fetchBrewOutdatedForUtilities([brewUtil], { platform: 'darwin', cacheDir: brewCacheDir, env: {}, captureSubprocess: mockBrewCapture }, brewDeps);
  assert.equal(brewSubprocessCalls, 1, 'backward clock jump must invalidate future-dated brew cache');
  assert.equal(brewState.cachedByFormula.has('jq'), false);
});

test('#654 clock skew: auto-backup cooldown recovers cleanly on backward and forward clock jumps', async (t) => {
  const tmpDir = makeTempDir(t, 'hm-654-autobackup-');
  const homeDir = path.join(tmpDir, 'home');
  const configDir = path.join(tmpDir, 'config');
  fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });

  const watchedFile = path.join(homeDir, '.claude', 'settings.json');
  writeFileAtomic(watchedFile, JSON.stringify({ model: 'v1' }, null, 2), { mode: 0o600 });
  saveConfig({ autoBackupEnabled: true, autoBackupIntervalHours: 12 }, { configDir });

  const T0 = Date.UTC(2026, 6, 15, 12, 0, 0);
  const FUTURE = T0 + 30 * 24 * 60 * 60 * 1000; // +30 days
  const opts = { homeDir, configDir, env: { HOME: homeDir, USERPROFILE: homeDir, HM_CONFIG_DIR: configDir } };

  // Snapshot 1 taken when system clock was skewed +30 days into the future
  const r1 = await runAutoBackup({ ...opts, nowMs: FUTURE });
  assert.equal(r1.status, 'created');
  assert.ok(r1.snapshotId);

  // Immediately within cooldown at FUTURE + 5 min -> cooldown
  const rCooldown = await runAutoBackup({ ...opts, nowMs: FUTURE + 5 * 60_000 });
  assert.equal(rCooldown.status, 'cooldown');

  // Clock jumps BACKWARD to T0 while files are unchanged -> must NOT be stuck in cooldown, returns unchanged cleanly
  const rBackUnchanged = await runAutoBackup({ ...opts, nowMs: T0 });
  assert.equal(rBackUnchanged.status, 'unchanged');

  // Now mutate a watched file at T0 (still before FUTURE!) -> MUST create a new snapshot and reset cooldown to T0
  writeFileAtomic(watchedFile, JSON.stringify({ model: 'v2-after-clock-fix' }, null, 2), { mode: 0o600 });
  const rBackChanged = await runAutoBackup({ ...opts, nowMs: T0 + 1000 });
  assert.equal(rBackChanged.status, 'created', 'backward clock jump must not suppress backup of modified files');
  assert.notEqual(rBackChanged.snapshotId, r1.snapshotId);

  // Subsequent run at T0 + 5 min is now properly in cooldown relative to healed timestamp
  const rHealedCooldown = await runAutoBackup({ ...opts, nowMs: T0 + 5 * 60_000 });
  assert.equal(rHealedCooldown.status, 'cooldown');

  // Clock jumps FORWARD past 12h interval with another edit -> creates new snapshot cleanly
  writeFileAtomic(watchedFile, JSON.stringify({ model: 'v3-after-forward-jump' }, null, 2), { mode: 0o600 });
  const rForward = await runAutoBackup({ ...opts, nowMs: T0 + 48 * 60 * 60 * 1000 });
  assert.equal(rForward.status, 'created');
});

// ===========================================================================
// 5. Custom CA (NODE_EXTRA_CA_CERTS + tlsCa) & invalid TLS under proxy CONNECT
// ===========================================================================

test('#654 TLS under proxy CONNECT: NODE_EXTRA_CA_CERTS trusts custom CA (HTTP and HTTPS proxies) and rejects expired, future, self-signed, wrong-CA, and wrong-host certs', async (t) => {
  const tmpDir = makeTempDir(t, 'hm-654-tls-');
  const trustedCa = generateRootCa('HM QA Trusted Custom CA');
  const untrustedCa = generateRootCa('HM QA Untrusted Rogue CA');

  const now = Date.now();
  const validOriginCert = generateSignedCert({
    ca: trustedCa,
    commonName: 'origin.local',
    dnsNames: ['localhost'],
    ipv4Addresses: ['127.0.0.1'],
    notBeforeMs: now - 60_000,
    notAfterMs: now + 86_400_000,
  });
  const expiredOriginCert = generateSignedCert({
    ca: trustedCa,
    commonName: 'expired.local',
    dnsNames: ['localhost'],
    ipv4Addresses: ['127.0.0.1'],
    notBeforeMs: now - 48 * 3_600_000,
    notAfterMs: now - 24 * 3_600_000,
  });
  const futureOriginCert = generateSignedCert({
    ca: trustedCa,
    commonName: 'future.local',
    dnsNames: ['localhost'],
    ipv4Addresses: ['127.0.0.1'],
    notBeforeMs: now + 24 * 3_600_000,
    notAfterMs: now + 48 * 3_600_000,
  });
  const wrongHostOriginCert = generateSignedCert({
    ca: trustedCa,
    commonName: 'other.invalid',
    dnsNames: ['other.invalid'],
    ipv4Addresses: [],
    notBeforeMs: now - 60_000,
    notAfterMs: now + 86_400_000,
  });
  const selfSignedOriginCert = generateSignedCert({
    ca: null,
    commonName: 'selfsigned.local',
    dnsNames: ['localhost'],
    ipv4Addresses: ['127.0.0.1'],
  });
  const rogueCaOriginCert = generateSignedCert({
    ca: untrustedCa,
    commonName: 'rogue.local',
    dnsNames: ['localhost'],
    ipv4Addresses: ['127.0.0.1'],
  });
  const validHttpsProxyCert = generateSignedCert({
    ca: trustedCa,
    commonName: 'proxy.local',
    dnsNames: ['localhost'],
    ipv4Addresses: ['127.0.0.1'],
  });
  const expiredHttpsProxyCert = generateSignedCert({
    ca: trustedCa,
    commonName: 'expired-proxy.local',
    dnsNames: ['localhost'],
    ipv4Addresses: ['127.0.0.1'],
    notBeforeMs: now - 48 * 3_600_000,
    notAfterMs: now - 24 * 3_600_000,
  });

  const okJsonHandler = (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, tls: 'verified' }));
  };
  let untrustedOriginRequests = 0;
  const untrustedOriginHandler = (_req, res) => {
    untrustedOriginRequests += 1;
    okJsonHandler(_req, res);
  };

  const validOrigin = await startHttpsServer(t, validOriginCert, okJsonHandler);
  const expiredOrigin = await startHttpsServer(t, expiredOriginCert, untrustedOriginHandler);
  const futureOrigin = await startHttpsServer(t, futureOriginCert, untrustedOriginHandler);
  const wrongHostOrigin = await startHttpsServer(t, wrongHostOriginCert, untrustedOriginHandler);
  const selfSignedOrigin = await startHttpsServer(t, selfSignedOriginCert, untrustedOriginHandler);
  const rogueCaOrigin = await startHttpsServer(t, rogueCaOriginCert, untrustedOriginHandler);

  const allowedOriginPorts = new Set([
    validOrigin.port,
    expiredOrigin.port,
    futureOrigin.port,
    wrongHostOrigin.port,
    selfSignedOrigin.port,
    rogueCaOrigin.port,
  ]);

  const httpProxy = await startHttpServer(
    t,
    (_req, res) => { res.writeHead(405); res.end(); },
    makeConnectProxyHandler(t, allowedOriginPorts)
  );
  const httpsProxy = await startHttpsServer(
    t,
    validHttpsProxyCert,
    (_req, res) => { res.writeHead(405); res.end(); },
    makeConnectProxyHandler(t, allowedOriginPorts)
  );
  const expiredHttpsProxy = await startHttpsServer(
    t,
    expiredHttpsProxyCert,
    (_req, res) => { res.writeHead(405); res.end(); },
    makeConnectProxyHandler(t, allowedOriginPorts)
  );

  // 5a. In-process tlsCa verification under HTTP proxy CONNECT + credential redaction on TLS errors
  const authedProxy = `http://proxy-user:proxy-secret-token@127.0.0.1:${httpProxy.port}`;
  const inProcOk = await fetchWithNetPolicy(
    `https://127.0.0.1:${validOrigin.port}/ok`,
    {},
    { env: { HTTPS_PROXY: authedProxy }, timeoutMs: 4000, tlsCa: trustedCa.cert }
  );
  assert.equal(inProcOk.status, 200);
  assert.deepEqual(await inProcOk.json(), { ok: true, tls: 'verified' });

  // Expired cert rejected even with trusted tlsCa, and proxy credentials are never leaked in error text
  await assert.rejects(
    () =>
      fetchWithNetPolicy(
        `https://127.0.0.1:${expiredOrigin.port}/expired`,
        {},
        { env: { HTTPS_PROXY: authedProxy }, timeoutMs: 4000, tlsCa: trustedCa.cert }
      ),
    (err) => {
      const msg = `${err?.code || ''} ${err?.message || ''}`;
      assert.match(msg, /CERT_HAS_EXPIRED|expired/i);
      assert.ok(!msg.includes('proxy-secret-token'), 'proxy password must never leak in TLS errors');
      return true;
    }
  );

  // Not-yet-valid cert rejected even with trusted tlsCa
  await assert.rejects(
    () =>
      fetchWithNetPolicy(
        `https://127.0.0.1:${futureOrigin.port}/future`,
        {},
        { env: { HTTPS_PROXY: `http://127.0.0.1:${httpProxy.port}` }, timeoutMs: 4000, tlsCa: trustedCa.cert }
      ),
    (err) => /CERT_NOT_YET_VALID|not yet valid/i.test(`${err?.code || ''} ${err?.message || ''}`)
  );

  // Self-signed cert rejected when not in trust store
  await assert.rejects(
    () =>
      fetchWithNetPolicy(
        `https://127.0.0.1:${selfSignedOrigin.port}/self-signed`,
        {},
        { env: { HTTPS_PROXY: `http://127.0.0.1:${httpProxy.port}` }, timeoutMs: 4000, tlsCa: trustedCa.cert }
      ),
    (err) => /SELF_SIGNED|self-signed|unable to verify/i.test(`${err?.code || ''} ${err?.message || ''}`)
  );

  // 5b. Real NODE_EXTRA_CA_CERTS subprocess test (NO `tlsCa` option passed to fetchWithNetPolicy!)
  const caPemPath = path.join(tmpDir, 'custom-ca.pem');
  writeFileAtomic(caPemPath, trustedCa.cert, { mode: 0o600 });

  const childProbeScript = `
    import { fetchWithNetPolicy } from ${JSON.stringify(NET_MODULE_URL)};
    const cfg = JSON.parse(process.env.HM_TLS_MATRIX);
    const results = {};
    for (const c of cfg.cases) {
      try {
        const res = await fetchWithNetPolicy(c.url, {}, { env: c.env, timeoutMs: 5000 });
        const body = await res.json();
        results[c.name] = { ok: true, status: res.status, body };
      } catch (err) {
        results[c.name] = { ok: false, code: err?.code || null, message: err?.message || String(err) };
      }
    }
    console.log(JSON.stringify(results));
  `;

  const matrix = {
    cases: [
      {
        name: 'valid-via-http-connect',
        url: `https://127.0.0.1:${validOrigin.port}/ok`,
        env: { HTTPS_PROXY: `http://127.0.0.1:${httpProxy.port}` },
      },
      {
        name: 'valid-via-https-connect',
        url: `https://127.0.0.1:${validOrigin.port}/ok`,
        env: { HTTPS_PROXY: `https://127.0.0.1:${httpsProxy.port}` },
      },
      {
        name: 'valid-direct',
        url: `https://127.0.0.1:${validOrigin.port}/ok`,
        env: {},
      },
      {
        name: 'expired-via-connect',
        url: `https://127.0.0.1:${expiredOrigin.port}/expired`,
        env: { HTTPS_PROXY: `http://127.0.0.1:${httpProxy.port}` },
      },
      {
        name: 'future-via-connect',
        url: `https://127.0.0.1:${futureOrigin.port}/future`,
        env: { HTTPS_PROXY: `http://127.0.0.1:${httpProxy.port}` },
      },
      {
        name: 'self-signed-via-connect',
        url: `https://127.0.0.1:${selfSignedOrigin.port}/self-signed`,
        env: { HTTPS_PROXY: `http://127.0.0.1:${httpProxy.port}` },
      },
      {
        name: 'rogue-ca-via-connect',
        url: `https://127.0.0.1:${rogueCaOrigin.port}/rogue`,
        env: { HTTPS_PROXY: `http://127.0.0.1:${httpProxy.port}` },
      },
      {
        name: 'wrong-host-via-connect',
        url: `https://127.0.0.1:${wrongHostOrigin.port}/wrong-host`,
        env: { HTTPS_PROXY: `http://127.0.0.1:${httpProxy.port}` },
      },
      {
        name: 'expired-https-proxy',
        url: `https://127.0.0.1:${validOrigin.port}/ok`,
        env: { HTTPS_PROXY: `https://127.0.0.1:${expiredHttpsProxy.port}` },
      },
    ],
  };

  const { stdout } = await execFileP(process.execPath, ['--input-type=module', '-e', childProbeScript], {
    env: {
      ...process.env,
      NODE_EXTRA_CA_CERTS: caPemPath,
      HM_TLS_MATRIX: JSON.stringify(matrix),
    },
    timeout: 20_000,
    windowsHide: true,
  });
  const results = JSON.parse(stdout.trim());

  assert.equal(results['valid-via-http-connect'].ok, true, `NODE_EXTRA_CA_CERTS must trust custom CA via HTTP proxy CONNECT: ${JSON.stringify(results['valid-via-http-connect'])}`);
  assert.equal(results['valid-via-https-connect'].ok, true, `NODE_EXTRA_CA_CERTS must trust custom CA via HTTPS proxy CONNECT: ${JSON.stringify(results['valid-via-https-connect'])}`);
  assert.equal(results['valid-direct'].ok, true, `NODE_EXTRA_CA_CERTS must trust custom CA on direct HTTPS: ${JSON.stringify(results['valid-direct'])}`);

  assert.equal(results['expired-via-connect'].ok, false);
  assert.match(`${results['expired-via-connect'].code} ${results['expired-via-connect'].message}`, /CERT_HAS_EXPIRED|expired/i);

  assert.equal(results['future-via-connect'].ok, false);
  assert.match(`${results['future-via-connect'].code} ${results['future-via-connect'].message}`, /CERT_NOT_YET_VALID|not yet valid/i);

  assert.equal(results['self-signed-via-connect'].ok, false);
  assert.match(`${results['self-signed-via-connect'].code} ${results['self-signed-via-connect'].message}`, /SELF_SIGNED|self-signed|unable to verify/i);

  assert.equal(results['rogue-ca-via-connect'].ok, false);
  assert.match(`${results['rogue-ca-via-connect'].code} ${results['rogue-ca-via-connect'].message}`, /UNABLE_TO_VERIFY|SELF_SIGNED|unable to verify|self-signed/i);

  assert.equal(results['wrong-host-via-connect'].ok, false);
  assert.match(`${results['wrong-host-via-connect'].code} ${results['wrong-host-via-connect'].message}`, /ERR_TLS_CERT_ALTNAME_INVALID|IP|altname|match/i);

  assert.equal(results['expired-https-proxy'].ok, false);
  assert.match(`${results['expired-https-proxy'].code} ${results['expired-https-proxy'].message}`, /CERT_HAS_EXPIRED|expired/i);

  // 5c. Fail-closed check: missing NODE_EXTRA_CA_CERTS path MUST reject custom-CA-signed origin via CONNECT
  const { stdout: failClosedOut } = await execFileP(process.execPath, ['--input-type=module', '-e', childProbeScript], {
    env: {
      ...process.env,
      NODE_EXTRA_CA_CERTS: path.join(tmpDir, 'nonexistent-ca.pem'),
      HM_TLS_MATRIX: JSON.stringify({
        cases: [
          {
            name: 'missing-ca-must-fail',
            url: `https://127.0.0.1:${validOrigin.port}/ok`,
            env: { HTTPS_PROXY: `http://127.0.0.1:${httpProxy.port}` },
          },
        ],
      }),
    },
    timeout: 15_000,
    windowsHide: true,
  });
  const failClosed = JSON.parse(failClosedOut.trim());
  assert.equal(failClosed['missing-ca-must-fail'].ok, false, 'missing NODE_EXTRA_CA_CERTS must fail closed');
  assert.equal(untrustedOriginRequests, 0, 'origin HTTP requests must never be sent over an unverified TLS CONNECT tunnel');

  // 5d. Proxy closing the tunnel immediately after 200 Connection Established (before TLS handshake) rejects promptly
  const eofAfterConnectProxy = await startHttpServer(
    t,
    (_req, res) => { res.writeHead(405); res.end(); },
    (_req, clientSocket) => {
      clientSocket.end('HTTP/1.1 200 Connection Established\r\n\r\n');
    }
  );
  const eofStart = Date.now();
  await assert.rejects(
    () =>
      fetchWithNetPolicy(
        `https://127.0.0.1:${validOrigin.port}/eof-before-tls`,
        {},
        { env: { HTTPS_PROXY: `http://127.0.0.1:${eofAfterConnectProxy.port}` }, timeoutMs: 4000, tlsCa: trustedCa.cert }
      ),
    (err) => err?.code === 'ECONNRESET' || /disconnected|closed before handshake/i.test(err?.message || '')
  );
  assert.ok(Date.now() - eofStart < 2500, 'EOF before TLS handshake must reject promptly rather than waiting for timeout');
});
