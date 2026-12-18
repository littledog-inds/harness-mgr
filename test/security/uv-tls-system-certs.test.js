// #1020: handle corporate TLS proxy UnknownIssuer during `uv self update` using OS system certs
// and show actionable corporate TLS proxy diagnostics on update/install failures.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  TLS_UNKNOWN_ISSUER_CODE,
  buildTlsProxyFailureHint,
  buildUvSystemCertsEnv,
  hasUvSystemCertsEnabled,
  isTlsUnknownIssuerError,
  isUvSelfUpdateAction,
} from '../../src/tls-proxy-hints.js';
import { createFailureReasonCollector } from '../../src/cli/install-failure-reason.js';
import { installDiscoverHarness, updateHostHarness } from '../../src/updater.js';
import { cmdUpdate, runInstallWithPrerequisiteCheck } from '../../src/cli/packages.js';

const UV_UNKNOWN_ISSUER_LINES = [
  'info: Checking for updates...',
  'error: Failed to resolve the latest uv version',
  '  Caused by: Request failed after 3 retries in 8.2s',
  '  Caused by: Failed to fetch version manifest from: https://raw.githubusercontent.com/astral-sh/versions/main/v1/uv.ndjson',
  '  Caused by: error sending request for url (https://raw.githubusercontent.com/astral-sh/versions/main/v1/uv.ndjson)',
  '  Caused by: client error (Connect)',
  '  Caused by: invalid peer certificate: UnknownIssuer',
];

function assertNoTlsDisableGuidance(text) {
  assert.doesNotMatch(text, /--allow-insecure-host/i);
  assert.doesNotMatch(text, /UV_INSECURE_HOST/i);
  assert.doesNotMatch(text, /NODE_TLS_REJECT_UNAUTHORIZED/i);
  assert.doesNotMatch(text, /\bcurl\s+-k\b/i);
}

function assertActionableCorporateTlsHint(hint) {
  assert.equal(typeof hint, 'string');
  assert.match(hint, /corporate TLS-inspecting proxy/i);
  assert.match(hint, /update-ca-certificates/);
  assert.match(hint, /UV_SYSTEM_CERTS=true/);
  assert.match(hint, /UV_NATIVE_TLS=true/);
  assert.match(hint, /SSL_CERT_FILE/);
  assert.match(hint, /NODE_EXTRA_CA_CERTS/);
  assertNoTlsDisableGuidance(hint);
}

test('#1020: isTlsUnknownIssuerError recognizes Rustls/OpenSSL/Node/Go/Windows unknown-issuer errors and rejects unrelated errors', () => {
  const positives = [
    '  Caused by: invalid peer certificate: UnknownIssuer',
    '\x1b[31mCaused by: invalid peer certificate: UnknownIssuer\x1b[0m',
    'CertificateError::UnknownIssuer',
    'curl: (60) SSL certificate problem: unable to get local issuer certificate',
    'Error: SELF_SIGNED_CERT_IN_CHAIN',
    'npm error code SELF_SIGNED_CERT_IN_CHAIN',
    'request failed: self-signed certificate in certificate chain',
    'request failed: self signed certificate in certificate chain',
    'Error: UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
    'Error: UNABLE_TO_GET_ISSUER_CERT',
    'Error: DEPTH_ZERO_SELF_SIGNED_CERT',
    'Error: UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'tls: failed to verify certificate: x509: certificate signed by unknown authority',
    'SEC_E_UNTRUSTED_ROOT',
    'The certificate chain was issued by an authority that is not trusted',
  ];
  for (const sample of positives) {
    assert.equal(isTlsUnknownIssuerError(sample), true, `Expected TLS match for: ${sample}`);
  }

  const negatives = [
    '',
    null,
    undefined,
    'HTTP 404 Not Found',
    'getaddrinfo ENOTFOUND raw.githubusercontent.com',
    'connect ECONNREFUSED 127.0.0.1:443',
    'Offline mode is active (--offline / HM_OFFLINE=1 / offlineMode)',
    'error: Failed to resolve the latest uv version',
    'invalid peer certificate: Expired',
    'permission denied (EACCES)',
  ];
  for (const sample of negatives) {
    assert.equal(isTlsUnknownIssuerError(sample), false, `Expected no TLS match for: ${String(sample)}`);
  }
});

