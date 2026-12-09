import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const IS_WIN = process.platform === 'win32';

function makeTempDir(prefix = 'hm-v291-fixers-') {
  const raw = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return fs.realpathSync.native(raw);
}

// ── #339: Gemini ~/.gemini/tmp durable files are never pruned ──
test('#339: state-bloat prune of ~/.gemini/tmp preserves checkpoint-*.json, logs.json, shell_history, chats/, and checkpoints/', async () => {
  const { planDoctorFix, applyDoctorFix } = await import('../src/doctor-fixers.js');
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
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ── #340: PATH hygiene preserves entries on offline or unmounted drives ──
test('#340: computeCleanedUserPath and path-hygiene fixer keep entries when drive root is missing', async () => {
  const { computeCleanedUserPath, planDoctorFix, applyDoctorFix } = await import('../src/doctor-fixers.js');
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
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ── #341.1: State-bloat content backup stays within store budget and records remainder manifest-only ──
test('#341.1: state-bloat prunes large directories exceeding backup store cap with budgeted snapshot + manifest-only remainder', async () => {
  const { planDoctorFix, applyDoctorFix } = await import('../src/doctor-fixers.js');
  const { createPreMutationBackup } = await import('../src/backup.js');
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
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ── #341.2: Binary files pre-classified with backup's own rules, recorded manifest-only, never abort fix ──
test('#341.2: skill-duplicate with binary icon/font and state-bloat with binary snapshots succeed and record manifest', async () => {
  const { planDoctorFix, applyDoctorFix } = await import('../src/doctor-fixers.js');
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
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ── #341.3: Workspace targets outside homeDir pass validated workspace anchor as extraAllowedRoots ──
test('#341.3: workspace hook-crlf and project mcp-windows outside homeDir succeed with real pre-mutation backup', async () => {
  const { planDoctorFix, applyDoctorFix } = await import('../src/doctor-fixers.js');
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
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ── #341.4: Untrusted project skill copy is skipped into skippedReasons while trusted copies dedupe ──
test('#341.4: skill-duplicate skips untrusted project copies in skippedReasons and still dedupes trusted global copies', async () => {
  const { planDoctorFix } = await import('../src/doctor-fixers.js');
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
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ── #342.1: Cache-bloat estimates count only prunable dirs and refuse safe-auto if warning won't clear ──
test('#342.1: cache-bloat counts only prunable directories and downgrades to manual-guided when prunable set cannot clear warning', async () => {
  const { getItemFixTier, isItemAutoFixable, planDoctorFix } = await import('../src/doctor-fixers.js');
  const tmp = makeTempDir('hm-342-cache-');
  try {
    const debugDir = path.join(tmp, '.claude', 'debug');
    const statsigDir = path.join(tmp, '.claude', 'statsig');
    fs.mkdirSync(debugDir, { recursive: true });
    fs.mkdirSync(statsigDir, { recursive: true });

    // Case A: debug (4096 B, retention-managed) > threshold (1024 B), statsig (256 B, prunable) -> cannot clear warning!
    fs.writeFileSync(path.join(debugDir, 'session.log'), 'd'.repeat(4096), 'utf8');
    fs.writeFileSync(path.join(statsigDir, 'cache.json'), 's'.repeat(256), 'utf8');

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
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ── #342.2: Add-to-PATH writes the diagnosed directory instead of canonical Cellar realpath ──
test('#342.2: add-to-PATH writes the diagnosed symlink-ancestor directory rather than its versioned realpath', async () => {
  const { planDoctorFix, applyDoctorFix } = await import('../src/doctor-fixers.js');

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
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});

// ── #342.3: TOML trailing Windows backslash fix + post-rewrite validation refuses unparseable TOML ──
test('#342.3: TOML backslash fixer handles trailing path backslashes and refuses plans whose rewrite fails validation', async () => {
  const { escapeUnescapedWindowsBackslashesInToml, planDoctorFix } = await import('../src/doctor-fixers.js');
  const { validateTomlSyntax } = await import('../src/doctor.js');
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
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
