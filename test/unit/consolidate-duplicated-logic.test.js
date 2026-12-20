import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

import { runAsync, runSync } from '../../src/sync-async.js';
import { attachDiskFootprints, attachDiskFootprintsAsync } from '../../src/sessions.js';
import { discoverBackupTargetsDetailed, discoverBackupTargetsDetailedAsync } from '../../src/backup.js';
import { checkGitignoreLeaksAsync, checkGitignoreLeaksSync } from '../../src/project-audit.js';
import {
  buildDeprecatedCursorrulesItems,
  buildDuplicateParagraphItems,
  shouldEmitDoctorDuplicateParagraph,
} from '../../src/doctor/duplicate-paragraph.js';
import { RESERVED_THEME_IDS, THEME_ID_RE } from '../../src/themes.js';
import { normalizeConfig, DEFAULT_CONFIG } from '../../src/config.js';
import { recordNoticeEntry, redactUrlsInNoticeText } from '../../src/tui/state.js';
import { NoticeController } from '../../src/tui/notice-controller.js';
import { RefreshController } from '../../src/tui/refresh-controller.js';
import { createDoctorFixActions } from '../../src/tui/actions/doctor-fixes.js';
import { generatePwshCompletion } from '../../src/cli/completion.js';
import { formatBytes } from '../../src/text.js';
import { isPlainObject } from '../../src/json-equal.js';
import { isPlainObject as discoverFeedIsPlainObject } from '../../src/discover-feeds-schema.js';
import { isPlainObject as manifestIsPlainObject } from '../../src/project-manifest-validation.js';
import { redactHttpUrlsInText, redactUrlOriginPath } from '../../src/redaction.js';
import { redactUrlForLog, redactUrlsInText } from '../../src/cli/shared.js';
import { redactRegistryUrl } from '../../src/tui/settings.js';
import { normalizeFsPath, toForwardSlashes } from '../../src/platform.js';
import { normalizePathKey } from '../../src/doctor/install-inspect.js';

function mkTempDir(t, prefix = 'hm-357-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('runSync and runAsync drive one generator identically across success, caught errors, and finally cleanup', async () => {
  let syncFinally = false;
  let asyncFinally = false;

  function* workflow(io, onFinally) {
    let recovered = null;
    try {
      const a = yield io.read('a');
      try {
        yield io.fail('boom');
      } catch (err) {
        recovered = err.message;
      }
      const b = yield io.read('b');
      return { a, b, recovered };
    } finally {
      yield io.close();
      onFinally();
    }
  }

  let syncClosed = false;
  const syncRes = runSync(
    workflow(
      {
        read: (k) => `sync:${k}`,
        fail: (m) => {
          throw new Error(m);
        },
        close: () => {
          syncClosed = true;
        },
      },
      () => {
        syncFinally = true;
      }
    )
  );
  assert.deepEqual(syncRes, { a: 'sync:a', b: 'sync:b', recovered: 'boom' });
  assert.equal(syncClosed, true);
  assert.equal(syncFinally, true);

  let asyncClosed = false;
  const asyncRes = await runAsync(
    workflow(
      {
        read: async (k) => `async:${k}`,
        fail: async (m) => {
          throw new Error(m);
        },
        close: async () => {
          asyncClosed = true;
        },
      },
      () => {
        asyncFinally = true;
      }
    )
  );
  assert.deepEqual(asyncRes, { a: 'async:a', b: 'async:b', recovered: 'boom' });
  assert.equal(asyncClosed, true);
  assert.equal(asyncFinally, true);

  function* unhandledGen() {
    yield Promise.reject(new Error('unhandled-err'));
  }
  await assert.rejects(() => runAsync(unhandledGen()), /unhandled-err/);
});