test('#1020: isUvSelfUpdateAction matches standalone uv self update across POSIX and Windows paths only', () => {
  assert.equal(isUvSelfUpdateAction({ cmd: '/root/.local/bin/uv', args: ['self', 'update'] }), true);
  assert.equal(isUvSelfUpdateAction({ cmd: '/home/dev/.local/bin/uv', args: ['self', 'update'] }), true);
  assert.equal(isUvSelfUpdateAction({ cmd: 'uv', args: ['self', 'update'] }), true);
  assert.equal(isUvSelfUpdateAction({ cmd: 'C:\\Users\\Dev\\.local\\bin\\uv.exe', args: ['self', 'update'] }), true);
  assert.equal(isUvSelfUpdateAction({ cmd: 'UV.EXE', args: ['self', 'update'] }), true);

  assert.equal(isUvSelfUpdateAction({ cmd: 'uv', args: ['tool', 'upgrade', 'ruff'] }), false);
  assert.equal(isUvSelfUpdateAction({ cmd: 'uvx', args: ['self', 'update'] }), false);
  assert.equal(isUvSelfUpdateAction({ cmd: 'npm', args: ['install', '-g', 'pkg@latest'] }), false);
  assert.equal(isUvSelfUpdateAction({ cmd: 'brew', args: ['upgrade', 'uv'] }), false);
  assert.equal(isUvSelfUpdateAction(null), false);
});

test('#1020: hasUvSystemCertsEnabled & buildUvSystemCertsEnv handle POSIX and Windows case-insensitive env vars safely', () => {
  assert.equal(hasUvSystemCertsEnabled({}, 'linux'), false);
  assert.equal(hasUvSystemCertsEnabled({ UV_SYSTEM_CERTS: 'true' }, 'linux'), false);
  assert.equal(hasUvSystemCertsEnabled({ UV_NATIVE_TLS: 'true' }, 'linux'), false);
  assert.equal(hasUvSystemCertsEnabled({ UV_SYSTEM_CERTS: 'true', UV_NATIVE_TLS: 'true' }, 'linux'), true);
  assert.equal(hasUvSystemCertsEnabled({ UV_SYSTEM_CERTS: '1', UV_NATIVE_TLS: '1' }, 'darwin'), true);
  assert.equal(hasUvSystemCertsEnabled({ uv_system_certs: 'TRUE', Uv_Native_Tls: '1' }, 'win32'), true);

  const posixRetry = buildUvSystemCertsEnv({ PATH: '/usr/bin', HTTPS_PROXY: 'http://proxy.corp.example:8080', UV_SYSTEM_CERTS: 'false' }, 'linux');
  assert.equal(posixRetry.UV_SYSTEM_CERTS, 'true');
  assert.equal(posixRetry.UV_NATIVE_TLS, 'true');
  assert.equal(posixRetry.HTTPS_PROXY, 'http://proxy.corp.example:8080');
  assert.equal('UV_INSECURE_HOST' in posixRetry, false);
  assert.equal('NODE_TLS_REJECT_UNAUTHORIZED' in posixRetry, false);

  const winRetry = buildUvSystemCertsEnv({ Path: 'C:\\Tools', uv_system_certs: 'false', uv_native_tls: '0' }, 'win32');
  assert.equal(winRetry.UV_SYSTEM_CERTS, 'true');
  assert.equal(winRetry.UV_NATIVE_TLS, 'true');
  assert.equal('uv_system_certs' in winRetry, false);
  assert.equal('uv_native_tls' in winRetry, false);
  assert.equal(winRetry.Path, 'C:\\Tools');
});

test('#1020: buildTlsProxyFailureHint provides actionable corporate TLS guidance and never disables TLS', () => {
  assertActionableCorporateTlsHint(buildTlsProxyFailureHint());
  assertActionableCorporateTlsHint(buildTlsProxyFailureHint({ retriedWithSystemCerts: true }));
});

