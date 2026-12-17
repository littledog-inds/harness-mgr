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
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getEventListeners } from 'node:events';

// Isolate platform cache/config roots BEFORE importing registry/self-update so in-process
// loadConfig() calls never touch or migrate real developer cache files outside this temp root.
const ISOLATED_ENV_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-237-env-'));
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

import {
  createLinkedTimeoutController,
  MIN_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  DEFAULT_NETWORK_TIMEOUT_MS,
  parseTimeoutDurationMs,
  setDefaultCliTimeoutMs,
  setDefaultNetworkTimeoutMs,
  getDefaultCliTimeoutMs,
  setNetworkDebugLogger,
  emitNetworkTrace,
  setNetworkTraceWriter,
  validateEnvTimeout,
  resolveNetworkTimeoutMs,
  shouldBypassProxy,
  resolveProxyUrl,
  redactProxyUrl,
  fetchWithNetPolicy,
} from '../../src/net.js';

import {
  GLOBAL_FLAGS,
  GLOBAL_FLAG_SET,
  ROOT_ALLOWED_FLAGS,
  FLAG_DESCRIPTIONS,
  parseCliArgs,
  createCliContext,
} from '../../src/cli/shared.js';
import {
  generatePwshCompletion,
  generateBashCompletion,
  generateZshCompletion,
} from '../../src/cli/completion.js';
import { rmTemp } from '../helpers/rm-temp.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');

test('#1308: network traces omit direct connections and show only valid proxy origins', (t) => {
  const lines = [];
  setNetworkTraceWriter((line) => lines.push(line));
  t.after(() => setNetworkTraceWriter(null));
  const proxyUrl = new URL('https://proxy.invalid:8080/private?key=value');
  proxyUrl.username = 'fixture';
  const direct = '[hm:net] GET https://target.invalid';
  for (const proxy of [null, undefined, '', 'direct', proxyUrl, proxyUrl.href, 'invalid proxy']) {
    emitNetworkTrace({ url: 'https://target.invalid/private', purpose: 'test', proxy });
  }
  assert.deepEqual(lines, [
    ...Array(4).fill(direct + ' (test)\n'),
    ...Array(2).fill(direct + ' via https://proxy.invalid:8080 (test)\n'),
    direct + ' via <redacted-invalid-proxy-url> (test)\n',
  ]);
});

const [
  { fetchJson, checkLatestVersions, fetchReleaseNotes, resolveGithubLatestReleaseRedirect },
  { refreshRemoteRegistry },
  { checkSelfUpdate },
] = await Promise.all([
  import('../../src/versions.js'),
  import('../../src/registry.js'),
  import('../../src/self-update.js'),
]);

async function startHttpServer(t, handler, onConnect = null) {
  const server = http.createServer(handler);
  const sockets = new Set();
  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.once('close', () => sockets.delete(sock));
  });
  if (typeof onConnect === 'function') {
    server.on('connect', onConnect);
  }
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

function createTempDir(t, prefix = 'hm-237-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    rmTemp(dir);
  });
  return dir;
}