test('attachDiskFootprints and attachDiskFootprintsAsync produce identical results including nested caches, exclusions, caps, and abort', async (t) => {
  const root = mkTempDir(t, 'hm-357-fp-');
  const dataDir = path.join(root, 'data');
  const nestedCache = path.join(dataDir, 'cache');
  const excludedDir = path.join(dataDir, 'excluded');
  const standaloneCache = path.join(root, 'standalone-cache');
  fs.mkdirSync(nestedCache, { recursive: true });
  fs.mkdirSync(excludedDir, { recursive: true });
  fs.mkdirSync(standaloneCache, { recursive: true });

  fs.writeFileSync(path.join(dataDir, 'a.txt'), '1234567890'); // 10 B
  fs.writeFileSync(path.join(nestedCache, 'c1.bin'), '12345'); // 5 B (counted in both data and cache once)
  fs.writeFileSync(path.join(excludedDir, 'skip.bin'), '12345678901234567890'); // 20 B (excluded)
  fs.writeFileSync(path.join(standaloneCache, 'c2.bin'), '1234'); // 4 B (cache only)

  const dataDirMap = {
    demo: {
      dataDirs: [dataDir],
      excludeDataSubdirs: [excludedDir],
      cacheDirs: [nestedCache, standaloneCache],
    },
  };

  const syncHarness = [{ id: 'demo' }, { id: 'unknown' }];
  const asyncHarness = [{ id: 'demo' }, { id: 'unknown' }];

  attachDiskFootprints(syncHarness, { dataDirMap });
  await attachDiskFootprintsAsync(asyncHarness, { dataDirMap });

  assert.deepEqual(asyncHarness, syncHarness);
  assert.equal(syncHarness[0].dataBytes, 15);
  assert.equal(syncHarness[0].cacheBytes, 9);
  assert.equal(syncHarness[0].diskFootprintCapped, false);
  assert.equal(syncHarness[1].dataBytes, 0);

  // Entry cap parity
  const cappedSync = [{ id: 'demo' }];
  const cappedAsync = [{ id: 'demo' }];
  attachDiskFootprints(cappedSync, { dataDirMap, maxEntriesPerHarness: 2 });
  await attachDiskFootprintsAsync(cappedAsync, { dataDirMap, maxEntriesPerHarness: 2 });
  assert.equal(cappedSync[0].diskFootprintCapped, true);
  assert.equal(cappedAsync[0].diskFootprintCapped, true);
  assert.deepEqual(cappedAsync[0].dataDirs, cappedSync[0].dataDirs);
  assert.deepEqual(cappedAsync[0].cacheDirs, cappedSync[0].cacheDirs);

  // AbortSignal cancellation
  const ac = new AbortController();
  ac.abort();
  const abortedHarness = [{ id: 'demo' }];
  await attachDiskFootprintsAsync(abortedHarness, { dataDirMap, signal: ac.signal });
  assert.equal(abortedHarness[0].dataBytes, undefined);
});

