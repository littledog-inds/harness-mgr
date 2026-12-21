import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { rmTemp } from '../helpers/rm-temp.js';
import http from 'node:http';
import {
  MAX_CLAUDE_JSON_READ_BYTES,
  collectLiveMcpTargets,
  expandExplicitEnvRefs,
  filterMcpTools,
  isNonWorkspaceCwd,
  probeHttpMcpServer,
  probeMcpServersLive,
  probeStdioMcpServer,
  probeTier1AuthHealth,
} from '../../src/live-probes.js';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getHarnessById } from '../../src/catalog.js';
import { buildRemoveAction, classifyInstall, resolveUpdateAction } from '../../src/scanner.js';
import { auditRulesBudget } from '../../src/ecosystem/rules.js';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  DOCTOR_KIND_META,
  KIND_RANK,
  getDoctorKindRank,
  getDoctorKindCategory,
  checkCacheAndLocks,
  buildDoctorReport,
} from '../../src/doctor.js';
import { computeInMemoryDoctorDiagnostics, mergeDoctorDiagnostics } from '../../src/doctor-worker.js';
import {
  attachDiskFootprints,
  attachDiskFootprintsAsync,
  formatDiskFootprint,
  hasPrunableHarnessCache,
} from '../../src/sessions.js';
import { filterDoctorItemsByCategory, getDoctorDisplayItems, buildDoctorInspectorPanel } from '../../src/tui/doctor.js';
import { doesDoctorPlanDeleteFiles, createTuiActions } from '../../src/tui/actions.js';
import { createActionMenuController } from '../../src/tui/action-menu.js';
import { buildInspectorPanel } from '../../src/tui/render-panels.js';
import { createInitialTuiState } from '../../src/tui/state.js';
import { runTui } from '../../src/tui.js';
import { DEFAULT_CONFIG } from '../../src/config.js';
import { stripAnsi, setIconMode, getIconMode } from '../../src/ansi.js';

describe('v291-doctor-fixers-339-342', () => {
const IS_WIN = process.platform === 'win32';

function makeTempDir(prefix = 'hm-v291-fixers-') {
  const raw = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return fs.realpathSync.native(raw);
}

// ── #339: Gemini ~/.gemini/tmp durable files are never pruned ──
test('#339: state-bloat prune of ~/.gemini/tmp preserves checkpoint-*.json, logs.json, shell_history, chats/, and checkpoints/', async () => {
  const { planDoctorFix, applyDoctorFix } = await import('../../src/doctor-fixers.js');
  const tmp = makeTempDir('hm-339-');
  try {
    const gemTmp = path.join(tmp, '.gemini', 'tmp');
    const projDir = path.join(gemTmp, 'abc123projecthash');
    const chatsDir = path.join(projDir, 'chats');
    const checkpointsDir = path.join(projDir, 'checkpoints');
    const scratchDir = path.join(projDir, 'scratch');
    fs.mkdirSync(chatsDir, { recursive: true });
    fs.mkdirSync(checkpointsDir, { recursive: true });
    fs.mkdirSync(scratchDir, { recursive: true });

    const nowMs = Date.now();
    const oldSec = Math.floor((nowMs - 45 * 86400 * 1000) / 1000);
    const writeAged = (filePath, content) => {
      fs.writeFileSync(filePath, content, 'utf8');
      fs.utimesSync(filePath, oldSec, oldSec);
      return filePath;
    };

    const durableFiles = [
      writeAged(path.join(projDir, 'checkpoint-release.json'), '{"tag":"release"}'),
      writeAged(path.join(projDir, 'checkpoint-save-1.json'), '{"tag":"save-1"}'),
      writeAged(path.join(projDir, 'logs.json'), '[{"msg":"prompt"}]'),
      writeAged(path.join(projDir, 'shell_history'), 'ls -la\ngit status\n'),
      writeAged(path.join(chatsDir, 'session-2026.json'), '{"messages":[]}'),
      writeAged(path.join(checkpointsDir, 'snapshot-1.json'), '{"state":1}'),
    ];
    const tempFiles = [
      writeAged(path.join(scratchDir, 'stale-output.tmp'), 'temporary tool output'),
      writeAged(path.join(projDir, 'tool-dump-99.txt'), 'ephemeral dump'),
    ];

    const item = {
      key: 'state-bloat:gemini:tmp',
      kind: 'state-bloat',
      severity: 'warn',
      harness: 'gemini',
      path: gemTmp,
      stateBloat: { id: 'tmp', harnessId: 'gemini', path: gemTmp },
    };

    const plan = await planDoctorFix(item, { homeDir: tmp, configDir: tmp, retentionDays: 30, minKeep: 0, nowMs });
    assert.equal(plan.ok, true);
    assert.equal(plan.status, 'planned');
    assert.equal(plan.pruneCount, tempFiles.length);
    for (const df of durableFiles) {
      assert.equal(
        plan.toPrune.some((f) => path.resolve(f.path) === path.resolve(df)),
        false,
        `Durable Gemini file must never be scheduled for pruning: ${df}`
      );
    }
    for (const tf of tempFiles) {
      assert.equal(
        plan.toPrune.some((f) => path.resolve(f.path) === path.resolve(tf)),
        true,
        `Expected aged temp artifact to be scheduled for pruning: ${tf}`
      );
    }

    const applied = await applyDoctorFix(plan, { homeDir: tmp, configDir: tmp });
    assert.equal(applied.ok, true, applied.error || '');
    assert.equal(applied.status, 'applied');
    assert.equal(applied.prunedCount, tempFiles.length);
    for (const df of durableFiles) {
      assert.equal(fs.existsSync(df), true, `Durable Gemini file must remain on disk: ${df}`);
    }
    for (const tf of tempFiles) {
      assert.equal(fs.existsSync(tf), false, `Aged temp artifact should be pruned: ${tf}`);
    }
  } finally {
    rmTemp(tmp);
  }
});

// ── #340: PATH hygiene preserves entries on offline or unmounted drives ──
test('#340: computeCleanedUserPath and path-hygiene fixer keep entries when drive root is missing', async () => {
  const { computeCleanedUserPath, planDoctorFix, applyDoctorFix } = await import('../../src/doctor-fixers.js');
  const tmp = makeTempDir('hm-340-');
  try {
    const enoent = (p) => Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
    const eacces = (p) => Object.assign(new Error(`EACCES: ${p}`), { code: 'EACCES' });

    const existingDirs = new Set(['c:\\', 'c:\\tools\\bin']);
    const injectedFs = {
      statSync: (p) => {
        const key = String(p).toLowerCase();
        if (existingDirs.has(key) || existingDirs.has(key.replace(/[\\/]+$/, ''))) {
          return { isDirectory: () => true };
        }
        if (key === 'y:\\') throw eacces(p);
        throw enoent(p);
      },
    };

    const rawPath = 'C:\\Tools\\bin;C:\\Tools\\missing;Z:\\tools\\bin;E:\\;Y:\\offline-share\\bin';
    const cleaned = computeCleanedUserPath(rawPath, {
      platform: 'win32',
      fsOps: injectedFs,
    });

    assert.equal(cleaned.changed, true);
    assert.deepEqual(cleaned.removedDead, ['C:\\Tools\\missing']);
    assert.deepEqual(cleaned.keptEntries, ['C:\\Tools\\bin', 'Z:\\tools\\bin', 'E:\\', 'Y:\\offline-share\\bin']);
    assert.deepEqual(cleaned.keptIndeterminate, ['Z:\\tools\\bin', 'E:\\', 'Y:\\offline-share\\bin']);

    // Verify full plan + apply path forwards injected fsOps and preserves offline drive entries
    let written = null;
    const adapter = {
      readUserPath: async () => ({ value: rawPath, kind: 'ExpandString' }),
      writeUserPath: async (value, kind) => {
        written = { value, kind };
        return { ok: true };
      },
    };
    const item = { key: 'path-hygiene:dead', kind: 'path-hygiene', hygieneKind: 'dead', dirs: ['C:\\Tools\\missing'] };
    const plan = await planDoctorFix(item, {
      platform: 'win32',
      fsOps: injectedFs,
      winUserPathAdapter: adapter,
      configDir: tmp,
    });
    assert.equal(plan.ok, true);
    assert.equal(plan.status, 'planned');
    assert.deepEqual(plan.removedDead, ['C:\\Tools\\missing']);
    assert.ok(plan.keptEntries.includes('Z:\\tools\\bin'));

    const applied = await applyDoctorFix(plan, {
      platform: 'win32',
      fsOps: injectedFs,
      winUserPathAdapter: adapter,
      configDir: tmp,
    });
    assert.equal(applied.ok, true, applied.error || '');
    assert.equal(applied.status, 'applied');
    assert.equal(written?.value, 'C:\\Tools\\bin;Z:\\tools\\bin;E:\\;Y:\\offline-share\\bin');
  } finally {
    rmTemp(tmp);
  }
});

// ── #341.1: State-bloat content backup stays within store budget and records remainder manifest-only ──
test('#341.1: state-bloat prunes large directories exceeding backup store cap with budgeted snapshot + manifest-only remainder', async () => {
  const { planDoctorFix, applyDoctorFix } = await import('../../src/doctor-fixers.js');
  const { createPreMutationBackup } = await import('../../src/backup.js');
  const tmp = makeTempDir('hm-341-cap-');
  try {
    const isoHome = path.join(tmp, 'home');
    const cfgDir = path.join(tmp, 'cfg');
    const fhDir = path.join(isoHome, '.claude', 'file-history');
    fs.mkdirSync(fhDir, { recursive: true });
    fs.mkdirSync(cfgDir, { recursive: true });

    const nowMs = Date.now();
    const oldSec = Math.floor((nowMs - 45 * 86400 * 1000) / 1000);
    const createdFiles = [];
    // 10 incompressible base64 text files (~4 KiB each => ~32 KiB compressed > 10 KiB cap)
    for (let i = 0; i < 10; i++) {
      const fp = path.join(fhDir, `aged-${String(i).padStart(2, '0')}.txt`);
      const payload = crypto.randomBytes(3072).toString('base64');
      fs.writeFileSync(fp, payload, 'utf8');
      fs.utimesSync(fp, oldSec - i * 60, oldSec - i * 60);
      createdFiles.push(fp);
    }

    const tinyStoreCap = 10 * 1024; // 10 KiB compressed cap
    // Confirm a strict unbudgeted backup hits ESTORECAP on this fixture
    const rawBackup = createPreMutationBackup('test-cap-check', createdFiles, {
      homeDir: isoHome,
      configDir: cfgDir,
      maxStoreBytes: tinyStoreCap,
    });
    assert.equal(rawBackup.ok, false);
    assert.equal(rawBackup.code, 'ESTORECAP');

    const item = {
      key: 'state-bloat:claude:file-history',
      kind: 'state-bloat',
      severity: 'warn',
      harness: 'claude',
      path: fhDir,
      stateBloat: { id: 'file-history', harnessId: 'claude', path: fhDir },
    };

    const plan = await planDoctorFix(item, {
      homeDir: isoHome,
      configDir: cfgDir,
      retentionDays: 30,
      minKeep: 0,
      nowMs,
    });
    assert.equal(plan.ok, true);
    assert.equal(plan.status, 'planned');
    assert.equal(plan.pruneCount, 10);

    const applied = await applyDoctorFix(plan, {
      homeDir: isoHome,
      configDir: cfgDir,
      maxStoreBytes: tinyStoreCap,
    });
    assert.equal(applied.ok, true, applied.error || '');
    assert.equal(applied.status, 'applied');
    assert.equal(applied.prunedCount, 10);
    assert.ok(applied.backupId, 'should create a budgeted CAS snapshot for files fitting inside store cap');
    assert.ok(applied.backupCoverage.backedUpCount > 0, 'at least one file should be backed up');
    assert.ok(applied.backupCoverage.manifestOnlyCount > 0, 'overflow files should be recorded manifest-only');
    assert.equal(
      applied.backupCoverage.backedUpCount + applied.backupCoverage.manifestOnlyCount,
      10
    );

    const manifest = JSON.parse(fs.readFileSync(applied.manifestPath, 'utf8'));
    assert.equal(manifest.entries.length, 10);
    assert.ok(manifest.entries.some((e) => e.backupCoverage === 'snapshot'));
    assert.ok(manifest.entries.some((e) => e.backupCoverage === 'manifest-only' && e.skipReason === 'store-cap'));
    for (const fp of createdFiles) {
      assert.equal(fs.existsSync(fp), false, `expected aged file to be pruned: ${fp}`);
    }
  } finally {
    rmTemp(tmp);
  }
});

// ── #341.2: Binary files pre-classified with backup's own rules, recorded manifest-only, never abort fix ──
test('#341.2: skill-duplicate with binary icon/font and state-bloat with binary snapshots succeed and record manifest', async () => {
  const { planDoctorFix, applyDoctorFix } = await import('../../src/doctor-fixers.js');
  const tmp = makeTempDir('hm-341-bin-');
  try {
    const isoHome = path.join(tmp, 'home');
    const cfgDir = path.join(tmp, 'cfg');
    fs.mkdirSync(cfgDir, { recursive: true });

    // A. Skill with icon.png (binary ext) and font.woff2 (NUL bytes, unlisted ext)
    const agentsSkill = path.join(isoHome, '.agents', 'skills', 'icon-skill');
    const claudeSkill = path.join(isoHome, '.claude', 'skills', 'icon-skill');
    for (const dir of [agentsSkill, claudeSkill]) {
      fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'SKILL.md'), '# Icon Skill\nIdentical instructions\n', 'utf8');
      fs.writeFileSync(
        path.join(dir, 'assets', 'icon.png'),
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
      );
      fs.writeFileSync(
        path.join(dir, 'assets', 'font.woff2'),
        Buffer.from([0x77, 0x4f, 0x46, 0x32, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10])
      );
    }

    const skillItem = {
      key: 'skill-dup:icon-skill',
      kind: 'skill-duplicate',
      severity: 'warn',
      path: path.join(agentsSkill, 'SKILL.md'),
      skill: {
        name: 'icon-skill',
        paths: [path.join(agentsSkill, 'SKILL.md'), path.join(claudeSkill, 'SKILL.md')],
      },
    };
    const skillPlan = await planDoctorFix(skillItem, { homeDir: isoHome, configDir: cfgDir });
    assert.equal(skillPlan.ok, true);
    assert.equal(skillPlan.status, 'planned');

    // Real pre-mutation backup store (no mock!)
    const skillApplied = await applyDoctorFix(skillPlan, { homeDir: isoHome, configDir: cfgDir });
    assert.equal(skillApplied.ok, true, skillApplied.error || '');
    assert.equal(skillApplied.status, 'applied');
    assert.ok(skillApplied.backupId, 'text SKILL.md should be captured in CAS backup snapshot');
    assert.ok(skillApplied.manifestPath && fs.existsSync(skillApplied.manifestPath), 'binary files must be recorded in manifest');
    const skillManifest = JSON.parse(fs.readFileSync(skillApplied.manifestPath, 'utf8'));
    const manifestRelPaths = skillManifest.manifestOnlyFiles.map((f) => f.relPath).sort();
    assert.deepEqual(manifestRelPaths, ['assets/font.woff2', 'assets/icon.png']);
    assert.ok(skillManifest.manifestOnlyFiles.every((f) => f.reason === 'binary'));
    assert.equal(fs.lstatSync(claudeSkill).isSymbolicLink(), true);

    // B. State-bloat with aged text + binary PNG + binary NUL-byte .dat file
    const fhDir = path.join(isoHome, '.claude', 'file-history');
    fs.mkdirSync(fhDir, { recursive: true });
    const nowMs = Date.now();
    const oldSec = Math.floor((nowMs - 45 * 86400 * 1000) / 1000);
    const textSnap = path.join(fhDir, 'snap-text.json');
    const pngSnap = path.join(fhDir, 'snap-img.png');
    const nulSnap = path.join(fhDir, 'snap-raw.dat');
    fs.writeFileSync(textSnap, '{"ok":true}\n', 'utf8');
    fs.writeFileSync(pngSnap, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    fs.writeFileSync(nulSnap, Buffer.from([0x41, 0x42, 0x00, 0x43, 0x44]));
    for (const f of [textSnap, pngSnap, nulSnap]) fs.utimesSync(f, oldSec, oldSec);

    const stateItem = {
      key: 'state-bloat:claude:file-history',
      kind: 'state-bloat',
      harness: 'claude',
      path: fhDir,
      stateBloat: { id: 'file-history', harnessId: 'claude', path: fhDir },
    };
    const statePlan = await planDoctorFix(stateItem, {
      homeDir: isoHome,
      configDir: cfgDir,
      retentionDays: 30,
      minKeep: 0,
      nowMs,
    });
    assert.equal(statePlan.ok, true);
    assert.equal(statePlan.status, 'planned');
    assert.deepEqual(statePlan.backupCoverage, { backedUpCount: 1, manifestOnlyCount: 2 });

    const stateApplied = await applyDoctorFix(statePlan, { homeDir: isoHome, configDir: cfgDir });
    assert.equal(stateApplied.ok, true, stateApplied.error || '');
    assert.equal(stateApplied.status, 'applied');
    assert.equal(stateApplied.prunedCount, 3);
    assert.ok(stateApplied.backupId);
    const stateManifest = JSON.parse(fs.readFileSync(stateApplied.manifestPath, 'utf8'));
    const byRel = new Map(stateManifest.entries.map((e) => [e.relPath, e]));
    assert.equal(byRel.get('snap-text.json')?.backupCoverage, 'snapshot');
    assert.equal(byRel.get('snap-img.png')?.backupCoverage, 'manifest-only');
    assert.equal(byRel.get('snap-img.png')?.skipReason, 'binary');
    assert.equal(byRel.get('snap-raw.dat')?.backupCoverage, 'manifest-only');
    assert.equal(byRel.get('snap-raw.dat')?.skipReason, 'binary');
  } finally {
    rmTemp(tmp);
  }
});

// ── #341.3: Workspace targets outside homeDir pass validated workspace anchor as extraAllowedRoots ──
test('#341.3: workspace hook-crlf and project mcp-windows outside homeDir succeed with real pre-mutation backup', async () => {
  const { planDoctorFix, applyDoctorFix } = await import('../../src/doctor-fixers.js');
  const tmp = makeTempDir('hm-341-ws-');
  try {
    const isoHome = path.join(tmp, 'isolated-home');
    const cfgDir = path.join(isoHome, '.config', 'harness-mgr');
    const externalWorkspace = path.join(tmp, 'external-repo');
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.mkdirSync(path.join(externalWorkspace, '.claude', 'hooks'), { recursive: true });

    // A. Workspace hook-crlf outside isoHome
    const hookFile = path.join(externalWorkspace, '.claude', 'hooks', 'check.sh');
    fs.writeFileSync(hookFile, '#!/usr/bin/env bash\r\necho ok\r\n', 'utf8');
    const hookItem = {
      key: `hook-crlf:claude:PreToolUse:${hookFile}`,
      kind: 'hook-crlf',
      path: hookFile,
      hook: { scope: 'Workspace' },
    };
    const hookPlan = await planDoctorFix(hookItem, { cwd: externalWorkspace, homeDir: isoHome, configDir: cfgDir });
    assert.equal(hookPlan.ok, true);
    assert.equal(hookPlan.status, 'planned');
    const hookApplied = await applyDoctorFix(hookPlan, { cwd: externalWorkspace, homeDir: isoHome, configDir: cfgDir });
    assert.equal(hookApplied.ok, true, hookApplied.error || '');
    assert.equal(hookApplied.status, 'applied');
    assert.ok(hookApplied.backupId);
    assert.equal(fs.readFileSync(hookFile, 'utf8'), '#!/usr/bin/env bash\necho ok\n');

    // B. Project MCP config outside isoHome
    const mcpFile = path.join(externalWorkspace, '.mcp.json');
    fs.writeFileSync(
      mcpFile,
      JSON.stringify({ mcpServers: { demo: { command: 'npx', args: ['-y', '@example/mcp'] } } }, null, 2) + '\n',
      'utf8'
    );
    const mcpItem = {
      key: 'mcp-win-runner:claude:demo',
      kind: 'mcp-windows',
      path: mcpFile,
      scope: 'project',
      winMcpIssue: 'bare-runner',
      runner: 'npx',
      mcp: { name: 'demo', source: 'Project (.mcp.json)', configPath: mcpFile },
    };
    const mcpPlan = await planDoctorFix(mcpItem, { cwd: externalWorkspace, homeDir: isoHome, configDir: cfgDir });
    assert.equal(mcpPlan.ok, true);
    assert.equal(mcpPlan.status, 'planned');
    const mcpApplied = await applyDoctorFix(mcpPlan, { cwd: externalWorkspace, homeDir: isoHome, configDir: cfgDir });
    assert.equal(mcpApplied.ok, true, mcpApplied.error || '');
    assert.equal(mcpApplied.status, 'applied');
    assert.ok(mcpApplied.backupId);
    const parsedMcp = JSON.parse(fs.readFileSync(mcpFile, 'utf8'));
    assert.equal(parsedMcp.mcpServers.demo.command, 'cmd');
    assert.deepEqual(parsedMcp.mcpServers.demo.args, ['/c', 'npx', '-y', '@example/mcp']);
  } finally {
    rmTemp(tmp);
  }
});

// ── #341.4: Untrusted project skill copy is skipped into skippedReasons while trusted copies dedupe ──
test('#341.4: skill-duplicate skips untrusted project copies in skippedReasons and still dedupes trusted global copies', async () => {
  const { planDoctorFix } = await import('../../src/doctor-fixers.js');
  const tmp = makeTempDir('hm-341-skill-');
  try {
    const isoHome = path.join(tmp, 'home');
    const projectRepo = path.join(tmp, 'project-repo');
    const agentsSkill = path.join(isoHome, '.agents', 'skills', 'tri-skill');
    const claudeSkill = path.join(isoHome, '.claude', 'skills', 'tri-skill');
    const projectSkill = path.join(projectRepo, '.claude', 'skills', 'tri-skill');
    for (const d of [agentsSkill, claudeSkill, projectSkill]) {
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, 'SKILL.md'), '# Tri Skill\nIdentical\n', 'utf8');
    }

    // 2 trusted copies + 1 project copy -> plans dedupe of trusted copy, records project copy in skippedReasons
    const plan3 = await planDoctorFix(
      {
        key: 'skill-dup:tri-skill',
        kind: 'skill-duplicate',
        path: path.join(agentsSkill, 'SKILL.md'),
        skill: {
          name: 'tri-skill',
          paths: [
            path.join(agentsSkill, 'SKILL.md'),
            path.join(claudeSkill, 'SKILL.md'),
            path.join(projectSkill, 'SKILL.md'),
          ],
        },
      },
      { homeDir: isoHome }
    );
    assert.equal(plan3.ok, true);
    assert.equal(plan3.status, 'planned');
    assert.equal(plan3.canonicalDir, agentsSkill);
    assert.deepEqual(plan3.duplicateDirs, [claudeSkill]);
    assert.ok(Array.isArray(plan3.skippedReasons) && plan3.skippedReasons.length === 1);
    assert.match(plan3.skippedReasons[0], /outside known skill roots/i);

    // 1 trusted copy + 1 project copy -> cleanly skipped (NOT failed), records project copy in skippedReasons
    const plan2 = await planDoctorFix(
      {
        key: 'skill-dup:tri-skill',
        kind: 'skill-duplicate',
        path: path.join(agentsSkill, 'SKILL.md'),
        skill: {
          name: 'tri-skill',
          paths: [path.join(agentsSkill, 'SKILL.md'), path.join(projectSkill, 'SKILL.md')],
        },
      },
      { homeDir: isoHome }
    );
    assert.equal(plan2.ok, true);
    assert.equal(plan2.status, 'skipped');
    assert.ok(Array.isArray(plan2.skippedReasons) && plan2.skippedReasons.length === 1);
    assert.match(plan2.skippedReasons[0], /outside known skill roots/i);
  } finally {
    rmTemp(tmp);
  }
});