// Minimal DER ASN.1 X.509 v3 self-signed certificate builder for in-memory loopback TLS tests.
// Generates an ephemeral keypair at runtime so zero private keys ever exist in source files.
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
function derBitString(buf) {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), buf]));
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
function generateSelfSignedTlsCert({ commonName = 'localhost', dnsNames = [], ipv4Addresses = [] } = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });

  const sha256WithRsaAlg = derSeq(derOid('1.2.840.113549.1.1.11'), Buffer.from([0x05, 0x00]));
  const name = derSeq(
    derSet(derSeq(derOid('2.5.4.3'), derTag(0x0c, Buffer.from(commonName, 'utf8'))))
  );
  const now = new Date();
  const notBefore = new Date(now.getTime() - 60_000);
  const notAfter = new Date(now.getTime() + 86_400_000);
  const validity = derSeq(derUtcTime(notBefore), derUtcTime(notAfter));

  const sanEntries = [];
  for (const dns of dnsNames) {
    sanEntries.push(derTag(0x82, Buffer.from(dns, 'ascii')));
  }
  for (const ip of ipv4Addresses) {
    sanEntries.push(derTag(0x87, Buffer.from(ip.split('.').map(Number))));
  }
  const basicConstraintsExt = derSeq(
    derOid('2.5.29.19'),
    Buffer.from([0x01, 0x01, 0xff]),
    derTag(0x04, derSeq(Buffer.from([0x01, 0x01, 0xff])))
  );
  const exts = [basicConstraintsExt];
  if (sanEntries.length > 0) {
    exts.push(derSeq(derOid('2.5.29.17'), derTag(0x04, derSeq(...sanEntries))));
  }
  const extensionsField = derTag(0xa3, derSeq(...exts));

  const tbsCert = derSeq(
    derTag(0xa0, derInt(2)), // v3
    derInt(crypto.randomBytes(8)),
    sha256WithRsaAlg,
    name,
    validity,
    name,
    spkiDer,
    extensionsField
  );

  const signer = crypto.createSign('sha256');
  signer.update(tbsCert);
  const sig = signer.sign(privateKey);
  const certDer = derSeq(tbsCert, sha256WithRsaAlg, derBitString(sig));
  const b64 = certDer.toString('base64').match(/.{1,64}/g).join('\n');
  const certPem = `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;
  return { key: keyPem, cert: certPem };
}

async function startHttpsServer(t, tlsCreds, handler) {
  const server = https.createServer(tlsCreds, handler);
  const sockets = new Set();
  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.once('close', () => sockets.delete(sock));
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
    await new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  });
  return { server, port };
}

// ═════════════════════════════════════════════════════════════════════════════
// 1. Timeout parsing, validation, and precedence
// ═════════════════════════════════════════════════════════════════════════════

test('#237 parseTimeoutDurationMs: parses valid seconds, milliseconds, and numeric values', () => {
  assert.deepEqual(parseTimeoutDurationMs('5s'), { ok: true, ms: 5000 });
  assert.deepEqual(parseTimeoutDurationMs('500ms'), { ok: true, ms: 500 });
  assert.deepEqual(parseTimeoutDurationMs('1.5s'), { ok: true, ms: 1500 });
  assert.deepEqual(parseTimeoutDurationMs('2.5'), { ok: true, ms: 2500 });
  assert.deepEqual(parseTimeoutDurationMs('5'), { ok: true, ms: 5000 });
  assert.deepEqual(parseTimeoutDurationMs(2.5), { ok: true, ms: 2500 });
  assert.deepEqual(parseTimeoutDurationMs(10), { ok: true, ms: 10000 });
  assert.deepEqual(parseTimeoutDurationMs(' 100ms '), { ok: true, ms: MIN_TIMEOUT_MS });
  assert.deepEqual(parseTimeoutDurationMs('300s'), { ok: true, ms: MAX_TIMEOUT_MS });
  assert.deepEqual(parseTimeoutDurationMs('300000ms'), { ok: true, ms: MAX_TIMEOUT_MS });
  assert.deepEqual(parseTimeoutDurationMs('0.1'), { ok: true, ms: 100 });
  assert.deepEqual(parseTimeoutDurationMs('250MS'), { ok: true, ms: 250 });
  assert.deepEqual(parseTimeoutDurationMs('3S'), { ok: true, ms: 3000 });
  assert.deepEqual(parseTimeoutDurationMs('2m'), { ok: true, ms: 120_000 });
  assert.deepEqual(parseTimeoutDurationMs('1.5m'), { ok: true, ms: 90_000 });
  assert.deepEqual(parseTimeoutDurationMs('5m'), { ok: true, ms: MAX_TIMEOUT_MS });
  assert.deepEqual(parseTimeoutDurationMs('2M'), { ok: true, ms: 120_000 });
});

test('#237 parseTimeoutDurationMs: rejects invalid, non-positive, out-of-range, and malformed inputs', () => {
  const invalidInputs = [
    0,
    -1,
    NaN,
    Infinity,
    -Infinity,
    0.05,
    301,
    999999999,
    '',
    '   ',
    '0',
    '0s',
    '0ms',
    '0m',
    '-1',
    '-5s',
    '-2m',
    'NaN',
    'Infinity',
    'abc',
    '5h',
    '6m',
    '1e3',
    '99ms',
    '300001ms',
    '999999999',
    '5s\n',
    null,
    undefined,
    true,
    {},
  ];

  for (const input of invalidInputs) {
    const res = parseTimeoutDurationMs(input);
    assert.equal(res.ok, false, `Expected invalid timeout for ${JSON.stringify(input)}`);
    assert.equal(typeof res.error, 'string');
    assert.ok(res.error.length > 0);
  }
});

test('#237 validateEnvTimeout: accepts unset/empty/valid HM_TIMEOUT and rejects invalid values', () => {
  assert.deepEqual(validateEnvTimeout({}), { ok: true, configured: false, ms: null });
  assert.deepEqual(validateEnvTimeout({ HM_TIMEOUT: '' }), { ok: true, configured: false, ms: null });
  assert.deepEqual(validateEnvTimeout({ HM_TIMEOUT: '   ' }), { ok: true, configured: false, ms: null });
  assert.deepEqual(validateEnvTimeout({ HM_TIMEOUT: '4.5s' }), { ok: true, configured: true, ms: 4500 });
  assert.deepEqual(validateEnvTimeout({ HM_TIMEOUT: '750ms' }), { ok: true, configured: true, ms: 750 });

  const bad = validateEnvTimeout({ HM_TIMEOUT: 'bogus' });
  assert.equal(bad.ok, false);
  assert.equal(bad.configured, true);
  assert.equal(bad.ms, null);
  assert.match(bad.error, /HM_TIMEOUT/);
});

test('#237 resolveNetworkTimeoutMs: enforces strict precedence (explicit > CLI > HM_TIMEOUT > default)', (t) => {
  t.after(() => {
    setDefaultCliTimeoutMs(null);
  });

  setDefaultCliTimeoutMs(null);
  assert.equal(getDefaultCliTimeoutMs(), null);

  // 1. Default fallback
  assert.equal(resolveNetworkTimeoutMs({ env: {} }), DEFAULT_NETWORK_TIMEOUT_MS);
  assert.equal(resolveNetworkTimeoutMs({ defaultMs: 4500, env: {} }), 4500);

  // 2. HM_TIMEOUT overrides default
  assert.equal(resolveNetworkTimeoutMs({ defaultMs: 4500, env: { HM_TIMEOUT: '2s' } }), 2000);
  assert.equal(resolveNetworkTimeoutMs({ defaultMs: 4500, env: { HM_TIMEOUT: '800ms' } }), 800);

  // Invalid HM_TIMEOUT falls back safely to defaultMs
  assert.equal(resolveNetworkTimeoutMs({ defaultMs: 4500, env: { HM_TIMEOUT: 'not-valid' } }), 4500);

  // 3. CLI default overrides HM_TIMEOUT and default
  setDefaultCliTimeoutMs(3200);
  assert.equal(getDefaultCliTimeoutMs(), 3200);
  assert.equal(resolveNetworkTimeoutMs({ defaultMs: 4500, env: { HM_TIMEOUT: '2s' } }), 3200);

  // 4. Explicit per-call timeoutMs overrides CLI default, HM_TIMEOUT, and default
  assert.equal(resolveNetworkTimeoutMs({ timeoutMs: 1200, defaultMs: 4500, env: { HM_TIMEOUT: '2s' } }), 1200);
  assert.equal(resolveNetworkTimeoutMs({ timeoutMs: '250', defaultMs: 4500, env: { HM_TIMEOUT: '2s' } }), 250);
  assert.equal(resolveNetworkTimeoutMs({ timeoutMs: '900ms', defaultMs: 4500, env: { HM_TIMEOUT: '2s' } }), 900);
  assert.equal(resolveNetworkTimeoutMs({ timeoutMs: '2s', defaultMs: 4500, env: { HM_TIMEOUT: '5s' } }), 2000);

  // setDefaultCliTimeoutMs range validation
  assert.throws(() => setDefaultCliTimeoutMs(50), RangeError);
  assert.throws(() => setDefaultCliTimeoutMs(500_000), RangeError);
  assert.throws(() => setDefaultCliTimeoutMs(NaN), RangeError);
});

// ═════════════════════════════════════════════════════════════════════════════
// 2. Proxy resolution, NO_PROXY matching, and credential redaction
// ═════════════════════════════════════════════════════════════════════════════

test('#237 shouldBypassProxy: handles *, exact host, suffix matching, port, IPv4, IPv6, and rejects partial-label spoofing', () => {
  assert.equal(shouldBypassProxy('https://api.github.com/repos', '*'), true);
  assert.equal(shouldBypassProxy('https://API.GITHUB.COM/repos', 'api.github.com'), true);
  assert.equal(shouldBypassProxy('https://foo.example.com/a', '.example.com'), true);
  assert.equal(shouldBypassProxy('https://example.com/a', '.example.com'), true);
  assert.equal(shouldBypassProxy('https://foo.example.com/a', 'example.com'), true);
  assert.equal(shouldBypassProxy('https://example.com/a', 'example.com'), true);

  // Critical anti-substring guard: notexample.com MUST NOT match example.com or .example.com
  assert.equal(shouldBypassProxy('https://notexample.com/a', 'example.com'), false);
  assert.equal(shouldBypassProxy('https://notexample.com/a', '.example.com'), false);

  // Wildcard *.example.com is subdomain-only (matches sub.example.com, NOT apex example.com)
  assert.equal(shouldBypassProxy('https://sub.example.com/a', '*.example.com'), true);
  assert.equal(shouldBypassProxy('https://example.com/a', '*.example.com'), false);

  // Port matching
  assert.equal(shouldBypassProxy('https://example.com:8443/a', 'example.com:8443'), true);
  assert.equal(shouldBypassProxy('https://example.com/a', 'example.com:8443'), false);
  assert.equal(shouldBypassProxy('https://example.com/a', 'example.com:443'), true);
  assert.equal(shouldBypassProxy('http://example.com/a', 'example.com:80'), true);
  assert.equal(shouldBypassProxy('http://example.com:8080/a', 'example.com:80'), false);

  // IPv4 & localhost
  assert.equal(shouldBypassProxy('http://localhost:3000/test', 'localhost'), true);
  assert.equal(shouldBypassProxy('http://127.0.0.1:8080/test', '127.0.0.1'), true);
  assert.equal(shouldBypassProxy('http://11.2.3.4/test', '1.2.3.4'), false);
  assert.equal(shouldBypassProxy('http://foo.1.2.3.4/test', '1.2.3.4'), false);

  // IPv6 bracket-safe and canonicalized matching
  assert.equal(shouldBypassProxy('http://[::1]:8080/test', '::1'), true);
  assert.equal(shouldBypassProxy('http://[::1]:8080/test', '[::1]'), true);
  assert.equal(shouldBypassProxy('http://[::1]:8080/test', '[::1]:8080'), true);
  assert.equal(shouldBypassProxy('http://[::1]:8080/test', '[::1]:9090'), false);
  assert.equal(shouldBypassProxy('http://[::1]:8080/test', '[0:0:0:0:0:0:0:1]'), true);
  assert.equal(shouldBypassProxy('http://[::1]:8080/test', '0:0:0:0:0:0:0:1'), true);
  assert.equal(shouldBypassProxy('http://[2001:db8::1]/test', '[2001:0db8:0000:0000::1]'), true);

  // Comma-separated list with whitespace
  assert.equal(shouldBypassProxy('https://sub.internal.corp/api', ' , localhost, .internal.corp , 127.0.0.1 '), true);
  assert.equal(shouldBypassProxy('https://public.example.org/api', 'localhost, .internal.corp'), false);
  assert.equal(shouldBypassProxy('https://public.example.org/api', ''), false);
});

test('#237 resolveProxyUrl: honors HTTP(S)_PROXY, ALL_PROXY, NO_PROXY, case-insensitivity, and rejects invalid protocols', () => {
  // HTTPS checks HTTPS_PROXY / https_proxy -> ALL_PROXY / all_proxy
  assert.equal(
    resolveProxyUrl('https://api.github.com/repos', {
      HTTP_PROXY: 'http://http-only:8080',
      HTTPS_PROXY: 'http://https-proxy:8443',
    }),
    'http://https-proxy:8443/'
  );
  assert.equal(
    resolveProxyUrl('https://api.github.com/repos', {
      https_proxy: 'http://lower-https:8443',
    }),
    'http://lower-https:8443/'
  );
  assert.equal(
    resolveProxyUrl('https://api.github.com/repos', {
      HTTP_PROXY: 'http://http-only:8080',
      ALL_PROXY: 'http://all-proxy:9000',
    }),
    'http://all-proxy:9000/'
  );
  assert.equal(
    resolveProxyUrl('https://api.github.com/repos', {
      HTTP_PROXY: 'http://http-only:8080',
    }),
    null
  );

  // HTTP checks HTTP_PROXY / http_proxy -> ALL_PROXY / all_proxy
  assert.equal(
    resolveProxyUrl('http://registry.example/pkg', {
      HTTP_PROXY: 'http://http-proxy:8080',
      HTTPS_PROXY: 'http://https-only:8443',
    }),
    'http://http-proxy:8080/'
  );
  assert.equal(
    resolveProxyUrl('http://registry.example/pkg', {
      http_proxy: 'http://lower-http:8080',
    }),
    'http://lower-http:8080/'
  );
  assert.equal(
    resolveProxyUrl('http://registry.example/pkg', {
      all_proxy: 'http://all-lower:9000',
    }),
    'http://all-lower:9000/'
  );

  assert.equal(
    resolveProxyUrl('https://api.github.com/repos', {
      Https_Proxy: 'http://mixed-https:8443',
      ALL_PROXY: 'http://fallback-all:9000',
    }),
    'http://mixed-https:8443/'
  );
  assert.equal(
    resolveProxyUrl('http://registry.example/pkg', {
      Http_Proxy: 'http://mixed-http:8080',
      ALL_PROXY: 'http://fallback-all:9000',
    }),
    'http://mixed-http:8080/'
  );

  // Lowercase takes precedence over uppercase when both are set (matching curl & Node)
  assert.equal(
    resolveProxyUrl('https://api.github.com/repos', {
      HTTPS_PROXY: 'http://upper-https:8443',
      https_proxy: 'http://lower-https:8443',
    }),
    'http://lower-https:8443/'
  );
  assert.equal(
    resolveProxyUrl('https://api.github.com/repos', {
      HTTPS_PROXY: 'http://upper-https:8443',
      NO_PROXY: '',
      no_proxy: 'api.github.com',
    }),
    null
  );

  // NO_PROXY / no_proxy takes precedence
  assert.equal(
    resolveProxyUrl('https://sub.corp.local/api', {
      HTTPS_PROXY: 'http://proxy:8080',
      NO_PROXY: '.corp.local',
    }),
    null
  );
  assert.equal(
    resolveProxyUrl('http://localhost:3000/api', {
      HTTP_PROXY: 'http://proxy:8080',
      no_proxy: 'localhost',
    }),
    null
  );

  // Invalid / disallowed proxy URLs rejected safely
  for (const badProxy of [
    'file:///etc/passwd',
    'ftp://proxy.example:21',
    'socks5://proxy.example:1080',
    'http://proxy.example:8080\r\nX-Evil: 1',
    'not-a-valid-url',
    'http://',
  ]) {
    assert.equal(
      resolveProxyUrl('https://api.github.com/', { HTTPS_PROXY: badProxy }),
      null,
      `Expected bad proxy ${JSON.stringify(badProxy)} to be rejected`
    );
  }
});

test('#237 redactProxyUrl: strips username and password credentials cleanly', () => {
  const redacted = redactProxyUrl('http://alice:SuperSecretPass!@proxy.corp:8080');
  assert.equal(redacted, 'http://***@proxy.corp:8080');
  assert.ok(!redacted.includes('alice'));
  assert.ok(!redacted.includes('SuperSecretPass'));

  const encodedRedacted = redactProxyUrl('https://user%40corp:p%40ssword@proxy.corp:8443/path');
  assert.equal(encodedRedacted, 'https://***@proxy.corp:8443/path');
  assert.ok(!encodedRedacted.includes('user'));
  assert.ok(!encodedRedacted.includes('ssword'));

  assert.equal(redactProxyUrl('http://proxy.corp:8080/'), 'http://proxy.corp:8080');

  // Malformed strings must fail closed with no credential fragments
  const badRedacted = redactProxyUrl('http://bob:hunter2@invalid host:8080');
  assert.equal(badRedacted, '<redacted-invalid-proxy-url>');
  assert.ok(!badRedacted.includes('bob'));
  assert.ok(!badRedacted.includes('hunter2'));
});

// ═════════════════════════════════════════════════════════════════════════════
// 3. Live local proxy server tests (HTTP forward, redirects, CONNECT, aborts)
// ═════════════════════════════════════════════════════════════════════════════

test('#237 fetchWithNetPolicy: forwards HTTP requests through local proxy with Proxy-Authorization and Fetch-compatible Response', async (t) => {
  const seen = [];
  const { port } = await startHttpServer(t, (req, res) => {
    seen.push({
      method: req.method,
      url: req.url,
      host: req.headers.host,
      proxyAuth: req.headers['proxy-authorization'] || null,
      userAgent: req.headers['user-agent'] || null,
    });
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'X-Proxied-By': 'local-test-proxy',
      Connection: 'close',
    });
    res.end(JSON.stringify({ ok: true, from: 'proxy' }));
  });

  const env = {
    HTTP_PROXY: `http://proxyuser:proxypass@127.0.0.1:${port}`,
    NO_PROXY: '',
  };

  const res = await fetchWithNetPolicy(
    'http://mock-origin.example/v1/info?k=1#secret-fragment',
    {
      headers: { 'User-Agent': 'hm-test/1.0' },
    },
    { env, timeoutMs: 3000 }
  );

  assert.equal(res.ok, true);
  assert.equal(res.status, 200);
  assert.equal(res.url, 'http://mock-origin.example/v1/info?k=1#secret-fragment');
  assert.equal(res.headers.get('x-proxied-by'), 'local-test-proxy');
  const body = await res.json();
  assert.deepEqual(body, { ok: true, from: 'proxy' });

  assert.equal(seen.length, 1);
  assert.equal(seen[0].method, 'GET');
  assert.equal(seen[0].url, 'http://mock-origin.example/v1/info?k=1', 'Must strip URL fragment before sending to HTTP proxy');
  assert.equal(seen[0].host, 'mock-origin.example');
  assert.equal(seen[0].userAgent, 'hm-test/1.0');
  const expectedAuth = `Basic ${Buffer.from('proxyuser:proxypass').toString('base64')}`;
  assert.equal(seen[0].proxyAuth, expectedAuth);
});

test('#237 fetchWithNetPolicy: handles proxy redirects (manual vs follow) and strips Authorization/Cookie on cross-origin redirect', async (t) => {
  const requests = [];
  const { port } = await startHttpServer(t, (req, res) => {
    requests.push({
      url: req.url,
      auth: req.headers.authorization || null,
      cookie: req.headers.cookie || null,
    });
    if (req.url === 'http://origin-a.example/start') {
      res.writeHead(302, {
        Location: 'http://origin-b.example/final',
        Connection: 'close',
      });
      res.end();
      return;
    }
    if (req.url === 'http://origin-a.example/same-origin') {
      res.writeHead(302, {
        Location: '/same-final',
        Connection: 'close',
      });
      res.end();
      return;
    }
    if (req.url === 'http://origin-b.example/final' || req.url === 'http://origin-a.example/same-final') {
      res.writeHead(200, { 'Content-Type': 'text/plain', Connection: 'close' });
      res.end('arrived');
      return;
    }
    res.writeHead(404, { Connection: 'close' });
    res.end('not found');
  });

  const env = { HTTP_PROXY: `http://127.0.0.1:${port}` };

  // 1. redirect: 'manual' returns 302 directly
  const manualRes = await fetchWithNetPolicy(
    'http://origin-a.example/start',
    { redirect: 'manual' },
    { env, timeoutMs: 3000 }
  );
  assert.equal(manualRes.status, 302);
  assert.equal(manualRes.headers.get('location'), 'http://origin-b.example/final');

  // 2. redirect: 'follow' strips Authorization & Cookie on cross-origin redirect
  requests.length = 0;
  const crossRes = await fetchWithNetPolicy(
    'http://origin-a.example/start',
    {
      headers: {
        Authorization: 'Bearer top-secret-token',
        Cookie: 'session=abc',
      },
    },
    { env, timeoutMs: 3000 }
  );
  assert.equal(crossRes.ok, true);
  assert.equal(await crossRes.text(), 'arrived');
  assert.equal(crossRes.url, 'http://origin-b.example/final');
  assert.equal(requests.length, 2);
  assert.equal(requests[0].auth, 'Bearer top-secret-token');
  assert.equal(requests[0].cookie, 'session=abc');
  assert.equal(requests[1].auth, null, 'Cross-origin redirect MUST strip Authorization');
  assert.equal(requests[1].cookie, null, 'Cross-origin redirect MUST strip Cookie');

  // 3. Same-origin redirect preserves Authorization
  requests.length = 0;
  const sameRes = await fetchWithNetPolicy(
    'http://origin-a.example/same-origin',
    {
      headers: { Authorization: 'Bearer keep-me' },
    },
    { env, timeoutMs: 3000 }
  );
  assert.equal(sameRes.ok, true);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].auth, 'Bearer keep-me');
});