test('discoverBackupTargetsDetailed and discoverBackupTargetsDetailedAsync produce identical targets and honor abort', async (t) => {
  const homeDir = mkTempDir(t, 'hm-357-bkp-');
  const configDir = path.join(homeDir, '.config', 'harness-mgr');
  const storeDir = path.join(homeDir, '.local', 'share', 'hm-backups');
  fs.mkdirSync(path.join(configDir, 'themes'), { recursive: true });
  fs.mkdirSync(path.join(homeDir, '.claude', 'skills', 'alpha'), { recursive: true });
  fs.writeFileSync(path.join(configDir, 'config.json'), '{}\n');
  fs.writeFileSync(path.join(configDir, 'themes', 'custom.json'), '{}\n');
  fs.writeFileSync(path.join(homeDir, '.claude', 'CLAUDE.md'), '# rules\n');
  fs.writeFileSync(path.join(homeDir, '.claude', 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\n---\n');

  const opts = { homeDir, configDir, storeDir, skipStatuslineScripts: true };
  const syncRes = discoverBackupTargetsDetailed(opts);
  const asyncRes = await discoverBackupTargetsDetailedAsync(opts);

  assert.deepEqual(asyncRes.targets, syncRes.targets);
  assert.deepEqual(asyncRes.skipped, syncRes.skipped);
  assert.ok(syncRes.targets.some((x) => x.category === 'hm-config'));
  assert.ok(syncRes.targets.some((x) => x.category === 'rules'));
  assert.ok(syncRes.targets.some((x) => x.category === 'skills'));

  const syncNoSkills = discoverBackupTargetsDetailed({ ...opts, skipSkills: true });
  const asyncNoSkills = await discoverBackupTargetsDetailedAsync({ ...opts, skipSkills: true });
  assert.deepEqual(asyncNoSkills.targets, syncNoSkills.targets);
  assert.equal(syncNoSkills.targets.some((x) => x.category === 'skills'), false);

  const ac = new AbortController();
  ac.abort();
  const aborted = await discoverBackupTargetsDetailedAsync({ ...opts, signal: ac.signal });
  assert.deepEqual(aborted.targets, []);
});

test('checkGitignoreLeaksSync and checkGitignoreLeaksAsync agree on non-git dirs, git leaks, and unavailable git binary', async (t) => {
  const nonGit = mkTempDir(t, 'hm-357-nongit-');
  const sNonGit = checkGitignoreLeaksSync(nonGit);
  const aNonGit = await checkGitignoreLeaksAsync(nonGit);
  assert.deepEqual(aNonGit, sNonGit);
  assert.equal(sNonGit.isGitRepo, false);

  const repoDir = mkTempDir(t, 'hm-357-git-');
  execFileSync('git', ['init', '-q'], { cwd: repoDir });
  fs.mkdirSync(path.join(repoDir, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, '.claude', 'settings.local.json'), '{}\n');

  const sLeak = checkGitignoreLeaksSync(repoDir, { repoOnly: true });
  const aLeak = await checkGitignoreLeaksAsync(repoDir, { repoOnly: true });
  assert.deepEqual(aLeak, sLeak);
  assert.equal(sLeak.isGitRepo, true);
  assert.ok(sLeak.findings.length >= 1);

  const missingGit = path.join(nonGit, 'definitely-not-git');
  const sFallback = checkGitignoreLeaksSync(repoDir, { repoOnly: true, gitBin: missingGit });
  const aFallback = await checkGitignoreLeaksAsync(repoDir, { repoOnly: true, gitBin: missingGit });
  assert.deepEqual(aFallback, sFallback);
  assert.equal(sFallback.usedFallback, true);
});

test('shared rules-budget item builders support both host Doctor and project-audit shapes', () => {
  const depRules = [{ path: '/repo/.cursorrules', fileName: '.cursorrules' }];
  const hostDep = buildDeprecatedCursorrulesItems(depRules, { includeActions: true });
  assert.equal(hostDep.length, 1);
  assert.deepEqual(hostDep[0].actions, ['preview', 'open-config']);
  assert.equal(hostDep[0].relPath, undefined);
  assert.ok(hostDep[0].key.startsWith('instruction-hygiene:deprecated-cursorrules:'));

  const projDep = buildDeprecatedCursorrulesItems(depRules, {
    showPath: () => '.cursorrules',
    keyToken: () => 'hashed-token',
    includeLocation: true,
  });
  assert.equal(projDep[0].key, 'instruction-hygiene:deprecated-cursorrules:hashed-token');
  assert.equal(projDep[0].relPath, '.cursorrules');
  assert.equal(projDep[0].line, 1);
  assert.equal(projDep[0].actions, undefined);

  const dups = Array.from({ length: 12 }, (_, i) => ({
    hash: `h${i}`,
    classification: 'double-load',
    consumers: ['claude'],
    preview: `para ${i}`,
    files: [`/repo/AGENTS.md`, `/repo/CLAUDE.md`],
    scopes: ['workspace'],
    occurrences: [
      { path: '/repo/AGENTS.md', lineStart: i + 1, scope: 'workspace' },
      { path: '/repo/CLAUDE.md', lineStart: i + 1, scope: 'workspace' },
    ],
    crossScope: false,
    globalOnly: false,
    hasAdjacentRepeat: false,
    sameFile: false,
    charLength: 120,
    estimatedTokens: 30,
  }));

  const hostDups = buildDuplicateParagraphItems(dups, {
    filter: shouldEmitDoctorDuplicateParagraph,
    limit: 5,
    includeActions: true,
  });
  assert.equal(hostDups.length, 5);
  assert.deepEqual(hostDups[0].actions, ['preview', 'open-config']);

  const projDups = buildDuplicateParagraphItems(dups, {
    limit: 10,
    showPath: (p) => path.basename(p),
    includeLocation: true,
  });
  assert.equal(projDups.length, 10);
  assert.equal(projDups[0].relPath, 'AGENTS.md');
  assert.equal(projDups[0].line, 1);
  assert.match(projDups[0].subtitle, /AGENTS\.md & CLAUDE\.md/);
});

test('config.js shares THEME_ID_RE and RESERVED_THEME_IDS from themes.js', () => {
  assert.equal(THEME_ID_RE.test('copper-slate'), true);
  assert.equal(THEME_ID_RE.test('Bad_Theme!'), false);
  for (const reserved of RESERVED_THEME_IDS) {
    const cfg = normalizeConfig({ theme: reserved });
    assert.equal(cfg.theme, DEFAULT_CONFIG.theme, `reserved theme "${reserved}" must normalize to default`);
  }
  assert.equal(normalizeConfig({ theme: 'my-custom-2' }).theme, 'my-custom-2');
});

test('recordNoticeEntry({ toast: false }) and NoticeController.recordNoticeHistoryOnly share MAX_NOTICE_HISTORY without setting toast', () => {
  const state = { noticeHistory: [], toast: null, config: {} };
  for (let i = 0; i < 60; i++) {
    const entry = recordNoticeEntry(state, 'warn', `msg-${i}`, { toast: false });
    assert.ok(entry);
  }
  assert.equal(state.noticeHistory.length, 50);
  assert.equal(state.noticeHistory[0].text, 'msg-59');
  assert.equal(state.toast, null);

  const session = {
    state: { noticeHistory: [], toast: null, config: {} },
    lifecycle: { exited: false },
    screen: { render() {} },
    mutationGate: { authorize: () => true },
    services: {
      copyToClipboardAsync: async () => true,
      submitBugReportViaGh: async () => ({ ok: true }),
    },
  };
  const notices = new NoticeController(session);
  for (let i = 0; i < 55; i++) {
    notices.recordNoticeHistoryOnly('info', `hist-${i}`);
  }
  assert.equal(session.state.noticeHistory.length, 50);
  assert.equal(session.state.noticeHistory[0].text, 'hist-54');
  assert.equal(session.state.toast, null);
});

test('RefreshController.refreshAll reads config once per refresh and reconciles pins and ignores', async () => {
  let loadConfigCalls = 0;
  const cfg = {
    pinnedVersions: { claude: '2.0.0' },
    ignoredHarnesses: ['codex'],
    registryUrl: '',
  };
  const state = {
    harnesses: [],
    artifacts: [],
    utilities: [],
    config: { pinnedVersions: {}, ignoredHarnesses: [] },
    wslInfo: { distros: [] },
    wslScans: new Map(),
    detectDesktopApps: false,
    desktopInfo: null,
    processInfo: null,
    settingsModal: null,
    latestRemoteRegistry: null,
    selfUpdate: null,
    loading: false,
    statusMessage: '',
    inventoryRefreshing: false,
    bucketFreshAt: {},
    streamedBuckets: new Set(),
  };
  const session = {
    state,
    env: {},
    lifecycle: { exited: false },
    hydrateFromVersionCache: () => {},
    screen: {
      beginBusy() {},
      endBusy() {},
      render() {},
    },
    notices: {
      setNotice() {},
      recordNoticeHistoryOnly() {},
    },
    settings: {
      rebuildDiscoverCatalog() {},
    },
    inventory: {
      inventoryGeneration: 1,
      inventoryLive: {},
      doctorFsReady: false,
      invalidateInventory() {},
      needsWindowsCoordWarmup: () => false,
      readInventoryWipeMarker: () => null,
      syncSettingsHarnessesSafe() {},
      recomputeDoctorDiagnostics() {},
      scheduleBackgroundHydration: () => Promise.resolve({ errors: [] }),
      refreshInventoryStale() {},
      persistInventoryCache() {},
    },
    services: {
      loadConfig: () => {
        loadConfigCalls += 1;
        return cfg;
      },
      scanHostHarnessesFast: async () => ({
        harnesses: [{ id: 'claude', installed: true, installedVersion: '2.0.0', latestVersion: '3.0.0', updateStatus: 'outdated' }],
        artifacts: [],
      }),
      scanHostHarnesses: async () => ({
        harnesses: [
          { id: 'claude', installed: true, installedVersion: '2.0.0', latestVersion: '3.0.0', updateStatus: 'outdated' },
          { id: 'codex', installed: true, installedVersion: '1.0.0', latestVersion: '2.0.0', updateStatus: 'outdated' },
        ],
        artifacts: [],
      }),
      listWslDistros: async () => ({ distros: [] }),
      scanInstalledUtilitiesAsync: async () => [],
      attachDiskFootprints: async () => {},
      checkLatestVersions: async () => {},
      checkUtilityLatestVersions: async () => {},
      checkSelfUpdate: async () => null,
      refreshRemoteRegistry: async () => ({ ok: true, cached: true, registry: null }),
    },
  };

  const controller = new RefreshController(session);
  await controller.refreshAll(false, { scope: 'local', suppressRefreshNotice: true });

  assert.equal(loadConfigCalls, 1, 'refreshAll must read config once instead of repeating sync config reads');
  assert.equal(state.harnesses.find((h) => h.id === 'claude')?.pinnedVersion, '2.0.0');
  assert.equal(state.harnesses.find((h) => h.id === 'claude')?.updateStatus, 'pinned');
  assert.equal(state.harnesses.find((h) => h.id === 'codex')?.ignored, true);
});

test('streamed TUI Doctor fixes do not duplicate refreshAfterMutation after runInModal', async (t) => {
  let modalRuns = 0;
  let refreshCalls = 0;
  const repairItem = {
    kind: 'repair',
    key: 'repair:demo',
    title: 'Repair Demo',
    harness: {
      id: 'demo',
      name: 'Demo',
      installed: true,
      repairAction: { label: 'Repair Demo', cmd: process.execPath, args: ['-v'] },
    },
  };
  const lockDir = mkTempDir(t, 'hm-357-lock-');
  const lockPath = path.join(lockDir, '.config.json.lock');
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, createdAt: 1000 }));
  const staleLockItem = {
    kind: 'stale-lock',
    key: `stale-lock:${lockPath}`,
    title: 'Stale lock file',
    path: lockPath,
    removeLockTarget: { path: lockPath, label: 'config.json.lock' },
  };
  const state = {
    confirm: null,
    harnesses: [],
    doctorDiagnostics: { items: [repairItem] },
    statusMessage: '',
  };
  const actions = createDoctorFixActions({
    state,
    services: {
      authorizeMutation: () => true,
    },
    core: {
      setNotice() {},
      render() {},
      refreshAll: async () => {
        refreshCalls += 1;
      },
      refreshAfterMutation: async () => {
        refreshCalls += 1;
      },
      invalidateInventory() {},
      runInModal: async () => {
        modalRuns += 1;
        return { ok: true };
      },
    },
    actions: {
      showErrorDetails() {},
      openDetailPopup() {},
    },
  });

  // Single streamed fix -> modal dismissal handles refresh; onConfirm must not call refreshAfterMutation eagerly.
  await actions.confirmApplyDoctorItemFix(repairItem);
  assert.ok(state.confirm?.onConfirm);
  await state.confirm.onConfirm();
  assert.equal(modalRuns, 1);
  assert.equal(refreshCalls, 0);

  // Batch Tier 1 safe-auto fixes -> same: no eager refreshAfterMutation after runInModal.
  await actions.confirmFixAllSafeAutoDoctorItems();
  assert.ok(state.confirm?.onConfirm);
  await state.confirm.onConfirm();
  assert.equal(modalRuns, 2);
  assert.equal(refreshCalls, 0);

  // Non-streaming single fix -> no modal, so onConfirm MUST still call refreshAfterMutation once.
  await actions.confirmApplyDoctorItemFix(staleLockItem, { isTrustedStaleLockPath: () => true });
  assert.ok(state.confirm?.onConfirm);
  await state.confirm.onConfirm();
  assert.equal(modalRuns, 2);
  assert.equal(refreshCalls, 1);
});