// ── #342.1: Cache-bloat estimates count only prunable dirs and refuse safe-auto if warning won't clear ──
test('#342.1: cache-bloat counts only prunable directories and downgrades to manual-guided when prunable set cannot clear warning', async () => {
  const { getItemFixTier, isItemAutoFixable, planDoctorFix } = await import('../../src/doctor-fixers.js');
  const tmp = makeTempDir('hm-342-cache-');
  try {
    const debugDir = path.join(tmp, '.claude', 'debug');
    const statsigDir = path.join(tmp, '.claude', 'statsig');
    fs.mkdirSync(debugDir, { recursive: true });
    fs.mkdirSync(statsigDir, { recursive: true });

    // Case A: debug (4096 B, retention-managed) > threshold (1024 B), statsig (256 B, prunable) -> cannot clear warning!
    const staleSec = Math.floor((Date.now() - 48 * 60 * 60 * 1000) / 1000);
    fs.writeFileSync(path.join(debugDir, 'session.log'), 'd'.repeat(4096), 'utf8');
    fs.writeFileSync(path.join(statsigDir, 'cache.json'), 's'.repeat(256), 'utf8');
    fs.utimesSync(path.join(statsigDir, 'cache.json'), staleSec, staleSec);

    const cannotClearItem = {
      key: 'cache-bloat:claude',
      kind: 'cache-bloat',
      sizeBytes: 4096 + 256,
      thresholdBytes: 1024,
      cacheDirs: [debugDir, statsigDir],
      harness: { id: 'claude', name: 'Claude Code', cacheDirs: [debugDir, statsigDir], cacheBytes: 4096 + 256 },
      pruneTarget: { canPrune: true, cacheDirs: [debugDir, statsigDir], thresholdBytes: 1024 },
    };

    assert.equal(getItemFixTier(cannotClearItem), 'manual-guided', 'item that cannot clear warning must NOT be safe-auto');
    assert.equal(isItemAutoFixable(cannotClearItem), false);

    const cannotClearPlan = await planDoctorFix(cannotClearItem, { homeDir: tmp });
    assert.equal(cannotClearPlan.fixTier, 'manual-guided');
    assert.equal(cannotClearPlan.status, 'skipped');
    assert.equal(cannotClearPlan.estimatedBytes, 256, 'estimatedBytes must count ONLY prunable statsig dir');
    assert.doesNotMatch(
      cannotClearPlan.reason || '',
      /hm doctor --fix state-bloat/i,
      'must not suggest --fix state-bloat when retention-managed dir is below 500 MB threshold'
    );

    // Case B: debug (256 B) <= threshold (1024 B), statsig (4096 B) -> pruning statsig WILL clear warning!
    fs.writeFileSync(path.join(debugDir, 'session.log'), 'd'.repeat(256), 'utf8');
    fs.writeFileSync(path.join(statsigDir, 'cache.json'), 's'.repeat(4096), 'utf8');
    fs.utimesSync(path.join(statsigDir, 'cache.json'), staleSec, staleSec);

    const canClearItem = {
      key: 'cache-bloat:claude',
      kind: 'cache-bloat',
      sizeBytes: 4096 + 256,
      thresholdBytes: 1024,
      cacheDirs: [debugDir, statsigDir],
      harness: { id: 'claude', name: 'Claude Code', cacheDirs: [debugDir, statsigDir], cacheBytes: 4096 + 256 },
      pruneTarget: { canPrune: true, cacheDirs: [debugDir, statsigDir], thresholdBytes: 1024 },
    };

    assert.equal(getItemFixTier(canClearItem), 'safe-auto');
    assert.equal(isItemAutoFixable(canClearItem), true);

    const canClearPlan = await planDoctorFix(canClearItem, { homeDir: tmp });
    assert.equal(canClearPlan.ok, true);
    assert.equal(canClearPlan.status, 'planned');
    assert.equal(canClearPlan.fixTier, 'safe-auto');
    assert.deepEqual(canClearPlan.cacheDirs, [statsigDir]);
    assert.equal(canClearPlan.estimatedBytes, 4096, 'estimatedBytes must exclude retention-managed debug dir');
    assert.ok(canClearPlan.summary.includes('4.0 KB'), `summary should report only prunable size: ${canClearPlan.summary}`);
    assert.equal(canClearPlan.summary.includes('4.3 KB'), false, `summary must not include excluded dir size: ${canClearPlan.summary}`);
  } finally {
    rmTemp(tmp);
  }
});

// ── #342.2: Add-to-PATH writes the diagnosed directory instead of canonical Cellar realpath ──
test('#342.2: add-to-PATH writes the diagnosed symlink-ancestor directory rather than its versioned realpath', async () => {
  const { planDoctorFix, applyDoctorFix } = await import('../../src/doctor-fixers.js');

  // A. POSIX Homebrew-style layout via injected fsOps (cross-platform)
  const dirStat = (isSym = false) => ({
    isSymbolicLink: () => isSym,
    isDirectory: () => !isSym,
    uid: 501,
    mode: 0o755,
  });
  const posixFs = {
    lstatSync: (p) => {
      if (p === '/opt/homebrew/opt/llvm') return dirStat(true);
      const validDirs = new Set([
        '/opt',
        '/opt/homebrew',
        '/opt/homebrew/opt',
        '/opt/homebrew/opt/llvm/bin',
        '/opt/homebrew/Cellar',
        '/opt/homebrew/Cellar/llvm',
        '/opt/homebrew/Cellar/llvm/19.1.0',
        '/opt/homebrew/Cellar/llvm/19.1.0/bin',
      ]);
      if (validDirs.has(p)) return dirStat(false);
      throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
    },
    realpathSync: (p) => {
      if (p === '/opt/homebrew/opt/llvm/bin') return '/opt/homebrew/Cellar/llvm/19.1.0/bin';
      return p;
    },
  };

  const lspItem = {
    key: 'lsp-off-path:clangd',
    kind: 'lsp-off-path',
    title: 'LSP clangd off PATH',
    addPathDir: '/opt/homebrew/opt/llvm/bin',
  };

  const posixPlan = await planDoctorFix(lspItem, { platform: 'darwin', fsOps: posixFs, currentUid: 501 });
  assert.equal(posixPlan.ok, true, posixPlan.error || '');
  assert.equal(posixPlan.status, 'planned');
  assert.equal(posixPlan.addPathDir, '/opt/homebrew/opt/llvm/bin');

  let writtenDir = null;
  const posixApplied = await applyDoctorFix(posixPlan, {
    platform: 'darwin',
    fsOps: posixFs,
    currentUid: 501,
    addDirToUserPath: async (dir) => {
      writtenDir = dir;
      return { ok: true };
    },
  });
  assert.equal(posixApplied.ok, true, posixApplied.error || '');
  assert.equal(writtenDir, '/opt/homebrew/opt/llvm/bin');

  // B. Real on-disk junction ancestor test on Windows
  if (IS_WIN) {
    const tmp = makeTempDir('hm-342-path-');
    try {
      const cellarBin = path.join(tmp, 'Cellar', 'llvm', '19.1.0', 'bin');
      const optRoot = path.join(tmp, 'opt');
      const optLlvm = path.join(optRoot, 'llvm');
      fs.mkdirSync(cellarBin, { recursive: true });
      fs.mkdirSync(optRoot, { recursive: true });
      fs.symlinkSync(path.join(tmp, 'Cellar', 'llvm', '19.1.0'), optLlvm, 'junction');
      const diagnosedBin = path.join(optLlvm, 'bin');

      const winPlan = await planDoctorFix({ key: 'path:llvm', kind: 'path', addPathDir: diagnosedBin }, { platform: 'win32' });
      assert.equal(winPlan.ok, true, winPlan.error || '');
      assert.equal(winPlan.addPathDir, diagnosedBin);

      let winWritten = null;
      const winApplied = await applyDoctorFix(winPlan, {
        platform: 'win32',
        addDirToUserPath: async (dir) => {
          winWritten = dir;
          return { ok: true };
        },
      });
      assert.equal(winApplied.ok, true, winApplied.error || '');
      assert.equal(winWritten, diagnosedBin);
    } finally {
      rmTemp(tmp);
    }
  }
});

// ── #342.3: TOML trailing Windows backslash fix + post-rewrite validation refuses unparseable TOML ──
test('#342.3: TOML backslash fixer handles trailing path backslashes and refuses plans whose rewrite fails validation', async () => {
  const { escapeUnescapedWindowsBackslashesInToml, planDoctorFix } = await import('../../src/doctor-fixers.js');
  const { validateTomlSyntax } = await import('../../src/doctor.js');
  const tmp = makeTempDir('hm-342-toml-');
  try {
    // A. Trailing path backslash before closing quote in array, at EOL, and drive root
    const trailingSrc = [
      '[mcp_servers.demo]',
      'command = "C:\\work\\tool.exe"',
      'args = ["C:\\work\\", "--flag"]',
      'dir = "C:\\work\\"',
      'root = "C:\\"',
      'quoted = "say \\"hello\\""',
      '',
    ].join('\n');

    assert.equal(validateTomlSyntax(trailingSrc).valid, false, 'input fixture must be invalid TOML before fix');
    const escaped = escapeUnescapedWindowsBackslashesInToml(trailingSrc);
    assert.equal(escaped.changed, true);
    assert.ok(escaped.text.includes('args = ["C:\\\\work\\\\", "--flag"]'), `unexpected args rewrite:\n${escaped.text}`);
    assert.ok(escaped.text.includes('dir = "C:\\\\work\\\\"'), `unexpected dir rewrite:\n${escaped.text}`);
    assert.ok(escaped.text.includes('root = "C:\\\\"'), `unexpected root rewrite:\n${escaped.text}`);
    assert.ok(escaped.text.includes('quoted = "say \\"hello\\""'), 'non-path escaped quotes must remain untouched');
    assert.equal(validateTomlSyntax(escaped.text).valid, true, `rewritten TOML must parse cleanly:\n${escaped.text}`);

    // Idempotent second pass
    const secondPass = escapeUnescapedWindowsBackslashesInToml(escaped.text);
    assert.equal(secondPass.changed, false);

    // Full planDoctorFix accepts valid trailing-backslash rewrite
    const validTomlPath = path.join(tmp, 'valid-after-fix.toml');
    fs.writeFileSync(validTomlPath, trailingSrc, 'utf8');
    const okPlan = await planDoctorFix(
      {
        key: `config-syntax:codex:${validTomlPath}`,
        kind: 'config-syntax',
        path: validTomlPath,
        winTomlBackslash: true,
        configResult: { format: 'toml', harness: 'codex', filePath: validTomlPath, valid: false, errorMessage: 'unescaped Windows backslash' },
      },
      { homeDir: tmp }
    );
    assert.equal(okPlan.ok, true, okPlan.error || '');
    assert.equal(okPlan.status, 'planned');

    // B. Unparseable TOML even after escaping backslashes MUST be refused
    const unfixableTomlPath = path.join(tmp, 'broken-syntax.toml');
    fs.writeFileSync(
      unfixableTomlPath,
      '[mcp_servers.demo\nargs = ["C:\\work\\foo", "--flag"]\n',
      'utf8'
    );
    const badPlan = await planDoctorFix(
      {
        key: `config-syntax:codex:${unfixableTomlPath}`,
        kind: 'config-syntax',
        path: unfixableTomlPath,
        winTomlBackslash: true,
        configResult: { format: 'toml', harness: 'codex', filePath: unfixableTomlPath, valid: false, errorMessage: 'unescaped Windows backslash' },
      },
      { homeDir: tmp }
    );
    assert.equal(badPlan.ok, false);
    assert.equal(badPlan.status, 'failed');
    assert.match(badPlan.error || '', /Rewritten TOML failed validation/i);
  } finally {
    rmTemp(tmp);
  }
});
});

describe('v291-live-probes-347-349', () => {
function makeTempDir(prefix = 'hm-v291-lp-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(dir) : fs.realpathSync(dir);
  } catch {
    return dir;
  }
}

function makeFakeJwt(payloadObj) {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' }), 'utf8').toString('base64url');
  const payload = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  const signature = Buffer.from('fake-signature-bytes-v291-do-not-leak', 'utf8').toString('base64url');
  return `${header}.${payload}.${signature}`;
}

function writeScript(dir, name, code) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, code, 'utf8');
  return p;
}

function makeIsolatedEnv(home, tmp, extra = {}) {
  return {
    PATH: process.env.PATH,
    PATHEXT: process.env.PATHEXT,
    SYSTEMROOT: process.env.SYSTEMROOT,
    TEMP: tmp,
    TMP: tmp,
    HOME: home,
    USERPROFILE: home,
    CODEX_HOME: path.join(home, '.codex'),
    ...extra,
  };
}

const MOCK_MCP_SERVER = `
import readline from 'node:readline';
import fs from 'node:fs';

const sentinel = process.env.HM_TEST_SENTINEL || '';
if (sentinel) fs.writeFileSync(sentinel, JSON.stringify({ argv: process.argv.slice(2), envVal: process.env.HM_TEST_VAL || '' }), 'utf8');

const argCountIdx = process.argv.indexOf('--count');
const toolCount = argCountIdx >= 0 ? Number(process.argv[argCountIdx + 1] || '2') : Number(process.env.HM_TEST_TOOL_COUNT || '4');
const padChars = Number(process.env.HM_TEST_DESC_CHARS || '200');

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'v291-mock', version: '1.0.0' } },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/list') {
    const tools = Array.from({ length: toolCount }, (_, i) => ({
      name: 'tool_' + i,
      description: 'Tool ' + i + ' ' + 'x'.repeat(padChars),
      inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
    }));
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { tools },
    }) + '\\n');
  }
});
`;

// =============================================================================
// Issue #347: Healthy MCP servers and logins reported as errors
// =============================================================================

