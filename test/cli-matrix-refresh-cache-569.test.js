import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { CACHE_COORD_DIR_NAME } from '../src/coord-parents.js';
import {
  buildExecutionMatrix,
  createIsolatedSandbox,
  extractCliMetadataFromSource,
  isSerialMatrixCase,
  refreshCheckExcerpt,
  runExecutionMatrix,
  runMatrixCase,
  runScheduledMatrixCases,
  DEFAULT_REPO_ROOT,
} from '../scripts/cli-matrix.mjs';
import { disableV8CoverageForChildren } from '../scripts/lib/v8-coverage-env.mjs';
import { rmTemp } from './helpers/rm-temp.js';

const meta = extractCliMetadataFromSource(DEFAULT_REPO_ROOT);
const REFRESH_ALL_ID = 'json:refresh:--all --json';
const isExecuted = (c) => c.category !== 'help' && c.category !== 'invalid';

function matrixCases(sandbox, platform = process.platform) {
  return buildExecutionMatrix(meta, sandbox, { wslDryRunExit: [1], platform });
}

test('cli-matrix #569: every executed cache-writing case asks for its own cache dir, and no other case does', () => {
  const cases = matrixCases({ work: '/w', outDir: '/o' });
  const writesCache = (c) => {
    const args = Array.isArray(c.args) ? c.args : [];
    return (
      isExecuted(c) &&
      (c.command === 'refresh' ||
        (c.command === 'registry' && args.includes('update')) ||
        (c.command === 'discover' && (args.includes('--update') || args.includes('--fresh'))) ||
        (c.command === 'install' && !args.includes('--dry-run') && !args.includes('-n')))
    );
  };
  const isolated = cases.filter(writesCache);
  for (const id of [
    REFRESH_ALL_ID,
    'json:refresh:--fresh --json',
    'json:refresh:--all --wsl --json',
    'quiet:refresh:-q',
    'ascii:refresh:--ascii',
    'json:registry:update --json',
    'json:discover:--update --json',
    'opt:discover:--fresh',
    'opt:install:--no-desktop (nonexistent)',
  ]) {
    assert.ok(isolated.some((c) => c.id === id), `matrix has ${id}`);
  }
  for (const c of isolated) assert.equal(c.isolatedCache, true, c.id);
  for (const c of cases.filter((tc) => !isolated.includes(tc))) assert.ok(!c.isolatedCache, c.id);
});

test('cli-matrix #1092: only Windows serializes isolated cache writers that share the profile lock directory', () => {
  const sandbox = { work: '/w', outDir: '/o' };
  const cases = buildExecutionMatrix(meta, sandbox, { platform: 'win32' });
  const refresh = cases.find((tc) => tc.id === REFRESH_ALL_ID);
  assert.deepEqual(refresh.expectExit, [0]);
  assert.ok(!refresh.skipReason);
  assert.equal(isSerialMatrixCase(refresh), true);
  for (const tc of cases.filter((tc) => tc.isolatedCache)) {
    assert.equal(isSerialMatrixCase(tc), true, tc.id);
  }
  for (const tc of cases.filter((tc) => tc.command === 'refresh' && !isExecuted(tc))) {
    assert.equal(isSerialMatrixCase(tc), false, tc.id);
  }
  for (const tc of matrixCases(sandbox, 'linux').filter((tc) => tc.isolatedCache)) {
    assert.equal(isSerialMatrixCase(tc), false, tc.id);
  }
});

test('cli-matrix #1283: Windows refresh writers wait for parallel cases and each other', async () => {
  for (const platform of ['win32', 'darwin', 'linux']) {
    // Include the opt-in WSL writer without probing or starting a distro.
    const cases = buildExecutionMatrix(meta, { work: '/w', outDir: '/o' }, {
      platform, allowRealWsl: true, wslDryRunExit: [1],
    });
    const refresh = cases.find((tc) => tc.id === REFRESH_ALL_ID);
    const wsl = cases.find((tc) => tc.id === 'json:refresh:--all --wsl --json');
    const help = cases.find((tc) => tc.command === 'refresh' && tc.category === 'help');
    assert.ok(refresh && help && wsl && !wsl.skipReason);
    let active = 0;
    let peak = 0;
    let helpDone = false;
    const batch = [refresh, help, wsl, refresh, refresh, refresh];
    const results = await runScheduledMatrixCases(batch, 6, async (tc) => {
      if (tc === help) {
        await Promise.resolve();
        helpDone = true;
        return 'help';
      }
      if (platform === 'win32') assert.equal(helpDone, true);
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
      return tc === wsl ? 1 : 0;
    });
    assert.equal(peak, platform === 'win32' ? 1 : 5, platform);
    assert.deepEqual(results, platform === 'win32' ? ['help', 0, 1, 0, 0, 0] : [0, 'help', 1, 0, 0, 0]);
  }
});