test('#237 fetchWithNetPolicy: HTTPS CONNECT tunnel sends Proxy-Authorization only on CONNECT, initiates TLS ClientHello, and redacts credentials on CONNECT failure', async (t) => {
  const connectEvents = [];
  let rejectConnect = true;
  let tunnelFirstBytes = null;

  const { port } = await startHttpServer(
    t,
    (_req, res) => {
      res.writeHead(405, { Connection: 'close' });
      res.end();
    },
    (req, clientSocket) => {
      connectEvents.push({
        url: req.url,
        proxyAuth: req.headers['proxy-authorization'] || null,
      });
      if (rejectConnect) {
        clientSocket.write('HTTP/1.1 407 Proxy Authentication Required\r\nConnection: close\r\n\r\n');
        clientSocket.destroy();
        return;
      }
      // Accept tunnel and inspect the first bytes written inside the tunnel:
      // Must be a TLS ClientHello (0x16 0x03 ...), NEVER plaintext HTTP or Proxy-Authorization!
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      clientSocket.once('data', (chunk) => {
        tunnelFirstBytes = Buffer.from(chunk);
        clientSocket.destroy();
      });
    }
  );

  const secretUser = 'corp_user_99';
  const secretPass = 'UltraSecretProxyPass!42';
  const basicToken = Buffer.from(`${secretUser}:${secretPass}`).toString('base64');
  const env = {
    HTTPS_PROXY: `http://${secretUser}:${secretPass}@127.0.0.1:${port}`,
  };

  // 1. Rejected CONNECT (407): error message MUST redact credentials and Basic token
  await assert.rejects(
    () => fetchWithNetPolicy('https://api.github.com/repos/test/repo', {}, { env, timeoutMs: 3000 }),
    (err) => {
      const msg = String(err?.message || '');
      assert.match(msg, /407/);
      assert.ok(!msg.includes(secretUser), `Error leaked proxy username: ${msg}`);
      assert.ok(!msg.includes(secretPass), `Error leaked proxy password: ${msg}`);
      assert.ok(!msg.includes(basicToken), `Error leaked Basic token: ${msg}`);
      assert.ok(msg.includes('***@'), `Expected redacted proxy URL in error: ${msg}`);
      return true;
    }
  );

  assert.equal(connectEvents.length, 1);
  assert.equal(connectEvents[0].url, 'api.github.com:443');
  assert.equal(connectEvents[0].proxyAuth, `Basic ${basicToken}`);

  // 2. Accepted CONNECT (200): client immediately starts TLS handshake (ClientHello 0x16 0x03) over tunnel
  rejectConnect = false;
  await assert.rejects(
    () => fetchWithNetPolicy('https://api.github.com/repos/test/repo', {}, { env, timeoutMs: 3000 }),
    (err) => {
      const msg = String(err?.message || '');
      assert.ok(!msg.includes(secretUser), `TLS error leaked proxy username: ${msg}`);
      assert.ok(!msg.includes(secretPass), `TLS error leaked proxy password: ${msg}`);
      assert.ok(!msg.includes(basicToken), `TLS error leaked Basic token: ${msg}`);
      return true;
    }
  );

  assert.ok(tunnelFirstBytes && tunnelFirstBytes.length >= 2, 'Expected TLS ClientHello bytes inside CONNECT tunnel');
  assert.equal(tunnelFirstBytes[0], 0x16, 'First byte inside tunnel must be TLS Handshake record (0x16)');
  assert.equal(tunnelFirstBytes[1], 0x03, 'Second byte inside tunnel must be TLS major version (0x03)');
  assert.ok(
    !tunnelFirstBytes.toString('latin1').includes(basicToken),
    'Proxy-Authorization MUST NEVER be sent inside the TLS tunnel'
  );
});

test('#1338 linked deadlines preserve the first abort reason without listeners on the parent', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const parent = new AbortController();
  const reason = new Error('cancelled');
  const active = createLinkedTimeoutController(100, parent.signal);
  assert.equal(getEventListeners(parent.signal, 'abort').length, 0);
  parent.abort(reason);
  const preAborted = createLinkedTimeoutController(100, parent.signal);
  t.mock.timers.tick(100);
  for (const linked of [active, preAborted]) {
    assert.equal(linked.signal.reason, reason);
    assert.equal(linked.isTimedOut(), false);
    assert.equal(getEventListeners(linked.signal, 'abort').length, 0);
    linked.cleanup();
  }
  assert.equal(getEventListeners(parent.signal, 'abort').length, 0);
});

test('#1338 linked deadlines distinguish timeout, local cancellation and early cleanup', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const parent = new AbortController();
  const pending = createLinkedTimeoutController(100, parent.signal);
  const local = createLinkedTimeoutController(100, parent.signal);
  const done = createLinkedTimeoutController(100, parent.signal);
  const reason = new Error('offline');
  local.ctrl.abort(reason);
  done.cleanup();
  t.mock.timers.tick(100);
  assert.equal(local.signal.reason, reason);
  assert.equal(local.isTimedOut(), false);
  assert.equal(done.signal.aborted, false);
  assert.equal(done.isTimedOut(), false);
  assert.equal(parent.signal.aborted, false);
  assert.equal(pending.isTimedOut(), true);
  assert.equal(pending.signal.reason.name, 'TimeoutError');
  assert.equal(pending.signal.reason.code, 'ETIMEDOUT');
  assert.equal(pending.signal.reason.message, 'Request timed out after 100ms');
  for (const linked of [pending, local, done]) {
    assert.equal(getEventListeners(linked.signal, 'abort').length, 0);
    linked.cleanup();
  }
  assert.equal(getEventListeners(parent.signal, 'abort').length, 0);
});

test('#237 fetchWithNetPolicy: aborts cleanly on timeout and external AbortSignal without leaking listeners', async (t) => {
  const hangingSockets = new Set();
  const { port } = await startHttpServer(t, (_req, res) => {
    hangingSockets.add(res.socket);
    res.socket?.once('close', () => hangingSockets.delete(res.socket));
    // Intentionally never respond
  });
  t.after(() => {
    for (const sock of hangingSockets) sock.destroy();
    hangingSockets.clear();
  });

  const env = { HTTP_PROXY: `http://127.0.0.1:${port}` };

  // 1. Timeout abort via HM_TIMEOUT
  const tStart = Date.now();
  await assert.rejects(
    () => fetchWithNetPolicy('http://slow.example/hang', {}, { env: { ...env, HM_TIMEOUT: '150ms' } }),
    (err) => {
      assert.ok(err instanceof Error);
      return true;
    }
  );
  const tElapsed = Date.now() - tStart;
  assert.ok(tElapsed < 2000, `Expected proxy timeout abort quickly, took ${tElapsed}ms`);

  // 2. External AbortSignal cancellation detaches listener
  const ctrl = new AbortController();
  setTimeout(() => ctrl.abort(new Error('user-cancel')), 50);
  const aStart = Date.now();
  await assert.rejects(
    () => fetchWithNetPolicy('http://slow.example/hang', { signal: ctrl.signal }, { env, timeoutMs: 5000 }),
    (err) => err instanceof Error
  );
  assert.ok(Date.now() - aStart < 2000);
  assert.equal(getEventListeners(ctrl.signal, 'abort').length, 0, 'Must detach external abort listener');
});

test('#237 fetchWithNetPolicy: enforces maxBytes cap (declared & chunked), maxRedirects, HEAD/204, and redirect-to-NO_PROXY', async (t) => {
  const { port: directPort, baseUrl: directBase } = await startHttpServer(t, (req, res) => {
    if (req.url === '/direct-target') {
      res.writeHead(200, { 'Content-Type': 'text/plain', Connection: 'close' });
      res.end('reached-directly');
      return;
    }
    res.writeHead(404, { Connection: 'close' });
    res.end();
  });

  const { port } = await startHttpServer(t, (req, res) => {
    if (req.url === 'http://oversized.example/declared') {
      const body = 'A'.repeat(4096);
      res.writeHead(200, {
        'Content-Type': 'text/plain',
        'Content-Length': String(body.length),
        Connection: 'close',
      });
      res.end(body);
      return;
    }
    if (req.url === 'http://oversized.example/chunked') {
      res.writeHead(200, { 'Content-Type': 'text/plain', Connection: 'close' });
      for (let i = 0; i < 8; i++) {
        if (!res.destroyed) res.write('B'.repeat(256));
      }
      res.end();
      return;
    }
    if (req.url === 'http://loop.example/a') {
      res.writeHead(302, { Location: 'http://loop.example/a', Connection: 'close' });
      res.end();
      return;
    }
    if (req.url === 'http://head.example/check') {
      res.writeHead(204, { 'X-Check': 'ok', Connection: 'close' });
      res.end();
      return;
    }
    if (req.url === 'http://hop.example/to-local') {
      res.writeHead(302, { Location: `${directBase}/direct-target`, Connection: 'close' });
      res.end();
      return;
    }
    res.writeHead(404, { Connection: 'close' });
    res.end();
  });

  const env = { HTTP_PROXY: `http://127.0.0.1:${port}`, NO_PROXY: `127.0.0.1:${directPort}` };

  // 1. Declared Content-Length > maxBytes (enforced on read)
  const declaredRes = await fetchWithNetPolicy('http://oversized.example/declared', {}, { env, timeoutMs: 3000, maxBytes: 512 });
  await assert.rejects(() => declaredRes.text(), /exceeded.*limit/i);

  // 2. Chunked stream > maxBytes (enforced on read)
  const chunkedRes = await fetchWithNetPolicy('http://oversized.example/chunked', {}, { env, timeoutMs: 3000, maxBytes: 512 });
  await assert.rejects(() => chunkedRes.text(), /exceeded.*limit/i);

  // 3. maxRedirects limit & redirect: 'error'
  await assert.rejects(
    () => fetchWithNetPolicy('http://loop.example/a', {}, { env, timeoutMs: 3000, maxRedirects: 2 }),
    /Maximum redirect limit/i
  );
  await assert.rejects(
    () => fetchWithNetPolicy('http://loop.example/a', { redirect: 'error' }, { env, timeoutMs: 3000 }),
    /Unexpected redirect/i
  );

  // 4. HEAD / 204 null-body response
  const headRes = await fetchWithNetPolicy('http://head.example/check', { method: 'HEAD' }, { env, timeoutMs: 3000 });
  assert.equal(headRes.status, 204);
  assert.equal(headRes.headers.get('x-check'), 'ok');
  assert.equal(await headRes.text(), '');

  // 5. Redirect from proxied origin -> NO_PROXY local host switches cleanly to direct fetch
  const redirDirect = await fetchWithNetPolicy('http://hop.example/to-local', {}, { env, timeoutMs: 3000 });
  assert.equal(redirDirect.ok, true);
  assert.equal(await redirDirect.text(), 'reached-directly');
});

// ═════════════════════════════════════════════════════════════════════════════
// 4. Integration checks: versions.js, registry.js, self-update.js honor HM_TIMEOUT & proxy
// ═════════════════════════════════════════════════════════════════════════════