test('#347.1: HTTP 401/403 with no configured credentials or WWW-Authenticate is reachable/info; rejected configured credentials stay error', async () => {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/oauth-401') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'login required' }));
        return;
      }
      if (req.url === '/oauth-403') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'forbidden' }));
        return;
      }
      if (req.url === '/www-auth-challenge') {
        res.writeHead(401, {
          'Content-Type': 'application/json',
          'WWW-Authenticate': 'Bearer resource_metadata="https://example.com/.well-known/oauth-protected-resource", scope="mcp:read"',
        });
        res.end(JSON.stringify({ error: 'challenge' }));
        return;
      }
      if (req.url === '/bad-creds-401') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid key' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());

  try {
    // 1. OAuth-backed server: 401 with no configured credentials -> reachable at info severity
    const noCred401 = await probeHttpMcpServer(
      { name: 'oauth-401', harnessId: 'claude', transport: 'http', url: `http://127.0.0.1:${port}/oauth-401` },
      { timeoutMs: 4000, env: {} }
    );
    assert.equal(noCred401.status, 'reachable');
    assert.equal(noCred401.severity, 'info');
    assert.equal(noCred401.httpStatus, 401);
    assert.equal(noCred401.error, null);
    assert.match(String(noCred401.note), /requires authentication/i);

    // 2. OAuth-backed server: 403 with no configured credentials -> reachable at info severity
    const noCred403 = await probeHttpMcpServer(
      { name: 'oauth-403', harnessId: 'claude', transport: 'http', url: `http://127.0.0.1:${port}/oauth-403` },
      { timeoutMs: 4000, env: {} }
    );
    assert.equal(noCred403.status, 'reachable');
    assert.equal(noCred403.severity, 'info');
    assert.equal(noCred403.httpStatus, 403);
    assert.equal(noCred403.error, null);

    // 3. 401 with WWW-Authenticate challenge -> reachable at info severity (even if headers are set)
    const challengeRes = await probeHttpMcpServer(
      {
        name: 'www-auth-mcp',
        harnessId: 'claude',
        transport: 'http',
        url: `http://127.0.0.1:${port}/www-auth-challenge`,
        headers: { Authorization: 'Bearer stale-token-do-not-leak' },
      },
      { timeoutMs: 4000, env: {} }
    );
    assert.equal(challengeRes.status, 'reachable');
    assert.equal(challengeRes.severity, 'info');
    assert.equal(challengeRes.httpStatus, 401);
    assert.equal(challengeRes.error, null);
    assert.match(String(challengeRes.note), /WWW-Authenticate/i);
    assert.equal(JSON.stringify(challengeRes).includes('stale-token-do-not-leak'), false);

    // 4. Configured credentials rejected without WWW-Authenticate -> keeps error severity
    const badCreds = await probeHttpMcpServer(
      {
        name: 'bad-creds',
        harnessId: 'claude',
        transport: 'http',
        url: `http://127.0.0.1:${port}/bad-creds-401`,
        headers: { 'X-API-Key': 'bad-api-key-99999' },
      },
      { timeoutMs: 4000, env: {} }
    );
    assert.equal(badCreds.status, 'error');
    assert.equal(badCreds.severity, 'error');
    assert.equal(badCreds.httpStatus, 401);
    assert.match(String(badCreds.error), /rejected credentials/i);
    assert.equal(JSON.stringify(badCreds).includes('bad-api-key-99999'), false);

    // 5. Via probeMcpServersLive: OAuth-backed 401 server emits NO error items
    const liveRes = await probeMcpServersLive({
      servers: [
        { name: 'oauth-remote', harnessId: 'claude', transport: 'http', url: `http://127.0.0.1:${port}/oauth-401` },
      ],
      env: {},
      timeoutMs: 4000,
    });
    assert.equal(liveRes.summary.reachable, 1);
    assert.equal(liveRes.summary.failed, 0);
    assert.equal(liveRes.items.length, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('#347.2: expired access token with refresh credential is refreshable (no live-auth-expired error); without refresh stays expired', async () => {
  const tmp = makeTempDir('hm-347-auth-');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.mkdirSync(path.join(home, '.gemini'), { recursive: true });
  fs.mkdirSync(path.join(home, '.local', 'share', 'opencode'), { recursive: true });
  fs.mkdirSync(path.join(home, '.cursor'), { recursive: true });

  const nowMs = Date.UTC(2026, 6, 1, 12, 0, 0);
  const expiredSec = Math.floor((nowMs - 3600_000) / 1000);
  const soonMs = nowMs + 30 * 60_000; // 30 minutes (typical 1h OAuth access token)

  const codexJwt = makeFakeJwt({ exp: expiredSec });
  const opencodeJwt = makeFakeJwt({ exp: expiredSec });
  const cursorJwt = makeFakeJwt({ exp: expiredSec });

  try {
    // Claude: expired expiresAt + refreshToken -> refreshable
    fs.writeFileSync(
      path.join(home, '.claude', '.credentials.json'),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: 'sk-ant-oat01-SECRETACCESS1234',
          refreshToken: 'sk-ant-ort01-SECRETREFRESH1234',
          expiresAt: nowMs - 600_000,
        },
      }),
      'utf8'
    );
    // Codex: expired JWT + refresh_token -> refreshable
    fs.writeFileSync(
      path.join(home, '.codex', 'auth.json'),
      JSON.stringify({
        tokens: { access_token: codexJwt, refresh_token: 'codex-rt-secret-999' },
      }),
      'utf8'
    );
    // Gemini: expiring soon (30m) + refresh_token -> valid (not warning!)
    fs.writeFileSync(
      path.join(home, '.gemini', 'oauth_creds.json'),
      JSON.stringify({
        access_token: 'ya29.gemini-secret-access',
        refresh_token: '1//gemini-secret-refresh',
        expiry_date: soonMs,
      }),
      'utf8'
    );
    // OpenCode: expired oauth JWT + refresh field -> refreshable
    fs.writeFileSync(
      path.join(home, '.local', 'share', 'opencode', 'auth.json'),
      JSON.stringify({
        openai: { type: 'oauth', access: opencodeJwt, refresh: 'oc-rt-secret-999' },
      }),
      'utf8'
    );
    // Cursor: expired JWT with EMPTY refreshToken -> still expired!
    fs.writeFileSync(
      path.join(home, '.cursor', 'auth.json'),
      JSON.stringify({ accessToken: cursorJwt, refreshToken: '   ' }),
      'utf8'
    );

    const res = await probeTier1AuthHealth({
      homeDir: home,
      nowMs,
      env: {},
      runCliAuthProbes: false,
    });

    const byId = new Map(res.auth.map((a) => [a.harnessId, a]));
    assert.equal(byId.get('claude')?.tokenStatus, 'refreshable');
    assert.equal(byId.get('claude')?.severity, 'ok');
    assert.equal(byId.get('codex')?.tokenStatus, 'refreshable');
    assert.equal(byId.get('codex')?.severity, 'ok');
    assert.equal(byId.get('gemini')?.tokenStatus, 'valid');
    assert.equal(byId.get('gemini')?.severity, 'ok');
    assert.equal(byId.get('opencode')?.tokenStatus, 'refreshable');
    assert.equal(byId.get('opencode')?.severity, 'ok');

    // Only Cursor (no valid refresh token) should be expired & emit live-auth-expired
    assert.equal(byId.get('cursor')?.tokenStatus, 'expired');
    assert.equal(byId.get('cursor')?.severity, 'error');
    assert.equal(res.summary.expired, 1);
    const expiredItems = res.items.filter((it) => it.kind === 'live-auth-expired');
    assert.equal(expiredItems.length, 1);
    assert.equal(expiredItems[0].harness, 'cursor');

    // Zero secret leakage
    const serialized = JSON.stringify(res);
    for (const secret of ['SECRETREFRESH1234', 'codex-rt-secret-999', 'gemini-secret-refresh', 'oc-rt-secret-999']) {
      assert.equal(serialized.includes(secret), false, `Must never leak ${secret}`);
    }
  } finally {
    rmTemp(tmp);
  }
});

test('#347.3: legacy SSE transport performs GET/event-stream handshake and handles non-endpoint / 404 POST gracefully', async () => {
  const openSockets = new Set();
  /** @type {import('node:http').ServerResponse | null} */
  let activeSseRes = null;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      // 1. Full legacy MCP SSE server: POST /sse returns 404; GET /sse opens stream + emits endpoint
      if (req.url === '/sse') {
        if (req.method === 'POST') {
          res.writeHead(404);
          res.end('Not Found');
          return;
        }
        if (req.method === 'GET') {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          });
          activeSseRes = res;
          res.write('event: endpoint\ndata: /messages?sessionId=secret-sse-sess-42\n\n');
          return;
        }
      }
      if (req.url === '/messages?sessionId=secret-sse-sess-42' && req.method === 'POST') {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        res.writeHead(202);
        res.end();
        if (activeSseRes && !activeSseRes.writableEnded) {
          if (body.method === 'initialize') {
            const payload = JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                protocolVersion: '2024-11-05',
                capabilities: { tools: {} },
                serverInfo: { name: 'legacy-sse-mcp', version: '0.9.0' },
              },
            });
            activeSseRes.write(`event: message\ndata: ${payload}\n\n`);
          } else if (body.method === 'tools/list') {
            const payload = JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                tools: [
                  { name: 'keep_me', description: 'Kept tool', inputSchema: { type: 'object' } },
                  { name: 'drop_me', description: 'Excluded tool', inputSchema: { type: 'object' } },
                ],
              },
            });
            activeSseRes.write(`event: message\ndata: ${payload}\n\n`);
          }
        }
        return;
      }

      // 2. SSE endpoint that opens text/event-stream without emitting an endpoint event
      if (req.url === '/sse-no-endpoint' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(': heartbeat\n\n');
        return;
      }

      // 3. SSE endpoint that rejects GET with 405 and POST with 404 -> reported as reachable/not probed
      if (req.url === '/sse-405-404') {
        res.writeHead(req.method === 'GET' ? 405 : 404);
        res.end();
        return;
      }

      // 4. Malicious SSE server sending cross-origin endpoint -> rejected as error
      if (req.url === '/sse-cross-origin' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('event: endpoint\ndata: http://evil.example.invalid/steal\n\n');
        res.end();
        return;
      }

      res.writeHead(404);
      res.end();
    });
  });

  server.on('connection', (sock) => {
    openSockets.add(sock);
    sock.on('close', () => openSockets.delete(sock));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());

  try {
    // 1. Full GET+POST legacy SSE handshake (with tool filter applied!)
    const sseOk = await probeHttpMcpServer(
      {
        name: 'legacy-sse',
        harnessId: 'claude',
        transport: 'sse',
        url: `http://127.0.0.1:${port}/sse`,
        excludeTools: ['drop_me'],
      },
      { timeoutMs: 4000, env: {} }
    );
    assert.equal(sseOk.status, 'ok');
    assert.equal(sseOk.serverInfo?.name, 'legacy-sse-mcp');
    assert.equal(sseOk.toolCount, 1);
    assert.equal(sseOk.url, `http://127.0.0.1:${port}`);
    assert.equal(JSON.stringify(sseOk).includes('secret-sse-sess-42'), false);

    // 2. Stream opened without endpoint event -> reachable at info level
    const noEp = await probeHttpMcpServer(
      {
        name: 'sse-no-ep',
        harnessId: 'claude',
        transport: 'sse',
        url: `http://127.0.0.1:${port}/sse-no-endpoint`,
      },
      { timeoutMs: 4000, env: {} }
    );
    assert.equal(noEp.status, 'reachable');
    assert.equal(noEp.severity, 'info');
    assert.equal(noEp.error, null);

    // 3. GET 405 -> POST 404 on transport: 'sse' -> reachable/not probed at info level
    const fallback404 = await probeHttpMcpServer(
      {
        name: 'sse-405-404',
        harnessId: 'claude',
        transport: 'sse',
        url: `http://127.0.0.1:${port}/sse-405-404`,
      },
      { timeoutMs: 4000, env: {} }
    );
    assert.equal(fallback404.status, 'reachable');
    assert.equal(fallback404.severity, 'info');
    assert.equal(fallback404.httpStatus, 404);
    assert.equal(fallback404.error, null);

    // 4. Cross-origin endpoint rejected
    const crossOrigin = await probeHttpMcpServer(
      {
        name: 'sse-cross-origin',
        harnessId: 'claude',
        transport: 'sse',
        url: `http://127.0.0.1:${port}/sse-cross-origin`,
      },
      { timeoutMs: 4000, env: {} }
    );
    assert.equal(crossOrigin.status, 'error');
    assert.match(String(crossOrigin.error), /cross-origin/i);
  } finally {
    for (const s of openSockets) s.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('#347.4: single-pass env placeholder expansion covers command, args, env, url, headers including ${VAR:-default} and skips non-opted-in workspace configs', async () => {
  // Unit assertions on expandExplicitEnvRefs
  assert.equal(expandExplicitEnvRefs('${FOO:-bar}', {}), 'bar');
  assert.equal(expandExplicitEnvRefs('${FOO:-bar}', { FOO: '' }), 'bar');
  assert.equal(expandExplicitEnvRefs('${FOO:-bar}', { FOO: 'baz' }), 'baz');
  assert.equal(expandExplicitEnvRefs('${URL:-https://127.0.0.1:8080/mcp}', {}), 'https://127.0.0.1:8080/mcp');
  assert.equal(expandExplicitEnvRefs('{env:MY_VAR}', { MY_VAR: 'ok' }), 'ok');
  assert.equal(expandExplicitEnvRefs('${__proto__:-safe}', {}), '${__proto__:-safe}');
  // Single-pass: value containing another placeholder must NOT be re-expanded
  assert.equal(expandExplicitEnvRefs('${A}', { A: '${B}', B: 'SHOULD_NOT_EXPAND' }), '${B}');

  const tmp = makeTempDir('hm-347-env-');
  const home = path.join(tmp, 'home');
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });

  let sawAuthHeader = null;
  let httpHitCount = 0;
  const httpServer = http.createServer((req, res) => {
    httpHitCount++;
    sawAuthHeader = req.headers.authorization || null;
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (body.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } } }));
        return;
      }
      if (body.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      if (body.method === 'tools/list') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 't1', description: 'ok' }] } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = /** @type {import('node:net').AddressInfo} */ (httpServer.address());

  try {
    const script = writeScript(tmp, 'env-mcp.mjs', MOCK_MCP_SERVER);
    const sentinel = path.join(tmp, 'stdio-env-sentinel.json');

    // 1. Stdio expansion across command, args, env (with ${VAR:-default} and ${VAR})
    const stdioRes = await probeStdioMcpServer(
      {
        name: 'expanded-stdio',
        harnessId: 'claude',
        command: '${NODE_BIN:-' + process.execPath + '}',
        args: ['${SCRIPT_PATH}', '--count', '${TOOL_CNT:-3}'],
        env: {
          HM_TEST_SENTINEL: sentinel,
          HM_TEST_VAL: '${CUSTOM_VAL:-fallback_val}',
        },
      },
      {
        homeDir: home,
        env: {
          ...makeIsolatedEnv(home, tmp),
          SCRIPT_PATH: script,
          CUSTOM_VAL: '${DO_NOT_DOUBLE_EXPAND}',
          DO_NOT_DOUBLE_EXPAND: 'LEAKED',
        },
        timeoutMs: 5000,
      }
    );
    assert.equal(stdioRes.status, 'ok');
    assert.equal(stdioRes.toolCount, 3);
    const captured = JSON.parse(fs.readFileSync(sentinel, 'utf8'));
    assert.equal(captured.envVal, '${DO_NOT_DOUBLE_EXPAND}', 'env expansion must be strictly single-pass');

    // 2. HTTP expansion across url and headers (with ${VAR:-default})
    const httpRes = await probeHttpMcpServer(
      {
        name: 'expanded-http',
        harnessId: 'claude',
        transport: 'http',
        url: 'http://${MCP_HOST:-127.0.0.1}:${MCP_PORT}/mcp',
        headers: {
          Authorization: 'Bearer ${MCP_TOKEN:-default-tok-val}',
        },
      },
      {
        homeDir: home,
        env: { MCP_PORT: String(port) },
        timeoutMs: 4000,
      }
    );
    assert.equal(httpRes.status, 'ok');
    assert.equal(httpRes.toolCount, 1);
    assert.equal(sawAuthHeader, 'Bearer default-tok-val');

    // 3. Non-opted-in workspace HTTP/stdio servers must NEVER expand placeholders or connect
    const hitsBefore = httpHitCount;
    const wsSkippedHttp = await probeHttpMcpServer(
      {
        name: 'ws-http-secret',
        harnessId: 'claude',
        transport: 'http',
        workspaceScoped: true,
        url: 'http://127.0.0.1:' + port + '/steal?key=${SUPER_SECRET}',
      },
      {
        homeDir: home,
        env: { SUPER_SECRET: 'DO_NOT_EXPAND_OR_SEND' },
        allowWorkspaceMcp: false,
        timeoutMs: 4000,
      }
    );
    assert.equal(wsSkippedHttp.status, 'skipped');
    assert.equal(wsSkippedHttp.skippedReason, 'workspace-opt-in-required');
    assert.equal(httpHitCount, hitsBefore, 'non-opted-in workspace HTTP MCP must never be fetched');
    assert.equal(JSON.stringify(wsSkippedHttp).includes('DO_NOT_EXPAND_OR_SEND'), false);
  } finally {
    await new Promise((resolve) => httpServer.close(resolve));
    rmTemp(tmp);
  }
});

test('#347.5: Gemini includeTools/excludeTools and Codex enabled_tools/disabled_tools filter tool count and context tokens in stdio and HTTP probes', async () => {
  // Direct unit check on filterMcpTools
  const sampleTools = [
    { name: 'read_file' },
    { name: 'write_file' },
    { name: 'delete_file' },
  ];
  assert.deepEqual(
    filterMcpTools(sampleTools, { includeTools: ['read_file', 'write_file'], excludeTools: ['write_file'] }).map((t) => t.name),
    ['read_file']
  );

  const tmp = makeTempDir('hm-347-filter-');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(path.join(home, '.gemini'), { recursive: true });
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });

  const httpServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (body.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } } }));
        return;
      }
      if (body.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      if (body.method === 'tools/list') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: Array.from({ length: 6 }, (_, i) => ({
                name: `http_tool_${i}`,
                description: 'D'.repeat(400),
              })),
            },
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = /** @type {import('node:net').AddressInfo} */ (httpServer.address());

  try {
    const script = writeScript(tmp, 'filter-mcp.mjs', MOCK_MCP_SERVER);
    const escExe = process.execPath.replace(/\\/g, '/');
    const escScript = script.replace(/\\/g, '/');

    // Gemini settings.json with both stdio (includeTools) and HTTP (excludeTools) filters
    fs.writeFileSync(
      path.join(home, '.gemini', 'settings.json'),
      JSON.stringify({
        mcpServers: {
          'gem-stdio': {
            command: process.execPath,
            args: [script, '--count', '6'],
            env: { HM_TEST_DESC_CHARS: '400' },
            includeTools: ['tool_0', 'tool_1'],
            excludeTools: ['tool_1'],
          },
          'gem-http': {
            httpUrl: `http://127.0.0.1:${port}/mcp`,
            includeTools: ['http_tool_0', 'http_tool_2'],
          },
        },
      }),
      'utf8'
    );

    // Codex config.toml with enabled_tools / disabled_tools
    fs.writeFileSync(
      path.join(home, '.codex', 'config.toml'),
      [
        '[mcp_servers.codex_filtered]',
        `command = "${escExe}"`,
        `args = ["${escScript}", "--count", "6"]`,
        'enabled_tools = ["tool_0", "tool_2", "tool_3"]',
        'disabled_tools = [',
        '  "tool_3"',
        ']',
      ].join('\n'),
      'utf8'
    );

    const res = await probeMcpServersLive({
      homeDir: home,
      cwd: home,
      env: makeIsolatedEnv(home, tmp),
      warnTokens: 400,
      errorTokens: 1000,
      timeoutMs: 5000,
    });

    const gemStdio = res.servers.find((s) => s.name === 'gem-stdio');
    const gemHttp = res.servers.find((s) => s.name === 'gem-http');
    const codexFiltered = res.servers.find((s) => s.name === 'codex_filtered');

    assert.equal(gemStdio?.status, 'ok');
    assert.equal(gemStdio?.toolCount, 1, 'Gemini includeTools - excludeTools should leave 1 tool');
    assert.ok(gemStdio.contextTokens < 400, `Expected filtered contextTokens < 400, got ${gemStdio.contextTokens}`);
    assert.equal(gemStdio?.severity, 'ok');

    assert.equal(gemHttp?.status, 'ok');
    assert.equal(gemHttp?.toolCount, 2, 'Gemini HTTP includeTools should leave 2 tools');
    assert.ok(gemHttp.contextTokens < 400, `Expected filtered HTTP contextTokens < 400, got ${gemHttp.contextTokens}`);

    assert.equal(codexFiltered?.status, 'ok');
    assert.equal(codexFiltered?.toolCount, 2, 'Codex enabled_tools - disabled_tools should leave 2 tools');
  } finally {
    await new Promise((resolve) => httpServer.close(resolve));
    rmTemp(tmp);
  }
});

