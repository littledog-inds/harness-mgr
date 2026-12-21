// Doctor rule-quality CI test suite (#923):
// (a) Enforces fixTier vs planDoctorFixes consistency across platforms (win32, darwin, linux)
// (b) Enforces Tier 1 safe-auto safety invariants (no platform-skipped safe-auto, no git-tracked
//     file/symlink deletion, no unbacked live log deletion, no unconfirmed external package installers)
// (c) Verifies cross-OS true-positive and false-positive fixtures across Doctor rules
// (d) Enforces verifiedAt freshness reporting and CI / release-gate / upstream-drift wiring

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rmTemp } from '../helpers/rm-temp.js';

import { DOCTOR_KIND_META } from '../../src/doctor-kinds.js';
import {
  FIX_TIERS,
  FIX_TIER_BY_KIND,
  getItemFixTier,
  planDoctorFix,
  planDoctorFixes,
} from '../../src/doctor-fixers.js';
import { DOCTOR_RULE_GUIDANCE, DOCTOR_SUBRULE_GUIDANCE } from '../../src/doctor-guidance.js';
import {
  DEFAULT_RULE_FRESHNESS_MAX_AGE_DAYS,
  evaluateDoctorRuleFreshness,
  formatDoctorRuleFreshnessSummary,
} from '../../src/doctor/rule-quality.js';
import { fixableInstructionLink, isGitTrackedInstructionPath } from '../../src/doctor/dangling-links.js';
import { validateConfigSyntax } from '../../src/doctor/syntax.js';
import { collectWindowsMcpIssues } from '../../src/doctor/mcp.js';
import { collectHookHygieneIssues } from '../../src/doctor/hooks.js';
import { main as runUpstreamDriftMain } from '../../scripts/qa-upstream-drift.mjs';
import { runReleaseChecks } from '../../scripts/check-release.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PLATFORMS = /** @type {const} */ (['win32', 'darwin', 'linux']);

