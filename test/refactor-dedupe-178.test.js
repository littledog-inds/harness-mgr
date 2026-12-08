import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { planBackupCleanup, cleanLeftoverArtifacts } from '../src/updater.js';
import { resolveSafeCliBin, resolveSafeGitBin } from '../scripts/adversarial-review.mjs';
import { buildSafeHandoffEnv, listTroubleshootingAgents } from '../src/tui/troubleshoot.js';
import {
  formatSkillVersionTag as ecoFormatSkillVersionTag,
  resolveSkillDuplicateStatus as ecoResolveSkillDuplicateStatus,
  getEcosystemItems,
} from '../src/tui/ecosystem.js';
import {
  formatSkillVersionTag as tuiFormatSkillVersionTag,
  resolveSkillDuplicateStatus as tuiResolveSkillDuplicateStatus,
  getInstalledUnifiedList,
} from '../src/tui.js';
import {
  createSettingsModalState,
  buildSettingsModal,
  handleSettingsModalKey,
  getMainBodyLayout,
  getPickerVisibleHeight,
} from '../src/tui/settings.js';
import {
  getLogModalLayout,
  getLogModalViewportHeight,
  scrollLogModal,
  renderLogModal,
  renderDiffModal,
} from '../src/tui/modals.js';
import { stripAnsi } from '../src/ansi.js';