test('#237 versions.js: fetchJson, checkLatestVersions, fetchReleaseNotes, and redirect resolver honor HM_TIMEOUT and HTTP_PROXY', async (t) => {
  const cacheDir = createTempDir(t, 'hm-237-versions-');
  const slowTimers = new Set();
  t.after(() => {
    for (const timer of slowTimers) clearTimeout(timer);
    slowTimers.clear();
  });

  // 1. Slow local server: HM_TIMEOUT=150ms must abort fetchJson well before default 4500ms
  const { baseUrl: slowBase } = await startHttpServer(t, (_req, res) => {
    const timer = setTimeout(() => {
      slowTimers.delete(timer);
      if (!res.writableEnded) {
        res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
        res.end(JSON.stringify({ version: '9.9.9' }));
      }
    }, 3000);
    timer.unref?.();
    slowTimers.add(timer);
  });

  const started = Date.now();
  const slowRes = await fetchJson(`${slowBase}/slow`, undefined, {
    env: { HM_TIMEOUT: '150ms' },
  });
  const elapsed = Date.now() - started;
  assert.equal(slowRes, null);
  assert.ok(elapsed < 1500, `Expected fetchJson to honor HM_TIMEOUT=150ms, took ${elapsed}ms`);

  // 2. resolveGithubLatestReleaseRedirect honors HM_TIMEOUT
  const redirStart = Date.now();
  const redirSlow = await resolveGithubLatestReleaseRedirect('acme/slow', {
    githubWebBaseUrl: slowBase,
    env: { HM_TIMEOUT: '150ms' },
  });
  assert.equal(redirSlow, null);
  assert.ok(Date.now() - redirStart < 1500, 'resolveGithubLatestReleaseRedirect must honor HM_TIMEOUT');

  // 3. fetchJson through local HTTP_PROXY
  const { port: proxyPort } = await startHttpServer(t, (req, res) => {
    if (req.url === 'http://mock-pkg.example/latest') {
      res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ version: '3.2.1' }));
      return;
    }
    res.writeHead(404, { Connection: 'close' });
    res.end();
  });

  const proxiedJson = await fetchJson('http://mock-pkg.example/latest', undefined, {
    env: { HTTP_PROXY: `http://127.0.0.1:${proxyPort}`, HM_TIMEOUT: '3s' },
  });
  assert.deepEqual(proxiedJson, { version: '3.2.1' });

  // 4. checkLatestVersions & fetchReleaseNotes thread HM_TIMEOUT to custom fetchFn
  const slowFetchFn = (_url, init) =>
    new Promise((_resolve, reject) => {
      const onAbort = () => reject(new Error('Aborted'));
      if (init?.signal?.aborted) return onAbort();
      init?.signal?.addEventListener('abort', onAbort, { once: true });
    });

  const vStart = Date.now();
  const harnesses = [
    {
      id: 'demo-tool',
      name: 'Demo Tool',
      installed: true,
      installedVersion: '1.0.0',
      latestSource: { type: 'npm', pkg: 'demo-tool' },
    },
  ];
  await checkLatestVersions(harnesses, {
    cacheDir,
    force: true,
    includeStars: false,
    env: { HM_TIMEOUT: '150ms' },
    fetchFn: slowFetchFn,
  });
  assert.ok(Date.now() - vStart < 1500, 'checkLatestVersions must honor HM_TIMEOUT');
  assert.equal(harnesses[0].latestVersion, null);

  const nStart = Date.now();
  const notes = await fetchReleaseNotes(harnesses[0], {
    cacheDir,
    force: true,
    env: { HM_TIMEOUT: '150ms' },
    fetchFn: slowFetchFn,
  });
  assert.ok(Date.now() - nStart < 1500, 'fetchReleaseNotes must honor HM_TIMEOUT');
  assert.match(notes.body, /Could not fetch release notes/i);
});

test('#237 registry.js: refreshRemoteRegistry honors HM_TIMEOUT and detaches AbortSignal listeners', async (t) => {
  const cacheDir = createTempDir(t, 'hm-237-reg-');
  const slowFetchFn = (_url, init) =>
    new Promise((_resolve, reject) => {
      const onAbort = () => reject(new Error('Aborted by timeout'));
      if (init?.signal?.aborted) return onAbort();
      init?.signal?.addEventListener('abort', onAbort, { once: true });
    });

  const extCtrl = new AbortController();
  const started = Date.now();
  const res = await refreshRemoteRegistry({
    force: true,
    registryUrl: 'https://mock-registry.example/registry.json',
    cacheDir,
    signal: extCtrl.signal,
    env: { HM_TIMEOUT: '150ms' },
    fetchFn: slowFetchFn,
  });
  const elapsed = Date.now() - started;

  assert.equal(res.ok, false);
  assert.ok(elapsed < 1500, `refreshRemoteRegistry must honor HM_TIMEOUT=150ms, took ${elapsed}ms`);
  assert.equal(getEventListeners(extCtrl.signal, 'abort').length, 0);
});

test('#237 self-update.js: checkSelfUpdate honors HM_TIMEOUT for both GitHub and npm registry checks', async (t) => {
  const tmpDir = createTempDir(t, 'hm-237-self-');
  const cacheFile = path.join(tmpDir, 'self-update-cache.json');
  const slowFetchFn = (_url, init) =>
    new Promise((_resolve, reject) => {
      const onAbort = () => reject(new Error('Aborted by timeout'));
      if (init?.signal?.aborted) return onAbort();
      init?.signal?.addEventListener('abort', onAbort, { once: true });
    });

  // 1. GitHub path
  const ghCtrl = new AbortController();
  const ghStart = Date.now();
  const ghRes = await checkSelfUpdate({
    force: true,
    cacheFile,
    signal: ghCtrl.signal,
    env: { HM_TIMEOUT: '150ms' },
    fetchFn: slowFetchFn,
  });
  assert.equal(ghRes.latestVersion, null);
  assert.ok(Date.now() - ghStart < 1500, 'checkSelfUpdate (GitHub) must honor HM_TIMEOUT=150ms');
  assert.equal(getEventListeners(ghCtrl.signal, 'abort').length, 0);

  // 2. Global npm install path
  const npmInstallDir = path.join(tmpDir, 'global-prefix', 'node_modules', 'harness-mgr');
  fs.mkdirSync(npmInstallDir, { recursive: true });
  fs.writeFileSync(path.join(npmInstallDir, 'package.json'), JSON.stringify({ name: 'harness-mgr', version: '2.6.0' }));

  const npmCtrl = new AbortController();
  const npmStart = Date.now();
  const npmRes = await checkSelfUpdate({
    force: true,
    cacheFile,
    installDir: npmInstallDir,
    signal: npmCtrl.signal,
    env: { HM_TIMEOUT: '150ms' },
    fetchFn: slowFetchFn,
  });
  assert.equal(npmRes.installMode, 'npm');
  assert.equal(npmRes.latestVersion, null);
  assert.ok(Date.now() - npmStart < 1500, 'checkSelfUpdate (npm) must honor HM_TIMEOUT=150ms');
  assert.equal(getEventListeners(npmCtrl.signal, 'abort').length, 0);
});

// ═════════════════════════════════════════════════════════════════════════════
// 5. Codex Round 1 adversarial review regression tests
// ═════════════════════════════════════════════════════════════════════════════

test('#237 regression (HIGH #1 + MED #4 + MED #5): real end-to-end HTTPS CONNECT tunnel, IP SAN verification, and registry 512 KiB proxy cap', async (t) => {
  const originHits = [];
  const certWithDnsAndIp = generateSelfSignedTlsCert({
    commonName: 'tunnel-only.test',
    dnsNames: ['tunnel-only.test'],
    ipv4Addresses: ['127.0.0.1'],
  });
  const certLocalhostOnly = generateSelfSignedTlsCert({
    commonName: 'localhost',
    dnsNames: ['localhost'],
    ipv4Addresses: [],
  });

  const { port: tlsPort } = await startHttpsServer(t, certWithDnsAndIp, (req, res) => {
    originHits.push({
      url: req.url,
      host: req.headers.host,
      proxyAuth: req.headers['proxy-authorization'] || null,
      clientHdr: req.headers['x-client'] || null,
    });
    if (req.url === '/secret-data' || req.url === '/ip-check') {
      res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ tunneled: true, path: req.url, sawProxyAuth: Boolean(req.headers['proxy-authorization']) }));
      return;
    }
    if (req.url === '/oversized-registry.json') {
      // Stream >512 KiB without Content-Length to verify streaming maxBytes cap inside proxied download
      res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
      const chunk = Buffer.alloc(64 * 1024, 0x78);
      for (let i = 0; i < 10; i++) {
        if (!res.destroyed) res.write(chunk);
      }
      res.end();
      return;
    }
    res.writeHead(404, { Connection: 'close' });
    res.end();
  });

  const { port: tlsNoIpSanPort } = await startHttpsServer(t, certLocalhostOnly, (_req, res) => {
    res.writeHead(200, { Connection: 'close' });
    res.end('should-fail-ip-san');
  });

  const connectTargets = [];
  const tunnelSockets = new Set();
  t.after(() => {
    for (const sock of tunnelSockets) sock.destroy();
    tunnelSockets.clear();
  });
  const { port: proxyPort } = await startHttpServer(
    t,
    (_req, res) => {
      res.writeHead(405, { Connection: 'close' });
      res.end();
    },
    (req, clientSocket, head) => {
      connectTargets.push({ url: req.url, proxyAuth: req.headers['proxy-authorization'] || null });
      tunnelSockets.add(clientSocket);
      clientSocket.once('close', () => tunnelSockets.delete(clientSocket));
      const upstreamPort = req.url === `127.0.0.1:${tlsNoIpSanPort}` ? tlsNoIpSanPort : tlsPort;
      const upstream = net.connect(upstreamPort, '127.0.0.1', () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head && head.length > 0) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      tunnelSockets.add(upstream);
      upstream.once('close', () => {
        tunnelSockets.delete(upstream);
        clientSocket.destroy();
      });
      clientSocket.once('close', () => upstream.destroy());
      upstream.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => upstream.destroy());
    }
  );

  const env = {
    HTTPS_PROXY: `http://tunneluser:tunnelpass@127.0.0.1:${proxyPort}`,
    NO_PROXY: '',
  };

  // 1. Unresolvable DNS host (`tunnel-only.test`) MUST succeed end-to-end strictly via CONNECT tunnel
  const res = await fetchWithNetPolicy(
    'https://tunnel-only.test/secret-data',
    { headers: { 'X-Client': 'hm-237' } },
    { env, timeoutMs: 4000, tlsCa: certWithDnsAndIp.cert }
  );
  assert.equal(res.ok, true);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.deepEqual(data, { tunneled: true, path: '/secret-data', sawProxyAuth: false });
  assert.equal(connectTargets[0].url, 'tunnel-only.test:443');
  assert.ok(connectTargets[0].proxyAuth?.startsWith('Basic '));
  assert.equal(originHits[0].proxyAuth, null, 'Origin HTTPS server must NEVER receive Proxy-Authorization');
  assert.equal(originHits[0].clientHdr, 'hm-237');

  // 2. IP-literal target (`127.0.0.1`) succeeds when cert has IP SAN 127.0.0.1
  const ipOk = await fetchWithNetPolicy(
    `https://127.0.0.1:${tlsPort}/ip-check`,
    {},
    { env, timeoutMs: 4000, tlsCa: certWithDnsAndIp.cert }
  );
  assert.equal(ipOk.ok, true);
  assert.equal((await ipOk.json()).tunneled, true);

  // 3. IP-literal target (`127.0.0.1`) MUST reject cert with only DNS:localhost (verifying IP SAN, not localhost!)
  await assert.rejects(
    () =>
      fetchWithNetPolicy(
        `https://127.0.0.1:${tlsNoIpSanPort}/ip-check`,
        {},
        { env, timeoutMs: 4000, tlsCa: certLocalhostOnly.cert }
      ),
    (err) => {
      const msg = String(err?.message || '');
      assert.match(msg, /IP|altname|certificate|match/i);
      assert.ok(!msg.includes('tunnelpass'), 'TLS error must never leak proxy password');
      return true;
    }
  );

  // 4. refreshRemoteRegistry enforces 512 KiB cap during proxied download with registry-specific error
  const cacheDir = createTempDir(t, 'hm-237-reg-cap-');
  const oversizedRes = await fetchWithNetPolicy(
    'https://tunnel-only.test/oversized-registry.json',
    {},
    { env, timeoutMs: 4000, maxBytes: 512 * 1024, tlsCa: certWithDnsAndIp.cert }
  );
  await assert.rejects(
    () => oversizedRes.text(),
    (err) => {
      assert.equal(err?.code, 'ERR_RESPONSE_TOO_LARGE');
      return true;
    }
  );
  // Also verify refreshRemoteRegistry maps ERR_RESPONSE_TOO_LARGE to its canonical error string
  const regOversized = await refreshRemoteRegistry({
    force: true,
    registryUrl: 'https://tunnel-only.test/oversized-registry.json',
    cacheDir,
    env: {},
    fetchFn: async () => {
      const err = new Error('Response exceeded 524288 byte limit');
      err.code = 'ERR_RESPONSE_TOO_LARGE';
      throw err;
    },
  });
  assert.equal(regOversized.ok, false);
  assert.equal(regOversized.error, 'Registry response exceeded 512 KB limit');
});