function makeTempDir(prefix = 'hm-rule-quality-923-') {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

// ── (a) Cross-OS fixTier vs planDoctorFixes consistency ──────────────────────
test('#923 (a): fixTier vs planDoctorFixes consistency across win32, darwin, and linux', async () => {
  const tmp = makeTempDir();
  try {
    // Prepare real fixture files for filesystem-backed planners
    const authFile = path.join(tmp, 'auth.json');
    fs.writeFileSync(authFile, '{"ok":true}\n', 'utf8');
    const crlfHook = path.join(tmp, 'hook.sh');
    fs.writeFileSync(crlfHook, '#!/usr/bin/env bash\r\necho hi\r\n', 'utf8');
    const oldArt = path.join(tmp, 'claude.old');
    fs.writeFileSync(oldArt, 'old-bin', 'utf8');
    const olderArt = path.join(tmp, 'claude.1.old');
    fs.writeFileSync(olderArt, 'older-bin', 'utf8');
    const past = new Date(Date.now() - 48 * 3600 * 1000);
    fs.utimesSync(olderArt, past, past);
    const cacheDir = path.join(tmp, 'ephemeral-cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    const cacheFile = path.join(cacheDir, 'blob.bin');
    fs.writeFileSync(cacheFile, Buffer.alloc(1024));
    fs.utimesSync(cacheFile, past, past);
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(binDir, { recursive: true });

    const mockPosixFs = {
      constants: { O_RDONLY: 0, O_NOFOLLOW: 0x20000, O_NONBLOCK: 0x800 },
      openSync: () => 99,
      fstatSync: () => ({ isFile: () => true, isSymbolicLink: () => false, mode: 0o100644, size: 12 }),
      fchmodSync: () => {},
      closeSync: () => {},
    };

    for (const platform of PLATFORMS) {
      // 1. auth-perms: safe-auto on darwin/linux, manual-guided on win32
      const authItem = { key: 'auth-perms:test', kind: 'auth-perms', severity: 'warn', title: 'Loose perms', path: authFile };
      const authTier = getItemFixTier(authItem, { platform });
      const authBundle = await planDoctorFixes({ items: [authItem] }, { platform, fsOps: mockPosixFs });
      if (platform === 'win32') {
        assert.equal(authTier, FIX_TIERS.MANUAL_GUIDED, 'auth-perms must be manual-guided on win32');
        assert.equal(authBundle.tier1.length, 0, 'auth-perms must not plan into tier1 on win32');
      } else {
        assert.equal(authTier, FIX_TIERS.SAFE_AUTO, `auth-perms must be safe-auto on ${platform}`);
        assert.equal(authBundle.tier1.length, 1, `auth-perms must plan into tier1 on ${platform}`);
      }

      // 2. path-hygiene: safe-auto on win32, manual-guided on darwin/linux
      const phItem = { key: 'path-hygiene:dead', kind: 'path-hygiene', severity: 'warn', title: 'Dead PATH', hygieneKind: 'dead', deadDirs: ['C:\\dead'] };
      const phTier = getItemFixTier(phItem, { platform });
      if (platform === 'win32') {
        assert.equal(phTier, FIX_TIERS.SAFE_AUTO, 'path-hygiene dead must be safe-auto on win32');
      } else {
        assert.equal(phTier, FIX_TIERS.MANUAL_GUIDED, `path-hygiene must be manual-guided on ${platform}`);
        const phBundle = await planDoctorFixes({ items: [phItem] }, { platform });
        assert.equal(phBundle.tier1.length, 0, `path-hygiene must not plan into tier1 on ${platform}`);
      }

      // 3. hook-crlf: safe-auto across all 3 platforms
      const crlfItem = { key: `hook-crlf:${crlfHook}`, kind: 'hook-crlf', severity: 'warn', title: 'CRLF hook', path: crlfHook };
      assert.equal(getItemFixTier(crlfItem, { platform }), FIX_TIERS.SAFE_AUTO);
      const crlfBundle = await planDoctorFixes({ items: [crlfItem] }, { platform, cwd: tmp, homeDir: tmp });
      assert.equal(crlfBundle.tier1.length, 1, `hook-crlf must plan into tier1 on ${platform}`);

      // 4. cache-bloat (ephemeral > threshold): safe-auto across all 3 platforms
      const cacheItem = {
        key: 'cache-bloat:opencode',
        kind: 'cache-bloat',
        severity: 'warn',
        title: 'OpenCode cache bloat',
        sizeBytes: 300 * 1024 * 1024,
        thresholdBytes: 100,
        cacheDirs: [cacheDir],
        pruneTarget: { canPrune: true, cacheDirs: [cacheDir], cacheBytes: 300 * 1024 * 1024, thresholdBytes: 100, harness: { id: 'opencode', name: 'OpenCode' } },
      };
      assert.equal(getItemFixTier(cacheItem, { platform }), FIX_TIERS.SAFE_AUTO);
      const cacheBundle = await planDoctorFixes({ items: [cacheItem] }, { platform, homeDir: tmp, minAgeMs: 0 });
      assert.equal(cacheBundle.tier1.length, 1, `ephemeral cache-bloat must plan into tier1 on ${platform}`);

      // 5. artifact (older .old removable with keepLatestOld=false): safe-auto across all 3 platforms
      const artItem = {
        key: `art:${olderArt}`,
        kind: 'artifact',
        severity: 'info',
        title: 'claude.1.old',
        path: olderArt,
        artifact: { name: 'claude.1.old', path: olderArt, type: 'old-binary', sizeBytes: 9 },
      };
      assert.equal(getItemFixTier(artItem, { platform }), FIX_TIERS.SAFE_AUTO);
      const artBundle = await planDoctorFixes({ items: [artItem] }, { platform, keepLatestOld: false });
      assert.equal(artBundle.tier1.length, 1, `removable artifact must plan into tier1 on ${platform}`);

      // 6. repair (built-in self-repair): safe-auto across all 3 platforms
      const builtInRepair = {
        key: 'repair:hermes',
        kind: 'repair',
        severity: 'error',
        title: 'Hermes needs repair',
        harness: { id: 'hermes', name: 'Hermes', repairAction: { label: 'hermes pm repair', cmd: 'hermes', args: ['pm', 'repair'] } },
      };
      assert.equal(getItemFixTier(builtInRepair, { platform }), FIX_TIERS.SAFE_AUTO);
      const repairBundle = await planDoctorFixes({ items: [builtInRepair] }, { platform });
      assert.equal(repairBundle.tier1.length, 1, `built-in repair must plan into tier1 on ${platform}`);
    }
  } finally {
    rmTemp(tmp);
  }
});

const GIT_OVERRIDE_KEYS = new Set([
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT', 'GIT_PREFIX',
]);

function cleanGitFixtureEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!GIT_OVERRIDE_KEYS.has(k.toUpperCase())) env[k] = v;
  }
  return env;
}

