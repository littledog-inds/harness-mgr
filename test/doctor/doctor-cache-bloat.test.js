import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rmTemp } from '../helpers/rm-temp.js';
import {
  checkCacheAndLocks,
  DEFAULT_CACHE_BLOAT_BYTES,
  getItemFixTier,
} from '../../src/doctor.js';
import {
  DEFAULT_MIN_RECLAIMABLE_CACHE_BYTES,
  DEFAULT_CACHE_PRUNE_MIN_AGE_MS,
} from '../../src/doctor/constants.js';
import { planDoctorFix, applyDoctorFix } from '../../src/doctor-fixers.js';
import {
  buildDataDirMap,
  attachDiskFootprints,
  attachDiskFootprintsAsync,
  pruneHarnessCache,
} from '../../src/sessions.js';
import { buildDoctorInspectorPanel, buildDoctorMasterPanel } from '../../src/tui/doctor.js';
import { createInitialTuiState } from '../../src/tui/state.js';
import { stripAnsi } from '../../src/text.js';

function makeTempDir(prefix = 'hm-913-') {
  const raw = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return fs.realpathSync.native(raw);
}

function writeAgedFile(filePath, content, ageMs, nowMs) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  const sec = Math.floor((nowMs - ageMs) / 1000);
  fs.utimesSync(filePath, sec, sec);
}

test('#913 AC1/AC2: large data dirs with 0 B / <1 MB / <10 MB reclaimable cache emit info (never warn) and never claim safe pruning', () => {
  const gb = 1024 * 1024 * 1024;
  const mb = 1024 * 1024;
  const harnesses = [
    {
      id: 'grok',
      name: 'Grok Build (CLI)',
      dataBytes: Math.round(1.2 * gb),
      cacheBytes: 0,
      dataDirs: ['/fake/.grok'],
      cacheDirs: [],
    },
    {
      id: 'codex',
      name: 'OpenAI Codex CLI',
      dataBytes: Math.round(1.2 * gb),
      cacheBytes: 558,
      dataDirs: ['/fake/.codex'],
      cacheDirs: ['/fake/.codex/log'],
    },
    {
      id: 'agy',
      name: 'Antigravity CLI',
      dataBytes: Math.round(1.7 * gb),
      cacheBytes: 234_291, // 228.8 KB
      dataDirs: ['/fake/.gemini/antigravity-cli'],
      cacheDirs: ['/fake/.gemini/antigravity-cli/cache'],
    },
    {
      id: 'opencode',
      name: 'OpenCode',
      dataBytes: 320 * mb,
      cacheBytes: Math.round(8.4 * mb), // below 10 MB minimum reclaimable floor
      dataDirs: ['/fake/.local/share/opencode'],
      cacheDirs: ['/fake/.cache/opencode'],
    },
  ];

  assert.equal(DEFAULT_MIN_RECLAIMABLE_CACHE_BYTES, 10 * 1024 * 1024);

  const res = checkCacheAndLocks(harnesses);
  const dataItems = res.items.filter((it) => it.kind === 'data-footprint');
  assert.equal(dataItems.length, 4);

  for (const item of dataItems) {
    assert.equal(item.severity, 'info', `${item.key} with negligible reclaimable cache must emit info, not warn`);
    assert.equal(item.pruneTarget?.canPrune, false, `${item.key} must not mark auto-prunable`);
    assert.equal(getItemFixTier(item), 'manual-guided', `${item.key} must classify as manual-guided`);
    assert.doesNotMatch(
      item.detail,
      /cache director(?:y|ies) can be safely pruned/i,
      `${item.key} must never claim cache directories can be safely pruned`
    );
    assert.deepEqual(item.actions, ['open-path']);
  }
});

function staleCacheFixture(t) {
  const homeDir = makeTempDir();
  t.after(() => rmTemp(homeDir));
  const over = 2048;
  const cache = path.join(homeDir, '.cache', 'opencode');
  writeAgedFile(path.join(cache, 'old'), 'x'.repeat(over), 2 * DEFAULT_CACHE_PRUNE_MIN_AGE_MS, Date.now());
  return { homeDir, over, cache };
}

