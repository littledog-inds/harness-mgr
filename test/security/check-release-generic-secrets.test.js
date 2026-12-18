import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  GENERIC_SECRET_SCANNING_TYPES,
  checkSecurityAlerts,
  runReleaseChecks,
} from '../../scripts/check-release.mjs';
import {
  GENERIC_SECRET_SCANNING_TYPES_QUERY,
  dedupeSecretScanningAlerts,
} from '../../scripts/lib/secret-scanning-types.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const REPO = 'littledog-inds/harness-mgr';

const http200 = (payload, extraHeaders = []) => ({
  status: 0,
  stdout: ['HTTP/2.0 200 OK', 'Content-Type: application/json', ...extraHeaders, '', JSON.stringify(payload)].join('\r\n'),
  stderr: '',
});

function makeAlertsGh(handlers = {}, seen = []) {
  return (args) => {
    seen.push(args);
    const endpoint = args[args.length - 1];
    if (endpoint.includes('/code-scanning/alerts')) {
      return typeof handlers.codeScanning === 'function' ? handlers.codeScanning(endpoint, args) : http200([]);
    }
    if (endpoint.includes('/dependabot/alerts')) {
      return typeof handlers.dependabot === 'function' ? handlers.dependabot(endpoint, args) : http200([]);
    }
    if (endpoint.includes('/secret-scanning/alerts')) {
      const isGeneric = endpoint.includes('secret_type=');
      if (isGeneric && typeof handlers.genericSecretScanning === 'function') {
        return handlers.genericSecretScanning(endpoint, args);
      }
      if (!isGeneric && typeof handlers.providerSecretScanning === 'function') {
        return handlers.providerSecretScanning(endpoint, args);
      }
      if (typeof handlers.secretScanning === 'function') {
        return handlers.secretScanning(endpoint, args);
      }
      return http200([]);
    }
    return { status: 1, stdout: '', stderr: `Unexpected endpoint: ${endpoint}` };
  };
}

test('#1006: dedupeSecretScanningAlerts deduplicates by alert number and preserves unkeyed items fail-closed', () => {
  assert.deepEqual(dedupeSecretScanningAlerts([]), []);
  assert.deepEqual(dedupeSecretScanningAlerts(/** @type {any} */ (null)), []);

  const merged = dedupeSecretScanningAlerts([
    { number: 1, secret_type: 'github_personal_access_token' },
    { number: 1, secret_type: 'http_bearer_authentication_header' },
    { number: '1', secret_type: 'http_bearer_authentication_header' },
    { number: 2, secret_type: 'rsa_private_key' },
    { url: 'https://api.github.com/repos/o/r/secret-scanning/alerts/3' },
    { html_url: 'https://api.github.com/repos/o/r/secret-scanning/alerts/3' },
    { secret_type: 'unkeyed_a' },
    { secret_type: 'unkeyed_b' },
  ]);
  assert.equal(merged.length, 5);
  assert.deepEqual(
    merged.map((a) => a.number ?? a.url ?? a.secret_type),
    [1, 2, 'https://api.github.com/repos/o/r/secret-scanning/alerts/3', 'unkeyed_a', 'unkeyed_b']
  );
});