// ── (b) Tier 1 safe-auto safety invariants ───────────────────────────────────
test('#923 (b): Tier 1 safe-auto invariants forbid deleting git-tracked symlinks, live logs, retained backups, or running unconfirmed package installers', async () => {
  const tmp = makeTempDir();
  try {
    // Invariant 1: Every kind in DOCTOR_KIND_META has an explicit FIX_TIER_BY_KIND entry
    for (const kind of Object.keys(DOCTOR_KIND_META)) {
      assert.ok(Object.hasOwn(FIX_TIER_BY_KIND, kind), `FIX_TIER_BY_KIND missing "${kind}"`);
    }

    // Invariant 2: External package installer/uninstaller kinds are NEVER Tier 1 safe-auto
    const installerKinds = [
      'toolchain',
      'lsp-broken',
      'duplicate',
      'hm-shadowed',
      'npm-allow-scripts',
      'node-eol',
      'node-outdated',
      'project-harness-missing',
      'arch',
      'arch-mismatch',
    ];
    for (const kind of installerKinds) {
      assert.notEqual(FIX_TIER_BY_KIND[kind], FIX_TIERS.SAFE_AUTO, `installer/uninstaller kind "${kind}" must NEVER be safe-auto`);
    }

    // Even `repair` with an external package manager command must require confirmation (Tier 2), never safe-auto
    for (const pmCmd of ['npm', 'volta', 'brew', 'winget', 'apt-get', 'uv', 'cargo', 'pipx', 'curl']) {
      const pmRepair = {
        key: `repair:${pmCmd}`,
        kind: 'repair',
        severity: 'error',
        title: 'Needs reinstall',
        harness: { id: 'claude', name: 'Claude', repairAction: { label: `${pmCmd} install`, cmd: pmCmd, args: ['install'] } },
      };
      assert.equal(
        getItemFixTier(pmRepair),
        FIX_TIERS.CONFIRM_WITH_DIFF,
        `repair via external package manager "${pmCmd}" must be confirm-with-diff, never safe-auto`
      );
      const bundle = await planDoctorFixes({ items: [pmRepair] }, { safeOnly: true });
      assert.equal(bundle.tier1.length, 0, `--safe-only must skip external package manager repair (${pmCmd})`);
    }

    // Invariant 3: Live log directories and retention-managed dirs are NEVER Tier 1 safe-auto
    const logDir = path.join(tmp, '.codex', 'log');
    fs.mkdirSync(logDir, { recursive: true });
    const logItem = {
      key: 'cache-bloat:codex',
      kind: 'cache-bloat',
      severity: 'warn',
      title: 'Codex log dir',
      sizeBytes: 300 * 1024 * 1024,
      thresholdBytes: 100,
      cacheDirs: [logDir],
      pruneTarget: { canPrune: true, cacheDirs: [logDir], cacheBytes: 300 * 1024 * 1024, thresholdBytes: 100, harness: { id: 'codex', name: 'Codex' } },
    };
    assert.equal(getItemFixTier(logItem), FIX_TIERS.CONFIRM_WITH_DIFF, 'log dir must NEVER be Tier 1 safe-auto');
    assert.equal((await planDoctorFixes({ items: [logItem] }, { safeOnly: true, homeDir: tmp })).tier1.length, 0);

    const claudeDebug = path.join(tmp, '.claude', 'debug');
    fs.mkdirSync(claudeDebug, { recursive: true });
    const retentionItem = {
      ...logItem,
      key: 'cache-bloat:claude',
      cacheDirs: [claudeDebug],
      pruneTarget: { ...logItem.pruneTarget, cacheDirs: [claudeDebug] },
    };
    assert.equal(getItemFixTier(retentionItem), FIX_TIERS.MANUAL_GUIDED, 'retention-managed dir must NEVER be Tier 1 safe-auto');

    // Invariant 4: Retained .old rollback binary and .broken-* dir are NEVER Tier 1 safe-auto
    const retainedArt = {
      key: 'art:/tmp/claude.old',
      kind: 'artifact',
      artifactRetention: 'retained-latest-old',
      artifact: { name: 'claude.old', path: '/tmp/claude.old', type: 'old-binary' },
    };
    const brokenDirArt = {
      key: 'art:/tmp/claude.broken-1',
      kind: 'artifact',
      artifactRetention: 'broken-dir',
      artifact: { name: 'claude.broken-1', path: '/tmp/claude.broken-1', type: 'broken-dir', isDirectory: true },
    };
    assert.equal(getItemFixTier(retainedArt), FIX_TIERS.CONFIRM_WITH_DIFF);
    assert.equal(getItemFixTier(brokenDirArt), FIX_TIERS.MANUAL_GUIDED);

    // Invariant 5: Git-tracked dangling symlinks are NEVER Tier 1 safe-auto (tested in a real temp git repo)
    const repoDir = path.join(tmp, 'repo');
    fs.mkdirSync(repoDir, { recursive: true });
    const gitEnv = cleanGitFixtureEnv();
    const gitInit = spawnSync('git', ['init', '-q'], { cwd: repoDir, shell: false, env: gitEnv });
    if (gitInit.status === 0) {
      const danglingLink = path.join(repoDir, 'AGENTS.md');
      let symlinkCreated = false;
      try {
        fs.symlinkSync('missing-target.md', danglingLink);
        symlinkCreated = true;
      } catch {
        // Windows without Developer Mode may disallow symlink creation; skip only symlink assertion there.
      }
      if (symlinkCreated) {
        const addRes = spawnSync('git', ['add', '-f', 'AGENTS.md'], { cwd: repoDir, shell: false, env: gitEnv });
        assert.equal(addRes.status, 0, 'git add -f should stage symlink in temp repo');
        assert.equal(
          fixableInstructionLink(danglingLink, { cwd: repoDir, homeDir: tmp }),
          false,
          'git-tracked dangling symlink must not be marked fixableInstructionLink'
        );
        const trackedItem = {
          key: `instruction-hygiene:dangling-symlink:${danglingLink}`,
          kind: 'instruction-hygiene',
          severity: 'warn',
          title: 'Dangling AGENTS.md symlink',
          path: danglingLink,
          danglingInstructionLink: true,
        };
        assert.equal(getItemFixTier(trackedItem), FIX_TIERS.MANUAL_GUIDED, 'git-tracked dangling symlink must be manual-guided');
        const trackedPlan = await planDoctorFix(trackedItem, { cwd: repoDir, homeDir: tmp });
        assert.equal(trackedPlan.status, 'skipped');

        // Fail closed when git cannot check the index inside a repo (ENOENT / timeout / exit 128)
        assert.equal(
          isGitTrackedInstructionPath(danglingLink, repoDir, {
            spawnGit: () => /** @type {any} */ ({ error: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }), status: null, signal: null }),
          }),
          true,
          'inconclusive git check must fail closed (treat as tracked/manual-only)'
        );
        assert.equal(
          isGitTrackedInstructionPath(danglingLink, repoDir, {
            spawnGit: () => /** @type {any} */ ({ error: undefined, status: 128, signal: null }),
          }),
          true,
          'git error exit 128 must fail closed'
        );

        // TOCTOU guard: if an untracked dangling symlink is staged AFTER preview, applyDoctorFix must refuse removal
        const raceLink = path.join(repoDir, 'CLAUDE.md');
        fs.symlinkSync('missing-race-target.md', raceLink);
        const raceItem = {
          key: `instruction-hygiene:dangling-symlink:${raceLink}`,
          kind: 'instruction-hygiene',
          severity: 'warn',
          title: 'Dangling CLAUDE.md symlink',
          path: raceLink,
          danglingInstructionLink: true,
        };
        const racePlan = await planDoctorFix(raceItem, { cwd: repoDir, homeDir: tmp });
        assert.equal(racePlan.status, 'planned');
        assert.equal(spawnSync('git', ['add', '-f', 'CLAUDE.md'], { cwd: repoDir, shell: false, env: gitEnv }).status, 0);
        const { applyDoctorFix } = await import('../../src/doctor-fixers.js');
        const raceRes = await applyDoctorFix(racePlan, { cwd: repoDir, homeDir: tmp, skipActivityLog: true });
        assert.equal(raceRes.ok, false, 'applyDoctorFix must refuse deleting symlink staged after preview');
        assert.equal(fs.lstatSync(raceLink).isSymbolicLink(), true, 'staged symlink must remain on disk');

        // Directory name starting with two dots (`..work`) must still be checked against Git index
        const dotDotWork = path.join(repoDir, '..work');
        fs.mkdirSync(dotDotWork, { recursive: true });
        const dotDotLink = path.join(dotDotWork, 'AGENTS.md');
        fs.symlinkSync('missing-dotdot.md', dotDotLink);
        assert.equal(spawnSync('git', ['add', '-f', '..work/AGENTS.md'], { cwd: repoDir, shell: false, env: gitEnv }).status, 0);
        assert.equal(
          isGitTrackedInstructionPath(dotDotLink, dotDotWork),
          true,
          'tracked symlink inside ..work directory must be detected as git-tracked'
        );
      }
    }
  } finally {
    rmTemp(tmp);
  }
});