test('#237 regression (HIGH #2): direct fetch keeps timeout and external AbortSignal active until body settles', async (t) => {
  const hangingSockets = new Set();
  const { baseUrl } = await startHttpServer(t, (req, res) => {
    if (req.url === '/stall-body') {
      hangingSockets.add(res.socket);
      res.socket?.once('close', () => hangingSockets.delete(res.socket));
      res.writeHead(200, { 'Content-Type': 'text/plain', Connection: 'close' });
      res.flushHeaders();
      res.write('partial-chunk-');
      // Intentionally never end the body
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain', Connection: 'close' });
    res.end('complete-body');
  });
  t.after(() => {
    for (const sock of hangingSockets) sock.destroy();
    hangingSockets.clear();
  });

  // 1. Timeout must abort mid-body stall even though headers arrived immediately
  const tStart = Date.now();
  const res1 = await fetchWithNetPolicy(`${baseUrl}/stall-body`, {}, { env: {}, timeoutMs: 180 });
  assert.equal(res1.status, 200);
  await assert.rejects(() => res1.text(), (err) => err instanceof Error);
  assert.ok(Date.now() - tStart < 2000, 'Direct body-stall timeout must abort promptly');

  // 2. External AbortSignal must abort mid-body stall and detach listener cleanly
  const ctrl = new AbortController();
  const res2 = await fetchWithNetPolicy(`${baseUrl}/stall-body`, { signal: ctrl.signal }, { env: {}, timeoutMs: 5000 });
  assert.equal(res2.status, 200);
  setTimeout(() => ctrl.abort(new Error('cancel-body')), 50);
  const aStart = Date.now();
  await assert.rejects(() => res2.text(), (err) => err instanceof Error);
  assert.ok(Date.now() - aStart < 2000);
  assert.equal(getEventListeners(ctrl.signal, 'abort').length, 0, 'Abort listener must be detached after body abort');

  // 3. Normal body read detaches external AbortSignal listener on completion
  const ctrlOk = new AbortController();
  const res3 = await fetchWithNetPolicy(`${baseUrl}/ok`, { signal: ctrlOk.signal }, { env: {}, timeoutMs: 5000 });
  assert.equal(await res3.text(), 'complete-body');
  assert.equal(getEventListeners(ctrlOk.signal, 'abort').length, 0, 'Abort listener must be detached after body read');
});

test('#237 regression (HIGH #3 + LOW #12): redirect from NO_PROXY direct host re-evaluates proxy policy, and 303 preserves HEAD', async (t) => {
  const { port: directPort, baseUrl: directBase } = await startHttpServer(t, (req, res) => {
    if (req.url === '/redirect-out') {
      res.writeHead(302, { Location: 'http://public-after-direct.example/done', Connection: 'close' });
      res.end('redirecting');
      return;
    }
    res.writeHead(404, { Connection: 'close' });
    res.end();
  });

  const proxyRequests = [];
  const { port: proxyPort } = await startHttpServer(t, (req, res) => {
    proxyRequests.push({ method: req.method, url: req.url });
    if (req.url === 'http://public-after-direct.example/done') {
      res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ reachedViaProxy: true }));
      return;
    }
    if (req.url === 'http://see-other.example/start') {
      res.writeHead(303, { Location: 'http://see-other.example/end', Connection: 'close' });
      res.end();
      return;
    }
    if (req.url === 'http://see-other.example/end') {
      res.writeHead(200, { 'X-Method': req.method, Connection: 'close' });
      res.end(req.method === 'HEAD' ? undefined : 'ok');
      return;
    }
    res.writeHead(404, { Connection: 'close' });
    res.end();
  });

  const env = {
    HTTP_PROXY: `http://127.0.0.1:${proxyPort}`,
    NO_PROXY: `127.0.0.1:${directPort}`,
  };

  // 1. Direct (NO_PROXY) -> 302 -> non-bypassed public host MUST route hop 2 through HTTP_PROXY
  const redirected = await fetchWithNetPolicy(`${directBase}/redirect-out`, {}, { env, timeoutMs: 3000 });
  assert.equal(redirected.ok, true);
  assert.deepEqual(await redirected.json(), { reachedViaProxy: true });
  assert.equal(proxyRequests.length, 1);
  assert.equal(proxyRequests[0].url, 'http://public-after-direct.example/done');

  // 2. 303 See Other preserves HEAD and rewrites POST to GET
  proxyRequests.length = 0;
  const head303 = await fetchWithNetPolicy('http://see-other.example/start', { method: 'HEAD' }, { env, timeoutMs: 3000 });
  assert.equal(head303.status, 200);
  assert.equal(head303.headers.get('x-method'), 'HEAD');
  assert.equal(proxyRequests[1].method, 'HEAD');

  proxyRequests.length = 0;
  const post303 = await fetchWithNetPolicy(
    'http://see-other.example/start',
    { method: 'POST', body: 'payload' },
    { env, timeoutMs: 3000 }
  );
  assert.equal(post303.status, 200);
  assert.equal(post303.headers.get('x-method'), 'GET');
  assert.equal(proxyRequests[1].method, 'GET');
});

test('#237 regression (MED #6 + MED #11): decodes gzip/deflate/br with zip-bomb cap and honors explicit fetchFn over ambient proxy env', async (t) => {
  const payload = JSON.stringify({ decoded: true, msg: 'hello compressed world' });
  const bombPayload = Buffer.alloc(16 * 1024, 0x41);

  const { port: proxyPort } = await startHttpServer(t, (req, res) => {
    if (req.url === 'http://enc.example/gzip') {
      const gz = zlib.gzipSync(payload);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip', 'Content-Length': String(gz.length), Connection: 'close' });
      res.end(gz);
      return;
    }
    if (req.url === 'http://enc.example/deflate') {
      const df = zlib.deflateSync(payload);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'deflate', Connection: 'close' });
      res.end(df);
      return;
    }
    if (req.url === 'http://enc.example/br') {
      const br = zlib.brotliCompressSync(payload);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'br', Connection: 'close' });
      res.end(br);
      return;
    }
    if (req.url === 'http://enc.example/bomb') {
      const gzBomb = zlib.gzipSync(bombPayload);
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Encoding': 'gzip', Connection: 'close' });
      res.end(gzBomb);
      return;
    }
    res.writeHead(404, { Connection: 'close' });
    res.end();
  });

  const env = { HTTP_PROXY: `http://127.0.0.1:${proxyPort}` };

  for (const enc of ['gzip', 'deflate', 'br']) {
    const res = await fetchWithNetPolicy(`http://enc.example/${enc}`, {}, { env, timeoutMs: 3000 });
    assert.equal(res.ok, true, `Expected ${enc} response ok`);
    assert.equal(res.headers.get('content-encoding'), null, `Decoded ${enc} response must strip content-encoding`);
    assert.equal(res.headers.get('content-length'), null, `Decoded ${enc} response must strip stale content-length`);
    assert.deepEqual(await res.json(), { decoded: true, msg: 'hello compressed world' });
  }

  // Zip-bomb defense: small gzipped body expanding past maxBytes MUST reject with ERR_RESPONSE_TOO_LARGE
  const bombRes = await fetchWithNetPolicy('http://enc.example/bomb', {}, { env, timeoutMs: 3000, maxBytes: 1024 });
  await assert.rejects(
    () => bombRes.text(),
    (err) => {
      assert.equal(err?.code, 'ERR_RESPONSE_TOO_LARGE');
      return true;
    }
  );

  // Explicit fetchFn MUST be honored even when HTTPS_PROXY is set in env
  let customCalled = 0;
  const customRes = await fetchWithNetPolicy(
    'https://api.github.com/custom-mock',
    {},
    {
      env: { HTTPS_PROXY: 'http://127.0.0.1:1' },
      fetchFn: async () => {
        customCalled += 1;
        return new Response(JSON.stringify({ mocked: true }), { status: 200 });
      },
    }
  );
  assert.equal(customCalled, 1);
  assert.deepEqual(await customRes.json(), { mocked: true });
});

// ═════════════════════════════════════════════════════════════════════════════
// 6. Codex Round 2 adversarial review regression tests
// ═════════════════════════════════════════════════════════════════════════════

test('#237 regression (R2 HIGH #1): IP-addressed HTTPS proxy verifies proxy IP SAN (servername: "") instead of destination Host header', async (t) => {
  // Cert with IP SAN 127.0.0.1 ONLY (no DNS:dest-host.example!)
  const ipProxyCert = generateSelfSignedTlsCert({
    commonName: '127.0.0.1',
    dnsNames: [],
    ipv4Addresses: ['127.0.0.1'],
  });
  // Cert with DNS:dest-host.example ONLY (NO IP SAN 127.0.0.1!)
  const wrongDnsCert = generateSelfSignedTlsCert({
    commonName: 'dest-host.example',
    dnsNames: ['dest-host.example'],
    ipv4Addresses: [],
  });
  // Cert for the tunneled destination origin
  const originCert = generateSelfSignedTlsCert({
    commonName: 'tunnel-dest.example',
    dnsNames: ['tunnel-dest.example'],
    ipv4Addresses: [],
  });

  const { port: originTlsPort } = await startHttpsServer(t, originCert, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
    res.end(JSON.stringify({ origin: 'tunnel-dest', path: req.url }));
  });

  const tunnelSockets = new Set();
  t.after(() => {
    for (const sock of tunnelSockets) sock.destroy();
    tunnelSockets.clear();
  });

  const { server: httpsProxyServer, port: httpsProxyPort } = await startHttpsServer(t, ipProxyCert, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
    res.end(JSON.stringify({ viaHttpsProxy: true, url: req.url, host: req.headers.host }));
  });
  httpsProxyServer.on('connect', (_req, clientSocket, head) => {
    tunnelSockets.add(clientSocket);
    clientSocket.once('close', () => tunnelSockets.delete(clientSocket));
    const upstream = net.connect(originTlsPort, '127.0.0.1', () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    tunnelSockets.add(upstream);
    upstream.once('close', () => {
      tunnelSockets.delete(upstream);
      clientSocket.destroy();
    });
    clientSocket.once('close', () => upstream.destroy());
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });

  const { port: badProxyPort } = await startHttpsServer(t, wrongDnsCert, (_req, res) => {
    res.writeHead(200, { Connection: 'close' });
    res.end('should-never-trust-dest-host-cert');
  });

  const combinedCa = [ipProxyCert.cert, wrongDnsCert.cert, originCert.cert];

  // 1. HTTP target via https://127.0.0.1:<port> proxy succeeds against proxy's IP SAN (not Host: dest-host.example)
  const httpOverHttpsProxy = await fetchWithNetPolicy(
    'http://dest-host.example/hello',
    {},
    {
      env: { HTTP_PROXY: `https://127.0.0.1:${httpsProxyPort}` },
      timeoutMs: 4000,
      tlsCa: combinedCa,
    }
  );
  assert.equal(httpOverHttpsProxy.ok, true);
  assert.deepEqual(await httpOverHttpsProxy.json(), {
    viaHttpsProxy: true,
    url: 'http://dest-host.example/hello',
    host: 'dest-host.example',
  });

  // 2. HTTPS target via CONNECT over https://127.0.0.1:<port> proxy succeeds cleanly
  const httpsOverHttpsProxy = await fetchWithNetPolicy(
    'https://tunnel-dest.example/nested',
    {},
    {
      env: { HTTPS_PROXY: `https://127.0.0.1:${httpsProxyPort}` },
      timeoutMs: 4000,
      tlsCa: combinedCa,
    }
  );
  assert.equal(httpsOverHttpsProxy.ok, true);
  assert.deepEqual(await httpsOverHttpsProxy.json(), {
    origin: 'tunnel-dest',
    path: '/nested',
  });

  // 3. Negative check: HTTPS proxy on 127.0.0.1 presenting a cert for DNS:dest-host.example (no IP SAN 127.0.0.1) MUST reject!
  await assert.rejects(
    () =>
      fetchWithNetPolicy(
        'http://dest-host.example/hello',
        {},
        {
          env: { HTTP_PROXY: `https://127.0.0.1:${badProxyPort}` },
          timeoutMs: 4000,
          tlsCa: combinedCa,
        }
      ),
    /IP|altname|certificate|match/i
  );
});