test('#1020: createFailureReasonCollector recognizes TLS unknown-issuer without leaking surrounding credentials', () => {
  for (const line of [
    '  Caused by: invalid peer certificate: UnknownIssuer --token secret-leak-123',
    'SSL certificate problem: unable to get local issuer certificate (password=hunter2)',
    'npm error code SELF_SIGNED_CERT_IN_CHAIN Bearer tok_xyz_999',
  ]) {
    const collector = createFailureReasonCollector();
    collector.push(line, { final: true, stream: 'stderr' });
    assert.equal(collector.reason(), TLS_UNKNOWN_ISSUER_CODE);
    assert.equal(collector.hasTlsUnknownIssuer(), true);
    assert.equal(collector.message(1), `Install failed (exit code 1): ${TLS_UNKNOWN_ISSUER_CODE}`);
    assert.equal(collector.message(1, 'Update'), `Update failed (exit code 1): ${TLS_UNKNOWN_ISSUER_CODE}`);
    assert.ok(!collector.reason().includes('secret-leak-123'));
    assert.ok(!collector.reason().includes('hunter2'));
    assert.ok(!collector.reason().includes('tok_xyz_999'));
    assertActionableCorporateTlsHint(collector.hint());
  }

  // Live preview triggers until overwritten by non-TLS final line on same stream.
  const previewCollector = createFailureReasonCollector();
  previewCollector.push('invalid peer certificate: UnknownIssuer', { final: false, stream: 'stderr' });
  assert.equal(previewCollector.hasTlsUnknownIssuer(), true);
  previewCollector.push('completed cleanly', { final: true, stream: 'stderr' });
  assert.equal(previewCollector.hasTlsUnknownIssuer(), false);
  assert.equal(previewCollector.hint(), null);

  // Meta retry-start marker resets prior attempt's TLS state.
  const retryCollector = createFailureReasonCollector();
  retryCollector.push('invalid peer certificate: UnknownIssuer', { final: true, stream: 'stderr' });
  assert.equal(retryCollector.hasTlsUnknownIssuer(), true);
  retryCollector.push('retrying...', { final: true, stream: 'meta', isRetryStart: true });
  retryCollector.push('HTTP 404 Not Found', { final: true, stream: 'stderr' });
  assert.equal(retryCollector.hasTlsUnknownIssuer(), false);
  assert.equal(retryCollector.reason(), '');
  assert.equal(retryCollector.hint(), null);

  // Meta lines never self-trigger TLS detection.
  const metaCollector = createFailureReasonCollector();
  metaCollector.push('Hint: invalid peer certificate: UnknownIssuer', { final: true, stream: 'meta' });
  assert.equal(metaCollector.hasTlsUnknownIssuer(), false);
});

test('#1020: updateHostHarness automatically retries uv self update once with UV_SYSTEM_CERTS=true + UV_NATIVE_TLS=true on UnknownIssuer', async () => {
  const calls = [];
  const lines = [];
  const uvHarness = {
    id: 'util-uv',
    kind: 'utility',
    name: 'uv',
    updateAction: { cmd: '/root/.local/bin/uv', args: ['self', 'update'], label: 'uv self update' },
  };
  const res = await updateHostHarness(
    uvHarness,
    (line, isErr, meta) => lines.push({ line, isErr, meta }),
    {
      platform: 'linux',
      env: { PATH: '/usr/local/bin:/usr/bin', HTTPS_PROXY: 'http://proxy.corp.example:8080' },
      runCommand: async (cmd, args, runOpts) => {
        calls.push({ cmd, args, env: runOpts.env });
        if (calls.length === 1) {
          for (const l of UV_UNKNOWN_ISSUER_LINES) runOpts.onLine(l, true, { stream: 'stderr', final: true });
          return { ok: false, cancelled: false, code: 1 };
        }
        runOpts.onLine('info: Successfully updated uv from 0.10.0 to 0.10.1', false, { stream: 'stdout', final: true });
        return { ok: true, cancelled: false, code: 0 };
      },
    }
  );

  assert.equal(res.ok, true);
  assert.equal(res.retriedWithSystemCerts, true);
  assert.equal(res.failureHint, undefined);
  assert.equal(calls.length, 2, 'Should retry exactly once');
  assert.deepEqual(calls[0].args, ['self', 'update']);
  assert.deepEqual(calls[1].args, ['self', 'update']);
  assert.equal(calls[0].env?.UV_SYSTEM_CERTS, undefined);
  assert.equal(calls[0].env?.UV_NATIVE_TLS, undefined);
  assert.equal(calls[1].env?.UV_SYSTEM_CERTS, 'true');
  assert.equal(calls[1].env?.UV_NATIVE_TLS, 'true');
  assert.equal(calls[1].env?.HTTPS_PROXY, 'http://proxy.corp.example:8080');
  assert.equal('UV_INSECURE_HOST' in calls[1].env, false);
  assert.equal('NODE_TLS_REJECT_UNAUTHORIZED' in calls[1].env, false);
  assert.ok(lines.some((l) => l.meta?.isRetryStart === true && l.line.includes('UV_SYSTEM_CERTS=true')));
});