test('cli-matrix #1092: a refresh exit failure reports the failed checks without child error text', async (t) => {
  t.after(disableV8CoverageForChildren());
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-matrix-1092-'));
  t.after(() => rmTemp(repoRoot));
  fs.mkdirSync(path.join(repoRoot, 'bin'));
  fs.writeFileSync(path.join(repoRoot, 'bin', 'hm.js'), `
    console.log(JSON.stringify({
      ok: false, harnesses: { cachePersisted: true },
      registry: { ok: false, persisted: false, error: 'private child error' },
      selfUpdate: { verified: true, persisted: true }
    }, null, 2));
    process.exitCode = 1;
  `);
  const { checks } = await runExecutionMatrix({ repoRoot, meta, caseId: REFRESH_ALL_ID, platform: 'win32' });
  assert.equal(checks[0].rule, 'exit-code');
  assert.match(checks[0].excerpt, /registry.persisted=false/);
  assert.doesNotMatch(checks[0].excerpt, /private child error/);
});

test('cli-matrix #569: concurrent isolated cases never see each other\'s cache; shared cases do', async (t) => {
  t.after(disableV8CoverageForChildren());
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-matrix-569-'));
  const sandbox = createIsolatedSandbox();
  t.after(() => {
    sandbox.cleanup();
    rmTemp(fixture);
  });
  // Exits 1 when another run already claimed this cache dir. The marker stays, so timing cannot hide sharing.
  const hmBin = path.join(fixture, 'hm.mjs');
  fs.writeFileSync(
    hmBin,
    `import fs from 'node:fs';
import path from 'node:path';
fs.writeFileSync(path.join(process.env.HM_CACHE_DIR, 'claimed'), '', { flag: 'wx' });
`,
    'utf8'
  );
  const run = async (tc) => {
    const results = await Promise.all(Array.from({ length: 5 }, () => runMatrixCase(tc, sandbox, { hmBin })));
    return results.map((r) => r.status).sort();
  };

  assert.deepEqual(await run({ args: [], isolatedCache: true }), [0, 0, 0, 0, 0]);
  assert.deepEqual(await run({ args: [] }), [0, 1, 1, 1, 1]);
});

function refreshCases(sandbox, platform = process.platform) {
  const [refresh] = buildExecutionMatrix(meta, sandbox, { caseId: REFRESH_ALL_ID, platform });
  assert.equal(refresh.id, REFRESH_ALL_ID);
  assert.equal(refresh.isolatedCache, true);
  return Array(5).fill(refresh);
}

test('cli-matrix #1092: five refreshes run one at a time on Windows and concurrently on Linux and macOS', async () => {
  for (const [platform, expected] of [['win32', 1], ['linux', 5], ['darwin', 5]]) {
    const cases = refreshCases({ work: '/w', outDir: '/o' }, platform);
    let active = 0;
    let peak = 0;
    const results = await runScheduledMatrixCases(cases, 5, async () => {
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
      return true;
    });
    assert.equal(results.length, 5, platform);
    assert.equal(peak, expected, platform);
  }
});