test('#237 regression (R2 MED #2, #4, #7): strips Proxy-Authorization on direct fetch, ignores oversized redirect bodies, validates proxied body types', async (t) => {
  const seenDirect = [];
  const { baseUrl: directBase } = await startHttpServer(t, (req, res) => {
    seenDirect.push({ proxyAuth: req.headers['proxy-authorization'] || null });
    res.writeHead(200, { 'Content-Type': 'text/plain', Connection: 'close' });
    res.end('ok');
  });

  // MED #2: direct no-proxy fast path strips Proxy-Authorization
  const directRes = await fetchWithNetPolicy(
    `${directBase}/no-proxy-auth`,
    { headers: { 'Proxy-Authorization': 'Basic c2VjcmV0' } },
    { env: {}, timeoutMs: 3000 }
  );
  assert.equal(await directRes.text(), 'ok');
  assert.equal(seenDirect[0].proxyAuth, null, 'Direct fetch must strip Proxy-Authorization');

  const seenProxyBodies = [];
  const { port: proxyPort } = await startHttpServer(t, (req, res) => {
    if (req.url === 'http://big-redir.example/start') {
      const bigHtml = 'X'.repeat(8192);
      res.writeHead(302, {
        Location: 'http://big-redir.example/final',
        'Content-Length': String(bigHtml.length),
        Connection: 'close',
      });
      res.end(bigHtml);
      return;
    }
    if (req.url === 'http://big-redir.example/final') {
      res.writeHead(200, { 'Content-Type': 'text/plain', Connection: 'close' });
      res.end('followed-cleanly');
      return;
    }
    if (req.url === 'http://form.example/submit') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        seenProxyBodies.push({
          contentType: req.headers['content-type'] || null,
          body: Buffer.concat(chunks).toString('utf8'),
        });
        res.writeHead(200, { 'Content-Type': 'text/plain', Connection: 'close' });
        res.end('submitted');
      });
      return;
    }
    res.writeHead(404, { Connection: 'close' });
    res.end();
  });

  const env = { HTTP_PROXY: `http://127.0.0.1:${proxyPort}` };

  // MED #4: oversized 302 body (8 KiB) must NOT trigger maxBytes (512 B) when redirect:'follow'
  const redirRes = await fetchWithNetPolicy(
    'http://big-redir.example/start',
    {},
    { env, timeoutMs: 3000, maxBytes: 512 }
  );
  assert.equal(redirRes.ok, true);
  assert.equal(redirRes.redirected, true);
  assert.equal(await redirRes.text(), 'followed-cleanly');

  // MED #7: URLSearchParams supported with default content-type; Blob/FormData throw TypeError before dialing proxy
  const formRes = await fetchWithNetPolicy(
    'http://form.example/submit',
    { method: 'POST', body: new URLSearchParams({ a: '1', b: 'two' }) },
    { env, timeoutMs: 3000 }
  );
  assert.equal(await formRes.text(), 'submitted');
  assert.equal(seenProxyBodies.length, 1);
  assert.equal(seenProxyBodies[0].body, 'a=1&b=two');
  assert.match(seenProxyBodies[0].contentType, /application\/x-www-form-urlencoded/i);

  const hitsBefore = seenProxyBodies.length;
  await assert.rejects(
    () => fetchWithNetPolicy('http://form.example/submit', { method: 'POST', body: new Blob(['abc']) }, { env, timeoutMs: 3000 }),
    TypeError
  );
  await assert.rejects(
    () => fetchWithNetPolicy('http://form.example/submit', { method: 'POST', body: new FormData() }, { env, timeoutMs: 3000 }),
    TypeError
  );
  assert.equal(seenProxyBodies.length, hitsBefore, 'Unsupported body types must fail before opening a proxied request');
});

test('#237 regression (R2 MED #5, #6, #8 + LOW #9): stream-owned cleanup, direct maxRedirects + redirected:true, and mocked globalThis.fetch isolation', async (t) => {
  const { baseUrl } = await startHttpServer(t, (req, res) => {
    if (req.url === '/chunked-two-step') {
      res.writeHead(200, { 'Content-Type': 'text/plain', Connection: 'close' });
      res.write('part1-');
      setTimeout(() => {
        if (!res.writableEnded) res.end('part2');
      }, 60);
      return;
    }
    if (req.url === '/redir-to-204') {
      res.writeHead(302, { Location: `${baseUrl}/empty-204`, Connection: 'close' });
      res.end();
      return;
    }
    if (req.url === '/empty-204') {
      res.writeHead(204, { Connection: 'close' });
      res.end();
      return;
    }
    res.writeHead(404, { Connection: 'close' });
    res.end();
  });

  // MED #6: 2nd rejected text() call does NOT cancel in-flight 1st read or prematurely detach deadline
  const ctrl = new AbortController();
  const slowRes = await fetchWithNetPolicy(`${baseUrl}/chunked-two-step`, { signal: ctrl.signal }, { env: {}, timeoutMs: 3000 });
  const firstRead = slowRes.text();
  await assert.rejects(() => slowRes.text(), TypeError);
  assert.equal(await firstRead, 'part1-part2');
  assert.equal(getEventListeners(ctrl.signal, 'abort').length, 0, 'Stream completion must detach external abort listener');

  // MED #8: explicit maxRedirects enforced even with no proxy configured
  await assert.rejects(
    () => fetchWithNetPolicy(`${baseUrl}/redir-to-204`, {}, { env: {}, maxRedirects: 0, timeoutMs: 3000 }),
    /Maximum redirect limit/i
  );

  // LOW #9: final direct hop preserves redirected: true even for bodyless 204
  const final204 = await fetchWithNetPolicy(`${baseUrl}/redir-to-204`, {}, { env: {}, maxRedirects: 2, timeoutMs: 3000 });
  assert.equal(final204.status, 204);
  assert.equal(final204.redirected, true);
  assert.equal(final204.url, `${baseUrl}/empty-204`);

  // R3 HIGH #1: wrapping globalThis.fetch MUST NOT disable configured HTTP_PROXY routing!
  const { port: wrapProxyPort } = await startHttpServer(t, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
    res.end(JSON.stringify({ proxied: true, url: req.url }));
  });
  const origFetch = globalThis.fetch;
  let wrapperHits = 0;
  try {
    globalThis.fetch = async (...args) => {
      wrapperHits += 1;
      return origFetch(...args);
    };
    const proxiedDespiteWrapper = await fetchWithNetPolicy(
      'http://wrapped-global.example/test',
      {},
      { env: { HTTP_PROXY: `http://127.0.0.1:${wrapProxyPort}` }, timeoutMs: 3000 }
    );
    assert.equal(wrapperHits, 0, 'Configured HTTP_PROXY must route via proxy even when globalThis.fetch is wrapped');
    assert.deepEqual(await proxiedDespiteWrapper.json(), {
      proxied: true,
      url: 'http://wrapped-global.example/test',
    });
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// 7. CLI --timeout / HM_TIMEOUT integration, help, completions, & debug logging
// ═════════════════════════════════════════════════════════════════════════════

function runHmCli(args, { tempDir, env = {} } = {}) {
  const homeDir = path.join(tempDir, 'home');
  const localAppData = path.join(tempDir, 'localappdata');
  const appData = path.join(tempDir, 'appdata');
  const cfgDir = path.join(tempDir, 'cfg');
  for (const d of [homeDir, localAppData, appData, cfgDir]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const childEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    const upper = k.toUpperCase();
    if (
      upper.startsWith('HM_') ||
      upper === 'HTTP_PROXY' ||
      upper === 'HTTPS_PROXY' ||
      upper === 'ALL_PROXY' ||
      upper === 'NO_PROXY' ||
      upper === 'DEBUG'
    ) {
      continue;
    }
    childEnv[k] = v;
  }
  childEnv.HOME = homeDir;
  childEnv.USERPROFILE = homeDir;
  childEnv.LOCALAPPDATA = localAppData;
  childEnv.APPDATA = appData;
  childEnv.XDG_CONFIG_HOME = cfgDir;
  childEnv.XDG_CACHE_HOME = localAppData;
  childEnv.HM_CONFIG_DIR = cfgDir;
  childEnv.NO_COLOR = '1';
  Object.assign(childEnv, env);

  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    cwd: REPO_ROOT,
    env: childEnv,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 15_000,
  });
}

test('#237 CLI wiring: --timeout registered in GLOBAL_FLAGS, parseCliArgs, createCliContext, help, and shell completions', () => {
  assert.equal(setDefaultNetworkTimeoutMs, setDefaultCliTimeoutMs);
  assert.ok(GLOBAL_FLAGS.includes('--timeout'), 'GLOBAL_FLAGS must include --timeout');
  assert.ok(GLOBAL_FLAG_SET.has('--timeout'), 'GLOBAL_FLAG_SET must include --timeout');
  assert.ok(ROOT_ALLOWED_FLAGS.has('--timeout'), 'ROOT_ALLOWED_FLAGS must include --timeout');
  assert.equal(typeof FLAG_DESCRIPTIONS['--timeout'], 'string');

  const p1 = parseCliArgs(['status', '--timeout', '5s']);
  assert.equal(p1.flags.has('--timeout'), true);
  assert.equal(p1.cliTimeoutOverride, '5s');
  assert.equal(p1.cliArgError, null);
  assert.equal(createCliContext(p1).cliTimeoutOverride, '5s');

  const p2 = parseCliArgs(['--timeout=500ms', 'status']);
  assert.equal(p2.cmd, 'status');
  assert.equal(p2.cliTimeoutOverride, '500ms');
  assert.equal(p2.cliArgError, null);

  const pNeg = parseCliArgs(['status', '--timeout', '-5s']);
  assert.equal(pNeg.cliTimeoutOverride, '-5s');
  assert.equal(pNeg.cliArgError, null);

  const pMissing = parseCliArgs(['status', '--timeout']);
  assert.match(pMissing.cliArgError || '', /--timeout/);

  const pMissingBeforeFlag = parseCliArgs(['status', '--timeout', '--json']);
  assert.match(pMissingBeforeFlag.cliArgError || '', /--timeout/);

  const pEmptyEq = parseCliArgs(['status', '--timeout=']);
  assert.match(pEmptyEq.cliArgError || '', /--timeout/);

  for (const [label, script] of [
    ['pwsh', generatePwshCompletion()],
    ['bash', generateBashCompletion()],
    ['zsh', generateZshCompletion()],
  ]) {
    assert.ok(script.includes('--timeout'), `${label} completion must include --timeout`);
    assert.ok(script.includes('10s') && script.includes('2m'), `${label} completion must include duration hints`);
  }
});