test('#1020: updateHostHarness retries uv.exe on Windows, stops after one retry if TLS still fails, and attaches corporate proxy hint', async () => {
  const calls = [];
  const lines = [];
  const uvWinHarness = {
    id: 'util-uv',
    kind: 'utility',
    name: 'uv',
    updateAction: { cmd: 'C:\\Users\\Dev\\.local\\bin\\uv.exe', args: ['self', 'update'], label: 'uv self update' },
  };
  const res = await updateHostHarness(
    uvWinHarness,
    (line, isErr, meta) => lines.push({ line, isErr, meta }),
    {
      platform: 'win32',
      env: { Path: 'C:\\Windows\\System32', uv_system_certs: 'false' },
      runCommand: async (cmd, args, runOpts) => {
        calls.push({ cmd, args, env: runOpts.env });
        runOpts.onLine('  Caused by: invalid peer certificate: UnknownIssuer', true, { stream: 'stderr', final: true });
        return { ok: false, cancelled: false, code: 1 };
      },
    }
  );

  assert.equal(res.ok, false);
  assert.equal(res.retriedWithSystemCerts, true);
  assert.equal(calls.length, 2, 'Must never loop past a single retry');
  assert.equal(calls[1].env.UV_SYSTEM_CERTS, 'true');
  assert.equal(calls[1].env.UV_NATIVE_TLS, 'true');
  assert.equal('uv_system_certs' in calls[1].env, false);
  assert.equal(res.failureReason, TLS_UNKNOWN_ISSUER_CODE);
  assertActionableCorporateTlsHint(res.failureHint);
  assert.ok(lines.some((l) => l.meta?.isFailureHint === true && l.line.includes('update-ca-certificates')));
});

