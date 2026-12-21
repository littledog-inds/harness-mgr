import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rmTemp } from '../helpers/rm-temp.js';

// Isolate module-level cache paths BEFORE importing self-update.js / versions.js
const ISOLATED_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-212-env-'));
const ISOLATED_HOME = path.join(ISOLATED_ROOT, 'home');
const ISOLATED_LOCAL = path.join(ISOLATED_HOME, 'AppData', 'Local');
fs.mkdirSync(ISOLATED_LOCAL, { recursive: true });

after(() => {
  rmTemp(ISOLATED_ROOT);
});

async function importModulesIsolated() {
  const overrides = {
    HOME: ISOLATED_HOME,
    USERPROFILE: ISOLATED_HOME,
    LOCALAPPDATA: ISOLATED_LOCAL,
    XDG_CONFIG_HOME: ISOLATED_LOCAL,
    XDG_CACHE_HOME: ISOLATED_LOCAL,
  };
  const saved = new Map();
  for (const [k, v] of Object.entries(overrides)) {
    saved.set(k, Object.hasOwn(process.env, k) ? process.env[k] : undefined);
    process.env[k] = v;
  }
  try {
    const [versionsMod, selfUpdateMod, packagesMod, actionsMod] = await Promise.all([
      import('../../src/versions.js'),
      import('../../src/self-update.js'),
      import('../../src/cli/packages.js'),
      import('../../src/tui/actions.js'),
    ]);
    return { versionsMod, selfUpdateMod, packagesMod, actionsMod };
  } finally {
    for (const [k, prev] of saved.entries()) {
      if (prev === undefined) delete process.env[k];
      else process.env[k] = prev;
    }
  }
}

const {
  versionsMod: {
    getGithubApiAuthHeaders,
    resolveGithubLatestReleaseRedirect,
    checkLatestVersions,
    fetchJson,
  },
  selfUpdateMod: {
    HM_GITHUB_REPO,
    HM_RELEASES_URL,
    HM_NPM_URL,
    detectInstallMode,
    checkSelfUpdate,
    runSelfUpdate,
  },
  packagesMod: { cmdSelfUpdate },
  actionsMod: { createTuiActions },
} = await importModulesIsolated();

function createTempDir(t, prefix = 'hm-212-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    rmTemp(dir);
  });
  return dir;
}

async function startMockServer(t, handler) {
  const proxyEnvNames = new Set(['http_proxy', 'https_proxy', 'all_proxy', 'no_proxy']);
  const savedProxyEnv = new Map();
  for (const key of Object.keys(process.env)) {
    if (proxyEnvNames.has(key.toLowerCase())) {
      savedProxyEnv.set(key, process.env[key]);
      delete process.env[key];
    }
  }
  t.after(() => {
    for (const [key, val] of savedProxyEnv.entries()) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  });
  const server = http.createServer(handler);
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
    await new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  });
  return { server, port, baseUrl: `http://127.0.0.1:${port}` };
}

function withEnv(t, patch) {
  const saved = new Map();
  for (const [k, v] of Object.entries(patch)) {
    saved.set(k, Object.hasOwn(process.env, k) ? process.env[k] : undefined);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const restore = () => {
    for (const [k, prev] of saved.entries()) {
      if (prev === undefined) delete process.env[k];
      else process.env[k] = prev;
    }
  };
  t.after(restore);
  return restore;
}

function withScopedFetch(t, interceptor) {
  const origFetch = globalThis.fetch;
  const proxyEnvNames = new Set(['http_proxy', 'https_proxy', 'all_proxy', 'no_proxy']);
  const savedProxyEnv = new Map();
  for (const key of Object.keys(process.env)) {
    if (proxyEnvNames.has(key.toLowerCase())) {
      savedProxyEnv.set(key, process.env[key]);
      delete process.env[key];
    }
  }
  globalThis.fetch = async (input, init) => {
    const rawUrl = typeof input === 'string' ? input : input?.url;
    return interceptor(rawUrl, init, origFetch);
  };
  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    globalThis.fetch = origFetch;
    for (const [key, val] of savedProxyEnv.entries()) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  };
  t.after(restore);
  return restore;
}

// ═════════════════════════════════════════════════════════════════════════════
// 1. Optional GITHUB_TOKEN / GH_TOKEN auth header scoping
// ═════════════════════════════════════════════════════════════════════════════

test('github auth headers: attaches Bearer token ONLY to official https://api.github.com', () => {
  const token = 'ghp_testTokenValue1234567890';
  const apiHeaders = getGithubApiAuthHeaders('https://api.github.com/repos/owner/repo/releases/latest', {
    GITHUB_TOKEN: token,
  });
  assert.equal(apiHeaders.Authorization, `Bearer ${token}`);

  // GH_TOKEN fallback when GITHUB_TOKEN is unset
  const ghHeaders = getGithubApiAuthHeaders('https://api.github.com/repos/owner/repo', {
    GH_TOKEN: 'gho_fallbackToken999',
  });
  assert.equal(ghHeaders.Authorization, 'Bearer gho_fallbackToken999');

  // GITHUB_TOKEN takes precedence over GH_TOKEN
  const bothHeaders = getGithubApiAuthHeaders('https://api.github.com/repos/owner/repo', {
    GITHUB_TOKEN: 'ghp_primary',
    GH_TOKEN: 'gho_secondary',
  });
  assert.equal(bothHeaders.Authorization, 'Bearer ghp_primary');

  // MUST NEVER send tokens to non-api.github.com hosts or non-HTTPS URLs
  const forbiddenUrls = [
    'https://github.com/owner/repo/releases/latest',
    'http://api.github.com/repos/owner/repo/releases/latest',
    'https://evil.example/repos/owner/repo/releases/latest',
    'https://api.github.com.evil.example/repos/owner/repo',
    'https://user:pass@api.github.com/repos/owner/repo',
    'https://registry.npmjs.org/harness-mgr/latest',
    'http://127.0.0.1:8080/repos/owner/repo',
    'not-a-valid-url',
  ];
  for (const url of forbiddenUrls) {
    const h = getGithubApiAuthHeaders(url, { GITHUB_TOKEN: token, GH_TOKEN: token });
    assert.equal(h.Authorization, undefined, `Token must never be attached to ${url}`);
  }

  // Reject tokens containing CR/LF or control characters
  const badTokenHeaders = getGithubApiAuthHeaders('https://api.github.com/repos/owner/repo', {
    GITHUB_TOKEN: 'ghp_bad\r\nX-Injected: 1',
  });
  assert.equal(badTokenHeaders.Authorization, undefined);
});

test('fetchJson: sends Authorization only to https://api.github.com and never to other registries', async (t) => {
  const seen = [];
  withEnv(t, { GITHUB_TOKEN: 'ghp_secret_unit_test', GH_TOKEN: undefined });
  withScopedFetch(t, async (rawUrl, init) => {
    seen.push({ url: rawUrl, auth: init?.headers?.Authorization ?? null });
    return {
      ok: true,
      status: 200,
      async json() {
        return { version: '1.2.3', tag_name: 'v1.2.3' };
      },
    };
  });

  await fetchJson('https://api.github.com/repos/acme/tool/releases/latest');
  await fetchJson('https://registry.npmjs.org/acme-tool/latest');
  await fetchJson('https://pypi.org/pypi/acme-tool/json');

  assert.equal(seen[0].auth, 'Bearer ghp_secret_unit_test');
  assert.equal(seen[1].auth, null);
  assert.equal(seen[2].auth, null);
});

// ═════════════════════════════════════════════════════════════════════════════
// 2. GitHub releases/latest redirect fallback (403/429 resilience)
// ═════════════════════════════════════════════════════════════════════════════