test('#913 AC1/AC2: proven reclaimable cache > threshold emits warn; log dirs demote out of safe-auto wording', (t) => {
  const { homeDir, over, cache } = staleCacheFixture(t);
  const log = path.join(homeDir, '.codex', 'log');
  writeAgedFile(path.join(log, 'old'), 'x'.repeat(over), 2 * DEFAULT_CACHE_PRUNE_MIN_AGE_MS, Date.now());
  const res = checkCacheAndLocks([
    {
      id: 'opencode',
      name: 'OpenCode',
      dataBytes: over + 50 * 1024 * 1024,
      cacheBytes: over,
      dataDirs: ['/fake/.local/share/opencode'],
      cacheDirs: [cache],
    },
    {
      id: 'codex',
      name: 'OpenAI Codex CLI',
      dataBytes: over + 50 * 1024 * 1024,
      cacheBytes: over,
      dataDirs: ['/fake/.codex'],
      cacheDirs: [log],
    },
    {
      id: 'claude',
      name: 'Claude Code',
      dataBytes: over,
      cacheBytes: over,
      dataDirs: ['/fake/.claude'],
      cacheDirs: [path.join(homeDir, '.claude', 'debug')],
    },
  ], { homeDir, thresholdBytes: 1024 });

  const ocItem = res.items.find((it) => it.key === 'cache-bloat:opencode');
  assert.equal(ocItem?.severity, 'warn');
  assert.equal(ocItem?.pruneTarget?.canPrune, true);
  assert.equal(getItemFixTier(ocItem), 'safe-auto');
  assert.match(ocItem?.detail || '', /1 cache directory can be safely pruned/i);

  const codexItem = res.items.find((it) => it.key === 'cache-bloat:codex');
  assert.equal(codexItem?.severity, 'warn');
  assert.equal(codexItem?.pruneTarget?.canPrune, true);
  assert.equal(getItemFixTier(codexItem), 'confirm-with-diff', 'log dir must be demoted out of unconfirmed safe-auto');
  assert.doesNotMatch(codexItem?.detail || '', /can be safely pruned/i);
  assert.match(codexItem?.detail || '', /with confirmation/i);

  const claudeItem = res.items.find((it) => it.key === 'cache-bloat:claude');
  assert.equal(claudeItem?.pruneTarget?.canPrune, false);
  assert.equal(getItemFixTier(claudeItem), 'manual-guided');
  assert.doesNotMatch(claudeItem?.detail || '', /can be safely pruned/i);
});

test('#913 AC2/AC5: capped & unscanned footprints emit info (never warn) unless reclaimable cache itself exceeds threshold', (t) => {
  const gb = 1024 * 1024 * 1024;
  const mb = 1024 * 1024;
  const { homeDir, over, cache } = staleCacheFixture(t);
  const res = checkCacheAndLocks([
    {
      id: 'hermes',
      name: 'Hermes Agent',
      dataBytes: Math.round(1.1 * gb),
      cacheBytes: 0,
      diskFootprintCapped: true,
      diskFootprintUnscanned: false,
      dataDirs: ['/fake/.hermes'],
      cacheDirs: ['/fake/.hermes/cache', '/fake/.hermes/image_cache', '/fake/.hermes/audio_cache'],
    },
    {
      id: 'claude',
      name: 'Claude Code',
      dataBytes: 512,
      cacheBytes: 0,
      diskFootprintCapped: true,
      diskFootprintUnscanned: false,
      dataDirs: ['/fake/.claude'],
      cacheDirs: ['/fake/.claude/statsig'],
    },
    {
      id: 'cursor',
      name: 'Cursor CLI',
      dataBytes: null,
      cacheBytes: null,
      diskFootprintCapped: true,
      diskFootprintUnscanned: true,
      dataDirs: ['/fake/.cursor'],
      cacheDirs: [],
    },
    {
      id: 'proven-capped',
      name: 'Proven Capped Cache',
      dataBytes: 400 * mb,
      cacheBytes: over,
      diskFootprintCapped: true,
      diskFootprintUnscanned: false,
      dataDirs: ['/fake/.proven'],
      cacheDirs: [cache],
    },
  ], { homeDir, thresholdBytes: 1024 });

  for (const id of ['hermes', 'claude', 'cursor']) {
    const item = res.items.find((it) => it.key === `data-footprint:${id}`);
    assert.ok(item, `expected info notice for ${id}`);
    assert.equal(item.severity, 'info', `${id} capped/unscanned without proven cache bloat must emit info`);
    assert.equal(item.pruneTarget?.canPrune, false, `${id} must not be marked canPrune`);
    assert.equal(getItemFixTier(item), 'manual-guided');
    assert.doesNotMatch(item.detail, /can be safely pruned/i, `${id} must never claim safe pruning`);
  }

  const proven = res.items.find((it) => it.key === 'cache-bloat:proven-capped');
  assert.equal(proven?.severity, 'warn', 'capped scan that proved cache > threshold must still warn');
  assert.equal(proven?.pruneTarget?.canPrune, true);
  assert.equal(getItemFixTier(proven), 'safe-auto');
});