test('#1020: updateHostHarness does NOT retry uv self update on unrelated errors (404, offline, cancelled, or certs already enabled)', async () => {
  const uvHarness = {
    id: 'util-uv',
    kind: 'utility',
    name: 'uv',
    updateAction: { cmd: '/root/.local/bin/uv', args: ['self', 'update'], label: 'uv self update' },
  };

  // 1. 404 / network error -> no retry, no TLS hint
  let attempts404 = 0;
  const res404 = await updateHostHarness(uvHarness, () => {}, {
    env: { PATH: '/usr/bin' },
    runCommand: async (_cmd, _args, runOpts) => {
      attempts404++;
      runOpts.onLine('error: HTTP status client error (404 Not Found)', true, { stream: 'stderr', final: true });
      return { ok: false, cancelled: false, code: 1 };
    },
  });
  assert.equal(attempts404, 1);
  assert.equal(res404.ok, false);
  assert.equal(res404.retriedWithSystemCerts, undefined);
  assert.equal(res404.failureHint, undefined);

  // 1b. Retry after UnknownIssuer that fails with non-TLS error (404) must NOT report TLS failure hint
  let attemptsTlsThen404 = 0;
  const resTlsThen404 = await updateHostHarness(uvHarness, () => {}, {
    platform: 'linux',
    env: { PATH: '/usr/bin' },
    runCommand: async (_cmd, _args, runOpts) => {
      attemptsTlsThen404++;
      if (attemptsTlsThen404 === 1) {
        runOpts.onLine('  Caused by: invalid peer certificate: UnknownIssuer', true, { stream: 'stderr', final: true });
      } else {
        runOpts.onLine('error: HTTP status client error (404 Not Found)', true, { stream: 'stderr', final: true });
      }
      return { ok: false, cancelled: false, code: 1 };
    },
  });
  assert.equal(attemptsTlsThen404, 2);
  assert.equal(resTlsThen404.ok, false);
  assert.equal(resTlsThen404.retriedWithSystemCerts, true);
  assert.equal(resTlsThen404.failureReason, undefined);
  assert.equal(resTlsThen404.failureHint, undefined);

  // 2. Offline mode -> blocked before spawn (0 attempts)
  let attemptsOffline = 0;
  const resOffline = await updateHostHarness(uvHarness, () => {}, {
    offline: true,
    runCommand: async () => {
      attemptsOffline++;
      return { ok: false, code: 1 };
    },
  });
  assert.equal(attemptsOffline, 0);
  assert.equal(resOffline.offline, true);

  // 3. Cancelled -> no retry even if UnknownIssuer was printed before abort
  let attemptsCancel = 0;
  const resCancel = await updateHostHarness(uvHarness, () => {}, {
    env: { PATH: '/usr/bin' },
    runCommand: async (_cmd, _args, runOpts) => {
      attemptsCancel++;
      runOpts.onLine('invalid peer certificate: UnknownIssuer', true, { stream: 'stderr', final: true });
      return { ok: false, cancelled: true, code: null };
    },
  });
  assert.equal(attemptsCancel, 1);
  assert.equal(resCancel.cancelled, true);

  // 4. UV_SYSTEM_CERTS=true and UV_NATIVE_TLS=true already set -> no redundant retry, still attaches TLS hint
  let attemptsPreset = 0;
  const resPreset = await updateHostHarness(uvHarness, () => {}, {
    platform: 'linux',
    env: { PATH: '/usr/bin', UV_SYSTEM_CERTS: 'true', UV_NATIVE_TLS: 'true' },
    runCommand: async (_cmd, _args, runOpts) => {
      attemptsPreset++;
      runOpts.onLine('  Caused by: invalid peer certificate: UnknownIssuer', true, { stream: 'stderr', final: true });
      return { ok: false, cancelled: false, code: 1 };
    },
  });
  assert.equal(attemptsPreset, 1);
  assert.equal(resPreset.retriedWithSystemCerts, undefined);
  assert.equal(resPreset.failureReason, TLS_UNKNOWN_ISSUER_CODE);
  assertActionableCorporateTlsHint(resPreset.failureHint);

  // 5. Non-uv update (npm) failing with SELF_SIGNED_CERT_IN_CHAIN -> no retry, attaches TLS hint
  let attemptsNpm = 0;
  const resNpm = await updateHostHarness(
    { id: 'demo', name: 'Demo', updateAction: { cmd: 'npm', args: ['install', '-g', 'demo@latest'], label: 'npm install -g demo@latest' } },
    () => {},
    {
      env: { PATH: '/usr/bin' },
      runCommand: async (_cmd, _args, runOpts) => {
        attemptsNpm++;
        runOpts.onLine('npm error code SELF_SIGNED_CERT_IN_CHAIN', true, { stream: 'stderr', final: true });
        return { ok: false, cancelled: false, code: 1 };
      },
    }
  );
  assert.equal(attemptsNpm, 1);
  assert.equal(resNpm.failureReason, TLS_UNKNOWN_ISSUER_CODE);
  assertActionableCorporateTlsHint(resNpm.failureHint);
});