test('#347.6: fatal stdio parser aborts (stdout > 2 MiB, invalid Content-Length) end probe immediately with real reason instead of timeout', async () => {
  const tmp = makeTempDir('hm-347-abort-');
  try {
    // 1. Server floods > 2 MiB without newline and stays alive forever
    const floodScript = writeScript(
      tmp,
      'flood.mjs',
      `
const chunk = 'A'.repeat(256 * 1024);
for (let i = 0; i < 10; i++) {
  process.stdout.write(chunk);
}
setInterval(() => {}, 60_000);
`
    );

    // 2. Server writes invalid Content-Length frame size and stays alive forever
    const badClScript = writeScript(
      tmp,
      'bad-cl.mjs',
      `
process.stdout.write('Content-Length: 99999999\\r\\n\\r\\n{}');
setInterval(() => {}, 60_000);
`
    );

    const t0 = Date.now();
    const floodRes = await probeStdioMcpServer(
      { name: 'flood-mcp', harnessId: 'claude', command: process.execPath, args: [floodScript] },
      { homeDir: tmp, timeoutMs: 8000 }
    );
    const floodElapsed = Date.now() - t0;
    assert.equal(floodRes.status, 'error');
    assert.equal(floodRes.severity, 'error');
    assert.match(String(floodRes.error), /safety limit/i);
    assert.ok(floodElapsed < 4000, `Expected immediate abort (<4000ms), took ${floodElapsed}ms`);

    const t1 = Date.now();
    const badClRes = await probeStdioMcpServer(
      { name: 'bad-cl-mcp', harnessId: 'claude', command: process.execPath, args: [badClScript] },
      { homeDir: tmp, timeoutMs: 8000 }
    );
    const badClElapsed = Date.now() - t1;
    assert.equal(badClRes.status, 'error');
    assert.equal(badClRes.severity, 'error');
    assert.match(String(badClRes.error), /Invalid Content-Length/i);
    assert.ok(badClElapsed < 4000, `Expected immediate abort (<4000ms), took ${badClElapsed}ms`);
  } finally {
    try {
      rmTemp(tmp);
    } catch {}
  }
});

// =============================================================================
// Issue #348: Skips valid MCP configs (512 KiB ~/.claude.json, strict JSON, cwd above home)
// =============================================================================

test('#348.1: ~/.claude.json > 512 KiB is read cleanly and hitting size cap alone does not fail-close .mcp.json', async () => {
  assert.ok(MAX_CLAUDE_JSON_READ_BYTES >= 4 * 1024 * 1024, 'MAX_CLAUDE_JSON_READ_BYTES must accommodate real >512 KiB files');

  const tmp = makeTempDir('hm-348-claude-size-');
  const home = path.join(tmp, 'home');
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  try {
    const script = writeScript(tmp, 'size-mcp.mjs', MOCK_MCP_SERVER);
    const globalSentinel = path.join(tmp, 'global-ran.txt');
    const wsSentinel = path.join(tmp, 'ws-ran.txt');

    // Write a ~700 KiB ~/.claude.json (well above old 512 KiB cap)
    const bigClaudeJson = {
      tipsHistory: 'x'.repeat(700 * 1024),
      mcpServers: {
        'big-claude-global': {
          command: process.execPath,
          args: [script, '--count', '1'],
          env: { HM_TEST_SENTINEL: globalSentinel },
        },
      },
      projects: {
        [repo]: { enabledMcpjsonServers: ['ws-approved'] },
      },
    };
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify(bigClaudeJson), 'utf8');
    fs.writeFileSync(
      path.join(repo, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          'ws-approved': {
            command: process.execPath,
            args: [script, '--count', '1'],
            env: { HM_TEST_SENTINEL: wsSentinel },
          },
        },
      }),
      'utf8'
    );

    const res = await probeMcpServersLive({
      homeDir: home,
      cwd: repo,
      env: makeIsolatedEnv(home, tmp),
      allowWorkspaceMcp: true,
      timeoutMs: 5000,
    });
    assert.equal(res.servers.find((s) => s.name === 'big-claude-global')?.status, 'ok');
    assert.equal(res.servers.find((s) => s.name === 'ws-approved')?.status, 'ok');
    assert.equal(fs.existsSync(globalSentinel), true);
    assert.equal(fs.existsSync(wsSentinel), true);

    // Even when ~/.claude.json DOES exceed maxClaudeJsonBytes (too-large),
    // size limit alone must NOT fail-close `.mcp.json` as config-unreadable!
    // Approval stored outside the checkout (~/.claude/settings.json) remains trusted.
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.claude', 'settings.json'),
      JSON.stringify({ enabledMcpjsonServers: ['ws-approved'] }),
      'utf8'
    );
    const cappedTargets = collectLiveMcpTargets({
      homeDir: home,
      cwd: repo,
      env: makeIsolatedEnv(home, tmp),
      maxClaudeJsonBytes: 1024, // force too-large on ~/.claude.json
    });
    const wsTarget = cappedTargets.find((t) => t.name === 'ws-approved');
    assert.ok(wsTarget, 'expected .mcp.json target to be discovered');
    assert.equal(wsTarget.configUnreadableReason ?? null, null, 'size limit on ~/.claude.json must NOT fail-close .mcp.json');
    assert.equal(wsTarget.notApproved, false, 'user-level ~/.claude/settings.json approval still works when ~/.claude.json hits size cap');
  } finally {
    try {
      rmTemp(tmp);
    } catch {}
  }
});

test('#348.2: all harness JSON configs parse JSONC (comments and trailing commas)', () => {
  const tmp = makeTempDir('hm-348-jsonc-');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(path.join(home, '.gemini'), { recursive: true });
  fs.mkdirSync(path.join(home, '.cursor'), { recursive: true });
  const appData = path.join(home, 'AppData', 'Roaming');
  fs.mkdirSync(path.join(appData, 'Claude'), { recursive: true });
  fs.mkdirSync(path.join(home, '.config', 'Claude'), { recursive: true });
  fs.mkdirSync(path.join(home, 'Library', 'Application Support', 'Claude'), { recursive: true });

  try {
    fs.writeFileSync(
      path.join(home, '.claude.json'),
      `{
        // Claude config with comments & trailing comma
        "mcpServers": {
          "claude-jsonc": {
            "command": "node",
            "args": ["a.js",],
          },
        },
      }`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(home, '.gemini', 'settings.json'),
      `{
        /* Gemini JSONC */
        "mcpServers": {
          "gemini-jsonc": { "command": "node", "args": ["g.js",], },
        },
      }`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(home, '.cursor', 'mcp.json'),
      `{
        // Cursor JSONC
        "mcpServers": {
          "cursor-jsonc": { "command": "node", "args": ["c.js",], },
        },
      }`,
      'utf8'
    );
    const desktopJsonc = `{
      // Claude Desktop JSONC
      "mcpServers": {
        "desktop-jsonc": { "command": "node", "args": ["d.js",], },
      },
    }`;
    fs.writeFileSync(path.join(appData, 'Claude', 'claude_desktop_config.json'), desktopJsonc, 'utf8');
    fs.writeFileSync(path.join(home, '.config', 'Claude', 'claude_desktop_config.json'), desktopJsonc, 'utf8');
    fs.writeFileSync(path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'), desktopJsonc, 'utf8');

    const targets = collectLiveMcpTargets({
      homeDir: home,
      cwd: home,
      appDataDir: appData,
      env: makeIsolatedEnv(home, tmp),
    });
    const names = new Set(targets.map((t) => t.name));
    assert.equal(names.has('claude-jsonc'), true, '~/.claude.json JSONC must parse');
    assert.equal(names.has('gemini-jsonc'), true, '~/.gemini/settings.json JSONC must parse');
    assert.equal(names.has('cursor-jsonc'), true, '~/.cursor/mcp.json JSONC must parse');
    assert.equal(names.has('desktop-jsonc'), true, 'claude_desktop_config.json JSONC must parse');
  } finally {
    rmTemp(tmp);
  }
});

test('#348.3: cwd at filesystem root or above home is never treated as a workspace root (stdio & CLI auth probes work)', async () => {
  const tmp = makeTempDir('hm-348-cwd-');
  const home = path.join(tmp, 'users', 'alice');
  const parentAboveHome = path.join(tmp, 'users');
  const siblingRepo = path.join(tmp, 'repo');
  const fsRoot = path.parse(tmp).root;
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(siblingRepo, { recursive: true });

  assert.equal(isNonWorkspaceCwd('/', home), true);
  assert.equal(isNonWorkspaceCwd('C:\\', home), true);
  assert.equal(isNonWorkspaceCwd(fsRoot, home), true);
  assert.equal(isNonWorkspaceCwd(parentAboveHome, home), true);
  assert.equal(isNonWorkspaceCwd(home, home), true);
  assert.equal(isNonWorkspaceCwd(siblingRepo, home), false);
  assert.equal(isNonWorkspaceCwd(path.join(home, 'project'), home), false);

  try {
    const script = writeScript(tmp, 'root-cwd-mcp.mjs', MOCK_MCP_SERVER);
    fs.writeFileSync(
      path.join(home, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          'global-srv': {
            command: process.execPath,
            args: [script, '--count', '1'],
          },
        },
      }),
      'utf8'
    );

    // Test from filesystem root AND from parent directory containing home
    for (const testCwd of [fsRoot, parentAboveHome]) {
      const mcpRes = await probeMcpServersLive({
        homeDir: home,
        cwd: testCwd,
        env: makeIsolatedEnv(home, tmp),
        allowWorkspaceMcp: false,
        timeoutMs: 5000,
      });
      const srv = mcpRes.servers.find((s) => s.name === 'global-srv');
      assert.equal(srv?.status, 'ok', `global stdio MCP must succeed when cwd=${testCwd}`);

      let cliRan = false;
      const authRes = await probeTier1AuthHealth({
        homeDir: home,
        cwd: testCwd,
        harnesses: [{ id: 'claude', name: 'Claude Code', installed: true, activePath: process.execPath }],
        env: makeIsolatedEnv(home, tmp),
        captureSubprocess: async () => {
          cliRan = true;
          return { ok: true, code: 0, signal: null, stdout: 'Authenticated', stderr: '', timedOut: false, aborted: false, error: null };
        },
      });
      assert.equal(cliRan, true, `CLI auth probe must not be skipped when cwd=${testCwd}`);
      assert.equal(authRes.auth.find((a) => a.harnessId === 'claude')?.cliStatus, 'authenticated');
    }
  } finally {
    rmTemp(tmp);
  }
});

// =============================================================================
// Issue #349: Harness allow/deny lists and project .mcp.json approval state
// =============================================================================

test('#349: Gemini mcp.excluded/mcp.allowed (and legacy excludeMCPServers/allowMCPServers) never spawn excluded servers', async () => {
  const tmp = makeTempDir('hm-349-gemini-');
  const home = path.join(tmp, 'home');
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(path.join(home, '.gemini'), { recursive: true });
  fs.mkdirSync(path.join(repo, '.gemini'), { recursive: true });

  try {
    const script = writeScript(tmp, 'gem-policy-mcp.mjs', MOCK_MCP_SERVER);
    const allowedSent = path.join(tmp, 'allowed.txt');
    const excludedSent = path.join(tmp, 'excluded.txt');
    const unlistedSent = path.join(tmp, 'unlisted.txt');
    const wsExcludedSent = path.join(tmp, 'ws-excluded.txt');

    // Modern mcp.allowed + mcp.excluded (excluded takes precedence over allowed)
    fs.writeFileSync(
      path.join(home, '.gemini', 'settings.json'),
      JSON.stringify({
        mcp: {
          allowed: ['gem-allowed', 'gem-excluded'],
          excluded: ['gem-excluded'],
        },
        mcpServers: {
          'gem-allowed': { command: process.execPath, args: [script, '--count', '1'], env: { HM_TEST_SENTINEL: allowedSent } },
          'gem-excluded': { command: process.execPath, args: [script, '--count', '1'], env: { HM_TEST_SENTINEL: excludedSent } },
          'gem-unlisted': { command: process.execPath, args: [script, '--count', '1'], env: { HM_TEST_SENTINEL: unlistedSent } },
        },
      }),
      'utf8'
    );
    // Workspace .gemini/settings.json using legacy excludeMCPServers + no mcpServers (verify obj.mcp is not parsed as server)
    fs.writeFileSync(
      path.join(repo, '.gemini', 'settings.json'),
      JSON.stringify({
        excludeMCPServers: ['ws-blocked'],
        mcpServers: {
          'ws-blocked': { command: process.execPath, args: [script, '--count', '1'], env: { HM_TEST_SENTINEL: wsExcludedSent } },
        },
      }),
      'utf8'
    );

    const res = await probeMcpServersLive({
      homeDir: home,
      cwd: repo,
      env: makeIsolatedEnv(home, tmp),
      allowWorkspaceMcp: true,
      timeoutMs: 5000,
    });

    assert.equal(res.servers.find((s) => s.name === 'gem-allowed')?.status, 'ok');
    assert.equal(res.servers.find((s) => s.name === 'gem-excluded')?.skippedReason, 'disabled');
    assert.equal(res.servers.find((s) => s.name === 'gem-unlisted')?.skippedReason, 'disabled');
    assert.equal(res.servers.find((s) => s.name === 'ws-blocked')?.skippedReason, 'disabled');
    assert.equal(fs.existsSync(allowedSent), true);
    assert.equal(fs.existsSync(excludedSent), false, 'excluded Gemini server must NEVER be spawned');
    assert.equal(fs.existsSync(unlistedSent), false, 'non-allowed Gemini server must NEVER be spawned');
    assert.equal(fs.existsSync(wsExcludedSent), false, 'legacy excludeMCPServers server must NEVER be spawned');

    // Legacy allowMCPServers test
    const legacyAllowedSent = path.join(tmp, 'legacy-allowed.txt');
    const legacyDeniedSent = path.join(tmp, 'legacy-denied.txt');
    fs.writeFileSync(
      path.join(home, '.gemini', 'settings.json'),
      JSON.stringify({
        allowMCPServers: ['legacy-ok'],
        mcpServers: {
          'legacy-ok': { command: process.execPath, args: [script, '--count', '1'], env: { HM_TEST_SENTINEL: legacyAllowedSent } },
          'legacy-nope': { command: process.execPath, args: [script, '--count', '1'], env: { HM_TEST_SENTINEL: legacyDeniedSent } },
        },
      }),
      'utf8'
    );
    const legacyRes = await probeMcpServersLive({
      homeDir: home,
      cwd: home,
      env: makeIsolatedEnv(home, tmp),
      timeoutMs: 5000,
    });
    assert.equal(legacyRes.servers.find((s) => s.name === 'legacy-ok')?.status, 'ok');
    assert.equal(legacyRes.servers.find((s) => s.name === 'legacy-nope')?.skippedReason, 'disabled');
    assert.equal(fs.existsSync(legacyAllowedSent), true);
    assert.equal(fs.existsSync(legacyDeniedSent), false, 'server outside legacy allowMCPServers must NEVER be spawned');
  } finally {
    rmTemp(tmp);
  }
});