test('#913 AC5: per-harness scan budgets prevent one huge harness from starving downstream harnesses (sync + async)', async () => {
  const tmp = makeTempDir('hm-913-budget-');
  try {
    const hugeDir = path.join(tmp, 'huge-hermes');
    const claudeDir = path.join(tmp, 'claude');
    const cursorDir = path.join(tmp, 'cursor');
    const herdrDir = path.join(tmp, 'herdr');
    fs.mkdirSync(hugeDir, { recursive: true });
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.mkdirSync(cursorDir, { recursive: true });
    fs.mkdirSync(herdrDir, { recursive: true });

    for (let i = 0; i < 40; i++) {
      fs.writeFileSync(path.join(hugeDir, `f-${String(i).padStart(2, '0')}.dat`), 'a'.repeat(100));
    }
    fs.writeFileSync(path.join(claudeDir, 'settings.json'), 'c'.repeat(500));
    fs.writeFileSync(path.join(cursorDir, 'mcp.json'), 'u'.repeat(300));
    fs.writeFileSync(path.join(herdrDir, 'state.json'), 'h'.repeat(200));

    const dataDirMap = {
      hermes: { dataDirs: [hugeDir], cacheDirs: [] },
      claude: { dataDirs: [claudeDir], cacheDirs: [] },
      cursor: { dataDirs: [cursorDir], cacheDirs: [] },
      herdr: { dataDirs: [herdrDir], cacheDirs: [] },
    };

    // Sync: only hermes hits its per-harness cap (15); downstream harnesses are fully scanned!
    const syncList = [{ id: 'hermes' }, { id: 'claude' }, { id: 'cursor' }, { id: 'herdr' }];
    attachDiskFootprints(syncList, { dataDirMap, maxEntriesPerHarness: 15 });
    assert.equal(syncList[0].diskFootprintCapped, true);
    assert.equal(syncList[0].diskFootprintEntries, 15);
    assert.equal(syncList[1].diskFootprintCapped, false);
    assert.equal(syncList[1].diskFootprintUnscanned, false);
    assert.equal(syncList[1].dataBytes, 500);
    assert.equal(syncList[2].diskFootprintCapped, false);
    assert.equal(syncList[2].dataBytes, 300);
    assert.equal(syncList[3].diskFootprintCapped, false);
    assert.equal(syncList[3].dataBytes, 200);

    // Async: identical per-harness isolation
    const asyncList = [{ id: 'hermes' }, { id: 'claude' }, { id: 'cursor' }, { id: 'herdr' }];
    await attachDiskFootprintsAsync(asyncList, { dataDirMap, maxEntriesPerHarness: 15 });
    assert.equal(asyncList[0].diskFootprintCapped, true);
    assert.equal(asyncList[0].diskFootprintEntries, 15);
    assert.equal(asyncList[1].diskFootprintCapped, false);
    assert.equal(asyncList[1].dataBytes, 500);
    assert.equal(asyncList[2].diskFootprintCapped, false);
    assert.equal(asyncList[2].dataBytes, 300);
    assert.equal(asyncList[3].diskFootprintCapped, false);
    assert.equal(asyncList[3].dataBytes, 200);
  } finally {
    rmTemp(tmp);
  }
});