test('#237 CLI subprocess: valid --timeout (5s, 500ms, 2m), --timeout overrides HM_TIMEOUT, help/completions, and exit-2 validation errors', (t) => {
  const tempDir = createTempDir(t, 'hm-237-cli-');

  // 1. Valid --timeout forms accepted cleanly
  for (const args of [
    ['config', 'show', '--timeout', '5s'],
    ['config', 'show', '--timeout=500ms'],
    ['config', 'show', '--timeout', '2m'],
  ]) {
    const res = runHmCli(args, { tempDir });
    assert.equal(res.status, 0, `Expected exit 0 for ${args.join(' ')}: ${res.stderr}`);
  }

  // 2. --timeout overrides invalid HM_TIMEOUT when both are present
  const overrideRes = runHmCli(['config', 'show', '--timeout', '5s'], {
    tempDir,
    env: { HM_TIMEOUT: 'bogus' },
  });
  assert.equal(overrideRes.status, 0, `--timeout must override HM_TIMEOUT: ${overrideRes.stderr}`);

  // 3. Invalid HM_TIMEOUT exits 2 on normal commands, emits Error: on stderr (and JSON under --json)
  const badEnvRes = runHmCli(['config', 'show'], { tempDir, env: { HM_TIMEOUT: 'bogus' } });
  assert.equal(badEnvRes.status, 2);
  assert.match(badEnvRes.stderr, /Error:.*HM_TIMEOUT/i);

  const badEnvJson = runHmCli(['config', 'show', '--json'], { tempDir, env: { HM_TIMEOUT: 'bogus' } });
  assert.equal(badEnvJson.status, 2);
  const parsedEnvErr = JSON.parse(badEnvJson.stdout);
  assert.equal(parsedEnvErr.ok, false);
  assert.equal(parsedEnvErr.code, 'INVALID_OPTION');
  assert.match(parsedEnvErr.error, /HM_TIMEOUT/i);

  // 4. --version / --help fast paths do NOT break on ambient HM_TIMEOUT
  const verWithBadEnv = runHmCli(['--version'], { tempDir, env: { HM_TIMEOUT: 'bogus' } });
  assert.equal(verWithBadEnv.status, 0);
  assert.match(verWithBadEnv.stdout, /^hm v/);

  // 5. Invalid --timeout values and missing values exit 2 with Error: on stderr (and JSON under --json)
  for (const badArgs of [
    ['status', '--timeout', 'abc'],
    ['status', '--timeout', '0'],
    ['status', '--timeout', '-5s'],
    ['status', '--timeout'],
    ['status', '--timeout='],
  ]) {
    const res = runHmCli(badArgs, { tempDir });
    assert.equal(res.status, 2, `Expected exit 2 for ${badArgs.join(' ')}, got ${res.status}`);
    assert.match(res.stderr, /Error:/);

    const jsonRes = runHmCli([...badArgs, '--json'], { tempDir });
    assert.equal(jsonRes.status, 2, `Expected exit 2 for ${badArgs.join(' ')} --json`);
    const parsedErr = JSON.parse(jsonRes.stdout);
    assert.equal(parsedErr.ok, false);
    assert.equal(parsedErr.code, 'INVALID_OPTION');
  }

  // 6. hm --help documents --timeout, HM_TIMEOUT, and proxy env vars
  const helpRes = runHmCli(['--help'], { tempDir });
  assert.equal(helpRes.status, 0);
  assert.ok(helpRes.stdout.includes('--timeout'), 'hm --help must document --timeout');
  assert.ok(helpRes.stdout.includes('HM_TIMEOUT'), 'hm --help must document HM_TIMEOUT');
  assert.ok(helpRes.stdout.includes('HTTPS_PROXY'), 'hm --help must document HTTPS_PROXY');
  assert.ok(helpRes.stdout.includes('NO_PROXY'), 'hm --help must document NO_PROXY');

  // 7. hm completion pwsh|bash|zsh all include --timeout
  for (const shell of ['pwsh', 'bash', 'zsh']) {
    const compRes = runHmCli(['completion', shell], { tempDir });
    assert.equal(compRes.status, 0);
    assert.ok(compRes.stdout.includes('--timeout'), `hm completion ${shell} must include --timeout`);
  }
});

test('#237 debugLog: setNetworkDebugLogger logs sanitized net:request and net:error without leaking proxy credentials', async (t) => {
  const events = [];
  setNetworkDebugLogger((event, details) => events.push({ event, details }));
  t.after(() => setNetworkDebugLogger(null));

  const { port } = await startHttpServer(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain', Connection: 'close' });
    res.end('ok');
  });

  const secretPass = 'TopSecretDebugPass99';
  const res = await fetchWithNetPolicy(
    'http://debug-target.example/v1/data?token=secret_query_val',
    {},
    { env: { HTTP_PROXY: `http://dbguser:${secretPass}@127.0.0.1:${port}` }, timeoutMs: 3000 }
  );
  assert.equal(await res.text(), 'ok');

  const reqEvent = events.find((e) => e.event === 'net:request');
  assert.ok(reqEvent, 'Expected net:request debug event');
  assert.equal(reqEvent.details.url, 'http://debug-target.example/v1/data', 'Debug URL must omit query secrets');
  assert.ok(!JSON.stringify(events).includes(secretPass), 'Debug logs must never leak proxy password');
  assert.ok(!JSON.stringify(events).includes('dbguser'), 'Debug logs must never leak proxy username');
  assert.ok(!JSON.stringify(events).includes('secret_query_val'), 'Debug logs must never leak query params');

  // R3 MED #6: net:error must scrub URL passwords and query secrets even from native fetch TypeError
  events.length = 0;
  await assert.rejects(
    () => fetchWithNetPolicy('https://u:SuperSecretUrlPass@example.com/path?api_key=leak_me', {}, { env: {} }),
    (err) => {
      assert.ok(!err.message.includes('SuperSecretUrlPass'), 'Thrown error must scrub URL password');
      assert.ok(!err.message.includes('leak_me'), 'Thrown error must scrub URL query secret');
      return true;
    }
  );
  const errEvent = events.find((e) => e.event === 'net:error');
  assert.ok(errEvent, 'Expected net:error debug event');
  assert.ok(!JSON.stringify(errEvent).includes('SuperSecretUrlPass'), 'net:error must never leak URL password');
  assert.ok(!JSON.stringify(errEvent).includes('leak_me'), 'net:error must never leak URL query secret');
});

test('#237 regression (R3 MED #5, #7 + LOW #9, #10): header-time cancel on oversized 302 & stalled 401, non-native ReadableStream response, 201 CONNECT, and cursor-aware pwsh completion', async (t) => {
  const hangingSockets = new Set();
  t.after(() => {
    for (const s of hangingSockets) s.destroy();
    hangingSockets.clear();
  });

  const { port: proxyPort } = await startHttpServer(t, (req, res) => {
    if (req.url === 'http://manual-302.example/start') {
      const bigBody = 'R'.repeat(1024 * 1024);
      res.writeHead(302, {
        Location: 'http://manual-302.example/next',
        'Content-Length': String(bigBody.length),
        Connection: 'close',
      });
      res.end(bigBody);
      return;
    }
    if (req.url === 'http://stalled-401.example/api') {
      hangingSockets.add(res.socket);
      res.socket?.once('close', () => hangingSockets.delete(res.socket));
      res.writeHead(401, { 'Content-Type': 'text/plain', Connection: 'close' });
      res.flushHeaders();
      // Intentionally never end the 401 body
      return;
    }
    res.writeHead(404, { Connection: 'close' });
    res.end();
  });

  const env = { HTTP_PROXY: `http://127.0.0.1:${proxyPort}` };

  // R3 MED #5a: manual 302 with 1 MiB body can be cancelled at header time without tripping 512 B maxBytes
  const manual302 = await fetchWithNetPolicy(
    'http://manual-302.example/start',
    { redirect: 'manual' },
    { env, timeoutMs: 3000, maxBytes: 512 }
  );
  assert.equal(manual302.status, 302);
  assert.equal(manual302.headers.get('location'), 'http://manual-302.example/next');
  await manual302.body.cancel();

  // R3 MED #5b: stalled 401 body resolves at header time and cancels immediately well before timeout
  const tStart = Date.now();
  const res401 = await fetchWithNetPolicy('http://stalled-401.example/api', {}, { env, timeoutMs: 3000 });
  assert.equal(res401.status, 401);
  await res401.body.cancel();
  assert.ok(Date.now() - tStart < 1000, 'Stalled 401 must resolve at header time and cancel immediately');

  // R3 MED #7: non-native response-like object with Web ReadableStream must work via res.text()
  const customStreamRes = await fetchWithNetPolicy(
    'https://custom-stream.example/data',
    {},
    {
      env: {},
      fetchFn: async () => {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('non-native-ok'));
            controller.close();
          },
        });
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'text/plain' }),
          body: stream,
          async text() {
            throw new Error('Should read through managedStream, not locked original body');
          },
        };
      },
    }
  );
  assert.equal(await customStreamRes.text(), 'non-native-ok');

  // R3 LOW #9: CONNECT returning 201 Created (any 2xx) establishes tunnel cleanly
  const cert201 = generateSelfSignedTlsCert({
    commonName: 'connect-201.test',
    dnsNames: ['connect-201.test'],
  });
  const { port: tls201Port } = await startHttpsServer(t, cert201, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
    res.end(JSON.stringify({ connectStatus: 201 }));
  });
  const tunnelSockets = new Set();
  t.after(() => {
    for (const s of tunnelSockets) s.destroy();
    tunnelSockets.clear();
  });
  const { port: proxy201Port } = await startHttpServer(
    t,
    (_req, res) => {
      res.writeHead(405, { Connection: 'close' });
      res.end();
    },
    (_req, clientSocket, head) => {
      tunnelSockets.add(clientSocket);
      clientSocket.once('close', () => tunnelSockets.delete(clientSocket));
      const upstream = net.connect(tls201Port, '127.0.0.1', () => {
        clientSocket.write('HTTP/1.1 201 Created\r\n\r\n');
        if (head && head.length > 0) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      tunnelSockets.add(upstream);
      upstream.once('close', () => {
        tunnelSockets.delete(upstream);
        clientSocket.destroy();
      });
      clientSocket.once('close', () => upstream.destroy());
      upstream.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => upstream.destroy());
    }
  );
  const res201 = await fetchWithNetPolicy(
    'https://connect-201.test/ping',
    {},
    { env: { HTTPS_PROXY: `http://127.0.0.1:${proxy201Port}` }, timeoutMs: 4000, tlsCa: cert201.cert }
  );
  assert.equal(res201.status, 200);
  assert.deepEqual(await res201.json(), { connectStatus: 201 });

  // R3 LOW #10: PowerShell completion uses $cursorPosition rather than trailing tokens
  const pwshScript = generatePwshCompletion();
  assert.ok(pwshScript.includes('$cursorPosition') && pwshScript.includes('EndOffset'), 'pwsh completion must use $cursorPosition');
});

test('#237 regression (R4 HIGH #1 + MED #2-#6): fail-closed invalid proxy, scheme/userinfo rejection, IPv6 URL error scrubbing, stalled injected ReadableStream abort, and explicit env:{} direct isolation', async (t) => {
  // R4 HIGH #1: unparseable/disallowed configured proxy MUST fail closed instead of silently going direct
  let directHits = 0;
  const { baseUrl } = await startHttpServer(t, (_req, res) => {
    directHits += 1;
    res.writeHead(200, { Connection: 'close' });
    res.end('should-not-bypass');
  });

  for (const badProxy of ['proxy.corp:8080', 'socks5://secretuser:secretpass@proxy.corp:1080', 'file:///etc/passwd']) {
    await assert.rejects(
      () => fetchWithNetPolicy(`${baseUrl}/direct`, {}, { env: { HTTP_PROXY: badProxy }, timeoutMs: 2000 }),
      (err) => {
        assert.match(err.message, /Invalid proxy URL/i);
        assert.ok(!err.message.includes('secretpass'), 'Fail-closed proxy error must never leak credentials');
        return true;
      }
    );
  }
  assert.equal(directHits, 0, 'Invalid configured proxy must fail closed with zero direct requests');

  // R4 MED #2: reject unsupported initial URL scheme (ftp:, file:) even when proxy is configured
  await assert.rejects(
    () => fetchWithNetPolicy('ftp://files.example/pub', {}, { env: { HTTP_PROXY: baseUrl }, timeoutMs: 2000 }),
    TypeError
  );
  assert.equal(directHits, 0);

  // R4 MED #3: reject origin URLs with embedded credentials (both initial and redirect)
  await assert.rejects(
    () => fetchWithNetPolicy('https://user:pass@api.github.com/repos', {}, { env: { HTTPS_PROXY: baseUrl }, timeoutMs: 2000 }),
    TypeError
  );
  const { port: credRedirProxy } = await startHttpServer(t, (_req, res) => {
    res.writeHead(302, { Location: 'http://user:pass@dest.example/secret', Connection: 'close' });
    res.end();
  });
  await assert.rejects(
    () => fetchWithNetPolicy('http://origin.example/start', {}, { env: { HTTP_PROXY: `http://127.0.0.1:${credRedirProxy}` }, timeoutMs: 2000 }),
    TypeError
  );

  // R4 MED #4: IPv6 credentialed URL with query string is scrubbed completely in error & net:error
  const dbgEvents = [];
  setNetworkDebugLogger((ev, details) => dbgEvents.push({ ev, details }));
  t.after(() => setNetworkDebugLogger(null));
  await assert.rejects(
    () =>
      fetchWithNetPolicy(
        'https://[::1]:8443/v1/reg?sig=top_secret_ipv6_sig',
        {},
        {
          env: {},
          fetchFn: async (u) => {
            throw new Error(`Failed to fetch ${u}`);
          },
        }
      ),
    (err) => {
      assert.ok(!err.message.includes('top_secret_ipv6_sig'), `IPv6 URL query leaked in error: ${err.message}`);
      return true;
    }
  );
  const ipv6ErrEvent = dbgEvents.find((e) => e.ev === 'net:error');
  assert.ok(ipv6ErrEvent);
  assert.ok(!JSON.stringify(ipv6ErrEvent).includes('top_secret_ipv6_sig'), 'net:error must scrub IPv6 URL query');

  // R4 MED #5: stalled ReadableStream returned by injected fetchFn MUST reject promptly on timeoutMs
  let sourceCancelled = false;
  const stalledRes = await fetchWithNetPolicy(
    'https://injected-stall.example/stream',
    {},
    {
      env: {},
      timeoutMs: 150,
      fetchFn: async () => {
        const stream = new ReadableStream({
          pull() {
            return new Promise(() => {}); // stalls forever
          },
          cancel() {
            sourceCancelled = true;
          },
        });
        return new Response(stream, { status: 200 });
      },
    }
  );
  const stallStart = Date.now();
  await assert.rejects(() => stalledRes.text(), (err) => err instanceof Error);
  assert.ok(Date.now() - stallStart < 1500, 'Injected stalled ReadableStream must abort at timeoutMs');
  assert.equal(sourceCancelled, true, 'Abort must cancel underlying source reader');

  // R4 MED #6: explicit env:{} connects directly via Node HTTP even if ambient process.env.HTTP_PROXY is set
  const prevAmbientProxy = process.env.HTTP_PROXY;
  const hadAmbientProxy = Object.hasOwn(process.env, 'HTTP_PROXY');
  try {
    process.env.HTTP_PROXY = 'http://127.0.0.1:1';
    const directRes = await fetchWithNetPolicy(`${baseUrl}/direct-explicit`, {}, { env: {}, timeoutMs: 2000 });
    assert.equal(directRes.status, 200);
    assert.equal(await directRes.text(), 'should-not-bypass');
  } finally {
    if (hadAmbientProxy) process.env.HTTP_PROXY = prevAmbientProxy;
    else delete process.env.HTTP_PROXY;
  }
});