test('#178-1: planBackupCleanup matches cleanLeftoverArtifacts across keepLatestOld and includeDirs modes', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-178-cleanup-'));
  try {
    const old1 = path.join(tmpDir, 'claude.old.1');
    const old2 = path.join(tmpDir, 'claude.old.2');
    const otherOld = path.join(tmpDir, 'codex.old');
    const brokenDir = path.join(tmpDir, 'codex.broken-123');
    fs.writeFileSync(old1, 'a'.repeat(100));
    fs.writeFileSync(old2, 'b'.repeat(250));
    fs.writeFileSync(otherOld, 'c'.repeat(50));
    fs.mkdirSync(brokenDir);

    const artifacts = [
      { path: old1, name: 'claude.old.1', type: 'old-binary', isDirectory: false, sizeBytes: 100, mtimeMs: 1000 },
      { path: old2, name: 'claude.old.2', type: 'old-binary', isDirectory: false, sizeBytes: 250, mtimeMs: 5000 },
      { path: otherOld, name: 'codex.old', type: 'old-binary', isDirectory: false, sizeBytes: 50, mtimeMs: 2000 },
      { path: brokenDir, name: 'codex.broken-123', type: 'broken-dir', isDirectory: true, sizeBytes: 0, mtimeMs: 3000 },
    ];

    // 1. keepLatestOld=true, includeDirs=false: keeps newest per executable (old2, otherOld), removes old1, skips brokenDir
    const planKeep = planBackupCleanup(artifacts, { includeDirs: false, keepLatestOld: true });
    assert.deepEqual(planKeep.toRemove.map((a) => a.path), [old1]);
    assert.deepEqual(planKeep.kept.map((a) => a.path), [old2, otherOld]);
    assert.deepEqual(planKeep.skippedDirs.map((a) => a.path), [brokenDir]);
    assert.equal(planKeep.bytesToFree, 100);
    // Dry-run plan must not touch disk
    assert.equal(fs.existsSync(old1), true);

    const resKeep = cleanLeftoverArtifacts(artifacts, { includeDirs: false, keepLatestOld: true });
    assert.equal(resKeep.removedCount, planKeep.toRemove.length);
    assert.equal(resKeep.keptCount, planKeep.kept.length);
    assert.equal(resKeep.freedBytes, planKeep.bytesToFree);
    assert.equal(resKeep.errors.length, 0);
    assert.equal(fs.existsSync(old1), false);
    assert.equal(fs.existsSync(old2), true);
    assert.equal(fs.existsSync(otherOld), true);
    assert.equal(fs.existsSync(brokenDir), true);

    // 2. includeDirs=true (--all): removes everything remaining including newest backups and broken dirs
    const remaining = artifacts.slice(1);
    const planAll = planBackupCleanup(remaining, { includeDirs: true, keepLatestOld: true });
    assert.deepEqual(planAll.toRemove.map((a) => a.path), [old2, otherOld, brokenDir]);
    assert.equal(planAll.kept.length, 0);
    assert.equal(planAll.skippedDirs.length, 0);
    assert.equal(planAll.bytesToFree, 300);

    const resAll = cleanLeftoverArtifacts(remaining, { includeDirs: true, keepLatestOld: true });
    assert.equal(resAll.removedCount, 3);
    assert.equal(resAll.keptCount, 0);
    assert.equal(resAll.freedBytes, 300);
    assert.equal(fs.existsSync(old2), false);
    assert.equal(fs.existsSync(otherOld), false);
    assert.equal(fs.existsSync(brokenDir), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('#178-2: resolveSafeGitBin shares safe PATH resolution and rejects CWD-shadowed or batch-only git', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-178-git-bin-'));
  const isWin = process.platform === 'win32';
  try {
    const fakeCwd = path.join(tmpDir, 'repo');
    const safeBinDir = path.join(tmpDir, 'safe-bin');
    const batchOnlyDir = path.join(tmpDir, 'batch-only');
    fs.mkdirSync(fakeCwd, { recursive: true });
    fs.mkdirSync(safeBinDir, { recursive: true });
    fs.mkdirSync(batchOnlyDir, { recursive: true });

    const gitName = isWin ? 'git.exe' : 'git';
    const cwdGit = path.join(fakeCwd, gitName);
    const safeGit = path.join(safeBinDir, gitName);
    fs.writeFileSync(cwdGit, 'fake-cwd-git');
    fs.writeFileSync(safeGit, 'fake-safe-git');
    if (!isWin) {
      fs.chmodSync(cwdGit, 0o755);
      fs.chmodSync(safeGit, 0o755);
    }

    // CWD-only PATH must be rejected
    assert.equal(resolveSafeGitBin({ PATH: fakeCwd }, fakeCwd), null);
    // Relative PATH entry must be rejected
    assert.equal(resolveSafeGitBin({ PATH: './safe-bin' }, fakeCwd), null);
    // CWD first, safe external dir second -> skips CWD and returns safe git
    const found = resolveSafeGitBin({ PATH: [fakeCwd, safeBinDir].join(path.delimiter) }, fakeCwd);
    assert.equal(found, safeGit);

    if (isWin) {
      // On Windows, resolveSafeGitBin must ignore .cmd shims (exe only), while resolveSafeCliBin unwraps Node .cmd shims
      const jsTarget = path.join(batchOnlyDir, 'fake-git.js');
      const cmdShim = path.join(batchOnlyDir, 'git.cmd');
      fs.writeFileSync(jsTarget, 'console.log("ok");\n');
      fs.writeFileSync(cmdShim, '@echo off\r\nnode "%~dp0\\fake-git.js" %*\r\n');
      assert.equal(resolveSafeGitBin({ PATH: batchOnlyDir }, fakeCwd), null);
      const unwrapped = resolveSafeCliBin('git', { env: { PATH: batchOnlyDir }, cwd: fakeCwd });
      assert.ok(unwrapped && unwrapped.cmd === process.execPath && unwrapped.prefixArgs[0] === jsTarget);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('#178-3: troubleshoot.js builds excluded folders once per operation instead of per PATH entry/check', () => {
  const dirs = new Set(['/home/user', '/home/user/repo', '/home/user/repo/sub', '/opt/a', '/opt/b', '/opt/c', '/opt/d', '/usr/bin']);
  const files = new Set(['/opt/a/claude', '/opt/b/codex', '/opt/c/gemini', '/home/user/repo/sub/claude']);
  let gitProbeCount = 0;

  const mockFs = {
    statSync(p) {
      if (p.endsWith('/.git')) {
        if (p === '/home/user/repo/.git') {
          gitProbeCount++;
          return { isDirectory: () => true, isFile: () => false };
        }
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      }
      if (dirs.has(p)) return { isDirectory: () => true, isFile: () => false };
      if (files.has(p)) return { isDirectory: () => false, isFile: () => true };
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
    realpathSync(p) {
      return p;
    },
    accessSync() {},
  };

  const baseEnv = {
    HOME: '/home/user',
    PATH: '/home/user/repo/sub:/opt/a:/opt/b:/opt/c:/opt/d:/usr/bin',
  };

  gitProbeCount = 0;
  const safeEnv = buildSafeHandoffEnv(baseEnv, {
    platform: 'linux',
    fs: mockFs,
    processCwd: '/home/user/repo/sub',
    cwd: '/home/user/repo/sub',
  });
  assert.equal(safeEnv.PATH, '/opt/a:/opt/b:/opt/c:/opt/d:/usr/bin');
  // processCwd + cwd are checked once during collectExcludedPosixDirs (2 entries), NOT 6x per PATH entry
  assert.ok(gitProbeCount <= 2, `Expected excluded roots to be collected once per buildSafeHandoffEnv, got ${gitProbeCount} .git probes`);

  gitProbeCount = 0;
  const agents = listTroubleshootingAgents(
    [
      { id: 'claude', name: 'Claude Code', installed: true, activePath: '/home/user/repo/sub/claude' },
      { id: 'codex', name: 'Codex CLI', installed: true, activePath: '/opt/b/codex' },
      { id: 'gemini', name: 'Gemini CLI', installed: true },
    ],
    {
      platform: 'linux',
      fs: mockFs,
      env: baseEnv,
      processCwd: '/home/user/repo/sub',
      cwd: '/home/user/repo/sub',
    }
  );
  assert.equal(agents.length, 3);
  assert.equal(agents.find((a) => a.id === 'claude')?.cmd, '/opt/a/claude', 'CWD-shadowed claude must fall back to safe PATH copy');
  assert.ok(gitProbeCount <= 2, `Expected excluded roots to be collected once per listTroubleshootingAgents, got ${gitProbeCount} .git probes`);
});

test('#178-4: skill status and version labels share one implementation and agree on multi-copy no-explicit-status skills', () => {
  assert.equal(tuiFormatSkillVersionTag, ecoFormatSkillVersionTag);
  assert.equal(tuiResolveSkillDuplicateStatus, ecoResolveSkillDuplicateStatus);

  assert.equal(ecoFormatSkillVersionTag('1.2.3'), 'v1.2.3');
  assert.equal(ecoFormatSkillVersionTag('v1.2.3'), 'v1.2.3');
  assert.equal(ecoFormatSkillVersionTag('git:deadbeef'), 'git:deadbeef');
  assert.equal(ecoFormatSkillVersionTag('  2.0.0  '), 'v2.0.0');
  const longPrefix = `1.2.3+${'a'.repeat(64)}`;
  assert.notEqual(
    ecoFormatSkillVersionTag(`${longPrefix}-1`),
    ecoFormatSkillVersionTag(`${longPrefix}-2`),
    'formatSkillVersionTag must preserve suffixes past 64 chars so version comparisons stay distinct'
  );

  // Conflicting known copyHashes without explicit duplicateStatus must classify as override
  const conflictingHashesSkill = {
    id: 'override-skill',
    name: 'override-skill',
    copyHashes: [
      { path: '/a/SKILL.md', hash: 'aaa111' },
      { path: '/b/SKILL.md', hash: 'bbb222' },
    ],
  };
  assert.equal(ecoResolveSkillDuplicateStatus(conflictingHashesSkill), 'override');
  assert.equal(tuiResolveSkillDuplicateStatus(conflictingHashesSkill), 'override');

  const multiNoStatus = {
    id: 'multi-skill',
    name: 'multi-skill',
    paths: ['/a/SKILL.md', '/b/SKILL.md'],
    scopes: ['Claude', 'Agents'],
  };
  assert.equal(ecoResolveSkillDuplicateStatus(multiNoStatus), 'identical');
  assert.equal(tuiResolveSkillDuplicateStatus(multiNoStatus), 'identical');

  // Explicit statuses always take precedence over multi-copy fallback
  assert.equal(ecoResolveSkillDuplicateStatus({ ...multiNoStatus, duplicateStatus: 'unique' }), 'unique');
  assert.equal(ecoResolveSkillDuplicateStatus({ ...multiNoStatus, duplicateStatus: 'unverified' }), 'unverified');
  assert.equal(ecoResolveSkillDuplicateStatus({ ...multiNoStatus, duplicateStatus: 'override' }), 'override');

  // Both Installed and Ecosystem lists agree for the exact same multi-copy skill without explicit status
  const state = {
    harnesses: [],
    desktopApps: [],
    utilities: [],
    ecosystem: { skills: [multiNoStatus], mcpServers: [], mcpGroups: [], lsps: [], configs: [], rules: [], hooks: [] },
    tabFilter: { ecosystem: 'skill', installed: 'skill' },
    tabSort: { ecosystem: 'name', installed: 'name' },
  };
  const installedItem = getInstalledUnifiedList(state).find((it) => it.itemKind === 'skill');
  const ecoItem = getEcosystemItems(state).find((it) => it.kind === 'skill');
  assert.equal(installedItem?.duplicateStatus, 'identical');
  assert.equal(ecoItem?.duplicateStatus, 'identical');
});

test('#178-5: scroll height helpers stay in lockstep between navigation and rendering for settings and log modals', () => {
  // 1. Settings modal main view & pickers
  const sm = createSettingsModalState(
    {
      viewMode: 'full',
      autoRefreshOnStart: true,
      keepLatestOldBackup: true,
      desktopAppDetection: true,
    },
    Array.from({ length: 12 }, (_, i) => ({
      id: `tool-${i}`,
      name: `Tool ${i}`,
      installed: true,
      installedVersion: `1.0.${i}`,
    }))
  );
  // Enter search mode with empty/broad query that matches many rows or navigate General category in tight height
  for (const [W, H] of [
    [64, 12],
    [88, 13],
    [100, 18],
  ]) {
    sm.mode = 'main';
    sm.selected = 0;
    sm.scrollStart = 0;
    sm.focusPane = 'items';
    sm.searchQuery = 'a';
    for (let step = 0; step < 8; step++) {
      handleSettingsModalKey(sm, '', { name: 'down' }, {}, { totalW: W, totalH: H });
      const built = buildSettingsModal(sm, W, H, 'default');
      assert.equal(built.scrollStart, sm.scrollStart, `main settings scrollStart mismatch at ${W}x${H} step ${step}`);
      assert.ok(built.visibleCount >= 1);
    }

    // Pin & Ignore picker navigation vs render parity
    for (const pickerMode of ['pick-pin', 'pick-ignore']) {
      sm.mode = pickerMode;
      sm.subSelected = 0;
      sm.subScrollStart = 0;
      for (let step = 0; step < 10; step++) {
        handleSettingsModalKey(sm, '', { name: 'down' }, {}, { totalW: W, totalH: H });
        const built = buildSettingsModal(sm, W, H, 'default');
        assert.equal(built.scrollStart, sm.subScrollStart, `${pickerMode} scrollStart mismatch at ${W}x${H} step ${step}`);
        assert.ok(built.visibleCount >= 1);
      }
    }
  }
  // Direct helper sanity check
  const layout = getMainBodyLayout({ safeW: 90, boxW: 86, maxInnerH: 14 }, 20);
  assert.equal(layout.isTwoPane, true);
  assert.equal(layout.showHintLine, true);
  assert.equal(layout.bodyH, 9);
  assert.equal(getPickerVisibleHeight({ maxInnerH: 10 }, 12), 6);

  // 2. Log modal layout parity between getLogModalLayout, getLogModalViewportHeight, scrollLogModal, and renderLogModal
  const lines = Array.from({ length: 40 }, (_, i) => `log-line-${String(i).padStart(2, '0')}`);
  const cases = [
    { title: 'Plain', running: true, done: false, ok: false, lines, startedAt: Date.now(), follow: true },
    {
      title: 'Batch',
      running: true,
      done: false,
      ok: false,
      lines,
      startedAt: Date.now(),
      follow: true,
      batch: { total: 4, completed: 1, current: 2, currentLabel: 'Step 2' },
    },
    {
      title: 'Restart',
      running: false,
      done: true,
      ok: true,
      allowRestart: true,
      lines,
      startedAt: Date.now(),
      follow: true,
    },
  ];
  for (const baseModal of cases) {
    for (const totalH of [8, 12, 18]) {
      const m = { ...baseModal, scrollOffset: 0 };
      const logLayout = getLogModalLayout(m, totalH);
      assert.equal(getLogModalViewportHeight(m, totalH), logLayout.viewportH);
      scrollLogModal(m, -5, totalH);
      assert.equal(m.follow, false);
      assert.equal(m.scrollOffset, Math.max(0, lines.length - logLayout.viewportH - 5));
      const rendered = renderLogModal(m, 80, totalH, 0);
      assert.equal(rendered.length, totalH);
      const plain = stripAnsi(rendered.join('\n'));
      const firstExpected = lines[m.scrollOffset];
      const lastExpected = lines[m.scrollOffset + logLayout.viewportH - 1];
      assert.ok(plain.includes(firstExpected), `${m.title} H=${totalH} missing first visible line ${firstExpected}`);
      assert.ok(plain.includes(lastExpected), `${m.title} H=${totalH} missing last visible line ${lastExpected}`);
    }
  }
});

test('#178-6: renderDiffModal uses canonical banner and showDoctorAction fields only', () => {
  const base = {
    title: 'Diff · sample',
    leftLabel: 'A',
    rightLabel: 'B',
    diffResult: {
      identical: false,
      truncated: false,
      stats: { added: 1, removed: 0, modified: 0, unchanged: 1 },
      ops: [
        { type: 'equal', leftLine: 1, rightLine: 1, text: 'same' },
        { type: 'add', rightLine: 2, text: 'added' },
      ],
      hunks: [],
    },
  };

  // Canonical fields render banner and [d] doctor
  const withCanonical = stripAnsi(
    renderDiffModal({ ...base, banner: 'Version mismatch: v2.0.0 vs v1.0.0', showDoctorAction: true }, 100, 20).join('\n')
  );
  assert.ok(withCanonical.includes('Version mismatch: v2.0.0 vs v1.0.0'));
  assert.match(withCanonical, /\bdoctor\b/);

  // Deprecated duplicate field names are no longer read
  const withLegacyOnly = stripAnsi(
    renderDiffModal(
      {
        ...base,
        versionMismatchDetail: 'Legacy detail',
        versionMismatchBanner: '⚠ Legacy banner',
        canOpenDoctor: true,
      },
      100,
      20
    ).join('\n')
  );
  assert.equal(withLegacyOnly.includes('Legacy detail'), false);
  assert.equal(withLegacyOnly.includes('Legacy banner'), false);
  assert.equal(/\bdoctor\b/.test(withLegacyOnly), false);
});