test('#913 AC3: ~/.claude/debug is removed from claude cacheDirs across platforms', () => {
  const posixHome = '/tmp/hm-test-posix-home';
  const mapPosix = buildDataDirMap({ homeDir: posixHome });
  assert.equal(
    mapPosix.claude.cacheDirs.some((d) => /[\\/]\.claude[\\/]debug$/i.test(d)),
    false,
    '~/.claude/debug must not be in claude.cacheDirs (owned by state-bloat)'
  );
  assert.equal(
    mapPosix.claude.cacheDirs.some((d) => /[\\/]\.claude[\\/]statsig$/i.test(d)),
    true,
    '~/.claude/statsig must remain in claude.cacheDirs'
  );
});

test('#913 AC3/AC4: log dirs demote to confirm-with-diff and recency guard preserves active/recent files during plan & prune', async () => {
  const tmp = makeTempDir('hm-913-recency-');
  try {
    const nowMs = Date.now();
    const oldAgeMs = DEFAULT_CACHE_PRUNE_MIN_AGE_MS + 2 * 60 * 60 * 1000; // 26h old
    const recentAgeMs = 5 * 60 * 1000; // 5m old (active)

    // 1. Codex log directory with BOTH stale and active logs (including nested subdir)
    const codexLogDir = path.join(tmp, '.codex', 'log');
    const oldLog = path.join(codexLogDir, 'codex-old.log');
    const activeLog = path.join(codexLogDir, 'codex-active.log');
    const nestedOld = path.join(codexLogDir, 'sub', 'old-nested.log');
    const nestedActive = path.join(codexLogDir, 'sub', 'active-nested.log');
    writeAgedFile(oldLog, 'o'.repeat(4096), oldAgeMs, nowMs);
    writeAgedFile(activeLog, 'a'.repeat(1024), recentAgeMs, nowMs);
    writeAgedFile(nestedOld, 'n'.repeat(2048), oldAgeMs, nowMs);
    writeAgedFile(nestedActive, 'r'.repeat(512), recentAgeMs, nowMs);

    const codexItem = {
      key: 'cache-bloat:codex',
      kind: 'cache-bloat',
      severity: 'warn',
      title: 'OpenAI Codex CLI cache bloat',
      sizeBytes: 8192,
      cacheBytes: 8192,
      thresholdBytes: 1024,
      cacheDirs: [codexLogDir],
      harness: { id: 'codex', name: 'OpenAI Codex CLI', cacheBytes: 8192, cacheDirs: [codexLogDir] },
      pruneTarget: { canPrune: true, cacheDirs: [codexLogDir], cacheBytes: 8192, thresholdBytes: 1024 },
    };

    assert.equal(getItemFixTier(codexItem), 'confirm-with-diff', 'log dir must be Tier 2 confirm-with-diff');

    const plan = await planDoctorFix(codexItem, { homeDir: tmp, nowMs });
    assert.equal(plan.ok, true);
    assert.equal(plan.status, 'planned');
    assert.equal(plan.fixTier, 'confirm-with-diff', 'planned log-dir prune must require confirmation');
    assert.equal(plan.estimatedBytes, 4096 + 2048, 'estimatedBytes must count only stale files');
    assert.equal(plan.skippedRecentCount, 2, 'plan must report 2 preserved recent files');
    assert.ok(plan.previewLines.some((l) => /Preserved:\s+2 recently modified/i.test(l)));

    const applied = await applyDoctorFix(plan, { homeDir: tmp, nowMs });
    assert.equal(applied.ok, true, applied.error || '');
    assert.equal(applied.status, 'applied');
    assert.equal(applied.skippedRecentCount, 2);
    assert.equal(fs.existsSync(oldLog), false, 'stale log file must be pruned');
    assert.equal(fs.existsSync(nestedOld), false, 'stale nested log file must be pruned');
    assert.equal(fs.existsSync(activeLog), true, 'active/recent log file must be preserved');
    assert.equal(fs.existsSync(nestedActive), true, 'active/recent nested log file must be preserved');

    // 2. Cache directory with ONLY recently modified files -> plan skips cleanly and deletes nothing
    const opencodeCache = path.join(tmp, '.cache', 'opencode');
    const freshCache = path.join(opencodeCache, 'active.bin');
    writeAgedFile(freshCache, 'f'.repeat(4096), recentAgeMs, nowMs);

    const activeOnlyItem = {
      key: 'cache-bloat:opencode',
      kind: 'cache-bloat',
      severity: 'warn',
      title: 'OpenCode cache bloat',
      sizeBytes: 4096,
      cacheBytes: 4096,
      thresholdBytes: 1024,
      cacheDirs: [opencodeCache],
      harness: { id: 'opencode', name: 'OpenCode', cacheBytes: 4096, cacheDirs: [opencodeCache] },
      pruneTarget: { canPrune: true, cacheDirs: [opencodeCache], cacheBytes: 4096, thresholdBytes: 1024 },
    };

    const skippedPlan = await planDoctorFix(activeOnlyItem, { homeDir: tmp, nowMs });
    assert.equal(skippedPlan.ok, true);
    assert.equal(skippedPlan.status, 'skipped');
    assert.equal(skippedPlan.estimatedBytes, 0);
    assert.match(skippedPlan.reason || '', /modified recently|active/i);
    assert.equal(fs.existsSync(freshCache), true);

    // 3. Direct pruneHarnessCache with minAgeMs preserves recent files and deletes stale ones
    const staleCache = path.join(opencodeCache, 'stale.bin');
    writeAgedFile(staleCache, 's'.repeat(2048), oldAgeMs, nowMs);
    const directRes = pruneHarnessCache(
      { cacheDirs: [opencodeCache] },
      { minAgeMs: DEFAULT_CACHE_PRUNE_MIN_AGE_MS, nowMs, homeDir: tmp }
    );
    assert.equal(directRes.ok, true);
    assert.equal(directRes.removedCount, 1);
    assert.equal(directRes.skippedRecentCount, 1);
    assert.equal(fs.existsSync(staleCache), false);
    assert.equal(fs.existsSync(freshCache), true);

    // 4. Info-severity data footprint item is always skipped by planDoctorFix
    const infoItem = checkCacheAndLocks([
      { id: 'grok', name: 'Grok', dataBytes: 2 * DEFAULT_CACHE_BLOAT_BYTES, cacheBytes: 0, dataDirs: [path.join(tmp, '.grok')] },
    ]).items[0];
    const infoPlan = await planDoctorFix(infoItem, { homeDir: tmp, nowMs });
    assert.equal(infoPlan.status, 'skipped');
    assert.equal(infoPlan.fixTier, 'manual-guided');
  } finally {
    rmTemp(tmp);
  }
});