// ── (c) Cross-OS true-positive and false-positive rule fixtures ──────────────
test('#923 (c): cross-OS true-positive and false-positive Doctor rule fixtures across win32, darwin, linux', () => {
  const tmp = makeTempDir();
  try {
    // 1. Config syntax: true positive vs false positive across JSON, JSONC, TOML, YAML
    const badJson = path.join(tmp, 'bad.json');
    const goodJson = path.join(tmp, 'good.json');
    const badToml = path.join(tmp, 'bad.toml');
    const goodToml = path.join(tmp, 'good.toml');
    const badYaml = path.join(tmp, 'bad.yaml');
    const goodYaml = path.join(tmp, 'good.yaml');
    fs.writeFileSync(badJson, '{"a": 1,}\n', 'utf8');
    fs.writeFileSync(goodJson, '{"a": 1}\n', 'utf8');
    fs.writeFileSync(badToml, 'command = "C:\\Users\\demo\\bin\\tool.exe"\n', 'utf8');
    fs.writeFileSync(goodToml, 'command = "C:\\\\Users\\\\demo\\\\bin\\\\tool.exe"\n', 'utf8');
    fs.writeFileSync(badYaml, 'a: [unclosed\n', 'utf8');
    fs.writeFileSync(goodYaml, 'a: 1\n', 'utf8');

    for (const platform of PLATFORMS) {
      const syn = validateConfigSyntax({
        platform,
        files: [
          { filePath: badJson, format: 'json', harness: 'claude', scope: 'global' },
          { filePath: goodJson, format: 'json', harness: 'claude', scope: 'global' },
          { filePath: badToml, format: 'toml', harness: 'codex', scope: 'global' },
          { filePath: goodToml, format: 'toml', harness: 'codex', scope: 'global' },
          { filePath: badYaml, format: 'yaml', harness: 'hermes', scope: 'global' },
          { filePath: goodYaml, format: 'yaml', harness: 'hermes', scope: 'global' },
        ],
      });
      const byFile = new Map(syn.map((r) => [r.filePath, r]));
      assert.equal(byFile.get(badJson)?.valid, false, `bad JSON TP on ${platform}`);
      assert.equal(byFile.get(goodJson)?.valid, true, `good JSON FP on ${platform}`);
      assert.equal(byFile.get(badToml)?.valid, false, `bad TOML backslash TP on ${platform}`);
      assert.equal(byFile.get(goodToml)?.valid, true, `good TOML FP on ${platform}`);
      assert.equal(byFile.get(badYaml)?.valid, false, `bad YAML TP on ${platform}`);
      assert.equal(byFile.get(goodYaml)?.valid, true, `good YAML FP on ${platform}`);
    }

    // 2. mcp-windows (#906): true positive on win32 batch npx, false positive on native uvx.exe and on darwin/linux
    const mcpFixture = {
      mcpServers: [
        {
          name: 'ctx',
          harnessId: 'claude',
          source: 'Claude Code',
          transport: 'stdio',
          command: 'npx',
          args: ['-y', '@upstash/context7-mcp'],
          configPath: goodJson,
          enabled: true,
        },
        {
          name: 'native-uvx',
          harnessId: 'claude',
          source: 'Claude Code',
          transport: 'stdio',
          command: 'uvx',
          args: ['mcp-server-fetch'],
          configPath: goodJson,
          enabled: true,
        },
      ],
    };
    const fakeWinBin = path.join(tmp, 'win-bin');
    fs.mkdirSync(fakeWinBin, { recursive: true });
    fs.writeFileSync(path.join(fakeWinBin, 'uvx.exe'), 'MZ', 'utf8');
    fs.writeFileSync(path.join(fakeWinBin, 'npx.cmd'), '@echo off\r\n', 'utf8');
    const winRes = collectWindowsMcpIssues(mcpFixture, {
      platform: 'win32',
      pathEnv: fakeWinBin,
    });
    assert.equal(winRes.items.some((i) => i.mcp?.name === 'ctx' && i.kind === 'mcp-windows'), true, 'win32 bare npx TP');
    assert.equal(winRes.items.some((i) => i.mcp?.name === 'native-uvx'), false, 'win32 native uvx.exe FP');
    for (const posix of ['darwin', 'linux']) {
      const posixRes = collectWindowsMcpIssues(mcpFixture, { platform: posix });
      assert.equal(posixRes.items.filter((i) => i.kind === 'mcp-windows').length, 0, `${posix} mcp-windows FP`);
    }

    // 3. hook-hygiene (#921): slow network runner without timeout = TP warn; normal fast hook without timeout = FP (not warn)
    const hookEco = {
      hooks: [
        {
          id: 'slow-npx-hook',
          harnessId: 'claude',
          scope: 'global',
          event: 'PreToolUse',
          command: 'npx -y slow-linter',
          path: goodJson,
          editRef: { entryIndex: 0, hookIndex: 0, signature: 'sig-slow' },
        },
        {
          id: 'fast-echo-hook',
          harnessId: 'claude',
          scope: 'global',
          event: 'PreToolUse',
          command: 'echo ok',
          path: goodJson,
          editRef: { entryIndex: 1, hookIndex: 0, signature: 'sig-fast' },
        },
      ],
    };
    for (const platform of PLATFORMS) {
      const hookRes = collectHookHygieneIssues(hookEco, { platform, homeDir: tmp, cwd: tmp });
      const slowWarn = hookRes.items.filter((i) => i.kind === 'hook-hygiene' && i.severity === 'warn' && i.hook?.id === 'slow-npx-hook');
      assert.ok(slowWarn.length >= 1, `slow hook TP on ${platform}`);
      const fastWarn = hookRes.items.filter((i) => i.kind === 'hook-hygiene' && i.severity === 'warn' && i.hook?.id === 'fast-echo-hook');
      assert.equal(fastWarn.length, 0, `fast normal hook FP on ${platform}`);
    }
  } finally {
    rmTemp(tmp);
  }
});