test('#237 regression (R5 HIGH #1, #2 + MED #3 + LOW #5): scheme-less credentialed proxy redaction, NODE_USE_ENV_PROXY HTTPS fallback, whitespace NO_PROXY, and locked-body cleanup', async () => {
  // R5 HIGH #1: scheme-less credentialed proxy `alice:SuperSecret@proxy.corp:8080` MUST NOT echo password in redactProxyUrl or error
  const schemeless = 'alice:SuperSecretPass99@proxy.corp:8080';
  assert.equal(redactProxyUrl(schemeless), '<redacted-invalid-proxy-url>');
  await assert.rejects(
    () => fetchWithNetPolicy('https://api.github.com/repos', {}, { env: { HTTPS_PROXY: schemeless }, timeoutMs: 2000 }),
    (err) => {
      assert.match(err.message, /<redacted-invalid-proxy-url>/);
      assert.ok(!err.message.includes('SuperSecretPass99'), `Password leaked in invalid proxy error: ${err.message}`);
      assert.ok(!err.message.includes('alice'), `Username leaked in invalid proxy error: ${err.message}`);
      return true;
    }
  );

  // R5 HIGH #2: NODE_USE_ENV_PROXY=1 preserves Node's HTTP_PROXY fallback for HTTPS requests
  assert.equal(
    resolveProxyUrl('https://api.github.com/repos', {
      HTTP_PROXY: 'http://corp-proxy:8080',
      NODE_USE_ENV_PROXY: '1',
    }),
    'http://corp-proxy:8080/'
  );
  assert.equal(
    resolveProxyUrl('https://api.github.com/repos', {
      HTTP_PROXY: 'http://corp-proxy:8080',
    }),
    null
  );

  // R5 MED #3: whitespace-separated NO_PROXY entries are recognized cleanly
  assert.equal(shouldBypassProxy('https://registry.internal/v1', 'localhost registry.internal\t.corp.local'), true);
  assert.equal(shouldBypassProxy('https://public.example/v1', 'localhost registry.internal'), false);

  // R6 HIGH #1: NODE_OPTIONS=--use-env-proxy enables HTTP_PROXY fallback for HTTPS (and --no-use-env-proxy disables it)
  assert.equal(
    resolveProxyUrl('https://api.github.com/repos', {
      HTTP_PROXY: 'http://corp-proxy:8080',
      NODE_OPTIONS: '--max-old-space-size=4096 --use-env-proxy',
    }),
    'http://corp-proxy:8080/'
  );
  assert.equal(
    resolveProxyUrl('https://api.github.com/repos', {
      HTTP_PROXY: 'http://corp-proxy:8080',
      NODE_OPTIONS: '--use-env-proxy --no-use-env-proxy',
    }),
    null
  );

  // R6 HIGH #2: explicit empty lowercase no_proxy='' overrides uppercase NO_PROXY='*'
  assert.equal(
    resolveProxyUrl('https://api.github.com/repos', {
      HTTPS_PROXY: 'http://corp-proxy:8443',
      NO_PROXY: '*',
      no_proxy: '',
    }),
    'http://corp-proxy:8443/'
  );

  // R6 MED #3: port-qualified wildcard NO_PROXY=*:443 bypasses port 443 only
  assert.equal(shouldBypassProxy('https://api.github.com/repos', '*:443'), true);
  assert.equal(shouldBypassProxy('https://api.github.com:8443/repos', '*:443'), false);
  assert.equal(shouldBypassProxy('http://example.com/repos', '*:443'), false);

  // R7 MED #5: NO_PROXY ports compared numerically (leading zeros normalized)
  assert.equal(shouldBypassProxy('https://corp.example/api', 'corp.example:00443'), true);
  assert.equal(shouldBypassProxy('http://corp.example/api', 'corp.example:00080'), true);
  assert.equal(shouldBypassProxy('https://corp.example/api', 'corp.example:00000'), false);

  // R7 HIGH #2 + R8 MED #2 + LOW #6: Map & one-shot iterator headers preserve ordinary headers, strip Proxy-Authorization, and drain body
  let seenHeaders = null;
  const mapRes = await fetchWithNetPolicy(
    'https://origin.example/map-headers',
    { headers: new Map([['Proxy-Authorization', 'Basic c2VjcmV0'], ['X-Keep', 'yes']]) },
    {
      env: {},
      fetchFn: async (_u, init) => {
        seenHeaders = new Headers(init?.headers);
        return new Response(null, { status: 204 });
      },
    }
  );
  assert.equal(mapRes.status, 204);
  assert.equal(seenHeaders.get('proxy-authorization'), null, 'Map Proxy-Authorization must be stripped on direct fetch');
  assert.equal(seenHeaders.get('x-keep'), 'yes');

  // R8 MED #2: one-shot iterator without Proxy-Authorization must NOT be dropped/exhausted
  let seenIterHeaders = null;
  const oneShotIter = new Headers({ Authorization: 'Bearer keep-token', 'X-Trace': '123' }).entries();
  const iterRes = await fetchWithNetPolicy(
    'https://origin.example/iter-headers',
    { headers: oneShotIter },
    {
      env: {},
      fetchFn: async (_u, init) => {
        seenIterHeaders = new Headers(init?.headers);
        return new Response(null, { status: 204 });
      },
    }
  );
  assert.equal(iterRes.status, 204);
  assert.equal(seenIterHeaders.get('authorization'), 'Bearer keep-token');
  assert.equal(seenIterHeaders.get('x-trace'), '123');

  // R8 HIGH #1: quoted and underscore NODE_OPTIONS spellings (`"--use-env-proxy"`, `--use_env_proxy`) honored
  assert.equal(
    resolveProxyUrl('https://api.github.com/repos', {
      HTTP_PROXY: 'http://quoted-proxy:8080',
      NODE_OPTIONS: '"--use-env-proxy"',
    }),
    'http://quoted-proxy:8080/'
  );
  assert.equal(
    resolveProxyUrl('https://api.github.com/repos', {
      HTTP_PROXY: 'http://underscore-proxy:8080',
      NODE_OPTIONS: '--use_env_proxy',
    }),
    'http://underscore-proxy:8080/'
  );

  // R7 HIGH #1 + R8 MED #4 + R9 LOW #5: CLI --use-env-proxy overrides conflicting NODE_OPTIONS=--no-use-env-proxy
  if (process.allowedNodeEnvironmentFlags?.has?.('--use-env-proxy')) {
    const cleanProbeEnv = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined) continue;
      if (/^(?:https?|all|no)_proxy$/i.test(k)) continue;
      cleanProbeEnv[k] = v;
    }
    cleanProbeEnv.HTTP_PROXY = 'http://cli-flag-proxy:8080';
    cleanProbeEnv.NODE_OPTIONS = '--no-use-env-proxy';
    const flagProbe = spawnSync(
      process.execPath,
      [
        '--use-env-proxy',
        '--input-type=module',
        '-e',
        `import { resolveProxyUrl } from './src/net.js'; console.log(resolveProxyUrl('https://api.github.com/repos', process.env));`,
      ],
      {
        cwd: REPO_ROOT,
        env: cleanProbeEnv,
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
        timeout: 10_000,
      }
    );
    assert.equal(flagProbe.status, 0, flagProbe.stderr || 'flagProbe subprocess failed');
    assert.equal(flagProbe.stdout.trim(), 'http://cli-flag-proxy:8080/');
  }

  // R9 MED #4: IDNA internationalized hostname matching in NO_PROXY
  assert.equal(shouldBypassProxy('https://bücher.example/path', 'bücher.example'), true);
  assert.equal(shouldBypassProxy('https://sub.bücher.example/path', '.bücher.example'), true);

  // R9 MED #3: body-read error on direct response scrubs signed query strings
  const errBodyRes = await fetchWithNetPolicy(
    'https://signed.example/reg.json?sig=super_secret_sig',
    {},
    {
      env: {},
      fetchFn: async (u) => {
        const stream = new ReadableStream({
          pull() {
            throw new Error(`Stream read failed for ${u}`);
          },
        });
        return new Response(stream, { status: 200 });
      },
    }
  );
  await assert.rejects(
    () => errBodyRes.text(),
    (err) => {
      assert.ok(!err.message.includes('super_secret_sig'), `Body error leaked query secret: ${err.message}`);
      return true;
    }
  );

  // R9 MED #2: stalled reader.cancel() settles promptly when timeoutMs fires
  const stallCancelRes = await fetchWithNetPolicy(
    'https://stall-cancel.example/stream',
    {},
    {
      env: {},
      timeoutMs: 120,
      fetchFn: async () => {
        const stream = new ReadableStream({
          cancel() {
            return new Promise(() => {}); // stalls forever
          },
        });
        return new Response(stream, { status: 200 });
      },
    }
  );
  const cStart = Date.now();
  await stallCancelRes.body.cancel();
  assert.ok(Date.now() - cStart < 1500, 'Stalled body.cancel() must settle at request deadline');

  // R7 MED #4: custom fetchJson receives resolved timeoutMs for npm/PyPI/GitHub latest lookups
  const observedTimeouts = [];
  await checkLatestVersions(
    [
      { id: 't-npm', installed: true, installedVersion: '1.0.0', latestSource: { type: 'npm', pkg: 'demo' } },
      { id: 't-gh', installed: true, installedVersion: '1.0.0', latestSource: { type: 'github', repo: 'acme/demo' } },
    ],
    {
      cacheDir: ISOLATED_LOCAL,
      force: true,
      includeStars: false,
      timeoutMs: 1234,
      fetchJson: async (_url, ms) => {
        observedTimeouts.push(ms);
        return null;
      },
    }
  );
  assert.deepEqual(observedTimeouts, [1234, 1234]);

  // R5 LOW #5: if an injected fetch returns an already-locked Response body, finally still detaches external AbortSignal listener
  const ctrl = new AbortController();
  await assert.rejects(
    () =>
      fetchWithNetPolicy(
        'https://locked.example/body',
        { signal: ctrl.signal },
        {
          env: {},
          timeoutMs: 5000,
          fetchFn: async () => {
            const res = new Response('hello', { status: 200 });
            res.body.getReader(); // lock body before returning
            return res;
          },
        }
      ),
    TypeError
  );
  assert.equal(getEventListeners(ctrl.signal, 'abort').length, 0, 'External abort listener must be cleaned up when body wrapper throws');
});