test('#1006: checkSecurityAlerts queries all official generic/non-provider secret types and detects open generic alert', () => {
  const seen = [];
  const secretValue = 'SYNTHETIC-GENERIC-SECRET-VALUE-DO-NOT-ECHO';
  const res = checkSecurityAlerts({
    repoSlug: REPO,
    version: '2.16.0',
    acknowledgedVersion: '2.16.0',
    env: { RELEASE_ACK_ALERTS_VERSION: '2.16.0' },
    runGh: makeAlertsGh(
      {
        providerSecretScanning: () => http200([]),
        genericSecretScanning: () =>
          http200([
            {
              number: 1,
              state: 'open',
              secret_type: 'http_bearer_authentication_header',
              secret: secretValue,
            },
          ]),
      },
      seen
    ),
  });

  assert.equal(res.ok, false, 'open generic secret-scanning alert must hard-fail even with ack');
  assert.equal(res.secretScanning.ok, true);
  assert.equal(res.secretScanning.total, 1);
  assert.equal(res.secretScanning.pages, 2);
  assert.match(res.errors.join('\n'), /1 open Secret Scanning alert/i);
  assert.ok(!res.errors.join('\n').includes(secretValue), 'must never echo secret value');

  const secretCalls = seen.map((args) => args.at(-1)).filter((ep) => ep.includes('/secret-scanning/alerts'));
  assert.equal(secretCalls.length, 2);
  const [providerUrl, genericUrl] = secretCalls;
  assert.ok(providerUrl.includes('state=open') && providerUrl.includes('hide_secret=true'));
  assert.ok(!providerUrl.includes('secret_type='));
  assert.ok(genericUrl.includes('state=open') && genericUrl.includes('hide_secret=true'));
  const parsedGeneric = new URL(`https://api.github.com/${genericUrl}`);
  const queriedTypes = new Set((parsedGeneric.searchParams.get('secret_type') || '').split(','));
  for (const expectedType of [
    'ec_private_key',
    'generic_private_key',
    'http_basic_authentication_header',
    'http_bearer_authentication_header',
    'mongodb_connection_string',
    'mysql_connection_url',
    'openssh_private_key',
    'pgp_private_key',
    'postgres_connection_string',
    'rsa_private_key',
    'password',
  ]) {
    assert.ok(queriedTypes.has(expectedType), `generic query must include ${expectedType}`);
  }
  assert.equal(GENERIC_SECRET_SCANNING_TYPES.length, queriedTypes.size);
});

test('#1006: checkSecurityAlerts merges provider and generic alerts and deduplicates overlapping alert numbers', () => {
  const res = checkSecurityAlerts({
    repoSlug: REPO,
    version: '2.16.0',
    env: {},
    runGh: makeAlertsGh({
      providerSecretScanning: () =>
        http200([
          { number: 10, state: 'open', secret_type: 'github_personal_access_token' },
          { number: 11, state: 'open', secret_type: 'aws_access_key_id' },
        ]),
      genericSecretScanning: () =>
        http200([
          { number: 11, state: 'open', secret_type: 'aws_access_key_id' },
          { number: 12, state: 'open', secret_type: 'generic_private_key' },
        ]),
    }),
  });

  assert.equal(res.ok, false);
  assert.equal(res.secretScanning.total, 3);
  assert.match(res.errors.join('\n'), /3 open Secret Scanning alert/i);
});

test('#1006: checkSecurityAlerts follows Link pagination with commas inside secret_type query param', () => {
  const genericPages = [];
  const res = checkSecurityAlerts({
    repoSlug: REPO,
    version: '2.16.0',
    env: {},
    runGh: makeAlertsGh({
      providerSecretScanning: () => http200([]),
      genericSecretScanning: (endpoint) => {
        genericPages.push(endpoint);
        if (!endpoint.includes('after=cursor2')) {
          return http200([], [
            `Link: <https://api.github.com/repositories/123456789/secret-scanning/alerts?state=open&hide_secret=true&secret_type=${GENERIC_SECRET_SCANNING_TYPES_QUERY}&per_page=100&after=cursor2>; rel="next"`,
          ]);
        }
        return http200([{ number: 42, state: 'open', secret_type: 'password' }]);
      },
    }),
  });

  assert.equal(res.ok, false);
  assert.equal(genericPages.length, 2);
  assert.equal(res.secretScanning.total, 1);
  assert.equal(res.secretScanning.pages, 3);
  assert.match(res.errors.join('\n'), /1 open Secret Scanning alert/i);
});