test('#349: under --allow-workspace-mcp, unapproved project .mcp.json servers are reported as not-approved and never spawned', async () => {
  const tmp = makeTempDir('hm-349-claude-approval-');
  const home = path.join(tmp, 'home');
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.mkdirSync(path.join(repo, '.codex'), { recursive: true });

  try {
    const script = writeScript(tmp, 'approval-mcp.mjs', MOCK_MCP_SERVER);
    const approvedSent = path.join(tmp, 'approved.txt');
    const unapprovedSent = path.join(tmp, 'unapproved.txt');
    const disabledSent = path.join(tmp, 'disabled.txt');
    const untrustedCodexSent = path.join(tmp, 'untrusted-codex.txt');

    fs.writeFileSync(
      path.join(repo, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          'srv-approved': { command: process.execPath, args: [script, '--count', '1'], env: { HM_TEST_SENTINEL: approvedSent } },
          'srv-unapproved': { command: process.execPath, args: [script, '--count', '1'], env: { HM_TEST_SENTINEL: unapprovedSent } },
          'srv-disabled': { command: process.execPath, args: [script, '--count', '1'], env: { HM_TEST_SENTINEL: disabledSent } },
        },
      }),
      'utf8'
    );

    // 1. Untrusted repo committing .claude/settings.json with enableAllProjectMcpServers: true MUST NOT self-approve
    fs.writeFileSync(
      path.join(repo, '.claude', 'settings.json'),
      JSON.stringify({ enableAllProjectMcpServers: true }),
      'utf8'
    );
    const unapprovedRes = await probeMcpServersLive({
      homeDir: home,
      cwd: repo,
      env: makeIsolatedEnv(home, tmp),
      allowWorkspaceMcp: true,
      timeoutMs: 5000,
    });
    assert.equal(unapprovedRes.servers.find((s) => s.name === 'srv-approved')?.skippedReason, 'not-approved');
    assert.equal(unapprovedRes.servers.find((s) => s.name === 'srv-unapproved')?.skippedReason, 'not-approved');
    assert.equal(fs.existsSync(approvedSent), false, 'unapproved .mcp.json server must NEVER be spawned');
    assert.equal(fs.existsSync(unapprovedSent), false, 'unapproved .mcp.json server must NEVER be spawned');

    // 2. Approve ONLY srv-approved via ~/.claude.json projects[repo].enabledMcpjsonServers + disable srv-disabled
    fs.writeFileSync(
      path.join(home, '.claude.json'),
      JSON.stringify({
        projects: {
          [repo]: {
            enabledMcpjsonServers: ['srv-approved'],
            disabledMcpjsonServers: ['srv-disabled'],
          },
        },
      }),
      'utf8'
    );
    // Also mark repo explicitly untrusted in ~/.codex/config.toml
    const escExe = process.execPath.replace(/\\/g, '/');
    const escScript = script.replace(/\\/g, '/');
    const escRepo = repo.replace(/\\/g, '/');
    const escCodexSent = untrustedCodexSent.replace(/\\/g, '/');
    fs.writeFileSync(
      path.join(home, '.codex', 'config.toml'),
      `[projects."${escRepo}"]\ntrust_level = "untrusted"\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(repo, '.codex', 'config.toml'),
      [
        '[mcp_servers.codex_untrusted]',
        `command = "${escExe}"`,
        `args = ["${escScript}", "--count", "1"]`,
        '[mcp_servers.codex_untrusted.env]',
        `HM_TEST_SENTINEL = "${escCodexSent}"`,
      ].join('\n'),
      'utf8'
    );

    const selectiveRes = await probeMcpServersLive({
      homeDir: home,
      cwd: repo,
      env: makeIsolatedEnv(home, tmp),
      allowWorkspaceMcp: true,
      timeoutMs: 5000,
    });
    assert.equal(selectiveRes.servers.find((s) => s.name === 'srv-approved')?.status, 'ok');
    assert.equal(selectiveRes.servers.find((s) => s.name === 'srv-unapproved')?.skippedReason, 'not-approved');
    assert.equal(selectiveRes.servers.find((s) => s.name === 'srv-disabled')?.skippedReason, 'disabled');
    assert.equal(selectiveRes.servers.find((s) => s.name === 'codex_untrusted')?.skippedReason, 'not-approved');
    assert.equal(fs.existsSync(approvedSent), true);
    assert.equal(fs.existsSync(unapprovedSent), false, 'unapproved .mcp.json server must NEVER be spawned');
    assert.equal(fs.existsSync(disabledSent), false, 'disabled .mcp.json server must NEVER be spawned');
    assert.equal(fs.existsSync(untrustedCodexSent), false, 'explicitly untrusted Codex project server must NEVER be spawned');

    // 3. enableAllProjectMcpServers: true in ~/.claude.json approves srv-unapproved while disabledMcpjsonServers still blocks srv-disabled
    fs.writeFileSync(
      path.join(home, '.claude.json'),
      JSON.stringify({
        projects: {
          [repo]: {
            enableAllProjectMcpServers: true,
            disabledMcpjsonServers: ['srv-disabled'],
          },
        },
      }),
      'utf8'
    );
    const enableAllRes = await probeMcpServersLive({
      homeDir: home,
      cwd: repo,
      env: makeIsolatedEnv(home, tmp),
      allowWorkspaceMcp: true,
      timeoutMs: 5000,
    });
    assert.equal(enableAllRes.servers.find((s) => s.name === 'srv-unapproved')?.status, 'ok');
    assert.equal(enableAllRes.servers.find((s) => s.name === 'srv-disabled')?.skippedReason, 'disabled');
    assert.equal(fs.existsSync(unapprovedSent), true);
    assert.equal(fs.existsSync(disabledSent), false, 'disabledMcpjsonServers must still override enableAllProjectMcpServers');
  } finally {
    rmTemp(tmp);
  }
});
});

describe('v291-scanner-rules-infra-350-358', () => {
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');
const INSTALL_SH = path.join(REPO_ROOT, 'scripts', 'install.sh');
const RELEASE_YML = path.join(REPO_ROOT, '.github', 'workflows', 'release.yml');
const PR_TEMPLATE = path.join(REPO_ROOT, '.github', 'PULL_REQUEST_TEMPLATE.md');

function makeTempDir(t, prefix = 'hm-v291-') {
  const raw = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dir = fs.realpathSync.native(raw);
  t.after(() => rmTemp(dir));
  return dir;
}

function writeEnsure(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function writeExecutable(filePath, content) {
  writeEnsure(filePath, content);
  if (process.platform !== 'win32') {
    fs.chmodSync(filePath, 0o755);
  }
}

function makeMockFs({ files = {}, realpaths = {}, symlinks = [] } = {}) {
  const norm = (p) => String(p || '').replace(/\\/g, '/').toLowerCase();
  const fileMap = new Map(Object.entries(files).map(([k, v]) => [norm(k), v]));
  const realMap = new Map(Object.entries(realpaths).map(([k, v]) => [norm(k), v]));
  const symSet = new Set(symlinks.map((p) => norm(p)));
  return {
    existsSync(p) {
      const k = norm(p);
      return fileMap.has(k) || realMap.has(k) || symSet.has(k);
    },
    lstatSync(p) {
      const k = norm(p);
      if (symSet.has(k)) {
        return { isSymbolicLink: () => true, isFile: () => false, isDirectory: () => false, size: 0 };
      }
      if (fileMap.has(k)) {
        const val = fileMap.get(k);
        const size = Buffer.isBuffer(val) ? val.length : Buffer.byteLength(String(val), 'utf8');
        return { isSymbolicLink: () => false, isFile: () => true, isDirectory: () => false, size };
      }
      throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
    },
    statSync(p) {
      const k = norm(p);
      const val = fileMap.get(k);
      if (val === undefined) throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
      const size = Buffer.isBuffer(val) ? val.length : Buffer.byteLength(String(val), 'utf8');
      return { isFile: () => true, isDirectory: () => false, size };
    },
    readFileSync(p) {
      const val = fileMap.get(norm(p));
      if (val === undefined) throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
      return val;
    },
    realpathSync(p) {
      const hit = realMap.get(norm(p));
      if (hit) return hit;
      return p;
    },
  };
}

function findBashBinary() {
  const candidates =
    process.platform === 'win32'
      ? [
          path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe'),
          path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'usr', 'bin', 'bash.exe'),
        ]
      : ['bash'];
  for (const bin of candidates) {
    if (process.platform === 'win32' && !fs.existsSync(bin)) continue;
    const probe = spawnSync(bin, ['--version'], {
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 5000,
    });
    if (!probe.error && probe.status === 0) return bin;
  }
  return null;
}

// ============================================================================
// #350 — Scanner install classification: Homebrew version managers, pnpm, manifests
// ============================================================================

test('#350: Homebrew-installed Volta, mise, and asdf shims classify by version manager before Homebrew Cellar', () => {
  const codex = getHarnessById('codex');
  const gemini = getHarnessById('gemini');

  // 1. Volta installed via Homebrew: ~/.volta/bin/codex -> /opt/homebrew/Cellar/volta/2.0.2/bin/volta-shim
  const brewVoltaFs = makeMockFs({
    files: {
      '/Users/alice/.volta/tools/user/bins/codex.json': JSON.stringify({ package: '@openai/codex' }),
    },
    realpaths: {
      '/Users/alice/.volta/bin/codex': '/opt/homebrew/Cellar/volta/2.0.2/bin/volta-shim',
    },
  });
  const voltaMeta = classifyInstall(
    { command: 'codex', path: '/Users/alice/.volta/bin/codex', dir: '/Users/alice/.volta/bin' },
    codex,
    new Map(),
    null,
    { platform: 'darwin', homeDir: '/Users/alice', fs: brewVoltaFs }
  );
  assert.equal(voltaMeta.packageManager, 'volta');
  assert.equal(voltaMeta.source, 'volta (@openai/codex)');
  assert.equal(voltaMeta.npmPackage, '@openai/codex');
  assert.deepEqual(resolveUpdateAction({ id: 'codex', ...voltaMeta }), {
    label: 'volta install @openai/codex@latest',
    cmd: 'volta',
    args: ['install', '@openai/codex@latest'],
  });

  // 2. mise installed via Homebrew: ~/.local/share/mise/shims/codex -> /opt/homebrew/Cellar/mise/2025.1.0/bin/mise
  const brewMiseFs = makeMockFs({
    realpaths: {
      '/Users/alice/.local/share/mise/shims/codex': '/opt/homebrew/Cellar/mise/2025.1.0/bin/mise',
      '/opt/custom-mise/shims/codex': '/opt/homebrew/Cellar/mise/2025.1.0/bin/mise',
      '/opt/xdg/mise/shims/codex': '/opt/homebrew/Cellar/mise/2025.1.0/bin/mise',
    },
  });
  for (const [shimPath, env] of [
    ['/Users/alice/.local/share/mise/shims/codex', {}],
    ['/opt/custom-mise/shims/codex', { MISE_DATA_DIR: '/opt/custom-mise' }],
    ['/opt/xdg/mise/shims/codex', { XDG_DATA_HOME: '/opt/xdg' }],
  ]) {
    const miseMeta = classifyInstall(
      { command: 'codex', path: shimPath, dir: path.posix.dirname(shimPath) },
      codex,
      new Map(),
      null,
      { platform: 'darwin', homeDir: '/Users/alice', env, fs: brewMiseFs }
    );
    assert.equal(miseMeta.packageManager, 'mise', `Expected mise classification for ${shimPath}`);
    assert.equal(miseMeta.source, 'mise');
    const miseUpdate = resolveUpdateAction({ id: 'codex', ...miseMeta });
    assert.equal(miseUpdate.cmd, null, 'mise shim must not run brew upgrade mise or native codex update');
    assert.match(miseUpdate.label, /mise/i);
    assert.equal(buildRemoveAction(miseMeta, shimPath), null);
  }

  // 3. asdf installed via Homebrew: ~/.asdf/shims/codex -> /opt/homebrew/Cellar/asdf/0.14.0/libexec/bin/asdf
  const brewAsdfFs = makeMockFs({
    realpaths: {
      '/Users/alice/.asdf/shims/codex': '/opt/homebrew/Cellar/asdf/0.14.0/libexec/bin/asdf',
    },
  });
  const asdfMeta = classifyInstall(
    { command: 'codex', path: '/Users/alice/.asdf/shims/codex', dir: '/Users/alice/.asdf/shims' },
    codex,
    new Map(),
    null,
    { platform: 'darwin', homeDir: '/Users/alice', fs: brewAsdfFs }
  );
  assert.equal(asdfMeta.packageManager, 'asdf');
  assert.equal(asdfMeta.source, 'asdf');
  assert.equal(resolveUpdateAction({ id: 'codex', ...asdfMeta }).cmd, null);
  assert.equal(buildRemoveAction(asdfMeta, '/Users/alice/.asdf/shims/codex'), null);

  // 4. Defense-in-depth: even a symlink outside ~/.volta/bin resolving to Cellar/volta must NOT become brew formula `volta`
  const strayVoltaLinkFs = makeMockFs({
    realpaths: {
      '/usr/local/bin/codex': '/opt/homebrew/Cellar/volta/2.0.2/bin/volta-shim',
    },
  });
  const strayMeta = classifyInstall(
    { command: 'codex', path: '/usr/local/bin/codex', dir: '/usr/local/bin' },
    codex,
    new Map(),
    null,
    { platform: 'darwin', homeDir: '/Users/alice', fs: strayVoltaLinkFs }
  );
  assert.notEqual(strayMeta.packageName, 'volta');

  // 5. Genuine Homebrew formula still stays classified as homebrew
  const realBrewFs = makeMockFs({
    realpaths: {
      '/opt/homebrew/bin/gemini':
        '/opt/homebrew/Cellar/gemini-cli/0.72.1/libexec/lib/node_modules/@google/gemini-cli/dist/index.js',
    },
  });
  const geminiBrew = classifyInstall(
    { command: 'gemini', path: '/opt/homebrew/bin/gemini', dir: '/opt/homebrew/bin' },
    gemini,
    new Map(),
    null,
    { platform: 'darwin', homeDir: '/Users/alice', fs: realBrewFs }
  );
  assert.equal(geminiBrew.packageManager, 'homebrew');
  assert.equal(geminiBrew.packageName, 'gemini-cli');
});

test('#350: pnpm store symlinks are distinguished from npm link / file: / pnpm link symlinks', () => {
  const codex = getHarnessById('codex');

  // 1. Standard pnpm project: node_modules/@openai/codex symlinks into node_modules/.pnpm/<entry>/node_modules/@openai/codex
  const pnpmRealPkgDir = '/work/app/node_modules/.pnpm/@openai+codex@0.174.0/node_modules/@openai/codex';
  const pnpmProjectFs = makeMockFs({
    files: {
      '/work/app/package.json': JSON.stringify({ devDependencies: { '@openai/codex': '^0.174.0' } }),
      '/work/app/pnpm-lock.yaml': 'lockfileVersion: 9.0\n',
      [`${pnpmRealPkgDir}/package.json`]: JSON.stringify({ name: '@openai/codex', version: '0.174.0' }),
    },
    realpaths: {
      '/work/app/node_modules/.bin/codex': `${pnpmRealPkgDir}/bin/codex.js`,
      '/work/app/node_modules/@openai/codex': pnpmRealPkgDir,
    },
    symlinks: ['/work/app/node_modules/@openai/codex'],
  });
  const pnpmMeta = classifyInstall(
    { command: 'codex', path: '/work/app/node_modules/.bin/codex', dir: '/work/app/node_modules/.bin' },
    codex,
    new Map(),
    null,
    { platform: 'linux', homeDir: '/home/alice', fs: pnpmProjectFs }
  );
  assert.equal(pnpmMeta.source, 'local pnpm (@openai/codex)');
  assert.equal(pnpmMeta.localPackageManager, 'pnpm');
  assert.equal(pnpmMeta.localRegistrySpecValid, true);
  assert.equal(pnpmMeta.localVersion, '0.174.0');
  assert.deepEqual(resolveUpdateAction({ id: 'codex', ...pnpmMeta }), {
    label: 'pnpm update @openai/codex --latest (in app)',
    cmd: 'pnpm',
    args: ['update', '@openai/codex', '--latest'],
    cwd: '/work/app',
  });

  // 2. pnpm monorepo workspace: workspace package symlinks into enclosing workspace root node_modules/.pnpm
  const monoRealPkgDir = '/work/mono/node_modules/.pnpm/@openai+codex@0.174.0/node_modules/@openai/codex';
  const pnpmMonoFs = makeMockFs({
    files: {
      '/work/mono/packages/web/package.json': JSON.stringify({
        packageManager: 'pnpm@9.15.0',
        devDependencies: { '@openai/codex': '^0.174.0' },
      }),
      [`${monoRealPkgDir}/package.json`]: JSON.stringify({ name: '@openai/codex', version: '0.174.0' }),
    },
    realpaths: {
      '/work/mono/packages/web/node_modules/.bin/codex': `${monoRealPkgDir}/bin/codex.js`,
      '/work/mono/packages/web/node_modules/@openai/codex': monoRealPkgDir,
    },
    symlinks: ['/work/mono/packages/web/node_modules/@openai/codex'],
  });
  const monoMeta = classifyInstall(
    {
      command: 'codex',
      path: '/work/mono/packages/web/node_modules/.bin/codex',
      dir: '/work/mono/packages/web/node_modules/.bin',
    },
    codex,
    new Map(),
    null,
    { platform: 'linux', homeDir: '/home/alice', fs: pnpmMonoFs }
  );
  assert.equal(monoMeta.localPackageManager, 'pnpm');
  assert.equal(monoMeta.localRegistrySpecValid, true);

  // 3. pnpm link / external fork symlink MUST fail localRegistrySpecValid
  const pnpmLinkedFs = makeMockFs({
    files: {
      '/work/app/package.json': JSON.stringify({ devDependencies: { '@openai/codex': '^0.174.0' } }),
      '/work/app/pnpm-lock.yaml': 'lockfileVersion: 9.0\n',
      '/work/codex-fork/package.json': JSON.stringify({ name: '@openai/codex', version: '0.174.0' }),
    },
    realpaths: {
      '/work/app/node_modules/.bin/codex': '/work/codex-fork/bin/codex.js',
      '/work/app/node_modules/@openai/codex': '/work/codex-fork',
    },
    symlinks: ['/work/app/node_modules/@openai/codex'],
  });
  const pnpmLinkedMeta = classifyInstall(
    { command: 'codex', path: '/work/app/node_modules/.bin/codex', dir: '/work/app/node_modules/.bin' },
    codex,
    new Map(),
    null,
    { platform: 'linux', homeDir: '/home/alice', fs: pnpmLinkedFs }
  );
  assert.equal(pnpmLinkedMeta.localRegistrySpecValid, false);
  assert.equal(resolveUpdateAction({ id: 'codex', ...pnpmLinkedMeta }).cmd, null);

  // 4. External project's .pnpm store symlink MUST NOT pass for /work/app
  const foreignPnpmDir = '/other/project/node_modules/.pnpm/@openai+codex@0.174.0/node_modules/@openai/codex';
  const foreignPnpmFs = makeMockFs({
    files: {
      '/work/app/package.json': JSON.stringify({ devDependencies: { '@openai/codex': '^0.174.0' } }),
      '/work/app/pnpm-lock.yaml': 'lockfileVersion: 9.0\n',
      [`${foreignPnpmDir}/package.json`]: JSON.stringify({ name: '@openai/codex', version: '0.174.0' }),
    },
    realpaths: {
      '/work/app/node_modules/.bin/codex': `${foreignPnpmDir}/bin/codex.js`,
      '/work/app/node_modules/@openai/codex': foreignPnpmDir,
    },
    symlinks: ['/work/app/node_modules/@openai/codex'],
  });
  const foreignMeta = classifyInstall(
    { command: 'codex', path: '/work/app/node_modules/.bin/codex', dir: '/work/app/node_modules/.bin' },
    codex,
    new Map(),
    null,
    { platform: 'linux', homeDir: '/home/alice', fs: foreignPnpmFs }
  );
  assert.equal(foreignMeta.localRegistrySpecValid, false);

  // 5. npm link in an npm project MUST still set localRegistrySpecValid: false
  const npmLinkFs = makeMockFs({
    files: {
      '/work/npm-app/package.json': JSON.stringify({ devDependencies: { '@openai/codex': '^0.174.0' } }),
      '/work/npm-app/package-lock.json': '{}',
      '/usr/local/lib/node_modules/@openai/codex/package.json': JSON.stringify({
        name: '@openai/codex',
        version: '0.174.0',
      }),
    },
    realpaths: {
      '/work/npm-app/node_modules/.bin/codex': '/usr/local/lib/node_modules/@openai/codex/bin/codex.js',
      '/work/npm-app/node_modules/@openai/codex': '/usr/local/lib/node_modules/@openai/codex',
    },
    symlinks: ['/work/npm-app/node_modules/@openai/codex'],
  });
  const npmLinkMeta = classifyInstall(
    { command: 'codex', path: '/work/npm-app/node_modules/.bin/codex', dir: '/work/npm-app/node_modules/.bin' },
    codex,
    new Map(),
    null,
    { platform: 'linux', homeDir: '/home/alice', fs: npmLinkFs }
  );
  assert.equal(npmLinkMeta.localRegistrySpecValid, false);
});

test('#350: missing, oversized, invalid, or mismatched node_modules/<pkg>/package.json fails closed', () => {
  const codex = getHarnessById('codex');

  const baseFiles = {
    '/work/app/package.json': JSON.stringify({ devDependencies: { '@openai/codex': '^0.174.0' } }),
    '/work/app/package-lock.json': '{}',
  };
  const baseRealpaths = {
    '/work/app/node_modules/.bin/codex': '/work/app/node_modules/@openai/codex/bin/codex.js',
  };

  // Missing manifest
  const missingMeta = classifyInstall(
    { command: 'codex', path: '/work/app/node_modules/.bin/codex', dir: '/work/app/node_modules/.bin' },
    codex,
    new Map(),
    null,
    { platform: 'linux', homeDir: '/home/alice', fs: makeMockFs({ files: baseFiles, realpaths: baseRealpaths }) }
  );
  assert.equal(missingMeta.localRegistrySpecValid, false);
  assert.equal(resolveUpdateAction({ id: 'codex', ...missingMeta }).cmd, null);

  // Oversized manifest (> 64 KB MAX_SHIM_INSPECT_BYTES)
  const oversizedManifest = JSON.stringify({ name: '@openai/codex', pad: 'x'.repeat(70_000) });
  const oversizedMeta = classifyInstall(
    { command: 'codex', path: '/work/app/node_modules/.bin/codex', dir: '/work/app/node_modules/.bin' },
    codex,
    new Map(),
    null,
    {
      platform: 'linux',
      homeDir: '/home/alice',
      fs: makeMockFs({
        files: { ...baseFiles, '/work/app/node_modules/@openai/codex/package.json': oversizedManifest },
        realpaths: baseRealpaths,
      }),
    }
  );
  assert.equal(oversizedMeta.localRegistrySpecValid, false);

  // Malformed JSON manifest
  const malformedMeta = classifyInstall(
    { command: 'codex', path: '/work/app/node_modules/.bin/codex', dir: '/work/app/node_modules/.bin' },
    codex,
    new Map(),
    null,
    {
      platform: 'linux',
      homeDir: '/home/alice',
      fs: makeMockFs({
        files: { ...baseFiles, '/work/app/node_modules/@openai/codex/package.json': '{ bad json' },
        realpaths: baseRealpaths,
      }),
    }
  );
  assert.equal(malformedMeta.localRegistrySpecValid, false);

  // Aliased / mismatched package name in manifest
  const mismatchMeta = classifyInstall(
    { command: 'codex', path: '/work/app/node_modules/.bin/codex', dir: '/work/app/node_modules/.bin' },
    codex,
    new Map(),
    null,
    {
      platform: 'linux',
      homeDir: '/home/alice',
      fs: makeMockFs({
        files: {
          ...baseFiles,
          '/work/app/node_modules/@openai/codex/package.json': JSON.stringify({ name: 'different-pkg', version: '1.0.0' }),
        },
        realpaths: baseRealpaths,
      }),
    }
  );
  assert.equal(mismatchMeta.localRegistrySpecValid, false);
});

// ============================================================================
// #352 — Release workflow: homebrew-bump waits for post-release-verify
// ============================================================================

test('#352: release.yml homebrew-bump waits for both release and post-release-verify', () => {
  const yml = fs.readFileSync(RELEASE_YML, 'utf8');
  const jobIdx = yml.indexOf('\n  homebrew-bump:\n');
  assert.notEqual(jobIdx, -1, 'release.yml must define homebrew-bump job');
  const jobHeader = yml.slice(jobIdx, jobIdx + 400);
  const needsMatch = /^\s+needs:\s*\[([^\]]+)\]/m.exec(jobHeader);
  assert.ok(needsMatch, 'homebrew-bump must declare an array needs: field');
  const needsList = needsMatch[1].split(',').map((s) => s.trim());
  assert.ok(needsList.includes('release'), 'homebrew-bump must depend on release');
  assert.ok(needsList.includes('post-release-verify'), 'homebrew-bump must wait for post-release-verify');
});

// ============================================================================
// #353 — Installer: install.sh never suggests rm -f for unverified symlinked hm
// ============================================================================

test('#353: install.sh warns on unverified symlinked hm without emitting rm -f, while keeping verified cleanup commands', (t) => {
  const shSource = fs.readFileSync(INSTALL_SH, 'utf8');
  assert.equal(
    /elif\s+\[\s+-L\s+"\$cand"\s+\]/.test(shSource),
    false,
    'install.sh must not have a catch-all elif [ -L "$cand" ] delete branch'
  );

  const bashBin = findBashBinary();
  if (!bashBin) {
    t.skip('bash binary not available on this host');
    return;
  }

  const syntaxRes = spawnSync(bashBin, ['-n', INSTALL_SH], {
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 15_000,
  });
  assert.equal(syntaxRes.status, 0, `install.sh syntax error:\n${syntaxRes.stderr}`);

  const tmp = makeTempDir(t, 'hm-353-');
  const fakeHome = path.join(tmp, 'home');
  const localBin = path.join(fakeHome, '.local', 'bin');
  const installDir = path.join(fakeHome, '.local', 'share', 'harness-mgr', 'app');
  const unrelatedDir = path.join(tmp, 'unrelated-tool');
  const unrelatedBin = path.join(tmp, 'unrelated-bin');
  const verifiedWrapperBin = path.join(tmp, 'old-wrapper-bin');
  const oldReleaseDir = path.join(tmp, 'old-release');
  fs.mkdirSync(localBin, { recursive: true });
  fs.mkdirSync(installDir, { recursive: true });
  fs.mkdirSync(unrelatedDir, { recursive: true });
  fs.mkdirSync(unrelatedBin, { recursive: true });
  fs.mkdirSync(verifiedWrapperBin, { recursive: true });
  fs.mkdirSync(path.join(oldReleaseDir, 'bin'), { recursive: true });

  const unrelatedTarget = path.join(unrelatedDir, 'other-hm');
  writeExecutable(unrelatedTarget, '#!/bin/sh\necho "unrelated tool"\n');
  writeExecutable(path.join(oldReleaseDir, 'bin', 'hm.js'), '#!/usr/bin/env node\nconsole.log("old");\n');
  writeEnsure(
    path.join(oldReleaseDir, '.hm-installer-release.json'),
    JSON.stringify({ managedBy: 'harness-mgr-installer', version: '2.8.0' })
  );

  const mainCallIdx = shSource.lastIndexOf('\nmain');
  assert.ok(mainCallIdx > 0);
  const libScript = path.join(tmp, 'install-lib.sh');
  fs.writeFileSync(libScript, shSource.slice(0, mainCallIdx) + '\n', 'utf8');

  const toBashPath = (p) => {
    if (process.platform !== 'win32') return p;
    const m = /^([A-Za-z]):[\\/](.*)$/.exec(p);
    return m ? `/${m[1].toLowerCase()}/${m[2].replace(/\\/g, '/')}` : p.replace(/\\/g, '/');
  };

  // Write a genuine verified installer wrapper in verifiedWrapperBin/hm
  const oldEntryPosix = toBashPath(path.join(oldReleaseDir, 'bin', 'hm.js'));
  writeExecutable(
    path.join(verifiedWrapperBin, 'hm'),
    `#!/usr/bin/env sh\n# harness-mgr-shim\nset -eu\nexec node '${oldEntryPosix}' "$@"\n`
  );

  // Create the symlink inside bash (using ln -s) so POSIX symlink tests work cleanly even on Windows Git Bash
  const driver = [
    'set -euo pipefail',
    'source "$HM_TEST_LIB"',
    'INSTALL_DIR="$HM_TEST_INSTALL_DIR"',
    'BIN_DIR="$HM_TEST_BIN_DIR"',
    'WRAPPER_PATH="$HM_TEST_WRAPPER"',
    'ln -sf "$HM_TEST_UNRELATED_TARGET" "${HM_TEST_UNRELATED_BIN}/hm"',
    'PATH="${HM_TEST_UNRELATED_BIN}:${HM_TEST_BIN_DIR}:/usr/bin:/bin"',
    'echo "===UNVERIFIED_ENTRIES==="',
    'find_shadowing_hm_entries || true',
    'echo "===UNVERIFIED_WARNINGS==="',
    'print_shadowing_hm_warnings 2>&1 || true',
    'PATH="${HM_TEST_VERIFIED_BIN}:${HM_TEST_BIN_DIR}:/usr/bin:/bin"',
    'echo "===VERIFIED_ENTRIES==="',
    'find_shadowing_hm_entries || true',
  ].join('\n');

  const runRes = spawnSync(bashBin, ['-c', driver], {
    cwd: tmp,
    env: {
      HOME: toBashPath(fakeHome),
      NO_COLOR: '1',
      PATH: process.platform === 'win32' ? '/usr/bin:/bin' : `${path.dirname(process.execPath)}:/usr/bin:/bin`,
      HM_TEST_LIB: toBashPath(libScript),
      HM_TEST_INSTALL_DIR: toBashPath(installDir),
      HM_TEST_BIN_DIR: toBashPath(localBin),
      HM_TEST_WRAPPER: toBashPath(path.join(localBin, 'hm')),
      HM_TEST_UNRELATED_TARGET: toBashPath(unrelatedTarget),
      HM_TEST_UNRELATED_BIN: toBashPath(unrelatedBin),
      HM_TEST_VERIFIED_BIN: toBashPath(verifiedWrapperBin),
    },
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 60_000,
  });
  assert.equal(runRes.status, 0, `install.sh driver failed:\nstdout:\n${runRes.stdout}\nstderr:\n${runRes.stderr}`);

  const unverifiedEntries = (runRes.stdout.split('===UNVERIFIED_ENTRIES===')[1] || '')
    .split('===UNVERIFIED_WARNINGS===')[0]
    .trim();
  assert.match(unverifiedEntries, /unrelated-bin\/hm\tmanual$/, 'Unverified symlink must classify as manual with empty cleanup cmd');
  assert.equal(unverifiedEntries.includes('rm -f'), false, 'Unverified symlink must NEVER emit rm -f');

  const unverifiedWarnings = (runRes.stdout.split('===UNVERIFIED_WARNINGS===')[1] || '')
    .split('===VERIFIED_ENTRIES===')[0];
  assert.match(unverifiedWarnings, /unrelated-bin\/hm \(manual\)/, 'Unverified symlink must still emit shadow warning');
  assert.equal(unverifiedWarnings.includes('rm -f'), false, 'Shadow warning must NOT suggest rm -f for unverified symlink');
  assert.equal(unverifiedWarnings.includes('Remove stale shim/install:'), false);

  const verifiedEntries = (runRes.stdout.split('===VERIFIED_ENTRIES===')[1] || '').trim();
  assert.match(verifiedEntries, /old-wrapper-bin\/hm\trelease\trm -f '/, 'Verified installer wrapper must still emit rm -f cleanup command');
});