test('#913 TUI rendering: info data-footprint and warn cache-bloat render cleanly without crash', (t) => {
  const { homeDir, over, cache } = staleCacheFixture(t);
  const res = checkCacheAndLocks([
    {
      id: 'grok',
      name: 'Grok Build (CLI)',
      dataBytes: 500 * 1024 * 1024,
      cacheBytes: 0,
      dataDirs: ['/fake/.grok'],
      cacheDirs: [],
    },
    {
      id: 'opencode',
      name: 'OpenCode',
      dataBytes: 400 * 1024 * 1024,
      cacheBytes: over,
      dataDirs: ['/fake/.local/share/opencode'],
      cacheDirs: [cache],
    },
  ], { homeDir, thresholdBytes: 1024 });

  const infoItem = res.items.find((it) => it.key === 'data-footprint:grok');
  const warnItem = res.items.find((it) => it.key === 'cache-bloat:opencode');
  const state = createInitialTuiState({
    tab: 2,
    doctorDiagnostics: {
      items: [infoItem, warnItem],
      summary: { total: 2, errors: 0, warnings: 1, info: 1 },
    },
  });

  const master = stripAnsi(buildDoctorMasterPanel(state, 70, 12, {}).join('\n'));
  assert.match(master, /Grok Build/);
  assert.match(master, /OpenCode/);

  const infoInsp = stripAnsi(buildDoctorInspectorPanel(state, infoItem, 60, 20).join('\n'));
  assert.match(infoInsp, /data footprint/);
  assert.doesNotMatch(infoInsp, /prune harness cache/i);

  const warnInsp = stripAnsi(buildDoctorInspectorPanel(state, warnItem, 60, 20).join('\n'));
  assert.match(warnInsp, /cache bloat/);
  assert.match(warnInsp, /prune harness cache/i);
});