test('PowerShell completion script omits unused $tokens variable', () => {
  const pwsh = generatePwshCompletion();
  assert.equal(pwsh.includes('$tokens'), false, 'dead $tokens variable must be removed from pwsh completion');
  assert.equal(pwsh.includes('$elementsBeforeCursor'), true);
});

test('consolidated formatBytes, isPlainObject, URL redaction, and path normalization helpers handle edge cases cross-platform', () => {
  // formatBytes
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(-5), '0 B');
  assert.equal(formatBytes(NaN), '0 B');
  assert.equal(formatBytes(Infinity), '0 B');
  assert.equal(formatBytes('512'), '512 B');
  assert.equal(formatBytes(1024), '1.0 KB');
  assert.equal(formatBytes(1024 * 1024), '1.0 MB');
  assert.equal(formatBytes(2 * 1024 * 1024 * 1024), '2.0 GB');

  // isPlainObject (canonical & re-export are identical reference)
  assert.equal(isPlainObject, manifestIsPlainObject);
  assert.equal(isPlainObject, discoverFeedIsPlainObject);
  assert.equal(isPlainObject({}), true);
  assert.equal(isPlainObject(Object.create(null)), true);
  assert.equal(isPlainObject([]), false);
  assert.equal(isPlainObject(null), false);
  assert.equal(isPlainObject(new Date()), false);
  assert.equal(isPlainObject('str'), false);

  // URL redaction helpers
  assert.equal(
    redactUrlOriginPath('https://user:secret@example.com/path/to/reg.json?token=abc#frag'),
    'https://example.com/path/to/reg.json'
  );
  assert.equal(redactUrlOriginPath('file:///etc/passwd', { httpOnly: true, fallback: '<invalid-url>' }), '<invalid-url>');
  assert.equal(redactUrlForLog('https://tok:pass@host.test/a?k=v'), 'https://host.test/a');
  assert.equal(redactUrlsInText('see https://u:p@host.test/x?a=1 now'), 'see https://host.test/x now');
  assert.equal(redactRegistryUrl('not-a-url'), '<redacted-url>');
  assert.equal(redactUrlsInNoticeText('(https://u:p@host.test/y?secret=1)'), '(https://host.test/y)');
  assert.equal(redactHttpUrlsInText('no urls here'), 'no urls here');

  // Cross-platform path normalization helpers (build expected paths from host-native path.resolve)
  assert.equal(toForwardSlashes('C:\\Users\\demo\\project'), 'C:/Users/demo/project');
  assert.equal(toForwardSlashes(null), '');
  const sampleAbs = path.join(os.tmpdir(), 'Hm357MixedCase');
  const expectedNative = path.resolve(sampleAbs);
  assert.equal(normalizeFsPath(`${sampleAbs}${path.sep}`, { isWin: false }), expectedNative);
  assert.equal(normalizeFsPath(`${sampleAbs}${path.sep}`, { isWin: true }), expectedNative.toLowerCase());
  assert.equal(normalizePathKey(`${sampleAbs}${path.sep}`, true), expectedNative.toLowerCase());
  assert.equal(normalizePathKey('', true), '');
  // Literal mode preserves distinct trailing-space directory names on POSIX
  const spacedDir = path.join(os.tmpdir(), 'Hm357Dir ');
  assert.notEqual(
    normalizeFsPath(spacedDir, { isWin: false, literal: true }),
    normalizeFsPath(spacedDir.trimEnd(), { isWin: false, literal: true })
  );
  assert.notEqual(normalizePathKey(spacedDir, false), normalizePathKey(spacedDir.trimEnd(), false));
});

test('no duplicate local formatBytes or isPlainObject definitions remain in src/', () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const srcRoot = path.resolve(testDir, '..', '..', 'src');
  const formatBytesDefs = [];
  const isPlainObjDefs = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile() && ent.name.endsWith('.js')) {
        const text = fs.readFileSync(full, 'utf8');
        if (/\bfunction\s+formatBytes\s*\(/.test(text)) formatBytesDefs.push(path.relative(srcRoot, full));
        if (/\bfunction\s+isPlainObject\s*\(/.test(text)) isPlainObjDefs.push(path.relative(srcRoot, full));
      }
    }
  };
  walk(srcRoot);
  formatBytesDefs.sort();
  isPlainObjDefs.sort();
  assert.deepEqual(formatBytesDefs, ['text.js']);
  // `telemetry-schema.js` intentionally keeps a tiny local guard because `telemetry-302.test.js` enforces zero imports there.
  assert.deepEqual(isPlainObjDefs, ['json-equal.js', 'telemetry-schema.js']);
});