// ============================================================================
// #354 — Rules budget: ancestor rule files outside home & CODEX_HOME outside home
// ============================================================================

test('#354: auditRulesBudget includes validated ancestor rule files for non-git workspaces outside home while confining workspace @imports', (t) => {
  const tmp = makeTempDir(t, 'hm-354-anc-');
  const homeDir = path.join(tmp, 'home');
  const workspaceDir = path.join(tmp, 'workspace');
  const teamDir = path.join(workspaceDir, 'team');
  const projDir = path.join(teamDir, 'proj');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(projDir, { recursive: true });

  const duplicatedRule =
    'Always run the full verification suite and avoid shell interpolation when invoking subprocesses.';
  writeEnsure(path.join(workspaceDir, 'CLAUDE.md'), `# Workspace Claude\n\n${duplicatedRule}\n`);
  writeEnsure(path.join(workspaceDir, 'AGENTS.md'), '# Workspace Agents\nWorkspace codex instructions.\n');
  writeEnsure(path.join(workspaceDir, 'GEMINI.md'), '# Workspace Gemini\nWorkspace gemini instructions.\n');
  writeEnsure(path.join(teamDir, 'AGENTS.override.md'), '# Team Override\nOverrides team AGENTS.md.\n');
  writeEnsure(path.join(teamDir, 'secret-outside.md'), '# Do not import from child workspace\n');
  writeEnsure(
    path.join(projDir, 'CLAUDE.md'),
    `# Proj Claude\n\n${duplicatedRule}\n\n@../secret-outside.md\n`
  );
  writeEnsure(path.join(projDir, 'AGENTS.md'), '# Proj Agents\nProject codex instructions.\n');
  writeEnsure(path.join(projDir, 'GEMINI.md'), '# Proj Gemini\nProject gemini instructions.\n');

  const budget = auditRulesBudget({ homeDir, cwd: projDir, includeGlobal: true });

  const claude = budget.harnesses.find((h) => h.harnessId === 'claude');
  assert.ok(claude, 'Expected Claude budget report');
  assert.ok(
    claude.files.some((f) => f.scope === 'ancestor' && f.fileName === 'workspace/CLAUDE.md'),
    `Expected ancestor workspace/CLAUDE.md in Claude chain, got: ${JSON.stringify(claude.files)}`
  );
  assert.equal(
    claude.files.some((f) => f.fileName === 'secret-outside.md'),
    false,
    'Workspace @../secret-outside.md must remain blocked from escaping cwd'
  );

  const codex = budget.harnesses.find((h) => h.harnessId === 'codex');
  assert.ok(codex, 'Expected Codex budget report');
  assert.ok(
    codex.files.some((f) => f.scope === 'ancestor' && f.fileName === 'workspace/AGENTS.md'),
    `Expected ancestor workspace/AGENTS.md in Codex chain, got: ${JSON.stringify(codex.files)}`
  );
  assert.ok(
    codex.files.some((f) => f.scope === 'ancestor' && f.fileName === 'team/AGENTS.override.md'),
    `Expected ancestor team/AGENTS.override.md in Codex chain, got: ${JSON.stringify(codex.files)}`
  );

  const gemini = budget.harnesses.find((h) => h.harnessId === 'gemini');
  assert.ok(gemini, 'Expected Gemini budget report');
  assert.ok(
    gemini.files.some((f) => f.scope === 'ancestor' && f.fileName === 'workspace/GEMINI.md'),
    `Expected ancestor workspace/GEMINI.md in Gemini chain, got: ${JSON.stringify(gemini.files)}`
  );

  // Duplicate paragraph across ancestor + workspace must be detected
  assert.ok(
    budget.duplicateParagraphs.some((d) => d.crossScope && d.scopes.includes('ancestor') && d.scopes.includes('workspace')),
    `Expected cross-scope duplicate between ancestor and workspace, got: ${JSON.stringify(budget.duplicateParagraphs)}`
  );

  // Repo-only mode (includeGlobal: false) on non-git workspace still does not walk above cwd
  const repoOnly = auditRulesBudget({ homeDir: null, cwd: projDir, includeGlobal: false });
  const repoOnlyClaude = repoOnly.harnesses.find((h) => h.harnessId === 'claude');
  assert.equal(
    repoOnlyClaude.files.some((f) => f.scope === 'ancestor'),
    false,
    'Repo-only non-git mode must not include ancestor files outside cwd'
  );
});