test('#1020: updateHostHarness end-to-end real subprocess retries fake uv binary with UV_SYSTEM_CERTS=true + UV_NATIVE_TLS=true', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-1020-uv-'));
  try {
    const logPath = path.join(tmpDir, 'attempts.jsonl');
    const implPath = path.join(tmpDir, 'uv-impl.mjs');
    fs.writeFileSync(
      implPath,
      [
        "import fs from 'node:fs';",
        `const LOG = ${JSON.stringify(logPath)};`,
        'const rec = {',
        '  argv: process.argv.slice(2),',
        '  UV_SYSTEM_CERTS: process.env.UV_SYSTEM_CERTS ?? null,',
        '  UV_NATIVE_TLS: process.env.UV_NATIVE_TLS ?? null,',
        '  UV_INSECURE_HOST: process.env.UV_INSECURE_HOST ?? null,',
        '  NODE_TLS_REJECT_UNAUTHORIZED: process.env.NODE_TLS_REJECT_UNAUTHORIZED ?? null,',
        '};',
        "fs.appendFileSync(LOG, JSON.stringify(rec) + '\\n', 'utf8');",
        "if (process.env.UV_SYSTEM_CERTS === 'true' && process.env.UV_NATIVE_TLS === 'true') {",
        "  console.log('info: Successfully updated uv from 0.10.0 to 0.10.1');",
        '  process.exit(0);',
        '}',
        "console.error('error: Failed to resolve the latest uv version');",
        "console.error('  Caused by: invalid peer certificate: UnknownIssuer');",
        'process.exit(1);',
      ].join('\n'),
      'utf8'
    );

    const isWin = process.platform === 'win32';
    const uvPath = isWin ? path.join(tmpDir, 'uv.cmd') : path.join(tmpDir, 'uv');
    if (isWin) {
      fs.writeFileSync(uvPath, `@echo off\r\n"${process.execPath}" "${implPath}" %*\r\n`, 'utf8');
    } else {
      fs.writeFileSync(uvPath, `#!/bin/sh\nexec "${process.execPath}" "${implPath}" "$@"\n`, { mode: 0o755 });
      fs.chmodSync(uvPath, 0o755);
    }

    const cleanEnv = {};
    let origPath = '';
    for (const [k, v] of Object.entries(process.env)) {
      const lower = k.toLowerCase();
      if (
        lower === 'uv_system_certs' ||
        lower === 'uv_native_tls' ||
        lower === 'uv_insecure_host' ||
        lower === 'node_tls_reject_unauthorized'
      ) {
        continue;
      }
      if (lower === 'path') {
        origPath = v || '';
        continue;
      }
      cleanEnv[k] = v;
    }
    cleanEnv.PATH = origPath ? `${tmpDir}${path.delimiter}${origPath}` : tmpDir;

    const collected = [];
    const res = await updateHostHarness(
      {
        id: 'util-uv',
        kind: 'utility',
        name: 'uv',
        // On Windows, `runStreamingCommand` resolves `uv` on PATH to `uv.cmd` in tmpDir while
        // keeping `action.cmd === 'uv'` so `isUvSelfUpdateAction` matches across all OSes.
        updateAction: { cmd: isWin ? 'uv' : uvPath, args: ['self', 'update'], label: 'uv self update' },
      },
      (line, isErr, meta) => collected.push({ line, isErr, meta }),
      { env: cleanEnv }
    );

    assert.equal(res.ok, true, `Expected retry to succeed, got: ${JSON.stringify(res)}`);
    assert.equal(res.retriedWithSystemCerts, true);

    const attempts = fs
      .readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(attempts.length, 2);
    assert.deepEqual(attempts[0].argv, ['self', 'update']);
    assert.equal(attempts[0].UV_SYSTEM_CERTS, null);
    assert.equal(attempts[0].UV_NATIVE_TLS, null);
    assert.deepEqual(attempts[1].argv, ['self', 'update']);
    assert.equal(attempts[1].UV_SYSTEM_CERTS, 'true');
    assert.equal(attempts[1].UV_NATIVE_TLS, 'true');
    assert.equal(attempts[1].UV_INSECURE_HOST, null);
    assert.equal(attempts[1].NODE_TLS_REJECT_UNAUTHORIZED, null);
    assert.ok(collected.some((l) => l.line.includes('Successfully updated uv')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('#1020: installDiscoverHarness attaches TLS corporate proxy hint on unable to get local issuer certificate', async () => {
  const lines = [];
  const res = await installDiscoverHarness(
    { id: 'demo', name: 'Demo', defaultInstall: { cmd: 'curl', args: ['https://example.test/install.sh'], label: 'curl install' } },
    (line, isErr, meta) => lines.push({ line, isErr, meta }),
    {
      runCommand: async (_cmd, _args, runOpts) => {
        runOpts.onLine('curl: (60) SSL certificate problem: unable to get local issuer certificate', true, {
          stream: 'stderr',
          final: true,
        });
        return { ok: false, cancelled: false, code: 60 };
      },
    }
  );
  assert.equal(res.ok, false);
  assert.equal(res.failureReason, TLS_UNKNOWN_ISSUER_CODE);
  assertActionableCorporateTlsHint(res.failureHint);
  assert.ok(lines.some((l) => l.meta?.isFailureHint === true));
});

test('#1020: CLI cmdUpdate --json and human output report TLS unknown-issuer reason and hint without duplicating hint', async () => {
  const uvTarget = {
    id: 'util-uv',
    kind: 'utility',
    name: 'uv',
    installed: true,
    commands: ['uv'],
    installedVersion: '0.10.0',
    latestVersion: '0.10.1',
    updateStatus: 'outdated',
    updateAction: { cmd: '/root/.local/bin/uv', args: ['self', 'update'], label: 'uv self update' },
  };
  const baseDeps = {
    scanner: { scanHostHarnesses: async () => ({ harnesses: [] }) },
    versions: { checkLatestVersions: async () => {} },
    extraTargets: async () => ({ targets: [uvTarget], failedKinds: [], uncheckedKinds: [] }),
    resolveOutsideCheckout: (item) => ({ ok: true, item }),
    updater: {
      updateHostHarness: async (target, onLine, opts) =>
        updateHostHarness(target, onLine, {
          ...opts,
          platform: 'linux',
          env: { PATH: '/usr/bin' },
          runCommand: async (_cmd, _args, runOpts) => {
            runOpts.onLine('  Caused by: invalid peer certificate: UnknownIssuer', true, { stream: 'stderr', final: true });
            return { ok: false, cancelled: false, code: 1 };
          },
        }),
    },
  };

  // JSON mode
  const jsonOut = [];
  const origLog = console.log;
  const origErr = console.error;
  const origExit = process.exitCode;
  console.log = (...a) => jsonOut.push(a.join(' '));
  console.error = () => {};
  try {
    await cmdUpdate({ flags: new Set(['--json']), positional: ['uv'], jsonMode: true, signal: null }, baseDeps);
  } finally {
    console.log = origLog;
    console.error = origErr;
    process.exitCode = origExit;
  }
  const payload = JSON.parse(jsonOut.join('\n'));
  assert.equal(payload.ok, false);
  assert.equal(payload.retriedWithSystemCerts, true);
  assert.equal(payload.failureReason, TLS_UNKNOWN_ISSUER_CODE);
  assertActionableCorporateTlsHint(payload.hint);

  // Human mode prints hint exactly once on stderr
  const humanErr = [];
  console.log = () => {};
  console.error = (...a) => humanErr.push(a.join(' '));
  try {
    await cmdUpdate({ flags: new Set(), positional: ['uv'], jsonMode: false, signal: null }, baseDeps);
  } finally {
    console.log = origLog;
    console.error = origErr;
    process.exitCode = origExit;
  }
  const hintLines = humanErr.filter((line) => line.includes('update-ca-certificates'));
  assert.equal(hintLines.length, 1, `Expected hint printed once on stderr, got: ${JSON.stringify(hintLines)}`);
  assertActionableCorporateTlsHint(hintLines[0]);
});

test('#1020: CLI runInstallWithPrerequisiteCheck --json reports TLS unknown-issuer error code and corporate proxy hint', async () => {
  const out = [];
  const origLog = console.log;
  const origExit = process.exitCode;
  console.log = (...a) => out.push(a.join(' '));
  try {
    await runInstallWithPrerequisiteCheck(
      {
        id: 'util-uv',
        kind: 'utility',
        discoverKind: 'utility',
        name: 'uv',
        defaultInstall: { cmd: 'curl', args: ['https://astral.sh/uv/install.sh'], label: 'curl install' },
      },
      { flags: new Set(['--json']), jsonMode: true, noInput: true, signal: null },
      {
        detectMissingInstallPrerequisite: () => null,
        resolveInstalledPrerequisiteTarget: () => null,
        verifyInstall: false,
        skillDrift: { scanSkills: () => [], loadConfig: () => ({ autoSyncSkills: false, pinnedSkillOverrides: {} }) },
        installDiscoverHarness: async (_t, onLine) => {
          onLine('curl: (60) SSL certificate problem: unable to get local issuer certificate', true, {
            stream: 'stderr',
            final: true,
          });
          return { ok: false, code: 60 };
        },
      }
    );
  } finally {
    console.log = origLog;
    process.exitCode = origExit;
  }
  const payload = JSON.parse(out.join('\n'));
  assert.equal(payload.ok, false);
  assert.match(payload.error, /\[TLS_UNKNOWN_ISSUER\]/);
  assertActionableCorporateTlsHint(payload.hint);
});