test('#1006: generic secret-scanning query errors fail closed and cannot be masked by provider 200 or CI signoff', () => {
  for (const [label, failingResponse] of [
    ['HTTP 500', () => ({ status: 1, stdout: 'HTTP/2.0 500 Internal Server Error\r\n\r\n{"message":"boom"}', stderr: 'gh: HTTP 500' })],
    [
      'HTTP 403 integration after provider 200',
      () => ({
        status: 1,
        stdout: 'HTTP/2.0 403 Forbidden\r\n\r\n{"message":"Resource not accessible by integration"}',
        stderr: 'gh: Resource not accessible by integration (HTTP 403)',
      }),
    ],
    ['HTTP 429 rate limit', () => ({ status: 1, stdout: '', stderr: 'gh: API rate limit exceeded (HTTP 429)' })],
    ['invalid JSON', () => ({ status: 0, stdout: 'HTTP/2.0 200 OK\r\n\r\nnot-json-SENSITIVE-BODY', stderr: '' })],
  ]) {
    const res = checkSecurityAlerts({
      repoSlug: REPO,
      version: '2.16.0',
      env: { GITHUB_ACTIONS: 'true', RELEASE_VERIFIED_ALERTS_VERSION: '2.16.0' },
      runGh: makeAlertsGh({
        providerSecretScanning: () => http200([]),
        genericSecretScanning: failingResponse,
      }),
    });
    assert.equal(res.ok, false, `${label} must fail closed`);
    assert.equal(res.secretScanning.ok, false, `${label} secretScanning.ok must be false`);
    assert.equal(res.secretScanning.unverifiedInCi, false, `${label} must not be excused as unverifiedInCi`);
    assert.ok(!res.errors.join('\n').includes('SENSITIVE-BODY'), `${label} must not echo body`);
  }

  // Provider returns 2 alerts, generic returns HTTP 500 -> hard fail with lower-bound "at least 2" count.
  const partialFail = checkSecurityAlerts({
    repoSlug: REPO,
    version: '2.16.0',
    env: {},
    runGh: makeAlertsGh({
      providerSecretScanning: () =>
        http200([
          { number: 1, state: 'open', secret_type: 'github_personal_access_token' },
          { number: 2, state: 'open', secret_type: 'aws_access_key_id' },
        ]),
      genericSecretScanning: () => ({
        status: 1,
        stdout: 'HTTP/2.0 500 Internal Server Error\r\n\r\n{"message":"boom"}',
        stderr: 'gh: HTTP 500',
      }),
    }),
  });
  assert.equal(partialFail.ok, false);
  assert.equal(partialFail.secretScanning.total, 2);
  assert.equal(partialFail.secretScanning.truncated, true);
  assert.match(partialFail.errors.join('\n'), /at least 2 open Secret Scanning alert/i);
  assert.match(partialFail.errors.join('\n'), /HTTP 500/);
});

test('#1006: CI page-1 integration 403 on provider secret-scanning short-circuits generic call cleanly', () => {
  const seen = [];
  const res = checkSecurityAlerts({
    repoSlug: REPO,
    version: '2.16.0',
    env: { GITHUB_ACTIONS: 'true', RELEASE_VERIFIED_ALERTS_VERSION: '2.16.0' },
    runGh: makeAlertsGh(
      {
        providerSecretScanning: () => ({
          status: 1,
          stdout: 'HTTP/2.0 403 Forbidden\r\n\r\n{"message":"Resource not accessible by integration"}',
          stderr: 'gh: Resource not accessible by integration (HTTP 403)',
        }),
      },
      seen
    ),
  });
  assert.equal(res.ok, true, res.errors.join('\n'));
  assert.equal(res.secretScanning.unverifiedInCi, true);
  assert.equal(res.secretScanning.pages, 1);
  const secretCalls = seen.filter((args) => args.at(-1).includes('/secret-scanning/alerts'));
  assert.equal(secretCalls.length, 1, 'should not make redundant generic query after page-1 integration 403');
});

test('#1006: runReleaseChecks --check-alerts fails when an open generic secret-scanning alert exists', () => {
  const res = runReleaseChecks({
    repoRoot: REPO_ROOT,
    checkAlerts: true,
    skipPack: true,
    skipScreenshots: true,
    skipTrustIndex: true,
    skipNarrativeFreshness: true,
    env: {},
    runGh: makeAlertsGh({
      providerSecretScanning: () => http200([]),
      genericSecretScanning: () =>
        http200([{ number: 1, state: 'open', secret_type: 'http_bearer_authentication_header' }]),
    }),
  });

  assert.equal(res.ok, false, 'runReleaseChecks --check-alerts must fail on open generic secret alert');
  assert.match(res.errors.join('\n'), /1 open Secret Scanning alert/i);
  assert.ok(
    res.summary.some((line) => line.includes('security-alerts: FAIL') && line.includes('secret-scanning: 1')),
    `expected security-alerts FAIL summary with secret-scanning: 1, got: ${res.summary.join(' | ')}`
  );
});