// Windows takes the lock parent from os.userInfo(), not USERPROFILE or HM_CACHE_DIR.
// Give each child a private profile before any probe starts. Keep the real ACL checks.
function refreshProfile(t, parent = os.userInfo().homedir, entry = new URL('../bin/hm.js', import.meta.url)) {
  const profile = fs.mkdtempSync(path.join(parent, 'hm-569-'));
  t.after(() => rmTemp(profile));
  const hmBin = path.join(profile, 'refresh.mjs');
  fs.writeFileSync(hmBin, `
    import os from 'node:os';
    const userInfo = os.userInfo;
    os.userInfo = (options) => ({ ...userInfo(options), homedir: ${JSON.stringify(profile)} });
    await import(${JSON.stringify(entry.href)});
  `);
  return hmBin;
}

test('cli-matrix #569: the Windows profile fixture gives each child a distinct account home', async (t) => {
  t.after(disableV8CoverageForChildren());
  const sandbox = createIsolatedSandbox();
  t.after(() => sandbox.cleanup());
  const account = path.join(sandbox.tmp, 'account.mjs');
  fs.writeFileSync(account, "import os from 'node:os'; console.log(JSON.stringify(os.userInfo().homedir));");
  const bins = Array.from({ length: 5 }, () => refreshProfile(t, sandbox.tmp, pathToFileURL(account)));
  const results = await Promise.all(bins.map((hmBin) => runMatrixCase({ args: [] }, sandbox, { hmBin })));
  const homes = results.map((res) => {
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  });
  assert.deepEqual(homes, bins.map((hmBin) => path.dirname(hmBin)));
  assert.equal(new Set(homes).size, 5);
});

async function checkRefreshBatch(t, bins) {
  t.after(disableV8CoverageForChildren());
  const sandbox = createIsolatedSandbox();
  t.after(() => sandbox.cleanup());
  const cases = refreshCases(sandbox);

  // HM_CACHE_DIR outranks HM_CONFIG_DIR for `version-cache.json`, so no run may rewrite a shared copy.
  const shared = [sandbox.cacheDir, sandbox.configDir].flatMap((dir) =>
    ['version-cache.json', 'self-update-cache.json'].map((name) => path.join(dir, name)));
  const readShared = () => shared.map((file) => fs.readFileSync(file, 'utf8'));
  const seeded = readShared();

  assert.equal(isSerialMatrixCase(cases[0]), process.platform === 'win32');
  const results = bins
    ? await Promise.all(bins.map((hmBin) => runMatrixCase(cases[0], sandbox, { hmBin, timeoutMs: 60_000 })))
    : await runScheduledMatrixCases(cases, 5, (item) =>
      runMatrixCase(item, sandbox, { timeoutMs: 60_000 }));
  assert.equal(results.length, 5);
  assert.equal(fs.readdirSync(sandbox.tmp).filter((name) => name.startsWith('case-cache-')).length, 5);
  assert.deepEqual(readShared(), seeded);

  for (const res of results) {
    assert.equal(res.status, 0, refreshCheckExcerpt(res.stdout));
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.harnesses.cachePersisted, true);
    assert.equal(payload.registry.persisted, true);
    assert.equal(payload.selfUpdate.persisted, true);
  }
}

test('cli-matrix #569 #1283: 5 `refresh --all --json` cases at concurrency 5 all persist and exit 0', async (t) => {
  await checkRefreshBatch(t);
});

test('cli-matrix #569: five Windows refreshes run concurrently with separate lock directories', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const bins = Array.from({ length: 5 }, () => refreshProfile(t));
  await checkRefreshBatch(t, bins);
  for (const hmBin of bins) {
    assert.ok(fs.statSync(path.join(path.dirname(hmBin), CACHE_COORD_DIR_NAME)).isDirectory());
  }
});

test('cli-matrix #569: the matrix runner gives a refresh case its own cache dir', async (t) => {
  t.after(disableV8CoverageForChildren());
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-matrix-569-repo-'));
  t.after(() => rmTemp(fixture));
  fs.mkdirSync(path.join(fixture, 'bin'));
  fs.writeFileSync(
    path.join(fixture, 'bin', 'hm.js'),
    `if (!/case-cache-[^\\\\/]+$/.test(process.env.HM_CACHE_DIR)) process.exit(1);\n`,
    'utf8'
  );

  const res = await runExecutionMatrix({ repoRoot: fixture, meta, caseId: 'quiet:refresh:-q' });

  assert.equal(res.checks[0].status, 'pass', res.checks[0].message);
});