test('resolveGithubLatestReleaseRedirect: parses v-prefixed, bare, and prerelease tags via manual HEAD redirect', async (t) => {
  let mode = 'v-prefixed';
  const seenRequests = [];

  const { baseUrl } = await startMockServer(t, (req, res) => {
    seenRequests.push({
      method: req.method,
      url: req.url,
      auth: req.headers.authorization || null,
    });
    res.setHeader('Connection', 'close');

    if (mode === 'v-prefixed') {
      res.writeHead(302, {
        Location: 'https://github.com/acme/demo/releases/tag/v2.8.1',
      });
      res.end();
      return;
    }
    if (mode === 'bare-semver') {
      res.writeHead(302, {
        Location: '/acme/demo/releases/tag/3.4.5',
      });
      res.end();
      return;
    }
    if (mode === 'prerelease-get-fallback') {
      if (req.method === 'HEAD') {
        res.writeHead(405);
        res.end();
        return;
      }
      res.writeHead(302, {
        Location: 'https://github.com/acme/demo/releases/tag/v4.0.0-rc.2',
      });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  withEnv(t, { GITHUB_TOKEN: 'ghp_must_not_leak_to_web', GH_TOKEN: undefined });

  const r1 = await resolveGithubLatestReleaseRedirect('acme/demo', { githubWebBaseUrl: baseUrl });
  assert.equal(r1?.version, '2.8.1');
  assert.equal(r1?.tag, 'v2.8.1');
  assert.equal(r1?.releaseUrl, 'https://github.com/acme/demo/releases/tag/v2.8.1');
  assert.equal(seenRequests[0].method, 'HEAD');
  assert.equal(seenRequests[0].auth, null);

  mode = 'bare-semver';
  const r2 = await resolveGithubLatestReleaseRedirect('acme/demo', { githubWebBaseUrl: baseUrl });
  assert.equal(r2?.version, '3.4.5');
  assert.equal(r2?.tag, '3.4.5');
  assert.equal(r2?.releaseUrl, 'https://github.com/acme/demo/releases/tag/3.4.5');

  mode = 'prerelease-get-fallback';
  const r3 = await resolveGithubLatestReleaseRedirect('acme/demo', { githubWebBaseUrl: baseUrl });
  assert.equal(r3?.version, '4.0.0-rc.2');
  assert.equal(r3?.tag, 'v4.0.0-rc.2');
  assert.equal(seenRequests.at(-2).method, 'HEAD');
  assert.equal(seenRequests.at(-1).method, 'GET');
  assert.equal(seenRequests.at(-1).auth, null);
});

test('resolveGithubLatestReleaseRedirect: strictly rejects untrusted hosts, HTTP downgrades, credentials, and invalid semver', async (t) => {
  const badLocations = [
    'http://github.com/acme/demo/releases/tag/v1.2.3', // HTTP downgrade
    'https://evil.example/acme/demo/releases/tag/v1.2.3', // untrusted host
    'https://user:pass@github.com/acme/demo/releases/tag/v1.2.3', // embedded credentials
    'https://github.com/acme/demo/releases/tag/not-a-semver', // invalid semver
    'https://github.com/acme/demo/releases/tag/v1.2.3;whoami', // injection attempt
    'https://github.com/acme/demo/releases', // no tag segment
    `https://github.com/acme/demo/releases/tag/v1.2.3-${'a'.repeat(65)}`, // >64 char prerelease
  ];

  let currentLocation = badLocations[0];
  let followed = false;
  const { baseUrl } = await startMockServer(t, (req, res) => {
    res.setHeader('Connection', 'close');
    if (req.url === '/acme/demo/releases/latest') {
      res.writeHead(302, { Location: currentLocation });
      res.end();
      return;
    }
    followed = true;
    res.writeHead(200);
    res.end('should never follow');
  });

  for (const loc of badLocations) {
    currentLocation = loc;
    const res = await resolveGithubLatestReleaseRedirect('acme/demo', { githubWebBaseUrl: baseUrl });
    assert.equal(res, null, `Expected redirect location to be rejected: ${loc}`);
  }
  assert.equal(followed, false, 'Redirect must use redirect: manual and never auto-follow');

  // Invalid repo slug rejected before making any network request
  const badRepo = await resolveGithubLatestReleaseRedirect('../evil/repo', { githubWebBaseUrl: baseUrl });
  assert.equal(badRepo, null);
});

test('checkSelfUpdate: falls back to github.com releases/latest redirect on 403 and 429 and never leaks token', async (t) => {
  const cacheDir = createTempDir(t, 'hm-212-su-cache-');
  const cacheFile = path.join(cacheDir, 'self-update-cache.json');
  const secretToken = 'ghp_superSecretNeverStoreOrLeak';
  let apiStatus = 403;
  let redirectLocation = `https://github.com/${HM_GITHUB_REPO}/releases/tag/v99.4.0`;
  const captured = [];

  const { baseUrl } = await startMockServer(t, (req, res) => {
    res.setHeader('Connection', 'close');
    if (req.url.startsWith('/api/')) {
      res.writeHead(apiStatus, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'API rate limit exceeded' }));
      return;
    }
    if (req.url === `/web/${HM_GITHUB_REPO}/releases/latest`) {
      res.writeHead(302, { Location: redirectLocation });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  withEnv(t, { GITHUB_TOKEN: secretToken, GH_TOKEN: undefined });
  withScopedFetch(t, (rawUrl, init, origFetch) => {
    const parsed = new URL(rawUrl);
    captured.push({
      hostname: parsed.hostname,
      protocol: parsed.protocol,
      redirect: init?.redirect || 'follow',
      auth: init?.headers?.Authorization ?? null,
    });
    if (parsed.hostname === 'api.github.com') {
      return origFetch(`${baseUrl}/api${parsed.pathname}`, init);
    }
    if (parsed.hostname === 'github.com') {
      return origFetch(`${baseUrl}/web${parsed.pathname}`, init);
    }
    throw new Error(`Unexpected host: ${parsed.hostname}`);
  });

  // 1. 403 rate limit -> redirect fallback resolves v99.4.0
  const res403 = await checkSelfUpdate({ force: true, cacheFile });
  assert.equal(res403.latestVersion, '99.4.0');
  assert.equal(res403.updateAvailable, true);
  assert.equal(res403.releaseUrl, `https://github.com/${HM_GITHUB_REPO}/releases/tag/v99.4.0`);
  assert.equal(res403.error, undefined);
  assert.equal(captured[0].hostname, 'api.github.com');
  assert.equal(captured[0].auth, `Bearer ${secretToken}`);
  assert.equal(captured[1].hostname, 'github.com');
  assert.equal(captured[1].redirect, 'manual');
  assert.equal(captured[1].auth, null, 'Token must NEVER be sent to github.com redirect fallback');

  // Verify cache file never contains the token
  const rawCache = fs.readFileSync(cacheFile, 'utf8');
  assert.equal(rawCache.includes(secretToken), false);

  // 2. 429 rate limit -> redirect fallback resolves bare tag 99.5.0-beta.1
  apiStatus = 429;
  redirectLocation = `https://github.com/${HM_GITHUB_REPO}/releases/tag/99.5.0-beta.1`;
  const res429 = await checkSelfUpdate({ force: true, cacheFile });
  assert.equal(res429.latestVersion, '99.5.0-beta.1');
  assert.equal(res429.updateAvailable, true);
  assert.equal(res429.error, undefined);
});

test('checkLatestVersions: falls back to github.com releases/latest redirect when api.github.com returns 403 or 429', async (t) => {
  const cacheDir = createTempDir(t, 'hm-212-ver-cache-');
  const seen = [];

  const { baseUrl } = await startMockServer(t, (req, res) => {
    res.setHeader('Connection', 'close');
    if (req.url === '/api/repos/acme/rate-403/releases/latest') {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'rate limit' }));
      return;
    }
    if (req.url === '/api/repos/acme/rate-429/releases/latest') {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'too many requests' }));
      return;
    }
    if (req.url === '/web/acme/rate-403/releases/latest') {
      res.writeHead(302, { Location: 'https://github.com/acme/rate-403/releases/tag/v5.1.0' });
      res.end();
      return;
    }
    if (req.url === '/web/acme/rate-429/releases/latest') {
      res.writeHead(302, { Location: 'https://github.com/acme/rate-429/releases/tag/6.2.3' });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  withEnv(t, { GITHUB_TOKEN: 'ghp_versions_token', GH_TOKEN: undefined });
  withScopedFetch(t, (rawUrl, init, origFetch) => {
    const parsed = new URL(rawUrl);
    seen.push({ host: parsed.hostname, redirect: init?.redirect || 'follow', auth: init?.headers?.Authorization ?? null });
    if (parsed.hostname === 'api.github.com') {
      return origFetch(`${baseUrl}/api${parsed.pathname}`, init);
    }
    if (parsed.hostname === 'github.com') {
      return origFetch(`${baseUrl}/web${parsed.pathname}`, init);
    }
    throw new Error(`Unexpected host: ${parsed.hostname}`);
  });

  const harnesses = [
    {
      id: 'tool-403',
      installed: true,
      installedVersion: '5.0.0',
      latestSource: { type: 'github', repo: 'acme/rate-403' },
    },
    {
      id: 'tool-429',
      installed: true,
      installedVersion: '6.2.3',
      latestSource: { type: 'github', repo: 'acme/rate-429' },
    },
  ];

  const out = await checkLatestVersions(harnesses, { cacheDir, force: true, includeStars: false });
  assert.equal(out[0].latestVersion, '5.1.0');
  assert.equal(out[0].updateStatus, 'outdated');
  assert.equal(out[1].latestVersion, '6.2.3');
  assert.equal(out[1].updateStatus, 'up-to-date');

  // Verify redirect requests had redirect: 'manual' and NO Authorization header
  const webCalls = seen.filter((s) => s.host === 'github.com');
  assert.equal(webCalls.length, 2);
  for (const wc of webCalls) {
    assert.equal(wc.redirect, 'manual');
    assert.equal(wc.auth, null);
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// 3. Install mode detection & in-place self-update (release & global npm)
// ═════════════════════════════════════════════════════════════════════════════

test('detectInstallMode: classifies git, release marker variants, global npm, and manual installs', (t) => {
  const root = createTempDir(t, 'hm-212-modes-');

  // 1. git checkout
  const gitDir = path.join(root, 'git-install');
  fs.mkdirSync(path.join(gitDir, '.git'), { recursive: true });
  fs.writeFileSync(path.join(gitDir, 'package.json'), JSON.stringify({ name: 'harness-mgr', version: '2.5.0' }));
  const gitMode = detectInstallMode(gitDir);
  assert.equal(gitMode.mode, 'git');
  assert.equal(gitMode.canSelfUpdate, true);

  // 2. installer-managed release (.hm-installer-release.json)
  const relDir = path.join(root, 'release-install');
  fs.mkdirSync(relDir, { recursive: true });
  fs.writeFileSync(path.join(relDir, 'package.json'), JSON.stringify({ name: 'harness-mgr', version: '2.5.0' }));
  fs.writeFileSync(
    path.join(relDir, '.hm-installer-release.json'),
    JSON.stringify({ managedBy: 'harness-manager-installer', mode: 'release', version: 'v2.5.0' })
  );
  const relMode = detectInstallMode(relDir);
  assert.equal(relMode.mode, 'release');
  assert.equal(relMode.canSelfUpdate, true);
  assert.equal(relMode.markerFile, '.hm-installer-release.json');

  // 3. non-installer marker filenames (.harness-manager-release.json / .hm-release.json) -> manual
  for (const legacyName of ['.harness-manager-release.json', '.hm-release.json']) {
    const altRelDir = path.join(root, `alt-${legacyName.replace(/[^a-z0-9]/gi, '')}`);
    fs.mkdirSync(altRelDir, { recursive: true });
    fs.writeFileSync(path.join(altRelDir, 'package.json'), JSON.stringify({ name: 'harness-mgr', version: '2.5.0' }));
    fs.writeFileSync(
      path.join(altRelDir, legacyName),
      JSON.stringify({ managedBy: 'harness-manager-installer', mode: 'release', version: 'v2.5.0' })
    );
    const altMode = detectInstallMode(altRelDir);
    assert.equal(altMode.mode, 'manual', `${legacyName} must be treated as manual`);
    assert.equal(altMode.canSelfUpdate, false);
  }

  // 4. invalid ownership marker -> manual
  const badMarkerDir = path.join(root, 'bad-marker');
  fs.mkdirSync(badMarkerDir, { recursive: true });
  fs.writeFileSync(path.join(badMarkerDir, 'package.json'), JSON.stringify({ name: 'harness-mgr', version: '2.5.0' }));
  fs.writeFileSync(
    path.join(badMarkerDir, '.hm-installer-release.json'),
    JSON.stringify({ managedBy: 'someone-else', mode: 'release' })
  );
  const badMode = detectInstallMode(badMarkerDir);
  assert.equal(badMode.mode, 'manual');
  assert.equal(badMode.canSelfUpdate, false);

  // 5. global npm install under node_modules/harness-mgr
  const npmDir = path.join(root, 'prefix', 'lib', 'node_modules', 'harness-mgr');
  fs.mkdirSync(npmDir, { recursive: true });
  fs.writeFileSync(path.join(npmDir, 'package.json'), JSON.stringify({ name: 'harness-mgr', version: '2.5.0' }));
  const npmMode = detectInstallMode(npmDir);
  assert.equal(npmMode.mode, 'npm');
  assert.equal(npmMode.canSelfUpdate, true);
  assert.equal(npmMode.packageName, 'harness-mgr');

  // 5b. npx cache path under _npx must NOT be classified as global npm install
  const npxDir = path.join(root, 'npm-cache', '_npx', 'abc123', 'node_modules', 'harness-mgr');
  fs.mkdirSync(npxDir, { recursive: true });
  fs.writeFileSync(path.join(npxDir, 'package.json'), JSON.stringify({ name: 'harness-mgr', version: '2.5.0' }));
  const npxMode = detectInstallMode(npxDir);
  assert.equal(npxMode.mode, 'manual');
  assert.equal(npxMode.canSelfUpdate, false);

  // 6. unmanaged plain directory -> manual
  const manualDir = path.join(root, 'unmanaged');
  fs.mkdirSync(manualDir, { recursive: true });
  fs.writeFileSync(path.join(manualDir, 'package.json'), JSON.stringify({ name: 'harness-mgr', version: '2.5.0' }));
  const manualMode = detectInstallMode(manualDir);
  assert.equal(manualMode.mode, 'manual');
  assert.equal(manualMode.canSelfUpdate, false);
});

test('runSelfUpdate: updates installer-managed release in place on POSIX and Windows with strict semver & temp script copy', async (t) => {
  const root = createTempDir(t, 'hm-212-rel-update-');
  const installDir = path.join(root, 'app');
  fs.mkdirSync(path.join(installDir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(installDir, 'package.json'), JSON.stringify({ name: 'harness-mgr', version: '2.5.0' }));
  fs.writeFileSync(
    path.join(installDir, '.hm-installer-release.json'),
    JSON.stringify({ managedBy: 'harness-manager-installer', mode: 'release', version: 'v2.5.0' })
  );
  fs.writeFileSync(path.join(installDir, 'scripts', 'install.sh'), '#!/usr/bin/env bash\necho ok\n');
  fs.writeFileSync(path.join(installDir, 'scripts', 'install.ps1'), 'Write-Host "ok"\n');

  // POSIX release update
  let posixCall = null;
  const posixRes = await runSelfUpdate(() => {}, {
    installDir,
    platform: 'linux',
    expectedVersion: '2.6.0',
    runCommand: async (cmd, args, opts) => {
      posixCall = { cmd, args, cwd: opts.cwd, scriptExistsDuringRun: fs.existsSync(args[0]) };
      // Simulate installer updating package.json to 2.6.0
      fs.writeFileSync(path.join(installDir, 'package.json'), JSON.stringify({ name: 'harness-mgr', version: '2.6.0' }));
      return { ok: true, code: 0 };
    },
  });
  assert.equal(posixRes.ok, true);
  assert.equal(posixRes.mode, 'release');
  assert.equal(posixRes.updated, true);
  assert.equal(posixRes.beforeVer, '2.5.0');
  assert.equal(posixRes.afterVer, '2.6.0');
  assert.equal(posixCall.cmd, '/bin/bash');
  assert.equal(posixCall.scriptExistsDuringRun, true);
  assert.notEqual(path.resolve(posixCall.cwd), path.resolve(installDir), 'cwd must be outside installDir');
  assert.equal(fs.existsSync(posixCall.args[0]), false, 'temp installer copy must be cleaned up after run');
  assert.deepEqual(posixCall.args.slice(1), ['--dir', installDir, '--yes', '--version', 'v2.6.0']);

  // Windows release update
  fs.writeFileSync(path.join(installDir, 'package.json'), JSON.stringify({ name: 'harness-mgr', version: '2.6.0' }));
  let winCall = null;
  const winRes = await runSelfUpdate(() => {}, {
    installDir,
    platform: 'win32',
    expectedVersion: '2.7.0',
    powershellBin: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    runCommand: async (cmd, args, opts) => {
      const fileIdx = args.indexOf('-File');
      winCall = {
        cmd,
        args,
        cwd: opts.cwd,
        tempScript: fileIdx >= 0 ? args[fileIdx + 1] : null,
        scriptExistsDuringRun: fileIdx >= 0 ? fs.existsSync(args[fileIdx + 1]) : false,
      };
      fs.writeFileSync(path.join(installDir, 'package.json'), JSON.stringify({ name: 'harness-mgr', version: '2.7.0' }));
      return { ok: true, code: 0 };
    },
  });
  assert.equal(winRes.ok, true);
  assert.equal(winRes.mode, 'release');
  assert.equal(winRes.updated, true);
  assert.equal(winRes.afterVer, '2.7.0');
  assert.equal(winCall.cmd, 'C:\\Program Files\\PowerShell\\7\\pwsh.exe');
  assert.equal(winCall.scriptExistsDuringRun, true);
  assert.notEqual(path.resolve(winCall.cwd), path.resolve(installDir));
  assert.equal(fs.existsSync(winCall.tempScript), false, 'temp install.ps1 copy must be cleaned up');
  assert.ok(winCall.args.includes('-NoProfile'));
  assert.ok(winCall.args.includes('-InstallDir'));
  assert.ok(winCall.args.includes(installDir));
  assert.ok(winCall.args.includes('-Yes'));
  assert.ok(winCall.args.includes('-Version'));
  assert.ok(winCall.args.includes('v2.7.0'));

  // Rejects untrusted/malicious expectedVersion before spawning anything
  let spawned = false;
  const badVerRes = await runSelfUpdate(() => {}, {
    installDir,
    platform: 'linux',
    expectedVersion: '2.8.0; whoami',
    runCommand: async () => {
      spawned = true;
      return { ok: true, code: 0 };
    },
  });
  assert.equal(badVerRes.ok, false);
  assert.equal(spawned, false);
});

test('runSelfUpdate: updates global npm install via verified npm root -g, private temp cwd, and npm registry', async (t) => {
  const root = createTempDir(t, 'hm-212-npm-update-');
  const globalRoot = path.join(root, 'global', 'node_modules');
  const npmDir = path.join(globalRoot, 'harness-mgr');
  fs.mkdirSync(npmDir, { recursive: true });
  fs.writeFileSync(path.join(npmDir, 'package.json'), JSON.stringify({ name: 'harness-mgr', version: '2.5.0' }));

  const { baseUrl: npmRegistryBaseUrl } = await startMockServer(t, (req, res) => {
    res.setHeader('Connection', 'close');
    if (req.url === '/harness-mgr/latest') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: '2.7.0' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const fakeNpmBin = process.platform === 'win32' ? 'C:\\Program Files\\nodejs\\npm.cmd' : '/usr/local/bin/npm';
  const execCalls = [];
  const execCaptureMock = async (cmd, args, opts) => {
    execCalls.push({ cmd, args, cwd: opts.cwd });
    return { code: 0, stdout: `${globalRoot}\n`, stderr: '' };
  };

  const calls = [];
  const resPinned = await runSelfUpdate(() => {}, {
    installDir: npmDir,
    expectedVersion: '2.6.1',
    npmBin: fakeNpmBin,
    execCapture: execCaptureMock,
    runCommand: async (cmd, args, opts) => {
      calls.push({ cmd, args, cwd: opts.cwd, cwdExistsDuringRun: fs.existsSync(opts.cwd) });
      fs.writeFileSync(path.join(npmDir, 'package.json'), JSON.stringify({ name: 'harness-mgr', version: '2.6.1' }));
      return { ok: true, code: 0 };
    },
  });

  assert.equal(resPinned.ok, true);
  assert.equal(resPinned.mode, 'npm');
  assert.equal(resPinned.updated, true);
  assert.equal(resPinned.beforeVer, '2.5.0');
  assert.equal(resPinned.afterVer, '2.6.1');
  assert.equal(execCalls[0].cmd, fakeNpmBin);
  assert.deepEqual(execCalls[0].args, ['root', '-g']);
  assert.equal(calls[0].cmd, fakeNpmBin);
  assert.deepEqual(calls[0].args, ['install', '-g', 'harness-mgr@2.6.1']);
  assert.equal(calls[0].cwdExistsDuringRun, true);
  assert.notEqual(path.resolve(calls[0].cwd), path.resolve(npmDir));
  assert.notEqual(path.resolve(calls[0].cwd), path.resolve(os.tmpdir()), 'must use private temp dir, not shared os.tmpdir()');
  assert.equal(fs.existsSync(calls[0].cwd), false, 'private npm temp cwd must be cleaned up');

  // No expectedVersion -> resolves target version against npm registry (never unverified @latest)
  const resRegistry = await runSelfUpdate(() => {}, {
    installDir: npmDir,
    npmBin: fakeNpmBin,
    npmRegistryBaseUrl,
    execCapture: execCaptureMock,
    runCommand: async (cmd, args, opts) => {
      calls.push({ cmd, args, cwd: opts.cwd });
      fs.writeFileSync(path.join(npmDir, 'package.json'), JSON.stringify({ name: 'harness-mgr', version: '2.7.0' }));
      return { ok: true, code: 0 };
    },
  });
  assert.equal(resRegistry.ok, true);
  assert.equal(resRegistry.mode, 'npm');
  assert.deepEqual(calls[1].args, ['install', '-g', 'harness-mgr@2.7.0']);

  // Rejects command injection in expectedVersion
  const badNpmRes = await runSelfUpdate(() => {}, {
    installDir: npmDir,
    expectedVersion: '2.7.0 && calc',
    npmBin: fakeNpmBin,
    execCapture: execCaptureMock,
    runCommand: async () => {
      throw new Error('must not execute');
    },
  });
  assert.equal(badNpmRes.ok, false);
});

test('#1415: WinGet portable installs get manual upgrade guidance only on Windows', async (t) => {
  const { buildSelfUpdatePreview } = await import('../../src/cli/update-plan.js');
  const root = createTempDir(t);
  function portable(dir, name = 'harness-mgr') {
    const installDir = path.join(root, dir);
    fs.mkdirSync(installDir, { recursive: true });
    fs.writeFileSync(path.join(installDir, 'package.json'), JSON.stringify({ name, version: '2.5.0' }));
    return installDir;
  }
  const packageDir = 'LittleDogInds.HarnessManager_Microsoft.Winget.Source_8wekyb3d8bbwe';
  const user = portable(`Microsoft/WinGet/Packages/${packageDir}`);
  const machine = portable('Program Files/WINGET/packages/littledoginds.harnessmanager__DefaultSource');
  const hint = 'Run `winget source update` then `winget upgrade --id LittleDogInds.HarnessManager --exact`.';
  for (const installDir of [user, machine]) {
    const info = detectInstallMode(installDir, { isWin: true });
    assert.equal(info.mode, 'winget');
    assert.equal(info.canSelfUpdate, false);
    const lines = [];
    const res = await runSelfUpdate((line) => lines.push(line), {
      installDir, platform: 'win32', force: true, runCommand: assert.fail, execCapture: assert.fail,
    });
    assert.equal(res.manual, true);
    assert.equal(res.mode, 'winget');
    assert.equal(res.afterVer, res.beforeVer);
    assert.ok(lines.includes(hint));
    const check = { installMode: info.mode, updateAvailable: true };
    const preview = buildSelfUpdatePreview(check);
    assert.deepEqual(preview.planned, []);
    assert.equal(preview.manualTargets[0].command, null);
    assert.equal(preview.manualTargets[0].label, hint);
    assert.equal(buildSelfUpdatePreview({ ...check, updateAvailable: false }).manualTargets.length, 0);
  }
  for (const installDir of [
    portable(`portable/Packages/${packageDir}`),
    portable('WinGet/Packages/LittleDogInds.HarnessManagerOther_source'),
    portable('WinGet/Packages/LittleDogInds.HarnessManager_'),
    portable(`WinGet/Packages/${packageDir}`, 'unrelated'),
  ]) {
    assert.equal(detectInstallMode(installDir, { isWin: true }).mode, 'manual');
  }
  for (const [platform, env] of [['darwin', {}], ['linux', {}], ['linux', { WSL_DISTRO_NAME: 'test' }]]) {
    const lines = [];
    const res = await runSelfUpdate((line) => lines.push(line), { installDir: user, platform, env });
    assert.equal(res.mode, 'manual');
    assert.ok(!lines.join(' ').includes('winget source update'));
  }
});

test('runSelfUpdate: refuses unmanaged manual directory cleanly', async (t) => {
  const root = createTempDir(t, 'hm-212-manual-');
  const manualDir = path.join(root, 'manual-app');
  fs.mkdirSync(manualDir, { recursive: true });
  fs.writeFileSync(path.join(manualDir, 'package.json'), JSON.stringify({ name: 'harness-mgr', version: '2.5.0' }));

  const lines = [];
  const res = await runSelfUpdate((line) => lines.push(line), { installDir: manualDir });
  assert.equal(res.ok, false);
  assert.equal(res.manual, true);
  assert.equal(res.mode, 'manual');
  assert.equal(res.releaseUrl, HM_RELEASES_URL);
});

// ═════════════════════════════════════════════════════════════════════════════
// 4. TUI confirmSelfUpdate for release, npm, and manual modes
// ═════════════════════════════════════════════════════════════════════════════

test('TUI confirmSelfUpdate: opens in-place confirmation modal for release and npm installs, browser for manual', async () => {
  const openedUrls = [];
  const modalRuns = [];
  const selfUpdateCalls = [];
  const state = {
    appVersion: '2.5.0',
    selfUpdate: null,
    confirm: null,
    notice: null,
    harnesses: [],
  };

  const actions = createTuiActions({
    state,
    runtime: { exited: false, tuiSuspended: false },
    services: {
      openExternalTarget: (url) => openedUrls.push(url),
      runSelfUpdate: async (onLine, opts) => {
        selfUpdateCalls.push(opts);
        onLine('Updated');
        return { ok: true };
      },
    },
    core: {
      setNotice: (level, text) => {
        state.notice = { level, text };
      },
      render: () => {},
      runInModal: async (title, fn, opts) => {
        modalRuns.push({ title, opts });
        return await fn(() => {}, null);
      },
    },
  });

  // 1. Release install opens confirm modal (NOT external browser)
  state.selfUpdate = {
    currentVersion: '2.5.0',
    latestVersion: '2.6.0',
    updateAvailable: true,
    isGitCheckout: false,
    installMode: 'release',
    canSelfUpdate: true,
    releaseUrl: 'https://github.com/littledog-inds/harness-mgr/releases/tag/v2.6.0',
  };
  actions.confirmSelfUpdate();
  assert.equal(openedUrls.length, 0);
  assert.ok(state.confirm, 'Expected confirm modal for release install');
  assert.match(state.confirm.lines.join('\n'), /install\.(?:ps1|sh)/i);
  await state.confirm.onConfirm();
  assert.equal(modalRuns.length, 1);
  assert.equal(modalRuns[0].opts.allowRestart, true);
  assert.equal(selfUpdateCalls[0].expectedVersion, '2.6.0');

  // 2. Global npm install opens confirm modal with npm install -g hint
  state.confirm = null;
  state.selfUpdate = {
    currentVersion: '2.5.0',
    latestVersion: '2.6.0',
    updateAvailable: true,
    isGitCheckout: false,
    installMode: 'npm',
    canSelfUpdate: true,
    releaseUrl: 'https://github.com/littledog-inds/harness-mgr/releases/tag/v2.6.0',
  };
  actions.confirmSelfUpdate();
  assert.equal(openedUrls.length, 0);
  assert.ok(state.confirm, 'Expected confirm modal for global npm install');
  assert.match(state.confirm.lines.join('\n'), /npm install -g harness-mgr@2\.6\.0/);
  await state.confirm.onConfirm();
  assert.equal(selfUpdateCalls.length, 2);

  // WinGet users upgrade outside hm, without a browser or an in-place update.
  state.confirm = null;
  state.selfUpdate = { updateAvailable: true, installMode: 'winget', canSelfUpdate: false };
  actions.confirmSelfUpdate();
  assert.equal(state.confirm, null);
  assert.equal(openedUrls.length, 0);
  const { renderTextModal } = await import('../../src/tui/modals.js');
  for (const width of [80, 120]) {
    const rows = renderTextModal(state.textModal, width, 16);
    const refresh = rows.findIndex((row) => row.includes('winget source update'));
    assert.ok(refresh >= 0);
    assert.ok(rows[refresh + 1].includes('winget upgrade --id LittleDogInds.HarnessManager --exact'));
  }
  state.textModal = null;

  // 3. Manual install opens release page in browser
  state.confirm = null;
  state.selfUpdate = {
    currentVersion: '2.5.0',
    latestVersion: '2.6.0',
    updateAvailable: true,
    isGitCheckout: false,
    installMode: 'manual',
    canSelfUpdate: false,
    releaseUrl: 'https://github.com/littledog-inds/harness-mgr/releases/tag/v2.6.0',
  };
  actions.confirmSelfUpdate();
  assert.equal(state.confirm, null);
  assert.equal(openedUrls.length, 1);
  assert.equal(openedUrls[0], 'https://github.com/littledog-inds/harness-mgr/releases/tag/v2.6.0');
});

test('runSelfUpdate: handles already-up-to-date short-circuit, force reinstall, missing script, command failures, and version mismatch', async (t) => {
  const root = createTempDir(t, 'hm-212-edge-');

  // 1. Release install already up to date -> skips command unless force=true
  const relDir = path.join(root, 'rel-uptodate');
  fs.mkdirSync(path.join(relDir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(relDir, 'package.json'), JSON.stringify({ name: 'harness-mgr', version: '2.6.0' }));
  fs.writeFileSync(
    path.join(relDir, '.hm-installer-release.json'),
    JSON.stringify({ managedBy: 'harness-manager-installer', mode: 'release', version: 'v2.6.0' })
  );
  fs.writeFileSync(path.join(relDir, 'scripts', 'install.sh'), '#!/usr/bin/env bash\necho ok\n');

  let relRuns = 0;
  const noOpRes = await runSelfUpdate(() => {}, {
    installDir: relDir,
    platform: 'linux',
    expectedVersion: '2.6.0',
    runCommand: async () => {
      relRuns += 1;
      return { ok: true, code: 0 };
    },
  });
  assert.equal(noOpRes.ok, true);
  assert.equal(noOpRes.updated, false);
  assert.equal(relRuns, 0);

  const forcedRes = await runSelfUpdate(() => {}, {
    installDir: relDir,
    platform: 'linux',
    expectedVersion: '2.6.0',
    force: true,
    runCommand: async () => {
      relRuns += 1;
      return { ok: true, code: 0 };
    },
  });
  assert.equal(forcedRes.ok, true);
  assert.equal(relRuns, 1);

  // Release command failure & version mismatch
  const relFailRes = await runSelfUpdate(() => {}, {
    installDir: relDir,
    platform: 'linux',
    expectedVersion: '2.7.0',
    runCommand: async () => ({ ok: false, cancelled: false, code: 1, error: 'download failed' }),
  });
  assert.equal(relFailRes.ok, false);
  assert.equal(relFailRes.mode, 'release');

  const relBelowRes = await runSelfUpdate(() => {}, {
    installDir: relDir,
    platform: 'linux',
    expectedVersion: '2.7.0',
    runCommand: async () => ({ ok: true, code: 0 }), // does not bump package.json
  });
  assert.equal(relBelowRes.ok, false);
  assert.equal(relBelowRes.expectedVersion, '2.7.0');

  // Missing installer script -> manual fallback
  fs.unlinkSync(path.join(relDir, 'scripts', 'install.sh'));
  const missingScriptRes = await runSelfUpdate(() => {}, {
    installDir: relDir,
    platform: 'linux',
    expectedVersion: '2.7.0',
  });
  assert.equal(missingScriptRes.ok, false);
  assert.equal(missingScriptRes.manual, true);

  // Missing PowerShell on win32 -> manual fallback
  fs.writeFileSync(path.join(relDir, 'scripts', 'install.ps1'), 'Write-Host "ok"\n');
  const noPsRes = await runSelfUpdate(() => {}, {
    installDir: relDir,
    platform: 'win32',
    expectedVersion: '2.7.0',
    resolveWindowsCommand: () => ({ path: null, isBatch: false }),
    resolveWindowsPowerShellExe: () => null,
  });
  assert.equal(noPsRes.ok, false);
  assert.equal(noPsRes.manual, true);

  // 2. npm already up to date, failure, and version mismatch
  const npmRoot = path.join(root, 'node_modules');
  const npmDir = path.join(npmRoot, 'harness-mgr');
  fs.mkdirSync(npmDir, { recursive: true });
  fs.writeFileSync(path.join(npmDir, 'package.json'), JSON.stringify({ name: 'harness-mgr', version: '2.6.0' }));
  const fakeNpmBin = process.platform === 'win32' ? 'C:\\Program Files\\nodejs\\npm.cmd' : '/usr/local/bin/npm';
  const execCaptureMock = async () => ({ code: 0, stdout: `${npmRoot}\n`, stderr: '' });

  let npmRuns = 0;
  const npmNoOp = await runSelfUpdate(() => {}, {
    installDir: npmDir,
    expectedVersion: '2.6.0',
    npmBin: fakeNpmBin,
    execCapture: execCaptureMock,
    runCommand: async () => {
      npmRuns += 1;
      return { ok: true, code: 0 };
    },
  });
  assert.equal(npmNoOp.ok, true);
  assert.equal(npmRuns, 0);

  const npmFail = await runSelfUpdate(() => {}, {
    installDir: npmDir,
    expectedVersion: '2.7.0',
    npmBin: fakeNpmBin,
    execCapture: execCaptureMock,
    runCommand: async () => ({ ok: false, cancelled: false, code: 1, error: 'EACCES' }),
  });
  assert.equal(npmFail.ok, false);
  assert.equal(npmFail.mode, 'npm');

  const npmBelow = await runSelfUpdate(() => {}, {
    installDir: npmDir,
    expectedVersion: '2.7.0',
    npmBin: fakeNpmBin,
    execCapture: execCaptureMock,
    runCommand: async () => ({ ok: true, code: 0 }),
  });
  assert.equal(npmBelow.ok, false);
  assert.equal(npmBelow.expectedVersion, '2.7.0');
});

// ═════════════════════════════════════════════════════════════════════════════
// 5. Codex adversarial review regression tests (findings #1–#9)
// ═════════════════════════════════════════════════════════════════════════════

test('review #1 & #3: npm self-update verifies npm root -g ownership and rejects unsafe npm PATH resolution', async (t) => {
  const root = createTempDir(t, 'hm-212-npm-own-');
  const localNpmDir = path.join(root, 'my-project', 'node_modules', 'harness-mgr');
  const otherGlobalRoot = path.join(root, 'other-global', 'node_modules');
  fs.mkdirSync(localNpmDir, { recursive: true });
  fs.mkdirSync(path.join(otherGlobalRoot, 'harness-mgr'), { recursive: true });
  fs.writeFileSync(path.join(localNpmDir, 'package.json'), JSON.stringify({ name: 'harness-mgr', version: '2.5.0' }));

  const fakeNpmBin = process.platform === 'win32' ? 'C:\\Program Files\\nodejs\\npm.cmd' : '/usr/local/bin/npm';
  let mutated = false;
  const mismatchRes = await runSelfUpdate(() => {}, {
    installDir: localNpmDir,
    expectedVersion: '2.6.0',
    npmBin: fakeNpmBin,
    execCapture: async () => ({ code: 0, stdout: `${otherGlobalRoot}\n`, stderr: '' }),
    runCommand: async () => {
      mutated = true;
      return { ok: true, code: 0 };
    },
  });
  assert.equal(mismatchRes.ok, false);
  assert.equal(mismatchRes.manual, true);
  assert.equal(mutated, false, 'must refuse mutation when npm root -g does not match installDir');

  // POSIX relative PATH ('.' or empty) must NEVER resolve a relative npm binary
  const relPathRes = await runSelfUpdate(() => {}, {
    installDir: localNpmDir,
    platform: 'linux',
    expectedVersion: '2.6.0',
    env: { PATH: '.:./bin:' },
    runCommand: async () => {
      mutated = true;
      return { ok: true, code: 0 };
    },
  });
  assert.equal(relPathRes.ok, false);
  assert.equal(relPathRes.manual, true);
  assert.equal(mutated, false);

  // Windows blocked CWD shadow for npm must refuse mutation
  const winShadowRes = await runSelfUpdate(() => {}, {
    installDir: localNpmDir,
    platform: 'win32',
    expectedVersion: '2.6.0',
    nodeExecPath: path.join(root, 'no-colocated-node', 'node.exe'),
    resolveWindowsCommand: () => ({ path: null, isBatch: false, blockedCwdShadow: true }),
    runCommand: async () => {
      mutated = true;
      return { ok: true, code: 0 };
    },
  });
  assert.equal(winShadowRes.ok, false);
  assert.equal(winShadowRes.manual, true);
  assert.equal(mutated, false);
});

test('review #2, #8, #9: release update blocks pre-abort, omits mid-swap signal, handles staging failure cleanly, and re-reads afterVer on nonzero exit', async (t) => {
  const root = createTempDir(t, 'hm-212-rel-hardening-');
  const installDir = path.join(root, 'app');
  fs.mkdirSync(path.join(installDir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(installDir, 'package.json'), JSON.stringify({ name: 'harness-mgr', version: '2.5.0' }));
  fs.writeFileSync(
    path.join(installDir, '.hm-installer-release.json'),
    JSON.stringify({ managedBy: 'harness-manager-installer', mode: 'release', version: 'v2.5.0' })
  );
  fs.writeFileSync(path.join(installDir, 'scripts', 'install.sh'), '#!/usr/bin/env bash\necho ok\n');

  // #2a: Pre-aborted signal cancels BEFORE launching installer
  const preAborted = new AbortController();
  preAborted.abort();
  let launched = false;
  const preAbortRes = await runSelfUpdate(() => {}, {
    installDir,
    platform: 'linux',
    expectedVersion: '2.6.0',
    signal: preAborted.signal,
    runCommand: async () => {
      launched = true;
      return { ok: true, code: 0 };
    },
  });
  assert.equal(preAbortRes.ok, false);
  assert.equal(preAbortRes.cancelled, true);
  assert.equal(launched, false);

  // #2b: Active signal is NOT passed to installer child process (preventing mid-swap kill) and logs deferral note
  const liveCtrl = new AbortController();
  const notedLines = [];
  let childReceivedSignal = 'unset';
  const nonInterruptRes = await runSelfUpdate((line) => notedLines.push(line), {
    installDir,
    platform: 'linux',
    expectedVersion: '2.6.0',
    signal: liveCtrl.signal,
    runCommand: async (_cmd, _args, opts) => {
      childReceivedSignal = opts.signal;
      fs.writeFileSync(path.join(installDir, 'package.json'), JSON.stringify({ name: 'harness-mgr', version: '2.6.0' }));
      return { ok: true, code: 0 };
    },
  });
  assert.equal(nonInterruptRes.ok, true);
  assert.equal(childReceivedSignal, undefined, 'signal must NOT be passed to release installer mid-swap');
  assert.ok(notedLines.some((l) => /cancellation is deferred/i.test(l)));

  // #8: Staging failure returns structured { ok: false, error } without throwing and cleans up partial tempDir
  let createdPartialDir = null;
  const stageFailRes = await runSelfUpdate(() => {}, {
    installDir,
    platform: 'linux',
    expectedVersion: '2.7.0',
    fsOps: {
      mkdtempSync: (prefix) => {
        createdPartialDir = fs.mkdtempSync(prefix);
        return createdPartialDir;
      },
      copyFileSync: () => {
        throw new Error('ENOSPC: no space left on device');
      },
    },
  });
  assert.equal(stageFailRes.ok, false);
  assert.equal(stageFailRes.mode, 'release');
  assert.match(stageFailRes.error, /ENOSPC/);
  assert.ok(createdPartialDir);
  assert.equal(fs.existsSync(createdPartialDir), false, 'partially staged temp dir must be cleaned up');

  // #9: Nonzero installer exit AFTER swap occurred still re-reads accurate afterVer
  const postSwapFailRes = await runSelfUpdate(() => {}, {
    installDir,
    platform: 'linux',
    expectedVersion: '2.8.0',
    runCommand: async () => {
      // Simulate directory swap succeeded (package.json now 2.8.0) before post-swap shim/launcher step failed
      fs.writeFileSync(path.join(installDir, 'package.json'), JSON.stringify({ name: 'harness-mgr', version: '2.8.0' }));
      return { ok: false, cancelled: false, code: 1, error: 'post-swap shim check failed' };
    },
  });
  assert.equal(postSwapFailRes.ok, false);
  assert.equal(postSwapFailRes.beforeVer, '2.6.0');
  assert.equal(postSwapFailRes.afterVer, '2.8.0');
  assert.equal(postSwapFailRes.updated, true);
});

test('review #4: checkSelfUpdate resolves global npm installs against npm registry, not GitHub releases', async (t) => {
  const root = createTempDir(t, 'hm-212-npm-check-');
  const cacheFile = path.join(root, 'self-update-cache.json');
  const npmDir = path.join(root, 'global', 'node_modules', 'harness-mgr');
  fs.mkdirSync(npmDir, { recursive: true });
  fs.writeFileSync(path.join(npmDir, 'package.json'), JSON.stringify({ name: 'harness-mgr', version: '2.6.0' }));

  let npmHits = 0;
  const { baseUrl: npmRegistryBaseUrl } = await startMockServer(t, (req, res) => {
    res.setHeader('Connection', 'close');
    if (req.url === '/harness-mgr/latest') {
      npmHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: '2.6.0' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  // Even if GitHub has a newer unreleased-to-npm version, npm install checks npm registry only
  const checkRes = await checkSelfUpdate({
    force: true,
    cacheFile,
    installDir: npmDir,
    npmRegistryBaseUrl,
  });
  assert.equal(npmHits, 1);
  assert.equal(checkRes.installMode, 'npm');
  assert.equal(checkRes.latestVersion, '2.6.0');
  assert.equal(checkRes.updateAvailable, false);
  assert.equal(checkRes.releaseUrl, HM_NPM_URL);
  assert.equal(checkRes.resolvedVia, 'npm');

  // Cache hit serves npm source cleanly with zero extra requests
  const cachedRes = await checkSelfUpdate({
    force: false,
    cacheFile,
    installDir: npmDir,
    npmRegistryBaseUrl,
  });
  assert.equal(npmHits, 1);
  assert.equal(cachedRes.cached, true);
  assert.equal(cachedRes.releaseUrl, HM_NPM_URL);
});

test('review #5: --force refuses to downgrade a newer installation in release and npm modes', async (t) => {
  const root = createTempDir(t, 'hm-212-no-downgrade-');

  const relDir = path.join(root, 'rel-newer');
  fs.mkdirSync(path.join(relDir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(relDir, 'package.json'), JSON.stringify({ name: 'harness-mgr', version: '3.0.0' }));
  fs.writeFileSync(
    path.join(relDir, '.hm-installer-release.json'),
    JSON.stringify({ managedBy: 'harness-manager-installer', mode: 'release', version: 'v3.0.0' })
  );
  fs.writeFileSync(path.join(relDir, 'scripts', 'install.sh'), '#!/usr/bin/env bash\necho ok\n');

  let relSpawned = false;
  const relDowngrade = await runSelfUpdate(() => {}, {
    installDir: relDir,
    platform: 'linux',
    expectedVersion: '2.6.1',
    force: true,
    runCommand: async () => {
      relSpawned = true;
      return { ok: true, code: 0 };
    },
  });
  assert.equal(relDowngrade.ok, false);
  assert.equal(relDowngrade.downgradeRefused, true);
  assert.equal(relSpawned, false);

  const npmRoot = path.join(root, 'global', 'node_modules');
  const npmDir = path.join(npmRoot, 'harness-mgr');
  fs.mkdirSync(npmDir, { recursive: true });
  fs.writeFileSync(path.join(npmDir, 'package.json'), JSON.stringify({ name: 'harness-mgr', version: '3.0.0' }));

  let npmSpawned = false;
  const npmDowngrade = await runSelfUpdate(() => {}, {
    installDir: npmDir,
    expectedVersion: '2.6.1',
    force: true,
    npmBin: '/usr/local/bin/npm',
    execCapture: async () => ({ code: 0, stdout: `${npmRoot}\n`, stderr: '' }),
    runCommand: async () => {
      npmSpawned = true;
      return { ok: true, code: 0 };
    },
  });
  assert.equal(npmDowngrade.ok, false);
  assert.equal(npmDowngrade.downgradeRefused, true);
  assert.equal(npmSpawned, false);
});

test('review #6: HTTP 401 on authenticated api.github.com retries anonymously and falls back to redirect on 403/429', async (t) => {
  const cacheDir = createTempDir(t, 'hm-212-401-retry-');
  const cacheFile = path.join(cacheDir, 'self-update-cache.json');
  let anonMode = '200';
  const apiCalls = [];

  const { baseUrl } = await startMockServer(t, (req, res) => {
    res.setHeader('Connection', 'close');
    if (req.url.startsWith('/api/')) {
      const hasAuth = Boolean(req.headers.authorization);
      apiCalls.push({ url: req.url, hasAuth });
      if (hasAuth) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'Bad credentials' }));
        return;
      }
      if (anonMode === '200') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            tag_name: 'v99.7.1',
            html_url: `https://github.com/${HM_GITHUB_REPO}/releases/tag/v99.7.1`,
            published_at: '2026-12-08T00:00:00Z',
          })
        );
        return;
      }
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'API rate limit exceeded' }));
      return;
    }
    if (req.url === `/web/${HM_GITHUB_REPO}/releases/latest`) {
      res.writeHead(302, { Location: `https://github.com/${HM_GITHUB_REPO}/releases/tag/v99.7.2` });
      res.end();
      return;
    }
    if (req.url === '/web/acme/expired-token-tool/releases/latest') {
      res.writeHead(302, { Location: 'https://github.com/acme/expired-token-tool/releases/tag/v4.2.0' });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  withEnv(t, { GITHUB_TOKEN: 'ghp_expired_invalid_token', GH_TOKEN: undefined });
  withScopedFetch(t, (rawUrl, init, origFetch) => {
    const parsed = new URL(rawUrl);
    if (parsed.hostname === 'api.github.com') {
      return origFetch(`${baseUrl}/api${parsed.pathname}`, init);
    }
    if (parsed.hostname === 'github.com') {
      return origFetch(`${baseUrl}/web${parsed.pathname}`, init);
    }
    throw new Error(`Unexpected host: ${parsed.hostname}`);
  });

  // 1. checkSelfUpdate: 401 with token -> anonymous retry -> 200 OK
  const resAnon200 = await checkSelfUpdate({ force: true, cacheFile });
  assert.equal(resAnon200.latestVersion, '99.7.1');
  assert.equal(resAnon200.error, undefined);
  assert.equal(apiCalls[0].hasAuth, true);
  assert.equal(apiCalls[1].hasAuth, false);

  // 2. checkSelfUpdate: 401 with token -> anonymous retry -> 403 -> redirect fallback -> v99.7.2
  anonMode = '403';
  const resAnon403 = await checkSelfUpdate({ force: true, cacheFile });
  assert.equal(resAnon403.latestVersion, '99.7.2');
  assert.equal(resAnon403.resolvedVia, 'redirect');
  assert.equal(resAnon403.error, undefined);

  // 3. versions.js checkLatestVersions: 401 with token -> anonymous retry -> 403 -> redirect fallback -> v4.2.0
  const verOut = await checkLatestVersions(
    [
      {
        id: 'expired-tok-h',
        installed: true,
        installedVersion: '4.0.0',
        latestSource: { type: 'github', repo: 'acme/expired-token-tool' },
      },
    ],
    { cacheDir, force: true, includeStars: false }
  );
  assert.equal(verOut[0].latestVersion, '4.2.0');
  assert.equal(verOut[0].updateStatus, 'outdated');

  // 4. versions.js fetchJson: 401 with token -> anonymous retry -> 200 OK
  anonMode = '200';
  const jsonOut = await fetchJson(`https://api.github.com/repos/${HM_GITHUB_REPO}/releases/latest`);
  assert.equal(jsonOut?.tag_name, 'v99.7.1');
});

test('CLI cmdSelfUpdate: --json remains strictly read-only without --apply and reports installMode/canSelfUpdate', async (t) => {
  const { baseUrl } = await startMockServer(t, (req, res) => {
    res.setHeader('Connection', 'close');
    if (req.url.startsWith('/api/')) {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'rate limited' }));
      return;
    }
    if (req.url === `/web/${HM_GITHUB_REPO}/releases/latest`) {
      res.writeHead(302, { Location: `https://github.com/${HM_GITHUB_REPO}/releases/tag/v99.8.0` });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  withScopedFetch(t, (rawUrl, init, origFetch) => {
    const parsed = new URL(rawUrl);
    if (parsed.hostname === 'api.github.com') {
      return origFetch(`${baseUrl}/api${parsed.pathname}`, init);
    }
    if (parsed.hostname === 'github.com') {
      return origFetch(`${baseUrl}/web${parsed.pathname}`, init);
    }
    throw new Error(`Unexpected host: ${parsed.hostname}`);
  });

  const logs = [];
  const origLog = console.log;
  const prevExitCode = process.exitCode;
  console.log = (...args) => logs.push(args.join(' '));
  try {
    process.exitCode = 0;
    await cmdSelfUpdate({ flags: new Set(['--json']), positional: [] });
    assert.equal(process.exitCode, 0);
    const payload = JSON.parse(logs.join('\n'));
    assert.equal(payload.latestVersion, '99.8.0');
    assert.equal(payload.updateAvailable, true);
    assert.equal(payload.resolvedVia, 'redirect');
    assert.ok(['git', 'release', 'npm', 'manual'].includes(payload.installMode));
    assert.equal(typeof payload.canSelfUpdate, 'boolean');
    // Read-only payload must NOT contain mutation results like `logs` or `beforeVer`
    assert.equal(payload.beforeVer, undefined);
    assert.equal(payload.logs, undefined);
  } finally {
    console.log = origLog;
    process.exitCode = prevExitCode;
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// 6. Codex round-2 adversarial review regression tests (findings #1–#8)
// ═════════════════════════════════════════════════════════════════════════════

test('round-2 #1 & #6: POSIX release swap runs detached with SIGINT deferrer and requires a concrete target version', async (t) => {
  const root = createTempDir(t, 'hm-212-r2-rel-');
  const installDir = path.join(root, 'app');
  fs.mkdirSync(path.join(installDir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(installDir, 'package.json'), JSON.stringify({ name: 'harness-mgr', version: '2.5.0' }));
  fs.writeFileSync(
    path.join(installDir, '.hm-installer-release.json'),
    JSON.stringify({ managedBy: 'harness-manager-installer', mode: 'release', version: 'v2.5.0' })
  );
  fs.writeFileSync(path.join(installDir, 'scripts', 'install.sh'), '#!/usr/bin/env bash\necho ok\n');

  // #6a: Unresolvable redirect with expectedVersion=null refuses to run a blind unpinned installer
  const { baseUrl: failBaseUrl } = await startMockServer(t, (_req, res) => {
    res.setHeader('Connection', 'close');
    res.writeHead(404);
    res.end();
  });
  let blindSpawned = false;
  const unpinnedFail = await runSelfUpdate(() => {}, {
    installDir,
    platform: 'linux',
    githubWebBaseUrl: failBaseUrl,
    runCommand: async () => {
      blindSpawned = true;
      return { ok: true, code: 0 };
    },
  });
  assert.equal(unpinnedFail.ok, false);
  assert.equal(blindSpawned, false);
  assert.match(unpinnedFail.error, /verified target release version/i);

  // #6b & #1: Resolvable redirect pins target tag, passes detached: true on POSIX, and attaches/cleans up SIGINT listener
  const { baseUrl: okBaseUrl } = await startMockServer(t, (req, res) => {
    res.setHeader('Connection', 'close');
    if (req.url === `/${HM_GITHUB_REPO}/releases/latest`) {
      res.writeHead(302, { Location: `https://github.com/${HM_GITHUB_REPO}/releases/tag/v2.9.0` });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const sigintCountBefore = process.listenerCount('SIGINT');
  let sigintCountDuring = 0;
  let capturedOpts = null;
  let capturedArgs = null;
  const okRes = await runSelfUpdate(() => {}, {
    installDir,
    platform: 'linux',
    githubWebBaseUrl: okBaseUrl,
    runCommand: async (_cmd, args, opts) => {
      capturedArgs = args;
      capturedOpts = opts;
      sigintCountDuring = process.listenerCount('SIGINT');
      fs.writeFileSync(path.join(installDir, 'package.json'), JSON.stringify({ name: 'harness-mgr', version: '2.9.0' }));
      return { ok: true, code: 0 };
    },
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.afterVer, '2.9.0');
  assert.ok(capturedArgs.includes('--version'));
  assert.ok(capturedArgs.includes('v2.9.0'));
  assert.equal(capturedOpts.detached, true, 'POSIX release swap must run detached from parent process group');
  assert.equal(capturedOpts.signal, undefined, 'signal must be omitted during swap');
  assert.equal(sigintCountDuring, sigintCountBefore + 1, 'SIGINT deferrer must be attached during swap');
  assert.equal(process.listenerCount('SIGINT'), sigintCountBefore, 'SIGINT deferrer must be cleaned up after swap');
});

test('round-2 #2, #3, #4, #5, #7: npm excludes local projects & node_modules/.bin, prefers colocated npm, shares env, defers cancel, and rejects invalid registry version', async (t) => {
  const root = createTempDir(t, 'hm-212-r2-npm-');

  // #7: Project-local node_modules/harness-mgr (with parent package.json) must NOT advertise canSelfUpdate: true
  const projDir = path.join(root, 'my-app');
  const projHmDir = path.join(projDir, 'node_modules', 'harness-mgr');
  fs.mkdirSync(projHmDir, { recursive: true });
  fs.writeFileSync(path.join(projDir, 'package.json'), JSON.stringify({ name: 'my-app', version: '1.0.0' }));
  fs.writeFileSync(path.join(projHmDir, 'package.json'), JSON.stringify({ name: 'harness-mgr', version: '2.5.0' }));
  const projMode = detectInstallMode(projHmDir);
  assert.equal(projMode.mode, 'manual');
  assert.equal(projMode.canSelfUpdate, false);

  // #5: Invalid/missing npm registry version on HTTP 200 fails cleanly and does NOT cache
  const globalRoot = path.join(root, 'global-prefix', 'lib', 'node_modules');
  const globalHmDir = path.join(globalRoot, 'harness-mgr');
  fs.mkdirSync(globalHmDir, { recursive: true });
  fs.writeFileSync(path.join(globalHmDir, 'package.json'), JSON.stringify({ name: 'harness-mgr', version: '2.5.0' }));
  const cacheFile = path.join(root, 'npm-bad-cache.json');

  const { baseUrl: badNpmBase } = await startMockServer(t, (req, res) => {
    res.setHeader('Connection', 'close');
    if (req.url === '/harness-mgr/latest') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ name: 'harness-mgr', version: 'not-semver!!' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const badCheck = await checkSelfUpdate({
    force: true,
    cacheFile,
    installDir: globalHmDir,
    npmRegistryBaseUrl: badNpmBase,
  });
  assert.equal(badCheck.latestVersion, null);
  assert.equal(badCheck.updateAvailable, false);
  assert.match(badCheck.error, /Invalid version metadata/i);
  assert.equal(fs.existsSync(cacheFile), false, 'invalid npm registry version must not be cached');

  // #3: Excludes project node_modules/.bin/npm, sanitizes subprocess PATH, and prefers colocated npm (cross-OS safe)
  const isWinHost = process.platform === 'win32';
  const hostPlatform = process.platform;
  const pathSep = isWinHost ? ';' : ':';
  const npmFileName = isWinHost ? 'npm.cmd' : 'npm';
  const nodeFileName = isWinHost ? 'node.exe' : 'node';
  const fakeProjBin = path.join(projDir, 'node_modules', '.bin');
  const fakeHome = path.join(root, 'user-home');
  const fakeNodeDir = path.join(fakeHome, '.nvm', 'versions', 'node', 'v22.0.0', 'bin');
  fs.mkdirSync(fakeProjBin, { recursive: true });
  fs.mkdirSync(fakeNodeDir, { recursive: true });
  const fakeProjNpm = path.join(fakeProjBin, npmFileName);
  const fakeColocatedNpm = path.join(fakeNodeDir, npmFileName);
  fs.writeFileSync(fakeProjNpm, isWinHost ? '@echo off\n' : '#!/bin/sh\necho proj\n');
  fs.writeFileSync(fakeColocatedNpm, isWinHost ? '@echo off\n' : '#!/bin/sh\necho ok\n');
  if (!isWinHost) {
    fs.chmodSync(fakeProjNpm, 0o755);
    fs.chmodSync(fakeColocatedNpm, 0o755);
  }

  // #3a & round-3 #1/#4: Colocated npm inside $HOME/.nvm/.../bin works when processCwd === $HOME,
  // and subprocess PATH strips relative/empty/node_modules/.bin entries while prepending trusted nodeDir.
  const customEnv = {
    PATH: [fakeProjBin, '.', '', fakeHome, fakeNodeDir].join(pathSep),
    npm_config_prefix: path.join(root, 'global-prefix'),
  };
  const rootEnvs = [];
  const installCalls = [];
  const liveCtrl = new AbortController();
  const npmLines = [];
  const colocatedRes = await runSelfUpdate((line) => npmLines.push(line), {
    installDir: globalHmDir,
    platform: hostPlatform,
    expectedVersion: '2.6.0',
    signal: liveCtrl.signal,
    env: customEnv,
    processCwd: fakeHome,
    nodeExecPath: path.join(fakeNodeDir, nodeFileName),
    execCapture: async (cmd, _args, opts) => {
      rootEnvs.push({ cmd, env: opts.env });
      return { code: 0, stdout: `${globalRoot}\n`, stderr: '' };
    },
    runCommand: async (cmd, args, opts) => {
      installCalls.push({ cmd, args, env: opts.env, signal: opts.signal });
      // Trigger abort mid-swap -> must NOT kill swap and must still succeed
      liveCtrl.abort();
      fs.writeFileSync(path.join(globalHmDir, 'package.json'), JSON.stringify({ name: 'harness-mgr', version: '2.6.0' }));
      return { ok: true, code: 0 };
    },
  });
  assert.equal(colocatedRes.ok, true);
  assert.equal(colocatedRes.deferredCancel, true);
  assert.equal(rootEnvs[0].cmd, fakeColocatedNpm);
  assert.equal(installCalls[0].cmd, fakeColocatedNpm);
  // Exact same sanitized env passed to both npm root -g and npm install -g
  assert.equal(rootEnvs[0].env, installCalls[0].env);
  assert.equal(installCalls[0].env.npm_config_prefix, customEnv.npm_config_prefix);
  const pathParts = installCalls[0].env.PATH.split(pathSep);
  assert.equal(pathParts[0], fakeNodeDir, 'trusted active node bin dir must be first on sanitized PATH');
  assert.equal(pathParts.includes(fakeProjBin), false, 'node_modules/.bin must be stripped from subprocess PATH');
  assert.equal(pathParts.includes('.'), false, 'relative entries must be stripped from subprocess PATH');
  assert.equal(pathParts.includes(fakeHome), false, 'cwd itself must be stripped from subprocess PATH');
  // #2: signal omitted during npm install -g and deferred note logged
  assert.equal(installCalls[0].signal, undefined);
  assert.ok(npmLines.some((l) => /cancellation is deferred/i.test(l)));

  // #3b: When no colocated npm exists and PATH only has node_modules/.bin, refuse cleanly
  const onlyProjBinRes = await runSelfUpdate(() => {}, {
    installDir: globalHmDir,
    platform: hostPlatform,
    expectedVersion: '2.7.0',
    env: { PATH: fakeProjBin },
    processCwd: projDir,
    nodeExecPath: path.join(root, 'no-npm-here', nodeFileName),
    resolveWindowsCommand: () => ({ path: fakeProjNpm, isBatch: isWinHost }),
    runCommand: async () => {
      throw new Error('must never run project node_modules/.bin/npm');
    },
  });
  assert.equal(onlyProjBinRes.ok, false);
  assert.equal(onlyProjBinRes.manual, true);

  // #2: Pre-aborted signal cancels npm update BEFORE launching
  const preAborted = new AbortController();
  preAborted.abort();
  let npmLaunched = false;
  const preAbortNpm = await runSelfUpdate(() => {}, {
    installDir: globalHmDir,
    expectedVersion: '2.7.0',
    signal: preAborted.signal,
    npmBin: fakeColocatedNpm,
    execCapture: async () => ({ code: 0, stdout: `${globalRoot}\n`, stderr: '' }),
    runCommand: async () => {
      npmLaunched = true;
      return { ok: true, code: 0 };
    },
  });
  assert.equal(preAbortNpm.ok, false);
  assert.equal(preAbortNpm.cancelled, true);
  assert.equal(npmLaunched, false);
});

test('round-3 #2: GitHub-tarball global npm install discovers updates from GitHub Releases and updates via GitHub archive URL', async (t) => {
  const root = createTempDir(t, 'hm-212-r3-tarball-');
  const cacheFile = path.join(root, 'tarball-cache.json');
  const globalRoot = path.join(root, 'global', 'node_modules');
  const tarballHmDir = path.join(globalRoot, 'harness-mgr');
  fs.mkdirSync(tarballHmDir, { recursive: true });
  fs.writeFileSync(
    path.join(tarballHmDir, 'package.json'),
    JSON.stringify({
      name: 'harness-mgr',
      version: '2.5.0',
      _from: 'github:littledog-inds/harness-mgr#v2.5.0',
      _resolved: 'https://github.com/littledog-inds/harness-mgr/archive/refs/tags/v2.5.0.tar.gz',
    })
  );

  const modeInfo = detectInstallMode(tarballHmDir);
  assert.equal(modeInfo.mode, 'npm');
  assert.equal(modeInfo.npmSource, 'github-tarball');
  assert.equal(modeInfo.canSelfUpdate, true);

  const { baseUrl } = await startMockServer(t, (req, res) => {
    res.setHeader('Connection', 'close');
    if (req.url === `/api/repos/${HM_GITHUB_REPO}/releases/latest`) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'rate limit' }));
      return;
    }
    if (req.url === `/web/${HM_GITHUB_REPO}/releases/latest`) {
      res.writeHead(302, { Location: `https://github.com/${HM_GITHUB_REPO}/releases/tag/v2.9.5` });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  withScopedFetch(t, (rawUrl, init, origFetch) => {
    const parsed = new URL(rawUrl);
    if (parsed.hostname === 'api.github.com') return origFetch(`${baseUrl}/api${parsed.pathname}`, init);
    if (parsed.hostname === 'github.com') return origFetch(`${baseUrl}/web${parsed.pathname}`, init);
    throw new Error(`Tarball npm install must not query ${parsed.hostname}`);
  });

  const checkRes = await checkSelfUpdate({
    force: true,
    cacheFile,
    installDir: tarballHmDir,
  });
  assert.equal(checkRes.installMode, 'npm');
  assert.equal(checkRes.npmSource, 'github-tarball');
  assert.equal(checkRes.latestVersion, '2.9.5');
  assert.equal(checkRes.updateAvailable, true);
  assert.equal(checkRes.resolvedVia, 'redirect');
  assert.equal(checkRes.releaseUrl, `https://github.com/${HM_GITHUB_REPO}/releases/tag/v2.9.5`);

  const fakeNpmBin = process.platform === 'win32' ? 'C:\\Program Files\\nodejs\\npm.cmd' : '/usr/local/bin/npm';
  let capturedArgs = null;
  const updateRes = await runSelfUpdate(() => {}, {
    installDir: tarballHmDir,
    npmBin: fakeNpmBin,
    execCapture: async () => ({ code: 0, stdout: `${globalRoot}\n`, stderr: '' }),
    runCommand: async (_cmd, args) => {
      capturedArgs = args;
      fs.writeFileSync(
        path.join(tarballHmDir, 'package.json'),
        JSON.stringify({
          name: 'harness-mgr',
          version: '2.9.5',
          _resolved: `https://github.com/${HM_GITHUB_REPO}/archive/refs/tags/v2.9.5.tar.gz`,
        })
      );
      return { ok: true, code: 0 };
    },
  });
  assert.equal(updateRes.ok, true);
  assert.equal(updateRes.afterVer, '2.9.5');
  assert.deepEqual(capturedArgs, [
    'install',
    '-g',
    `https://github.com/${HM_GITHUB_REPO}/archive/refs/tags/v2.9.5.tar.gz`,
  ]);
});

test('round-3 #1: release installer subprocess receives sanitized PATH without relative or node_modules/.bin entries', async (t) => {
  const root = createTempDir(t, 'hm-212-r3-rel-env-');
  const installDir = path.join(root, 'app');
  fs.mkdirSync(path.join(installDir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(installDir, 'package.json'), JSON.stringify({ name: 'harness-mgr', version: '2.5.0' }));
  fs.writeFileSync(
    path.join(installDir, '.hm-installer-release.json'),
    JSON.stringify({ managedBy: 'harness-manager-installer', mode: 'release', version: 'v2.5.0' })
  );
  fs.writeFileSync(path.join(installDir, 'scripts', 'install.sh'), '#!/usr/bin/env bash\necho ok\n');

  let seenCmd = null;
  let seenEnv = null;
  const res = await runSelfUpdate(() => {}, {
    installDir,
    platform: 'linux',
    expectedVersion: '2.6.0',
    processCwd: '/work/proj',
    nodeExecPath: '/opt/node/bin/node',
    env: { PATH: '.:/work/proj:/work/proj/node_modules/.bin:/usr/bin:/bin' },
    runCommand: async (cmd, _args, opts) => {
      seenCmd = cmd;
      seenEnv = opts.env;
      fs.writeFileSync(path.join(installDir, 'package.json'), JSON.stringify({ name: 'harness-mgr', version: '2.6.0' }));
      return { ok: true, code: 0 };
    },
  });
  assert.equal(res.ok, true);
  assert.equal(seenCmd, '/bin/bash');
  assert.deepEqual(seenEnv.PATH.split(':'), ['/opt/node/bin', '/usr/bin', '/bin']);
});

test('round-2 #8: TUI confirmSelfUpdate reconciles modal to succeeded when swap finishes after deferred cancellation', async () => {
  const state = {
    appVersion: '2.5.0',
    selfUpdate: {
      currentVersion: '2.5.0',
      latestVersion: '2.6.0',
      updateAvailable: true,
      isGitCheckout: false,
      installMode: 'release',
      canSelfUpdate: true,
      releaseUrl: 'https://github.com/littledog-inds/harness-mgr/releases/tag/v2.6.0',
    },
    confirm: null,
    modal: null,
    notice: null,
    harnesses: [],
  };

  let renderCount = 0;
  const actions = createTuiActions({
    state,
    runtime: { exited: false, tuiSuspended: false },
    services: {
      openExternalTarget: () => {},
      runSelfUpdate: async (onLine) => {
        onLine('Updated cleanly after deferred cancel');
        return { ok: true, updated: true, deferredCancel: true, beforeVer: '2.5.0', afterVer: '2.6.0' };
      },
    },
    core: {
      setNotice: (level, text) => {
        state.notice = { level, text };
      },
      render: () => {
        renderCount += 1;
      },
      // Simulate real src/tui.js runInModal marking modal cancelled because controller.signal.aborted was set
      runInModal: async (title, fn, opts) => {
        const controller = new AbortController();
        state.modal = { title, running: true, done: false, ok: false, cancelled: false, allowRestart: Boolean(opts.allowRestart) };
        controller.abort();
        const res = await fn(() => {}, controller.signal);
        state.modal.running = false;
        state.modal.done = true;
        state.modal.cancelled = Boolean(res?.cancelled || controller.signal.aborted);
        state.modal.ok = Boolean(res?.ok) && !state.modal.cancelled;
      },
    },
  });

  actions.confirmSelfUpdate();
  assert.ok(state.confirm);
  const rendersBefore = renderCount;
  await state.confirm.onConfirm();
  assert.equal(state.modal.ok, true, 'succeeded update after deferred cancellation must report ok: true');
  assert.equal(state.modal.cancelled, false, 'succeeded update after deferred cancellation must clear cancelled flag');
  assert.equal(state.modal.allowRestart, true);
  assert.ok(renderCount > rendersBefore, 'reconciled modal state must re-render');
});