// ── (d) verifiedAt freshness reporting, upstream-drift, release-gate & docs ──
test('#923 (d): verifiedAt freshness reporting passes on current catalog, flags stale dates, wires into upstream-drift & release-gate, and is documented', async () => {
  // 1. Every registered Doctor rule + sub-rule has valid, fresh verifiedAt right now
  const nowReport = evaluateDoctorRuleFreshness({ maxAgeDays: DEFAULT_RULE_FRESHNESS_MAX_AGE_DAYS });
  assert.equal(nowReport.totalRules, Object.keys(DOCTOR_RULE_GUIDANCE).length + Object.keys(DOCTOR_SUBRULE_GUIDANCE).length);
  assert.equal(nowReport.invalidCount, 0, `Invalid verifiedAt dates: ${JSON.stringify(nowReport.invalidRules)}`);
  assert.equal(nowReport.staleCount, 0, `Stale Doctor rules: ${JSON.stringify(nowReport.staleRules.slice(0, 5))}`);
  assert.equal(nowReport.ok, true);
  assert.match(formatDoctorRuleFreshnessSummary(nowReport), /^doctor-rules: OK/);

  // 2. Synthetic future date detects stale rules cleanly
  const futureReport = evaluateDoctorRuleFreshness({ now: '2028-01-01', maxAgeDays: 180 });
  assert.equal(futureReport.ok, false);
  assert.equal(futureReport.staleCount, futureReport.totalRules);
  assert.match(formatDoctorRuleFreshnessSummary(futureReport), /^doctor-rules: WARN/);

  // 3. Invalid date fails hard
  const invalidReport = evaluateDoctorRuleFreshness({
    ruleGuidance: { broken: { basis: 'spec', source: 'x', verifiedAt: 'not-a-date' } },
    subruleGuidance: {},
  });
  assert.equal(invalidReport.ok, false);
  assert.equal(invalidReport.invalidCount, 1);
  assert.match(formatDoctorRuleFreshnessSummary(invalidReport), /^doctor-rules: FAIL/);

  // 4. Wired into scripts/qa-upstream-drift.mjs (#724)
  const driftOut = [];
  const driftCode = await runUpstreamDriftMain(['--json', '--no-node-dist', '--delay-ms', '0'], {
    registry: { apps: [], utilities: [], mcps: [], skills: [], lsps: [], harnesses: [] },
    harnesses: [],
    fetchImpl: async () => new Response('{}', { status: 200 }),
    out: (s) => driftOut.push(s),
    err: () => {},
    now: '2028-01-01',
    maxRuleAgeDays: 180,
  });
  assert.equal(driftCode, 1, 'upstream-drift must exit 1 when stale Doctor rules exist');
  const driftPayload = JSON.parse(driftOut.join('\n'));
  assert.ok(driftPayload.doctorRuleFreshness, 'upstream-drift JSON must include doctorRuleFreshness');
  assert.ok(driftPayload.findings.some((f) => f.kind === 'doctor-rule-stale'), 'upstream-drift must emit doctor-rule-stale findings');

  // 5. Wired into scripts/check-release.mjs (release gate)
  const relRes = runReleaseChecks({
    checkPack: false,
    checkLinks: false,
    checkConfigParity: false,
    checkTrustIndex: false,
    checkScreenshots: false,
    checkNarrativeDocs: false,
    checkDoctorRuleFreshness: true,
    now: '2028-01-01',
    maxRuleAgeDays: 180,
  });
  assert.ok(relRes.summary.some((s) => s.startsWith('doctor-rules: WARN')));
  assert.ok(relRes.warnings.some((w) => /verifiedAt review cadence/i.test(w)));

  // 6. Recurring rule-review cadence is documented in docs/ci.md and CONTRIBUTING.md
  const ciDoc = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'ci.md'), 'utf8');
  const contribDoc = fs.readFileSync(path.join(REPO_ROOT, 'CONTRIBUTING.md'), 'utf8');
  assert.match(ciDoc, /Doctor rule-quality/i);
  assert.match(ciDoc, /verifiedAt/i);
  assert.match(ciDoc, /180/);
  assert.match(contribDoc, /verifiedAt/i);
  assert.match(contribDoc, /--audit-fixes/);
});