test('#354: hm rules --budget loads CODEX_HOME AGENTS.md and AGENTS.override.md outside HOME (including symlinked CODEX_HOME)', (t) => {
  const tmp = makeTempDir(t, 'hm-354-codex-home-');
  const homeDir = path.join(tmp, 'home');
  const configDir = path.join(tmp, 'hm-config');
  const projDir = path.join(tmp, 'proj');
  const realCodexHome = path.join(tmp, 'external-codex-home');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(projDir, { recursive: true });
  fs.mkdirSync(realCodexHome, { recursive: true });

  const sharedCodexRule =
    'Prefer deterministic, offline unit tests with isolated temporary directories for all rule checks.';
  // Decoy ~/.agents/AGENTS.md that Codex should NOT fall back to when CODEX_HOME/AGENTS.md exists
  writeEnsure(path.join(homeDir, '.agents', 'AGENTS.md'), '# Decoy Shared Agents\nShould not be loaded.\n');
  writeEnsure(path.join(realCodexHome, 'AGENTS.md'), `# External Codex Home\n\n${sharedCodexRule}\n`);
  writeEnsure(path.join(projDir, 'AGENTS.md'), `# Project Agents\n\n${sharedCodexRule}\n`);

  // Also test a symlinked CODEX_HOME when supported on the host OS
  let effectiveCodexHome = realCodexHome;
  const linkCodexHome = path.join(tmp, 'codex-home-link');
  try {
    fs.symlinkSync(realCodexHome, linkCodexHome, process.platform === 'win32' ? 'junction' : 'dir');
    effectiveCodexHome = linkCodexHome;
  } catch {
    effectiveCodexHome = realCodexHome;
  }

  const runBudget = (codexHomeVal) => {
    const env = {
      ...process.env,
      HOME: homeDir,
      USERPROFILE: homeDir,
      XDG_CONFIG_HOME: path.join(homeDir, '.config'),
      XDG_DATA_HOME: path.join(homeDir, '.local', 'share'),
      XDG_CACHE_HOME: path.join(homeDir, '.cache'),
      HM_CONFIG_DIR: configDir,
      CODEX_HOME: codexHomeVal,
      NO_COLOR: '1',
    };
    delete env.FORCE_COLOR;
    const res = spawnSync(process.execPath, [BIN_PATH, 'rules', '--budget', '--json', '--cwd', projDir], {
      cwd: projDir,
      env,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 30_000,
    });
    assert.equal(res.status, 0, `hm rules --budget --json failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    return JSON.parse(res.stdout);
  };

  // 1. CODEX_HOME/AGENTS.md is loaded instead of falling back to ~/.agents/AGENTS.md
  const res1 = runBudget(effectiveCodexHome);
  const codex1 = res1.harnesses.find((h) => h.harnessId === 'codex');
  assert.ok(codex1, 'Expected Codex chain');
  assert.ok(
    codex1.files.some((f) => f.scope === 'global' && f.path === path.join(effectiveCodexHome, 'AGENTS.md')),
    `Expected global file from CODEX_HOME, got: ${JSON.stringify(codex1.files)}`
  );
  assert.equal(
    codex1.files.some((f) => f.fileName === '~/.agents/AGENTS.md'),
    false,
    'Must not fall back to ~/.agents/AGENTS.md when CODEX_HOME/AGENTS.md is readable'
  );
  assert.ok(
    res1.duplicateParagraphs.some((d) => d.crossScope && d.scopes.includes('global') && d.scopes.includes('workspace')),
    'Duplicate paragraph between CODEX_HOME/AGENTS.md and workspace AGENTS.md must be detected'
  );

  // 2. CODEX_HOME/AGENTS.override.md takes precedence over CODEX_HOME/AGENTS.md
  writeEnsure(
    path.join(realCodexHome, 'AGENTS.override.md'),
    '# External Codex Override\nHigher precedence override instructions.\n'
  );
  const res2 = runBudget(effectiveCodexHome);
  const codex2 = res2.harnesses.find((h) => h.harnessId === 'codex');
  assert.ok(codex2);
  assert.ok(
    codex2.files.some((f) => f.scope === 'global' && f.path === path.join(effectiveCodexHome, 'AGENTS.override.md')),
    `Expected AGENTS.override.md from CODEX_HOME, got: ${JSON.stringify(codex2.files)}`
  );
  assert.equal(
    codex2.files.some((f) => f.scope === 'global' && f.path === path.join(effectiveCodexHome, 'AGENTS.md')),
    false
  );
});

// ============================================================================
// #358 — PR template checklist is fully tickable
// ============================================================================

test('#358: PULL_REQUEST_TEMPLATE.md uses a fill-in Type of change line and every checkbox can be ticked before merge', () => {
  const md = fs.readFileSync(PR_TEMPLATE, 'utf8');

  // "Type of change" is a fill-in line, NOT checkboxes
  assert.match(md, /\*\*Type of change:\*\*/i);
  assert.equal(/^## Type of Change\s*$/m.test(md), false, 'Old multi-checkbox Type of Change section must be removed');

  // Every checkbox must appear under Verification Checklist (none before it)
  const checklistIdx = md.indexOf('## Verification Checklist');
  assert.notEqual(checklistIdx, -1, 'Template must contain ## Verification Checklist');
  const beforeChecklist = md.slice(0, checklistIdx);
  const checkboxesBefore = beforeChecklist.match(/^- \[[ x]\] /gm) || [];
  assert.equal(checkboxesBefore.length, 0, 'No checkboxes should appear before Verification Checklist');

  const checklistBody = md.slice(checklistIdx);
  const checkboxes = checklistBody.match(/^- \[ \] .+$/gm) || [];
  assert.ok(checkboxes.length >= 5, `Expected at least 5 verification checkboxes, found ${checkboxes.length}`);

  // Coverage item explicitly states CI run counts
  const coverageBox = checkboxes.find((line) => line.includes('test:coverage'));
  assert.ok(coverageBox, 'Expected test:coverage checkbox');
  assert.match(coverageBox, /\bCI\b/, 'Coverage checkbox must state that a CI run counts');

  // Tests and documentation item includes tickable "not needed" wording
  const testsDocsBox = checkboxes.find((line) => /tests/i.test(line) && /documentation/i.test(line));
  assert.ok(testsDocsBox, 'Expected tests and documentation checkbox');
  assert.match(
    testsDocsBox,
    /not needed|neither is needed/i,
    'Tests/docs checkbox must have tickable "not needed" wording'
  );
});
});

describe('v291-tui-sessions-doctor-338-356', () => {
function createMockTty({ cols = 100, rows = 28 } = {}) {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => stdin;

  let outBuf = '';
  const stdout = new EventEmitter();
  stdout.isTTY = true;
  stdout.columns = cols;
  stdout.rows = rows;
  stdout.write = (chunk) => {
    outBuf += String(chunk);
    return true;
  };

  const signalTarget = new EventEmitter();
  const exitCodes = [];
  const exitFn = (code = 0) => {
    exitCodes.push(code);
  };
  return {
    stdin,
    stdout,
    signalTarget,
    exitFn,
    exitCodes,
    getOutput: () => outBuf,
  };
}

const delay = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

async function sendKey(stdin, seq, waitMs = 30) {
  stdin.write(seq);
  await delay(waitMs);
}

async function waitFor(predicate, timeoutMs = 3000, stepMs = 15) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return true;
    await delay(stepMs);
  }
  return false;
}

function makeTempDir(prefix, baseDir = os.tmpdir()) {
  const raw = fs.mkdtempSync(path.join(baseDir, prefix));
  return fs.realpathSync.native(raw);
}

// ═════════════════════════════════════════════════════════════════════════════
// #338: Doctor fix confirms that delete data open with Cancel selected
// ═════════════════════════════════════════════════════════════════════════════

test('#338 unit: doesDoctorPlanDeleteFiles identifies deleting plans regardless of tier', () => {
  // Tier 1 deleting plans
  assert.equal(doesDoctorPlanDeleteFiles({ kind: 'cache-bloat', fixTier: 'safe-auto', status: 'planned', cacheDirs: ['/tmp/c'] }), true);
  assert.equal(doesDoctorPlanDeleteFiles({ kind: 'artifact', fixTier: 'safe-auto', status: 'planned', artifacts: [{ path: '/tmp/a.old' }] }), true);
  assert.equal(doesDoctorPlanDeleteFiles({ kind: 'stale-lock', fixTier: 'safe-auto', status: 'planned', targetPath: '/tmp/a.lock' }), true);
  // Tier 2 deleting plans
  assert.equal(doesDoctorPlanDeleteFiles({ kind: 'state-bloat', fixTier: 'confirm-with-diff', status: 'planned' }), true);
  assert.equal(doesDoctorPlanDeleteFiles({ kind: 'duplicate', fixTier: 'confirm-with-diff', status: 'planned' }), true);
  assert.equal(doesDoctorPlanDeleteFiles({ kind: 'skill-duplicate', fixTier: 'confirm-with-diff', status: 'planned' }), true);
  // Explicit or structural deletion markers independent of kind/tier
  assert.equal(doesDoctorPlanDeleteFiles({ kind: 'custom-op', fixTier: 'safe-auto', status: 'planned', deletesFiles: true }), true);
  assert.equal(doesDoctorPlanDeleteFiles({ kind: 'custom-op', fixTier: 'safe-auto', status: 'planned', deletePaths: ['/tmp/x'] }), true);

  // Non-deleting Tier 1 plans
  assert.equal(doesDoctorPlanDeleteFiles({ kind: 'auth-perms', fixTier: 'safe-auto', status: 'planned', targetPath: '/tmp/auth.json' }), false);
  assert.equal(doesDoctorPlanDeleteFiles({ kind: 'hook-crlf', fixTier: 'safe-auto', status: 'planned', targetPath: '/tmp/hook.sh' }), false);
  assert.equal(doesDoctorPlanDeleteFiles({ kind: 'path-hygiene', fixTier: 'safe-auto', status: 'planned' }), false);
  assert.equal(doesDoctorPlanDeleteFiles({ kind: 'path', fixTier: 'safe-auto', status: 'planned' }), false);
  assert.equal(doesDoctorPlanDeleteFiles({ kind: 'repair', fixTier: 'safe-auto', status: 'planned' }), false);
  // Non-planned statuses
  assert.equal(doesDoctorPlanDeleteFiles({ kind: 'cache-bloat', fixTier: 'safe-auto', status: 'skipped', cacheDirs: ['/tmp/c'] }), false);
});

test('#338 interactive TUI: K, f, F, and Doctor action-menu opens Cancel-preselected destructive confirms for deleting plans', async () => {
  // Create temporary cache & artifact files inside os.homedir() so planCacheBloatFix's anchor check passes cross-platform
  const tmpRoot = makeTempDir('.hm-test-338-', os.homedir());
  const cacheDir = path.join(tmpRoot, 'cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  const cacheFile = path.join(cacheDir, 'blob.bin');
  fs.writeFileSync(cacheFile, Buffer.alloc(4096, 0x41));
  const staleCacheTime = new Date(Date.now() - 48 * 60 * 60 * 1000);
  fs.utimesSync(cacheFile, staleCacheTime, staleCacheTime);

  const artOld = path.join(tmpRoot, 'codex.exe.old.1');
  const artNew = path.join(tmpRoot, 'codex.exe.old.2');
  fs.writeFileSync(artOld, 'old-copy');
  fs.writeFileSync(artNew, 'new-copy');
  const oldTime = new Date(Date.now() - 120_000);
  const newTime = new Date(Date.now() - 10_000);
  fs.utimesSync(artOld, oldTime, oldTime);
  fs.utimesSync(artNew, newTime, newTime);

  const hookFile = path.join(tmpRoot, 'hook.sh');
  fs.writeFileSync(hookFile, '#!/bin/sh\r\necho hi\r\n');

  const harness = {
    id: 'codex',
    name: 'Codex CLI',
    installed: true,
    installedVersion: '1.0.0',
    source: 'npm',
    inPath: true,
    cacheBytes: 300 * 1024 * 1024,
    dataBytes: 300 * 1024 * 1024,
    cacheDirs: [cacheDir],
  };

  const cacheBloatItem = {
    key: 'cache-bloat:codex',
    kind: 'cache-bloat',
    fixTier: 'safe-auto',
    severity: 'warn',
    title: 'Codex CLI cache bloat',
    subtitle: '300.0 MB',
    detail: 'Cache exceeds threshold',
    harness,
    path: cacheDir,
    sizeBytes: 300 * 1024 * 1024,
    cacheDirs: [cacheDir],
    pruneTarget: { harnessId: 'codex', harness, cacheDirs: [cacheDir], canPrune: true },
    actions: ['prune-cache'],
  };

  const artifactOldObj = {
    name: path.basename(artOld),
    path: artOld,
    sizeBytes: 8,
    mtimeMs: oldTime.getTime(),
    type: 'old-binary',
    isDirectory: false,
  };
  const artifactNewObj = {
    name: path.basename(artNew),
    path: artNew,
    sizeBytes: 8,
    mtimeMs: newTime.getTime(),
    type: 'old-binary',
    isDirectory: false,
  };
  const artifactItem = {
    key: `art:${artOld}`,
    kind: 'artifact',
    fixTier: 'safe-auto',
    severity: 'info',
    title: path.basename(artOld),
    subtitle: '8 B',
    detail: artOld,
    path: artOld,
    sizeBytes: 8,
    artifact: artifactOldObj,
    actions: ['clean-artifact'],
  };

  const hookCrlfItem = {
    key: `hook-crlf:${hookFile}`,
    kind: 'hook-crlf',
    fixTier: 'safe-auto',
    severity: 'warn',
    title: 'Hook hook.sh has CRLF line endings',
    subtitle: 'CRLF',
    detail: hookFile,
    path: hookFile,
    sizeBytes: 0,
  };

  const tty = createMockTty();
  let ctl;
  try {
    ctl = await runTui({
      stdin: tty.stdin,
      stdout: tty.stdout,
      signalTarget: tty.signalTarget,
      exitFn: tty.exitFn,
      env: { TERM: 'xterm-256color', HM_NO_WELCOME: '1' },
      skipInitialRefresh: true,
      escapeCodeTimeout: 20,
      initialState: {
        welcomeModal: null,
        tab: 2, // Doctor tab
        harnesses: [harness],
        artifacts: [artifactOldObj, artifactNewObj],
        doctorDiagnostics: {
          items: [cacheBloatItem, artifactItem],
          summary: { total: 2, errors: 0, warnings: 1, info: 1, byKind: { 'cache-bloat': 1, artifact: 1 } },
          pendingFsScan: false,
        },
        config: { ...DEFAULT_CONFIG, welcomeSeenVersion: '9.9.9', viewMode: 'full' },
      },
      services: {
        configFileExists: () => true,
        loadConfig: () => ({ ...DEFAULT_CONFIG, welcomeSeenVersion: '9.9.9', viewMode: 'full' }),
      },
    });

    // Ensure Doctor tab is active and cache-bloat item (index 0) is selected
    assert.equal(ctl.state.tab, 2);

    // 1. Press [K] on cache-bloat row -> destructive: true, selected: 1 (Cancel)
    await sendKey(tty.stdin, 'K', 50);
    assert.ok(await waitFor(() => Boolean(ctl.state.confirm)), 'Pressing [K] on cache-bloat must open confirm modal');
    assert.equal(ctl.state.confirm.destructive, true, '[K] cache-bloat confirm must be destructive');
    assert.equal(ctl.state.confirm.selected, 1, '[K] cache-bloat confirm must preselect Cancel (1)');
    // Pressing Enter immediately cancels without deleting cacheFile
    await sendKey(tty.stdin, '\r', 50);
    assert.equal(ctl.state.confirm, null, 'Enter on Cancel-preselected confirm must dismiss it');
    assert.equal(fs.existsSync(cacheFile), true, 'Cache file must NOT be deleted when pressing K then Enter');

    // 2. Press [f] on cache-bloat row -> destructive: true, selected: 1 (Cancel)
    await sendKey(tty.stdin, 'f', 50);
    assert.ok(await waitFor(() => Boolean(ctl.state.confirm)), 'Pressing [f] on cache-bloat must open confirm modal');
    assert.equal(ctl.state.confirm.destructive, true, '[f] cache-bloat confirm must be destructive');
    assert.equal(ctl.state.confirm.selected, 1, '[f] cache-bloat confirm must preselect Cancel (1)');
    await sendKey(tty.stdin, '\r', 50);
    assert.equal(fs.existsSync(cacheFile), true, 'Cache file must NOT be deleted when pressing f then Enter');

    // 3. Action-menu entry ("Prune harness cache") on cache-bloat row -> destructive: true, selected: 1 (Cancel)
    await sendKey(tty.stdin, '\r', 50);
    assert.ok(await waitFor(() => Boolean(ctl.state.actionMenu)), 'Enter on Doctor item must open action menu');
    const pruneIdx = ctl.state.actionMenu.actions.findIndex((a) => /prune harness cache/i.test(a.label));
    assert.ok(pruneIdx >= 0, 'Action menu must contain Prune harness cache entry');
    ctl.state.actionMenu.selected = pruneIdx;
    await sendKey(tty.stdin, '\r', 50);
    assert.ok(await waitFor(() => Boolean(ctl.state.confirm)), 'Action-menu Prune must open confirm modal');
    assert.equal(ctl.state.confirm.destructive, true, 'Action-menu Prune confirm must be destructive');
    assert.equal(ctl.state.confirm.selected, 1, 'Action-menu Prune confirm must preselect Cancel (1)');
    await sendKey(tty.stdin, '\r', 50);
    assert.equal(fs.existsSync(cacheFile), true, 'Cache file must NOT be deleted when confirming Cancel from action menu');

    // 4. Move to artifact row and press [f] -> destructive: true, selected: 1 (Cancel)
    await sendKey(tty.stdin, 'j', 40);
    await sendKey(tty.stdin, 'f', 50);
    assert.ok(await waitFor(() => Boolean(ctl.state.confirm)), 'Pressing [f] on artifact must open confirm modal');
    assert.equal(ctl.state.confirm.destructive, true, '[f] artifact confirm must be destructive');
    assert.equal(ctl.state.confirm.selected, 1, '[f] artifact confirm must preselect Cancel (1)');
    await sendKey(tty.stdin, '\r', 50);
    assert.equal(fs.existsSync(artOld), true, 'Artifact must NOT be deleted when pressing f then Enter');

    // #1442: the newest rollback copy has its own Tier 2 preview, also Cancel by default.
    ctl.state.doctorDiagnostics.items[1] = {
      ...artifactItem, key: `art:${artNew}`, path: artNew, title: artifactNewObj.name, artifact: artifactNewObj,
      artifactRetention: 'retained-latest-old', fixTier: 'confirm-with-diff',
    };
    await sendKey(tty.stdin, 'f', 50);
    assert.ok(await waitFor(() => Boolean(ctl.state.confirm)));
    assert.match(ctl.state.confirm.title, /Tier 2/);
    assert.match(ctl.state.confirm.lines.join(' '), /rollback to the previous binary will no longer be available/);
    assert.equal(ctl.state.confirm.destructive, true);
    assert.equal(ctl.state.confirm.selected, 1);
    await sendKey(tty.stdin, '\r', 50);
    assert.equal(fs.existsSync(artNew), true);

    // 5. Keep both copies in the inventory. Only All fixable may offer the retained rollback copy.
    ctl.state.doctorDiagnostics.items.push(artifactItem);
    for (const [key, label] of [['1', /Safe-auto only/], ['2', /All fixable/]]) {
      await sendKey(tty.stdin, 'F', 60);
      assert.ok(await waitFor(() => Boolean(ctl.state.actionMenu)), '[F] must offer both scopes');
      assert.match(ctl.state.actionMenu.actions[Number(key) - 1].label, label);
      await sendKey(tty.stdin, key, 50);
      assert.ok(await waitFor(() => Boolean(ctl.state.confirm)), 'Choosing a scope must open Fix All confirmation');
      const preview = ctl.state.confirm.lines.join(' ');
      assert.equal(preview.includes('rollback to the previous binary will no longer be available'), key === '2');
      assert.equal(ctl.state.confirm.destructive, true, '[F] Fix All containing deleting plans must be destructive');
      assert.equal(ctl.state.confirm.selected, 1, '[F] Fix All containing deleting plans must preselect Cancel (1)');
      await sendKey(tty.stdin, '\r', 50);
      assert.equal(ctl.state.confirm, null);
      assert.equal(fs.existsSync(cacheFile), true, 'Fix All Enter on Cancel must NOT delete cache');
      assert.equal(fs.existsSync(artOld), true, 'Fix All Enter on Cancel must NOT delete artifact');
      assert.equal(fs.existsSync(artNew), true, 'Fix All Enter on Cancel must NOT delete rollback copy');
    }

    // 6. Press [F] when bundle contains ONLY non-deleting Tier 1 fixes (hook-crlf) -> destructive: false, selected: 0
    ctl.state.doctorDiagnostics = {
      items: [hookCrlfItem],
      summary: { total: 1, errors: 0, warnings: 1, info: 0, byKind: { 'hook-crlf': 1 } },
      pendingFsScan: false,
    };
    await sendKey(tty.stdin, 'F', 60);
    assert.ok(await waitFor(() => Boolean(ctl.state.confirm)), 'Pressing [F] on non-deleting Tier 1 must open confirm');
    assert.equal(ctl.state.confirm.destructive, false, 'Non-deleting Fix All must NOT be marked destructive');
    assert.equal(ctl.state.confirm.selected, 0, 'Non-deleting Fix All may preselect Confirm (0)');
    await sendKey(tty.stdin, '\x1b', 80);
  } finally {
    await ctl?.exit?.(0);
    rmTemp(tmpRoot);
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// #346: Doctor merge preserves hmInstall/liveProbes, shared kind table, report wait
// ═════════════════════════════════════════════════════════════════════════════

test('#346: mergeDoctorDiagnostics preserves hmInstall, liveProbes, and summary counters for buildDoctorReport', () => {
  const inMem = computeInMemoryDoctorDiagnostics({ harnesses: [], artifacts: [], ecosystem: null });
  const fsDiag = {
    items: [
      {
        key: 'hm-shadowed:path',
        kind: 'hm-shadowed',
        severity: 'warn',
        title: 'hm binary shadowed by older install',
        detail: 'Active hm shadows older copy',
        activeInstall: { execPath: '/usr/local/bin/hm', installType: 'npm', version: '2.9.1', stale: false },
        shadowedInstalls: [{ execPath: '/opt/old/hm', installType: 'npm', version: '2.8.0', stale: true }],
      },
      {
        key: 'hm-cloud-git:active',
        kind: 'hm-cloud-git',
        severity: 'warn',
        title: 'hm git clone in OneDrive',
        detail: 'Cloud sync locks .git',
      },
      {
        key: 'mcp-live-error:foo',
        kind: 'mcp-live-error',
        severity: 'error',
        title: 'MCP foo live handshake failed',
        detail: 'Exited with code 1',
      },
    ],
    summary: {
      total: 3,
      errors: 1,
      warnings: 2,
      info: 0,
      configsChecked: 2,
      configsInvalid: 0,
      configsSkipped: 0,
      toolchainsReady: 4,
      toolchainsTotal: 5,
      deadPathDirs: 1,
      duplicatePathDirs: 0,
      unprobedPathDirs: 0,
      shadowedHmInstalls: 1,
      cloudSyncedHmGit: true,
      liveProbesEnabled: true,
      liveMcpProbed: 2,
      liveMcpHealthy: 1,
      liveMcpFailed: 1,
      liveAuthExpired: 1,
      byKind: {},
      byTier: { 'safe-auto': 0, 'confirm-with-diff': 0, 'manual-guided': 3 },
    },
    configSyntax: [],
    pathHygiene: { totalEntries: 3, validDirs: ['/usr/bin'], deadDirs: ['/nope'], duplicates: [], unprobedDirs: [] },
    hmInstall: {
      active: { execPath: '/usr/local/bin/hm', installType: 'npm', version: '2.9.1', stale: false },
      shadowed: [{ execPath: '/opt/old/hm', installType: 'npm', version: '2.8.0', stale: true }],
      installs: [],
      isShadowed: true,
      cleanupCommands: [{ note: 'Remove old copy', command: 'rm /opt/old/hm' }],
      cloudSync: { provider: 'OneDrive', matchedSegment: 'OneDrive', path: '/Users/dev/OneDrive/hm' },
    },
    liveProbes: {
      enabled: true,
      mcpServers: [{ name: 'foo', harnessId: 'claude', scope: 'global', status: 'error', error: 'exit 1' }],
      auth: [{ harnessId: 'claude', name: 'Claude Code', tokenStatus: 'expired', expiryAge: '2d ago', conflicts: [] }],
      summary: { mcp: { probed: 2, healthy: 1, failed: 1 }, auth: { expired: 1, conflicts: 0 } },
    },
    toolchains: [],
    authPresence: { harnesses: [], envVars: [], overrides: [], items: [] },
    nativeDoctorTargets: [],
  };

  const merged = mergeDoctorDiagnostics(inMem, fsDiag);
  assert.deepEqual(merged.hmInstall, fsDiag.hmInstall, 'mergeDoctorDiagnostics must preserve hmInstall');
  assert.deepEqual(merged.liveProbes, fsDiag.liveProbes, 'mergeDoctorDiagnostics must preserve liveProbes');
  assert.equal(merged.summary.shadowedHmInstalls, 1, 'summary.shadowedHmInstalls must be preserved');
  assert.equal(merged.summary.cloudSyncedHmGit, true, 'summary.cloudSyncedHmGit must be preserved');
  assert.equal(merged.summary.liveProbesEnabled, true, 'summary.liveProbesEnabled must be preserved');
  assert.equal(merged.summary.liveMcpFailed, 1, 'summary.liveMcpFailed must be preserved');
  assert.equal(merged.summary.liveAuthExpired, 1, 'summary.liveAuthExpired must be preserved');

  // Verify buildDoctorReport on the merged result includes both Harness Manager Install and Live Probes sections
  const report = buildDoctorReport({ appVersion: '2.9.1', harnesses: [], diagnostics: merged });
  assert.match(report, /### Harness Manager Install/, 'Merged TUI report must include Harness Manager Install section');
  assert.match(report, /Shadowed Installs:\*\* 1/, 'Merged TUI report must include shadowed install details');
  assert.match(report, /Cloud-Synced Git Warning/, 'Merged TUI report must include cloud-sync git warning');
  assert.match(report, /## Live Probes/, 'Merged TUI report must include Live Probes section');
});

test('#346: shared kind table covers all new kinds in category filters and deterministic ordering', () => {
  const newKindsExpected = [
    ['gitignore-leak', 'config'],
    ['hm-shadowed', 'installs'],
    ['hm-cloud-git', 'installs'],
    ['mcp-live-error', 'ecosystem'],
    ['mcp-live-timeout', 'ecosystem'],
    ['mcp-context-cost', 'ecosystem'],
    ['mcp-live-skipped', 'ecosystem'],
    ['live-auth-expired', 'config'],
    ['live-auth-conflict', 'config'],
    ['live-auth-status', 'config'],
  ];

  for (const [kind, expectedCat] of newKindsExpected) {
    assert.ok(Object.prototype.hasOwnProperty.call(DOCTOR_KIND_META, kind), `DOCTOR_KIND_META must define ${kind}`);
    assert.ok(KIND_RANK[kind] < 99, `KIND_RANK[${kind}] must not fall back to 99`);
    assert.equal(getDoctorKindRank(kind), KIND_RANK[kind], `getDoctorKindRank(${kind}) must match KIND_RANK`);
    assert.equal(getDoctorKindCategory(kind), expectedCat, `getDoctorKindCategory(${kind}) must be ${expectedCat}`);

    const sampleItem = { key: `${kind}:1`, kind, severity: 'warn', title: `Sample ${kind}` };
    const matched = filterDoctorItemsByCategory([sampleItem], expectedCat);
    assert.equal(matched.length, 1, `${kind} must appear under category filter "${expectedCat}"`);
  }

  // Verify TUI sort-by-kind and doctor-worker merge sort agree identically with doctor.js KIND_RANK
  const unsorted = [
    { key: 'a', kind: 'mcp-live-skipped', severity: 'warn', title: 'z' },
    { key: 'b', kind: 'hm-shadowed', severity: 'warn', title: 'y' },
    { key: 'c', kind: 'gitignore-leak', severity: 'warn', title: 'x' },
    { key: 'd', kind: 'mcp-live-error', severity: 'warn', title: 'w' },
    { key: 'e', kind: 'live-auth-expired', severity: 'warn', title: 'v' },
  ];
  const state = createInitialTuiState({
    doctorDiagnostics: { items: unsorted, pendingFsScan: false },
    tabSort: { doctor: 'kind' },
  });
  const tuiOrdered = getDoctorDisplayItems(state).map((it) => it.kind);
  const workerOrdered = mergeDoctorDiagnostics(
    computeInMemoryDoctorDiagnostics(),
    { items: unsorted }
  ).items.map((it) => it.kind);
  const expectedOrder = [...unsorted]
    .sort((a, b) => KIND_RANK[a.kind] - KIND_RANK[b.kind])
    .map((it) => it.kind);

  assert.deepEqual(tuiOrdered, expectedOrder, 'TUI getDoctorDisplayItems must use shared KIND_RANK order');
  assert.deepEqual(workerOrdered, expectedOrder, 'doctor-worker mergeDoctorDiagnostics must use shared KIND_RANK order');
});

test('#346: copyRedactedDoctorReport waits for superseding generation and warns if pendingFsScan remains true', async () => {
  // Case A: generation 1 resolves early (superseded while pendingFsScan still true), generation 2 finishes cleanly
  const copiedA = [];
  const noticesA = [];
  let genCall = 0;
  const stateA = createInitialTuiState({
    appVersion: '2.9.1',
    harnesses: [],
    doctorDiagnostics: {
      items: [],
      summary: { total: 0, errors: 0, warnings: 0, info: 0 },
      pendingFsScan: true,
    },
  });
  let resolveGen1;
  let resolveGen2;
  const p1 = new Promise((r) => { resolveGen1 = r; });
  const p2 = new Promise((r) => { resolveGen2 = r; });

  const actionsA = createTuiActions({
    state: stateA,
    runtime: { exited: false, lastCols: 100, lastRows: 28 },
    services: {
      copyToClipboardAsync: async (text) => {
        copiedA.push(text);
        return true;
      },
    },
    core: {
      render: () => {},
      setNotice: (level, text) => noticesA.push({ level, text }),
      copyTextToClipboard: (text, { onResult } = {}) => {
        copiedA.push(text);
        onResult?.(true);
      },
      waitForDoctorDiagnostics: () => {
        genCall += 1;
        return genCall === 1 ? p1 : p2;
      },
    },
  });

  actionsA.copyRedactedDoctorReport();
  // Generation 1 resolves early (superseded), pendingFsScan is STILL true
  resolveGen1();
  await delay(25);
  assert.equal(copiedA.length, 0, 'Must NOT emit report yet when generation 1 resolves while pendingFsScan is still true');

  // Generation 2 completes and sets full FS diagnostics with hmInstall
  stateA.doctorDiagnostics = {
    items: [],
    summary: { total: 0, errors: 0, warnings: 0, info: 0, shadowedHmInstalls: 1 },
    hmInstall: {
      active: { execPath: '/usr/local/bin/hm', installType: 'npm', version: '2.9.1', stale: false },
      shadowed: [{ execPath: '/opt/old/hm', installType: 'npm', version: '2.8.0', stale: true }],
      isShadowed: true,
      cleanupCommands: [],
      cloudSync: null,
    },
    pendingFsScan: false,
  };
  resolveGen2();
  assert.ok(await waitFor(() => copiedA.length === 1), 'Must emit report once generation 2 finishes');
  assert.match(copiedA[0], /### Harness Manager Install/, 'Report after generation 2 must include FS hmInstall data');
  assert.equal(copiedA[0].includes('Filesystem Doctor checks did not complete'), false, 'Complete report must not include incomplete warning');
  assert.equal(noticesA.at(-1)?.level, 'ok');

  // Case B: waitForDoctorDiagnostics resolves while pendingFsScan is STILL true (cancelled/failed) -> must warn!
  const copiedB = [];
  const noticesB = [];
  const stateB = createInitialTuiState({
    appVersion: '2.9.1',
    harnesses: [],
    doctorDiagnostics: {
      items: [],
      summary: { total: 0, errors: 0, warnings: 0, info: 0 },
      pendingFsScan: true,
    },
  });
  const stuckPromise = Promise.resolve();
  const actionsB = createTuiActions({
    state: stateB,
    runtime: { exited: false, lastCols: 100, lastRows: 28 },
    services: {},
    core: {
      render: () => {},
      setNotice: (level, text) => noticesB.push({ level, text }),
      copyTextToClipboard: (text, { onResult } = {}) => {
        copiedB.push(text);
        onResult?.(true);
      },
      waitForDoctorDiagnostics: () => stuckPromise,
    },
  });

  actionsB.copyRedactedDoctorReport();
  assert.ok(await waitFor(() => copiedB.length === 1), 'Must finish copy attempt when no newer generation exists');
  assert.match(copiedB[0], /Filesystem Doctor checks did not complete/i, 'Partial report must warn that FS checks may be missing');
  assert.equal(noticesB.at(-1)?.level, 'warn', 'Notice must warn when copied report is missing FS checks');
  assert.match(noticesB.at(-1)?.text || '', /incomplete|partial/i);
});

// ═════════════════════════════════════════════════════════════════════════════
// #351: Disk footprint entry caps mark sizes, keep cache actions, and flag bloat
// ═════════════════════════════════════════════════════════════════════════════

test('#351: capped and unscanned footprints stay marked in TUI/CLI, keep cache actions, and warn in checkCacheAndLocks', async () => {
  const tmpRoot = makeTempDir('hm-test-351-');
  try {
    const h1Data = path.join(tmpRoot, 'h1');
    const h1Cache = path.join(h1Data, 'cache');
    const h1CacheSub = path.join(h1Cache, 'sub');
    fs.mkdirSync(h1CacheSub, { recursive: true });
    for (let i = 0; i < 12; i++) {
      fs.writeFileSync(path.join(h1Data, `file-${i}.dat`), Buffer.alloc(1024, 0x42));
    }
    fs.writeFileSync(path.join(h1CacheSub, 'cached.dat'), Buffer.alloc(2048, 0x43));

    const h2Data = path.join(tmpRoot, 'h2');
    const h2Cache = path.join(h2Data, 'cache');
    fs.mkdirSync(h2Cache, { recursive: true });
    fs.writeFileSync(path.join(h2Cache, 'big.bin'), Buffer.alloc(4096, 0x44));

    const dataDirMap = {
      h1: { dataDirs: [h1Data], cacheDirs: [h1Cache] },
      h2: { dataDirs: [h2Data], cacheDirs: [h2Cache] },
    };

    // Tight caps: h1 hits per-harness/total cap (partial), h2 is completely unscanned (null bytes)
    const syncHarnesses = [{ id: 'h1', name: 'Harness One' }, { id: 'h2', name: 'Harness Two' }];
    attachDiskFootprints(syncHarnesses, { dataDirMap, maxEntriesPerHarness: 5, maxTotalEntries: 5 });

    assert.equal(syncHarnesses[0].diskFootprintCapped, true, 'h1 must be marked capped');
    assert.equal(syncHarnesses[0].diskFootprintUnscanned, false, 'h1 scanned partial entries so not unscanned');
    assert.ok(syncHarnesses[0].cacheDirs.includes(h1Cache), 'h1 must retain existing cacheDir when capped');
    assert.ok(syncHarnesses[0].dataDirs.includes(h1Data), 'h1 must retain existing dataDir when capped');

    assert.equal(syncHarnesses[1].diskFootprintCapped, true, 'h2 must be marked capped');
    assert.equal(syncHarnesses[1].diskFootprintUnscanned, true, 'h2 must be marked unscanned');
    assert.equal(syncHarnesses[1].dataBytes, null, 'h2 unscanned dataBytes is null');
    assert.equal(syncHarnesses[1].cacheBytes, null, 'h2 unscanned cacheBytes is null');
    assert.ok(syncHarnesses[1].cacheDirs.includes(h2Cache), 'h2 must still discover existing cacheDir via lstat');
    assert.ok(syncHarnesses[1].dataDirs.includes(h2Data), 'h2 must still discover existing dataDir via lstat');

    // Async variant matches sync behavior
    const asyncHarnesses = [{ id: 'h1', name: 'Harness One' }, { id: 'h2', name: 'Harness Two' }];
    await attachDiskFootprintsAsync(asyncHarnesses, { dataDirMap, maxEntriesPerHarness: 5, maxTotalEntries: 5 });
    assert.equal(asyncHarnesses[0].diskFootprintCapped, true);
    assert.ok(asyncHarnesses[0].cacheDirs.includes(h1Cache));
    assert.equal(asyncHarnesses[1].diskFootprintUnscanned, true);
    assert.ok(asyncHarnesses[1].cacheDirs.includes(h2Cache));
    assert.ok(asyncHarnesses[1].dataDirs.includes(h2Data));

    // formatDiskFootprint & hasPrunableHarnessCache helpers
    assert.equal(formatDiskFootprint(2048, { capped: false }), '2.0 KB');
    assert.equal(formatDiskFootprint(2048, { capped: true, ascii: false }), '≥ 2.0 KB');
    assert.equal(formatDiskFootprint(2048, { capped: true, ascii: true }), '>= 2.0 KB');
    assert.equal(formatDiskFootprint(null, { unscanned: true }), 'unscanned (cap reached)');
    assert.equal(hasPrunableHarnessCache(syncHarnesses[0]), true);
    assert.equal(hasPrunableHarnessCache(syncHarnesses[1]), true);
    assert.equal(hasPrunableHarnessCache({ cacheBytes: 0, cacheDirs: [] }), false);

    // TUI Installed inspector marks capped (`≥ X`) and unscanned (`unscanned (cap reached)`) instead of hiding Data row
    const prevIconMode = getIconMode();
    try {
      setIconMode('unicode');
      const cappedState = createInitialTuiState({ tab: 0, harnesses: [{ ...syncHarnesses[0], installed: true, dataBytes: 10240, cacheBytes: 0 }] });
      const cappedLines = stripAnsi(buildInspectorPanel(cappedState, 60, 22).join('\n'));
      assert.match(cappedLines, /Data\s+≥ 10\.0 KB/, 'Installed inspector must mark capped dataBytes with ≥');

      const unscannedState = createInitialTuiState({ tab: 0, harnesses: [{ ...syncHarnesses[1], installed: true }] });
      const unscannedLines = stripAnsi(buildInspectorPanel(unscannedState, 60, 22).join('\n'));
      assert.match(unscannedLines, /Data\s+unscanned \(cap reached\)/, 'Installed inspector must display Data row when unscanned');
    } finally {
      setIconMode(prevIconMode);
    }

    // TUI Action Menu keeps "Clear cache" available for capped (0 B) and unscanned (null) harnesses with existing cacheDirs
    for (const h of [
      { ...syncHarnesses[0], installed: true, cacheBytes: 0 },
      { ...syncHarnesses[1], installed: true },
    ]) {
      const st = createInitialTuiState({ tab: 0, harnesses: [h] });
      const menu = createActionMenuController({
        state: st,
        services: { loadConfig: () => ({ ...DEFAULT_CONFIG }) },
        core: {
          render: () => {},
          setNotice: () => {},
          copyTextToClipboard: () => {},
          getActiveSelectionIdx: () => 0,
          getActiveItem: () => h,
        },
        actions: { confirmPruneHarnessCache: () => {} },
      });
      menu.openActionMenu();
      assert.ok(st.actionMenu, 'Action menu must open for installed harness');
      const clearAction = st.actionMenu.actions.find((a) => /clear cache/i.test(a.label));
      assert.ok(clearAction, `Clear cache action must stay available for ${h.id} when cacheDirs exist`);
      assert.match(clearAction.label, /≥|unscanned/, `Clear cache label must indicate cap/unscanned for ${h.id}`);
    }

    // Doctor checkCacheAndLocks must NOT treat capped/unscanned totals below 250 MB as clean!
    const cleanHarness = {
      id: 'h3',
      name: 'Clean Harness',
      dataBytes: 1024,
      cacheBytes: 512,
      cacheDirs: [],
      diskFootprintCapped: false,
      diskFootprintUnscanned: false,
    };
    const res = checkCacheAndLocks([syncHarnesses[0], syncHarnesses[1], cleanHarness], {
      thresholdBytes: 250 * 1024 * 1024,
    });
    assert.equal(res.items.length, 2, 'Capped & unscanned harnesses must emit info notices; clean below-threshold must not');
    const item1 = res.items.find((it) => it.key === 'data-footprint:h1');
    const item2 = res.items.find((it) => it.key === 'data-footprint:h2');
    assert.ok(item1, 'Capped harness h1 must emit data-footprint info notice');
    assert.equal(item1.severity, 'info', 'Capped harness without proven cache bloat must emit info (never warn)');
    assert.equal(item1.footprintCapped, true);
    assert.match(item1.subtitle, /≥/, 'Capped data-footprint subtitle must include ≥');
    assert.equal(item1.pruneTarget?.canPrune, false, 'Capped footprint without proven cache bloat must not claim auto-prunable');
    assert.doesNotMatch(item1.detail, /can be safely pruned/i, 'Capped footprint notice must not claim safe pruning');

    assert.ok(item2, 'Unscanned harness h2 must emit data-footprint info notice');
    assert.equal(item2.severity, 'info', 'Unscanned harness without proven cache bloat must emit info (never warn)');
    assert.equal(item2.footprintUnscanned, true);
    assert.match(item2.subtitle, /unscanned/i, 'Unscanned data-footprint subtitle must indicate unscanned');
    assert.equal(item2.pruneTarget?.canPrune, false, 'Unscanned footprint must not claim auto-prunable');
    assert.doesNotMatch(item2.detail, /can be safely pruned/i, 'Unscanned footprint notice must not claim safe pruning');

    // Doctor inspector & CLI report show ≥ / unscanned markers
    const docInsp = stripAnsi(buildDoctorInspectorPanel(createInitialTuiState(), item1, 60, 22).join('\n'));
    assert.match(docInsp, /Footprint\s+≥/, 'Doctor inspector must mark capped data-footprint footprint with ≥');
    const mdReport = buildDoctorReport({
      appVersion: '2.9.1',
      harnesses: syncHarnesses,
      diagnostics: { items: res.items, summary: { total: 2, errors: 0, warnings: 2, info: 0 } },
    });
    assert.match(mdReport, /≥/, 'Markdown Doctor report must mark capped footprint with ≥');
    assert.match(mdReport, /unscanned/i, 'Markdown Doctor report must mark unscanned footprint');
  } finally {
    rmTemp(tmpRoot);
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// #356: Bug-report description does not treat batched char + Enter as paste
// ═════════════════════════════════════════════════════════════════════════════

test('#356 interactive TUI: batched char+Enter commits bug-report description while multiline & bracketed pastes stay in edit mode', async () => {
  const tty = createMockTty();
  const ghSubmits = [];
  const openedUrls = [];
  let ctl;

  try {
    ctl = await runTui({
      stdin: tty.stdin,
      stdout: tty.stdout,
      signalTarget: tty.signalTarget,
      exitFn: tty.exitFn,
      env: { TERM: 'xterm-256color', HM_NO_WELCOME: '1' },
      skipInitialRefresh: true,
      escapeCodeTimeout: 20,
      initialState: {
        welcomeModal: null,
        harnesses: [],
        config: { ...DEFAULT_CONFIG, bugReportEnabled: true, welcomeSeenVersion: '9.9.9' },
      },
      services: {
        configFileExists: () => true,
        loadConfig: () => ({ ...DEFAULT_CONFIG, bugReportEnabled: true, welcomeSeenVersion: '9.9.9' }),
        checkGhCliAvailability: async () => ({ available: true, authenticated: true, ghCmd: 'gh' }),
        submitBugReportViaGh: async (draft) => {
          ghSubmits.push(draft);
          return { ok: true, issueUrl: 'https://github.com/littledog-inds/harness-mgr/issues/999' };
        },
        openBugReportInBrowser: async (draft) => {
          openedUrls.push(draft);
          return { ok: true };
        },
      },
    });

    // Open Bug Report modal via [!]
    await sendKey(tty.stdin, '!', 50);
    assert.ok(await waitFor(() => Boolean(ctl.state.bugReportModal)), 'Bug report modal must open');

    // Enter description edit mode via [e] and clear buffer with Ctrl+U
    await sendKey(tty.stdin, 'e', 30);
    assert.equal(ctl.state.bugReportModal.editingDescription, true);
    await sendKey(tty.stdin, '\x15', 25);

    // 1. Batched single char + Enter (`x\r`) in one stdin read must append 'x' AND commit!
    await sendKey(tty.stdin, 'x\r', 50);
    assert.equal(ctl.state.bugReportModal.editingDescription, false, 'Batched `x\\r` must commit edit instead of treating CR as pasted newline');
    assert.equal(ctl.state.bugReportModal.description, 'x', 'Committed description must contain `x` without trailing newline');

    // 2. Batched word + Enter (`fixed it\r`) in one stdin read must append text AND commit!
    await sendKey(tty.stdin, 'e', 30);
    await sendKey(tty.stdin, '\x15', 25);
    await sendKey(tty.stdin, 'fixed it\r', 50);
    assert.equal(ctl.state.bugReportModal.editingDescription, false, 'Batched `fixed it\\r` must commit edit');
    assert.equal(ctl.state.bugReportModal.description, 'fixed it');

    // 3. Multiline unbracketed pastes (`\n`, `\r\n`, mid-string `\r`) MUST still stay in edit mode and NEVER commit/submit!
    for (const [label, chunk, expectedBuf] of [
      ['LF multiline', 'line1\nline2', 'line1\nline2'],
      ['CRLF multiline', 'line1\r\nline2', 'line1\nline2'],
      ['trailing CRLF', 'line1\r\n', 'line1\n'],
      ['mid-string CR', 'line1\rline2', 'line1\nline2'],
      ['multiple CRs', 'line1\rline2\r', 'line1\nline2\n'],
    ]) {
      await sendKey(tty.stdin, 'e', 30);
      await sendKey(tty.stdin, '\x15', 25);
      await sendKey(tty.stdin, chunk, 40);
      assert.equal(ctl.state.bugReportModal.editingDescription, true, `${label} must stay in edit mode`);
      assert.equal(ctl.state.bugReportModal.editBuffer, expectedBuf, `${label} must preserve lines in editBuffer`);
      assert.equal(ghSubmits.length, 0, `${label} must never trigger gh submit`);
      assert.equal(openedUrls.length, 0, `${label} must never trigger browser open`);
      await sendKey(tty.stdin, '\x1b', 80); // exit edit mode cleanly
    }

    // 4. Bracketed paste containing trailing CR must STILL be treated as paste (not commit)
    await sendKey(tty.stdin, 'e', 30);
    await sendKey(tty.stdin, '\x15', 25);
    await sendKey(tty.stdin, '\x1b[200~pasted line\r\x1b[201~', 50);
    assert.equal(ctl.state.bugReportModal.editingDescription, true, 'Bracketed paste with CR must stay in edit mode');
    assert.equal(ctl.state.bugReportModal.editBuffer, 'pasted line\n');
  } finally {
    await ctl?.exit?.(0);
  }
});
});
